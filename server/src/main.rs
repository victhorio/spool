use std::{env, net::IpAddr};

use anyhow::Context;
use clap::{Parser, Subcommand};
use serde_json::json;
use spool_server::{
    Access, Reader, ShareOrigin, admin, connect, connect_discovery, connect_read, connect_search,
    maintain_artifacts, maintain_deliveries, maintain_timeline, migrate, monitor_archive_reads,
    rebuild_timeline, router, unpack,
};
use uuid::Uuid;

#[derive(Parser)]
#[command(version, about = "Spool session archive service")]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Serve HTTP; applies pending migrations before listening (the default).
    /// ACCESS_ISSUER and ACCESS_AUD enable the web reader behind Cloudflare Access.
    Serve,
    /// Apply pending database migrations and exit.
    Migrate,
    /// Manage source credentials using direct database access.
    Source {
        #[command(subcommand)]
        command: SourceCommand,
    },
    /// Manage archived sessions using direct database access.
    Session {
        #[command(subcommand)]
        command: SessionCommand,
    },
    /// Inspect artifact retention or permanently remove an artifact.
    Artifact {
        #[command(subcommand)]
        command: ArtifactCommand,
    },
}

#[derive(Subcommand)]
enum ArtifactCommand {
    Purge {
        id: String,
    },
    /// Preview the next automatic cleanup batch without deleting anything.
    Sweep {
        #[arg(long, required = true)]
        dry_run: bool,
    },
}

#[derive(Subcommand)]
enum SourceCommand {
    Add {
        #[arg(long)]
        label: String,
    },
    Rotate {
        source_id: Uuid,
    },
    Revoke {
        source_id: Uuid,
    },
}

#[derive(Subcommand)]
enum SessionCommand {
    /// Permanently remove an archived session and artifacts it created.
    Purge { source_id: Uuid, session_id: String },
    /// Rebuild the derived timeline from the same archived records.
    RebuildTimeline { source_id: Uuid, session_id: String },
    /// Restore compressed message details to their original columns.
    Unpack {
        /// Maximum number of messages to restore.
        #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
        limit: u32,
    },
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let command = cli.command.unwrap_or(Command::Serve);
    let reader = match command {
        Command::Serve => reader()?,
        _ => None,
    };
    let database_url = env::var("DATABASE_URL").context("DATABASE_URL is required")?;
    let pool = connect(&database_url).await?;
    match command {
        Command::Serve => {
            let enabled = reader.is_some();
            let read = connect_read(&database_url).await?;
            let search = connect_search(&database_url)?;
            let discovery = connect_discovery(&database_url)?;
            let app = router(
                pool.clone(),
                read.clone(),
                search.clone(),
                discovery.clone(),
                reader,
            )?;
            migrate(&pool).await?;
            let bind: IpAddr = env::var("BIND_ADDR")
                .unwrap_or_else(|_| "0.0.0.0".into())
                .parse()
                .context("BIND_ADDR must be an IP address")?;
            let port: u16 = env::var("PORT")
                .unwrap_or_else(|_| "8080".into())
                .parse()
                .context("PORT must be a valid port")?;
            let listener = tokio::net::TcpListener::bind((bind, port)).await?;
            eprintln!(
                "Spool listening on {} (web reader {})",
                listener.local_addr()?,
                if enabled { "enabled" } else { "disabled" }
            );
            let mut background = tokio::task::JoinSet::new();
            background.spawn(monitor_archive_reads(read.clone()));
            background.spawn(maintain_artifacts(pool.clone()));
            background.spawn(maintain_deliveries(pool.clone()));
            background.spawn(maintain_timeline(pool.clone()));
            let result = axum::serve(listener, app)
                .with_graceful_shutdown(shutdown())
                .await;
            background.shutdown().await;
            result?;
            tokio::join!(read.close(), search.close(), discovery.close());
        }
        Command::Migrate => migrate(&pool).await?,
        Command::Source { command } => match command {
            SourceCommand::Add { label } => {
                println!(
                    "{}",
                    serde_json::to_string(&admin::add_source(&pool, &label).await?)?
                );
            }
            SourceCommand::Rotate { source_id } => {
                println!(
                    "{}",
                    serde_json::to_string(&admin::rotate_source(&pool, source_id).await?)?
                );
            }
            SourceCommand::Revoke { source_id } => {
                admin::revoke_source(&pool, source_id).await?;
                println!("{}", json!({"source_id": source_id, "revoked": true}));
            }
        },
        Command::Session { command } => match command {
            SessionCommand::Purge {
                source_id,
                session_id,
            } => {
                let revision = admin::purge_session(&pool, source_id, &session_id).await?;
                println!(
                    "{}",
                    json!({"source_id": source_id, "session_id": session_id, "revision": revision.to_string(), "deleted": true})
                );
            }
            SessionCommand::RebuildTimeline {
                source_id,
                session_id,
            } => {
                let queued = rebuild_timeline(&pool, source_id, &session_id).await?;
                println!("{}", json!({ "queued": queued }));
            }
            SessionCommand::Unpack { limit } => {
                let report = unpack::run(&pool, limit).await?;
                println!("{}", serde_json::to_string(&report)?);
                if report.invalid > 0 {
                    anyhow::bail!(
                        "{} invalid message(s); see first_error in the report",
                        report.invalid
                    );
                }
            }
        },
        Command::Artifact {
            command: ArtifactCommand::Purge { id },
        } => {
            admin::purge_artifact(&pool, &id).await?;
            println!("{}", json!({"id": id, "deleted": true}));
        }
        Command::Artifact {
            command: ArtifactCommand::Sweep { dry_run: _ },
        } => {
            println!(
                "{}",
                serde_json::to_string(&admin::preview_artifact_retention(&pool).await?)?
            );
        }
    }
    pool.close().await;
    Ok(())
}

fn reader() -> anyhow::Result<Option<Reader>> {
    let share_origin = match env::var("PUBLIC_SHARE_ORIGIN") {
        Ok(value) => {
            let origin = ShareOrigin::new(&value)?;
            Some(match env::var("PUBLIC_SHARE_READER_ORIGIN") {
                Ok(reader) => origin.with_reader(&reader)?,
                Err(env::VarError::NotPresent) => origin,
                Err(error) => return Err(error).context("PUBLIC_SHARE_READER_ORIGIN"),
            })
        }
        Err(env::VarError::NotPresent) => None,
        Err(error) => return Err(error).context("PUBLIC_SHARE_ORIGIN"),
    };
    let access = match (env::var("ACCESS_ISSUER"), env::var("ACCESS_AUD")) {
        (Ok(issuer), Ok(audience)) => Access::new(&issuer, &audience)?,
        (Err(_), Err(_)) if share_origin.is_none() => return Ok(None),
        (Err(_), Err(_)) => {
            anyhow::bail!("PUBLIC_SHARE_ORIGIN requires the Access-protected reader")
        }
        _ => anyhow::bail!("set both ACCESS_ISSUER and ACCESS_AUD, or neither"),
    };
    Ok(Some(Reader {
        access,
        share_origin,
        assets: env::var("ASSETS_DIR")
            .unwrap_or_else(|_| "web/dist".into())
            .into(),
    }))
}

async fn shutdown() {
    #[cfg(unix)]
    {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut terminate) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {},
                    _ = terminate.recv() => {},
                }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

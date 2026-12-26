mod access;
pub mod admin;
mod artifacts;
mod auth;
mod browse;
mod delivery;
mod detail;
mod device;
mod error;
mod export;
mod http;
mod lineage;
mod outline;
mod page;
mod reference;
mod request;
mod retrieval;
mod snapshot;
mod sync;
mod timeline;
pub mod unpack;

use std::time::Duration;

use anyhow::Context;
use sqlx::{
    PgPool, Postgres, Transaction,
    postgres::{PgConnectOptions, PgPoolOptions},
};

pub use access::Access;
pub use artifacts::retention::maintain as maintain_artifacts;
pub use artifacts::shares::ShareOrigin;
pub use delivery::maintain as maintain_deliveries;
pub use http::{Reader, monitor_archive_reads, router};
pub use timeline::{maintain as maintain_timeline, rebuild as rebuild_timeline};

use error::ApiError;

/// The most an agent tool result may hold, in bytes; the plugin refuses more.
const PAGE_BYTES: usize = 24 * 1024;

pub async fn connect(database_url: &str) -> anyhow::Result<PgPool> {
    let epoch = match std::env::var("SPOOL_REVISION_EPOCH") {
        Ok(value) => value
            .parse::<u32>()
            .ok()
            .filter(|value| *value < 1 << 31)
            .context("SPOOL_REVISION_EPOCH must be between 0 and 2147483647")?,
        Err(std::env::VarError::NotPresent) => 0,
        Err(error) => return Err(error.into()),
    };
    let options = connection_options(database_url, "spool_write", "10s", false)?.options([
        ("spool.revision_epoch", epoch.to_string()),
        ("spool.archive_writer", "1".to_owned()),
    ]);
    pool_options(5, Duration::from_secs(5))
        .connect_with(options)
        .await
        .context("could not connect to PostgreSQL")
}

/// A small pool whose transactions default to read-only, for archive reads.
pub async fn connect_read(database_url: &str) -> anyhow::Result<PgPool> {
    let options = connection_options(database_url, "spool_read", "10s", true)?;
    pool_options(2, Duration::from_secs(5))
        .connect_with(options)
        .await
        .context("could not connect to PostgreSQL for archive reads")
}

/// Scoped and legacy searches can fail independently of discovery.
pub fn connect_search(database_url: &str) -> anyhow::Result<PgPool> {
    search_pool(database_url, "spool_search")
}

/// Both discovery paths are read-only. An exhaustive short query cannot hold
/// the connection used by ordinary indexed discovery.
#[derive(Clone)]
pub struct Discovery {
    indexed: PgPool,
    short: PgPool,
}

impl Discovery {
    pub async fn close(&self) {
        tokio::join!(self.indexed.close(), self.short.close());
    }
}

pub fn connect_discovery(database_url: &str) -> anyhow::Result<Discovery> {
    Ok(Discovery {
        indexed: search_pool(database_url, "spool_discovery")?,
        short: search_pool(database_url, "spool_short_discovery")?,
    })
}

fn search_pool(database_url: &str, name: &str) -> anyhow::Result<PgPool> {
    let options = connection_options(database_url, name, "3s", true)?;
    Ok(pool_options(1, Duration::from_millis(500)).connect_lazy_with(options))
}

fn connection_options(
    database_url: &str,
    name: &str,
    statement_timeout: &str,
    read_only: bool,
) -> anyhow::Result<PgConnectOptions> {
    let mut options = database_url
        .parse::<PgConnectOptions>()?
        .application_name(name)
        .options([
            ("statement_timeout", statement_timeout),
            ("lock_timeout", "5s"),
            ("idle_in_transaction_session_timeout", "15s"),
        ]);
    if read_only {
        options = options.options([("default_transaction_read_only", "on")]);
    }
    Ok(options)
}

fn pool_options(maximum: u32, acquire_timeout: Duration) -> PgPoolOptions {
    PgPoolOptions::new()
        .max_connections(maximum)
        .acquire_timeout(acquire_timeout)
}

/// A read-only transaction over one snapshot, so a page and its session agree.
const CONSISTENT_READ: &str = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";

async fn consistent_read(pool: &PgPool) -> Result<Transaction<'_, Postgres>, ApiError> {
    pool.begin_with(CONSISTENT_READ)
        .await
        .map_err(ApiError::database("read.begin"))
}

pub async fn migrate(pool: &PgPool) -> anyhow::Result<()> {
    sqlx::migrate!()
        .run(pool)
        .await
        .context("migration failed")?;
    let epoch: i64 = sqlx::query_scalar(
        "UPDATE archive_revision_state SET epoch = configured_revision_epoch() \
         WHERE epoch <= configured_revision_epoch() RETURNING epoch",
    )
    .fetch_optional(pool)
    .await
    .context("could not activate writer revision epoch")?
    .context("SPOOL_REVISION_EPOCH is older than this archive")?;
    if epoch > 0 {
        eprintln!("Spool archive revision epoch: {epoch}");
    }
    lineage::backfill(pool)
        .await
        .context("session lineage backfill failed")
}

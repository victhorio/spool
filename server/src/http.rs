use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

use anyhow::{Context, bail};
use axum::{
    Extension, Router,
    extract::{MatchedPath, Request, State},
    http::{HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{any, get},
};
use sqlx::PgPool;
use tokio::time::{self, MissedTickBehavior};
use tower_http::services::{ServeDir, ServeFile};

use crate::{
    access::{self, Access},
    artifacts::{
        self,
        shares::{self, ShareOrigin},
    },
    auth, browse, delivery, device,
    error::ApiError,
    export, retrieval, sync,
};

/// The web reader, protected by Cloudflare Access.
pub struct Reader {
    pub access: Access,
    pub assets: PathBuf,
    pub share_origin: Option<ShareOrigin>,
}

/// Machines use `/v1/*`, with source tokens except to log in. Without a
/// `reader`, nothing else is served. Evidence search, discovery and archive
/// reads use separate pools so expensive evidence queries cannot block browsing.
pub fn router(
    pool: PgPool,
    read: PgPool,
    search: PgPool,
    discovery: PgPool,
    reader: Option<Reader>,
) -> anyhow::Result<Router> {
    let mailbox = delivery::Mailbox::new(pool.clone());
    let machine_search = retrieval::search_routes()
        .with_state(search.clone())
        .merge(retrieval::discovery_routes().with_state(discovery.clone()))
        .method_not_allowed_fallback(method_not_allowed)
        .route_layer(middleware::from_fn_with_state(pool.clone(), auth::require))
        .route_layer(middleware::from_fn(search_deadline));
    let machine = Router::new()
        .merge(sync::machine_routes(pool.clone())?)
        .merge(retrieval::machine_routes().with_state(read.clone()))
        .merge(export::routes("/v1/transcript-export").with_state(read.clone()))
        .merge(artifacts::content::machine_routes(
            pool.clone(),
            read.clone(),
        ))
        .merge(artifacts::library::machine_routes().with_state(read.clone()))
        .merge(delivery::machine_routes(mailbox.clone()))
        .method_not_allowed_fallback(method_not_allowed)
        .route_layer(middleware::from_fn_with_state(pool.clone(), auth::require))
        .merge(machine_search)
        .merge(device::machine_routes().with_state(pool.clone()));
    let app = Router::new()
        .route("/healthz", get(health))
        .with_state(pool.clone())
        .merge(machine)
        .route("/v1", any(not_found))
        .route("/v1/{*rest}", any(not_found))
        .method_not_allowed_fallback(method_not_allowed);
    let Some(Reader {
        access,
        assets,
        share_origin,
    }) = reader
    else {
        return Ok(app.fallback(not_found));
    };
    let index = assets.join("index.html");
    let metadata = std::fs::metadata(&index).with_context(|| {
        format!(
            "web assets missing: {} is required; build the web frontend first or set ASSETS_DIR",
            index.display()
        )
    })?;
    if !metadata.is_file() {
        bail!("web assets invalid: {} must be a file", index.display());
    }
    // Keep reader activity writes separate from the read-only archive pool.
    let mut reader = Router::new()
        .merge(browse::reader_routes())
        .layer(Extension(browse::SessionSearch(discovery)))
        .merge(export::routes("/api/transcript-export"))
        .merge(artifacts::library::reader_routes(share_origin.is_some()))
        .merge(artifacts::content::reader_routes())
        .route_layer(middleware::from_fn(observe_archive_read))
        .with_state(read.clone())
        .merge(artifacts::library::owner_routes(pool.clone()))
        .merge(device::reader_routes().with_state(pool.clone()))
        .merge(delivery::reader_routes().with_state(mailbox))
        .merge(retrieval::reader_search_routes().with_state(search))
        .route_service("/", ServeFile::new(index.clone()))
        .route_service("/sessions/{*reference}", ServeFile::new(index.clone()))
        .route_service("/device", ServeFile::new(index.clone()))
        .route_service("/artifacts", ServeFile::new(index.clone()))
        .route_service("/artifacts/{id}", ServeFile::new(index.clone()))
        .route_service("/index.html", ServeFile::new(index))
        .nest_service("/assets", ServeDir::new(assets.join("assets")))
        .route_service("/favicon.ico", ServeFile::new(assets.join("favicon.ico")))
        .fallback(not_found);
    if let Some(origin) = &share_origin {
        reader = reader.merge(shares::owner_routes(read.clone(), pool, origin.clone()));
    }
    let reader = reader
        .method_not_allowed_fallback(method_not_allowed)
        .layer(middleware::from_fn_with_state(access, access::require))
        .layer(middleware::from_fn(privacy));
    let private = app.fallback_service(reader);
    let routed = match share_origin {
        Some(origin) => shares::on_public_host(private, read, origin),
        None => private,
    };
    Ok(routed)
}

async fn not_found() -> ApiError {
    ApiError::not_found()
}

async fn method_not_allowed() -> ApiError {
    ApiError::new(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed")
}

async fn health(State(pool): State<PgPool>) -> StatusCode {
    match sqlx::query_scalar::<_, i32>("SELECT 1")
        .fetch_one(&pool)
        .await
    {
        Ok(_) => StatusCode::OK,
        Err(_) => StatusCode::SERVICE_UNAVAILABLE,
    }
}

async fn search_deadline(request: Request, next: Next) -> Response {
    let path = request.extensions().get::<MatchedPath>().cloned();
    let start = Instant::now();
    let (response, expired) = match time::timeout(Duration::from_secs(4), next.run(request)).await {
        Ok(response) => (response, false),
        Err(_) => (
            ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "search_timeout").into_response(),
            true,
        ),
    };
    println!(
        "{}",
        serde_json::json!({
            "event": "archive_search", "route": path.as_ref().map(MatchedPath::as_str),
            "status": response.status().as_u16(), "deadline_expired": expired,
            "elapsed_ms": start.elapsed().as_millis(),
        })
    );
    response
}

async fn observe_archive_read(request: Request, next: Next) -> Response {
    let path = request.extensions().get::<MatchedPath>().cloned();
    let start = Instant::now();
    let response = next.run(request).await;
    println!(
        "{}",
        serde_json::json!({
            "event": "archive_read", "route": path.as_ref().map(MatchedPath::as_str),
            "status": response.status().as_u16(), "elapsed_ms": start.elapsed().as_millis(),
        })
    );
    response
}

async fn probe_archive_read(pool: &PgPool) -> Option<&'static str> {
    let deadline = time::Instant::now() + Duration::from_secs(2);
    let mut connection = match time::timeout_at(deadline, pool.acquire()).await {
        Ok(Ok(connection)) => connection,
        Ok(Err(_)) => return Some("acquire_error"),
        Err(_) => return Some("acquire_timeout"),
    };
    match time::timeout_at(
        deadline,
        sqlx::query_scalar::<_, i32>("SELECT 1").fetch_one(&mut *connection),
    )
    .await
    {
        Ok(Ok(_)) => None,
        Ok(Err(_)) => Some("query_error"),
        Err(_) => {
            connection.close_on_drop();
            Some("query_timeout")
        }
    }
}

/// Check the same pool that serves archive reads, independently of HTTP traffic.
pub async fn monitor_archive_reads(pool: PgPool) {
    const ALERT_AFTER: u32 = 3;
    let mut ticks = time::interval(Duration::from_secs(60));
    ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut failures = 0_u32;
    let mut first = true;
    loop {
        ticks.tick().await;
        if let Some(reason) = probe_archive_read(&pool).await {
            failures = failures.saturating_add(1);
            let event = if failures >= ALERT_AFTER {
                "archive_read_unavailable"
            } else {
                "archive_read_probe_failed"
            };
            let outcome = serde_json::json!({
                "event": event, "reason": reason, "consecutive_failures": failures,
            });
            if failures >= ALERT_AFTER {
                eprintln!("{outcome}");
            } else {
                println!("{outcome}");
            }
        } else if failures > 0 {
            println!(
                "{}",
                serde_json::json!({"event": "archive_read_recovered", "consecutive_failures": failures})
            );
            failures = 0;
        } else if first {
            println!(r#"{{"event":"archive_read_probe_ready"}}"#);
        }
        first = false;
    }
}

async fn privacy(request: Request, next: Next) -> Response {
    let mut response = if trusted_request(&request) {
        next.run(request).await
    } else {
        ApiError::new(StatusCode::FORBIDDEN, "forbidden_origin").into_response()
    };
    // Artifact content sets its own framing and content policy.
    let headers = response.headers_mut();
    for (name, value) in [
        ("cache-control", "no-store"),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("cross-origin-resource-policy", "same-origin"),
        ("strict-transport-security", "max-age=31536000"),
        (
            "content-security-policy",
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src * data: blob:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; frame-src 'self'",
        ),
    ] {
        headers
            .entry(name)
            .or_insert(HeaderValue::from_static(value));
    }
    response
}

/// The API serves only the reader's own pages. TLS terminates before this
/// service, so an Origin is compared with the Host by authority, not scheme.
fn trusted_request(request: &Request) -> bool {
    let path = request.uri().path();
    if path != "/api" && !path.starts_with("/api/") {
        return true;
    }
    let headers = request.headers();
    if headers.get_all("sec-fetch-site").iter().any(|value| {
        !value
            .to_str()
            .is_ok_and(|value| matches!(value, "same-origin" | "none"))
    }) {
        return false;
    }
    let mut origins = headers.get_all("origin").iter().peekable();
    if origins.peek().is_none() {
        return true;
    }
    let mut hosts = headers.get_all("host").iter();
    let (Some(host), None) = (hosts.next(), hosts.next()) else {
        return false;
    };
    origins.all(|origin| {
        origin
            .to_str()
            .ok()
            .and_then(|origin| origin.split_once("://"))
            .is_some_and(|(scheme, authority)| {
                matches!(scheme, "http" | "https") && authority.as_bytes() == host.as_bytes()
            })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn archive_probe_reports_a_full_read_pool_then_recovers() {
        let Ok(url) = std::env::var("SPOOL_TEST_DATABASE_URL") else {
            eprintln!("archive probe regression skipped: set SPOOL_TEST_DATABASE_URL");
            return;
        };
        let read = crate::connect_read(&url).await.unwrap();
        assert_eq!(probe_archive_read(&read).await, None);

        let first = read.acquire().await.unwrap();
        let second = read.acquire().await.unwrap();
        assert_eq!(probe_archive_read(&read).await, Some("acquire_timeout"));
        drop((first, second));
        assert_eq!(probe_archive_read(&read).await, None);
        read.close().await;
    }
}

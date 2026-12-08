use std::{net::IpAddr, sync::Arc};

use anyhow::{Context, ensure};
use axum::{
    Json, Router,
    extract::{Request, State},
    http::{HeaderValue, StatusCode, header, uri::Authority},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use tokio::sync::Semaphore;
use tower::{ServiceExt, service_fn};
use uuid::Uuid;

use super::{Body, artifact_id};
use crate::{
    error::ApiError,
    request::{self, Path},
};

/// Raw shares use a hostname that never serves the reader or machine API.
#[derive(Clone)]
pub struct ShareOrigin {
    url: String,
    host: String,
}

impl ShareOrigin {
    pub fn new(value: &str) -> anyhow::Result<Self> {
        let url = reqwest::Url::parse(value).context("PUBLIC_SHARE_ORIGIN must be a URL")?;
        let host = url
            .host_str()
            .context("PUBLIC_SHARE_ORIGIN needs a host")?
            .trim_end_matches('.');
        let loopback = host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|ip| ip.is_loopback());
        ensure!(
            !host.is_empty()
                && (url.scheme() == "https" || (url.scheme() == "http" && loopback))
                && url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none()
                && url.username().is_empty()
                && url.password().is_none(),
            "PUBLIC_SHARE_ORIGIN must be an HTTPS origin (HTTP is allowed on loopback)"
        );
        Ok(Self {
            url: url.origin().ascii_serialization(),
            host: host.to_owned(),
        })
    }

    fn matches(&self, authority: &Authority) -> bool {
        authority
            .host()
            .trim_end_matches('.')
            .eq_ignore_ascii_case(&self.host)
    }
}

pub(crate) fn on_public_host(private: Router, read: PgPool, origin: ShareOrigin) -> Router {
    let public = Router::new()
        .route("/a/{token}", get(raw))
        .fallback(|| async { ApiError::not_found() })
        .with_state(Public {
            read,
            permit: Arc::new(Semaphore::new(1)),
        })
        .layer(middleware::from_fn(public_headers));
    Router::new().fallback_service(service_fn(move |request: Request| {
        let host = request
            .headers()
            .get(header::HOST)
            .and_then(|host| host.to_str().ok())
            .and_then(|host| host.parse::<Authority>().ok());
        let authority = request.uri().authority();
        let is_public = host
            .as_ref()
            .into_iter()
            .chain(authority)
            .any(|value| origin.matches(value));
        let conflicting_host = is_public
            && host
                .as_ref()
                .into_iter()
                .chain(authority)
                .any(|value| !origin.matches(value));
        let router = if is_public {
            public.clone()
        } else {
            private.clone()
        };
        async move {
            if conflicting_host {
                return Ok(ApiError::not_found().into_response());
            }
            router.oneshot(request).await
        }
    }))
}

#[derive(Clone)]
struct Public {
    read: PgPool,
    permit: Arc<Semaphore>,
}

async fn raw(
    State(public): State<Public>,
    Path(token): Path<String>,
) -> Result<Response, ApiError> {
    let token = token.parse::<Uuid>().map_err(|_| ApiError::not_found())?;
    // Public requests cannot occupy both of the archive read connections.
    let _permit = public
        .permit
        .try_acquire()
        .map_err(|_| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "busy"))?;
    let body: Body = sqlx::query_as(
        "SELECT media_type, text_content, binary_content FROM artifacts WHERE share_token = $1",
    )
    .bind(token)
    .fetch_optional(&public.read)
    .await
    .map_err(ApiError::database("artifact.share.raw"))?
    .ok_or_else(ApiError::not_found)?;
    body.response()
}

async fn public_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    for (name, value) in [
        ("cache-control", "no-store"),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("x-robots-tag", "noindex, nofollow, noarchive"),
        ("strict-transport-security", "max-age=31536000"),
        (
            "content-security-policy",
            "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads; frame-ancestors 'none'",
        ),
    ] {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
    response
}

#[derive(Clone)]
struct Owner {
    read: PgPool,
    write: PgPool,
    origin: ShareOrigin,
}

pub(crate) fn owner_routes(read: PgPool, write: PgPool, origin: ShareOrigin) -> Router {
    Router::new()
        .route(
            "/api/artifacts/{id}/share",
            get(status).put(create).delete(revoke),
        )
        .with_state(Owner {
            read,
            write,
            origin,
        })
}

#[derive(Serialize)]
struct Link {
    token: Uuid,
    url: String,
}

#[derive(Serialize)]
struct Share {
    share: Option<Link>,
}

impl Owner {
    fn link(&self, token: Option<Uuid>) -> Json<Share> {
        Json(Share {
            share: token.map(|token| Link {
                token,
                url: format!("{}/a/{token}", self.origin.url),
            }),
        })
    }
}

async fn status(
    State(owner): State<Owner>,
    Path(id): Path<String>,
) -> Result<Json<Share>, ApiError> {
    let id = artifact_id(id)?;
    let token = sqlx::query_scalar("SELECT share_token FROM artifacts WHERE id = $1")
        .bind(id)
        .fetch_optional(&owner.read)
        .await
        .map_err(ApiError::database("artifact.share.status"))?
        .ok_or_else(ApiError::not_found)?;
    Ok(owner.link(token))
}

async fn create(
    State(owner): State<Owner>,
    Path(id): Path<String>,
) -> Result<Json<Share>, ApiError> {
    let id = artifact_id(id)?;
    let token = sqlx::query_scalar(
        "UPDATE artifacts SET share_token = coalesce(share_token, $2) WHERE id = $1 RETURNING share_token",
    )
    .bind(id)
    .bind(Uuid::new_v4())
    .fetch_optional(&owner.write)
    .await
    .map_err(ApiError::database("artifact.share.create"))?
    .ok_or_else(ApiError::not_found)?;
    Ok(owner.link(Some(token)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Revoke {
    token: Uuid,
}

async fn revoke(
    State(owner): State<Owner>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<Share>, ApiError> {
    let id = artifact_id(id)?;
    let Revoke { token } = request::json(request, 256).await?;
    let updated = sqlx::query(
        "UPDATE artifacts SET share_token = NULL WHERE id = $1 AND (share_token IS NULL OR share_token = $2)",
    )
    .bind(id)
    .bind(token)
    .execute(&owner.write)
    .await
    .map_err(ApiError::database("artifact.share.revoke"))?;
    if updated.rows_affected() == 0 {
        return Err(ApiError::new(StatusCode::CONFLICT, "share_changed"));
    }
    Ok(owner.link(None))
}

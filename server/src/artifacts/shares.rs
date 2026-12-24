use std::{net::IpAddr, sync::Arc, time::Duration};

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
use sqlx::{FromRow, PgPool};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    time,
};
use tower::{ServiceExt, service_fn};
use uuid::Uuid;

use super::{artifact_id, content::Body};
use crate::{
    error::ApiError,
    request::{self, Path},
};

mod images;
use images::ImageLinks;

/// Raw shares use a hostname that never serves the reader or machine API.
#[derive(Clone)]
pub struct ShareOrigin {
    url: String,
    host: String,
    reader_url: Option<String>,
}

impl ShareOrigin {
    pub fn new(value: &str) -> anyhow::Result<Self> {
        Self::parse(value).context("invalid PUBLIC_SHARE_ORIGIN")
    }

    pub fn with_reader(mut self, value: &str) -> anyhow::Result<Self> {
        let reader = Self::parse(value).context("invalid PUBLIC_SHARE_READER_ORIGIN")?;
        ensure!(
            self.host != reader.host,
            "PUBLIC_SHARE_READER_ORIGIN must use a different hostname from PUBLIC_SHARE_ORIGIN"
        );
        self.reader_url = Some(reader.url);
        Ok(self)
    }

    fn parse(value: &str) -> anyhow::Result<Self> {
        let url = reqwest::Url::parse(value)?;
        let host = url
            .host_str()
            .context("origin needs a host")?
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
            "expected an HTTPS origin (HTTP is allowed on loopback)"
        );
        Ok(Self {
            url: url.origin().ascii_serialization(),
            host: host.to_owned(),
            reader_url: None,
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
        .route("/a/{token}/image/{id}/{proof}", get(image))
        .fallback(|| async { ApiError::not_found() })
        .with_state(Public {
            read,
            permit: Arc::new(Semaphore::new(1)),
            origin: origin.clone(),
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
    origin: ShareOrigin,
}

impl Public {
    async fn permit(&self) -> Result<OwnedSemaphorePermit, ApiError> {
        // An HTML page can load several images concurrently. Queue briefly
        // without taking both of the archive read connections.
        time::timeout(Duration::from_secs(5), self.permit.clone().acquire_owned())
            .await
            .ok()
            .and_then(Result::ok)
            .ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "busy"))
    }
}

#[derive(FromRow)]
struct SharedBody {
    #[sqlx(flatten)]
    body: Body,
    revision: i64,
    secret: Uuid,
}

async fn raw(
    State(public): State<Public>,
    Path(token): Path<String>,
) -> Result<Response, ApiError> {
    let token = token.parse::<Uuid>().map_err(|_| ApiError::not_found())?;
    let permit = public.permit().await?;
    let SharedBody {
        mut body,
        revision,
        secret,
    } = sqlx::query_as(
        "SELECT media_type, text_content, binary_content, revision, secret \
         FROM artifacts CROSS JOIN artifact_share_key WHERE share_token = $1",
    )
    .bind(token)
    .fetch_optional(&public.read)
    .await
    .map_err(ApiError::database("artifact.share.raw"))?
    .ok_or_else(ApiError::not_found)?;
    if body.media_type == "text/html"
        && let Some(html) = &mut body.text_content
        && html.contains("/artifacts/")
    {
        let original = std::mem::take(html);
        let origin = public.origin.clone();
        // Large HTML documents should not block the async HTTP workers.
        *html = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            ImageLinks::new(secret, token, revision)
                .rewrite(&original, &origin)
                .unwrap_or(original)
        })
        .await
        .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal"))?;
    }
    body.response()
}

async fn image(
    State(public): State<Public>,
    Path((token, id, proof)): Path<(String, String, String)>,
) -> Result<Response, ApiError> {
    let token = token.parse::<Uuid>().map_err(|_| ApiError::not_found())?;
    let id = artifact_id(id).map_err(|_| ApiError::not_found())?;
    if proof.len() != images::PROOF_LEN {
        return Err(ApiError::not_found());
    }
    let _permit = public.permit().await?;
    let mut connection = public
        .read
        .acquire()
        .await
        .map_err(ApiError::database("artifact.share.image"))?;
    let (revision, secret) = sqlx::query_as(
        "SELECT revision, secret FROM artifacts CROSS JOIN artifact_share_key \
         WHERE share_token = $1 AND media_type = 'text/html'",
    )
    .bind(token)
    .fetch_optional(&mut *connection)
    .await
    .map_err(ApiError::database("artifact.share.image"))?
    .ok_or_else(ApiError::not_found)?;
    if !ImageLinks::new(secret, token, revision).verify(&id, &proof) {
        return Err(ApiError::not_found());
    }
    let body: Body = sqlx::query_as(
        "SELECT media_type, text_content, binary_content FROM artifacts \
         WHERE id = $1 AND media_type LIKE 'image/%'",
    )
    .bind(id)
    .fetch_optional(&mut *connection)
    .await
    .map_err(ApiError::database("artifact.share.image"))?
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

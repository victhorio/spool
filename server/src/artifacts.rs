//! Artifacts: documents agents publish for people to read. See docs/artifacts.md.

pub(crate) mod content;
pub(crate) mod library;
pub(crate) mod references;
pub(crate) mod retention;
pub(crate) mod shares;

use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, FromRow, PgPool};
use uuid::Uuid;

use crate::{error::ApiError, reference};

pub(crate) const MAX_SIZE: usize = 32 << 20;
const ID_ALPHABET: &[u8] = b"abcdefghijkmnpqrstuvwxyz23456789";

fn valid_artifact_id(id: &str) -> bool {
    id.len() == 16
        && id.starts_with("art_")
        && id.bytes().skip(4).all(|byte| ID_ALPHABET.contains(&byte))
}

/// No artifact has an ID of another form.
fn artifact_id(id: String) -> Result<String, ApiError> {
    if valid_artifact_id(&id) {
        Ok(id)
    } else {
        Err(ApiError::not_found())
    }
}

#[derive(FromRow)]
struct Row {
    id: String,
    title: String,
    media_type: String,
    revision: i64,
    size: i32,
    source_id: Uuid,
    source_alias: Option<String>,
    source_label: String,
    session_id: Option<String>,
    session_shared: bool,
    has_public_link: bool,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

const COLUMNS: &str = concat!(
    "SELECT a.id, a.title, a.media_type, a.revision, a.size, a.source_id, \
     s.alias AS source_alias, s.label AS source_label, a.session_id, ",
    reference::shared!("a"),
    " AS session_shared, a.created_at, a.updated_at"
);
const FROM: &str = " FROM artifacts a JOIN sources s ON s.id = a.source_id";
const PUBLIC_LINK: &str = ", a.share_token IS NOT NULL AS has_public_link";

impl Row {
    fn json(&self) -> Value {
        let source = self
            .source_alias
            .clone()
            .unwrap_or_else(|| self.source_id.to_string());
        json!({
            "id": self.id,
            "title": self.title,
            "type": self.media_type,
            "revision": self.revision.to_string(),
            "has_public_link": self.has_public_link,
            "size": self.size,
            "source": source,
            "source_id": self.source_id,
            "source_label": self.source_label,
            "session": self.session_id.as_ref().map(|session| {
                reference::format(self.source_id, self.source_alias.as_deref(), session, self.session_shared)
            }),
            "session_id": self.session_id,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        })
    }
}

#[derive(FromRow)]
struct Expired {
    #[sqlx(flatten)]
    row: Row,
    expired_at: DateTime<Utc>,
}

async fn expired(pool: &PgPool, id: &str) -> Result<Value, ApiError> {
    let expired: Expired = sqlx::query_as(AssertSqlSafe(format!(
        "{COLUMNS}, false AS has_public_link, a.expired_at \
         FROM expired_artifacts a JOIN sources s ON s.id = a.source_id WHERE a.id = $1"
    )))
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(ApiError::database("artifact.expired"))?
    .ok_or_else(ApiError::not_found)?;
    let mut metadata = expired.row.json();
    metadata["expired_at"] = json!(expired.expired_at);
    Ok(metadata)
}

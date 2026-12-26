use anyhow::bail;
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{artifacts::retention::begin_write, auth, delivery, reference::valid_id};

pub use crate::artifacts::retention::preview as preview_artifact_retention;

#[derive(Serialize)]
pub struct Credential {
    pub source_id: Uuid,
    pub token: String,
}

pub async fn add_source(pool: &PgPool, label: &str) -> anyhow::Result<Credential> {
    if label.trim().is_empty() || label.len() > 256 || label.contains('\0') {
        bail!("label must be nonempty, at most 256 bytes, and contain no NUL");
    }
    let source_id = Uuid::new_v4();
    let (token, hash) = auth::issue(source_id);
    sqlx::query("INSERT INTO sources (id, label, token_hash) VALUES ($1, $2, $3)")
        .bind(source_id)
        .bind(label)
        .bind(hash)
        .execute(pool)
        .await?;
    Ok(Credential { source_id, token })
}

pub async fn rotate_source(pool: &PgPool, source_id: Uuid) -> anyhow::Result<Credential> {
    let (token, hash) = auth::issue(source_id);
    let updated =
        sqlx::query("UPDATE sources SET token_hash = $2 WHERE id = $1 AND revoked_at IS NULL")
            .bind(source_id)
            .bind(hash)
            .execute(pool)
            .await?
            .rows_affected();
    if updated == 0 {
        bail!("source not found or revoked");
    }
    Ok(Credential { source_id, token })
}

pub async fn revoke_source(pool: &PgPool, source_id: Uuid) -> anyhow::Result<()> {
    let mut tx = pool.begin().await?;
    let updated =
        sqlx::query("UPDATE sources SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1")
            .bind(source_id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
    if updated == 0 {
        bail!("source not found");
    }
    delivery::cancel_pending(&mut tx, source_id, None).await?;
    tx.commit().await?;
    Ok(())
}

pub async fn purge_session(pool: &PgPool, source: Uuid, session: &str) -> anyhow::Result<i64> {
    if !valid_id(session) {
        bail!("invalid session ID");
    }
    let mut tx = begin_write(pool).await?;
    delivery::cancel_pending(&mut tx, source, Some(session)).await?;
    let created = sqlx::query(
        "INSERT INTO sessions (source_id, session_id, revision, format, deleted_at) \
         VALUES ($1, $2, next_archive_revision(0), 'opencode.v2', now()) ON CONFLICT (source_id, session_id) DO NOTHING",
    )
    .bind(source)
    .bind(session)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        == 1;
    let revision: i64 = sqlx::query_scalar(
        "SELECT CASE WHEN $3 THEN revision ELSE next_archive_revision(revision) END \
         FROM sessions WHERE source_id = $1 AND session_id = $2 FOR UPDATE",
    )
    .bind(source)
    .bind(session)
    .bind(created)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM artifacts WHERE source_id = $1 AND session_id = $2")
        .bind(source)
        .bind(session)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM expired_artifacts WHERE source_id = $1 AND session_id = $2")
        .bind(source)
        .bind(session)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM messages WHERE source_id = $1 AND session_id = $2")
        .bind(source)
        .bind(session)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE sessions SET revision = $3, info = NULL, info_sha256 = NULL, \
         retrieval_title = NULL, repository = NULL, activity = NULL, parent_id = NULL, \
         archive_title = NULL, archive_activity = NULL, fork_id = NULL, \
         deleted_at = COALESCE(deleted_at, now()), received_at = now() \
         WHERE source_id = $1 AND session_id = $2",
    )
    .bind(source)
    .bind(session)
    .bind(revision)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(revision)
}

pub async fn purge_artifact(pool: &PgPool, id: &str) -> anyhow::Result<()> {
    let mut tx = begin_write(pool).await?;
    let deleted = sqlx::query("DELETE FROM artifacts WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    let expired = sqlx::query("DELETE FROM expired_artifacts WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if deleted + expired == 0 {
        bail!("artifact not found");
    }
    tx.commit().await?;
    Ok(())
}

use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::{AssertSqlSafe, FromRow, PgConnection, PgPool, Postgres, Transaction};
use tokio::time::{self, MissedTickBehavior};

use super::references;

const BATCH: i64 = 100;
const LOCK: &str = "187394170, 10";
const PENDING: &str = "SELECT EXISTS (SELECT 1 FROM artifact_reference_backfill)";

const ELIGIBLE: &str = "
    FROM artifacts a
    LEFT JOIN artifact_owner owner ON owner.artifact_id = a.id
    CROSS JOIN LATERAL (SELECT greatest(owner.grace_until, CASE
        WHEN owner.last_opened_at IS NULL THEN a.created_at + interval '48 hours'
        ELSE owner.last_opened_at + interval '1440 hours'
    END) AS expires_at) expiry
    WHERE a.share_token IS NULL
      AND a.created_at <= now() - interval '48 hours'
      AND NOT coalesce(owner.favorite, false)
      AND expiry.expires_at <= now()
      AND (a.media_type NOT LIKE 'image/%' OR NOT EXISTS (
          SELECT 1 FROM artifact_image_references ref WHERE ref.image_id = a.id
      ))";

#[derive(FromRow, Serialize)]
struct Candidate {
    id: String,
    title: String,
    expires_at: DateTime<Utc>,
}

#[derive(Serialize)]
pub struct RetentionPreview {
    references_pending: bool,
    eligible: Vec<Candidate>,
    more: bool,
}

pub async fn preview(pool: &PgPool) -> anyhow::Result<RetentionPreview> {
    let mut tx = pool.begin_with(crate::CONSISTENT_READ).await?;
    let references_pending = sqlx::query_scalar(PENDING).fetch_one(&mut *tx).await?;
    let mut eligible = if references_pending {
        Vec::new()
    } else {
        candidates(&mut tx, BATCH + 1, false).await?
    };
    tx.commit().await?;
    let more = eligible.len() > BATCH as usize;
    eligible.truncate(BATCH as usize);
    Ok(RetentionPreview {
        references_pending,
        eligible,
        more,
    })
}

/// Hold the shared sweep lock before changing content, references or expired IDs.
pub(crate) async fn begin_write(pool: &PgPool) -> Result<Transaction<'_, Postgres>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query(AssertSqlSafe(format!(
        "SELECT pg_advisory_xact_lock_shared({LOCK})"
    )))
    .execute(&mut *tx)
    .await?;
    Ok(tx)
}

async fn backfill_one(pool: &PgPool) -> Result<bool, sqlx::Error> {
    let mut tx = begin_write(pool).await?;
    // Edits and backfill take the document lock before touching its references.
    let found: Option<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT a.id, a.media_type, a.text_content FROM artifact_reference_backfill pending \
         JOIN artifacts a ON a.id = pending.document_id \
         ORDER BY a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED",
    )
    .fetch_optional(&mut *tx)
    .await?;
    let Some((id, media_type, text)) = found else {
        tx.rollback().await?;
        return Ok(false);
    };
    references::update(
        &mut tx,
        &id,
        &media_type,
        text.as_deref().unwrap_or_default(),
    )
    .await?;
    tx.commit().await?;
    Ok(true)
}

async fn candidates(
    connection: &mut PgConnection,
    limit: i64,
    lock: bool,
) -> Result<Vec<Candidate>, sqlx::Error> {
    let locking = if lock {
        " FOR UPDATE OF a SKIP LOCKED"
    } else {
        ""
    };
    sqlx::query_as(AssertSqlSafe(format!(
        "SELECT a.id, a.title, expiry.expires_at {ELIGIBLE} \
         ORDER BY a.created_at, a.id LIMIT $1{locking}"
    )))
    .bind(limit)
    .fetch_all(connection)
    .await
}

async fn sweep(pool: &PgPool) -> anyhow::Result<u64> {
    let mut tx = pool.begin().await?;
    let locked: bool = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT pg_try_advisory_xact_lock({LOCK})"
    )))
    .fetch_one(&mut *tx)
    .await?;
    if !locked
        || sqlx::query_scalar::<_, bool>(PENDING)
            .fetch_one(&mut *tx)
            .await?
    {
        tx.rollback().await?;
        return Ok(0);
    }
    let ids: Vec<_> = candidates(&mut tx, BATCH, true)
        .await?
        .into_iter()
        .map(|candidate| candidate.id)
        .collect();
    let mut deleted = 0;
    if !ids.is_empty() {
        // A favorite or visit committed while acquiring a candidate's lock
        // may not have been visible to the first query's snapshot.
        deleted = sqlx::query(AssertSqlSafe(format!(
            "WITH expired AS (\
                 DELETE FROM artifacts WHERE id IN (SELECT a.id {ELIGIBLE} AND a.id = ANY($1)) \
                 RETURNING id, title, media_type, revision, size, source_id, session_id, created_at, updated_at\
             ) INSERT INTO expired_artifacts \
                 (id, title, media_type, revision, size, source_id, session_id, created_at, updated_at, expired_at) \
             SELECT expired.*, now() FROM expired"
        )))
        .bind(ids)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    }
    tx.commit().await?;
    Ok(deleted)
}

pub async fn maintain(pool: PgPool) {
    let mut ticks = time::interval(Duration::from_secs(60));
    ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        ticks.tick().await;
        if let Err(error) = maintenance_pass(&pool).await {
            eprintln!("Artifact maintenance failed: {error}");
        }
    }
}

async fn maintenance_pass(pool: &PgPool) -> anyhow::Result<()> {
    for _ in 0..16 {
        if !backfill_one(pool).await? {
            break;
        }
    }
    let deleted = sweep(pool).await?;
    if deleted > 0 {
        println!(
            "{}",
            serde_json::json!({"event": "artifact_retention_sweep", "deleted": deleted})
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests;

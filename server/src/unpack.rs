//! Offline recovery. One verified message per transaction. An interruption
//! leaves earlier restorations committed and the remaining frames intact.
use anyhow::{Context, ensure};
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::detail;

#[derive(Default, Serialize)]
pub struct Report {
    pub converted: u32,
    pub invalid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_error: Option<String>,
}

#[derive(FromRow)]
struct Message {
    source_id: Uuid,
    session_id: String,
    message_id: String,
    payload_hash: Vec<u8>,
    detail: Vec<u8>,
}

impl Message {
    fn verify(&self) -> anyhow::Result<detail::Decoded> {
        let decoded = detail::decode(&self.detail)?;
        ensure!(
            Sha256::digest(decoded.payload().as_bytes()).as_slice() == self.payload_hash,
            "payload SHA-256 mismatch"
        );
        ensure!(!decoded.text().contains('\0'), "invalid rendering");
        Ok(decoded)
    }
}

pub async fn run(pool: &PgPool, limit: u32) -> anyhow::Result<Report> {
    let mut report = Report::default();
    let mut after = (Uuid::nil(), String::new(), String::new());
    while report.converted < limit {
        let mut tx = pool.begin().await?;
        // Lock the session as snapshot and purge do. Skip busy sessions, and
        // advance past invalid rows without counting them against the limit.
        let row = sqlx::query_as::<_, Message>(
            "SELECT source_id, session_id, message_id, payload_hash, detail
             FROM messages m JOIN sessions s USING (source_id, session_id)
             WHERE (source_id, session_id, message_id) > ($1, $2, $3)
               AND detail IS NOT NULL AND s.deleted_at IS NULL
             ORDER BY source_id, session_id, message_id LIMIT 1
             FOR UPDATE OF s, m SKIP LOCKED",
        )
        .bind(after.0)
        .bind(&after.1)
        .bind(&after.2)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(row) = row else {
            tx.commit().await?;
            break;
        };
        match row.verify() {
            Ok(decoded) => {
                sqlx::query(
                    "UPDATE messages SET payload = $4::json, retrieval_text = $5, detail = NULL
                     WHERE source_id = $1 AND session_id = $2 AND message_id = $3",
                )
                .bind(row.source_id)
                .bind(&row.session_id)
                .bind(&row.message_id)
                .bind(decoded.payload())
                .bind(decoded.text())
                .execute(&mut *tx)
                .await
                .context("restore verified message")?;
                report.converted += 1;
            }
            Err(error) => {
                report.invalid += 1;
                report.first_error.get_or_insert_with(|| {
                    format!(
                        "{}/{}/{}: {error:#}",
                        row.source_id, row.session_id, row.message_id
                    )
                });
            }
        }
        tx.commit().await?;
        after = (row.source_id, row.session_id, row.message_id);
    }
    Ok(report)
}

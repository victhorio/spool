use futures_util::TryStreamExt;
use serde::Deserialize;
use serde_json::value::RawValue;
use sqlx::PgPool;
use uuid::Uuid;

use crate::reference::valid_id;

/// Only explicit parent IDs imply lineage. A fork has its own history.
pub(crate) fn parent_id(session: &str, info: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Ids<'a> {
        #[serde(borrow, rename = "parentID")]
        parent: Option<&'a RawValue>,
    }

    let parent = serde_json::from_str::<Ids>(info).ok()?.parent?;
    let id = serde_json::from_str::<String>(parent.get()).ok()?;
    (valid_id(&id) && id != session && !id.contains('/') && id != "." && id != "..").then_some(id)
}

/// Migration 13 marks existing rows with an empty ID. Read only session metadata;
/// even an unrelated escaped NUL can make PostgreSQL JSON extraction fail.
pub(crate) async fn backfill(pool: &PgPool) -> Result<(), sqlx::Error> {
    loop {
        let mut tx = pool.begin().await?;
        let mut rows = sqlx::query_as::<_, (Uuid, String, Option<String>)>(
            "SELECT source_id, session_id, info::text FROM sessions \
             WHERE parent_id = '' AND deleted_at IS NULL LIMIT 256 FOR UPDATE",
        )
        .fetch(&mut *tx);
        let mut sources = Vec::new();
        let mut sessions = Vec::new();
        let mut parents = Vec::new();
        while let Some((source, id, info)) = rows.try_next().await? {
            parents.push(info.and_then(|info| parent_id(&id, &info)));
            sessions.push(id);
            sources.push(source);
        }
        drop(rows);
        if sessions.is_empty() {
            return tx.commit().await;
        }
        sqlx::query(
            "UPDATE sessions s SET parent_id = b.parent \
             FROM unnest($1::uuid[], $2::text[], $3::text[]) b(source, id, parent) \
             WHERE s.source_id = b.source AND s.session_id = b.id",
        )
        .bind(sources)
        .bind(sessions)
        .bind(parents)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
    }
}

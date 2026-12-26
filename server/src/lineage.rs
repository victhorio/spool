use futures_util::TryStreamExt;
use serde::Deserialize;
use serde_json::value::RawValue;
use sqlx::PgPool;
use uuid::Uuid;

use crate::reference::valid_id;

#[derive(Default, Deserialize)]
pub(crate) struct Metadata<'a> {
    #[serde(borrow)]
    title: Option<&'a RawValue>,
    location: Option<&'a RawValue>,
    time: Option<&'a RawValue>,
    #[serde(rename = "parentID")]
    parent: Option<&'a RawValue>,
    fork: Option<&'a RawValue>,
}

impl<'a> Metadata<'a> {
    pub(crate) fn parse(info: &'a str) -> Self {
        serde_json::from_str(info).unwrap_or_default()
    }

    pub(crate) fn title(&self) -> Option<String> {
        self.title
            .and_then(|title| serde_json::from_str(title.get()).ok())
    }

    pub(crate) fn archive_title(&self, id: &str) -> String {
        let mut title = self
            .title()
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| id.to_owned());
        title.truncate(title.floor_char_boundary(4096));
        if title.contains('\0') {
            title = title.replace('\0', "\\u0000");
            title.truncate(title.floor_char_boundary(4096));
        }
        title
    }

    pub(crate) fn activity(&self) -> Option<i64> {
        #[derive(Deserialize)]
        struct Time {
            updated: Option<f64>,
        }
        let time: Time = serde_json::from_str(self.time?.get()).ok()?;
        time.updated
            .filter(|value| value.is_finite() && value.abs() <= 8.64e15)
            .map(|value| value as i64)
    }

    pub(crate) fn directory(&self) -> Option<String> {
        #[derive(Deserialize)]
        struct Location {
            directory: Option<String>,
        }
        serde_json::from_str::<Location>(self.location?.get())
            .ok()?
            .directory
    }

    pub(crate) fn fork_id(&self, session: &str) -> Option<String> {
        #[derive(Deserialize)]
        struct Fork {
            #[serde(rename = "sessionID")]
            session: String,
        }
        let fork: Fork = serde_json::from_str(self.fork?.get()).ok()?;
        related_id(session, fork.session)
    }
}

fn related_id(session: &str, id: String) -> Option<String> {
    (valid_id(&id) && id != session && !id.contains('/') && id != "." && id != "..").then_some(id)
}

/// Only explicit parent IDs imply lineage. A fork has its own history.
pub(crate) fn parent_id(session: &str, info: &str) -> Option<String> {
    let parent = Metadata::parse(info).parent?;
    let id = serde_json::from_str::<String>(parent.get()).ok()?;
    related_id(session, id)
}

pub(crate) async fn backfill_metadata_page(pool: &PgPool) -> Result<bool, sqlx::Error> {
    let rows: Vec<(Uuid, String, i64, String)> = sqlx::query_as(
        "SELECT source_id,session_id,revision,info::text FROM sessions \
         WHERE deleted_at IS NULL AND archive_title IS NULL ORDER BY source_id,session_id LIMIT 256",
    ).fetch_all(pool).await?;
    if rows.is_empty() {
        return Ok(false);
    }
    let mut sql = sqlx::QueryBuilder::new(
        "UPDATE sessions s SET archive_title=p.title,archive_activity=p.activity,fork_id=p.fork FROM (",
    );
    sql.push_values(&rows, |mut values, (source, id, revision, info)| {
        let metadata = Metadata::parse(info);
        values
            .push_bind(source)
            .push_bind(id)
            .push_bind(revision)
            .push_bind(metadata.archive_title(id))
            .push_bind(metadata.activity())
            .push_bind(metadata.fork_id(id));
    });
    sql.push(") p(source,id,revision,title,activity,fork) WHERE \
        (s.source_id,s.session_id,s.revision)=(p.source,p.id,p.revision) AND s.archive_title IS NULL");
    sql.build().execute(pool).await?;
    Ok(true)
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

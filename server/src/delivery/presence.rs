use serde::Serialize;
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::{error::ApiError, reference::SourceName};

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(i16)]
pub(super) enum Protocol {
    Legacy = 1,
    Typed = 2,
}

macro_rules! online {
    () => {
        "p.polled_at > now() - interval '60 seconds'"
    };
}
pub(crate) use online;

macro_rules! status {
    () => {
        concat!(
            "CASE WHEN s.format = 'opencode.v2' AND sources.revoked_at IS NULL THEN \
             coalesce((SELECT CASE WHEN s.session_id = ANY(p.running) THEN 'running' ELSE 'idle' END \
             FROM machine_presence p WHERE p.source_id = s.source_id AND ",
            crate::delivery::online!(),
            "), 'offline') ELSE 'offline' END"
        )
    };
}
pub(crate) use status;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub(crate) enum Status {
    Running,
    Idle,
    Offline,
}

pub(super) async fn heartbeat(
    pool: &PgPool,
    source: Uuid,
    protocol: Protocol,
    running: &[String],
    starts_enabled: bool,
    model_selection: bool,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO machine_presence (source_id, protocol, running, starts_enabled, model_selection) VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (source_id) DO UPDATE SET polled_at = now(), protocol = $2, running = $3, starts_enabled = $4, model_selection = $5",
    )
    .bind(source)
    .bind(protocol as i16)
    .bind(running)
    .bind(starts_enabled)
    .bind(model_selection)
    .execute(pool)
    .await
    .map_err(ApiError::database("delivery.heartbeat"))?;
    Ok(())
}

#[derive(FromRow)]
pub(super) struct Machine {
    pub id: Uuid,
    pub alias: Option<String>,
    pub online: bool,
    pub protocol: Option<i16>,
    pub starts_enabled: bool,
    pub model_selection: bool,
}

pub(super) async fn machines(
    pool: &PgPool,
    except: Option<Uuid>,
    machine: Option<SourceName<'_>>,
) -> Result<Vec<Machine>, ApiError> {
    let (id, alias) = match machine {
        Some(SourceName::Id(id)) => (Some(id), None),
        Some(SourceName::Alias(alias)) => (None, Some(alias)),
        None => (None, None),
    };
    sqlx::query_as(concat!(
        "SELECT s.id, s.alias, coalesce(",
        online!(),
        ", false) AS online, \
         p.protocol, coalesce(p.starts_enabled, false) AS starts_enabled, coalesce(p.model_selection, false) AS model_selection \
         FROM sources s LEFT JOIN machine_presence p ON p.source_id = s.id \
         WHERE s.revoked_at IS NULL AND s.id IS DISTINCT FROM $1 \
         AND (CASE WHEN $2::uuid IS NOT NULL THEN s.id = $2 \
                   WHEN $3::text IS NOT NULL THEN s.alias = $3 \
                   ELSE p.source_id IS NOT NULL END) \
         ORDER BY online DESC, coalesce(s.alias, s.id::text) LIMIT 51",
    ))
    .bind(except)
    .bind(id)
    .bind(alias)
    .fetch_all(pool)
    .await
    .map_err(ApiError::database("delivery.machines"))
}

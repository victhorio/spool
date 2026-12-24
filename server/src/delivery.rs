//! Short-lived delivery to an OpenCode machine. Archive capture is independent of delivery.

mod http;
mod presence;
#[cfg(test)]
mod tests;

use std::{sync::Arc, time::Duration};

use axum::http::StatusCode;
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, PgConnection, PgPool, types::Json as DbJson};
use tokio::{
    sync::Notify,
    time::{self, Instant, MissedTickBehavior},
};
use uuid::Uuid;

use crate::{
    error::ApiError,
    reference::{self, Named, Reference, SourceName, valid_id},
};
use presence::Protocol;

pub(crate) use http::{machine_routes, reader_routes};
pub(crate) use presence::{Status, online, status};

const POLL_WAIT: Duration = Duration::from_secs(25);
const START_WAIT: Duration = Duration::from_secs(12);
const RETRY_SECONDS: f64 = 5.0;
const BATCH: i64 = 5;
const MAX_TEXT: usize = 64 * 1024;
const MAX_DIRECTORY: usize = 4096;
const SUBMIT_AGE: TimeDelta = TimeDelta::hours(1);
const CLOCK_SKEW: TimeDelta = TimeDelta::minutes(5);
// Keep SQL windows in one place, including the recent-start address book.
macro_rules! delivery_age {
    () => {
        "interval '10 minutes'"
    };
}
macro_rules! receipt_age {
    () => {
        "interval '65 minutes'"
    }; // SUBMIT_AGE + CLOCK_SKEW
}

#[derive(Clone)]
pub(crate) struct Mailbox {
    pool: PgPool,
    sent: Arc<Notify>,
    completed: Arc<Notify>,
}

#[derive(Clone, Copy)]
struct Tracked {
    id: Uuid,
    fingerprint: [u8; 32],
}

impl Tracked {
    fn new(id: Uuid, kind: Kind, request: &impl Serialize) -> Self {
        let mut hash = Sha256::new();
        hash.update(kind.name().as_bytes());
        hash.update(serde_json::to_vec(request).expect("serializable request"));
        Self {
            id,
            fingerprint: hash.finalize().into(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
enum Kind {
    Message,
    Start,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Message => "message",
            Self::Start => "start",
        }
    }
}

enum Command<'a> {
    Message {
        session: &'a str,
        text: &'a str,
    },
    Start {
        session: &'a str,
        directory: Option<&'a str>,
        model: Option<&'a str>,
        text: &'a str,
    },
}

type Sender<'a> = (Uuid, &'a str);

#[derive(FromRow)]
struct Target {
    source_id: Uuid,
    alias: Option<String>,
    session_id: String,
    status: Status,
}

impl Named for Target {
    fn name(&self) -> (Uuid, Option<&str>, &str) {
        (self.source_id, self.alias.as_deref(), &self.session_id)
    }
}

enum Enqueue {
    Queued,
    Unavailable,
    Purged,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Acknowledgement {
    id: Uuid,
    result: Outcome,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
enum Outcome {
    Accepted,
    Failed { code: Failure },
    Uncertain { code: Failure },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Failure {
    StartDisabled,
    ModelUnavailable,
    DirectoryUnavailable,
    DirectoryChanged,
    SessionNotFound,
    OpenCodeRejected,
    OpenCodeOutcomeUnknown,
}

#[derive(FromRow)]
struct Pending {
    id: Uuid,
    kind: Kind,
    session_id: String,
    directory: Option<String>,
    model: Option<String>,
    text: String,
    sender_session_id: Option<String>,
    sender_name: Option<String>,
    replayed: bool,
    expires_in_ms: i64,
}

#[derive(FromRow)]
struct Receipt {
    id: Uuid,
    source_id: Uuid,
    alias: Option<String>,
    session_id: String,
    kind: Kind,
    state: String,
    failure: Option<String>,
    fingerprint: Option<Vec<u8>>,
}

impl Mailbox {
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            sent: Arc::new(Notify::new()),
            completed: Arc::new(Notify::new()),
        }
    }

    async fn target(&self, session: &str) -> Result<Target, ApiError> {
        // Both sets must use a single snapshot: capture can make a recent
        // start archived at any moment. Only a missing row permits fallback.
        const ADDRESSES: &str = concat!(
            " FROM (SELECT source_id, session_id, format FROM sessions WHERE deleted_at IS NULL \
             UNION ALL \
             SELECT d.source_id, d.session_id, 'opencode.v2' FROM deliveries d \
             WHERE d.kind = 'start' AND d.outcome = 'accepted' AND d.created_at > now() - ",
            receipt_age!(),
            " AND NOT EXISTS (SELECT 1 FROM sessions a WHERE a.source_id = d.source_id AND a.session_id = d.session_id)) \
             s JOIN sources ON sources.id = s.source_id WHERE true",
        );
        Reference::parse(session)?
            .resolve_from(
                concat!(
                    "SELECT s.source_id, sources.alias, s.session_id, ",
                    status!(),
                    " AS status"
                ),
                ADDRESSES,
                &self.pool,
            )
            .await
    }

    async fn legacy_message(
        &self,
        session: &str,
        text: &str,
        sender: Option<Sender<'_>>,
    ) -> Result<(Uuid, Status), ApiError> {
        let target = self.target(session).await?;
        if target.status == Status::Offline {
            return Err(conflict("session_offline"));
        }
        let id = Uuid::new_v4();
        let command = Command::Message {
            session: &target.session_id,
            text,
        };
        match self
            .enqueue(id, target.source_id, command, sender, None)
            .await?
        {
            Enqueue::Queued => Ok((id, target.status)),
            Enqueue::Purged => Err(ApiError::not_found()),
            Enqueue::Unavailable => Err(conflict("session_offline")),
        }
    }

    async fn message(
        &self,
        tracked: Tracked,
        session: &str,
        text: &str,
        sender: Sender<'_>,
    ) -> Result<Receipt, ApiError> {
        if let Some(receipt) = self.replay(tracked, sender.0).await? {
            return Ok(receipt);
        }
        validate_request_age(tracked.id)?;
        let target = self.target(session).await?;
        if target.status == Status::Offline {
            return Err(conflict("session_offline"));
        }
        let command = Command::Message {
            session: &target.session_id,
            text,
        };
        self.enqueue_tracked(
            tracked,
            target.source_id,
            command,
            sender,
            "session_offline",
        )
        .await?;
        self.receipt(sender.0, tracked.id).await
    }

    async fn start(
        &self,
        tracked: Tracked,
        machine: SourceName<'_>,
        directory: Option<&str>,
        model: Option<&str>,
        text: &str,
        sender: Sender<'_>,
    ) -> Result<Receipt, ApiError> {
        if self.replay(tracked, sender.0).await?.is_none() {
            validate_request_age(tracked.id)?;
            let machine = presence::machines(&self.pool, None, Some(machine))
                .await?
                .pop()
                .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "machine_not_found"))?;
            if machine.id == sender.0 {
                return Err(conflict("same_machine"));
            }
            if !machine.online {
                return Err(conflict("machine_offline"));
            }
            if machine.protocol != Some(Protocol::Typed as i16) {
                return Err(conflict("start_unsupported"));
            }
            if !machine.starts_enabled {
                return Err(conflict("start_disabled"));
            }
            if model.is_some() && !machine.model_selection {
                return Err(conflict("model_selection_unsupported"));
            }
            let session = format!("ses_spool_{}", tracked.id.simple());
            let command = Command::Start {
                session: &session,
                directory,
                model,
                text,
            };
            self.enqueue_tracked(tracked, machine.id, command, sender, "target_unavailable")
                .await?;
        }
        let deadline = Instant::now() + START_WAIT;
        loop {
            let completed = self.completed.notified();
            tokio::pin!(completed);
            completed.as_mut().enable();
            let receipt = self.receipt(sender.0, tracked.id).await?;
            if receipt.state != "queued" {
                return Ok(receipt);
            }
            if time::timeout_at(deadline, completed).await.is_err() {
                return self.receipt(sender.0, tracked.id).await;
            }
        }
    }

    async fn enqueue_tracked(
        &self,
        tracked: Tracked,
        destination: Uuid,
        command: Command<'_>,
        sender: Sender<'_>,
        unavailable: &'static str,
    ) -> Result<(), ApiError> {
        let outcome = self
            .enqueue(
                tracked.id,
                destination,
                command,
                Some(sender),
                Some(&tracked.fingerprint),
            )
            .await?;
        match outcome {
            Enqueue::Queued => return Ok(()),
            Enqueue::Unavailable | Enqueue::Purged => {
                if self.replay(tracked, sender.0).await?.is_some() {
                    return Ok(());
                }
            }
        }
        Err(match outcome {
            Enqueue::Purged => ApiError::new(StatusCode::GONE, "session_purged"),
            _ => conflict(unavailable),
        })
    }

    async fn enqueue(
        &self,
        id: Uuid,
        destination: Uuid,
        command: Command<'_>,
        sender: Option<Sender<'_>>,
        fingerprint: Option<&[u8]>,
    ) -> Result<Enqueue, ApiError> {
        let (kind, session, directory, model, text) = match command {
            Command::Message { session, text } => (Kind::Message, session, None, None, text),
            Command::Start {
                session,
                directory,
                model,
                text,
            } => (Kind::Start, session, directory, model, text),
        };
        let mut keys = vec![session_lock(destination, session)];
        if let Some((source, session)) = sender {
            keys.push(session_lock(source, session));
        }
        keys.sort_unstable();
        keys.dedup();
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(ApiError::database("delivery.enqueue"))?;
        for key in keys {
            sqlx::query("SELECT pg_advisory_xact_lock_shared($1)")
                .bind(key)
                .execute(&mut *tx)
                .await
                .map_err(ApiError::database("delivery.enqueue_lock"))?;
        }
        let (sender_source, sender_session) = sender.unzip();
        let purged: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM sessions WHERE deleted_at IS NOT NULL \
             AND ((source_id, session_id) = ($1, $2) OR (source_id, session_id) = ($3, $4)))",
        )
        .bind(destination)
        .bind(session)
        .bind(sender_source)
        .bind(sender_session)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::database("delivery.enqueue_check"))?;
        if purged {
            return Ok(Enqueue::Purged);
        }
        // Hold both credentials through commit so revocation sees any new work.
        let inserted = sqlx::query(concat!(
            "INSERT INTO deliveries (id, source_id, session_id, text, sender_source_id, sender_session_id, kind, directory, fingerprint, model) \
             SELECT $1, p.source_id, $3, $4, $5, $6, $7, $8, $9, $10 FROM machine_presence p \
             JOIN sources s ON s.id = p.source_id JOIN sources sender ON sender.id = coalesce($5, s.id) \
             WHERE p.source_id = $2 AND s.revoked_at IS NULL AND sender.revoked_at IS NULL \
             AND ", online!(), " AND ($7 = 'message' OR p.starts_enabled) \
             AND ($10::text IS NULL OR p.model_selection) \
             FOR SHARE OF s, sender \
             ON CONFLICT (id) DO NOTHING",
        ))
        .bind(id)
        .bind(destination)
        .bind(session)
        .bind(text)
        .bind(sender_source)
        .bind(sender_session)
        .bind(kind)
        .bind(directory)
        .bind(fingerprint)
        .bind(model)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::database("delivery.enqueue"))?
        .rows_affected() > 0;
        tx.commit()
            .await
            .map_err(ApiError::database("delivery.enqueue_commit"))?;
        if inserted {
            self.sent.notify_waiters();
            Ok(Enqueue::Queued)
        } else {
            Ok(Enqueue::Unavailable)
        }
    }

    async fn acknowledge(
        &self,
        source: Uuid,
        outcomes: &[Acknowledgement],
    ) -> Result<(), ApiError> {
        if outcomes.is_empty() {
            return Ok(());
        }
        sqlx::query(
            "WITH acknowledged AS (SELECT d.id, o.result FROM deliveries d \
             JOIN jsonb_to_recordset($2) AS o(id uuid, result jsonb) USING (id) \
             WHERE d.source_id = $1 AND d.offered_protocol = $3 AND d.outcome IS NULL \
             ORDER BY d.id FOR UPDATE OF d) \
             UPDATE deliveries d SET outcome = a.result->>'state', failure = a.result->>'code', \
             text = NULL, directory = NULL, model = NULL FROM acknowledged a WHERE d.id = a.id",
        )
        .bind(source)
        .bind(DbJson(outcomes))
        .bind(Protocol::Typed as i16)
        .execute(&self.pool)
        .await
        .map_err(ApiError::database("delivery.ack"))?;
        self.completed.notify_waiters();
        Ok(())
    }

    async fn acknowledge_legacy(&self, source: Uuid, ids: &[Uuid]) -> Result<(), ApiError> {
        if ids.is_empty() {
            return Ok(());
        }
        sqlx::query(
            "WITH acknowledged AS (SELECT id FROM deliveries WHERE source_id = $1 \
             AND id = ANY($2) AND kind = 'message' AND offered_protocol = $3 AND outcome IS NULL \
             ORDER BY id FOR UPDATE) \
             UPDATE deliveries d SET outcome = 'legacy_acknowledged', text = NULL \
             FROM acknowledged WHERE d.id = acknowledged.id",
        )
        .bind(source)
        .bind(ids)
        .bind(Protocol::Legacy as i16)
        .execute(&self.pool)
        .await
        .map_err(ApiError::database("delivery.legacy_ack"))?;
        Ok(())
    }

    async fn collect(
        &self,
        source: Uuid,
        protocol: Protocol,
        model_selection: bool,
    ) -> Result<Vec<Pending>, ApiError> {
        let deadline = Instant::now() + POLL_WAIT;
        loop {
            let sent = self.sent.notified();
            tokio::pin!(sent);
            sent.as_mut().enable();
            // Pin work to the first protocol that sees it. Legacy plugins
            // can't distinguish an already submitted prompt from a new one.
            // Check this poll's capabilities: an older poll may outlive an upgrade.
            let pending: Vec<Pending> = sqlx::query_as(concat!(
                "WITH pending AS (SELECT d.id, d.offered_protocol IS NOT NULL AS replayed \
                 FROM deliveries d JOIN machine_presence p USING (source_id) \
                 JOIN sources s ON s.id = d.source_id \
                 WHERE d.source_id = $1 AND p.protocol = $2 AND s.revoked_at IS NULL \
                 AND NOT EXISTS (SELECT FROM sources WHERE id = d.sender_source_id AND revoked_at IS NOT NULL) \
                 AND (d.offered_protocol IS NULL OR d.offered_protocol = $2) \
                 AND (d.offered_at IS NULL OR d.offered_at <= now() - make_interval(secs => $4)) \
                 AND ($5 OR d.kind = 'message') AND d.outcome IS NULL \
                 AND ($6 OR d.model IS NULL) \
                 AND d.created_at > now() - ", delivery_age!(), " \
                 ORDER BY d.offered_at NULLS FIRST, d.created_at, d.id \
                 LIMIT $3 FOR UPDATE OF d SKIP LOCKED), \
                 offered AS (UPDATE deliveries d SET offered_protocol = $2, offered_at = now() FROM pending \
                 WHERE d.id = pending.id RETURNING d.*, pending.replayed) \
                 SELECT d.id, d.kind, d.session_id, d.directory, d.model, d.text, d.sender_session_id, \
                 coalesce(sender.alias, sender.id::text) AS sender_name, d.replayed, \
                 (extract(epoch FROM d.created_at + ", delivery_age!(), " - now()) * 1000)::bigint AS expires_in_ms \
                 FROM offered d LEFT JOIN sources sender ON sender.id = d.sender_source_id \
                 ORDER BY d.replayed, d.created_at, d.id",
            ))
            .bind(source)
            .bind(protocol as i16)
            .bind(BATCH)
            .bind(RETRY_SECONDS)
            .bind(protocol == Protocol::Typed)
            .bind(model_selection)
            .fetch_all(&self.pool)
            .await
            .map_err(ApiError::database("delivery.pending"))?;
            if !pending.is_empty() || Instant::now() >= deadline {
                return Ok(pending);
            }
            let retry_ms: Option<i64> = sqlx::query_scalar(concat!(
                "SELECT ceil(extract(epoch FROM min(offered_at) + make_interval(secs => $3) - now()) * 1000)::bigint \
                 FROM deliveries WHERE source_id = $1 AND offered_protocol = $2 AND outcome IS NULL \
                 AND offered_at > now() - make_interval(secs => $3) \
                 AND created_at > now() - ", delivery_age!(),
            ))
            .bind(source)
            .bind(protocol as i16)
            .bind(RETRY_SECONDS)
            .fetch_one(&self.pool)
            .await
            .map_err(ApiError::database("delivery.retry_at"))?;
            let wake = retry_ms.map_or(deadline, |ms| {
                deadline.min(Instant::now() + Duration::from_millis(ms as u64))
            });
            if time::timeout_at(wake, sent).await.is_err() && wake == deadline {
                return Ok(Vec::new());
            }
        }
    }

    async fn find_receipt(&self, source: Uuid, id: Uuid) -> Result<Option<Receipt>, ApiError> {
        sqlx::query_as(concat!(
            "SELECT d.id, d.source_id, s.alias, d.session_id, d.kind, d.failure, d.fingerprint, \
             coalesce(d.outcome, CASE WHEN d.created_at > now() - ",
            delivery_age!(),
            " THEN 'queued' \
             WHEN d.offered_protocol IS NOT NULL THEN 'uncertain' ELSE 'expired' END) AS state \
             FROM deliveries d JOIN sources s ON s.id = d.source_id \
             WHERE d.id = $1 AND d.sender_source_id = $2 AND d.created_at > now() - ",
            receipt_age!(),
        ))
        .bind(id)
        .bind(source)
        .fetch_optional(&self.pool)
        .await
        .map_err(ApiError::database("delivery.status"))
    }

    async fn receipt(&self, source: Uuid, id: Uuid) -> Result<Receipt, ApiError> {
        self.find_receipt(source, id)
            .await?
            .ok_or_else(ApiError::not_found)
    }

    async fn replay(&self, tracked: Tracked, source: Uuid) -> Result<Option<Receipt>, ApiError> {
        match self.find_receipt(source, tracked.id).await? {
            Some(receipt) if receipt.fingerprint.as_deref() == Some(&tracked.fingerprint) => {
                Ok(Some(receipt))
            }
            Some(_) => Err(conflict("request_conflict")),
            None => Ok(None),
        }
    }
}

fn session_lock(source: Uuid, session: &str) -> i64 {
    let mut hash = Sha256::new();
    hash.update(b"spool.delivery.session");
    hash.update(source.as_bytes());
    hash.update(session.as_bytes());
    i64::from_be_bytes(hash.finalize()[..8].try_into().expect("eight bytes"))
}

/// Cancel both directions for a purged session or an entire revoked source.
pub(crate) async fn cancel_pending(
    connection: &mut PgConnection,
    source: Uuid,
    session: Option<&str>,
) -> Result<(), sqlx::Error> {
    // Revocation already holds the source row. A session may not be captured yet.
    if let Some(session) = session {
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(session_lock(source, session))
            .execute(&mut *connection)
            .await?;
    }
    // Acknowledgements also lock these rows in ID order.
    sqlx::query(
        "WITH affected AS (SELECT id FROM deliveries WHERE outcome IS NULL AND \
         ((source_id = $1 AND ($2::text IS NULL OR session_id = $2)) OR \
          (sender_source_id = $1 AND ($2 IS NULL OR sender_session_id = $2))) \
         ORDER BY id FOR UPDATE) \
         UPDATE deliveries d SET text = NULL, directory = NULL, model = NULL, \
         failure = CASE WHEN $2 IS NULL THEN 'source_revoked' ELSE 'session_purged' END, \
         outcome = CASE WHEN d.offered_protocol IS NULL THEN 'cancelled' ELSE 'uncertain' END \
         FROM affected WHERE d.id = affected.id",
    )
    .bind(source)
    .bind(session)
    .execute(connection)
    .await?;
    Ok(())
}

async fn cleanup(pool: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::query(concat!(
        "WITH forgotten AS (DELETE FROM deliveries WHERE id IN (SELECT id FROM deliveries \
         WHERE created_at <= now() - ",
        receipt_age!(),
        " ORDER BY created_at LIMIT 1000 \
         FOR UPDATE SKIP LOCKED)), \
         expired AS (SELECT id FROM deliveries WHERE outcome IS NULL \
         AND created_at > now() - ",
        receipt_age!(),
        " AND created_at <= now() - ",
        delivery_age!(),
        " \
         ORDER BY created_at LIMIT 1000 FOR UPDATE SKIP LOCKED) \
         UPDATE deliveries d SET text = NULL, directory = NULL, model = NULL, \
         outcome = CASE WHEN d.offered_protocol IS NULL THEN 'expired' ELSE 'uncertain' END \
         FROM expired WHERE d.id = expired.id",
    ))
    .execute(pool)
    .await?;
    Ok(())
}

/// Clear expired prompts and receipts even if every machine is offline.
pub async fn maintain(pool: PgPool) {
    let mut ticks = time::interval(Duration::from_secs(60));
    ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        ticks.tick().await;
        if let Err(error) = cleanup(&pool).await {
            ApiError::database("delivery.maintenance")(error);
        }
    }
}

fn valid_text(text: &str) -> bool {
    !text.trim().is_empty() && text.len() <= MAX_TEXT && !text.contains('\0')
}

fn valid_model(model: &str) -> bool {
    if model.len() > 512 || model.contains(|c: char| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let name = match model.split_once('#') {
        Some((name, variant)) if !variant.is_empty() && !variant.contains(['#', '/']) => name,
        Some(_) => return false,
        None => model,
    };
    name.contains('/') && name.split('/').all(|part| !part.is_empty())
}

fn valid_directory(directory: &str) -> bool {
    let bytes = directory.as_bytes();
    let drive = matches!(bytes, [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic());
    directory.len() <= MAX_DIRECTORY
        && !directory.contains('\0')
        && (directory.starts_with('/')
            || directory.starts_with("~/")
            || directory.starts_with("\\\\")
            || drive)
}

fn conflict(code: &'static str) -> ApiError {
    ApiError::new(StatusCode::CONFLICT, code)
}

fn validate_request_age(id: Uuid) -> Result<(), ApiError> {
    if id.get_version_num() != 7 || id.get_variant() != uuid::Variant::RFC4122 {
        return Err(ApiError::malformed());
    }
    let (seconds, nanos) = id
        .get_timestamp()
        .expect("UUIDv7 has a timestamp")
        .to_unix();
    let issued = DateTime::from_timestamp(seconds as i64, nanos).ok_or_else(ApiError::malformed)?;
    let age = Utc::now() - issued;
    if age < -CLOCK_SKEW {
        return Err(conflict("request_clock_skew"));
    }
    // Cleanup includes the permitted skew, so expiry cannot permit replay.
    if age >= SUBMIT_AGE {
        return Err(conflict("request_expired"));
    }
    Ok(())
}

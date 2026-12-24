//! The reader's session list and transcripts.

use std::{collections::BTreeMap, convert::Infallible, sync::Arc, time::Duration};

use axum::{
    Extension, Json, Router,
    body::{Body, Bytes},
    extract::State,
    http::{HeaderName, StatusCode, header::CONTENT_TYPE},
    response::{IntoResponse, Response},
    routing::get,
};
use chrono::{DateTime, Utc};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize, Serializer, ser::SerializeSeq};
use serde_json::value::RawValue;
use sqlx::{AssertSqlSafe, FromRow, PgConnection, PgPool};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

use crate::{
    consistent_read,
    delivery::{self, Status},
    detail,
    error::ApiError,
    page,
    reference::{self, LIVE_SESSIONS, Named, Reference, valid_id},
    request::{Path, Query},
};

/// Mounted only in the reader, behind Cloudflare Access; reads only.
pub(crate) fn reader_routes() -> Router<PgPool> {
    Router::new()
        .route("/api/sessions/{*reference}", get(session))
        .route("/api/message-detail", get(message_detail))
        .layer(Extension(Arc::new(Semaphore::new(2))))
        .route("/api/sessions", get(sessions))
}

#[derive(Deserialize)]
struct TranscriptQuery {
    cursor: Option<String>,
    limit: Option<u16>,
    view: Option<TranscriptView>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum TranscriptView {
    Conversation,
}

#[derive(Deserialize)]
struct SessionQuery {
    cursor: Option<String>,
    limit: Option<u16>,
    q: Option<String>,
    source: Option<Uuid>,
}

#[derive(Serialize, Deserialize)]
enum Cursor {
    Sessions {
        activity: i64,
        source_id: Uuid,
        session_id: String,
    },
    /// Messages before `position`: the reader opens a session at its end.
    Messages {
        source_id: Uuid,
        session_id: String,
        revision: i64,
        position: i32,
    },
}

#[derive(FromRow)]
struct SessionRow {
    source_id: Uuid,
    source_label: String,
    alias: Option<String>,
    session_id: String,
    parent_id: Option<String>,
    shared: bool,
    revision: i64,
    info: String,
    received_at: DateTime<Utc>,
    status: Status,
}

impl Named for SessionRow {
    fn name(&self) -> (Uuid, Option<&str>, &str) {
        (self.source_id, self.alias.as_deref(), &self.session_id)
    }
}

const SESSION_COLUMNS: &str = concat!(
    "SELECT s.source_id, sources.label AS source_label, sources.alias, s.session_id, ",
    reference::shared!("s"),
    " AS shared, s.parent_id, s.revision, s.info::text AS info, s.received_at, ",
    delivery::status!(),
    " AS status"
);

#[derive(Serialize)]
struct Session {
    source_id: Uuid,
    source_label: String,
    session_id: String,
    session: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_session: Option<String>,
    revision: String,
    info: Box<RawValue>,
    received_at: DateTime<Utc>,
    status: Status,
}

fn raw(value: String) -> Result<Box<RawValue>, ApiError> {
    RawValue::from_string(value).map_err(|_| detail::invalid())
}

impl SessionRow {
    fn response(self) -> Result<Session, ApiError> {
        Ok(Session {
            session: reference::format(
                self.source_id,
                self.alias.as_deref(),
                &self.session_id,
                self.shared,
            ),
            parent_session: reference::parent(
                self.source_id,
                self.alias.as_deref(),
                self.parent_id.as_deref(),
            ),
            source_id: self.source_id,
            source_label: self.source_label,
            session_id: self.session_id,
            revision: self.revision.to_string(),
            info: raw(self.info)?,
            received_at: self.received_at,
            status: self.status,
        })
    }
}

#[derive(Default, Deserialize)]
struct Metadata<'a> {
    #[serde(borrow)]
    title: Option<&'a RawValue>,
    #[serde(borrow)]
    location: Option<&'a RawValue>,
    #[serde(borrow)]
    time: Option<&'a RawValue>,
}

impl Metadata<'_> {
    fn title(&self) -> Option<String> {
        self.title
            .and_then(|title| serde_json::from_str(title.get()).ok())
    }
}

#[derive(Deserialize)]
struct Location {
    directory: Option<String>,
}

#[derive(Deserialize)]
struct Activity {
    updated: Option<f64>,
}

impl SessionRow {
    /// The session's activity time, if its title, directory or source label
    /// contains `search`, which is lowercase.
    fn overview(&self, search: &str) -> Option<i64> {
        let metadata = serde_json::from_str::<Metadata<'_>>(&self.info).unwrap_or_default();
        if !search.is_empty() {
            let title = metadata.title().unwrap_or_default();
            let directory = metadata
                .location
                .and_then(|location| serde_json::from_str::<Location>(location.get()).ok())
                .and_then(|location| location.directory)
                .unwrap_or_default();
            let text = format!("{title} {directory} {}", self.source_label).to_lowercase();
            if !text.contains(search) {
                return None;
            }
        }
        Some(
            metadata
                .time
                .and_then(|time| serde_json::from_str::<Activity>(time.get()).ok())
                .and_then(|time| time.updated)
                .filter(|updated| updated.is_finite() && updated.abs() <= 8.64e15)
                .map(|updated| updated as i64)
                .unwrap_or_else(|| self.received_at.timestamp_millis()),
        )
    }
}

#[derive(Serialize, FromRow)]
struct Source {
    source_id: Uuid,
    source_label: String,
}

#[derive(Serialize)]
struct Sessions {
    sessions: Vec<Session>,
    sources: Vec<Source>,
    next_cursor: Option<String>,
}

async fn sessions(
    State(pool): State<PgPool>,
    Query(query): Query<SessionQuery>,
) -> Result<Json<Sessions>, ApiError> {
    let limit = page::limit(query.limit, 50, 500)?;
    let after = match query.cursor.as_deref().map(page::decode).transpose()? {
        Some(Cursor::Sessions {
            activity,
            source_id,
            session_id,
        }) if valid_id(&session_id) => Some((activity, source_id, session_id)),
        None => None,
        _ => return Err(ApiError::malformed()),
    };
    let search = query.q.as_deref().unwrap_or("").trim().to_lowercase();
    // PostgreSQL JSON extraction rejects accepted escaped NUL even in unrelated
    // fields. Rank the raw metadata here, retaining only one page of candidates.
    let sql =
        format!("{SESSION_COLUMNS}{LIVE_SESSIONS} AND ($1::uuid IS NULL OR s.source_id = $1)");
    let mut stream = sqlx::query_as::<_, SessionRow>(AssertSqlSafe(sql))
        .bind(query.source)
        .fetch(&pool);
    let mut recent = BTreeMap::new();
    while let Some(row) = stream
        .try_next()
        .await
        .map_err(ApiError::database("browse.sessions"))?
    {
        let Some(activity) = row.overview(&search) else {
            continue;
        };
        let key = (activity, row.source_id, row.session_id.clone());
        if after.as_ref().is_some_and(|after| &key >= after) {
            continue;
        }
        recent.insert(key, row);
        if recent.len() > usize::from(limit) + 1 {
            recent.pop_first();
        }
    }
    drop(stream);
    let mut rows: Vec<_> = recent.into_iter().rev().collect();
    let next_cursor = page::last(&mut rows, limit).map(|((activity, source, session), _)| {
        page::encode(&Cursor::Sessions {
            activity: *activity,
            source_id: *source,
            session_id: session.clone(),
        })
    });
    let sources = sqlx::query_as(
        "SELECT id AS source_id, label AS source_label FROM sources \
         WHERE EXISTS (SELECT 1 FROM sessions WHERE source_id = sources.id AND deleted_at IS NULL) \
         ORDER BY label, id",
    )
    .fetch_all(&pool)
    .await
    .map_err(ApiError::database("browse.sources"))?;
    Ok(Json(Sessions {
        sessions: rows
            .into_iter()
            .map(|(_, row)| row.response())
            .collect::<Result<_, _>>()?,
        sources,
        next_cursor,
    }))
}

#[derive(Serialize)]
struct Transcript {
    #[serde(flatten)]
    session: Session,
    /// The first message's index, as the agent tools number messages.
    first_index: i32,
    earlier_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Children>,
}

const JSON_HEADERS: [(HeaderName, &str); 1] = [(CONTENT_TYPE, "application/json")];
const MESSAGE_PAGE_BYTES: usize = 8 * 1024 * 1024;
// The format version plus Zstd's maximum frame header, without any frame body.
const DETAIL_HEADER_BYTES: i32 = 19;

impl Transcript {
    fn response(
        self,
        messages: Vec<Bytes>,
        permit: Arc<OwnedSemaphorePermit>,
    ) -> Result<Response, ApiError> {
        // Validate the entire page before sending success, but send the original
        // JSON fragments directly instead of copying them into one more buffer.
        let mut prefix = serde_json::to_vec(&self).map_err(|_| detail::invalid())?;
        prefix.pop(); // Closing object brace.
        prefix.extend_from_slice(b",\"messages\":[");
        let mut chunks = Vec::with_capacity(2 + 2 * messages.len());
        chunks.push(Bytes::from(prefix));
        for (index, message) in messages.into_iter().enumerate() {
            if index > 0 {
                chunks.push(Bytes::from_static(b","));
            }
            chunks.push(message);
        }
        chunks.push(Bytes::from_static(b"]}"));
        Ok(json_response(chunks, permit))
    }
}

fn json_response(chunks: Vec<Bytes>, permit: Arc<OwnedSemaphorePermit>) -> Response {
    // A slow client still owns the buffered response.
    let stream = futures_util::stream::iter(chunks.into_iter().map(move |chunk| {
        let _permit = &permit;
        Ok::<_, Infallible>(chunk)
    }));
    (JSON_HEADERS, Body::from_stream(stream)).into_response()
}

async fn transcript_permit(pool: Arc<Semaphore>) -> Result<Arc<OwnedSemaphorePermit>, ApiError> {
    tokio::time::timeout(Duration::from_secs(5), pool.acquire_owned())
        .await
        .ok()
        .and_then(Result::ok)
        .map(Arc::new)
        .ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "busy"))
}

async fn prepare<T: Send + 'static>(
    permit: &Arc<OwnedSemaphorePermit>,
    work: impl FnOnce() -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    let permit = permit.clone();
    tokio::task::spawn_blocking(move || {
        // The worker can outlive a cancelled request.
        let _permit = permit;
        work()
    })
    .await
    .map_err(|_| detail::invalid())?
}

#[derive(Serialize)]
struct ConversationMessage {
    index: i32,
    id: String,
    #[serde(flatten)]
    body: ConversationBody,
}

#[derive(Serialize)]
#[serde(untagged)]
enum ConversationBody {
    Projected {
        role: String,
        prose: Prose,
        outline: Option<Box<RawValue>>,
    },
    Legacy {
        raw: Box<RawValue>,
    },
}

/// Preserve Markdown boundaries even on older projections. The indexed text
/// contains the selected spans in order with one LF between them.
struct Prose {
    text: String,
    spans: Vec<[usize; 2]>,
}

impl Serialize for Prose {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut parts = serializer.serialize_seq(Some(self.spans.len()))?;
        let invalid = || serde::ser::Error::custom("invalid conversation boundary");
        let mut rest = self.text.as_str();
        for (index, &[start, end]) in self.spans.iter().enumerate() {
            if index > 0 {
                rest = rest.strip_prefix('\n').ok_or_else(invalid)?;
            }
            let length = end.checked_sub(start).ok_or_else(invalid)?;
            let (text, next) = rest.split_at_checked(length).ok_or_else(invalid)?;
            parts.serialize_element(text)?;
            rest = next;
        }
        if !rest.is_empty() {
            return Err(invalid());
        }
        parts.end()
    }
}

#[derive(FromRow)]
struct ConversationRow {
    position: i32,
    message_id: String,
    role: Option<String>,
    text: Option<String>,
    #[sqlx(json(nullable))]
    spans: Option<Vec<[usize; 2]>>,
    outline: Option<String>,
    payload: Option<String>,
}

impl ConversationRow {
    fn encode(self) -> Result<Bytes, ApiError> {
        let body = match (self.role, self.text, self.spans) {
            (Some(role), Some(text), Some(spans)) => ConversationBody::Projected {
                role,
                prose: Prose { text, spans },
                outline: self.outline.map(raw).transpose()?,
            },
            _ => ConversationBody::Legacy {
                raw: raw(self.payload.ok_or_else(detail::invalid)?)?,
            },
        };
        serde_json::to_vec(&ConversationMessage {
            index: self.position + 1,
            id: self.message_id,
            body,
        })
        .map(Bytes::from)
        .map_err(|_| detail::invalid())
    }
}

#[derive(Serialize)]
struct Children {
    sessions: Vec<Child>,
    more: bool,
}

#[derive(Serialize)]
struct Child {
    session: String,
    title: String,
}

#[derive(FromRow)]
struct Evidence {
    payload: Option<String>,
    detail: Option<Vec<u8>>,
}

impl Evidence {
    fn encode(self) -> Result<Bytes, ApiError> {
        let payload = match (self.payload, self.detail) {
            (Some(payload), None) => payload,
            (None, Some(bytes)) => detail::decode(&bytes)
                .map_err(|_| detail::invalid())?
                .into_payload(),
            _ => return Err(detail::invalid()),
        };
        let json = Box::<str>::from(raw(payload)?);
        Ok(Bytes::from(String::from(json)))
    }
}

enum Messages {
    Raw(Vec<Evidence>),
    Conversation(Vec<ConversationRow>),
}

impl Messages {
    fn encode(self) -> Result<Vec<Bytes>, ApiError> {
        match self {
            Self::Raw(rows) => rows.into_iter().map(Evidence::encode).collect(),
            Self::Conversation(rows) => rows.into_iter().map(ConversationRow::encode).collect(),
        }
    }
}

#[derive(FromRow)]
struct MessageSize {
    position: i32,
    bytes: Option<i64>,
    header: Option<Vec<u8>>,
}

impl MessageSize {
    fn cost(&self) -> usize {
        let stored = self
            .bytes
            .and_then(|bytes| usize::try_from(bytes).ok())
            .unwrap_or(MESSAGE_PAGE_BYTES);
        let decoded = self.header.as_deref().map_or(0, |header| {
            detail::decoded_size(header).unwrap_or(MESSAGE_PAGE_BYTES)
        });
        // Allow for the envelope, ID and role, including JSON escaping.
        stored.saturating_add(decoded).saturating_add(4096)
    }
}

async fn message_page(
    connection: &mut PgConnection,
    session: &SessionRow,
    before: i32,
    limit: u16,
    conversation: bool,
) -> Result<(Option<i32>, Option<String>), ApiError> {
    // Select the page before fetching its bodies. A projected row needs only its
    // prose, span boundaries and outline; the raw view budgets both halves of a frame.
    // Prose can escape to six JSON bytes per source byte. Span cost covers both
    // the PostgreSQL JSON representation and the decoded boundary pairs.
    let rows: Vec<MessageSize> = sqlx::query_as(
        "SELECT position, \
         CASE WHEN projected THEN 6 * octet_length(conversation_text)::bigint \
           + 48 * jsonb_array_length(conversation_spans)::bigint \
           + coalesce(octet_length(outline::text), 0) \
         WHEN detail IS NULL THEN octet_length(payload::text)::bigint \
         ELSE octet_length(detail)::bigint END AS bytes, \
         CASE WHEN NOT projected THEN substring(detail FOR $6) END AS header \
         FROM (SELECT position, conversation_text, conversation_spans, outline, payload, detail, \
             $5 AND retrieval_role IS NOT NULL AND conversation_text IS NOT NULL \
                AND conversation_spans IS NOT NULL AS projected \
           FROM messages WHERE source_id = $1 AND session_id = $2 AND position < $3 \
           ORDER BY position DESC LIMIT $4) candidates \
         ORDER BY position DESC",
    )
    .bind(session.source_id)
    .bind(&session.session_id)
    .bind(before)
    .bind(i64::from(limit) + 1)
    .bind(conversation)
    .bind(DETAIL_HEADER_BYTES)
    .fetch_all(connection)
    .await
    .map_err(ApiError::database("browse.message_sizes"))?;
    let mut remaining = MESSAGE_PAGE_BYTES;
    let mut count = 0;
    for row in rows.iter().take(usize::from(limit)) {
        let cost = row.cost();
        if count > 0 && cost > remaining {
            break;
        }
        remaining = remaining.saturating_sub(cost);
        count += 1;
    }
    let first = rows[..count].last().map(|row| row.position);
    let earlier = first.filter(|_| count < rows.len()).map(|position| {
        page::encode(&Cursor::Messages {
            source_id: session.source_id,
            session_id: session.session_id.clone(),
            revision: session.revision,
            position,
        })
    });
    Ok((first, earlier))
}

async fn session(
    State(pool): State<PgPool>,
    Extension(slots): Extension<Arc<Semaphore>>,
    Path(reference): Path<String>,
    Query(query): Query<TranscriptQuery>,
) -> Result<Response, ApiError> {
    let reference = Reference::parse(&reference)?;
    let limit = page::limit(query.limit, 100, 200)?;
    let before = match query.cursor.as_deref().map(page::decode).transpose()? {
        Some(Cursor::Messages {
            source_id,
            session_id,
            revision,
            position,
        }) if revision > 0 && position > 0 => Some((source_id, session_id, revision, position)),
        None => None,
        _ => return Err(ApiError::malformed()),
    };
    let permit = transcript_permit(slots).await?;
    let mut tx = consistent_read(&pool).await?;
    let row: SessionRow = reference.resolve(SESSION_COLUMNS, &mut *tx).await?;
    let position = match before {
        Some((source, session, revision, position))
            if source == row.source_id && session == row.session_id =>
        {
            if revision != row.revision {
                return Err(ApiError::conflict(Some(row.revision)));
            }
            position
        }
        Some(_) => return Err(ApiError::malformed()),
        None => i32::MAX,
    };
    let conversation = matches!(query.view, Some(TranscriptView::Conversation));
    let (first, earlier_cursor) =
        message_page(&mut tx, &row, position, limit, conversation).await?;
    let messages = match (first, conversation) {
        (Some(first), true) => Messages::Conversation(
            sqlx::query_as(
                "SELECT position, message_id, retrieval_role AS role, conversation_text AS text, \
                 conversation_spans AS spans, outline::text AS outline, \
                 CASE WHEN retrieval_role IS NULL OR conversation_text IS NULL OR \
                      conversation_spans IS NULL THEN payload::text END AS payload \
                 FROM messages WHERE source_id = $1 AND session_id = $2 AND position >= $3 AND position < $4 \
                 ORDER BY position",
            )
            .bind(row.source_id)
            .bind(&row.session_id)
            .bind(first)
            .bind(position)
            .fetch_all(&mut *tx)
            .await
            .map_err(ApiError::database("browse.conversation"))?,
        ),
        (Some(first), false) => Messages::Raw(
            sqlx::query_as(
                "SELECT payload::text AS payload, detail FROM messages \
                 WHERE source_id = $1 AND session_id = $2 AND position >= $3 AND position < $4 \
                 ORDER BY position",
            )
            .bind(row.source_id)
            .bind(&row.session_id)
            .bind(first)
            .bind(position)
            .fetch_all(&mut *tx)
            .await
            .map_err(ApiError::database("browse.messages"))?,
        ),
        (None, _) => Messages::Raw(Vec::new()),
    };
    let children = if conversation && query.cursor.is_none() {
        children(&mut tx, &row).await?
    } else {
        None
    };
    tx.commit()
        .await
        .map_err(ApiError::database("browse.commit"))?;
    let transcript = Transcript {
        session: row.response()?,
        first_index: first.map_or(1, |position| position + 1),
        earlier_cursor,
        children,
    };
    let chunks = prepare(&permit, move || messages.encode()).await?;
    transcript.response(chunks, permit)
}

async fn children(
    connection: &mut PgConnection,
    parent: &SessionRow,
) -> Result<Option<Children>, ApiError> {
    let mut rows: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT session_id, retrieval_title, \
         CASE WHEN nullif(btrim(retrieval_title), '') IS NULL THEN info::text END \
         FROM sessions \
         WHERE source_id = $1 AND parent_id = $2 AND deleted_at IS NULL AND session_id <> $2 \
         ORDER BY received_at DESC, session_id LIMIT 9",
    )
    .bind(parent.source_id)
    .bind(&parent.session_id)
    .fetch_all(connection)
    .await
    .map_err(ApiError::database("browse.children"))?;
    let more = page::last(&mut rows, 8).is_some();
    Ok((!rows.is_empty()).then(|| Children {
        sessions: rows
            .into_iter()
            .map(|(id, title, info)| Child {
                session: reference::format(parent.source_id, parent.alias.as_deref(), &id, true),
                title: title
                    .filter(|title| !title.trim().is_empty())
                    .or_else(|| {
                        serde_json::from_str::<Metadata>(info.as_deref()?)
                            .ok()?
                            .title()
                    })
                    .filter(|title| !title.trim().is_empty())
                    .unwrap_or(id),
            })
            .collect(),
        more,
    }))
}

#[derive(Deserialize)]
struct DetailQuery {
    source: Uuid,
    session: String,
    revision: i64,
    index: i32,
}

async fn message_detail(
    State(pool): State<PgPool>,
    Extension(slots): Extension<Arc<Semaphore>>,
    Query(query): Query<DetailQuery>,
) -> Result<Response, ApiError> {
    if !valid_id(&query.session) || query.revision <= 0 || query.index <= 0 {
        return Err(ApiError::malformed());
    }
    let permit = transcript_permit(slots).await?;
    // Check the revision and read the position in one database snapshot.
    let (revision, found, payload, packed): (i64, bool, Option<String>, Option<Vec<u8>>) =
        sqlx::query_as(
            "SELECT s.revision, m.position IS NOT NULL, m.payload::text, m.detail \
         FROM sessions s LEFT JOIN messages m \
         ON m.source_id = s.source_id AND m.session_id = s.session_id AND m.position = $4 \
         AND s.revision = $3 \
         WHERE s.source_id = $1 AND s.session_id = $2 AND s.deleted_at IS NULL",
        )
        .bind(query.source)
        .bind(query.session)
        .bind(query.revision)
        .bind(query.index - 1)
        .fetch_optional(&pool)
        .await
        .map_err(ApiError::database("browse.message_detail"))?
        .ok_or_else(ApiError::not_found)?;
    if revision != query.revision {
        return Err(ApiError::conflict(Some(revision)));
    }
    if !found {
        return Err(ApiError::not_found());
    }
    let evidence = prepare(&permit, move || {
        Evidence {
            payload,
            detail: packed,
        }
        .encode()
    })
    .await?;
    Ok(json_response(vec![evidence], permit))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn transcript_slots_cover_response_buffers_and_cancelled_requests() {
        let slots = Arc::new(Semaphore::new(1));
        let permit = transcript_permit(slots.clone()).await.ok().unwrap();
        let response = json_response(vec![Bytes::from_static(b"{}")], permit);
        assert_eq!(slots.available_permits(), 0);
        drop(response);
        assert_eq!(slots.available_permits(), 1);

        let permit = transcript_permit(slots.clone()).await.ok().unwrap();
        let (started, worker_started) = tokio::sync::oneshot::channel();
        let (finish, worker_can_finish) = tokio::sync::oneshot::channel();
        let request = tokio::spawn(async move {
            let _ = prepare(&permit, move || {
                started.send(()).unwrap();
                let _ = worker_can_finish.blocking_recv();
                Ok(())
            })
            .await;
        });
        worker_started.await.unwrap();
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        assert_eq!(slots.available_permits(), 0);
        finish.send(()).unwrap();
        let _permit = transcript_permit(slots).await.ok().unwrap();
    }
}

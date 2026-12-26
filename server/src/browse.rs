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
use sqlx::{FromRow, PgConnection, PgPool, QueryBuilder};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

use crate::{
    Discovery, consistent_read,
    delivery::{self, Status},
    detail,
    error::ApiError,
    lineage::Metadata,
    page,
    reference::{self, Focus, Named, Passage, PassageText, Reference, valid_id},
    request::{self, Path, Query},
    timeline,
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
    entry: Option<String>,
    revision: Option<i64>,
    passage: Option<String>,
    part: Option<i32>,
    kind: Option<String>,
    offset: Option<i64>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum TranscriptView {
    Conversation,
    Timeline,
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
    AfterMessages {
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
    #[sqlx(default, json(nullable))]
    hit: Option<SearchHit>,
    #[sqlx(default)]
    hit_fingerprint: Option<[u8; 32]>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    fork_session: Option<String>,
    revision: String,
    info: Box<RawValue>,
    received_at: DateTime<Utc>,
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    hit: Option<Hit>,
}

#[derive(Serialize)]
struct Hit {
    excerpt: String,
    passage: String,
}

#[derive(Deserialize)]
struct SearchHit {
    index: i32,
    kind: String,
    excerpt: String,
    part: Option<i32>,
    offset: i64,
}

fn raw(value: String) -> Result<Box<RawValue>, ApiError> {
    RawValue::from_string(value).map_err(|_| detail::invalid())
}

impl SessionRow {
    fn response(self) -> Result<Session, ApiError> {
        let hit = self
            .hit
            .as_ref()
            .zip(self.hit_fingerprint)
            .map(|(hit, fingerprint)| Hit {
                excerpt: hit.excerpt.clone(),
                passage: Passage {
                    source: self.source_id,
                    session: self.session_id.clone(),
                    revision: self.revision,
                    index: hit.index,
                    focus: Focus {
                        kind: hit.kind.clone(),
                        part: hit.part,
                    },
                    offset: hit.offset,
                    fingerprint,
                }
                .encode(),
            });
        Ok(Session {
            session: reference::format(
                self.source_id,
                self.alias.as_deref(),
                &self.session_id,
                self.shared || self.hit.is_some(),
            ),
            parent_session: reference::parent(
                self.source_id,
                self.alias.as_deref(),
                self.parent_id.as_deref(),
            ),
            fork_session: reference::parent(
                self.source_id,
                self.alias.as_deref(),
                Metadata::parse(&self.info)
                    .fork_id(&self.session_id)
                    .as_deref(),
            ),
            source_id: self.source_id,
            source_label: self.source_label,
            session_id: self.session_id,
            revision: self.revision.to_string(),
            info: raw(self.info)?,
            received_at: self.received_at,
            status: self.status,
            hit,
        })
    }
}

type SessionOrder = (i64, Uuid, String);

fn activity(metadata: &Metadata<'_>, received_at: DateTime<Utc>) -> i64 {
    metadata
        .activity()
        .unwrap_or_else(|| received_at.timestamp_millis())
}

fn metadata_matches(
    metadata: &Metadata<'_>,
    session: &str,
    source_label: &str,
    search: &str,
    terms: &[String],
) -> bool {
    if search.is_empty() {
        return true;
    }
    let title = metadata.archive_title(session).to_lowercase();
    let directory = metadata.directory().unwrap_or_default();
    let text = format!("{title} {directory} {source_label}").to_lowercase();
    text.contains(search)
        || (!terms.is_empty()
            && (terms.iter().all(|term| title.contains(term)) || {
                let id = session.to_lowercase();
                terms.iter().all(|term| id.contains(term))
            }))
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
    Extension(discovery): Extension<Discovery>,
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
    let search = query.q.as_deref().unwrap_or("").trim();
    let normalized = search.to_lowercase();
    let mut rows = if let Ok(terms) = request::terms(search) {
        search_sessions(
            &discovery,
            query.source,
            after.as_ref(),
            &normalized,
            &terms,
            limit,
        )
        .await?
    } else {
        recent_sessions(&pool, query.source, after.as_ref(), &normalized, limit).await?
    };
    let next_cursor = page::last(&mut rows, limit).map(|row| {
        page::encode(&Cursor::Sessions {
            activity: activity(&Metadata::parse(&row.info), row.received_at),
            source_id: row.source_id,
            session_id: row.session_id.clone(),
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
            .map(|row| row.response())
            .collect::<Result<_, _>>()?,
        sources,
        next_cursor,
    }))
}

async fn recent_sessions(
    pool: &PgPool,
    source: Option<Uuid>,
    after: Option<&SessionOrder>,
    normalized: &str,
    limit: u16,
) -> Result<Vec<SessionRow>, ApiError> {
    let mut sql = QueryBuilder::new(SESSION_COLUMNS);
    sql.push(reference::LIVE_SESSIONS);
    if let Some(source) = source {
        sql.push(" AND s.source_id = ").push_bind(source);
    }
    let mut stream = sql.build_query_as::<SessionRow>().fetch(pool);
    let mut recent = BTreeMap::new();
    while let Some(row) = stream
        .try_next()
        .await
        .map_err(ApiError::database("browse.sessions"))?
    {
        let metadata = Metadata::parse(&row.info);
        if !metadata_matches(
            &metadata,
            &row.session_id,
            &row.source_label,
            normalized,
            &[],
        ) {
            continue;
        }
        let key = (
            activity(&metadata, row.received_at),
            row.source_id,
            row.session_id.clone(),
        );
        if after.is_some_and(|after| &key >= after) {
            continue;
        }
        recent.insert(key, row);
        if recent.len() > usize::from(limit) + 1 {
            recent.pop_first();
        }
    }
    Ok(recent.into_values().rev().collect())
}

async fn search_sessions(
    discovery: &Discovery,
    source: Option<Uuid>,
    after: Option<&SessionOrder>,
    normalized: &str,
    terms: &[String],
    limit: u16,
) -> Result<Vec<SessionRow>, ApiError> {
    let short = timeline::short_query(terms);
    let pool = if short {
        &discovery.short
    } else {
        &discovery.indexed
    };
    let mut tx = consistent_read(pool).await?;
    let mut inventory = QueryBuilder::new(
        "SELECT s.source_id,s.session_id,s.info::text,s.received_at,sources.label",
    );
    inventory.push(reference::LIVE_SESSIONS);
    if let Some(source) = source {
        inventory.push(" AND s.source_id = ").push_bind(source);
    }
    let metadata_terms: Vec<_> = terms.iter().map(|term| term.to_lowercase()).collect();
    let mut order = Vec::new();
    // PostgreSQL's JSON extraction rejects even unrelated escaped NUL. Use the
    // same metadata parser as browsing to rank the inventory before opening passages.
    {
        let mut rows = inventory
            .build_query_as::<(Uuid, String, String, DateTime<Utc>, String)>()
            .fetch(&mut *tx);
        while let Some((source, session, info, received_at, label)) = rows
            .try_next()
            .await
            .map_err(ApiError::database("browse.search_inventory"))?
        {
            let metadata = Metadata::parse(&info);
            let key = (activity(&metadata, received_at), source, session);
            if after.is_none_or(|after| &key < after) {
                let matches =
                    metadata_matches(&metadata, &key.2, &label, normalized, &metadata_terms);
                order.push((key, matches));
            }
        }
    }
    if order.is_empty() {
        return Ok(Vec::new());
    }
    order.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    let mut probe = None;
    if short && let Some(size) = timeline::short_probe_size(usize::from(limit)) {
        let size = order.len().min(size);
        let rows = search_page(&mut tx, source, &order[..size], terms, limit, true).await?;
        if rows.len() > usize::from(limit) || size == order.len() {
            probe = Some(rows);
        }
    }
    let rows = match probe {
        Some(rows) => rows,
        None => search_page(&mut tx, source, &order, terms, limit, false).await?,
    };
    tx.commit()
        .await
        .map_err(ApiError::database("browse.search_commit"))?;
    Ok(rows)
}

async fn search_page(
    connection: &mut PgConnection,
    source: Option<Uuid>,
    order: &[(SessionOrder, bool)],
    terms: &[String],
    limit: u16,
    rank_first: bool,
) -> Result<Vec<SessionRow>, ApiError> {
    let mut sources = Vec::with_capacity(order.len());
    let mut sessions = Vec::with_capacity(order.len());
    let mut matched_metadata = Vec::with_capacity(order.len());
    for ((_, source, session), matches) in order {
        sources.push(*source);
        sessions.push(session.as_str());
        matched_metadata.push(*matches);
    }
    let mut sql = QueryBuilder::new("");
    if rank_first {
        sql.push("WITH ");
    } else {
        timeline::candidates(&mut sql, terms, source);
        sql.push(", ");
    }
    sql.push("ranked AS MATERIALIZED (SELECT ranked.*");
    if !rank_first {
        sql.push(", candidate.message_ids");
    }
    sql.push(" FROM unnest(")
        .push_bind(sources)
        .push("::uuid[],")
        .push_bind(sessions)
        .push("::text[],")
        .push_bind(matched_metadata)
        .push("::boolean[]) WITH ORDINALITY AS ranked(source_id,session_id,metadata,ordinal) ");
    if !rank_first {
        sql.push(
            "LEFT JOIN content_candidates candidate USING (source_id,session_id) \
             WHERE ranked.metadata OR candidate.message_ids IS NOT NULL ",
        );
    }
    sql.push("ORDER BY ranked.ordinal), \
                page AS MATERIALIZED (SELECT ranked.source_id,ranked.session_id,ranked.ordinal,latest.* \
                   FROM ranked LEFT JOIN LATERAL ");
    timeline::latest_hit(&mut sql, terms, "ranked", rank_first);
    sql.push(" latest ON true WHERE ranked.metadata OR latest.message_id IS NOT NULL \
              ORDER BY ranked.ordinal LIMIT ")
        .push_bind(i64::from(limit) + 1)
        .push(") ")
        .push(SESSION_COLUMNS)
        .push(
            ", CASE WHEN hit.message_id IS NOT NULL THEN jsonb_build_object( \
              'index',hit.position + 1,'kind',hit.kind,'excerpt',hit.excerpt,'part',hit.part,'offset',hit.byte_offset) END AS hit, \
              hit.fingerprint AS hit_fingerprint \
             FROM page hit JOIN sessions s USING (source_id,session_id) JOIN sources ON sources.id = s.source_id \
             ORDER BY hit.ordinal",
        );
    sql.build_query_as::<SessionRow>()
        .fetch_all(connection)
        .await
        .map_err(ApiError::database("browse.search_sessions"))
}

#[derive(Serialize)]
struct Transcript {
    #[serde(flatten)]
    session: Session,
    /// The first message's index, as the agent tools number messages.
    first_index: i32,
    earlier_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    later_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    anchor_index: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    anchor_passage: Option<AnchoredPassage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Children>,
}

#[derive(Serialize)]
struct AnchoredPassage {
    part: Option<i32>,
    kind: String,
    excerpt: String,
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
    Timeline {
        role: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent: Option<String>,
        timeline: Box<RawValue>,
    },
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
    payload_hash: Vec<u8>,
    timeline_role: Option<String>,
    timeline_agent: Option<String>,
    timeline: Option<String>,
}

impl ConversationRow {
    fn encode(self) -> Result<Bytes, ApiError> {
        let body = if let (Some(role), Some(timeline)) = (self.timeline_role, self.timeline) {
            ConversationBody::Timeline {
                role,
                agent: self.timeline_agent,
                timeline: raw(timeline)?,
            }
        } else {
            match (self.role, self.text, self.spans) {
                (Some(role), Some(text), Some(spans)) => ConversationBody::Projected {
                    role,
                    prose: Prose { text, spans },
                    outline: self.outline.map(raw).transpose()?,
                },
                _ => {
                    let payload = self.payload.ok_or_else(detail::invalid)?;
                    detail::verify_payload(&payload, &self.payload_hash)?;
                    ConversationBody::Legacy { raw: raw(payload)? }
                }
            }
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

fn raw_evidence(evidence: detail::Evidence) -> Result<Bytes, ApiError> {
    let json = Box::<str>::from(raw(evidence.open()?.into_payload())?);
    Ok(Bytes::from(String::from(json)))
}

enum Messages {
    Raw(Vec<detail::Evidence>),
    Conversation(Vec<ConversationRow>),
}

impl Messages {
    fn encode(self) -> Result<Vec<Bytes>, ApiError> {
        match self {
            Self::Raw(rows) => rows.into_iter().map(raw_evidence).collect(),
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
    boundary: i32,
    limit: u16,
    view: Option<TranscriptView>,
    forward: bool,
    budget: usize,
) -> Result<(Option<i32>, bool), ApiError> {
    // Select the page before fetching its bodies. A projected row needs only its
    // prose, span boundaries and outline; the raw view budgets both halves of a frame.
    // Prose can escape to six JSON bytes per source byte. Span cost covers both
    // the PostgreSQL JSON representation and the decoded boundary pairs.
    let (operator, direction) = if forward {
        (">=", "ASC")
    } else {
        ("<", "DESC")
    };
    let sql = format!(
        "SELECT position, \
         CASE WHEN timeline IS NOT NULL THEN octet_length(timeline::text)::bigint \
         WHEN projected THEN 6 * octet_length(conversation_text)::bigint \
           + 48 * jsonb_array_length(conversation_spans)::bigint \
           + coalesce(octet_length(outline::text), 0) \
         WHEN detail IS NULL THEN octet_length(payload::text)::bigint \
         ELSE octet_length(detail)::bigint END AS bytes, \
         CASE WHEN NOT projected AND timeline IS NULL THEN substring(detail FOR $6) END AS header \
          FROM (SELECT position, conversation_text, conversation_spans, outline, payload, detail, \
             CASE WHEN $7 THEN t.items END AS timeline, \
             $5 AND retrieval_role IS NOT NULL AND conversation_text IS NOT NULL \
                AND conversation_spans IS NOT NULL AS projected \
           FROM messages m LEFT JOIN timeline_entries t USING (source_id,session_id,message_id) \
            WHERE m.source_id = $1 AND m.session_id = $2 AND position {operator} $3 \
            ORDER BY position {direction} LIMIT $4) candidates \
          ORDER BY position {direction}"
    );
    let rows: Vec<MessageSize> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(session.source_id)
        .bind(&session.session_id)
        .bind(boundary)
        .bind(i64::from(limit) + 1)
        .bind(view.is_some())
        .bind(DETAIL_HEADER_BYTES)
        .bind(matches!(view, Some(TranscriptView::Timeline)))
        .fetch_all(connection)
        .await
        .map_err(ApiError::database("browse.message_sizes"))?;
    let mut remaining = budget;
    let mut count = 0;
    for row in rows.iter().take(usize::from(limit)) {
        let cost = row.cost();
        if count > 0 && cost > remaining {
            break;
        }
        remaining = remaining.saturating_sub(cost);
        count += 1;
    }
    Ok((
        rows[..count].last().map(|row| row.position),
        count < rows.len(),
    ))
}

async fn session(
    State(pool): State<PgPool>,
    Extension(slots): Extension<Arc<Semaphore>>,
    Path(reference): Path<String>,
    Query(query): Query<TranscriptQuery>,
) -> Result<Response, ApiError> {
    let reference = Reference::parse(&reference)?;
    let limit = page::limit(query.limit, 100, 200)?;
    let cursor = match query.cursor.as_deref().map(page::decode).transpose()? {
        Some(Cursor::Messages {
            source_id,
            session_id,
            revision,
            position,
        }) if revision > 0 && position > 0 => {
            Some((source_id, session_id, revision, position, false))
        }
        Some(Cursor::AfterMessages {
            source_id,
            session_id,
            revision,
            position,
        }) if revision > 0 && position > 0 => {
            Some((source_id, session_id, revision, position, true))
        }
        None => None,
        _ => return Err(ApiError::malformed()),
    };
    let permit = transcript_permit(slots).await?;
    let mut tx = consistent_read(&pool).await?;
    let row: SessionRow = reference.resolve(SESSION_COLUMNS, &mut *tx).await?;
    let mut anchor_passage = None;
    let anchor = if let Some(token) = query.passage {
        if cursor.is_some()
            || query.entry.is_some()
            || query.kind.is_some()
            || query.part.is_some()
            || query.offset.is_some()
        {
            return Err(ApiError::malformed());
        }
        let passage = Passage::decode(&token)?;
        if passage.source != row.source_id
            || passage.session != row.session_id
            || query.revision != Some(passage.revision)
        {
            return Err(ApiError::malformed());
        }
        if row.revision != passage.revision {
            return Err(ApiError::session_changed(row.revision));
        }
        let text = PassageText::read(&mut tx, &passage, 4 * 300).await?;
        passage.verify(text.fingerprint)?;
        let bytes = text.chunk.ok_or_else(ApiError::passage_changed)?;
        let excerpt = reference::utf8_page(&bytes)?.chars().take(300).collect();
        anchor_passage = Some(AnchoredPassage {
            part: passage.focus.part,
            kind: passage.focus.kind,
            excerpt,
        });
        Some(passage.index)
    } else {
        match (&query.entry, query.revision) {
            (Some(entry), Some(revision))
                if valid_id(entry) && revision > 0 && cursor.is_none() =>
            {
                if row.revision != revision {
                    return Err(ApiError::session_changed(row.revision));
                }
                if query.kind.is_some() || query.part.is_some() || query.offset.is_some() {
                    return Err(ApiError::passage_changed());
                }
                Some(reference::entry_index(&mut *tx, row.source_id, &row.session_id, entry).await?)
            }
            (None, None)
                if query.part.is_none() && query.kind.is_none() && query.offset.is_none() =>
            {
                None
            }
            _ => return Err(ApiError::malformed()),
        }
    };
    let (position, forward) = match cursor {
        Some((source, session, revision, position, forward))
            if source == row.source_id && session == row.session_id =>
        {
            if revision != row.revision {
                return Err(ApiError::conflict(Some(row.revision)));
            }
            (position, forward)
        }
        Some(_) => return Err(ApiError::malformed()),
        None => (anchor.unwrap_or(i32::MAX), false),
    };
    let conversation = query.view.is_some();
    let typed = matches!(query.view, Some(TranscriptView::Timeline));
    let budget = if anchor.is_some() {
        MESSAGE_PAGE_BYTES / 2
    } else {
        MESSAGE_PAGE_BYTES
    };
    let (edge, more) =
        message_page(&mut tx, &row, position, limit, query.view, forward, budget).await?;
    let (first, mut end, earlier, mut later) = if forward {
        (
            edge.map(|_| position),
            edge.map_or(position, |edge| edge + 1),
            false,
            more,
        )
    } else {
        (edge, position, more, false)
    };
    if anchor.is_some() {
        let (last, more) = message_page(
            &mut tx,
            &row,
            position,
            limit.min(20),
            query.view,
            true,
            budget,
        )
        .await?;
        end = last.map_or(position, |last| last + 1);
        later = more;
    }
    let earlier_cursor = first.filter(|_| earlier).map(|position| {
        page::encode(&Cursor::Messages {
            source_id: row.source_id,
            session_id: row.session_id.clone(),
            revision: row.revision,
            position,
        })
    });
    let later_cursor = later.then(|| {
        page::encode(&Cursor::AfterMessages {
            source_id: row.source_id,
            session_id: row.session_id.clone(),
            revision: row.revision,
            position: end,
        })
    });
    let messages = match (first, conversation) {
        (Some(first), true) => Messages::Conversation(
            sqlx::query_as(
                "SELECT m.position, m.message_id, m.retrieval_role AS role, \
                 CASE WHEN t.items IS NULL THEN m.conversation_text END AS text, \
                 CASE WHEN t.items IS NULL THEN m.conversation_spans END AS spans, \
                 CASE WHEN t.items IS NULL THEN m.outline::text END AS outline, \
                  CASE WHEN t.items IS NULL AND (retrieval_role IS NULL OR conversation_text IS NULL OR \
                       conversation_spans IS NULL) THEN m.payload::text END AS payload, \
                  m.payload_hash, \
                 t.role AS timeline_role, t.agent AS timeline_agent, t.items::text AS timeline \
                 FROM messages m LEFT JOIN timeline_entries t \
                    ON $5 AND (m.source_id,m.session_id,m.message_id) = (t.source_id,t.session_id,t.message_id) \
                 WHERE m.source_id = $1 AND m.session_id = $2 AND position >= $3 AND position < $4 \
                 ORDER BY position",
            )
            .bind(row.source_id)
            .bind(&row.session_id)
            .bind(first)
            .bind(end)
            .bind(typed)
            .fetch_all(&mut *tx)
            .await
            .map_err(ApiError::database("browse.conversation"))?,
        ),
        (Some(first), false) => Messages::Raw(
            sqlx::query_as(
                "SELECT payload::text AS payload, NULL::text AS retrieval_text, detail, payload_hash FROM messages \
                 WHERE source_id = $1 AND session_id = $2 AND position >= $3 AND position < $4 \
                 ORDER BY position",
            )
            .bind(row.source_id)
            .bind(&row.session_id)
            .bind(first)
            .bind(end)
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
        later_cursor,
        anchor_index: anchor,
        anchor_passage,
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
                    .or_else(|| Metadata::parse(info.as_deref()?).title())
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
    #[derive(FromRow)]
    struct DetailRow {
        revision: i64,
        found: bool,
        #[sqlx(flatten)]
        evidence: detail::Evidence,
    }
    let DetailRow { revision, found, evidence } = sqlx::query_as(
        "SELECT s.revision, m.position IS NOT NULL AS found, m.payload::text, NULL::text AS retrieval_text, \
          m.detail, coalesce(m.payload_hash, ''::bytea) AS payload_hash \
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
    let evidence = prepare(&permit, move || raw_evidence(evidence)).await?;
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

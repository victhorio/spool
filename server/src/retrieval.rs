use std::{future::Future, time::Instant};

use axum::{
    Json, Router,
    extract::{Request, State},
    http::{HeaderMap, StatusCode},
    routing::post,
};
use chrono::{DateTime, Utc};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{
    AssertSqlSafe, Connection, FromRow, PgPool, Postgres, QueryBuilder, pool::PoolConnection,
};
use uuid::Uuid;

use crate::{
    CONSISTENT_READ, PAGE_BYTES, consistent_read,
    delivery::{self, Status},
    detail,
    error::ApiError,
    outline, page,
    reference::{self, Named, Reference, valid_id},
    request,
};

mod cursor;
use cursor::{Cursor, FindKey, ReadPosition};

const MAX_POSITION: i32 = 100_000;
const MAX_BODY: usize = 16 * 1024;

pub(crate) fn machine_routes() -> Router<PgPool> {
    Router::new().route("/v1/agent/read", post(read))
}

pub(crate) fn search_routes() -> Router<PgPool> {
    Router::new()
        .route("/v1/agent/find", post(find))
        .route("/v1/agent/search", post(search))
}

async fn search_connection(
    pool: &PgPool,
    operation: &'static str,
) -> Result<PoolConnection<Postgres>, ApiError> {
    let start = Instant::now();
    let result = pool.acquire().await;
    let outcome = match &result {
        Ok(_) => "ok",
        Err(sqlx::Error::PoolTimedOut) => "busy",
        Err(_) => "error",
    };
    println!(
        "{}",
        json!({
            "event": "archive_search_acquire", "operation": operation, "outcome": outcome,
            "elapsed_ms": start.elapsed().as_millis(),
        })
    );
    result.map_err(|error| match error {
        sqlx::Error::PoolTimedOut => ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "search_busy"),
        error => ApiError::database(operation)(error),
    })
}

async fn search_query<T>(
    operation: &'static str,
    query: impl Future<Output = Result<T, sqlx::Error>>,
) -> Result<T, ApiError> {
    let start = Instant::now();
    let result = query.await;
    let sqlstate = result
        .as_ref()
        .err()
        .and_then(sqlx::Error::as_database_error)
        .and_then(|error| error.code());
    let canceled = sqlstate.as_deref() == Some("57014");
    println!(
        "{}",
        json!({
            "event": "archive_search_query", "operation": operation, "ok": result.is_ok(),
            "sqlstate": sqlstate, "elapsed_ms": start.elapsed().as_millis(),
        })
    );
    result.map_err(|error| {
        if canceled {
            ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "search_canceled")
        } else {
            ApiError::database(operation)(error)
        }
    })
}

/// A tool call: its arguments, or a cursor that continues an earlier result.
#[derive(Deserialize)]
#[serde(untagged)]
enum Input<T> {
    Initial(T),
    Continuation(Continuation),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Continuation {
    cursor: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Find {
    query: Option<String>,
    repository: Option<String>,
    #[serde(default)]
    include_tools: bool,
    limit: Option<u16>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Search {
    session: String,
    query: String,
    revision: Option<String>,
    #[serde(default)]
    include_tools: bool,
    limit: Option<u16>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Read {
    session: String,
    revision: Option<String>,
    start: Option<i32>,
    end: Option<i32>,
    #[serde(default = "legacy_read")]
    include_details: bool,
}

// Older clients ask for full text by omitting the field.
fn legacy_read() -> bool {
    true
}

fn matches(sql: &mut QueryBuilder<Postgres>, column: &str, terms: &[String]) {
    sql.push("(");
    for (index, term) in terms.iter().enumerate() {
        if index > 0 {
            sql.push(" AND ");
        }
        sql.push(column)
            .push(" ILIKE ")
            .push_bind(request::pattern(term));
    }
    sql.push(")");
}

fn metadata_matches(sql: &mut QueryBuilder<Postgres>, terms: &[String]) {
    sql.push("(");
    matches(sql, "s.retrieval_title", terms);
    sql.push(" OR ");
    matches(sql, "s.session_id", terms);
    sql.push(")");
}

fn search_column(include_tools: bool) -> &'static str {
    if include_tools {
        "(m.conversation_text || E'\\n' || m.tool_text)"
    } else {
        "m.conversation_text"
    }
}

fn passage(sql: &mut QueryBuilder<Postgres>, first_term: &str, include_tools: bool) {
    // Both views cite a single span. Each projection joins its spans with one LF;
    // only detailed cursors need the original byte position in the full rendering.
    sql.push(
        " CROSS JOIN LATERAL (WITH projections(priority, bytes, spans) AS MATERIALIZED (VALUES \
         (0, convert_to(m.conversation_text, 'UTF8'), m.conversation_spans)",
    );
    if include_tools {
        sql.push(", (1, convert_to(m.tool_text, 'UTF8'), m.tool_spans)");
    }
    sql.push(") SELECT ")
        .push(if include_tools { "ranges.start" } else { "ranges.preceding_bytes" })
        .push(" + octet_length(left(span.text, hit.start))::bigint AS hit_offset, \
         substring(span.text FROM hit.start + 1 FOR 300) AS hit_excerpt \
         FROM projections p CROSS JOIN LATERAL ( \
         SELECT ordinal, start, length, \
           coalesce(sum(length + 1) OVER (ORDER BY ordinal ROWS BETWEEN \
             UNBOUNDED PRECEDING AND 1 PRECEDING), 0)::integer AS preceding_bytes \
         FROM jsonb_array_elements(p.spans) WITH ORDINALITY items(value, ordinal) \
         CROSS JOIN LATERAL (SELECT (value->>0)::integer AS start, \
           (value->>1)::integer - (value->>0)::integer AS length) bounds \
         ) ranges CROSS JOIN LATERAL (SELECT \
           convert_from(substring(p.bytes FROM ranges.preceding_bytes + 1 FOR ranges.length), 'UTF8') AS text \
         ) span CROSS JOIN LATERAL (SELECT strpos(lower(span.text), lower(")
        .push_bind(first_term.to_owned())
        .push(
            ")) AS position) found CROSS JOIN LATERAL \
            (SELECT greatest(found.position - 129, 0) AS start) hit WHERE found.position > 0 \
            ORDER BY p.priority, ranges.ordinal LIMIT 1) evidence ",
        );
}

#[derive(FromRow, Serialize)]
struct Coverage {
    total_sessions: i64,
    indexed_sessions: i64,
    unassigned_repository_sessions: i64,
}

async fn coverage(connection: &mut sqlx::PgConnection) -> Result<Coverage, ApiError> {
    let query = sqlx::query_as(
        "SELECT count(*) AS total_sessions, \
         count(retrieval_title) AS indexed_sessions, \
         count(*) FILTER (WHERE repository IS NULL) AS unassigned_repository_sessions \
         FROM sessions WHERE deleted_at IS NULL",
    )
    .fetch_one(connection);
    search_query("retrieval.coverage", query).await
}

#[derive(FromRow)]
struct FindRow {
    source_id: Uuid,
    alias: Option<String>,
    session_id: String,
    parent_id: Option<String>,
    revision: i64,
    title: String,
    repository: Option<String>,
    captured_at: DateTime<Utc>,
    activity: i64,
    message_count: i64,
    score: i32,
    shared: bool,
    status: Status,
    hit_position: Option<i32>,
    hit_offset: Option<i64>,
    hit_excerpt: Option<String>,
}

/// The reader's public URL, which the plugin sends so results can link to it.
struct ReaderUrl(Option<String>);

impl ReaderUrl {
    fn from_headers(headers: &HeaderMap) -> Result<Self, ApiError> {
        headers
            .get("spool-reader-url")
            .map(|value| {
                value
                    .to_str()
                    .ok()
                    .filter(|url| {
                        url.len() <= 256
                            && (url.starts_with("https://") || url.starts_with("http://"))
                            && !url.ends_with('/')
                    })
                    .map(str::to_owned)
                    .ok_or_else(ApiError::malformed)
            })
            .transpose()
            .map(Self)
    }

    fn link(&self, reference: &str, index: Option<i32>) -> Option<String> {
        self.0
            .as_deref()
            .map(|reader| reference::link(reader, reference, index))
    }
}

fn fits(value: &Value) -> bool {
    serde_json::to_vec(value).expect("serializable page").len() <= PAGE_BYTES
}

async fn find(State(pool): State<PgPool>, request: Request) -> Result<Json<Value>, ApiError> {
    let reader = ReaderUrl::from_headers(request.headers())?;
    let (query, after) = match request::json(request, MAX_BODY).await? {
        Input::Initial(query) => (query, None),
        Input::Continuation(value) => match page::decode(&value.cursor)? {
            Cursor::Find { query, after }
                if valid_id(&after.session) && (0..=2).contains(&after.score) =>
            {
                (query, Some(after))
            }
            _ => return Err(ApiError::malformed()),
        },
    };
    let terms = query
        .query
        .as_deref()
        .map(request::terms)
        .transpose()?
        .unwrap_or_default();
    let limit = usize::from(page::limit(query.limit, 10, 50)?);
    if query
        .repository
        .as_ref()
        .is_some_and(|value| value.is_empty() || value.len() > 1024 || value.contains('\0'))
    {
        return Err(ApiError::malformed());
    }
    // Rank and page the sessions first, then look up details and evidence for
    // only the page: a common term can match nearly every session.
    let mut sql = QueryBuilder::new(concat!(
        "WITH ranked AS (SELECT s.source_id, sources.alias, s.session_id, s.parent_id, s.revision, \
         s.retrieval_title AS title, s.repository, s.captured_at, s.activity, ",
        delivery::status!(),
        " AS status, "
    ));
    if terms.is_empty() {
        sql.push("0");
    } else {
        sql.push("CASE WHEN ");
        metadata_matches(&mut sql, &terms);
        sql.push(" THEN 2 ELSE 1 END");
    }
    sql.push(
        "::integer AS score FROM sessions s JOIN sources ON sources.id = s.source_id \
        WHERE s.deleted_at IS NULL AND s.retrieval_title IS NOT NULL",
    );
    if let Some(repository) = &query.repository {
        sql.push(" AND s.repository = ")
            .push_bind(repository.clone());
    }
    if !terms.is_empty() {
        sql.push(" AND (");
        metadata_matches(&mut sql, &terms);
        sql.push(" OR EXISTS (SELECT 1 FROM messages m WHERE m.source_id = s.source_id AND m.session_id = s.session_id AND ");
        matches(&mut sql, search_column(query.include_tools), &terms);
        sql.push("))");
    }
    sql.push("), page AS (SELECT * FROM ranked s");
    if let Some(after) = after {
        sql.push(" WHERE (s.score, s.activity, s.source_id, s.session_id) < (")
            .push_bind(after.score)
            .push(", ")
            .push_bind(after.activity)
            .push(", ")
            .push_bind(after.source)
            .push(", ")
            .push_bind(after.session)
            .push(")");
    }
    const ORDER: &str =
        " ORDER BY s.score DESC, s.activity DESC, s.source_id DESC, s.session_id DESC";
    sql.push(ORDER).push(" LIMIT ").push_bind(limit as i64 + 1);
    sql.push(concat!(
        ") SELECT s.*, (SELECT count(*) FROM messages m WHERE m.source_id = s.source_id \
         AND m.session_id = s.session_id) AS message_count, ",
        reference::shared!("s"),
        " AS shared, "
    ));
    if terms.is_empty() {
        sql.push("NULL::integer AS hit_position, NULL::bigint AS hit_offset, NULL::text AS hit_excerpt FROM page s");
    } else {
        sql.push("hit.position AS hit_position, hit.hit_offset, hit.hit_excerpt FROM page s LEFT JOIN LATERAL \
            (SELECT m.position, evidence.hit_offset, evidence.hit_excerpt FROM messages m");
        passage(&mut sql, &terms[0], query.include_tools);
        sql.push(" WHERE m.source_id = s.source_id AND m.session_id = s.session_id AND ");
        matches(&mut sql, search_column(query.include_tools), &terms);
        sql.push(" ORDER BY m.position DESC LIMIT 1) hit ON true");
    }
    sql.push(ORDER);
    let operation = if terms.is_empty() {
        "retrieval.recent"
    } else {
        "retrieval.find"
    };
    let mut connection = search_connection(&pool, operation).await?;
    let coverage = coverage(&mut connection).await?;
    let rows = search_query(
        operation,
        sql.build_query_as::<FindRow>().fetch_all(&mut *connection),
    )
    .await?;
    drop(connection);
    let mut response = json!({"sessions": [], "coverage": coverage, "next_cursor": null});
    let mut last_cursor = None;
    for row in rows {
        if response["sessions"].as_array().unwrap().len() == limit {
            response["next_cursor"] = json!(last_cursor);
            break;
        }
        let session = reference::format(
            row.source_id,
            row.alias.as_deref(),
            &row.session_id,
            row.shared,
        );
        let matched = match (row.hit_position, row.hit_offset, row.hit_excerpt) {
            (Some(position), Some(offset), Some(excerpt)) => json!({
                "index": position + 1, "url": reader.link(&session, Some(position + 1)), "excerpt": excerpt,
                "read_cursor": ReadPosition {
                    source: row.source_id, session: row.session_id.clone(), revision: row.revision,
                    start: position + 1, end: position + 1, offset,
                }.encode(query.include_tools),
            }),
            _ => Value::Null,
        };
        let cursor = page::encode(&Cursor::Find {
            query: query.clone(),
            after: FindKey {
                score: row.score,
                activity: row.activity,
                source: row.source_id,
                session: row.session_id,
            },
        });
        response["sessions"].as_array_mut().unwrap().push(json!({
            "session": session, "url": reader.link(&session, None), "title": row.title.chars().take(512).collect::<String>(),
            "repository": row.repository, "revision": row.revision.to_string(),
            "parent_session": reference::parent(row.source_id, row.alias.as_deref(), row.parent_id.as_deref()),
            "captured_at": row.captured_at, "message_count": row.message_count, "status": row.status, "match": matched,
        }));
        // Reserve the continuation before accepting an entry: it can be several KiB.
        response["next_cursor"] = json!(cursor);
        if !fits(&response) {
            response["sessions"].as_array_mut().unwrap().pop();
            response["next_cursor"] = json!(last_cursor);
            break;
        }
        last_cursor = Some(cursor);
        response["next_cursor"] = Value::Null;
    }
    Ok(Json(response))
}

#[derive(FromRow)]
struct Session {
    source_id: Uuid,
    session_id: String,
    parent_id: Option<String>,
    alias: Option<String>,
    revision: i64,
    captured_at: DateTime<Utc>,
    retrieval_title: Option<String>,
    message_count: i64,
    shared: bool,
}

impl Named for Session {
    fn name(&self) -> (Uuid, Option<&str>, &str) {
        (self.source_id, self.alias.as_deref(), &self.session_id)
    }
}

impl Session {
    fn reference(&self) -> String {
        reference::format(
            self.source_id,
            self.alias.as_deref(),
            &self.session_id,
            self.shared,
        )
    }

    fn parent(&self) -> Option<String> {
        reference::parent(
            self.source_id,
            self.alias.as_deref(),
            self.parent_id.as_deref(),
        )
    }
}

/// The indexed session a call names: its reference, or the exact session a
/// cursor continues from `source`.
async fn session(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    input: &str,
    source: Option<Uuid>,
    expected: Option<i64>,
) -> Result<Session, ApiError> {
    let reference = match source {
        Some(source) => Reference::exact(source, input)?,
        None => Reference::parse(input)?,
    };
    let session: Session = reference
        .resolve(
            concat!(
                "SELECT s.source_id, s.session_id, s.parent_id, sources.alias, s.revision, s.captured_at, s.retrieval_title, \
                 (SELECT count(*) FROM messages m WHERE m.source_id = s.source_id AND m.session_id = s.session_id) AS message_count, ",
                reference::shared!("s"),
                " AS shared"
            ),
            &mut **tx,
        )
        .await?;
    if expected.is_some_and(|revision| revision != session.revision) {
        return Err(ApiError::session_changed(session.revision));
    }
    if session.retrieval_title.is_none() {
        return Err(not_indexed());
    }
    Ok(session)
}

fn not_indexed() -> ApiError {
    ApiError::new(StatusCode::CONFLICT, "not_indexed")
}

#[derive(FromRow)]
struct Match {
    position: i32,
    hit_offset: i64,
    hit_excerpt: String,
}

async fn search(State(pool): State<PgPool>, request: Request) -> Result<Json<Value>, ApiError> {
    let reader = ReaderUrl::from_headers(request.headers())?;
    let (query, source, expected, before) =
        match request::json::<Input<Search>>(request, MAX_BODY).await? {
            Input::Initial(query) => {
                let revision = query
                    .revision
                    .as_deref()
                    .map(request::revision)
                    .transpose()?;
                (query, None, revision, MAX_POSITION)
            }
            Input::Continuation(value) => match page::decode(&value.cursor)? {
                Cursor::Search {
                    source,
                    session,
                    query,
                    revision,
                    include_tools,
                    limit,
                    before,
                } if revision > 0 && (0..MAX_POSITION).contains(&before) => (
                    Search {
                        session,
                        query,
                        revision: None,
                        include_tools,
                        limit,
                    },
                    Some(source),
                    Some(revision),
                    before,
                ),
                _ => return Err(ApiError::malformed()),
            },
        };
    let terms = request::terms(&query.query)?;
    let limit = usize::from(page::limit(query.limit, 20, 100)?);
    let mut connection = search_connection(&pool, "retrieval.search").await?;
    let mut tx = connection
        .begin_with(CONSISTENT_READ)
        .await
        .map_err(ApiError::database("retrieval.search_begin"))?;
    let state = session(&mut tx, &query.session, source, expected).await?;
    let reference = state.reference();
    let mut sql = QueryBuilder::new(
        "SELECT m.position, evidence.hit_offset, evidence.hit_excerpt FROM messages m",
    );
    passage(&mut sql, &terms[0], query.include_tools);
    sql.push(" WHERE m.source_id = ")
        .push_bind(state.source_id)
        .push(" AND m.session_id = ")
        .push_bind(state.session_id.clone())
        .push(" AND m.position < ")
        .push_bind(before)
        .push(" AND ");
    matches(&mut sql, search_column(query.include_tools), &terms);
    sql.push(" ORDER BY m.position DESC LIMIT ")
        .push_bind(limit as i64 + 1);
    let rows = search_query(
        "retrieval.search",
        sql.build_query_as::<Match>().fetch_all(&mut *tx),
    )
    .await?;
    tx.commit()
        .await
        .map_err(ApiError::database("retrieval.commit"))?;
    drop(connection);
    let mut response = json!({
        "session": reference, "url": reader.link(&reference, None), "revision": state.revision.to_string(),
        "captured_at": state.captured_at, "message_count": state.message_count, "parent_session": state.parent(),
        "matches": [], "next_cursor": null,
    });
    let mut last_cursor = None;
    for row in rows {
        if response["matches"].as_array().unwrap().len() == limit {
            response["next_cursor"] = json!(last_cursor);
            break;
        }
        let cursor = page::encode(&Cursor::Search {
            source: state.source_id,
            session: state.session_id.clone(),
            query: query.query.clone(),
            revision: state.revision,
            include_tools: query.include_tools,
            limit: query.limit,
            before: row.position,
        });
        response["matches"].as_array_mut().unwrap().push(json!({
            "index": row.position + 1, "url": reader.link(&reference, Some(row.position + 1)), "excerpt": row.hit_excerpt,
            "read_cursor": ReadPosition {
                source: state.source_id, session: state.session_id.clone(), revision: state.revision,
                start: row.position + 1, end: row.position + 1, offset: row.hit_offset,
            }.encode(query.include_tools),
        }));
        response["next_cursor"] = json!(cursor);
        if !fits(&response) {
            response["matches"].as_array_mut().unwrap().pop();
            response["next_cursor"] = json!(last_cursor);
            break;
        }
        last_cursor = Some(cursor);
        response["next_cursor"] = Value::Null;
    }
    Ok(Json(response))
}

#[derive(FromRow)]
struct Chunk {
    position: i32,
    message_id: String,
    role: Option<String>,
    total_bytes: Option<i64>,
    chunk: Option<Vec<u8>>,
    detail: Option<Vec<u8>>,
    #[sqlx(json(nullable))]
    outline: Option<outline::Outline>,
    has_tools: bool,
}

async fn unpack_chunk(bytes: Vec<u8>, offset: i64) -> Result<(Vec<u8>, i64), ApiError> {
    tokio::task::spawn_blocking(move || {
        let decoded = detail::decode(&bytes).map_err(|_| detail::invalid())?;
        let text = decoded.text();
        let rest = text
            .get(offset as usize..)
            .ok_or_else(ApiError::malformed)?;
        Ok((
            rest.as_bytes()[..rest.len().min(PAGE_BYTES)].to_vec(),
            text.len() as i64,
        ))
    })
    .await
    .map_err(|_| detail::invalid())?
}

async fn read(State(pool): State<PgPool>, request: Request) -> Result<Json<Value>, ApiError> {
    let reader = ReaderUrl::from_headers(request.headers())?;
    let (input, source, expected, start, end, offset, include_details) =
        match request::json::<Input<Read>>(request, MAX_BODY).await? {
            Input::Initial(query) => {
                let start = query.start.unwrap_or(1);
                (
                    query.session,
                    None,
                    query
                        .revision
                        .as_deref()
                        .map(request::revision)
                        .transpose()?,
                    start,
                    query.end.unwrap_or(start),
                    0,
                    query.include_details,
                )
            }
            Input::Continuation(value) => {
                let (position, include_details) = match page::decode(&value.cursor)? {
                    Cursor::Read(position) => (position, true),
                    Cursor::Conversation(position) => (position, false),
                    _ => return Err(ApiError::malformed()),
                };
                if position.revision <= 0 {
                    return Err(ApiError::malformed());
                }
                (
                    position.session,
                    Some(position.source),
                    Some(position.revision),
                    position.start,
                    position.end,
                    position.offset,
                    include_details,
                )
            }
        };
    if start < 1 || end < start || end > MAX_POSITION || !(0..=64 * 1024 * 1024).contains(&offset) {
        return Err(ApiError::malformed());
    }
    let mut tx = consistent_read(&pool).await?;
    let state = session(&mut tx, &input, source, expected).await?;
    let reference = state.reference();
    let end = end.min(state.message_count as i32);
    let mut response = json!({
        "session": reference, "url": reader.link(&reference, None), "revision": state.revision.to_string(),
        "captured_at": state.captured_at, "message_count": state.message_count, "parent_session": state.parent(),
        "messages": [], "next_cursor": null,
    });
    let (text, activity, packed) = if include_details {
        // Don't transfer up to 200 large frames for a single 24 KiB page.
        // A large frame after the first row starts its own page.
        (
            "retrieval_text",
            "NULL::jsonb AS outline, false AS has_tools",
            "CASE WHEN position = $3 OR octet_length(detail) <= $6 THEN detail END",
        )
    } else {
        (
            "conversation_text",
            // Old projections still tell us when a reply included tools.
            "CASE WHEN position <> $3 OR $5 = 0 THEN outline END AS outline, \
             octet_length(tool_text) > 0 AS has_tools",
            "NULL::bytea",
        )
    };
    let sql = format!(
        "SELECT position, message_id, retrieval_role AS role, {activity}, {packed} AS detail, \
         octet_length({text})::bigint AS total_bytes, \
         substring(convert_to({text}, 'UTF8') FROM \
           (CASE WHEN position = $3 THEN $5 ELSE 0 END)::integer + 1 FOR $6) AS chunk \
         FROM messages WHERE source_id = $1 AND session_id = $2 \
         AND position >= $3 AND position < $4 ORDER BY position LIMIT 200"
    );
    let mut stream = sqlx::query_as::<_, Chunk>(AssertSqlSafe(sql))
        .bind(state.source_id)
        .bind(state.session_id.clone())
        .bind(start - 1)
        .bind(end)
        .bind(offset)
        .bind(PAGE_BYTES as i32)
        .fetch(&mut *tx);
    // A tiny frame can expand into a large attachment. Limit cumulative
    // decoded bytes independently of the response and transfer limits.
    let mut remaining = 1024 * 1024usize;
    while let Some(row) = stream
        .try_next()
        .await
        .map_err(ApiError::database("retrieval.read"))?
    {
        let role = row.role.ok_or_else(not_indexed)?;
        let offset = if row.position == start - 1 { offset } else { 0 };
        let (bytes, total) = match (row.chunk, row.total_bytes, row.detail) {
            (Some(bytes), Some(total), None) => (bytes, total),
            (None, None, Some(frame)) => {
                let size = detail::decoded_size(&frame).map_err(|_| detail::invalid())?;
                if size > remaining && row.position > start - 1 {
                    break;
                }
                remaining = remaining.saturating_sub(size);
                unpack_chunk(frame, offset).await?
            }
            // The preceding entry already set the continuation to this position.
            (None, None, None) if include_details && row.position > start - 1 => break,
            _ => return Err(not_indexed()),
        };
        if offset > total {
            return Err(ApiError::malformed());
        }
        let text = match std::str::from_utf8(&bytes) {
            Ok(text) => text,
            Err(error) if error.error_len().is_none() => {
                std::str::from_utf8(&bytes[..error.valid_up_to()]).unwrap()
            }
            Err(_) => return Err(ApiError::malformed()),
        };
        let mut boundaries: Vec<_> = text.char_indices().map(|(index, _)| index).collect();
        boundaries.push(text.len());
        let mut low = 0;
        let mut high = boundaries.len() - 1;
        let mut entry = json!({
            "index": row.position + 1, "url": reader.link(&reference, Some(row.position + 1)),
            "id": row.message_id, "role": role,
            "text": "", "offset_bytes": offset, "total_bytes": total,
        });
        if !include_details && offset == 0 {
            let hints = outline::activity(row.outline, row.has_tools, total == 0);
            if !hints.is_empty() {
                entry["activity"] = Value::Array(hints);
            }
        }
        response["messages"].as_array_mut().unwrap().push(entry);
        let last = response["messages"].as_array().unwrap().len() - 1;
        let cursor = |start, offset| {
            ReadPosition {
                source: state.source_id,
                session: state.session_id.clone(),
                revision: state.revision,
                start,
                end,
                offset,
            }
            .encode(include_details)
        };
        let continuation = |length: usize| {
            let next_offset = offset + length as i64;
            if next_offset < total {
                Some(cursor(row.position + 1, next_offset))
            } else if row.position + 1 < end {
                Some(cursor(row.position + 2, 0))
            } else {
                None
            }
        };
        while low < high {
            let middle = (low + high).div_ceil(2);
            response["messages"][last]["text"] = json!(&text[..boundaries[middle]]);
            response["next_cursor"] = json!(continuation(boundaries[middle]));
            if fits(&response) {
                low = middle;
            } else {
                high = middle - 1;
            }
        }
        let length = boundaries[low];
        response["messages"][last]["text"] = json!(&text[..length]);
        response["next_cursor"] = json!(continuation(length));
        if (low == 0 && !text.is_empty()) || !fits(&response) {
            response["messages"].as_array_mut().unwrap().pop();
            response["next_cursor"] = json!(cursor(row.position + 1, offset));
            break;
        }
        if offset + (length as i64) < total {
            break;
        }
    }
    drop(stream);
    tx.commit()
        .await
        .map_err(ApiError::database("retrieval.commit"))?;
    if !fits(&response) {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "response_too_large",
        ));
    }
    Ok(Json(response))
}

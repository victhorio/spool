use std::{future::Future, time::Instant};

use axum::{
    Json, Router,
    extract::{Request, State},
    http::{HeaderMap, StatusCode},
    routing::post,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{
    AssertSqlSafe, Connection, FromRow, PgPool, Postgres, QueryBuilder, pool::PoolConnection,
};
use uuid::Uuid;

use crate::{
    CONSISTENT_READ, Discovery, PAGE_BYTES, consistent_read,
    delivery::{self, Status},
    detail,
    error::ApiError,
    outline, page,
    reference::{self, Focus, Named, Passage, PassageText, Reference, valid_id},
    request::{self, Query},
    timeline,
};

mod cursor;
mod legacy;
mod range;
use cursor::{Cursor, FindKey, ReadPosition};
use range::Range;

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

pub(crate) fn discovery_routes() -> Router<Discovery> {
    Router::new().route("/v1/agent/discover", post(discover))
}

pub(crate) fn reader_search_routes() -> Router<PgPool> {
    Router::new().route("/api/session-evidence", axum::routing::get(reader_search))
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
    #[serde(default)]
    timeline: bool,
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

fn metadata_matches(sql: &mut QueryBuilder<Postgres>, terms: &[String], discovery: bool) {
    sql.push("(");
    matches(
        sql,
        if discovery {
            "s.archive_title"
        } else {
            "s.retrieval_title"
        },
        terms,
    );
    sql.push(" OR ");
    matches(sql, "s.session_id", terms);
    sql.push(")");
}

#[derive(FromRow, Serialize)]
struct Coverage {
    total_sessions: i64,
    indexed_sessions: i64,
    unassigned_repository_sessions: i64,
}

#[derive(FromRow)]
struct FindRow {
    source_id: Uuid,
    alias: Option<String>,
    session_id: String,
    parent_id: Option<String>,
    fork_id: Option<String>,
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
    hit_id: Option<String>,
    hit_kind: Option<String>,
    hit_part: Option<i32>,
    hit_fingerprint: Option<[u8; 32]>,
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

    fn entry(&self, reference: &str, id: &str, revision: i64) -> Option<String> {
        self.0
            .as_deref()
            .map(|reader| reference::entry_link(reader, reference, id, revision))
    }
}

fn fits(value: &Value) -> bool {
    serde_json::to_vec(value).expect("serializable page").len() <= PAGE_BYTES
}

fn passage_hit(reader: &ReaderUrl, entry: &str, passage: Passage, excerpt: String) -> Value {
    json!({
        "index": passage.index, "entry": entry, "kind": passage.focus.kind, "part": passage.focus.part,
        "offset": passage.offset, "excerpt": excerpt,
        "url": reader.0.as_deref().map(|reader| passage.url(reader)),
        "read_cursor": passage.encode(),
    })
}

async fn find(State(pool): State<PgPool>, request: Request) -> Result<Json<Value>, ApiError> {
    find_sessions(&pool, None, request).await
}

async fn discover(
    State(discovery): State<Discovery>,
    request: Request,
) -> Result<Json<Value>, ApiError> {
    find_sessions(&discovery.indexed, Some(&discovery.short), request).await
}

const FIND_ORDER: &str =
    " ORDER BY s.score DESC, s.activity DESC, s.source_id DESC, s.session_id DESC";

fn find_before(sql: &mut QueryBuilder<Postgres>, after: &FindKey) {
    sql.push("(s.score, s.activity, s.source_id, s.session_id) < (")
        .push_bind(after.score)
        .push(", ")
        .push_bind(after.activity)
        .push(", ")
        .push_bind(after.source)
        .push(", ")
        .push_bind(after.session.clone())
        .push(")");
}

fn find_sql(
    query: &Find,
    terms: &[String],
    after: Option<&FindKey>,
    limit: usize,
    discovery: bool,
    probe: Option<usize>,
) -> QueryBuilder<Postgres> {
    let content_search = discovery && !terms.is_empty();
    let shortlist = content_search && probe.is_none();
    let mut sql = QueryBuilder::new("");
    if shortlist {
        timeline::candidates(&mut sql, terms, None);
        sql.push(", ");
    } else {
        sql.push("WITH ");
    }
    sql.push(if content_search {
        "ranked AS MATERIALIZED ("
    } else {
        "ranked AS ("
    });
    sql.push("SELECT s.source_id,sources.alias,s.session_id,s.parent_id,s.fork_id,s.revision,s.repository,s.captured_at, ");
    sql.push(if discovery {
        "coalesce(s.archive_title,s.session_id) AS title, coalesce(s.archive_activity,"
    } else {
        "s.retrieval_title AS title, coalesce(s.activity,"
    })
    .push(concat!(
        "(extract(epoch FROM s.received_at)*1000)::bigint) AS activity, ",
        delivery::status!(),
        " AS status, "
    ));
    if terms.is_empty() {
        sql.push("0");
    } else {
        sql.push("CASE WHEN ");
        metadata_matches(&mut sql, terms, discovery);
        sql.push(" THEN 2 ELSE 1 END");
    }
    sql.push("::integer AS score");
    if shortlist {
        sql.push(", candidate.message_ids");
    }
    sql.push(" FROM sessions s JOIN sources ON sources.id = s.source_id");
    if shortlist {
        sql.push(" LEFT JOIN content_candidates candidate USING (source_id,session_id)");
    }
    sql.push(" WHERE s.deleted_at IS NULL");
    if !discovery {
        sql.push(" AND s.retrieval_title IS NOT NULL");
    }
    if let Some(repository) = &query.repository {
        sql.push(" AND s.repository = ")
            .push_bind(repository.clone());
    }
    if !terms.is_empty() && probe.is_none() {
        sql.push(" AND (");
        metadata_matches(&mut sql, terms, discovery);
        if content_search {
            sql.push(" OR candidate.session_id IS NOT NULL)");
        } else {
            sql.push(" OR EXISTS (SELECT 1 FROM messages m WHERE m.source_id = s.source_id AND m.session_id = s.session_id AND ");
            matches(&mut sql, legacy::column(query.include_tools), terms);
            sql.push("))");
        }
    }
    if content_search {
        // PostgreSQL 17 can preserve the materialized rank through the lateral
        // check, so a page need only open enough candidates to fill its limit.
        sql.push(" ORDER BY score DESC, activity DESC, s.source_id DESC, s.session_id DESC)");
        if let Some(size) = probe {
            sql.push(", probe AS MATERIALIZED (SELECT * FROM ranked s");
            if let Some(after) = after {
                sql.push(" WHERE ");
                find_before(&mut sql, after);
            }
            sql.push(FIND_ORDER)
                .push(" LIMIT ")
                .push_bind(size as i64)
                .push(")");
        }
        sql.push(", page AS (SELECT s.*, hit.position AS hit_position, hit.byte_offset AS hit_offset, \
                     hit.excerpt AS hit_excerpt, hit.message_id AS hit_id, hit.kind AS hit_kind, hit.part AS hit_part, \
                     hit.fingerprint AS hit_fingerprint FROM ")
            .push(if probe.is_some() { "probe" } else { "ranked" })
            .push(" s LEFT JOIN LATERAL ");
        timeline::latest_hit(&mut sql, terms, "s", probe.is_some());
        sql.push(" hit ON true WHERE (s.score=2 OR hit.message_id IS NOT NULL)");
    } else {
        sql.push("), page AS (SELECT * FROM ranked s");
    }
    if let Some(after) = after.filter(|_| probe.is_none()) {
        sql.push(if content_search { " AND " } else { " WHERE " });
        find_before(&mut sql, after);
    }
    sql.push(FIND_ORDER)
        .push(" LIMIT ")
        .push_bind(limit as i64 + 1);
    sql.push(concat!(
        ") SELECT s.source_id,s.alias,s.session_id,s.parent_id,s.fork_id,s.revision,s.repository, \
         s.captured_at,s.title,s.activity,s.status,s.score, \
         (SELECT count(*) FROM messages m WHERE m.source_id = s.source_id \
         AND m.session_id = s.session_id) AS message_count, ",
        reference::shared!("s"),
        " AS shared"
    ));
    if terms.is_empty() {
        sql.push(
            ", NULL::integer AS hit_position, NULL::bigint AS hit_offset, NULL::text AS hit_excerpt, \
             NULL::text AS hit_id, NULL::text AS hit_kind, NULL::integer AS hit_part, NULL::bytea AS hit_fingerprint FROM page s",
        );
    } else if content_search {
        sql.push(
            ", s.hit_position,s.hit_offset,s.hit_excerpt,s.hit_id,s.hit_kind,s.hit_part,s.hit_fingerprint FROM page s",
        );
    } else {
        sql.push(
            ", hit.position AS hit_position, hit.hit_offset, hit.hit_excerpt, \
             NULL::text AS hit_id, NULL::text AS hit_kind, NULL::integer AS hit_part, NULL::bytea AS hit_fingerprint FROM page s LEFT JOIN LATERAL \
            (SELECT m.position, evidence.hit_offset, evidence.hit_excerpt FROM messages m",
        );
        legacy::passage(&mut sql, &terms[0], query.include_tools);
        sql.push(" WHERE m.source_id = s.source_id AND m.session_id = s.session_id AND ");
        matches(&mut sql, legacy::column(query.include_tools), terms);
        sql.push(" ORDER BY m.position DESC LIMIT 1) hit ON true");
    }
    sql.push(FIND_ORDER);
    sql
}

async fn find_sessions(
    pool: &PgPool,
    short_discovery: Option<&PgPool>,
    request: Request,
) -> Result<Json<Value>, ApiError> {
    let discovery = short_discovery.is_some();
    let reader = ReaderUrl::from_headers(request.headers())?;
    let (query, after) = match request::json(request, MAX_BODY).await? {
        Input::Initial(query) => (query, None),
        Input::Continuation(value) => match page::decode(if discovery {
            value
                .cursor
                .strip_prefix("d.")
                .ok_or_else(ApiError::malformed)?
        } else {
            &value.cursor
        })? {
            Cursor::Find { query, after }
                if !discovery && valid_id(&after.session) && (0..=2).contains(&after.score) =>
            {
                (query, Some(after))
            }
            Cursor::Discover { query, after }
                if discovery && valid_id(&after.session) && (0..=2).contains(&after.score) =>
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
    if (discovery && query.include_tools)
        || query
            .repository
            .as_ref()
            .is_some_and(|value| value.is_empty() || value.len() > 1024 || value.contains('\0'))
    {
        return Err(ApiError::malformed());
    }
    let operation = if terms.is_empty() {
        "retrieval.recent"
    } else {
        "retrieval.find"
    };
    let short = short_discovery.filter(|_| timeline::short_query(&terms));
    let mut connection = search_connection(short.unwrap_or(pool), operation).await?;
    let coverage = if discovery {
        search_query("timeline.coverage", sqlx::query_as(
            "SELECT count(*) AS total_sessions, count(*) FILTER (WHERE archive_title IS NOT NULL AND NOT EXISTS ( \
                SELECT 1 FROM timeline_entries t WHERE t.source_id=s.source_id AND t.session_id=s.session_id \
                AND t.items IS NULL)) AS indexed_sessions, \
                count(*) FILTER (WHERE repository IS NULL) AS unassigned_repository_sessions \
             FROM sessions s WHERE deleted_at IS NULL",
        ).fetch_one(&mut *connection)).await?
    } else {
        legacy::coverage(&mut connection).await?
    };
    let probe = short.and_then(|_| timeline::short_probe_size(limit));
    let mut sql = find_sql(&query, &terms, after.as_ref(), limit, discovery, probe);
    let mut rows = search_query(
        operation,
        sql.build_query_as::<FindRow>().fetch_all(&mut *connection),
    )
    .await?;
    // A probe page needs the extra row to know that it has a continuation.
    if probe.is_some() && rows.len() <= limit {
        let mut sql = find_sql(&query, &terms, after.as_ref(), limit, discovery, None);
        rows = search_query(
            operation,
            sql.build_query_as::<FindRow>().fetch_all(&mut *connection),
        )
        .await?;
    }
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
            discovery || row.shared,
        );
        let matched = match (
            row.hit_position,
            row.hit_offset,
            row.hit_excerpt,
            row.hit_id,
            row.hit_kind,
            row.hit_fingerprint,
        ) {
            (
                Some(position),
                Some(offset),
                Some(excerpt),
                Some(id),
                Some(kind),
                Some(fingerprint),
            ) => passage_hit(
                &reader,
                &id,
                Passage {
                    source: row.source_id,
                    session: row.session_id.clone(),
                    revision: row.revision,
                    index: position + 1,
                    offset,
                    focus: Focus {
                        kind,
                        part: row.hit_part,
                    },
                    fingerprint,
                },
                excerpt,
            ),
            (Some(position), Some(offset), Some(excerpt), _, _, _) => json!({
                "index": position + 1, "url": reader.link(&session, Some(position + 1)), "excerpt": excerpt,
                "read_cursor": ReadPosition {
                    source: row.source_id, session: row.session_id.clone(), revision: row.revision,
                    start: position + 1, end: position + 1, offset,
                }.encode(query.include_tools),
            }),
            _ => Value::Null,
        };
        let after = FindKey {
            score: row.score,
            activity: row.activity,
            source: row.source_id,
            session: row.session_id,
        };
        let cursor = if discovery {
            format!(
                "d.{}",
                page::encode(&Cursor::Discover {
                    query: query.clone(),
                    after,
                })
            )
        } else {
            page::encode(&Cursor::Find {
                query: query.clone(),
                after,
            })
        };
        let mut found = json!({
            "session": session, "url": reader.link(&session, None), "title": row.title.chars().take(512).collect::<String>(),
            "repository": row.repository, "revision": row.revision.to_string(),
            "parent_session": reference::parent(row.source_id, row.alias.as_deref(), row.parent_id.as_deref()),
            "captured_at": row.captured_at, "message_count": row.message_count, "status": row.status, "match": matched,
        });
        if discovery && let Some(fork) = row.fork_id.as_deref() {
            found["fork_session"] = json!(reference::parent(
                row.source_id,
                row.alias.as_deref(),
                Some(fork)
            ));
        }
        response["sessions"].as_array_mut().unwrap().push(found);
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
    fork_id: Option<String>,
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
    fn reference(&self, always_qualify: bool) -> String {
        reference::format(
            self.source_id,
            self.alias.as_deref(),
            &self.session_id,
            self.shared || always_qualify,
        )
    }

    fn response(&self, reader: &ReaderUrl, reference: &str, typed: bool) -> Value {
        let related = |id: &Option<String>| {
            reference::parent(self.source_id, self.alias.as_deref(), id.as_deref())
        };
        let mut response = json!({
            "session": reference, "url": reader.link(reference, None), "revision": self.revision.to_string(),
            "captured_at": self.captured_at, "message_count": self.message_count, "parent_session": related(&self.parent_id),
            "next_cursor": null,
        });
        if typed && let Some(fork) = related(&self.fork_id) {
            response["fork_session"] = json!(fork);
        }
        response
    }
}

/// The indexed session a call names: its reference, or the exact session a
/// cursor continues from `source`.
async fn session(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    input: &str,
    source: Option<Uuid>,
    expected: Option<i64>,
    require_legacy_index: bool,
) -> Result<Session, ApiError> {
    let reference = match source {
        Some(source) => Reference::exact(source, input)?,
        None => Reference::parse(input)?,
    };
    let session: Session = reference
        .resolve(
            concat!(
                "SELECT s.source_id, s.session_id, s.parent_id, s.fork_id, sources.alias, s.revision, s.captured_at, s.retrieval_title, \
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
    if require_legacy_index && session.retrieval_title.is_none() {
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
    entry: String,
    hit_offset: i64,
    hit_excerpt: String,
    kind: Option<String>,
    part: Option<i32>,
    fingerprint: Option<[u8; 32]>,
}

async fn search(State(pool): State<PgPool>, request: Request) -> Result<Json<Value>, ApiError> {
    let reader = ReaderUrl::from_headers(request.headers())?;
    search_messages(pool, reader, request::json(request, MAX_BODY).await?, false).await
}

#[derive(Deserialize)]
#[serde(untagged)]
enum EvidenceQuery {
    Search {
        session: String,
        revision: String,
        q: String,
    },
    Cursor(Continuation),
}

async fn reader_search(
    State(pool): State<PgPool>,
    Query(query): Query<EvidenceQuery>,
) -> Result<Json<Value>, ApiError> {
    let input = match query {
        EvidenceQuery::Search {
            session,
            revision,
            q,
        } => Input::Initial(Search {
            session,
            query: q,
            revision: Some(revision),
            include_tools: true,
            limit: Some(20),
            timeline: true,
        }),
        EvidenceQuery::Cursor(cursor) => Input::Continuation(cursor),
    };
    search_messages(pool, ReaderUrl(Some(String::new())), input, true).await
}

async fn search_messages(
    pool: PgPool,
    reader: ReaderUrl,
    input: Input<Search>,
    evidence_only: bool,
) -> Result<Json<Value>, ApiError> {
    let (query, source, expected, before) = match input {
        Input::Initial(query) => {
            let revision = query
                .revision
                .as_deref()
                .map(request::revision)
                .transpose()?;
            (query, None, revision, MAX_POSITION)
        }
        Input::Continuation(value) => {
            let scoped = value.cursor.strip_prefix("e.");
            match page::decode(scoped.unwrap_or(&value.cursor))? {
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
                        timeline: scoped.is_some(),
                    },
                    Some(source),
                    Some(revision),
                    before,
                ),
                _ => return Err(ApiError::malformed()),
            }
        }
    };
    if evidence_only && (!query.include_tools || !query.timeline) {
        return Err(ApiError::malformed());
    }
    let terms = request::terms(&query.query)?;
    let limit = usize::from(page::limit(query.limit, 20, 100)?);
    let mut connection = search_connection(&pool, "retrieval.search").await?;
    let mut tx = connection
        .begin_with(CONSISTENT_READ)
        .await
        .map_err(ApiError::database("retrieval.search_begin"))?;
    let state = session(&mut tx, &query.session, source, expected, !query.timeline).await?;
    let reference = state.reference(query.timeline);
    let coverage = if query.timeline {
        let (pending, incomplete): (bool, bool) = sqlx::query_as(
            "SELECT count(*) FILTER (WHERE t.items IS NULL AND NOT coalesce(t.invalid_evidence OR t.unsupported,false)) > 0, \
                    count(*) FILTER (WHERE t.invalid_evidence OR t.unsupported OR ($3 AND t.items IS NOT NULL AND t.tools IS NULL)) > 0 \
             FROM messages m LEFT JOIN timeline_entries t USING (source_id,session_id,message_id) \
             WHERE m.source_id=$1 AND m.session_id=$2",
        )
        .bind(state.source_id)
        .bind(&state.session_id)
        .bind(query.include_tools)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::database("retrieval.pending"))?;
        Some(json!({"pending": pending, "incomplete": incomplete}))
    } else {
        None
    };
    let mut sql = QueryBuilder::new(if query.timeline {
        "SELECT m.position, m.message_id AS entry, item.byte_offset AS hit_offset, item.excerpt AS hit_excerpt, item.kind, item.part, \
           item.fingerprint \
         FROM messages m JOIN timeline_entries t USING (source_id,session_id,message_id)"
    } else {
        "SELECT m.position, m.message_id AS entry, evidence.hit_offset, evidence.hit_excerpt, \
          NULL::text AS kind, NULL::integer AS part, NULL::bytea AS fingerprint FROM messages m"
    });
    if query.timeline {
        timeline::hit(&mut sql, &terms, query.include_tools);
        sql.push(" AND ");
    } else {
        legacy::passage(&mut sql, &terms[0], query.include_tools);
        sql.push(" WHERE ");
    }
    sql.push("m.source_id = ")
        .push_bind(state.source_id)
        .push(" AND m.session_id = ")
        .push_bind(state.session_id.clone())
        .push(" AND m.position < ")
        .push_bind(before);
    if !query.timeline {
        sql.push(" AND ");
        matches(&mut sql, legacy::column(query.include_tools), &terms);
    }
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
    let mut response = state.response(&reader, &reference, query.timeline);
    if let Some(coverage) = coverage {
        response["coverage"] = coverage;
    }
    response["matches"] = json!([]);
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
        let cursor = if query.timeline {
            format!("e.{cursor}")
        } else {
            cursor
        };
        let position = ReadPosition {
            source: state.source_id,
            session: state.session_id.clone(),
            revision: state.revision,
            start: row.position + 1,
            end: row.position + 1,
            offset: row.hit_offset,
        };
        let matched = if let (Some(kind), Some(fingerprint)) = (row.kind, row.fingerprint) {
            passage_hit(
                &reader,
                &row.entry,
                Passage {
                    source: position.source,
                    session: position.session,
                    revision: position.revision,
                    index: position.start,
                    offset: position.offset,
                    focus: Focus {
                        kind,
                        part: row.part,
                    },
                    fingerprint,
                },
                row.hit_excerpt,
            )
        } else {
            json!({
                "index": row.position + 1, "excerpt": row.hit_excerpt,
                "url": reader.link(&reference, Some(row.position + 1)),
                "read_cursor": position.encode(query.include_tools),
            })
        };
        response["matches"].as_array_mut().unwrap().push(matched);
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
    fingerprint: Option<[u8; 32]>,
    chunk: Option<Vec<u8>>,
    detail: Option<Vec<u8>>,
    payload_hash: Vec<u8>,
    #[sqlx(json(nullable))]
    outline: Option<outline::Outline>,
    #[sqlx(json(nullable))]
    timeline_activity: Option<Value>,
    has_tools: bool,
    // Present only when the archive timeline is required but not ready.
    pending: Option<bool>,
}

async fn unpack_chunk(
    evidence: detail::Evidence,
    offset: i64,
    typed: bool,
) -> Result<(Vec<u8>, i64, Option<[u8; 32]>), ApiError> {
    tokio::task::spawn_blocking(move || {
        let decoded = evidence.open()?;
        let text = decoded.rendering().ok_or_else(detail::invalid)?;
        let rest = text
            .get(offset as usize..)
            .ok_or_else(ApiError::malformed)?;
        Ok((
            rest.as_bytes()[..rest.len().min(PAGE_BYTES)].to_vec(),
            text.len() as i64,
            typed.then(|| Sha256::digest(text.as_bytes()).into()),
        ))
    })
    .await
    .map_err(|_| detail::invalid())?
}

async fn read(State(pool): State<PgPool>, request: Request) -> Result<Json<Value>, ApiError> {
    let reader = ReaderUrl::from_headers(request.headers())?;
    let mut range = Range::parse(request).await?;
    let typed = range.view.typed();
    let include_details = range.view.details();
    let mut tx = consistent_read(&pool).await?;
    let state = session(
        &mut tx,
        &range.session,
        range.source,
        range.revision,
        !typed,
    )
    .await?;
    if let Some(entry) = &range.entry {
        range.start =
            reference::entry_index(&mut *tx, state.source_id, &state.session_id, entry).await?;
        range.end = range.start;
    }
    let start = range.start;
    let end = range.end.min(state.message_count as i32);
    let offset = range.offset;
    let passage = range.view.passage();
    let reference = state.reference(typed);
    let mut response = state.response(&reader, &reference, typed);
    response["messages"] = json!([]);
    let rows = if let Some(passage) = passage {
        let row = PassageText::read(&mut tx, passage, PAGE_BYTES as i32).await?;
        passage.verify(row.fingerprint)?;
        vec![Chunk {
            position: start - 1,
            message_id: row.entry,
            role: row.role,
            chunk: row.chunk,
            total_bytes: row.total,
            fingerprint: None,
            detail: None,
            payload_hash: Vec::new(),
            outline: None,
            timeline_activity: None,
            has_tools: false,
            pending: None,
        }]
    } else {
        sqlx::query_as::<_, Chunk>(AssertSqlSafe(range.view.sql()))
            .bind(state.source_id)
            .bind(&state.session_id)
            .bind(start - 1)
            .bind(end)
            .bind(offset)
            .bind(PAGE_BYTES as i32)
            .fetch_all(&mut *tx)
            .await
            .map_err(ApiError::database("retrieval.read"))?
    };
    tx.commit()
        .await
        .map_err(ApiError::database("retrieval.commit"))?;
    if range.fingerprint.is_some() && rows.is_empty() {
        return Err(ApiError::passage_changed());
    }
    // A tiny frame can expand into a large attachment. Limit cumulative
    // decoded bytes independently of the response and transfer limits.
    let mut remaining = 1024 * 1024usize;
    for row in rows {
        if let Some(pending) = row.pending {
            if row.position > start - 1 {
                // The preceding message already set the continuation to this entry.
                break;
            }
            return Err(if pending {
                ApiError::timeline_pending()
            } else {
                detail::invalid()
            });
        }
        let evidence = detail::Evidence {
            payload: None,
            retrieval_text: None,
            detail: row.detail,
            payload_hash: row.payload_hash,
        };
        let role = row.role.ok_or_else(not_indexed)?;
        let offset = if row.position == start - 1 { offset } else { 0 };
        let (bytes, total, fingerprint) =
            match (row.chunk, row.total_bytes, evidence.detail.as_deref()) {
                (Some(bytes), Some(total), None) => (bytes, total, row.fingerprint),
                (None, None, Some(frame)) => {
                    let size = detail::decoded_size(frame).map_err(|_| detail::invalid())?;
                    if size > remaining && row.position > start - 1 {
                        break;
                    }
                    remaining = remaining.saturating_sub(size);
                    unpack_chunk(evidence, offset, typed).await?
                }
                // The preceding entry already set the continuation to this position.
                (None, None, None) if include_details && row.position > start - 1 => break,
                _ => return Err(not_indexed()),
            };
        if passage.is_none()
            && row.position == start - 1
            && range.fingerprint.is_some()
            && range.fingerprint != fingerprint
        {
            return Err(ApiError::passage_changed());
        }
        if offset > total {
            return Err(ApiError::malformed());
        }
        let text = reference::utf8_page(&bytes)?;
        let mut boundaries: Vec<_> = text.char_indices().map(|(index, _)| index).collect();
        boundaries.push(text.len());
        let mut low = 0;
        let mut high = boundaries.len() - 1;
        let mut entry = json!({
            "index": row.position + 1, "url": if let Some(passage) = passage {
                reader.0.as_deref().map(|reader| passage.url(reader))
            } else if typed { reader.entry(&reference, &row.message_id, state.revision) }
                else { reader.link(&reference, Some(row.position + 1)) },
            "id": row.message_id, "role": role,
            "text": "", "offset_bytes": offset, "total_bytes": total,
        });
        if let Some(passage) = passage {
            entry["kind"] = json!(passage.focus.kind);
            entry["part"] = json!(passage.focus.part);
        } else if !include_details && offset == 0 {
            // Hints share the response budget with actual evidence. Bound
            // their encoded size so a read always has room to advance.
            let hints = match row.timeline_activity {
                Some(Value::Array(hints)) => hints,
                _ => outline::activity(row.outline, row.has_tools, total == 0),
            };
            let mut available = 4096usize;
            let mut kept = Vec::new();
            for hint in hints {
                let size = serde_json::to_vec(&hint).expect("serializable hint").len() + 1;
                if size <= available {
                    available -= size;
                    kept.push(hint);
                }
            }
            if !kept.is_empty() {
                entry["activity"] = Value::Array(kept);
            }
        }
        response["messages"].as_array_mut().unwrap().push(entry);
        let last = response["messages"].as_array().unwrap().len() - 1;
        let cursor = |start, offset| {
            if let Some(passage) = passage {
                return Passage {
                    offset,
                    ..passage.clone()
                }
                .encode();
            }
            range.view.cursor(
                ReadPosition {
                    source: state.source_id,
                    session: state.session_id.clone(),
                    revision: state.revision,
                    start,
                    end,
                    offset,
                },
                fingerprint,
            )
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
            if last == 0 {
                return Err(ApiError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "response_too_large",
                ));
            }
            response["messages"].as_array_mut().unwrap().pop();
            response["next_cursor"] = json!(cursor(row.position + 1, offset));
            break;
        }
        if offset + (length as i64) < total {
            break;
        }
    }
    if !fits(&response) {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "response_too_large",
        ));
    }
    Ok(Json(response))
}

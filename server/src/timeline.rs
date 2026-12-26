//! The active archive projects evidence with its own version of the shared
//! source adapter. Collectors cannot publish search text for this view.

use std::{path::Path, process::Stdio, time::Duration};

use anyhow::{Context, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{FromRow, PgPool, Postgres, QueryBuilder};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    time,
};
use uuid::Uuid;

use crate::{detail, request, snapshot::MAX_BODY};

pub(crate) fn hit(sql: &mut QueryBuilder<Postgres>, terms: &[String], include_tools: bool) {
    passage(sql, terms, include_tools);
    sql.push(" WHERE ");
    if include_tools {
        sql.push("t.items IS NOT NULL");
    } else {
        prefilter(sql, terms);
    }
}

fn passage(sql: &mut QueryBuilder<Postgres>, terms: &[String], include_tools: bool) {
    sql.push(" CROSS JOIN LATERAL timeline_hit(t.items, ")
        .push(if include_tools {
            "coalesce(t.tools, '[]'::jsonb), "
        } else {
            "'[]'::jsonb, "
        })
        .push_bind(terms.to_vec())
        .push(") AS item");
}

fn prefilter(sql: &mut QueryBuilder<Postgres>, terms: &[String]) {
    sql.push("t.discovery_text <> ''");
    for term in terms {
        sql.push(" AND t.discovery_text ILIKE ")
            .push_bind(request::pattern(term));
    }
}

/// Keep the matching message IDs so the exact check can skip unrelated records,
/// even when the newest candidate is near the beginning of a long session.
pub(crate) fn candidates(sql: &mut QueryBuilder<Postgres>, terms: &[String], source: Option<Uuid>) {
    sql.push(
        "WITH content_candidates AS MATERIALIZED ( \
         SELECT t.source_id,t.session_id,array_agg(t.message_id) AS message_ids FROM timeline_entries t WHERE ",
    );
    prefilter(sql, terms);
    if let Some(source) = source {
        sql.push(" AND t.source_id=").push_bind(source);
    }
    sql.push(" GROUP BY t.source_id,t.session_id)");
}

// Bare short terms such as `%ok%` don't narrow the trigram scan. If there is a
// longer term, keep the shared index path so it can narrow the search.
pub(crate) fn short_query(terms: &[String]) -> bool {
    !terms.is_empty() && terms.iter().all(|term| term.chars().take(3).count() < 3)
}

/// Try a few sessions per requested result; never turn an archive-wide miss
/// into thousands of session-level index lookups.
pub(crate) fn short_probe_size(limit: usize) -> Option<usize> {
    let size = (3 * (limit + 1)).min(200);
    (size > limit).then_some(size)
}

pub(crate) fn latest_hit(
    sql: &mut QueryBuilder<Postgres>,
    terms: &[String],
    scope: &'static str,
    rank_first: bool,
) {
    sql.push("(SELECT m.position,t.message_id,item.* FROM ");
    if rank_first {
        sql.push("messages m");
    } else {
        sql.push("unnest(")
            .push(scope)
            .push(".message_ids) AS matching(message_id) JOIN messages m USING (message_id)");
    }
    sql.push(" JOIN timeline_entries t USING (source_id,session_id,message_id)");
    passage(sql, terms, false);
    sql.push(" WHERE m.source_id=")
        .push(scope)
        .push(".source_id AND m.session_id=")
        .push(scope)
        .push(".session_id");
    if rank_first {
        sql.push(" AND ");
        prefilter(sql, terms);
    }
    sql.push(" ORDER BY m.position DESC LIMIT 1)");
}

#[derive(FromRow)]
struct Pending {
    source_id: Uuid,
    session_id: String,
    message_id: String,
    format: String,
    queued_version: String,
    #[sqlx(flatten)]
    evidence: detail::Evidence,
}

async fn pending(pool: &PgPool) -> anyhow::Result<Vec<Pending>> {
    Ok(sqlx::query_as(
        "WITH queued AS MATERIALIZED ( \
            SELECT t.source_id,t.session_id,t.message_id,t.payload_hash,t.xmin::text AS queued_version FROM timeline_entries t \
            WHERE t.items IS NULL AND NOT t.invalid_evidence AND NOT t.unsupported \
                AND (t.retry_at IS NULL OR t.retry_at <= now()) \
            ORDER BY t.source_id, t.session_id, t.message_id LIMIT 48 \
         ), candidates AS (SELECT q.*, \
                 CASE WHEN m.detail IS NOT NULL THEN $1 \
                     ELSE coalesce(octet_length(m.payload::text),0) END AS cost \
            FROM queued q JOIN messages m USING (source_id,session_id,message_id) \
         ), sized AS (SELECT *, sum(cost) OVER w AS bytes, row_number() OVER w AS row \
             FROM candidates WINDOW w AS (ORDER BY source_id,session_id,message_id)) \
           SELECT t.source_id,t.session_id,t.message_id,t.payload_hash,t.queued_version,s.format,m.payload::text,m.detail, \
               NULL::text AS retrieval_text \
          FROM sized t JOIN messages m USING (source_id,session_id,message_id) \
         JOIN sessions s USING (source_id,session_id) \
         WHERE t.row = 1 OR t.bytes <= 8388608 ORDER BY t.row",
    )
    .bind(detail::PACK_LIMIT as i32)
    .fetch_all(pool)
    .await?)
}

struct Publication {
    role: String,
    agent: Option<String>,
    items: String,
    tools: Option<String>,
    discovery_text: String,
}

enum Outcome {
    Projected(Publication),
    Invalid,
    Unsupported,
    Retry,
}

struct ResultRow {
    source_id: Uuid,
    session_id: String,
    message_id: String,
    payload_hash: Vec<u8>,
    queued_version: String,
    outcome: Outcome,
}

impl Publication {
    fn parse(response: &str) -> anyhow::Result<Outcome> {
        #[derive(Deserialize)]
        struct Response {
            role: Option<String>,
            agent: Option<String>,
            items: Option<Vec<Value>>,
            tools: Option<Vec<Value>>,
            #[serde(default)]
            unsupported: bool,
        }
        let Response {
            role,
            agent,
            items,
            tools,
            unsupported,
        } = serde_json::from_str(response)?;
        if unsupported {
            return Ok(Outcome::Unsupported);
        }
        let role = role.context("projector role")?;
        let items = items.context("projector timeline")?;
        ensure!(role.len() <= 256 && !role.contains('\0'), "invalid role");
        ensure!(
            agent.iter().all(|text| !text.contains('\0')) && items.iter().all(valid_item),
            "invalid timeline projection"
        );
        let mut discovery_text = String::new();
        for item in &items {
            if let Some(text) = item.get("text").and_then(Value::as_str) {
                if !discovery_text.is_empty() {
                    discovery_text.push('\n');
                }
                discovery_text.push_str(text);
            }
        }
        Ok(Outcome::Projected(Self {
            role,
            agent,
            items: serde_json::to_string(&items)?,
            tools: tools
                .filter(|tools| tools.iter().all(valid_item))
                .map(|tools| serde_json::to_string(&tools))
                .transpose()?,
            discovery_text,
        }))
    }
}

// The wire items have flat fields; accepting arbitrary JSON here would allow
// one value PostgreSQL cannot store to roll back every record in the batch.
fn valid_item(value: &Value) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    fields.get("kind").and_then(Value::as_str).is_some()
        && fields.get("text").is_none_or(Value::is_string)
        && fields.get("part").is_none_or(|part| {
            part.as_i64()
                .is_some_and(|part| (0..=i64::from(i32::MAX)).contains(&part))
        })
        && fields.iter().all(|(key, value)| {
            !key.contains('\0')
                && match value {
                    Value::String(text) => !text.contains('\0'),
                    Value::Bool(_) | Value::Number(_) | Value::Null => true,
                    _ => false,
                }
        })
}

#[derive(Serialize)]
struct Request<'a> {
    format: &'a str,
    payload: &'a str,
}

struct Worker {
    _child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Worker {
    fn start(mut command: Command) -> anyhow::Result<Self> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // The process handles private evidence. Its diagnostics must not
            // include an invalid document or an excerpt from one.
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("could not start the timeline projector")?;
        let input = child.stdin.take().context("projector stdin")?;
        let output = BufReader::new(child.stdout.take().context("projector stdout")?);
        Ok(Self {
            _child: child,
            input,
            output,
        })
    }

    async fn project(&mut self, format: &str, payload: &str) -> anyhow::Result<Outcome> {
        let mut request = serde_json::to_vec(&Request { format, payload })?;
        request.push(b'\n');
        let mut response = String::new();
        time::timeout(Duration::from_secs(20), async {
            self.input.write_all(&request).await?;
            (&mut self.output)
                .take(MAX_BODY as u64)
                .read_line(&mut response)
                .await
        })
        .await??;
        ensure!(response.ends_with('\n'), "incomplete projector response");
        Ok(Publication::parse(&response).unwrap_or(Outcome::Unsupported))
    }
}

fn command() -> Option<Command> {
    if let Some(executable) = std::env::var_os("SPOOL_TIMELINE_WORKER") {
        return (!executable.is_empty()).then(|| Command::new(executable));
    }
    Path::new("scripts/timeline-worker.ts").is_file().then(|| {
        let mut command = Command::new("bun");
        command.args(["--no-env-file", "scripts/timeline-worker.ts"]);
        command
    })
}

async fn publish(pool: &PgPool, results: &[ResultRow]) -> anyhow::Result<()> {
    let mut sql = QueryBuilder::<Postgres>::new(
        "UPDATE timeline_entries t SET role=p.role, agent=p.agent, items=p.items::jsonb, tools=p.tools::jsonb, \
            discovery_text=p.text, invalid_evidence=p.invalid, unsupported=p.unsupported, \
            retry_at=CASE WHEN p.retry THEN now()+interval '1 minute' END FROM (",
    );
    sql.push_values(results, |mut values, row| {
        let publication = match &row.outcome {
            Outcome::Projected(publication) => Some(publication),
            _ => None,
        };
        values
            .push_bind(row.source_id)
            .push_bind(&row.session_id)
            .push_bind(&row.message_id)
            .push_bind(&row.payload_hash)
            .push_bind(&row.queued_version)
            .push_bind(publication.map(|value| &value.role))
            .push_bind(publication.and_then(|value| value.agent.as_deref()))
            .push_bind(publication.map(|value| &value.items))
            .push_bind(publication.and_then(|value| value.tools.as_deref()))
            .push_bind(publication.map(|value| &value.discovery_text))
            .push_bind(matches!(row.outcome, Outcome::Invalid))
            .push_bind(matches!(row.outcome, Outcome::Unsupported))
            .push_bind(matches!(row.outcome, Outcome::Retry));
    });
    // Requeueing the same original also discards an interpretation in flight.
    sql.push(
        ") p(source_id, session_id, message_id, hash, queued_version, role, agent, items, tools, text, invalid, unsupported, retry) \
         WHERE (t.source_id,t.session_id,t.message_id,t.payload_hash) = \
              (p.source_id,p.session_id,p.message_id,p.hash) AND t.items IS NULL \
              AND t.xmin = p.queued_version::xid \
             AND NOT t.invalid_evidence AND NOT t.unsupported",
    );
    sql.build().execute(pool).await?;
    Ok(())
}

async fn project_pending(pool: &PgPool, worker: &mut Option<Worker>) -> anyhow::Result<bool> {
    let pending = pending(pool).await?;
    if pending.is_empty() {
        return Ok(false);
    }
    let mut results = Vec::with_capacity(pending.len());
    for row in pending {
        let payload_hash = row.evidence.payload_hash.clone();
        let outcome = match row.evidence.open() {
            Ok(evidence) => match worker
                .as_mut()
                .expect("started projector")
                .project(&row.format, evidence.payload())
                .await
            {
                Ok(outcome) => outcome,
                Err(_) => {
                    *worker = None;
                    Outcome::Retry
                }
            },
            Err(_) => Outcome::Invalid,
        };
        results.push(ResultRow {
            source_id: row.source_id,
            session_id: row.session_id,
            message_id: row.message_id,
            payload_hash,
            queued_version: row.queued_version,
            outcome,
        });
        if worker.is_none() {
            break;
        }
    }
    publish(pool, &results).await?;
    let (mut invalid, mut unsupported, mut retry) = (0, 0, 0);
    for row in &results {
        match row.outcome {
            Outcome::Invalid => invalid += 1,
            Outcome::Unsupported => unsupported += 1,
            Outcome::Retry => retry += 1,
            Outcome::Projected(_) => {}
        }
    }
    if invalid + unsupported + retry > 0 {
        eprintln!(
            "{}",
            serde_json::json!({
                "event": "timeline_projection_records", "invalid": invalid, "unsupported": unsupported, "retry": retry,
            })
        );
    }
    Ok(true)
}

pub async fn maintain(pool: PgPool) {
    if command().is_none() {
        eprintln!(r#"{{"event":"timeline_projector_not_configured"}}"#);
        return;
    }
    let mut worker = None;
    loop {
        let result = match worker {
            Some(_) => match crate::lineage::backfill_metadata_page(&pool).await {
                Ok(metadata) => project_pending(&pool, &mut worker)
                    .await
                    .map(|rows| rows || metadata),
                Err(error) => Err(error.into()),
            },
            None => match Worker::start(command().expect("configured timeline worker")) {
                Ok(started) => {
                    worker = Some(started);
                    continue;
                }
                Err(error) => Err(error),
            },
        };
        match result {
            Ok(true) => {}
            Ok(false) => time::sleep(Duration::from_millis(250)).await,
            Err(_) => {
                eprintln!(r#"{{"event":"timeline_projection_retry"}}"#);
                worker = None;
                time::sleep(Duration::from_secs(2)).await;
            }
        }
    }
}

pub async fn rebuild(pool: &PgPool, source: Uuid, session: &str) -> anyhow::Result<u64> {
    ensure!(crate::reference::valid_id(session), "invalid session ID");
    let mut tx = pool.begin().await?;
    let live: Option<i64> = sqlx::query_scalar(
        "SELECT revision FROM sessions WHERE source_id=$1 AND session_id=$2 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(source)
    .bind(session)
    .fetch_optional(&mut *tx)
    .await?;
    let queued = if live.is_some() {
        sqlx::query(
            "INSERT INTO timeline_entries (source_id,session_id,message_id,payload_hash) \
             SELECT source_id,session_id,message_id,payload_hash FROM messages \
             WHERE source_id=$1 AND session_id=$2 \
             ON CONFLICT (source_id,session_id,message_id) DO UPDATE SET \
              payload_hash=EXCLUDED.payload_hash,role=NULL,agent=NULL,items=NULL,tools=NULL, \
             discovery_text=NULL,invalid_evidence=false,unsupported=false,retry_at=NULL",
        )
        .bind(source)
        .bind(session)
        .execute(&mut *tx)
        .await?
        .rows_affected()
    } else {
        0
    };
    tx.commit().await?;
    Ok(queued)
}

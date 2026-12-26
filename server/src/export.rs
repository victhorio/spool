//! A verifiable stream of one accepted transcript revision. No connection is
//! held while the downstream client consumes a record.

use std::{collections::VecDeque, sync::Arc};

use axum::{
    Extension, Router,
    body::{Body, Bytes},
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::stream;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, PgPool};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

use crate::{
    consistent_read, detail,
    error::ApiError,
    reference::{Named, Reference},
    request::{self, Query},
};

pub(crate) fn routes(path: &str) -> Router<PgPool> {
    Router::new()
        .route(path, get(export))
        .layer(Extension(Arc::new(Semaphore::new(2))))
}

#[derive(Deserialize)]
struct Options {
    session: String,
    revision: Option<String>,
}

#[derive(FromRow)]
struct Session {
    source_id: Uuid,
    session_id: String,
    revision: i64,
    format: String,
    info: String,
    info_hash: Vec<u8>,
    count: i64,
}

impl Named for Session {
    fn name(&self) -> (Uuid, Option<&str>, &str) {
        (self.source_id, None, &self.session_id)
    }
}

#[derive(Serialize)]
struct Header<'a> {
    format: &'static str,
    session: String,
    capture_format: &'a str,
    revision: String,
    count: i64,
    info: Field<'a>,
}

#[derive(FromRow)]
struct Stored {
    message_id: String,
    position: i32,
    #[sqlx(flatten)]
    evidence: detail::Evidence,
    rendering_digest: Option<Vec<u8>>,
    #[sqlx(json(nullable))]
    conversation_spans: Option<Vec<[usize; 2]>>,
    #[sqlx(json(nullable))]
    tool_spans: Option<Vec<[usize; 2]>>,
}

#[derive(Serialize)]
struct Record<'a> {
    index: i32,
    id: &'a str,
    original: Field<'a>,
    rendering: Option<Field<'a>>,
    rendering_verified: Option<bool>,
    conversation_spans: Option<Field<'a>>,
    tool_spans: Option<Field<'a>>,
}

// Keep ordinary records directly readable. A large field declares how many
// following NDJSON lines hold its string or array, in fixed field order.
#[derive(Clone, Copy)]
enum Field<'a> {
    Text(&'a str),
    Spans(&'a [[usize; 2]]),
}

const TEXT_CHUNK: usize = 16 * 1024;
const SPAN_CHUNK: usize = 1024;
const MAX_LINE: usize = 256 * 1024;

impl Field<'_> {
    fn pieces(self) -> usize {
        match self {
            Self::Text(text) => text.len().div_ceil(TEXT_CHUNK),
            Self::Spans(spans) => spans.len().div_ceil(SPAN_CHUNK),
        }
    }

    fn piece(self, index: usize) -> Result<Bytes, ApiError> {
        match self {
            Self::Text(text) => {
                let start = text.floor_char_boundary(index * TEXT_CHUNK);
                let end = text.floor_char_boundary(((index + 1) * TEXT_CHUNK).min(text.len()));
                line(&text[start..end])
            }
            Self::Spans(spans) => {
                line(&spans[index * SPAN_CHUNK..((index + 1) * SPAN_CHUNK).min(spans.len())])
            }
        }
    }
}

impl Serialize for Field<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let chunks = self.pieces();
        if chunks > 1 {
            #[derive(Serialize)]
            struct Segments {
                chunks: usize,
            }
            return Segments { chunks }.serialize(serializer);
        }
        match self {
            Self::Text(text) => text.serialize(serializer),
            Self::Spans(spans) => spans.serialize(serializer),
        }
    }
}

struct VerifiedRecord {
    id: String,
    index: i32,
    evidence: detail::Verified,
    rendering_verified: bool,
    conversation_spans: Option<Vec<[usize; 2]>>,
    tool_spans: Option<Vec<[usize; 2]>>,
}

impl VerifiedRecord {
    fn record(&self) -> Record<'_> {
        Record {
            index: self.index,
            id: &self.id,
            original: Field::Text(self.evidence.payload()),
            rendering: self.evidence.rendering().map(Field::Text),
            rendering_verified: self.evidence.rendering().map(|_| self.rendering_verified),
            conversation_spans: self.conversation_spans.as_deref().map(Field::Spans),
            tool_spans: self.tool_spans.as_deref().map(Field::Spans),
        }
    }
}

#[derive(Default)]
struct Pieces {
    field: usize,
    piece: usize,
}

impl Pieces {
    fn next(&mut self, fields: &[Option<Field<'_>>]) -> Result<Option<Bytes>, ApiError> {
        while let Some(field) = fields.get(self.field) {
            if let Some(field) = field {
                let pieces = field.pieces();
                if pieces > 1 && self.piece < pieces {
                    let line = field.piece(self.piece)?;
                    self.piece += 1;
                    return Ok(Some(line));
                }
            }
            self.field += 1;
            self.piece = 0;
        }
        Ok(None)
    }
}

impl Stored {
    fn verify(self) -> Result<VerifiedRecord, ApiError> {
        let evidence = self.evidence.open()?;
        let rendering = evidence.rendering();
        if let Some(digest) = self.rendering_digest.as_deref() {
            let (Some(text), Some(conversation), Some(tools)) =
                (rendering, &self.conversation_spans, &self.tool_spans)
            else {
                return Err(detail::invalid());
            };
            if detail::rendering_digest(text, conversation, tools) != digest {
                return Err(detail::invalid());
            }
        }
        for spans in [&self.conversation_spans, &self.tool_spans]
            .into_iter()
            .flatten()
        {
            let text = rendering.ok_or_else(detail::invalid)?;
            let mut previous_end = 0;
            for &[start, end] in spans {
                if start < previous_end || text.get(start..end).is_none() {
                    return Err(detail::invalid());
                }
                previous_end = end;
            }
        }
        Ok(VerifiedRecord {
            index: self.position + 1,
            id: self.message_id,
            evidence,
            rendering_verified: self.rendering_digest.is_some(),
            conversation_spans: self.conversation_spans,
            tool_spans: self.tool_spans,
        })
    }
}

fn line(data: impl Serialize) -> Result<Bytes, ApiError> {
    let mut bytes = serde_json::to_vec(&data).map_err(|_| detail::invalid())?;
    bytes.push(b'\n');
    if bytes.len() > MAX_LINE {
        return Err(detail::invalid());
    }
    Ok(Bytes::from(bytes))
}

struct Download {
    pool: PgPool,
    session: Session,
    initial: Option<Bytes>,
    info_pieces: Pieces,
    record_pieces: Option<(VerifiedRecord, Pieces)>,
    digest: Sha256,
    next: i32,
    queue: VecDeque<Stored>,
    ended: bool,
    _permit: OwnedSemaphorePermit,
}

impl Download {
    async fn fetch(&mut self) -> Result<(), ApiError> {
        let mut tx = consistent_read(&self.pool).await?;
        let current: Option<i64> = sqlx::query_scalar(
            "SELECT revision FROM sessions WHERE source_id=$1 AND session_id=$2 AND deleted_at IS NULL",
        )
        .bind(self.session.source_id)
        .bind(&self.session.session_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::database("export.revision"))?;
        if current != Some(self.session.revision) {
            return Err(current.map_or_else(ApiError::not_found, ApiError::session_changed));
        }
        let mut rows: Vec<Stored> = Vec::new();
        if i64::from(self.next) < self.session.count {
            rows = sqlx::query_as(
                "WITH candidates AS MATERIALIZED (SELECT position, \
                     CASE WHEN detail IS NULL THEN octet_length(payload::text)::bigint \
                       + coalesce(octet_length(retrieval_text),0) ELSE $4 END AS cost \
                     FROM messages WHERE source_id=$1 AND session_id=$2 AND position >= $3 \
                     ORDER BY position LIMIT 32), sized AS (SELECT position, sum(cost) OVER (ORDER BY position) AS bytes FROM candidates) \
                   SELECT m.position,m.message_id,m.payload::text,m.payload_hash,m.retrieval_text,m.detail, \
                     m.rendering_digest,m.conversation_spans,m.tool_spans \
                  FROM sized JOIN messages m USING (position) WHERE m.source_id=$1 AND m.session_id=$2 \
                    AND (sized.position=$3 OR sized.bytes<=4194304) ORDER BY m.position",
            )
            .bind(self.session.source_id)
            .bind(&self.session.session_id)
            .bind(self.next)
            .bind(detail::PACK_LIMIT as i64)
            .fetch_all(&mut *tx)
            .await
            .map_err(ApiError::database("export.records"))?;
            if rows.is_empty() {
                return Err(detail::invalid());
            }
        }
        tx.commit()
            .await
            .map_err(ApiError::database("export.commit"))?;
        self.queue = rows.into();
        Ok(())
    }

    async fn next(mut self) -> Result<Option<(Bytes, Self)>, std::io::Error> {
        self.next_line()
            .await
            .map(|record| record.map(|record| (record, self)))
            .map_err(|_| std::io::Error::other("transcript export interrupted"))
    }

    async fn next_line(&mut self) -> Result<Option<Bytes>, ApiError> {
        if self.ended {
            return Ok(None);
        }
        let line = if let Some(initial) = self.initial.take() {
            Some(initial)
        } else if let Some(piece) = self
            .info_pieces
            .next(&[Some(Field::Text(&self.session.info))])?
        {
            Some(piece)
        } else {
            self.next_record_line().await?
        };
        if let Some(line) = &line
            && !self.ended
        {
            self.digest.update(line);
        }
        Ok(line)
    }

    async fn next_record_line(&mut self) -> Result<Option<Bytes>, ApiError> {
        if let Some((record, pieces)) = &mut self.record_pieces {
            let record = record.record();
            if let Some(piece) = pieces.next(&[
                Some(record.original),
                record.rendering,
                record.conversation_spans,
                record.tool_spans,
            ])? {
                return Ok(Some(piece));
            }
            self.record_pieces = None;
        }
        if self.queue.is_empty() {
            // Before the footer, attest that purge or a capture did not
            // overtake the last batch while it was being streamed.
            self.fetch().await?;
        }
        if i64::from(self.next) == self.session.count {
            self.ended = true;
            return line(serde_json::json!({
                "end": self.next, "sha256": format!("{:x}", self.digest.clone().finalize())
            }))
            .map(Some);
        }
        let row = self.queue.pop_front().ok_or_else(detail::invalid)?;
        if row.position != self.next {
            return Err(detail::invalid());
        }
        let record = tokio::task::spawn_blocking(move || row.verify())
            .await
            .map_err(|_| detail::invalid())??;
        self.next += 1;
        let first = line(record.record())?;
        self.record_pieces = Some((record, Pieces::default()));
        Ok(Some(first))
    }
}

async fn export(
    State(pool): State<PgPool>,
    Extension(slots): Extension<Arc<Semaphore>>,
    Query(options): Query<Options>,
) -> Result<Response, ApiError> {
    let expected = options
        .revision
        .as_deref()
        .map(request::revision)
        .transpose()?;
    let permit = slots
        .try_acquire_owned()
        .map_err(|_| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "export_busy"))?;
    let session: Session = Reference::parse(&options.session)?.resolve(
        "SELECT s.source_id,s.session_id,s.revision,s.format,s.info::text,s.info_sha256 AS info_hash, \
             (SELECT count(*) FROM messages m WHERE m.source_id=s.source_id AND m.session_id=s.session_id) AS count",
        &pool,
    ).await?;
    if expected.is_some_and(|revision| revision != session.revision) {
        return Err(ApiError::session_changed(session.revision));
    }
    if Sha256::digest(session.info.as_bytes()).as_slice() != session.info_hash {
        return Err(detail::invalid());
    }
    let initial = line(Header {
        format: "spool.transcript.v2",
        session: format!("{}/{}", session.source_id, session.session_id),
        capture_format: &session.format,
        revision: session.revision.to_string(),
        count: session.count,
        info: Field::Text(&session.info),
    })?;
    let download = Download {
        pool,
        session,
        initial: Some(initial),
        info_pieces: Pieces::default(),
        record_pieces: None,
        digest: Sha256::new(),
        next: 0,
        queue: VecDeque::new(),
        ended: false,
        _permit: permit,
    };
    Ok((
        [
            (header::CONTENT_TYPE, "application/x-ndjson"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"spool-transcript.ndjson\"",
            ),
            (header::CACHE_CONTROL, "private, no-store"),
        ],
        Body::from_stream(stream::try_unfold(download, Download::next)),
    )
        .into_response())
}

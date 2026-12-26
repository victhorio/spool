use std::{
    collections::{HashMap, HashSet},
    fmt,
    marker::PhantomData,
};

use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use futures_util::TryStreamExt;
use serde::{
    Deserialize, Deserializer,
    de::{self, MapAccess, SeqAccess, Visitor},
};
use serde_json::{Value, value::RawValue};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, PgConnection, PgPool};
use uuid::Uuid;

use crate::{detail, error::ApiError, lineage, outline, reference::valid_id, request};

const MAX_ITEMS: usize = 100_000;
pub(crate) const MAX_ARCHIVE: usize = 16 * 1024 * 1024;
pub(crate) const MAX_BODY: usize = 64 * 1024 * 1024;

fn check_size(body: &[u8]) -> Result<(), ApiError> {
    if body.len() <= MAX_ARCHIVE {
        return Ok(());
    }
    struct ArchiveSize<'a>(&'a [u8]);

    impl<'de> Visitor<'de> for ArchiveSize<'_> {
        type Value = usize;

        fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
            formatter.write_str("a snapshot object")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<usize, A::Error> {
            let mut previous_end = None;
            let mut removed = 0;
            while let Some(key) = map.next_key::<String>()? {
                let value: &'de RawValue = map.next_value()?;
                let end =
                    value.get().as_ptr() as usize - self.0.as_ptr() as usize + value.get().len();
                if key == "retrieval" {
                    if removed != 0 {
                        return Err(de::Error::duplicate_field("retrieval"));
                    }
                    // Remove the whole member, not just its value: an archive at
                    // exactly 16 MiB must still fit when a projection is added.
                    removed = if let Some(previous) = previous_end {
                        end - previous
                    } else {
                        let start = self.0.iter().position(|byte| *byte == b'{').unwrap() + 1;
                        let comma = self.0[end..]
                            .iter()
                            .position(|byte| !byte.is_ascii_whitespace())
                            .filter(|offset| self.0[end + offset] == b',');
                        end - start + comma.map_or(0, |offset| offset + 1)
                    };
                }
                previous_end = Some(end);
            }
            Ok(self.0.len() - removed)
        }
    }

    let oversized = ApiError::too_large;
    let mut deserializer = serde_json::Deserializer::from_slice(body);
    let size = deserializer
        .deserialize_map(ArchiveSize(body))
        .map_err(|_| oversized())?;
    deserializer.end().map_err(|_| oversized())?;
    if size > MAX_ARCHIVE {
        return Err(oversized());
    }
    Ok(())
}

fn bounded_list<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct Limited<T>(PhantomData<T>);

    impl<'de, T: Deserialize<'de>> Visitor<'de> for Limited<T> {
        type Value = Vec<T>;

        fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
            write!(formatter, "an array of at most {MAX_ITEMS} entries")
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut sequence: A) -> Result<Vec<T>, A::Error> {
            let mut values = Vec::new();
            while values.len() < MAX_ITEMS {
                match sequence.next_element()? {
                    Some(value) => values.push(value),
                    None => return Ok(values),
                }
            }
            if sequence.next_element::<de::IgnoredAny>()?.is_some() {
                return Err(de::Error::custom("array limit exceeded"));
            }
            Ok(values)
        }
    }

    deserializer.deserialize_seq(Limited(PhantomData))
}

#[derive(Deserialize)]
struct Envelope {
    #[serde(deserialize_with = "Option::<String>::deserialize")]
    base_revision: Option<String>,
    format: String,
    upstream_version: String,
    collector_version: String,
    captured_at: DateTime<Utc>,
    repository: Option<String>,
    info: Box<RawValue>,
    #[serde(deserialize_with = "bounded_list")]
    message_order: Vec<String>,
    #[serde(default, deserialize_with = "bounded_list")]
    rewinds: Vec<String>,
    #[serde(deserialize_with = "bounded_list")]
    upsert_messages: Vec<Box<RawValue>>,
    #[serde(default, deserialize_with = "retrieval_value")]
    retrieval: Option<Box<RawValue>>,
}

fn retrieval_value<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Box<RawValue>>, D::Error> {
    Box::<RawValue>::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
struct Retrieval {
    version: u8,
    title: String,
    #[serde(deserialize_with = "Option::<String>::deserialize")]
    repository: Option<String>,
    activity: f64,
    #[serde(deserialize_with = "bounded_list")]
    messages: Vec<UploadedProjection>,
}

#[derive(Deserialize)]
struct UploadedProjection {
    id: String,
    role: String,
    text: String,
    conversation: String,
    tools: String,
    #[serde(deserialize_with = "bounded_list")]
    conversation_spans: Vec<[usize; 2]>,
    #[serde(deserialize_with = "bounded_list")]
    tool_spans: Vec<[usize; 2]>,
    outline: Option<Box<RawValue>>,
}

fn valid_spans(text: &str, searchable: &str, spans: &[[usize; 2]]) -> bool {
    let mut previous_end = 0;
    let mut remaining = searchable;
    for (index, &[start, end]) in spans.iter().enumerate() {
        if start < previous_end {
            return false;
        }
        let Some(selected) = text.get(start..end) else {
            return false;
        };
        if index > 0 {
            let Some(after_separator) = remaining.strip_prefix('\n') else {
                return false;
            };
            remaining = after_separator;
        }
        let Some(after_selected) = remaining.strip_prefix(selected) else {
            return false;
        };
        remaining = after_selected;
        previous_end = end;
    }
    remaining.is_empty()
}

#[derive(Deserialize)]
struct ObjectId<'a> {
    id: String,
    #[serde(borrow, rename = "type")]
    kind: Option<&'a RawValue>,
}

impl<'a> ObjectId<'a> {
    fn parse(document: &'a RawValue) -> Result<Self, ApiError> {
        if !document.get().starts_with('{') {
            return Err(ApiError::manifest());
        }
        serde_json::from_str(document.get()).map_err(|_| ApiError::manifest())
    }
}

struct Message {
    body: detail::Stored,
    hash: Vec<u8>,
    user: bool,
    projection: Option<Projection>,
}

/// The fields that can be queried without opening a message's detail.
struct Projection {
    role: String,
    rendering_digest: [u8; 32],
    conversation: String,
    tools: String,
    conversation_spans: Vec<[usize; 2]>,
    tool_spans: Vec<[usize; 2]>,
    outline: Option<Box<RawValue>>,
}

impl Message {
    fn project(&mut self, input: UploadedProjection) -> Result<(), ApiError> {
        let detail::Stored::Plain { text, .. } = &mut self.body else {
            return Err(ApiError::manifest());
        };
        if self.projection.is_some()
            || input.role.len() > 256
            || [&input.role, &input.text, &input.conversation, &input.tools]
                .iter()
                .any(|value| value.contains('\0'))
            || !valid_spans(&input.text, &input.conversation, &input.conversation_spans)
            || !valid_spans(&input.text, &input.tools, &input.tool_spans)
            || input.outline.as_deref().is_some_and(|raw| {
                !outline::valid(
                    raw,
                    &input.role,
                    input.conversation_spans.len(),
                    input.tool_spans.len(),
                )
            })
        {
            return Err(ApiError::manifest());
        }
        let rendering_digest =
            detail::rendering_digest(&input.text, &input.conversation_spans, &input.tool_spans);
        *text = Some(input.text);
        self.projection = Some(Projection {
            rendering_digest,
            role: input.role,
            conversation: input.conversation,
            tools: input.tools,
            conversation_spans: input.conversation_spans,
            tool_spans: input.tool_spans,
            outline: input.outline,
        });
        Ok(())
    }
}

pub(crate) struct Snapshot {
    envelope: Envelope,
    retrieval: Option<Retrieval>,
    base: Option<i64>,
    info_sha256: Vec<u8>,
    messages: HashMap<String, Message>,
}

impl Snapshot {
    pub fn parse(body: &[u8], session_id: &str) -> Result<Self, ApiError> {
        check_size(body)?;
        let mut envelope: Envelope = request::object(body)?;
        if !valid_id(session_id)
            || !matches!(envelope.format.as_str(), "opencode.v2" | "antigravity.v1")
            || [&envelope.upstream_version, &envelope.collector_version]
                .iter()
                .any(|value| value.is_empty() || value.len() > 256 || value.contains('\0'))
        {
            return Err(ApiError::malformed());
        }
        let base = envelope
            .base_revision
            .as_deref()
            .map(request::revision)
            .transpose()?;
        let info = ObjectId::parse(&envelope.info)?;
        if info.id != session_id {
            return Err(ApiError::manifest());
        }
        if envelope
            .repository
            .as_ref()
            .is_some_and(|value| value.len() > 1024 || value.contains('\0'))
        {
            return Err(ApiError::manifest());
        }
        let mut order = HashSet::with_capacity(envelope.message_order.len());
        for id in &envelope.message_order {
            if !valid_id(id) || !order.insert(id.as_str()) {
                return Err(ApiError::manifest());
            }
        }
        let mut messages = HashMap::with_capacity(envelope.upsert_messages.len());
        for payload in std::mem::take(&mut envelope.upsert_messages) {
            let message = ObjectId::parse(&payload)?;
            if !order.contains(message.id.as_str()) || messages.contains_key(&message.id) {
                return Err(ApiError::manifest());
            }
            let hash = Sha256::digest(payload.get().as_bytes()).to_vec();
            let user = message.kind.is_some_and(|kind| kind.get() == r#""user""#);
            messages.insert(
                message.id,
                Message {
                    body: detail::Stored::Plain {
                        payload: Box::<str>::from(payload).into(),
                        text: None,
                    },
                    hash,
                    user,
                    projection: None,
                },
            );
        }
        let retrieval = envelope
            .retrieval
            .take()
            .map(|raw| {
                let mut retrieval: Retrieval = request::object(raw.get().as_bytes())?;
                if retrieval.version != 1
                    || retrieval.messages.len() != messages.len()
                    || retrieval.title.len() > 4096
                    || retrieval.title.contains('\0')
                    || retrieval
                        .repository
                        .as_ref()
                        .is_some_and(|value| value.len() > 1024 || value.contains('\0'))
                    || !retrieval.activity.is_finite()
                    || retrieval.activity.fract() != 0.0
                    || retrieval.activity.abs() > 8.64e15
                {
                    return Err(ApiError::manifest());
                }
                for projection in std::mem::take(&mut retrieval.messages) {
                    let message = messages
                        .get_mut(&projection.id)
                        .ok_or_else(ApiError::manifest)?;
                    message.project(projection)?;
                }
                Ok(retrieval)
            })
            .transpose()?;
        let info_sha256 = Sha256::digest(envelope.info.get().as_bytes()).to_vec();
        Ok(Self {
            envelope,
            retrieval,
            base,
            info_sha256,
            messages,
        })
    }

    // Run on the upload's blocking worker before taking a connection or session lock.
    pub(crate) fn compress(&mut self) -> Result<(), ApiError> {
        for message in self.messages.values_mut() {
            message.body.pack().map_err(|_| detail::invalid())?;
        }
        Ok(())
    }
}

#[derive(FromRow)]
struct SessionRow {
    revision: i64,
    format: String,
    deleted_at: Option<DateTime<Utc>>,
    info_sha256: Option<Vec<u8>>,
}

#[derive(FromRow)]
struct MessageRow {
    message_id: String,
    position: i32,
    payload_hash: Vec<u8>,
}

// Antigravity v1 was produced by two JSON encoders. Compare their decoded
// records on a byte mismatch, and keep the original evidence if they agree.
fn same_antigravity_value(old: &Value, new: &Value) -> bool {
    match (old, new) {
        (Value::Number(old), Value::Number(new)) => {
            old == new
                || ((old.is_f64() || new.is_f64())
                    && old.as_f64() == new.as_f64()
                    && old
                        .as_f64()
                        .is_some_and(|n| n.abs() < 9_007_199_254_740_992.0))
        }
        (Value::Array(old), Value::Array(new)) => {
            old.len() == new.len()
                && old
                    .iter()
                    .zip(new)
                    .all(|(a, b)| same_antigravity_value(a, b))
        }
        (Value::Object(old), Value::Object(new)) => {
            old.len() == new.len()
                && old.iter().all(|(key, value)| {
                    new.get(key)
                        .is_some_and(|other| same_antigravity_value(value, other))
                })
        }
        _ => old == new,
    }
}

async fn equivalent_prefix(
    connection: &mut PgConnection,
    source: Uuid,
    session: &str,
    rows: &[MessageRow],
    snapshot: &Snapshot,
) -> Result<HashSet<String>, ApiError> {
    let ids: Vec<_> = rows
        .iter()
        .filter_map(|row| {
            let id = row.message_id.as_str();
            let new = snapshot.messages.get(id)?;
            (snapshot
                .envelope
                .message_order
                .get(row.position as usize)?
                .as_str()
                == id
                && row.payload_hash != new.hash)
                .then_some(id)
        })
        .collect();
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let mut prior = sqlx::query_as::<_, (String, Option<String>, Option<Vec<u8>>, Vec<u8>)>(
        "SELECT message_id, payload::text, detail, payload_hash FROM messages \
         WHERE source_id = $1 AND session_id = $2 AND message_id = ANY($3)",
    )
    .bind(source)
    .bind(session)
    .bind(ids)
    .fetch(connection);
    let mut equal = HashSet::new();
    while let Some((id, payload, detail, payload_hash)) = prior
        .try_next()
        .await
        .map_err(ApiError::database("snapshot.antigravity_prefix"))?
    {
        let old = detail::Evidence {
            payload,
            retrieval_text: None,
            detail,
            payload_hash,
        }
        .open()?;
        let new = match &snapshot.messages[&id].body {
            detail::Stored::Plain { payload, .. } => serde_json::from_str::<Value>(payload),
            detail::Stored::Packed(frame) => {
                let decoded = detail::decode(frame).map_err(|_| detail::invalid())?;
                serde_json::from_str(decoded.payload())
            }
        };
        if let (Ok(old), Ok(new)) = (serde_json::from_str(old.payload()), new)
            && same_antigravity_value(&old, &new)
        {
            equal.insert(id);
        }
    }
    Ok(equal)
}

/// Parallel columns for the sparse message upsert.
#[derive(Default)]
struct Upserts<'a> {
    ids: Vec<&'a str>,
    positions: Vec<i32>,
    hashes: Vec<&'a [u8]>,
    payloads: Vec<Option<&'a str>>,
    texts: Vec<Option<&'a str>>,
    details: Vec<Option<&'a [u8]>>,
    roles: Vec<Option<&'a str>>,
    conversations: Vec<Option<&'a str>>,
    tools: Vec<Option<&'a str>>,
    conversation_spans: Vec<Option<String>>,
    tool_spans: Vec<Option<String>>,
    outlines: Vec<Option<&'a str>>,
    rendering_digests: Vec<Option<&'a [u8]>>,
}

impl<'a> Upserts<'a> {
    fn push(&mut self, id: &'a str, position: i32, message: &'a Message) {
        self.ids.push(id);
        self.positions.push(position);
        self.hashes.push(&message.hash);
        let projection = message.projection.as_ref();
        self.rendering_digests
            .push(projection.map(|projection| projection.rendering_digest.as_slice()));
        let (payload, text, detail) = match &message.body {
            detail::Stored::Plain { payload, text } => {
                (Some(payload.as_str()), text.as_deref(), None)
            }
            detail::Stored::Packed(bytes) => (None, None, Some(bytes.as_slice())),
        };
        self.payloads.push(payload);
        self.texts.push(text);
        self.details.push(detail);
        let spans =
            |spans: &[[usize; 2]]| serde_json::to_string(spans).expect("serializable spans");
        self.roles
            .push(projection.map(|message| message.role.as_str()));
        self.conversations
            .push(projection.map(|message| message.conversation.as_str()));
        self.tools
            .push(projection.map(|message| message.tools.as_str()));
        self.conversation_spans
            .push(projection.map(|message| spans(&message.conversation_spans)));
        self.tool_spans
            .push(projection.map(|message| spans(&message.tool_spans)));
        self.outlines
            .push(projection.and_then(|p| p.outline.as_deref().map(RawValue::get)));
    }
}

pub(crate) struct Accepted {
    pub revision: i64,
    pub changed: bool,
    pub created: bool,
}

pub(crate) async fn accept(
    pool: &PgPool,
    source: Uuid,
    session: &str,
    snapshot: Snapshot,
) -> Result<Accepted, ApiError> {
    let envelope = &snapshot.envelope;
    let mut tx = pool
        .begin()
        .await
        .map_err(ApiError::database("snapshot.begin"))?;
    let created = if snapshot.base.is_none() {
        sqlx::query(
            "INSERT INTO sessions \
             (source_id, session_id, revision, format, info, info_sha256, upstream_version, collector_version, captured_at) \
             VALUES ($1, $2, next_archive_revision(0), $8, $3::json, $4, $5, $6, $7) \
             ON CONFLICT (source_id, session_id) DO NOTHING",
        )
        .bind(source)
        .bind(session)
        .bind(envelope.info.get())
        .bind(&snapshot.info_sha256)
        .bind(&envelope.upstream_version)
        .bind(&envelope.collector_version)
        .bind(envelope.captured_at)
        .bind(&envelope.format)
        .execute(&mut *tx)
        .await.map_err(ApiError::database("snapshot.create"))?
        .rows_affected() == 1
    } else {
        false
    };
    let current: Option<SessionRow> = sqlx::query_as(
        "SELECT revision, format, deleted_at, info_sha256 FROM sessions \
         WHERE source_id = $1 AND session_id = $2 FOR UPDATE",
    )
    .bind(source)
    .bind(session)
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::database("snapshot.lock"))?;
    let Some(current) = current else {
        return Err(ApiError::conflict(None));
    };
    if current.deleted_at.is_some() {
        return Err(ApiError::new(StatusCode::GONE, "session_deleted"));
    }
    if current.format != envelope.format {
        return Err(ApiError::manifest());
    }
    if !created && snapshot.base != Some(current.revision) {
        return Err(ApiError::conflict(Some(current.revision)));
    }
    let revision = if created {
        current.revision
    } else {
        sqlx::query_scalar("SELECT next_archive_revision($1)")
            .bind(current.revision)
            .fetch_one(&mut *tx)
            .await
            .map_err(ApiError::database("snapshot.revision"))?
    };
    let rows: Vec<MessageRow> = sqlx::query_as(
        "SELECT message_id, position, payload_hash FROM messages WHERE source_id = $1 AND session_id = $2",
    )
    .bind(source)
    .bind(session)
    .fetch_all(&mut *tx)
    .await.map_err(ApiError::database("snapshot.messages"))?;
    let mut existing: HashMap<_, _> = rows
        .iter()
        .map(|message| (message.message_id.as_str(), message))
        .collect();
    let mut upserted = Upserts::default();
    let mut moved_ids = Vec::new();
    let mut moved_positions = Vec::new();
    let mut changed = created
        || current.info_sha256.as_ref() != Some(&snapshot.info_sha256)
        || existing.len() != envelope.message_order.len();
    // A log rewrite can stop at a perfectly valid earlier turn. Preserve the
    // archived prefix unless the first difference is a replacement user step.
    let mut preserve_prefix = envelope.format == "antigravity.v1";
    let equivalent = if preserve_prefix {
        equivalent_prefix(&mut tx, source, session, &rows, &snapshot).await?
    } else {
        HashSet::new()
    };
    let rewinds: HashSet<_> = envelope.rewinds.iter().map(String::as_str).collect();
    for (position, id) in envelope.message_order.iter().enumerate() {
        let in_prefix = preserve_prefix && position < rows.len();
        let old = existing.remove(id.as_str());
        let supplied = snapshot.messages.get(id);
        if old.is_none() && supplied.is_none() {
            return Err(ApiError::manifest());
        }
        let reencoded = in_prefix && equivalent.contains(id);
        let replacement =
            supplied.filter(|new| !reencoded && old.is_none_or(|old| old.payload_hash != new.hash));
        let projection = supplied.and_then(|message| message.projection.as_ref());
        let position = i32::try_from(position).map_err(|_| ApiError::manifest())?;
        if in_prefix && (replacement.is_some() || old.is_none_or(|row| row.position != position)) {
            if replacement.is_none()
                || !rewinds.contains(id.as_str())
                || supplied.is_none_or(|message| !message.user)
            {
                return Err(ApiError::manifest());
            }
            preserve_prefix = false;
        }
        let moved = old.is_some_and(|old| old.position != position);
        changed |= replacement.is_some() || moved;
        // Identical exports may still gain or change a projection. A raw
        // retransmission alone must not strip an existing projection.
        if let Some(message) =
            supplied.filter(|_| !reencoded && (replacement.is_some() || projection.is_some()))
        {
            upserted.push(id, position, message);
        } else if moved {
            moved_ids.push(id.as_str());
            moved_positions.push(position);
        }
    }
    // Resolve every manifest reference before any destructive write. The deferred
    // position constraint permits swaps without temporary positions or rewrites.
    if !existing.is_empty() {
        if preserve_prefix {
            return Err(ApiError::manifest());
        }
        let removed: Vec<_> = existing.into_keys().collect();
        sqlx::query(
            "DELETE FROM messages USING unnest($3::text[]) AS removed(id) \
             WHERE source_id = $1 AND session_id = $2 AND message_id = removed.id",
        )
        .bind(source)
        .bind(session)
        .bind(&removed)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::database("snapshot.delete"))?;
    }
    if !upserted.ids.is_empty() {
        // A checkpoint reset can replay the same export from an older collector
        // or without optional labels to fit the upload budget. Keep an existing
        // outline only while its source and the projection it describes agree.
        sqlx::query(
            "INSERT INTO messages (source_id, session_id, message_id, position, payload, payload_hash, \
              retrieval_role, retrieval_text, conversation_text, tool_text, conversation_spans, tool_spans, outline, detail, rendering_digest) \
             SELECT $1, $2, batch.id, batch.position, batch.payload::json, batch.hash, \
             batch.role, batch.text, batch.conversation, batch.tools, \
              batch.conversation_spans::jsonb, batch.tool_spans::jsonb, batch.outline::jsonb, batch.detail, batch.rendering_digest \
             FROM unnest($3::text[], $4::integer[], $5::text[], $6::bytea[], \
              $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::bytea[], $15::bytea[]) \
              AS batch(id, position, payload, hash, role, text, conversation, tools, conversation_spans, tool_spans, outline, detail, rendering_digest) \
             ON CONFLICT (source_id, session_id, message_id) DO UPDATE \
             SET position = EXCLUDED.position, payload = EXCLUDED.payload, payload_hash = EXCLUDED.payload_hash, \
             retrieval_role = EXCLUDED.retrieval_role, retrieval_text = EXCLUDED.retrieval_text, \
             conversation_text = EXCLUDED.conversation_text, tool_text = EXCLUDED.tool_text, \
              conversation_spans = EXCLUDED.conversation_spans, tool_spans = EXCLUDED.tool_spans, \
              rendering_digest = EXCLUDED.rendering_digest, \
               detail = EXCLUDED.detail, \
             outline = CASE WHEN EXCLUDED.outline IS NULL AND messages.outline IS NOT NULL AND \
               (messages.payload_hash, messages.retrieval_role, messages.conversation_text, messages.tool_text, \
                messages.conversation_spans, messages.tool_spans) = \
               (EXCLUDED.payload_hash, EXCLUDED.retrieval_role, EXCLUDED.conversation_text, EXCLUDED.tool_text, \
                EXCLUDED.conversation_spans, EXCLUDED.tool_spans) \
               THEN messages.outline ELSE EXCLUDED.outline END \
              WHERE (messages.position, messages.payload_hash, messages.retrieval_role, messages.retrieval_text, \
                     messages.conversation_text, messages.tool_text, messages.conversation_spans, \
                      messages.tool_spans, messages.outline, messages.rendering_digest, \
                      messages.detail) \
             IS DISTINCT FROM (EXCLUDED.position, EXCLUDED.payload_hash, EXCLUDED.retrieval_role, EXCLUDED.retrieval_text, \
                    EXCLUDED.conversation_text, EXCLUDED.tool_text, EXCLUDED.conversation_spans, \
                      EXCLUDED.tool_spans, COALESCE(EXCLUDED.outline, messages.outline), EXCLUDED.rendering_digest, EXCLUDED.detail)",
        )
        .bind(source)
        .bind(session)
        .bind(upserted.ids)
        .bind(upserted.positions)
        .bind(upserted.payloads)
        .bind(upserted.hashes)
        .bind(upserted.roles)
        .bind(upserted.texts)
        .bind(upserted.conversations)
        .bind(upserted.tools)
        .bind(upserted.conversation_spans)
        .bind(upserted.tool_spans)
        .bind(upserted.outlines)
        .bind(upserted.details)
        .bind(upserted.rendering_digests)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::database("snapshot.upsert"))?;
    }
    if !moved_ids.is_empty() {
        sqlx::query(
            "UPDATE messages SET position = batch.position \
             FROM unnest($3::text[], $4::integer[]) AS batch(id, position) \
             WHERE source_id = $1 AND session_id = $2 AND message_id = batch.id",
        )
        .bind(source)
        .bind(session)
        .bind(&moved_ids)
        .bind(&moved_positions)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::database("snapshot.reorder"))?;
    }
    // A session is indexed only once every message has its projection.
    let retrieval = snapshot.retrieval.as_ref();
    let metadata = lineage::Metadata::parse(envelope.info.get());
    sqlx::query(
        "UPDATE sessions SET revision = $3, \
         info = CASE WHEN info_sha256 IS DISTINCT FROM $5 THEN $4::json ELSE info END, \
         info_sha256 = $5, upstream_version = $6, collector_version = $7, captured_at = $8, received_at = now(), \
         retrieval_title = CASE WHEN NOT EXISTS \
         (SELECT 1 FROM messages WHERE source_id = $1 AND session_id = $2 AND \
           (retrieval_role IS NULL OR (retrieval_text IS NULL AND detail IS NULL) OR conversation_text IS NULL OR tool_text IS NULL \
         OR conversation_spans IS NULL OR tool_spans IS NULL)) \
          THEN $9 ELSE NULL END, repository = COALESCE(NULLIF($10, ''), repository), activity = $11, parent_id = $12, \
          archive_title = $13, archive_activity = $14, fork_id = $15 \
         WHERE source_id = $1 AND session_id = $2",
    )
    .bind(source)
    .bind(session)
    .bind(revision)
    .bind(envelope.info.get())
    .bind(&snapshot.info_sha256)
    .bind(&envelope.upstream_version)
    .bind(&envelope.collector_version)
    .bind(envelope.captured_at)
    .bind(retrieval.map(|retrieval| retrieval.title.as_str()))
    .bind(
        envelope
            .repository
            .as_deref()
            .or_else(|| retrieval.and_then(|retrieval| retrieval.repository.as_deref())),
    )
    .bind(retrieval.map(|retrieval| retrieval.activity as i64))
    .bind(lineage::parent_id(session, envelope.info.get()))
    .bind(metadata.archive_title(session))
    .bind(metadata.activity())
    .bind(metadata.fork_id(session))
    .execute(&mut *tx)
    .await
    .map_err(ApiError::database("snapshot.update"))?;
    tx.commit()
        .await
        .map_err(ApiError::database("snapshot.commit"))?;
    Ok(Accepted {
        revision,
        changed,
        created,
    })
}

use axum::extract::Request;
use serde::Deserialize;
use uuid::Uuid;

use crate::{
    error::ApiError,
    page,
    reference::{Passage, valid_id, valid_passage_offset},
    request,
};

use super::{
    Input, MAX_BODY, MAX_POSITION,
    cursor::{Cursor, ReadPosition},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Read {
    session: String,
    revision: Option<String>,
    entry: Option<String>,
    passage: Option<String>,
    start: Option<i32>,
    end: Option<i32>,
    #[serde(default, deserialize_with = "explicit_details")]
    include_details: Option<bool>,
    #[serde(default)]
    timeline: bool,
}

fn explicit_details<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<bool>, D::Error> {
    bool::deserialize(deserializer).map(Some)
}

pub(super) enum View {
    Legacy { details: bool },
    Timeline { details: bool },
    Passage(Passage),
}

impl View {
    pub fn details(&self) -> bool {
        matches!(
            self,
            Self::Legacy { details: true } | Self::Timeline { details: true }
        )
    }

    pub fn typed(&self) -> bool {
        !matches!(self, Self::Legacy { .. })
    }

    pub fn passage(&self) -> Option<&Passage> {
        match self {
            Self::Passage(passage) => Some(passage),
            _ => None,
        }
    }

    pub fn cursor(&self, position: ReadPosition, fingerprint: Option<[u8; 32]>) -> String {
        page::encode(&match self {
            Self::Legacy { details: true } => Cursor::Read(position),
            Self::Legacy { details: false } => Cursor::Conversation(position),
            Self::Timeline { details } if position.offset != 0 => Cursor::TimelineAt {
                position,
                include_details: *details,
                fingerprint: fingerprint.expect("typed continuation has a fingerprint"),
            },
            Self::Timeline { details } => Cursor::Timeline {
                position,
                include_details: *details,
            },
            Self::Passage(_) => unreachable!("passage continuations carry a passage address"),
        })
    }

    pub fn sql(&self) -> String {
        // A large frame after the first row starts its own page.
        let (packed, packed_cost) = if self.details() {
            (
                "CASE WHEN position = $3 OR octet_length(detail) <= $6 THEN detail END",
                "coalesce(octet_length(detail),0)",
            )
        } else {
            ("NULL::bytea", "0")
        };
        let (shown, role, activity, source, cost, candidates, needs_timeline) = match self {
            Self::Legacy { details: false } => (
                "conversation_text",
                "retrieval_role",
                "CASE WHEN position <> $3 OR $5 = 0 THEN outline END AS outline, \
                 coalesce(octet_length(tool_text) > 0,false) AS has_tools, NULL::jsonb AS timeline_activity",
                "",
                "conversation_text",
                "messages",
                None,
            ),
            Self::Legacy { details: true } => (
                "retrieval_text",
                "retrieval_role",
                NO_ACTIVITY,
                "",
                "retrieval_text",
                "messages",
                None,
            ),
            Self::Timeline { details: false } => (
                "projected.speech",
                "t.role",
                "NULL::jsonb AS outline, false AS has_tools, projected.activity AS timeline_activity",
                "LEFT JOIN timeline_entries t USING (source_id,session_id,message_id) \
                 CROSS JOIN LATERAL (SELECT coalesce(string_agg(value->>'text', E'\\n' ORDER BY ordinal) \
                     FILTER (WHERE value->>'kind'='speech'),'') AS speech, \
                      coalesce(jsonb_agg(value - 'preview' ORDER BY ordinal) FILTER (WHERE activity_rank BETWEEN 1 AND 12 \
                         AND value->>'kind'<>'speech'),'[]'::jsonb) AS activity \
                     FROM (SELECT value, ordinal, count(*) FILTER (WHERE value->>'kind'<>'speech') \
                         OVER (ORDER BY ordinal) AS activity_rank \
                         FROM jsonb_array_elements(t.items) WITH ORDINALITY AS items(value,ordinal)) ranked) projected",
                "t.discovery_text",
                "messages LEFT JOIN timeline_entries t USING (source_id,session_id,message_id)",
                Some("t.items IS NULL"),
            ),
            Self::Timeline { details: true } => (
                "CASE WHEN m.detail IS NULL THEN coalesce(retrieval_text,timeline_details(t.items,t.tools)) END",
                "coalesce(retrieval_role,t.role)",
                NO_ACTIVITY,
                "LEFT JOIN timeline_entries t USING (source_id,session_id,message_id)",
                "coalesce(retrieval_text,t.discovery_text)",
                "messages LEFT JOIN timeline_entries t USING (source_id,session_id,message_id)",
                Some("t.items IS NULL AND m.retrieval_role IS NULL"),
            ),
            Self::Passage(_) => unreachable!("passages are resolved separately"),
        };
        let pending = needs_timeline.map_or_else(
            || "NULL::boolean".to_owned(),
            |condition| {
                format!("CASE WHEN {condition} THEN NOT coalesce(t.invalid_evidence OR t.unsupported,false) END")
            },
        );
        format!(
            "WITH candidates AS MATERIALIZED (SELECT position,
                sum(512 + {packed_cost} + least(coalesce(octet_length({cost}),0),$6)::bigint)
                  OVER (ORDER BY position) AS bytes
                FROM {candidates} WHERE source_id=$1 AND session_id=$2 AND position >= $3 AND position < $4
                ORDER BY position LIMIT 200)
             SELECT position,m.message_id,m.payload_hash,{role} AS role,{activity},{packed} AS detail,{pending} AS pending, \
                 {fingerprint} AS fingerprint, octet_length(body)::bigint AS total_bytes, substring(body FROM \
                   (CASE WHEN position = $3 THEN $5 ELSE 0 END)::integer + 1 FOR $6) AS chunk \
               FROM candidates JOIN messages m USING (position) {source} \
               CROSS JOIN LATERAL (SELECT convert_to({shown}, 'UTF8') AS body OFFSET 0) rendered \
               WHERE m.source_id=$1 AND m.session_id=$2 \
                  AND (position=$3 OR candidates.bytes<=98304) ORDER BY position",
             fingerprint = if self.typed() { "sha256(body)" } else { "NULL::bytea" }
        )
    }
}

const NO_ACTIVITY: &str =
    "NULL::jsonb AS outline, false AS has_tools, NULL::jsonb AS timeline_activity";

pub(super) struct Range {
    pub session: String,
    pub source: Option<Uuid>,
    pub revision: Option<i64>,
    pub start: i32,
    pub end: i32,
    pub offset: i64,
    pub view: View,
    pub entry: Option<String>,
    pub fingerprint: Option<[u8; 32]>,
}

impl Range {
    pub async fn parse(request: Request) -> Result<Self, ApiError> {
        let range = match request::json(request, MAX_BODY).await? {
            Input::Initial(query) => Self::initial(query)?,
            Input::Continuation(value) if value.cursor.starts_with("p.") => {
                Self::passage(Passage::decode(&value.cursor)?)
            }
            Input::Continuation(value) => Self::continuation(page::decode(&value.cursor)?)?,
        };
        if range.start < 1
            || range.end < range.start
            || range.end > MAX_POSITION
            || !valid_passage_offset(range.offset)
        {
            return Err(ApiError::malformed());
        }
        Ok(range)
    }

    fn initial(query: Read) -> Result<Self, ApiError> {
        let revision = query
            .revision
            .as_deref()
            .map(request::revision)
            .transpose()?;
        if let Some(token) = query.passage {
            let passage = Passage::decode(&token)?;
            if query.session != format!("{}/{}", passage.source, passage.session)
                || revision != Some(passage.revision)
                || query.entry.is_some()
                || query.start.is_some()
                || query.end.is_some()
                || query.include_details == Some(true)
            {
                return Err(ApiError::malformed());
            }
            return Ok(Self::passage(passage));
        }
        if query.entry.as_ref().is_some_and(|entry| {
            !valid_id(entry) || revision.is_none() || query.start.is_some() || query.end.is_some()
        }) {
            return Err(ApiError::malformed());
        }
        // Omission keeps the legacy full-text default.
        let details = query.include_details.unwrap_or(true);
        let view = if query.timeline || query.entry.is_some() {
            View::Timeline { details }
        } else {
            View::Legacy { details }
        };
        let start = query.start.unwrap_or(1);
        Ok(Self {
            session: query.session,
            source: None,
            revision,
            start,
            end: query.end.unwrap_or(start),
            offset: 0,
            view,
            entry: query.entry,
            fingerprint: None,
        })
    }

    fn passage(passage: Passage) -> Self {
        Self {
            source: Some(passage.source),
            session: passage.session.clone(),
            revision: Some(passage.revision),
            start: passage.index,
            end: passage.index,
            offset: passage.offset,
            view: View::Passage(passage),
            entry: None,
            fingerprint: None,
        }
    }

    fn continuation(cursor: Cursor) -> Result<Self, ApiError> {
        let (position, view, fingerprint) = match cursor {
            Cursor::Read(position) => (position, View::Legacy { details: true }, None),
            Cursor::Conversation(position) => (position, View::Legacy { details: false }, None),
            Cursor::Timeline {
                position,
                include_details,
            } if position.offset == 0 => (
                position,
                View::Timeline {
                    details: include_details,
                },
                None,
            ),
            Cursor::TimelineAt {
                position,
                include_details,
                fingerprint,
            } if position.offset > 0 => (
                position,
                View::Timeline {
                    details: include_details,
                },
                Some(fingerprint),
            ),
            Cursor::Hit { .. } | Cursor::Timeline { .. } => return Err(ApiError::passage_changed()),
            _ => return Err(ApiError::malformed()),
        };
        if position.revision <= 0 {
            return Err(ApiError::malformed());
        }
        Ok(Self {
            session: position.session,
            source: Some(position.source),
            revision: Some(position.revision),
            start: position.start,
            end: position.end,
            offset: position.offset,
            view,
            entry: None,
            fingerprint,
        })
    }
}

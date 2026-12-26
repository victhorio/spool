//! Session references, shared by the agent tools and the reader's links: a
//! native session ID, qualified as `alias/ID` (or `source-UUID/ID`) only when
//! another source archives the same ID.

use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgConnection, PgExecutor, Postgres, QueryBuilder, postgres::PgRow};
use uuid::Uuid;

use crate::{error::ApiError, page};

/// A native session ID, as OpenCode assigns it.
pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 512 && !id.contains('\0')
}

/// A source alias, such as `work-m5`; the database enforces the same rule.
pub(crate) fn valid_alias(alias: &str) -> bool {
    (1..=32).contains(&alias.len())
        && alias.as_bytes()[0].is_ascii_lowercase()
        && alias
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

pub(crate) struct Reference<'a> {
    qualifier: Option<SourceName<'a>>,
    id: &'a str,
}

#[derive(Clone, Copy)]
pub(crate) enum SourceName<'a> {
    Id(Uuid),
    Alias(&'a str),
}

impl<'a> SourceName<'a> {
    pub(crate) fn parse(name: &'a str) -> Result<Self, ApiError> {
        if valid_alias(name) {
            return Ok(Self::Alias(name));
        }
        if name.len() == 36 {
            return name
                .parse()
                .map(Self::Id)
                .map_err(|_| ApiError::malformed());
        }
        Err(ApiError::malformed())
    }
}

/// Archived sessions that were not purged, as `s`, with their source as `sources`.
pub(crate) const LIVE_SESSIONS: &str =
    " FROM sessions s JOIN sources ON sources.id = s.source_id WHERE s.deleted_at IS NULL";

/// A row for one session, which says which session it is.
pub(crate) trait Named {
    /// The session's source, the source's alias, and the session's native ID.
    fn name(&self) -> (Uuid, Option<&str>, &str);
}

impl<'a> Reference<'a> {
    pub fn parse(input: &'a str) -> Result<Self, ApiError> {
        let (qualifier, id) = match input.split_once('/') {
            Some((qualifier, id)) => (Some(qualifier), id),
            None => (None, input),
        };
        if !valid_id(id) {
            return Err(ApiError::malformed());
        }
        let qualifier = qualifier.map(SourceName::parse).transpose()?;
        Ok(Self { qualifier, id })
    }

    /// The session `id` from `source`, such as one a cursor names.
    pub fn exact(source: Uuid, id: &'a str) -> Result<Self, ApiError> {
        if !valid_id(id) {
            return Err(ApiError::malformed());
        }
        Ok(Self {
            qualifier: Some(SourceName::Id(source)),
            id,
        })
    }

    /// The one live session this reference names, as `columns` selects it from
    /// [`LIVE_SESSIONS`]. Several matches return their qualified references.
    pub async fn resolve<T>(
        &self,
        columns: &str,
        executor: impl PgExecutor<'_>,
    ) -> Result<T, ApiError>
    where
        T: for<'r> FromRow<'r, PgRow> + Named + Send + Unpin,
    {
        self.resolve_from(columns, LIVE_SESSIONS, executor).await
    }

    /// Resolve against an alternate address book with the same aliases as
    /// `LIVE_SESSIONS` and an existing WHERE clause.
    pub(crate) async fn resolve_from<T>(
        &self,
        columns: &str,
        relation: &str,
        executor: impl PgExecutor<'_>,
    ) -> Result<T, ApiError>
    where
        T: for<'r> FromRow<'r, PgRow> + Named + Send + Unpin,
    {
        let mut sql = QueryBuilder::<Postgres>::new(columns);
        sql.push(relation)
            .push(" AND s.session_id = ")
            .push_bind(self.id);
        match self.qualifier {
            Some(SourceName::Id(source)) => sql.push(" AND s.source_id = ").push_bind(source),
            Some(SourceName::Alias(alias)) => sql.push(" AND sources.alias = ").push_bind(alias),
            None => &mut sql,
        };
        // One row more than the candidates listed shows whether there are more.
        sql.push(" ORDER BY s.source_id LIMIT 11");
        let mut rows: Vec<T> = sql
            .build_query_as()
            .fetch_all(executor)
            .await
            .map_err(ApiError::database("session.resolve"))?;
        if rows.len() > 1 {
            let candidates = rows
                .iter()
                .take(10)
                .map(|row| {
                    let (source, alias, session) = row.name();
                    format(source, alias, session, true)
                })
                .collect();
            return Err(ApiError::ambiguous_session(candidates, rows.len() > 10));
        }
        rows.pop().ok_or_else(ApiError::not_found)
    }
}

/// SQL for whether another live source archives the session `table.session_id`
/// from `table.source_id`, which is when its reference needs a qualifier.
macro_rules! shared {
    ($table:literal) => {
        concat!(
            "EXISTS (SELECT 1 FROM sessions other WHERE other.session_id = ",
            $table,
            ".session_id AND other.source_id <> ",
            $table,
            ".source_id AND other.deleted_at IS NULL)"
        )
    };
}
pub(crate) use shared;

/// The reader's link to a session, or to one of its one-based message indexes,
/// such as `https://spool.example/sessions/ses_…#12`.
pub(crate) fn link(reader: &str, reference: &str, index: Option<i32>) -> String {
    let mut url = format!("{reader}/sessions/");
    for byte in reference.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => {
                url.push(char::from(byte))
            }
            _ => url.push_str(&format!("%{byte:02X}")),
        }
    }
    if let Some(index) = index {
        url.push_str(&format!("#{index}"));
    }
    url
}

pub(crate) fn format(source: Uuid, alias: Option<&str>, session: &str, shared: bool) -> String {
    match (shared, alias) {
        (false, _) => session.to_owned(),
        (true, Some(alias)) => format!("{alias}/{session}"),
        (true, None) => format!("{source}/{session}"),
    }
}

/// Selects one passage within a record. A tool passage can share its part
/// with a delegation event; some passages, like shell output, have no part.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Focus {
    pub kind: String,
    pub part: Option<i32>,
}

impl Focus {
    pub(crate) fn valid(&self) -> bool {
        matches!(
            self.kind.as_str(),
            "speech" | "tool" | "compaction" | "delegation_call" | "delegation_report"
        ) && self.part.is_none_or(|part| part >= 0)
    }
}

pub(crate) fn valid_passage_offset(offset: i64) -> bool {
    (0..=64 * 1024 * 1024).contains(&offset)
}

/// Both the reader URL and the agent cursor carry this exact passage address.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Passage {
    pub source: Uuid,
    pub session: String,
    pub revision: i64,
    pub index: i32,
    pub focus: Focus,
    pub offset: i64,
    pub fingerprint: [u8; 32],
}

impl Passage {
    pub fn encode(&self) -> String {
        format!("p.{}", page::encode(self))
    }

    pub fn decode(input: &str) -> Result<Self, ApiError> {
        let passage: Self =
            page::decode(input.strip_prefix("p.").ok_or_else(ApiError::malformed)?)?;
        if passage.revision <= 0
            || passage.index <= 0
            || !valid_id(&passage.session)
            || !passage.focus.valid()
            || !valid_passage_offset(passage.offset)
        {
            return Err(ApiError::malformed());
        }
        Ok(passage)
    }

    pub fn url(&self, reader: &str) -> String {
        format!(
            "{}?revision={}&passage={}",
            link(reader, &format!("{}/{}", self.source, self.session), None),
            self.revision,
            self.encode()
        )
    }

    pub fn verify(&self, fingerprint: Option<[u8; 32]>) -> Result<(), ApiError> {
        if fingerprint != Some(self.fingerprint) {
            return Err(ApiError::passage_changed());
        }
        Ok(())
    }
}

#[derive(FromRow)]
pub(crate) struct PassageText {
    pub entry: String,
    pub role: Option<String>,
    pub total: Option<i64>,
    pub chunk: Option<Vec<u8>>,
    pub fingerprint: Option<[u8; 32]>,
    pending: bool,
}

impl PassageText {
    /// Callers check the session revision in the same read transaction.
    pub async fn read(
        connection: &mut PgConnection,
        passage: &Passage,
        bytes: i32,
    ) -> Result<Self, ApiError> {
        let row: Self = sqlx::query_as(
            "WITH target AS MATERIALIZED ( \
               SELECT m.message_id AS entry,t.role, \
                 t.items IS NULL AND NOT coalesce(t.invalid_evidence OR t.unsupported,false) AS pending, \
                 convert_to(timeline_passage(t.items,t.tools,$4,$5),'UTF8') AS body \
               FROM messages m LEFT JOIN timeline_entries t USING (source_id,session_id,message_id) \
               WHERE m.source_id=$1 AND m.session_id=$2 AND m.position=$3) \
             SELECT entry,role,pending,octet_length(body)::bigint AS total,sha256(body) AS fingerprint, \
               substring(body FROM $6::integer + 1 FOR $7) AS chunk \
             FROM target",
        )
        .bind(passage.source).bind(&passage.session).bind(passage.index - 1)
        .bind(&passage.focus.kind).bind(passage.focus.part).bind(passage.offset as i32).bind(bytes)
        .fetch_optional(connection).await.map_err(ApiError::database("reference.passage"))?
        .ok_or_else(ApiError::not_found)?;
        if row.pending {
            return Err(ApiError::timeline_pending());
        }
        Ok(row)
    }
}

/// A byte-bounded page can end partway through a character, but must start at a boundary.
pub(crate) fn utf8_page(bytes: &[u8]) -> Result<&str, ApiError> {
    match std::str::from_utf8(bytes) {
        Ok(text) => Ok(text),
        Err(error) if error.error_len().is_none() => {
            Ok(std::str::from_utf8(&bytes[..error.valid_up_to()]).unwrap())
        }
        Err(_) => Err(ApiError::malformed()),
    }
}

pub(crate) fn entry_link(reader: &str, reference: &str, entry: &str, revision: i64) -> String {
    let mut url = link(reader, reference, None);
    url.push_str("?entry=");
    url.push_str(
        &percent_encoding::utf8_percent_encode(entry, percent_encoding::NON_ALPHANUMERIC)
            .to_string(),
    );
    url.push_str("&revision=");
    url.push_str(&revision.to_string());
    url
}

/// A parent may be missing here and present on a different machine.
pub(crate) fn parent(source: Uuid, alias: Option<&str>, parent_id: Option<&str>) -> Option<String> {
    parent_id.map(|id| format(source, alias, id, true))
}

pub(crate) async fn entry_index(
    executor: impl PgExecutor<'_>,
    source: Uuid,
    session: &str,
    entry: &str,
) -> Result<i32, ApiError> {
    sqlx::query_scalar::<_, i32>(
        "SELECT position + 1 FROM messages WHERE source_id=$1 AND session_id=$2 AND message_id=$3",
    )
    .bind(source)
    .bind(session)
    .bind(entry)
    .fetch_optional(executor)
    .await
    .map_err(ApiError::database("reference.entry"))?
    .ok_or_else(ApiError::not_found)
}

//! Search over collector projections for clients using the original contract.
use sqlx::{PgConnection, Postgres, QueryBuilder};

use crate::error::ApiError;

use super::{Coverage, search_query};

pub(super) fn column(include_tools: bool) -> &'static str {
    if include_tools {
        "(m.conversation_text || E'\\n' || m.tool_text)"
    } else {
        "m.conversation_text"
    }
}

pub(super) fn passage(sql: &mut QueryBuilder<Postgres>, first_term: &str, include_tools: bool) {
    // Only full-text cursors need the span's original byte position.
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

pub(super) async fn coverage(connection: &mut PgConnection) -> Result<Coverage, ApiError> {
    let query = sqlx::query_as(
        "SELECT count(*) AS total_sessions, \
         count(retrieval_title) AS indexed_sessions, \
         count(*) FILTER (WHERE repository IS NULL) AS unassigned_repository_sessions \
         FROM sessions WHERE deleted_at IS NULL",
    )
    .fetch_one(connection);
    search_query("retrieval.coverage", query).await
}

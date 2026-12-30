-- Offline schema 24 clone only (PostgreSQL 17 or 18).
-- psql -X -v ON_ERROR_STOP=1 -d <clone> -f dev/artifact-upgrade-inventory.sql
\set VERBOSITY terse
\pset pager off
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '2min';
SET LOCAL transaction_timeout = '5min';

SELECT current_setting('server_version') AS postgres_version,
       pg_encoding_to_char(encoding) AS encoding, datlocprovider AS locale_provider,
       datlocale AS provider_locale, datcollate AS lc_collate, datctype AS lc_ctype,
       datcollversion AS recorded_collation_version,
       pg_database_collation_actual_version(oid) AS actual_collation_version
FROM pg_database WHERE datname = current_database()
\gx

-- History status only. The migrator verifies migration checksums.
SELECT max(version) FILTER (WHERE success) AS latest_successful_migration,
       24 - count(*) FILTER (WHERE version BETWEEN 1 AND 24 AND success) AS missing_successes_through_24,
       count(*) FILTER (WHERE NOT success) AS failed_migrations,
       count(*) FILTER (WHERE version NOT BETWEEN 1 AND 24) AS unexpected_migrations
FROM _sqlx_migrations
\gx

WITH inventory AS (
    SELECT media_type, true AS live, size,
           coalesce(octet_length(text_content), octet_length(binary_content)) AS content_bytes
    FROM artifacts
    UNION ALL
    SELECT media_type, false, size, NULL FROM expired_artifacts
), typed AS (
    SELECT CASE WHEN media_type IN ('text/markdown', 'text/html', 'text/plain', 'image/svg+xml',
                                    'image/png', 'image/jpeg', 'image/gif', 'image/webp')
                THEN media_type ELSE '(other)' END AS media_type, live, size, content_bytes
    FROM inventory
)
SELECT coalesce(media_type, '(total)') AS media_type,
       count(*) FILTER (WHERE live) AS live_count,
       coalesce(sum(size) FILTER (WHERE live), 0) AS live_recorded_bytes,
       coalesce(sum(content_bytes), 0) AS live_content_bytes,
       count(*) FILTER (WHERE NOT live) AS expired_count,
       coalesce(sum(size) FILTER (WHERE NOT live), 0) AS expired_former_bytes
FROM typed
GROUP BY ROLLUP (media_type)
ORDER BY grouping(media_type) DESC, media_type;

-- Noncanonical means outside the application's alphabet. Legacy live rows
-- allow the broader lowercase alphanumeric shape enforced on insert.
-- Apply legacy age, visit, share and favorite rules before testing grace and references.
-- A pending backfill pauses the entire legacy sweep independently of this split.
WITH grace AS (
    SELECT a.id, a.media_type
    FROM artifacts a JOIN artifact_owner o ON o.artifact_id = a.id
    WHERE o.grace_until > now() AND NOT o.favorite AND a.share_token IS NULL
      AND a.created_at <= now() - interval '48 hours'
      AND coalesce(o.last_opened_at + interval '1440 hours', a.created_at + interval '48 hours') <= now()
), grace_counts AS (
    SELECT count(*) AS protected,
           count(*) FILTER (WHERE g.media_type LIKE 'image/%' AND EXISTS (
               SELECT 1 FROM artifact_image_references r WHERE r.image_id = g.id
           )) AS also_referenced
    FROM grace g
)
SELECT (SELECT count(*) FROM artifact_owner WHERE favorite) AS favorites,
       count(*) FILTER (WHERE share_token IS NOT NULL) AS public_shares,
       count(*) FILTER (WHERE id COLLATE "C" !~ '^art_[abcdefghijkmnpqrstuvwxyz23456789]{12}$') AS noncanonical_live_ids,
       (SELECT count(*) FROM expired_artifacts
        WHERE id COLLATE "C" !~ '^art_[abcdefghijkmnpqrstuvwxyz23456789]{12}$') AS noncanonical_expired_ids,
       (SELECT count(*) FROM expired_artifacts
        WHERE id COLLATE "C" !~ '^art_[a-z0-9]{12}$') AS expired_ids_outside_legacy_schema_shape,
       (SELECT count(*) FROM expired_artifacts e JOIN artifacts a USING (id)) AS live_expired_id_collisions,
       count(*) FILTER (WHERE size IS DISTINCT FROM
           coalesce(octet_length(text_content), octet_length(binary_content))) AS live_size_mismatches,
       (SELECT protected - also_referenced FROM grace_counts) AS grace_only_otherwise_due,
       (SELECT also_referenced FROM grace_counts) AS grace_and_refs_otherwise_due,
       (SELECT count(*) FROM artifact_reference_backfill) AS reference_backfill_pending
FROM artifacts
\gx

\echo Indexed references and hypothetical copy projections
-- The legacy index does not apply public origin or base URL rules.
WITH refs AS (
    SELECT r.document_id, d.source_id, r.embedded, d.share_token IS NOT NULL AS shared,
           d.media_type = 'text/html' AS html, d.source_id <> i.source_id AS cross_source,
           i.media_type LIKE 'image/%' AS live_image, i.id IS NOT NULL AS live_target,
           e.id IS NOT NULL AS expired_target,
           coalesce(octet_length(i.text_content), octet_length(i.binary_content)) AS target_bytes
    FROM artifact_image_references r
    JOIN artifacts d ON d.id = r.document_id
    LEFT JOIN artifacts i ON i.id = r.image_id
    LEFT JOIN expired_artifacts e ON e.id = r.image_id AND i.id IS NULL
), copies AS (
    -- Hypothetical one attachment per indexed document/image pair, billed to the
    -- document's source. Keep all existing live payloads and use actual byte lengths.
    SELECT source_id, sum(target_bytes) FILTER (WHERE embedded) AS embedded_bytes,
           sum(target_bytes) AS all_indexed_bytes
    FROM refs WHERE live_image GROUP BY source_id
), source_quota AS (
    SELECT source_id, sum(coalesce(octet_length(text_content), octet_length(binary_content))) AS live_bytes
    FROM artifacts GROUP BY source_id
), quota AS (
    SELECT coalesce(sum(c.embedded_bytes), 0) AS embedded_copy_bytes,
           coalesce(sum(c.all_indexed_bytes), 0) AS all_indexed_copy_bytes,
           coalesce(max(q.live_bytes), 0) AS max_current_source_content_bytes,
           coalesce(max(q.live_bytes + coalesce(c.embedded_bytes, 0)), 0) AS max_source_bytes_with_embedded_copies,
           coalesce(max(q.live_bytes + coalesce(c.all_indexed_bytes, 0)), 0) AS max_source_bytes_with_all_indexed_copies,
           count(*) FILTER (WHERE q.live_bytes + coalesce(c.embedded_bytes, 0) > 1073741824) AS sources_over_quota_with_embedded_copies,
           count(*) FILTER (WHERE q.live_bytes + coalesce(c.all_indexed_bytes, 0) > 1073741824) AS sources_over_quota_with_all_indexed_copies
    FROM source_quota q LEFT JOIN copies c USING (source_id)
), ref_counts AS (
    SELECT count(*) FILTER (WHERE live_image AND embedded) AS indexed_embedded_live_image_pairs,
           count(*) FILTER (WHERE live_image AND NOT embedded) AS indexed_literal_live_image_pairs,
           count(DISTINCT document_id) FILTER (WHERE live_image) AS documents_with_indexed_live_images,
           count(DISTINCT document_id) FILTER (WHERE live_image AND shared) AS shared_documents_with_indexed_live_images,
           count(DISTINCT document_id) FILTER (WHERE live_image AND embedded AND shared AND html) AS shared_html_with_indexed_embedded_live_images,
           count(*) FILTER (WHERE live_image AND embedded AND shared AND html) AS shared_html_indexed_embedded_live_image_pairs,
           count(*) FILTER (WHERE live_image AND embedded AND cross_source) AS cross_source_embedded_live_image_pairs,
           count(*) FILTER (WHERE live_image AND NOT embedded AND cross_source) AS cross_source_literal_live_image_pairs,
           count(*) FILTER (WHERE live_target AND NOT live_image) AS indexed_live_nonimage_target_pairs,
           count(*) FILTER (WHERE expired_target) AS indexed_expired_target_pairs,
           count(*) FILTER (WHERE NOT live_target AND NOT expired_target) AS indexed_unknown_target_pairs
    FROM refs
)
SELECT ref_counts.*, quota.* FROM ref_counts CROSS JOIN quota
\gx

-- Scan all live text for ID substrings, including old raw paths. This does not
-- parse markup or check origins. Only the separate live-image pair count excludes self-references.
SELECT count(*) FILTER (WHERE i.media_type LIKE 'image/%' AND d.id <> i.id) AS nonself_literal_live_image_pairs,
       coalesce(sum(r.raw_paths), 0) AS raw_content_occurrences,
       count(DISTINCT d.id) FILTER (WHERE r.raw_paths > 0) AS documents_with_raw_content_paths,
       coalesce(sum(r.raw_paths) FILTER (WHERE i.media_type LIKE 'image/%'), 0) AS raw_live_image_occurrences,
       coalesce(sum(r.raw_paths) FILTER (WHERE i.media_type NOT LIKE 'image/%'), 0) AS raw_live_nonimage_occurrences,
       coalesce(sum(r.raw_paths) FILTER (WHERE e.id IS NOT NULL), 0) AS raw_expired_target_occurrences,
       coalesce(sum(r.raw_paths) FILTER (WHERE i.id IS NULL AND e.id IS NULL), 0) AS raw_unknown_target_occurrences
FROM artifacts d
CROSS JOIN LATERAL (
    SELECT coalesce(m[1], m[2]) AS target_id, count(m[1]) AS raw_paths
    FROM regexp_matches(d.text_content COLLATE "C", '/artifacts/(art_[a-z0-9]{12})/content|(art_[a-z0-9]{12})', 'g') AS m
    GROUP BY coalesce(m[1], m[2])
) r
LEFT JOIN artifacts i ON i.id = r.target_id
LEFT JOIN expired_artifacts e ON e.id = r.target_id AND i.id IS NULL
\gx

COMMIT;

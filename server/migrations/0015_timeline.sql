-- The archive projects one ordered set of items per evidence record. A changed
-- body invalidates its old interpretation in the same transaction as capture.
CREATE TABLE timeline_entries (
    source_id uuid NOT NULL,
    session_id text NOT NULL,
    message_id text NOT NULL,
    payload_hash bytea NOT NULL CHECK (octet_length(payload_hash) = 32),
    role text,
    agent text,
    items jsonb CHECK (jsonb_typeof(items) = 'array'),
    tools jsonb CHECK (jsonb_typeof(tools) = 'array'),
    discovery_text text,
    invalid_evidence boolean NOT NULL DEFAULT false,
    unsupported boolean NOT NULL DEFAULT false,
    retry_at timestamptz,
    PRIMARY KEY (source_id, session_id, message_id),
    CHECK ((items IS NULL) = (discovery_text IS NULL) AND (items IS NULL) = (role IS NULL)),
    CHECK (NOT (invalid_evidence OR unsupported) OR items IS NULL),
    CHECK (tools IS NULL OR items IS NOT NULL)
);

-- Keep writers out from the snapshot through trigger installation. An
-- in-flight insert that commits in between would otherwise never get queued.
LOCK TABLE messages IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO timeline_entries (source_id, session_id, message_id, payload_hash)
SELECT source_id, session_id, message_id, payload_hash FROM messages;

CREATE INDEX timeline_pending ON timeline_entries (source_id, session_id, message_id)
    WHERE items IS NULL;
CREATE INDEX timeline_discovery_trgm ON timeline_entries
    USING gin (discovery_text gin_trgm_ops) WHERE discovery_text <> '';

-- Statement triggers maintain the one-to-one ownership in bulk. Row triggers
-- and per-message FK checks exhaust the capture deadline on large manifests.
CREATE FUNCTION insert_timeline_entries() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO timeline_entries (source_id, session_id, message_id, payload_hash)
    SELECT source_id, session_id, message_id, payload_hash FROM inserted;
    RETURN NULL;
END;
$$;

CREATE FUNCTION invalidate_timeline_entries() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    -- Reordering can touch every message in a session
    -- without changing any of its originals. Check those writes before
    -- touching the timeline or planning lookups into its primary key.
    -- Transition tables range from empty to an entire transcript. A cached
    -- plan for a tiny batch can choose a nested loop for a large one.
    EXECUTE $statement$
    WITH changed AS MATERIALIZED (
        SELECT m.source_id,m.session_id,m.message_id,m.payload_hash
        FROM updated m JOIN before_update b USING (source_id,session_id,message_id)
        WHERE m.payload_hash IS DISTINCT FROM b.payload_hash
    )
    INSERT INTO timeline_entries (source_id,session_id,message_id,payload_hash)
    SELECT source_id,session_id,message_id,payload_hash FROM changed
    ON CONFLICT (source_id,session_id,message_id) DO UPDATE
    SET payload_hash = EXCLUDED.payload_hash, role = NULL, agent = NULL,
        items = NULL, tools = NULL, discovery_text = NULL,
        invalid_evidence = false, unsupported = false, retry_at = NULL
    $statement$;
    RETURN NULL;
END;
$$;

CREATE FUNCTION remove_timeline_entries() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    -- Plan against the current size of the transition table.
    EXECUTE $statement$
    DELETE FROM timeline_entries t USING removed m
    WHERE (t.source_id,t.session_id,t.message_id) = (m.source_id,m.session_id,m.message_id)
    $statement$;
    RETURN NULL;
END;
$$;

CREATE TRIGGER messages_timeline_insert AFTER INSERT ON messages
    REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION insert_timeline_entries();
CREATE TRIGGER messages_timeline_update AFTER UPDATE ON messages
    REFERENCING OLD TABLE AS before_update NEW TABLE AS updated
    FOR EACH STATEMENT EXECUTE FUNCTION invalidate_timeline_entries();
CREATE TRIGGER messages_timeline_delete AFTER DELETE ON messages
    REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION remove_timeline_entries();

-- The trigram index shortlists records. Recheck against one event or one
-- message's visible speech, never terms stitched across unrelated events.
CREATE FUNCTION timeline_hit(items jsonb, tools jsonb, terms text[])
RETURNS TABLE (kind text, excerpt text, part integer, byte_offset bigint, fingerprint bytea) LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    WITH eligible AS MATERIALIZED (
        SELECT item->>'kind' AS kind, item->>'text' AS text, lower(item->>'text') AS folded,
               (item->>'part')::integer AS part, ordinal
        FROM jsonb_array_elements(items || tools) WITH ORDINALITY AS parts(item, ordinal)
        WHERE item ? 'text'
    ), required AS MATERIALIZED (
        SELECT lower(term) AS term FROM unnest(terms) AS term
    ), conversation AS (
        -- A literal term has no whitespace, so it cannot straddle two parts.
        SELECT NOT EXISTS (
            SELECT 1 FROM required
            WHERE NOT EXISTS (
                SELECT 1 FROM eligible
                WHERE kind IN ('speech', 'tool') AND strpos(folded, required.term) > 0
            )
        ) AS matches
    )
    SELECT e.kind, substring(e.text FROM greatest(hit.position - 128, 1) FOR 300), e.part,
           octet_length(left(e.text, greatest(hit.position - 129, 0)))::bigint,
           sha256(convert_to(e.text, 'UTF8'))
    FROM eligible e CROSS JOIN LATERAL (SELECT strpos(e.folded, lower(terms[1])) AS position) hit
    WHERE hit.position > 0 AND CASE WHEN e.kind IN ('speech', 'tool')
        THEN (SELECT matches FROM conversation)
        ELSE NOT EXISTS (SELECT 1 FROM required WHERE strpos(e.folded, required.term) = 0)
    END
    ORDER BY e.ordinal LIMIT 1;
$$;

CREATE FUNCTION timeline_passage(items jsonb, tools jsonb, kind text, part integer)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT value->>'text'
    FROM jsonb_array_elements(CASE WHEN kind = 'tool' THEN tools ELSE items END) AS entry(value)
    WHERE value->>'kind' = kind AND (value->>'part')::integer IS NOT DISTINCT FROM part
    LIMIT 1;
$$;

-- A readable view of raw-only records reuses the published interpretations.
-- Captures with a stored rendering continue to use that rendering verbatim.
CREATE FUNCTION timeline_details(items jsonb, tools jsonb)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT coalesce(string_agg(coalesce(value->>'text', value->>'label'), E'\n'
        ORDER BY (value->>'part')::integer NULLS FIRST, ordinal)
        FILTER (WHERE value->>'kind' <> 'tool' OR value ? 'text' OR tools IS NULL), '')
    FROM jsonb_array_elements(items || coalesce(tools,'[]'::jsonb)) WITH ORDINALITY AS entry(value,ordinal);
$$;

ALTER TABLE sessions ADD COLUMN archive_title text, ADD COLUMN archive_activity bigint,
    ADD COLUMN fork_id text;
CREATE INDEX sessions_pending_metadata ON sessions (source_id, session_id)
    WHERE deleted_at IS NULL AND archive_title IS NULL;

-- Set by the writer's deployment, not recovered from the database being restored.
CREATE TABLE archive_revision_state (
    singleton boolean PRIMARY KEY CHECK (singleton),
    epoch bigint NOT NULL CHECK (epoch BETWEEN 0 AND 2147483647)
);
INSERT INTO archive_revision_state VALUES (true, 0);

CREATE FUNCTION configured_revision_epoch() RETURNS bigint LANGUAGE sql STABLE AS $$
    SELECT coalesce(nullif(current_setting('spool.revision_epoch', true), ''), '0')::bigint;
$$;

CREATE FUNCTION archive_revision_epoch() RETURNS bigint LANGUAGE plpgsql STABLE AS $$
DECLARE
    active bigint := (SELECT epoch FROM archive_revision_state);
BEGIN
    IF active IS DISTINCT FROM configured_revision_epoch() THEN
        RAISE EXCEPTION 'writer revision epoch does not match the archive';
    END IF;
    RETURN active;
END;
$$;

CREATE FUNCTION next_archive_revision(previous bigint) RETURNS bigint LANGUAGE plpgsql STABLE AS $$
DECLARE
    epoch bigint := archive_revision_epoch();
    floor bigint := epoch << 32;
BEGIN
    IF previous >> 32 > epoch OR previous - floor >= 4294967295 THEN
        RAISE EXCEPTION 'archive revision epoch is stale or exhausted';
    END IF;
    RETURN greatest(previous, floor) + 1;
END;
$$;

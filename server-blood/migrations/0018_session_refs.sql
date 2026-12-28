-- A one-digit substitution in a number changes its value by a nonmultiple of 11.
CREATE SEQUENCE session_ref_number AS bigint START WITH 11 INCREMENT BY 11 NO CYCLE;

CREATE TABLE session_refs (
    source_id uuid NOT NULL REFERENCES sources(id),
    session_id text NOT NULL CHECK (octet_length(session_id) BETWEEN 1 AND 512),
    ref text COLLATE "C" NOT NULL UNIQUE CHECK (ref ~ '^(0|[1-9][0-9]*)/[1-9][0-9]*$'),
    PRIMARY KEY (source_id, session_id)
);

CREATE FUNCTION session_ref(uuid, text) RETURNS text LANGUAGE sql STABLE STRICT AS $$
    SELECT ref FROM session_refs WHERE (source_id, session_id) = ($1, $2);
$$;

CREATE FUNCTION reserve_session_ref(owner_id uuid, native_id text) RETURNS void LANGUAGE plpgsql STRICT AS $$
DECLARE
    active bigint;
BEGIN
    -- An empty parent is the historical metadata repair marker.
    IF native_id = '' OR session_ref(owner_id, native_id) IS NOT NULL THEN
        RETURN;
    END IF;
    -- Order first claims across the whole transaction. Sorting one row's
    -- claims cannot prevent deadlocks across a capture and its lineage update.
    SELECT epoch INTO STRICT active FROM archive_revision_state WHERE singleton FOR NO KEY UPDATE;
    -- Only snapshot writers pin an epoch. Delivery, metadata repair and
    -- artifact writes use the archive's active epoch directly.
    IF current_setting('spool.archive_writer', true) = '1' AND active <> configured_revision_epoch() THEN
        RAISE EXCEPTION 'session ref allocator epoch does not match the archive';
    END IF;

    INSERT INTO session_refs (source_id, session_id, ref)
    VALUES (owner_id, native_id, active::text || '/' || nextval('session_ref_number'))
    ON CONFLICT (source_id, session_id) DO NOTHING;
END;
$$;

CREATE FUNCTION reserve_session_lineage_refs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    -- OLD is null on insert. A first snapshot inserts its identity and
    -- updates its lineage separately; later snapshots normally change neither.
    IF (NEW.source_id, NEW.session_id) IS DISTINCT FROM (OLD.source_id, OLD.session_id) THEN
        PERFORM reserve_session_ref(NEW.source_id, NEW.session_id);
    END IF;
    IF (NEW.source_id, NEW.parent_id) IS DISTINCT FROM (OLD.source_id, OLD.parent_id) THEN
        PERFORM reserve_session_ref(NEW.source_id, NEW.parent_id);
    END IF;
    IF (NEW.source_id, NEW.fork_id) IS DISTINCT FROM (OLD.source_id, OLD.fork_id) THEN
        PERFORM reserve_session_ref(NEW.source_id, NEW.fork_id);
    END IF;
    RETURN NULL;
END;
$$;

CREATE FUNCTION reserve_delivery_refs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.kind = 'start' THEN
        PERFORM reserve_session_ref(NEW.source_id, NEW.session_id);
    END IF;
    PERFORM reserve_session_ref(NEW.sender_source_id, NEW.sender_session_id);
    RETURN NULL;
END;
$$;

CREATE FUNCTION reserve_artifact_session_ref() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM reserve_session_ref(NEW.source_id, NEW.session_id);
    RETURN NULL;
END;
$$;

-- Install in purge order. The backfill sees earlier commits and triggers
-- cover subsequent writes, including those from an older server. Defer all
-- claims so the allocator lock never spans message ingestion or parsing.
CREATE CONSTRAINT TRIGGER deliveries_reserve_refs AFTER INSERT ON deliveries
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.kind = 'start' OR NEW.sender_session_id IS NOT NULL)
    EXECUTE FUNCTION reserve_delivery_refs();
CREATE CONSTRAINT TRIGGER sessions_reserve_refs
    AFTER INSERT OR UPDATE OF source_id, session_id, parent_id, fork_id ON sessions
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION reserve_session_lineage_refs();
CREATE CONSTRAINT TRIGGER artifacts_reserve_session_ref AFTER INSERT ON artifacts
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.session_id IS NOT NULL) EXECUTE FUNCTION reserve_artifact_session_ref();

-- Use the deployment epoch even on the first upgrade of a restored backup.
-- Include tombstones and uncaptured identities, deduplicating before nextval.
WITH addresses AS (
    SELECT s.source_id, a.session_id FROM sessions s
    CROSS JOIN LATERAL (VALUES (s.session_id), (s.parent_id), (s.fork_id)) AS a(session_id)
    UNION
    SELECT sender_source_id, sender_session_id FROM deliveries WHERE sender_session_id IS NOT NULL
    UNION
    SELECT source_id, session_id FROM deliveries WHERE kind = 'start'
    UNION
    SELECT source_id, session_id FROM artifacts WHERE session_id IS NOT NULL
    UNION
    SELECT source_id, session_id FROM expired_artifacts WHERE session_id IS NOT NULL
)
INSERT INTO session_refs (source_id, session_id, ref)
SELECT source_id, session_id, current_setting('spool.revision_epoch') || '/' || nextval('session_ref_number')
FROM addresses WHERE session_id <> ''
ORDER BY source_id, session_id COLLATE "C";

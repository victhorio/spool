ALTER TABLE messages ADD COLUMN rendering_digest bytea,
    ADD CONSTRAINT message_rendering_digest CHECK (octet_length(rendering_digest) = 32) NOT VALID;

-- An older binary can still run after its migration list is updated. Reject
-- its snapshot transaction before it can commit stale digests or metadata.
CREATE FUNCTION require_archive_writer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF current_setting('spool.archive_writer', true) IS DISTINCT FROM '1' THEN
        RAISE EXCEPTION 'writer does not maintain the archive snapshot contract';
    END IF;
    PERFORM archive_revision_epoch();
    RETURN NEW;
END;
$$;

CREATE TRIGGER sessions_archive_writer BEFORE INSERT OR UPDATE OF revision ON sessions
    FOR EACH ROW EXECUTE FUNCTION require_archive_writer();

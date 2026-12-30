-- This model is for disposable archives. Conversion of existing content is a
-- separate operation; do not discard any legacy live or expired artifact.
LOCK TABLE artifacts, expired_artifacts IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM artifacts) OR EXISTS (SELECT 1 FROM expired_artifacts) THEN
        RAISE EXCEPTION 'artifact pages require an archive without legacy artifacts';
    END IF;
END;
$$;

DROP TABLE artifact_previews, artifact_owner, artifact_image_references,
    artifact_reference_backfill, expired_artifacts, artifacts;

CREATE TABLE artifacts (
    id text PRIMARY KEY CHECK (id COLLATE "C" ~ '^art_[abcdefghijkmnpqrstuvwxyz23456789]{12}$'),
    source_id uuid NOT NULL REFERENCES sources (id),
    session_id text,
    title text NOT NULL CHECK (octet_length(title) BETWEEN 1 AND 256),
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    published_at timestamptz,
    expired_at timestamptz
);

-- Empty artifacts are live until they expire.
CREATE VIEW live_artifacts AS
    SELECT id, source_id, session_id, title, created_at, updated_at, published_at
    FROM artifacts WHERE expired_at IS NULL;

CREATE INDEX artifacts_recent ON artifacts (updated_at DESC, id DESC)
    WHERE expired_at IS NULL AND published_at IS NOT NULL;
CREATE INDEX artifacts_retention ON artifacts (published_at, id)
    WHERE expired_at IS NULL AND published_at IS NOT NULL;
-- Quota also counts files on unpublished artifacts.
CREATE INDEX artifacts_live_source ON artifacts (source_id, id) WHERE expired_at IS NULL;
CREATE INDEX artifacts_session ON artifacts (source_id, session_id);

CREATE CONSTRAINT TRIGGER artifacts_reserve_session_ref AFTER INSERT ON artifacts
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.session_id IS NOT NULL) EXECUTE FUNCTION reserve_artifact_session_ref();

CREATE TABLE artifact_pages (
    id text PRIMARY KEY CHECK (id COLLATE "C" ~ '^page_[abcdefghijkmnpqrstuvwxyz23456789]{12}$'),
    artifact_id text NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    position bigint GENERATED ALWAYS AS IDENTITY CHECK (position > 0),
    title text COLLATE "C" NOT NULL CHECK (octet_length(title) BETWEEN 1 AND 256),
    media_type text NOT NULL CHECK (media_type IN (
        'text/markdown', 'text/html', 'text/plain', 'image/svg+xml',
        'image/png', 'image/jpeg', 'image/gif', 'image/webp')),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    size integer NOT NULL CHECK (size BETWEEN 0 AND 33554432),
    text_content text,
    binary_content bytea,
    share_token uuid UNIQUE,
    UNIQUE (artifact_id, position),
    UNIQUE (artifact_id, title),
    UNIQUE (artifact_id, id),
    CHECK ((text_content IS NULL) <> (binary_content IS NULL)),
    CHECK ((text_content IS NOT NULL) = (media_type IN
        ('text/markdown', 'text/html', 'text/plain', 'image/svg+xml'))),
    CHECK (size = coalesce(octet_length(text_content), octet_length(binary_content)))
);

ALTER TABLE artifact_pages
    ALTER COLUMN binary_content SET STORAGE EXTERNAL,
    ALTER COLUMN text_content SET STORAGE EXTERNAL;

CREATE INDEX artifact_pages_shared ON artifact_pages (artifact_id) WHERE share_token IS NOT NULL;

CREATE TABLE artifact_attachments (
    id text PRIMARY KEY CHECK (id COLLATE "C" ~ '^att_[abcdefghijkmnpqrstuvwxyz23456789]{12}$'),
    artifact_id text NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    name text COLLATE "C" NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 255),
    media_type text NOT NULL CHECK (octet_length(media_type) BETWEEN 1 AND 127),
    size integer NOT NULL CHECK (size BETWEEN 0 AND 33554432),
    content bytea NOT NULL CHECK (octet_length(content) = size),
    UNIQUE (artifact_id, name),
    UNIQUE (artifact_id, id)
);

CREATE TABLE artifact_page_attachment_refs (
    artifact_id text NOT NULL,
    page_id text NOT NULL,
    attachment_id text NOT NULL,
    PRIMARY KEY (page_id, attachment_id),
    FOREIGN KEY (artifact_id, page_id) REFERENCES artifact_pages (artifact_id, id) ON DELETE CASCADE,
    FOREIGN KEY (artifact_id, attachment_id) REFERENCES artifact_attachments (artifact_id, id) ON DELETE CASCADE
);

CREATE INDEX artifact_page_attachment_refs_file ON artifact_page_attachment_refs (artifact_id, attachment_id);

CREATE VIEW artifact_page_attachments AS
    SELECT r.page_id, r.artifact_id, r.attachment_id, a.name, a.media_type, a.size
    FROM artifact_page_attachment_refs r JOIN artifact_attachments a ON a.id=r.attachment_id;

CREATE TABLE artifact_owner (
    artifact_id text PRIMARY KEY REFERENCES artifacts (id) ON DELETE CASCADE,
    favorite boolean NOT NULL DEFAULT false,
    last_opened_at timestamptz
);

CREATE TABLE artifact_previews (
    token_hash bytea PRIMARY KEY,
    page_id text NOT NULL REFERENCES artifact_pages (id) ON DELETE CASCADE,
    revision bigint NOT NULL,
    expires_at timestamptz NOT NULL
);

CREATE INDEX artifact_previews_expiry ON artifact_previews (expires_at);
CREATE INDEX artifact_previews_page ON artifact_previews (page_id);

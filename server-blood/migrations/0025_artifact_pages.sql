LOCK TABLE artifacts, expired_artifacts, artifact_owner, artifact_previews,
    artifact_image_references, artifact_reference_backfill IN ACCESS EXCLUSIVE MODE;
SET LOCAL row_security = off;

DO $$
DECLARE
    legacy_tables regclass[] := ARRAY['artifacts', 'expired_artifacts', 'artifact_owner',
        'artifact_previews', 'artifact_image_references', 'artifact_reference_backfill']::regclass[];
    image_pattern text;
BEGIN
    IF EXISTS (SELECT 1 FROM artifacts) OR EXISTS (SELECT 1 FROM expired_artifacts) THEN
        IF current_setting('spool.offline_artifact_pages', true) IS DISTINCT FROM 'true' THEN
            RAISE EXCEPTION 'legacy artifacts require migrate --offline-artifact-pages';
        END IF;

        -- Old grants do not transfer, and default grants can expose new tables and views.
        IF EXISTS (
            SELECT 1 FROM pg_class WHERE oid=ANY(legacy_tables)
                AND (relowner<>current_user::regrole OR EXISTS (
                    SELECT 1 FROM aclexplode(relacl) acl WHERE acl.grantee<>relowner
                ))
        ) OR EXISTS (
            SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
            CROSS JOIN LATERAL aclexplode(a.attacl) acl
            WHERE a.attrelid=ANY(legacy_tables) AND acl.grantee<>c.relowner
        ) OR EXISTS (
            SELECT 1 FROM pg_default_acl defaults
            CROSS JOIN LATERAL aclexplode(defaults.defaclacl) acl
            WHERE defaults.defaclrole=current_user::regrole AND defaults.defaclobjtype='r'
                AND defaults.defaclnamespace IN (0, 'public'::regnamespace)
                AND acl.grantee<>defaults.defaclrole
        ) THEN
            RAISE EXCEPTION 'legacy artifact tables require a reviewed database grant transition' USING ERRCODE = 'P2502';
        END IF;
    END IF;

    -- Legacy IDs contain only ASCII letters, digits and the fixed prefix.
    -- Match a live ID directly so a preceding stray `art_` cannot consume it.
    SELECT 'art_(' || string_agg(substr(id,5), '|') || ')' INTO image_pattern
    FROM artifacts WHERE media_type LIKE 'image/%';
    IF image_pattern IS NOT NULL THEN
        -- The old index includes both embedded references and mentions. Pending
        -- backfill means that absence from this index is not evidence.
        IF EXISTS (SELECT 1 FROM artifact_reference_backfill)
            OR EXISTS (
                SELECT 1 FROM artifact_image_references r
                JOIN artifacts image ON image.id=r.image_id AND image.media_type LIKE 'image/%'
            )
            OR EXISTS (
                SELECT 1 FROM artifacts
                WHERE strpos(text_content COLLATE "C", 'art_')>0
                    AND text_content COLLATE "C" ~ image_pattern
            ) THEN
            RAISE EXCEPTION 'legacy live image references require a separate conversion' USING ERRCODE = 'P2501';
        END IF;
    END IF;
END;
$$;

-- A legacy preview token must not authorize a different rendering after cutover.
DROP TABLE artifact_previews, artifact_image_references, artifact_reference_backfill;

-- Renaming retains the original rows without a staging copy of their payloads.
ALTER TABLE artifacts RENAME TO legacy_artifacts;
ALTER TABLE artifact_owner RENAME TO legacy_artifact_owner;

CREATE TABLE artifacts (
    id text CONSTRAINT artifacts_identity_pkey PRIMARY KEY CHECK (id COLLATE "C" ~ '^art_[abcdefghijkmnpqrstuvwxyz23456789]{12}$'),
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

CREATE INDEX artifacts_published_recent ON artifacts (updated_at DESC, id DESC)
    WHERE expired_at IS NULL AND published_at IS NOT NULL;
CREATE INDEX artifacts_published_retention ON artifacts (published_at, id)
    WHERE expired_at IS NULL AND published_at IS NOT NULL;
-- Quota also counts files on unpublished artifacts.
CREATE INDEX artifacts_live_source ON artifacts (source_id, id) WHERE expired_at IS NULL;
CREATE INDEX artifacts_by_session ON artifacts (source_id, session_id);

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
    artifact_id text CONSTRAINT artifact_owner_identity_pkey PRIMARY KEY REFERENCES artifacts (id) ON DELETE CASCADE,
    favorite boolean NOT NULL DEFAULT false,
    last_opened_at timestamptz,
    grace_until timestamptz
);

CREATE TABLE artifact_previews (
    token_hash bytea PRIMARY KEY,
    page_id text NOT NULL REFERENCES artifact_pages (id) ON DELETE CASCADE,
    revision bigint NOT NULL,
    expires_at timestamptz NOT NULL
);

CREATE INDEX artifact_previews_expiry ON artifact_previews (expires_at);
CREATE INDEX artifact_previews_page ON artifact_previews (page_id);

INSERT INTO artifacts (id,source_id,session_id,title,created_at,updated_at,published_at)
SELECT id,source_id,session_id,title,created_at,updated_at,created_at
FROM legacy_artifacts;

INSERT INTO artifacts (id,source_id,session_id,title,created_at,updated_at,expired_at)
SELECT id,source_id,session_id,title,created_at,updated_at,expired_at
FROM expired_artifacts;

INSERT INTO artifact_pages (id,artifact_id,title,media_type,revision,size,text_content,binary_content,share_token)
SELECT 'page_' || substr(id,5),id,title,media_type,revision,size,text_content,binary_content,share_token
FROM legacy_artifacts;

INSERT INTO artifact_owner (artifact_id,favorite,last_opened_at,grace_until)
SELECT artifact_id,favorite,last_opened_at,grace_until FROM legacy_artifact_owner;

DROP TABLE legacy_artifact_owner, expired_artifacts, legacy_artifacts;

-- Migration 18 already registered the legacy sessions. Reserve refs only on
-- inserts after the copy so it cannot change the existing registry.
CREATE CONSTRAINT TRIGGER artifacts_reserve_session_ref AFTER INSERT ON artifacts
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.session_id IS NOT NULL) EXECUTE FUNCTION reserve_artifact_session_ref();

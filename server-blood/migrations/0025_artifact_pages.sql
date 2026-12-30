LOCK TABLE artifacts, expired_artifacts, artifact_owner, artifact_previews, artifact_share_key,
    artifact_image_references, artifact_reference_backfill IN ACCESS EXCLUSIVE MODE;
SET LOCAL row_security = off;

CREATE TEMP TABLE artifact_cutover_documents (
    document_id text PRIMARY KEY,
    source_id uuid NOT NULL,
    old_revision bigint NOT NULL,
    old_media_type text NOT NULL,
    old_share_token uuid,
    old_sha256 text NOT NULL,
    new_text text
) ON COMMIT DROP;

CREATE TEMP TABLE artifact_cutover_bindings (
    document_id text REFERENCES artifact_cutover_documents (document_id),
    image_id text,
    name text NOT NULL,
    PRIMARY KEY (document_id, image_id),
    UNIQUE (document_id, name)
) ON COMMIT DROP;

DO $$
DECLARE
    legacy_tables regclass[] := ARRAY['artifacts', 'expired_artifacts', 'artifact_owner',
        'artifact_previews', 'artifact_share_key', 'artifact_image_references', 'artifact_reference_backfill']::regclass[];
    offline boolean := current_setting('spool.offline_artifact_pages', true) IS NOT DISTINCT FROM 'true';
    approval_sha256 text := coalesce(current_setting('spool.artifact_cutover_sha256', true), '');
    stage_schema regnamespace := to_regnamespace('spool_artifact_cutover');
    stage_table regclass;
    body text;
    manifest_version json;
    documents json;
    images json;
    bindings json;
    references_sha256 text;
    image_pattern text;
BEGIN
    IF stage_schema IS NOT NULL OR EXISTS (SELECT 1 FROM artifacts) OR EXISTS (SELECT 1 FROM expired_artifacts) THEN
        IF NOT offline THEN
            RAISE EXCEPTION 'legacy artifacts require migrate --offline-artifact-pages';
        END IF;

        -- Old grants and row policies do not transfer. Default grants can expose new tables and views.
        IF EXISTS (
            SELECT 1 FROM pg_class WHERE oid=ANY(legacy_tables)
                AND (relowner<>current_user::regrole OR relrowsecurity OR EXISTS (
                    SELECT 1 FROM aclexplode(relacl) acl WHERE acl.grantee<>relowner
                ))
        ) OR EXISTS (
            SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
            CROSS JOIN LATERAL aclexplode(a.attacl) acl
            WHERE a.attrelid=ANY(legacy_tables) AND acl.grantee<>c.relowner
        ) OR EXISTS (
            SELECT 1 FROM pg_default_acl defaults
            CROSS JOIN LATERAL aclexplode(defaults.defaclacl) acl
            WHERE defaults.defaclrole=current_user::regrole AND defaults.defaclobjtype IN ('r','S')
                AND defaults.defaclnamespace IN (0, 'public'::regnamespace)
                AND acl.grantee<>defaults.defaclrole
        ) OR EXISTS (
            SELECT 1 FROM pg_policy WHERE polrelid=ANY(legacy_tables)
        ) THEN
            RAISE EXCEPTION 'legacy artifact tables require a reviewed database grant transition' USING ERRCODE = 'P2502';
        END IF;
    END IF;

    IF stage_schema IS NULL THEN
        -- Match a live ID directly so a preceding stray `art_` cannot consume it.
        SELECT 'art_(' || string_agg(substr(id,5), '|') || ')' INTO image_pattern
        FROM artifacts WHERE media_type LIKE 'image/%';
        IF approval_sha256 <> '' OR (
            image_pattern IS NOT NULL AND (
                EXISTS (SELECT 1 FROM artifact_reference_backfill)
                OR EXISTS (
                    SELECT 1 FROM artifact_image_references r
                    JOIN artifacts image ON image.id=r.image_id AND image.media_type LIKE 'image/%'
                )
                OR EXISTS (
                    SELECT 1 FROM artifacts
                    WHERE strpos(text_content COLLATE "C", 'art_')>0
                        AND text_content COLLATE "C" ~ image_pattern
                )
            )
        ) THEN
            RAISE EXCEPTION 'legacy live image references require an approved manifest' USING ERRCODE = 'P2501';
        END IF;
        RETURN;
    END IF;

    stage_table := to_regclass('spool_artifact_cutover.manifest');
    IF stage_table IS NULL OR NOT EXISTS (
        SELECT 1 FROM pg_class
        WHERE oid=stage_table AND relkind='r' AND relpersistence='p'
    ) THEN
        RAISE EXCEPTION 'missing cutover manifest table' USING ERRCODE = 'P2501';
    END IF;
    LOCK TABLE ONLY spool_artifact_cutover.manifest IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (
        SELECT 1 FROM pg_namespace n WHERE n.oid=stage_schema
            AND (n.nspowner<>current_user::regrole OR EXISTS (
                SELECT 1 FROM aclexplode(n.nspacl) acl WHERE acl.grantee<>n.nspowner
            ))
    ) OR EXISTS (
        SELECT 1 FROM pg_class c WHERE c.oid=stage_table
            AND (c.relowner<>current_user::regrole OR EXISTS (
                SELECT 1 FROM aclexplode(c.relacl) acl WHERE acl.grantee<>c.relowner
            ))
    ) OR EXISTS (
        SELECT 1 FROM pg_attribute a
        CROSS JOIN LATERAL aclexplode(a.attacl) acl
        WHERE a.attrelid=stage_table AND acl.grantee<>current_user::regrole
    ) OR EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolcanlogin AND NOT rolsuper AND oid<>current_user::regrole
            AND (pg_has_role(oid,'pg_read_all_data','MEMBER') OR pg_has_role(oid,'pg_write_all_data','MEMBER'))
    ) THEN
        RAISE EXCEPTION 'cutover manifest requires owner-only grants' USING ERRCODE = 'P2502';
    END IF;

    BEGIN
        SELECT s.body INTO STRICT body FROM ONLY spool_artifact_cutover.manifest s;
    EXCEPTION WHEN no_data_found OR too_many_rows THEN
        RAISE EXCEPTION 'expected one cutover manifest' USING ERRCODE = 'P2501';
    END;
    IF approval_sha256 IS DISTINCT FROM encode(sha256(convert_to(body,'UTF8')),'hex') THEN
        RAISE EXCEPTION 'cutover manifest does not match approval digest' USING ERRCODE = 'P2501';
    END IF;
    IF current_setting('server_encoding') <> 'UTF8' OR NOT (body IS JSON OBJECT WITH UNIQUE KEYS) THEN
        RAISE EXCEPTION 'expected a UTF-8 cutover manifest with unique keys' USING ERRCODE = 'P2503';
    END IF;
    SELECT * INTO manifest_version, documents, images, bindings, references_sha256
    FROM json_to_record(body::json) AS manifest(
        version json, documents json, images json, bindings json, references_sha256 text
    );
    IF manifest_version::text IS DISTINCT FROM '1'
        OR json_typeof(documents) IS DISTINCT FROM 'array'
        OR json_typeof(images) IS DISTINCT FROM 'array'
        OR json_typeof(bindings) IS DISTINCT FROM 'array'
        OR EXISTS (SELECT 1 FROM artifact_reference_backfill)
    THEN
        RAISE EXCEPTION 'unsupported cutover manifest or pending reference backfill' USING ERRCODE = 'P2503';
    END IF;

    IF references_sha256 IS DISTINCT FROM (
        SELECT encode(sha256(convert_to(coalesce(string_agg(
            json_build_array(document_id,image_id,embedded)::text,E'\n'
            ORDER BY document_id COLLATE "C",image_id COLLATE "C"
        ),''),'UTF8')),'hex')
        FROM artifact_image_references
    ) THEN
        RAISE EXCEPTION 'cutover reference index snapshot mismatch' USING ERRCODE = 'P2503';
    END IF;

    INSERT INTO artifact_cutover_documents
    SELECT * FROM json_to_recordset(documents) AS doc(
        document_id text, source_id uuid, old_revision bigint, old_media_type text,
        old_share_token uuid, old_sha256 text, new_text text
    );

    -- Match the complete reviewed text and image sets, including rows with no edits.
    IF EXISTS (
        SELECT 1 FROM artifact_cutover_documents doc
        FULL JOIN (SELECT * FROM artifacts WHERE text_content IS NOT NULL) a ON a.id=doc.document_id
        WHERE a.id IS NULL OR doc.document_id IS NULL
            OR (a.source_id,a.revision,a.media_type,a.share_token) IS DISTINCT FROM
               (doc.source_id,doc.old_revision,doc.old_media_type,doc.old_share_token)
            OR encode(sha256(convert_to(a.text_content,'UTF8')),'hex') IS DISTINCT FROM doc.old_sha256
            OR a.size <> octet_length(a.text_content)
            OR (doc.new_text IS NOT NULL AND (
                convert_to(doc.new_text,'UTF8') = convert_to(a.text_content,'UTF8')
                OR octet_length(doc.new_text) > 33554432
                OR NOT (a.media_type='text/html' OR (a.media_type='text/markdown' AND a.share_token IS NULL))
            ))
    ) THEN
        RAISE EXCEPTION 'cutover document snapshot or rewrite mismatch' USING ERRCODE = 'P2503';
    END IF;

    INSERT INTO artifact_cutover_bindings (document_id,image_id,name)
    SELECT b.document_id,b.image_id,b.name
    FROM json_to_recordset(bindings) AS b(document_id text,image_id text,name text);

    IF json_array_length(images) <> (SELECT count(*) FROM artifacts WHERE media_type LIKE 'image/%')
        OR EXISTS (
            SELECT 1
            FROM json_to_recordset(images) AS image(
                image_id text, source_id uuid, old_revision bigint, old_media_type text,
                old_share_token uuid, size integer, old_sha256 text
            )
            FULL JOIN (SELECT * FROM artifacts WHERE media_type LIKE 'image/%') a ON a.id=image.image_id
            WHERE a.id IS NULL OR image.image_id IS NULL
                OR (a.source_id,a.revision,a.media_type,a.share_token,a.size) IS DISTINCT FROM
                   (image.source_id,image.old_revision,image.old_media_type,image.old_share_token,image.size)
                OR CASE WHEN image.old_sha256 IS NOT NULL OR EXISTS (
                    SELECT 1 FROM artifact_cutover_bindings b WHERE b.image_id=a.id
                ) THEN encode(sha256(a.binary_content),'hex') IS DISTINCT FROM image.old_sha256
                    OR image.old_sha256 IS NULL OR a.size IS DISTINCT FROM octet_length(a.binary_content)
                ELSE false END
        )
        OR EXISTS (
            SELECT 1 FROM artifact_cutover_bindings b
            JOIN artifact_cutover_documents doc ON doc.document_id=b.document_id
            LEFT JOIN artifacts image ON image.id=b.image_id
            WHERE doc.new_text IS NULL OR b.name IS DISTINCT FROM b.image_id || CASE image.media_type
                 WHEN 'image/png' THEN '.png' WHEN 'image/webp' THEN '.webp'
             END
        )
        OR EXISTS (
            SELECT 1 FROM artifact_cutover_documents doc WHERE doc.new_text IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM artifact_cutover_bindings b WHERE b.document_id=doc.document_id
            )
        )
    THEN
        RAISE EXCEPTION 'cutover image snapshot or attachment binding mismatch' USING ERRCODE = 'P2503';
    END IF;

    DROP TABLE spool_artifact_cutover.manifest;
    DROP SCHEMA spool_artifact_cutover;
END;
$$;

-- Retire legacy preview grants and the signing key for legacy public image URLs.
DROP TABLE artifact_previews, artifact_share_key, artifact_reference_backfill;

DO $$
BEGIN
    IF EXISTS (
        SELECT source_id FROM (
            SELECT a.source_id,coalesce(octet_length(doc.new_text),a.size) AS size
            FROM artifacts a LEFT JOIN artifact_cutover_documents doc ON doc.document_id=a.id
            UNION ALL
            SELECT doc.source_id,image.size FROM artifact_cutover_bindings b
            JOIN artifacts doc ON doc.id=b.document_id
            JOIN artifacts image ON image.id=b.image_id
        ) usage
        GROUP BY source_id HAVING sum(size) > 1073741824
    ) THEN
        RAISE EXCEPTION 'legacy cutover exceeds per-source artifact quota' USING ERRCODE = 'P2504';
    END IF;
END;
$$;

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
SELECT 'page_' || substr(a.id,5),a.id,a.title,a.media_type,a.revision,
    coalesce(octet_length(doc.new_text),a.size),coalesce(doc.new_text,a.text_content),a.binary_content,a.share_token
FROM legacy_artifacts a LEFT JOIN artifact_cutover_documents doc ON doc.document_id=a.id;

-- Take 12 independent base32 characters from UUID random bits, excluding
-- the UUID version and variant. Each copy has the normal attachment ID shape.
WITH copied AS (
    INSERT INTO artifact_attachments (id,artifact_id,name,media_type,size,content)
    SELECT 'att_' || translate(
        substr(encode(uuid_send(gen_random_uuid()),'base64'),1,8) ||
        substr(encode(uuid_send(gen_random_uuid()),'base64'),1,4),
        'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/',
        repeat('abcdefghijkmnpqrstuvwxyz23456789',2)
    ), b.document_id,b.name,image.media_type,image.size,image.binary_content
    FROM artifact_cutover_bindings b JOIN legacy_artifacts image ON image.id=b.image_id
    RETURNING id,artifact_id
)
INSERT INTO artifact_page_attachment_refs (artifact_id,page_id,attachment_id)
SELECT artifact_id,'page_' || substr(artifact_id,5),id FROM copied;

INSERT INTO artifact_owner (artifact_id,favorite,last_opened_at,grace_until)
SELECT artifact_id,favorite,last_opened_at,grace_until FROM legacy_artifact_owner;

-- Carry legacy reference protection into grace without fabricating visits or
-- favorites. Include literal mentions, transitive SVG references and cycles.
-- Give the first sweeps time to expire already-due documents before their images.
WITH RECURSIVE edges AS (
    SELECT r.document_id,r.image_id FROM artifact_image_references r
    JOIN legacy_artifacts image ON image.id=r.image_id AND image.media_type LIKE 'image/%'
), dependencies AS (
    SELECT document_id,image_id FROM edges
    UNION
    SELECT d.document_id,e.image_id FROM dependencies d JOIN edges e ON e.document_id=d.image_id
)
INSERT INTO artifact_owner (artifact_id,grace_until)
SELECT d.image_id,greatest(now()+interval '48 hours',max(CASE
    WHEN a.share_token IS NOT NULL OR owner.favorite OR cycle.image_id IS NOT NULL
    THEN 'infinity'::timestamptz
    ELSE greatest(a.created_at+interval '48 hours',owner.grace_until,owner.last_opened_at+interval '1440 hours')
END))
FROM dependencies d
JOIN legacy_artifacts a ON a.id=d.document_id
LEFT JOIN legacy_artifact_owner owner ON owner.artifact_id=d.document_id
LEFT JOIN dependencies cycle ON cycle.document_id=d.document_id AND cycle.image_id=d.document_id
GROUP BY d.image_id
ON CONFLICT (artifact_id) DO UPDATE SET grace_until=greatest(artifact_owner.grace_until,excluded.grace_until);

DROP TABLE artifact_image_references, legacy_artifact_owner, expired_artifacts, legacy_artifacts;

-- Migration 18 already registered the legacy sessions. Reserve refs only on
-- inserts after the copy so it cannot change the existing registry.
CREATE CONSTRAINT TRIGGER artifacts_reserve_session_ref AFTER INSERT ON artifacts
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.session_id IS NOT NULL) EXECUTE FUNCTION reserve_artifact_session_ref();

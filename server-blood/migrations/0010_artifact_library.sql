CREATE TABLE artifact_owner (
    artifact_id text PRIMARY KEY REFERENCES artifacts (id) ON DELETE CASCADE,
    favorite boolean NOT NULL DEFAULT false,
    last_opened_at timestamptz,
    grace_until timestamptz
);

-- Keep existing artifacts for 60 days from rollout without recording a visit.
INSERT INTO artifact_owner (artifact_id, grace_until)
SELECT id, now() + interval '1440 hours' FROM artifacts;

CREATE INDEX artifacts_retention ON artifacts (created_at, id) WHERE share_token IS NULL;

CREATE TABLE expired_artifacts (
    id text PRIMARY KEY,
    title text NOT NULL,
    media_type text NOT NULL,
    revision bigint NOT NULL,
    size integer NOT NULL,
    source_id uuid NOT NULL REFERENCES sources (id),
    session_id text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    expired_at timestamptz NOT NULL
);

CREATE INDEX expired_artifacts_session ON expired_artifacts (source_id, session_id);

CREATE TABLE artifact_image_references (
    document_id text NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    -- An explicit purge may break a reference, but it doesn't edit its document.
    image_id text NOT NULL,
    embedded boolean NOT NULL,
    PRIMARY KEY (document_id, image_id)
);

CREATE INDEX artifact_image_references_image ON artifact_image_references (image_id);

CREATE TABLE artifact_reference_backfill (
    document_id text PRIMARY KEY REFERENCES artifacts (id) ON DELETE CASCADE
);

INSERT INTO artifact_reference_backfill
SELECT id FROM artifacts WHERE media_type IN ('text/html', 'text/markdown', 'image/svg+xml');

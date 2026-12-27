CREATE TABLE artifact_previews (
    token_hash bytea PRIMARY KEY,
    artifact_id text NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    revision bigint NOT NULL,
    expires_at timestamptz NOT NULL
);

CREATE INDEX artifact_previews_expiry ON artifact_previews (expires_at);
CREATE INDEX artifact_previews_artifact ON artifact_previews (artifact_id);

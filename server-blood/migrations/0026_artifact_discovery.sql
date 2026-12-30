-- Normalize case before indexing so the index and LIKE agree in any database locale.
CREATE INDEX artifacts_title_search ON artifacts
    USING gin (lower(title COLLATE pg_c_utf8) gin_trgm_ops)
    WHERE expired_at IS NULL AND published_at IS NOT NULL;
CREATE INDEX artifact_pages_search ON artifact_pages
    USING gin (lower((title || ' ' || coalesce(text_content,'')) COLLATE pg_c_utf8) gin_trgm_ops);
CREATE INDEX artifact_attachments_name_search ON artifact_attachments
    USING gin (lower(name COLLATE pg_c_utf8) gin_trgm_ops);
CREATE INDEX artifact_owner_favorites ON artifact_owner (artifact_id) WHERE favorite;

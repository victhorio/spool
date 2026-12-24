-- Fence pre-lineage writers. Every old snapshot (including a metadata-only
-- update) reads info_hash under the session lock. It must fail atomically
-- instead of committing new content with stale lineage or outline markers.
ALTER TABLE sessions RENAME COLUMN info_hash TO info_sha256;

-- Only pre-migration rows need their session IDs read by the Rust backfill.
ALTER TABLE sessions ADD COLUMN parent_id text DEFAULT '';
ALTER TABLE sessions ALTER COLUMN parent_id DROP DEFAULT;
UPDATE sessions SET parent_id = NULL WHERE deleted_at IS NOT NULL;
CREATE INDEX sessions_children ON sessions (parent_id, source_id)
    WHERE parent_id IS NOT NULL AND deleted_at IS NULL;

-- A small, optional description of the parts interleaved with conversation_text.
ALTER TABLE messages ADD COLUMN outline jsonb;

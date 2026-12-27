ALTER TABLE artifacts ADD COLUMN share_token uuid;
CREATE UNIQUE INDEX artifacts_share_token ON artifacts (share_token) WHERE share_token IS NOT NULL;

ALTER TABLE sessions
    DROP CONSTRAINT sessions_format_check,
    ADD CONSTRAINT sessions_format_check CHECK (format IN ('opencode.v2', 'antigravity.v1'));

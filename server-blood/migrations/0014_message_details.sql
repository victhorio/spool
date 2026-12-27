-- New servers read either layout. Only new or re-submitted projections
-- can be packed. Unprojected exports stay as JSON.
ALTER TABLE messages
    ALTER COLUMN payload DROP NOT NULL,
    ADD COLUMN detail bytea,
    ADD CONSTRAINT message_detail_layout CHECK (
        (detail IS NULL AND payload IS NOT NULL) OR
        (detail IS NOT NULL AND payload IS NULL AND retrieval_text IS NULL
            AND retrieval_role IS NOT NULL AND conversation_text IS NOT NULL
            AND tool_text IS NOT NULL AND conversation_spans IS NOT NULL AND tool_spans IS NOT NULL)
    ) NOT VALID;
ALTER TABLE messages ALTER COLUMN detail SET STORAGE EXTERNAL;

CREATE TABLE machine_presence (
    source_id uuid PRIMARY KEY REFERENCES sources(id),
    polled_at timestamptz NOT NULL DEFAULT now(),
    protocol smallint NOT NULL CHECK (protocol IN (1, 2)),
    running text[] NOT NULL DEFAULT '{}',
    starts_enabled boolean NOT NULL DEFAULT false CHECK (NOT starts_enabled OR protocol = 2)
);

INSERT INTO machine_presence (source_id, polled_at, protocol, running)
    SELECT id, polled_at, 1, running FROM sources WHERE polled_at IS NOT NULL;

ALTER TABLE sources DROP COLUMN polled_at, DROP COLUMN running;

ALTER TABLE deliveries
    ALTER COLUMN text DROP NOT NULL,
    ADD COLUMN kind text NOT NULL DEFAULT 'message',
    ADD COLUMN directory text CHECK (octet_length(directory) BETWEEN 1 AND 4096),
    ADD COLUMN fingerprint bytea,
    ADD COLUMN offered_protocol smallint CHECK (offered_protocol IN (1, 2)),
    ADD COLUMN offered_at timestamptz,
    ADD COLUMN outcome text CHECK (outcome IN ('accepted', 'failed', 'uncertain', 'legacy_acknowledged', 'cancelled', 'expired')),
    ADD COLUMN failure text,
    ADD CONSTRAINT delivery_kind CHECK (
        kind = 'message' OR
        (kind = 'start' AND sender_session_id IS NOT NULL AND offered_protocol IS DISTINCT FROM 1)
    ),
    ADD CONSTRAINT delivery_payload CHECK (
        (text IS NOT NULL) = (outcome IS NULL)
        AND (directory IS NULL OR (kind = 'start' AND outcome IS NULL))
    );

-- A pre-migration message may already be in a legacy plugin's hands.
UPDATE deliveries SET offered_protocol = 1;

DROP INDEX deliveries_pending;
CREATE INDEX deliveries_pending ON deliveries (source_id, offered_at NULLS FIRST, created_at, id) WHERE outcome IS NULL;
CREATE INDEX deliveries_pending_destination ON deliveries (source_id, session_id) WHERE outcome IS NULL;
CREATE INDEX deliveries_pending_sender ON deliveries (sender_source_id, sender_session_id) WHERE outcome IS NULL;
CREATE INDEX deliveries_pending_expiration ON deliveries (created_at) WHERE outcome IS NULL;
CREATE INDEX deliveries_retention ON deliveries (created_at);
CREATE UNIQUE INDEX deliveries_started ON deliveries (session_id, source_id) WHERE kind = 'start' AND outcome = 'accepted';

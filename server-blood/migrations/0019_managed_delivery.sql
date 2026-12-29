-- A daemon boot can take over presence once. A late poll from a retired boot
-- cannot replace its successor.
CREATE TABLE delivery_instances (
    source_id uuid NOT NULL REFERENCES sources(id),
    instance uuid NOT NULL,
    PRIMARY KEY (source_id, instance)
);

ALTER TABLE machine_presence
    ADD COLUMN instance uuid,
    ADD COLUMN managed text[] NOT NULL DEFAULT '{}',
    ADD FOREIGN KEY (source_id, instance) REFERENCES delivery_instances(source_id, instance),
    ADD CHECK (cardinality(managed) <= 100 AND running <@ CASE WHEN instance IS NULL THEN running ELSE managed END),
    ADD CHECK (instance IS NULL OR (protocol = 2 AND NOT model_selection));

ALTER TABLE deliveries
    ADD COLUMN offered_instance uuid,
    ADD COLUMN verified_sender boolean NOT NULL DEFAULT false;

CREATE INDEX deliveries_verified_sender ON deliveries (sender_session_id, sender_source_id, created_at)
    WHERE verified_sender;

CREATE INDEX deliveries_pending_start ON deliveries (session_id, source_id)
    WHERE kind = 'start' AND outcome IS NULL AND offered_protocol = 2;

-- Creation history outlives both the process lease and the delivery receipt.
CREATE TABLE managed_sessions (
    source_id uuid NOT NULL,
    session_id text NOT NULL CHECK (session_id = (session_id::uuid)::text),
    start_id uuid NOT NULL UNIQUE,
    instance uuid NOT NULL,
    PRIMARY KEY (source_id, session_id),
    FOREIGN KEY (source_id, instance) REFERENCES delivery_instances(source_id, instance)
);

CREATE INDEX managed_sessions_native ON managed_sessions (session_id, source_id);

CREATE FUNCTION delivery_session_status(owner_id uuid, native_id text, format text, revoked boolean)
RETURNS text LANGUAGE sql STABLE AS $$
    SELECT coalesce((
      SELECT CASE WHEN native_id=ANY(p.running) THEN 'running' ELSE 'idle' END
      FROM machine_presence p
      WHERE p.source_id=owner_id AND NOT revoked AND p.polled_at>now()-interval '60 seconds'
        AND ((format='opencode.v2' AND p.instance IS NULL) OR
             (format='antigravity.v1' AND native_id=ANY(p.managed)))
    ), CASE WHEN format='antigravity.v1' AND NOT EXISTS (
      SELECT FROM managed_sessions WHERE (source_id,session_id)=(owner_id,native_id)
    ) THEN 'unmanaged' ELSE 'offline' END);
$$;

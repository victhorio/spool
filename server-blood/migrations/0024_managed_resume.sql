-- Registration precedes the first prompt. Only an admitted start may wake
-- later. For older sessions whose receipts expired, require a captured turn.
ALTER TABLE managed_sessions ADD COLUMN admitted boolean NOT NULL DEFAULT false;
UPDATE managed_sessions m SET admitted=true
WHERE EXISTS (SELECT FROM deliveries d WHERE d.id=m.start_id AND d.outcome='accepted')
   OR (NOT EXISTS (SELECT FROM deliveries d WHERE d.id=m.start_id)
       AND EXISTS (SELECT FROM sessions s WHERE (s.source_id,s.session_id)=(m.source_id,m.session_id)
                   AND s.format='antigravity.v1' AND s.deleted_at IS NULL));

ALTER TABLE machine_presence ADD COLUMN can_resume boolean NOT NULL DEFAULT false;

CREATE FUNCTION managed_destination(p machine_presence, native_id text)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT native_id=ANY(p.managed) OR (p.can_resume AND EXISTS (
        SELECT FROM managed_sessions m WHERE (m.source_id,m.session_id)=(p.source_id,native_id) AND m.admitted
    ));
$$;

-- A sleeping session can receive a message, but cannot originate one.
DROP FUNCTION delivery_session_status(uuid,text,text,boolean);
CREATE FUNCTION delivery_session_status(owner_id uuid, native_id text, format text, revoked boolean,
                                        destination boolean DEFAULT true)
RETURNS text LANGUAGE sql STABLE AS $$
    SELECT coalesce((
      SELECT CASE WHEN native_id=ANY(p.running) THEN 'running' ELSE 'idle' END
      FROM machine_presence p
      WHERE p.source_id=owner_id AND NOT revoked AND p.polled_at>now()-interval '60 seconds'
        AND ((format='opencode.v2' AND p.instance IS NULL) OR
             (format='antigravity.v1' AND CASE WHEN destination THEN managed_destination(p,native_id)
                                               ELSE native_id=ANY(p.managed) END))
    ), CASE WHEN format='antigravity.v1' AND NOT EXISTS (
      SELECT FROM managed_sessions WHERE (source_id,session_id)=(owner_id,native_id)
    ) THEN 'unmanaged' ELSE 'offline' END);
$$;

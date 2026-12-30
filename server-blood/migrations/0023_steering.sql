-- Give pending messages on live sessions the ordinary delivery window.
-- Preserve the retention period for receipts that waited before handoff.
UPDATE deliveries d
SET outcome='failed', failure='session_offline', text=NULL
WHERE waiting_lease IS NOT NULL AND outcome IS NULL AND NOT EXISTS (
    SELECT FROM machine_presence p WHERE p.source_id=d.source_id
      AND p.delivery_lease=d.waiting_lease AND p.polled_at>now()-interval '60 seconds'
);
UPDATE deliveries SET created_at=receipt_since WHERE receipt_since IS NOT NULL;
-- Retain send order even when the old queue held messages for hours.
WITH waiting AS (
    SELECT id, row_number() OVER (ORDER BY created_at DESC, id DESC) AS position
    FROM deliveries WHERE waiting_lease IS NOT NULL
)
UPDATE deliveries d SET created_at=now()-position*interval '1 microsecond',
    offer_until=now()+interval '10 minutes', waiting_lease=NULL
FROM waiting WHERE d.id=waiting.id;

DROP INDEX deliveries_retention;
ALTER TABLE deliveries DROP COLUMN waiting_lease, DROP COLUMN receipt_since,
    ALTER COLUMN offer_until SET NOT NULL;
ALTER TABLE machine_presence DROP COLUMN delivery_lease;
CREATE INDEX deliveries_retention ON deliveries (created_at);

ALTER TABLE deliveries DROP COLUMN verified_sender;
DROP INDEX deliveries_pending_start;

CREATE INDEX deliveries_sender_address ON deliveries (sender_session_id, sender_source_id, created_at)
    WHERE sender_session_id IS NOT NULL;

-- Preserve the original offer deadline for deliveries already in the archive.
ALTER TABLE deliveries ADD COLUMN offer_until timestamptz;
UPDATE deliveries SET offer_until = created_at + interval '10 minutes';
ALTER TABLE deliveries
    ALTER COLUMN offer_until SET DEFAULT now() + interval '10 minutes',
    ALTER COLUMN offer_until SET NOT NULL;

DROP INDEX deliveries_pending_expiration;
CREATE INDEX deliveries_pending_expiration ON deliveries (offer_until) WHERE outcome IS NULL;

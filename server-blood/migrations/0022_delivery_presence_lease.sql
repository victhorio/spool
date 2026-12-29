ALTER TABLE machine_presence ADD COLUMN delivery_lease uuid;

ALTER TABLE deliveries
    ADD COLUMN waiting_lease uuid,
    ADD COLUMN receipt_since timestamptz,
    ALTER COLUMN offer_until DROP NOT NULL;

-- Older rows already have a deadline and no waiting lease.
ALTER TABLE deliveries ADD CONSTRAINT deliveries_offer_or_wait
    CHECK ((offer_until IS NULL) = (waiting_lease IS NOT NULL)) NOT VALID;

-- A delivery that waited for a live session starts retention at handoff or loss
-- of presence. Other deliveries keep their original creation-based retention.
DROP INDEX deliveries_retention;
CREATE INDEX deliveries_retention ON deliveries ((coalesce(receipt_since, created_at)))
    WHERE waiting_lease IS NULL;

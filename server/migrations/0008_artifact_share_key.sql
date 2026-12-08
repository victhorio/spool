-- Persistent signing key for the image URLs within a shared HTML artifact.
CREATE TABLE artifact_share_key (
    singleton boolean PRIMARY KEY CHECK (singleton),
    secret uuid NOT NULL
);
INSERT INTO artifact_share_key VALUES (true, gen_random_uuid());

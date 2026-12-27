ALTER TABLE machine_presence ADD COLUMN model_selection boolean NOT NULL DEFAULT false;
ALTER TABLE deliveries ADD COLUMN model text CHECK (
    model IS NULL OR (kind = 'start' AND outcome IS NULL AND octet_length(model) BETWEEN 1 AND 512)
);

CREATE SCHEMA IF NOT EXISTS boulder;

CREATE TABLE IF NOT EXISTS boulder.items (
    pk text PRIMARY KEY CHECK (pk = 'routes#v1' OR pk ~ '^day#[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
    document json NOT NULL CHECK (json_typeof(document) = 'object')
);

CREATE TABLE IF NOT EXISTS boulder.migration (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    fenced boolean NOT NULL DEFAULT true,
    baseline_sha256 text CHECK (baseline_sha256 ~ '^[0-9a-f]{64}$'),
    CHECK (fenced OR baseline_sha256 IS NOT NULL)
);

INSERT INTO boulder.migration DEFAULT VALUES ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS boulder.write_journal (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    pk text NOT NULL REFERENCES boulder.items (pk),
    document json NOT NULL CHECK (json_typeof(document) = 'object')
);

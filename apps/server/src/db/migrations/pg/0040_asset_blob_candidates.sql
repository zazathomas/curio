-- A generation fences late writers from a collector that already retired their blob.
CREATE TABLE IF NOT EXISTS asset_blob_candidates (
  sha256 TEXT PRIMARY KEY,
  generation TEXT NOT NULL,
  writers INTEGER NOT NULL DEFAULT 0,
  bytes BIGINT NOT NULL,
  touched_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS asset_blob_candidates_age ON asset_blob_candidates(touched_at, sha256);

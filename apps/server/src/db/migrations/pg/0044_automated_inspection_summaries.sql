-- Sanitized automated inspection summaries for exact published artifact/version/content hashes,
-- keyed per capture viewport/theme/slide so desktop and mobile never overwrite each other.
-- Purely additive, content-free: only enums, bounded numbers, hashes and a strict summary JSON.
-- Postgres 16.
CREATE TABLE IF NOT EXISTS artifact_inspection_summaries (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL,
  viewport_key TEXT NOT NULL,
  job_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  recorded_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  summary_json TEXT NOT NULL,
  PRIMARY KEY (artifact_id, version, content_sha256, viewport_key)
);
CREATE INDEX IF NOT EXISTS idx_artifact_inspection_summaries_version
  ON artifact_inspection_summaries (artifact_id, version, recorded_at);
CREATE INDEX IF NOT EXISTS idx_artifact_inspection_summaries_expires
  ON artifact_inspection_summaries (expires_at);

-- Expiring dedupe claims for automatic inspection scheduling, one per exact published source.
CREATE TABLE IF NOT EXISTS artifact_inspection_claims (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL,
  trigger TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  claimed_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (artifact_id, version, content_sha256)
);
CREATE INDEX IF NOT EXISTS idx_artifact_inspection_claims_expires
  ON artifact_inspection_claims (expires_at);

-- Version-specific browser checks: desktop + mobile findings recorded by a reviewer's
-- browser for one exact version (Postgres 16). Purely additive. Rows carry only enums,
-- version numbers, bounded positions and server timestamps — never artifact text, URLs or stacks.
CREATE TABLE IF NOT EXISTS artifact_check_runs (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  recorded_at BIGINT NOT NULL,
  recorded_by TEXT NOT NULL REFERENCES users(id),
  viewports_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifact_check_runs_version ON artifact_check_runs (artifact_id, version, recorded_at);

-- Content-free measurement: one row per failed (artifact, version), written once by
-- whichever comes first — a newer passing version or the next effective share.
CREATE TABLE IF NOT EXISTS artifact_check_outcomes (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  failed_version INTEGER NOT NULL,
  resolution TEXT NOT NULL,
  resolved_at BIGINT NOT NULL,
  passing_version INTEGER,
  corrected_after_share_at BIGINT,
  PRIMARY KEY (artifact_id, failed_version)
);

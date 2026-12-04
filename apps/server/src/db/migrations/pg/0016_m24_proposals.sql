-- Phase 4 Milestone 24 (Postgres 16): staged edit proposals and the agent proposal lock.
-- Purely additive: no Phase 1-3 column changes, no backfills.

CREATE TABLE IF NOT EXISTS edit_proposals (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  base_version INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT,
  content TEXT,
  files_json TEXT,
  compiled_js TEXT,
  content_sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  author_id TEXT NOT NULL REFERENCES users(id),
  author_via TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  resolved_by TEXT,
  resolved_at BIGINT,
  rejection_reason TEXT,
  merged_version INTEGER
);

CREATE INDEX IF NOT EXISTS idx_edit_proposals_artifact
  ON edit_proposals (artifact_id, status, created_at);

ALTER TABLE artifacts ADD COLUMN agent_proposal_lock BOOLEAN NOT NULL DEFAULT false;

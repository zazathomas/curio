-- Phase 2 Milestone 12: selection-bound pending edit requests (ED-4, CO-2).

CREATE TABLE IF NOT EXISTS pending_edit_requests (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  anchor_json TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  instruction TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_version INTEGER,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pending_edits_artifact ON pending_edit_requests(artifact_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_comments_author_via ON comments(artifact_id, author_via, created_at);

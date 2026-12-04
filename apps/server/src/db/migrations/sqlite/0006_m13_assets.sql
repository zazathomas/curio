-- Phase 2 Milestone 13: content-addressed uploaded image assets (CM-7, CM-8).

CREATE TABLE IF NOT EXISTS artifact_assets (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  filename TEXT NOT NULL,
  scan_state TEXT NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(artifact_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_artifact_assets_scan ON artifact_assets(artifact_id, scan_state);
CREATE INDEX IF NOT EXISTS idx_artifact_assets_sha ON artifact_assets(sha256);
CREATE INDEX IF NOT EXISTS idx_artifact_assets_creator ON artifact_assets(created_by, created_at);

-- Phase 2 Milestone 9 (Postgres 16): folders, folder grants, starring, tags, fork switch.
-- Purely additive: new tables plus nullable/defaulted columns on artifacts.

CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_folders_owner ON folders(owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_id);

CREATE TABLE IF NOT EXISTS folder_grants (
  id TEXT PRIMARY KEY,
  folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  principal_kind TEXT NOT NULL DEFAULT 'email',
  principal TEXT NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  invited_by TEXT,
  invited_at BIGINT NOT NULL,
  expires_at BIGINT,
  UNIQUE(folder_id, principal_kind, principal)
);
CREATE INDEX IF NOT EXISTS idx_folder_grants_principal ON folder_grants(principal, status);

CREATE TABLE IF NOT EXISTS artifact_stars (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, artifact_id)
);
CREATE INDEX IF NOT EXISTS idx_artifact_stars_user ON artifact_stars(user_id, created_at);

CREATE TABLE IF NOT EXISTS artifact_tags (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (artifact_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_artifact_tags_tag ON artifact_tags(tag);

ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL;
ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS forking_disabled BOOLEAN NOT NULL DEFAULT false;

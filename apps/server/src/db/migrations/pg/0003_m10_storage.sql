-- Phase 2 Milestone 10 (Postgres 16): per-artifact stateful key-value storage (ST-2..ST-6).
-- `namespace` is 'shared' (owner_id = '') or 'personal' (owner_id = user id).

CREATE TABLE IF NOT EXISTS artifact_storage (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  namespace TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (artifact_id, namespace, owner_id, key)
);
CREATE INDEX IF NOT EXISTS idx_artifact_storage_scope ON artifact_storage(artifact_id, namespace, owner_id);

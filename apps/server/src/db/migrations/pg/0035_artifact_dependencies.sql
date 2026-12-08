-- Explicit artifact-level source pins (dependent artifact → source artifact id + exact
-- version), declared by editors independently of the inferred `curio://` backlink index
-- (Postgres 16). Purely additive. Rows hold ids, version numbers and timestamps only; slugs
-- and titles are joined at read time behind the viewer's own access to the source, so a
-- revoked or out-of-scope source leaves no metadata behind.
CREATE TABLE IF NOT EXISTS artifact_dependencies (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  source_artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  source_version INTEGER NOT NULL,
  declared_by TEXT NOT NULL REFERENCES users(id),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (artifact_id, source_artifact_id)
);
CREATE INDEX IF NOT EXISTS idx_artifact_dependencies_source ON artifact_dependencies (source_artifact_id);

-- Hot-path indexes from the data-layer audit: held-artifact listing, outgoing backlinks,
-- and audit lookups filtered by action. Identical index set in migrations/sqlite.
CREATE INDEX IF NOT EXISTS idx_artifacts_legal_hold ON artifacts (updated_at) WHERE legal_hold = true;
CREATE INDEX IF NOT EXISTS idx_artifact_links_source ON artifact_links (source_artifact_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_action ON audit_log (action, id);

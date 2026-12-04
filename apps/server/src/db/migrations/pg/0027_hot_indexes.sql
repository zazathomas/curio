-- Hot query indexes across artifacts, grants, magic_links, pending_actions, and audit_log.
CREATE INDEX IF NOT EXISTS idx_artifacts_folder ON artifacts (folder_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_artifacts_retention ON artifacts (deleted_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_artifacts_purge ON artifacts (deleted_at, purge_after);
CREATE INDEX IF NOT EXISTS idx_artifacts_public ON artifacts (public, deleted_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_artifacts_template ON artifacts (is_template, deleted_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_grants_status_expires ON grants (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_magic_links_artifact_created ON magic_links (artifact_id, created_at);
CREATE INDEX IF NOT EXISTS idx_pending_actions_expiry ON pending_actions (resolved_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log (actor_id, id);

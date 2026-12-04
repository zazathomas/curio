-- Curio Phase 1 schema (SQLite dialect).
-- Timestamps are integer epoch milliseconds; structured fields are JSON text.
-- Forward-compatible Phase 2 columns (storage_mode, anchor_kind, anchor_json, folder_id)
-- are nullable so Phase 2 migrations stay purely additive.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  is_operator INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_aliases (
  email TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verified_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_aliases_user ON user_aliases(user_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  user_agent TEXT,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS magic_links (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL,
  artifact_id TEXT,
  role TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_magic_links_lookup ON magic_links(email, purpose, artifact_id);

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'static',
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  artifact_scope_json TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

CREATE TABLE IF NOT EXISTS pending_actions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  artifact_id TEXT,
  payload_json TEXT NOT NULL,
  code TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  token_id TEXT,
  expires_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT,
  resolution TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_actions_requested_by ON pending_actions(requested_by, resolved_at);
CREATE INDEX IF NOT EXISTS idx_pending_actions_artifact ON pending_actions(artifact_id, resolved_at);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  icon TEXT,
  description TEXT,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  storage_mode TEXT,
  public INTEGER NOT NULL DEFAULT 0,
  agent_share_lock INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  forked_from TEXT,
  current_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  purge_after INTEGER
);
CREATE INDEX IF NOT EXISTS idx_artifacts_owner ON artifacts(owner_id, deleted_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_artifacts_session ON artifacts(session_id, updated_at);

CREATE TABLE IF NOT EXISTS artifact_versions (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  type TEXT NOT NULL,
  language TEXT,
  content TEXT,
  files_json TEXT,
  compiled_js TEXT,
  content_sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  change_note TEXT,
  created_by TEXT,
  created_via TEXT NOT NULL,
  session_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(artifact_id, version)
);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  anchor_kind TEXT,
  anchor_json TEXT,
  version INTEGER NOT NULL,
  author_id TEXT NOT NULL,
  author_via TEXT NOT NULL,
  parent_id TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_comments_artifact ON comments(artifact_id, created_at);

CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  folder_id TEXT,
  principal_kind TEXT NOT NULL DEFAULT 'email',
  principal TEXT NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  invited_by TEXT,
  invited_at INTEGER NOT NULL,
  accepted_at INTEGER,
  expires_at INTEGER,
  UNIQUE(artifact_id, principal_kind, principal)
);
CREATE INDEX IF NOT EXISTS idx_grants_principal ON grants(principal, status);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  artifact_id TEXT,
  target_email TEXT,
  ip TEXT,
  user_agent TEXT,
  session_id TEXT,
  details_json TEXT,
  prev_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log(ts);
CREATE INDEX IF NOT EXISTS idx_audit_log_artifact ON audit_log(artifact_id, ts);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS audit_log_no_update
BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER IF NOT EXISTS audit_log_no_delete
BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

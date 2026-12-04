-- Phase 2 Milestone 11 (SQLite): persisted Yjs document state per artifact (VS-5).

CREATE TABLE IF NOT EXISTS collab_state (
  artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
  yjs_state_blob BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);

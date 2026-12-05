-- Latest run summary per (comment, agent handle): duration, step count, status, error (Live agent step feed, Postgres 16).
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  ended_at BIGINT NOT NULL,
  duration_ms BIGINT NOT NULL,
  step_count INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_comment_handle ON agent_runs (comment_id, handle);
CREATE INDEX IF NOT EXISTS idx_agent_runs_artifact ON agent_runs (artifact_id);

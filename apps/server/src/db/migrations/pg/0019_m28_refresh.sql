-- Phase 4 Milestone 28 (Postgres 16): living dashboard refresh schedules.
-- One schedule per artifact; purely additive.

CREATE TABLE IF NOT EXISTS artifact_refresh_schedules (
  artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id),
  connector_tool TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '{}',
  target_kind TEXT NOT NULL,
  target_key TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL DEFAULT 0,
  enabled BOOLEAN NOT NULL DEFAULT true,
  last_run_at BIGINT,
  last_status TEXT,
  last_error TEXT,
  created_by TEXT REFERENCES users(id),
  updated_at BIGINT NOT NULL
);

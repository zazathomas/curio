-- Phase 4 Milestone 28: living dashboard refresh schedules (RT-7 read-only connectors).
-- One schedule per artifact; purely additive.

CREATE TABLE IF NOT EXISTS artifact_refresh_schedules (
  artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id),
  connector_tool TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '{}',
  target_kind TEXT NOT NULL,
  target_key TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at INTEGER,
  last_status TEXT,
  last_error TEXT,
  created_by TEXT REFERENCES users(id),
  updated_at INTEGER NOT NULL
);

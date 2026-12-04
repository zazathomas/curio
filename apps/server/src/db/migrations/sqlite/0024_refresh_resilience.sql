-- Living dashboard refresh resilience: multi-replica lease claiming, exponential backoff, and circuit breaker.
ALTER TABLE artifact_refresh_schedules ADD COLUMN next_run_at INTEGER;
ALTER TABLE artifact_refresh_schedules ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_refresh_next_run_at ON artifact_refresh_schedules (next_run_at);

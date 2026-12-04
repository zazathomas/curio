-- Living dashboard refresh resilience: multi-replica lease claiming, exponential backoff, and circuit breaker.
ALTER TABLE artifact_refresh_schedules ADD COLUMN IF NOT EXISTS next_run_at BIGINT;
ALTER TABLE artifact_refresh_schedules ADD COLUMN IF NOT EXISTS consecutive_failures INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_refresh_next_run_at ON artifact_refresh_schedules (next_run_at);

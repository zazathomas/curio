ALTER TABLE artifact_refresh_schedules ADD COLUMN last_success_at INTEGER;
-- Older failed attempts have no reliable success timestamp. Leave those unknown.
UPDATE artifact_refresh_schedules SET last_success_at = last_run_at WHERE last_status = 'ok';

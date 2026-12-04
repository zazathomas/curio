-- Optional per-artifact auto-expiry (TTL): soft-deleted on expiry (honoring legal_hold).
ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS expires_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_artifacts_expires_at ON artifacts (expires_at);

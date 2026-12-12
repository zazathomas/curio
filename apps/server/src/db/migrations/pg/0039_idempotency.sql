-- Optional 24-hour idempotency for retried mutations (create, fork, comment add).
-- One row per (principal, operation, key); the normalized request hash detects a reused key
-- with a different payload, and the minimal replay reference lets a retry reauthorize and
-- return the committed result without repeating audit, broker, tag, mention or notification
-- side effects. Rows are content-free: ids, slugs, versions and small flags only.
-- Postgres 16.
CREATE TABLE IF NOT EXISTS idempotency_records (
  principal_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  target TEXT,
  reference_json TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (principal_id, operation, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_records_expires ON idempotency_records (expires_at);

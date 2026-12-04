-- Phase 3 Milestone 16 (Postgres 16): external identities bound to Curio users (AUTH-6).
-- Timestamps are epoch milliseconds, so they are BIGINT (INTEGER would overflow).

CREATE TABLE IF NOT EXISTS external_identities (
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (provider, external_id)
);
CREATE INDEX IF NOT EXISTS idx_external_identities_user ON external_identities(user_id);

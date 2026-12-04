-- Multi-pod persistent registry for always-on connected agent daemons (Postgres 16).
CREATE TABLE IF NOT EXISTS connected_agents (
  user_id TEXT NOT NULL,
  handle_lower TEXT NOT NULL,
  handle TEXT NOT NULL,
  runner TEXT NOT NULL,
  description TEXT,
  catch_all BOOLEAN NOT NULL DEFAULT FALSE,
  token_id TEXT,
  token_name TEXT,
  instance_id TEXT,
  first_seen_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, handle_lower)
);
CREATE INDEX IF NOT EXISTS idx_connected_agents_last_seen ON connected_agents (last_seen_at);

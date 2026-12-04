-- Phase 3 Milestone 18 (Postgres 16): operator-configured MCP connectors (RT-7).

CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  auth_kind TEXT NOT NULL,
  auth_secret_ref TEXT,
  allowed_tools_json TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

ALTER TABLE artifacts ADD COLUMN connector_tools_json TEXT NOT NULL DEFAULT '[]';

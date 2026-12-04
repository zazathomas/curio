-- Phase 3 Milestone 18: operator-configured MCP connectors and declared view-time tools (RT-7).

CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  auth_kind TEXT NOT NULL,
  auth_secret_ref TEXT,
  allowed_tools_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

ALTER TABLE artifacts ADD COLUMN connector_tools_json TEXT NOT NULL DEFAULT '[]';

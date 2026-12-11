-- Additive metadata for connected always-on agents, token/model telemetry on agent run
-- summaries, and created_at indexes for O(new events) inbox replay.
-- Postgres 16.
ALTER TABLE connected_agents ADD COLUMN model TEXT;
ALTER TABLE connected_agents ADD COLUMN host TEXT;
ALTER TABLE connected_agents ADD COLUMN active_runs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE connected_agents ADD COLUMN daemon_version TEXT;

ALTER TABLE agent_runs ADD COLUMN model TEXT;
ALTER TABLE agent_runs ADD COLUMN input_tokens INTEGER;
ALTER TABLE agent_runs ADD COLUMN output_tokens INTEGER;
ALTER TABLE agent_runs ADD COLUMN cache_read_tokens INTEGER;

CREATE INDEX IF NOT EXISTS idx_comments_created_at ON comments (created_at);
CREATE INDEX IF NOT EXISTS idx_pending_edit_requests_status_created ON pending_edit_requests (status, created_at);

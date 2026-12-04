-- Structured attribution for named agents on comments (e.g. "pi-sec", "claude-ui").
ALTER TABLE comments ADD COLUMN IF NOT EXISTS agent_name TEXT;

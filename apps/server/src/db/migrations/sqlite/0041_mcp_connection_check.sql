-- Only a successful MCP identity check sets this, never ordinary API traffic.
ALTER TABLE api_tokens ADD COLUMN last_mcp_check_at INTEGER;

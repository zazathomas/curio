-- Per-artifact max version limit (default 10, absolute ceiling 20).
ALTER TABLE artifacts ADD COLUMN max_versions INTEGER;

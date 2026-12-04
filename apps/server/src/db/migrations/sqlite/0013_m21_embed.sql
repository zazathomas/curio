-- Phase 3 Milestone 21: embeddable public artifacts (RD-3 frame-ancestors allowlist).

ALTER TABLE artifacts ADD COLUMN embed_enabled INTEGER NOT NULL DEFAULT 0;

-- Phase 4 Milestone 27: organization templates and cross-artifact curio:// backlinks.
-- Purely additive.

ALTER TABLE artifacts ADD COLUMN is_template INTEGER NOT NULL DEFAULT 0;
ALTER TABLE artifacts ADD COLUMN template_category TEXT;

CREATE TABLE IF NOT EXISTS artifact_links (
  source_artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  target_slug TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (source_artifact_id, target_slug)
);

CREATE INDEX IF NOT EXISTS idx_artifact_links_target ON artifact_links (target_slug);

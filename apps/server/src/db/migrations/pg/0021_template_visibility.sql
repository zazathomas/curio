-- Organization templates: workspace-wide (all signed-in users) vs shared-only visibility.
ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS template_visibility TEXT NOT NULL DEFAULT 'shared';

-- Unpublished, read-only projection of the same autosaved room, never a version.
ALTER TABLE collab_state ADD COLUMN base_version INTEGER;
ALTER TABLE collab_state ADD COLUMN live_content TEXT;

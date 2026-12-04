-- Phase 3 Milestone 21 (Postgres 16): embeddable public artifacts.

ALTER TABLE artifacts ADD COLUMN embed_enabled BOOLEAN NOT NULL DEFAULT false;

-- Milestone 24 (Postgres 16): per-user notification preferences (EM-2, WEB-6).
-- Opt-in only: comment notification email defaults to off.

ALTER TABLE users ADD COLUMN comment_notifications BOOLEAN NOT NULL DEFAULT false;

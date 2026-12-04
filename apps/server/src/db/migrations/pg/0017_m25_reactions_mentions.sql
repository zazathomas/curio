-- Phase 4 Milestone 25 (Postgres 16): comment reactions and @mention index rows.
-- Purely additive; comments themselves are unchanged.

CREATE TABLE IF NOT EXISTS comment_reactions (
  comment_id TEXT NOT NULL REFERENCES comments(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  emoji TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (comment_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS comment_mentions (
  comment_id TEXT NOT NULL REFERENCES comments(id),
  principal_kind TEXT NOT NULL,
  principal TEXT NOT NULL,
  PRIMARY KEY (comment_id, principal_kind, principal)
);

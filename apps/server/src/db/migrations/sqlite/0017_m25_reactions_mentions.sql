-- Phase 4 Milestone 25: comment reactions and @mention index rows.
-- Purely additive; comments themselves are unchanged.

CREATE TABLE IF NOT EXISTS comment_reactions (
  comment_id TEXT NOT NULL REFERENCES comments(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (comment_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS comment_mentions (
  comment_id TEXT NOT NULL REFERENCES comments(id),
  principal_kind TEXT NOT NULL,
  principal TEXT NOT NULL,
  PRIMARY KEY (comment_id, principal_kind, principal)
);

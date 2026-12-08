-- Personal review inbox: per-user dismissal of one comment mention (Postgres 16).
-- Purely additive. A dismissal is personal state (one row per user and comment); the
-- mention rows and the thread itself are untouched, and the row goes away with its comment.
CREATE TABLE IF NOT EXISTS inbox_mention_dismissals (
  user_id TEXT NOT NULL REFERENCES users(id),
  comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  dismissed_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, comment_id)
);
CREATE INDEX IF NOT EXISTS idx_inbox_mention_dismissals_comment ON inbox_mention_dismissals (comment_id);

-- Candidate lookup for "comments that address this principal" (the inbox mention source).
CREATE INDEX IF NOT EXISTS idx_comment_mentions_principal ON comment_mentions (principal_kind, principal);

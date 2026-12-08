-- Proposal provenance: the original ordered patch hunks a proposal was staged from (NULL when
-- it was staged from content/files or predates this migration — those rows are never
-- reapplied), plus an explicit, optional link to the proposal a new one revises or reapplies.
-- Purely additive: no backfill, existing rows read as unlinked and ineligible for reapply.
-- Postgres 16.
ALTER TABLE edit_proposals ADD COLUMN patches_json TEXT;
ALTER TABLE edit_proposals ADD COLUMN predecessor_id TEXT REFERENCES edit_proposals(id);
ALTER TABLE edit_proposals ADD COLUMN link_kind TEXT;
CREATE INDEX IF NOT EXISTS idx_edit_proposals_predecessor ON edit_proposals (predecessor_id);

-- Startup findings recorded on one staged proposal (never on a published version): the same
-- sanitized enums-and-positions shape as artifact_check_runs, keyed by proposal so a proposal
-- check can never surface as a published-version check or feed the share measurement. Bounded
-- per proposal by the service; rows carry no artifact-derived text, URL or stack.
CREATE TABLE IF NOT EXISTS edit_proposal_check_runs (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES edit_proposals(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  recorded_at BIGINT NOT NULL,
  recorded_by TEXT NOT NULL REFERENCES users(id),
  viewports_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edit_proposal_check_runs_proposal ON edit_proposal_check_runs (proposal_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_edit_proposal_check_runs_artifact ON edit_proposal_check_runs (artifact_id);

-- Durable, distinct proposal outcomes: one row per (original proposal, kind) — a failed
-- original followed by a changed, explicitly linked revision that was merged, or a superseded
-- original whose hunks were later reapplied. Content-free: ids, an enum and a timestamp.
CREATE TABLE IF NOT EXISTS edit_proposal_check_outcomes (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  proposal_id TEXT NOT NULL REFERENCES edit_proposals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  resolved_at BIGINT NOT NULL,
  successor_id TEXT NOT NULL REFERENCES edit_proposals(id),
  PRIMARY KEY (proposal_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_edit_proposal_check_outcomes_artifact ON edit_proposal_check_outcomes (artifact_id);

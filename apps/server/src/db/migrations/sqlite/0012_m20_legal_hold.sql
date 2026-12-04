-- Phase 3 Milestone 20: legal hold protection for retention automation (CM-8).

ALTER TABLE artifacts ADD COLUMN legal_hold INTEGER NOT NULL DEFAULT 0;
ALTER TABLE artifacts ADD COLUMN legal_hold_reason TEXT;

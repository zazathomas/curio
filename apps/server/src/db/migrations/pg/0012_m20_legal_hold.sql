-- Phase 3 Milestone 20 (Postgres 16): legal hold protection for retention (CM-8).

ALTER TABLE artifacts ADD COLUMN legal_hold BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE artifacts ADD COLUMN legal_hold_reason TEXT;

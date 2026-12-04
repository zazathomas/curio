-- Track human comments explicitly routed to an agent (Send to agent or @agent/@pi).
ALTER TABLE comments ADD COLUMN IF NOT EXISTS sent_to_agent BOOLEAN NOT NULL DEFAULT FALSE;

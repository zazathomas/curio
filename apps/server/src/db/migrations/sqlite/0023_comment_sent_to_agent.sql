-- Track human comments explicitly routed to an agent (Send to agent or @agent/@pi).
ALTER TABLE comments ADD COLUMN sent_to_agent INTEGER NOT NULL DEFAULT 0;

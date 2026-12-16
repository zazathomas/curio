-- Durable account deactivation (SCIM `active: false`), so a revoked session or a later OIDC
-- assertion cannot sign a disabled account back in. NULL means the account is active.
ALTER TABLE users ADD COLUMN deactivated_at INTEGER;

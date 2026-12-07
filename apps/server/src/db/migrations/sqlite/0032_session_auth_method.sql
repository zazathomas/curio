-- AUTH-3/AUTH-7: record how each session was established (magic_link, oidc, local). NULL for
-- rows created before this column existed.
ALTER TABLE sessions ADD COLUMN auth_method TEXT;

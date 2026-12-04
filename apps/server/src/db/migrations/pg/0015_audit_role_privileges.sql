-- AD-3: the runtime Postgres role holds INSERT and SELECT only on `audit_log`.
--
-- Tables created by the owner role pick up the least-privilege defaults from
-- docker/postgres/init/05-curio-app-role.sql; this migration narrows the audit log itself
-- so an existing database (or one restored from a dump) converges to the same guarantee.
-- Guarded because `curio_app` is a deployment role and does not exist in test clusters.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'curio_app') THEN
    GRANT SELECT, INSERT ON TABLE audit_log TO curio_app;
    REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_log FROM curio_app;
  END IF;
END
$$;

-- Least-privilege runtime role (AD-3).
--
-- The app connects as `curio_app`; the owner role (POSTGRES_USER, `curio`) creates the
-- schema through migrations. Tables the owner creates later get ordinary DML for the
-- runtime role, and `audit_log` is narrowed back to INSERT + SELECT by the migration
-- `0015_audit_role_privileges.sql` once the table exists.
--
-- Applied by docker/postgres/init/05-curio-app-role.sh on first cluster init, and safe to
-- re-run on a restored volume.

GRANT USAGE ON SCHEMA public TO curio_app;

ALTER DEFAULT PRIVILEGES FOR ROLE curio IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO curio_app;

ALTER DEFAULT PRIVILEGES FOR ROLE curio IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO curio_app;

-- Existing objects (a restore into a populated volume) get the same treatment.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO curio_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO curio_app;

-- Narrow the hash-chained audit log to append-only. Guarded so the script also runs before
-- the table exists (fresh cluster): migration 0015 applies the same revoke afterwards.
DO $$
BEGIN
  IF to_regclass('audit_log') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT, INSERT ON TABLE audit_log TO curio_app';
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_log FROM curio_app';
  END IF;
END
$$;

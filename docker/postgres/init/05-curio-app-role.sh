#!/bin/sh
# Create the least-privilege runtime Postgres role (AD-3) on first cluster init.
#
# `curio` (POSTGRES_USER) stays the schema owner so migrations can run DDL; the app itself
# connects as `curio_app`, which can only INSERT/SELECT the hash-chained audit log.
set -eu

APP_ROLE="${CURIO_APP_ROLE:-curio_app}"
APP_PASSWORD="${CURIO_APP_PASSWORD:-curio_app}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
    EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', '${APP_ROLE}', '${APP_PASSWORD}');
  ELSE
    EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', '${APP_ROLE}', '${APP_PASSWORD}');
  END IF;
END
\$\$;
GRANT CONNECT ON DATABASE "${POSTGRES_DB}" TO "${APP_ROLE}";
SQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -f /docker-entrypoint-initdb.d/05-curio-app-role.sql

#!/usr/bin/env bash
# Disposable Postgres 16 run of the Phase 4 portability browser proof.
#
# Starts a private, throwaway Postgres 16 container and runs the same Playwright spec the
# SQLite default run uses. `e2e/server.ts` derives one isolated schema per app instance
# (`curio_e2e_app`, `curio_e2e_target`) inside this disposable database, so the browser,
# CLI export and CLI import all exercise real Postgres without ever touching an inherited
# DATABASE_URL / TEST_DATABASE_URL / SQLITE_PATH.
set -euo pipefail
if ! docker info --format '{{.ServerVersion}}' >/dev/null; then
  echo 'Start Docker (or select a running local Docker context), then retry.' >&2
  exit 78
fi
if [[ ${1:-} == --preflight ]]; then exit 0; fi
if [[ $# -eq 0 ]]; then set -- e2e/phase4-portability.spec.ts; fi

password=$(openssl rand -hex 24)
container=$(POSTGRES_PASSWORD="$password" docker run --detach --rm --publish 127.0.0.1::5432 \
  --tmpfs /var/lib/postgresql/data:rw,size=4g \
  --env POSTGRES_USER=curio --env POSTGRES_DB=curio_e2e --env POSTGRES_PASSWORD postgres:16)
trap 'docker rm -f "$container" >/dev/null 2>&1 || :' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
port=$(docker port "$container" 5432/tcp)
for ((i=0; i<60; i++)); do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U curio -d curio_e2e; then
    # E2E_DATABASE_URL is the only Postgres switch e2e/server.ts reads, and it requires the
    # explicit disposable-run marker below. Everything else is cleared so a developer's
    # configured database can never be migrated or written.
    env -u DATABASE_URL -u DATABASE_MIGRATE_URL -u TEST_DATABASE_URL -u SQLITE_PATH \
      E2E_DISPOSABLE_POSTGRES=1 \
      E2E_DATABASE_URL="postgresql://curio:${password}@127.0.0.1:${port##*:}/curio_e2e" \
      PG_POOL_MAX=5 \
      pnpm exec playwright test "$@"
    exit $?
  fi
  if [[ $(docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null) != true ]]; then
    echo 'Disposable Postgres exited during startup; check Docker resources.' >&2
    exit 1
  fi
  sleep 1
done
echo 'Disposable Postgres did not become ready within 60 seconds.' >&2
exit 1

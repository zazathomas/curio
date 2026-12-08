#!/usr/bin/env bash
# A private, disposable PG16 instance. Never use the caller's database.
set -euo pipefail
if ! docker info --format '{{.ServerVersion}}' >/dev/null; then
  echo 'Start Docker (or select a running local Docker context), then retry.' >&2
  exit 78
fi
if [[ ${1:-} == --preflight ]]; then exit 0; fi

# The full suite outgrows a 512 MiB data mount. Keep data off the host disk.
password=$(openssl rand -hex 24)
container=$(POSTGRES_PASSWORD="$password" docker run --detach --rm --publish 127.0.0.1::5432 \
  --tmpfs /var/lib/postgresql/data:rw,size=4g \
  --env POSTGRES_USER=curio --env POSTGRES_DB=curio_test --env POSTGRES_PASSWORD postgres:16)
trap 'docker rm -f "$container" >/dev/null 2>&1 || :' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
port=$(docker port "$container" 5432/tcp)
for ((i=0; i<60; i++)); do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U curio -d curio_test; then
    TEST_DATABASE_URL="postgresql://curio:${password}@127.0.0.1:${port##*:}/curio_test" \
      PG_POOL_MAX=5 pnpm exec vitest run "$@"
    exit 0
  fi
  if [[ $(docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null) != true ]]; then
    echo 'Disposable Postgres exited during startup; check Docker resources.' >&2
    exit 1
  fi
  sleep 1
done
echo 'Disposable Postgres did not become ready within 60 seconds.' >&2
exit 1

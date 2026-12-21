#!/usr/bin/env bash
# A private, disposable PG16 instance. Never use the caller's database.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
if ! docker info --format '{{.ServerVersion}}' >/dev/null; then
  echo 'Start Docker (or select a running local Docker context), then retry.' >&2
  exit 78
fi
if [[ ${1:-} == --preflight ]]; then exit 0; fi

# No arguments: the curated Postgres parity suite. `--all`: every server suite.
# Explicit file or Vitest arguments always pass through unchanged.
if (( $# == 0 )); then
  listing=$(node "$root/scripts/pg-parity-tests.mjs" --list) || exit 1
  args=()
  while IFS= read -r file; do
    if [[ -n "$file" ]]; then args+=("$file"); fi
  done <<< "$listing"
  if (( ${#args[@]} == 0 )); then
    echo 'The curated Postgres parity list is empty.' >&2
    exit 1
  fi
  # Automated inspection storage is dialect-critical; keep it in the default parity run.
  has_inspection_storage=0
  for arg in "${args[@]}"; do
    if [[ "$arg" == 'apps/server/test/inspection-storage.test.ts' ]]; then has_inspection_storage=1; fi
  done
  if (( has_inspection_storage == 0 )); then
    args+=('apps/server/test/inspection-storage.test.ts')
  fi
elif [[ $1 == --all ]]; then
  shift
  args=(apps/server/test "$@")
else
  args=("$@")
fi

cd "$root"
# Even the curated subset creates one schema per harness; keep data off the host disk.
password=$(openssl rand -hex 24)
container=$(POSTGRES_PASSWORD="$password" docker run --detach --rm --publish 127.0.0.1::5432 \
  --tmpfs /var/lib/postgresql/data:rw,size=4g \
  --env POSTGRES_USER=curio --env POSTGRES_DB=curio_test --env POSTGRES_PASSWORD \
  postgres:16 -c fsync=off -c synchronous_commit=off -c full_page_writes=off)
trap 'docker rm -f "$container" >/dev/null 2>&1 || :' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
port=$(docker port "$container" 5432/tcp)
for ((i=0; i<60; i++)); do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U curio -d curio_test; then
    TEST_DATABASE_URL="postgresql://curio:${password}@127.0.0.1:${port##*:}/curio_test" \
      PG_POOL_MAX=5 pnpm exec vitest run "${args[@]}"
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

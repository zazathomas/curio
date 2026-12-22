#!/usr/bin/env bash
# Targeted Docker smoke for the opt-in inspection worker. Synthetic data only.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${1:-curio:inspection-smoke}"
RUN_ID="$(node -e 'process.stdout.write(crypto.randomUUID())')"
NAME="curio-inspection-smoke-$RUN_ID"
CONTAINER=''
VOLUME=''
SERVER_DATA=''

# Docker silently reuses named volumes. Request daemon-generated names instead,
# and check the per-run label both before use and before deletion.
owned() {
  [[ -n "$1" && "$(docker volume inspect --format '{{index .Labels "curio.smoke"}}' "$1" 2>/dev/null)" == "$RUN_ID" ]]
}
cleanup() {
  if [[ -n "$CONTAINER" ]]; then docker rm -fv "$CONTAINER" >/dev/null 2>&1 || true; fi
  for vol in "$VOLUME" "$SERVER_DATA"; do
    if owned "$vol"; then docker volume rm "$vol" >/dev/null 2>&1 || true; fi
  done
}
trap cleanup EXIT

# Guard the launch path too. Runtime checks independently inspect the real browser and renderer.
if grep -REn -- '--(no-sandbox|disable-(seccomp-filter|namespace|setuid|gpu)-sandbox)|chromiumSandbox:[[:space:]]*false|privileged:[[:space:]]*true|seccomp[=:][[:space:]]*unconfined' \
  "$REPO_ROOT/Dockerfile" "$REPO_ROOT"/docker-compose*.yml "$REPO_ROOT"/docker \
  "$REPO_ROOT"/charts/curio "$REPO_ROOT"/apps/inspection-worker/src >/dev/null; then
  echo 'inspection smoke: unsafe browser or deployment configuration' >&2
  exit 1
else
  [[ $? == 1 ]] || exit 1
fi
grep -Eq 'chromiumSandbox:[[:space:]]*true' "$REPO_ROOT/apps/inspection-worker/src/browser/frame.ts"
SECCOMP_PROFILE="$REPO_ROOT/docker/inspection-seccomp.json"
node -e '
  const profile = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (profile.defaultAction !== "SCMP_ACT_ERRNO") throw new Error("seccomp must be default-deny");
' "$SECCOMP_PROFILE"
node --test "$REPO_ROOT/docker/inspection-compose.test.mjs"

# Bootstrap local dependency links used by later focused worker checks.
(cd "$REPO_ROOT" && pnpm install --frozen-lockfile --prefer-offline --filter @curio/inspection-worker...)
node --test "$REPO_ROOT/docker/inspection-smoke.test.mjs"
if [[ "${INSPECTION_SMOKE_SKIP_BUILD:-0}" != "1" ]]; then
  echo "inspection smoke: building ${IMAGE}"
  docker build -t "$IMAGE" "$REPO_ROOT"
fi
if [[ "$(docker image inspect --format '{{.Config.User}}' "$IMAGE")" != 1000:1000 ]]; then
  echo 'inspection smoke: expected image user 1000:1000' >&2
  exit 1
fi
docker run --rm --entrypoint test "$IMAGE" -f /app/inspection-worker/dist/index.js
# Network namespace denial: even a direct fetch from the image must fail.
docker run --rm --network none --entrypoint node "$IMAGE" -e '
  fetch("http://169.254.169.254/latest/meta-data/")
    .then(() => process.exit(1))
    .catch(() => process.exit(0));
' || { echo 'inspection smoke: container network was not denied' >&2; exit 1; }
echo 'inspection smoke: network denial ok'

# Exercise both queue layouts with a synthetic server-only sentinel. Never mount server data
# into a running worker. The subdirectory mount models the Helm PVC subPath.
VOLUME="$(docker volume create --label "curio.smoke=$RUN_ID")"
owned "$VOLUME"
SERVER_DATA="$(docker volume create --label "curio.smoke=$RUN_ID")"
owned "$SERVER_DATA"
seed='const fs = require("node:fs");
  fs.writeFileSync("/data/server-only", "private");
  fs.writeFileSync("/data/inspection-queue/queue-fixture", "shared");'
check='const fs = require("node:fs");
  if (fs.readFileSync("/data/inspection-queue/queue-fixture", "utf8") !== "shared" ||
      fs.existsSync("/data/server-only")) process.exit(1);'
docker run --rm --network none -v "$SERVER_DATA:/data" --entrypoint node "$IMAGE" -e "$seed"
docker run --rm --network none --read-only \
  --mount "type=volume,source=$SERVER_DATA,target=/data/inspection-queue,volume-subpath=inspection-queue" \
  --entrypoint node "$IMAGE" -e "$check"
# Compose uses an independent queue volume mounted at the same path on both services.
docker run --rm --network none -v "$SERVER_DATA:/data" -v "$VOLUME:/data/inspection-queue" \
  --entrypoint node "$IMAGE" -e "$seed"

CONTAINER="$(docker run -d --name "$NAME" \
  --network none \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --security-opt "seccomp=$SECCOMP_PROFILE" \
  --user 1000:1000 \
  --pids-limit 256 \
  --memory 1g \
  --cpus 1 \
  --tmpfs /tmp:size=256m,mode=1777 \
  --tmpfs /dev/shm:size=64m,mode=1777 \
  -v "$VOLUME:/data/inspection-queue" \
  "$IMAGE" node /app/inspection-worker/dist/index.js --queue /data/inspection-queue)"

INSPECT_FLAGS="$(docker inspect --format '{{.HostConfig.Privileged}}|{{.HostConfig.NetworkMode}}|{{.HostConfig.ReadonlyRootfs}}|{{json .HostConfig.CapDrop}}' "$CONTAINER")"
if [[ "$INSPECT_FLAGS" != 'false|none|true|["ALL"]' ]]; then
  echo "inspection smoke: container is not hardened as expected: ${INSPECT_FLAGS}" >&2
  exit 1
fi
docker exec "$CONTAINER" node -e "$check"
echo 'inspection smoke: container hardening and queue isolation ok'
for _ in $(seq 1 60); do
  if docker exec "$CONTAINER" test -d /data/inspection-queue/inbox >/dev/null 2>&1; then break; fi
  sleep 0.2
done
docker exec "$CONTAINER" test -d /data/inspection-queue/inbox
# The idle daemon must stay alive instead of exiting on an empty queue.
sleep 0.6
[[ "$(docker inspect --format '{{.State.Running}}' "$CONTAINER")" == true ]]
# Use the packaged server client/decoder, as the private queue user in the same PID namespace.
docker exec -i "$CONTAINER" node --input-type=module - < "$REPO_ROOT/docker/inspection-smoke.mjs"
echo 'inspection smoke: ok'

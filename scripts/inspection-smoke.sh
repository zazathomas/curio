#!/usr/bin/env bash
# Targeted Docker smoke for the opt-in inspection worker.
# Builds the image, verifies the worker is non-root and hardened, then runs one real
# isolated Chromium capture through the shared queue and asserts that external network
# access is denied without printing any artifact content or image bytes.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${1:-curio:inspection-smoke}"
NAME="curio-inspection-smoke-$$"
VOLUME="${NAME}-queue"
SERVER_DATA="${NAME}-server"
WORKDIR="$(mktemp -d)"
JOB_ID="$(node -e 'process.stdout.write(crypto.randomUUID())')"

cleanup() {
  docker rm -fv "$NAME" >/dev/null 2>&1 || true
  docker volume rm -f "$VOLUME" "$SERVER_DATA" >/dev/null 2>&1 || true
  rm -rf "$WORKDIR"
}
trap cleanup EXIT

# Fail if deployment templates/configs ever try to disable the Chromium sandbox, weaken
# seccomp to unconfined, or run a privileged container. This is a static guard in addition
# to the runtime checks below.
if grep -REn -- '--no-sandbox|privileged:[[:space:]]*true|seccomp[=:][[:space:]]*unconfined' \
  "$REPO_ROOT/Dockerfile" \
  "$REPO_ROOT"/docker-compose*.yml \
  "$REPO_ROOT"/docker \
  "$REPO_ROOT"/charts/curio >/dev/null 2>&1; then
  echo "inspection smoke: deployment files must not disable the sandbox, weaken seccomp, or use privileged containers" >&2
  exit 1
fi

SECCOMP_PROFILE="$REPO_ROOT/docker/inspection-seccomp.json"
if ! node -e '
  const fs = require("node:fs");
  const profile = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (profile.defaultAction !== "SCMP_ACT_ERRNO") process.exit(1);
' "$SECCOMP_PROFILE"; then
  echo "inspection smoke: seccomp profile must be default-deny (SCMP_ACT_ERRNO)" >&2
  exit 1
fi

node --test "$REPO_ROOT/docker/inspection-compose.test.mjs"

# Bootstrap the workspace dependency links for the inspection worker from the frozen
# lockfile (prefer the local pnpm store) so later typecheck/test gates see sharp and
# playwright-core in this checkout even when only the root install ran elsewhere.
echo "inspection smoke: bootstrapping @curio/inspection-worker workspace dependencies"
(cd "$REPO_ROOT" && pnpm install --frozen-lockfile --prefer-offline --filter @curio/inspection-worker...)

if [[ "${INSPECTION_SMOKE_SKIP_BUILD:-0}" != "1" ]]; then
  echo "inspection smoke: building ${IMAGE}"
  docker build -t "$IMAGE" "$REPO_ROOT"
fi

# The image runs the inspection worker as the non-root application user.
IMAGE_USER="$(docker image inspect --format '{{.Config.User}}' "$IMAGE")"
if [[ "$IMAGE_USER" != "1000:1000" ]]; then
  echo "inspection smoke: expected image user 1000:1000, got '${IMAGE_USER}'" >&2
  exit 1
fi

if ! docker run --rm --entrypoint test "$IMAGE" -f /app/inspection-worker/dist/index.js; then
  echo "inspection smoke: final image is missing the packaged inspection worker entry" >&2
  exit 1
fi

# Network namespace denial: even a direct fetch from the image must fail.
docker run --rm --network none --entrypoint node "$IMAGE" -e '
  fetch("http://169.254.169.254/latest/meta-data/")
    .then(() => process.exit(1))
    .catch(() => process.exit(0));
' || { echo "inspection smoke: container network was not denied" >&2; exit 1; }
echo "inspection smoke: network denial ok"

# Synthetic fixture only: no private data, but it attempts an external request so a
# captured result also proves the renderer never reached the network.
node - "$WORKDIR/job.json" "$JOB_ID" <<'NODE'
const fs = require('node:fs');
const [jobPath, jobId] = process.argv.slice(2);
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:#ffffff}
#swatch{position:absolute;left:20px;top:20px;width:60px;height:60px;background:#ff0055}
</style></head><body><div id="swatch"></div>
<img src="https://smoke-secret.invalid/private.png" alt="">
<script>fetch("https://smoke-secret.invalid/leak").catch(() => {});</script>
</body></html>`;
const job = {
  job_id: jobId,
  source: {
    provenance: { source_kind: 'draft', content_sha256: 'a'.repeat(64) },
    type: 'text/html',
    title: 'Inspection smoke fixture',
    content: html,
  },
  options: {
    viewport: 'desktop',
    theme: 'light',
    capture: { mode: 'viewport', format: 'png' },
    deadline_ms: 15000,
  },
};
fs.writeFileSync(jobPath, JSON.stringify(job), 'utf8');
NODE

# Exercise both queue layouts with a synthetic server-only sentinel. Never mount server data
# into a running worker. The subdirectory mount models the Helm PVC subPath.
docker volume create "$VOLUME" >/dev/null
docker volume create "$SERVER_DATA" >/dev/null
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

docker run -d --name "$NAME" \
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
  "$IMAGE" \
  node /app/inspection-worker/dist/index.js --queue /data/inspection-queue >/dev/null

# Confirm the running container is not privileged and has no writable root/network.
INSPECT_FLAGS="$(docker inspect --format '{{.HostConfig.Privileged}}|{{.HostConfig.NetworkMode}}|{{.HostConfig.ReadonlyRootfs}}|{{json .HostConfig.CapDrop}}' "$NAME")"
if [[ "$INSPECT_FLAGS" != "false|none|true|[\"ALL\"]" ]]; then
  echo "inspection smoke: container is not hardened as expected: ${INSPECT_FLAGS}" >&2
  exit 1
fi
docker exec "$NAME" node -e "$check"
echo "inspection smoke: container hardening and queue isolation ok"

INBOX_READY=0
for _ in $(seq 1 60); do
  if docker exec "$NAME" test -d /data/inspection-queue/inbox >/dev/null 2>&1; then
    INBOX_READY=1
    break
  fi
  sleep 0.2
done
if [[ "$INBOX_READY" != "1" ]]; then
  echo "inspection smoke: worker did not initialize the private queue" >&2
  docker logs "$NAME" 2>&1 | tail -20 >&2 || true
  exit 1
fi

# The idle daemon must stay alive instead of exiting on an empty queue.
sleep 0.6
if [[ "$(docker inspect --format '{{.State.Running}}' "$NAME")" != "true" ]]; then
  echo "inspection smoke: inspection worker exited while idle" >&2
  docker logs "$NAME" 2>&1 | tail -20 >&2 || true
  exit 1
fi

# Publish the job into the private volume as the worker user, atomically.
docker exec -i "$NAME" node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const jobId = process.argv[1];
  const dir = "/data/inspection-queue/inbox";
  const tmp = path.join(dir, `.${jobId}.job.json.tmp`);
  const final = path.join(dir, `${jobId}.job.json`);
  fs.writeFileSync(tmp, fs.readFileSync(0, "utf8"), { mode: 0o600 });
  fs.renameSync(tmp, final);
' "$JOB_ID" < "$WORKDIR/job.json"

RESULT_PATH="/data/inspection-queue/outbox/${JOB_ID}.result.json"
for _ in $(seq 1 120); do
  if docker exec "$NAME" test -f "$RESULT_PATH" >/dev/null 2>&1; then break; fi
  sleep 0.5
done

if ! docker exec "$NAME" test -f "$RESULT_PATH" >/dev/null 2>&1; then
  echo "inspection smoke: worker did not produce a result" >&2
  docker logs "$NAME" 2>&1 | tail -20 >&2 || true
  exit 1
fi

# Validate the real capture and sanitized diagnostics inside the worker user's namespace
# (queue files are private 0600/0700), without echoing image bytes or content.
docker exec "$NAME" node -e '
  const fs = require("node:fs");
  const raw = fs.readFileSync(process.argv[1], "utf8");
  const parsed = JSON.parse(raw);
  const result = parsed && typeof parsed === "object" && parsed.result ? parsed.result : parsed;
  if (!result || result.status !== "ok") {
    const error = result && result.error;
    const errorInfo = error
      ? ` (${error.code}${error.details && error.details.reason ? `/${error.details.reason}` : ""})`
      : "";
    throw new Error(`expected ok inspection, got ${result && result.status}${errorInfo}`);
  }
  if (!Array.isArray(result.captures) || result.captures.length < 1) {
    throw new Error("expected at least one capture");
  }
  const capture = result.captures[0];
  if (capture.mime !== "image/png") throw new Error(`expected image/png, got ${capture.mime}`);
  if (capture.width !== 1280 || capture.height !== 800) {
    throw new Error(`unexpected capture dimensions ${capture.width}x${capture.height}`);
  }
  const bytes = Buffer.from(capture.data_base64, "base64");
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes.subarray(1, 4).toString("ascii") !== "PNG") {
    throw new Error("capture is not a PNG");
  }
  if (raw.includes("smoke-secret.invalid")) {
    throw new Error("diagnostics leaked external URL");
  }
  const limitations = result.diagnostics?.capability_limitations || [];
  if (!limitations.includes("external_network_blocked")) {
    throw new Error("missing external_network_blocked limitation");
  }
  process.stdout.write(`inspection smoke: capture ok (${capture.width}x${capture.height}, ${capture.byte_length} bytes)\n`);
' "$RESULT_PATH"

echo "inspection smoke: ok"

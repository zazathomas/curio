#!/usr/bin/env bash
# Boot the built image in local mode and verify health, REST, and MCP.
set -euo pipefail

IMAGE="${1:-curio:ci}"
NAME="curio-smoke"
SMOKE_PORT="${SMOKE_PORT:-3000}"
BASE="http://127.0.0.1:${SMOKE_PORT}"
COOKIES="$(mktemp)"
ORIGIN_HEADER="origin: ${BASE}"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -f "$COOKIES"
}
trap cleanup EXIT

docker run -d --name "$NAME" -p "127.0.0.1:${SMOKE_PORT}:3000" \
  -e "BASE_URL=${BASE}" \
  -e AUTH_MODE=local \
  -e ALLOW_NON_LOOPBACK_LOCAL_AUTH=true \
  -e SQLITE_PATH=/data/curio.db \
  -e SESSION_SECRET=ci-session-secret-ci-session-secret-32 \
  -e OPERATOR_EMAILS=ci@localhost \
  "$IMAGE" >/dev/null

for _ in $(seq 1 60); do
  if curl -fsS "${BASE}/healthz" >/dev/null 2>&1; then break; fi
  sleep 1
done

echo "healthz: $(curl -fsS "${BASE}/healthz")"
echo "readyz:  $(curl -fsS "${BASE}/readyz")"

# Compose mounts one empty named volume per queue. Docker gives it the owner the image declares, so
# a directory missing from the image becomes root-owned and its worker (uid 1000) crash-loops.
for queue in export-queue inspection-queue; do
  docker run --rm -v "/data/${queue}" --user 1000:1000 --entrypoint sh "$IMAGE" -c "mkdir /data/${queue}/inbox" \
    || { echo "queue volume /data/${queue} is not writable by the worker" >&2; exit 1; }
done
echo "queue volumes: ok"

curl -fsS -X POST "${BASE}/auth/local-login" \
  -H 'content-type: application/json' -H "$ORIGIN_HEADER" \
  -d '{"email":"ci@localhost"}' -c "$COOKIES" >/dev/null

# Export worker (EX-2): DOCX export must come back as a ZIP container.
SLUG=$(curl -fsS -X POST "${BASE}/api/v1/artifacts" \
  -H 'content-type: application/json' -H "$ORIGIN_HEADER" \
  -b "$COOKIES" \
  -d '{"title":"Smoke export","type":"text/markdown","content":"# Smoke\n\nExport me."}' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).slug))')
curl -fsS -X POST "${BASE}/api/v1/artifacts/${SLUG}/export" \
  -H 'content-type: application/json' -H "$ORIGIN_HEADER" \
  -b "$COOKIES" -d '{"format":"docx"}' -o /tmp/curio-smoke.docx
[ "$(head -c 2 /tmp/curio-smoke.docx)" = "PK" ] || { echo "export did not produce a DOCX zip"; exit 1; }
echo "export:   docx ok"

TOKEN_JSON=$(curl -fsS -X POST "${BASE}/api/v1/tokens" \
  -H 'content-type: application/json' -H "$ORIGIN_HEADER" \
  -b "$COOKIES" -d '{"name":"ci","scopes":["curio:read","curio:write"]}')
TOKEN=$(printf '%s' "$TOKEN_JSON" | node -e \
  "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(JSON.parse(d).token))")

mcp() {
  local body="$1"
  local args=(
    -X POST "${BASE}/mcp"
    -H "authorization: Bearer ${TOKEN}"
    -H 'content-type: application/json'
    -H 'accept: application/json, text/event-stream'
    -d "$body"
  )
  if [ -n "${MCP_SESSION:-}" ]; then
    args+=(-H "mcp-session-id: ${MCP_SESSION}")
  fi
  curl -fsS "${args[@]}"
}

mcp_jsonrpc=$(
  printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":'
  printf '{"protocolVersion":"2025-06-18","capabilities":{},'
  printf '"clientInfo":{"name":"ci","version":"1"}}}'
)

# The initialize response carries the session id every later call must reuse.
curl -fsS -X POST "${BASE}/mcp" \
  -H "authorization: Bearer ${TOKEN}" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d "$mcp_jsonrpc" -D /tmp/curio-mcp-init.headers -o /tmp/curio-mcp-init.json
MCP_SESSION=$(grep -i '^mcp-session-id:' /tmp/curio-mcp-init.headers \
  | tr -d '\r' | awk '{print $2}')
export MCP_SESSION
grep -q '"serverInfo"' /tmp/curio-mcp-init.json
test -n "$MCP_SESSION"
echo "mcp initialize: ok (session ${MCP_SESSION})"

create_body=$(
  printf '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":'
  printf '{"name":"curio_create","arguments":{"title":"smoke",'
  printf '"type":"text/markdown","content":"# smoke v1"}}}'
)
mcp "$create_body" > /tmp/curio-create.json
SLUG=$(node -e '
  const body = JSON.parse(require("node:fs").readFileSync("/tmp/curio-create.json", "utf8"));
  process.stdout.write(body.result.structuredContent.slug);
')
echo "curio_create: ${SLUG}"

patch_body=$(
  printf '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":'
  printf '{"name":"curio_patch","arguments":{"artifact":"%s",' "$SLUG"
  printf '"parent_version":1,"patches":[{"search":"smoke v1","replace":"smoke v2"}]}}}'
)
mcp "$patch_body" > /tmp/curio-patch.json
grep -Eq '"version":[[:space:]]*2' /tmp/curio-patch.json
echo "curio_patch: v2"

diff_body=$(
  printf '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":'
  printf '{"name":"curio_diff","arguments":{"artifact":"%s","from_version":1}}}' "$SLUG"
)
mcp "$diff_body" > /tmp/curio-diff.json
grep -q 'smoke v2' /tmp/curio-diff.json
echo "curio_diff: ok"

# Container runs without RENDER_ORIGIN, so the srcdoc fallback must be in play.
DOC=$(curl -fsS -b "$COOKIES" "${BASE}/api/v1/artifacts/${SLUG}/render-doc")
printf '%s' "$DOC" > /tmp/curio-render-doc.json
node -e '
  const doc = JSON.parse(require("node:fs").readFileSync("/tmp/curio-render-doc.json", "utf8"));
  if (doc.mode !== "srcdoc") throw new Error("expected srcdoc fallback, got " + doc.mode);
  if (!doc.html.includes("<script type=\"importmap\">")) throw new Error("missing import map");
  if (!doc.html.includes("curio:init")) throw new Error("missing bridge bootstrap");
  if (!doc.html.includes("connect-src '"'"'none'"'"'")) throw new Error("missing CSP");
'
echo "render-doc: srcdoc fallback ok"

SPA_STATUS=$(curl -s -o /dev/null -w '%{http_code}' "${BASE}/")
VENDOR_STATUS=$(curl -s -o /dev/null -w '%{http_code}' "${BASE}/vendor/react-stack.js")
echo "spa: ${SPA_STATUS} vendor: ${VENDOR_STATUS}"
test "$SPA_STATUS" = "200"
test "$VENDOR_STATUS" = "200"
docker logs "$NAME" | tail -3

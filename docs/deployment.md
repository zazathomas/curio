# Deployment & Operations Guide

## Table of Contents

- [Local Evaluation (`pnpm` or `docker run`)](#local-evaluation-pnpm-or-docker-run)
- [Single-Container Production (`docker run`)](#single-container-production-docker-run)
- [Reverse Proxy & `RENDER_ORIGIN` Requirements](#reverse-proxy--render_origin-requirements)
- [Docker Compose — SQLite (`docker-compose.sqlite.yml`)](#docker-compose--sqlite-docker-composesqliteyml)
- [Docker Compose — Postgres 16 (`docker-compose.yml`)](#docker-compose--postgres-16-docker-composeyml)
- [Docker Compose — Optional S3 Storage with RustFS (`docker-compose.s3-rustfs.yml`)](#docker-compose--optional-s3-storage-with-rustfs-docker-composes3-rustfsyml)
- [Kubernetes (Helm Chart)](#kubernetes-helm-chart)
  - [Create the Secret](#create-the-secret)
  - [Install or Upgrade with `values-prod.yaml`](#install-or-upgrade-with-values-prodyaml)
  - [Optional Native Tailscale Sidecar (Kubernetes 1.29+)](#optional-native-tailscale-sidecar-kubernetes-129)
- [Opt-in Visual Inspection Worker](#opt-in-visual-inspection-worker)
- [Optional Enterprise Features & Monitoring](#optional-enterprise-features--monitoring)
- [Operator Runbook](#operator-runbook)
  - [Un-delete a soft-deleted artifact](#un-delete-a-soft-deleted-artifact)
  - [The audit chain reports `ok: false`](#the-audit-chain-reports-ok-false)

---

## Local Evaluation (`pnpm` or `docker run`)

Run from source with SQLite:

```bash
pnpm install && pnpm build
BASE_URL=http://localhost:3000 \
AUTH_MODE=local \
SQLITE_PATH=.data/curio.db \
SESSION_SECRET=$(openssl rand -base64 32) \
OPERATOR_EMAILS=you@localhost \
pnpm start
```

Or run locally via Docker (loopback-only):

```bash
docker run --rm -p 127.0.0.1:3000:3000 \
  -e BASE_URL=http://localhost:3000 \
  -e AUTH_MODE=local \
  -e ALLOW_NON_LOOPBACK_LOCAL_AUTH=true \
  -e SQLITE_PATH=/data/curio.db \
  -e SESSION_SECRET=$(openssl rand -base64 32) \
  -e OPERATOR_EMAILS=you@localhost \
  -v curio-data:/data \
  ghcr.io/zazathomas/curio:latest
```

Any `AUTH_MODE=local` server (including `docker-compose.dev.yml`) also has a non-operator test account, `LOCAL_TEST_USER_EMAIL` (default `tester@localhost`), for probes and smoke tests:

```bash
curl -s -X POST http://localhost:3000/auth/local-login \
  -H 'content-type: application/json' -d '{"email":"tester@localhost"}' -c /tmp/tester.jar
curl -s -b /tmp/tester.jar http://localhost:3000/api/v1/me
```

That session is refused by every operator route, so a probe cannot exercise operator-only paths by accident. The address must not appear in `OPERATOR_EMAILS`; the server refuses to start if it does. See [Authentication: Local Dev Mode](authentication.md#local-dev-mode-auth_modelocal).

---

## Single-Container Production (`docker run`)

For a single-node server with external Postgres 16 (or SQLite on `/data/curio.db`) behind a TLS reverse proxy:

```bash
docker run -d --name curio --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
  -e BASE_URL=https://curio.example.com \
  -e RENDER_ORIGIN=https://render.curio.example.com \
  -e DATABASE_URL="postgres://curio_app:<app-password>@db-host:5432/curio" \
  -e DATABASE_MIGRATE_URL="postgres://curio:<owner-password>@db-host:5432/curio" \
  -e SESSION_SECRET="$(openssl rand -base64 32)" \
  -e AUTH_MODE=oidc \
  -e OIDC_ISSUER=https://your-org.okta.com/oauth2/default \
  -e OIDC_CLIENT_ID=your-client-id \
  -e OIDC_CLIENT_SECRET=your-client-secret \
  -e OPERATOR_EMAILS=you@example.com \
  -v curio-data:/data \
  ghcr.io/zazathomas/curio:latest
```

> Use `--env-file /etc/curio/curio.env` instead of inline `-e` flags for secrets on shared hosts. If you omit `DATABASE_URL` and set `SQLITE_PATH=/data/curio.db`, Curio runs against SQLite on the `/data` volume.

---

## Request limits & compression

Every JSON/form route is body-limited before anything is parsed (`413 payload_too_large` with the limit and the observed `Content-Length`; chunked uploads are cut off at the limit): artifact create/update/patch/fork/proposal bodies get `MAX_CONTENT_BYTES` + 2 MiB, asset uploads `MAX_ASSET_BYTES` + 1 MiB, storage writes `MAX_STORAGE_VALUE_BYTES` + 256 KiB, and everything else under `/api`, `/auth`, `/oauth`, `/scim` and `/admin` 1 MiB. `/mcp` has its own 12 MiB JSON-RPC cap. Set the same or larger limits at the proxy (`client_max_body_size` in nginx) so the proxy's error does not mask Curio's.

Responses over 1 KiB with a compressible content type (JSON, HTML, JS, CSS, SVG, NDJSON) are gzip/deflate compressed when the client sends `Accept-Encoding`; event streams and `Cache-Control: no-transform` responses never are. If your proxy already compresses, leave it on — Curio's `Content-Encoding` header makes the proxy skip double compression.

## Reverse Proxy & `RENDER_ORIGIN` Requirements

Terminate TLS in Caddy, Traefik, Nginx, or Envoy Gateway for **two distinct hostnames** pointing at port `3000`:
- `BASE_URL=https://curio.example.com` (app UI, REST API, `/mcp`, `/oauth/*`, WebSockets)
- `RENDER_ORIGIN=https://render.curio.example.com` (sandboxed HTML/React frames, `/vendor/*`, `/assets/*` only — `/api`, `/auth`, and `/mcp` return 404 there and no cookies are ever set)

Make sure your reverse proxy:
- Forwards WebSocket upgrades (`Upgrade` / `Connection`) for `/ws/collab/:slug` while preserving the browser's `Origin` header.
- Disables response buffering for SSE (`/api/artifacts/:slug/events`).
- Preserves the `X-Curio-Mcp-Session: not-found` response header for 2025-era MCP session recovery. Keep ClientIP affinity for multi-request legacy sessions when running multiple replicas; 2026-07-28 MCP requests are per-request and need no sticky routing.

---

## Docker Compose — SQLite (`docker-compose.sqlite.yml`)

Best for single-node teams that want the isolated no-network `export-worker` without managing a separate database server.

Create a `.env` file from the tracked [`.env.example`](../.env.example) template (never commit `.env`) and fill in the empty `SESSION_SECRET`:

```bash
cp .env.example .env
chmod 600 .env
SESSION_SECRET="$(openssl rand -base64 32)"
(umask 077; sed -e "s|^SESSION_SECRET=.*|SESSION_SECRET=${SESSION_SECRET}|" .env > .env.tmp)
mv .env.tmp .env
unset SESSION_SECRET
```

The template leaves required secrets empty so Compose refuses an unedited `.env`, and lists commonly used optional settings (SMTP, OIDC, capabilities, S3/RustFS) as comments. The empty `POSTGRES_*` keys are only used by the Postgres stack.

Start the stack and verify readiness:

```bash
docker compose -f docker-compose.sqlite.yml up -d
docker compose -f docker-compose.sqlite.yml ps
curl -sf http://127.0.0.1:3000/readyz
```

Useful commands:
- **Logs**: `docker compose -f docker-compose.sqlite.yml logs -f app export-worker`
- **Upgrade**: `docker compose -f docker-compose.sqlite.yml pull && docker compose -f docker-compose.sqlite.yml up -d`

> **Upgrading from an earlier Compose file:** settings already in `.env` or your deploying shell that Compose previously ignored now reach the `app` container and take effect (for example `LOG_LEVEL`, `CAP_*`, `MAX_*`, `AWS_ACCESS_KEY_ID`). Review `.env` before upgrading; `docker compose -f docker-compose.sqlite.yml config --environment` shows the variables Compose will interpolate, but it prints secrets (and your full shell environment), so do not share its output.

### SQLite durability

SQLite runs in WAL mode with a 5 s busy timeout. The server also:

- Folds the WAL back into the main file (`wal_checkpoint(TRUNCATE)`) on graceful shutdown, so a stopped container leaves one self-contained `curio.db` on the volume. Always stop the stack with `docker compose down` (or `SIGTERM`), not `kill -9`, before copying or swapping the file.
- Runs `PRAGMA quick_check` at startup and refuses to start on a structurally damaged file, printing the repair steps. `SQLITE_STARTUP_CHECK=false` bypasses this for emergencies.
- Remembers any `SQLITE_CORRUPT` error from a live query and reports `{"checks":{"database":"corrupt"}}` with `503` on `/readyz` from then on, so an orchestrator pulls the instance instead of serving errors on the affected tables. `GET /api/v1/admin/db/health` (operator) runs a fresh `quick_check` on demand.

**Keep the database on a Docker named volume, not a bind mount.** Bind mounts through Docker Desktop's file sharing on macOS and Windows do not implement the POSIX locking and `fsync` guarantees SQLite's WAL relies on; a restart while a write is in flight can leave a torn page. `docker-compose.sqlite.yml` uses a named volume for this reason. If you must bind-mount (for example a Linux host path), keep it on a local filesystem, never NFS/SMB.

**Backups.** `POST /api/v1/admin/db/backup` (operator session or `admin`-scoped token) writes a consistent online copy with SQLite's backup API into `BACKUP_DIR` (default `<SQLITE_PATH dir>/backups`) as `curio-<timestamp>.db`, `0600`, while the server keeps serving; the response carries the path and size, and an `admin.database_backup` audit row is written. Copy that file off the host; it is a normal SQLite database you can open directly. Assets live outside the database (`ASSETS_DIR` or S3) and need their own copy.

```bash
curl -sf -X POST -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3000/api/v1/admin/db/backup
# {"path":"/data/backups/curio-2026-12-06T10-11-12-345Z.db","bytes":29138944,"duration_ms":212,"created_at":...}
```

**Repairing a damaged file** (what the startup error tells you to do): stop every writer, keep a copy of the original, rebuild with `sqlite3 curio.db ".recover" | sqlite3 curio.recovered.db`, compare per-table row counts between the two, inspect any `lost_and_found*` tables (rows from pages no live table references, typically already-deleted data), then swap the rebuilt file in and delete stale `-wal`/`-shm` files before starting.

---

## Docker Compose — Postgres 16 (`docker-compose.yml`)

Recommended for multi-user team deployments. Runs `app`, `postgres:16`, and the no-network `export-worker`.

Create a `.env` file alongside `docker-compose.yml` from the tracked [`.env.example`](../.env.example) template (never commit `.env`) and fill in the empty `SESSION_SECRET`, `POSTGRES_PASSWORD`, and `POSTGRES_APP_PASSWORD`:

```bash
cp .env.example .env
chmod 600 .env
SESSION_SECRET="$(openssl rand -base64 32)"
POSTGRES_PASSWORD="$(openssl rand -hex 24)"
POSTGRES_APP_PASSWORD="$(openssl rand -hex 24)"
(umask 077; sed \
  -e "s|^SESSION_SECRET=.*|SESSION_SECRET=${SESSION_SECRET}|" \
  -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=${POSTGRES_PASSWORD}|" \
  -e "s|^POSTGRES_APP_PASSWORD=.*|POSTGRES_APP_PASSWORD=${POSTGRES_APP_PASSWORD}|" \
  .env > .env.tmp)
mv .env.tmp .env
unset SESSION_SECRET POSTGRES_PASSWORD POSTGRES_APP_PASSWORD
```

The template leaves required secrets empty so Compose refuses an unedited `.env`, and lists commonly used optional settings (SMTP, OIDC, capabilities, S3/RustFS) as comments.

Start the stack (both `app` and `export-worker` pull `ghcr.io/zazathomas/curio:latest`) and verify health:

```bash
docker compose up -d
docker compose ps
curl -sf http://127.0.0.1:3000/readyz
```

Useful day-2 commands:
- **Logs**: `docker compose logs -f app export-worker`
- **Upgrade**: `docker compose pull && docker compose up -d` (migrations run automatically via `DATABASE_MIGRATE_URL`)
- **Local dev with Mailpit**: `docker compose -f docker-compose.dev.yml up --build` (Mailpit UI at `http://localhost:8025`)

> **Upgrading from an earlier Compose file:** settings already in `.env` or your deploying shell that Compose previously ignored now reach the `app` container and take effect (for example `LOG_LEVEL`, `CAP_*`, `MAX_*`, `AWS_ACCESS_KEY_ID`). Review `.env` before upgrading; `docker compose config --environment` shows the variables Compose will interpolate, but it prints secrets (and your full shell environment), so do not share its output.

Key production hardening built into `docker-compose.yml`:
- **Least-privilege Postgres roles (`AD-3`)**: `DATABASE_MIGRATE_URL` connects as the schema owner (`curio`) for DDL; `DATABASE_URL` connects as `curio_app`, which holds `INSERT` and `SELECT` only on `audit_log`.
- **Isolated export worker (`EX-2`)**: `export-worker` runs with `network_mode: none`, `read_only: true`, `cap_drop: [ALL]`, `mem_limit: 512m`, communicating via `/data/export-queue`.

---

## Docker Compose — Optional S3 Storage with RustFS (`docker-compose.s3-rustfs.yml`)

`docker-compose.s3-rustfs.yml` is an overlay that adds **RustFS** (`rustfs/rustfs:latest`, S3-compatible object storage) and configures Curio with `ASSET_STORE=s3`, `S3_ENDPOINT=http://rustfs:9000`, and `S3_FORCE_PATH_STYLE=true`. It works with either the Postgres or SQLite stack.

Add RustFS credentials to `.env` (avoid `/` in `RUSTFS_ACCESS_KEY`):

```bash
cat >> .env <<EOF
RUSTFS_ACCESS_KEY=curioadmin
RUSTFS_SECRET_KEY=$(openssl rand -hex 24)
S3_BUCKET=curio-assets
EOF
```

Start with **Postgres + RustFS**:

```bash
docker compose -f docker-compose.yml -f docker-compose.s3-rustfs.yml up -d
```

Or with **SQLite + RustFS**:

```bash
docker compose -f docker-compose.sqlite.yml -f docker-compose.s3-rustfs.yml up -d
```

First-time setup:
1. Open the RustFS Console at `http://127.0.0.1:9001` (bound to loopback only; S3 API on `:9000` stays internal to the Compose network).
2. Sign in with `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY` and create the bucket matching `S3_BUCKET` (default `curio-assets`).

---

## Kubernetes (Helm Chart)

### Create the Secret

The chart injects `secrets.existingSecret` via `envFrom`. Create it in your target namespace (or via External Secrets / Sealed Secrets):

```bash
kubectl create namespace curio

kubectl -n curio create secret generic curio-secrets \
  --from-literal=SESSION_SECRET="$(openssl rand -base64 32)" \
  --from-literal=DATABASE_URL="postgres://curio_app:<app-password>@pg.internal:5432/curio" \
  --from-literal=DATABASE_MIGRATE_URL="postgres://curio:<owner-password>@pg.internal:5432/curio" \
  --from-literal=OIDC_CLIENT_SECRET="<oidc-secret>" \
  --from-literal=SMTP_PASSWORD="<smtp-password>"
```

### Install or Upgrade with `values-prod.yaml`

Create a `values-prod.yaml` overriding image, URLs, auth mode, and ingress:

```yaml
image:
  repository: ghcr.io/zazathomas/curio
  tag: "latest"

urls:
  base: https://curio.example.com
  renderOrigin: https://render.curio.example.com
  operatorEmails: "ops@example.com"

config:
  authMode: oidc
  assetStore: s3
  s3Bucket: curio-assets
  s3Region: us-east-1

extraEnv:
  - name: OIDC_ISSUER
    value: https://your-org.okta.com/oauth2/default
  - name: OIDC_CLIENT_ID
    value: your-client-id

secrets:
  existingSecret: curio-secrets

ingress:
  base:
    enabled: true
    host: curio.example.com
  renderOrigin:
    enabled: true
    host: render.curio.example.com
```

Deploy and verify the rollout:

```bash
helm upgrade --install curio charts/curio \
  --namespace curio \
  -f values-prod.yaml

kubectl -n curio rollout status deploy/curio
kubectl -n curio rollout status deploy/curio-export-worker
```

The chart is also published to GHCR as an OCI artifact at
`oci://ghcr.io/zazathomas/charts/curio`. On each `main` push, its chart version is
`<Chart.yaml version>-main.<run-number>` and its `appVersion` is `main`. The image is
published with a `main` tag as well as `latest` and `sha-*` tags. A `vX.Y.Z` release
publishes chart version `X.Y.Z` and uses the same image tag. Helm OCI chart versions
must be SemVer, so the chart version includes the branch name and a unique run number.

Install a published version by replacing the example version with the desired chart
version:

```bash
helm upgrade --install curio oci://ghcr.io/zazathomas/charts/curio \
  --version 1.0.1 \
  --namespace curio \
  -f values-prod.yaml
```

### Optional Native Tailscale Sidecar (Kubernetes 1.29+)

To enable the Kubernetes 1.29+ native **Tailscale sidecar** for `AUTH_MODE=plugin` + `AUTH_PLUGIN=tailscale`:

```bash
kubectl -n curio create secret generic tailscale-auth \
  --from-literal=TS_AUTHKEY="tskey-auth-..."

helm upgrade --install curio charts/curio \
  --namespace curio \
  -f values-prod.yaml \
  --set tailscale.enabled=true \
  --set tailscale.authKeySecret=tailscale-auth \
  --set config.authMode=plugin \
  --set config.authPlugin=tailscale
```

Validate chart templates and security assertions locally anytime with `./scripts/helm-verify.sh`.

---

## Opt-in Visual Inspection Worker

`curio_inspect` is **off by default**. Nothing runs, no worker is deployed and no scope is implied by existing tokens until an operator explicitly enables it. The server only validates/bounds a request, writes a private render package to a shared queue directory, and waits for the separate inspection worker. The worker runs Chromium with its sandbox enabled against an in-memory, opaque-origin `sandbox="allow-scripts"` document, with no network access, no database, no secrets and no artifact credentials. No images are persisted; only optional sanitized summaries are retained.

### Prerequisites

- Share **only** `/data/inspection-queue`. Never mount the server's entire `/data` volume into the inspection worker: it may contain SQLite, assets and export files. Compose mounts a dedicated `curio-inspection-queue` volume at that path on both services. Helm requires `persistence.enabled=true`; the server mounts the data PVC at `/data`, but the worker mounts only its `inspection-queue` subPath at `inspectionWorker.queueDir: /data/inspection-queue`.
- A host kernel/container runtime that allows **unprivileged user namespaces** for Chromium's non-root sandbox. Hosts that do not (or a missing Chromium binary) fail closed with `isolation_unavailable` or `inspector_unavailable`; Curio never falls back to `--no-sandbox` or a privileged container.
- The private queue contains sensitive render inputs; exclude it from backups. Before writing even a temporary result, the worker encrypts it as compact JWE (ECDH-ES/A256GCM) to a fresh per-job public key. Only the waiting server request holds the non-exportable private key. A restart loses that reply; retry with a new job. Upgrade the worker and server together: unkeyed jobs cannot render and plaintext replies are rejected.
- The baked image contains Chromium at `/usr/bin/chromium` (with `chromium-sandbox`) and the inspection worker at `/app/inspection-worker/dist/index.js`. Keep the image’s `dumb-init` entrypoint to reap browser processes.
- Docker Compose mounts the default-deny seccomp profile in [`docker/inspection-seccomp.json`](../docker/inspection-seccomp.json). It is derived from Docker Engine/Moby's default seccomp profile ([`profiles/seccomp/default.json`](https://github.com/moby/moby/blob/master/profiles/seccomp/default.json), Apache-2.0), with narrow additional allow rules for the syscalls Chromium's unprivileged user-namespace sandbox uses (`clone`, `unshare`, and `chroot`). Everything not listed remains `SCMP_ACT_ERRNO`; `clone3` returns `ENOSYS` so Chromium falls back to `clone`. Keep this profile default-deny and never replace it with `seccomp=unconfined`.
- Migration `0044_automated_inspection_summaries` (additive, SQLite and Postgres) runs automatically at startup for the summary schema.

### Enable with Docker Compose

The Postgres and SQLite Compose files include an `inspection-worker` service under the `inspection` profile:

```bash
INSPECTION_ENABLED=true docker compose --profile inspection up -d
# or with the SQLite stack:
INSPECTION_ENABLED=true docker compose -f docker-compose.sqlite.yml --profile inspection up -d
```

The server receives `INSPECTION_ENABLED=true` and `INSPECTION_QUEUE_DIR=/data/inspection-queue`. For automatic post-publish inspection also set `INSPECTION_STORE_SUMMARIES=true` and `INSPECTION_AUTO_PUBLISH=true`; both default to false and the server rejects automatic inspection without summary storage. The worker runs with `network_mode: none`, `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`, `--user 1000:1000` (non-root), a read-only root filesystem, bounded `/tmp` and `/dev/shm`, and only the inspection queue volume mounted. Never run it with `--privileged` or disable the Chromium sandbox.

### Enable with Helm

**Prerequisite:** the cluster CNI must enforce Kubernetes NetworkPolicy for ingress and egress on every eligible node and IP family. The API accepting a policy, a successful rollout and the Docker smoke test do not prove enforcement. Complete the [in-cluster isolation gate](#in-cluster-isolation-gate) **before** enabling inspection. The following values enable the server and worker together:

```yaml
persistence:
  enabled: true
inspectionWorker:
  enabled: true
  # Mandatory; enabling the worker with networkPolicy.enabled=false fails the render.
  networkPolicy:
    enabled: true
```

```bash
helm upgrade --install curio charts/curio --namespace curio \
  -f values-prod.yaml --set inspectionWorker.enabled=true
kubectl -n curio rollout status deploy/curio-inspection-worker
```

The chart creates a dedicated Deployment with no ServiceAccount token, no Secret/ConfigMap environment, and an always-on deny-all NetworkPolicy. It runs as UID/GID 1000 with `privileged: false`, `allowPrivilegeEscalation: false`, all capabilities dropped, a read-only root filesystem, and `seccompProfile.type: RuntimeDefault`. The server ConfigMap sets `INSPECTION_ENABLED=true`. To opt in to automatic post-publish inspection, set `inspectionWorker.storeSummaries=true` and `inspectionWorker.autoPublish=true`. Both default to false, apply only to the server, and the chart rejects auto-publish without summary storage.

Helm user-namespace prerequisites:

- Every node that can schedule the inspection worker must run a kernel and CRI/container runtime that permits **unprivileged user namespaces** for UID 1000. Chromium's non-root sandbox creates a user namespace and then `chroot`s inside it; it needs the node's seccomp policy to allow `clone`/`unshare`/`chroot` and must not be blocked by host policy such as Debian/Ubuntu's `kernel.unprivileged_userns_clone=0` or AppArmor's `kernel.apparmor_restrict_unprivileged_userns` restriction.
- The chart relies on `RuntimeDefault` seccomp, which must not narrow those namespace syscalls further. On clusters using pod user namespaces or a dedicated runtime class, schedule the worker on nodes/runtimes that support nested unprivileged user namespaces (for example a runtime configured with `hostUsers: false` support where applicable) and verify the capture path on that node.
- Nodes that cannot satisfy these prerequisites fail closed with `isolation_unavailable`; do not work around it with `--no-sandbox`, `privileged: true`, or `seccompProfile.type: Unconfined`.

### In-cluster isolation gate

1. Keep the live release disabled. Render the proposed release locally with `helm template curio charts/curio -n curio -f values-prod.yaml --set inspectionWorker.enabled=true --show-only templates/networkpolicy-inspection-worker.yaml --show-only templates/deployment-inspection-worker.yaml`. In the target namespace, install **only** a temporary copy of the rendered deny-all policy under a distinct name. Keep its selector unchanged. Review `kubectl -n curio get networkpolicy -o yaml` and CNI/cluster-wide rules. Kubernetes allows are additive: **fail** if any other policy grants worker egress (including DNS, namespace-wide `podSelector: {}` or a matching expression), or if effective enforcement is unknown.
2. Create a disposable probe Pod from the rendered Deployment's `spec.template`, not a running worker. Copy the template labels exactly, use the same namespace, service account, image, security context and scheduling constraints. Remove queue mounts, volumes and worker arguments; run only `node -e 'setInterval(() => {}, 60000)'` with no credentials. Verify the admitted pod's labels and CNI identity match the intended worker; reject injected proxies or extra interfaces. Use an otherwise equivalent allowed control pod on the same node with non-worker labels. Do not grant an exception to the worker.
3. Choose known listening, operator-controlled TCP endpoints: a different-node pod IP, a ClusterIP and an external IP. Use numeric addresses, not names; blocked DNS alone is not isolation. For each address and port run this probe with `pod` set first to the control, then the worker-identity pod, then the control again:

   ```bash
   kubectl -n curio exec "$pod" -- node -e '
     const [host, port] = process.argv.slice(1);
     const socket = require("node:net").connect(Number(port), host);
     socket.setTimeout(3000);
     socket.once("connect", () => { console.log("CONNECTED"); socket.destroy(); });
     socket.once("timeout", () => { console.log("TIMEOUT"); socket.destroy(); });
     socket.once("error", e => console.log(e.code));
   ' "$ip" "$port"
   ```

4. Both controls must print `CONNECTED`. Require the worker probe to time out or be rejected **and** confirm a matching deny in CNI flow logs/counters. Any worker connection, failed control, missing evidence or probe error blocks enablement. Check UDP DNS denial using the same identities and CNI telemetry; verify node-local and metadata paths are blocked separately by the CNI/host firewall where NetworkPolicy exempts them. Repeat for each eligible node pool and address family. An unenforced policy or an additional allow must fail this gate even if Docker passes.
5. Delete the disposable pods. Only after success, perform the Helm upgrade above, confirm the actual worker identity and chart deny-all policy match the tested ones, then remove the temporary policy. On failure keep inspection disabled and clean up the probes and temporary policy. Repeat before changes to the chart, network policies, CNI or node configuration.

### Verify, disable and clean up

Run the targeted **Docker-only** smoke test, which builds the image, checks the hardened flags, renders one synthetic HTML fixture with an external request, and asserts a real PNG plus `external_network_blocked` without printing content or image bytes:

```bash
./scripts/inspection-smoke.sh
```

To disable inspection, set `INSPECTION_ENABLED=false` (or `inspectionWorker.enabled=false`) and remove/stop the worker; the tool disappears from `tools/list`, manual inspection answers `worker_unavailable`, and existing checks/history are untouched. The queue directory contains only transient job/result files, removed on completion or stale cleanup; automated summaries expire after 30 days and are deleted with their artifact/version. Manual inspections persist no image bytes.

Inspection is independent of **Checks**: it never records a browser check, never gates merge or sharing, and does not certify external hosts or browsers. See [Visual inspection](agents.md#visual-inspection-curio_inspect) for client scope, quotas and review guidance.

## Optional Enterprise Features & Monitoring

- **In-artifact AI (`ai.complete`)**:  `CAP_AI_COMPLETE=true`, `MODEL_BASE_URL`, `MODEL_API_KEY`, `MODEL_MODEL`, `USER_DAILY_TOKENS=200000`, `ALLOW_VIEWER_BYOK=false`.
- **View-time MCP connectors & Living Dashboards**: `CAP_CONNECTORS=true`, `REFRESH_MIN_INTERVAL_SECONDS=60`, `REFRESH_SCHEDULER_ENABLED=true`. Register upstream connectors in **Operator → MCP connectors**.
- **S3 asset offload**: `ASSET_STORE=s3`, `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_PREFIX`, `S3_FORCE_PATH_STYLE`.
- **Retention, Legal Hold & Secret Scanning**: `RETENTION_DAYS`, `RETENTION_PURGE_GRACE_DAYS=7` (live-configurable in **Operator → Policies**; owners can also permanently delete immediately), `SECRET_SCAN_MODE=block|warn|off`, `MAX_VERSIONS_PER_ARTIFACT` (default `25` when unset/`0`; per-artifact override `1–100`, ceiling `100`; values above `100` resolve to `100`), `MAX_STORAGE_VALUE_BYTES=262144` (256 KiB default, ceiling 1 MiB).
- **Version storage growth**: Each retained version stores its full source (plus compiled bundles for React artifacts), so raising `MAX_VERSIONS_PER_ARTIFACT` or an artifact's `max_versions` grows the database and asset volume roughly linearly—size persistent volumes for the retained history you configure.
- **Workspace Branding**: `BRAND_NAME`, `BRAND_BANNER_TEXT`, `BRAND_BANNER_TONE=neutral|info|warning`, `BRAND_LOGO_URL`, `BRAND_FAVICON_URL` (defaults to the Layered Artifacts `/favicon.svg`).
- **Health & Metrics**: `/healthz`, `/readyz`, and `/.well-known/security.txt` are unauthenticated. `GET /metrics` (Prometheus) is served only when the request arrives over a loopback socket or from an authenticated operator; see [Metrics access](#metrics-access) below.

### Metrics access

`GET /metrics` answers two kinds of callers and returns `404 {"error":"not_found"}` to everyone else, so the endpoint is not disclosed to anonymous or regular users:

- A request whose TCP socket peer is loopback (`127.0.0.0/8`, `::1`). This covers a scrape agent on the same host. The peer address comes from the socket itself; `X-Forwarded-For` and `Host` are never consulted, so a remote client cannot claim to be local.
- An authenticated operator: a browser session for an account in `OPERATOR_EMAILS`, or an API token that belongs to such an account and carries the `admin` scope. An operator's default token (`curio:read`, `curio:write`, `curio:export`) is refused like any other token.

A Prometheus that reaches Curio through a reverse proxy, a Kubernetes Service, or any other non-loopback path is not a loopback peer. Run the scraper on the server host, or give it an operator token with the `admin` scope and configure `authorization` in the scrape config.

---

## Operator Runbook

### Un-delete a soft-deleted artifact

Deleting an artifact is a soft delete. Links and grants stop working immediately, but the row, its versions, comments, grants, and assets stay in place until the retention sweep purges it once `purge_after` passes (`RETENTION_PURGE_GRACE_DAYS`, default 7 days; 30 days after an operator takedown). Until then an operator can bring it back:

```bash
curl -sf -X POST -H "Authorization: Bearer ${CURIO_ADMIN_TOKEN}" \
  https://curio.example.com/api/v1/admin/artifacts/<slug>/restore
# {"slug":"<slug>","restored":true,"owner_id":"...","deleted_at":1733097600000,"purge_after":1733702400000}
```

The call clears `deleted_at` and `purge_after`; the slug, owner, versions, and grants are unchanged, so existing links work again. It requires an operator account and, for an API token, the `admin` scope, and it writes an `admin.artifact_restored` audit entry. Responses: `404 not_found` for an unknown or already-purged slug, `409 not_deleted` for an artifact that is live, and `409 grace_window_expired` once the window has elapsed even if the sweep has not run yet. Once the sweep has purged the artifact there is no restore path; recover it from a database backup.

### The audit chain reports `ok: false`

`GET /api/v1/admin/audit/verify` (or **Verify chain** in `/admin`) walks the `audit_log` table and checks every row's `prev_hash` against the SHA-256 of the row before it. A `true` result means the chain is intact. A `false` result means at least one row does not match the hash of the row before it: a row was modified or deleted after the fact, inserted outside the serialized writer, or hashed under a different serialization.

```json
{"ok":false,"rows":1420,"first_bad_id":1311,"expected_prev_hash":"…","actual_prev_hash":"…","chain_head":"…"}
```

When this happens:

1. **Identify the first bad row.** `first_bad_id` is the first row whose `prev_hash` does not match; `expected_prev_hash` is what it should have been and `actual_prev_hash` is what it holds. `chain_head` is the hash of the last good row. Keep the whole response.
2. **Pull the surrounding rows.** Open **Operator → Audit log** around that id, or call `GET /api/v1/admin/audit?before_id=<first_bad_id + 1>&limit=50`. Export the log with `GET /api/v1/admin/audit/export` and store the file together with its `X-Curio-Chain-Head` header.
3. **Determine whether the break predates a restore.** Find the most recent `admin.artifact_restored` entry, if any. If its id is above `first_bad_id`, the chain was already broken before that un-delete ran, so the un-delete did not cause it. If it is below `first_bad_id`, the break happened after a restore and the rows between the two ids show what else ran in that window. If there is no such entry, an un-delete is not involved. Make the same comparison against any database restore from backup in your database logs.
4. **Never edit audit rows.** Do not correct `prev_hash`, delete the bad rows, or re-insert the JSONL export. On Postgres the application role holds only `INSERT` and `SELECT` on `audit_log` for this reason, and any in-place change destroys the evidence and breaks the chain again. New rows keep being appended after the bad row, so verification keeps reporting the same `first_bad_id`; that is expected and is not a second break.
5. **Record an incident.** Open an incident record with the verification response, the exported file and its chain head, the ids and timestamps of the rows around the break, and what step 3 established. Treat the span from `first_bad_id` onward as unverified evidence until the cause is found, and review the rows in that span against application logs before relying on them.

# Production Readiness Guide

This guide covers the controls, infrastructure configuration, and verification gates required before running Curio in production.

## Table of Contents

- [Origin & Sandbox Isolation](#origin--sandbox-isolation)
- [Database & Audit Log Hardening (Postgres 16)](#database--audit-log-hardening-postgres-16)
- [Authentication, Secrets & Governance](#authentication-secrets--governance)
- [Assets, Exports & Multi-Replica Readiness](#assets-exports--multi-replica-readiness)
- [Bounded Work and MCP State](#bounded-work-and-mcp-state)
- [Visual Inspection Hardening](#visual-inspection-hardening)
- [Portable Archives](#portable-archives)
- [Branding, Monitoring & Operations](#branding-monitoring--operations)
- [Pre-Launch Verification Gate](#pre-launch-verification-gate)

---

## Origin & Sandbox Isolation

1. **Configure two distinct HTTPS origins**:
   - `BASE_URL=https://curio.example.com` — app shell, REST `/api/v1/*`, `/mcp`, `/oauth/*`, `/auth/*`, `/ws/collab/*`.
   - `RENDER_ORIGIN=https://render.curio.example.com` — isolated render host serving only `/r/*`, `/vendor/*`, and `/assets/*`.
   - Never put `RENDER_ORIGIN` behind an auth gateway or share session cookies across the two hosts.
2. **Verify headers on both origins**:
   - `RENDER_ORIGIN` rejects `/api/*`, `/auth/*`, and `/mcp` with `404`.
   - `/r/*` requires a valid short-lived HMAC render token and sets `Content-Security-Policy: default-src 'none'; ...; connect-src 'none'`.
   - Raw downloads always include `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.
3. **Keep `CDN_ALLOWLIST` empty** unless your deployment intentionally permits external script/style origins. Curio ships React, Recharts, Chart.js, D3, Lucide, Mermaid, KaTeX, Highlight.js, and Tailwind locally.

---

## Database & Audit Log Hardening (Postgres 16)

Use **Postgres 16** for production (SQLite is for single-node local or small-team use).

1. **Separate migration and runtime credentials**:
   - `DATABASE_MIGRATE_URL` — owner role used only to run additive migrations at startup.
   - `DATABASE_URL` — least-privilege application role with `INSERT` and `SELECT` **only** on `audit_log` (no `UPDATE` or `DELETE` privileges, enforced by migration `0015_audit_role_privileges.sql`).
2. **Verify migrations and privileges** before cutover:
   ```bash
   TEST_DATABASE_URL="postgres://curio:...@host:5432/curio_staging" pnpm vitest run \
     apps/server/test/migrations.test.ts \
     apps/server/test/audit-privileges.test.ts
   ```
3. **Backups & retention**:
   - Enable point-in-time recovery (PITR) on Postgres. On SQLite, schedule `POST /api/v1/admin/db/backup` (online, consistent, written to `BACKUP_DIR`) and ship the files off-host; keep the database on a named volume (see [SQLite durability](deployment.md#sqlite-durability)).
   - Configure `RETENTION_DAYS` and `RETENTION_PURGE_GRACE_DAYS` (default `7`, live-configurable in **Operator → Policies**). Artifacts with `legal_hold = true` are always skipped by retention sweeps and manual permanent deletes.
   - Default per-artifact version cap is **25** (configurable per artifact from `1` to `100`, absolute ceiling `100`; operator policy values above the ceiling resolve to `100`). Lowering a cap below existing versions requires explicit truncation confirmation, and a `legal_hold` refuses any lowering that would delete versions.

---

## Authentication, Secrets & Governance

1. **Disable local auth**:
   - Never run `AUTH_MODE=local` or `LOCAL_DEV_AUTO_LOGIN=true` in production (Curio refuses to start if `LOCAL_DEV_AUTO_LOGIN=true` on a non-loopback host).
   - Sign-in and invite links never reach stdout or the structured log. Where SMTP is not configured (local and evaluation setups only), messages are spooled as `0600` JSON files in the owner-only local mail sink (`EMAIL_SINK_DIR`, by default a `mail/` directory beside `ASSETS_DIR`); production modes still refuse to start without SMTP.
   - Use `AUTH_MODE=oidc`, `AUTH_MODE=magic_link` (with `SMTP_*`), `AUTH_MODE=hybrid`, or `AUTH_MODE=plugin` (Tailscale `WhoIs` / Aperture / Gateway JWKS with `TRUSTED_PROXY_CIDRS` or `TRUSTED_GATEWAY_TAGS`).
2. **Generate a strong `SESSION_SECRET`**:
   ```bash
   openssl rand -hex 32
   ```
   Store it in your secret manager (Kubernetes Secret, Vault, AWS/GCP Secrets Manager). Rotating it invalidates existing browser sessions cleanly.
3. **Assign operators**:
   - Set `OPERATOR_EMAILS=ops1@example.com,ops2@example.com`. Only operator accounts can access `/admin`, mint `admin`-scoped tokens, update runtime policies, or inspect the audit log.
4. **Secret scanning**:
   - Keep `SECRET_SCAN_MODE=block` (default) so artifacts and edit proposals containing leaked cloud keys or tokens are rejected before storage.
5. **Proposal lock & roles**:
   - Roles follow `viewer < contributor < editor < co_owner == owner`.
   - Editors and agents with edit permission edit directly by default unless an owner/co-owner enables **Require proposals for edits** (`agent_proposal_lock`), which stages all agent and non-owner editor edits for owner/co-owner review.

---

## Assets, Exports & Multi-Replica Readiness

1. **Shared asset storage**:
   - For multi-replica deployments, set `ASSET_STORE=s3` with `S3_BUCKET`, `S3_REGION` (and `S3_ENDPOINT` / `S3_FORCE_PATH_STYLE` for S3-compatible stores).
   - Uploaded images are magic-byte sniffed and re-encoded via `sharp` (SVGs are sanitized); external shares and public links are blocked while any asset has `scan_state !== "clean"`.
2. **No-network export worker**:
   - Run `apps/export-worker` in a separate container with **egress disabled** (`EXPORT_WORKER_MODE=queue`, shared `EXPORT_QUEUE_DIR` volume).
   - Tune `EXPORT_WORKER_TIMEOUT_MS` (default `30000`) and `EXPORT_WORKER_MAX_MEMORY_MB` (default `512`).
   - Bulk export (`POST /api/v1/exports/bulk`) pages through the whole authorized scope and refuses with `413 payload_too_large` above 200 downloadable artifacts (`{ limit: 200, observed }`) instead of returning a partial archive; the 64 MiB raw input cap still applies.
3. **Helm chart validation (Kubernetes)**:
   ```bash
   ./scripts/helm-verify.sh
   ```
   Confirms hardened security contexts (`runAsNonRoot`, read-only root filesystem, dropped capabilities), no-egress NetworkPolicy on the export worker, dual-host ingress, and native Kubernetes 1.29+ sidecars if Tailscale is enabled.

---

## Bounded Work and MCP State

Every costly lane, every 2025-era MCP session and every MCP subscription is admitted against a **per-process** bound. The defaults are conservative for one modest server process; a deployment's capacity is the sum over replicas, not a cluster-wide quota.

| Control | Default (per process) | Refusal |
|---|---|---|
| Export lane (including portable import/export) | 4 concurrent, 8 queued, 15 s wait | `503 work_overloaded`, `Retry-After: 5` |
| Transpile lane | 4 concurrent, 16 queued, 10 s wait | `503 work_overloaded`, `Retry-After: 2` |
| AI lane | 8 concurrent, 8 queued, 10 s wait | `503 work_overloaded`, `Retry-After: 5` |
| Connector lane | 8 concurrent, 16 queued, 10 s wait | `503 work_overloaded`, `Retry-After: 5` |
| Export queue files | 64 jobs / 256 MiB in `EXPORT_QUEUE_DIR` | `503 work_overloaded`, `reason: queue_full` |
| Inspection queue (when enabled) | 32 jobs / 128 MiB shared queue, 8 in-flight per user, 4 per credential, 8 concurrent / 16 waiting per process, 10 s wait grace | `429` / `503` with `Retry-After: 5` |
| MCP sessions (2025-era) | 1,000 per replica, 50 per principal, 30 min TTL, 60 s sweep | `503` (replica) / `429` (principal), `Retry-After: 5` |
| MCP subscriptions | 500 per artifact, 25 per principal, 2,000 per replica | JSON-RPC `-32002`, `retryable: true` |

- **Export worker** still enforces `EXPORT_WORKER_TIMEOUT_MS` (default `30000`) and `EXPORT_WORKER_MAX_MEMORY_MB` (default `512`). The lane bounds queueing; it does not replace the worker's own caps.
- **Bulk export** keeps its 200-artifact ceiling, 64 MiB raw-input cap, 16 MiB inlined-asset cap and final `MAX_DOWNLOAD_BYTES` check. Version reads are batched in chunks of 50 with an 8 MiB payload budget; a single larger version is read alone.
- **Legacy sessions are ephemeral.** 2025-era MCP sessions (`initialize` + `Mcp-Session-Id`) are per replica. A replacement replica answers a marked 404 (`X-Curio-Mcp-Session: not-found`) and the connector re-initializes, replays authorized subscriptions and reopens the stream. Keep ClientIP affinity on the server Service (the chart sets it when replicas are greater than one or autoscaling is enabled) for multi-request session continuity: without affinity or equivalent sticky routing, a later request can land on another replica, forcing a handshake and losing in-flight server requests from the old session. During drain, new sessions and stale session requests get `503` with `Retry-After`, so clients move elsewhere. 2026-07-28 MCP requests carry no session state and need no sticky routing; any replica can serve them.
- **Scale by adding replicas**, not by raising a lane's concurrency: each extra slot consumes process memory and upstream connections. Raising MCP caps raises retained state on every replica.
- **Metrics are per process.** Sum `curio_work_*` and `curio_mcp_*` across scraped replicas; see [monitoring.md](monitoring.md#bounded-work-and-mcp-session-metrics-phase-4) for names and starter alerts. A single `curio_mcp_session_recoveries_total` increment after a rollout is expected; a sustained rate is not.

## Visual Inspection Hardening

Visual inspection (`curio_inspect`) is **disabled by default** and requires explicit operator opt-in plus the `curio:inspect` scope. It is a separate offline Chromium worker, not a browser launched by the server.

1. **Isolation:** run the dedicated inspection worker/image (Compose `--profile inspection` or Helm `inspectionWorker.enabled=true`) with `network_mode: none` / mandatory deny-all NetworkPolicy, non-root user, read-only root filesystem, dropped capabilities, no-new-privileges, no ServiceAccount token or Secret/ConfigMap env, and only the private queue volume (`/data/inspection-queue`) mounted. Never add `--privileged` or `--no-sandbox`. Chromium's non-root sandbox requires unprivileged user namespaces on the host; incompatible hosts fail closed with `isolation_unavailable` rather than rendering unsandboxed.
2. **Content isolation:** the worker renders pinned snapshots from an in-memory allowlist inside an opaque-origin `sandbox="allow-scripts"` iframe with strict CSP and `connect-src 'none'`; external navigation, network, popups, downloads, clipboard, uploads and capabilities (`storage`, `ai.complete`, `connectors`, `downloads`) are disabled and reported in `capability_limitations`. Inputs are strict and bounded before execution/queueing, malformed or oversized jobs fail closed, and results are size-bounded and validated against the exact job/source digest before any pixels are returned.
3. **Permissions and data:** public-link visitors are denied; drafts require write authority and create no version; proposal sides never substitute live content for a pruned base; permission/credential revocation or source pruning during a job suppresses the result. No image bytes are stored in the database or logs; the audit row (`artifact.inspected`) is metadata-only and stored summaries (optional `INSPECTION_STORE_SUMMARIES`) contain only enums, bounded counts, identifiers and SHA-256 digests. Up to 4 summaries per exact `(artifact, version, content_sha256)` are retained for 30 days and swept.
4. **Separation from checks and sharing:** inspection results never become browser-check findings, never gate merge/share, and never change publication outcomes. Automatic post-publish inspection (`INSPECTION_AUTO_PUBLISH=true`, which the server refuses without `INSPECTION_STORE_SUMMARIES=true`) is asynchronous and best-effort. Do not present a successful capture as a pass verdict; `visual_judgment` is always `required` (or `not_available` on failure).
5. **Migration and verification:** migration `0044_automated_inspection_summaries` is additive for both SQLite and Postgres and runs automatically. `./scripts/inspection-smoke.sh` verifies the Docker image only (non-root hardening, `network_mode: none`, real PNG capture and `external_network_blocked`). For Helm, require a NetworkPolicy-enforcing CNI and complete the [in-cluster isolation gate](deployment.md#in-cluster-isolation-gate) before enabling inspection and after chart or network changes. Check for additive egress grants and prove denied outbound connections from the worker identity against reachable controls. If enforcement is uncertain, keep inspection disabled (`inspectionWorker.enabled=false` for Helm; `INSPECTION_ENABLED=false` and stop/remove the worker for Docker).

## Portable Archives

`POST /api/v1/artifacts/:slug/portable` (CLI: `curio-mcp export <slug> --out <file>`) writes one artifact as a bounded `curio.portable` v1 ZIP; `POST /api/v1/artifacts/import` (CLI: `curio-mcp import <file>`) creates a fresh private v1. Export needs live `download` rights and an `export`-scoped credential; `--history` and `--comments` are separate opt-ins, each authorized again, and a public-link artifact never exports comments.

- **What travels:** current open-format source, clean image assets, dependency pins as inert metadata, and optional archive-only history/comment records.
- **What stays behind:** grants, roles, capabilities, connector tools, storage, proposals, refresh schedules, checks, credentials, signed URLs and compiled JS. Import restores no privileges; the copy is owned by the caller and private.
- **Bounds:** 25 MiB wire and expanded; 256 entries; 128 source files/assets/dependency pins; 200 history or comment records; 1 MiB per record text; 512-character paths. Import enforces `MAX_DOWNLOAD_BYTES`, `MAX_USER_ASSET_BYTES`, destination secret scanning and path rules, and refuses without creating anything if any validation, re-encode, quota or hash check fails.
- **ZIP profile:** STORE-only, UTF-8 names, regular files, no directories/symlinks/encryption/data descriptors/comments/extra fields. The codec validates every header, offset, CRC and digest before exposing bytes.
- **Operations:** portable endpoints share the export admission lane but do not launch a worker. Enforce the smaller of 25 MiB and the deployment's `MAX_DOWNLOAD_BYTES` in both directions. Imports read the body after admission, with a 120-second upload deadline. The private copy, asset quota charge and audit append commit together. Archive history/comments are records only.

### Asset orphan cleanup

Apply migration `0040_asset_blob_candidates` before running the new server. All replicas sharing the asset store must use the same database and the same journal-aware release before cleanup. Give a deployment its own asset directory or S3 prefix. Do not share it with a different deployment's database.

The server inventories eligible candidates at startup and hourly. This is a database journal, **not** a filesystem or bucket crawl. It tracks staged writes and explicit removals after migration. It cannot discover historical untracked blobs. Failed or abandoned stages have a 24-hour grace period. A deliberate delete or purge can remove its own final reference immediately when there is no outstanding stage. Shared blobs and legal-hold references are protected.

As an operator, POST JSON to `/api/v1/admin/storage/orphans`. Start with `{"dry_run":true}` (also the default for `{}`). Inspect `eligible` and `bytes`, then send `{"dry_run":false}` to claim at most 50 candidates. Each claim rechecks references and coordinates with staging. Review `removed` and `failed`, repeat inventory, and investigate store errors before retrying. Apply runs are audited. Run cleanup during low traffic: each delete holds a database write transaction during one store call.

Before rollout, test replica replacement under load, then move a representative artifact to a separately administered instance. Verify its source hash, private access and offline images on the destination. Test malformed archives separately and confirm a refused import leaves no artifact or quota charge.

---

## Branding, Monitoring & Operations

1. **Workspace branding**:
   - Optional env vars or live runtime settings in **Operator → Workspace branding**: `BRAND_NAME`, `BRAND_BANNER_TEXT`, `BRAND_BANNER_TONE`, `BRAND_LOGO_URL`, and `BRAND_FAVICON_URL` (defaults to the Layered Artifacts `/favicon.svg`).
2. **Health & metrics endpoints**:
   - `GET /healthz` — liveness probe.
   - `GET /readyz` — readiness probe (checks database connectivity).
   - `GET /metrics` — Prometheus metrics.
   - `GET /.well-known/security.txt` — security contact metadata.
3. **Audit log integrity**:
   - Run `GET /api/v1/admin/audit/verify` (or click **Verify chain** in `/admin`) on a daily schedule to confirm the SHA-256 hash chain has zero gaps or tampering.
   - Export audit logs as JSONL via `GET /api/v1/admin/audit/export` to your SIEM.

---

## Pre-Launch Verification Gate

Run all four checks against the release commit before deploying:

```bash
pnpm typecheck
pnpm lint
pnpm test
TEST_DATABASE_URL="postgres://curio:curio@127.0.0.1:5432/curio_test" pnpm test
pnpm build
pnpm test:e2e
./scripts/helm-verify.sh
```

### Go / No-Go Checklist

- [ ] `BASE_URL` and `RENDER_ORIGIN` are distinct HTTPS origins with valid TLS certificates.
- [ ] `DATABASE_URL` uses the least-privilege app role; `DATABASE_MIGRATE_URL` runs migrations.
- [ ] `AUTH_MODE` is not `local` and `LOCAL_DEV_AUTO_LOGIN` is unset/`false`.
- [ ] `SESSION_SECRET` is a 32+ byte random secret managed outside source control.
- [ ] `OPERATOR_EMAILS` is configured and tested.
- [ ] `SECRET_SCAN_MODE=block` is active.
- [ ] Export worker runs with `EXPORT_WORKER_MODE=queue` and no outbound network access.
- [ ] Per-replica admission limits and `/metrics` alerts were reviewed; dashboards sum the `curio_work_*` and `curio_mcp_*` series across replicas.
- [ ] A portable export/import was verified against a separate destination.
- [ ] `ASSET_STORE=s3` (or shared persistent storage) is configured for multi-replica pods.
- [ ] `/healthz`, `/readyz`, `/metrics`, and daily `/api/v1/admin/audit/verify` alerts are wired to monitoring.
- [ ] Check gallery transfer size and viewer performance on representative hardware with `CURIO_PERF_GATE=1 pnpm test:e2e:built e2e/gallery-transfer.spec.ts e2e/viewer-performance.spec.ts`.
- [ ] All unit, Postgres 16 parity, Playwright E2E, and Helm verification gates are green.

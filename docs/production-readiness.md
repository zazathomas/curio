# Production Readiness Guide

This guide covers the controls, infrastructure configuration, and verification gates required before running Curio in production.

## Table of Contents

- [1. Origin & Sandbox Isolation](#1-origin--sandbox-isolation)
- [2. Database & Audit Log Hardening (Postgres 16)](#2-database--audit-log-hardening-postgres-16)
- [3. Authentication, Secrets & Governance](#3-authentication-secrets--governance)
- [4. Assets, Exports & Multi-Replica Readiness](#4-assets-exports--multi-replica-readiness)
- [5. Branding, Monitoring & Operations](#5-branding-monitoring--operations)
- [6. Pre-Launch Verification Gate](#6-pre-launch-verification-gate)

---

## 1. Origin & Sandbox Isolation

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

## 2. Database & Audit Log Hardening (Postgres 16)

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
   - Enable point-in-time recovery (PITR) on Postgres. On SQLite, schedule `POST /api/v1/admin/db/backup` (online, consistent, written to `BACKUP_DIR`) and ship the files off-host; keep the database on a named volume (see `deployment.md` §4.1).
   - Configure `RETENTION_DAYS` and `RETENTION_PURGE_GRACE_DAYS` (default `7`, live-configurable in **Operator → Policies**). Artifacts with `legal_hold = true` are always skipped by retention sweeps and manual permanent deletes.
   - Default per-artifact version cap is **5** (configurable per artifact from `1` to `20`, absolute ceiling `20`). Lowering a cap below existing versions requires explicit truncation confirmation.

---

## 3. Authentication, Secrets & Governance

1. **Disable local auth**:
   - Never run `AUTH_MODE=local` or `LOCAL_DEV_AUTO_LOGIN=true` in production (Curio refuses to start if `LOCAL_DEV_AUTO_LOGIN=true` on a non-loopback host).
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

## 4. Assets, Exports & Multi-Replica Readiness

1. **Shared asset storage**:
   - For multi-replica deployments, set `ASSET_STORE=s3` with `S3_BUCKET`, `S3_REGION` (and `S3_ENDPOINT` / `S3_FORCE_PATH_STYLE` for S3-compatible stores).
   - Uploaded images are magic-byte sniffed and re-encoded via `sharp` (SVGs are sanitized); external shares and public links are blocked while any asset has `scan_state !== "clean"`.
2. **No-network export worker**:
   - Run `apps/export-worker` in a separate container with **egress disabled** (`EXPORT_WORKER_MODE=queue`, shared `EXPORT_QUEUE_DIR` volume).
   - Tune `EXPORT_WORKER_TIMEOUT_MS` (default `30000`) and `EXPORT_WORKER_MAX_MEMORY_MB` (default `512`).
3. **Helm chart validation (Kubernetes)**:
   ```bash
   ./scripts/helm-verify.sh
   ```
   Confirms hardened security contexts (`runAsNonRoot`, read-only root filesystem, dropped capabilities), no-egress NetworkPolicy on the export worker, dual-host ingress, and native Kubernetes 1.29+ sidecars if Tailscale is enabled.

---

## 5. Branding, Monitoring & Operations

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

## 6. Pre-Launch Verification Gate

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
- [ ] `ASSET_STORE=s3` (or shared persistent storage) is configured for multi-replica pods.
- [ ] `/healthz`, `/readyz`, `/metrics`, and daily `/api/v1/admin/audit/verify` alerts are wired to monitoring.
- [ ] All unit, Postgres 16 parity, Playwright E2E, and Helm verification gates are green.

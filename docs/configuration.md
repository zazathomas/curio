# Configuration Reference

Every environment variable the Curio server reads, grouped by area, with the default from `apps/server/src/config.ts`. Set them in `.env`, Compose, or the Helm `values-prod.yaml`; empty strings count as unset. Other guides link here instead of repeating tables, so this page is the source of truth for names and defaults.

Both Compose files pass operator-facing variables in this reference from the shell or `.env` into the `app` service through the `x-curio-optional-env` anchor (keys listed without a value are forwarded only when set), except for settings owned by the image or Compose stack (`HOST`, `PORT`, `ASSETS_DIR`, `EXPORT_WORKER_ENTRY`, `CHROMIUM_PATH`), local-development auth keys (`LOCAL_DEV_AUTO_LOGIN`, `LOCAL_DEV_EMAIL`, `LOCAL_TEST_USER_EMAIL`, `ALLOW_NON_LOOPBACK_LOCAL_AUTH`), `TAILSCALE_SERVE_HEADERS` (requires a loopback `HOST`, but the image binds `0.0.0.0`), or the other stack's database connection (`SQLITE_PATH` in `docker-compose.yml`; `DATABASE_URL` and `DATABASE_MIGRATE_URL` in `docker-compose.sqlite.yml`). `apps/server/test/compose-env.test.ts` keeps this list and `CONFIG_ENV_KEYS` in sync.

## Table of Contents

- [Core](#core)
- [Database & Backups](#database--backups)
- [Authentication](#authentication)
- [Identity Plugins & Gateways](#identity-plugins--gateways)
- [Email](#email)
- [Policy & Governance](#policy--governance)
- [Rendering & Capabilities](#rendering--capabilities)
- [Visual Inspection](#visual-inspection)
- [Limits](#limits)
- [Collaboration & Comments](#collaboration--comments)
- [Assets & Object Storage](#assets--object-storage)
- [Exports](#exports)
- [OAuth, MCP & Agents](#oauth-mcp--agents)
- [In-Artifact AI](#in-artifact-ai)
- [Retention, Secret Scanning & Embedding](#retention-secret-scanning--embedding)
- [Live Artifacts & Schedulers](#live-artifacts--schedulers)
- [Branding](#branding)
- [Logging](#logging)

---

## Core

| Variable | Default | Purpose |
|---|---|---|
| `BASE_URL` | required | External app origin used in links, emails, cookies, and WebSocket `Origin` checks. No trailing slash. |
| `RENDER_ORIGIN` | unset | Separate bare origin that serves sandboxed artifacts, `/vendor/*`, and `/assets/*`. Unset uses the `srcdoc` fallback. See [Reverse Proxy & `RENDER_ORIGIN` Requirements](deployment.md#reverse-proxy--render_origin-requirements). |
| `PORT` | `3000` | Listening port. |
| `HOST` | `127.0.0.1` outside containers | Bind address. The Docker image sets `0.0.0.0`. |
| `NODE_ENV` | `development` | `production` tightens cookie flags and startup guards. |
| `SESSION_SECRET` | ephemeral in dev, required in production | Cookie signing secret (32+ bytes). A random secret is generated when unset outside production; sessions then reset on restart. |

## Database & Backups

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | unset | Postgres 16 connection string for the runtime role. Exactly one of `DATABASE_URL` or `SQLITE_PATH` must be set. |
| `DATABASE_MIGRATE_URL` | unset | Owner-role connection used only for migrations so the runtime role can stay least-privileged (`INSERT`/`SELECT` on `audit_log`). See [Database & Audit Log Hardening](production-readiness.md#database--audit-log-hardening-postgres-16). |
| `SQLITE_PATH` | unset | SQLite file path. |
| `SQLITE_STARTUP_CHECK` | `true` | Run `PRAGMA quick_check` at boot and refuse to serve a corrupt file. |
| `BACKUP_DIR` | `<SQLITE_PATH dir>/backups` | Target for `POST /api/v1/admin/db/backup`. Ignored on Postgres. See [SQLite durability](deployment.md#sqlite-durability). |

## Authentication

| Variable | Default | Purpose |
|---|---|---|
| `AUTH_MODE` | `magic_link` | `magic_link`, `oidc`, `hybrid` (both), `local` (loopback dev), or `plugin`. See [Authentication & Identity Modes](authentication.md). |
| `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | unset | OIDC provider settings for `oidc` and `hybrid`. |
| `OIDC_REQUIRE_EMAIL_VERIFIED` | `true` | Require `email_verified: true` in the OIDC ID token. Set to `false` for IdPs that omit the claim; an explicit `email_verified: false` is still rejected. |
| `OIDC_SCOPES` | `openid email profile` | Space/comma-separated OIDC scopes. When `OIDC_GROUP_PATTERNS` is set, `groups` is added automatically unless `OIDC_SCOPES` is explicitly set. |
| `OIDC_GROUP_CLAIM` | `groups` | ID token (or UserInfo) claim containing the user's group names (checks the exact key first, then dot-separated nested paths). |
| `OIDC_GROUP_PATTERNS` | empty | Comma/newline-separated glob or `/regex/[i]` allowlist for OIDC group sync; empty disables sync. Regexes are validated at startup with ReDoS guards. |
| `OIDC_FETCH_USERINFO` | `true` | Fall back to the OIDC UserInfo endpoint when the group claim is absent from the ID token. |
| `MAGIC_LINK_TTL_MINUTES` | `15` | Magic link lifetime. |
| `SESSION_TTL_DAYS` | `30` | Browser session lifetime. |
| `OPERATOR_EMAILS` | empty | Accounts allowed into operator routes, `/admin`, and `/metrics`. |
| `LOCAL_DEV_AUTO_LOGIN` | `false` | Sign in automatically as `LOCAL_DEV_EMAIL` under `AUTH_MODE=local`. Refused on a non-loopback host unless `ALLOW_NON_LOOPBACK_LOCAL_AUTH=true`. |
| `LOCAL_DEV_EMAIL` | unset | Dev identity for auto-login and the local sign-in fallback. |
| `LOCAL_TEST_USER_EMAIL` | `tester@localhost` | Non-operator account for probes and smoke tests under `AUTH_MODE=local`. Must not appear in `OPERATOR_EMAILS`. |
| `ALLOW_NON_LOOPBACK_LOCAL_AUTH` | `false` | Allow `AUTH_MODE=local` when the socket peer is not loopback (needed inside Docker; bind the published port to `127.0.0.1`). |

## Identity Plugins & Gateways

Used with `AUTH_MODE=plugin` or `AUTH_PLUGIN_HYBRID=true`. See [External Identity & Gateway Auth Plugins](authentication.md#external-identity--gateway-auth-plugins-auth_modeplugin).

| Variable | Default | Purpose |
|---|---|---|
| `AUTH_PLUGIN` | unset | `tailscale`, `gateway-assertion`, or a path to an ESM module. |
| `AUTH_PLUGIN_HYBRID` | `false` | Run the plugin alongside the built-in auth mode. |
| `TAILSCALE_SOCKET_PATH` | `/var/run/tailscale/tailscaled.sock` | LocalAPI socket for `WhoIs` lookups. |
| `TAILSCALE_SERVE_HEADERS` | `false` | Trust `tailscale serve` identity headers instead of `WhoIs`. |
| `TAILSCALE_CAP_KEY` | `curio.dev/cap/auth` | Grant capability key read from the tailnet policy. |
| `GATEWAY_JWKS_URL` / `GATEWAY_JWT_SECRET` | unset | Verification material for `gateway-assertion` JWTs (one of). |
| `GATEWAY_JWT_ISSUER` / `GATEWAY_JWT_AUDIENCE` | unset | Expected `iss` / `aud` claims. |
| `GATEWAY_JWT_HEADER` | `x-curio-assertion` | Header carrying the assertion. |
| `GATEWAY_USER_EMAIL_HEADER` | `x-forwarded-email` | Identity header for plain-header gateways inside a trusted perimeter. |
| `GATEWAY_USER_NAME_HEADER` | `x-forwarded-user` | Display-name header for plain-header gateways. |
| `TRUSTED_PROXY_CIDRS` | empty | Comma-separated CIDRs allowed to present identity headers. |
| `TRUSTED_GATEWAY_TAGS` | empty | Tailscale node tags allowed to present identity headers. |
| `GATEWAY_MCP_DEFAULT_SCOPES` | `curio:read,curio:write,curio:export` | Scope ceiling for plugin-authenticated `/mcp` requests. |

## Email

Production magic-link and hybrid modes require SMTP. Without SMTP, Curio writes local messages to an owner-only directory, never to stdout. Exclude this directory from backups and log collection.

| Variable | Default | Purpose |
|---|---|---|
| `SMTP_HOST` | unset | Outbound mail host. |
| `SMTP_PORT` | `587` | Outbound mail port. |
| `SMTP_USER` / `SMTP_PASSWORD` | unset | SMTP credentials. |
| `SMTP_FROM` / `SMTP_FROM_NAME` | unset | Sender address and display name. |
| `SMTP_TLS` | `true` | Use TLS. |
| `EMAIL_SINK_DIR` | `mail/` beside `ASSETS_DIR` | Dedicated private directory for local deliveries. |
| `EMAIL_SINK_RETENTION_HOURS` | `24` | Completed messages expire after 1–8760 hours. Cleanup runs at startup and hourly when SMTP is unset. |

## Policy & Governance

| Variable | Default | Purpose |
|---|---|---|
| `POLICY_PUBLIC_LINKS` | `false` | Allow per-artifact anonymous public links. |
| `POLICY_EMAIL_DOMAINS` | empty | Restrict email invites to comma-separated domains. |
| `POLICY_AGENT_SHARE_CONFIRMATION` | `all` | When agent shares need human confirmation: `all`, `external`, or `off`. See [Human Confirmations](agents.md#human-confirmations-hl-2--proposal-lock). |
| `POLICY_EDITORS_CAN_INVITE` | `true` | Allow editors to add or modify grants. |
| `POLICY_SSO_DOMAINS` | empty | Comma-separated domains whose users sign in through SSO only (OIDC or the identity plugin). Invites to them are link-less notices; magic links are never issued or redeemed for them, and adding a domain signs out its existing magic-link sessions and drops verified aliases in it. See [Invite delivery](authentication.md#invite-delivery-magic-link-or-sso-notice). |
| `POLICY_INVITE_DELIVERY_OVERRIDE` | `false` | `hybrid` / plugin-hybrid only: let a signed-in user pick `magic_link` or `sso` per invite. Agents always send the policy default. |
| `INVITE_EXPIRY_DAYS` | `30` | Lifetime of pending email invites. |
| `MAX_GRANTS_PER_ARTIFACT` | `50` | Cap on direct grants per artifact. |
| `MAX_VERSIONS_PER_ARTIFACT` | `0` (uses built-in default `25`) | Default per-artifact version cap when an artifact has no `max_versions`; values above the absolute ceiling `100` resolve to `100`. A per-artifact `max_versions` overrides this default within `1–100`. |

## Rendering & Capabilities

| Variable | Default | Purpose |
|---|---|---|
| `CDN_ALLOWLIST` | empty | Extra origins added to the render CSP `script-src` / `style-src` / `img-src` / `font-src`. |
| `CAP_DOWNLOADS` | `true` | Allow artifacts to declare the `downloads` capability. |
| `CAP_STORAGE` | `false` | Allow `storage` (per-artifact KV). See [Live artifacts](live-artifacts.md). |
| `CAP_AI_COMPLETE` | `false` | Allow `ai.complete`. Requires the [In-Artifact AI](#in-artifact-ai) settings. |
| `CAP_CONNECTORS` | `false` | Allow view-time MCP connectors and scheduled refreshes. |
| `ARTIFACT_CHECKS_ENABLED` | `true` | Version-specific desktop/mobile browser checks in the reviewer's browser, proposal-scoped startup checks on staged HTML/React proposals, and their `curio_checks_*_total` / `curio_proposals_*_total` measurements. `false` hides the surface, answers every submission with `422 checks_disabled`, and pauses the measurements (Helm: `config.artifactChecksEnabled`). See [Review Measurements](monitoring.md#review-measurements). |
| `ELICITATION_CLIENT_ALLOWLIST` | unset (any host) | MCP `clientInfo.name`s allowed to answer HL-2 confirmations inline through elicitation. |
| `ELICITATION_TIMEOUT_MS` | `5000` | How long an inline elicitation waits before falling back to the queued approval. |

## Visual Inspection

Visual inspection is an opt-in, offline Chromium pipeline (`curio_inspect`) that is **disabled by default**. The server never launches a browser: it publishes bounded render packages to a private queue volume consumed by a separate, no-network inspection worker. See [Deployment: Opt-in visual inspection worker](deployment.md#opt-in-visual-inspection-worker).

| Variable | Default | Purpose |
|---|---|---|
| `INSPECTION_ENABLED` | `false` | Master switch for `curio_inspect`, `include_inspection` summary reads and automatic inspection. When `false`, `curio_inspect` is hidden from `tools/list` and calls fail closed with `worker_unavailable`; existing client tools and deployment defaults are unchanged. Helm: `inspectionWorker.enabled`. |
| `INSPECTION_QUEUE_DIR` | `/data/inspection-queue` | Private shared queue directory (`inbox/`, `processing/`, `outbox/`) between the server and the offline worker. The Helm chart requires `/data/inspection-queue` on the shared persistent `/data` volume. |
| `INSPECTION_AUTO_PUBLISH` | `false` | Optionally run a fixed desktop + mobile inspection after each publish of an inspectable artifact. Requires `INSPECTION_ENABLED=true` and `INSPECTION_STORE_SUMMARIES=true`. Automatic runs never change checks, shares, proposal outcomes or publication results. |
| `INSPECTION_STORE_SUMMARIES` | `false` | Retain sanitized, content-free automated summaries (enums, bounded counts and SHA-256 digests only) for exact published versions. Up to 4 summaries per `(artifact, version, content_sha256)` are kept for 30 days; expired claims/summaries are swept. |

Inspection requests are bounded: at most 4 captures total across viewports (including segmented tiles and comparison composites), 10 interaction steps, 4 MiB of decoded images per result, 10 MiB of draft/bundle source, 50 bundle files, a 20 s deadline (minimum 50 ms per fanned-out job) and a 10 MiB MCP response envelope. Queue admission is capped at 32 jobs / 128 MiB globally (per process), 8 in-flight jobs per user and 4 per credential, with `429`/`503` and `Retry-After` when busy. See [Visual inspection](agents.md#visual-inspection-curio_inspect).

## Limits

| Variable | Default | Purpose |
|---|---|---|
| `MAX_CONTENT_BYTES` | `10485760` (10 MiB) | Per-version source size. |
| `MAX_RENDERED_BYTES` | `16777216` (16 MiB) | Rendered output size. |
| `MAX_BUNDLE_FILES` | `50` | Files per bundle. |
| `MAX_ASSET_BYTES` | `20971520` (20 MiB) | Single upload size. |
| `MAX_USER_ASSET_BYTES` | `0` (unlimited) | Per-user total asset quota. |
| `MAX_STORAGE_BYTES` | `5242880` (5 MiB) | KV storage quota per artifact namespace. |
| `MAX_STORAGE_VALUE_BYTES` | `262144` (256 KiB) | Largest single KV value; `1024`–`1048576`. |
| `MAX_DOWNLOAD_BYTES` | `26214400` (25 MiB) | Largest `window.curio.download` payload. Also limits portable ZIP imports and exports to the smaller of this value and 25 MiB. |

## Collaboration & Comments

| Variable | Default | Purpose |
|---|---|---|
| `MAX_ROOM_PARTICIPANTS` | `50` | Yjs room size on `/ws/collab/:slug`. |
| `COLLAB_SNAPSHOT_INTERVAL_MS` | `300000` | How often a live room is snapshotted to a version. |
| `COLLAB_GRANT_CACHE_MS` | `60000` | How long a WebSocket grant check is cached (max 60 s). |
| `AGENT_COMMENT_HOURLY_CAP` | `60` | Comments per hour per artifact and agent handle. |

## Assets & Object Storage

| Variable | Default | Purpose |
|---|---|---|
| `ASSETS_DIR` | `/data/assets` | Local asset directory when `ASSET_STORE=local`. |
| `ASSET_STORE` | `local` | `local` or `s3`. |
| `S3_BUCKET` / `S3_REGION` / `S3_ENDPOINT` | unset | Bucket, region, and optional custom endpoint (RustFS, MinIO). See [Docker Compose — Optional S3 Storage with RustFS](deployment.md#docker-compose--optional-s3-storage-with-rustfs-docker-composes3-rustfsyml). |
| `S3_PREFIX` | `curio/assets` | Key prefix. |
| `S3_FORCE_PATH_STYLE` | `true` | Path-style addressing for S3-compatible stores. |

## Exports

| Variable | Default | Purpose |
|---|---|---|
| `EXPORT_WORKER_MODE` | `process` | `process` spawns the worker locally; `queue` hands jobs to a separate no-network container through `EXPORT_QUEUE_DIR`. |
| `EXPORT_QUEUE_DIR` | `/data/export-queue` | Shared queue directory for `queue` mode. |
| `EXPORT_WORKER_ENTRY` | unset | Path to the worker entry point (set in the image). |
| `EXPORT_WORKER_TIMEOUT_MS` | `30000` | Hard timeout per export. |
| `EXPORT_WORKER_MAX_MEMORY_MB` | `512` | Memory cap per export. |
| `CHROMIUM_PATH` | unset | Headless Chromium binary for PDF and PNG. |

## OAuth, MCP & Agents

| Variable | Default | Purpose |
|---|---|---|
| `OAUTH_ACCESS_TOKEN_TTL_SECONDS` | `900` | Access token lifetime for `curio-mcp login` and MCP hosts. |
| `OAUTH_REFRESH_TOKEN_TTL_DAYS` | `30` | Refresh token lifetime (rotating; replay revokes the family). |
| `OAUTH_CLIENT_METADATA_ENABLED` | `false` | Advertise and fetch OAuth Client ID Metadata Documents (CIMD) for MCP hosts that present a `client_id` URL; dynamic client registration is unchanged. Off by default so Curio makes no outbound HTTP calls unless you opt in (an egress-blocked deployment would otherwise break sign-in that dynamic registration handles today). When enabled, Curio validates and fetches the document over HTTPS from a public unicast address only, and persists the client only after the signed-in user approves it. Helm: `config.oauthClientMetadataEnabled`. |

## In-Artifact AI

| Variable | Default | Purpose |
|---|---|---|
| `MODEL_BASE_URL` | unset | OpenAI-compatible `/chat/completions` base URL. Required to publish `ai.complete` unless viewers bring their own key. |
| `MODEL_API_KEY` | unset | Upstream API key (never logged). |
| `MODEL_MODEL` | unset | Model name sent upstream. |
| `USER_DAILY_TOKENS` | `200000` | Per-user daily token quota. |
| `ALLOW_VIEWER_BYOK` | `false` | Let viewers supply an in-memory key for the session. |

## Retention, Secret Scanning & Embedding

| Variable | Default | Purpose |
|---|---|---|
| `RETENTION_DAYS` | `0` (off) | Age after which untouched artifacts are soft-deleted. Never touches `legal_hold` artifacts. |
| `RETENTION_PURGE_GRACE_DAYS` | `7` | Days a soft-deleted artifact stays restorable. See [Un-delete a soft-deleted artifact](deployment.md#un-delete-a-soft-deleted-artifact). |
| `SECRET_SCAN_MODE` | `block` | Publish-time secret scanning: `block`, `warn`, or `off`. |
| `EMBED_FRAME_ANCESTORS` | empty | Origins allowed to embed public artifacts with `embed_enabled = true`. |

## Live Artifacts & Schedulers

| Variable | Default | Purpose |
|---|---|---|
| `REFRESH_SCHEDULER_ENABLED` | `true` | Run the background connector-refresh loop. |
| `REFRESH_MIN_INTERVAL_SECONDS` | `60` | Minimum scheduled refresh interval. |
| `JIT_GRANT_SWEEP_INTERVAL_MS` | `30000` | How often expired time-bounded grants are swept and their live streams closed. |

## Branding

| Variable | Default | Purpose |
|---|---|---|
| `BRAND_NAME` | `Curio` | Workspace name shown in the UI and emails. |
| `BRAND_LOGO_URL` / `BRAND_FAVICON_URL` | empty | Same-origin `/path` or `http(s)` URL. |
| `BRAND_BANNER_TEXT` | empty | Banner shown on every page (max 200 characters). |
| `BRAND_BANNER_TONE` | `neutral` | `neutral`, `info`, or `warning`. |

## Logging

| Variable | Default | Purpose |
|---|---|---|
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, or `silent`. Logs are structured JSON and never include artifact bodies, tokens, or prompts. See [Structured JSON Logs](monitoring.md#structured-json-logs). |

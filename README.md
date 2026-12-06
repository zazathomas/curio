<div align="center">
  <img src="apps/web/public/icons/curio.svg" alt="Curio logo" width="84" height="84" />
  <h1>Curio</h1>
  <p><strong>A self-hosted home for work you create with AI agents.</strong></p>
  <p>
    Agents connect through the Model Context Protocol (MCP) to publish reports, dashboards, diagrams,
    and prototypes as versioned artifacts. You can open them in a browser to edit, comment, or share
    them, then hand them back to any connected agent for another pass.
  </p>
  <p>
    <a href="#quick-start">Quick Start</a> &middot;
    <a href="#connect-an-agent">Connect an Agent</a> &middot;
    <a href="#deployment">Deployment</a> &middot;
    <a href="#security-model">Security Model</a> &middot;
    <a href="https://curio.z3cyber.dev/a/noble-ridge-4b0185">Documentation</a>
  </p>
</div>

---

## Table of Contents

- [Overview](#overview)
- [Documentation](#documentation)
- [Quick Start](#quick-start)
- [Connect an Agent](#connect-an-agent)
- [CLI Login and Human Commands](#cli-login-and-human-commands)
- [Deployment](#deployment)
- [Capabilities](#capabilities)
- [Security Model](#security-model)
- [Development](#development)

---

## Overview

Owners and co-owners can choose **Open in Focus mode by default** from an artifact’s actions menu. Everyone who opens it starts with the app controls hidden. Viewers can exit Focus mode for that visit without changing the default for anyone else.

| Pillar | What Curio Provides |
|---|---|
| **Open artifact formats** | `text/html` (single file or multi-file bundle), `application/vnd.curio.react` (server-side TSX + offline `@curio/ui`, `@tanstack/react-table`, `@xyflow/react`, `motion/react`), `text/markdown`, `application/vnd.curio.slides`, `application/vnd.excalidraw+json`, `application/vnd.curio.board+json` (instant-edit Kanban/List task boards with `{ version: 1, columns: [{ id, title }], cards }`, `epic`/`task`/`subtask` hierarchy, positional DnD, 3-way merge, rolling versions, and threaded agent card comments), `image/svg+xml`, Mermaid, code/plain snippets, CSV, and JSON. |
| **Safe by construction** | Rendered HTML/React executes on a separate `RENDER_ORIGIN` inside `<iframe sandbox="allow-scripts">` with `default-src 'none'`, `connect-src 'none'`, offline vendored libraries, and an opaque-origin `MessageChannel` bridge. Raw downloads are always served as attachments. |
| **Versioned and reviewable** | Universal rolling version retention (default cap 5, configurable 1–20 per artifact via UI or `curio_set_governance`, protected by `legal_hold`), atomic search-and-replace patching with `parent_version` optimistic locking, unified/side-by-side diffs, staged edit proposals, and threaded comments across all 6 anchor kinds (`markdown_range`, `code_line`, `csv_cell`, `slide`, `excalidraw_element`, `board_card`). |
| **Real-time collaboration** | Read-only by default with explicit **Edit** mode; Yjs rooms over `/ws/collab/:slug` for Markdown, Slides, and Excalidraw with presence, follow-presenter, and sub-second revocation. |
| **Enterprise governance** | Monotonic roles (`viewer < contributor < editor < co_owner == owner`), scoped OAuth 2.1 / API tokens that hide unauthorized tools from `tools/list`, server-side `HL-2` confirmations, SCIM 2.0, legal hold, secret scanning, and a SHA-256 hash-chained audit log. |

---

## Documentation

The [Curio docs](https://curio.z3cyber.dev/a/noble-ridge-4b0185) are themselves a Curio artifact. You can also browse the [docs in this repository](docs/README.md).

| Guide | Topics Covered |
|---|---|
| **[Use Cases](docs/use-cases.md)** | Examples for documents, dashboards, prototypes, project boards, diagrams, data reviews, and agent handoffs |
| **[ChatGPT & Claude Web](docs/web-connectors.md)** | Add Curio as a custom MCP connection and install the skill in either web app |
| **[Agent & MCP Setup](docs/agents.md)** | `pi`, Claude Code, Codex, opencode, Tailscale Aperture, OAuth 2.1 & `local`/`magic_link` auth, `curio-mcp` CLI |
| **[Always-On Multi-Agent Daemon](docs/always-on-agents.md)** | Run multiple named `pi`, Claude Code, Codex, and opencode agents against Curio comments with status reactions |
| **[Building Live Artifacts](docs/live-artifacts.md)** | Zero-reload live dashboards via `window.curio.storage.onChange`, scheduled connectors, and agent push updates |
| **[Authentication & Identity](docs/authentication.md)** | `local`, `magic_link`, `oidc` (Okta & Keycloak), `hybrid`, `plugin` (Tailscale `WhoIs`, Aperture, Envoy Gateway v1.5 OIDC, custom ESM), SCIM 2.0 |
| **[Deployment & Operations](docs/deployment.md)** | `docker run`, Docker Compose (SQLite, Postgres 16, RustFS S3), Kubernetes Helm chart, Tailscale native sidecar, operator runbook (un-delete, `/metrics` access, audit chain breaks) |
| **[Production Readiness](docs/production-readiness.md)** | Dual-origin TLS, Postgres 16 least-privilege `audit_log` role, multi-replica assets/exports, Go/No-Go checklist |
| **[Monitoring, Logging & Audit](docs/monitoring.md)** | `/healthz`, `/readyz`, Prometheus `/metrics` (loopback or operator) & alerts, JSON log redaction, audit chain verification & SIEM JSONL export |
| **[Product Spec (`docs/PRD.md`)](docs/PRD.md)** & **[Engineering Guide (`AGENTS.md`)](AGENTS.md)** | Full API/MCP contracts, architecture, and non-negotiable security invariants |

---

## Quick Start

### Docker (published image)

This option requires a published image. To run from a clone without GHCR access, use the Compose instructions below.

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

Open <http://localhost:3000>, click **Continue as local developer**, and create your first artifact.

> [!NOTE]
> The container image sets no default database path, so `SQLITE_PATH` or `DATABASE_URL` is always explicit. `ALLOW_NON_LOOPBACK_LOCAL_AUTH=true` is needed only when running `AUTH_MODE=local` inside Docker (bind the port to `127.0.0.1` so it stays local). When `RENDER_ORIGIN` is unset, artifacts render safely through the opaque-origin `srcdoc` fallback.

For probes and smoke tests, sign in as the non-operator test account (`LOCAL_TEST_USER_EMAIL`, default `tester@localhost`) instead of the operator. That session is refused by every operator route:

```bash
curl -s -X POST http://localhost:3000/auth/local-login \
  -H 'content-type: application/json' -d '{"email":"tester@localhost"}' -c /tmp/tester.jar
```

### From a source checkout (Docker Compose)

```bash
ALLOW_NON_LOOPBACK_LOCAL_AUTH=true docker compose -f docker-compose.dev.yml up --build
```

Open <http://localhost:3000>. Keep the app port bound to `127.0.0.1` when using this local sign-in override. This stack is for development only; see [Deployment](#deployment) for a shared instance.

### From Source (`pnpm`)

```bash
pnpm install && pnpm build
BASE_URL=http://localhost:3000 \
AUTH_MODE=local \
SQLITE_PATH=.data/curio.db \
SESSION_SECRET=$(openssl rand -base64 32) \
OPERATOR_EMAILS=you@localhost \
pnpm start
```

---

## Connect an Agent

Using a browser chat? See [Use Curio in ChatGPT and Claude on the web](docs/web-connectors.md) for connector setup, skill uploads, and OAuth compatibility notes.

Authenticate via **OAuth 2.1** (`npx -y curio-mcp login --url https://curio.example.com`) or mint a scoped token in **Settings → API tokens** (default scopes: `curio:read`, `curio:write`, `curio:export`).

### pi (Streamable HTTP)

```bash
pi mcp add curio \
  --url https://curio.example.com/mcp \
  --bearer-token-env-var CURIO_TOKEN
```

### Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "curio": {
      "command": "npx",
      "args": ["-y", "curio-mcp"],
      "env": {
        "CURIO_URL": "https://curio.example.com",
        "CURIO_TOKEN": "${CURIO_TOKEN}"
      }
    }
  }
}
```

### opencode (`opencode.jsonc`)

```jsonc
{
  "mcp": {
    "servers": {
      "curio": {
        "type": "local",
        "command": ["npx", "-y", "curio-mcp"],
        "environment": {
          "CURIO_URL": "https://curio.example.com",
          "CURIO_TOKEN": "{env:CURIO_TOKEN}"
        }
      }
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.curio]
command = "npx"
args = ["-y", "curio-mcp"]
env_vars = ["CURIO_URL", "CURIO_TOKEN"]
```

Install the portable Curio agent skill ([`skills/curio/SKILL.md`](skills/curio/SKILL.md)) into Claude Code, pi, Codex, or opencode with:

```bash
npx skills add zazathomas/curio
```

See [`docs/agents.md`](docs/agents.md) for `local` / `magic_link` auth flows and Tailscale Aperture setup.

---

## CLI Login and Human Commands

```bash
npx -y curio-mcp login --url https://curio.example.com
npx -y curio-mcp login --url https://curio.example.com --device   # headless / SSH
npx -y curio-mcp list --scope shared --json
npx -y curio-mcp get <slug> --out notes.md
npx -y curio-mcp share <slug> --email teammate@example.com --role editor
```

Credentials are stored in `~/.config/curio/credentials.json` (`0600`). Access tokens expire after 15 minutes and rotate automatically; replaying a rotated refresh token revokes the entire token family. Pass `--artifact-scope <slug>` to restrict a session to specific artifacts.

---

## Deployment

All container deployments pull `ghcr.io/zazathomas/curio:latest` and support dual-origin isolation (`BASE_URL` + `RENDER_ORIGIN`).

| Stack | Command | Best For |
|---|---|---|
| **Docker Compose (SQLite)** | `docker compose -f docker-compose.sqlite.yml up -d` | Single-node teams with isolated no-network `export-worker` |
| **Docker Compose (Postgres 16)** | `docker compose up -d` | Multi-user teams with least-privilege `curio_app` role + `export-worker` |
| **Docker Compose (+ RustFS S3)** | `docker compose -f docker-compose.yml -f docker-compose.s3-rustfs.yml up -d` | S3-compatible object storage overlay (works with Postgres or SQLite) |
| **Kubernetes (Helm Chart)** | `helm upgrade --install curio charts/curio -f values-prod.yaml` | Production Kubernetes with NetworkPolicy, HPA/PDB, dual-host Ingress, optional Tailscale sidecar |

See [`docs/deployment.md`](docs/deployment.md) for full `.env`, `values-prod.yaml`, reverse-proxy, and upgrade instructions, [`docs/deployment.md#9-operator-runbook`](docs/deployment.md#9-operator-runbook) for the operator runbook (restoring a soft-deleted artifact with `POST /api/v1/admin/artifacts/:slug/restore`, `/metrics` access rules, and what to do when `/api/v1/admin/audit/verify` reports `ok: false`), and [`docs/production-readiness.md`](docs/production-readiness.md) for the pre-launch checklist.

---

## Capabilities

<details>
<summary><strong>Library, Folders, Templates, and Backlinks</strong></summary>

- **Hierarchical folders**: Nested directory tree with drag-and-drop organization and inherited ACLs (`max(direct, folder, group)`).
- **Version management**: Rolling version retention (default `5`, configurable `1–20` per artifact via UI or `curio_set_governance`, protected by `legal_hold`, with two-phase truncation confirmation), unified/side-by-side diffs, `curio_restore`, and `curio_fork` with lineage tracking.
- **Governance over MCP (`curio_set_governance`)**: Owners and co-owners with `curio:share` can toggle `public` (HL-2 gated via agent), `agent_share_lock`, `forking_disabled`, and `max_versions` (`1–20` or `null` for default `5`). `agent_proposal_lock` is browser-only: it is not part of the tool's input schema and is refused for agents.
- **Organization templates**: Publish any artifact as a categorized template (`curio_list(scope: "templates")`, `POST /api/v1/artifacts/:slug/instantiate`).
- **`curio://` backlinks**: Automatic reference indexing filtered through `resolveAccess()` so private artifacts never leak titles, slugs, or counts.

</details>

<details>
<summary><strong>Real-Time Co-Editing, Review Loop, and Staged Proposals</strong></summary>

- **Read-only by default**: Markdown, Slides, Excalidraw, and CSV open read-only; clicking **Edit** connects Yjs over `/ws/collab/:slug` (strict `Origin === BASE_URL`, session cookie or `AUTH_MODE=plugin` verification, sub-second revocation/downgrade).
- **Rich Markdown**: `/slash` command menu, selection bubble toolbar, full right-side formatting sidebar, live syntax highlighting, GFM callouts, `<details>` toggles, Mermaid, KaTeX, and sticky section outline.
- **Anchored comments & edit requests**: Threaded cards with multi-level nested replies, inline editing, cascade delete, `@email`/`@group` mentions, categorized emoji reactions, and structured anchoring across all 6 kinds (`markdown_range`, `code_line`, `csv_cell`, `slide`, `excalidraw_element`, `board_card`) plus sandboxed iframes (`MessageChannel`).
- **Task boards (`application/vnd.curio.board+json`)**: Validated JSON shape `{ version: 1, columns: [{ id, title }], cards: [{ id, column_id, title, type?, parent_id?, description?, assignee?, priority?, tags?, links? }] }` with 3-way card/column merge and threaded `board_card` comments.
- **Staged edit proposals**: Contributors and agents submit proposals (`curio_propose`) validated through the full publish pipeline. Enabling **Require proposals for edits** (`agent_proposal_lock`, browser-only) routes agent and non-owner editor writes into the review queue. Owners, co-owners, and anyone with review rights close the loop from an agent with `curio_proposal_merge` (publishes version `N+1` after re-running publish checks; `409` with a diff when the base is stale unless `force`) and `curio_proposal_reject`; `curio_proposals_list` pages with exact `total` / `has_more`.
- **MCP resource subscriptions**: Subscribed MCP hosts receive `notifications/resources/updated` on `@agent` mentions, "Send to agent", and queued edit requests.

</details>

<details>
<summary><strong>Stateful Storage, In-Artifact AI, Connectors, and Exports</strong></summary>

- **Per-artifact KV storage (`window.curio.storage.*`)**: `shared` or `personal` mode with per-viewer consent (`RT-4`), 256 KiB default value limit (configurable up to 1 MiB via `MAX_STORAGE_VALUE_BYTES`), 10,000 keys, and `curio_storage_read` fenced as untrusted content.
- **In-artifact AI (`window.curio.ai.complete`)**: Proxies OpenAI-compatible `/chat/completions` with viewer consent, `USER_DAILY_TOKENS` quotas, optional in-memory BYOK, upstream tool use disabled, and zero prompt/completion logging.
- **View-time MCP connectors & living dashboards**: Operator-allowlisted upstream MCP tools with per-call viewer approval and scheduled read-only dashboard refreshes (`REFRESH_SCHEDULER_ENABLED`).
- **Assets & no-network exports**: Magic-byte image sniffing, `sharp` re-encoding, SVG sanitization, scan-state gating, optional S3 offload (`ASSET_STORE=s3`), and isolated no-network PDF, DOCX, PPTX, formula-safe XLSX, PNG, and ZIP exports.

</details>

<details>
<summary><strong>Identity, SCIM 2.0, Retention, Secret Scanning, and Embedding</strong></summary>

- **Pluggable authentication (`AUTH-6`)**: `local`, `magic_link`, `oidc`, `hybrid`, and `plugin` (`tailscale` LocalAPI `WhoIs` / `tailscale serve`, `gateway-assertion` for Aperture / Envoy Gateway / Cloudflare Access, or custom ESM).
- **Groups & SCIM 2.0**: `/scim/v2/Users` and `/scim/v2/Groups` with immediate revocation on user deactivation or group removal.
- **Retention, legal hold & secret scanning**: Configurable retention sweeps respecting `legal_hold = true`, plus publish-time secret scanning (`SECRET_SCAN_MODE=block|warn|off`) that never echoes raw secrets.
- **Controlled embedding & custom branding**: Optional `EMBED_FRAME_ANCESTORS` for public artifacts without weakening CSP/sandbox rules, plus `BRAND_NAME`, `BRAND_LOGO_URL`, `BRAND_FAVICON_URL`, and `BRAND_BANNER_TEXT`.

</details>

---

## Security Model

See [SECURITY.md](SECURITY.md) for private vulnerability reporting.

> [!IMPORTANT]
> User-authored HTML and React never execute on `BASE_URL`. They run on `RENDER_ORIGIN` (or in a `srcdoc` iframe) with `sandbox="allow-scripts"` only — never `allow-same-origin` — with `default-src 'none'`, `connect-src 'none'`, no cookies, and no parent DOM access.

- **Opaque-origin bridge**: The parent frame transfers a dedicated `MessageChannel` port on iframe load and validates every message with Zod against the version's declared capabilities and live deployment policy.
- **Scanner-safe auth & OAuth 2.1**: Magic links are redeemed only by `POST /auth/verify`; OAuth refresh token replay immediately revokes the token family and writes a high-severity audit record.
- **Least-privilege MCP & confirmations**: API and OAuth tokens are hashed at rest, omit unauthorized tools from `tools/list`, enforce both credential scopes and effective artifact roles, and route risky agent actions through 24-hour server-side `HL-2` confirmations that agents cannot self-approve.
- **Logging & tamper-evident audit**: Configure SMTP on shared deployments. Without SMTP, the email fallback can print message bodies, including sign-in links, to stdout. Unauthorized artifact requests return uniform denials, and the audit log uses a serialized SHA-256 hash chain.

---

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow and release checks.

```bash
pnpm install
pnpm typecheck          # TypeScript across all workspaces
pnpm lint               # ESLint across all workspaces
pnpm test               # Vitest unit & integration suite (SQLite)
TEST_DATABASE_URL=postgres://curio:curio@localhost:5432/curio_test pnpm test
pnpm build              # shared -> vendor -> web -> server -> export-worker -> curio-mcp
pnpm test:e2e           # Playwright browser E2E & sandbox security suite
./scripts/helm-verify.sh
```

<details>
<summary><strong>Repository Layout & Environment Reference</strong></summary>

### Workspace Layout

| Path | Description |
|---|---|
| `apps/server` | Node 22 + Hono API, Streamable HTTP `/mcp`, OAuth 2.1, SCIM 2.0, Yjs `/ws/collab/:slug`, `RENDER_ORIGIN`, Drizzle ORM (SQLite & Postgres 16) |
| `apps/web` | React 19 + Vite + Tailwind CSS + Radix UI + TipTap + Markdown slides (Marp-compatible syntax) + Excalidraw |
| `apps/export-worker` | No-network export worker (headless Chromium PDF, DOCX, PPTX, XLSX, PNG, ZIP) |
| `packages/curio-mcp` | Node 18+ stdio MCP connector, OAuth 2.1 CLI, and portable `SKILL.md` |
| `packages/shared` | Zod schemas, MIME constants, role/scope matrices, patch engine, diff & anchor helpers |
| `charts/curio` | Hardened Kubernetes Helm chart |

### Additional Runtime Knobs

- **Database (SQLite)**: `SQLITE_STARTUP_CHECK` (default `true`: `PRAGMA quick_check` at boot), `BACKUP_DIR` (target for `POST /api/v1/admin/db/backup`, default `<SQLITE_PATH dir>/backups`)
- **Collaboration & Assets**: `MAX_ROOM_PARTICIPANTS`, `COLLAB_SNAPSHOT_INTERVAL_MS`, `AGENT_COMMENT_HOURLY_CAP` (per artifact *and* agent handle), `ASSETS_DIR`, `MAX_ASSET_BYTES`, `MAX_USER_ASSET_BYTES`, `MAX_VERSIONS_PER_ARTIFACT`
- **Exports & OAuth**: `EXPORT_WORKER_TIMEOUT_MS`, `EXPORT_WORKER_MAX_MEMORY_MB`, `EXPORT_WORKER_MODE`, `EXPORT_QUEUE_DIR`, `CHROMIUM_PATH`, `OAUTH_ACCESS_TOKEN_TTL_SECONDS`, `OAUTH_REFRESH_TOKEN_TTL_DAYS`
- **Auth Plugins & Enterprise**: `AUTH_PLUGIN`, `AUTH_PLUGIN_HYBRID`, `TAILSCALE_SOCKET_PATH`, `TAILSCALE_SERVE_HEADERS`, `TAILSCALE_CAP_KEY`, `GATEWAY_JWKS_URL`, `GATEWAY_JWT_SECRET`, `GATEWAY_JWT_ISSUER`, `GATEWAY_JWT_AUDIENCE`, `GATEWAY_JWT_HEADER`, `TRUSTED_PROXY_CIDRS`, `TRUSTED_GATEWAY_TAGS`, `GATEWAY_MCP_DEFAULT_SCOPES`, `ELICITATION_CLIENT_ALLOWLIST`, `MODEL_BASE_URL`, `MODEL_API_KEY`, `MODEL_MODEL`, `USER_DAILY_TOKENS`, `ALLOW_VIEWER_BYOK`, `RETENTION_DAYS`, `RETENTION_PURGE_GRACE_DAYS`, `SECRET_SCAN_MODE`, `EMBED_FRAME_ANCESTORS`, `ASSET_STORE`, `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_PREFIX`, `S3_FORCE_PATH_STYLE`, `JIT_GRANT_SWEEP_INTERVAL_MS`, `REFRESH_MIN_INTERVAL_SECONDS`, `REFRESH_SCHEDULER_ENABLED`

</details>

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
| **Versioned and reviewable** | Universal rolling version retention (default cap 5, configurable 1–20 per artifact via UI or `curio_set_governance`, protected by `legal_hold`), atomic search-and-replace patching with `parent_version` optimistic locking, unified/side-by-side diffs, staged edit proposals, side-by-side exact-base/staged proposal comparison with inferred runtime use and inherited declarations, authoritative privilege deltas at owner approval, proposal previews with startup findings recorded on the proposal alone, explicit proposal revisions and exact reapplication of stale patch proposals, threaded comments across all 6 anchor kinds (`markdown_range`, `code_line`, `csv_cell`, `slide`, `excalidraw_element`, `board_card`), version-specific **browser checks** before sharing, and permission-checked **source pins** with exact diff links. |
| **Real-time collaboration** | Read-only by default with explicit **Edit** mode; Yjs rooms over `/ws/collab/:slug` for Markdown, Slides, and Excalidraw with presence, follow-presenter, and sub-second revocation. |
| **Enterprise governance** | Monotonic roles (`viewer < contributor < editor < co_owner == owner`), scoped OAuth 2.1 / API tokens that hide unauthorized tools from `tools/list`, server-side `HL-2` confirmations, SCIM 2.0, legal hold, secret scanning, and a SHA-256 hash-chained audit log. |

---

## Documentation

The [Curio docs](https://curio.z3cyber.dev/a/noble-ridge-4b0185) are themselves a Curio artifact. You can also browse the [docs in this repository](docs/README.md).

| Guide | Topics Covered |
|---|---|
| **[Concepts](docs/concepts.md)** | Artifacts, versions, grants, proposals, scopes, confirmations, and the sandbox model |
| **[Use Cases](docs/use-cases.md)** | Examples for documents, dashboards, prototypes, project boards, diagrams, data reviews, and agent handoffs |
| **[Agent & MCP Setup](docs/agents.md)** | `pi`, Claude Code, Codex, opencode, Tailscale Aperture, OAuth 2.1 & `local`/`magic_link` auth, `curio-mcp` CLI, bounded reads, 24-hour idempotency |
| **[MCP Transport](docs/mcp-transport.md)** | Streamable HTTP and stdio parity, bidirectional messaging, session recovery, MCP Apps negotiation, handoff resources, `curio-mcp doctor`, known limits |
| **[Phase 3 Verification](docs/phase3-verification.md)** | What the static MCP Apps preview, viewer bootstrap, proposal comparison, diagnostics and `curio://{slug}/handoff` actually prove; measured viewer comparison; open host checklist |
| **[Phase 4 Verification](docs/phase4-verification.md)** | Batched export reads, per-replica session/subscription and work-lane limits, replica recovery, portable ZIP profile and A-to-B import evidence on SQLite and Postgres 16 |
| **[ChatGPT & Claude Web](docs/web-connectors.md)** | Add Curio as a custom MCP connection and install the skill in either web app |
| **[Always-On Agents](docs/always-on-agents.md)** | Run multiple named `pi`, Claude Code, Codex, opencode, or ACP agents against Curio comments with status reactions |
| **[Multi-Agent Task Board Workflow](docs/multi-agent-workflow.md)** | Chain pm → programmer → qa agents on one board with per-card lanes and hop budgets |
| **[Building Live Artifacts](docs/live-artifacts.md)** | Zero-reload live dashboards via `window.curio.storage.onChange`, scheduled connectors, and agent push updates |
| **[Deployment & Operations](docs/deployment.md)** | `docker run`, Docker Compose (SQLite, Postgres 16, RustFS S3), Kubernetes Helm chart, Tailscale native sidecar, operator runbook |
| **[Authentication & Identity](docs/authentication.md)** | `local`, `magic_link`, `oidc` (Okta & Keycloak), `hybrid`, `plugin` (Tailscale `WhoIs`, Aperture, Envoy Gateway, custom ESM), invite delivery (magic link vs SSO notice, `POLICY_SSO_DOMAINS`), SCIM 2.0 |
| **[Configuration Reference](docs/configuration.md)** | Every environment variable with its default, grouped by area |
| **[Monitoring, Logging & Audit](docs/monitoring.md)** | `/healthz`, `/readyz`, Prometheus `/metrics` & alerts, JSON log redaction, audit chain verification & SIEM JSONL export |
| **[Production Readiness](docs/production-readiness.md)** | Dual-origin TLS, Postgres 16 least-privilege `audit_log` role, multi-replica assets/exports, Go/No-Go checklist |
| **[Performance Baselines](docs/performance-baselines.md)** | Phase 1 server and browser baselines plus the Phase 3 gallery-transfer and cold/warm viewer comparison: gallery and MCP listing, metadata-only versus full reads, bulk export queue, AI metering, reconnection, LCP and INP |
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

The stdio connector reuses the OAuth profile saved by `curio-mcp login` when no explicit token is set, and `npx -y curio-mcp doctor` checks reachability, authentication, scopes and visible MCP tools without mutating anything. Explicit `CURIO_TOKEN` + `CURIO_URL` always takes precedence.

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
npx -y curio-mcp export <slug> --out artifact.curio.zip
npx -y curio-mcp export <slug> --out with-records.curio.zip --history --comments
npx -y curio-mcp import artifact.curio.zip --json
npx -y curio-mcp doctor --url https://curio.example.com --json
```

Credentials are stored in `~/.config/curio/credentials.json` (`0600`). Access tokens expire after 15 minutes and rotate automatically; concurrent refreshes are serialized across processes, and replaying a rotated refresh token revokes the entire token family. `doctor` reports redacted diagnostics as text or JSON and exits nonzero on an error (warnings still exit zero). Pass `--artifact-scope <slug>` to restrict a session to specific artifacts.

**Portable copies.** `curio-mcp export` downloads one artifact as a bounded `curio.portable` v1 ZIP (25 MiB cap) and refuses to overwrite an existing `--out` file; `curio-mcp import` creates a fresh private v1 owned by you, never restoring grants, credentials, capabilities or runtime state. History and comments travel only with `--history` / `--comments` and remain archive records. The same operations are `POST /api/v1/artifacts/:slug/portable` and `POST /api/v1/artifacts/import`. What travels, what stays behind, the ZIP profile and the import policy are in [Phase 4 verification](docs/phase4-verification.md#43-portable-archives).

---

## Deployment

All container deployments pull `ghcr.io/zazathomas/curio:latest` and support dual-origin isolation (`BASE_URL` + `RENDER_ORIGIN`).

| Stack | Command | Best For |
|---|---|---|
| **Docker Compose (SQLite)** | `docker compose -f docker-compose.sqlite.yml up -d` | Single-node teams with isolated no-network `export-worker` |
| **Docker Compose (Postgres 16)** | `docker compose up -d` | Multi-user teams with least-privilege `curio_app` role + `export-worker` |
| **Docker Compose (+ RustFS S3)** | `docker compose -f docker-compose.yml -f docker-compose.s3-rustfs.yml up -d` | S3-compatible object storage overlay (works with Postgres or SQLite) |
| **Kubernetes (Helm Chart)** | `helm upgrade --install curio charts/curio -f values-prod.yaml` | Production Kubernetes with NetworkPolicy, HPA/PDB, dual-host Ingress, optional Tailscale sidecar |

See [`docs/deployment.md`](docs/deployment.md) for full `.env`, `values-prod.yaml`, reverse-proxy, and upgrade instructions, [`docs/deployment.md#operator-runbook`](docs/deployment.md#operator-runbook) for the operator runbook (restoring a soft-deleted artifact with `POST /api/v1/admin/artifacts/:slug/restore`, `/metrics` access rules, and what to do when `/api/v1/admin/audit/verify` reports `ok: false`), and [`docs/production-readiness.md`](docs/production-readiness.md) for the pre-launch checklist.

---

## Capabilities

- **Library & governance**: nested folders with inherited ACLs, rolling version retention with `legal_hold`, organization templates, `curio://` backlinks, declared **source pins** (an artifact records the exact version of another artifact it was checked against; the Inspect drawer shows *Source has changed* with a link to that exact diff once the source moves on), and `curio_set_governance` over MCP.
- **Review loop**: read-only-by-default co-editing over Yjs, anchored comments and edit requests across all six anchor kinds, task boards with 3-way merge, staged proposals with an optional **Require proposals for edits** lock, slide proposals reviewed with before/after thumbnails and collapsed unchanged runs, MCP resource subscriptions, and a signed-in **Inbox** (`/inbox`) that gathers your open `@mentions`, proposals you can review, and your agents' confirmation requests — each with its reason and an exact link to the thread, diff, or decision, and (for mentions and proposals) a **Copy for agent** handoff that names that one item.
- **Inline previews and faster viewing**: a compatible MCP Apps host can render a trusted, static, version-pinned preview of the exact artifact returned by `curio_get`, with an **Open exact version** action; text-only hosts and the CLI keep the unchanged result and URL. The web viewer paints HTML/React from metadata plus the exact-version render document and loads comments, history and grants separately, so secondary data does not delay the preview; source-driven viewers keep their existing source path.
- **Cross-agent handoff**: a resource-capable host can read compact `curio://{slug}/handoff` metadata — exact current version and hash, bundle manifest, latest change, outstanding edit tasks and proposals, exact-version checks and readable source pins. It is filtered by `curio:read`, artifact scope and live role, fences authored text, and never returns source or a staged payload.
- **Check before sharing**: on HTML and React artifacts, **Checks** runs the exact version on screen in desktop and mobile previews in your own browser — no install, no server-side browser — and records what happened while it started (script errors, blocked requests, failed resources, horizontal overflow). Findings are pinned to the version, stored as enums and positions only, and readable by your agent with `curio_get include_checks=true`; they never gate sharing. Controlled by `ARTIFACT_CHECKS_ENABLED` (default on).
- **Stateful artifacts**: per-artifact KV storage with per-viewer consent, in-artifact AI through an OpenAI-compatible proxy, operator-allowlisted view-time connectors, scheduled dashboard refreshes with a **freshness bar** (last successful refresh, expected interval, failed or paused attempts, overdue state), scanned assets with optional S3 offload, and no-network exports (PDF, DOCX, PPTX, XLSX, PNG, ZIP).
- **Correct exports, metering and agent reads**: bulk export walks the library in immutable ID order, rechecks download access before releasing the ZIP and refuses with `413 payload_too_large` above 200 artifacts instead of returning a partial archive; `ai.complete` meters total input plus output tokens, reserves them before the upstream call and settles each call exactly once (the label-free `curio_ai_usage_*_total` counters expose how often the settlement differed); reads can ask for a version's metadata without its content; MCP `resources/list` is paginated with a cursor; and missing and inaccessible artifacts are indistinguishable to an agent.
- **Bounded reads and safe retries**: `curio_get` can return a file manifest, one bundle file, a line window, bounded search matches, a continuation pinned to its version, file and requested range or an unchanged-payload preflight instead of the whole bundle; `curio_diff summary:true` reports per-file counts without hunk text, and `curio_patch if_sha256` preflights the parent. Source is fenced as untrusted data. Optional 24-hour idempotency (`Idempotency-Key` over REST, `idempotency_key` over MCP) deduplicates create, fork, comments, proposals, sharing and exports while re-checking current authorization on replay; different input is `409 idempotency_mismatch`.
- **Scale, recovery and portable copies**: bulk export resolves pinned versions in chunks of 50 through a narrow projection (in the 101-item fixture, 6 version reads instead of 101) with the same order, ZIP and limits. MCP sessions are ephemeral per replica and bounded at 1,000 per replica / 50 per principal; subscriptions at 500 per artifact / 25 per principal / 2,000 per replica; every costly lane (export, transpile, AI, connector) has a bounded slot count and wait queue with a `503 work_overloaded` + `Retry-After` refusal. A replacement replica returns a marked 404, and the connector re-initializes, replays only authorized subscriptions and recovers an idle stream on its own. `curio-mcp export` / `import` (or the REST endpoints) move one artifact as a bounded `curio.portable` v1 ZIP with optional archive-only history/comments; import creates a fresh private v1 and restores no privilege. Per-replica limits and measured evidence are in [production readiness](docs/production-readiness.md#bounded-work-and-mcp-state) and [Phase 4 verification](docs/phase4-verification.md).
- **Identity & compliance**: `local`, `magic_link`, `oidc`, `hybrid`, and `plugin` auth, SCIM 2.0, retention sweeps, publish-time secret scanning, controlled embedding, and custom branding.

Each of these is explained in [Curio Concepts](docs/concepts.md); the knobs that control them are listed in the [Configuration Reference](docs/configuration.md).

### Check an artifact before sharing

Open an HTML or React artifact and click **Checks** (or **Browser checks…** in the actions menu). The exact version on screen starts in a **Desktop · 1280 × 800** and a **Mobile · 390 × 844** preview; each ends `pass`, `error`, or `inconclusive`, and you see the observed symptoms on screen. Alongside script errors, blocked requests, failed resources, missing script/stylesheet dependencies and horizontal overflow, a blank render is re-measured before it is reported; unnamed controls, missing image alt text and a missing page language appear as **advisory accessibility hints** that never change the outcome. Editors can then **Record findings for v{N}**. Checks observe startup only, in your browser; they do not exercise interactions and a pass is not a guarantee for other browsers or devices. Visual judgment stays with you — the previews remain visible.

Your agent reads the same record for a pinned version and can propose a fix, but can never run a check itself:

```json
{ "artifact": "quiet-harbor-4f2a", "version": 4, "include_checks": true }
```

```json
{
  "checks": {
    "enabled": true, "applicable": true, "version": 4, "status": "error",
    "runs": [{ "version": 4, "status": "error",
               "desktop": { "outcome": "error", "error": { "category": "runtime", "line": 12, "column": 3 } },
               "mobile":  { "outcome": "pass",    "error": null } }]
  }
}
```

Only the category (`runtime`, `console`, `resource`, `layout`, `timeout`, `csp`, `other`) and a line/column are ever stored — never a message or stack. Findings are kept per version (latest 10 runs), disappear with a pruned version, and are available over REST at `GET /api/v1/artifacts/:slug/checks?version=N` and in Prometheus as `curio_checks_*_total`. Set `ARTIFACT_CHECKS_ENABLED=false` to remove the surface on a deployment.

To track whether a check led to a fix, compare the `corrected_before_share` and `failed_versions` counters of the `curio_checks_*_total` family; `uncorrected_at_share` counts failures still standing when the artifact was shared.

### Check a proposal before merging it

The Proposals drawer previews the selected HTML or React proposal side by side: its **exact base version** and its **exact staged output** (the compiled React bundle included), each in the same sandbox as a published version, whether the deployment uses `RENDER_ORIGIN` or the `srcdoc` fallback. Beside the frames it separates what was **inferred** from authored source (literal `window.curio` runtime calls and connector tool names), what the artifact already **inherits** (declared capabilities and connector tools; proposals change no grants), and **live** refresh context. The owner's confirmation shows the authoritative privilege delta from the queued payload — added capabilities, connector tools and grant principals — before anything is applied. The reviewer's browser can run the same desktop and mobile startup checks on the proposed output and **Record findings** on the proposal. Those findings stay with the proposal — v{N} is untouched, nothing is shared, and a pass says the output started, not that it looks right. Agents cannot preview, check, or read proposal findings. The author answers a failed check with a revision (`curio_propose` with `revises_proposal_id`), and a stale or superseded search-and-replace proposal is carried forward with **Reapply to v{N}** (REST `POST /api/v1/artifacts/:slug/proposals/:id/reapply` or `curio_proposal_reapply`): every original hunk must still match exactly once, the result is a new proposal linked to the untouched original, and nothing is merged automatically. The `curio_proposals_*_total` counters (`corrected_by_revision`, `reapplied`) measure both outcomes; see [Monitoring](docs/monitoring.md#review-measurements).

### Preview, hand off and verify

For display, use `curio_get` with `preview_only: true`. This keeps executable and bundle source out of the entire response. Normal editing reads still carry the requested source, even when a host forwards the result to its app.

A host that advertises the MCP Apps extension receives a fixed, read-only preview document through `ui://curio/preview.html`. It shows the title, exact version, a bounded inert excerpt and a link to `/a/{slug}/v/{N}`; it never executes artifact HTML/React/SVG, loads no remote asset, and receives no storage, AI, connector or download capability. A host that does not negotiate the extension gets the same text result and URL as before; the fixed app resource is readable with `curio:read` alone because it holds no artifact data. The offline phase-exit spec exercises opaque-origin hosts over both Streamable HTTP and the spawned stdio connector, inert Markdown text, a link-only bundle preview, a text-only host and a CLI `get`. **Claude Desktop and VS Code Copilot are still pending manual acceptance** — see the [external host checklist](docs/phase3-verification.md#external-host-acceptance-checklist) before claiming host support.

For a fresh agent, read `curio://{slug}/handoff` (a resource template, not a new tool): it returns the exact version and hash, bundle manifest, latest change, open work, exact-version checks and readable source pins, with authored text fenced. If the connection does not expose the template, start with `curio_get` and use bounded reads from there.

---

## Security Model

See [SECURITY.md](SECURITY.md) for private vulnerability reporting and [Curio Concepts: The Sandbox & Capabilities](docs/concepts.md#the-sandbox--capabilities) for the full model.

> [!IMPORTANT]
> User-authored HTML and React never execute on `BASE_URL`. They run on `RENDER_ORIGIN` (or in a `srcdoc` iframe) with `sandbox="allow-scripts"` only — never `allow-same-origin` — with `default-src 'none'`, `connect-src 'none'`, no cookies, and no parent DOM access.

Magic links are redeemed only by `POST /auth/verify`, OAuth refresh-token replay revokes the whole token family, MCP hides unauthorized tools and enforces scopes plus artifact roles on every call, risky agent actions wait for a human `HL-2` confirmation, and the audit log is a serialized SHA-256 hash chain. Configure SMTP on shared deployments: where it is unset (local and evaluation setups), sign-in links go to an owner-only local mail sink (`EMAIL_SINK_DIR`, 24-hour retention by default), never to stdout or the log, and revoking a token or a session closes the live streams it opened on every replica.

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
# Phase 2 transport parity and two-agent release workflow (all HTTP/stdio pairings)
pnpm test:sqlite packages/curio-mcp/test/{transport-parity,phase2-release}.test.ts
pnpm test:pg packages/curio-mcp/test/{transport-parity,phase2-release}.test.ts
# Phase 4 bounded export, admission, recovery and portable-copy fixtures
pnpm test:sqlite apps/server/test/phase4-export-perf.test.ts apps/server/test/phase4-overload.test.ts apps/server/test/phase4-sessions.test.ts packages/curio-mcp/test/phase4-restart.test.ts
pnpm test:pg apps/server/test/phase4-export-perf.test.ts apps/server/test/phase4-overload.test.ts apps/server/test/phase4-sessions.test.ts packages/curio-mcp/test/phase4-restart.test.ts
pnpm exec playwright test e2e/phase4-portability.spec.ts
# Phase 1 performance baselines (docs/performance-baselines.md)
pnpm exec tsx scripts/capture-phase1-baselines.ts --check
pnpm exec playwright test e2e/perf-baselines.spec.ts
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

Every variable, grouped by area with its default, is listed in the [Configuration Reference](docs/configuration.md).

</details>

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/curio-banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/curio-banner-light.svg" />
  <img alt="Curio — Multi-Agent Artifacts" src="docs/assets/curio-banner-light.svg" width="880" />
</picture>

<br />
<br />

[![Publish Curio](https://github.com/zazathomas/curio/actions/workflows/publish.yml/badge.svg)](https://github.com/zazathomas/curio/actions/workflows/publish.yml)
[![GHCR Image](https://img.shields.io/badge/ghcr.io-curio-1a1f25?logo=docker&logoColor=white)](https://github.com/zazathomas/curio/pkgs/container/curio)
[![Multi-Arch](https://img.shields.io/badge/arch-amd64%20%7C%20arm64-2358C9)](#deployment)
[![npm curio-mcp](https://img.shields.io/npm/v/curio-mcp?label=curio-mcp&color=0B6248)](https://www.npmjs.com/package/curio-mcp)
[![MCP Tools](https://img.shields.io/badge/MCP-26%20tools%20%C2%B7%2012%20types-2358C9)](#supported-artifact-types)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-1D7A2E?logo=node.js&logoColor=white)](#local-development)

<br />

**Start a dashboard in Claude Code, review it in your browser, and keep working on it in Codex.**
<br />
A self-hosted alternative to Claude Artifacts with one permanent URL, version history, proposals, and real-time collaboration across every AI tool.

<br />

[Screenshots](#screenshots) · [Workflow Demo](#end-to-end-multi-agent-workflow) · [Highlights](#highlights) · [Quick Start](#quick-start) · [Connect an Agent](#connect-an-agent) · [Security](#security-model) · [Deployment](#deployment) · [Local Dev](#local-development) · [Architecture](#architecture) · [Live Docs](https://curio.z3cyber.dev/a/noble-ridge-4b0185)

</div>

---

## Screenshots

<table>
  <tr>
    <td align="center" colspan="2">
      <img src="docs/assets/screenshot-library.png" alt="Curio artifact library grid with interactive dark-mode React dashboards" width="860" />
      <br />
      <sub><b>Artifact Library</b> · Interactive Dark-Mode React Dashboards, Boards, Decks, Diagrams &amp; RFCs</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/screenshot-viewer.png" alt="Curio sandboxed interactive React dashboard viewer in soft dark mode" width="420" />
      <br />
      <sub><b>Sandboxed React Viewer</b> · Live Recharts, Demand Simulator, Cluster Drill-Down &amp; Comments</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/screenshot-review.png" alt="Curio side-by-side proposal review and diff" width="420" />
      <br />
      <sub><b>Proposal Review</b> · Side-by-Side v1 vs. Proposed Preview &amp; One-Click Merge</sub>
    </td>
  </tr>
</table>

---

## End-to-End Multi-Agent Workflow

1. **Claude Code** publishes a React + Recharts dashboard with `curio_create`.
2. **In Curio**, a reviewer tries the demand simulator and leaves a comment asking for a region filter, a June ARR forecast, and cluster costs that add up to the displayed total.
3. **Codex CLI** reads the comment and dashboard with `curio_comments_list` and `curio_get`, then calls `curio_propose`. Version 1 stays live during review.
4. **In Curio**, the reviewer compares both versions, runs the startup checks, and merges the proposal. At the same URL, the reviewer selects EU-West in **v2** and checks the forecast under higher demand.

<p align="center">
  <img src="docs/assets/demo-workflow.gif" alt="Claude Code publishes a dashboard, Codex proposes changes from a Curio comment, and a reviewer merges v2 and tests the EU-West forecast." width="860" />
  <br />
  <sub>Recorded with Claude Code (using DeepSeek) and Codex CLI on a local Curio server. Wait times are shortened and account usage notices are hidden.</sub>
</p>

---

## Highlights

- **Switch Agents Without Starting Over**: Every artifact has its own URL, version history, and structured [MCP handoff](docs/mcp-transport.md#7-resources-beyond-artifact-reads). Start a dashboard in Claude Code, leave comments in your browser, and hand the link to Codex, pi, or opencode without copying chat history.
- **Review Before Publishing**: Stage agent edits as **Edit Proposals** instead of overwriting live work. Compare the exact base version and proposed render side by side, inspect source diffs, run desktop/mobile startup checks, and merge to publish a new version at the same link.
- **Live Collaboration & Real-Time Editing**: Co-edit Markdown, slide decks, and Excalidraw diagrams live over Yjs WebSockets, edit CSV grids and Kanban boards directly in the browser, and track `@mentions`, proposals, and agent confirmations in your personal **Inbox**.
- **Sandboxed Interactive Apps + Live Data**: Render HTML and React/TSX artifacts inside opaque-origin `<iframe sandbox="allow-scripts">` frames with offline-vendored libraries (`react`, `recharts`, `d3`, `chart.js`, `lucide-react`) and permission-checked [storage, AI, and scheduled connector](docs/live-artifacts.md) bridges.
- **Portable & Self-Hosted**: Run on SQLite for a single server or Postgres 16 for a team. Download source, export PDF/DOCX/PPTX/XLSX/PNG/ZIP via a zero-egress worker, or [move private artifacts between Curio servers](#move-an-artifact-between-servers) with `curio-mcp`.
- **Optional Offline Visual Inspection**: Off by default; operators can enable an isolated no-network Chromium worker so multimodal agents with the explicit `curio:inspect` scope can capture pinned screenshots and pixel comparisons without affecting browser checks or sharing.

---

## Supported Artifact Types

**12 built-in artifact types** rendered natively in Curio's isolated viewer and editable by humans and MCP agents:

| Artifact Type | MIME Type | Highlights |
| --- | --- | --- |
| **Interactive HTML** | `text/html` | Sandboxed iframe, optional `window.curio` storage/AI/connector bridge, standalone export |
| **React / TSX App** | `application/vnd.curio.react` | Server-side `esbuild` transpilation, multi-file bundles, offline vendored React/Recharts/D3/Chart.js |
| **Markdown** | `text/markdown` | Real-time TipTap + Yjs collaborative editing, KaTeX math, outline navigation, PDF/DOCX export |
| **Slide Deck** | `application/vnd.curio.slides` | Marp-compatible `---` Markdown slides, live collaborative editing, presentation mode, PPTX/PDF export |
| **Task Board** | `application/vnd.curio.board+json` | Kanban columns, priorities, card links, and multi-agent workflow handoffs |
| **Mermaid Diagram** | `application/vnd.curio.mermaid` | Offline-rendered flowcharts, sequence, ER, and architecture diagrams |
| **Excalidraw** | `application/vnd.excalidraw+json` | Collaborative whiteboard canvas with live Yjs sync |
| **CSV Spreadsheet** | `text/csv` | Interactive grid editor with formula-safe XLSX export |
| **SVG Graphic** | `image/svg+xml` | Sanitized vector preview and PNG export |
| **Source Code** | `application/vnd.curio.code` | Syntax-highlighted code viewer with line numbers and diff support |
| **JSON** | `application/json` | Structured formatted JSON viewer |
| **Plain Text** | `text/plain` | Clean monospaced text viewer with version diffs |

---

## Quick Start

### Run locally with Docker

For a single-user trial with the published multi-arch image:

```bash
docker run --rm -p 127.0.0.1:3000:3000 \
  -e BASE_URL=http://localhost:3000 \
  -e AUTH_MODE=local \
  -e LOCAL_DEV_EMAIL=you@localhost \
  -e ALLOW_NON_LOOPBACK_LOCAL_AUTH=true \
  -e SQLITE_PATH=/data/curio.db \
  -e SESSION_SECRET="$(openssl rand -base64 32)" \
  -v curio-data:/data \
  ghcr.io/zazathomas/curio:latest
```

Open **`http://localhost:3000`** and choose **Continue as local developer**. In **Owned**, the **Getting started** guide helps you connect an agent — or choose **Continue without an agent → Create private sample** to try a live proposal review immediately. The Docker volume keeps your library across restarts (pin `SESSION_SECRET` to stay signed in).

> [!WARNING]
> Local sign-in is for your machine only. Keep the `127.0.0.1` loopback binding — `ALLOW_NON_LOOPBACK_LOCAL_AUTH=true` lets the container accept Docker's bridge. Never expose local auth through a public proxy or tunnel.

### From a source checkout (Docker Compose)

To build from the repository with the isolated no-network export worker and Mailpit:

```bash
git clone https://github.com/zazathomas/curio.git
cd curio
ALLOW_NON_LOOPBACK_LOCAL_AUTH=true docker compose -f docker-compose.dev.yml up --build
```

Keep Mailpit private on a trusted machine: it captures development email. For a native Node.js setup, see [running from source](docs/deployment.md#local-evaluation-pnpm-or-docker-run).

---

## Connect an Agent

Curio works with any **Model Context Protocol (MCP)** client — including Claude Code, Codex, pi, opencode, Cursor, VS Code (Copilot), Gemini CLI, and Claude/ChatGPT on the web. Curio itself needs no model API key to publish or edit artifacts.

Open **Owned → Getting started** inside Curio to copy host-specific config, download `SKILL.md` (or the full skill ZIP), and run a verification prompt.

### Streamable HTTP (recommended)

Point your local MCP client at `http://localhost:3000/mcp` and authorize in your browser with your Curio account. For example, with Codex:

```bash
codex mcp add curio --url http://localhost:3000/mcp
# Only if the add command didn't start sign-in:
codex mcp login curio
```

For [Claude Web or ChatGPT Web](docs/web-connectors.md), use an approved HTTPS endpoint reachable by the provider, not localhost.

### Stdio connector (`curio-mcp`)

For stdio-only hosts, run `npx -y curio-mcp@1.0.1` with `CURIO_URL` set to your app URL (without `/mcp`). Sign in once with `curio-mcp login`, or pass a scoped API token from **Settings → API tokens** via `CURIO_TOKEN`. See [saved OAuth and diagnostics](docs/agents.md#reuse-oauth-credentials--run-doctor).

[Claude Code](docs/agents.md#claude-code) · [Codex](docs/agents.md#codex) · [pi](docs/agents.md#pi) · [opencode](docs/agents.md#opencode) · [Cursor](docs/agents.md#cursor) · [VS Code (Copilot)](docs/agents.md#vs-code-copilot) · [Gemini CLI](docs/agents.md#gemini-cli) · [Web Connectors](docs/web-connectors.md) · [Agent Skill](packages/curio-mcp/SKILL.md)

### Try a cross-agent handoff

1. Ask your first agent:
   > Create a private HTML dashboard in Curio with sample release data for three regions. Show deployments and failures by week. Give me the browser link.
2. Open the link, leave a comment, then paste the URL into a different connected agent:
   > Read the Curio handoff and my comments for this URL. Propose a region filter without publishing it. Tell me what changed and where to review it.
3. Open **Review** in Curio to compare the live base and proposal side by side and merge when ready.

To have a named agent respond to `@mentions` or work through board cards in the background, set up an [always-on agent](docs/always-on-agents.md) or see the [multi-agent board example](docs/multi-agent-workflow.md).

### Move an artifact between servers

With the [CLI](packages/curio-mcp/README.md) signed in to the source server, replace `your-slug` with the part after `/a/` in the artifact URL:

```bash
npx -y curio-mcp export your-slug --out report.curio.zip
npx -y curio-mcp login --url https://destination.example.com
npx -y curio-mcp import report.curio.zip --json
```

Import creates a **new private version 1** with the same source hash and revalidated images. Access grants, credentials, runtime permissions, and stored application data never travel. See [archive limits and import policy](docs/production-readiness.md#portable-archives).

---

## Security Model

- **Private by Default & Role/Scope Intersection**: Every agent action requires *both* the matching credential scope (`curio:*`) and the user's live effective role on that artifact. Owners can require proposals instead of direct edits, and server policy can gate agent shares, public links, deletions, and new privileges behind human approval.
- **Opaque-Origin Sandbox & Separate Render Origin**: HTML and React artifacts render inside `<iframe sandbox="allow-scripts">` (never `allow-same-origin`) with strict `default-src 'none'` / `connect-src 'none'` CSP and an optional dedicated `RENDER_ORIGIN` host.
- **Permission-Checked Bridge & Tamper-Evident Audit Log**: Optional storage, AI proxy, and connector capabilities communicate over a Zod-validated `MessageChannel` with per-viewer consent. Every audit entry is hash-chained (`SHA-256`).
- **Opt-In Offline Visual Inspection**: Disabled by default (`INSPECTION_ENABLED=false`). When enabled, `curio_inspect` runs in a separate no-network Chromium worker with the Chromium sandbox active, never persists screenshots, and never replaces human browser checks. See [visual inspection](docs/agents.md#visual-inspection-curio_inspect).

Self-hosting controls where Curio stores your work; connected agents may still send content to their model providers. Choose agents, scopes, and providers accordingly.

[Access & sandbox details](docs/concepts.md) · [Authentication](docs/authentication.md) · [Report a security issue](SECURITY.md)

---

## Deployment

Pre-built multi-architecture images (`linux/amd64` and `linux/arm64`) are published to GitHub Container Registry with build provenance attestations:

- **Latest `main` build**: `ghcr.io/zazathomas/curio:main`
- **Pinned releases**: `ghcr.io/zazathomas/curio:vX.Y.Z` *(plus `:latest` on stable releases)*

Use **SQLite** for a single server or **Postgres 16** for a team deployment. Both Docker Compose and the hardened [Helm chart](charts/curio) support a separate `RENDER_ORIGIN`, a no-egress export worker, and an opt-in no-network visual inspection worker. For a shared instance, configure HTTPS, a distinct `RENDER_ORIGIN`, persistent storage, and OIDC / magic-link / gateway identity before inviting users.

[Deployment guide](docs/deployment.md) · [Configuration](docs/configuration.md) · [Monitoring](docs/monitoring.md) · [Production checklist](docs/production-readiness.md)

---

## Local Development

Requires **Node.js 22+** and the `pnpm` version pinned in `package.json`:

```bash
pnpm install
pnpm dev
```

### Scripts

| Command | Description |
| --- | --- |
| `pnpm dev` | Build shared/vendor bundles and start the server in dev mode |
| `pnpm build` | Build shared schemas, vendored libs, web SPA, server, workers, and `curio-mcp` |
| `pnpm typecheck && pnpm lint` | Strict TypeScript check and ESLint across all workspaces |
| `pnpm test:sqlite` | Run the Vitest unit and integration suite against SQLite |
| `pnpm test:pg` | Run Postgres 16 parity tests in a disposable Docker container |
| `pnpm test:e2e` | Run the Playwright Chromium E2E and sandbox security suite |
| `pnpm test:e2e:sharded` | Build once and run the full SQLite browser suite across isolated shards |
| `pnpm test:tablets` | Run eight touch/tablet Playwright profiles (`chromium` + `webkit`) |
| `node scripts/e2e-shards.mjs --list` | Verify Playwright spec inventory and estimated per-shard load |
| `./scripts/helm-verify.sh` | Lint and template-verify the hardened Kubernetes Helm chart |

---

## Architecture

Monorepo built with **pnpm**, **TypeScript (strict ESM)**, **Node 22 + Hono**, **React 19 + Tailwind CSS**, and **Drizzle ORM** (SQLite + Postgres 16):

```text
curio/
├── apps/
│   ├── server/              # Hono REST API, Streamable HTTP /mcp, OAuth 2.1, SCIM 2.0, Yjs WS, esbuild TSX
│   ├── web/                 # React 19 + Vite + Tailwind SPA, TipTap, Marp slides, Excalidraw, CSV, Boards
│   ├── export-worker/       # No-network headless Chromium worker (PDF, DOCX, PPTX, formula-safe XLSX, PNG, ZIP)
│   └── inspection-worker/   # Opt-in no-network Chromium worker for curio_inspect visual captures
├── packages/
│   ├── curio-mcp/           # Stdio MCP connector (npx curio-mcp), OAuth login, CLI, and portable SKILL.md
│   └── shared/              # Zod schemas, MIME types, role/scope matrices, patch & diff engines
├── charts/curio/            # Hardened Kubernetes Helm chart (dual-host ingress, no-egress workers, Tailscale)
├── e2e/                     # Playwright E2E, sandbox isolation, and tablet touch suites
└── docs/                    # Architecture, MCP transport, authentication, deployment, and PRD
```

[Documentation index](docs/README.md) · [Use cases](docs/use-cases.md) · [Product & API contracts](docs/PRD.md) · [Contributing](CONTRIBUTING.md) · [Engineering guide](AGENTS.md)

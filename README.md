<h1 align="center">
  <img src="docs/assets/curio-wordmark.svg" alt="Curio" width="275" height="80" />
</h1>

**Start a dashboard in Claude Code, review it in your browser, and keep working on it in Codex. One link, one version history.**

Curio is a self-hosted alternative to Claude Artifacts for people who use more than one AI tool. An *artifact* is a document, dashboard, prototype, or other piece of work that lives on your server. Its source, version history, and review conversations stay together when you switch chats, models, or editors.

[Try it locally](#quick-start) · [Connect an agent](#connect-an-agent) · [Explore the docs in Curio](https://curio.z3cyber.dev/a/noble-ridge-4b0185) · [Self-host for a team](#deployment)

## What changes when the work has its own URL?

A teammate opens your release dashboard and comments on the deployment chart: “Can we break this down by region?” You paste the link into a fresh Codex session and ask it to propose that change.

Codex can read the current version, open requests, and file list without the original chat. It can inspect just the chart component and stage a patch. You compare the two previews in Curio and merge the change when you're ready. **Your teammate's link now shows the revised dashboard.** A link to a specific retained version still shows that snapshot.

| When you want to… | What Curio gives you |
|---|---|
| Switch agents without starting over | A [handoff](docs/mcp-transport.md#7-resources-beyond-artifact-reads) with the current version, recent change, relevant files, open work, and check results the next agent is allowed to see. |
| Review before publishing | Use **Needs review** to find open changes, compare the exact base and proposal, and inspect the source diff. Run desktop and mobile startup checks before you share. Optionally enable the isolated offline worker so a multimodal agent can call `curio_inspect` for pinned screenshots and visual comparisons without changing checks or sharing. |
| Work together | Follow Markdown, slide and Excalidraw edits live without entering Edit mode. Edit CSVs and task boards directly. New invitations appear in **Shared with me** without another login. |
| Keep a dashboard current | [Live data updates](docs/live-artifacts.md) through shared storage or scheduled connectors, with a freshness indicator when a refresh is late or fails. |
| Take your work elsewhere | Download source, export a standalone HTML page or supported document format, or [move a private copy](#move-an-artifact-between-servers) with its images to another Curio server. |

Curio works with clients that speak the **Model Context Protocol (MCP)**, including Claude Code, Codex, pi, and opencode. Curio itself needs no model API key to publish or edit artifacts. You can separately enable AI calls *inside* an artifact.

## Quick start

### Run locally with Docker

For a single-user trial with the published image, run:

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

Open [localhost:3000](http://localhost:3000) and choose **Continue as local developer**. In **Owned**, the first-run guide helps you connect an agent. To try Curio without one, choose **Continue without an agent → Create private sample**. Open the proposal to review a real change. The Docker volume keeps your library after the container stops. This example generates a new session secret on each start, so you'll need to sign in again.

> [!WARNING]
> Local sign-in is for your machine only. Keep the loopback port binding. The override lets the container accept connections from Docker's bridge. Never expose this setup through a public proxy or tunnel.

### From a source checkout (Docker Compose)

To build from the repository and include the isolated export worker and Mailpit:

```bash
git clone https://github.com/zazathomas/curio.git
cd curio
ALLOW_NON_LOOPBACK_LOCAL_AUTH=true docker compose -f docker-compose.dev.yml up --build
```

Use this development stack on a trusted machine. Keep Mailpit private too: it receives development email. For a native Node.js setup, see [running from source](docs/deployment.md#local-evaluation-pnpm-or-docker-run).

## Connect an agent

Open **Owned → Getting started** and choose your host. Copy its connection settings, install the optional Curio skill, and run the verification prompt. The guide offers both `SKILL.md` and a ZIP with reference files from your deployment.

For an MCP client running on the same computer as Curio, add `http://localhost:3000/mcp` and authorize it in your browser. Use the same Curio account you used to create the artifact, or an account you've granted access to. For example, with Codex:

```bash
codex mcp add curio --url http://localhost:3000/mcp
# Only if the add command didn't start sign-in:
codex mcp login curio
```

For [Claude Web or ChatGPT Web](docs/web-connectors.md), use an approved HTTPS endpoint reachable by the provider, not localhost. Never expose the development login.

For a **stdio** host, run `npx -y curio-mcp@1.0.1` as the MCP server and set `CURIO_URL` to the app URL without `/mcp`. Sign in once with `curio-mcp login`, or supply a scoped API token from **Settings → API tokens** as `CURIO_TOKEN` through the host’s secret store. See [saved OAuth and diagnostics](docs/agents.md#reuse-oauth-credentials--run-doctor).

[Claude Code](docs/agents.md#claude-code) · [Codex](docs/agents.md#codex) · [pi](docs/agents.md#pi) · [opencode](docs/agents.md#opencode) · [Cursor](docs/agents.md#cursor) · [VS Code (Copilot)](docs/agents.md#vs-code-copilot) · [Gemini CLI](docs/agents.md#gemini-cli) · [ChatGPT and Claude on the web](docs/web-connectors.md) · [Optional agent skill](packages/curio-mcp/SKILL.md)

### Try a handoff

Ask your first agent:

> Create a private HTML dashboard in Curio with sample release data for three regions. Show deployments and failures by week. Give me the browser link.

Open the link, leave a comment, then paste the URL into a different connected agent's chat:

> Read the Curio handoff and my comments for this URL. Propose a region filter without publishing it. Tell me what changed and where to review it.

Open **Proposals** in Curio to compare and merge. A normal MCP connection responds when you ask it to. To have a named agent respond to `@mentions` or work through cards in the background, set up an [always-on agent](docs/always-on-agents.md) on a machine you control. See the [multi-agent board example](docs/multi-agent-workflow.md).

## Move an artifact between servers

With the [CLI](packages/curio-mcp/README.md) signed in to the source server, replace `your-slug` with the part after `/a/` in the artifact URL:

```bash
npx -y curio-mcp export your-slug --out report.curio.zip
npx -y curio-mcp login --url https://destination.example.com
npx -y curio-mcp import report.curio.zip --json
```

Import creates a **new private version 1** with the same source hash and revalidated images. The original stays put. Access grants, credentials, runtime permissions, and stored application data do not travel. History and comments are optional archive records, not restored collaboration state. See [archive limits and import policy](docs/production-readiness.md#portable-archives).

## Security model

Artifacts start private. Each agent can act only within both its credential scopes and the user's permissions on that artifact. Owners can require proposals instead of direct edits. Server policy can require human approval for sharing, public links, deletion, and new privileges.

HTML and React run in sandboxed frames. Direct network connections are blocked by default. Curio bundles common libraries locally and mediates optional storage, AI, and connector access through a permission-checked bridge. Compatible MCP Apps hosts can display static previews; executable artifacts open in Curio's isolated viewer. Optional visual inspection is **off by default**: when an operator enables it, a separate no-network Chromium worker captures bounded screenshots of an exact published version, proposal side or ephemeral draft for the opt-in `curio:inspect` scope; it never grants real capabilities, persists images, or replaces human browser checks. See [visual inspection](docs/agents.md#visual-inspection-curio_inspect).

Self-hosting controls where Curio stores the work. A connected agent may still send content to its model provider. Choose agents, scopes, and providers accordingly.

[Access and sandbox details](docs/concepts.md) · [Authentication](docs/authentication.md) · [Report a security issue](SECURITY.md)

## Deployment

Use SQLite for a single server or Postgres 16 for a team deployment. Docker Compose and the [Helm chart](charts/curio) support a separate render origin, an isolated export worker, and an opt-in no-network visual inspection worker (disabled by default). For a shared instance, configure HTTPS, a distinct `RENDER_ORIGIN`, persistent storage, and an appropriate sign-in method before inviting users.

[Deployment guide](docs/deployment.md) · [Configuration](docs/configuration.md) · [Monitoring](docs/monitoring.md) · [Production checklist](docs/production-readiness.md)

## Development

Curio is a pnpm TypeScript monorepo with a Node.js/Hono server, React web app, export worker, MCP connector, and shared schemas. From a checkout with Node.js 22 and the pnpm version pinned in `package.json`:

```bash
pnpm install
pnpm build
pnpm typecheck && pnpm lint
pnpm test:sqlite
pnpm test:pg     # requires Docker; starts a disposable Postgres 16 instance
pnpm test:e2e    # requires Playwright Chromium and the built app
pnpm test:tablets  # eight touch profiles; install browsers with pnpm exec playwright install chromium webkit
pnpm test:e2e:sharded  # build once; run the full SQLite browser suite in two isolated shards
node scripts/e2e-shards.mjs --list  # verify inventory and show estimated per-shard load
```

[Documentation index](docs/README.md) · [Use cases](docs/use-cases.md) · [Product and API contracts](docs/PRD.md) · [Contributing](CONTRIBUTING.md) · [Engineering guide](AGENTS.md)

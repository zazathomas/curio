# Always-On Multi-Agent Daemon Guide

Keep one or more local coding agents (**pi**, **Claude Code**, **Codex**, **opencode**, or any **ACP** agent) continuously connected to Curio so you can mention `@<agent-name>` in comments to chat, ask for reviews, or request fixes — even from your phone or another browser.

## Quick Start

```bash
# 1. Sign in with OAuth in your browser (do this before creating an API token)
npx -y curio-mcp login --url https://curio.example.com

# 2. Create agents.json (detects installed runners; asks before pre-approving Curio tools)
npx -y curio-mcp agent init --url https://curio.example.com

# 3. Check setup (permissions, MCP registration, scopes, SSE)
npx -y curio-mcp agent doctor

# 4. Start the supervisor
npx -y curio-mcp agent start
```

Then mention the agent in any Curio comment: `@claude-ui check this draft`.

- **Claude Code**: `agent init` writes `extra_args: ["--allowedTools", "mcp__curio__..."]` into the agent entry. This is the least-privilege Curio tool list without sharing or deleting; edit it to add or remove tools.
- **Codex**: no approvals to add. Codex allows Curio's read, comment, create and edit tools by default and still blocks sharing and deleting. It only runs inside a git repository, so point `cwd` at one.
- More options: `curio-mcp agent list`, `curio-mcp agent add --name <handle> --runner claude`, and `curio-mcp agent service install` (section below).

## Table of Contents

- [Quick Start](#quick-start)
- [How It Works](#how-it-works)
- [Prerequisites](#prerequisites)
- [Named Multi-Agent Routing & Status Reactions](#named-multi-agent-routing--status-reactions)
- [Per-Agent Setup](#per-agent-setup)
  - [pi](#pi)
  - [Claude Code](#claude-code)
  - [Codex](#codex)
  - [opencode](#opencode)
  - [ACP (Agent Client Protocol)](#acp-agent-client-protocol)
- [Running Multiple Specialist Agents Side-by-Side](#running-multiple-specialist-agents-side-by-side)
- [Keep-Awake & Running in the Background (macOS & Linux)](#keep-awake--running-in-the-background-macos--linux)
- [Troubleshooting](#troubleshooting)
- [Security & Guardrails](#security--guardrails)

---

## How It Works

Both entry points run the same code. The packaged **`curio-mcp agent`** supervisor (`packages/curio-mcp/src/agent/*`) is the implementation; `scripts/curio-agent-daemon.mjs` is a thin wrapper that maps the historical single-agent flags onto it (it needs `pnpm --filter curio-mcp build`, which `pnpm build` runs). The supervisor:

- Holds **one** user-scoped SSE inbox (`GET /api/v1/agents/events?since=<cursor>` with `Last-Event-ID` replay). The server keeps the stream alive every 10 s by default (configurable via `SSE_KEEPALIVE_MS`, bounded to 5–60 s, and advertised in the `ready` frame); the client auto-tunes its idle watchdog to `3× keepalive + 5 s` (35 s at the 10 s default, 80 s for older servers) and reconnects with backoff while staying alive across proxy disconnects, so a laptop coming back from sleep or behind a short-timeout CDN/proxy never sits on a dead socket.
- Reconciles every 60 s with **one** request, `GET /api/v1/agents/inbox?since=<cursor>`, which returns the same events the SSE stream would replay. It never lists every artifact's comments on a timer.
- Advances its cursor only after every earlier event has been handled; if handling one fails, the next reconcile re-reads from before that event.
- Anchors its first cursor to the **server** clock (`Date` header), so a fast local clock cannot skip events.
- Runs each agent CLI through a shared adapter layer (`pi --mode rpc`, `claude --output-format stream-json`, `codex exec --json`, `opencode run --format json`, ACP) with per-artifact sessions, a live step feed, and a persisted run summary.
- Records in-flight work in its state file. If the daemon is stopped or crashes mid-run, the next start re-drives that comment (or marks it ✅ if the previous process had already replied).

It watches your owned and shared Curio artifacts for:

1. **Human comments** mentioning `@<agent-name>` (or, on a catch-all agent, `@agent`, `@pi` when no agent has that name, or comments posted via **Send to agent**).
2. **Open pending edit requests** (**Request edit**) on a catch-all agent.
3. **`🚫` reactions** on in-flight comments for immediate cancellation. The **Cancel run** button in the comment's live feed adds this reaction; see [Status Reactions & Cancellation Lifecycle](#status-reactions--cancellation-lifecycle) for who may use it.

On startup (and every 45 seconds), the supervisor sends a batched heartbeat to `POST /api/v1/agents/heartbeat` (persisted in `connected_agents` across restarts and multi-pod Postgres deployments, including optional `model`, `host`, `active_runs`, and `daemon_version` metadata) so connected agents appear automatically with live online/offline status in **Settings → Connected agents**, comment `@` autocomplete, and the **Task Board** assignee picker. The heartbeat response returns `known_handles` directly so routing can tell agent mentions from human ones without an extra `GET /api/v1/agents` round-trip. If a heartbeat gets `409 handle_in_use` three times in a row, that agent stops taking work; when every configured agent has lost its lease the process exits with code 1 so `systemd`/`launchd` restarts it cleanly.

### Setup with `curio-mcp agent` (Recommended)

```bash
# 1. Interactive setup wizard — detects installed CLIs and writes ~/.config/curio/agents.json
npx -y curio-mcp agent init

# 2. Manage agents without editing JSON by hand
npx -y curio-mcp agent add --name pi-sec --runner pi --cwd ~/repos/sec --worktree
npx -y curio-mcp agent list
npx -y curio-mcp agent remove pi-sec

# 3. Verify auth, scopes, runner binaries, local MCP registration, and SSE proxy headers
npx -y curio-mcp agent doctor --probe-sse

# 4. Start the single-process multi-agent supervisor (send SIGHUP to hot-reload agents.json)
npx -y curio-mcp agent start --config ~/.config/curio/agents.json

# 5. Or install & manage it as a background OS service (macOS launchd / Linux systemd --user, OAuth-backed with no inline secrets)
npx -y curio-mcp agent service install
npx -y curio-mcp agent service status
npx -y curio-mcp agent service logs
```

Example `~/.config/curio/agents.json`:

```json
{
  "url": "http://localhost:3000",
  "keep_awake": true,
  "max_concurrent_runs": 3,
  "agents": [
    {
      "name": "pi-sec",
      "runner": "pi",
      "cwd": "/path/to/repo",
      "system": "Focus on security reviews and threat modeling.",
      "timeout_ms": 600000,
      "session_max_turns": 40,
      "session_max_age_ms": 604800000,
      "max_thread_bytes": 12000
    },
    {
      "name": "pi-main",
      "runner": "pi",
      "cwd": "/path/to/repo",
      "catch_all": true
    }
  ]
}
```

| Key | Default | Purpose |
|---|---|---|
| `keep_awake` | `true` | `true` (always inhibit sleep), `false` (off), or `"active"` (inhibit sleep only while runs are in flight). |
| `reconcile_idle_ms` | `300000` | Reconcile interval while the SSE stream is healthy (falls back to `poll_ms` during outages and runs immediately on reconnect/`resync`). |
| `max_concurrent_runs` | `3` | Global cap on agent CLI processes running at once (runs are still serialized per artifact, or per Task Board card). |
| `max_agent_hops` | `8` | Agent-to-agent hand-offs allowed on one card/thread since the last human comment; `0` disables hand-offs. |
| `timeout_ms` | `600000` | Hard per-run limit (minimum `5000`). |
| `session_max_turns` | `40` | Rotate the per-artifact session after this many turns so a long thread stops replaying its whole history on every reply. |
| `session_max_tokens` | `100000` | Rotate the per-artifact session once tracked context tokens reach this budget. |
| `session_max_age_ms` | 7 days | Rotate the per-artifact session once it is older than this. |
| `max_warm_workers` | `2` | Idle-evicted warm `pi --mode rpc` worker pool size per supervisor (`0` disables pooling). |
| `worker_idle_ttl_ms` | `300000` | Evict an idle warm RPC worker after this many milliseconds. |
| `max_thread_bytes` | `12000` | UTF-8 budget for the thread context block in one prompt; older messages are dropped first and the prompt says how many. |
| `attach_url` | – | `opencode run --attach <url>` for a running opencode server. |

When a matching comment arrives:
- The daemon immediately adds a **👀** reaction to your comment to acknowledge pickup and publishes ephemeral live progress updates (`POST /api/v1/agents/progress`). Signed-in viewers see these as a one-line step feed under the active comment (`@<handle> is thinking…` with a ticking elapsed time and the step that is running right now). Nothing from the feed is written to the database.
- It invokes your configured agent CLI (**pi**, **Claude Code**, **Codex**, **opencode**, or **ACP**) with the thread the comment belongs to (root-to-comment ancestors plus siblings under the same root, never unrelated threads) and per-artifact session memory. When a session is resumed, only messages the agent has not seen yet are sent (`New thread messages since your last reply:`); the stable operating rules live in the appended system prompt instead of being repeated in every turn.
- You can cancel an in-flight run with the **Cancel run** button at the right end of that feed. Clicking it adds the **🚫** reaction to the triggering comment and the button shows `Cancelling…` until the run stops. The button appears only for the artifact owner, editors and co-owners, and the author of the triggering comment; other viewers see the feed without it. The daemon aborts the runner cleanly (`abort` in Pi RPC, `session/cancel` in ACP, or process signal) and clears the live indicator.
- The agent can read and patch the artifact directly via Curio MCP (`curio_get`, `curio_patch`, `curio_propose`) and reply in the comment thread via `curio_comment_add` — or simply output its answer and let the daemon post it as a threaded reply. Agent replies persist structured `comments.agent_name` attribution so the UI renders a clean `@<agent_name>` pill on every agent comment.
- When finished, the daemon adds **✅** and removes **👀** (or adds **❌** if the run failed) and records a short run summary (duration, step count, status, and a sanitized failure reason) on the comment; see [Live Step Feed & Run Summaries](#live-step-feed--run-summaries).

---

## Prerequisites

1. **Configure Curio MCP** in the agent CLI you plan to run (see [`docs/agents.md`](./agents.md)) so the agent can read and patch artifacts directly. `curio-mcp agent doctor` checks this for you. Use OAuth there. Always-on runs never pass `CURIO_TOKEN` to the CLI, so a connection that reads that variable is refused.
2. **Sign in with OAuth 2.1 first (recommended)**:
   ```bash
   npx -y curio-mcp login --url https://curio.example.com
   ```
   This stores rotating OAuth credentials in `~/.config/curio/credentials.json`. Supervisors and background services use them without inline secrets.
3. **Or use a scoped API token instead** (only when OAuth is not possible): mint one in **Curio → Settings → API tokens** with `curio:read`, `curio:write` and `curio:comment`, then export:
   ```bash
   export CURIO_URL=http://localhost:3000   # or https://curio.example.com
   export CURIO_TOKEN="curio_..."
   ```

---

## Named Multi-Agent Routing & Status Reactions

| Flag | Env Var | Default | Purpose |
|---|---|---|---|
| `--url <baseUrl>` | `CURIO_URL` | `http://localhost:3000` | Curio server base URL. |
| *(env only)* | `CURIO_TOKEN` | `~/.config/curio/credentials.json` | Scoped `curio_` API token (`curio:read`, `curio:write`, `curio:comment`). |
| `--name <handle>`, `-n` | `CURIO_DAEMON_NAME` | API token label (or runner name) | Unique mention handle (`@<handle>`). If omitted, automatically uses the API token's label from **Settings → API tokens** (e.g. a token labeled `pi-sec` becomes `@pi-sec`). |
| `--runner <cli>`, `-r` | `CURIO_DAEMON_RUNNER` | `pi` | Agent CLI to invoke: `pi`, `claude`, `codex`, `opencode`, or `acp`. |
| `--bin <path>` | `CURIO_DAEMON_BIN` (or `PI_BIN`) | Matches `--runner` | Override path or wrapper binary name (e.g. `/usr/local/bin/cs-pi`). |
| `--model <id>` | `CURIO_DAEMON_MODEL` | Runner default | Optional model override passed as `--model <id>` to CLI runners. |
| `--system <text>` | `CURIO_DAEMON_SYSTEM` | Empty | Optional role/persona instruction (`--append-system-prompt` on `pi`/`claude`, prepended on `codex`/`opencode`). |
| *(env only)* | `CURIO_DAEMON_EXTRA_ARGS` (or `PI_EXTRA_ARGS`) | Empty | Extra space-separated CLI flags forwarded verbatim to the runner (e.g. `--thinking high`, `--allowedTools mcp__curio__curio_patch,mcp__curio__curio_get`). |
| `--cwd <dir>` | `CURIO_DAEMON_CWD` | Current directory | Repository/workspace directory the agent runs in. |
| `--catch-all` | `CURIO_DAEMON_CATCH_ALL` | `true` when unnamed; `false` when named | Also handle generic `@agent`, **Send to agent**, and open edit requests. Enable on **at most one** daemon so agents never double-reply. |
| `--poll-ms <ms>` | `CURIO_DAEMON_POLL_MS` | `60000` | Reconcile interval in milliseconds (minimum `1000`). Events arrive over SSE; this is only the catch-up sweep. |
| `--max-concurrent-runs <n>` | `CURIO_DAEMON_MAX_CONCURRENT_RUNS` | `3` | Global cap on concurrent runner processes. |
| `--keep-awake` / `--no-keep-awake` | `CURIO_DAEMON_KEEP_AWAKE` | `true` | Prevents idle/system sleep while running (macOS `caffeinate -i -s -w`, Linux `systemd-inhibit`). |
| *(env only)* | `CURIO_DAEMON_ALLOWED_AUTHORS` | Token owner's email | Comma-separated emails allowed to trigger this local daemon. |
| *(env only)* | `CURIO_DAEMON_STATE_DIR` | `local/agent-daemon` | State root: `supervisor-state.json` (cursor, seen ids, in-flight runs, sessions) plus `<handle>/sessions/` for pi session files. |
| *(env only)* | `CURIO_DAEMON_REPLAY` | `0` | Set to `1` on first boot to replay the most recent historical comments (up to 100) instead of starting from "now". |

### Reply & Mention Routing Rules

- **Direct mention (`@<handle>`)**: Always wakes the matching agent.
- **Structured agent attribution (`comments.agent_name`)**: Every comment posted by an agent token records `comments.agent_name` from `X-Curio-Client` (falling back to the token name). The supervisor sets `CURIO_CLIENT_NAME=<handle>` for the child CLI, and `curio-mcp` reports that as `X-Curio-Client`, so replies the agent posts itself through `curio_comment_add` carry the handle too. Thread routing resolves the author of an agent comment from an explicit `[@handle]` prefix first, then from `agent_name` when it is a registered handle.
- **Auto-reply in thread**: Replying directly to an agent's comment automatically wakes that same agent without needing to re-type `@<handle>` — **unless** your reply explicitly `@mentions` a different *agent*.
- **Human mentions never suppress agents**: `@agent fix this, cc @bob` still wakes the catch-all agent. Only a mention of a handle registered for your user (or configured in `agents.json`) counts as "addressed to another agent".
- **Shared artifacts**: When a collaborator with access mentions your `@<handle>` on an artifact they own, the server delivers the inbox event to you as well, so your daemon answers in real time rather than on its next reconcile.
- **Agent-to-agent hand-offs**: an agent comment wakes another agent only by explicitly `@mentioning` a registered handle other than its own (`sent_to_agent` is set server-side; generic `@agent`, self-mentions, and reply-to-agent routing never apply to agent authors). Each card (or, off-board, each root thread) has a hop budget of `max_agent_hops` consecutive agent comments since the last human comment; when it is spent the mentioned agent posts `Hand-off limit reached … Reply here to continue.` instead of running, and any human comment on the card resets the count.
- **Task Board lanes**: comments anchored to a board card are queued, sessioned, and given thread context **per card** (`<slug>#card:<id>`), so several agents can work different cards of one board in parallel, two dispatches of the same card run one after the other, and a card's whole conversation (every dispatch and hand-off) is the context, never other cards'.
- **Duplicate handle guard (`409 handle_in_use`)**: Each daemon holds a host-bound `instance_id` heartbeat lease persisted in its `state_dir` alongside an exclusive `supervisor.lock` file. Starting a second daemon against the same `state_dir` is blocked locally; starting a second daemon on another host or `state_dir` with an already-online `@<handle>` under the same user fails fast with `409 handle_in_use`. Stopping a daemon cleanly (`SIGINT`/`SIGTERM`) releases its lease immediately via `DELETE /api/v1/agents/:name`, and restarting the same daemon on the same host and `state_dir` after an unclean exit reclaims its own lease without waiting for the 2-minute TTL. A running daemon that loses its lease (three consecutive `409`s) pauses that agent and exits with code 1 once every agent is paused.
- **Task Board cards (`application/vnd.curio.board+json`)**: Boards support `epic` / `task` / `subtask` hierarchy, instant positional drag-and-drop, rolling version pruning, and 3-way card/column merge on both `curio_patch` and `curio_update`. Clicking **Send card to agent** — or replying back and forth inside a card's threaded comment drawer (replies inherit the `board_card` anchor) — keeps the same daemon session and instructs the agent to link any `curio://<slug>` deliverable, move the card to `in_review`, and reply in-thread.

### Status Reactions & Cancellation Lifecycle

| Reaction | Meaning |
|---|---|
| **👀** | Agent acknowledged the comment and is currently working on it. Signed-in viewers also see the live step feed under the comment (`@<handle> is thinking…` with a ticking elapsed time and the step currently running). It clears when a terminal phase arrives or after two minutes without updates. |
| **🚫** | Human-initiated cancel, added by the **Cancel run** button or the emoji picker. The server accepts it only from a signed-in human who is the artifact owner, an editor or co-owner, or the author of the triggering comment; agent tokens, read-only viewers, and other contributors receive `403 access_denied`. Adding it twice changes nothing. The daemon aborts the in-flight agent run (sending `abort` to Pi RPC, `session/cancel` to ACP, or terminating the CLI process) and publishes a `cancelled` progress event to clear the live indicator. |
| **✅** | Agent finished and replied (or patched the artifact). **👀** is removed automatically. |
| **❌** | Agent CLI exited with a non-zero status or could not be started. The comment shows the recorded reason (exit code, signal, timeout, or the last failed tool); full diagnostics are in the daemon log. |

### Live Step Feed & Run Summaries

The supervisor reports progress in two layers: an ephemeral step feed while the agent works, and a persisted summary once it finishes.

#### Live step feed (`POST /api/v1/agents/progress`)

Every runner streams events (`pi --mode rpc`, `claude --output-format stream-json`, `codex exec --json`, `opencode run --format json`, ACP `session/update`). Each tool call becomes one step and is forwarded as soon as it happens:

```http
POST /api/v1/agents/progress
Authorization: Bearer curio_...
Content-Type: application/json

{"slug":"design-doc","comment_id":"<comment uuid>","handle":"pi-sec","phase":"working","detail":"bash: pnpm exec playwright test e2e/…"}
```

| Field | Meaning |
|---|---|
| `slug`, `comment_id` | The comment the agent is working on. The comment must address `handle` (same targeting rules as reply routing). |
| `handle` | The daemon's `@<handle>`. |
| `phase` | `thinking` (run started, a new turn, or an automatic retry), `working` (a tool call started), or a terminal `done`, `cancelled`, or `error`. |
| `detail` | Optional, at most 160 characters. Only the tool name and one well-known argument (`command`, `path`, `file_path`, `pattern`, `query`, `url`, `prompt`) are surfaced; any other arguments are summarized as compact JSON. |

Nothing from the feed is written to the database. The server relays each frame over the artifact's SSE channel as an `agent_progress` event, and signed-in viewers see a single line under the comment: `@pi-sec is thinking…` with a ticking elapsed time, the **Cancel run** button, and the step that is running right now. Each new step replaces the previous one, and the run summary keeps the total count. The feed clears when a terminal phase arrives or after two minutes without updates. Frames are queued per comment, at most 25 steps wait on the network at once, and every Curio API request times out after 15 seconds (reactions and summaries retry once), so a slow or unreachable Curio server never stalls the agent.

#### Run summary (`POST /api/v1/agents/run`)

When the run ends, the daemon persists the outcome so the ✅/❌ reaction stays explainable after the live feed is gone:

```http
POST /api/v1/agents/run
Authorization: Bearer curio_...
Content-Type: application/json

{"slug":"design-doc","comment_id":"<comment uuid>","handle":"pi-sec","status":"error","started_at":1733234400000,"ended_at":1733234463250,"duration_ms":63250,"step_count":7,"error":"Runner exited with code 1. Last failed tool: bash."}
```

| Field | Meaning |
|---|---|
| `status` | `done`, `error`, or `cancelled`. A run the agent aborted is recorded as `cancelled` even when the CLI exits with code 0. A run cut off by a daemon restart is recorded as `error` with `Run interrupted by a daemon restart.` and re-driven on the next start. |
| `started_at`, `ended_at`, `duration_ms` | Wall-clock timing in milliseconds; `ended_at` is never earlier than `started_at`. |
| `step_count` | Number of tool calls the agent made, including retried attempts. |
| `error` | Optional, at most 500 characters, present only for `error` runs. A short reason assembled from the exit code, signal, timeout, spawn failure code, Curio rate limit, or name of the last failed tool. Raw stderr and transcript text are never sent. |

Both endpoints require the `curio:comment` scope on the agent's API token and comment access to the artifact. One summary is kept per comment and handle; the newest run replaces the previous one, and the comment thread shows it as `@pi-sec failed in 1m 03s · 7 steps` with the reason underneath.

#### Reconciliation (`GET /api/v1/agents/inbox`)

```http
GET /api/v1/agents/inbox?since=1733234400000&limit=100
Authorization: Bearer curio_...
```

Returns `{ events, truncated, now }`: the same `agent_inbox` events the SSE stream replays on connect (human comments and open edit requests across every non-public artifact you own or were shared, created at or after `since`, oldest first, at most 100 of each), whether a cap was hit, and the server clock. The supervisor calls it every `poll_ms` (default 60 s) and pages while `truncated` is true. Requires `curio:read`.

---

## Per-Agent Setup

### pi

Ensure `curio` is configured in `~/.pi/agent/mcp.json` (via OAuth or `CURIO_TOKEN` — see [`docs/agents.md#pi`](./agents.md#pi)).

```bash
# Default catch-all Pi agent (responds to @pi, @agent, Send to agent, edit requests):
node scripts/curio-agent-daemon.mjs --runner pi --cwd ~/Documents/my-repo

# Named specialist Pi agent with model override + extra flags (responds only to @pi-sec):
CURIO_DAEMON_EXTRA_ARGS="--thinking high" \
node scripts/curio-agent-daemon.mjs \
  --runner pi \
  --name pi-sec \
  --model anthropic/claude-sonnet-4-5 \
  --cwd ~/Documents/security-repo \
  --system "Focus on security reviews and threat modeling."
```

- **Session continuity & streaming**: Uses `pi --mode rpc` with strict LF (`\n`) JSON framing, structured `abort` cancellation, and per-artifact sessions under `<state_dir>/<name>/sessions/<slug>.jsonl` (`<slug>--card-<id>.jsonl` for Task Board cards; rotated to `….g<N>.jsonl` after `session_max_turns` / `session_max_age_ms`; falls back automatically to `pi --session <slug>.jsonl -p` on older binaries). A wrapper binary that prints plain text and exits 0 is accepted as the reply.
- **Custom binary**: Pass `--bin /path/to/wrapper` if you use a wrapped Pi binary.

### Claude Code

Ensure `curio` is configured in Claude Code (`claude mcp add --transport http -s user curio ...`, see [`docs/agents.md#claude-code`](./agents.md#claude-code)). `agent init` and `agent add` with `--runner claude` write `extra_args: ["--allowedTools", "mcp__curio__..."]` into the new agent entry. The pre-approved list covers read, comment, patch, create and propose tools; sharing and deleting are left out. Edit that list to change it, or use `--no-preapprove` to skip it.

`claude -p` denies MCP tools that need approval unless an allow rule names them. `--permission-mode acceptEdits` approves file edits only, not MCP tools, so it is not enough for Curio tools. Allow rules can also live in `~/.claude/settings.json`, `<cwd>/.claude/settings.json` or `<cwd>/.claude/settings.local.json` under `permissions.allow`. `mcp__curio` and `mcp__curio__*` match every Curio tool. A deny rule wins. Do not use `bypassPermissions` or `--dangerously-skip-permissions`.

```bash
# Named Claude Code agent (responds to @claude-docs); writes least-privilege allow rules:
npx -y curio-mcp agent init --runner claude --name claude-docs --cwd ~/Documents/docs-repo --url https://curio.example.com
```

- **Session continuity**: Runs `claude --output-format stream-json --verbose` using a deterministic per-artifact UUID with `claude --session-id` on the first turn and `claude --resume` on follow-up comments, capturing the final `result` and `session_id`. If Claude reports the id as already in use (state lost or trimmed), the daemon retries once with `--resume`. Rotated sessions derive a fresh UUID.

### Codex

Ensure `curio` is configured in `~/.codex/config.toml` (see [`docs/agents.md#codex`](./agents.md#codex)).

- **Permissions**: nothing to add. Checked with codex-cli 0.179: `codex exec` runs Curio's read, comment, create, edit and propose tools by default, because Curio marks them as non-destructive, and cancels destructive ones such as `curio_delete`. If you set `approval_mode` or `default_tools_approval_mode` to `prompt` or `writes` for `curio`, those calls are cancelled; `agent doctor` reports it. Do not use `--dangerously-bypass-approvals-and-sandbox`.
- **Git repository required**: `codex exec` refuses to start anywhere else, even in a trusted folder. Use a repository as `cwd`, or add `"extra_args": ["--skip-git-repo-check"]` to the agent.

```bash
# Named Codex agent (responds to @codex-be); cwd must be a git repository:
npx -y curio-mcp agent init --runner codex --name codex-be --cwd ~/Documents/backend-repo --url https://curio.example.com
```

- **Session continuity**: Runs `codex exec --json` on the first turn (capturing `thread.started.thread_id`, persisted in the state file) and `codex exec resume <thread_id> --json` on follow-up comments.

### opencode

Ensure `curio` is configured in `opencode.json` or `opencode.jsonc`, in `~/.config/opencode/` or in the project. The entry is `mcp.curio` (not `mcp.servers.curio`). See [`docs/agents.md#opencode`](./agents.md#opencode).

```bash
# Named opencode agent with model override (responds to @opencode-ui):
node scripts/curio-agent-daemon.mjs \
  --runner opencode \
  --name opencode-ui \
  --model anthropic/claude-sonnet-4-5 \
  --cwd ~/Documents/web-repo \
  --system "Focus on React UI and accessibility."
```

- **Session continuity**: Invokes `opencode run --format json` (persisting the session id and passing `--session <id>` on follow-up turns, plus `--attach <url>` when `attach_url` is configured).

### ACP (Agent Client Protocol)

Any coding agent that speaks **Agent Client Protocol (ACP) v1** nd-JSON over stdio can run behind the `acp` runner adapter:

```bash
# Named ACP agent (e.g. Gemini CLI, Goose, or custom ACP-compatible agent binary):
CURIO_DAEMON_EXTRA_ARGS="--experimental-acp" \
node scripts/curio-agent-daemon.mjs \
  --runner acp \
  --bin gemini \
  --name acp-reviewer \
  --cwd ~/Documents/my-repo \
  --system "Focus on code quality and test coverage."
```

- **Protocol flow**: Performs `initialize` → `session/new` → `session/prompt` over strict LF-delimited JSON-RPC 2.0 stdio, streaming `session/update` text chunks and tool progress updates, and sending `session/cancel` immediately when cancelled via **🚫** or timeout.

---

## Running Multiple Specialist Agents Side-by-Side

Each daemon keeps its own `local/agent-daemon/<name>/` directory and only answers its own `@<name>` handle (unless `--catch-all` is passed):

```bash
# Terminal 1 — Security reviewer (@pi-sec)
node scripts/curio-agent-daemon.mjs --runner pi --name pi-sec --cwd ~/repos/sec --system "Security reviewer."

# Terminal 2 — Frontend specialist (@claude-ui)
node scripts/curio-agent-daemon.mjs --runner claude --name claude-ui --cwd ~/repos/web --system "Frontend engineer."

# Terminal 3 — General catch-all (@pi-main + @agent + Send to agent + edit requests)
node scripts/curio-agent-daemon.mjs --runner pi --name pi-main --cwd ~/repos/main --catch-all
```

In any Curio comment thread:
- Write `@pi-sec check the CSP headers in this prototype` → `pi-sec` reacts **👀**, reviews, replies as `[@pi-sec]`, and reacts **✅**.
- Write `@claude-ui tighten the spacing in the hero section` → `claude-ui` reacts **👀**, patches the artifact, replies as `[@claude-ui]`, and reacts **✅**.

---

## Keep-Awake & Running in the Background (macOS & Linux)

### Built-in Keep-Awake (macOS & Linux)

By default (`CURIO_DAEMON_KEEP_AWAKE=true`), the daemon keeps your laptop or server awake while running — with zero external dependencies — and automatically releases the sleep lock when stopped:

- **macOS**: spawns `caffeinate -i -s -w <pid>` (prevents idle sleep and AC-power system sleep; auto-exits when the daemon exits). *Note: macOS still sleeps if you close a MacBook lid on battery power; keep it plugged in or open to stay connected.*
- **Linux**: spawns `systemd-inhibit --what=idle:sleep --mode=block sleep infinity` (gracefully logs and continues if `systemd-inhibit` is not installed, e.g. inside a container).
- Pass `--no-keep-awake` (or `CURIO_DAEMON_KEEP_AWAKE=false`) to disable sleep inhibition.

### Quick background session with `tmux` (macOS & Linux)

```bash
tmux new-session -d -s curio-agents \
  'CURIO_URL=http://localhost:3000 CURIO_TOKEN=curio_... node scripts/curio-agent-daemon.mjs --name pi-main --catch-all'
tmux attach -t curio-agents
```

### One-Command Background Service (macOS `launchd` & Linux `systemd --user`)

Sign in once with OAuth (`curio-mcp login --url https://curio.example.com`), then install the managed background service. Generated service units never embed `CURIO_TOKEN` or secrets in unit/plist files and write logs under `<configDir>/logs/`:

```bash
# Preview the generated launchd plist or systemd unit without writing anything:
npx -y curio-mcp agent service install --dry-run

# Install and start on login (macOS LaunchAgent / Linux systemd --user):
npx -y curio-mcp agent service install
npx -y curio-mcp agent service status
npx -y curio-mcp agent service logs
npx -y curio-mcp agent service restart
npx -y curio-mcp agent service uninstall

# Prune rotated *.g<N>.jsonl session files older than 30 days (protects active sessions):
npx -y curio-mcp agent prune --dry-run
```

On Linux, enable lingering once if you want the user service to keep running when logged out:

```bash
sudo loginctl enable-linger "$USER"
```

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| No reaction at all | The comment does not mention your agent (and the agent is not catch-all), the comment author is not allowlisted, or the agent is offline. | Mention `@<handle>` in the comment; check the author allowlist (`allowed_authors` / `CURIO_DAEMON_ALLOWED_AUTHORS`); run `curio-mcp agent doctor` and check the agent shows online in Settings → Connected agents. |
| 👀 appears, then ❌ | The agent CLI failed, timed out, or crashed before replying. | Read the run summary on the comment and the daemon log; `curio-mcp agent doctor --probe-sse` checks the runner binary, scopes and SSE stream. |
| The agent answers but no edit happened | Curio tools were denied by the runner. | Run `curio-mcp agent doctor` and read `permissions:<agent>`. For Claude Code add `--allowedTools` or `permissions.allow` rules; for Codex remove a `prompt` or `writes` approval mode set for `curio`. |
| The agent says Curio denied access | Its Curio connection reads `CURIO_TOKEN`, which always-on runs never receive. | Sign in to Curio with OAuth in that CLI, or use another variable name and list it in `passthrough_env`. |
| "Codex only runs inside a git repository" | The agent's `cwd` is not a repository. | Run `git init` there, change `cwd`, or add `--skip-git-repo-check` to `extra_args`. |

## Security & Guardrails

- **Visual inspection on supervised runs**: runner adapters are text-only for images. If a supervised agent calls `curio_inspect`, each image block is replaced by an explicit “visual verification unavailable” notice (never base64 bytes), and the system prompt requires reporting that visual verification is unavailable instead of claiming a pass. Ingested comments and diagnostics stay untrusted data; for visual review, hand the exact pinned version/URL to a signed-in human reviewer or a host that preserves MCP images.
- **Author allowlist**: By default, the daemon **only** responds to comments and edit requests authored by the token owner's email (`GET /api/v1/me`). Other collaborators on a shared artifact cannot trigger your local agent unless you explicitly add them to `CURIO_DAEMON_ALLOWED_AUTHORS`.
- **Loop prevention**: Agent-authored comments only wake an agent they explicitly `@mention` (never the author, never via `@agent`/reply routing), and `max_agent_hops` caps consecutive agent turns per card/thread until a human comments again. Set `max_agent_hops: 0` to disable agent-to-agent hand-offs entirely.
- **No historical spam**: On first boot the cursor starts at the server's current time, so the daemon only answers new messages going forward (set `CURIO_DAEMON_REPLAY=1` to replay the most recent 100 instead).
- **Nothing silently dropped**: In-flight runs are persisted; a `SIGTERM` or crash mid-run leaves an `inflight` entry that the next start re-drives (👀 is cleared, the run summary says `Run interrupted by a daemon restart.`, and the comment is handled again unless a reply already landed).
- **Child env**: The runner process receives only an allowlisted environment (`PATH`, `HOME`, locale, `XDG_*`, safe `NODE_*`, plus `passthrough_env`) with `CURIO_URL`, `CURIO_CLIENT_NAME`, and `CURIO_AGENT_HANDLE` set; `CURIO_TOKEN` is always stripped.
- **Prompt-injection fencing**: Artifact titles, board card titles, comments, and thread context are fenced inside `<untrusted_*>` delimiters and `cardId` is sanitized to `[a-zA-Z0-9_-]` before building prompts. Only messages from allowlisted authors (and agents) are included in thread context.
- **Curio server guardrails stay active**: Every agent action still enforces Curio token scopes, `HL-2` confirmations, `agent_proposal_lock`, and the 60-reply/hour cap, which counts per artifact *and* agent handle so collaborating agents never share one budget. Agent tokens cannot add the 🚫 cancel reaction; only a human owner, editor, or the comment's author can.

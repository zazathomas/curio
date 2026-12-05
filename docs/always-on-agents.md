# Always-On Multi-Agent Daemon Guide

Keep one or more local coding agents (**pi**, **Claude Code**, **Codex**, **opencode**, or any **ACP** agent) continuously connected to Curio so you can mention `@<agent-name>` in comments to chat, ask for reviews, or request fixes — even from your phone or another browser.

## Table of Contents

- [1. How It Works](#1-how-it-works)
- [2. Prerequisites](#2-prerequisites)
- [3. Named Multi-Agent Routing & Status Reactions](#3-named-multi-agent-routing--status-reactions)
- [4. Per-Agent Setup](#4-per-agent-setup)
  - [4.1 pi](#41-pi)
  - [4.2 Claude Code](#42-claude-code)
  - [4.3 Codex](#43-codex)
  - [4.4 opencode](#44-opencode)
  - [4.5 ACP (Agent Client Protocol)](#45-acp-agent-client-protocol)
- [5. Running Multiple Specialist Agents Side-by-Side](#5-running-multiple-specialist-agents-side-by-side)
- [6. Keep-Awake & Running in the Background (macOS & Linux)](#6-keep-awake--running-in-the-background-macos--linux)
- [7. Security & Guardrails](#7-security--guardrails)

---

## 1. How It Works

The packaged **`curio-mcp agent`** supervisor (or standalone `scripts/curio-agent-daemon.mjs`) connects to a single user-scoped SSE inbox (`GET /api/v1/agents/events?since=<cursor>` with `Last-Event-ID` cursor replay + 60 s reconciliation) and watches your owned and shared Curio artifacts for:

1. **Human comments** mentioning `@<agent-name>` (or, on a catch-all agent, `@agent`, `@pi`, or comments posted via **Send to agent**).
2. **Open pending edit requests** (**Request edit**) on a catch-all agent.
3. **`🚫` reactions** on in-flight comments for immediate cancellation. The **Cancel run** button in the comment's live feed adds this reaction; see [Status Reactions & Cancellation Lifecycle](#status-reactions--cancellation-lifecycle) for who may use it.

On startup (and every 45 seconds), each agent sends a heartbeat to `POST /api/v1/agents/heartbeat` (persisted in `connected_agents` across restarts and multi-pod Postgres deployments) so connected agents appear automatically with live online/offline status in **Settings → Connected agents**, comment `@` autocomplete, and the **Task Board** assignee picker.

### Quick Start with `curio-mcp agent` (Recommended)

```bash
# 1. Interactive setup wizard — detects installed CLIs and writes ~/.config/curio/agents.json
npx -y curio-mcp agent init

# 2. Verify auth, scopes (curio:read, curio:write, curio:comment), and runner binaries
npx -y curio-mcp agent doctor

# 3. Start the single-process multi-agent supervisor (shares 1 SSE stream, 1 keep-awake lock, and 1 mutex-locked OAuth token refresher)
npx -y curio-mcp agent start --config ~/.config/curio/agents.json
```

Example `~/.config/curio/agents.json`:

```json
{
  "url": "http://localhost:3000",
  "keep_awake": true,
  "agents": [
    {
      "name": "pi-sec",
      "runner": "pi",
      "cwd": "/path/to/repo",
      "system": "Focus on security reviews and threat modeling.",
      "timeout_ms": 600000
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

When a matching comment arrives:
- The daemon immediately adds a **👀** reaction to your comment to acknowledge pickup and publishes ephemeral live progress updates (`POST /api/v1/agents/progress`). Signed-in viewers see these as a one-line step feed under the active comment (`@<handle> is thinking…` with a ticking elapsed time and the step that is running right now). Nothing from the feed is written to the database.
- It invokes your configured agent CLI (**pi**, **Claude Code**, **Codex**, **opencode**, or **ACP**) with recent thread context and per-artifact session memory.
- You can cancel an in-flight run with the **Cancel run** button at the right end of that feed. Clicking it adds the **🚫** reaction to the triggering comment and the button shows `Cancelling…` until the run stops. The button appears only for the artifact owner, editors and co-owners, and the author of the triggering comment; other viewers see the feed without it. The daemon aborts the runner cleanly (`abort` in Pi RPC, `session/cancel` in ACP, or process signal) and clears the live indicator.
- The agent can read and patch the artifact directly via Curio MCP (`curio_get`, `curio_patch`, `curio_propose`) and reply in the comment thread via `curio_comment` — or simply output its answer and let the daemon post it as a threaded reply. Agent replies persist structured `comments.agent_name` attribution so the UI renders a clean `@<agent_name>` pill on every agent comment.
- When finished, the daemon adds **✅** and removes **👀** (or adds **❌** if the run failed) and records a short run summary (duration, step count, status, and a sanitized failure reason) on the comment; see [Live Step Feed & Run Summaries](#live-step-feed--run-summaries).

---

## 2. Prerequisites

1. **Configure Curio MCP** in the agent CLI you plan to run (see [`docs/agents.md`](./agents.md)) so the agent can read and patch artifacts directly.
2. **Mint a scoped API token** in **Curio → Settings → API tokens** with:
   - `curio:read`
   - `curio:write`
   - `curio:comment`
3. Export your connection variables:
   ```bash
   export CURIO_URL=http://localhost:3000   # or https://curio.example.com
   export CURIO_TOKEN="curio_..."
   ```

---

## 3. Named Multi-Agent Routing & Status Reactions

| Flag | Env Var | Default | Purpose |
|---|---|---|---|
| `--url <baseUrl>` | `CURIO_URL` | `http://localhost:3000` | Curio server base URL. |
| *(env only)* | `CURIO_TOKEN` | `~/.config/curio/credentials.json` | Scoped `curio_` API token (`curio:read`, `curio:write`, `curio:comment`). |
| `--name <handle>`, `-n` | `CURIO_DAEMON_NAME` | API token label (or runner name) | Unique mention handle (`@<handle>`). If omitted, automatically uses the API token's label from **Settings → API tokens** (e.g. a token labeled `pi-sec` becomes `@pi-sec`). |
| `--runner <cli>`, `-r` | `CURIO_DAEMON_RUNNER` | `pi` | Agent CLI to invoke: `pi`, `claude`, `codex`, `opencode`, or `acp`. |
| `--bin <path>` | `CURIO_DAEMON_BIN` (or `PI_BIN`) | Matches `--runner` | Override path or wrapper binary name (e.g. `/usr/local/bin/cs-pi`). |
| `--model <id>` | `CURIO_DAEMON_MODEL` | Runner default | Optional model override passed as `--model <id>` to CLI runners. |
| `--system <text>` | `CURIO_DAEMON_SYSTEM` | Empty | Optional role/persona instruction (`--append-system-prompt` on `pi`/`claude`, prepended on `codex`/`opencode`). |
| *(env only)* | `CURIO_DAEMON_EXTRA_ARGS` (or `PI_EXTRA_ARGS`) | Empty | Extra space-separated CLI flags forwarded verbatim to the runner (e.g. `--thinking high`, `--permission-mode acceptEdits`). |
| `--cwd <dir>` | `CURIO_DAEMON_CWD` | Current directory | Repository/workspace directory the agent runs in. |
| `--catch-all` | `CURIO_DAEMON_CATCH_ALL` | `true` when unnamed; `false` when named | Also handle generic `@agent`, **Send to agent**, and open edit requests. Enable on **at most one** daemon so agents never double-reply. |
| `--poll-ms <ms>` | `CURIO_DAEMON_POLL_MS` | `4000` | Poll interval in milliseconds (minimum `1500`). |
| `--keep-awake` / `--no-keep-awake` | `CURIO_DAEMON_KEEP_AWAKE` | `true` | Prevents idle/system sleep while running (macOS `caffeinate -i -s -w`, Linux `systemd-inhibit`). |
| *(env only)* | `CURIO_DAEMON_ALLOWED_AUTHORS` | Token owner's email | Comma-separated emails allowed to trigger this local daemon. |
| *(env only)* | `CURIO_DAEMON_STATE_DIR` | `local/agent-daemon` | Root directory for per-agent state & persistent sessions (`<dir>/<handle>/`). |
| *(env only)* | `CURIO_DAEMON_REPLAY` | `0` | Set to `1` on first boot to process existing historical comments instead of seeding them as seen. |

### Reply & Mention Routing Rules

- **Direct mention (`@<handle>`)**: Always wakes the matching agent.
- **Structured agent attribution (`comments.agent_name`)**: Every comment posted by an agent token records `comments.agent_name` from `X-Curio-Client` (falling back to the token name). The Curio UI renders a `@<agent_name>` badge on agent comments, and thread routing can match named agents reliably without scraping reply bodies.
- **Auto-reply in thread**: Replying directly to an agent's comment automatically wakes that same agent without needing to re-type `@<handle>` — **unless** your reply explicitly `@mentions` a different agent or person.
- **Duplicate handle guard (`409 handle_in_use`)**: Each daemon holds a per-process `instance_id` heartbeat lease. Starting a second daemon with an already-online `@<handle>` under the same user fails fast with `409 handle_in_use`; stopping a daemon cleanly (`SIGINT`/`SIGTERM`) releases its lease immediately via `DELETE /api/v1/agents/:name`.
- **Task Board cards (`application/vnd.curio.board+json`)**: Boards support `epic` / `task` / `subtask` hierarchy, instant positional drag-and-drop, rolling version pruning, and 3-way card/column merge on both `curio_patch` and `curio_update`. Clicking **Send card to agent** — or replying back and forth inside a card's threaded comment drawer (replies inherit the `board_card` anchor) — keeps the same daemon session and instructs the agent to link any `curio://<slug>` deliverable, move the card to `in_review`, and reply in-thread.

### Status Reactions & Cancellation Lifecycle

| Reaction | Meaning |
|---|---|
| **👀** | Agent acknowledged the comment and is currently working on it. Signed-in viewers also see the live step feed under the comment (`@<handle> is thinking…` with a ticking elapsed time and the step currently running). It clears when a terminal phase arrives or after two minutes without updates. |
| **🚫** | Human-initiated cancel, added by the **Cancel run** button or the emoji picker. The server accepts it only from a signed-in human who is the artifact owner, an editor or co-owner, or the author of the triggering comment; agent tokens, read-only viewers, and other contributors receive `403 access_denied`. Adding it twice changes nothing. The daemon aborts the in-flight agent run (sending `abort` to Pi RPC, `session/cancel` to ACP, or terminating the CLI process) and publishes a `cancelled` progress event to clear the live indicator. |
| **✅** | Agent finished and replied (or patched the artifact). **👀** is removed automatically. |
| **❌** | Agent CLI exited with a non-zero status or could not be started. The comment shows the recorded reason (exit code, signal, timeout, or the last failed tool); full diagnostics are in the daemon log. |

### Live Step Feed & Run Summaries

The standalone daemon (`scripts/curio-agent-daemon.mjs`) reports progress in two layers: an ephemeral step feed while the agent works, and a persisted summary once it finishes.

#### Live step feed (`POST /api/v1/agents/progress`)

With the `pi` runner the daemon starts `pi --mode json`, which writes one JSON event per line to stdout while the run proceeds. Each `tool_execution_start` event becomes one step and is forwarded as soon as it happens:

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

Nothing from the feed is written to the database. The server relays each frame over the artifact's SSE channel as an `agent_progress` event, and signed-in viewers see a single line under the comment: `@pi-sec is thinking…` with a ticking elapsed time, the **Cancel run** button, and the step that is running right now. Each new step replaces the previous one, and the run summary keeps the total count. The feed clears when a terminal phase arrives or after two minutes without updates. Frames are queued per comment, at most 25 steps wait on the network at once, and every request times out after 15 seconds, so a slow or unreachable Curio server never stalls the agent. Other runners publish only a `thinking` phase and the terminal frame.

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
| `status` | `done`, `error`, or `cancelled`. A run the agent aborted is recorded as `cancelled` even when the CLI exits with code 0. |
| `started_at`, `ended_at`, `duration_ms` | Wall-clock timing in milliseconds; `ended_at` is never earlier than `started_at`. |
| `step_count` | Number of tool calls the agent made, including retried attempts. |
| `error` | Optional, at most 500 characters, present only for `error` runs. A short reason assembled from the exit code, signal, timeout, spawn failure code, or name of the last failed tool. Raw stderr and transcript text are never sent. |

Both endpoints require the `curio:comment` scope on the agent's API token and comment access to the artifact. One summary is kept per comment and handle; the newest run replaces the previous one, and the comment thread shows it as `@pi-sec failed in 1m 03s · 7 steps` with the reason underneath.

---

## 4. Per-Agent Setup

### 4.1 pi

Ensure `curio` is configured in `~/.pi/agent/mcp.json` (via OAuth or `CURIO_TOKEN` — see [`docs/agents.md#3-pi`](./agents.md#3-pi)).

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

- **Session continuity & streaming**: Uses `pi --mode rpc` with strict LF (`\n`) JSON framing, structured `abort` cancellation, and per-artifact sessions under `local/agent-daemon/<name>/sessions/<slug>.jsonl` (falling back automatically to `pi --session <slug>.jsonl -p` on older binaries).
- **Custom binary**: Pass `--bin /path/to/wrapper` if you use a wrapped Pi binary.

### 4.2 Claude Code

Ensure `curio` is configured in Claude Code (`claude mcp add --transport http curio ...`, see [`docs/agents.md#4-claude-code`](./agents.md#4-claude-code)) and non-interactive tool permissions are configured in `.claude/settings.json`.

```bash
# Named Claude Code agent with model + non-interactive permission flag (responds to @claude-docs):
CURIO_DAEMON_EXTRA_ARGS="--permission-mode acceptEdits" \
node scripts/curio-agent-daemon.mjs \
  --runner claude \
  --name claude-docs \
  --model claude-sonnet-4-5 \
  --cwd ~/Documents/docs-repo \
  --system "Focus on architecture docs and clear technical writing."
```

- **Session continuity**: Runs `claude --output-format stream-json --verbose` using a deterministic per-artifact UUID with `claude --session-id` on the first turn and `claude --resume` on follow-up comments, capturing the final `result` and `session_id`.

### 4.3 Codex

Ensure `curio` is configured in `~/.codex/config.toml` (see [`docs/agents.md#5-codex`](./agents.md#5-codex)).

```bash
# Named Codex agent with model + workspace-write sandbox (responds to @codex-be):
CURIO_DAEMON_EXTRA_ARGS="--sandbox workspace-write" \
node scripts/curio-agent-daemon.mjs \
  --runner codex \
  --name codex-be \
  --model o3 \
  --cwd ~/Documents/backend-repo \
  --system "Focus on backend API and SQL reviews."
```

- **Session continuity**: Runs `codex exec --json` on the first turn (capturing `thread.started.thread_id`) and `codex exec resume <thread_id> --json` on follow-up comments.

### 4.4 opencode

Ensure `curio` is configured in `opencode.jsonc` (see [`docs/agents.md#6-opencode`](./agents.md#6-opencode)).

```bash
# Named opencode agent with model override (responds to @opencode-ui):
node scripts/curio-agent-daemon.mjs \
  --runner opencode \
  --name opencode-ui \
  --model anthropic/claude-sonnet-4-5 \
  --cwd ~/Documents/web-repo \
  --system "Focus on React UI and accessibility."
```

- **Session continuity**: Invokes `opencode run` (passing `--session <id>` on follow-up turns and optional `--attach <url>` when connecting to a running opencode server).

### 4.5 ACP (Agent Client Protocol)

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

## 5. Running Multiple Specialist Agents Side-by-Side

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

## 6. Keep-Awake & Running in the Background (macOS & Linux)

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

### Linux `systemd` user service (auto-start & auto-restart)

Save as `~/.config/systemd/user/curio-agent-daemon.service`:

```ini
[Unit]
Description=Curio Always-On Agent Daemon
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/path/to/curio
Environment=CURIO_URL=http://localhost:3000
Environment=CURIO_TOKEN=curio_replace_me
ExecStart=/usr/bin/node /path/to/curio/scripts/curio-agent-daemon.mjs --name pi-main --catch-all
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

Enable and start (with `enable-linger` so it keeps running even when logged out):

```bash
systemctl --user daemon-reload
systemctl --user enable --now curio-agent-daemon.service
sudo loginctl enable-linger "$USER"
```

### macOS `launchd` (auto-start on login)

Save as `~/Library/LaunchAgents/dev.curio.agent-daemon.plist` (fill in your paths and token), then run `launchctl load ~/Library/LaunchAgents/dev.curio.agent-daemon.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.curio.agent-daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/path/to/curio/scripts/curio-agent-daemon.mjs</string>
    <string>--name</string><string>pi-main</string>
    <string>--catch-all</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CURIO_URL</key><string>http://localhost:3000</string>
    <key>CURIO_TOKEN</key><string>curio_replace_me</string>
  </dict>
  <key>WorkingDirectory</key><string>/path/to/curio</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/curio-agent-daemon.log</string>
  <key>StandardErrorPath</key><string>/tmp/curio-agent-daemon.err</string>
</dict>
</plist>
```

---

## 7. Security & Guardrails

- **Author allowlist**: By default, the daemon **only** responds to comments and edit requests authored by the token owner's email (`GET /api/v1/me`). Other collaborators on a shared artifact cannot trigger your local agent unless you explicitly add them to `CURIO_DAEMON_ALLOWED_AUTHORS`.
- **Loop prevention**: All agent-authored comments (`author_via === 'agent'`) are ignored.
- **No historical spam**: On first boot, existing comments and open edit requests are seeded into `local/agent-daemon/<name>/state.json` so the daemon only answers new messages going forward (set `CURIO_DAEMON_REPLAY=1` to override).
- **Prompt-injection fencing**: Both `curio-mcp agent` (`AgentSupervisor`) and `scripts/curio-agent-daemon.mjs` fence artifact titles, board card titles, comments, and thread context inside `<untrusted_*>` delimiters and sanitize `cardId` to `[a-zA-Z0-9_-]` before building prompts.
- **Curio server guardrails stay active**: Every agent action still enforces Curio token scopes, `HL-2` confirmations, `agent_proposal_lock`, and the 60-reply/hour per-artifact cap. Agent tokens cannot add the 🚫 cancel reaction; only a human owner, editor, or the comment's author can.

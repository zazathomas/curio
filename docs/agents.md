# Connecting Agents & MCP Hosts

Curio exposes a **Streamable HTTP MCP endpoint** at `${BASE_URL}/mcp` (with built-in **OAuth 2.1** discovery + dynamic client registration) plus a Node 18+ **stdio connector & human CLI** (`npx -y curio-mcp`). Every MCP host shares the same tools, `curio://` resources, resource subscriptions, and scoped credentials.

Using ChatGPT or Claude in a browser? Follow the [web connector and skill setup guide](web-connectors.md).

## Table of Contents

- [1. Scopes Reference](#1-scopes-reference)
- [2. Choose an Authentication Method](#2-choose-an-authentication-method)
  - [2.1 `local` and `magic_link` Mode Notes](#21-local-and-magic_link-mode-notes)
- [3. pi](#3-pi)
- [4. Claude Code](#4-claude-code)
- [5. Codex](#5-codex)
- [6. opencode](#6-opencode)
- [7. Install the Curio Agent Skill](#7-install-the-curio-agent-skill)
- [8. Tailscale Aperture (Upstream MCP Gateway)](#8-tailscale-aperture-upstream-mcp-gateway)
- [9. Human CLI (`curio-mcp`)](#9-human-cli-curio-mcp)
- [10. Human Confirmations (`HL-2`) & Proposal Lock](#10-human-confirmations-hl-2--proposal-lock)

---

## 1. Scopes Reference

Tools whose required scope is missing from the calling credential are **omitted from `tools/list`** automatically.

| Scope | Default? | Grants |
|---|---|---|
| `curio:read` | Yes | `curio_get`, `curio_diff`, `curio_list`, `curio_versions`, `curio_sharing`, `curio_whoami`, `curio_comments_list`, `curio_proposals_list`, `curio_storage_read` |
| `curio:write` | Yes | `curio_create`, `curio_patch`, `curio_update`, `curio_propose`, `curio_restore`, `curio_fork` |
| `curio:export` | Yes | `curio_export` |
| `curio:comment` | Opt-in (included in `curio-mcp login` default) | `curio_comment_add` |
| `curio:share` | Opt-in | `curio_share`, `curio_revoke` |
| `curio:delete` | Opt-in | `curio_delete` |
| `curio:storage_write` | Opt-in | `curio_storage_write` |
| `admin` | Operators only | Operator `/api/v1/admin/*` routes |

---

## 2. Choose an Authentication Method

1. **Native MCP OAuth 2.1 (recommended — no static secret):**
   - Point any OAuth-capable MCP host directly at `${BASE_URL}/mcp`. Curio advertises `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, and `POST /oauth/register`, and issues rotating 15-minute access tokens + refresh tokens.
   - To customize scopes, pass a space-separated `scope` string in your host's OAuth config (examples below).
2. **Scoped Personal API Token (works in every host & stdio proxy):**
   - Open **Curio → Settings → API tokens → Create token**, check the exact scopes you want, and export `CURIO_TOKEN="curio_..."`.
   - Required if you use the `npx -y curio-mcp` stdio proxy (`CURIO_URL` + `CURIO_TOKEN`).
3. **Gateway / Tailnet Auth (`AUTH_MODE=plugin`):**
   - Requests via `AUTH_PLUGIN=tailscale` or **Tailscale Aperture** (`AUTH_PLUGIN=gateway-assertion`) authenticate automatically on `/mcp` as `via: "agent"` with `GATEWAY_MCP_DEFAULT_SCOPES`. An explicit `Authorization: Bearer curio_...` header always takes precedence.

### 2.1 `local` and `magic_link` Mode Notes

`/mcp` never uses `LOCAL_DEV_AUTO_LOGIN` or magic-link emails directly — agents always authenticate with a `curio_` bearer token (either OAuth 2.1 or a Personal API Token):

- **`AUTH_MODE=local` (`http://localhost:3000`)**: When your MCP host opens `/oauth/authorize`, sign in via local dev login and click **Approve** — or mint a token in **http://localhost:3000/settings**.
- **`AUTH_MODE=magic_link`**: When your MCP host opens `/oauth/authorize`, complete one magic-link sign-in by email and click **Approve**. Curio then issues rotating OAuth access + refresh tokens so your agent stays authenticated without repeating magic links.

---

## 3. pi

### Option A — Streamable HTTP with OAuth 2.1 (recommended, no static token)

Register the MCP server and sign in via OAuth:

```bash
pi mcp add curio --url https://curio.example.com/mcp
pi mcp login curio
```

*(For local dev, replace `https://curio.example.com/mcp` with `http://localhost:3000/mcp`. Add `-l` to write project-local `.pi/mcp.json` instead of `~/.pi/agent/mcp.json`.)*

To request **specific scopes** during OAuth login, set `oauth.scope` in `~/.pi/agent/mcp.json` (or `.pi/mcp.json`), then run `pi mcp login curio` (or `/mcp login curio` inside a session):

```json
{
  "mcpServers": {
    "curio": {
      "url": "https://curio.example.com/mcp",
      "exposure": "codemode",
      "oauth": {
        "scope": "curio:read curio:write curio:export curio:comment curio:share"
      }
    }
  }
}
```

### Option B — Streamable HTTP with a Personal API Token

Mint a token with your desired scopes in **Curio → Settings → API tokens**, then register:

```bash
export CURIO_TOKEN="curio_..."
pi mcp add curio \
  --url https://curio.example.com/mcp \
  --bearer-token-env-var CURIO_TOKEN
```

### Option C — Stdio connector (`curio-mcp`)

```bash
pi mcp add curio \
  --env CURIO_URL=https://curio.example.com \
  --env CURIO_TOKEN='${CURIO_TOKEN}' \
  -- npx -y curio-mcp
```

---

## 4. Claude Code

### Option A — Streamable HTTP with OAuth 2.1 (recommended)

```bash
claude mcp add --transport http curio https://curio.example.com/mcp
```

Run `/mcp` inside Claude Code to sign in and approve the requested scopes in your browser.

### Option B — Streamable HTTP with a Personal API Token

```bash
export CURIO_TOKEN="curio_..."
claude mcp add --transport http curio https://curio.example.com/mcp \
  --header "Authorization: Bearer ${CURIO_TOKEN}"
```

### Option C — Project `.mcp.json` (stdio connector)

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

### Recommended `.claude/settings.json` permission rules

```json
{
  "permissions": {
    "allow": [
      "mcp__curio__curio_get",
      "mcp__curio__curio_diff",
      "mcp__curio__curio_list",
      "mcp__curio__curio_versions",
      "mcp__curio__curio_sharing",
      "mcp__curio__curio_whoami",
      "mcp__curio__curio_comments_list",
      "mcp__curio__curio_proposals_list",
      "mcp__curio__curio_storage_read"
    ],
    "ask": [
      "mcp__curio__curio_share",
      "mcp__curio__curio_revoke",
      "mcp__curio__curio_delete",
      "mcp__curio__curio_restore",
      "mcp__curio__curio_storage_write"
    ]
  }
}
```

---

## 5. Codex

### Option A — Streamable HTTP (OAuth 2.1 or API token)

```bash
# OAuth 2.1 (no static token):
codex mcp add curio --url https://curio.example.com/mcp
codex mcp login curio

# Or with a scoped Personal API Token:
export CURIO_TOKEN="curio_..."
codex mcp add curio --url https://curio.example.com/mcp --bearer-token-env-var CURIO_TOKEN
```

### Option B — Stdio connector (`~/.codex/config.toml`)

```toml
[mcp_servers.curio]
command = "npx"
args = ["-y", "curio-mcp"]
env_vars = ["CURIO_URL", "CURIO_TOKEN"]
```

---

## 6. opencode

### Option A — Remote Streamable HTTP (`opencode.jsonc`)

```jsonc
{
  "mcp": {
    "curio": {
      "type": "remote",
      "url": "https://curio.example.com/mcp",
      "oauth": {
        "scope": "curio:read curio:write curio:export curio:comment"
      }
    }
  }
}
```

*(For a static API token instead of OAuth, replace `"oauth"` with `"headers": { "Authorization": "Bearer {env:CURIO_TOKEN}" }`.)*

### Option B — Local stdio connector (`opencode.jsonc`)

```jsonc
{
  "mcp": {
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
```

---

## 7. Install the Curio Agent Skill

Curio follows the standard `skills/curio/SKILL.md` layout, so any agent (**pi**, **Claude Code**, **Codex**, **opencode**) can install the skill in one command so it knows the offline vendored libraries (`@curio/ui`, `@tanstack/react-table`, `@xyflow/react`, `motion/react`, `recharts`), `curio_patch` workflow, and `HL-2` confirmation rules:

```bash
npx skills add zazathomas/curio
```

Or load it directly in `pi` with `--skill /path/to/curio/skills/curio/SKILL.md`.

---

## 8. Tailscale Aperture (Upstream MCP Gateway)

When Curio is registered behind **Tailscale Aperture** (e.g. `ai.<tailnet>.ts.net`, tagged `tag:aperture-gateway`):

1. Deploy Curio on the same tailnet (e.g. `curio.<tailnet>.ts.net`) with `AUTH_MODE=plugin` and `AUTH_PLUGIN=gateway-assertion`:
   ```bash
   BASE_URL=https://curio.<tailnet>.ts.net
   AUTH_MODE=plugin
   AUTH_PLUGIN=gateway-assertion
   # Verify Aperture either via signed JWT (recommended) or Tailscale peer tag:
   TRUSTED_GATEWAY_TAGS=tag:aperture-gateway
   TAILSCALE_SOCKET_PATH=/var/run/tailscale/tailscaled.sock
   GATEWAY_USER_EMAIL_HEADER=x-forwarded-email
   GATEWAY_MCP_DEFAULT_SCOPES=curio:read,curio:write,curio:export,curio:comment
   ```
   *(If Aperture forwards a signed JWT instead of headers, set `GATEWAY_JWKS_URL`, `GATEWAY_JWT_ISSUER`, and `GATEWAY_JWT_AUDIENCE` — see [`authentication.md`](./authentication.md#42-gateway-assertion-adapter-aperture-cloudflare-access-pomerium-ai-webuis).)*
2. Register `https://curio.<tailnet>.ts.net/mcp` as a Streamable HTTP MCP server in Aperture.
3. Every tool call proxied by Aperture is authenticated as the calling Tailscale user (their `LoginName` email), **forced to `via: "agent"`** with the configured scope ceiling, and still subject to `HL-2` confirmations and `agent_proposal_lock`.
4. Users open `https://curio.<tailnet>.ts.net` in their browser with zero separate login and share artifacts by email (`teammate@company.com`).

---

## 9. Human CLI (`curio-mcp`)

The `curio-mcp` CLI lets you authenticate and manage artifacts directly from scripts or your terminal (separate from registering an MCP server in your agent):

```bash
# OAuth 2.1 login with custom scopes (saves rotating tokens to ~/.config/curio/credentials.json)
npx -y curio-mcp login \
  --url https://curio.example.com \
  --scope "curio:read curio:write curio:export curio:comment curio:share"

# Headless / SSH login (device flow):
npx -y curio-mcp login --url https://curio.example.com --device --scope "curio:read curio:write"

# Narrow login to a single artifact:
npx -y curio-mcp login --url https://curio.example.com --artifact-scope quiet-harbor-4f2a

# Human subcommands:
npx -y curio-mcp list --scope mine --json
npx -y curio-mcp get quiet-harbor-4f2a --out design.md
npx -y curio-mcp share quiet-harbor-4f2a --email teammate@example.com --role editor
npx -y curio-mcp whoami
npx -y curio-mcp logout
```

---

## 10. Human Confirmations (`HL-2`) & Proposal Lock

- **`HL-2`**: Agent calls to `curio_share` (under policy `all` / `external` / `agent_share_lock`), enabling public links, deleting an artifact with other grantees, or adding privileged capabilities to a shared artifact return `status: "pending_confirmation"` with a `confirmation_url` and `code`. Hosts supporting MCP elicitation prompt inline; otherwise the user opens the URL in Curio to approve or deny.
- **`agent_proposal_lock`**: Owners and co-owners can toggle **Require proposals for edits** in the Share dialog. While enabled, non-owner human editors and agent `curio_patch` / `curio_update` calls automatically stage an edit proposal instead of mutating `current_version`, and only a signed-in owner or co-owner can merge it. When disabled (the default), editors and agents with edit permission publish directly.

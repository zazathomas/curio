# curio-mcp

The Curio connector and human CLI. It forwards a host's stdio MCP session to a Curio
server over Streamable HTTP, and it signs in with OAuth 2.1 so the same saved profile can
be reused by any host.

These instructions describe the connector built from this checkout. The published `curio-mcp@1.0.0` requires `CURIO_URL` and `CURIO_TOKEN` for stdio; it does not include top-level `doctor`. From the repository root after `pnpm install` and `pnpm build`:

```bash
node packages/curio-mcp/dist/cli.js login --url https://curio.example.com
node packages/curio-mcp/dist/cli.js doctor --url https://curio.example.com
```

## Connect a host

The connector is a transparent message-level proxy, not an MCP client. It forwards the
host's `initialize`, capabilities, request ids, replies, cancellations and unknown/future
methods to `${CURIO_URL}/mcp`, and forwards Curio's responses, notifications and server
requests (including `HL-2` elicitation) back to the host.

```json
{
  "mcpServers": {
    "curio": {
      "command": "node",
      "args": ["/absolute/path/to/curio/packages/curio-mcp/dist/cli.js"],
      "env": { "CURIO_URL": "https://curio.example.com" }
    }
  }
}
```

Streamable HTTP directly at `https://curio.example.com/mcp` is the alternative for hosts
that do not spawn stdio servers. Both transports expose the same tools, `curio://`
resources, subscriptions and recovery behavior; the parity suite is
`packages/curio-mcp/test/transport-parity.test.ts` and the two-agent release workflow is
`packages/curio-mcp/test/phase2-release.test.ts`.

## Credentials and `doctor`

- **Explicit token:** set `CURIO_TOKEN` (or pass `--token`) together with `CURIO_URL`. It
  always wins over a saved profile and requires an explicit URL.
- **Saved OAuth profile:** `curio-mcp login` writes rotating credentials to
  `~/.config/curio/credentials.json` (`0600`). With no `CURIO_TOKEN`, the connector uses
  the saved profile only when its normalized origin and path match `CURIO_URL`; a mismatch
  fails with login guidance rather than sending a token to another server.
- **Refresh:** access tokens last 15 minutes and refresh when at most 60 seconds remain.
  A private lock directory serializes rotation across processes. Only a dead owner's marker
  older than 30 seconds can be reclaimed. Waiting, discovery and exchange share a 15-second
  deadline. A `401` triggers one refresh-and-retry. API and MCP calls preserve the configured
  path prefix; redirects cannot leave that prefix or origin.
- **Login guidance:** a revoked or expired refresh token reports `Session expired … Run
  curio-mcp login --url <url> again`.

`curio-mcp doctor [--url <url>] [--json]` is read-only. It probes `GET /api/v1/me`, MCP
`initialize`, `tools/list` and `server/discover` with a 5 s deadline per probe, never
creates or mutates an artifact, and redacts bearer tokens, API tokens, JWTs and token-like
fields. The `protocol` check reports the protocol versions the server supports; a server
without `server/discover` is a normal `ok` older server, not an error. The JSON report is
`{ "ok": boolean, "checks": [{ "name", "level": "ok" | "warn" | "error", "detail" }] }`;
warnings (such as a missing recommended scope) still exit `0`, while any `error` exits `1`.

```bash
npx -y curio-mcp doctor --json
npx -y curio-mcp whoami
npx -y curio-mcp logout
```

## Efficient reads and safe retries

The connector does not invent idempotency keys and never replays a request whose
connection failed after it was sent. When the host or script retries a mutation, use the
server's optional 24-hour key contract:

- REST: `Idempotency-Key` header; MCP: `idempotency_key` argument (1–255 characters, no
  control characters, 24-hour TTL).
- Supported: create, fork, comment creation, proposal create/reapply/merge/reject, share,
  revoke, public-link toggle, export, and `curio_set_governance` only when `public` is the
  sole setting. `curio_update`, `curio_patch`, restore, delete and storage writes keep
  their optimistic-lock, confirmation or precondition behavior instead.
- A replay returns the committed result without repeating side effects and re-checks
  current access. Different input returns `409 idempotency_mismatch`; an unfinished
  concurrent claim returns `409 idempotency_conflict`.

For display only, call `curio_get` with `preview_only: true` and an optional version. This returns a fenced summary and a pinned link, plus an inert text excerpt for compatible Apps hosts and text formats. Do not combine it with source or review expansions. Editing reads still contain the requested source.

For large bundles, ask `curio_get` for a manifest, one file, a line window, a bounded
search or an `if_sha256` unchanged preflight instead of the whole bundle; continuation
cursors retain the version, file and ending line. Repeat the search query for search pages.
Successful bounded pages fit 256 KiB including both JSON-RPC representations. `curio_diff summary:true` omits hunk
text, and `curio_patch if_sha256` preflights the parent. Source, manifest and search
results are fenced as untrusted data. See the [agent guide](../../docs/agents.md#bounded-reads--safe-retries) for limits and examples.

## Human commands

```bash
npx -y curio-mcp login --url https://curio.example.com \
  --scope "curio:read curio:write curio:export curio:comment"
npx -y curio-mcp list --scope mine --json
npx -y curio-mcp get quiet-harbor-4f2a --out design.md
npx -y curio-mcp share quiet-harbor-4f2a --email teammate@example.com --role editor
npx -y curio-mcp export quiet-harbor-4f2a --out quiet-harbor.curio.zip
npx -y curio-mcp export quiet-harbor-4f2a --out with-records.curio.zip --history --comments --json
npx -y curio-mcp import quiet-harbor.curio.zip --json
# No saved profile? Every command also takes --url and --token.
CURIO_URL=https://curio.example.com CURIO_TOKEN=curio_xxx_yyy npx -y curio-mcp list --json
npx -y curio-mcp get quiet-harbor-4f2a --url https://curio.example.com --token curio_xxx_yyy
```

`list`, `get`, `share`, `export`, `import`, `whoami` and `doctor` share one credential path
with the stdio proxy. An unknown option (for example `--tokn`) exits `1` and names the
accepted options instead of being ignored.

## Portable copies

`curio-mcp export` downloads one artifact as a bounded `curio.portable` v1 ZIP from
`POST /api/v1/artifacts/:slug/portable`; `curio-mcp import` uploads one to
`POST /api/v1/artifacts/import` as a fresh private v1.

- **Bounds:** 25 MiB in either direction, or less if the server's `MAX_DOWNLOAD_BYTES` is lower. Both directions share the export admission lane. Export streams into a temporary file beside
  `--out`, verifies the declared content type, refuses `206` partial responses, `fsync`s
  and links the file into place; an existing `--out` is never overwritten and a failed
  transfer leaves no partial file. Import reads one file descriptor, checks the size before
  allocating, uploads once, and never retries an uncertain upload.
- **What travels:** current open-format source, clean image assets, dependency pins as inert
  metadata, and optional `--history` / `--comments` archive records.
- **What stays behind:** grants, roles, capabilities, connector tools, storage, proposals,
  checks, refresh state, credentials, signed URLs and compiled JS. Import restores no
  privilege: the copy is private, owned by the caller, and republished under destination
  policy (secret scan, re-encoded assets, quotas, path and hash checks). Archive records are
  never restored as live history or comments.
- **Errors:** the CLI reports the HTTP status plus a machine-readable code (for example
  `413 payload_too_large`, `422 portable_archive_invalid`, `422 source_hash_mismatch`) and
  never echoes archive bytes or credentials. `--json` prints `{ file, bytes, sha256 }` for an
  export and `{ slug, url, version, content_sha256 }` for an import.

The ZIP profile is deliberately narrow: STORE-only, UTF-8 regular files, no directories,
links, encryption, extra fields or comments. The server codec validates every header,
offset, CRC, size, path and digest before any byte is exposed. See
[Portable archives](../../docs/production-readiness.md#portable-archives) for the transfer limits and destination policy.

When a replica is replaced, the connector sees a marked `404`
(`X-Curio-Mcp-Session: not-found`), re-initializes, replays only still-authorized
subscriptions and reopens the event stream. It also recovers an idle event-stream loss on
its own with capped backoff, and retries a capacity-refused subscription after recovery.
It never replays a request whose connection failed after sending.

The portable agent skill is [`SKILL.md`](SKILL.md). Connection guides for pi, Claude Code,
Codex and opencode are in [`docs/agents.md`](../../docs/agents.md).

## Development

```bash
pnpm test:sqlite packages/curio-mcp/test/{stdio,transport-parity,phase2-release,cli}.test.ts
pnpm --filter curio-mcp build
```

After building, `pnpm check:mcp-package` packs into a temporary project, installs the tarball and validates every documented CLI command against the installed binary.

# Connect a Host or Use the CLI

Skip setup if `curio_*` tools are already available.

- **Remote MCP:** connect to `<instance>/mcp`.
- **Stdio MCP:** run `npx -y curio-mcp` with `CURIO_URL` set and credentials from the host secret store or CLI login. Never paste tokens into chat, artifacts, or committed config.

## Human CLI

```sh
npx -y curio-mcp login --url https://curio.example.com
npx -y curio-mcp list --scope shared --json
npx -y curio-mcp get quiet-harbor-4f2a --version 4 --out notes.md
npx -y curio-mcp share quiet-harbor-4f2a --email teammate@example.com --role viewer
```

`login` uses OAuth 2.1 authorization code + PKCE (`--device` for headless terminals, `--artifact-scope <slug>` to restrict access). Credentials rotate locally—never inspect the credential file. For the always-on supervisor, run `npx -y curio-mcp agent init`, `agent doctor`, then `agent start`.

Default token scopes are `curio:read`, `curio:write`, and `curio:export` (commenting, sharing, deletion, storage writes and visual inspection `curio:inspect` are separate opt-in scopes—request least privilege). `curio_inspect` also requires the operator to enable `INSPECTION_ENABLED` and run the offline inspection worker; it is off by default.

To use visual inspection on an enabled server, request the extra scope explicitly:

```sh
npx -y curio-mcp login --url https://curio.example.com \
  --scope "curio:read curio:write curio:export curio:inspect"
```

A host that cannot render MCP image content (or the human CLI) will receive an explicit “visual verification unavailable” notice instead of images; never claim a visual pass from a text-only path. See [docs/agents.md](https://github.com/zazathomas/curio/blob/main/docs/agents.md) for host configs and visual inspection details.

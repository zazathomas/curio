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

Default token scopes are `curio:read`, `curio:write`, and `curio:export` (commenting, sharing, deletion, and storage writes are separate opt-in scopes—request least privilege). See [docs/agents.md](https://github.com/zazathomas/curio/blob/main/docs/agents.md) for host configs.

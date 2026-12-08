# Connect a host or use the CLI

If the `curio_*` tools are already available, skip setup. For a remote MCP connection use the instance’s `/mcp` endpoint. For stdio, launch `npx -y curio-mcp` with `CURIO_URL` set to the instance URL and a credential supplied by the host’s secret store or the CLI login. Never paste tokens into chat, artifacts, or committed MCP configuration.

Human CLI examples (replace the instance, slug, and recipient):

```sh
npx -y curio-mcp login --url https://curio.example.com
npx -y curio-mcp list --scope shared --json
npx -y curio-mcp get quiet-harbor-4f2a --version 4 --out notes.md
npx -y curio-mcp share quiet-harbor-4f2a --email teammate@example.com --role viewer
```

`login` uses authorization code + PKCE. Add `--device` for a headless terminal or `--artifact-scope <slug>` to restrict the grant. The CLI stores rotating credentials locally; do not inspect the credential file. For the always-on supervisor, the human runs `npx -y curio-mcp agent init`, `agent doctor`, then `agent start`.

Default token scopes are `curio:read`, `curio:write`, and `curio:export`. Commenting, sharing, deletion, and storage writes have separate scopes. Ask the operator for the least privilege needed rather than requesting every tool. See the [host-specific setup guide](https://github.com/zazathomas/curio/blob/main/docs/agents.md) for configuration examples.

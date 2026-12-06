# Curio Documentation

Guides for connecting coding agents, configuring authentication, and deploying Curio. See the [product specification](PRD.md) for API, MCP, and security contracts.

- **[Curio use cases (`use-cases.md`)](./use-cases.md)** — Examples for documents, dashboards, prototypes, project boards, diagrams, data reviews, and agent handoffs.
- **[ChatGPT & Claude Web (`web-connectors.md`)](./web-connectors.md)** — Add a custom MCP connection and install the Curio skill in either web app.
- **[Agent & MCP Setup (`agents.md`)](./agents.md)** — Connect **pi**, **Claude Code**, **Codex**, **opencode**, **Tailscale Aperture**, and the `curio-mcp` OAuth 2.1 CLI.
- **[Always-On Multi-Agent Daemon (`always-on-agents.md`)](./always-on-agents.md)** — Keep named **pi**, **Claude Code**, **Codex**, and **opencode** daemons connected to Curio comments & edit requests with status reactions.
- **[Building Live Artifacts & Living Dashboards (`live-artifacts.md`)](./live-artifacts.md)** — Zero-reload live dashboards with `window.curio.storage.onChange`, scheduled MCP connectors, agent push updates, backoff/circuit breaking, and multi-replica Postgres fanout.
- **[Authentication & Identity Plugins (`authentication.md`)](./authentication.md)** — Configure `local`, `magic_link`, `oidc`, `hybrid`, `plugin` (Tailscale `WhoIs`, `tailscale serve`, Aperture `gateway-assertion`, custom ESM plugins), SCIM 2.0, and email aliases.
- **[Deployment & Operations (`deployment.md`)](./deployment.md)** — Local SQLite, single-node TLS + `RENDER_ORIGIN`, Team Docker Compose (Postgres 16 least-privilege role + no-network export worker), Kubernetes Helm chart, S3 offload, `ai.complete`, and MCP connectors.
- **[Production Readiness Guide (`production-readiness.md`)](./production-readiness.md)** — Pre-launch security, Postgres 16 least-privilege setup, multi-replica assets/exports, monitoring, and Go/No-Go checklist.
- **[Monitoring, Logging & Audit (`monitoring.md`)](./monitoring.md)** — `/healthz` & `/readyz` probes, Prometheus `/metrics` scrape config & alert rules, structured JSON log redaction, and hash-chained audit log verification & SIEM JSONL export.

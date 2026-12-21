# Curio Documentation

Guides for using Curio, connecting coding agents, and running it for a team. The same pages are published as a [Curio artifact](https://curio.z3cyber.dev/a/noble-ridge-4b0185). See the [product specification](PRD.md) for API, MCP, and security contracts.

## Start

- **[Concepts (`concepts.md`)](./concepts.md)** — Artifacts, versions, grants, proposals, scopes, confirmations, and the sandbox model.
- **[Use cases (`use-cases.md`)](./use-cases.md)** — Examples for documents, dashboards, prototypes, project boards, diagrams, data reviews, and agent handoffs.
- [Roadmap](./roadmap.md) — Priorities for onboarding, client validation, production readiness and project workspaces.

## Connect agents

- **[Agent & MCP Setup (`agents.md`)](./agents.md)** — Connect **pi**, **Claude Code**, **Codex**, **opencode**, **Tailscale Aperture**, and the `curio-mcp` OAuth 2.1 CLI, including opt-in visual inspection (`curio_inspect`) with scope, examples and comparison caveats.
- **[ChatGPT & Claude Web (`web-connectors.md`)](./web-connectors.md)** — Add a custom MCP connection and install the Curio skill in either web app.
- **[Always-On Agents (`always-on-agents.md`)](./always-on-agents.md)** — Keep named **pi**, **Claude Code**, **Codex**, **opencode**, or **ACP** daemons connected to Curio comments & edit requests with status reactions.
- **[Multi-Agent Task Board Workflow (`multi-agent-workflow.md`)](./multi-agent-workflow.md)** — Chain pm → programmer → qa agents on one board with per-card lanes and hop budgets.
- **[MCP tool & agent skill reference (`../packages/curio-mcp/SKILL.md`)](../packages/curio-mcp/SKILL.md)** — How to publish or patch, interpret the result, and hand off a version for review.

## Build

- **[Building Live Artifacts & Living Dashboards (`live-artifacts.md`)](./live-artifacts.md)** — Zero-reload live dashboards with `window.curio.storage.onChange`, scheduled MCP connectors, agent push updates, backoff/circuit breaking, and multi-replica Postgres fanout.

## Operate

- **[Deployment & Operations (`deployment.md`)](./deployment.md)** — Local SQLite, single-node TLS + `RENDER_ORIGIN`, Team Docker Compose (Postgres 16 least-privilege role + no-network export worker), optional offline visual inspection worker, Kubernetes Helm chart, S3 offload, and the operator runbook.
- **[Authentication & Identity Plugins (`authentication.md`)](./authentication.md)** — Configure `local`, `magic_link`, `oidc`, `hybrid`, `plugin` (Tailscale `WhoIs`, `tailscale serve`, Aperture `gateway-assertion`, custom ESM plugins), how invites reach people (magic link vs SSO notice, `POLICY_SSO_DOMAINS`), SCIM 2.0, and email aliases.
- **[Configuration Reference (`configuration.md`)](./configuration.md)** — Every environment variable with its default, grouped by area.
- **[Monitoring, Logging & Audit (`monitoring.md`)](./monitoring.md)** — `/healthz` & `/readyz` probes, Prometheus `/metrics` scrape config & alert rules, structured JSON log redaction, and hash-chained audit log verification & SIEM JSONL export.
- **[Production Readiness Guide (`production-readiness.md`)](./production-readiness.md)** — Pre-launch security, Postgres 16 least-privilege setup, multi-replica assets/exports, per-replica admission limits, portable archives, monitoring, and Go/No-Go checklist.
- **[MCP transport](./mcp-transport.md)** — Session recovery, subscriptions, handoff resources, inline previews and multimodal inspection image transport.

## Reference

- **[Product requirements](./PRD.md)** — The artifact, MCP, REST, security and operating contracts.

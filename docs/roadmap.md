# Curio roadmap

Curio is a shared workspace for work that outlives an AI conversation. A person should be able to start a dashboard in Claude Code, review it with a teammate, and hand the same URL to Codex without copying files or reconstructing the chat.

The next milestone is a successful handoff by someone new to Curio. The [product specification](PRD.md) describes current contracts. This roadmap describes priorities and how we'll know they work. Estimates are planning ranges, not release dates.

## 1. Show the handoff before asking anyone to install Curio

Estimated effort: 2–4 days.

- Put a short, captioned demo in the README. Show Claude Code publishing a dashboard, a teammate requesting a regional breakdown, Codex staging a change, and a person comparing and merging it. End by reopening the original link in another agent.
- Add screenshots of the viewer, proposal comparison and task board. Provide a read-only example gallery with synthetic data and reusable examples.
- Check that a visitor can explain where the source lives, who approves changes and how to resume work without the original chat. Never use a live team workspace as the demo.

## 2. Guide the first run

Estimated effort: 1–2 weeks. The first implementation starts in **Artifacts → Owned → Getting started**.

1. Confirm the signed-in workspace. Let people skip the guide and return later.
2. Generate setup instructions for the selected host and deployment. Include web and CLI skill installation, with manual confirmation. Verify OAuth authorization separately from a successful MCP tool call and show whether that credential can create artifacts. Offer `curio-mcp doctor` troubleshooting.
3. Provide a first prompt and a private sample for people who haven't connected an agent yet.
4. Let the user compare a real proposal, then merge or reject it.
5. Offer an optional teammate invitation using the normal sharing controls. Never publish or invite on the user's behalf without a deliberate action.

Acceptance: observe new users creating a first artifact in under five minutes without the PRD or deployment guide. Measure time to first artifact, successful connection checks, review decisions and subsequent handoffs separately. A browser test of the sample path doesn't establish the five-minute target or prove external host compatibility.

## 3. Verify real clients

Estimated effort: 3–5 days. Record actual host and connector versions, transport, sign-in method, setup, successful operations, limitations and date for each run. These are test targets, not claims of support.

| Client | Transport to exercise | What to verify |
| --- | --- | --- |
| Claude Code | HTTP and stdio | OAuth, publish, propose |
| Codex | HTTP and stdio | Bounded reads and edits, handoff |
| pi | HTTP and stdio | Publishing, subscriptions, always-on workflows |
| opencode | HTTP and stdio | Authentication, tool discovery, handoff |
| VS Code with Copilot | MCP | Inline previews and browser fallback |
| Claude Desktop | MCP | Inline previews and browser fallback |
| ChatGPT | Remote MCP | Authentication, available tools, browser links |
| Claude on the web | Remote MCP | Authentication, available tools, browser links |

Use the [agent guide](agents.md) and [web connector guide](web-connectors.md). Start a fresh session in a second host with only the URL. Verify that it can find the correct version, see the request, and propose a change without bypassing role or scope restrictions.

## 4. Rehearse production operations and independent review

Estimated effort: 1–2 weeks, excluding external review. Follow the [production readiness guide](production-readiness.md).

- Sustain representative multi-user load while replacing replicas. Measure latency, failures, reconnects and rejected work. Verify recovery after upgrade and rollback.
- Restore database and asset backups together. Test a real S3-compatible store and move artifacts between independently administered deployments. Compare retained source, assets and destination permissions.
- Arrange independent assessments of portable archives, sandbox isolation, authorization and runtime permissions. Record findings, fixes and retests before recommending broader deployment.

## 5. Decide what to build next

Start with **project workspaces**. A product launch could group a requirements document, revenue dashboard, prototype, launch board and presentation. The same view could show three pending proposals, an overdue refresh, available agents and recent decisions. Reuse folders, grants, dependencies, presence and review data. Every list, count and activity item must respect existing artifact permissions.

| Priority | Candidate | User outcome |
| --- | --- | --- |
| Very high | Project workspaces | Find the work, people, agents and decisions for one project. |
| Very high | Reusable datasets | Update one data source used by several reports, dashboards and decks. |
| High | Visual version history | Compare rendered revisions without reading a source diff. Opt-in `curio_inspect` already provides agent-requested pinned captures and comparisons; a human-facing visual history surface remains. |
| High | Gallery thumbnails | Recognize an artifact without remembering its title. |
| High | Collections and presentations | Share related deliverables from one URL. |
| Medium | Change summaries | Understand several revisions and trace each claim to a version. |
| Medium | Curated template gallery | Start from a tested example instead of a blank artifact. |
| Medium | Scheduled agent maintenance | Ask an agent to investigate stale data or propose periodic updates. |

Prioritize these based on observed handoffs and repeat use. Keep source portable, retain human review, and let users choose their agents. Building another chat client, IDE, unrestricted execution environment or model platform is outside this roadmap.

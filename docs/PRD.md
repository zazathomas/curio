# Curio: agent artifacts platform product requirements

- Status: unified specification, revision 10
- Date: 2026-12-12
- Product name: **Curio**
- Revision history:
  - Revision 1: initial specification for rendered artifacts over MCP with magic-link sharing.
  - Revision 2: scoped credentials, CLI login, server-side human confirmation, host permission research, expanded security model.
  - Revision 3: live viewer updates, remote MCP OAuth, elicitation, agent skill, binary assets, quotas, operator tools, address aliases.
  - Revision 4: folded in Claude's late-2026 canvas suite (seven custom editors, custom JSON document schemas, desktop app wrapper, compliance API).
  - Revision 5: unifies the PRD around portability, open standards, and multi-agent MCP collaboration. Replaces proprietary canvas schemas with open-format editors (Markdown, Marp/Reveal slides, Excalidraw, CSV/JSON), unifies the MCP tool surface with patch and diff operations, simplifies RBAC to three monotonic roles, adds pluggable auth (magic link, OIDC, local dev) and vendored sandbox libraries, cuts the OS-level desktop wrapper and enterprise compliance bloat, and fixes four security/protocol bugs found in revision 4.
  - Revision 6: documents the shipped review surfaces. Version-specific browser checks run the exact version in a reviewer's browser and expose sanitized findings to agents through `curio_get include_checks` (RD-10); slide proposals are reviewed with before/after thumbnails and collapsed unchanged runs (CO-6); the Inbox and the detail surfaces it links to hand one exact comment or proposal to an agent (CO-6); connector-backed dashboards show whether their data is fresh (RT-8); and artifacts declare permission-checked source pins with exact diff links (VS-6). No separate review workflow was added: each capability extends an existing proposal, Inbox, refresh, or history surface.
  - Revision 7: keeps published versions and staged proposals separate while letting a reviewer see whether a proposal works before it merges. The Proposals drawer previews a proposal's exact base version and exact staged output in the existing sandbox, on `RENDER_ORIGIN` and in `srcdoc` fallback alike; the existing desktop and mobile startup checks can be run on the staged output and are recorded on the proposal alone, never on a published version; the fix for a failed proposal check is an explicitly linked revision (`revises_proposal_id`); and a stale or superseded search-and-replace proposal can be reapplied hunk for hunk onto the current version as a new linked proposal (`curio_proposal_reapply`) — never force-merged. Two content-free counters measure correction by revision and recovery by reapplication (CO-7, AD-4).
  - Revision 8: records the Phase 1 correctness, security and performance work. Bulk export follows every authorized page and refuses above 200 artifacts instead of returning a partial archive (EX-3); `ai.complete` meters total input plus output tokens, reserves them atomically before the upstream call and settles each call exactly once without capping to the reservation (RT-6, AD-4); sign-in and invite links go to a restricted local mail sink instead of stdout (AUTH-1, EM-1); access denial is uniform across MCP resources, subscriptions, tools, proposals and exports, and revoking a token ends the streams and MCP sessions it holds on every replica (AC-6, AI-5); reads can ask for a version's metadata only (LC-5); MCP `resources/list` is paginated with a cursor (AI-5); and the first performance baselines are attached to the release (section 8.1).
  - Revision 9: records the Phase 2 transport and editing work. Streamable HTTP and stdio pass one shared bidirectional-messaging and recovery suite (AI-1); the connector reuses a matched saved OAuth profile, serializes refresh rotation, and exposes redacted `doctor` diagnostics (AI-12); agents can read a file, manifest, line window, bounded search, unchanged payload or diff summary instead of transferring a whole bundle, with version-pinned cursors and untrusted fences (AI-11); and optional 24-hour idempotency covers create, fork, comments, proposals, sharing and exports over both transports (AI-10). The two-agent release workflow is automated over both transports.
  - Revision 10 (this document): records the Phase 3 artifact-experience work. A compatible MCP Apps host renders a trusted, static, version-pinned preview and can open the exact version, while text-only hosts keep the unchanged tool result (AI-13). The web viewer paints executable artifacts from a metadata-plus-render-document bootstrap and loads comments, history and grants separately (WEB-10). A proposal comparison shows the exact immutable base and exact staged output, inferred runtime use, inherited declarations and live context before approval, and the owner confirmation shows the authoritative privilege delta from the queued payload (CO-8). Startup diagnostics add bounded blank, dependency, startup, overflow and accessibility findings without storing authored detail (RD-10). `curio://{slug}/handoff` gives a fresh agent a compact, permission-filtered version, manifest, outstanding-work, check and dependency summary (AI-14). Measured viewer/transfer comparisons, the HTTP+stdio phase-exit workflow, fixture evidence and the external-host checklist are in [phase3-verification.md](phase3-verification.md).

## 1. Summary

Coding agents produce work that does not belong in terminal scrollback: interactive dashboards, HTML prototypes, annotated diff walkthroughs, architecture diagrams, design docs, slide decks, and lightweight trackers. Claude Artifacts solves this inside Anthropic's closed ecosystem, leaving teams that use multiple agents (Claude Code, pi, opencode, Codex, IDE assistants, web UIs) or that need data inside their own perimeter without a shared place to render, edit, version, and share agent output.

This document specifies a self-hosted, agent-agnostic artifacts platform built on open web standards and the Model Context Protocol (MCP). Any MCP-capable client (CLI, IDE, desktop app, or web chat UI) can create, patch, diff, read, comment on, and share artifacts without per-agent plugins. Humans open a browser to view rendered pages live, edit open-format documents directly, leave comments, and hand work back to any agent.

Design principles:

- Open standards over proprietary schemas. Artifacts are standard files (`.html`, `.md`, `.svg`, `.mmd`, `.excalidraw`, `.csv`, `.json`, `.tsx`, or multi-file web bundles). Every LLM already writes these formats well, and nothing locks content into a custom AST.
- One MCP surface for every client. Streamable HTTP (`/mcp`) and a stdio connector (`curio-mcp`) expose the same unified tools, plus MCP resources for clients that support inline reading or subscriptions.
- Safe by construction. Sandboxed rendering runs on a separate origin with `default-src 'none'`, vendored local libraries (zero required external egress), a `MessageChannel` capability bridge, scoped credentials that hide unauthorized tools, and server-side human confirmation for external shares or destructive actions.
- Zero-friction deployment spectrum. Runs locally in 60 seconds with SQLite and no SMTP, or scales to a team self-host with Docker Compose, Postgres, SMTP/OIDC, and a dedicated render origin.

## 2. Research and parity diff against Claude Artifacts

### 2.1 How Claude Artifacts works

Claude's artifact surface evolved across two generations (sourced in section 11):

1. Rendered pages (2024 legacy chat artifacts and 2026 Claude Code artifacts): self-contained HTML, Markdown, SVG, Mermaid, code, CSV, and JSON rendered in a sandboxed `*.claudeusercontent.com` iframe with strict CSP, named CDN allowlists, live updates at a stable URL, anchor deep-links (`#overview`), session grouping (`/artifacts`), and publish-time capability declarations (`downloads`, `storage`, `connectors`, and in-artifact Claude calls).
2. Canvas productivity suite (September 2026): seven proprietary editors (Docs, Slides, Design, Data, Sheets, Whiteboards, Motion) with live co-editing, presence cursors, selection-bound "Edit with Claude," anchored comments with a 60/hour agent auto-reply cap, Office exports, org-wide design systems, enterprise compliance APIs, and a macOS/Windows desktop wrapper with OS-level permission tiers.

### 2.2 Host MCP permission landscape

Each target agent gates MCP tools differently, so the server cannot rely on client-side enforcement:

- Claude Code: permission modes (`manual`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions`) plus allow/ask/deny rules (`deny` wins even in `bypassPermissions`).
- opencode: ordered permission rules (`allow`, `deny`, `ask`) matching `mcp__server__tool`; unmatched calls default to `ask`.
- Codex: per-server approval modes (`auto`, `prompt`, `writes`, `approve`) and tool allow/deny lists in `config.toml`.
- pi: tool pipeline extensions that gate on MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and exposure settings.

MCP annotations are hints with pessimistic defaults, and hosts treat them as untrusted. Because an agent with read access, untrusted content exposure, and external sharing forms the lethal trifecta for data exfiltration, this server enforces scopes, hides ungranted tools from `tools/list`, and requires out-of-band human confirmation for high-risk actions regardless of what the host allowed.

### 2.3 Parity and scope diff

Revision 4 attempted to mirror Anthropic's entire late-2026 canvas suite. The table below records what we keep, what we redesign for portability and MCP ergonomics, what we cut, and what we add beyond Claude.

| Decision | Capability | Claude behavior | This product | Phase |
|---|---|---|---|---|
| Keep | Sandboxed pages (HTML, MD, SVG, Mermaid, Code, CSV, JSON) | Single-file pages in sandboxed iframe | Same types plus multi-file bundles; vendored local libs | 1 |
| Keep | Live viewer updates at stable URL | Page updates in place while session runs | SSE push on every version publish | 1 |
| Keep | Versioning, diff, restore | Removed from canvas; page republish only | Immutable versions, side-by-side diff, additive restore | 1 (diff), 2 (restore) |
| Keep | Anchors and session grouping | `#overview` fragments, `/artifacts` session list | Validated view anchors and `session` list scope | 1 |
| Keep | Capability declarations and download gate | Publish-time checks, blocked `data:`/`blob:` saves | Declared per version, `MessageChannel` bridge download gate | 1 |
| Keep | Per-artifact KV storage | Personal and shared namespaces, 20 MB cap | Same two namespaces over bridge, signed-in only, 5 MiB default cap | 2 |
| Keep | Comments and agent reply loop | Anchored threads, `@claude`, 60/hr cap | Artifact comments (P1); anchored threads + MCP subscriptions (P2) | 1, 2 |
| Keep | Scoped credentials and human confirmations | Host permission prompts | Scoped tokens, hidden tools, server-side `HL-2` confirmations | 1 (confirm/static), 2 (PKCE/elicitation) |
| Redesign | Direct editing and co-editing | 7 custom canvas editors on proprietary JSON ASTs | Open-format editors: Markdown WYSIWYG (`.md`), Markdown slides (`.md`, Marp-compatible `---` syntax), Excalidraw (`.excalidraw`), CSV grid | 1 (MD/CSV), 2 (Yjs collab, slides, boards) |
| Redesign | Agent iteration on pages | Whole-file replacement on every publish | Unified `create`, `update`, and `patch` (search-and-replace blocks) with `parent_version` | 1 |
| Redesign | Access roles | 4 non-hierarchical roles (viewer, contributor, commenter, editor) | 3 monotonic roles: `viewer` < `contributor` < `editor`, plus `owner` | 1 |
| Redesign | Human authentication | Anthropic account only (Rev 4: magic link only) | Pluggable: Magic link (POST-redeemed) + optional OIDC + zero-config local dev | 1 |
| Redesign | In-artifact AI calls | Claude-only, billed to viewer's Claude plan | Provider-agnostic OpenAI-compatible / BYOK proxy, opt-in | 3 |
| Cut | Custom Design, Motion, Data editors and MP4/Google Slides handoff | Proprietary canvas apps | Removed; HTML/SVG/Canvas covers prototypes and animations | Cut |
| Cut | Desktop app wrapper with OS "full access" | Native macOS/Windows wrapper with RCE tier | Removed; standard PWA manifest provides standalone windows safely | Cut |
| Cut | Org Design Systems CRUD, Compliance API, SCIM custom RBAC | Enterprise SaaS governance | Replaced by CSS-variable/theme files and JSONL audit export; SCIM deferred | Cut / P3 |
| Add | Multi-file web bundles | Single HTML file with base64 data URIs | Virtual file bundle (`index.html`, `app.js`, `data.json`) served on render origin | 1 |
| Add | Vendored local library bundle + import map | External CDN allowlist | Vendored Tailwind, React, Lucide, Recharts, Chart.js, D3, Mermaid, KaTeX, Highlight.js | 1 |
| Add | `curio_diff` and cross-agent handoff | Single-vendor session | `curio_diff(from, to)` + "Continue in any agent" copyable handoff snippet | 1 |
| Add | MCP Resources and inline UI metadata | CLI URL output only | `curio://{slug}` resources plus a trusted, static MCP App/UI preview for compatible GUI hosts and `curio://{slug}/handoff` | 1, 2, 3 |
| Add | Pre-share checks and review handoffs | "Copy error" only, after a failure | Version-specific desktop/mobile browser checks with agent-readable findings, slide-by-slide proposal review, exact comment/proposal handoffs, data-freshness status, declared source pins; sandboxed proposal previews with proposal-scoped startup findings, linked revisions, and exact reapplication of stale proposals | Rev. 6–7 |

## 3. Product definition

### 3.1 Problem statement

Teams now work across heterogeneous coding agents (Claude Code, pi, opencode, Codex, Cursor, web UIs). When an agent generates a dashboard, spec, diagram, or prototype, that output gets trapped in one user's terminal or chat history. There is no neutral, self-hosted place where Agent A can publish an artifact, a teammate can edit it in a browser, and Agent B can pick up the exact diff on the next turn under enforceable access control.

### 3.2 Goals

1. Any MCP-capable host (CLI, IDE, desktop, or web UI) can create, patch, diff, read, comment on, and share artifacts with zero host-specific plugins.
2. Open standards everywhere: every artifact is stored and editable in standard web or text formats (`.html`, `.md`, `.svg`, `.mmd`, `.excalidraw`, `.csv`, `.json`, `.tsx`), never a proprietary AST.
3. Humans edit Markdown docs, slide decks, tables, and boards directly in the browser and see agent updates arrive live without reloading.
4. Every artifact is private until shared. External sharing works via single-use magic links without requiring pre-existing accounts where the auth mode allows it; internal teams sign in with OIDC or an identity plugin, and SSO-only deployments and domains receive link-less invites instead (AUTH-7).
5. Versions are immutable and diffable; agents iterate via targeted patches instead of burning tokens on full-file rewrites.
6. The sandbox never holds credentials, never makes unapproved external network requests, and works out of the box with vendored libraries.
7. Agent credentials are scoped, labeled, and revocable; destructive or external actions require server-side human confirmation.
8. One OCI container runs locally with SQLite in under a minute or scales to a team deployment on Postgres.

### 3.3 Non-goals

- Cloning Figma, Miro, Excel, PowerPoint, or After Effects. Interactive HTML/Canvas pages and open-format editors (Markdown, Excalidraw, CSV) cover the engineering and team collaboration use cases without multi-year editor maintenance.
- Native desktop wrappers with OS-level file or command execution (`PA-1` to `PA-8` from revision 4). A standard PWA provides standalone windows without turning web artifacts into an RCE surface.
- Proprietary binary or JSON document schemas. If a human cannot open the exported source in a text editor or open-source tool, it does not belong in this format model.
- Multi-organization SaaS tenancy, HIPAA/CMEK compliance APIs, or an internal plugin marketplace. One deployment serves one team or organization.
- Model hosting. Optional Phase 3 in-artifact AI calls proxy to an operator-configured or viewer-supplied OpenAI-compatible endpoint.
- Presence analytics or attention tracking. The audit log records access and mutations, not time-in-view.

### 3.4 Personas

- Builder: uses Claude Code, pi, opencode, Codex, or an IDE/web MCP client to publish and iterate on artifacts and share them with teammates.
- Collaborator: opens an invite link in a browser, edits a Markdown doc or board directly, uses a stateful tracker, leaves comments, or exports to PDF/Markdown/CSV.
- Reviewer: reads a shared artifact, runs browser checks on the exact version before sharing it further, previews a proposal's exact base and staged output and checks the staged output before merging it, reviews proposals slide by slide, checks version diffs, leaves comments, and hands a specific comment or proposal back to their own agent from the Inbox.
- Operator: deploys the container, sets policy and auth mode (local, magic link, or OIDC), manages quotas and offboarding, and inspects the audit log.

### 3.5 Core flows

Flow A, live dashboard iteration. A developer asks Claude Code to visualize last week's deploy failures. The agent calls `curio_create` with `text/html` using the vendored Tailwind and Recharts import map. The tool returns a URL and the developer opens it. When the developer asks for a per-region filter, the agent calls `curio_patch` with a small search-and-replace block and `parent_version: 1`. Open viewers receive version 2 over SSE automatically.

Flow B, cross-agent and human handoff. A developer creates a design doc (`text/markdown`) in pi and shares it with a teammate by email. The teammate clicks the magic link, edits two sections directly in the Markdown WYSIWYG editor (creating version 2), and leaves a comment on the rollout plan. Later, the developer switches to Codex, clicks "Continue in any agent" or gives Codex the URL; Codex calls `curio_diff(from: 1, to: 2)` and `curio_get(include_comments: true)`, sees the exact human edits and comment, and patches version 3.

Flow C, multi-file prototype. An agent creates an interactive architecture explorer as a bundle (`index.html`, `app.js`, `graph.json`). When the underlying topology changes, the agent patches only `graph.json` instead of re-sending the entire UI.

Flow D, shared tracker (Phase 2). An agent publishes an HTML service-ownership tracker declaring `capabilities: ["storage"]` in `shared` mode. Teammates with `contributor` access add rows through the `MessageChannel` bridge. Anonymous visitors are blocked from storage and see a custom sign-in notice.

Flow E, check before sharing (Revision 6). A reviewer opens an HTML dashboard, clicks **Checks**, and the exact version on screen starts in a desktop and a mobile preview in their own browser. A script that throws while parsing is reported as an error with its category and position; the reviewer reads the symptom on screen, records the findings for v4, and shares only once a later version passes. The agent that authored the dashboard calls `curio_get(include_checks: true)` and sees the same sanitized record for v4, so it can propose a fix without being told where the error was. In the Inbox, a comment on slide 6 of a deck offers **Copy for agent**; the copied prompt names the comment, its slide, the version it was written on, and asks for a proposal against that base. When a deck pinned "Revenue Analysis v4" as a source and the analysis reaches v5, the deck's Inspect drawer shows **Source has changed** with a link to exactly that diff.

Flow F, check a proposal before merging it (Revision 7). Two agents each stage a search-and-replace proposal against v4 of an HTML dashboard. The reviewer selects the first in the Proposals drawer, switches between its exact base (v4) and its proposed output in the sandbox, runs the startup checks on the proposed output, and sees a script error at mobile width; the finding is recorded on that proposal only — v4 is unchanged and nothing is shared. The author stages a fix as a revision that names the failed proposal (`revises_proposal_id`), the reviewer confirms it starts cleanly, and merges it as v5, which supersedes the second proposal. The second agent (or the reviewer) reapplies that proposal's original hunks onto v5: each still matches exactly once, so a new proposal against v5 appears, linked to the untouched original, and waits for the same merge decision. Nothing in this flow publishes, alters a share, or claims the output looks right.

## 4. Requirements

Requirement groups: CM content model, LC lifecycle, ED direct editing and collaboration, VS versioning, RD rendering and sandbox, ST storage, RT runtime capabilities, AI agent interface (MCP), AC access control, AU_AUTH authentication, EM email, WEB web app, CO comments, EX exports, AD administration and audit, HL human confirmation.

### 4.1 Content model

- CM-1 An artifact record stores: opaque random URL-safe `slug`, `owner_id`, `type` (MIME type), `title`, optional `icon` (emoji or bundled glyph name), `description`, `current_version`, `capabilities` list, `storage_mode` (`shared` or `personal`, when applicable), `public` flag, `agent_share_lock` flag, `session_id`, `forked_from`, timestamps, and soft-delete state.
- CM-2 Supported open-standard types:
  - Phase 1: `text/html` (single file or multi-file bundle), `application/vnd.curio.react` (JSX/TSX transpiled server-side on publish to plain JS and rendered with vendored React + import map), `text/markdown` (GFM with Mermaid/KaTeX and direct WYSIWYG editing), `image/svg+xml`, `application/vnd.curio.mermaid`, `application/vnd.curio.code` (with `language`), `text/csv` (searchable/editable table), `application/json` (collapsible tree), `text/plain`.
  - Phase 2: `application/vnd.curio.slides` (Markdown slides using the Marp-compatible `---` separator syntax with speaker notes and present mode; rendered by the in-app Markdown viewer, no Marp or Reveal dependency), `application/vnd.excalidraw+json` (open-standard whiteboard/diagram format).
- CM-3 Multi-file bundles: `text/html` and `application/vnd.curio.react` artifacts may contain a single `content` string or a `files` map (`Record<string, string>`, e.g., `index.html`, `styles.css`, `app.js`, `data.json`) with a required entrypoint (`index.html` or `App.tsx`). Paths are validated against traversal (`..`, leading `/`, null bytes).
- CM-4 Size limits (configurable): version payload 10 MB (`MAX_CONTENT_BYTES`), rendered bundle 16 MiB (`MAX_RENDERED_BYTES`), asset upload 20 MB per file (`MAX_ASSET_BYTES`), max 50 files per bundle. Exceeding a limit returns an error naming the limit and observed size.
- CM-5 Source validation: text payloads must decode as valid UTF-8 (or BOM-marked UTF-16 LE) without U+FFFD replacement characters. Errors report line and column. File paths referencing network hosts are rejected unread.
- CM-6 Anchors: HTML, Markdown, and Slide artifacts expose named view/section anchors (`#overview`, `#slide-3`). Navigating to an unknown anchor falls back to the top of the artifact with a non-blocking notice.
- CM-7 Assets (Phase 2): uploaded images (`png`, `jpeg`, `webp`, `gif`, sanitized `svg`) are stored as content-addressed objects with sniffed MIME validation, image re-encoding to strip metadata/polyglots, byte quotas, and a scan state (`pending`, `clean`, `failed`). Artifacts with non-clean assets cannot be shared externally.
- CM-8 Storage and retention quotas: optional per-user byte quota, max versions per artifact (default 5 when `MAX_VERSIONS_PER_ARTIFACT` is unset/0; per-artifact `max_versions` override 1–20, absolute ceiling 20), and optional time-based retention (Phase 3). No automatic deletion occurs without an audit record and owner notification.

### 4.2 Lifecycle

- LC-1 Create: assigns ownership to the authenticated user (human session or agent token principal) and writes version 1.
- LC-2 Update and patch: `update` writes a new version with full content; `patch` applies targeted search-and-replace blocks (or per-file updates in a bundle) and writes a new version. Both accept `parent_version` for optimistic concurrency control.
- LC-3 Delete: owner only (or operator with reason). Soft delete with a grace window of `RETENTION_PURGE_GRACE_DAYS` (default 7, live-configurable); all links and grants stop working immediately. Operators can un-delete a soft-deleted artifact inside its grace window with `POST /api/v1/admin/artifacts/:slug/restore` (audited as `admin.artifact_restored`; `409` once the window has elapsed).
- LC-4 List scopes: `mine`, `shared`, `public` (if policy allows), `session` (matching calling client's session id), `folder` (Phase 2). Supports full-text search over title and text content, filter by `type`, sort by `updated_at`, and cursor pagination.
- LC-5 Read and diff: read metadata and content for any version (subject to grants), or request a unified diff between any two versions (`curio_diff`). A metadata-only read (`?include_content=false` on `GET /api/v1/artifacts/{slug}` and `include_content: false` on `curio_get`) returns the same version record through a narrower projection that never loads the content, bundle files or compiled JS: those fields are empty, and everything else, including access checks, historical versions, the ETag and pruning, is unchanged. The full read stays the default. Agents can instead request a bounded, version-aware projection (file, manifest, line window, bounded search, unchanged preflight or diff summary) without transferring the whole bundle; see AI-11.
- LC-6 Session association: MCP calls record the client name (`clientInfo.name`) and a stable session id so users can filter by "this session" in both MCP and the web gallery.
- LC-7 Fork and duplicate: any user with read access can fork an artifact (unless the owner disabled forking) into a new artifact they own with `forked_from` lineage recorded. Duplicate copies an owned artifact along with its assets.

### 4.3 Direct editing and real-time collaboration

- ED-1 Phase 1 direct editing (single-writer / optimistic lock):
  - `text/markdown` opens in a keyboard-friendly TipTap WYSIWYG/block editor (ProseMirror ecosystem, ready for Phase 2 Yjs co-editing) that serializes cleanly back to standard CommonMark/GFM Markdown. Saving writes a new immutable version attributed to the human.
  - `text/csv` opens in an editable grid that serializes back to standard RFC 4180 CSV.
  - Code, SVG, Mermaid, JSON, and HTML offer an optional raw source editor tab for editors, with live preview.
- ED-2 Phase 2 real-time co-editing (CRDT):
  - Markdown docs, Markdown slides, and Excalidraw boards gain WebSocket-backed Yjs rooms with live presence cursors, selection awareness, and autosave within 500 ms.
  - Every WebSocket connection checks `Origin`, authorizes against the artifact grant on connect, and re-checks authorization on inbound operation batches (max 60 s grant cache). Revoked users disconnect immediately; downgraded editors switch to read-only within 1 second.
  - Presence is visible only to authenticated grant holders, never to anonymous public-link visitors.
  - Participant cap: 50 concurrent users per room by default (`MAX_ROOM_PARTICIPANTS`); overflow connections join read-only.
- ED-3 Agent interoperability with live docs (Phase 2): when an agent calls `curio_patch` or `curio_update` on an active collaborative room, the server computes the text/element diff, applies it as an attributed Yjs transaction, broadcasts it live to open browsers, and records a snapshot at the agent turn boundary.
- ED-4 Selection-bound edit requests (Phase 2): a human highlights text, a slide, or an Excalidraw element and files a pending edit request. Pending requests are exposed via `curio_get(include_pending: true)` and MCP resource subscriptions so any connected agent can resolve them in one pass.

### 4.4 Versioning

- VS-1 Every publish, human save (Phase 1), or snapshot (Phase 2) creates an immutable version record at the same artifact URL (`/a/{slug}`), also addressable at `/a/{slug}/v/{n}`.
- VS-2 Each version records: `version` number, `author_id`, `author_client` (`web`, `claude-code`, `pi`, `opencode`, `codex`, or token label), `session_id`, `change_note`, `content_sha256`, `byte_size`, `capabilities`, and `created_at`.
- VS-3 Optimistic locking: `curio_update` and `curio_patch` accept `parent_version`. If stale, the server returns `409 Conflict` with the current version number and a diff from `parent_version` to current so the agent can merge cleanly without guessing.
- VS-4 History UI: lists versions with author, client, session, timestamp, change note, and size; supports unified and side-by-side diffs for all text/bundle types; supports additive restore (Phase 2, creating version `N+1` equal to version `K`).
- VS-5 Collaborative snapshots (Phase 2): active Yjs rooms automatically persist a materialized version snapshot every 5 minutes of active editing, on every agent turn boundary, and whenever a human creates a named version.
- VS-6 Declared source pins (Revision 6): an artifact declares that it was checked against an **exact version** of another artifact ("Based on Revenue Analysis v4"). Pins are explicit — declared by an editor — and independent of the inferred `curio://` backlink index: publishing a link never creates or updates a pin, and a pin never indexes a backlink. Automatic rewrites and a workspace-wide dependency graph are out of scope.
  - UI: the Inspect drawer's **Declared sources** section lists every pin the viewer may see as `Current · v{N}` or **Source has changed** (with the source's new version), plus **Compare v{pinned} → v{current}**, which opens `/a/{source}/history?from={pinned}&to={current}` — the exact comparison the pin names, which keeps resolving to that range after the source moves on again. A pinned version that has fallen out of the source's retention window is flagged on the pin. Editors can pin a source by bare slug, `curio://{slug}`, or `/a/{slug}`, optionally at an exact version (blank pins the source's current version), re-pin it (same pin, new version), or remove it.
  - API (REST only; there is no MCP tool): `GET /api/v1/artifacts/{slug}/dependencies` → `{ slug, dependencies[], can_edit, limit }`; `PUT` the same path with `{ source, version? }` declares or re-pins and returns the pin; `DELETE /api/v1/artifacts/{slug}/dependencies/{source}` removes it (`{ deleted: true, source_slug }`). Each pin carries `id`, `source { slug, title, type, current_version }`, `pinned_version`, `status` (`current` | `changed`), `pinned_version_retained`, `diff_url` (relative; `null` while current), `declared_by`, `created_at`, `updated_at`. Agent credentials need `curio:read` to list and `curio:write` to declare or remove, and an artifact-scoped token must hold **both** endpoints of an edge in its allowlist for every operation (`403 artifact_scope_violation` otherwise).
  - Permissions: declaring, re-pinning, and removing require `edit` on the dependent **and** `read_history` on the source, so the declarer can inspect the revision they name. A pin on the artifact itself is refused (`400 self_dependency`). A source version that never existed answers `404 not_found`; one outside the source's retention window answers `404 version_pruned` with `retention_limit`. Each artifact holds at most 50 pins (`MAX_DEPENDENCIES_PER_ARTIFACT`); the cap is checked in the same transaction as the insert, so two concurrent declarations at the cap cannot both land, and the refusal (`400 dependency_limit_reached`) names the limit but never a count, because some pins may be invisible to the caller. Re-pinning an existing source never counts as a new pin.
  - Visibility and pruning: listing requires `read` on the dependent and is never served to anonymous visitors. Each pin is shown only when the caller can read the source's history *right now*; a source that was revoked, soft-deleted, or lies outside an artifact-scoped token's allowlist is omitted entirely — no slug, title, or count is left behind (AC-8), while the owner still sees it and it still counts toward the cap. Removal resolves the source before any lookup, so a revoked, missing, and soft-deleted source all answer the same `403 access_denied`, and a `200`-vs-`404` probe can never confirm a hidden pin on a guessed slug. A pin survives a source's soft delete (hidden for everyone) until the retention sweep purges the source, which removes the rows on its side; purging the dependent removes its pins. Every mutation is audited (`artifact.dependency_declared`, `_repinned`, `_removed`) with slugs and version numbers only.

### 4.5 Rendering, sandbox, and capability bridge

- RD-1 Type renderers:
  - `text/html` and `application/vnd.curio.react`: sandboxed iframe on `RENDER_ORIGIN`. React JSX/TSX is transpiled server-side on publish so the browser executes plain JS only and syntax errors fail fast during the agent tool call.
  - `text/markdown`: sanitized GFM with syntax-highlighted code blocks, Mermaid diagrams, and KaTeX math.
  - `image/svg+xml`: server-sanitized SVG (strips `<script>`, event handlers, `foreignObject`, external `xlink:href`/`href`).
  - `application/vnd.curio.mermaid`, `code`, `csv`, `json`, `plain`: rendered in dedicated viewer components.
- RD-2 Origin isolation and sandbox:
  - Production default serves rendered HTML/React from a separate `RENDER_ORIGIN` domain inside `<iframe sandbox="allow-scripts">` (never `allow-same-origin`, never `allow-top-navigation`, never `allow-popups-to-escape-sandbox`).
  - Safe single-hostname fallback (for local dev or environments without a second domain): the app origin never serves executable `text/html` directly on a navigable route. Instead, a fixed sandbox host (no artifact content in its HTTP response) embeds the content via `<iframe sandbox="allow-scripts" srcdoc="...">` (opaque origin) and any direct navigation to a raw download route serves `Content-Disposition: attachment; filename="..."` with `X-Content-Type-Options: nosniff`. This prevents top-level same-origin XSS.
- RD-3 Strict CSP on `RENDER_ORIGIN`:
  - Default header: `Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-ancestors <BASE_URL>; base-uri 'none'; form-action 'none'`.
  - Paired with `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, and `Cross-Origin-Resource-Policy: cross-origin` (for `/vendor/*` and frame load).
- RD-4 Vendored local library bundle and import map (solves the empty-CDN problem):
  - The container bundles and serves pinned, SRI-verified versions of common artifact libraries under `RENDER_ORIGIN/vendor/`: Tailwind runtime, React 19, ReactDOM, Lucide icons, Recharts, Chart.js, D3, Mermaid, KaTeX, and Highlight.js.
  - The sandbox shell injects an `<script type="importmap">` mapping standard package names (`react`, `react-dom/client`, `lucide-react`, `recharts`, `d3`, `chart.js`) to `/vendor/...`, so LLM-generated pages work offline and air-gapped with zero third-party network egress.
  - Optional `CDN_ALLOWLIST` (empty by default) lets operators explicitly allow external hosts (Google Fonts, cdnjs, unpkg, jsDelivr) if desired. When a page attempts to load a blocked external CDN, the viewer shell detects the CSP violation and shows a hint naming the vendored alternative.
- RD-5 Placeholder image endpoint: `/vendor/placeholder/{W}/{H}` returns a neutral local SVG so prototypes stay self-contained.
- RD-6 `MessageChannel` capability bridge (fixes revision 4's opaque-origin bug):
  - Because `sandbox="allow-scripts"` without `allow-same-origin` gives the iframe an opaque `"null"` origin, checking `event.origin === RENDER_ORIGIN` will fail.
  - Instead, on iframe `load`, the parent viewer shell creates a `MessageChannel`, transfers `port2` to `iframe.contentWindow` via `postMessage({ type: "curio:init" }, "*", [port2])` after verifying `iframe.contentWindow`, and communicates exclusively over `port1`/`port2`.
  - A thin injected runtime (`window.curio`) inside the sandbox exposes privileged APIs only for declared capabilities (`window.curio.download(...)`, and in Phase 2/3 `window.curio.storage.*`, `window.curio.ai.complete(...)`).
  - The parent frame validates message schemas, checks the version's declared capabilities, checks viewer consent, and calls `BASE_URL` using the viewer's session. The sandbox never holds cookies, tokens, or API keys.
  - Artifact section links use `window.curio.fragment.subscribe(listener)` and `window.curio.fragment.set(fragment)` over the same port. The viewer reads and writes only the current artifact URL's `#artifact=` fragment, with schema validation and a focused-iframe user activation requirement for writes. This UI state cannot change the viewer's path, query, or origin and does not grant API access.
  - Exports reuse the same port: on `curio:capture-snapshot` the frame replies with `curio:snapshot-result`, a script-stripped copy of its rendered DOM with active stylesheets inlined and `<canvas>` contents rasterized to PNG. The parent validates the reply and size-caps it (`MAX_RENDERED_HTML_BYTES`, 16 MB) before handing it to the export worker, which never executes artifact scripts.
  - Host-mediated external links: the sandbox has no `allow-popups`, and a followed link would replace the artifact inside the frame, so the sandbox bootstrap intercepts a trusted primary click on an explicit `http:`/`https:` `<a href>` (with or without `target="_blank"`, including a nested target or an SVG link) that no artifact listener already cancelled, and sends it as `curio:open-link` over the same port. Untrusted clicks (`element.click()`, `dispatchEvent`), `download` links, fragments, relative paths, and other schemes keep the frame's own default handling. The parent re-validates the URL (http(s) only, no credentials, at most `MAX_BRIDGE_LINK_URL_LENGTH`), requires the focused frame plus an active user activation, and shows a host dialog naming the destination origin and full URL; only **Open in new tab** calls `window.open(url, "_blank", "noopener,noreferrer")`, so the destination learns no referrer and receives no handle on the viewer's tab. No capability or operator policy gates this, `sandbox="allow-scripts"` and the render CSP are unchanged, and proposal previews and browser checks drop `curio:open-link` without prompting.
- RD-7 Live viewer updates (Phase 1): an SSE stream per artifact (`/api/artifacts/{slug}/events`) pushes version updates so open viewers refresh automatically without losing scroll/anchor context where possible.
- RD-8 Error round-trip and cross-agent handoff:
  - Runtime/render errors captured from the iframe surface a "Copy error for your agent" button producing a concise prompt with artifact slug, URL, version, and stack trace.
  - Every artifact header includes a "Continue in any agent" button that copies a tool-agnostic handoff prompt (`Fetch artifact <slug> (<url>) at version <n> using curio_get / curio_diff and ...`).
- RD-9 Cache headers: authorized artifact responses carry `Cache-Control: private, max-age=0, must-revalidate`. The ETag includes the content hash, version number, and Focus mode default.
- Artifact view preference: owners and co-owners set `focus_mode_default` via `PUT /api/v1/artifacts/:slug/focus-mode-default` (agent REST credentials also need `curio:write`). It defaults to `false` and applies to all authorized viewers, including public-link visitors and viewers of retained versions. Changing it does not create a content version. Viewers may exit Focus mode until they reopen the artifact; this does not change access rules or the saved default.
- RD-10 Version-specific browser checks (Revision 6): a reviewer's own browser runs the exact version of an HTML or React artifact and records what happened while it started. No reviewer-side install, server-side browser, or new review workflow is involved — the checks live on the artifact viewer and their findings reach agents through `curio_get`.
  - Where it runs: on `text/html` and `application/vnd.curio.react` artifacts only (the two sandboxed types). Signed-in viewers with any role see a **Checks** button in the artifact header and **Browser checks…** in the actions menu (with the latest recorded status). Each click on Run checks or Run again fetches a fresh render document for the exact version on screen (`/a/{slug}` or `/a/{slug}/v/{n}`) and starts it twice: a **Desktop · 1280 × 800** preview and a **Mobile · 390 × 844** preview, each an opaque-origin `<iframe sandbox="allow-scripts">` on `RENDER_ORIGIN` (or `srcdoc` in single-hostname fallback) with its own `MessageChannel`. The authored frame receives only the bridge port at initialization. In single-host mode the app first sends the assembled document and port to the fixed transport frame, which mounts the document as sandboxed `srcdoc` and transfers the port on load.
  - What is observed: startup only. The parent listens for readiness (`curio:ready`), script errors and unhandled promise rejections (`curio:error`), CSP violations, resource load failures, a missing script or stylesheet dependency, one layout measure (content wider than the viewport), and one bounded diagnostics probe. Every capability call (`storage`, `ai.complete`, `connectors`, `downloads`) is denied and counted; fragment, selection, and snapshot messages are ignored. A viewer's saved capability consent is never consulted and nothing is shared or granted by a check.
  - Timing and outcomes: a frame that has not signalled readiness within 8 seconds is **inconclusive** (`timeout`) unless it already reported an error; once ready, errors and blocked requests are observed for 1.5 seconds and the optional layout measure waits up to 1.5 seconds. Each viewport ends `pass`, `error`, or `inconclusive`; the run is `error` if either viewport errored, `pass` when both passed, and otherwise `inconclusive`. Up to 12 symptoms are described per preview; the rest are only counted.
  - Bounded diagnostics (Revision 10): the layout probe also reports `visible_text_chars`, `visible_media`, `sampled_nodes`, `truncated`, `interactive_total`, `interactive_unnamed`, `images_total`, `images_without_alt` and `lang_missing`. Every field is a boolean or a non-negative integer; the DOM sample stops at 500 nodes, and no text, tag, selector, URL, accessible name or error message crosses the bridge. A sample with no visible text or media is re-measured once after a bounded delay so late paint is not called blank; if it is still blank and the sample was not truncated, it contributes the existing `other` error category. A failed script or stylesheet load is reported as a `dependency` symptom; overflow is `layout`; unnamed controls, missing alt text and a missing document language are advisory `accessibility` hints that never change an outcome. Up to 12 symptoms are kept per preview; the rest are counted.
  - What a record holds: only enums and bounded integers — `version`, `status`, the per-viewport `outcome`, and `error: { category, line, column }` with `category` one of `runtime`, `console`, `resource`, `layout`, `timeout`, `csp`, `other`, and positions integers in `0…1,000,000` or `null`. A diagnostic's counts, messages, sampled text, URL, selector, element tag, accessible name, or stack trace is never stored, returned, or audited (AC-8); those details are shown on screen to the reviewer only. The blank case persists only as `other`; accessibility hints persist no outcome change.
  - Who records: only a signed-in browser session with `editor` rights or above, and only a run that completed for the version still on screen (**Record findings for v{N}**). Switching versions discards an in-flight run and cancelling records nothing. Agents can never record a run: `POST /api/v1/artifacts/:slug/checks` is refused for every agent credential (`403`), and anonymous public-link visitors cannot read findings.
  - Reading: `GET /api/v1/artifacts/:slug/checks?version=N` (default: current version) returns `{ slug, enabled, applicable, version, status, runs[] }` with `Cache-Control: no-store`, where `status` is the latest run's status for that version or `null` when never checked. `curio_get(include_checks: true)` adds the same object as `checks` for the exact version returned, in both text and structured content; it needs only `curio:read` and is not fenced because it is already sanitized. `curio_diff`/`curio_patch` are unaffected.
  - Failure modes are actionable (AI-7): a version that never existed answers `404 not_found`; a version outside the rolling retention window answers `404 version_pruned` with `requested_version` and `current_version`, on submit, read, and `curio_get` alike; a non-checkable type answers `422 check_type_unsupported` naming `version`, `type`, and `supported_types`; a `pass` carrying an error or an `error` without a category is `400 invalid_request`.
  - Deployment setting: `ARTIFACT_CHECKS_ENABLED` (default `true`; Helm `config.artifactChecksEnabled`). With `false` the whole surface fails closed: `enabled: false`, reads return `status: null` and `runs: []`, submissions answer `422 checks_disabled`, the viewer shows *Disabled*, and the measurement below is paused. It is an environment variable read at startup (not an operator-runtime policy), so changing it restarts the process; no migration is involved.
  - Retention: at most 10 runs are kept per `(artifact, version)` (older re-runs are pruned on insert). When the rolling `max_versions` window or an explicit truncation prunes a version, its runs are deleted with it; a periodic sweep removes any orphaned rows on replicas that missed the hook. `legal_hold` protects versions and therefore their findings, as for any version.
  - Findings never gate anything: sharing, public links, `HL-2` approvals, and publishing proceed regardless of the recorded status.
  - Measurement (content-free, in-process Prometheus counters with no artifact labels, exposed as `curio_checks_*_total`): `failed_versions` counts distinct `(artifact, version)` pairs whose latest run is `error`; each is resolved exactly once, by whichever comes first — a newer passing version (`corrected_before_share`) or an effective share while the failure still stood (`uncorrected_at_share`), so the two always sum to the denominator. `corrected_after_share` is the subset of uncorrected-at-share failures that later received a newer passing version. An *effective share* is a grant written by `POST /share` (directly or through `HL-2` approval) or a public link enabled; repeated shares of the same artifact are not counted twice. Inconclusive runs never count. Interpretation: `corrected_before_share / failed_versions` is the correction-before-share rate — how often a failed check was followed by a passing version before the artifact left the owner's hands. It does not measure prevented shares, visual quality, or correctness on other browsers, and counters reset when the process restarts.

### 4.6 Per-artifact storage (Phase 2)

- ST-1 Artifacts may declare `capabilities: ["storage"]` with `storage_mode: "shared"` (one dataset for all grant holders) or `"personal"` (isolated per signed-in user id). The mode is displayed in the Share dialog and create response.
- ST-2 Key-value store keyed by `(artifact_id, namespace, owner_id?, key) -> JSON`: 256 KiB max value (`MAX_STORAGE_VALUE_BYTES`), 10,000 keys per namespace, 5 MiB default per namespace (`MAX_STORAGE_BYTES`).
- ST-3 Accessible through `window.curio.storage` (`get`, `set`, `delete`, `list(prefix)`, `clear` for owner) over the `MessageChannel` bridge (and opt-in MCP tools in ST-6). No cross-artifact access is possible from the sandbox because the bridge omits `artifact_id` from the sandbox API.
- ST-4 Authorization: in `shared` mode, `viewer` reads and `contributor`/`editor`/`owner` writes. In `personal` mode, any signed-in grant holder reads and writes their own namespace (keyed by `user_id`, surviving email alias changes). Anonymous public-link visitors receive no storage access and see a configurable sign-in notice.
- ST-5 Concurrency: last-write-wins per key with optional optimistic `if_updated_at` precondition. No multi-key transactions.
- ST-6 Agent storage access: `curio_storage_read` (scope `curio:read`) returns records wrapped in untrusted-content delimiters to mitigate prompt injection from user-entered tracker data. Opt-in `curio_storage_write` (scope `curio:storage_write`) supports `set` and `delete` with optional `if_updated_at` preconditions, enforces the same role rules as ST-4, and writes audit log entries.

### 4.7 Runtime capabilities

- RT-1 Declared capability set per version: `downloads` (Phase 1), `storage` (Phase 2), `ai.complete` and `connectors` (Phase 3). Undeclared capabilities are rejected by the parent bridge.
- RT-2 Publish-time verification: the server checks declared capabilities against deployment policy and refuses capabilities that are disabled or unconfigured (e.g., `ai.complete` when no model endpoint is set).
- RT-3 Downloads (`downloads`, Phase 1): the sandbox calls `window.curio.download(filename, data, mime)`. The parent sanitizes the filename, enforces `MAX_DOWNLOAD_BYTES` (25 MB default), and triggers the browser save. Unmediated `data:`/`blob:` download navigations are blocked by the sandbox.
- RT-4 Per-viewer consent: first use of `storage`, `ai.complete`, or `connectors` for a given artifact version prompts the viewer with Allow / Deny. Approval binds to `(browser, artifact, version)`; denial lasts for the current page load.
- RT-5 Adding a privileged capability (`storage`, `ai.complete`, `connectors`) to an already-shared artifact requires server-side owner confirmation (`HL-2`).
- RT-6 In-artifact AI calls (`ai.complete`, Phase 3, opt-in): proxies through `POST /api/v1/artifacts/{slug}/complete` to an operator-configured OpenAI-compatible endpoint or viewer BYOK key, with per-viewer daily token budgets (`USER_DAILY_TOKENS`), streaming over the bridge, tool use disabled, and zero prompt logging by default. Anonymous visitors never get `ai.complete`. The upstream SSE reader accepts LF, CRLF and CR delimiters across arbitrary network chunks, combines multiline data and stops at `[DONE]`. Events above 1,048,576 decoded data characters or an over-limit parser buffer interrupt the stream; partial usage is settled once.
  - Metering (Revision 8): the per-viewer daily budget covers **total tokens**: every input token (the system prompt, each message's role and content, the per-message framing and the reply priming) plus every output token. Before any upstream work, the server reserves the estimated input plus the permitted output in one atomic ledger update; the output allowance is clamped to the cap and to what the budget has left, and a request is refused with `429 budget_exceeded` (naming `limit`, `used` and `remaining`) when not even one output token would fit. When the stream ends the reservation is settled exactly once and **without a cap**: reported usage replaces it, so an over-estimate is refunded and an under-estimate, or an output beyond its allowance, is charged in full. A failure before any generation refunds the whole reservation and audits nothing; a cancelled or interrupted stream charges the input estimate plus the text delivered so far. Reported usage is validated (non-negative integers, total recomputed); without a usable usage block the call is settled from the local estimate.
  - Estimation limits: the OpenAI-compatible chat API offers no token count before a request, so the input is an estimate (about four characters per token plus fixed framing), not a provider tokenizer's count. Tokenizers differ per model and non-English or code-heavy text packs fewer characters per token, so one request can exceed the daily limit by the difference between its real and its estimated input; the output side is bounded by the `max_tokens` sent upstream. A deployment with a strict spending guarantee must measure its own provider: the `ai.complete` audit row holds the counts needed to compare `prompt_tokens` with `estimated_input_tokens`, alongside `reserved_tokens`, `completion_tokens`, `total_tokens`, `usage_discrepancy` (settled minus reserved, signed) and `usage_source` (`upstream` or `estimated`). Prompts, completions and keys are never logged or audited. The label-free `curio_ai_usage_*_total` counter family on `/metrics` counts streams whose settlement differed from the reservation and streams settled from an estimate (AD-4).
- RT-7 View-time MCP connectors (`connectors`, Phase 3, opt-in): page declares required MCP tool names, validated at publish against available connectors, executed server-side as the viewing user after per-action consent.
- RT-8 Scheduled connector data freshness (Revision 6): an artifact with a refresh schedule shows a **freshness bar** in the viewer so a dashboard still displaying Friday's numbers on Monday says so, even if it renders perfectly. The bar reports the cadence (`every 5m` or `on demand`), the last successful refresh with its absolute and relative time, the outcome of the latest attempt independently of that success (including the consecutive-failure count and the server's error text), the time the next scheduled run is expected, and an **Overdue by …** state. The schedule persists `last_success_at` separately from `last_run_at`, so a failed or paused attempt does not erase the previous success, even after a full reload. Existing schedules with no known success timestamp report it as unknown until the next successful run.
  - States and pills: `REFRESHED 2M AGO` (fresh), `REFRESH OVERDUE` (warning), `REFRESH FAILED` (danger; the schedule keeps retrying with backoff), `REFRESH PAUSED` (danger; circuit breaker tripped after 10 consecutive failures or a permanent error), `REFRESH OFF` (owner disabled the schedule), `NOT REFRESHED YET`, and `REFRESH STATUS UNKNOWN` (an unrecognized status). Only scheduled refreshes can be overdue: on-demand schedules never show an expected time or an overdue state, and while attempts fail the server backs off, so no next run is promised. A run counts as overdue only past the interval plus 10% jitter and the 5-second scheduler tick.
  - Controls: **Refresh now** is offered to editors and above, stays available while a schedule is paused (it is the half-open probe that re-enables it on success), and is disabled when the owner switched the schedule off.
  - Historical snapshots: a `bundle_file` refresh publishes a new version, so on an older snapshot the bar says the latest refresh lives in the latest version rather than implying the snapshot contains it; `storage_key` refreshes are read live and carry no such note.
  - Privacy: the bar is built from schedule metadata only; payload values never reach it, and anonymous public-link visitors never learn that a schedule exists. Agents do not configure schedules over MCP: reading `GET /api/v1/artifacts/{slug}/refresh` needs `curio:read` and changing it (`PUT`, `POST …/refresh/run`) needs `curio:write` on REST, while the agent skill tells the agent to ask the owner instead.

### 4.8 Agent interface (MCP)

- AI-1 Dual transport (Phase 2 parity):
  - Streamable HTTP MCP server at `POST/GET/DELETE /mcp` with Bearer token auth and OAuth 2.1 discovery.
  - Stdio connector (`npx curio-mcp`) for any host that prefers local stdio MCP servers. It is a transparent message-level proxy: it forwards the host's own `initialize`, capabilities, request ids and `clientInfo`, so attribution and unknown/future methods survive without a connector release.
  - Both transports pass one shared suite, `packages/curio-mcp/test/transport-parity.test.ts`: initialize and tool listing, create → patch → read, resource notifications, inline approval and denial, elicitation timeout → web confirmation fallback, a host outside `ELICITATION_CLIENT_ALLOWLIST`, cancellation, session loss → recovery, and concurrent creates. `packages/curio-mcp/test/phase2-release.test.ts` covers all four HTTP/stdio agent pairings on SQLite and Postgres.
  - Bidirectional messaging: incremental SSE parsing on the standalone `GET` stream and on streaming POST replies; replies and cancellations forwarded as they arrive; at most 16 concurrent server→client requests (overflow is answered with a JSON-RPC error instead of queueing); 16 ordinary client calls in flight plus 128 queued, with separate capacity for replies and cancellation; stdout queue bounded at 256 lines / 8 MiB of UTF-8, with producers waiting for drain; closing stdin flushes stdout and sends a bounded `DELETE /mcp`.
  - Recovery is deliberately fail-closed. A missing terminal JSON-RPC response is an uncertain outcome. Only a session `404` marked `X-Curio-Mcp-Session: not-found` before dispatch triggers one re-initialize, authorized-resubscription replay and retry. A request whose connection failed after sending (network error, closed stream, timeout) is never replayed because the mutation may already have been applied. The old session is not resurrected; subscriptions the server no longer authorizes are dropped. The connector holds no idempotency keys of its own.
  - Known limits: no `Last-Event-ID` resumability (a dropped stream may miss notifications, though subscriptions themselves survive); sessions are per replica, so a multi-replica deployment without sticky sessions may re-initialize; the server currently answers POSTs with JSON while the connector also accepts SSE replies.
- AI-2 Unified tool surface:
  - Phase 1 (12 tools): `curio_create`, `curio_update`, `curio_patch`, `curio_get`, `curio_diff`, `curio_list`, `curio_versions`, `curio_delete`, `curio_share`, `curio_revoke`, `curio_sharing`, `curio_whoami`.
  - Phase 2 (7 tools): `curio_comments_list`, `curio_comment_add`, `curio_restore`, `curio_fork`, `curio_storage_read`, `curio_storage_write`, `curio_export`.
  - Phase 4 (5 tools): `curio_propose` (stage a reviewable edit proposal; `curio:write`, `destructiveHint: false`; accepts `revises_proposal_id` to replace an earlier proposal with changed content, CO-7), `curio_proposals_list` (`curio:read`, `readOnlyHint: true`, fenced as `<untrusted_edit_proposals>`; paged by `limit`/`offset` with an exact `total` and `has_more`; every row carries `revises_proposal_id`, `link_kind`, `hunk_count`, and `reapply { eligible, reason }`), `curio_proposal_merge` / `curio_proposal_reject` (`curio:write`, `destructiveHint: true`), and `curio_proposal_reapply` (`curio:write`, `destructiveHint: false`; applies the original hunks of a stale or superseded proposal onto the current version as a new linked proposal, fenced as `<untrusted_proposal_reapplied>`, CO-7). Merge and reject apply the same checks as the REST routes: the caller needs `owner`, `co_owner`, or `review_proposal` rights, and while `agent_proposal_lock` is on an agent merge returns `403 access_denined`. With `agent_proposal_lock`, `curio_patch`/`curio_update` return `status: "proposal_created"` instead of committing a version.
  - `curio_set_governance` (`curio:share`): agent access to `public`, `agent_share_lock`, `forking_disabled`, and `max_versions`. `agent_proposal_lock` is browser-only and is deliberately absent from the agent input schema.
  - `curio_get(include_checks: true)` (Revision 6) attaches the server-sanitized browser-check record for the exact version returned (RD-10): `{ enabled, applicable, version, status, runs[] }` with per-viewport `outcome` and an error `category`/`line`/`column`, never a message or stack. It needs only `curio:read`, needs no fencing, and is the only way an agent learns about findings — agents cannot run checks, and no new tool or scope was added for them.
- AI-3 Scoped credentials:
  - Scopes: `curio:read`, `curio:write`, `curio:comment`, `curio:share`, `curio:delete`, `curio:storage_write`, `curio:export`, `admin`.
  - Default new credential scopes: `read`, `write`, `export`. `comment`, `share`, `delete`, `storage_write`, and `admin` are opt-in.
  - `tools/list` omits any tool whose required scope is absent from the calling credential. The server also enforces scopes on every `tools/call`.
  - Credential types: static tokens (Phase 1, hashed with SHA-256, prefixed for identification, optional expiry), CLI PKCE / device-flow tokens via `curio login` (Phase 2, 15-minute access tokens + rotating refresh tokens with reuse family revocation, paired with human CLI subcommands `curio list`, `curio get`, and `curio share`), and artifact-scoped sub-tokens (Phase 2).
- AI-4 MCP tool annotations:
  - `readOnlyHint: true` on `get`, `diff`, `list`, `versions`, `sharing`, `whoami`, `comments_list`, `storage_read`, `export`, `proposals_list`.
  - `destructiveHint: false` on `create`, `update`, `patch`, `comment_add`, `propose`, `proposal_reapply` (all additive: a proposal or reapplication stages a reviewable change and publishes nothing).
  - `destructiveHint: true` on `share`, `revoke`, `delete`, `restore`, `fork`, `storage_write`, `set_governance`, `proposal_merge`, `proposal_reject`.
  - `openWorldHint: false` on all tools.
- AI-5 MCP Resources and GUI host compatibility:
  - Exposes `curio://{slug}` and `curio://{slug}/v/{n}` as readable MCP resources (and `curio://{slug}/files/{path}` for bundles), plus the metadata-only `curio://{slug}/handoff` resource template (AI-14).
  - Tool responses include both the canonical browser URL (`url`) for CLI hosts and structured resource/preview metadata so GUI MCP hosts (desktop apps, IDEs, web chats) can render inline previews or open webviews.
  - Phase 2 supports MCP resource subscriptions (`notifications/resources/updated`) to push comment and edit-request notifications to subscribed hosts.
  - Discovery is paginated (Revision 8): `resources/list` returns the caller's own artifacts 50 per page with an opaque `nextCursor`, omitted on the last page. A client passes the `nextCursor` of the previous page as `cursor`; any other cursor is an error, never a silent restart at the first page. The `curio:read` scope and an artifact-scoped credential's allowlist are applied on every page, so a restricted credential never sees an out-of-scope entry.
  - `curio://{slug}/handoff` is a readable resource template (AI-14), never a `resources/list` row. `ui://curio/preview.html` is the fixed MCP Apps document (AI-13); it is referenced only after a host negotiates the `io.modelcontextprotocol/ui` extension and is not a discovery entry.
  - Uniform denial (Revision 8): a missing artifact and an artifact the caller may not read are indistinguishable across `resources/read`, `resources/subscribe`, every tool, proposals and exports: access is resolved once and the same no-access error is returned for both, without a title or an existence hint (AC-8). After a grant or credential is revoked no further updates reach the revoked subscriber, and a later `resources/subscribe` (after a re-grant, or from a fresh credential) registers a new subscription normally.
- AI-6 Server instructions and `SKILL.md`:
  - The MCP `initialize` instructions embed creation criteria (substantial, self-contained, iterative/reusable), available vendored libraries, size limits, and guidance to prefer `curio_patch` over `curio_update` for incremental edits.
  - The `curio-mcp` package ships a portable `SKILL.md` usable in Claude Code, pi, opencode, and Codex.
- AI-7 Actionable errors: every error names the exact cause (missing scope, stale `parent_version` with diff, patch hunk mismatch with surrounding lines, size cap exceeded, blocked capability).
- AI-8 OpenAPI parity: the MCP server sits directly on top of the documented REST API (`/api/v1/*`) so scripts, CI pipelines, and custom UIs share the same contract and credentials.
- AI-9 Elicitation (Phase 2): when a connected MCP client supports elicitation, `HL-2` confirmations are requested inline in the host before falling back to email/web confirmation. The audit row (`confirmation.elicited_approved` / `_denied`) records the host's `clientInfo.name`, session id, and response time so an auto-accepting host is detectable; `ELICITATION_CLIENT_ALLOWLIST` restricts inline approval to named hosts (others queue for the web/email path).
- AI-10 Optional mutation retries (Phase 2): REST accepts an `Idempotency-Key` header and MCP accepts `idempotency_key`, both validated by one schema: 1–255 characters after trimming, not empty and without control characters. A key is bound to the authenticated principal, operation, normalized target and a stable hash of the normalized input for **24 hours**. Fork and proposal creation hash the normalized action fields, excluding the transport-specific artifact selector. The claim and the mutation commit in one repository transaction; audit rows, broker events, mentions, notifications and invite mail run only for a fresh execution. A retry replays the committed, content-free reference only after re-checking the caller's current source/result access and scope, so revoked access cannot recover a prior response. Failures are `400 invalid_idempotency_key` (malformed or oversized, before any write), `409 idempotency_mismatch` (same key, different input), `409 idempotency_conflict` (an unfinished concurrent claim) and `500 idempotency_corrupt` (unreadable reference, never re-executed). Supported mutations: create, fork, comment creation, proposal create/reapply/merge/reject, share, revoke, public-link toggle, single and bulk export, and `curio_set_governance` only when `public` is the sole setting (keyed mixed or non-public updates are rejected before any write). `curio_update`, `curio_patch`, `curio_restore`, `curio_delete` and `curio_storage_write` do not accept a key and keep their existing optimistic locks, confirmations or preconditions. Omitted keys preserve the pre-idempotency additive behavior.
- AI-11 Bounded, version-aware reads (Phase 2): `curio_get` accepts `manifest: true` (per-file path, size, line count and SHA-256; 200 entries), one validated bundle `file`, `line_start`/`line_end`, a case-sensitive literal `search`, a `cursor` continuation, and `if_sha256` for an unchanged-payload answer. `curio_diff` accepts `summary: true` for per-file counts without hunk text and `file` to scope the diff; `curio_patch` accepts `if_sha256` beside the authoritative `parent_version`. One response is capped at 64 KiB of source, 2,000 lines, 50 matching lines (each clipped to 320 UTF-8 bytes) and a 256-character query; pages never split a UTF-8 code point or surrogate pair. The serialized successful bounded page, including both representations, is capped at 256 KiB. Versioned cursors (at most 1,024 characters) retain the version, file, requested ending line, line and character offset or manifest position. Repeat the query for search pages. Pass the returned cursor unchanged so later calls may omit `version` and still read those exact bytes; a different explicit version returns `409 read_cursor_conflict`, an unparseable cursor `400 invalid_cursor`, and a pruned version `404`. Source, manifest and search text are fenced as `<untrusted_artifact_source>` (with a nonce only when the content contains the fence marker), `<untrusted_artifact_manifest>` and `<untrusted_artifact_search>`, and structured content carries `untrusted: true` / `untrusted_kinds`. Bounded and conditional reads are source-only: adding `include_comments`, `include_pending` or `include_checks` returns `400 invalid_request` naming the incompatible field. Legacy full reads remain parseable JSON and are now marked `untrusted` for source and declared connector refs. See [performance-baselines.md](performance-baselines.md#bounded-reads-and-context-cost-phase-2).
- AI-12 Connector credential reuse and diagnostics (Phase 2): explicit credentials (`CURIO_TOKEN`/`--token` with an explicit URL) win over a saved OAuth profile. Otherwise the connector uses the profile saved by `curio-mcp login` only when its normalized origin and path match the requested `CURIO_URL`; a mismatch fails with login guidance instead of sending a token to another server. Access tokens last 15 minutes and refresh when at most 60 seconds remain; refresh rotation uses a private lock directory with an owner-specific marker and a 15 s deadline covering lock acquisition, discovery and exchange. Abandoned markers can be reclaimed after 30 s if the owner is gone. Credentials are re-read under the lock, and a `401` triggers one refresh-and-retry. The connector preserves the configured path prefix and refuses redirects outside that prefix or origin. `curio-mcp doctor [--url <url>] [--json]` is read-only: it probes `GET /api/v1/me`, MCP `initialize` and `tools/list` with a 5 s per-probe deadline, never creates, updates, shares or mutates an artifact, writes diagnostics to the command output (never the protocol stream), redacts bearer tokens, API tokens, JWTs and token-like fields, exits `1` on any `error` check and `0` when only `warn` checks remain.
- AI-13 Trusted MCP Apps static preview (Phase 3): a client that advertises the `io.modelcontextprotocol/ui` extension with the `text/html;profile=mcp-app` content type may request the fixed `ui://curio/preview.html` resource. The document is byte-identical for every caller on a deployment (only the configured base URL is interpolated), loads no remote script, style, image, font or frame, carries `default-src 'none'`, `connect-src 'none'`, `frame-src 'none'` and `object-src 'none'`, and executes no artifact code. `curio_get` advertises `_meta.ui.resourceUri` with visibility `model` and `app` and, on a successful read, attaches `_meta["curio/preview"]` schema 1: `slug`, a bounded inert title, `type`, the exact `version`, `content_sha256`, the canonical `/a/{slug}/v/{n}` URL, and either a bounded excerpt or `available: false`. Only `text/plain`, Markdown, CSV, JSON, `application/vnd.curio.code`, Mermaid, slides, Excalidraw and board sources are excerpted, at most 4,000 code points and 80 lines; control and bidi characters are neutralized or removed and every value is rendered with `textContent`. HTML, React, SVG and multi-file bundles never expose source to the app — they link to the exact isolated version instead. `_meta` is added only after negotiation: the tool roster, `content`, `structuredContent` and errors stay byte-for-byte identical for text-only hosts. The app accepts messages only from its direct parent with a matching resource URI and integer version, requires a genuine user activation for `ui/open-link`, accepts only the configured origin and the exact `/a/{slug}/v/{n}` path (no credentials, query or fragment), and shows the exact URL when the host cannot open links. Reading the fixed document requires `curio:read` but no artifact scope because it contains no artifact data; denied, missing, pruned or revoked reads carry no preview. A host that negotiates any other Apps protocol version fails closed. This is a static preview, not interactive artifact execution: user-authored code remains in the separately isolated renderer, and any future interactive execution in a trusted host requires a fresh security review.
- AI-14 Cross-agent handoff resource (Phase 3): `curio://{slug}/handoff` is a `text/plain` resource template listed in `resources/templates/list`, never as a `resources/list` row. It returns a bounded metadata projection of the current version — never source, compiled JS or a staged proposal payload — with header facts (`slug`, `type`, exact `version`, `content_sha256`, `byte_size`, effective `role`, `work_visible`, `can_review`, `can_propose`, `proposal_lock`, and the latest change time plus whether an authored note is present) and these sections: the bundle manifest (first 40 files with path, bytes and SHA-256; otherwise `single content`), the exact published checks for that version (`enabled`, `applicable`, `version`, `status`, `checked_at`, and desktop/mobile outcomes; never a run from another version), readable source pins (up to 10 with pinned and current version, status, retention and exact diff URL), open edit tasks (up to 10: id, created_at, anchor kind) and open proposals (up to 10: id, base version, stale flag, byte size, created_at). Reading requires `curio:read`, the credential's artifact allowlist and the caller's live effective role; anonymous public-link visitors are denied. Edit work, proposal metadata and review flags are visible only to an inbox-accessible `contributor` or above, and `can_review`/`can_propose` additionally require credential write scope; a `viewer` receives `work_visible: false` and no hidden counts. Authored strings (title, change note, file paths, instructions, excerpts, proposal titles/summaries and source titles) travel as escaped JSON inside `<untrusted_artifact_handoff>`, and manifest paths inside `<untrusted_artifact_manifest>`; observed facts stay outside the fences. The whole text is capped at 24 KiB; overflow drops proposals, edit tasks, dependencies, then manifest entries and reports each through `truncated` plus targeted read hints. Reads are mutation-free and write no audit row because they contain no artifact body (AC-8).

### 4.9 Sharing and access control

- AC-1 Private by default. Only the owner has access until grants are added or a policy-permitted public link is enabled.
- AC-2 Monotonic roles (`viewer` < `contributor` < `editor` < `co_owner` == `owner`), replacing revision 4's non-hierarchical 4-role split:

| Capability | viewer | contributor | editor | co_owner / owner |
|---|---|---|---|---|
| Read artifact, history, diffs, comments | yes | yes | yes | yes |
| Read shared storage | yes | yes | yes | yes |
| Write personal storage (own namespace) | yes | yes | yes | yes |
| Comment, download, export, write shared storage | | yes | yes | yes |
| Edit artifact / publish new versions | | | yes† | yes |
| Invite or change grants (up to `editor`; `co_owner` requires owner/co-owner) | | | yes* | yes |
| Delete, public link, capability changes, share/proposal lock, max versions | | | | yes |

  †Editors (human and agent) edit directly by default unless the artifact has `agent_proposal_lock` enabled, in which case edits are staged as proposals for owner/co-owner review.

  *When `POLICY_EDITORS_CAN_INVITE=true` (default). Owner is emailed whenever an editor changes grants.

- AC-3 Email invitations: target an email address with a role. Pending invites expire in 30 days (configurable) and cap at 50 grants per artifact by default. Inviters are never told whether an account exists. Accepting activates the grant and provisions the account if new.
- AC-4 Public links: disabled by default (`POLICY_PUBLIC_LINKS=false`). When enabled by policy and toggled on by the owner, anonymous visitors see the current version only, receive an "unverified user-generated content" banner, cannot view or post comments, cannot access storage or AI calls, and are rate-limited per IP and per artifact.
- AC-5 Grant propagation to agents: an invitee's agents use the invitee's own credentials. Effective permissions are the intersection of the user's artifact role and the credential's scopes.
- AC-6 Immediate revocation: revoking a grant or downgrading a role takes effect on the next HTTP/MCP request and within 1 second on open WebSocket rooms. Revoking an API token (from Settings, "revoke all", a replayed OAuth refresh token, or SCIM/operator deactivation) ends every stream and MCP session that token authenticated, on every replica: SSE event streams, agent-inbox streams, the MCP session and its resource subscriptions. Browser-session streams, other tokens of the same user and plugin or anonymous streams are untouched; revoking a session is the mirror image and never closes a token-backed stream.
- AC-7 Folders (Phase 2) and Groups (Phase 3): folders act as optional ACL containers where effective role is `max(direct_grant, folder_grant)`. Local and SCIM groups attach to grants as a `principal_kind: "group"` target.
- AC-8 No enumeration: signed-out requests redirect to sign-in; unauthorized signed-in requests return a uniform 403/no-access screen that does not leak artifact titles or existence.

### 4.10 Authentication (pluggable)

- AUTH-1 Three supported human authentication modes, sharing one internal `users` table keyed by stable `user_id`:
  1. Magic links (default; available for email invites only in `magic_link`, `hybrid`, and `local` modes, see AUTH-7): 32-byte CSPRNG token stored as SHA-256 hash, 15-minute TTL, single use, newest link invalidates prior unexpired links for the same `(email, purpose, artifact)`.
  2. OIDC / SSO (optional in Phase 1 via standard OIDC discovery: Google, GitHub, Okta, Authentik, Tailscale): maps verified email claim to `users` so internal teams sign in without waiting for email.
  3. Local dev mode (`AUTH_MODE=local`): zero-SMTP setup for single-user or localhost evaluation; spools sign-in and invite messages to an owner-only local mail sink instead of printing them (or auto-signs in as a configured local dev email on loopback only, refused if bound to a non-loopback interface without explicit override).
- AUTH-2 Scanner-safe magic link redemption (fixes revision 4 `ML-4`):
  - `GET /auth/verify?token=...` **never** mutates state or consumes the token. It renders a minimal HTML confirmation page with a `<form method="POST" action="/auth/verify">` (auto-submitted by JS with a "Continue to sign in" fallback button).
  - `POST /auth/verify` atomically marks the token used, provisions the account if new, activates any pending invite grant, rotates the session id, and redirects to the target artifact. This prevents Microsoft Safe Links, Proofpoint, and Gmail prefetchers from burning single-use links and satisfies CSRF rules.
- AUTH-3 Sessions: server-side records behind an opaque `HttpOnly`, `Secure`, `SameSite=Lax` cookie (30-day default TTL). Each row records the sign-in path that created it (`auth_method`: `magic_link`, `oidc`, or `local`; cookie-less plugin identities report `plugin`), returned by `GET /api/v1/sessions` and shown in Settings so a user or operator can spot a session that bypassed SSO. Users can list and revoke active sessions; revoking one (from Settings, the `POLICY_SSO_DOMAINS` sweep, or deactivation) immediately closes every SSE, Yjs collab (`4003 access_revoked`), and agent-inbox stream that session opened, across replicas via the broker bus, while token-, plugin-, and anonymous streams and the user's other sessions are untouched. New sessions (including CLI logins) send a security alert email when SMTP is configured.
- AUTH-4 Rate limits: magic-link generation is capped per IP (10/hr), per target email (5/hr), and per artifact (20/day). Limit trips are audited.
- AUTH-5 Address aliases: users can verify additional email addresses via magic link; grants match any verified alias, and personal storage stays attached to `user_id`.
- AUTH-6 External identity & gateway auth plugins (Phase 3): pluggable `CurioIdentityPlugin` interface (`AUTH_MODE=plugin` or hybrid) allowing Curio to delegate authentication to an upstream identity-aware proxy, tailnet, or AI gateway (such as Tailscale `WhoIs` / `tailscale serve`, Tailscale Aperture, Cloudflare Access, Pomerium, or custom ESM plugins) while retaining Curio's RBAC, grants, audit log, and `HL-2` safety model:
  - Built-in `tailscale` adapter: resolves identity directly via `tailscaled` LocalAPI `WhoIs` (zero header trust) or via `tailscale serve` headers strictly on loopback/Unix socket, mapping Tailscale `LoginName` (email) and `UserProfile.ID` to `users` + `external_identities`.
  - Built-in `gateway-assertion` adapter: verifies signed JWT assertions (JWKS/HMAC) or Tailscale-peer-verified gateway headers (e.g. `TRUSTED_GATEWAY_TAGS=tag:aperture-gateway`) when an AI gateway/WebUI proxies `/mcp` or web requests on behalf of a user.
  - Dual MCP auth: `Authorization: Bearer curio_...` always takes precedence with its explicit scopes; when absent on `/mcp`, plugin-authenticated requests are **forced to `via: "agent"`** with a configurable scope ceiling (`GATEWAY_MCP_DEFAULT_SCOPES`, overridable by Tailscale `CapMap` or JWT `scp` claim).
  - Zero-SMTP sharing: pending email grants auto-activate on the grantee's first authenticated plugin request without requiring a magic-link email.
  - Passwordless `HL-2` anti-self-approval: under cookie-less plugin auth, `POST /api/v1/confirmations/:id/approve` requires `Sec-Fetch-Site: same-origin` plus the human-readable confirmation `code` (preventing a local agent on the same tailnet node from silently approving its own pending action).
  - `RENDER_ORIGIN` remains completely uncoupled from gateway auth and continues using short-lived HMAC render tokens.
- AUTH-7 Invite delivery follows the auth mode, so an SSO-only deployment never hands out an email-only way in:
  - Two deliveries: `magic_link` (single-use sign-in token emailed) and `sso` (link-less notice carrying the artifact URL; the pending grant activates on the recipient's first OIDC or plugin sign-in).
  - Ceiling by mode: `magic_link`/`local` offer `magic_link` only; `oidc`/`plugin` offer `sso` only; `hybrid` and `AUTH_PLUGIN_HYBRID=true` offer both. In SSO-only modes `issueMagicLink` refuses `signin`/`invite` purposes and `POST /auth/verify` refuses such tokens with `sso_required` without consuming them. Alias verification links stay available.
  - `POLICY_SSO_DOMAINS` (operator-settable) pins domains to `sso`: they are the default in hybrid modes, can never receive a magic link (`400 sso_required` on share, uniform no-op on `POST /auth/magic-link`, refused at `POST /auth/verify` even for earlier tokens), and fail `400 sso_unavailable` before any grant write if the deployment has no SSO sign-in.
  - Adding a domain to `POLICY_SSO_DOMAINS` reconciles existing state (AD-2): every live session with `auth_method = magic_link` whose user's primary email is in an added domain is revoked (counted as `ssoSessionsRevoked`, audited `policy.sso_sessions_revoked` per user, live streams closed), and every verified `user_aliases` row in an added domain is deleted (counted as `ssoAliasesRemoved`, audited `policy.sso_alias_removed`, streams on artifacts the alias unlocked closed) so a non-SSO primary identity cannot keep reaching grants addressed to the domain. Sessions with other methods, other domains, or a NULL (pre-column) method are left alone.
  - `delivery` is an optional field on `POST /api/v1/artifacts/:slug/share` and `curio_share`; every result reports the delivery used. A human may deviate from the default only under `POLICY_INVITE_DELIVERY_OVERRIDE=true`; an agent never may (`403 invite_delivery_override_denied`, raised before any `HL-2` row is queued). The `sharing` view exposes `invite_delivery` (`options`, `sso_domains`, `override_allowed`) so the Share dialog offers a choice only when one exists.
  - Identity continuity: every sign-in path resolves the normalized email against `users` and verified `user_aliases` first, so a magic-link user who later signs in through SSO keeps the same `user_id`.

### 4.11 Email

- EM-1 Transactional email via SMTP (`SMTP_HOST`, `PORT`, `USER`, `PASSWORD`, `TLS`, `FROM`, `FROM_NAME`). Optional when running in `AUTH_MODE=local` or OIDC-only internal mode without external invites. Where SMTP is not configured (local and evaluation setups only), messages are not printed: each is spooled as a `0600` JSON file in a `0700` directory, `EMAIL_SINK_DIR` (by default `mail/` beside `ASSETS_DIR`), and the structured log records only the delivery id, the kind and the status. While local delivery is active, startup and hourly cleanup remove completed sink records at least `EMAIL_SINK_RETENTION_HOURS` old. Production magic-link and hybrid modes still refuse to start without SMTP.
- EM-2 Message types: sign-in magic link, artifact invitation (stating inviter, title, type, role, expiry, and report link; the `sso` variant carries the artifact URL and no token), sharing-change alert to owner, token created/revoked receipt, pending confirmation link (`HL-2`), and opt-in comment notifications.
- EM-3 Emails never contain artifact content, raw API tokens, or tracking pixels. Dev compose includes Mailpit for local testing.

### 4.12 Web application

- WEB-1 Gallery: tabs for Owned, Shared with me, Public (if enabled), and This Session; search over title and text; filter by type; sort by updated. Folders, starring, and tags arrive in Phase 2.
- WEB-2 Artifact viewer: renders the artifact, version selector, live-update indicator, "Copy error for your agent" (on runtime error), "Continue in any agent" handoff button, raw/bundle download, Share dialog, History/Diff link, and Comment rail. On HTML and React artifacts the viewer also offers **Checks** (header button and **Browser checks…** in the actions menu, showing the latest recorded status), which opens the browser-checks panel for the exact version on screen (RD-10); on connector-backed dashboards it shows the data-freshness bar (RT-8); and its Inspect drawer lists the artifact's declared source pins (VS-6).
- WEB-3 Direct editors: Markdown WYSIWYG editor and CSV grid in Phase 1; Markdown slide editor (Marp-compatible syntax) + present mode and Excalidraw canvas in Phase 2. Read-only viewers see the same layout in read-only mode.
- WEB-4 Share dialog: invite by email with role (`viewer`, `contributor`, `editor`, `co_owner`), list/revoke grants, toggle public link (when policy allows), toggle agent share lock and require-proposals lock, and display declared capabilities + storage mode warnings.
- WEB-5 New artifact UI: humans can create a Markdown doc, CSV table, or paste/upload HTML/SVG/Mermaid directly without an agent.
- WEB-6 Settings: manage API tokens (create with label, scopes, optional expiry; value shown once; view last-used; revoke), active sessions, verified email aliases, notification preferences, and capability approvals.
- WEB-7 Operator panel: runtime policy toggles, user offboarding / ownership transfer, artifact takedown and restore, storage usage, and searchable audit log with chain verification and JSONL export.
- WEB-8 Accessibility and PWA: WCAG 2.1 AA for the shell, gallery, dialogs, and editors (keyboard region cycling via `F6` / `Shift+F6`, focus restoration, screen-reader labels). Ships a standard Web App Manifest so users can install the web app or an artifact shortcut as a standalone PWA window on macOS, Windows, Linux, or mobile without native binaries.
- WEB-10 Lightweight viewer bootstrap (Phase 3): `GET /api/v1/artifacts/{slug}/viewer-descriptor?version=N` returns `{ artifact, render_doc, file_manifest }` with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. For `text/html` and `application/vnd.curio.react` the `artifact` half is the metadata-only view and `render_doc` is the exact requested version's assembled sandbox document; the authored source and compiled JS are not in the metadata half, and comments, history, grants and refresh state are deliberately absent. Source-driven viewers (Markdown, slides, boards, code, CSV, JSON, diagrams, SVG) receive their exact-version source because that source is what they render, and keep their existing viewer. `file_manifest` lists the exact version's bundle paths so downloads and pending-edit targets keep their identity without transferring file bodies. The render document is bound to the version the metadata read resolved: if a publish lands between the two reads, the descriptor re-reads the metadata once and otherwise refuses with `409 viewer_descriptor_race` rather than pairing old metadata with a newer body. A malformed `version` is `400 invalid_request`; anonymous public-link reads are rate-limited before descriptor work. The browser fetches comments, history and grants independently, and fetches executable source only for raw/source actions; this is the path measured in [performance-baselines.md](performance-baselines.md#phase-3-re-measurement-initial-gallery-js-and-viewer-traces).
- WEB-9 Inbox (`/inbox`): the single review queue and a signed-in navigation item (desktop rail, mobile drawer, and command palette) that opens the personal review inbox (CO-5) with accessible loading, retry, empty, and load-more states. Every visit reloads the inbox from live state, each row shows why it is there with a link to its exact destination, and only mentions offer a dismissal (the row leaves once the server accepted it). The Inbox link carries the live pending-confirmation count (unresolved `HL-2` requests only, refreshed on navigation, window focus, and a 30-second poll) with an accessible explanation of what it counts, and the Share dialog's `pending_confirmation` notices point here. The former `/confirmations` list is retired: that URL redirects to `/inbox` with history replacement so existing bookmarks keep working, while `/confirm/:id` bookmarks and the decision itself (code, approve/deny) are unchanged — no server route, authorization rule, or `HL-2` semantics moved. Mention and proposal rows carry **Copy for agent** (CO-6); confirmation rows do not, because a confirmation has no comment or proposal to hand over.

### 4.13 Comments and agent review loop

- CO-1 Phase 1: artifact-level comment threads (multi-level nested replies, inline author edit, author/owner delete with cascade, resolve, filter resolved, searchable emoji reactions). Contributors and above may comment; viewers read only.
- CO-2 Phase 2: anchored comments bound to Markdown headings/text ranges, sandboxed HTML/React text selections (via `MessageChannel`), code line numbers, CSV cells, slide numbers, or Excalidraw element ids.
- CO-3 Anonymous public-link visitors never see or post comments, and enabling a public link disables comments on that artifact while public.
- CO-4 Agent review loop (Phase 2): agents read comments (`curio_comments_list`) and reply (`curio_comment_add`), attributed as `agent via <user>`. Threads activated via "Send to agent" or `@agent` emit MCP resource update notifications (`notifications/resources/updated`) and enforce a hard server-side cap of 60 agent replies per artifact per agent handle per hour (`AGENT_COMMENT_HOURLY_CAP`) to prevent runaway loops.
- CO-5 Personal review inbox: `GET /api/v1/inbox` (signed-in browser sessions only; API tokens receive `403`) merges, newest first with an opaque keyset cursor (`limit` 1-100, `cursor`), the open `@mentions` addressed to the viewer (primary email, verified alias, or current group) on artifacts they can still read, the open proposals the viewer may merge or reject (their own agents' submissions included, their own browser submissions excluded), and the viewer's own live (unresolved, unexpired) confirmations. Ordinary edits never appear and nothing is imported from the general activity feed. Each row carries a one-sentence `reason`, the recognizable target, its time, and the exact `url` (`?comment=<id>`, `?proposals=1&proposal=<id>`, or `/confirm/<id>`) — never a comment body, diff, or payload. Eligibility is derived from current permissions on every read: an item leaves when its thread resolves (any ancestor), access is lost, the artifact gains a public link or is deleted, the proposal is resolved, or the confirmation expires or is decided. The only persisted inbox state is a viewer's own dismissal of a mention (`DELETE /api/v1/inbox/mentions/:id`: personal, idempotent, audited as `inbox.mention_dismissed`, `404` for a mention the caller does not receive). Review and confirmation authorization is unchanged; the decision itself stays on `/confirm/:id`.
- CO-6 Exact review handoffs and slide-by-slide proposal review (Revision 6): the Inbox's links are the entry point to two review surfaces, both of which extend existing proposals and comments rather than adding a workflow.
  - **Copy for agent** on an Inbox row (mention or proposal), on every comments-rail thread, and on the proposal selected in the Proposals drawer copies a handoff for that one exact item. The click never reuses what is on screen: it fetches the item afresh through the permission-checked reads the artifact page uses for `?comment=` and `?proposal=` links (`GET /api/v1/artifacts/{slug}/comments/{id}/thread`, `GET /api/v1/artifacts/{slug}/proposals/{id}/diff`). An item that is missing, belongs to another artifact, or is no longer readable (revoked, or the artifact now has a public link, CO-3) copies nothing and says so; a clipboard refusal is reported; a copy superseded by a newer click never touches the clipboard.
  - Comment handoff contents: the comment id, the canonical absolute link, the slug, the immutable version the comment was posted on, a human-readable anchor built from structural fields only (`slide 6`, `cell R2C3`, `lines 12–18`; a Markdown quote, heading, card title, or element id stays inside the fence), the whole thread as `<untrusted_comments>` JSON (author, `via`, `posted_on_version`, anchor, resolution, body), and the steps: `curio_get(version)`, `curio_diff(from_version)` if the artifact advanced, reply with `curio_comment_add(parent_id)`, and — if the artifact should change — return a proposal with `curio_propose(base_version, patches)` whose search blocks match exactly once.
  - Proposal handoff contents: the proposal id, link, slug, `base_version` (flagged stale when the artifact advanced), status, title, summary, author, size, and unified diff as `<untrusted_edit_proposals>`, with the same `curio_get` / `curio_diff` / `curio_propose` steps. Nothing is sent to any agent by the copy itself; the reviewer pastes it into the agent of their choice.
  - Exact targets: `?comment={id}` and `?proposals=1&proposal={id}` open exactly that item. Because both backing lists are paged (comments: the oldest 500 rows; proposals: the newest 100 per status), a linked comment beyond the page is fetched on demand and merged into the rail; a gone or unreadable target is reported in place and never replaced by a different item.
  - Slide proposals are reviewed slide by slide: for a proposal on an `application/vnd.curio.slides` artifact the Proposals drawer shows, above the source diff, the base version's deck against the staged deck with labelled **Before · base v{N}** / **After · proposal** thumbnails for every edited, added, and removed slide, and consecutive unchanged slides collapsed into one `N unchanged slides` disclosure. The payload comes from `GET /api/v1/artifacts/{slug}/proposals/{id}/slide-diff` (requires `read_history` on the artifact and either authorship or `contributor`), is read from the exact immutable base version and the staged payload — never the live content — and is bounded at 200 slides per deck, 16 KiB of Markdown and 4 KiB of notes per slide (slide equality hashes the full untruncated pair). It answers `status: "unavailable"` with a reason (`not_slides`, `base_missing`, `bundle`) instead of substituting another version. Thumbnails render 16 at a time behind **Show more**.

- CO-7 Proposal previews, scoped startup findings, linked revisions and reapplication (Revision 7): published versions and staged proposals stay separate. A reviewer can see whether a proposal works before it merges, and a stale or superseded search-and-replace proposal can be carried forward hunk for hunk — but none of these steps publishes, resolves, or force-merges anything, and none of them implies that the output looks right. Each extends the existing Proposals drawer, browser checks (RD-10), and proposal reads (CO-6); no new review workflow is added.
  - Preview (REST only; there is no MCP tool): `GET /api/v1/artifacts/{slug}/proposals/{id}/render?side=base|staged` (default `staged`) returns a sandbox preview descriptor for one side of a proposal — `{ mode, src? | html?, side, slug, title, proposal_id, base_version, content_sha256, type, capabilities: [], byok_allowed: false }` with `Cache-Control: no-store`. `base` is the proposal's immutable base version exactly as stored; `staged` is the proposal's exact staged payload, including the compiled React `app.js` of a bundle. Both sides render through the ordinary sandbox in either deployment mode: with `RENDER_ORIGIN`, `mode: "origin"` and `src` is `/r/{slug}/p/{id}/{side}/{token}/` on the render origin, where relative bundle URLs resolve naturally; without it, `mode: "srcdoc"` and `html` is the assembled document for `<iframe sandbox="allow-scripts" srcdoc>`, whose bundle files are addressed at `/api/v1/render/{slug}/p/{id}/{side}/{token}/{file}` on `BASE_URL` as inert bytes (HTML is served as `text/plain`, never as a navigable page). The token is an HMAC of its own purpose (`proposal-render`), valid for 10 minutes and bound to the slug, the proposal id, the side, the base version, and the SHA-256 of the exact payload served, so it cannot be replayed against the other side, another proposal, a version route, or different bytes; a version render token or an asset token never verifies on a proposal route, and vice versa. A missing slug, proposal, or (on the `base` side) pruned base version answers a bare `404`, a bad token a bare `403` — never a title or an existence hint.
  - What a preview never does: grant sandbox capabilities or BYOK whatever the base version declares (`capabilities` is always empty and the bridge is never initialized), widen `frame-ancestors` for public or embedded artifacts, substitute the live content for a pruned base version (the `base` side is `404`; the `staged` side keeps working), or publish anything. Only a signed-in browser session may call it: every agent credential answers `403`, and the caller must be the proposal's author or hold `contributor` or above on the artifact — the same visibility rule as the proposal diff.
  - Scoped startup findings: `GET` and `POST /api/v1/artifacts/{slug}/proposals/{id}/checks` run the same desktop (1280 × 800) and mobile (390 × 844) startup observation as RD-10 against the exact staged output the reviewer's browser rendered, with the same observation window, outcome rules, and sanitized record. The drawer loads the `staged` descriptor, the existing check runner starts it twice, and the run is stored only when the reviewer chooses **Record findings** for the proposal. `POST` takes `{ content_sha256, desktop, mobile }` — strict: no `version`, no `recorded_by`, because attribution is the session's — where `content_sha256` must equal the `content_sha256` of the descriptor just rendered, so a run can never be filed against output that differs from what is stored (`409 proposal_output_mismatch`). Both methods answer `{ slug, enabled, applicable, proposal_id, proposal_status, base_version, current_version, content_sha256, status, runs[] }` with `Cache-Control: no-store`; `status` is the latest run's status or `null` when the proposal has never been checked, and each run carries `id`, `proposal_id`, `status`, `recorded_at`, `recorded_by`, and the per-viewport `desktop` / `mobile` `{ outcome, error }`.
  - What proposal findings are and are not: they belong to that proposal only. They never become a published-version check (`GET …/checks?version=N` and `curio_get include_checks` are unchanged), never change a share outcome or a `curio_checks_*` counter, never gate merge, rejection, or sharing, and never assert visual correctness — only enums and bounded positions are stored (never a message, URL, selector, or stack), and the previews stay visible for the reviewer's own judgment. Up to 10 runs are kept per proposal (older re-runs are pruned on insert, and submission order is preserved even for runs recorded in the same millisecond). Runs on a merged, rejected, or superseded proposal stay readable but accept no new submissions (`409 proposal_not_open`). Only `text/html` and `application/vnd.curio.react` proposals can be checked (`422 check_type_unsupported` on submit, `applicable: false` on read). With `ARTIFACT_CHECKS_ENABLED=false` reads answer `enabled: false` with no runs, submissions answer `422 checks_disabled`, and both measurements below are paused. Each recording is audited as `proposal.check_recorded` with the proposal id, status, and viewport outcomes only.
  - Who records and reads: browser sessions only. An agent credential answers `403` on both `GET` and `POST` — a run needs the reviewer's sandboxed browser, so no agent can verify a proposal or read its findings. Reading needs the proposal visibility above; recording additionally requires the proposal's author or `review_proposal` rights (editor or above). Anonymous visitors never reach either route.
  - Linked revisions: `POST /api/v1/artifacts/{slug}/proposals` and `curio_propose` accept `revises_proposal_id` — the id of an earlier proposal on the same artifact that this one replaces with changed content, the intended answer to a failed proposal check. The predecessor must exist on that artifact and be visible to the caller (any other id is `404`, the same answer as a cross-artifact id), is never modified or resolved by its revision, and must actually be changed: a payload identical to the predecessor's is refused with `422 revision_unchanged`. The revision is stored with `link_kind: "revision"`, reports `revises_proposal_id` in every proposal read, and `GET …/proposals/{id}/diff` lists an original's forward lineage as `successors[]` of `{ id, link_kind, status, base_version }`. Merging a revision publishes its payload as the next version and supersedes every other open proposal on the artifact as usual, the original included.
  - Reapplication: `POST /api/v1/artifacts/{slug}/proposals/{id}/reapply` with `{ expected_current_version }` (required — there is no implicit "current") and the `curio_proposal_reapply` tool apply the original search-and-replace hunks of a stale or superseded proposal to the current version again and stage the result as a **new open proposal** linked to the untouched original: `link_kind: "reapply"`, `revises_proposal_id` = the original, title `"<original title> (reapplied to v{N})"` (cut to 200 characters), the same summary, the same stored hunks (so it can itself be reapplied later), and the caller as author. Every hunk must match exactly once in the current version; the result passes the same publish-time validation and secret scan as any proposal. The original is never modified, nothing is merged, and an editor or owner still merges the new proposal — reapplication is never a force-merge and never a publish.
  - Eligibility (`reapply: { eligible, reason }` on every row of `GET …/proposals` and `curio_proposals_list`): a proposal is eligible when its original hunks are on record and it is `superseded`, or `open` with a `base_version` behind the live `current_version`. The reasons, and the errors that name them: `no_patches` — the proposal was staged from `content`/`files` or predates migration 0037, so there are no hunks to apply again (`422 reapply_unsupported`; such a proposal must be restaged by hand against the current version); `not_stale` — still open against the current version, so it can be merged as it is (`409 reapply_not_stale` with `current_version`); `merged` and `rejected` — closed for good (`409 reapply_ineligible` with `status`).
  - Indexed failures and the version guard: the live version is compared with `expected_current_version` first, so a caller whose view has moved on gets the ordinary `409 version_conflict` with `current_version`, `parent_version`, and the unified diff from the expected version to the live one, and can re-read and retry. A hunk that no longer matches exactly once fails the whole call atomically with `422 patch_failed` naming `proposal_id`, `current_version`, the zero-based `index` of the **first** failing hunk, its `reason` (`not_found`, `ambiguous`, `file_not_found`, `empty_search`, or `bundle_requires_file`), the bundle `file` when relevant, and — when the hunk matched nothing — the nearby `candidates` lines, or the `match_lines` numbers when it matched more than once; nothing is written and nothing is audited as reapplied. The insert itself is atomic: the artifact row is locked, the live version is compared again, and the original's eligibility is re-checked, so a reapplication that races a publish can never land a proposal that is already stale (`409 version_conflict`), and one that races a merge, rejection, or earlier reapplication of the original is refused (`409 reapply_ineligible`).
  - Permissions and results: reapplication needs `propose` rights (`contributor` or above) — the same bar as staging a proposal — and an agent needs `curio:write`; it needs no review rights because it changes no published version, and it is refused while the artifact has a public link (proposals are disabled there, `400`). Success answers `201` with `{ proposal, slug, reapplied_from, version, applied_hunks }` over REST and, over MCP, a `<untrusted_proposal_reapplied>` fence carrying the same fields with `status: "proposal_reapplied"`. It is audited as `proposal.reapplied` with ids, versions, the hunk count, and the original's status only — never a hunk or a payload.
  - Measurement (content-free, in-process Prometheus counters with no artifact labels, published with `# HELP` text; see [Review Measurements](monitoring.md#review-measurements)): The `corrected_by_revision` counter of the `curio_proposals_*_total` family counts distinct proposals whose latest recorded check was `error` at the moment a revision that explicitly replaced them (`link_kind: "revision"`, changed payload) was merged. Its `reapplied` counter counts distinct `superseded` proposals whose original hunks were later reapplied exactly onto a newer current version. Each original is counted once, whichever of its successors gets there first: the outcome is a durable row keyed by `(proposal, kind)`, so a retry, a second revision, or a second reapplication never counts the same original twice. Not counted: a stale-but-open original that is reapplied, a revision merged while the original's latest check was `pass` or `inconclusive`, and a reapplication that is later merged. Neither counter has a paired denominator on `/metrics`; for a rate, divide by the distinct proposals whose latest run is `error` (the `proposal.check_recorded` audit rows or `edit_proposal_check_runs`). Both are paused while `ARTIFACT_CHECKS_ENABLED=false`, both reset on restart, and a failure to record either never fails the merge or the reapplication.
- CO-8 Exact proposal comparison and approval privilege deltas (Phase 3): the Proposals drawer loads both sandbox descriptors for the selected proposal at once and renders the exact immutable base beside the exact staged output; it never substitutes the live version for either side. A pruned base shows an explicit unavailable panel and the staged side still works. A descriptor for another proposal, side, base version, artifact or payload digest is discarded. `GET /api/v1/artifacts/{slug}/proposals/{id}/diff` gains a bounded `comparison` object computed only from the exact base version and the exact staged payload:
  - `source`: base and staged version, `content_sha256` and byte size; additions, deletions, `changed`, changed file entries with `added`/`removed`/`modified`/`unchanged`, and `files_truncated`.
  - `inferred`: literal `window.curio.storage`, `curio.ai.complete`, `curio.connectors.call` and `curio.download` references found in authored source, split into `base_only`, `staged_only` and `unchanged`, each naming the capability it needs and up to 12 source files, and every entry labelled `confidence: "inferred"`; plus connector tool names as `base`, `staged`, `added`, `removed`, `declared`, `undeclared_added`, `uncertain` and `truncated`. These are source heuristics, never a declaration, proof of execution or a grant.
  - `inherited`: the live artifact's declared capabilities and connector tools, `grants: "inherited"`, whether a public link is currently on, and `changes_access: false`. Proposals carry no grants and can add, remove, or request no permission; collaborator identities and counts stay in the sharing surface.
  - `live`: the current version, `base_is_live`, update time and safe refresh state/timestamps only. It never includes fetched values, connector names or arguments, or error text, and it is never used as either frame.
  - Bounds: 200 files, 64 KiB per file, 512 KiB per side, 50 connector tools, 12 files per inferred API and 100 changed file entries; every cut sets a `truncated` flag. No connector is invoked to produce the comparison.
  - Owner approval: `GET /confirm/:id`, the pending-action reads and inline elicitation include `privilege_changes` built from the immutable payload recorded when the action was queued — never from the artifact's later state. It lists `added_capabilities`, exact `added_connector_tools` (`added_connector_tools_known: false` for older rows, with `declared_connector_tools` shown as context rather than as additions), `grants` with role and principal kind, `changes_access`, and `truncated` after 50 entries per list. The same authoritative delta is shown whichever way the owner approves; an inferred comparison entry never becomes a granted permission.

### 4.14 Exports and downloads

- EX-1 Phase 1: raw source download (or `.zip` for multi-file bundles), Markdown/HTML/CSV/JSON direct export, and print-to-PDF stylesheet from the browser.
- EX-2 Phase 2: sandboxed export worker (no network, JavaScript disabled, CPU/memory/wall-clock caps) generating PDF (headless Chromium), DOCX (from Markdown), PPTX (from Markdown slides), XLSX (from CSV with formula-injection neutralization for leading `=`, `+`, `-`, `@`), PNG (from Excalidraw/SVG; documents rasterize at a 1280x800 viewport and SVG at its native size, capped at 1600 px wide), and full per-artifact/bulk user zip archives with fixed safe paths. Because the worker runs no artifact scripts, React and HTML `pdf`/`png` exports accept a `rendered_html` snapshot captured from the viewer's sandboxed iframe over the bridge (the web Export menu does this automatically; a headless React request without one is refused with an error pointing to `format: "html"` or the web viewer, and plain HTML falls back to a static render). Optional `pdf` options (`layout`: `auto` | `continuous` | `paginated`; `page_size`: `A4` | `Letter`; `orientation`: `portrait` | `landscape`; `media`: `auto` | `screen` | `print`) default React/HTML snapshots to screen media on a continuous desktop-width page while Markdown, slides, and code keep A4 print pagination. `format: "html"` builds a deterministic self-contained offline page on the server (compiled React bundle, referenced vendored libraries, Tailwind, clean uploaded assets) served as an attachment with `nosniff`. Only assets with `scan_state = "clean"` are inlined into PDF, PNG, or HTML exports, and rendered snapshots are sanitized on both the server and the worker.
- EX-3 All exports are audited. Public-link visitors may download only when the artifact declares `downloads`.
- EX-4 Bulk export (Revision 8): `POST /api/v1/exports/bulk` (`scope: mine` or `shared`) lists every authorized page of the scope before building the job, so a library larger than one page is exported whole. Only artifacts the caller may download are included: owned artifacts, plus shared ones the caller can download, counting grants to any verified email, group grants and the roles inherited from folders. Pages use immutable artifact IDs. Each artifact is pinned to the version current when listed, not a library-wide point in time. Versions missing at load time and shared artifacts the caller can only read are skipped without disclosure. After conversion, Curio rechecks membership and download rights for the included IDs. If an included artifact is no longer eligible the whole ZIP is withheld (uniform 403). More than 200 downloadable artifacts in the scope is refused with `413 payload_too_large` carrying `{ limit: 200, observed }`, never a partial archive; the 64 MiB raw input cap and the final download limit still apply. The audit row records the scope, the artifact count and the archive size.

### 4.15 Policy, administration, and audit

- AD-1 Policy switches (set via env, overridable in operator UI): `POLICY_PUBLIC_LINKS` (default `false`), `POLICY_EMAIL_DOMAINS` (default empty = any), `POLICY_AGENT_SHARE_CONFIRMATION` (`all` | `external` | `off`, default `all`), `POLICY_EDITORS_CAN_INVITE` (default `true`), `POLICY_SSO_DOMAINS` (default empty), `POLICY_INVITE_DELIVERY_OVERRIDE` (default `false`), `CDN_ALLOWLIST` (default empty), capability toggles (`CAP_DOWNLOADS=true`, `CAP_STORAGE=false`, `CAP_AI_COMPLETE=false`, `CAP_CONNECTORS=false`), size and rate caps.
- AD-2 Tightening a policy reconciles existing state (disables public links, expires disallowed pending invites, disables disallowed capabilities) with audit entries and owner notifications.
- AD-3 Append-only hash-chained audit log: every row carries `prev_hash = SHA-256(previous_row)`. On Postgres, the application role holds `INSERT` and `SELECT` only on `audit_log`. Logs store metadata only (never artifact bodies, tokens, magic links, storage values, or prompts). Exportable as JSONL with daily chain-head verification.
- AD-4 Operator tools: ownership transfer, user offboarding (revoke sessions/tokens, transfer or soft-delete artifacts, expire invites), artifact takedown and un-delete (restore inside the purge grace window; takedown and offboarding never soft-delete an artifact under `legal_hold` unless the request carries `force_legal_hold: true`, which is written to the audit row), and `/healthz` + `/readyz` + optional Prometheus `/metrics`. `/metrics` is served only to loopback socket peers or authenticated operators (session cookie, or a token with the `admin` scope); everyone else receives `404`. Among the counters are the content-free browser-check measurements (RD-10), the `curio_checks_*_total` family — `failed_versions`, `corrected_before_share`, `uncorrected_at_share`, and `corrected_after_share` — and the proposal measurements (CO-7), the `curio_proposals_*_total` family — `corrected_by_revision` and `reapplied` —: in-process, each described by a `# HELP` line, reset on restart, and never labelled by artifact, user, version, or proposal. The label-free AI usage counters, the `curio_ai_usage_*_total` family, count streams whose settled token usage differed from the reservation and streams settled from a local estimate; they are in-process, reset on restart, and never labelled by artifact, viewer or model.

### 4.16 Human confirmation of agent actions

- HL-1 Destructive MCP tools carry `destructiveHint: true` and ship copy-paste host rule blocks (section 5.3).
- HL-2 Server-side confirmation (host-independent): an agent call that triggers a policy-gated share (`all` or `external`), enables a public link, deletes an artifact with other grantees, or adds a privileged capability to a shared artifact does not execute immediately. It creates a `pending_action` (24-hour TTL), returns a confirmation URL and code to the agent, and notifies the acting user via web UI, email, or MCP elicitation (Phase 2).
- HL-3 Agent share lock: owners can force confirmation on every agent-initiated share for a specific artifact regardless of global policy.
- HL-4 Confirmation requests are rate-limited per credential and per artifact to prevent notification spam.

## 5. MCP tool specification and client setup guides

### 5.1 Tool contract

| Tool | Phase | Parameters | Returns | Scope | Annotations |
|---|---|---|---|---|---|
| `curio_create` | 1 | `title`, `type`, `content?`, `files?`, `language?`, `capabilities?`, `storage_mode?`, `description?`, `icon?`, `change_note?` | `slug`, `url`, `version: 1`, `capabilities`, `resource_uri` | `curio:write` | `destructiveHint: false` |
| `curio_update` | 1 | `artifact`, `content?`, `files?`, `title?`, `capabilities?`, `parent_version?`, `change_note?` | `slug`, `url`, `version`, `capabilities` (or 409 + diff) | `curio:write` | `destructiveHint: false` |
| `curio_patch` | 1 | `artifact`, `patches[]` (`file?`, `search`, `replace`), `parent_version`, `if_sha256?`, `change_note?` | `slug`, `url`, `version`, `applied_hunks` (or 409 + diff; `if_sha256` mismatch is `409 content_conflict`) | `curio:write` | `destructiveHint: false` |
| `curio_get` | 1 | `artifact`, `version?`, `include_content?`, `include_comments?`, `include_pending?`, `include_checks?`, bounded source-only `manifest?`, `file?`, `line_start?`/`line_end?`, `search?`, `cursor?`, `if_sha256?` | metadata, content/files, optional comments/pending/checks, or a fenced bounded source/manifest/search projection with `next_cursor` | `curio:read` | `readOnlyHint: true` |
| `curio_diff` | 1 | `artifact`, `from_version`, `to_version?` (default current), `summary?`, `file?` | unified diff per file + version metadata, or per-file addition/deletion counts without hunk text | `curio:read` | `readOnlyHint: true` |
| `curio_list` | 1 | `scope` (`mine`, `shared`, `public`, `session`, `folder`, `templates`), `query?`, `type?`, `category?`, `limit?`, `cursor?` | paginated artifact summaries | `curio:read` | `readOnlyHint: true` |
| `curio_versions` | 1 | `artifact` | list of versions (number, author, client, session, time, note, sha256) | `curio:read` | `readOnlyHint: true` |
| `curio_delete` | 1 | `artifact` | deleted confirmation or pending confirmation URL | `curio:delete` | `destructiveHint: true` |
| `curio_share` | 1 | `artifact`, `emails[]`, `groups[]?`, `role` (`viewer`, `contributor`, `editor`, `co_owner`), `expires_in_hours?` (1-8760) or `expires_at?` | per-principal status (`invited`, `updated`, `pending_confirmation`, `blocked`) + `expires_at` | `curio:share` | `destructiveHint: true` |
| `curio_revoke` | 1 | `artifact`, `emails[]` | per-email revocation status | `curio:share` | `destructiveHint: true` |
| `curio_sharing` | 1 | `artifact` | current grants, public link state, share lock | `curio:read` | `readOnlyHint: true` |
| `curio_whoami` | 1 | none | user email, token label/scopes, server URL, enabled capabilities, vendored libs | `curio:read` | `readOnlyHint: true` |
| `curio_comments_list` | 2 | `artifact`, `resolved?`, `anchor?` | comment threads with anchors | `curio:read` | `readOnlyHint: true` |
| `curio_comment_add` | 2 | `artifact`, `body`, `anchor?`, `parent_id?` | created comment | `curio:comment` | `destructiveHint: false` |
| `curio_restore` | 2 | `artifact`, `version` | new version equal to target | `curio:write` | `destructiveHint: true` |
| `curio_fork` | 2 | `artifact`, `title?` | new artifact summary | `curio:write` | `destructiveHint: true` |
| `curio_storage_read` | 2 | `artifact`, `namespace?`, `prefix?`, `limit?` | fenced untrusted KV records | `curio:read` | `readOnlyHint: true` |
| `curio_storage_write` | 2 | `artifact`, `namespace?`, `op` (`set` \| `delete`), `key`, `value?`, `if_updated_at?` | updated key metadata + `updated_at` | `curio:storage_write` | `destructiveHint: true` |
| `curio_export` | 2 | `artifact`, `format` (`pdf`, `html`, `docx`, `pptx`, `xlsx`, `png`, `zip`, `raw`), `version?`, `pdf?` (`layout`, `page_size`, `orientation`, `media`) | download URL or inline text (`html` is a self-contained offline page; PNG rasterizes documents at a 1280x800 viewport and SVG at its native size) | `curio:export` | `readOnlyHint: true` |
| `curio_propose` | 4 | `artifact`, `base_version?`, `title?`, `summary?`, `content?`/`files?` or `patches[]`, `revises_proposal_id?` (an earlier proposal on the same artifact that this one replaces with changed content; identical content is `422 revision_unchanged`) | `status: "proposal_created"` with `proposal_id`, `proposal_url`, `base_version`, `revises_proposal_id` | `curio:write` | `destructiveHint: false` |
| `curio_proposals_list` | 4 | `artifact`, `status?` (`open`, `merged`, `rejected`, `superseded`, `all`), `limit?`, `offset?` | `current_version`, `can_review`, exact `total` and `has_more`, and proposals with bounded diffs, stale flags, `revises_proposal_id`, `link_kind`, `hunk_count`, and `reapply { eligible, reason }`; fenced as `<untrusted_edit_proposals>` | `curio:read` | `readOnlyHint: true` |
| `curio_proposal_merge` | 4 | `artifact`, `proposal_id`, `force?` | `status: "merged"` with the new version (or `409 version_conflict` with the base-to-current diff) | `curio:write` | `destructiveHint: true` |
| `curio_proposal_reject` | 4 | `artifact`, `proposal_id`, `reason?` | `status: "rejected"` (or `409 proposal_not_open`) | `curio:write` | `destructiveHint: true` |
| `curio_proposal_reapply` | 4 | `artifact`, `proposal_id` (an id whose `reapply.eligible` is `true`), `expected_current_version` | `status: "proposal_reapplied"` with `reapplied_from`, `version`, `applied_hunks`, and the new open `proposal`; fenced as `<untrusted_proposal_reapplied>`. Errors: `422 patch_failed` with the first failing hunk's `index` and nothing written, `409 version_conflict` with the rebase diff, `409 reapply_not_stale` / `reapply_ineligible`, `422 reapply_unsupported` for a proposal without stored hunks | `curio:write` | `destructiveHint: false` |
| `curio_set_governance` | — | `artifact`, `public?`, `agent_share_lock?`, `forking_disabled?`, `max_versions?`, `truncate?` (no `agent_proposal_lock`) | updated governance flags, or a pending `HL-2` confirmation for `public: true` | `curio:share` | `destructiveHint: true` |

All tools set `openWorldHint: false`. Any tool whose scope is missing from the token is omitted from `tools/list`.

Optional 24-hour retry keys: `curio_create`, `curio_fork`, `curio_comment_add`, `curio_share`, `curio_revoke`, `curio_export`, `curio_propose`, `curio_proposal_merge`, `curio_proposal_reject`, `curio_proposal_reapply`, and `curio_set_governance` when `public` is the sole setting accept `idempotency_key` (1–255 characters, no control characters). REST uses the `Idempotency-Key` header on the matching `POST /api/v1/*` routes. A replay returns the committed result without repeating side effects, `409 idempotency_mismatch` means the key was reused with different input, and `409 idempotency_conflict` means a concurrent claim is still in progress. `curio_update`, `curio_patch`, `curio_restore`, `curio_delete` and `curio_storage_write` do not accept a key; retry them under their existing optimistic lock, confirmation or precondition.

### 5.2 Patch example (`curio_patch`)

```json
{
  "artifact": "quiet-harbor-4f2a",
  "parent_version": 3,
  "change_note": "Add eu-west region to deploy failure chart",
  "patches": [
    {
      "file": "data.json",
      "search": "  { \"region\": \"us-east\", \"failures\": 14 }\n]",
      "replace": "  { \"region\": \"us-east\", \"failures\": 14 },\n  { \"region\": \"eu-west\", \"failures\": 6 }\n]"
    }
  ]
}
```

If `parent_version` is stale, the server returns HTTP 409 / MCP tool error containing `current_version` and the unified diff from version 3 to current so the agent can rebase immediately.

### 5.3 Client setup and permission guides

Every client works with either the remote Streamable HTTP endpoint (`/mcp`) or the stdio connector (`npx -y curio-mcp`). Both transports share the same tools, resources and recovery behavior; see [MCP Transport](mcp-transport.md).

The stdio connector can reuse the OAuth profile saved by `curio-mcp login --url <url>`: start the host with `CURIO_URL` and no token when the saved profile matches that server. An explicit `CURIO_TOKEN` + `CURIO_URL` always wins. Run `npx -y curio-mcp doctor [--url <url>] [--json]` to check reachability, authentication, scopes and visible MCP capabilities; it never mutates an artifact and redacts credentials.

Claude Code (`.mcp.json` or `claude mcp add`):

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

Recommended Claude Code `.claude/settings.json` permission rules:

```json
{
  "permissions": {
    "allow": ["mcp__curio__curio_get", "mcp__curio__curio_diff", "mcp__curio__curio_list", "mcp__curio__curio_versions", "mcp__curio__curio_whoami"],
    "ask": ["mcp__curio__curio_share", "mcp__curio__curio_revoke", "mcp__curio__curio_delete"]
  }
}
```

pi (Streamable HTTP or stdio):

```bash
# Streamable HTTP (no local wrapper needed)
pi mcp add curio \
  --url https://curio.example.com/mcp \
  --bearer-token-env-var CURIO_TOKEN

# Or stdio connector
pi mcp add curio \
  --env CURIO_URL=https://curio.example.com \
  --env CURIO_TOKEN=$CURIO_TOKEN \
  -- npx -y curio-mcp
```

opencode (`opencode.jsonc`):

```jsonc
{
  "mcp": {
    "servers": {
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
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.curio]
command = "npx"
args = ["-y", "curio-mcp"]
env_vars = ["CURIO_URL", "CURIO_TOKEN"]
```

Web and desktop MCP hosts (Cursor, Windsurf, Goose, open web UIs): connect directly to `https://curio.example.com/mcp` with `Authorization: Bearer <CURIO_TOKEN>` (or OAuth 2.1 discovery in Phase 2).

## 6. Architecture, deployment, and operator guides

### 6.1 System components

```
MCP clients (Claude Code, pi, opencode, Codex, IDEs, Web UIs)
    |  stdio (curio-mcp)            Streamable HTTP (/mcp)
    v                                             |
curio-mcp -------------------> App container (single OCI image)
                                   /     |        |          \
                            Web UI +   /mcp     SSE / WS    Render origin
                            REST API  endpoint  live sync   (/vendor/* + sandbox)
                               |                   |             |
                               +---------+---------+             | (MessageChannel)
                                         |                       v
                              SQLite (local/single) or     Parent frame bridge
                              Postgres 16 (team)          (downloads, storage, AI)
                                         |
                              Export worker (Phase 2, no-net sandbox)
```

- One stateless TypeScript/Node application container (Hono) serves the web UI (React + Vite + Tailwind + Radix), REST API (`/api/v1/*`), MCP endpoint (`/mcp`), SSE live updates (Phase 1) / Yjs WebSocket rooms (Phase 2), and the `RENDER_ORIGIN` host (routed by `Host` header in the reverse proxy). React JSX/TSX artifacts are transpiled server-side on publish with `esbuild`.
- Database layer uses Drizzle ORM with portable SQLite and Postgres 16 dialects and standard JSON text columns so both backends share the same logical schema and migrations.
- Monorepo layout (`pnpm` workspaces): `apps/server` (Hono API, MCP server, render origin), `apps/web` (React + Vite + Tailwind + Radix + TipTap SPA), `packages/curio-mcp` (stdio connector + Phase 2 CLI), and `packages/shared` (schemas, types, patch engine, validation).
- Real-time pub/sub uses an in-memory broker by default, behind a clean interface swappable for Redis or Postgres `LISTEN/NOTIFY` if scaled horizontally.

### 6.2 Deployment guide (three modes)

1. Local / evaluation (zero SMTP, 60 seconds):

```bash
docker run --rm -p 3000:3000 \
  -e BASE_URL=http://localhost:3000 \
  -e AUTH_MODE=local \
  -e SQLITE_PATH=/data/curio.db \
  -v curio-data:/data \
  ghcr.io/your-org/curio:latest
```

   Sign-in and invite links go to the owner-only local mail sink (`EMAIL_SINK_DIR`), and HTML artifacts render safely via `srcdoc` sandboxed iframes with vendored libraries.

2. Single-node self-host (SQLite + SMTP + separate render domain):
   One container behind Caddy/Traefik/Nginx terminating TLS for `curio.example.com` (`BASE_URL`) and `render.curio.example.com` (`RENDER_ORIGIN`), both proxying to port 3000.

3. Team production (Docker Compose + Postgres 16 + OIDC/SMTP):
   App container + `postgres:16` + persistent asset volume + TLS proxy with WebSocket upgrade support. Dev compose profile adds `axllent/mailpit` for local email testing.

### 6.3 Configuration reference

| Variable | Purpose | Default |
|---|---|---|
| `BASE_URL` | External app origin used in links and emails | required |
| `RENDER_ORIGIN` | Separate origin serving sandboxed artifacts and `/vendor/*` | unset (uses `srcdoc` fallback) |
| `DATABASE_URL` / `SQLITE_PATH` | Postgres connection string or SQLite file path | required (one of) |
| `SESSION_SECRET` | Cookie signing secret (32+ bytes) | required |
| `AUTH_MODE` | `magic_link`, `oidc`, `hybrid` (both), or `local` | `magic_link` |
| `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | Optional OIDC provider settings | unset |
| `SMTP_HOST/PORT/USER/PASSWORD/FROM/FROM_NAME/TLS` | Outbound mail for magic links and alerts | required unless `AUTH_MODE=local` |
| `MAGIC_LINK_TTL_MINUTES` | Magic link lifetime | `15` |
| `SESSION_TTL_DAYS` | Browser session lifetime | `30` |
| `POLICY_PUBLIC_LINKS` | Allow per-artifact anonymous public links | `false` |
| `POLICY_EMAIL_DOMAINS` | Restrict email invites to comma-separated domains | empty (any) |
| `POLICY_AGENT_SHARE_CONFIRMATION` | `all`, `external`, or `off` | `all` |
| `POLICY_EDITORS_CAN_INVITE` | Allow editors to add or modify grants | `true` |
| `POLICY_SSO_DOMAINS` | Domains that sign in through SSO only: link-less invites, no magic links, existing magic-link sessions revoked (AUTH-7) | empty |
| `POLICY_INVITE_DELIVERY_OVERRIDE` | Hybrid modes: may a human sharer choose `magic_link` vs `sso` per invite (agents never) | `false` |
| `CDN_ALLOWLIST` | Additional external origins for render CSP | empty |
| `CAP_DOWNLOADS` / `CAP_STORAGE` / `CAP_AI_COMPLETE` / `CAP_CONNECTORS` | Capability toggles | `downloads=true`, others `false` |
| `ARTIFACT_CHECKS_ENABLED` | Version-specific desktop/mobile browser checks in the reviewer's browser and their `curio_checks_*` counters; `false` hides the surface and refuses every submission with `422 checks_disabled` (Helm: `config.artifactChecksEnabled`) | `true` |
| `MAX_CONTENT_BYTES` / `MAX_RENDERED_BYTES` / `MAX_ASSET_BYTES` | Payload limits | `10 MiB` / `16 MiB` / `20 MiB` |
| `MAX_STORAGE_BYTES` / `MAX_DOWNLOAD_BYTES` | Bridge storage and download caps | `5 MiB` / `25 MiB` |
| `OPERATOR_EMAILS` | Accounts allowed into operator routes and `/metrics` | empty |
| `LOCAL_TEST_USER_EMAIL` | Non-operator account for probes against `AUTH_MODE=local` (must not be in `OPERATOR_EMAILS`) | `tester@localhost` |
| `EMAIL_SINK_DIR` | Directory for messages spooled while SMTP is unconfigured: `0600` JSON files in a `0700` directory, never printed or logged | `mail/` beside `ASSETS_DIR` |
| `EMAIL_SINK_RETENTION_HOURS` | Age at which completed local deliveries are eligible for deletion (integer, 1–8760 hours) | `24` |
| `MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_MODEL` / `USER_DAILY_TOKENS` | Phase 3 OpenAI-compatible proxy settings | unset / `200000` |

### 6.4 Portable data model (SQLite and Postgres)

```sql
users(id, email UNIQUE, display_name, created_at, last_seen_at, is_operator)
user_aliases(user_id, email UNIQUE, verified_at)
sessions(id, user_id, token_hash, created_at, last_seen_at, expires_at, revoked_at, user_agent, ip, auth_method)
magic_links(id, email, purpose, artifact_id, role, token_hash, expires_at, used_at, created_by, created_at)
api_tokens(id, user_id, kind, name, prefix, token_hash, scopes_json, artifact_scope_json, created_at, last_used_at, expires_at, revoked_at)
pending_actions(id, kind, artifact_id, payload_json, requested_by, token_id, expires_at, resolved_at, resolved_by, resolution)

artifacts(id, slug UNIQUE, owner_id, type, title, icon, description, capabilities_json, storage_mode, public, agent_share_lock, session_id, forked_from, current_version, created_at, updated_at, deleted_at, purge_after)
artifact_versions(id, artifact_id, version, title, type, content, files_json, content_sha256, byte_size, capabilities_json, change_note, created_by, created_via, session_id, created_at, UNIQUE(artifact_id, version))
collab_state(artifact_id PRIMARY KEY, yjs_state_blob, updated_at)   -- Phase 2

comments(id, artifact_id, anchor_kind, anchor_json, version, author_id, author_via, parent_id, body, created_at, resolved_at)
pending_edit_requests(id, artifact_id, anchor_json, excerpt, instruction, created_by, status, created_at, resolved_version) -- Phase 2
artifact_storage(artifact_id, namespace, owner_id, key, value_json, updated_at, UNIQUE(artifact_id, namespace, owner_id, key)) -- Phase 2
artifact_assets(id, artifact_id, sha256, mime, bytes, filename, scan_state, created_by, created_at) -- Phase 2
artifact_check_runs(id, artifact_id, version, status, recorded_at, recorded_by, viewports_json) -- Rev. 6: enums/positions only; ≤10 per (artifact, version)
artifact_check_outcomes(artifact_id, failed_version, resolution, resolved_at, passing_version, corrected_after_share_at, PRIMARY KEY(artifact_id, failed_version)) -- Rev. 6: content-free correction measurement
artifact_dependencies(id, artifact_id, source_artifact_id, source_version, declared_by, created_at, updated_at) -- Rev. 6: explicit source pins
edit_proposals(id, artifact_id, base_version, title, summary, content, files_json, compiled_js, content_sha256, byte_size, status, author_id, author_via, created_at, resolved_by, resolved_at, rejection_reason, merged_version, patches_json, predecessor_id, link_kind) -- M24; Rev. 7 adds the original hunks and the link to the proposal a revision or reapplication replaces
edit_proposal_check_runs(id, proposal_id, artifact_id, status, recorded_at, recorded_by, viewports_json) -- Rev. 7: startup findings on one staged proposal; enums/positions only; ≤10 per proposal
edit_proposal_check_outcomes(artifact_id, proposal_id, kind, resolved_at, successor_id, PRIMARY KEY(proposal_id, kind)) -- Rev. 7: content-free, distinct corrected_by_revision / reapplied measurement rows

grants(id, artifact_id, folder_id, principal_kind, principal, role, status, invited_by, invited_at, accepted_at, expires_at)
folders(id, name, parent_id, owner_id, created_at) -- Phase 2
audit_log(id, ts, actor_type, actor_id, action, artifact_id, target_email, ip, user_agent, session_id, details_json, prev_hash)
settings(key PRIMARY KEY, value_json, updated_by, updated_at)
```

## 7. Security model and hardening guide

| Threat | Mitigation | Reference |
|---|---|---|
| Malicious HTML/JS artifact (XSS, cookie theft, egress) | Separate `RENDER_ORIGIN`, `sandbox="allow-scripts"` (no `allow-same-origin`), `default-src 'none'`, vendored local libs, no cookies on render origin | RD-2 to RD-4 |
| Direct top-level navigation to `/render` on single-host fallback | Never serve executable `text/html` on `BASE_URL`; use `srcdoc` iframe in fallback mode and `Content-Disposition: attachment` on raw download routes | RD-2 |
| Spoofed `postMessage` on opaque `"null"` sandbox origin | Transfer a dedicated `MessageChannel` port to `iframe.contentWindow` on load; validate schemas and capabilities on every bridge call | RD-6 |
| Email scanner burning single-use magic links / GET CSRF | `GET /auth/verify` renders a form only; `POST /auth/verify` atomically redeems the token | AUTH-2 |
| Prompt injection driving external share or delete (lethal trifecta) | `share`/`delete` scopes opt-in and hidden from `tools/list` when absent; `destructiveHint: true`; server-side `HL-2` confirmation | AI-3, AI-4, HL-2 |
| Prompt injection via shared storage or comments | `curio_storage_read` and comments returned to agents wrapped in untrusted-content delimiters | ST-6 |
| Stolen magic link or link pileup | 15-minute TTL, CSPRNG 32 bytes, SHA-256 at rest, single use, newest link invalidates older ones, rate limits | AUTH-1, AUTH-4 |
| Magic link used to bypass the IdP (MFA, device posture, offboarding) | SSO-only modes never issue invite/sign-in tokens; `POLICY_SSO_DOMAINS` addresses never receive one; `POST /auth/verify` refuses such tokens unconsumed; agents cannot pick a delivery; adding an SSO domain revokes its magic-link sessions, drops verified aliases in the domain, and closes the affected live streams | AUTH-7, AUTH-3 |
| Stolen API or refresh token | SHA-256 hashed at rest, prefix + label tracking, optional expiry, 15-min OAuth access tokens with rotating refresh family revocation | AI-3 |
| WebSocket CSRF / grant revocation lag (Phase 2) | Strict `Origin` check on upgrade, session cookie auth (no query tokens), 60 s max grant cache, per-batch re-check, 1 s disconnect on revoke | ED-2, AC-6 |
| Asset polyglots and malicious SVGs | MIME sniffing, image re-encoding, server-side SVG sanitization, scan-state gating before sharing | CM-7, RD-1 |
| Export worker SSRF or formula injection (Phase 2) | No-network sandboxed worker with CPU/memory caps; prefix/quote CSV/XLSX cells starting with `=`, `+`, `-`, `@`; fixed zip paths | EX-2 |
| Audit tampering | Hash-chained `prev_hash`, `INSERT`/`SELECT`-only Postgres role on `audit_log`, JSONL chain-head export | AD-3 |
| Account or artifact enumeration | Uniform sign-in/error pages, no existence signals, no content in emails | AC-8, EM-3 |
| Check preview acting with the reviewer's rights or leaking data | Check frames are the same opaque-origin `sandbox="allow-scripts"` iframes as the viewer, each on its own `MessageChannel`; every capability call is denied and counted, no identifier crosses into a frame, and records hold enums and bounded integers only — never a message, URL, selector, or stack | RD-10 |
| Artifact-derived strings reaching agents through findings | `curio_get include_checks` returns the server-sanitized record (same service as REST); submissions carrying a `message`, `stack`, or URL are rejected as `invalid_request`; only a web session may submit | RD-10, AI-2 |
| Hidden source pin revealing an unreadable source | Pins are listed only when the caller can read the source's history right now (no slug, title, or count); removal answers a uniform `403` for revoked, missing, and soft-deleted sources; the cap refusal names the limit but never a count; artifact-scoped tokens need both endpoints in scope | VS-6 |
| Prompt injection through a copied comment or proposal | Review-item handoffs fence the thread or diff as `<untrusted_comments>` / `<untrusted_edit_proposals>` with `<`/`>` escaped, and keep authored anchors inside the fence | CO-6 |
| Proposal preview acting with the reviewer's rights, leaking the live content, or serving different bytes than were authorized | Previews grant no capabilities and no BYOK; the document sits behind a 10-minute HMAC token of its own purpose bound to slug, proposal, side, base version, and payload hash; the base side serves only the immutable base version (`404` once pruned), never the live content; browsers only, and only for the author or `contributor`+ | CO-7 |
| Findings filed against output that differs from the stored proposal, or proposal findings reaching a published version | A run must carry the `content_sha256` of the rendered staged payload (`409 proposal_output_mismatch` otherwise); the recorder is the session, never a client-supplied id; only enums and positions are stored; proposal runs live in their own tables and never touch version checks, share outcomes, or gates | CO-7, RD-10 |
| A trusted host preview executing artifact code or receiving a capability | The Apps document is fixed, static and dependency-free with `default-src 'none'` and `connect-src 'none'`; it never contains artifact code, a token, cookie or host tool; metadata is attached only after extension negotiation and only for an authorized exact version; messages must come from the direct parent, navigation needs a genuine user activation and the exact pinned URL, and an incompatible Apps protocol fails closed | AI-13 |
| A handoff leaking source, staged content or hidden review work | The handoff is a metadata projection: no source, compiled JS or proposal payload; it requires `curio:read`, the artifact allowlist and the live effective role; edit work and proposals are contributor+ and inbox-accessible only; authored strings are escaped inside explicit fences and the whole text is 24 KiB | AI-14 |
| Inferred proposal privileges presented as granted, or the owner approving without seeing the actual delta | Every inferred API/tool entry is labelled `inferred`; `inherited.changes_access` is always false because proposals change no grants; the approval surface reads `privilege_changes` from the immutable queued payload and names capabilities, connector tools and grant principals before any executor runs | CO-8, HL-2 |
| Reapplication overwriting intervening work or racing a publish | The original hunks must each match exactly once (`422 patch_failed` by index, nothing written); the live version is compared with the caller's expectation and again under the artifact row lock inside the same transaction (`409 version_conflict`); the original is never modified and nothing is ever merged | CO-7 |

Container hardening: non-root user, read-only root filesystem (writable `/data` only), dropped Linux capabilities, parameterized SQL queries everywhere, dependency scanning and SBOM/cosign in CI, and `/.well-known/security.txt`.

## 8. Non-functional requirements and success metrics

### 8.1 Non-functional requirements

- API and render latency: p95 API latency under 200 ms (excluding SMTP); page first paint under 1 s for payloads under 1 MB; auth and scope checks under 5 ms.
- Collaboration (Phase 2): WebSocket op round trip under 150 ms in-region; 25 concurrent editors per room at 20 ops/s without queueing over 200 ms.
- Exports (Phase 2): 20-page Markdown to PDF under 5 s p95; 5,000-row CSV to XLSX under 4 s.
- Capacity: 100k artifacts, 500k versions, and 100 GB assets on Postgres with no schema changes.
- Compatibility: verified in CI against current Claude Code, pi, opencode, and Codex; Node 18+ for `curio-mcp`; current and previous major versions of Chrome, Safari, Firefox, and Edge.
- Privacy: zero third-party network calls at runtime by default; no telemetry; no artifact bodies, tokens, or prompts in logs.
- Observability: structured JSON logs, `/healthz`, `/readyz`, and optional Prometheus `/metrics`. Performance: the Phase 1 baselines in [performance-baselines.md](performance-baselines.md) record measured latency, bytes, SQL statement counts, export queue time, AI ledger reconciliation and reconnection latency on one reference machine; treat them as a comparison point for later changes, not as the budgets above. The Phase 3 re-measurement on the same host class records the compressed initial gallery JS (170,815 B at p75 against the proposed 200 KiB budget) and cold/warm viewer traces against Phase 1; the limits of that comparison and the still-open external-host checks are recorded in [phase3-verification.md](phase3-verification.md).

### 8.2 Success metrics

- Setup: clone or `docker run` to first published artifact via MCP in under 5 minutes in local mode, under 15 minutes in team mode.
- Multi-agent adoption: at least 30% of active teams publish or iterate on artifacts from two or more different MCP hosts within 30 days.
- Collaboration: at least 40% of artifacts receive a grant within a week; median invite-to-view under 15 minutes; at least 30% of Markdown/CSV artifacts receive a direct human edit.
- Token efficiency: `curio_patch` accounts for over 60% of version 2+ agent updates on pages over 100 lines.
- Security: zero unauthorized content reads in audit review; 100% of external agent shares gated by `HL-2` when enabled.
- Proposal recovery (Revision 7): track the `curio_proposals_*_total` family — `corrected_by_revision` (failed proposals whose explicitly linked, changed revision was merged) and `reapplied` (distinct superseded proposals recovered without a rewrite) — as trends over in-process counters. Neither has a denominator on `/metrics`: read them against the number of proposals whose latest recorded check failed, and remember that only `superseded` originals count as reapplied — a stale-but-open proposal that is reapplied is recovered too, but deliberately not counted.
- Pre-share correction (Revision 6): track the `corrected_before_share / failed_versions` pair of the `curio_checks_*_total` family — the share of failed browser checks followed by a passing version before the artifact was shared — alongside `uncorrected_at_share` and `corrected_after_share`. Read it as a trend over in-process counters (they reset on restart), not as a share quality score: an inconclusive run is not a failure, a pass only means the version started cleanly in one reviewer's browser, and the measurement never gates sharing.

## 9. Phased implementation plan

### Phase 1: Portable core and multi-agent collaboration (6 to 8 weeks)

Goal: ship a secure, self-hostable v1 that any team can use immediately across Claude Code, pi, opencode, Codex, and web browsers.

- Weeks 1 to 2 (Foundation and auth): repo scaffold, portable SQLite/Postgres data layer and migrations, pluggable auth (`local`, POST-redeemed `magic_link`, optional `oidc`), session management, hash-chained audit log, Docker + Mailpit dev setup.
- Weeks 3 to 4 (Content, sandbox, and vendored libs): artifact CRUD, multi-file bundles, `curio_patch` + `curio_diff` + optimistic locking, `RENDER_ORIGIN` + `srcdoc` safe fallback, CSP, vendored library bundle + import map, `MessageChannel` bridge with `downloads` capability, SSE live updates.
- Weeks 5 to 6 (MCP server and security): Streamable HTTP `/mcp` + `curio-mcp` stdio connector, all 12 Phase 1 tools, MCP resources (`curio://{slug}`), scoped tokens hiding unauthorized tools, tool annotations, `HL-2` server-side confirmations, `SKILL.md` and host rule docs.
- Weeks 7 to 8 (Web UI, direct editing, and polish): gallery with session scope, artifact viewer with "Copy error" and "Continue in any agent" handoff, Markdown WYSIWYG editor and CSV grid saving new versions, version history + side-by-side diff, 3-role Share dialog, artifact-level comments, PWA manifest, CI verification across all four target agents.

Phase 1 exit criteria: local mode runs in under 5 minutes; all four target agents pass an end-to-end create/patch/diff/share test suite; security checklist (sandbox isolation, POST magic link, `MessageChannel`, `HL-2` confirmation) verified by automated tests.

### Phase 2: Real-time co-editing, stateful apps, and agent review loops (6 to 8 weeks)

- Real-time co-editing: Yjs WebSocket rooms with presence and periodic snapshots for Markdown docs, Markdown slide decks (with present mode), and Excalidraw boards.
- Stateful storage: `storage` capability (`shared` and `personal` KV namespaces, 5 MiB default cap) over the `MessageChannel` bridge, quotas, signed-in enforcement, fenced `curio_storage_read`, and opt-in `curio_storage_write`.
- Anchored comments and agent loop: anchored threads, selection-bound pending edit request queue, MCP resource subscriptions (`notifications/resources/updated`), and rate-capped (60/hr) agent auto-reply.
- Auth and ergonomics: `curio login` (PKCE + device flow) plus human CLI subcommands (`curio list`, `get`, `share`) in `curio-mcp`, remote MCP OAuth 2.1 discovery, MCP elicitation for inline `HL-2` confirmations, `curio_restore`, `curio_fork`, folders/starring/tags, uploaded image assets with re-encoding/scanning, and the no-network export worker (PDF, DOCX, PPTX, XLSX, PNG, bulk zip).

### Phase 3: Extensibility and enterprise (demand-driven)

- External identity & gateway auth plugin system (`AUTH-6`): `CurioIdentityPlugin` interface with built-in `tailscale` (`WhoIs` / `tailscale serve`) and `gateway-assertion` (Aperture / JWKS JWT / tagged gateway peer) adapters, external ESM plugin loader, dual MCP auth (`curio_token` + gateway), and zero-SMTP grant auto-activation.
- Provider-agnostic `ai.complete` bridge (OpenAI-compatible / BYOK, per-viewer token budgets).
- View-time MCP `connectors` bridge with publish-time verification and per-action viewer consent.
- Local and SCIM groups, time-based retention automation with legal hold, embeddable public artifacts (`frame-ancestors` allowlist), S3 asset offload, Helm chart, and publish-time secret scanning.

## 10. Resolved decisions

1. Markdown WYSIWYG library: **TipTap** (ProseMirror ecosystem with mature Yjs bindings for Phase 2 co-editing).
2. React JSX transpilation path: **Server-side on publish** so the browser only executes plain JS and syntax errors are caught immediately during the agent tool call.
3. Patch format preference: **Search-and-replace blocks only** in `curio_patch` for higher first-try LLM accuracy and a simpler parser/error surface.
4. Default storage cap: **5 MiB per namespace** (`MAX_STORAGE_BYTES`) as a safer default for self-hosted SQLite/Postgres installs.
5. Agent write access to storage: **Include opt-in `curio_storage_write` in Phase 2** (scope `curio:storage_write`, `destructiveHint: true`, enforcing ST-4 role checks and audit logging) alongside `curio_storage_read`.
6. Human CLI: **Include `curio list`, `curio get`, and `curio share` subcommands** in `curio-mcp` in Phase 2 alongside `curio login` for scriptable terminal workflows outside an agent.
7. Backend runtime & framework: **TypeScript + Node + Hono**, with `esbuild` for server-side JSX/TSX transpilation on publish.
8. Database layer: **Drizzle ORM** supporting both SQLite and Postgres 16.
9. Frontend stack: **React + Vite + Tailwind CSS + Radix primitives** (with TipTap for Markdown editing).
10. Repository layout: **`pnpm` monorepo** (`apps/server`, `apps/web`, `packages/curio-mcp`, `packages/shared`).
11. Pre-share checks: **run in the reviewer's own browser**, against the exact version's render document in sandboxed desktop and mobile previews, with no server-side headless browser and no reviewer install. Findings store enums and positions only, reach agents through `curio_get include_checks`, and never gate sharing.
12. Review handoffs: **extend the Inbox, comments rail, and Proposals drawer** with an exact-item **Copy for agent** instead of a separate review workflow or an automatic agent dispatch; the copied prompt names the immutable version or base and fences all authored content.
13. Source tracking: **explicit, permission-checked pins** on exact source versions with exact diff links. Inferred dependency graphs and automatic rewrites are deferred.
14. Stale proposals: **reapply the original search-and-replace hunks exactly onto the current version as a new proposal linked to the untouched original**; report the first failing hunk by index and never force-merge. Proposals staged from whole content, and proposals that predate migration 0037, keep no hunks and are not reapplied. A failed proposal check is answered by an explicitly linked revision, not by editing the original.
15. Host previews: **negotiated, static-only MCP Apps** rather than executing artifact code in the host. A host that does not negotiate the extension keeps the unchanged tool result, and a future interactive mode needs its own security review.
16. Proposal comparison: **infer runtime use from the exact payloads as labelled heuristics**, show inherited declarations separately, and treat the immutable queued `privilege_changes` as the only authoritative privilege delta at approval.
17. Cross-agent handoff: **a metadata resource template, not a new tool**, so the 25-tool roster and every scope stay unchanged while a fresh agent can learn the exact version, outstanding work and relevant files.

## 11. Sources

- Claude Help Center: "What are artifacts and how do I use them?" (`support.claude.com/en/articles/17153992`), "Share artifacts" (`9547008`), "Artifacts admin guide for Team and Enterprise plans" (`16994751`), "Install an artifact as an app" (`18516354`), "Use artifacts with a keyboard or screen reader" (`17457950`).
- Claude Code docs: "Share session output as artifacts" (`code.claude.com/docs/en/artifacts`), "Choose a permission mode", "Configure permissions".
- Anthropic product posts: `claude.com/features/artifacts`, `claude.com/resources/articles/claude-powered-artifacts`, `claude.com/resources/articles/artifacts-in-claude-code`, `anthropics/skills` (`web-artifacts-builder`).
- Community analysis: Reid Barber ("Reverse engineering Claude Artifacts", June 2024), Simon Willison ("Claude: You can now publish, share, and remix artifacts", July 2024; "How Anthropic built Artifacts", August 2024; lethal trifecta framing).
- Protocols and hosts: MCP Specification (2025-06-18 Authorization and Elicitation, Tool Annotations blog March 2026), RFC 7636 (PKCE), RFC 8628 (Device Flow), RFC 9728 / RFC 8414, pi (`docs/mcp.md`), opencode (`opencode.ai/docs/mcp-servers`), Codex (`codex mcp add`).

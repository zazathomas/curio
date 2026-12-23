# Curio Concepts

The vocabulary the rest of the documentation assumes: what an artifact is, how versions, proposals, and grants relate, what agents can and cannot do, and how the sandbox keeps user-authored code away from your session. Each section links to the guide that goes deeper.

## Table of Contents

- [Artifacts & Formats](#artifacts--formats)
- [Versions, Diffs & Retention](#versions-diffs--retention)
- [Library, Folders, Templates & Backlinks](#library-folders-templates--backlinks)
- [Access: Roles, Grants, Groups & Public Links](#access-roles-grants-groups--public-links)
- [Review Loop: Comments, Edit Requests & Proposals](#review-loop-comments-edit-requests--proposals)
- [Visual Inspection](#visual-inspection)
- [Agents, Scopes & Human Confirmations](#agents-scopes--human-confirmations)
- [The Sandbox & Capabilities](#the-sandbox--capabilities)
- [Identity, Audit & Compliance](#identity-audit--compliance)

---

## Artifacts & Formats

An **artifact** is one self-contained piece of work with a stable URL (`/a/<slug>`) and a `curio://<slug>` resource URI. It keeps its source format, so a human can open it in the browser, edit it directly, and hand it back to any agent.

Supported types: Markdown, Markdown slides (`---` separated), HTML (single file or bundle with `index.html`), React (`App.tsx`, transpiled server-side), Excalidraw, SVG, Mermaid, code with a `language`, CSV, JSON, plain text, and task boards (`application/vnd.curio.board+json`). Vendored libraries (React, Recharts, D3, Chart.js, Mermaid, KaTeX, Tailwind, and more) resolve offline through an import map; external CDN requests are blocked. See [What can you build with Curio?](use-cases.md) and the [artifact authoring reference](../packages/curio-mcp/references/authoring.md).

## Versions, Diffs & Retention

Every publish creates an immutable **version** (`/a/<slug>/v/<n>`). Agents patch with search-and-replace hunks against a `parent_version`; a stale parent returns `409` with `current_version` and a unified diff so the agent can rebase instead of overwriting. Versions keep a rolling cap (default `25`, configurable `1–100` per artifact via the UI or `curio_set_governance`; operator policy above `100` resolves to `100`). Pruning removes automatic snapshots and scheduled refreshes before ordinary versions, then protected versions (pinned source, open-proposal base, named person version), keeping the newest undo window last. Nothing is pruned while `legal_hold` is on, which also refuses any lower limit that would delete versions. `curio_restore` republishes an earlier version as a new one; `curio_fork` copies an artifact into your library with lineage.

Operators can set a server-wide retention sweep (`RETENTION_DAYS`) and a restore grace period for soft deletes (`RETENTION_PURGE_GRACE_DAYS`). See [Configuration](configuration.md#retention-secret-scanning--embedding).

## Library, Folders, Templates & Backlinks

Click a card’s cover or title to open it. Choose **Needs review** to see private artifacts with open changes you can merge in the current scope. The review link opens the proposals drawer. The library shows the latest change note and client when available. A live-room count reflects connections on the serving replica when the list loaded.

- **Folders** are a nested tree with drag-and-drop organization. Access inherits: a user's effective role on an artifact is `max(direct grant, folder grant, group grant)`.
- **Templates**: any artifact can be published as a categorized organization template. `curio_list(scope: "templates")` lists the ones you can read; a human instantiates one from the gallery and the copy records `forked_from`.
- **Backlinks**: publishing `curio://<slug>` or `/a/<slug>` text indexes a reference. The target's Inspect drawer shows "Referenced by" only for sources the viewer can read, so private artifacts never leak titles, slugs, or counts.

### Touch and tablet controls

Curio uses larger controls when a touchscreen is available, even if a keyboard or mouse is attached. Rotating the tablet or resizing a split-screen window changes the layout without starting a new session.

- **Library:** Tap a cover to open it. Press and hold it to open the same actions as the three-dot button. Use **Move to folder** to file an artifact or **Move folder to…** to organize folders without dragging.
- **Proposals:** Swipe left on the comparison strip for Proposed or right for Base. You can also tap the labelled buttons. Touches inside a preview still go to the artifact.
- **Slides:** Swipe across a slide to go forward or back. The editor accepts swipes on the preview, not the Markdown source. Prev and Next still work.
- **Boards:** Drag the grip on an editable card. Hold it near the left or right edge to scroll across columns. To move without dragging, tap the card and choose **Status**. Swipe elsewhere to scroll the board.
- **Editing:** The Markdown selection toolbar sits above the keyboard. Wide CSV grids scroll independently. Excalidraw keeps its own drawing, pen and zoom gestures.

## Access: Roles, Grants, Groups & Public Links

Roles, from least to most privileged: **viewer**, **contributor** (can comment and submit proposals), **editor**, **co-owner**, **owner**. Grants are made to emails, verified aliases, folders, or groups, optionally time-bounded (`expires_in_hours` / `expires_at`); sharers can also explicitly choose unlimited duration (`expires_at: null` / `expires_in_hours: null`, or **Unlimited** in the Share dialog) when access should not auto-expire. Omitting expiry uses the standard invite window (`INVITE_EXPIRY_DAYS`). Expired grants stop at read time and their live streams are closed by the sweeper.

Groups can come from local management, SCIM, plugins, or OIDC group claims. When `OIDC_GROUP_PATTERNS` is configured in `oidc` or `hybrid` mode, each sign-in syncs the IdP's group claim through an allowlist of case-insensitive glob (`curio-*`, `*`/`?` only) and `/regex/[i]` patterns. Claim values must pass Curio's strict group name rule (`^[a-z0-9][a-z0-9 _.-]{0,63}$/i`); invalid names are skipped silently without logging the raw value. Matching groups are auto-created with `source: "oidc"`, before the session is created, so a group share works on first login; operators can also pre-create `oidc` groups in `/admin`. Groups dropped by the IdP lose their OIDC memberships on the next login and their live streams close immediately. OIDC sync never touches `local`, `scim`, or `plugin` groups or memberships.

If you’re already signed in, open **Shared with me** or follow the artifact URL. Curio matches new invitations against your primary email and verified aliases. An open Shared tab refreshes automatically when access changes. You don’t need to sign out or redeem a second sign-in link.

An email invite creates a **pending grant** and tells the recipient one of two ways. In `magic_link` deployments they get a single-use sign-in link; in `oidc` and `plugin` deployments they get a link-less notice and the grant activates on their first SSO sign-in; `hybrid` deployments pick per domain (`POLICY_SSO_DOMAINS`). Agents always send the policy default. Each session records which path signed it in, visible under **Settings → Active sessions**, and pinning a domain to SSO signs out its existing magic-link sessions and drops verified aliases in it. Revoking a session also closes the live streams it opened. See [Invite Delivery](authentication.md#invite-delivery-magic-link-or-sso-notice).

**Share** distinguishes direct invitations from inherited folder access, workspace templates and public links. If access cannot be verified, retry before making changes. On smaller screens, expand **Advanced access controls** for owner settings. Editors can invite people up to editor when policy allows it.

A **public link** lets anonymous visitors see the current version only. Enabling one hides comments, and anonymous visitors never get storage, `ai.complete`, or connectors. Public links can be disabled server-wide (`POLICY_PUBLIC_LINKS`), and `EMBED_FRAME_ANCESTORS` controls which origins may embed them. Unauthorized requests return uniform denials that do not reveal whether an artifact exists.

See [Human Confirmations & Proposal Lock](agents.md#human-confirmations-hl-2--proposal-lock) for how agent-initiated sharing is gated.

## Review Loop: Comments, Edit Requests & Proposals

In **Proposals**, switch between **Base**, **Proposed** and **Both** for HTML and React, or choose **Changes** for the source diff. Phones start on **Proposed**. Use **Expand comparison** to make more room. If the comparison fails, retry it before merging. A rejected change is listed under **Rejected** even when opened from a direct link.

- **Comments** are threaded, support `@email` / `@group` / `@agent` mentions and reactions, and can be anchored to a Markdown range, code line, CSV cell, slide, Excalidraw element, or board card. Content returned to agents is wrapped in `<untrusted_*>` fences.
- **Edit requests** and "Send to agent" queue work for an agent; subscribed MCP hosts receive `notifications/resources/updated`.
- **Proposals** are staged edits that run the full publish pipeline (validation, secret scanning) on submission and again on merge. By default editors and agents publish directly; turning on **Require proposals for edits** (`agent_proposal_lock`, browser-only) routes non-owner and agent writes into the review queue, where an owner or co-owner merges or rejects them. Over MCP, `curio_propose`, `curio_proposals_list`, `curio_proposal_merge`, and `curio_proposal_reject` cover the same loop. A reviewer can also preview a proposal's exact base and staged output in the sandbox and record startup findings on the proposal alone — never on a published version. When the artifact moves past a proposal, `curio_proposal_reapply` (or the drawer) applies its original search-and-replace hunks onto the current version as a new linked proposal; a fix for a failed proposal check is a revision that names the failed one with `revises_proposal_id`. Nothing in that loop publishes or force-merges anything.
- **Live viewing**: Keep the latest artifact open to follow changes. Signed-in readers with access can see Markdown, slide and Excalidraw edits as the room autosaves, usually within a second. The live label means those edits aren’t a published version yet. Pinned links and anonymous public views show only published content. CSV and other formats update when saved.
- **Co-editing**: On Markdown, slides and Excalidraw, **Edit** joins the Yjs room over `/ws/collab/:slug`. A revoked grant disconnects the editor within a second. CSV and raw-source drafts stay local until saved.
- **Task boards** add 3-way card/column merge and card-anchored threads. See [Multi-Agent Task Board Workflow](multi-agent-workflow.md).

## Visual Inspection

When an operator enables `INSPECTION_ENABLED` and runs the isolated offline inspection worker, an authorized agent or editor can call `curio_inspect` for an exact published version, a proposal side (`base` or `staged`), or an ephemeral draft (which creates no version). It returns bounded native MCP screenshots and untrusted diagnostics pinned to exact content hashes; it never returns a pass/fail verdict, never persists images, and never grants real capabilities or network access to the rendered page. Drafts need write authority; published artifacts/proposals need read/review access and the opt-in `curio:inspect` scope on agent credentials.

Inspection is separate from **Checks** (the reviewer's own browser startup check) and from exports, shares and proposals. It is off by default and can be disabled without changing existing tools or data. A published version pair may be compared with deterministic pixel metrics and an overlay/side-by-side image, but those are observations for a reviewer or multimodal agent, not a guarantee for other browsers or devices. See [Visual inspection](agents.md#visual-inspection-curio_inspect) and [Offline worker deployment](deployment.md#opt-in-visual-inspection-worker).

## Agents, Scopes & Human Confirmations

Agents connect over MCP (Streamable HTTP at `/mcp`, or the `curio-mcp` stdio connector) with an API token or OAuth 2.1 login. Every credential carries **scopes** (`curio:read`, `curio:write`, `curio:export`, `curio:comment`, `curio:share`, `curio:delete`, `curio:storage_write`, opt-in `curio:inspect`, and operator-only `admin`), optionally restricted to specific artifacts. Tools whose scope is missing do not appear in `tools/list`, and every call enforces both the credential's scopes and the caller's effective artifact role. REST and MCP share one service layer, so the two surfaces behave identically.

Risky agent actions, such as sharing with external people, enabling a public link, deleting an artifact other people can access, or adding a privileged capability to a shared artifact, create a **pending confirmation** (24-hour TTL) that only a signed-in human can approve, or prompt inline when the MCP host supports elicitation. Agents can never approve their own actions. See [Agent & MCP setup](agents.md) and [Always-on agents](always-on-agents.md).

## The Sandbox & Capabilities

User-authored HTML and React never execute on `BASE_URL`. They render on a separate `RENDER_ORIGIN` (or in a `srcdoc` iframe when none is configured) inside `<iframe sandbox="allow-scripts">`, never `allow-same-origin`, with a CSP of `default-src 'none'` and `connect-src 'none'`, no cookies, and no parent DOM access. The parent transfers a dedicated `MessageChannel` port on load and validates every message against the version's declared capabilities and the live deployment policy.

**Capabilities** are opt-in per version and gated by operator policy:

| Capability | What it enables | Consent |
|---|---|---|
| `downloads` | `window.curio.download(name, data, mime)` | none |
| `storage` | Per-artifact KV in `shared` or `personal` mode, with `onChange` for zero-reload updates | per viewer |
| `ai.complete` | Proxied OpenAI-compatible completions with daily token quotas and no prompt logging | per viewer |
| `connectors` | Operator-allowlisted read-only MCP tools, optionally on a refresh schedule | per action |

Artifacts expose no `artifact_id` to iframe JavaScript. See [Building Live Artifacts](live-artifacts.md) and [Origin & Sandbox Isolation](production-readiness.md#origin--sandbox-isolation).

## Identity, Audit & Compliance

- **Authentication modes**: `local` (loopback dev), `magic_link`, `oidc`, `hybrid`, and `plugin` (Tailscale `WhoIs`, `tailscale serve`, gateway assertions, or a custom ESM module). Magic links are redeemed only by `POST /auth/verify`, so link scanners cannot consume them. See [Authentication & Identity Modes](authentication.md).
- **Groups, OIDC claims & SCIM 2.0**: `/scim/v2/Users` and `/scim/v2/Groups` with immediate revocation on deactivation or group removal; `oidc`/`hybrid` deployments can also sync pattern-filtered OIDC group claims (`OIDC_GROUP_CLAIM`, `OIDC_GROUP_PATTERNS`, optional UserInfo fallback) into `oidc`-sourced groups. See [OIDC Group Claims](authentication.md#oidc-group-claims).
- **Audit log**: every row carries `prev_hash = SHA-256(previous row)` written inside a serialized transaction; rows are never updated or deleted, and `/api/v1/admin/audit/verify` checks the chain. See [Hash-Chained Audit Log & SIEM Export](monitoring.md#hash-chained-audit-log--siem-export).
- **Secret scanning** runs at publish time (`SECRET_SCAN_MODE`) and never echoes the matched secret. **Assets** are sniffed by magic bytes, re-encoded, and block external sharing until scanned clean. **Exports** run in a no-network worker with timeouts, memory caps, and spreadsheet formula neutralization.
- **Logs and emails** never contain artifact bodies, raw tokens, session cookies, storage values, or prompts.

See [Reporting a vulnerability](../SECURITY.md) for the disclosure process.

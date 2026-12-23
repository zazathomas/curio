# AGENTS.md — Curio Engineering Guide

This file guides coding agents working in this repository. Read `docs/PRD.md` for product requirements and exact MCP/API/security contracts.

---

## 1. Repository Orientation

- **Product**: **Curio** — a self-hostable, multi-agent artifacts platform (`curio-mcp`, 26 `curio_*` MCP tools, `curio://` resources & subscriptions, `window.curio` sandbox bridge, `application/vnd.curio.*` MIME types).
- **Stack**: `pnpm` TypeScript monorepo (strict ESM):
  - `apps/server` — Node 22 + Hono (REST `/api/v1/*`, Streamable HTTP `/mcp`, OAuth 2.1 `/oauth/*`, SCIM 2.0 `/scim/v2/*`, SSE, Yjs WebSocket rooms `/ws/collab/:slug`, `RENDER_ORIGIN` host, `AUTH-6` identity plugins, Drizzle ORM for SQLite & Postgres 16, `esbuild` server-side TSX transpiler).
  - `apps/web` — React 19 + Vite + Tailwind CSS + Radix UI + TipTap (Yjs collaborative Markdown) + Markdown slides (Marp-compatible `---` syntax, rendered in-app) + Excalidraw + CSV grid.
  - `apps/export-worker` — No-network sandboxed export worker (headless Chromium PDF, DOCX, PPTX, formula-safe XLSX, PNG, ZIP).
  - `apps/inspection-worker` — Opt-in no-network offline Chromium worker for `curio_inspect` captures, scenario replay and pixel comparisons.
  - `packages/curio-mcp` — Node 18+ stdio MCP connector (`npx -y curio-mcp`), OAuth 2.1 `login` + human CLI (`list`, `get`, `share`), and portable `SKILL.md`.
  - `packages/shared` — Zod schemas, MIME constants, role/scope matrices, search-and-replace patch engine, diff helper, export/anchor/slide helpers, UTF-8/path validators.
  - `charts/curio` — Hardened Kubernetes Helm chart (server, no-egress export worker, dual-host ingress, optional Tailscale native sidecar).
- **Standard commands**:
  - `pnpm typecheck` — TypeScript check across all workspaces.
  - `pnpm lint` — ESLint check across all workspaces.
  - `pnpm test` — Vitest unit & integration suite (SQLite by default; Postgres 16 when `TEST_DATABASE_URL` is set).
  - `pnpm test:e2e` — Playwright browser E2E & sandbox security suite.
  - `pnpm build` — Build shared, vendor bundle, web SPA, server, export-worker, and `curio-mcp`.
  - `./scripts/helm-verify.sh` — Lint and render `charts/curio` with hardened security assertions.

---

## 2. Non-Negotiable Security Rules

Never weaken, bypass, or defer these controls—not even temporarily for dev convenience:

1. **Origin & Sandbox Isolation (`RD-2`, `RD-3`)**
   - Never serve user-authored executable `text/html` or unsanitized `image/svg+xml` inline on `BASE_URL`.
   - Always render HTML/React inside `<iframe sandbox="allow-scripts">` — **never** add `allow-same-origin`, `allow-top-navigation`, or `allow-popups-to-escape-sandbox`.
   - When `RENDER_ORIGIN` is configured, requests to `RENDER_ORIGIN` may **only** hit render/vendor/asset routes (`/r/*`, `/vendor/*`, `/assets/*`), must require short-lived HMAC render tokens for `/r/*`, must never expose `/api/*`, `/auth/*`, or `/mcp`, must stay outside plugin/gateway auth, and must never set session cookies.
   - When `RENDER_ORIGIN` is unset (single-hostname fallback), inject rendered HTML via `<iframe sandbox="allow-scripts" srcdoc="...">`. Raw download routes must always set `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.
   - Default render CSP must keep `default-src 'none'` and `connect-src 'none'` (expanding `script-src`/`style-src`/`img-src`/`font-src` only when `CDN_ALLOWLIST` is configured, and `frame-ancestors` only for public artifacts with `embed_enabled = true` under `EMBED_FRAME_ANCESTORS`).

2. **Opaque-Origin `MessageChannel` Bridge (`RD-6`, `RT-1`–`RT-7`)**
   - A `sandbox="allow-scripts"` iframe without `allow-same-origin` has an opaque `"null"` origin. **Never** validate bridge messages with `event.origin === RENDER_ORIGIN`.
   - Transfer a dedicated `MessageChannel` `port2` on iframe `load` via `postMessage({ type: "curio:init" }, "*", [port2])` and send all capability calls exclusively over that port.
   - Validate every bridge message with Zod in the parent frame, enforce the version's declared `capabilities` and live deployment policy, require per-viewer consent (`RT-4`) for `storage`/`ai.complete` and per-action consent for `connectors`, and never expose `artifact_id` to iframe JS.

3. **Scanner-Safe Magic Links, SSO-Only Invites & OAuth 2.1 (`AUTH-2`, `AUTH-7`, `AI-3`)**
   - `GET /auth/verify?token=...` must **never** mutate database state or consume the token. Only `POST /auth/verify` atomically redeems it, rotates the session ID, and redirects.
   - A magic link must never stand in for the IdP. In `oidc`/`plugin` modes `issueMagicLink` refuses `signin`/`invite` purposes and invites go out as link-less `sso` notices; addresses in `POLICY_SSO_DOMAINS` never receive a magic link in any mode. `POST /auth/verify` must re-check both rules at redeem time and refuse with `sso_required` **without consuming the token**. Only `alias` verification stays available in SSO-only modes (never for SSO-only domains).
   - Invite `delivery` is resolved once, in `SharingService.invite`, from the auth-mode ceiling (`inviteDeliveryCeiling`) and `POLICY_SSO_DOMAINS`. Agents may never request a non-default delivery (`403 invite_delivery_override_denied`, raised **before** any `HL-2` row is queued); humans only under `POLICY_INVITE_DELIVERY_OVERRIDE=true`. `identityPlugin.notify` must receive the artifact URL, never a sign-in token.
   - Adding a domain to `POLICY_SSO_DOMAINS` must reconcile existing state: revoke live `auth_method = 'magic_link'` sessions whose primary email is in the domain, drop verified `user_aliases` in the domain, audit each (`policy.sso_sessions_revoked`, `policy.sso_alias_removed`), and close the affected live streams. Never sweep sessions with a NULL (pre-`0032`) `auth_method`.
   - `POST /oauth/authorize` must validate `client_id` and `redirect_uri` before emitting any redirect (including `deny` and error paths) and reject cross-origin `Origin` headers.
   - Replaying any rotated OAuth refresh token must immediately revoke the entire `family_id` and write a high-severity audit entry.

4. **MCP Scope Hiding, Role Intersection & REST Parity (`AI-3`, `AC-5`)**
   - `tools/list` must omit any tool whose required `curio:*` scope is missing from the calling credential.
   - Every `tools/call` and every agent-authenticated `/api/v1/*` request must enforce **both** credential scopes (including `artifactScope` restrictions) and effective artifact role (`max(direct, folder, group)`).
   - Only operator accounts may mint `admin`-scoped tokens, and operator routes require `user.isOperator && (via !== 'agent' || scopes.includes('admin'))`.

5. **Server-Side `HL-2` Confirmations & Anti-Self-Approval (`HL-2`–`HL-4`, `AUTH-6`)**
   - Policy-gated agent shares, agent public-link enablement, agent delete on an artifact with other grantees, and adding privileged capabilities to a shared artifact must create a `pending_actions` row (24h TTL) — or use inline MCP elicitation when supported — instead of executing immediately.
   - Agents may never approve or deny `pending_actions` (`actor.via === 'web'` required). Under cookie-less plugin auth, approval requires `Sec-Fetch-Site: same-origin` plus the matching confirmation `code`.
   - Tripping `HL-4` rate limits must throw `429 rate_limited` (never fall through to immediate execution).

6. **WebSocket Co-Editing, Assets, Exports & Prompt-Injection Fencing (`ED-2`, `CM-7`, `EX-2`, `ST-6`, `CO-4`)**
   - WebSocket upgrades on `/ws/collab/:slug` must strictly check `Origin === BASE_URL`, authenticate via `HttpOnly` session cookie only (ignore query tokens), cache grants for at most 60 s, re-check per batch, and disconnect/downgrade within 1 second on revocation.
   - Every session-backed live stream (SSE `/api/artifacts/:slug/events`, Yjs collab, `/api/v1/agents/events`) must subscribe with its `sessionId`, and every path that revokes a session (Settings, `POLICY_SSO_DOMAINS` sweep, SCIM/operator deactivation) must call `broker.sessionRevoked(userId, sessionId | null)` so those streams close on every replica. Token-, plugin-, and anonymous streams carry `sessionId: null` and must never be matched.
   - Wrap user-entered data returned to agents (`curio_storage_read`, `curio_comments_list`, `include_pending`) in explicit `<untrusted_*>` delimiters.
   - Sniff uploaded image MIME types by magic bytes, re-encode with `sharp` (or sanitize SVG), and block external sharing/public links while any asset has `scan_state !== "clean"`.
   - Run exports in the no-network worker with hard timeout/memory caps, neutralize spreadsheet formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`), and enforce fixed safe ZIP paths.

7. **External Auth Plugins, AI Proxy, Secret Scanning & Legal Hold (`AUTH-6`, `RT-6`, `CM-8`)**
   - Never trust plain identity headers outside verified perimeters (loopback/Unix socket, `TRUSTED_PROXY_CIDRS`, or Tailscale `WhoIs` `TRUSTED_GATEWAY_TAGS`). Plugin-authenticated `/mcp` requests are always forced to `via: "agent"` with an explicit scope ceiling.
   - `ai.complete` must reject anonymous visitors, disable upstream tool use, enforce `USER_DAILY_TOKENS`, and never log prompts, completions, or BYOK keys.
   - Publish-time secret scanning must never echo raw secrets into responses, logs, or audit rows. Retention sweeps must never touch artifacts with `legal_hold = true`.

8. **Opt-in Visual Inspection Isolation (`AI-16`)**
   - `INSPECTION_ENABLED` defaults to `false`; `curio_inspect` requires the explicit `curio:inspect` scope, live effective artifact role (plus write authority for ephemeral drafts, which create no version), and denies public links. Re-check scope, credential/session liveness, permission and exact source digest before returning pixels; never substitute live content for a pruned proposal base.
   - Keep the inspection worker separate and offline: non-root, read-only container, no credentials/DB, deny-all NetworkPolicy/`network_mode: none`, Chromium sandbox enabled (no `--no-sandbox` or privileged container). Incompatible hosts must fail closed with `isolation_unavailable`. Render inside an opaque-origin `sandbox="allow-scripts"` document with strict CSP, no external network/navigation, arbitrary JS/selectors/URLs rejected, capabilities disabled, and outputs bounded/validated against the pinned job.
   - Never persist screenshots or diagnostics; logs and the `artifact.inspected` audit row carry metadata only. Optional stored summaries must stay sanitized (enums, bounded counts, ids, SHA-256 digests; max 4 per exact version/hash, 30-day TTL) and inspection must remain separate from browser checks, exports, proposals and share outcomes. Never present `ok`/comparison metrics as a pass/fail verdict.

9. **Zero Leakage, Non-Enumeration & Hash-Chained Audit Log (`AC-8`, `EM-3`, `AD-3`)**
   - Never log artifact bodies, raw API tokens, magic link tokens, session cookies, storage values, or prompts. Emails must never contain artifact content, raw tokens, or tracking pixels.
   - Unauthorized artifact requests must return uniform `403`/no-access responses without leaking titles or existence.
   - Every `audit_log` insert must compute `prev_hash = SHA-256(previous_row)` inside a serialized transaction. Never update or delete `audit_log` rows; in production Postgres, connect the app as a least-privilege role (`INSERT`/`SELECT` only on `audit_log`) and run migrations via `DATABASE_MIGRATE_URL`.

---

## 3. Architecture & Coding Best Practices

- **Single Service Layer (`AI-8`)**: Put all business logic in `apps/server/src/services/*`. REST routes (`routes/api.ts`), MCP tool handlers (`routes/mcp.ts`), and SCIM routes (`routes/scim.ts`) must call the same service functions—never duplicate validation, authorization, or DB writes in route handlers.
- **Portable Drizzle Repository (`apps/server/src/db/`)**:
  - Support both **SQLite** (`better-sqlite3`) and **Postgres 16** (`pg`) cleanly behind `apps/server/src/db/repo.ts`.
  - Use text UUIDs (`crypto.randomUUID()`), integer epoch-ms timestamps, and JSON text columns across both dialects.
  - Keep all migrations purely additive in both `migrations/sqlite/` and `migrations/pg/`.
- **Strict TypeScript & Zod Boundaries**:
  - Validate every HTTP request body/query, MCP tool input, env var, and `MessageChannel` payload with Zod schemas from `packages/shared`.
  - Avoid `any` and unsafe casts on untrusted input.
- **Actionable Errors (`AI-7`)**:
  - Size-cap and version-limit errors must name both the configured limit and observed value.
  - UTF-8 / UTF-16LE BOM, secret-scan, and `esbuild` JSX/TSX errors must include `line` and `column` (and `file` for bundles).
  - `409 Conflict` on stale `parent_version` must include `current_version` and the unified diff from `parent_version` to `current_version`.
  - `curio_patch` mismatches must fail atomically and include nearby candidate lines (for 0 matches) or matching line numbers (for >1 matches).

---

## 4. Curio-Specific Pitfalls to Avoid

- **Audit Chain Forking Under Concurrency**: Serialize `audit_log` writes with `BEGIN IMMEDIATE` (SQLite) or `pg_advisory_xact_lock` (Postgres).
- **`esbuild` + Import Map Mismatch**: Mark vendored bare specifiers (`react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`, `lucide-react`, `recharts`, `d3`, `chart.js`) as `external` so they resolve via `<script type="importmap">` at runtime, while bundling relative `./` imports.
- **Offline Vendored Libs Drift**: Always verify rendered artifacts in Playwright with all non-localhost network requests aborted.
- **Vendored URLs Must Change With Their Bytes**: pages pin each `/vendor/*` file's SRI hash and browsers cache it as `immutable`, so always emit `versionedVendorPath(...)`. A stable URL breaks every React artifact for returning visitors after an upgrade, and tests with a fresh browser never notice.
- **Ambiguous `curio_patch` Replacements**: Never use `String.prototype.replace` blindly; always count occurrences and require **exactly one** match per search block.
- **Email Normalization & Aliases**: Always `.trim().toLowerCase()` emails on ingest and lookup, and match grants against `users.email`, verified `user_aliases.email`, folders, and groups.
- **Session Provenance (`AUTH-3`)**: `createSession` requires an explicit `authMethod` (`magic_link`, `oidc`, `local`); never default it. `GET /api/v1/sessions` returns it as `auth_method` and the Settings badge depends on it.
- **Invite Delivery Must Not Be Decided in a Route**: REST, MCP, and the `HL-2` executor all pass `delivery` through to `SharingService.invite`; the executor re-validates it as `via: 'agent'` so a policy change between queueing and approval fails closed. Keep `resolveDelivery` the only place that interprets the ceiling, `POLICY_SSO_DOMAINS`, and `POLICY_INVITE_DELIVERY_OVERRIDE`.
- **Policy Env Keys Live in Four Places**: a new `POLICY_*` key needs `config.ts`, `PolicyValues`/`POLICY_KEYS`/`envPolicy`, `policyUpdateSchema` in `packages/shared`, the Operator → Policies page, **and** the container config (`charts/curio/values.yaml` + `templates/configmap.yaml`; both Compose files forward `CONFIG_ENV_KEYS` from `.env` through the `x-curio-optional-env` anchor, and `apps/server/test/compose-env.test.ts` fails when a key is missing, stale, or wrongly excluded). Run `./scripts/helm-verify.sh` after chart edits.
- **`AUTH_MODE=local` Exposure**: Refuse to start if `LOCAL_DEV_AUTO_LOGIN` is enabled on a non-loopback host unless `ALLOW_NON_LOOPBACK_LOCAL_AUTH=true`. Never trust `X-Forwarded-For`/`Host` for loopback checks—use real socket peer address.
- **Bundle Path Traversal**: Validate every key in `files` against `..`, leading `/`, `\\`, null bytes, drive letters, and URL/network prefixes before reading, storing, transpiling, or zipping.
- **Version Pruning Order & Forged Markers**: Automatic versions are identified only from server-owned fields — periodic collab snapshots (`created_via = 'collab'`, `created_by IS NULL`) and scheduled refreshes (`created_via = 'refresh-scheduler'`, a reserved name agents cannot supply) — never `change_note`. Pruning uses the one pure selector (automatic → ordinary → protected, newest undo window last) inside the locked artifact transaction, refuses lowering under `legal_hold`, and deletes only the confirmed `expected_versions` set.
- **SVG Sanitization Gaps**: Strip `<script>`, all `on*` attributes, `<foreignObject>`, `javascript:`/`data:` URLs, and external `href`/`xlink:href` (permit only `#fragment` refs).
- **Gallery Previews Come From Saved Pictures**: a thumbnail frame draws itself to pixels (`services/thumbnailCapture.ts`) and sends one bounded raster (`curio:thumbnail`), never markup; the host only ever shows it as an `<img>`. Pictures live in this browser's IndexedDB per account and must be erased on sign-out, session loss or account change (`setThumbnailOwner`). A page that cannot be redrawn faithfully must be refused so its card stays live. Never delay cards behind entrance animations.
- **Public Link Isolation**: Enabling a public link must immediately hide/disable comments (`CO-3`); anonymous visitors only ever see `current_version` and never get storage, `ai.complete`, or `connectors`.
- **Helm Sidecars**: Never use a regular `initContainer` to wait on a container in `containers:` (deadlocks pod startup); use Kubernetes 1.29+ native sidecars (`initContainers` with `restartPolicy: Always`).
- **Inspection Stays Separate From Checks**: `curio_inspect` and optional automated inspection summaries never write version/proposal browser-check rows, never gate merge/share/publish, and never expose images or artifact text through summaries or public links. Keep `include_inspection` independent from `include_checks` (absent by default) and keep summary storage content-free. Offline Mermaid inspection requires the vendored renderer's SVG (never a source-text fallback) and Excalidraw is a simplified projection; do not document those as full browser render parity or claim external host certification.
- **Proposals Stay Separate From Versions**: A proposal preview (`GET …/proposals/:id/render`) must serve only the exact base version or the exact staged payload behind a `proposal-render` token bound to the payload hash — never the live content in place of a pruned base, never any sandbox capability. Startup checks recorded on a proposal go to `edit_proposal_check_runs` only and must carry the rendered payload's `content_sha256`; they never touch version checks or share outcomes. Reapply must go through `Repo.insertReapplication` (artifact row lock, version re-check, eligibility re-check) with every hunk matching exactly once — never force-merge or modify the original. Measurement rows in `edit_proposal_check_outcomes` are deduplicated by `(proposal_id, kind)`; increment a counter only when that insert reports a new row. Full counter names such as `curio_<family>_<long suffix>` match the secret scanner's token rule, so docs write `curio_proposals_*_total` rather than the literal metric name.

---

## 5. Development & Verification Workflow

1. **Run full local checks before committing**:
   - `pnpm typecheck && pnpm lint && pnpm test`
   - `pnpm build && pnpm test:e2e`
   - `./scripts/helm-verify.sh` when touching `charts/curio/`.
2. **Verify Postgres 16 parity**: Whenever changing `apps/server/src/db/`, migrations, or `services/`, run `pnpm test:pg` (Docker required). It creates and removes a private Postgres 16 instance; no connection string or persistent database is needed. `pnpm test:sqlite` ignores any inherited `TEST_DATABASE_URL`.
3. **Test security invariants explicitly**: Every security rule in Section 2 must have a dedicated regression test.
4. **Keep commits and changes focused**: Avoid unrelated refactors, keep functions small and readable, and keep `docs/PRD.md`, `README.md`, `AGENTS.md`, and `packages/curio-mcp/SKILL.md` (+ `references/`) in sync with contract changes. `skills/curio/**` is a tested byte-for-byte mirror of `packages/curio-mcp/SKILL.md` and `references/`; copy both after every edit.

5. **Keep CI fast without dropping tests**: `vitest.config.ts` defines the `core` and `browser` projects, which together are every test (`core` excludes exactly the `browser` globs). New Chromium or worker-process suites belong in `BROWSER_TESTS`. New browser specs need an entry in `scripts/e2e-weights.json`; `e2e-shards.mjs` fails if any spec is unassigned, duplicated or unreported. In the `Dockerfile`, keep `prod-deps` built from the manifests alone so source changes never reinstall packages, and in `publish.yml` never tag an image before `verify` succeeds.

### Zee plans

Use the trusted project settings in `.pi/zee.json`. Leave plan-wide `taskCommands` empty and choose focused unit or integration tests in each task's `validationCommands`. Use `pnpm test:sqlite <test-file> ...` for focused suites: it rebuilds shared code before any test subprocess imports it. The pinned task gate compares against `ZEE_TASK_BASE`, runs affected review browser specs, and checks the docs bundle and skill mirror for docs changes. For UI changes outside that mapping use `pnpm exec playwright test e2e/<feature>.spec.ts` in the prepared worktree. Reserve full builds for the pinned final `pnpm test:e2e:sharded` gate. If a task specifically requires compiled output, declare that requirement and confirm it at plan review. Do not repeat the pinned final commands in the plan; add only checks specific to the request. Docker must be available to Pi before dispatch. If Zee pauses on that preflight, start Docker and run `/zee resume`.

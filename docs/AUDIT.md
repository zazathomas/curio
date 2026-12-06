# Curio engineering audit

- Audit date: 2026-12-06
- Tree audited: branch `zee/zee-20261206-005749-f4dc/audit-report` at commit `b63d996`, after the six fix merges listed in section 1
- Contract audited against: `AGENTS.md` section 2 (security rules) and `docs/PRD.md` revision 5
- Audience: maintainers deciding what to fix next, and operators assessing whether the build is safe to deploy

Severity scale used throughout: Critical (exploitable now, bypasses an `AGENTS.md` section 2 control with data exposure or privilege escalation), High (bypass of a section 2 control that needs specific preconditions), Medium (correctness or performance defect with user-visible impact, or a defense-in-depth gap), Low (hardening or hygiene with no direct exploit path), Info (doc drift, dead code, cosmetic).

## 1. Method and scope

The audit covered `apps/server`, `packages/shared`, `apps/web`, `apps/export-worker`, `packages/curio-mcp`, `charts/curio`, and the operator docs. Each `AGENTS.md` section 2 rule was traced from the route or service that is supposed to enforce it to the test that is supposed to prove it. Candidate defects came from an earlier scouting pass; this run re-read each one against the merged code before marking it fixed or open.

Six fix tasks were merged into this tree before the report was written:

| Task | Merge | Files changed |
|---|---|---|
| sandbox-asset-rendering | `72524a5` | `routes/api.ts`, `routes/render.ts`, `services/render.ts`, `services/standaloneHtml.ts`, `test/render-assets.test.ts` |
| svg-sanitizer-and-logger | `778f91e` | `logger.ts`, `services/sanitize.ts`, `test/logger-redaction.test.ts`, `test/sanitize-style.test.ts` |
| agent-authz-hardening | `f1e6423` | `index.ts`, `routes/mcp.ts`, `services/artifacts.ts`, `services/tokens.ts`, `test/authz-hardening.test.ts`, `test/capability-gate.test.ts`, `test/mcp.test.ts` |
| data-layer-perf | `c29fa01` | `db/index.ts`, `db/repo.ts`, migrations `0029` (both dialects), `services/{activity,admin,audit,comments,groups,mentions}.ts`, `test/data-layer-perf.test.ts` |
| web-bundle-splitting | `ca7c7e7` | `apps/web/src/App.tsx`, `apps/web/src/components/viewers/index.tsx`, `apps/web/vite.config.ts` |
| http-sse-hardening | `b63d996` | `index.ts`, `routes/{events,health}.ts`, `server.ts`, `services/broker.ts`, `test/http-sse-hardening.test.ts` |

What ran on this tree:

- `pnpm install --frozen-lockfile` and `pnpm --filter @curio/shared build`: clean.
- The seven regression files added or changed by the fix tasks: 7 files, 73 tests, all passing.
- Full `pnpm test` on SQLite: 98 files (96 passed, 1 failed, 1 skipped), 1,090 tests (1,087 passed, 1 failed, 2 skipped), 99 s. The single failure is an intermittent ordering bug introduced by the data-layer-perf merge (finding O-01).

What did not run: Postgres 16 parity (`TEST_DATABASE_URL`), `pnpm build`, `pnpm test:e2e`, `pnpm lint`, `pnpm typecheck`, and `./scripts/helm-verify.sh`. Postgres parity for the six merges is the first follow-up in section 6. No penetration test or load test was performed; performance findings come from reading query shapes, not from measurements.

## 2. Feature inventory

Paths are relative to the repository root. Server paths without a prefix are under `apps/server/src/`; test files without a prefix are under `apps/server/test/`. "Entry" is where a reader should start; it is not the only file involved.

| Group | PRD requirements | Entry point | Covering tests | Notes |
|---|---|---|---|---|
| CM content model | CM-1 to CM-8 | `services/artifacts.ts:1071` (`create`), `packages/shared/src/validation.ts` (UTF-8, BOM, path), `services/assets.ts:55` (`sniffMime`) | `artifacts.test.ts`, `assets.test.ts`, `version-limit.test.ts`, `transpile-imports.test.ts` | Version cap defaults to 5, not unlimited (see drift D-05). |
| LC lifecycle | LC-1 to LC-7 | `services/artifacts.ts:1874` (`update`), `:2099` (`patch`), `:3302` (`remove`), `:2596` (`fork`), `:2719` (`duplicate`) | `artifacts.test.ts`, `restore-fork.test.ts`, `duplicate.test.ts`, `artifact-expiry.test.ts`, `admin-and-confirm-guards.test.ts` | Purge grace is the live `RETENTION_PURGE_GRACE_DAYS` (default 7), not the 30 days in PRD LC-3 (D-05). |
| ED editing and collaboration | ED-1 to ED-4 | `routes/ws.ts:115` (upgrade), `services/collab.ts:389` (`connect`), `:34` (`COLLAB_GRANT_CACHE_MS`) | `collab.test.ts`, `markdown-collab.test.ts`, `ws-upgrade-hardening.test.ts`, `board-resilience.test.ts`, `e2e/collab.spec.ts` | |
| VS versioning | VS-1 to VS-5 | `services/artifacts.ts:1590` (`lostRace`, 409 with diff), `:2419` (`restore`), `packages/shared/src/diff.ts` | `artifacts.test.ts`, `rest-put-lock.test.ts`, `version-limit.test.ts`, `authz-hardening.test.ts:454` | |
| RD rendering and sandbox | RD-1 to RD-9 | `middleware/security.ts:63` (`buildRenderCsp`), `:130` (`hostGuard`), `routes/render.ts:265` (signed `/r/*`), `services/render.ts:891`, `services/transpile.ts:586`, `apps/web/src/components/SandboxFrame.tsx:434` | `render.test.ts`, `render-origin.test.ts`, `render-assets.test.ts`, `embed-s3.test.ts`, `e2e/sandbox.spec.ts` | Slides are not Marp or Reveal (D-02). |
| ST storage | ST-1 to ST-6 | `services/storage.ts:88`, `routes/mcp.ts:1472` (`curio_storage_read`) | `storage.test.ts`, `broker-and-storage-cap.test.ts`, `e2e/storage.spec.ts` | Value limit is 256 KiB, not the 64 KB in PRD ST-2 (D-05). |
| RT runtime capabilities | RT-1 to RT-7 | `services/artifacts.ts:1606` (`gateCapabilityChange`), `services/aiComplete.ts:88`, `services/connectors.ts:196`, `routes/events.ts:1` | `capability-gate.test.ts`, `ai-complete.test.ts`, `connectors.test.ts`, `e2e/ai.spec.ts`, `e2e/connectors.spec.ts` | |
| AI agent interface (MCP) | AI-1 to AI-9 | `routes/mcp.ts:175` (`IMPLEMENTED_TOOLS`), `:972` (`tools/list`), `:985` (`tools/call`), `:228` (`artifactScopeFailure`), `packages/shared/src/scopes.ts` | `mcp.test.ts`, `mcp-checklist-fixes.test.ts`, `mcp-probe-fixes.test.ts`, `mcp-probe-schema-fixes.test.ts`, `mcp-proposal-tools.test.ts`, `agent-authz.test.ts`, `authz-hardening.test.ts`, `elicitation.test.ts` | 24 tools are advertised (D-01). |
| AC access control | AC-1 to AC-8 | `services/sharing.ts:112` (`resolveAccess`), `:205` (`assertCan`), `:488` (`invite`), `:1051` (`setPublic`), `packages/shared/src/roles.ts` | `sharing.test.ts`, `agent-authz.test.ts`, `jit-grants.test.ts`, `folders.test.ts`, `groups.test.ts` | |
| AUTH authentication | AUTH-1 to AUTH-6 | `routes/auth.ts:218` (GET verify), `:234` (POST verify), `services/auth.ts:144` (`redeemMagicLink`), `routes/oauth.ts`, `services/oauth.ts:371`, `auth/plugins/*.ts`, `config.ts:327` | `auth.test.ts`, `local-auth.test.ts`, `oauth.test.ts`, `refresh.test.ts`, `refresh-resilience.test.ts`, `auth-plugins.test.ts`, `config.test.ts`, `local-test-user.test.ts` | No SAML; OIDC and gateway plugins only. |
| EM email | EM-1 to EM-3 | `services/email.ts:1` | `email.test.ts`, `sharing-email-dedupe.test.ts`, `notifications.test.ts` | |
| WEB web application | WEB-1 to WEB-8 | `apps/web/src/App.tsx:14` (lazy routes), `apps/web/src/pages/*.tsx`, `apps/web/src/components/viewers/index.tsx` | `apps/web/test/*.test.ts` (10 files), `e2e/web.spec.ts`, `e2e/ux-enterprise.spec.ts`, `branding.test.ts`, `ui-checklist-fixes.test.ts` | |
| CO comments | CO-1 to CO-4 | `services/comments.ts:482` (`list`), `:494` (`listPage`), `:582` (agent hourly cap) | `comments-pending.test.ts`, `mentions-reactions-activity.test.ts`, `agent-mentions.test.ts`, `comment-agent-name.test.ts`, `e2e/review-loop.spec.ts` | Same-millisecond ordering is random (O-01). |
| EX exports | EX-1 to EX-3 | `services/export.ts:239`, `services/standaloneHtml.ts:21`, `apps/export-worker/src/converters.ts:486`, `packages/shared/src/export.ts:143` | `exports.test.ts`, `apps/export-worker/test/converters.test.ts`, `apps/export-worker/test/export-checklist-fixes.test.ts`, `e2e/exports.spec.ts` | |
| AD policy, admin, audit | AD-1 to AD-4 | `services/policy.ts:196` (`get`), `services/admin.ts:140` (`offboard`), `:332` (`verify`), `services/audit.ts:53` (`recordAudit`), `:81`, `:131`, `routes/health.ts:88` | `audit.test.ts`, `audit-privileges.test.ts`, `admin-and-confirm-guards.test.ts`, `metrics-restore.test.ts`, `db-scalability-fixes.test.ts`, `data-layer-perf.test.ts`, `migrations.test.ts` | |
| HL human confirmation | HL-1 to HL-4 | `services/confirmations.ts:25` (TTL), `:334` (HL-4), `:418`, `:489`, `routes/mcp.ts:1706` (elicitation) | `capability-gate.test.ts`, `confirmations-deny.test.ts`, `elicitation.test.ts`, `admin-and-confirm-guards.test.ts`, `agent-authz.test.ts` | |
| Retention, legal hold, secret scan | CM-8, AD-3 | `services/retention.ts:85`, `:209` (`setLegalHold`), `services/secretScan.ts:106` | `retention-secrets.test.ts`, `artifact-expiry.test.ts`, `publish-warnings.test.ts` | |
| SCIM 2.0 | AUTH-6, AC-7 | `routes/scim.ts:1`, `services/groups.ts:145`, `:163` | `scim-groups.test.ts`, `groups.test.ts` | Member arrays are uncapped (O-03). |
| Helm chart | deployment | `charts/curio/templates/*.yaml`, `scripts/helm-verify.sh` | none in vitest; `./scripts/helm-verify.sh` | Not run in this audit. |
| curio-mcp CLI | AI-1, AI-3, AI-6 | `packages/curio-mcp/src/cli.ts`, `commands.ts`, `oauth-client.ts`, `proxy.ts` | `packages/curio-mcp/test/*.test.ts` (5 files) | |
| Bridge | RD-6, RT-1 to RT-7 | `apps/web/src/lib/bridge.ts:624` (MessageChannel), `:627` (Zod), `:401` (connector consent) | `e2e/sandbox.spec.ts`, `e2e/storage.spec.ts`, `e2e/ai.spec.ts` | Bridge logic is browser code; only Playwright exercises it. |

### Doc drift

| ID | Where | What the doc says | What the code does |
|---|---|---|---|
| D-01 | `AGENTS.md:9` | 19 `curio_*` MCP tools | `IMPLEMENTED_TOOLS` has 24 (`routes/mcp.ts:175`). Corrected in this run. |
| D-02 | `docs/PRD.md:11`, `:125`, `:301`, `README.md:294`, `AGENTS.md:12` | Slides use Marp/Reveal | `apps/web` depends on neither. Slides are split by `splitSlides` (`packages/shared/src/slides.ts:21`) and rendered by the Markdown viewer (`apps/web/src/components/viewers/index.tsx:617`) and the Yjs slide editor (`SlidesCollabEditor.tsx:114`). The `---` syntax is Marp-compatible, so the format description holds; the stack description does not. Left unchanged (PRD and README are out of scope here). |
| D-03 | `packages/shared/src/scopes.ts:1` | "23 tools" | The shared `TOOL_SCOPES`, `TOOL_ANNOTATIONS`, and `visibleTools` cover 23 and omit `curio_set_governance`; the server adds it locally (`routes/mcp.ts:166`, `:185`). See O-18. |
| D-04 | `docs/monitoring.md` section 3 | Lists the redacted log keys | The key set was widened in this run (`logger.ts:27` to `:64`) and logger bindings are now redacted too (`logger.ts:99`). The doc lists a subset. |
| D-05 | `docs/PRD.md` CM-8, LC-3, ST-2 | Version cap "default unlimited"; 30-day delete grace; 64 KB storage value | Cap defaults to 5 (`services/artifacts.ts:1726`, `packages/shared/src/schemas.ts:97`); grace is `RETENTION_PURGE_GRACE_DAYS`, default 7 (`config.ts:209`, `services/artifacts.ts:3341`); value limit is 256 KiB (`config.ts:178`). README already states the real values. |

## 3. Security-rule verification matrix

One row per rule in `AGENTS.md` section 2. "Verified" means the code path and a test were both found. "Fixed in this run" marks a defect that one of the six merges closed; the finding ID points at section 4.

### 2.1 Origin and sandbox isolation

| Rule | Status | Evidence |
|---|---|---|
| Never serve user-authored executable `text/html` or unsanitized `image/svg+xml` on `BASE_URL` | Verified | `index.ts:597` returns 404 on the render host for everything outside `/r/`, `/vendor/`, `/assets/`; the SPA fallback (`index.ts:740`) serves only the built `index.html`; signed SVG assets on direct navigation get `Content-Disposition: attachment` (`routes/render.ts:239`). Tests: `render.test.ts`, `render-origin.test.ts`, `render-assets.test.ts:280`. |
| Render only in `<iframe sandbox="allow-scripts">`; never add `allow-same-origin`, `allow-top-navigation`, `allow-popups-to-escape-sandbox` | Verified | `apps/web/src/components/SandboxFrame.tsx:197`, `:434`. Test: `e2e/sandbox.spec.ts` asserts the attribute. |
| `RENDER_ORIGIN` serves only `/r/*`, `/vendor/*`, `/assets/*`; `/r/*` needs short-lived HMAC tokens; no `/api/*`, `/auth/*`, `/mcp`; outside plugin auth; never sets cookies | Verified | `index.ts:599`, `:708`; `verifyRenderToken` at `routes/render.ts:270`, `:372`, `:409`; plugin resolution skips the render host (`middleware/auth.ts:278`). Tests: `render-origin.test.ts`, `render-assets.test.ts:406`. |
| Single-host fallback uses `srcdoc`; raw downloads always `attachment` + `nosniff` | Verified | `services/render.ts:891` (`buildRenderDocument`); `middleware/security.ts:204` (`attachmentHeaders`); `renderOriginOnly` 404s on the app host when no render origin is set (`middleware/security.ts:172`). Tests: `artifacts.test.ts`, `exports.test.ts`, `render.test.ts`. |
| Render CSP keeps `default-src 'none'` and `connect-src 'none'`; other directives widen only with `CDN_ALLOWLIST`; `frame-ancestors` only for public artifacts with `embed_enabled` under `EMBED_FRAME_ANCESTORS` | Verified | `middleware/security.ts:63` (`buildRenderCsp`); `routes/render.ts:187` (`frameAncestorsFor`) checks `POLICY_PUBLIC_LINKS`, `public`, and `embedEnabled` together. Tests: `render.test.ts`, `render-origin.test.ts`, `embed-s3.test.ts`, `security-audit-fixes.test.ts`. |

### 2.2 Opaque-origin MessageChannel bridge

| Rule | Status | Evidence |
|---|---|---|
| Never validate bridge messages with `event.origin === RENDER_ORIGIN` | Verified | `apps/web/src/lib/bridge.ts:626` handles `port1.onmessage`; no origin comparison exists in the file. |
| Transfer `port2` on iframe `load` via `curio:init` with target `*`; all calls over the port | Verified | `apps/web/src/lib/bridge.ts:468` (comment on opaque origin), `:734`. |
| Zod-validate every message; enforce declared capabilities and live policy; per-viewer consent for `storage` and `ai.complete`, per-action consent for `connectors`; never expose `artifact_id` to iframe JS | Verified | `bridge.ts:627` (`bridgeMessageSchema.safeParse`), `:401` to `:412` and `:591` (connector consent callbacks). Tests: `e2e/sandbox.spec.ts`, `e2e/storage.spec.ts`, `e2e/ai.spec.ts`. No unit test covers the bridge because it is browser code. |

### 2.3 Scanner-safe magic links and OAuth 2.1

| Rule | Status | Evidence |
|---|---|---|
| `GET /auth/verify` never mutates state or consumes the token | Verified | `routes/auth.ts:218` calls `peekMagicLink` (`services/auth.ts:138`). Test: `auth.test.ts:78`. |
| `POST /auth/verify` atomically redeems, rotates the session id, redirects | Verified | `routes/auth.ts:234`; `services/auth.ts:144`. Test: `auth.test.ts`. |
| `POST /oauth/authorize` validates `client_id` and `redirect_uri` before any redirect, including `deny` and error paths; rejects cross-origin `Origin` | Verified with a low defect | `routes/oauth.ts:322` runs `validateRedirect` before the first redirect at `:339`. A missing `Origin` header is tolerated (`routes/oauth.ts:108`) and `response_type` is not re-checked on POST (O-10). Test: `oauth.test.ts`. |
| Replaying a rotated refresh token revokes the whole `family_id` and writes a high-severity audit entry | Verified | `services/oauth.ts:371` to `:452` (`revokeRefreshFamily`, `severity: 'high'` at `:438`). Tests: `oauth.test.ts`, `refresh.test.ts`, `refresh-resilience.test.ts`. |

### 2.4 MCP scope hiding, role intersection, REST parity

| Rule | Status | Evidence |
|---|---|---|
| `tools/list` omits tools whose scope is missing | Verified | `routes/mcp.ts:972`. Tests: `mcp.test.ts`, `authz-hardening.test.ts:162`. |
| Every `tools/call` and agent-authenticated `/api/v1/*` request enforces scopes (including `artifactScope`) and effective role `max(direct, folder, group)` | Fixed in this run | Scope check at `routes/mcp.ts:991`; `artifactScopeFailure` (`:228`) now covers every slug-bearing argument and blocks minting tools for scoped tokens (F-02). Role checks live in the services through `resolveAccess`/`assertCan` (`services/sharing.ts:112`, `:205`). Tests: `agent-authz.test.ts`, `authz-hardening.test.ts`. |
| Only operators mint `admin`-scoped tokens; operator routes require `isOperator && (via !== 'agent' \|\| scopes.includes('admin'))` | Verified | `services/tokens.ts:88`; OAuth clients can never obtain `admin` (`services/oauth.ts:131`); `services/admin.ts:57` and `:77`. Tests: `tokens.test.ts`, `admin-and-confirm-guards.test.ts`, `oauth.test.ts`. |

### 2.5 Server-side HL-2 confirmations and anti-self-approval

| Rule | Status | Evidence |
|---|---|---|
| Policy-gated agent shares, agent public-link enablement, agent delete with other grantees, and adding a privileged capability create a `pending_actions` row (24 h) or use elicitation, never immediate execution | Fixed in this run | Gates: `services/sharing.ts:623`, `:1084`; `services/artifacts.ts:1606` (`gateCapabilityChange`), `:3325` (delete gate); TTL `services/confirmations.ts:25`; elicitation `routes/mcp.ts:1706`. The capability gate used to queue the non-privileged `downloads` capability (F-04). Tests: `capability-gate.test.ts`, `authz-hardening.test.ts:388`. |
| Agents never approve or deny; under cookie-less plugin auth approval requires `Sec-Fetch-Site: same-origin` plus the confirmation `code` | Verified | `services/confirmations.ts:418` (`via !== 'web'`), `:489` to `:497`. Tests: `confirmations-deny.test.ts`, `auth-plugins.test.ts`. |
| HL-4 trips throw `429 rate_limited`, never fall through to execution | Verified | `services/confirmations.ts:334` to `:362`. Tests: `agent-authz.test.ts`, `sharing.test.ts`. |
| The approved action, when replayed, respects the same rules as a direct call | Fixed in this run | The delete executor used to soft-delete directly, skipping legal hold, the audit row, and the live grace policy (F-03). It now replays through `ArtifactService.remove` (`index.ts:463`, `services/artifacts.ts:3312`). Test: `authz-hardening.test.ts:295`. |

### 2.6 WebSocket co-editing, assets, exports, prompt-injection fencing

| Rule | Status | Evidence |
|---|---|---|
| `/ws/collab/:slug` checks `Origin === BASE_URL`, authenticates by `HttpOnly` cookie only, caches grants for at most 60 s, re-checks per batch, disconnects or downgrades within 1 s of revocation | Verified | `routes/ws.ts:129` (origin), `:141` (cookie only); `services/collab.ts:34` (60 s cap), `:490` (per-batch re-check); revocation via broker subscription `services/collab.ts:415` to `:462`. Tests: `ws-upgrade-hardening.test.ts`, `collab.test.ts`. Minor staleness bug in `reauthorize` (O-16). |
| Wrap `curio_storage_read`, `curio_comments_list`, and `include_pending` output in `<untrusted_*>` delimiters | Verified | `routes/mcp.ts:303` (`untrusted`), `:326` (`fenceUntrustedJson`, angle-bracket escaping), `:1119`, `:1402`, `:1491`, `:1542`. Tests: `storage.test.ts`, `comments-pending.test.ts`, `mcp-proposal-tools.test.ts`. |
| Sniff image MIME by magic bytes, re-encode with `sharp` or sanitize SVG, block external sharing and public links while any asset has `scan_state !== "clean"` | Fixed in this run | `services/assets.ts:55`, `:93`, `:99`, `:252`; `services/sharing.ts:561` to `:579`, `:1076`. The SVG sanitizer did not inspect `<style>` text (F-01). Tests: `assets.test.ts`, `sanitize-style.test.ts`, `sharing.test.ts`. |
| Exports run in the no-network worker with timeout and memory caps, neutralize spreadsheet formula prefixes, and use fixed safe ZIP paths | Verified | `apps/export-worker/src/index.ts:87`; `apps/export-worker/src/converters.ts:486`, `:1517` (`exportEntryPath`); `packages/shared/src/export.ts:143`; `charts/curio/templates/networkpolicy-export-worker.yaml`. Tests: `apps/export-worker/test/converters.test.ts:91`, `:146`; `exports.test.ts`. |
| Uploaded assets are reachable from sandboxed HTML and React renders (CM-7, RD-3) | Fixed in this run | `issueAssetToken` had no callers; `rewriteAssetUrls` (`services/render.ts:183`) now signs the artifact's own clean assets in srcdoc and origin renders (F-08). Test: `render-assets.test.ts`. |

### 2.7 External auth plugins, AI proxy, secret scanning, legal hold

| Rule | Status | Evidence |
|---|---|---|
| Never trust identity headers outside verified perimeters; plugin-authenticated `/mcp` is forced to `via: "agent"` with an explicit scope ceiling | Verified | `middleware/auth.ts:258` to `:300` (`resolveViaPlugin`); `auth/plugins/peer.ts:97` (`TRUSTED_PROXY_CIDRS`); `config.ts:400` (`guardAuthPlugin`). Tests: `auth-plugins.test.ts`, `ws-upgrade-hardening.test.ts`, `security-audit-fixes.test.ts`. |
| `ai.complete` rejects anonymous visitors, disables upstream tool use, enforces `USER_DAILY_TOKENS`, never logs prompts, completions, or BYOK keys | Verified | `services/aiComplete.ts:88`, `:132`, `:216` (metadata only), `:261` (`tool_choice: 'none'`). Test: `ai-complete.test.ts`. |
| Publish-time secret scanning never echoes raw secrets into responses, logs, or audit rows | Verified | `services/secretScan.ts:106` (`redactSecret`), `:143`. Tests: `retention-secrets.test.ts`, `publish-warnings.test.ts`. |
| Retention sweeps never touch artifacts with `legal_hold = true` | Verified with a low gap | `services/retention.ts:90`, `:145`, `:168`; `db/repo.ts:1195` (`legal_hold = false` in purge candidates); manual delete refused under hold (`services/artifacts.ts:3316`). Operator `offboard` and `takedown` soft-delete without the hold check (O-15). Tests: `retention-secrets.test.ts`, `artifact-expiry.test.ts`, `authz-hardening.test.ts:296`. |

### 2.8 Zero leakage, non-enumeration, hash-chained audit log

| Rule | Status | Evidence |
|---|---|---|
| Never log artifact bodies, raw API tokens, magic link tokens, session cookies, storage values, or prompts | Fixed in this run | `logger.ts:27` to `:64` (key set), `:74` (`redact`, applied to fields and bindings at `:99`). The old set missed `refresh_token`, `api_key`, `client_secret`, `code_verifier`, and others, and did not redact bindings (F-05). Test: `logger-redaction.test.ts`. |
| Emails never contain artifact content, raw tokens, or tracking pixels | Verified | `services/email.ts:4`. Tests: `email.test.ts`, `sharing-email-dedupe.test.ts`. |
| Unauthorized artifact requests return a uniform `403` without leaking titles or existence | Verified | `services/errors.ts:20` (`accessDenied`), used by `assertCan` (`services/sharing.ts:205`). Tests: `sharing.test.ts`, `render-origin.test.ts`. |
| Every `audit_log` insert computes `prev_hash` inside a serialized transaction; rows are never updated or deleted; the Postgres app role is `INSERT`/`SELECT` only | Verified | `services/audit.ts:53` (`recordAudit`), `db/repo.ts:3348` (`acquireChainLock`: `BEGIN IMMEDIATE` / `pg_advisory_xact_lock`); `db/migrations/pg/0015_audit_role_privileges.sql`. Tests: `audit.test.ts:79` (50 concurrent writers), `audit-privileges.test.ts`. Throughput concern O-03. |

## 4. Findings

"Fixed" findings were closed by the six merges and re-verified here by reading the merged code and running the named test. Line numbers refer to the audited tree.

### 4.1 Fixed in this run

| ID | Severity | Category | Where | What was wrong | Fix and test |
|---|---|---|---|---|---|
| F-01 | Medium | security | `services/sanitize.ts` | `<style>` text was emitted unchecked, so a "sanitized" SVG could carry `@import url(https://...)` and external `url()` references. An `EXTERNAL_URL` regex was defined and never used. The CSP on the render origin, in srcdoc, and in the standalone HTML export blocks every external host for styles, images, and fonts, so the gap was reachable only where that CSP is absent, chiefly a downloaded SVG opened directly in a browser. | `sanitize.ts:59` to `:66` and `:355` to `:408` scrub `<style>` text segment by segment, decode entities and CSS escapes first, and fail closed on unclosed `url()`. Dead regex removed. Test: `sanitize-style.test.ts`. Merge `778f91e`. |
| F-02 | Medium | security | `routes/mcp.ts:228` | `artifactScope` was checked only against `args.artifact`, and `curio_fork` (a minting tool) was reachable with a scoped token, which could copy an in-scope artifact into a new artifact outside its own allowlist. The copy stayed owned by the same user and remained unreadable to that token, so the impact was a policy bypass and unbounded artifact creation rather than data exposure. | `ARTIFACT_MINTING_TOOLS` (`:189`) is always refused; `TOOL_SLUG_ARGS` (`:199`) lists every slug-bearing argument; `assertSlugArgsCovered` (`:877`) fails startup if a schema adds an artifact argument without coverage. Test: `authz-hardening.test.ts:162`. Merge `f1e6423`. |
| F-03 | High | security | `index.ts:463` | The HL-2 delete executor called `repo.softDeleteArtifact` directly: no legal-hold refusal, no `artifact.deleted` audit row, a hard-coded 30-day grace, and no re-check of the requester's role. | The executor builds an agent actor for the requester and calls `ArtifactService.remove` with `skipDeleteGate` (`services/artifacts.ts:3302`), which re-resolves the role, refuses under legal hold, audits, and applies the live grace policy. Tests: `authz-hardening.test.ts:295` (hold, ownership lost, audit row). Merge `f1e6423`. |
| F-04 | Medium | security | `services/artifacts.ts:1606` | Adding the non-privileged `downloads` capability to a shared artifact queued an HL-2 confirmation, training users to approve prompts by reflex. | `PRIVILEGED_CAPABILITIES` (`:171`) limits the gate to `storage`, `ai.complete`, and `connectors`. Tests: `authz-hardening.test.ts:388`. Merge `f1e6423`. |
| F-05 | Medium | security | `logger.ts:27` | Redaction matched a short key list case-sensitively and ignored logger bindings, so `refresh_token`, `api_key`, `client_secret`, `code_verifier`, and camelCase variants could reach stdout. | Normalized key matching (`:67`) over a wider set (`:27` to `:64`); bindings pass through `redact` (`:99`). Test: `logger-redaction.test.ts`. Merge `778f91e`. |
| F-06 | Low | security | `services/tokens.ts:57` | `artifact_scope` entries were stored as given. An entry such as `Quiet-Harbor-4f2a` could never match a parsed slug, so the token failed closed and the operator believed a restriction was in place that blocked everything; correctness depended on the downstream slug parser agreeing with whatever the operator typed. | `normalizeArtifactScope` (`:57` to `:69`) rejects non-slug entries with a 400 before minting. Test: `authz-hardening.test.ts:528`. Merge `f1e6423`. |
| F-07 | Medium | functional | `services/artifacts.ts:1590` | A lost compare-and-swap race returned 409 with `current_version` but an empty diff, so an agent could not rebase in one step (violates VS-3 and AI-7). | `lostRace` rebuilds the diff from the caller's base to the winning version at `:1582`, `:2040`, `:2290`, and `:2535`. Test: `authz-hardening.test.ts:454`. Merge `f1e6423`. |
| F-08 | Medium | functional | `services/render.ts:183` | Uploaded images were stored and scanned but no code signed them for render, so `<img src="curio-asset:...">` never resolved inside sandboxed HTML or React artifacts. | `rewriteAssetUrls` signs the artifact's own clean assets into `/assets/:id/:token` URLs for srcdoc (`:943`) and `RENDER_ORIGIN` (`:971`) renders; the standalone HTML exporter inlines them. Tests: `render-assets.test.ts` (13 tests). Merge `72524a5`. |
| F-09 | Medium | functional | `services/audit.ts:131` | The JSONL export called `listAudit` and reversed it, so a SIEM pull silently received at most the default page (100 rows). | `exportAuditJsonl` walks the filtered range in ascending keyset pages (`db/repo.ts:2648`). Tests: `data-layer-perf.test.ts:137`, `:176`. Merge `c29fa01`. |
| F-10 | Medium | functional | `services/groups.ts:163` | `removeMember` looked up members with the raw email while `addMember` lowercased it, so removing `Dana@Example.com` returned 404. | Lookup goes through `findUserByAnyEmail`, which normalizes (`db/repo.ts:576`). Test: `data-layer-perf.test.ts:318`. Merge `c29fa01`. |
| F-11 | Medium | functional | `db/index.ts:321` | The SQLite migration runner applied each file and its bookkeeping row in separate statements, and `ADD COLUMN` is not idempotent, so a crash between the two left a database that failed every restart. | Each file runs in one transaction with its `_migrations` row (`:336`); `ADD COLUMN` statements for existing columns are skipped (`:299`). Tests: `data-layer-perf.test.ts:224`. Merge `c29fa01`. |
| F-12 | Medium | performance | `services/groups.ts:71`, `services/comments.ts:494`, `services/mentions.ts`, `services/activity.ts`, `services/admin.ts:314` | Group listing, group detail, comment pages, mention targets, activity, and audit search each issued one query per row; `listComments` had no bound. | Batched lookups (`findUsersByIds`, `findUsersByAnyEmails`, `listGroupMembersForGroups`, `listAliasesForUsers`); `listCommentsPage` is cursor-paginated with a 500-row default and 2,000 cap (`db/repo.ts:1864`). Tests: `data-layer-perf.test.ts:277` to `:500`. Merge `c29fa01`. Side effect: O-01. |
| F-13 | Low | performance | `db/migrations/{sqlite,pg}/0029_audit_hot_indexes.sql` | Held-artifact listing, backlink lookups, and audit filtering by action had no supporting index. | Partial index on `artifacts (updated_at) WHERE legal_hold`, plus indexes on `artifact_links (source_artifact_id)` and `audit_log (action, id)`. Test: `data-layer-perf.test.ts:266`. Merge `c29fa01`. |
| F-14 | Medium | performance | `routes/events.ts:24`, `services/broker.ts:430`, `server.ts:28` | Each SSE connection buffered events without bound, broker fan-out scanned every subscriber, and the Node HTTP server ran with default timeouts. | Per-connection backlog 500 with `resync` on overflow; per-artifact and per-user subscriber caps with 429/503 + `Retry-After` (`routes/events.ts:26`); artifact and user indexes in the broker; keep-alive 65 s, headers 70 s, request 120 s, 1,000 requests per socket. Tests: `http-sse-hardening.test.ts` (11 tests). Merge `b63d996`. |
| F-15 | Low | performance | `apps/web/vite.config.ts:98`, `apps/web/src/App.tsx:14`, `apps/web/src/components/viewers/index.tsx:67` | One vendor chunk; `GalleryPage`, `SignInPage`, and `marked` loaded eagerly on first paint. | `manualChunks` splits vendor groups; `SignInPage` and all non-landing routes are `lazy()`; `marked` is imported on demand. `GalleryPage` stays in the entry chunk on purpose: it is the landing route and its own loading skeletons must render on first paint (lazy-loading it broke two `ux-enterprise` e2e tests). No dedicated regression test exists (see section 6). Merge `ca7c7e7`. |

### 4.2 Open

| ID | Severity | Category | Where | Problem | Suggested fix |
|---|---|---|---|---|---|
| O-01 | Medium | functional | `db/repo.ts:1880`, `services/comments.ts:494` | Introduced by F-12. Comment pages order by `created_at, id` where `id` is a random UUID, so two comments created in the same millisecond sort randomly. The previous query ordered by `created_at` alone and SQLite broke ties by insertion order. `comment-agent-name.test.ts` failed once in the full suite on this tree and passes in isolation. | Add an insertion-ordered `seq` column to `comments` in both dialects and use it as the sort key and keyset cursor. Add a test that forces equal `created_at`. |
| O-02 | Medium | functional | `middleware/rateLimit.ts:25`, `services/policy.ts:196`, `services/retention.ts:63`, `index.ts:354` | The rate limiter is a per-process `Map`, the policy cache is a per-process 1 s cache, and the retention and JIT sweeps guard with a per-process boolean. With N replicas every limit is N times looser and every sweep runs N times. | Back the limiter with Redis or a Postgres table; publish policy changes over the existing Postgres bus (`index.ts:774`); elect a sweep leader with an advisory lock. |
| O-03 | Medium | performance | `services/admin.ts:169`, `services/retention.ts:89`, `:143`, `:165`, `routes/scim.ts:276`, `:542`, `:568`, `:59` | Each audit row takes the global chain lock (`services/audit.ts:53`). Offboarding, retention sweeps, and SCIM group syncs write one row per item, and the SCIM `members` array has no maximum, so a large sync or offboarding serializes all audit writes across the deployment (on Postgres the advisory lock is cluster-wide). | Add a batched `recordAuditMany` that takes the lock once per call; cap `members` per request; reuse the batch API in the three loops. |
| O-04 | Medium | performance | `services/admin.ts:332`, `routes/admin.ts:292` | `GET /api/v1/admin/audit/verify` walks the entire `audit_log` on the request path. Cost grows with table size and nothing rate-limits it beyond the operator check. | Verify in a background job, cache the last verified head, and make the endpoint report the cached result; optionally verify incrementally from a signed checkpoint. |
| O-05 | Medium | performance | `db/repo.ts:1441` | Artifact search runs `LOWER(...) LIKE '%q%'` over title, content, and `files_json`. No index can serve it and it reads every version body. | SQLite FTS5 and Postgres `tsvector`, maintained on publish through the existing version observer. |
| O-06 | Medium | functional | `routes/api.ts:969` (only check); 67 `c.req.json()` calls in `routes/api.ts`, `routes/admin.ts`, and `routes/scim.ts` | Only the MCP endpoint (`routes/mcp.ts:61`) and asset upload cap request bodies. Every other JSON route buffers whatever the client sends before the service checks `MAX_CONTENT_BYTES`. | Hono `bodyLimit` middleware per route group, returning 413 that names the limit and the observed size (AI-7). |
| O-07 | Low | performance | `index.ts:616`, `docs/deployment.md` | No response compression in the app and no instruction to enable it at the proxy. JSON and HTML leave uncompressed. | Enable brotli or gzip at the ingress and document it, or add Hono `compress` for JSON and HTML. |
| O-08 | Low | functional | `routes/health.ts:94` | `/readyz` checks the database and drain state only. A broken asset store, an unattached Postgres bus, or an unreachable export worker still reports ready. | Add optional checks for the asset store and the broker bus; expose export worker liveness as a metric. |
| O-09 | Medium | security | `routes/auth.ts:90`, `middleware/security.ts:90` | The verify page's auto-submit is the only inline script served on the app origin, and it forces `script-src 'unsafe-inline'` into the app CSP that also covers the SPA. The SPA itself ships no inline script (`apps/web/index.html:11`, `:16`). | Move the one line to a static file or add its sha256 to `script-src`, then drop `'unsafe-inline'` from the app `script-src`. |
| O-10 | Low | security | `routes/oauth.ts:108`, `:310` | Consent POSTs pass when `Origin` is absent, and `POST /oauth/authorize` never reads `response_type`. `SameSite=Lax` cookies block cross-site POSTs today, so there is no current exploit path. | When `Origin` is absent require `Sec-Fetch-Site: same-origin`; reject `response_type !== 'code'`. |
| O-11 | Info | security | `services/oauth.ts:94` | The PKCE verifier check compares SHA-256 digests with `===`. Timing reveals nothing useful about a preimage. | Use `timingSafeEqual` (`services/crypto.ts:23` already has a helper). |
| O-12 | Info | functional | `services/confirmations.ts:505` | `expireStale` has no caller. Approval re-checks expiry (`:432`), so stale pending actions are merely listed until someone acts on them. | Call it from the existing `jitSweep` interval, or delete it. |
| O-13 | Info | functional | `middleware/security.ts:164` | `appOriginOnly` is exported and never used; the render-host 404 is written inline at `index.ts:597`. | Delete it, or apply it to the `/api`, `/auth`, `/scim`, `/oauth`, and `/mcp` route groups and drop the inline block. |
| O-14 | Low | functional | `services/sanitize.ts:50`, `:262` | Every `href` and `xlink:href` that does not start with `#` is removed, including `data:image/png;base64,...`. This matches the documented rule but blocks legitimate inline raster images in agent-authored SVGs. | If relaxed, allow only `data:image/(png\|jpeg\|gif\|webp);base64,`; never `image/svg+xml`. |
| O-15 | Low | functional | `services/admin.ts:169`, `:219` | Operator `offboard` (without transfer) and `takedown` call `repo.softDeleteArtifact` directly, bypassing the legal-hold refusal that `ArtifactService.remove` applies. Held artifacts are still never purged (`db/repo.ts:1195`), but they become unreadable to everyone while under hold. `takedown` also hard-codes a 30-day purge instead of the live grace policy. | Refuse with `409 legal_hold` unless an explicit `force` flag is set, audit the override, and read `RETENTION_PURGE_GRACE_DAYS`. |
| O-16 | Low | functional | `routes/ws.ts:238` | `reauthorize` fetches fresh policy for `resolveAccess` but passes the connect-time `policy` object to `assertCan`. A policy tightened after connect is not applied to the role check until reconnect. | Pass the fresh policy to `assertCan`. |
| O-17 | Low | security (design) | `routes/mcp.ts:1706` | Elicitation approvals are answered by the agent's MCP host. A host that auto-accepts elicitation defeats the anti-self-approval rule for that path. This is the documented AI-9 design, and the web and email paths are unaffected. | Record the approval path in the audit row and consider limiting elicitation to low-risk kinds or to allowlisted `clientInfo.name` values. |
| O-18 | Info | functional | `packages/shared/src/scopes.ts:1`, `:86`, `:167` | `TOOL_SCOPES`, `TOOL_ANNOTATIONS`, and `visibleTools` omit `curio_set_governance`; only the server's local map has it (`routes/mcp.ts:166`). Any consumer of the shared helper under-reports the tool surface. | Add the tool to the shared tables and update the header comment to 24. |

The conditional item "delete executor role not re-resolved" from the scouting list is no longer true: F-03 closes it, and `authz-hardening.test.ts:326` asserts the refusal after ownership changes.

## 5. Enterprise recommendations

Recommendations only; none of these changes were made in this run. Effort is for one engineer familiar with the code: S is a day or less, M is 2 to 5 days, L is 1 to 3 weeks, XL is longer.

### P0: do before a multi-replica or enterprise pilot

| Recommendation | Why | Rough effort |
|---|---|---|
| Distributed rate limiting, policy cache, and sweep leadership (closes O-02) | Every AUTH-4, AC-4, and HL-4 limit is per process. Two replicas double every quota and run retention twice. The `RateLimiter` class (`middleware/rateLimit.ts:24`) is already the single call site, and the Postgres bus exists (`index.ts:774`), so the storage can be swapped without touching routes. | M |
| Request body limits and compression (closes O-06, O-07) | Unbounded JSON buffering on 67 body reads is the cheapest denial-of-service path in the server. | S |
| Audit write batching and off-request chain verification (closes O-03, O-04) | A 5,000-member SCIM sync currently takes the cluster-wide audit lock 5,000 times. | M |
| Backup, restore, and PITR runbook with a scheduled restore test | `docs/production-readiness.md` §2.3 says to enable PITR; nothing verifies a restore, and `docs/deployment.md:344` already discusses chain breaks after restores. | S for the runbook, M for a CI job that restores a snapshot and runs `verifyAuditChain` |
| SSO-enforced sign-in per email domain | PRD AUTH-1 makes magic links "always available". An attacker with mailbox access can therefore bypass an IdP's MFA and conditional access for a domain the organization controls. `POLICY_EMAIL_DOMAINS` (`services/policy.ts:20`) is the natural place to add a "requires SSO" list that makes `POST /auth/magic-link` (`routes/auth.ts:152`) return the uniform response without issuing a link. | S |
| Fix the comment ordering regression (closes O-01) | A test in the default suite is intermittently red. | S |

### P1: enterprise readiness

| Recommendation | Why | Rough effort |
|---|---|---|
| Audit streaming to SIEM (webhook, Splunk HEC, or OTLP) with signed batches | The JSONL pull (`services/audit.ts:131`) now exports the full range, but pull-only delivery means detection latency is the poll interval and the operator must trust the transport. A batch keyed by `(chain_head, row_count)` and signed with a deployment key lets the SIEM verify continuity itself. | M |
| JIT group-to-role mapping | SCIM 2.0 groups exist and attach to grants (`routes/scim.ts`, `services/groups.ts`). Mapping a group to a default role for new artifacts, or granting a group viewer access to workspace templates, removes the manual share step for large teams. | S to M |
| Session policies and IP allowlists (maximum session age, device binding, admin step-up) | Sessions already record `ip` and `user_agent`; policy keys for a maximum age and a CIDR allowlist for `/admin` and `admin`-scoped tokens are small additions. Step-up for operator actions closes the gap where a stolen operator session can offboard users. | M |
| OpenTelemetry traces and structured request ids | Request logging (`index.ts:616`) has no request id, so correlating an audit row with a log line and an upstream trace is manual today. | M |
| Health and SLA dashboards | `/readyz` checks the database only (O-08) and `/metrics` exposes four series. Add asset-store, broker-bus, and export-worker checks, plus latency histograms, SSE and WebSocket gauges, and the audit chain head. | M |
| KMS or envelope encryption for storage values and BYOK keys | `artifact_storage` values are plaintext JSON and at-rest protection is whatever the volume provides. Envelope encryption with a KMS data key per deployment, with the key cached in memory, keeps the current query shapes. | M to L |
| Admin console improvements (user and token search, bulk offboarding, audited impersonation) | Operators manage users one at a time. Bulk actions must use the batched audit API from P0. | M |
| SAML 2.0 | OIDC is implemented; many large enterprises still standardize on SAML for procurement. Use a maintained library and keep it behind the existing `AUTH_MODE` switch. | L |

### P2: compliance and scale

| Recommendation | Why | Rough effort |
|---|---|---|
| Customer-managed retention schedules and a legal-hold API | Retention is deployment-wide (`RETENTION_DAYS`) and legal hold is an operator toggle (`services/retention.ts:209`). A per-owner schedule plus an API to place, list, and release holds with audit rows supports contractual retention clauses. | M |
| Signed exports and provenance | Build provenance exists for images and `curio-mcp` (`.github/workflows/publish.yml:87`, `:122`); exports have none. Recording the export hash and signing it with a deployment key gives recipients a way to verify a PDF or DOCX came from this instance. | M |
| DLP and classification labels with export watermarking | No classification concept exists. Labels on artifacts, enforced at share time and stamped into PDF and PNG exports, are a common procurement requirement. | L |
| Organization or tenant model (per-tenant policy, branding, data residency) | PRD §3.3 lists multi-organization tenancy as a non-goal and the schema has no tenant column. Revisit only if a hosted multi-tenant offering is planned; the migration touches every table. | XL |

## 5.1 Status after the audit (2026-12-06, same day)

Addressed in the tree that follows this report: O-01 (monotonic comment timestamps per process; the cross-replica `seq` column remains open), O-06 (per-route body limits, `middleware/limits.ts`), O-07 (response compression), O-08 partially (`/readyz` reports SQLite corruption and the startup `quick_check`; asset store, bus and export worker checks remain open), O-09 (verify-page script allowed by hash, no `'unsafe-inline'` in app `script-src`), O-10 (consent POST requires same-origin `Origin`/`Sec-Fetch-Site`, re-checks `response_type`), O-11 (`timingSafeEqual` PKCE), D-02, D-04, D-05, and the P1 request-id recommendation (`requestContext.ts`: `X-Request-Id` on responses, `request_id` on log lines and audit `details`). Also added: an operator SQLite backup endpoint (`POST /api/v1/admin/db/backup`), WAL checkpoint on close, and the agent reply cap counted per `(artifact, handle)`.

Second pass, same day: O-12 (`expireStale` runs on the sweep interval), O-13 (`appOriginOnly` deleted; the inline render-host allowlist is the guard), O-15 (takedown and offboard refuse `legal_hold` with `409 legal_hold` unless `force_legal_hold`, audited; takedown uses `RETENTION_PURGE_GRACE_DAYS`), O-16 (live policy in WebSocket `reauthorize`), O-17 (elicitation audit rows carry `client`, `client_session_id`, `response_ms`; `ELICITATION_CLIENT_ALLOWLIST`), O-18 (`curio_set_governance` in the shared tables, 24 tools). Still open: O-02, O-03, O-04, O-05, O-08 (asset store / bus / export worker probes), O-14, and the cross-replica half of O-01.

## 6. Suggested next-run tasks

Ordered by risk. Each line is a disjoint file group so the tasks can run in parallel.

1. Comment ordering (O-01): insertion-ordered `seq` on `comments` in both dialects, keyset cursor on it, test with equal timestamps. Files: `db/repo.ts`, `db/migrations/{sqlite,pg}/0030_*`, `services/comments.ts`, new test.
2. Postgres parity for the six merges: `TEST_DATABASE_URL=... pnpm test`, plus a check that migration `0029` lands on Postgres 16. No source changes expected.
3. Body limits and compression (O-06, O-07): `bodyLimit` per route group with AI-7 error text, `compress` or ingress documentation, tests for 413. Files: `index.ts`, `routes/api.ts`, `docs/deployment.md`, new test.
4. Audit throughput (O-03, O-04): `recordAuditMany`, use it in `offboard`, retention sweeps, and SCIM; cap SCIM `members`; background chain verification with a cached head. Files: `services/audit.ts`, `services/admin.ts`, `services/retention.ts`, `routes/scim.ts`, `routes/admin.ts`, tests.
5. App CSP (O-09): static auto-submit script or sha256 hash on the verify page; drop `'unsafe-inline'` from app `script-src`. Files: `routes/auth.ts`, `middleware/security.ts`, `test/auth.test.ts`, `test/security-audit-fixes.test.ts`.
6. OAuth consent hardening (O-10, O-11): require `Origin` or `Sec-Fetch-Site`, re-check `response_type`, constant-time PKCE compare. Files: `routes/oauth.ts`, `services/oauth.ts`, `test/oauth.test.ts`.
7. Legal-hold consistency (O-15): `offboard` and `takedown` refuse under hold unless forced, audit the override, use the live grace policy. Files: `services/admin.ts`, new test.
8. Small cleanups (O-12, O-13, O-16, O-18): call `expireStale` from `jitSweep`, remove or wire `appOriginOnly`, pass fresh policy in `reauthorize`, add `curio_set_governance` to the shared scope tables. Files: `index.ts`, `middleware/security.ts`, `routes/ws.ts`, `packages/shared/src/scopes.ts`, `packages/shared/test/domain.test.ts`.
9. Doc sync (D-02, D-03, D-04, D-05): Marp/Reveal wording, the "23 tools" comment, the logger key list, and the PRD defaults for version cap, delete grace, and storage value size. Files: `docs/PRD.md`, `README.md`, `AGENTS.md`, `docs/monitoring.md`, `packages/shared/src/scopes.ts`.
10. Web bundle regression test (F-15): assert the `manualChunks` mapping and that the gallery and sign-in routes are separate chunks. Files: `apps/web/vite.config.ts`, `apps/web/test/`.
11. Search index (O-05): FTS5 and `tsvector` maintained on publish. Files: `db/repo.ts`, migrations, `services/artifacts.ts`.
12. Distributed rate limits and policy cache (O-02): pluggable `RateLimiter` storage with a Postgres implementation first, Redis optional. Files: `middleware/rateLimit.ts`, `services/policy.ts`, `index.ts`, tests.

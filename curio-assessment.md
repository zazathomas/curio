# Curio assessment and phased engineering handoff

**Baseline:** `a49ec8f` · **Status:** Phase 1 implemented and verified; Phases 2–4 remain proposed work · **Audience:** Engineering, product, QA and operations

Curio aims to let people create an artifact in one AI host, revise it in another, and review it in a browser without losing its URL, permissions or history. The open formats, immutable versions, targeted patches, staged proposals and isolated renderer already support most of that workflow. The remaining product gaps are uneven MCP transport support and the lack of an inline viewer for compatible hosts.

Phase 1 (items 1.1–1.7) is complete: each item below is checked off with its implementation, its regression tests and, where one applies, its baseline in [performance-baselines.md](docs/performance-baselines.md). The two defects in 1.1 and 1.2 were reproduced first and fixed independently of the larger roadmap. The highest-value product work is transport parity followed by inline previews and cross-agent handoffs. Defer new artifact formats until that workflow works reliably.

## How to use this document

- Assign each numbered item to a developer or team. Each checkbox is a proposed issue, with suggested ownership, implementation pointers and acceptance criteria. Record the PR and test evidence before checking it off.
- **P0** means a reproduced correctness problem. **P1** means a significant risk or core product gap. **P2** means a follow-up improvement. Priority is not a security severity rating.
- **Reproduced** means an isolated test observed the behavior. **Inspected** means the implementation supports the finding, but the production impact was not measured. **Proposed** items need product or design approval.
- Paths and line numbers refer to the baseline. Below, `server/` means `apps/server/src/`, `web/` means `apps/web/src/`, and `connector/` means `packages/curio-mcp/src/`. Commands run from the repository root.
- Read [AGENTS.md](AGENTS.md) and the relevant [PRD contracts](docs/PRD.md) before changing behavior. This assessment does not override those contracts.

| Phase | Outcome | Dependencies | Rough planning range |
|---|---|---|---|
| 1 | Correct exports and metering; close security and read-path gaps | None | 1–2 weeks |
| 2 | Equivalent agent workflows over HTTP and stdio | Start transport tests in parallel with phase 1 | 2–3 weeks |
| 3 | Inline previews, visual review and agent handoff | Stable transport and read contracts | 3–5 weeks |
| 4 | Resilient deployments, portability and maintainable internals | Baselines from phase 1 and contracts from phases 2–3 | 3–5 weeks, excluding optional product bets |

Ranges are preliminary, not commitments. Estimate individual issues after assigning owners. Release fixes as they pass their gates rather than waiting for an entire phase.

## Evidence and limits

The original review covered the PRD, server services, data access, MCP routes, stdio connector, web viewer, export path, deployment configuration and focused tests. At the baseline, **78 tests across eight SQLite suites passed**:

```bash
pnpm test:sqlite apps/server/test/{ai-complete,elicitation,exports,mcp,render-origin,data-layer-perf,session-revocation-streams}.test.ts packages/curio-mcp/test/stdio.test.ts
```

Two additional temporary probes used the repository's isolated SQLite harness. The exporter ran with the real worker; AI usage came from a synthetic upstream response. The temporary probes were removed. Permanent coverage now lives in 1.1 and 1.2.

| Probe | Expected | Observed |
|---|---|---|
| Export 101 small, owned Markdown artifacts | 101 included | HTTP 200; export audit recorded 100 |
| Complete with output allowance 16, reported input 20 and output 3 | 23 charged | HTTP 200; audit recorded 23, daily ledger charged 16 |

The export probe checked the audit count, not individual ZIP entries. The review did not run the full suite, Postgres parity, browser benchmarks, production load tests or a penetration test. Treat latency, cost savings and capacity improvements as hypotheses until measured.

## Phase 1 — Correctness, security and baselines

### Corrective sprint following validation of `e9da5ed`

**Verification after the fixes:** Typecheck, lint and production build passed. SQLite: 1,700 passed, 2 skipped. Postgres 16: 1,702 passed. Chromium: 173 passed. The opt-in server gate passed 11 invariants over 81 metrics and 15 counts. The separate five-sample browser run passed both specs; warm React time to usable was 380 ms at p75 on the local test machine.

- **1.1:** Export pagination uses immutable IDs instead of modification timestamps. Tests move both seen and unseen rows, check actual ZIP paths at 101, refuse 201, and withhold the archive if a grant disappears. Versions are pinned per listing page, not at a single instant for the library.
- **1.2:** The bounded SSE parser handles LF, CRLF, CR, mixed endings, heartbeat comments, multiline data, byte-split UTF-8 and termination. Regression tests require all three deltas and a 23-token settlement with 77 remaining. Oversized frames are interrupted and audited once.
- **1.3:** Local delivery records expire after 24 hours by default. Startup and hourly sweeps leave unrelated files alone.
- **1.7:** The mock provider checks each reported charge directly against the daily ledger delta. Optional [regression gates](docs/performance-baselines.md#optional-regression-gates) complement the smoke checks.

### [x] 1.1 P0 · Backend + QA · Stop silent bulk-export truncation — reproduced

**Implemented and verified.** `server/services/export.ts` follows the repository keyset cursor through every authorized page before a job is built; the `shared` scope counts verified-email, group and folder-inherited grants; shared artifacts the caller cannot download, and items that vanish mid-export, are skipped without disclosure; more than 200 downloadable artifacts is refused with `413 payload_too_large {limit: 200, observed}` instead of a partial archive. Tests: `apps/server/test/exports.test.ts` (`exports every owned artifact across listing pages, up to the 200-artifact ceiling`). Baseline: a 101-item library exports 101 file entries with 101 unique paths and an audit row of 101.

**Evidence:** `server/services/export.ts:38,637–710` requests 200 items but consumes one page. `server/db/repo.ts:1545–1546,1699–1723` caps pages at 100 and returns `nextCursor`. The test at `apps/server/test/exports.test.ts:339` creates two artifacts.

- Follow authorized pages using the repository cursor. Preserve `mine`/`shared` semantics, download permissions, scoped-token restrictions, the 64 MiB raw input ceiling and final download limit.
- Decide how to handle more than 200 eligible items. Recommended: return an actionable limit error rather than an incomplete successful ZIP. Make the boundary clear in `web/pages/SettingsPage.tsx`. Define behavior for changes or missing versions during export.
- **Done when:** tests cover 0, 1, 99, 100, 101, 199, 200 and 201 items. Inspect ZIP entries for missing or duplicate artifacts and compare with the audit count. Test mixed permissions, byte limits and concurrent changes. Do not disclose inaccessible items in errors or manifests.

### [x] 1.2 P0 when AI is enabled · Backend + QA · Reconcile total token usage — reproduced

**Implemented and verified.** `server/services/aiComplete.ts` meters total tokens: the estimated input (system prompt, every message with its framing and reply priming) plus the permitted output is reserved atomically before the upstream call, and the settlement replaces the reservation exactly once and without a cap. Estimation limits are documented in the PRD (RT-6) and the monitoring guide: the input is a character-based estimate because the endpoint has no preflight count, so a strict guarantee holds only on the output side; each audit row records `estimated_input_tokens` against `prompt_tokens`, and the `curio_ai_usage_*_total` counters count discrepancies and estimate-based settlements without labels. Tests: `apps/server/test/ai-complete.test.ts` (the 20 + 3 probe charges 23, concurrent calls near the cap, malformed and missing usage, partial streams, cancellation, BYOK, upstream failure, counters). Baseline: for 24 scripted calls the daily ledger equals the audit sum and the `/metrics` counters equal the audit counts.

**Evidence:** `server/services/aiComplete.ts:129–145,185–228,299–310` reserves output tokens and caps the charge at `Math.min(maxTokens, actual.total_tokens)`. The fallback estimate uses message content but omits the separate system message.

- Define the budget as total input plus output. Reserve input and permitted output atomically before starting upstream work. Include system and message overhead. Document estimation accuracy for each supported provider.
- Validate reported usage. Settle actual consumption exactly once, record estimation discrepancies and stop further spending if the budget is exhausted. Do not cap reported usage to the reservation. Distinguish failures before generation from partial consumption on cancellation.
- **Done when:** the 20 + 3 probe charges 23 and remaining budget agrees with the audit and ledger. Cover concurrent calls near the cap, missing or malformed usage, partial streams, cancellation, BYOK and upstream failure. Never log prompts, completions or keys. Where reliable preflight counts are unavailable, document the limits of a strict spending guarantee.

### [x] 1.3 P1 · Security + platform · Remove authentication links from stdout — inspected

**Implemented and verified.** `server/services/email.ts` never prints a message: without SMTP it spools each one as a `0600` JSON file in a `0700` directory (`EMAIL_SINK_DIR`, by default beside `ASSETS_DIR`) and logs only the delivery id, the kind and the status; production magic-link and hybrid modes still require SMTP. Tests: `apps/server/test/email.test.ts` (owner-only files, no sign-in URL, code, recipient or body on stdout or in the structured log, and a developer signing in from the spooled link), `apps/server/test/config.test.ts`. Baseline: the `--check` run asserts that no title, prompt, content, email, user id, token or cookie reaches a metric, `/metrics`, the log or an audit row.

**Evidence:** `server/services/email.ts:96–107,122–142` prints the full email in non-silent mode without SMTP. `server/config.ts:388–395` already rejects production magic-link and hybrid modes without SMTP. The observed fallback particularly affects development or staging with collected logs.

- Replace full-body logging with a restricted local mail sink and document local sign-in. Keep the production SMTP requirement. Log delivery IDs, categories and status only.
- **Done when:** capture structured logs and direct console output in tests. Verify no sign-in URL, confirmation code or message body appears, and verify a developer can still complete local sign-in.

### [x] 1.4 P1 · Security + MCP · Unify access denial and subscription lifecycle — inspected

**Implemented and verified.** MCP resolves access once for `resources/read` and `resources/subscribe`, so a missing artifact and a forbidden one fail identically; a revoked subscription is forgotten so a later subscribe registers a fresh one; and token revocation is relayed over the broker bus so the SSE, inbox and MCP sessions a token opened close on every replica, while session-backed streams are untouched. Tests: `apps/server/test/session-revocation-streams.test.ts` (token revocation, OAuth replay, deactivation, cross-replica relay), `apps/server/test/security-audit-fixes.test.ts`, `apps/server/test/mcp.test.ts`. Baseline: a revoked token is refused on its next request and a fresh one subscribes again; a reconnected stream receives the next published version.

**Evidence:** `server/routes/mcp.ts:967–995` performs a separate lookup with a distinct not-found error before `server/services/sharing.ts:112–185` resolves access. The latter defines uniform denial.

- Resolve access once and use the authorized artifact ID. Preserve scope checks. Verify grant and credential revocation for open subscriptions, including across replicas. Distinguish token-backed subscriptions from browser-session streams.
- **Done when:** missing and inaccessible artifacts have indistinguishable public errors within each transport. After revocation, subsequent reads fail and no further artifact updates reach the revoked subscriber. Cover resources, tools, subscriptions, proposals and exports.

### [x] 1.5 P1 · Data layer · Make metadata-only reads cheap — inspected

**Implemented and verified.** `findVersionMetadata` / `loadVersionMetadata` read one version through the same 14-column projection as the version list, without `content`, `files_json` or `compiled_js`, behind the same access, historical-version, ETag and pruning rules; full reads are unchanged. Tests: `apps/server/test/data-layer-perf.test.ts` (SQL assertions for REST and MCP reads on a small document and a large bundle). Baseline: a metadata read runs the same number of statements as a full read (6 on REST, 7 over MCP), and on the large bundle returns 2,052 bytes instead of 285,234.

**Evidence:** `server/services/artifacts.ts:1249–1254` strips content after `server/services/sharing.ts:230` calls `server/db/repo.ts:2016–2020`, which selects the full row. `listVersionMetadata()` at `repo.ts:2065` demonstrates a narrower projection.

- Add a single-version metadata projection and reuse the same access, historical-version and pruning rules. Keep response semantics stable.
- **Done when:** SQL assertions show no source, bundle JSON or compiled JS columns for metadata-only REST and MCP reads. Compare small and large bundles on SQLite and Postgres. Full reads must remain unchanged.

### [x] 1.6 P2 · MCP · Paginate resource discovery — inspected

**Implemented and verified.** `server/routes/mcp.ts` lists owned artifacts 50 per page with an opaque `nextCursor`, omitted on the last page; a cursor that is not a previous `nextCursor` is an error rather than a restart; `curio:read` and an artifact scope apply on every page. Tests: `apps/server/test/mcp.test.ts` (enumerates every owned artifact exactly once, rejects a malformed cursor, hides the list without the scope, applies the artifact scope per page). Baseline: a 101-item library enumerates across three pages with every artifact listed exactly once.

**Evidence:** `server/routes/mcp.ts:1814–1827` lists 50 owned artifacts without a continuation cursor. The separate `curio_list` tool has richer discovery.

- Accept and return MCP cursors. Preserve credential filtering on every page. Decide separately whether shared, recent and starred views should be discoverable by default.
- **Done when:** a generic resource client can enumerate 51+ owned artifacts exactly once across pages, and a restricted credential never sees out-of-scope entries.

### [x] 1.7 P1 · QA + operations · Capture performance baselines — proposed

**Implemented and verified.** `scripts/capture-phase1-baselines.ts` boots an isolated instance with the three fixtures and records cold and warm gallery and MCP listing, request and response bytes for metadata-only and full reads, SQL statement counts, the 101-item bulk export split into queue and worker time, AI ledger discrepancies, MCP response sizes, and SSE and MCP reconnection latency, each with sample counts and p50/p95; `--check` validates the report and asserts zero sensitive labels. `e2e/perf-baselines.spec.ts` measures cold and warm time to a usable view, and LCP and INP at p75, on the gallery and both artifact fixtures. Results and environment: [performance-baselines.md](docs/performance-baselines.md).

Measure cold and warm gallery load, time to usable sandbox, request bytes, SQL count, export queue time, AI ledger discrepancies, MCP response sizes and reconnects. Use small Markdown, large React bundle and 101-item library fixtures. Record environment, data sizes, sample counts and p50/p95; measure browser LCP and INP at p75. Keep titles, prompts, contents and user identifiers out of metric labels.

**Phase exit:** permanent regression tests cover both probes on SQLite and Postgres. No successful silent export truncation, no known ledger mismatch, no authentication links in captured logs, and performance baselines are attached to the release.

```bash
pnpm test:sqlite apps/server/test/{exports,ai-complete,email,config,mcp,session-revocation-streams,data-layer-perf}.test.ts
pnpm test:pg
pnpm test:e2e:built e2e/exports.spec.ts e2e/ai.spec.ts e2e/settings.spec.ts
CURIO_PERF_GATE=1 pnpm exec tsx scripts/capture-phase1-baselines.ts --check
CURIO_PERF_GATE=1 pnpm exec playwright test e2e/perf-baselines.spec.ts
```

Phase 1 baselines and their checks:

```bash
pnpm exec tsx scripts/capture-phase1-baselines.ts --check
pnpm exec playwright test e2e/perf-baselines.spec.ts
```

## Phase 2 — Agent interoperability and efficient editing

### [ ] 2.1 P1 · Connector + server · Test and implement bidirectional stdio — inspected

**Evidence:** `connector/proxy.ts:75–113` sends POST requests and buffers `response.text()` before parsing SSE. It has no independent GET event stream. `apps/server/test/elicitation.test.ts:52–74` opens such a stream for direct HTTP. `packages/curio-mcp/test/stdio.test.ts` exercises basic RPC and handshake ordering, not asynchronous parity.

- Write one shared transport suite before replacing the proxy. Evaluate the official MCP SDK transport against the connector's supported Node versions. Preserve client attribution and the existing confirmation allowlist.
- Support incremental events, server-initiated requests and replies, cancellation, backpressure, bounded in-flight work, cleanup, reinitialization and authorized resubscription. Never replay uncertain mutations automatically.
- **Done when:** HTTP and stdio both pass initialize, create/patch/read, resource notification, inline approval/denial, timeout fallback, cancellation, disconnect and reconnect tests. Unsupported hosts must retain web confirmation.

### [ ] 2.2 P2 · Connector · Reuse OAuth credentials — inspected

**Evidence:** `connector/cli.ts:210–236` requires a static environment token for proxy mode. `connector/agent/token-provider.ts:46–119` already supports refreshed OAuth credentials.

- Prefer explicit credentials, then a matching saved server profile, otherwise give login instructions. Never send credentials to another origin. Serialize refreshes across concurrent callers to avoid refresh-token replay.
- Add `curio-mcp doctor` for reachability, authentication, scopes and capabilities. Keep diagnostics off protocol stdout and redact secrets.
- **Done when:** a signed-in user can start stdio without copying a long-lived token. Cover expiry, concurrent refresh, revocation, server mismatch and explicit static credentials.

### [ ] 2.3 P1 · MCP + data layer · Bound agent reads — inspected

**Evidence:** `server/routes/mcp.ts:304–308` emits pretty-printed text and structured content for the same payload. This duplicates serialized data; actual model-context cost depends on the host. `mcp.ts:1858–1898` already supports individual bundle-file resources.

- Add opt-in file manifests, line ranges, bounded search, content-hash conditional reads and diff summaries. Preserve existing text-only clients and version-pinned reads. Provide actionable continuation metadata for bounded results.
- Classify user-entered data from comments, pending edits, storage, connectors, proposals and source. Preserve explicit untrusted delimiters and structured markers where required. Never let content confer permissions.
- **Done when:** an agent can inspect and patch one file without receiving the full bundle. Compare serialized bytes and round trips against phase 1; test Unicode boundaries, invalid paths, stale versions, restricted roles and both response representations.

### [ ] 2.4 P2 · Backend · Add safe mutation retries — proposed

Start with create, fork and comment creation. Bind optional idempotency keys to the authenticated principal, operation and normalized request hash. Commit deduplication with the mutation. Recheck current authorization before returning an earlier result. Document expiry and mismatch behavior. Extend to proposals, sharing and exports after validating side effects.

**Done when:** concurrent identical requests and a lost-response retry produce one mutation and one set of side effects. Reusing the key with different input returns a conflict. Revoked access cannot recover a prior response.

**Phase exit:** run the same workflow over both transports. Agent A creates; agent B reads one file and proposes a change; a human approves; A receives the update, resolves a stale patch and publishes; revoking B stops reads and notifications. Add this as a release test, not just a manual demo.

```bash
pnpm test:sqlite packages/curio-mcp/test/{stdio,cli,agent-security}.test.ts apps/server/test/{mcp,elicitation,mcp-proposal-tools,oauth}.test.ts
pnpm test:pg
pnpm test:e2e:built e2e/review-handoff.spec.ts e2e/review-loop.spec.ts
```

## Phase 3 — The artifact experience

### [ ] 3.1 P1 · Web + MCP + security · Inline previews — proposed

`server/routes/mcp.ts:1016–1026,1056–1065` advertises tool schemas and returns links and resource metadata. It does not advertise an [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) UI resource. Check the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) before selecting test hosts.

- Pilot a trusted read-only `ui://` viewer referenced by `_meta.ui.resourceUri`. Show title, exact version, preview and open-in-browser action. Preserve URL, text and `curio://` fallbacks.
- Never run user-authored code in the trusted host-facing app. Keep artifact code in a separately isolated renderer with no direct host tool access. If isolation cannot be guaranteed, display a safe static preview or link. Do not relax sandbox flags, CSP, origin separation or consent.
- **Done when:** two compatible hosts show a preview, a text-only host remains usable, and revoked, historical and unsupported-host cases fail safely. Require a security review before interactive execution.

### [ ] 3.2 P1 · Web + server · Shorten the viewer critical path — inspected

`web/pages/ArtifactPage.tsx:480–502` loads the artifact and comments before starting HTML/React render-document prefetch. Keep existing route splitting and prefetching. Evaluate a lightweight viewer descriptor that starts sandbox rendering while comments and history load independently. Fetch executable source only when needed; preserve source-driven viewers.

**Done when:** compare cold and warm traces to phase 1, verify the displayed version matches the requested version and prove unrelated editor chunks stay off the basic HTML path. Proposed targets, subject to baseline: compressed initial gallery JS under 200 KiB, warm usable preview under 1 second, p75 LCP under 2.5 seconds and p75 INP under 200 ms. Local build asset totals are not initial transfer measurements.

### [ ] 3.3 P1 · Review + QA · Preview-first publishing and visual comparison — proposed

Build on `server/services/{browserChecks,proposalChecks,proposalRender,proposals}.ts`. Compare exact base and staged content side by side. Show source changes, added runtime permissions and connector tools. Separate live-data changes from code changes. Add bounded diagnostics for blank renders, missing dependencies, startup errors, overflow and accessibility.

**Done when:** a reviewer can identify newly requested privileges before approval. Checks stay bound to the exact payload hash, never substitute live content for a pruned base and never grant proposal preview capabilities. Bound any automated repair iterations.

### [ ] 3.4 P1 · MCP + product · Cross-agent handoff — proposed

Expose a compact permission-filtered handoff, for example `curio://{slug}/handoff`. Include the current version and hash, file manifest, last change, open tasks, pending proposals, exact-version checks and dependency freshness. Distinguish observed facts from authored intent and fence untrusted text. Reuse existing review and agent inbox services.

**Done when:** a second agent can identify the latest version, outstanding work and relevant files without prior conversation context or a full-source read. Restricted roles receive no hidden review or collaborator information.

**Phase exit:** demonstrate create → inline preview → targeted revision → human approval → handoff in two hosts plus a CLI fallback. Run browser tests offline for rendered artifact dependencies. Add new specs for the new surfaces; the existing ones alone do not certify MCP Apps compatibility.

```bash
pnpm test:e2e:built e2e/sandbox.spec.ts e2e/react-vendor-kit.spec.ts e2e/browser-checks.spec.ts e2e/proposal-preview.spec.ts e2e/review-handoff.spec.ts
```

## Phase 4 — Scale, portability and maintenance

### [ ] 4.1 P1 · Data layer · Batch export reads — inspected

`server/services/export.ts:653–678` awaits one version query per artifact. Batch exact `(artifactId, version)` pairs with bounded memory and preserve authorized ordering. Benchmark batches of 20–50 against phase 1 on both databases. Avoid unbounded parallelism. **Done when:** version-query count scales with batches rather than individual items, with identical ZIP contents, permissions and byte-limit behavior.

### [ ] 4.2 P1 · Platform · Recover sessions and bound resource use — inspected/proposed

`server/routes/mcp.ts:263,1915–1926` keeps sessions in a process-local map with a 30-minute inactivity TTL. `charts/curio/templates/service-server.yaml:10–11` configures ClientIP affinity for replicas. Affinity does not preserve sessions across pod replacement.

- Test rolling restarts and resubscription after 2.1. Add measured limits for sessions, subscriptions, export queues, compilation, AI streams and connector calls. Audit existing controls before introducing new policy settings.
- Instrument active counts, queue wait, rejection reasons, reconnects, revocation latency and retained bytes. Avoid high-cardinality identifiers. Persist recoverable metadata only if testing demonstrates a need.
- **Done when:** restarting a replica restores authorized subscriptions without duplicate writes. Overload yields bounded, actionable failures while ordinary reads remain available. Verify any Helm changes with `./scripts/helm-verify.sh`.

### [ ] 4.3 P2 · Backend + product · Portable artifact bundles — proposed

Define a versioned ZIP manifest with open-format source, assets, hashes and dependency metadata. Make history and comments optional and separately authorized. Exclude credentials, connector secrets and private runtime data by default. Validate paths, expanded size and content on import; reapply target deployment policies.

**Done when:** export from instance A, import into a clean instance B and verify source hashes and offline rendering. Reject malformed archives without partial imports. Document what a portable export does and does not back up.

### [ ] 4.4 P2 · Maintainers · Split large modules behind contract tests — inspected

- `server/routes/mcp.ts` contains 2,029 lines at baseline. Separate transport, sessions, resources, serialization and tool handlers. A typed registry should generate discovery schemas from runtime contracts where practical. Compare `curio_get` declarations at lines 493 and 1136.
- Extract reads, publication, mutations and view construction from `server/services/artifacts.ts`. Keep authorization, validation, scanning, compilation, confirmation, audit and notification consistent across write paths.
- Extract snapshot, comment, event, history and editor state from `web/pages/ArtifactPage.tsx`. Test navigation during requests, dirty edits during live updates, historical views and reconnects.
- **Done when:** focused PRs preserve advertised tool contracts, scope filtering, error shapes, audit semantics and user-visible behavior. Avoid a single rewrite or introducing a new state library without measured benefit.

**Phase exit:** demonstrate a rolling restart, bounded overload, export/import round trip and cross-agent scenario on Postgres. Compare performance and resource metrics to phase 1 and publish operational limits in [production readiness](docs/production-readiness.md).

## Optional product work after the core workflow

1. **Workspace view:** combine folders, dependencies, activity, overdue refreshes, failed checks and pending reviews into a permission-aware project overview. Validate with multi-artifact teams before adding another hierarchy.
2. **Reusable datasets:** build typed, versioned, read-only data bindings on existing connectors, storage, dependencies and freshness metadata. Require consumer permission checks and explicit revocation behavior before broad rollout.

Defer a proprietary chat client, general agent orchestrator, plugin marketplace, native desktop wrapper and extra specialized formats. None is a prerequisite for cross-agent continuity. Do not introduce unrestricted artifact execution or network access.

## Definition of done for every phase

- Add permanent regression tests for changed behavior. Each issue's PR should name its fixture, expected result, actual result and relevant performance delta. Run the focused commands above plus any new test files.
- Run `pnpm test:pg` with Docker for server service, database or migration changes. Keep migrations additive in both dialects. Verify security invariants in dedicated tests, including anonymous, scoped-agent and revoked-access cases where applicable.
- Update [PRD](docs/PRD.md), [README](README.md), relevant operator docs and [portable skill](packages/curio-mcp/SKILL.md) for contract changes. Copy the skill byte-for-byte to `skills/curio/SKILL.md`. Follow `AGENTS.md` for policy configuration and chart changes.
- Before committing implementation work, run the repository-wide gates below. Record skipped or blocked checks explicitly; a focused pass is not a full release sign-off.

```bash
pnpm typecheck && pnpm lint && pnpm test
pnpm build && pnpm test:e2e
```

**Release demonstration:** create a dashboard with one agent, revise one file with a second, approve it in a browser, resume work from a third host without the original conversation, then export and reimport it. Preserve the original artifact's URL and version history throughout collaboration, enforce permissions on each operation, and verify the imported copy against its manifest.

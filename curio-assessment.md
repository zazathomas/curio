# Curio assessment and phased engineering handoff

**Baseline:** `a861ec4` · **Phase 3 evidence:** corrective work on top of `61ec79f` · **Phase 4 evidence:** `phase4-verification.md` · **Status:** Phases 1–4 implemented and verified with focused local fixtures; external load, hostile-archive and commercial-host acceptance remain pending · **Audience:** Engineering, product, QA and operations

Curio aims to let people create an artifact in one AI host, revise it in another, and review it in a browser without losing its URL, permissions or history. The open formats, immutable versions, targeted patches, staged proposals and isolated renderer already support most of that workflow. Phase 3 adds an inline static preview for compatible hosts, with a safe text and URL fallback for everyone else, plus a faster viewer path, an exact proposal comparison and a compact handoff resource.

Phase 1 (items 1.1–1.7) is complete: each item below is checked off with its implementation, its regression tests and, where one applies, its baseline in [performance-baselines.md](docs/performance-baselines.md). The two defects in 1.1 and 1.2 were reproduced first and fixed independently of the larger roadmap.

Phase 2 (items 2.1–2.4) is also complete. One shared suite runs the HTTP endpoint and the spawned stdio connector through the same messaging cases, a signed-in CLI reuses and serializes its OAuth profile, bounded reads replace full-bundle transfers, and optional 24-hour idempotency covers the requested mutation families over both transports. The two-agent release workflow is an automated test over both transports, not a manual demo. Concrete evidence and the 30.9× bounded-read transfer measurement follow in this section and in [performance-baselines.md](docs/performance-baselines.md#bounded-reads-and-context-cost-phase-2).

Phase 3 (items 3.1–3.4) is complete as an implementation with focused automated evidence. A compatible MCP Apps host gets a trusted, static, version-pinned preview; the tool roster and text fallback are unchanged. The web viewer paints HTML/React from a metadata-plus-render-document bootstrap and loads comments, history and grants separately. A proposal comparison shows the exact base and staged output, inferred runtime use, inherited declarations and live context, and the owner confirmation shows the authoritative privilege delta from the queued payload. Startup diagnostics add bounded blank, dependency, startup, overflow and accessibility findings without storing authored detail. `curio://{slug}/handoff` gives a fresh agent the exact version, manifest, outstanding work, exact-version checks and readable source pins. Evidence, measured comparison, the merged HTTP+stdio phase-exit workflow and the external host checklist are in [phase3-verification.md](docs/phase3-verification.md). Manual Claude Desktop and VS Code Copilot acceptance remains pending; other release gates were not run for this capture and are not claimed.

Phase 4 (items 4.1–4.4) is complete as an implementation with focused automated evidence on SQLite and Postgres 16. Bulk export resolves pinned versions in bounded chunks of 50 through a narrow projection (the 101-item fixture uses 6 version statements instead of 101, with identical order and payload). MCP sessions and subscriptions are bounded per replica and per principal, idle sessions are swept, drain refuses new sessions, and the connector recovers a replaced or idle-lost session by re-initializing and replaying only authorized subscriptions. Every costly lane has a bounded slot count and wait queue with a stable `503 work_overloaded` refusal. One artifact moves between deployments as a bounded `curio.portable` v1 ZIP over REST and the CLI, with history/comments as separate opt-in records and an import that creates a fresh private v1 under destination policy. The MCP route, artifact service and viewer hooks are split behind existing contract tests. Measured SQL, resource, overload, recovery and A-to-B portability evidence is in [phase4-verification.md](docs/phase4-verification.md); the limits are per replica, and external load/fault testing and archive fuzzing are not claimed.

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

### Corrective sprint following validation of `3a63c0e`

**Release checks after the fixes:** Typecheck, lint and production build passed. SQLite: 1,871 passed, 2 skipped. Postgres 16: 1,873 passed. Chromium: 173 passed, including the offline documentation bundle. The transport and release harnesses now select the test database rather than always using SQLite.

| Fix | Permanent validation |
|---|---|
| P2-F01–03 · Session recovery, missing replies, work limits | `stdio.test.ts` exercises ambiguous 404s, early EOF, wrong IDs, failed and concurrent recovery, deadlines, overload, control messages and UTF-8 queue accounting. Preserve `X-Curio-Mcp-Session: not-found` at the reverse proxy. |
| P2-F04, F09 · Profile paths and refresh rotation | `proxy-auth.test.ts` checks prefixed endpoints, redirect boundaries, live and abandoned owners, replacement credentials and doctor cancellation. `cli.test.ts` runs three concurrent CLI processes. |
| P2-F05–07 · Bounded reads | `mcp-bounded.test.ts` reconstructs escaped and Unicode source inside the requested range on a 512-character path, checks the 256 KiB serialized limit and continues a wide manifest and file-scoped search. |
| P2-F08 · Normalized commands | `retry-api.test.ts` starts keyed forks and proposals from either REST or MCP, then retries via slug, resource URI and canonical URL. Each operation commits once. |
| P2-F10 · Release workflow | `phase2-release.test.ts` runs HTTP → HTTP, HTTP → stdio, stdio → HTTP and stdio → stdio. The owner approves via the browser-facing REST route; Playwright covers the browser UI separately. |

**Verification:** the parity suite drives a real HTTP peer and a spawned stdio peer through the same cases, and the release suite repeats the two-agent workflow over both. `packages/curio-mcp/test/stdio.test.ts` adds unit hardening for incremental SSE, bounded server requests, uncertain-failure no-replay, session recovery and stdout backpressure. The bounded-read comparison in [performance-baselines.md](docs/performance-baselines.md#bounded-reads-and-context-cost-phase-2) measures a full read plus patch at 583,328 bytes over two round trips against 18,891 bytes for a single-file bounded read plus patch, a 30.9× transfer reduction on the Phase 1 large-bundle fixture; a manifest costs one optional round trip and 17,752 bytes. The retry contract is covered at both transports and in service-level suites for create, fork, comment, proposal, sharing and export side effects. The transfer figures are the recorded Phase 2 baseline; the regression suite checks the reduction, not a fixed byte count.

### [x] 2.1 P1 · Connector + server · Test and implement bidirectional stdio — inspected

**Implemented and verified.** `packages/curio-mcp/src/transport.ts` is a message-level proxy: it parses SSE incrementally on both the standalone `GET` stream and streaming POST replies, forwards host replies and cancellations immediately, opens the event stream when elicitation is advertised or after the first accepted subscription, bounds outstanding server requests (16) and stdout (256 lines / 8 MiB), serializes the handshake, and sends `DELETE /mcp` on shutdown. Only on a session `404` marked `X-Curio-Mcp-Session: not-found` before dispatch, it re-initializes, re-subscribes only URIs the server still accepts, reopens the stream and retries **once**; a request whose connection failed after sending is never replayed. Tests: `packages/curio-mcp/test/transport-parity.test.ts` (initialize and tool listing, create → patch → read, resource notifications, inline approve and deny, elicitation timeout → web confirmation fallback, a host outside `ELICITATION_CLIENT_ALLOWLIST`, cancellation of a blocked call, session loss → recovery without a duplicate artifact, five concurrent creates) and `packages/curio-mcp/test/stdio.test.ts` (incremental POST SSE, bounded server requests, uncertain-failure no-replay, cleanup). `packages/curio-mcp/test/phase2-release.test.ts` runs the two-agent workflow over Streamable HTTP and the spawned connector. See [mcp-transport.md](docs/mcp-transport.md).

**Baseline evidence:** `connector/proxy.ts:75–113` sent POST requests and buffered `response.text()` before parsing SSE. It had no independent GET event stream. `apps/server/test/elicitation.test.ts:52–74` opens such a stream for direct HTTP. `packages/curio-mcp/test/stdio.test.ts` exercises basic RPC and handshake ordering, not asynchronous parity.

- Write one shared transport suite before replacing the proxy. Evaluate the official MCP SDK transport against the connector's supported Node versions. Preserve client attribution and the existing confirmation allowlist.
- Support incremental events, server-initiated requests and replies, cancellation, backpressure, bounded in-flight work, cleanup, reinitialization and authorized resubscription. Never replay uncertain mutations automatically.
- **Done when:** HTTP and stdio both pass initialize, create/patch/read, resource notification, inline approval/denial, timeout fallback, cancellation, disconnect and reconnect tests. Unsupported hosts must retain web confirmation.

### [x] 2.2 P2 · Connector · Reuse OAuth credentials — inspected

**Implemented and verified.** `packages/curio-mcp/src/agent/token-provider.ts` prefers explicit credentials (`CURIO_TOKEN`/`--token` with a required explicit URL), then a saved OAuth profile whose normalized origin and path match the requested `CURIO_URL`; a mismatched profile is refused with login guidance rather than sending a token to another server. Access tokens last 15 minutes and refresh when at most 60 seconds remain; refreshes use a private directory with an owner-specific marker and a 15-second deadline. The connector re-reads the profile under the lock and only reclaims stale markers after 30 seconds if the owner is gone. `authorizedFetch` refreshes once on `401`, and `safeFetch` preserves the configured path prefix and rejects redirects outside that prefix or origin. `curio-mcp doctor [--url <url>] [--json]` probes `GET /api/v1/me`, MCP `initialize` and `tools/list` with a 5 s per-probe deadline, never creates or mutates anything, reports only redacted diagnostics off the protocol stream, exits `1` on any `error` check and `0` when only `warn` checks remain. Tests: `packages/curio-mcp/test/cli.test.ts` (stdio with saved credentials and no token/URL, explicit token precedence, saved-profile mismatch, revoked refresh token, concurrent refresh rotation, doctor JSON without token leakage), `packages/curio-mcp/test/proxy-auth.test.ts`.

**Baseline evidence:** `connector/cli.ts:210–236` required a static environment token for proxy mode. `connector/agent/token-provider.ts:46–119` already supported refreshed OAuth credentials.

- Prefer explicit credentials, then a matching saved server profile, otherwise give login instructions. Never send credentials to another origin. Serialize refreshes across concurrent callers to avoid refresh-token replay.
- Add `curio-mcp doctor` for reachability, authentication, scopes and capabilities. Keep diagnostics off protocol stdout and redact secrets.
- **Done when:** a signed-in user can start stdio without copying a long-lived token. Cover expiry, concurrent refresh, revocation, server mismatch and explicit static credentials.

### [x] 2.3 P1 · MCP + data layer · Bound agent reads — inspected

**Implemented and verified.** `curio_get` accepts `manifest: true`, one validated bundle `file`, `line_start`/`line_end`, literal `search`, a version-pinned `cursor`, and `if_sha256`; `curio_diff` accepts `summary: true` and a single `file`; `curio_patch` accepts `if_sha256` as a preflight beside `parent_version`. One response is capped at 64 KiB of source, 2,000 lines, 50 matches (each line clipped to 320 UTF-8 bytes), 200 manifest entries and 256 query characters, and pages never split a UTF-8 code point or surrogate pair. Source, manifest and search payloads are fenced (`<untrusted_artifact_source>`, `<untrusted_artifact_manifest>`, `<untrusted_artifact_search>`; the source fence gets a nonce only when the content itself contains the marker) with `untrusted: true` / `untrusted_kinds` in structured content. Bounded and conditional reads are source-only: combining them with `include_comments`, `include_pending` or `include_checks` is `400 invalid_request` naming the incompatible field. A cursor that conflicts with an explicit version is `409 read_cursor_conflict`, an unparseable cursor is `400 invalid_cursor`, and a pruned version stays `404`; concatenating one file's pages reproduces it exactly. Tests: `apps/server/test/mcp-bounded.test.ts` (file and manifest reads, hard bounds, continuations, search, unchanged preflight, diff summary/file, authorization, incompatible expansions, fencing, schema bounds, the measured single-file comparison), `packages/curio-mcp/test/phase2-release.test.ts` (agent B inspects one file without receiving the rest of the bundle).

**Baseline evidence:** `server/routes/mcp.ts:304–308` emitted pretty-printed text and structured content for the same payload. This duplicated serialized data; actual model-context cost depends on the host. `mcp.ts:1858–1898` already supported individual bundle-file resources.

- Add opt-in file manifests, line ranges, bounded search, content-hash conditional reads and diff summaries. Preserve existing text-only clients and version-pinned reads. Provide actionable continuation metadata for bounded results.
- Classify user-entered data from comments, pending edits, storage, connectors, proposals and source. Preserve explicit untrusted delimiters and structured markers where required. Never let content confer permissions.
- **Done when:** an agent can inspect and patch one file without receiving the full bundle. Compare serialized bytes and round trips against phase 1; test Unicode boundaries, invalid paths, stale versions, restricted roles and both response representations.

### [x] 2.4 P2 · Backend · Add safe mutation retries — proposed

**Implemented and verified.** `apps/server/src/services/idempotency.ts` binds an optional key to the authenticated principal, authenticated operation, normalized target and a stable hash of the input for **24 hours**; the key is trimmed, must be 1–255 characters with no control characters, and is claimed in the same repository transaction as the mutation. A losing concurrent request replays the winner's stored, content-free reference only after re-checking the caller's current source/result access and scope; side effects (audit, broker, tags, mentions, notifications, invite mail) run only for a fresh execution. Reusing a key with different input is `409 idempotency_mismatch`, an unfinished concurrent claim is `409 idempotency_conflict`, a malformed/empty/oversized key is rejected before any write, and a corrupt reference fails closed as `500 idempotency_corrupt` rather than re-executing. REST uses the `Idempotency-Key` header and MCP uses `idempotency_key` with one shared schema. Supported mutations are create, fork, comment creation, proposal create/reapply/merge/reject, share, revoke, public-link toggle, export (single and bulk) and `curio_set_governance` **only when `public` is the sole setting**; `curio_update`, `curio_patch`, restore, delete and storage writes keep their optimistic-lock contracts and reject/ignore keys. Tests: `apps/server/test/retry-api.test.ts` (both transports, keyed replay, unkeyed additivity, invalid/mismatched keys, revoked access, keyed governance), `apps/server/test/idempotency.test.ts`, `apps/server/test/{sharing,proposal,export}-retries.test.ts`.

Start with create, fork and comment creation. Bind optional idempotency keys to the authenticated principal, operation and normalized request hash. Commit deduplication with the mutation. Recheck current authorization before returning an earlier result. Document expiry and mismatch behavior. Extend to proposals, sharing and exports after validating side effects.

**Done when:** concurrent identical requests and a lost-response retry produce one mutation and one set of side effects. Reusing the key with different input returns a conflict. Revoked access cannot recover a prior response.

**Phase exit:** the same workflow is automated over both transports in `packages/curio-mcp/test/phase2-release.test.ts`. Agent A creates a two-file artifact and subscribes; agent B reads only `app.js` through the bounded read, stages a proposal against v1, and a human owner merges it in the browser path (v2 notifies both subscribers); A receives the update, hits `409 version_conflict` from its stale parent with the intervening diff, rebases and publishes v3; revoking B makes its next read fail with the uniform `access_denied`, refuses its resubscribe, and lets A's v4 notification reach A alone. Both agents can independently use Streamable HTTP or the spawned stdio connector.

```bash
pnpm test:sqlite packages/curio-mcp/test/{stdio,transport-parity,phase2-release,proxy-auth,cli,agent-security}.test.ts apps/server/test/{mcp,mcp-bounded,retry-api,idempotency,sharing-retries,proposal-retries,export-retries,elicitation,mcp-proposal-tools,oauth}.test.ts
pnpm test:pg
pnpm test:e2e:built e2e/review-handoff.spec.ts e2e/review-loop.spec.ts
```

## Phase 3 — The artifact experience

### Corrective sprint following validation of `61ec79f`

- [x] P3-F01–03: keep draft and committed parent separate, including cleared edits, updates during saves, and a competing publish. Pause automatic reloads while the source has local changes.
- [x] P3-F04–05 and F10: display-only MCP responses exclude executable and bundle bodies. Excerpts normalize line endings. Pinned links preserve and validate deployment prefixes.
- [x] P3-F06–08: prioritize changed files, report exact totals and clipped runtime references, and distinguish invisible output from an incomplete visibility sample.
- [x] P3-F09: stop at 11 authorized pins for a ten-entry handoff and use retention existence queries. Also fixed a concurrent keyed proposal-merge replay race exposed by Postgres validation.
- [ ] P3-F11: record actual Claude Desktop and VS Code Copilot acceptance using the [external host checklist](docs/phase3-verification.md#external-host-acceptance-checklist).

[Local release checks](docs/phase3-verification.md#corrective-release-checks): typecheck, lint, build, Helm, SQLite (1,938 passed, 2 skipped), Postgres 16 (1,940 passed), Chromium (208 passed) and performance gates passed.

### [x] 3.1 P1 · Web + MCP + security · Inline previews — inspected

**Implemented and verified.** `server/services/mcpApp.ts` offers the fixed `ui://curio/preview.html` document only to a host that advertises `io.modelcontextprotocol/ui` with `text/html;profile=mcp-app`. `curio_get` advertises `_meta.ui.resourceUri` and, on a successful read, attaches a schema-1 `curio/preview` payload pinned to the exact returned version: title, type, version, hash, canonical `/a/{slug}/v/{n}` URL and a bounded inert excerpt for safe text formats. Use `preview_only: true` for link-only HTML, React, SVG and bundle responses. Ordinary editing reads still include source. The app loads no remote resource, executes no artifact code, receives no capability or token, accepts messages only from its direct parent, and opens only the exact origin/path after a genuine user activation. Text-only hosts keep byte-identical `content`/`structuredContent` and no `_meta`; the 25-tool roster is unchanged. Tests: `apps/server/test/mcp-app-preview.test.ts` (14 tests), `e2e/mcp-app-preview.spec.ts` (4 focused browser-host cases), and `e2e/phase3-workflow.spec.ts` (1 phase-exit case over opaque-origin HTTP and spawned-stdio hosts, inert Markdown, text-only HTTP and CLI fallback at `fb97ccf4fd`). Evidence: [phase3-verification.md](docs/phase3-verification.md#31-static-mcp-apps-preview). External Claude Desktop and VS Code Copilot acceptance remains pending manual sign-off; a security review is required before any interactive execution.

`server/routes/mcp.ts` advertises tool schemas and returns links and resource metadata. It did not advertise an [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) UI resource at the baseline. Check the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) before selecting test hosts.

- Pilot a trusted read-only `ui://` viewer referenced by `_meta.ui.resourceUri`. Show title, exact version, preview and open-in-browser action. Preserve URL, text and `curio://` fallbacks.
- Never run user-authored code in the trusted host-facing app. Keep artifact code in a separately isolated renderer with no direct host tool access. If isolation cannot be guaranteed, display a safe static preview or link. Do not relax sandbox flags, CSP, origin separation or consent.
- **Done when:** two compatible hosts show a preview, a text-only host remains usable, and revoked, historical and unsupported-host cases fail safely. Require a security review before interactive execution.

### [x] 3.2 P1 · Web + server · Shorten the viewer critical path — inspected

**Implemented and verified.** `server/services/viewerDescriptor.ts` serves `GET /api/v1/artifacts/{slug}/viewer-descriptor?version=N` as `{ artifact, render_doc, file_manifest }`: metadata-only artifact plus the exact-version render document for HTML/React, exact source for source-driven viewers, and no comments, history, grants or refresh state. The document is bound to the version the metadata read resolved, re-reads once on a race, then answers `409 viewer_descriptor_race`; malformed versions are `400` and anonymous reads are rate-limited first. The browser loads secondary data independently and fetches executable source only for source actions. Tests: `e2e/viewer-critical-path.spec.ts` (18 cases). Measurement: cold gallery JS was 170,821 B at p75 against the proposed 200 KiB, and the recorded viewer comparison is in [performance-baselines.md](docs/performance-baselines.md#phase-3-re-measurement-initial-gallery-js-and-viewer-traces); limits and targets are recorded in [phase3-verification.md](docs/phase3-verification.md#32-viewer-critical-path-and-measurements).

`web/pages/ArtifactPage.tsx:480–502` loaded the artifact and comments before starting HTML/React render-document prefetch at the baseline. Keep existing route splitting and prefetching. Evaluate a lightweight viewer descriptor that starts sandbox rendering while comments and history load independently. Fetch executable source only when needed; preserve source-driven viewers.

**Done when:** compare cold and warm traces to phase 1, verify the displayed version matches the requested version and prove unrelated editor chunks stay off the basic HTML path. Proposed targets, subject to baseline: compressed initial gallery JS under 200 KiB, warm usable preview under 1 second, p75 LCP under 2.5 seconds and p75 INP under 200 ms. Local build asset totals are not initial transfer measurements.

### [x] 3.3 P1 · Review + QA · Preview-first publishing and visual comparison — inspected

**Implemented and verified.** `server/services/proposalComparison.ts` adds bounded `comparison` metadata to the proposal diff, computed only from the exact base and staged payloads: source counts/changed files, inferred runtime API and connector-tool use (always labelled `inferred`), inherited live declarations (`grants: "inherited"`, `changes_access: false`) and safe live refresh context. `web/components/ProposalComparison.tsx` validates both exact descriptors and renders them side by side; a pruned base is explicitly unavailable and is never replaced by live content. `server/services/confirmations.ts` exposes `privilege_changes` from the immutable queued payload on `/confirm/:id`, pending reads and inline elicitation: added capabilities, exact added connector tools (or an honest older-row state), grant principals and roles, `changes_access` and truncation. Diagnostics extend the existing check frames with bounded counts: blank output (re-measured, then persisted as the existing `other` category), missing script/stylesheet dependency, startup error, horizontal overflow, and advisory accessibility hints; only category/positions are persisted. Tests: `apps/server/test/proposal-comparison.test.ts` (8), `apps/server/test/capability-gate.test.ts` (14), `apps/server/test/proposal-checks.test.ts` (7), `apps/web/test/browser-checks.test.ts` (32), `e2e/proposal-comparison.spec.ts` (4), `e2e/startup-diagnostics.spec.ts` (7). Evidence: [phase3-verification.md](docs/phase3-verification.md#33-proposal-comparison-privilege-deltas-and-diagnostics). No automatic repair loop was added.

Build on `server/services/{browserChecks,proposalChecks,proposalRender,proposals}.ts`. Compare exact base and staged content side by side. Show source changes, added runtime permissions and connector tools. Separate live-data changes from code changes. Add bounded diagnostics for blank renders, missing dependencies, startup errors, overflow and accessibility.

**Done when:** a reviewer can identify newly requested privileges before approval. Checks stay bound to the exact payload hash, never substitute live content for a pruned base and never grant proposal preview capabilities. Bound any automated repair iterations.

### [x] 3.4 P1 · MCP + product · Cross-agent handoff — inspected

**Implemented and verified.** `server/services/handoff.ts` serves `curio://{slug}/handoff` as a `text/plain` resource template (never a `resources/list` row). It returns the exact current version and hash, bundle manifest, latest change, exact-version published checks, permission-filtered source pins, and — only to a contributor or above with inbox access — open edit tasks and proposals. It requires `curio:read`, the artifact allowlist and the live effective role; anonymous public-link visitors are denied. Authored strings are escaped JSON in `<untrusted_artifact_handoff>` / `<untrusted_artifact_manifest>`, the text is capped at 24 KiB with explicit truncation flags, and it returns no source, compiled JS, staged payload or audit row. Tests: `apps/server/test/mcp-handoff.test.ts` (2), `packages/curio-mcp/test/handoff-resource.test.ts` (4, Streamable HTTP and the spawned stdio connector), and `e2e/phase3-workflow.spec.ts` (the fresh stdio session resumes from the handoff after human approval and then fails uniformly after revocation). Evidence: [phase3-verification.md](docs/phase3-verification.md#34-handoff-resource).

Expose a compact permission-filtered handoff, for example `curio://{slug}/handoff`. Include the current version and hash, file manifest, last change, open tasks, pending proposals, exact-version checks and dependency freshness. Distinguish observed facts from authored intent and fence untrusted text. Reuse existing review and agent inbox services.

**Done when:** a second agent can identify the latest version, outstanding work and relevant files without prior conversation context or a full-source read. Restricted roles receive no hidden review or collaborator information.

**Phase exit:** the create → static inline preview → targeted revision → human approval → handoff workflow is covered by `e2e/phase3-workflow.spec.ts` over an opaque-origin HTTP Apps host and a spawned-stdio Apps host, with a text-only HTTP host and a spawned CLI `get` fallback; handoff and legacy resources also run over both transports. Manual Claude Desktop and VS Code Copilot acceptance remains pending. See [phase3-verification.md](docs/phase3-verification.md) for the evidence classes and the external-host checklist.

```bash
cmp packages/curio-mcp/SKILL.md skills/curio/SKILL.md
pnpm test:sqlite apps/server/test/mcp.test.ts
pnpm test:sqlite apps/server/test/{mcp-app-preview,mcp-handoff,handoff,viewer-descriptor,proposal-comparison,proposal-retries,browser-checks,capability-gate,proposal-checks}.test.ts apps/web/test/{browser-checks,viewer-load,ui-bugs-regression}.test.ts packages/curio-mcp/test/handoff-resource.test.ts
pnpm exec playwright test e2e/mcp-app-preview.spec.ts
pnpm exec playwright test e2e/startup-diagnostics.spec.ts
pnpm exec playwright test e2e/{proposal-comparison,startup-diagnostics,viewer-critical-path}.spec.ts
pnpm exec playwright test e2e/phase3-workflow.spec.ts
```

## Phase 4 — Scale, portability and maintenance

### [x] 4.1 P1 · Data layer · Batch export reads — inspected

**Implemented and verified.** `server/services/export.ts` resolves pinned versions in chunks of `BULK_VERSION_CHUNK` (50, the repository's one-statement parameter cap): a three-column `(artifact_id, version, byte_size)` pass settles the artifact and 64 MiB ceilings before any payload is read, then `findVersionsByRefs` reads a narrow `artifact_id, version, title, type, language, content, files_json` projection in candidate order. `planVersionReadGroups` keeps one payload statement near an 8 MiB budget and reads a version larger than that alone. `compiled_js` and `content_sha256` are never selected. Tests: `apps/server/test/phase4-export-perf.test.ts` (2 tests, SQLite and Postgres 16) asserts statement counts, chunk bounds, projection, row order, payload equality and peak bytes; a 120-candidate service test proves one lookup per chunk and the same worker order. Measured: 20/50/101 artifacts use 1+1, 1+1 and 3+3 version statements instead of 20/50/101, with identical ordered payloads; 5 React bundles read 385 bytes instead of 20,465 because compiled JS is skipped; three 9 MiB versions are read one at a time. The recorded Phase 1 whole-export figure (109 statements) predates the release-time permission reauthorization and current exports also re-list included IDs after conversion, so the current whole-export count is higher and was not re-measured. Those statements also include listing and queue work, not only version reads; the figures are not the same denominator and are not subtracted. See [phase4-verification.md](docs/phase4-verification.md#41-batched-exact-version-reads).

`server/services/export.ts:653–678` awaited one version query per artifact at the baseline. Done when version-query count scales with batches rather than individual items, with identical ZIP contents, permissions and byte-limit behavior.

### [x] 4.2 P1 · Platform · Recover sessions and bound resource use — inspected/proposed

**Implemented and verified.** MCP sessions are admitted before the SDK handshake at 1,000 per replica and 50 per principal, reclaimed by a 30-minute idle TTL swept every 60 s, `DELETE`, credential revocation or drain. Resource subscriptions are bounded by the broker at 500 per artifact, 25 per principal and 2,000 per replica, with in-flight reservations bounded before authorization. Costly lanes (export, transpile, AI, connector) use `services/workLimits.ts`: bounded slots, bounded wait queue, `503 work_overloaded` with `Retry-After` and a reason of `overloaded`, `queue_full` or `queue_timeout`; export queue files are capped at 64 jobs / 256 MiB. A replacement replica returns `404` with `X-Curio-Mcp-Session: not-found`; the connector re-initializes, replays only still-authorized subscriptions (retrying capacity refusals with a 1–30 s backoff), and recovers an **idle** stream loss on its own with 250 ms–30 s backoff. Drain answers new and stale sessions with `503` + `Retry-After`. Tests: `apps/server/test/phase4-sessions.test.ts` (9), `apps/server/test/phase4-overload.test.ts` (18) and `packages/curio-mcp/test/phase4-restart.test.ts` (9) on SQLite and Postgres 16 cover replica/principal caps, idle sweep, drain, subscription admission and cancellation races, revoked-token cleanup, every lane's overload and release, authorization after a queue wait, upstream byte caps, queue retention and idle/capacity recovery. Metrics are fixed-name, content-free and in-process (`curio_work_<lane>_*`, `curio_mcp_sessions_*`, `curio_mcp_subscriptions_*`, `curio_mcp_session_recoveries_total`, `curio_mcp_revocation_latency_ms`). Limits are per replica; deployment capacity is the sum. Keep ClientIP affinity on the chart's server Service for multi-request session continuity: without affinity or equivalent sticky routing, a later request can reach another replica and receive the marked 404, so the client must re-initialize and in-flight server requests are lost. Recovery is a path, not a guarantee under arbitrary routing. See [phase4-verification.md](docs/phase4-verification.md#42-replica-recovery-bounded-admission-and-measured-limits).

At the baseline `server/routes/mcp.ts` kept sessions in a process-local map with a 30-minute inactivity TTL, and ClientIP affinity did not preserve sessions across pod replacement. Done when restarting a replica restores authorized subscriptions without duplicate writes, overload yields bounded actionable failures while ordinary reads remain available, and any Helm change passes `./scripts/helm-verify.sh`.

### [x] 4.3 P2 · Backend + product · Portable artifact bundles — inspected

**Implemented and verified.** `services/portable.ts` serves `POST /api/v1/artifacts/:slug/portable` and `POST /api/v1/artifacts/import`; `packages/curio-mcp` adds signed-in `export <slug> --out <file>` and `import <file>` commands. The archive is `curio.portable` v1 with `manifest.json`, `source/content` or `source/<path>`, `assets/<asset id>__<filename>` and optional `archive/history.json` / `archive/comments.json`. History and comments are separate opt-ins, authorized again at read time; comments are never included for a public-link artifact. Export needs live `download` rights and `curio:export`; import needs an unrestricted write credential and creates a private v1 owned by the caller. The codec (`services/portableArchive.ts`) accepts only STORE, UTF-8, regular-file entries with no directories, symlinks, encryption, data descriptors, comments, extra fields or prepended/multi-disk data; it validates every header, offset, CRC-32, size, path and digest. Bounds: 25 MiB wire/expanded, 256 entries, 128 source files/assets/dependency pins, 200 records, 1 MiB record text, 512-character paths. Import republishes the source through the normal policy/secret-scan/compile path with empty capabilities, refuses if destination normalization would change the declared `content_sha256`, re-sniffs/re-encodes/scans assets under destination quota and policy, stages blobs, and commits artifact/version/assets in one transaction with nothing left behind on failure. Privileges, credentials, connector state, storage, proposals and runtime state never travel. Evidence: `e2e/phase4-portability.spec.ts` (1 test, 12.1 s SQLite and 11.8 s in a disposable Postgres 16 container) runs two isolated deployments offline: agent A creates, agent B proposes, the human approves in the drawer, a fresh stdio host resumes from `curio://{slug}/handoff`, the CLI exports with history/comments, the CLI imports into B with an identical source hash and a fresh private v1, the copy renders with all non-local and A-origin requests aborted, and A's URL, history and grants stay intact. See [phase4-verification.md](docs/phase4-verification.md#43-portable-archives).

Done when an export from A imports into a clean B with verified source hashes and offline rendering, malformed archives are rejected without partial imports, and the docs state what a portable export does and does not back up.

### [x] 4.4 P2 · Maintainers · Split large modules behind contract tests — inspected

**Implemented and verified.** `apps/server/src/routes/mcp.ts` is now a 330-line composition point over `routes/mcp/`: `server.ts` (transport), `sessions.ts` (lifecycle and admission), `resources.ts`, `results.ts`, `contracts.ts`/`registry.ts` and `tools/`. `apps/server/src/services/artifacts.ts` is a 340-line facade over `services/artifacts/` (`reads`, `library`, `versions`, `publishing`, `mutations`, `context`, `types`). `apps/web/src/pages/ArtifactPage.tsx` uses `pages/artifact/` hooks for viewer loading/document/state/refs, comments, history, live events, editor actions and the editor session. `services/portable.ts`, `portableArchive.ts`, `portableAssets.ts` and `workLimits.ts` are new focused modules. The existing `apps/server/test/artifact-service-contracts.test.ts`, `apps/server/test/mcp-registry-contracts.test.ts`, `apps/web/test/viewer-load.test.ts`, `apps/web/test/viewer-state.test.ts`, `apps/server/test/viewer-descriptor.test.ts`, `apps/server/test/portable-archive.test.ts`, `apps/server/test/portable-rest.test.ts` and `packages/curio-mcp/test/portable-cli.test.ts` suites are the contract and race tests; the Phase 4 batch adds replica replacement, admission races, per-app gate isolation, archive codec/refusal cases and the two-deployment round trip. The advertised 25-tool roster, scope filtering, error shapes, audit semantics and user-visible behavior are unchanged. This capture re-ran the Phase 4 suites and the ten contract/race suites named in [phase4-verification.md](docs/phase4-verification.md#44-module-boundaries-and-contract-tests), but not every web or artifact-service suite.

Done when focused changes preserve advertised tool contracts, scope filtering, error shapes, audit semantics and user-visible behavior. No single rewrite or new state library was introduced.

**Phase exit:** the replacement-replica, bounded-overload, export-batch and portable round-trip scenarios are automated on SQLite and Postgres 16, with the offline portability spec on both dialects and the per-replica limits published in [production readiness](docs/production-readiness.md#bounded-work-and-mcp-state) and [phase4-verification.md](docs/phase4-verification.md). External multi-replica load/fault testing, hostile-archive fuzzing and cross-operator transfer remain pending and are not claimed.

## Optional product work after the core workflow

1. **Workspace view:** combine folders, dependencies, activity, overdue refreshes, failed checks and pending reviews into a permission-aware project overview. Validate with multi-artifact teams before adding another hierarchy.
2. **Reusable datasets:** build typed, versioned, read-only data bindings on existing connectors, storage, dependencies and freshness metadata. Require consumer permission checks and explicit revocation behavior before broad rollout.

Defer a proprietary chat client, general agent orchestrator, plugin marketplace, native desktop wrapper and extra specialized formats. None is a prerequisite for cross-agent continuity. Do not introduce unrestricted artifact execution or network access.

## Definition of done for every phase

- Add permanent regression tests for changed behavior. Each issue's PR should name its fixture, expected result, actual result and relevant performance delta. Run the focused commands above plus any new test files. Phase 3 evidence is recorded by fixture and command in [phase3-verification.md](docs/phase3-verification.md); it distinguishes simulated coverage from still-pending external host acceptance.
- Run `pnpm test:pg` with Docker for server service, database or migration changes. Keep migrations additive in both dialects. Verify security invariants in dedicated tests, including anonymous, scoped-agent and revoked-access cases where applicable.
- Update [PRD](docs/PRD.md), [README](README.md), relevant operator docs and [portable skill](packages/curio-mcp/SKILL.md) for contract changes. Copy the skill byte-for-byte to `skills/curio/SKILL.md`. Follow `AGENTS.md` for policy configuration and chart changes.
- Before committing implementation work, run the repository-wide gates below. Record skipped or blocked checks explicitly; a focused pass is not a full release sign-off.

```bash
pnpm typecheck && pnpm lint && pnpm test
pnpm build && pnpm test:e2e
```

**Release demonstration:** create a dashboard with one agent, revise one file with a second, approve it in a browser, resume work from a third host without the original conversation, then export and reimport it. Preserve the original artifact's URL and version history throughout collaboration, enforce permissions on each operation, and verify the imported copy against its manifest.

# Phase 3 verification: static previews, faster viewing, review and handoff

**Status:** the corrective work on top of `61ec79f` passed the local release checks below. Claude Desktop and VS Code Copilot still require **manual sign-off**. The original focused capture and timings below are historical, not a substitute for a run in either product.

## Corrective release checks

- Typecheck, lint, production build, skill mirror and Helm verification passed. SQLite: 1,938 passed, 2 skipped. Postgres 16: 1,940 passed. Chromium: 208 passed, including offline docs, mixed-host workflow and CLI fallback.
- All five-sample browser gates passed. Cold gallery JS p75 was 170,821 compressed bytes. Warm React time to usable was 379 ms at p75. The server checker passed 11 invariants over 81 metrics and 15 counts.
- Viewer tests keep cleared drafts on their original parent after failed hydration, stop Markdown reload loops, preserve typing through HTML/React/Markdown/CSV saves and verify a racing third version still causes a genuine conflict.
- Preview tests inspect the entire display-only response, not just the excerpt. The same tests cover normalized line endings, the 80-line cap and prefixed URLs.
- Comparison tests cover a change beyond file 100, clipped API location lists, and same-key merges racing before the proposal read or publish preflight. Hidden-only output fails checks on both viewports; truncated empty samples are inconclusive.
- With 12 readable pins the handoff shows 10, makes 11 existence checks and reads no full dependency versions. Restricted pins do not consume the readable limit.

Phase 3 does not change the 25-tool roster. It adds two resources — `ui://curio/preview.html` for compatible MCP Apps hosts and `curio://{slug}/handoff` for agents — plus a viewer bootstrap, a proposal comparison and bounded diagnostics. The normative contracts are in [PRD](PRD.md) AI-13, AI-14, WEB-10, CO-8 and RD-10; transport behaviour is in [mcp-transport.md](mcp-transport.md#6-resources-beyond-artifact-reads).

## Evidence classes

| Class | Meaning on this page |
|---|---|
| **Automated** | A focused test ran here and passed. The command and the observed count are recorded. |
| **Recorded measurement** | A measurement captured by the repository tooling and stored in [performance-baselines.md](performance-baselines.md). It is not re-run by this documentation change. |
| **Simulated host** | A genuine MCP Apps handshake and document in Playwright, driven by an offline host page. The phase-exit workflow runs an opaque-origin host over Streamable HTTP and another over the spawned stdio connector; it proves protocol and isolation behaviour, not a commercial host's UI. |
| **Pending manual** | No evidence yet. It must be performed against the official host and recorded before it can be called accepted. |

Nothing below is a PR number, a CI run, a release sign-off or an external certification. A focused pass is not a full gate.

## What shipped

| Item | Surface | Implementation |
|---|---|---|
| 3.1 | Trusted static MCP App | Negotiated `io.modelcontextprotocol/ui`; fixed `ui://curio/preview.html`; `_meta` preview pinned to the exact `curio_get` version; exact-version open link; unchanged text-only result. HTTP and stdio opaque-origin hosts, plus text-only and CLI fallbacks, are exercised by the phase-exit workflow. No artifact code executes in the host. |
| 3.2 | Viewer critical path | `GET /api/v1/artifacts/:slug/viewer-descriptor` returns metadata plus the exact-version render document for HTML/React, or the exact source for source-driven viewers; comments, history and grants load separately. |
| 3.3 | Proposal comparison and diagnostics | Side-by-side exact base and staged frames, inferred runtime use, inherited declarations and live context; authoritative privilege delta on owner confirmation; bounded blank, dependency, startup, overflow and accessibility findings on published checks and proposal checks. |
| 3.4 | Handoff resource | `curio://{slug}/handoff` template over Streamable HTTP and stdio, metadata-only and bounded. |

## 3.1 Static MCP Apps preview

### Fixtures and expected/observed results

| Fixture | Expected | Observed | Evidence |
|---|---|---|---|
| Host advertises `io.modelcontextprotocol/ui` with `text/html;profile=mcp-app`; artifact is Markdown v2 | `curio_get` advertises `_meta.ui.resourceUri`; the result carries a schema-1 preview pinned to v2 with title, type, hash and `/a/{slug}/v/2`; roster unchanged | Exactly that; all other tools stay UI-free; `content` and `structuredContent` are identical to a text-only session | `apps/server/test/mcp-app-preview.test.ts` (8 tests, passed) |
| Host advertises nothing, an empty extension, a wrong MIME type, or another extension name | No `_meta` anywhere; legacy text result still contains the body | No `_meta`; body and structured result unchanged | same suite |
| Artifact v1 exists but current is v2; `curio_get version:1` | Preview shows v1 only; v2 marker absent from the whole result | v1 text only; v2 absent; pruned/missing version returns a uniform error with no preview | same suite |
| Metadata-only, `if_sha256`, bounded line read, bundle manifest | Preview available only when the exact content was read; no extra source in `_meta` | `preview.available: false`; no tail marker or bundle body in the result; bounded envelope stays inside 256 KiB | same suite |
| Fixed `ui://curio/preview.html` with a `curio:read` credential | Deterministic document, `text/html;profile=mcp-app`, restrictive CSP, no remote dependency, no iframe/image, no discovery row | Byte-identical on repeated reads; CSP contains `default-src 'none'` and `connect-src 'none'`; `resources/list` unchanged; artifact-scoped credential may read it because it holds no artifact data | same suite |
| Credential without `curio:read` | Scope guidance, no document | `curio:read` error; no contents | same suite |
| Offline browser host over HTTP: real `ui/initialize` → `initialized` → `tool-result`; host page on a synthetic origin; every non-local request aborted | Title, `v1`, inert excerpt, ready state, exact open href; no script execution; no parent DOM access; no remote request | All assertions passed, including a literal `2026-01-26` protocol and a blocked remote list of `[]`; click requests only the exact URL | `e2e/mcp-app-preview.spec.ts` (3 tests passed in 10.7 s) |
| Forged result with an evil URL, wrong/missing version, or message from another iframe | Error state, no stale preview, no navigation, no execution; a later genuine result recovers | Error state and cleared preview; other frame ignored (`otherMessages` 0); genuine result recovers; no navigation | same spec |
| Host without `openLinks`, incompatible protocol, delayed/open-link error, programmatic click | Exact URL shown when links are unavailable; incompatible protocol fails before `initialized`; no navigation from a non-user click or a superseded reply | All observed as expected; incompatible host received only `ui/initialize` | same spec |
| Text-only session in the same spec | Legacy `content`/`structuredContent`, no `_meta` | Same result as the UI session's legacy fields | same spec |

### What the simulated host proves and does not prove

The harnesses prove negotiated metadata, version pinning, inert rendering, message source checks, exact-link validation, fail-closed protocol handling and the text fallback. The phase-exit spec additionally drives two **opaque-origin** hosts — one preloaded over Streamable HTTP with `ui/open-link`, one mounted late over the spawned stdio connector without it — and asserts that every accepted app message arrives from origin `"null"`, the frame cannot reach the host document, and no off-box request is attempted. It does **not** prove how Claude Desktop, VS Code Copilot or any other commercial host displays, sizes, sandboxes or navigates the app. Those hosts can differ in webview origin, CSP enforcement, link handling and lifecycle.

Two distinct checks are easy to conflate:

- **Negotiated advertisement.** `curio_get` advertises `_meta.ui.resourceUri` and its result carries `_meta["curio/preview"]` only for a host that negotiated `io.modelcontextprotocol/ui` with the MCP App MIME type. A host that did not negotiate gets no adapter metadata at all.
- **Scope-only fixed resource read.** `resources/read` of `ui://curio/preview.html` requires `curio:read` but no artifact scope, because the document contains no artifact data. An artifact-scoped credential can read the fixed app even when the artifact is outside its allowlist; that grant does not make any artifact preview available.

Use `curio_get` with `preview_only: true` to display an artifact without including executable or bundle source in the tool result. The summary includes a pinned link. Only negotiated Apps hosts also receive `_meta`. A full editing read still returns requested source in `content` and `structuredContent`; hosts may forward both to the app. The static app reads only preview metadata.

### Phase-exit offline workflow (HTTP + stdio)

`e2e/phase3-workflow.spec.ts` is the merged demo at `fb97ccf4fd`. One test drives the whole workflow offline:

| Stage | Fixture | Expected and observed |
|---|---|---|
| HTTP Apps host | Preloaded iframe, `ui/open-link`; multi-file HTML dashboard v1 | Discovery advertises only `curio_get` with the app URI; the fixed document is read over the same session; dashboard preview is link-only (`available: false`); click requests exactly `/a/{slug}/v/1` |
| stdio Apps host | Spawned `curio-mcp`; late-mounted iframe, no `openLinks`; separate bounded edit read and display-only preview | Same app HTML as HTTP; preview pinned to v1; click shows the exact URL and sends no `ui/open-link` request |
| Opaque-origin isolation | Both hosts | Accepted message origins are exactly `"null"`; frame origin is `"null"`; the app cannot read the parent document; `__pwned` stays false; every host's blocked off-box list is `[]` |
| Inert Markdown | Both hosts render a real runbook excerpt containing `<img src=x onerror=…>` | The marker and literal markup appear in the inert `<pre>`; nothing executes |
| Text-only HTTP host | No Apps capability | No tool `_meta`, no result `_meta`; the normal result still carries the current version and canonical URL |
| CLI fallback | Spawned `curio-mcp get --json` at v2 | Exits 0; reports slug, current version 2, pinned v2 files and the canonical URL; stdout contains no token |
| Human approval | Browser Proposals drawer merge | Publishing changes the live version to 2; the dashboard host and its review page remain offline |
| Handoff and revocation | Fresh stdio session reads `curio://{slug}/handoff` | Handoff names version 2 and the manifest without source/staged bytes; after revoking the contributor, the next bounded read and handoff fail without disclosing titles |

The test passed in **1 test / 11.1 s**. It is a simulator of the protocol and browser isolation, not Claude Desktop or VS Code Copilot acceptance.

## 3.2 Viewer critical path and measurements

`GET /api/v1/artifacts/:slug/viewer-descriptor?version=N` returns:

- `artifact` — the metadata-only artifact view (no source or compiled JS for HTML/React);
- `render_doc` — for `text/html` and `application/vnd.curio.react`, the exact requested version's assembled sandbox document; `null` for source-driven viewers;
- `file_manifest` — the exact version's bundle file names.

Comments, history, grants and refresh state are absent by design. The render document is bound to the version the metadata read resolved; a publish between the two reads triggers one metadata re-read, then `409 viewer_descriptor_race` instead of mixed versions. Malformed `version` is `400 invalid_request`; anonymous public-link reads are rate-limited first.

### Fixtures and expected/observed results

| Fixture | Expected | Observed | Evidence |
|---|---|---|---|
| HTML v2 while the current is v3; comments and history blocked in the browser | Preview paints from descriptor metadata plus the exact v2 render document; no source in metadata; secondary data cannot delay it | Painted; requested descriptor carries v2; blocked comments/history do not prevent the frame | `e2e/viewer-critical-path.spec.ts` |
| Source-driven Markdown/board viewer | Exact source arrives in the descriptor; source actions still work; no sandbox frame | Source viewer renders and opens source actions on the exact version | same spec |
| Bundle viewer | `file_manifest` preserves download and pending-edit file identity without bodies | Manifest present; no bundle bodies in the metadata half | same spec |
| Live update or late descriptor from a superseded version | New exact source is fetched before the pane updates; a late descriptor cannot repaint | Both behaviours observed | same spec |
| Dirty raw draft across descriptor reload or failed rehydration | Draft is preserved; no silent blanking | Preserved | same spec |
| History → latest on a board | Latest version applies instead of the live-reload guard | Applied | same spec |

The three-spec browser batch (proposal comparison, startup diagnostics and viewer critical path) passed all **20 cases** in this capture; the 11 viewer-critical-path cases passed. The startup-diagnostics proposal case now asserts the preview-first auto-open instead of clicking it closed.

### Recorded transfer and timing comparison

These figures are the Phase 3 measurement recorded by the `measure` work in [performance-baselines.md](performance-baselines.md#phase-3-re-measurement-initial-gallery-js-and-viewer-traces), on the same host class as Phase 1. They are reproduced here only as a comparison; this documentation change did not re-run `e2e/gallery-transfer.spec.ts` or `e2e/perf-baselines.spec.ts`.

| Metric | Phase 1 | Phase 3 | Proposed target | Result |
|---|---:|---:|---:|---|
| Cold gallery JS transferred, p75 | not measured | 170,815 B | < 200 KiB (204,800 B) | Met, 16.6% headroom |
| Gallery time to usable, cold, p75 | 130 ms | 71 ms | — | Directional improvement |
| Gallery time to usable, warm, p75 | 46 ms | 34 ms | — | Directional improvement |
| Large React bundle, cold, p75 | 568 ms | 424 ms | — | Directional improvement |
| Large React bundle, warm, p75 | 410 ms | 382 ms | < 1,000 ms | Met |
| LCP p75, worst view | 432 ms | 412 ms | < 2,500 ms | Met |
| INP p75, all views | 16 ms | 16 ms | < 200 ms | At the Event Timing floor, not a true headroom measure |

**Measurement limits.** The compressed transfer is a cold loopback HTTP/1.1 figure with gzip; it excludes TLS/TCP and CDN/brotli gains. It counts only scripts started before the first 20 rows painted, not the 163-chunk `dist/` total. Warm reloads may serve hashed chunks from cache and were not measured. The timing comparison uses the same views and fixtures but a separate run from Phase 1, so server/JIT/page-cache warmth differs; treat the large-bundle and LCP direction as the signal and sub-1% small-warm differences as noise. INP is reported at the API floor, so it does not demonstrate 200 ms of headroom.

## 3.3 Proposal comparison, privilege deltas and diagnostics

### Comparison fixtures

| Fixture | Expected | Observed | Evidence |
|---|---|---|---|
| Markdown proposal against exact base v1; staged payload adds `window.curio.storage` and a connector call | `comparison.source` additions/deletions; `inferred.staged_only` labels the API `inferred` with its capability; connector tools list added/undeclared; inherited declarations separate from live context | Exactly that; no connectors invoked; no live content used as a side | `apps/server/test/proposal-comparison.test.ts` (6 tests, passed) |
| Live artifact with a refresh schedule in error state | Only safe refresh state and timestamps; no connector name, arguments or error text | State/timestamps only | same suite |
| Live artifact declares capabilities and connector tools | `inherited` reports them, `grants: "inherited"`, `changes_access: false` | No live content as either side | same suite |
| 200+ file bundle or many connector tools | Every list bounded with `truncated`; 200-character tool reference retained | Bounds hold | same suite |
| Pruned immutable base | Diff read fails closed; no live substitution | `404`/error path, no comparison built from live | same suite |
| Browser: exact base and staged side by side | Both exact descriptors validated by proposal, side, base version and digest; inferred/inherited/live panels visible | Both frames and labels render | `e2e/proposal-comparison.spec.ts` (4 tests, passed in the 20-test batch) |
| Pruned base in browser | Explicit unavailable panel; staged side works | Unavailable panel, no live substitution | same spec |
| Descriptor for another proposal/side/digest | Discarded, no repaint | Discarded | same spec |

### Owner privilege delta

`GET /confirm/:id`, pending-action reads and inline elicitation return `privilege_changes` built from the immutable payload recorded when the action was queued. It lists added capabilities, exact added connector tools (with an explicit “not recorded for this older request” state when the row predates the delta), grant principals with role and kind, `changes_access`, and `truncated` after 50 entries. The same delta is shown on the web confirmation and in inline elicitation, so the owner sees the same facts whichever way they approve.

| Fixture | Expected | Observed | Evidence |
|---|---|---|---|
| Agent adds a privileged capability to a shared artifact | Queued action; owner confirmation names the exact capability; nothing is applied before approval | Confirmation lists it; approval applies it; audit unchanged before approval | `apps/server/test/capability-gate.test.ts` (14 tests, passed) |
| Agent adds one connector tool to an already-declared set | Only the new tool is listed, not the whole declared set | Only the addition | same suite |
| Older queued row without exact tool delta | Honest “not recorded” state, declared set as context, not as additions | Observed | same suite |
| Grant lists over the display cap | `truncated: true`; first 50 shown | Observed | same suite |
| Restore re-adds a capability | Do not invent connector-tool additions | No invented additions | same suite |

### Bounded diagnostics fixtures

| Fixture | Expected | Observed | Evidence |
|---|---|---|---|
| Blank HTML render | Re-measure once; if still blank, error with existing `other` category; no sampled text persisted | Desktop and mobile `error`/`other`; on-screen explanation; recorded JSON contains no `visible`, `diagnostics`, `nodes sampled` or `accessibility` text | `e2e/startup-diagnostics.spec.ts` (5 tests, passed) |
| Missing script or stylesheet | `dependency` symptom, distinct from a plain resource failure; persisted category follows the actionable error | Dependency message; runtime error fixture records `runtime`; overflow records `layout` | same spec + `apps/web/test/browser-checks.test.ts` (32 tests, passed) |
| Startup throw | `runtime` with line/column; not a pass | Recorded `runtime` | same spec |
| Horizontal overflow | `layout` on both viewports | Recorded `layout` | same spec |
| Visible page with unnamed controls/missing alt/no `lang` | Advisory accessibility hint; outcome stays `pass`; no hint detail persisted | `pass` with hint; recorded JSON has no accessibility field | same spec |
| Late-painted content | Not called blank | Passed | same spec |
| Proposal check with blank output | Same diagnostics on the staged output; recorded on the proposal only; published version has no run | Preview auto-opens, checks run on the staged output, and only the proposal records the run | `apps/server/test/proposal-checks.test.ts` (7 tests, passed) and `e2e/startup-diagnostics.spec.ts` (5 tests, passed) |

**What persists.** Only the existing sanitized record: version, status, per-viewport outcome and `error: { category, line, column }`. A blank render persists as `other`; diagnostics counts, sampled text, accessible names, selectors, URLs, messages and stacks stay on screen and never cross the bridge or reach the record. Accessibility hints never change an outcome. Up to 12 symptoms are shown per preview; the DOM sample is capped at 500 nodes and reports `truncated`.

**No automatic repair loop.** Diagnostics inform the reviewer. They never publish, merge, retry, re-run or repair anything, and they never gate merge, rejection or sharing.

## 3.4 Handoff resource

### Fixtures and expected/observed results

| Fixture | Expected | Observed | Evidence |
|---|---|---|---|
| Markdown artifact at v1 with an open edit task and an open proposal containing fence-breakout text | Template listed; handoff readable; header has exact version/hash; manifest says `single content`; edit task and proposal titles present; source and staged payload absent; one escaped `<untrusted_artifact_handoff>` fence; ≤ 24 KiB | All observed; legacy `curio://{slug}` and `/v/1` reads still work; `resources/list` stays artifact-only | `apps/server/test/mcp-handoff.test.ts` (2 tests, passed) |
| Same contract over Streamable HTTP and the spawned stdio connector | Identical discoverability, text shape, fencing and denials over both transports | 4 tests passed (2 suites × 2 cases) | `packages/curio-mcp/test/handoff-resource.test.ts` (4 tests, passed) |
| Malformed paths (`/handoff/extra`, query, fragment, `//handoff`, uppercase, non-curio), missing slug, outsider, artifact-scoped credential, viewer, revoked grant, revoked token | No title, source, instruction or proposal leak; missing and unauthorized identical; viewer sees `work_visible: false` with no hidden work; revoked token `401`; revoked grant denied on the next read | All observed | both suites |
| `resources/templates/list` | Existing templates plus exactly one `curio://{slug}/handoff`, name `Artifact handoff` | Exact order and shape asserted | both suites |
| `resources/list` | No handoff row; pagination unchanged | Observed | both suites |

### Scope filters and bounds

Reading requires `curio:read`, the credential's artifact allowlist and the live effective role. Anonymous public-link visitors are denied. Edit tasks, proposal rows and review flags are visible only when the artifact is inbox-accessible to the caller *and* the effective role is `contributor` or above; `can_review`/`can_propose` also require credential write scope. Dependencies reuse the permission-filtered dependency read, so an unreadable source is absent rather than counted. Checks reuse the latest published run for the exact current version only. The text is capped at 24 KiB and lists at most 40 manifest files, 10 edit tasks, 10 proposals and 10 dependencies; every dropped section is reported in `truncated` with a targeted hint. Authored strings are escaped JSON inside fences; observed facts (version, hash, byte size, enums, timestamps) stay outside. No source body, compiled JS or staged proposal payload is ever returned, and no audit row is written.

### Text and CLI fallback

The stdio suite is a real spawned connector, so a terminal-style MCP host reads the same resource text without a UI. The human CLI path remains `curio-mcp get <slug> --out <file>` (or `curio-mcp get` to stdout) for source and `curio-mcp list` for discovery; it uses the same authentication and version rules and is unaffected by the Apps extension. The phase-exit workflow exercises `curio-mcp get --json` at a pinned version and checks the returned URL and version without exposing the token. See [the workflow table](#phase-exit-offline-workflow-http--stdio).

## Commands run for this page

```bash
cmp packages/curio-mcp/SKILL.md skills/curio/SKILL.md
pnpm test:sqlite apps/server/test/mcp.test.ts
pnpm test:sqlite apps/server/test/mcp-app-preview.test.ts apps/server/test/mcp-handoff.test.ts apps/server/test/proposal-comparison.test.ts apps/server/test/browser-checks.test.ts apps/server/test/capability-gate.test.ts packages/curio-mcp/test/handoff-resource.test.ts
pnpm test:sqlite apps/server/test/proposal-checks.test.ts
pnpm test:sqlite apps/web/test/browser-checks.test.ts
pnpm exec playwright test e2e/mcp-app-preview.spec.ts
pnpm exec playwright test e2e/startup-diagnostics.spec.ts
pnpm exec playwright test e2e/proposal-comparison.spec.ts e2e/startup-diagnostics.spec.ts e2e/viewer-critical-path.spec.ts
pnpm exec playwright test e2e/phase3-workflow.spec.ts
```

Observed:

| Command | Result |
|---|---|
| `cmp` | exit 0 (mirror identical) |
| `mcp.test.ts` | 14 passed |
| six focused Phase 3 suites | 6 files passed, 40 tests passed |
| `proposal-checks.test.ts` | 7 passed |
| `apps/web/test/browser-checks.test.ts` | 32 passed |
| `mcp-app-preview.spec.ts` | 3 passed in 10.7 s |
| `startup-diagnostics.spec.ts` | 5 passed in 31.4 s |
| three-spec browser batch | 20 passed in 51.2 s |
| `phase3-workflow.spec.ts` | 1 passed in 11.1 s |

These are the original focused results. For the subsequent full runs see [Corrective release checks](#corrective-release-checks).

## Remaining checks

1. **External host acceptance.** Claude Desktop and VS Code Copilot are untested. Complete the checklist below and record the host version, matrix entry, transport, observations and screenshots. Do not mark a host accepted from the simulated harnesses. The rows stay **Pending manual** by design.
2. **Security review before interactive execution.** The shipped app is static and read-only. Any proposal to execute artifact code in a trusted host must be reviewed first: webview origin and sandbox, CSP, host bridge capabilities, link/navigation policy, token/cookie exposure, per-action consent and revocation. Until then, artifact code stays in the existing isolated renderer.

## External host acceptance checklist

The only accepted source for current host support is the official [MCP Apps client matrix](https://modelcontextprotocol.io/extensions/client-matrix). Check it at test time; do not copy a support claim from this page, a blog post or an old run. If a host does not advertise the extension or the `text/html;profile=mcp-app` content type, the expected result is the text/URL fallback, not a failure.

### Common preparation

- [ ] Record the Curio commit/tag, `BASE_URL`, deployment mode (`RENDER_ORIGIN` or `srcdoc`) and whether `ARTIFACT_CHECKS_ENABLED` is on.
- [ ] Create a dedicated test artifact with a benign Markdown body and a distinct marker per version (v1 and v2), owned by a test account.
- [ ] Create a `curio:read`-only credential for the preview test; keep a second credential without `curio:read` for the denial test.
- [ ] Use `{"artifact":"<slug>","version":1,"preview_only":true}` for the display call. Repeat with a harmless HTML marker and confirm the complete result has no HTML body. Test source editing in a separate call without the flag.
- [ ] Confirm `tools/list` in the host does not gain or lose a tool after the extension is negotiated.
- [ ] Capture the host name and version, the transport (Streamable HTTP or `npx curio-mcp` stdio), the timestamp and the observed UI.
- [ ] Abort or observe network: the app must load no remote script, style, font, image or frame.

### Claude Desktop

- [ ] Confirm the current matrix entry for Claude Desktop and the required app/extension setting or version. Record the matrix URL and date checked.
- [ ] Add Curio as a custom MCP connection using Streamable HTTP, or configure `npx -y curio-mcp` with the test credential. Complete OAuth if the deployment requires it.
- [ ] Call `curio_get` for the v1 artifact. Expected: title, `v1`, a bounded inert excerpt, and the exact `/a/{slug}/v/1` link. If the host has not negotiated the extension, expected: the normal text result and no preview panel — record this as the text-only result, not a preview pass.
- [ ] Confirm v2's marker is absent from the v1 preview, and that the preview does not execute the Markdown body's inline markup.
- [ ] Click the open action. Expected: exactly `/a/{slug}/v/1` on the configured origin, no other destination, no new credential in the URL. If the host cannot open links, expected: the exact URL is shown in the app text.
- [ ] Try a second artifact the credential cannot read. Expected: a uniform no-access error and no preview, title or existence hint.
- [ ] Revoke the test credential (Settings → tokens, or the API) and call `curio_get` again. Expected: authentication failure; the existing preview must not reveal new data. Then grant and revoke an artifact grant and repeat with a viewer credential; expected: the next read fails and no stale content appears.
- [ ] Switch to a text-only host or disable the extension and repeat one read. Expected: unchanged `content`/`structuredContent`, no `_meta`, usable URL.
- [ ] Record: pass / fallback-only / fail with the exact observation. Do not infer a pass for the whole host from one view.

### VS Code Copilot

- [ ] Confirm the current matrix entry for VS Code / Copilot Chat and the minimum extension version. Record the matrix URL and date checked.
- [ ] Add Curio to the MCP configuration (workspace `.vscode/mcp.json` or the user-level equivalent) using Streamable HTTP or the stdio connector; trust the server when prompted.
- [ ] Start a new chat and invoke the Curio read tool for the v1 artifact. Expected: the preview view or panel with title, `v1`, inert excerpt and exact link; if the host does not support the extension, expected: the normal text result and exact URL.
- [ ] Verify the preview does not run artifact code or load a remote resource. Inspect the webview origin/sandbox if the host exposes it, and record what you see; do not assume it matches the Playwright host.
- [ ] Use the open action and verify the exact version URL, including that the artifact's current version being v2 does not change the v1 destination.
- [ ] Repeat the unreadable-artifact check, the token revocation check and the text-only check.
- [ ] Record: pass / fallback-only / fail with the exact observation and screenshots.

### Sign-off

| Host | Version | Matrix checked | Transport | Preview | Exact link | Text fallback | Revocation | Result |
|---|---|---|---|---|---|---|---|---|
| Claude Desktop | — | — | — | — | — | — | — | **Pending manual** |
| VS Code Copilot | — | — | — | — | — | — | — | **Pending manual** |

A host is accepted only when a person records every row above for a pinned Curio build. The Playwright harness remains the regression test for the contract, not a substitute for this table.

# Phase 4 verification: bounded scale, portable copies and recovery

**Status:** assessment items 4.1–4.4 are implemented. The focused fixtures on this page passed on SQLite and Postgres 16, and the offline portability workflow passed in Chromium. The measured numbers are one-machine observations, not service-level objectives. External load testing, multi-node fault injection and a real cross-deployment acceptance remain **pending**.

Phase 4 does not change the 25-tool MCP roster or relax any permission, confirmation or sandbox rule. It changes how expensive work is admitted, how an export reads pinned versions, how a replica replacement is recovered, and how one artifact moves between deployments in a bounded archive.

## Evidence classes

| Class | Meaning on this page |
|---|---|
| **Automated** | A focused test ran in this worktree and passed. The command and observed counts are recorded. |
| **Recorded measurement** | A timing or byte figure printed by the fixture. Medians move with hardware, Node and database version; treat them as a comparison point. |
| **Simulated host** | A real process, browser or MCP client driven locally. The portability spec starts two isolated deployments and aborts every non-local request; it is not a commercial-host acceptance. |
| **Pending external** | No evidence yet. Load testing across many replicas, a hostile archive corpus and acceptance on a separate production deployment must be performed before those claims can be made. |

Nothing below is a CI run, a release sign-off or an external certification. A focused pass is not a full gate.

## What shipped

| Item | Surface | Implementation |
|---|---|---|
| 4.1 | Data layer | A bulk export pins exact `(artifact, version)` pairs in chunks of 50 through a narrow projection. A cheap size pass settles the artifact and byte ceilings before any payload is read; a byte-aware planner keeps one payload statement near an 8 MiB budget. |
| 4.2 | Platform | MCP sessions are ephemeral per replica, bounded per replica and per principal, and reclaimed by TTL, `DELETE`, revocation or drain. Resource subscriptions are bounded per artifact, principal and replica. Every costly lane (export, transpile, AI, connector) has a bounded concurrent slot count and wait queue with a stable `503 work_overloaded` refusal. The connector recovers an idle event stream and replays only authorized subscriptions. |
| 4.3 | Backend + product | `POST /api/v1/artifacts/:slug/portable`, `POST /api/v1/artifacts/import`, `curio-mcp export` and `curio-mcp import` move one artifact as a bounded v1 ZIP. History and comments are separate opt-ins; import creates a fresh private v1 under destination policy. |
| 4.4 | Maintainers | `routes/mcp.ts` is split into transport, sessions, resources, results and a typed tool registry under `routes/mcp/`; the portable codec and asset staging are new focused services with contract and race tests. |

## 4.1 Batched exact-version reads

### What the export does

`ExportService.prepareBulkExport` walks the authorized listing in immutable-ID order and, for every page:

1. reads a narrow `(artifact_id, version, byte_size)` projection in chunks of `BULK_VERSION_CHUNK` (50, the repository's one-statement parameter cap);
2. enforces the 200-artifact ceiling and the 64 MiB raw-input ceiling from metadata alone, so a refused export never materializes a payload;
3. reads the payloads in candidate order through `findVersionsByRefs`, grouped by `planVersionReadGroups`. Small versions batch up to 50 pairs; a version whose stored payload alone exceeds `MAX_BULK_PAYLOAD_READ_BYTES` (8 MiB) is read by itself.

The projection is `artifact_id`, `version`, `title`, `type`, `language`, `content`, `files_json` — never `compiled_js` or `content_sha256`. Worker inputs, candidate ordering and the existing limits are unchanged. ZIP path building, the 200-artifact/64 MiB refusals and idempotent replay are not re-implemented by this read-path change; their contract remains the existing export and retry suites, and the Phase 4 fixture asserts the worker job order and candidate count it hands over.

### Fixture and command

`apps/server/test/phase4-export-perf.test.ts` seeds the Phase 1 bookkeeping shape (101 Markdown artifacts of one version, plus bundle and skewed fixtures), records the serial baseline (`findVersion` once per artifact) and the batched path on the same repository, and asserts statement counts, chunk bounds, projection, row order, payload equality and peak statement bytes. Durations are printed, never asserted.

```bash
pnpm test:sqlite apps/server/test/phase4-export-perf.test.ts
pnpm test:pg apps/server/test/phase4-export-perf.test.ts
```

### Observed SQL work

`serial` is the Phase 1 shape: one full-row statement per artifact. `batched` is the new path: one size statement per chunk and payload statements per byte-aware group (one group per chunk in this small-row fixture). Both return the same rows in the same order with the same total payload bytes.

| Dialect | Fixture | Serial statements | Batched size + payload | Batched payload bytes | Peak payload bytes | Median serial → batched |
|---|---|---:|---:|---:|---:|---:|
| SQLite | 20 | 20 | 1 + 1 | 1,217 | 1,217 | 0.4 → 0.3 ms |
| SQLite | 50 | 50 | 1 + 1 | 3,042 | 3,042 | 0.9 → 0.5 ms |
| SQLite | 101 | 101 | 3 + 3 | 6,154 | 3,051 | 2.3 → 1.1 ms |
| Postgres 16 | 20 | 20 | 1 + 1 | 1,219 | 1,219 | 6.5 → 1.0 ms |
| Postgres 16 | 50 | 50 | 1 + 1 | 3,049 | 3,049 | 14.6 → 1.6 ms |
| Postgres 16 | 101 | 101 | 3 + 3 | 6,154 | 3,049 | 29.0 → 3.3 ms |

In this fixture, where every eligible row is small and contiguous, the SQL work grows with `2 × ceil(n / 50)` instead of `n`: for the 101-item library that is 6 version statements instead of 101. Production exports page the authorized listing, skip ineligible or pruned rows, and split payload groups by byte size, so the actual statement count can be higher; the durable guarantee is bounded statements per chunk, not a fixed total. The serial and batched rows are compared field by field in the test, so no content, title, order or byte is lost.

Two further observations:

| Fixture | Observation |
|---|---|
| 5 React bundles with compiled JS | Serial read 20,465 bytes; batched read 385 bytes because `compiled_js` is never selected. The difference is skipped compiled output, not missing source. |
| 3 versions of 9 MiB each | Each exceeds the 8 MiB read budget, so each is read alone (3 payload statements, peak 9,437,184 bytes). The peak is bounded by the largest single row, not by the chunk size. |

### What this does and does not compare with Phase 1

- **Unlike measurements.** The fixture compares *version-resolution statements*, not an end-to-end export. The Phase 1 export table in [performance-baselines.md](performance-baselines.md#bulk-export-of-101-artifacts) (109 statements p50 for 101 small artifacts) was captured **before** the release-time permission reauthorization was added; current exports also re-list the included IDs after conversion, so the current whole-export count is higher and was not re-measured here. Those 109 statements also include listing and queue work, not only version reads. The two figures have different denominators; do not subtract them or present a "statements saved" percentage for a whole export.
- **Durable signals.** Statement count per version, the narrow projection, identical ordered payloads and the bounded peak are asserted. The latency column is an observation on one machine; it is not a throughput or capacity claim.
- **Unchanged contracts.** The 200-artifact refusal, 64 MiB raw cap, 16 MiB inlined-asset cap, `MAX_DOWNLOAD_BYTES` final check, uniform 403 on a lost grant and ZIP path rules all still apply.
- **Postgres parity.** Both dialect runs passed the same assertions. The fixture uses a real Postgres 16 database through `pnpm test:pg`, not a translation layer.

## 4.2 Replica recovery, bounded admission and measured limits

### Recovery protocol

Curio marks a session-specific HTTP 404 with `X-Curio-Mcp-Session: not-found` before processing the request. Preserve that header at the reverse proxy. On a marked 404 the connector:

1. re-sends `initialize` with the original parameters under an internal id;
2. sends `notifications/initialized`;
3. replays only the resource subscriptions it still holds, one bounded attempt each; a definitive server error drops the URI, a capacity or transport failure keeps it;
4. reopens the event stream before retrying.

The additional Phase 4 behaviour is what happens with no host request to drive recovery:

- The standalone event stream retries with capped exponential backoff (250 ms base, 30 s cap) for as long as the session is open, so an idle stream notices a replica replacement on its own.
- A still-desired subscription refused for capacity after recovery is retried on the replacement session (1 s base, 30 s cap) instead of being dropped or waiting for another loss.
- A definitive `401`/`403`, `unsubscribe` or transport close stops the relevant retry; a late timer cannot resurrect a URI the host removed.
- A request whose connection failed after it was sent is still never replayed. Only the marked 404 path replays, and a host request is retried at most once.

`packages/curio-mcp/test/phase4-restart.test.ts` (9 tests) starts a second server process over the same database on the same port and asserts: a fresh session id, one authorized replay, exactly one `resources/updated` per subsequent write and no duplicate artifact. It also covers an idle stdio stream, a transient draining `503` during re-initialization, a definitive `401`, capacity refusal followed by replay, and unsubscribe/close cancellation. It runs on SQLite and Postgres.

### Admission limits

All of these are **per server process**. A deployment's capacity is the sum over replicas; nothing below is a cluster-wide guarantee.

| Lane | Concurrent slots | Wait queue | Wait timeout | `Retry-After` | Other bound |
|---|---:|---:|---:|---:|---|
| Export | 4 | 8 | 15 s | 5 s | Worker timeout 30 s, worker memory 512 MiB by default; 64 queued jobs / 256 MiB of queue files |
| Transpile (`esbuild`) | 4 | 16 | 10 s | 2 s | One compilation per artifact publish |
| AI completion | 8 | 8 | 10 s | 5 s | 4 MiB upstream response cap; token budget still applies |
| Connector call | 8 | 16 | 10 s | 5 s | 1 MiB upstream response cap |

| MCP state | Limit | Reclaimed by |
|---|---:|---|
| Sessions per replica | 1,000 live + initializing | TTL, `DELETE`, revocation, drain |
| Sessions per principal per replica | 50 | Same |
| Idle session TTL | 30 minutes | Sweep timer every 60 s, with no request required |
| Subscriptions per artifact | 500 live streams (shared with SSE) | Unsubscribe, close, revocation |
| Subscriptions per principal | 25 | Same |
| Subscriptions per replica | 2,000 | Same |

A refusal is actionable and stable:

- Session caps: HTTP `503` (replica full) or `429` (per principal) with `Retry-After: 5` and `{ scope, limit, active }`.
- Subscription caps: JSON-RPC `-32002` with `retryable: true` and a message naming the scope and limit.
- Costly lanes: HTTP `503 work_overloaded` with `{ lane, reason, limit, queued_limit, wait_timeout_ms, active, queued, retry_after }` and `Retry-After`. `reason` is `overloaded`, `queue_full` or `queue_timeout`.
- Draining: new `initialize` gets `503` with `Retry-After: 5`, and an old session gets `503` (retry elsewhere) rather than a 404 that would invite a re-initialize on a departing replica.

### What the fixtures observed

`apps/server/test/phase4-overload.test.ts` (18 tests) and `apps/server/test/phase4-sessions.test.ts` (9 tests) prove, per dialect:

- concurrent initializations cannot overshoot a cap (2 admitted, 1 refused at a replica cap of 2), and an existing session keeps working;
- a per-principal cap refuses only that principal; another principal still gets a slot;
- the idle sweep reclaims an abandoned session with no traffic, frees its slot and returns the marked 404 on a straggler;
- drain closes every session, refuses new ones and reports the retained state;
- subscription caps are enforced per principal and per replica, in-flight reservations before authorization are bounded and released, and unsubscribe cancels a pending reservation without leaking it;
- revoking a token ends its sessions and subscriptions and records content-free metrics;
- every work lane refuses a second job while the first slot is held, returns to zero after completion/error/abort, and leaves ordinary artifact reads at `200`;
- a queued AI or connector call rechecks authorization after the wait and never contacts upstream when the grant was revoked;
- oversized upstream bodies are refused with `limit` and `observed` instead of being buffered;
- export queue retention sweeps stale files, serializes concurrent boundary checks, and fails closed when the queue directory cannot be inspected;
- two live app instances keep independent gates, limits and metrics.

`packages/curio-mcp/test/phase4-restart.test.ts` (9 tests) proves replica replacement and idle-stream recovery as described above.

### Per-replica versus deployment-wide guarantees

| Guarantee | Scope |
|---|---|
| At most `perReplica` MCP sessions, `perReplica` subscriptions and the listed lane slots | One process. Running *n* replicas allows up to *n* times these numbers. |
| An idle session is reclaimed within roughly TTL + sweep cadence | One process. |
| A replaced replica's sessions are gone; clients recover by marked 404 or idle-stream retry | Deployment-wide behavior driven by clients, not shared server state. There is no session store and no resumption token. |
| Export queue caps | The shared `EXPORT_QUEUE_DIR` filesystem under `EXPORT_WORKER_MODE=queue`; every server replica writing to that directory sees the same files. |
| Artifact, version, grant, asset and audit state | The shared database (Postgres for multi-replica deployments). |
| Metrics | In-process. Sum `curio_work_*`, `curio_mcp_*` and `curio_ai_usage_*` across scraped replicas; a dashboard that scrapes one pod shows that pod only. |
| ClientIP affinity | Keeps a multi-request MCP session on one replica. It should remain enabled for multi-replica deployments and is required for predictable multi-request continuity; recovery after a marked 404 is a fallback, not proof that arbitrary replica routing is safe. Without affinity or equivalent sticky routing, a later request can land elsewhere and the old session's in-flight server requests are lost. |

### Tuning implications

- **More replicas, not larger queues, is the scaling lever.** Raising a lane's concurrency raises peak memory and upstream connections on that process. The defaults assume one modest server process; the export worker's own timeout/memory cap still applies.
- **`Retry-After` exceeds the wait timeout** for export and AI (5 s vs 15 s/10 s) so a refused caller does not immediately rejoin a saturated queue.
- **A session cap refusal is not an auth error.** `503`/`429` means try later or another replica; `401`/`403` means stop and re-authenticate. The connector treats a definitive auth failure as final.
- **Capacity-refused subscription replays are retried, not forgotten.** Lowering subscription caps can therefore produce repeated, bounded retries for already-authorized URIs; the connector caps the backoff at 30 s.
- **Export queue caps are bytes and jobs.** A job larger than `MAX_EXPORT_QUEUE_BYTES` is refused before it is written, and stale files are swept before enforcement.

## 4.3 Portable archives

### Commands

```bash
# CLI: signed-in, one artifact, separate archive-record opt-ins
npx -y curio-mcp export quiet-harbor-4f2a --out dashboard.curio.zip
npx -y curio-mcp export quiet-harbor-4f2a --out with-records.curio.zip --history --comments --json
npx -y curio-mcp import dashboard.curio.zip --json
```

```bash
# Same contract over REST with a scoped token
curl -sS -X POST "https://curio.example.com/api/v1/artifacts/quiet-harbor-4f2a/portable" \
  -H "Authorization: Bearer $CURIO_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"include_history":false,"include_comments":false}' \
  -o dashboard.curio.zip

curl -sS -X POST "https://curio.example.com/api/v1/artifacts/import" \
  -H "Authorization: Bearer $CURIO_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary @dashboard.curio.zip
```

Export returns `application/zip`, `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`. An empty body keeps both opt-ins off; malformed JSON is `400` rather than silently omitting requested records. Import requires exactly `Content-Type: application/zip` and returns `201` with `{ slug, url, version: 1, content_sha256 }`.

The CLI writes to a temporary file beside `--out`, enforces the 25 MiB cap while streaming, `fsync`s, and links the file into place only when complete. It refuses to overwrite an existing file, never prints archive bytes or credentials, and reports a machine-readable error code plus the HTTP status. Import reads one file descriptor, checks the size before allocating, uploads once, and never retries an uncertain upload (only a `401` may be replayed after a refresh because no write was applied).

### What travels

| Part | Contents |
|---|---|
| `manifest.json` | `curio.portable` v1, created time, title/type/language, source kind and digests, asset and dependency metadata, archive-record flags, and the exact inventory (path, size, SHA-256) of every other entry. |
| `source/content` | Single-file source, exactly the stored bytes. |
| `source/<path>` | Every bundle file at its validated path. |
| `assets/<asset id>__<filename>` | Clean uploaded image bytes. The id is preserved so the source's existing `/api/v1/artifacts/<slug>/assets/<id>` references resolve after import. |
| `archive/history.json` | Only with `include_history`. |
| `archive/comments.json` | Only with `include_comments`. |

Dependency pins are inert metadata (`name`, `version`). Nothing resolves, installs or executes them.

### What stays behind

- Grants, roles, owners, invites, groups and public-link state.
- Comments and version history unless separately opted in and authorized; comments are never included for a public-link artifact (`CO-3`).
- Capabilities, connector declarations/tools, storage values, refresh schedules, proposals, edit tasks, checks, reactions and source pins.
- Credentials, signed URLs, session data and private runtime state. Export refuses an archive whose textual content matches credential rules or Curio signed-URL shapes and audits only rule names and counts.
- Compiled JS, deployments metadata and thumbnails. `compiled_js` is never read for a portable export.

### ZIP profile and bounds

The wire format is deliberately narrow. The server codec validates every header, offset, CRC, size and digest before exposing any byte; the CLI and browser never trust the archive.

- STORE (method 0) only, UTF-8 names, regular files only (mode `0644`, no DOS attributes), version 2.0.
- No directories, symlinks, devices, encryption, data descriptors, zip comments, extra fields, prepended data, multi-disk archives or encryption.
- Local and central headers must agree, entries must be contiguous with no unreferenced bytes, and each CRC-32 must match.
- Paths are limited to `manifest.json`, `source/*`, `assets/*` and `archive/*.json`: no absolute paths, `..`, empty segments, control characters, backslashes, Windows reserved devices, special entries (`__MACOSX`, `.DS_Store`, …) or case/Unicode-normalization collisions.
- Source text must round-trip through UTF-8 exactly and contain no NUL bytes.

| Bound | Limit |
|---|---:|
| Archive wire and expanded bytes | 25 MiB (`MAX_PORTABLE_ARCHIVE_BYTES`) |
| Entries including `manifest.json` | 256 |
| Manifest bytes | 256 KiB |
| Source files | 128 |
| Assets | 128 |
| Dependency pins | 128 |
| History or comment records | 200 each |
| One record's text (a file or content) | 1 MiB |
| One comment body | 20 KiB |
| One path | 512 characters |
| Export budget | `min(MAX_DOWNLOAD_BYTES, 25 MiB)` |

### Import policy

Import never trusts the archive and never restores privileges.

1. Size, ZIP layout, manifest schema, inventory, CRCs and digests are validated first.
2. Text is validated, the source is republished through the normal encoding, size, bundle-path, type-schema, transpile, sanitize and destination secret-scan path with **empty capabilities**.
3. The destination must reproduce the declared `content_sha256`; if normalization would change it, import refuses with `422 source_hash_mismatch` rather than silently altering the copy.
4. Every asset is re-sniffed by magic bytes, re-encoded (SVG sanitized), scanned, per-file and per-user quota checked under destination policy. A referenced asset id that already exists on the destination refuses the import; an unreferenced collision gets a fresh id.
5. All assets are prepared and blobs staged before one transaction creates the artifact, version and asset rows. A failure at any point leaves no artifact. A blob staged before the failure is an orphan: it is deferred to safe collection rather than deleted inline, because a concurrent import may share the same content hash. Nothing removes it automatically at failure time; an operator sweep must verify that no asset row references the hash before deleting it.
6. The result is a private v1 owned by the caller: no grants, no capabilities, no connector tools, no history, no comments and no storage, even when the archive carried archive-only records.

Destination policy that applies includes `MAX_DOWNLOAD_BYTES`, `MAX_USER_ASSET_BYTES`, `SECRET_SCAN_MODE`, artifact-type schemas and path validation. A slug-limited or read-only agent credential cannot import; a human session or an unrestricted write credential is required.

### Errors operators may see

| Error | Meaning |
|---|---|
| `413 payload_too_large` | Archive, source, assets, comments, history, dependencies or records exceed a named limit; details carry `limit` and `observed`. |
| `415 unsupported_media_type` | Import body is not `application/zip`. |
| `422 portable_archive_invalid` | Layout, manifest, source, record or digest is invalid; details name the reason. |
| `422 secret_detected` | The export would contain credential-like data or signed URLs; only rules and counts are returned/audited. |
| `422 source_hash_mismatch` | Destination normalization would change the declared source hash. |
| `422 archive_ambiguous` / `422 asset_id_conflict` | Duplicate asset id, or a referenced id already exists on the destination. |
| `409 artifact_changed` / `409 export_changed` | The artifact, its assets or dependency visibility changed while the archive was built. Retry. |
| `502 asset_store_failed` | The destination asset store rejected a blob; nothing was created. |

### Evidence

`e2e/phase4-portability.spec.ts` (1 test, 12.1 s SQLite; see the command table for the Postgres run) is entirely offline:

- Agent A creates a three-file HTML dashboard over Streamable HTTP; a clean PNG is uploaded; a comment is added.
- Agent B (spawned stdio connector) stages a one-file proposal; the human approves it in the real proposal drawer with every non-local request aborted.
- A third fresh stdio host resumes from `curio://{slug}/handoff` alone and reads the exact v2 file without bundle source in the handoff.
- The signed-in CLI exports the exact current version with `--history --comments`; the archive is decoded with the server's bounded reader, its manifest/inventory/digests are verified, and the manifest `content_sha256` equals the server's stored version hash.
- The CLI imports into an isolated second deployment (own database/schema, assets, session secret and port). The receipt has the same source hash, a new slug and instance B's URL. The copy is a private v1 with one version, no comments, no contributor grant and one re-validated clean asset.
- The imported copy renders in Chromium with every non-local request aborted **and** every request to instance A's app/render origins aborted; the image resolves from instance B's signed asset path and decodes.
- Editing the copy leaves the original URL, v2 source, v1 history and grants untouched. Revoking the contributor makes the handoff and bounded read fail uniformly without disclosing titles.

`scripts/phase4-postgres-browser.sh` runs the same spec against a throwaway Postgres 16 container with one isolated schema per deployment:

```bash
./scripts/phase4-postgres-browser.sh e2e/phase4-portability.spec.ts
```

**Not proven here:** a real transfer between two independent operators, a hostile-archive corpus beyond the codec's focused tests, byte-for-byte rendering parity across every browser, and import at production scale. Archive records are records only — no UI restores history or comments from them.

## 4.4 Module boundaries and contract tests

- `apps/server/src/routes/mcp/` separates transport (`server.ts`), session lifecycle (`sessions.ts`), resources (`resources.ts`), result serialization (`results.ts`), tool contracts/registry (`contracts.ts`, `registry.ts`, `tools/`) and URI parsing (`uri.ts`). `routes/mcp.ts` remains the composition point, so the advertised roster, scope filtering, error shapes and audit semantics are unchanged; the existing MCP suites plus the Phase 4 session and restart suites are the contract tests.
- `apps/server/src/services/artifacts/` separates read projections (`reads.ts`, `library.ts`, `versions.ts`), publication (`publishing.ts`), mutations (`mutations.ts`) and shared context/types behind the `ArtifactService` facade. Authorization, validation, scanning, compilation, audit and notification still run through the same service entry points, so REST and MCP share them. Contract tests: `apps/server/test/artifact-service-contracts.test.ts` (REST/facade parity, one artifact/version/audit row across retries, failed-claim cleanup, stale-parent refusal, one broker event and audit row per commit, replay reauthorization, per-facade hook isolation).
- `apps/web/src/pages/artifact/` separates viewer loading (`useViewerLoader.ts`, `useViewerDocument.ts`, `viewerState.ts`, `viewerRefs.ts`) from comments, history, live events, editor actions and the editor session. Race tests: `apps/web/test/viewer-load.test.ts` (a stale descriptor cannot paint, a dirty draft survives reload, every response older than the newest navigation/version is dropped), `apps/web/test/viewer-state.test.ts` (live update versus in-flight local edit, acknowledgement and merge jumps, duplicate/rewind guards) and `apps/server/test/viewer-descriptor.test.ts` (a publish between reads returns `409 viewer_descriptor_race` instead of mixed versions).
- `services/portable.ts`, `portableArchive.ts` and `portableAssets.ts` own the archive contract, codec and asset staging. Contract and race suites: `apps/server/test/portable-archive.test.ts` (round trip, opt-ins, fail-closed layout/path/digest validation), `apps/server/test/portable-rest.test.ts` (concurrent import survives another import's failure, rollback on transaction/blob/scan failure leaves no partial artifact, policy and authorization rechecks), `packages/curio-mcp/test/portable-cli.test.ts` (two exports racing for one destination, concurrent refresh, single `401` replay, no retry after an uncertain import) and the two-deployment browser spec.
- `services/workLimits.ts` owns lane admission; `apps/server/test/phase4-overload.test.ts` is its contract test, including the per-app isolation case that prevents one app instance from redirecting another's gate or metrics.
- `routes/mcp/` keeps the registry contract in `apps/server/test/mcp-registry-contracts.test.ts` (exact roster, schema/scope/annotation coverage, `curio_get` runtime parity, session close/sweep/revoke idempotence) and the admission races in `apps/server/test/phase4-sessions.test.ts`.
- ZIP path building and idempotent replay stay covered by `apps/server/test/exports.test.ts` and `apps/server/test/export-retries.test.ts`; the Phase 4 read change does not replace those tests.

No new state library or framework was introduced. **This capture** re-ran the four required Phase 4 suites plus the ten contract/race suites above (150 tests) and the two portability browser runs. It did not run every web, MCP or export suite.

## Commands run for this page

```bash
cmp packages/curio-mcp/SKILL.md skills/curio/SKILL.md
pnpm test:sqlite apps/server/test/phase4-export-perf.test.ts apps/server/test/phase4-overload.test.ts apps/server/test/phase4-sessions.test.ts packages/curio-mcp/test/phase4-restart.test.ts
pnpm test:pg apps/server/test/phase4-export-perf.test.ts apps/server/test/phase4-overload.test.ts apps/server/test/phase4-sessions.test.ts packages/curio-mcp/test/phase4-restart.test.ts
pnpm exec playwright test e2e/phase4-portability.spec.ts
./scripts/phase4-postgres-browser.sh e2e/phase4-portability.spec.ts
pnpm test:sqlite apps/server/test/portable-archive.test.ts apps/server/test/portable-rest.test.ts packages/curio-mcp/test/portable-cli.test.ts apps/server/test/artifact-service-contracts.test.ts apps/server/test/mcp-registry-contracts.test.ts apps/server/test/viewer-descriptor.test.ts apps/web/test/viewer-state.test.ts apps/web/test/viewer-load.test.ts apps/server/test/exports.test.ts apps/server/test/export-retries.test.ts
```

Observed:

| Command | Result |
|---|---|
| `cmp` | exit 0 (skill mirror identical) |
| SQLite focused batch | 4 files, 38 tests passed (2 export-perf, 18 overload, 9 sessions, 9 restart) |
| Postgres 16 focused batch | 4 files, 38 tests passed, same assertions |
| SQLite portability spec | 1 passed in 12.1 s |
| Postgres portability spec (`scripts/phase4-postgres-browser.sh`) | 1 passed in 11.8 s in a disposable Postgres 16 container |
| Ten contract/race suites (CLI, artifact service, MCP registry, viewer load/state/descriptor, portable archive/REST, export ZIP/replay) | 10 files passed, 150 tests |

### Postgres portability result

The disposable Postgres run started a throwaway Postgres 16 container, gave each of the two app instances its own schema inside it, and ran the same spec. It passed 1 test in 11.8 s with the same assertions: A-to-B `content_sha256` equality, a fresh private v1, a re-validated clean asset, no history/comments in the copy, no contributor grant, offline rendering on B, and an untouched original on A. The run cleared inherited `DATABASE_URL`, `DATABASE_MIGRATE_URL`, `TEST_DATABASE_URL` and `SQLITE_PATH`, so it cannot touch a developer's configured database.

## Remaining external acceptance

1. **Load and fault testing.** Run several replicas behind a load balancer, kill replicas during subscriptions and exports, and confirm the per-replica caps, recovered sessions and summed metrics on real infrastructure. The local fixtures prove behavior, not capacity.
2. **Cross-deployment transfer.** Export from a deployed instance A, import into a separately administered instance B with different storage and policy, and record source hashes, rendered output and audit rows. The local spec uses two isolated processes on one machine.
3. **Hostile archives and fuzzing.** The codec refuses malformed layouts, but an independent fuzz corpus and a ZIP-bomb test at the 25 MiB ceiling are still pending external validation.
4. **Archive-record product decision.** History and comments travel as archive records only. Restoring them or exposing them in a UI needs a separate product decision and test.
5. **ClientIP affinity.** Affinity (the chart sets it on the server Service for multi-replica or autoscaled deployments) keeps a multi-request MCP session on one replica. Validate proxy timeouts, session drains and affinity behavior in the actual ingress; the local fixtures prove replacement recovery, not safe operation under arbitrary replica routing.

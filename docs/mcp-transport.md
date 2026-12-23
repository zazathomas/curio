# MCP Transport (Streamable HTTP + stdio)

Curio exposes one MCP surface over two transports:

- **Streamable HTTP** at `POST/GET/DELETE /mcp` on the app origin (`apps/server/src/routes/mcp.ts`).
- **stdio** through the `curio-mcp` connector, which a host (pi, Claude Code, Codex, opencode, …) spawns as a child process.

Both must behave identically. `packages/curio-mcp/test/transport-parity.test.ts` runs one shared suite against a real HTTP endpoint and against the spawned connector, so a change that only works on one transport fails CI.

---

## 1. Protocol versions

Curio serves two protocol eras on the same `/mcp` URL. The era is classified per request after authentication and body parsing (`isLegacyRequest` from the SDK v2): 2025-era requests keep the existing session path, and 2026-07-28 requests take the modern per-request path. Tools, scope hiding, artifact scopes, roles, `HL-2`, fencing and error payloads come from the same server code for both.

| | 2025-era (`initialize` + `Mcp-Session-Id`) | 2026-07-28 |
| --- | --- | --- |
| Connect | `initialize`, then `notifications/initialized`; the server assigns an `Mcp-Session-Id` | `server/discover` probe (optional), then per-request envelopes; no `initialize` and no session id |
| State | Ephemeral in one replica's memory; every request carries the session id | None on the server; state lives in the database or in a signed single-use `requestState` |
| Updates | `resources/subscribe` plus unsolicited notifications on the standalone `GET` SSE stream | `subscriptions/listen` over one `POST /mcp` SSE stream |
| Approvals (`HL-2`) | `elicitation/create` server requests on the standalone `GET` stream | `input_required` multi-round-trip with `requestState` and `inputResponses` |
| Sticky routing | **Required** for multi-request continuity across replicas | **Not needed**: any replica can serve any request |

Also common to both eras:

- Resource lookups and reads are shared; only the wire error differs. Not found stays `-32002` on the 2025-era path and becomes `-32602` on 2026-07-28, while missing and forbidden answers remain indistinguishable in both.
- Cache hints stay at the SDK default (`ttlMs` 0, `private`), because tool lists vary by credential.
- On the modern path, a present `Origin` header that is not the origin of `BASE_URL` receives `403`.

### Listening on 2026-07-28

The modern path advertises `resources: { subscribe: true }` in `server/discover` (no `listChanged` types are honoured) and serves `POST /mcp` `subscriptions/listen` over one SSE stream.

Authorization:

- Before the SDK filter is evaluated, every requested `resourceSubscriptions` URI is authorized like legacy `resources/subscribe` (`curio:read`, `slugFrom`, the credential's artifact allowlist and live read role); the filter is rewritten to the authorized, deduplicated URIs.
- Missing, forbidden and out-of-scope URIs are silently absent and cannot be told apart, while malformed envelopes and header mismatches still receive the SDK's own validation errors.
- More distinct URIs than the per-user cap (25) is refused before any database work with JSON-RPC `-32602` (naming the limit and observed count).

Admission and delivery:

- Admission is reserved through the shared `McpSubscriptionAdmission` before async authorization and committed only when the whole stream opens. A capacity refusal is HTTP `429` (principal) or `503` (replica) with `Retry-After: 5`, JSON-RPC `-32002` and `data.retryable: true`, and never opens a partially subscribed stream.
- `resource_updated` and `version_updated` publish `{ kind: "resource_updated", uri }` for the exact requested URI (pinned, bundle-file and base URIs behave like legacy).
- `access_revoked` and `artifact_deleted` stop that URI for good; no notification is delivered for it afterwards.
- The stream ends gracefully (`SubscriptionsListenResult` complete) when the token is revoked, the user is deactivated, the credential's `api_tokens.expires_at` is reached (OAuth access tokens last 15 minutes; the client re-listens with a fresh token), the last honoured URI is revoked, or the replica drains. A filter with nothing honourable is acknowledged empty and ends immediately instead of holding an unusable stream.
- Responses carry `X-Accel-Buffering: no` and `Cache-Control: no-cache, no-store` (compression excludes `text/event-stream`); keepalive comment frames follow `SSE_KEEPALIVE_MS`.
- Cleanup runs exactly once on disconnect, cancel, error and every graceful end, releasing broker subscriptions, admission counts, timers, and readiness/token-revocation listeners.

Legacy `resources/subscribe` is unchanged.

### Approvals on 2026-07-28

On the modern era there is no server→client request stream, so `HL-2` uses the multi-round-trip `input_required` flow instead of `elicitation/create` over SSE.

Flow:

- A gated `tools/call` from a host declaring form elicitation and permitted by `ELICITATION_CLIENT_ALLOWLIST` queues the pending action exactly as before, returns one embedded form elicitation and a signed `requestState` (HMAC derived from `SESSION_SECRET` with domain separation), and executes nothing.
- The client retries the same call with `inputResponses` and that state on a fresh request id.
- The server verifies the state before the handler runs, re-runs the full tool path (scope, artifact scope, role, policy, `parent_version`), requires the same open pending action id and canonical payload, claims the decision atomically, audits `confirmation.elicited_approved` / `_denied` with `response_ms` from issue, and executes once.
- Decline/cancel map to denial; a missing, malformed or unexpected answer falls back to the open action's `confirmation_url` and code; `accept` without `decision: "allow"` never approves.

Limits:

- The state lives 10 minutes and never beyond the action expiry, carries ids/hashes/timestamps only, and is single-use even under concurrent retries, web-first decisions or replays.
- The first round sends no email (the action stays in the web Inbox) and HL-4 is charged once for the round pair.
- Calls with `idempotency_key`, hosts without the capability or allowlist, and tools that write before their gate (mixed `curio_set_governance` updates) keep the URL result and email notice.
- Legacy 2025-era sessions still use push elicitation unchanged.

### Stdio connector on 2026-07-28

The connector stays a transparent message proxy (no new runtime dependency; Node 18). A message whose `params._meta` contains `io.modelcontextprotocol/protocolVersion` is modern and is sent as its own `POST /mcp`:

- `MCP-Protocol-Version` comes from the envelope, plus `Mcp-Method`, and `Mcp-Name` (`params.name` for `tools/call` and `prompts/get`, `params.uri` for `resources/read`) using the spec's `=?base64?…?=` sentinel whenever the value is not plain visible ASCII, has edge whitespace or already looks like the sentinel.
- Header values derived from host input are validated: a control character or an invalid version or method is refused locally with `-32020` before any header is built, and an unsafe `clientInfo.name` never becomes `X-Curio-Client`. That header comes from the request's own envelope `clientInfo.name` unless `CURIO_CLIENT_NAME` fixes it, so it never leaks between requests.
- Modern requests carry no `Mcp-Session-Id`, never send `initialize`, never open the standalone `GET` stream, never run legacy session recovery and never wait for legacy stream readiness. Legacy (2025-era) traffic takes its existing path byte for byte; one connector process may see a `server/discover` probe followed by a legacy `initialize`.

Error handling:

- An old server's `400` with a non-modern JSON-RPC error (`id: null`, e.g. `-32000 Bad Request: Server not initialized`) becomes a JSON-RPC error carrying the request's own id, so an auto-negotiating host falls back to `initialize` at once.
- Modern JSON-RPC error bodies on `400`/`404` (`-32020`, `-32021`, `-32022`, `-32601`, `-32602`) pass through intact with their id and `data`.
- `429`/`503` stay visible to the host as errors (a JSON-RPC error body is passed through; otherwise the HTTP status and `Retry-After` are named in the error message) and are never retried.
- A `401` keeps the existing single OAuth refresh-and-retry inside `authorizedFetch`, then surfaces the login guidance.

Long-lived listens:

- `subscriptions/listen` has no 120-second deadline: notifications and the final result stream incrementally through the existing backpressured stdout writer, and it is bounded separately at 8 open streams (a ninth receives a clear busy error) so ordinary calls keep their 16 active slots.
- On stdio, `notifications/cancelled` aborts the matching HTTP request (closing the stream is the HTTP cancellation signal) and is never forwarded for a modern request; a cancelled listen sends no final result, following the stdio spec.
- Closing stdin aborts open listen streams and exits promptly.
- When an OAuth access token expires (15 minutes) the server ends the listen stream gracefully with a `SubscriptionsListenResult`. The connector passes that final result to the host unchanged and never re-listens silently; the host must call `subscriptions/listen` again with a fresh token (refresh is automatic) to continue receiving updates. An unexpected transport end is surfaced as a listen error instead of a silent reconnect.

`curio-mcp doctor` also probes `server/discover` (read-only, no session) and reports the protocol versions the server supports. A server without `server/discover` (an HTTP error or a non-modern JSON-RPC error) is reported as a normal `ok` older server, not an error, and the `--json` shape is unchanged.

## 2. Why the connector is a message-level proxy

The connector is **not** an MCP client. It reads newline-delimited JSON-RPC from stdin and forwards each message verbatim to `${CURIO_URL}/mcp`, then writes every message Curio sends back to stdout. This keeps:

- the host's `clientInfo.name` (comments are attributed to the host, `LC-6`) and its declared capabilities, including `elicitation` and the MCP Apps extension `io.modelcontextprotocol/ui`;
- the host's request ids, so cancellation and elicitation replies line up on both sides;
- unknown/future methods, annotations, and protocol versions working without a connector release.

## 3. Bidirectional messaging

On the 2025-era path Curio sends three kinds of messages to a client:

| Kind | Example | Where it travels |
| --- | --- | --- |
| Responses | result of `tools/call` | the response body of the POST that carried the request |
| Notifications | `notifications/resources/updated` | the standalone `GET` SSE stream |
| Server requests | `elicitation/create` (HL-2 inline approval) | the standalone `GET` SSE stream |

Modern 2026-07-28 requests have no standalone stream: change notifications arrive on the `subscriptions/listen` response and approvals are `input_required` round trips (see [Protocol versions](#1-protocol-versions)).

`packages/curio-mcp/src/transport.ts` owns this:

- **Incremental SSE parsing** (`createSseParser`) for the standalone `GET` stream *and* for any `text/event-stream` POST reply. Bodies are consumed chunk by chunk, so a long-lived stream never buffers a full response in memory, and a server request that arrives before the tool-call response is delivered immediately.
- **Replies and cancellations are forwarded as they arrive** on stdin. `notifications/cancelled` aborts the matching in-flight HTTP request and the host never receives a late response for a cancelled id.
- **Standalone stream lifecycle**: opened when the host advertises `capabilities.elicitation` (before the initialize response releases the handshake chain) or after the first successful `resources/subscribe` — synchronous with the subscribe response so a mutation sent right after subscribing cannot outrun the stream. It reconnects with linear backoff (3 attempts by default); tool calls keep working while it is down.
- **Bounded work**: the connector runs up to 16 ordinary client requests and queues 128. Further requests receive a busy error before dispatch. Host replies and cancellations have 16 separate slots. Up to 16 server requests can await a host reply. When the stdout queue reaches 256 lines or 8 MiB of UTF-8, producers wait for drain and retry the unaccepted line.
- **Terminal responses**: each POST has a 120-second default deadline. A request needs a matching JSON-RPC result or error; an empty body, malformed reply, wrong ID or early SSE EOF gives an uncertain-outcome error. Notifications and host replies need no response body.
- **Handshake ordering**: `initialize` and `notifications/initialized` are serialized ahead of every other message, so later requests always carry `mcp-session-id`, `mcp-protocol-version`, and the `x-curio-client` attribution header.
- **Cleanup**: closing stdin flushes stdout, aborts the event stream, and sends `DELETE /mcp` (bounded by a 2 s timeout) so subscriptions and elicitation waiters are released immediately instead of sitting until the 30-minute idle sweep.

## 4. Session recovery — semantics and limits

This covers the 2025-era session path; the connector runs it for legacy traffic only and modern requests never need session recovery.

Curio marks a session-specific HTTP 404 with `X-Curio-Mcp-Session: not-found` before processing the request. Preserve this response header at the reverse proxy. A generic gateway 404 or a response from an older server without this marker never triggers automatic replay. On a marked 404 the connector:

1. re-sends `initialize` with the original parameters (internal id, never shown to the host);
2. sends `notifications/initialized`;
3. replays **only** the resource subscriptions it previously held and that the server accepts now (a revoked grant or tightened scope silently drops the URI);
4. re-opens the event stream before retrying.

Limits, deliberately fail-closed:

- A request is retried **at most once**, and only on the marked session response. Concurrent failures share a recovery; late failures from an older session do not replace the new one.
- A request whose connection failed *after* it was sent (network error, closed stream, timeout) is **never replayed** — Curio may already have applied the mutation. The host receives an error that says so and names the request.
- Requests already retried once are not retried again; a session that keeps disappearing surfaces an actionable error.
- Recovery never resurrects the old session: tests assert a new server-assigned session id and that the resubscribed artifact still delivers `notifications/resources/updated`.
- In-flight server requests from the dead session are discarded; the host's late replies are posted and dropped (the server has already timed out the elicitation).
- The connector holds no idempotency keys of its own. Retry a create with its original `idempotency_key`; check current state before retrying a patch with `parent_version`.

### Idle-stream recovery and capacity

A replica can also disappear while the connector has nothing to send. The standalone `GET` stream then ends on its own, and the connector reconnects without waiting for a host request:

- It retries the event stream with capped exponential backoff (250 ms base, 30 s cap, one timer, no overlapping attempts). If the retry reaches a marked 404 it runs the same single-flight recovery above; no host request is replayed.
- It replays only the subscriptions still held. A URI refused for **capacity** (`-32002`, `retryable: true`, for example a replacement replica at its subscription limit) is not treated as revoked: it is kept and retried on the current session with a separate 1 s → 30 s backoff.
- A definitive `401`/`403` stops both retry loops. `resources/unsubscribe`, host close and a definitive resubscription error remove the URI so a queued timer cannot resurrect it.
- A transient failure during re-initialization (for example the replacement is still draining and answers `503`) is retried by the stream loop; a definitive authorization failure is not.

Server-side admission is bounded per replica before the SDK starts a handshake: 1,000 live/initializing sessions per replica, 50 per principal, a 30-minute idle TTL with a 60-second sweep timer. Resource subscriptions are bounded at 500 per artifact, 25 per principal and 2,000 per replica (shared with the SSE live streams through the broker). An over-cap session gets `503`/`429` with `Retry-After: 5`; an over-cap subscription gets JSON-RPC `-32002` with `retryable: true`. Drain closes retained sessions and answers new and stale session requests with `503` and `Retry-After` so clients move to another replica instead of re-initializing on a departing one. All of these are **per process**; a deployment's capacity is the sum over replicas. See [production limits](production-readiness.md#bounded-work-and-mcp-state) and [metrics](monitoring.md#bounded-work-and-mcp-session-metrics-phase-4).

Modern 2026-07-28 requests never allocate a session or a session admission slot: capacity there is bounded by subscription admission (see [Listening on 2026-07-28](#listening-on-2026-07-28)) and by the shared work lanes.

Server-side lifecycle gap fixed with this transport: a `POST`/`GET`/`DELETE` carrying an unknown `mcp-session-id` now returns **404** instead of the SDK transport's generic `400 "Server not initialized"`. `400` is a hard protocol error in compliant clients, so a swept session used to be unrecoverable; `404` lets every legacy client (this connector included) re-initialize.

## 5. Official SDK evaluation (Node 18+ and transparent forwarding)

`@modelcontextprotocol/sdk` 1.32.2 (already a dependency for server and doctor probes) declares `engines.node >= 18`, and its `StreamableHTTPClientTransport` runs on the same WHATWG `fetch`/`AbortController` surface we use. So **Node 18 compatibility is not the reason** the connector does not wrap it.

The SDK client transport is rejected for the **bridge** because it is an MCP client, not a pipe:

- It would have to sit behind a `Client` + `StdioServerTransport` pair, which re-negotiates `initialize` (protocol version, capabilities) instead of forwarding the host's own handshake. Hosts would stop seeing their own `clientInfo`, and `x-curio-client` attribution would have to be re-invented.
- It validates and re-serializes every message against its own schemas, so an unknown method, a newer notification, or an annotation the host understands would be rejected or dropped by the connector.
- Elicitation, cancellation and request ids would be remapped twice (host → SDK server → SDK client → HTTP), which is exactly the area where the parity suite found real bugs.
- It assumes it owns the SSE stream and session lifecycle; a transparent proxy must instead mirror the host's cancellation and re-subscribe only what the host subscribed to.

Decision: keep a small, dependency-free (runtime-wise) transport in `transport.ts`, and use the SDK only where a real MCP client/server is appropriate (`apps/server`, `curio-mcp doctor`). We still pin the SDK's types in the server so the protocol surface is validated there. Runtime APIs used by the connector are `fetch`, `AbortController`, `AbortSignal.timeout`, `TextDecoder`, and `node:readline` — all available on Node 18.

## 6. Parity suite

`packages/curio-mcp/test/transport-harness.ts` boots a real server (random port, in-memory SQLite or an isolated Postgres schema, temporary assets/mail directories) and creates two peers:

- `HttpParityClient` — direct `POST/GET/DELETE /mcp` with its own SSE stream (the reference peer);
- `StdioParityClient` — spawns `node --import tsx packages/curio-mcp/src/cli.ts` and speaks newline JSON-RPC to it.

The shared suite covers: initialize and tool listing, create → patch → read, resource subscription notifications, inline approve, inline deny, elicitation timeout → web confirmation fallback, a host outside `ELICITATION_CLIENT_ALLOWLIST` (no prompt), cancellation of a blocked call, session loss → recovery + resubscription + no duplicate artifact, and five concurrent creates (no lost/duplicated work).

`packages/curio-mcp/test/handoff-resource.test.ts` adds the Phase 3 resource contract to both peers: the `curio://{slug}/handoff` template is discoverable, the fenced metadata handoff is readable with `curio:read`, legacy `curio://{slug}` and versioned reads still work, and malformed, missing, unauthorized, scope-limited, revoked-token and revoked-grant reads disclose nothing. Run it with:

```bash
pnpm test:sqlite packages/curio-mcp/test/handoff-resource.test.ts
```

Run the parity suite with:

```bash
pnpm test:sqlite packages/curio-mcp/test/{transport-parity,phase2-release}.test.ts
pnpm test:pg packages/curio-mcp/test/{transport-parity,phase2-release}.test.ts
```

The release test covers HTTP → HTTP, stdio → stdio, HTTP → stdio and stdio → HTTP. Unit-level hardening (incremental POST SSE, bounded server requests, uncertain-failure no-replay, stdout backpressure) lives in `packages/curio-mcp/test/stdio.test.ts`. A second parity suite drives the official v2 client over both peers on the 2026-07-28 era: auto negotiation and pin, tools, resources, `input_required` approval and denial, listen + update + revoke, cancellation, 20 parallel calls with 3 listens open, cancel during listen, and the 401 refresh retry. `packages/curio-mcp/test/modern-transport.test.ts` covers the header encoding/injection tables, old-server fallback, interleaved probe-then-legacy, JSON-RPC error pass-through, listen bounds/cancellation/shutdown, and the graceful expiry end. `apps/server/test/mcp-era-interop.test.ts` runs the official v1 SDK client and the official v2 client (auto) against one running server at the same time, on one artifact: legacy create, modern patch, matching stale-parent conflicts and tool errors, both-era updates, both-era approvals, shared-token revocation, and equal `tools/list` for the same scopes.

## 7. Resources beyond artifact reads

The resource surface is additive and keeps the existing artifact shapes:

| URI | Shape | Purpose |
| --- | --- | --- |
| `curio://{slug}` | `text/plain` artifact source | latest version, existing behaviour |
| `curio://{slug}/v/{n}` | `text/plain` artifact source | exact pinned version, existing behaviour |
| `curio://{slug}/files/{path}` | `text/plain` bundle file | one validated bundle file, existing behaviour |
| `curio://{slug}/handoff` | `text/plain` metadata projection | Phase 3 handoff (AI-14) |
| `ui://curio/preview.html` | `text/html;profile=mcp-app` | fixed MCP Apps document (AI-13) |

`curio://{slug}/handoff` is advertised in `resources/templates/list` and never in `resources/list`; discovery pagination and artifact rows are unchanged. It requires `curio:read`, the credential's current artifact allowlist and the caller's live effective role, and denies anonymous public-link visitors. The text contains the exact current version and hash, bundle manifest, latest change, exact-version published checks, readable source pins, and — only for a contributor or above — open edit tasks and proposals. Authored fields are escaped JSON inside `<untrusted_artifact_handoff>` / `<untrusted_artifact_manifest>`; observed facts stay outside. It never returns source, compiled JS or a staged proposal payload, is capped at 24 KiB, and writes no audit row.

## 8. MCP Apps negotiation

The extension is negotiated from the host's capabilities, not from the transport: a 2025-era host declares it in `initialize`, and a 2026-07-28 host sends it in each request's `clientCapabilities` envelope. The connector forwards the host's capabilities verbatim, so a host that advertises `io.modelcontextprotocol/ui` with `text/html;profile=mcp-app` reaches the same server code over stdio as over HTTP. The server then:

- advertises `_meta.ui.resourceUri` only on `curio_get`, with visibility `model` and `app`;
- serves the fixed `ui://curio/preview.html` document through `resources/read` under `curio:read`;
- attaches `_meta["curio/preview"]` to a successful `curio_get`, pinned to the exact version the read authorized;
- leaves the tool roster and the text/structured result untouched for every other host.

For a display-only call use `curio_get` with `preview_only: true`. The host forwards the full tool result, so this mode returns only a fenced identity summary and negotiated preview metadata. HTML, SVG, React and bundles are link-only. For supported text formats the excerpt is limited to 4,000 code points and 80 normalized lines. Ordinary full and bounded editing reads still contain the requested source outside `_meta`; the fixed preview document ignores it. The URL builder and the document both require the configured base path.

The app is static and read-only: it never executes artifact code, loads no remote resource, exposes no artifact capability, and opens only the exact `/a/{slug}/v/{n}` URL after a genuine user activation. Text-only hosts and the human CLI keep using `curio_get` / `curio-mcp get`. Denied, missing, pruned and revoked reads carry no preview; a revoked token fails authentication before any resource is served.

**Host support.** The offline tests cover the MCP Apps handshake over HTTP and stdio. For each real host, verify a retained version, exact-link opening, denied access and text-only fallback. Claude Desktop and VS Code Copilot still need direct acceptance testing.

Two different reads are deliberately separate: the tool descriptor and result `_meta` are advertised only after the `io.modelcontextprotocol/ui` negotiation, while `resources/read` of the fixed `ui://curio/preview.html` needs only `curio:read` and no artifact scope because it contains no artifact data. The preview itself is metadata beside the unchanged `content`/`structuredContent`; it is not a replacement for them.

## 9. Multimodal inspection content

`curio_inspect` returns a standard `CallToolResult` whose `content` array mixes **native MCP image blocks** with text blocks, in order:

1. a JSON result summary (status, elapsed time, capture count/bytes, `visual_judgment`);
2. for each capture, an `inspection_image` JSON label (source kind, artifact/version or proposal/side or draft hash, exact `content_sha256`, viewport, theme, slide, step index, capture id/kind, dimensions and geometry) immediately preceding an image block (`type: "image"`, `mimeType: "image/png" | "image/jpeg"`, `data`: base64);
3. a fenced `<untrusted_inspection>` block with bounded diagnostics (or `<untrusted_inspection_error>` for a failed/unavailable child);
4. image-bearing results omit `structuredContent` entirely: Claude Code (checked with 2.1.357) drops text blocks whenever `structuredContent` exists, which would lose the image labels and fenced diagnostics, and some older hosts drop the images too. Failed/unavailable results (no images) keep sanitized `structuredContent` metadata with a first `untrusted_notice` and never duplicate base64 image bytes. Every field of that metadata also appears in the text blocks.

Tool result delivery assumes a host may pass only `content[]` or only `structuredContent`. Untrusted payloads therefore carry a fixed server-owned `untrusted_notice` as the first key of `structuredContent` (the text form keeps its `<untrusted_…>` fence), `untrusted_kinds` mark `artifact_metadata` (list, metadata-only and bounded `curio_get`), `version_notes` (`curio_versions`, unrequested `curio_restore` notes), `sharing_metadata` (`curio_sharing` names), and `artifact_source` for source-quoting failures by a server-owned error-code/detail-key list, while raw `resources/read` bodies stay byte-exact and carry `_meta["curio/untrusted_notice"]`/`_meta["curio/untrusted_kinds"]` (never the trusted `ui://` preview), and image-bearing `curio_inspect` results omit `structuredContent` so the images keep their labels and diagnostics. `curio_export` keeps its metadata in `structuredContent`, with a `delivery_note` naming the REST download, because base64 file bytes are no use to a model. JSON text blocks are compact. Tool arguments are strict: unknown top-level keys and unknown `curio_patch` hunk keys are rejected with `validation_error` before any handler or idempotency record runs (close typos get a suggestion). MCP artifact `type` arguments accept canonical MIME types plus the short names (`html`, `react`, `markdown`, `md`, `svg`, `mermaid`, `code`, `csv`, `json`, `text`, `plain`, `slides`, `excalidraw`, `board`); discovery advertises both, and results and REST stay canonical.

Both transports are transparent: the stdio connector forwards content arrays verbatim without rewriting image blocks, and Streamable HTTP preserves block order over JSON or SSE responses. Image data is bounded to 4 MiB decoded per result, and the whole MCP response envelope is capped at 10 MiB (`413 inspection_result_too_large` naming the limit and observed bytes). The server revalidates the actor, artifact permission and exact payload digest before returning any pixels; a failed or unavailable result carries no images and `visual_judgment: "not_available"`.

**Client compatibility and text-only paths.** Hosts that support MCP image content can present screenshots to a multimodal model. Text-only hosts, the human CLI and supervised runner transcripts cannot: the connector and runner helpers replace each image block with an explicit `[Visual verification unavailable…]` notice (or an oversized/malformed notice) and reserve space for it, so text output never contains base64 image bytes and a tool call cannot be mistaken for a visual pass. A model on a text-only path must report that visual verification is unavailable instead of claiming it saw or passed the artifact. Host support for inline images varies; verify delivery in the specific host rather than assuming support, and make no claim that this pipeline certifies any external host or browser.

## 10. Known limits

- On the 2025-era path the server answers POSTs with JSON (`enableJsonResponse`); the connector also accepts SSE POST replies so a server may switch to streaming without a connector change. Modern `subscriptions/listen` is itself an SSE POST response.
- No `Last-Event-ID` resumability: the server keeps no event store, so a dropped stream may miss notifications. On the 2025-era path subscriptions survive on the session and recovery re-subscribes after a session loss; a modern listen host calls `subscriptions/listen` again after an unexpected end.
- MCP sessions are per replica and ephemeral and exist only on the 2025-era path. Legacy sessions still need sticky routing: behind multiple replicas without sticky sessions (ClientIP affinity on the server Service, which the chart sets for multi-replica or autoscaled services), clients see a marked `404` (or an idle stream end) and re-initialize. Recovery after a marked 404 costs a handshake and loses in-flight server requests from the old session, so affinity (or equivalent sticky routing) remains the operational requirement for legacy sessions; the `mcp_session_recoveries` counter records replacements. Modern 2026-07-28 requests keep no server session state and **do not** need sticky routing: any replica can serve any request, and a listen stream is bound only to the replica that accepted it. Capacity is bounded at 1,000 sessions per replica and 50 per principal, with a 30-minute idle TTL.
- The host, not the connector, owns retry/idempotency of mutations; the connector refuses to replay anything it cannot prove was not applied.
- MCP Apps support depends on the host: the extension, its content type and the stable `2026-01-26` protocol must be negotiated. The preview is static-only — no artifact code, capability, storage, AI, connector or download access — and a host that cannot open links is shown the exact URL instead.
- The handoff is a metadata template, not a tool and not a full read. It lists at most 40 bundle files, 10 open edit tasks, 10 open proposals and 10 readable source pins, and reports any dropped section instead of silently truncating.
- Visual inspection images are bounded per result (at most 4 captures and 4 MiB decoded across viewports) and are never persisted by the server or connector. Clients that strip or downscale image blocks cannot support visual judgment; use a host that preserves MCP image content or hand the exact pinned version to a signed-in human reviewer.

# MCP Transport (Streamable HTTP + stdio)

Curio exposes one MCP surface over two transports:

- **Streamable HTTP** at `POST/GET/DELETE /mcp` on the app origin (`apps/server/src/routes/mcp.ts`).
- **stdio** through the `curio-mcp` connector, which a host (pi, Claude Code, Codex, opencode, …) spawns as a child process.

Both must behave identically. `packages/curio-mcp/test/transport-parity.test.ts` runs one shared suite against a real HTTP endpoint and against the spawned connector, so a change that only works on one transport fails CI.

---

## 1. Why the connector is a message-level proxy

The connector is **not** an MCP client. It reads newline-delimited JSON-RPC from stdin and forwards each message verbatim to `${CURIO_URL}/mcp`, then writes every message Curio sends back to stdout. This keeps:

- the host's `clientInfo.name` (comments are attributed to the host, `LC-6`) and its declared capabilities, including `elicitation` and the MCP Apps extension `io.modelcontextprotocol/ui`;
- the host's request ids, so cancellation and elicitation replies line up on both sides;
- unknown/future methods, annotations, and protocol versions working without a connector release.

## 2. Bidirectional messaging

Curio sends three kinds of messages to a client:

| Kind | Example | Where it travels |
| --- | --- | --- |
| Responses | result of `tools/call` | the response body of the POST that carried the request |
| Notifications | `notifications/resources/updated` | the standalone `GET` SSE stream |
| Server requests | `elicitation/create` (HL-2 inline approval) | the standalone `GET` SSE stream |

`packages/curio-mcp/src/transport.ts` owns this:

- **Incremental SSE parsing** (`createSseParser`) for the standalone `GET` stream *and* for any `text/event-stream` POST reply. Bodies are consumed chunk by chunk, so a long-lived stream never buffers a full response in memory, and a server request that arrives before the tool-call response is delivered immediately.
- **Replies and cancellations are forwarded as they arrive** on stdin. `notifications/cancelled` aborts the matching in-flight HTTP request and the host never receives a late response for a cancelled id.
- **Standalone stream lifecycle**: opened when the host advertises `capabilities.elicitation` (before the initialize response releases the handshake chain) or after the first successful `resources/subscribe` — synchronous with the subscribe response so a mutation sent right after subscribing cannot outrun the stream. It reconnects with linear backoff (3 attempts by default); tool calls keep working while it is down.
- **Bounded work**: the connector runs up to 16 ordinary client requests and queues 128. Further requests receive a busy error before dispatch. Host replies and cancellations have 16 separate slots. Up to 16 server requests can await a host reply. When the stdout queue reaches 256 lines or 8 MiB of UTF-8, producers wait for drain and retry the unaccepted line.
- **Terminal responses**: each POST has a 120-second default deadline. A request needs a matching JSON-RPC result or error; an empty body, malformed reply, wrong ID or early SSE EOF gives an uncertain-outcome error. Notifications and host replies need no response body.
- **Handshake ordering**: `initialize` and `notifications/initialized` are serialized ahead of every other message, so later requests always carry `mcp-session-id`, `mcp-protocol-version`, and the `x-curio-client` attribution header.
- **Cleanup**: closing stdin flushes stdout, aborts the event stream, and sends `DELETE /mcp` (bounded by a 2 s timeout) so subscriptions and elicitation waiters are released immediately instead of sitting until the 30-minute idle sweep.

## 3. Session recovery — semantics and limits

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

Server-side lifecycle gap fixed with this transport: a `POST`/`GET`/`DELETE` carrying an unknown `mcp-session-id` now returns **404** instead of the SDK transport's generic `400 "Server not initialized"`. `400` is a hard protocol error in compliant clients, so a swept session used to be unrecoverable; `404` lets every client (this connector included) re-initialize.

## 4. Official SDK evaluation (Node 18+ and transparent forwarding)

`@modelcontextprotocol/sdk` 1.32.2 (already a dependency for server and doctor probes) declares `engines.node >= 18`, and its `StreamableHTTPClientTransport` runs on the same WHATWG `fetch`/`AbortController` surface we use. So **Node 18 compatibility is not the reason** the connector does not wrap it.

The SDK client transport is rejected for the **bridge** because it is an MCP client, not a pipe:

- It would have to sit behind a `Client` + `StdioServerTransport` pair, which re-negotiates `initialize` (protocol version, capabilities) instead of forwarding the host's own handshake. Hosts would stop seeing their own `clientInfo`, and `x-curio-client` attribution would have to be re-invented.
- It validates and re-serializes every message against its own schemas, so an unknown method, a newer notification, or an annotation the host understands would be rejected or dropped by the connector.
- Elicitation, cancellation and request ids would be remapped twice (host → SDK server → SDK client → HTTP), which is exactly the area where the parity suite found real bugs.
- It assumes it owns the SSE stream and session lifecycle; a transparent proxy must instead mirror the host's cancellation and re-subscribe only what the host subscribed to.

Decision: keep a small, dependency-free (runtime-wise) transport in `transport.ts`, and use the SDK only where a real MCP client/server is appropriate (`apps/server`, `curio-mcp doctor`). We still pin the SDK's types in the server so the protocol surface is validated there. Runtime APIs used by the connector are `fetch`, `AbortController`, `AbortSignal.timeout`, `TextDecoder`, and `node:readline` — all available on Node 18.

## 5. Parity suite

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

The release test covers HTTP → HTTP, stdio → stdio, HTTP → stdio and stdio → HTTP. Unit-level hardening (incremental POST SSE, bounded server requests, uncertain-failure no-replay, stdout backpressure) lives in `packages/curio-mcp/test/stdio.test.ts`.

## 6. Resources beyond artifact reads

The resource surface is additive and keeps the existing artifact shapes:

| URI | Shape | Purpose |
| --- | --- | --- |
| `curio://{slug}` | `text/plain` artifact source | latest version, existing behaviour |
| `curio://{slug}/v/{n}` | `text/plain` artifact source | exact pinned version, existing behaviour |
| `curio://{slug}/files/{path}` | `text/plain` bundle file | one validated bundle file, existing behaviour |
| `curio://{slug}/handoff` | `text/plain` metadata projection | Phase 3 handoff (AI-14) |
| `ui://curio/preview.html` | `text/html;profile=mcp-app` | fixed MCP Apps document (AI-13) |

`curio://{slug}/handoff` is advertised in `resources/templates/list` and never in `resources/list`; discovery pagination and artifact rows are unchanged. It requires `curio:read`, the credential's current artifact allowlist and the caller's live effective role, and denies anonymous public-link visitors. The text contains the exact current version and hash, bundle manifest, latest change, exact-version published checks, readable source pins, and — only for a contributor or above — open edit tasks and proposals. Authored fields are escaped JSON inside `<untrusted_artifact_handoff>` / `<untrusted_artifact_manifest>`; observed facts stay outside. It never returns source, compiled JS or a staged proposal payload, is capped at 24 KiB, and writes no audit row.

## 7. MCP Apps negotiation

The extension is negotiated in `initialize`, not in the transport. The connector forwards the host's capabilities verbatim, so a host that advertises `io.modelcontextprotocol/ui` with `text/html;profile=mcp-app` reaches the same server code over stdio as over HTTP. The server then:

- advertises `_meta.ui.resourceUri` only on `curio_get`, with visibility `model` and `app`;
- serves the fixed `ui://curio/preview.html` document through `resources/read` under `curio:read`;
- attaches `_meta["curio/preview"]` to a successful `curio_get`, pinned to the exact version the read authorized;
- leaves the tool roster and the text/structured result untouched for every other host.

For a display-only call use `curio_get` with `preview_only: true`. The host forwards the full tool result, so this mode returns only a fenced identity summary and negotiated preview metadata. HTML, SVG, React and bundles are link-only. For supported text formats the excerpt is limited to 4,000 code points and 80 normalized lines. Ordinary full and bounded editing reads still contain the requested source outside `_meta`; the fixed preview document ignores it. The URL builder and the document both require the configured base path.

The app is static and read-only: it never executes artifact code, loads no remote resource, exposes no artifact capability, and opens only the exact `/a/{slug}/v/{n}` URL after a genuine user activation. Text-only hosts and the human CLI keep using `curio_get` / `curio-mcp get`. Denied, missing, pruned and revoked reads carry no preview; a revoked token fails authentication before any resource is served.

**Host support.** The offline tests cover the MCP Apps handshake over HTTP and stdio. For each real host, verify a retained version, exact-link opening, denied access and text-only fallback. Claude Desktop and VS Code Copilot still need direct acceptance testing.

Two different reads are deliberately separate: the tool descriptor and result `_meta` are advertised only after the `io.modelcontextprotocol/ui` negotiation, while `resources/read` of the fixed `ui://curio/preview.html` needs only `curio:read` and no artifact scope because it contains no artifact data. The preview itself is metadata beside the unchanged `content`/`structuredContent`; it is not a replacement for them.

## 8. Multimodal inspection content

`curio_inspect` returns a standard `CallToolResult` whose `content` array mixes **native MCP image blocks** with text blocks, in order:

1. a JSON result summary (status, elapsed time, capture count/bytes, `visual_judgment`);
2. for each capture, an `inspection_image` JSON label (source kind, artifact/version or proposal/side or draft hash, exact `content_sha256`, viewport, theme, slide, step index, capture id/kind, dimensions and geometry) immediately preceding an image block (`type: "image"`, `mimeType: "image/png" | "image/jpeg"`, `data`: base64);
3. a fenced `<untrusted_inspection>` block with bounded diagnostics (or `<untrusted_inspection_error>` for a failed/unavailable child);
4. `structuredContent` mirrors sanitized metadata, diagnostics and summaries but **never** duplicates base64 image bytes.

Both transports are transparent: the stdio connector forwards content arrays verbatim without rewriting image blocks, and Streamable HTTP preserves block order over JSON or SSE responses. Image data is bounded to 4 MiB decoded per result, and the whole MCP response envelope is capped at 10 MiB (`413 inspection_result_too_large` naming the limit and observed bytes). The server revalidates the actor, artifact permission and exact payload digest before returning any pixels; a failed or unavailable result carries no images and `visual_judgment: "not_available"`.

**Client compatibility and text-only paths.** Hosts that support MCP image content can present screenshots to a multimodal model. Text-only hosts, the human CLI and supervised runner transcripts cannot: the connector and runner helpers replace each image block with an explicit `[Visual verification unavailable…]` notice (or an oversized/malformed notice) and reserve space for it, so text output never contains base64 image bytes and a tool call cannot be mistaken for a visual pass. A model on a text-only path must report that visual verification is unavailable instead of claiming it saw or passed the artifact. Host support for inline images varies; verify delivery in the specific host rather than assuming support, and make no claim that this pipeline certifies any external host or browser.

## 9. Known limits

- The server answers POSTs with JSON (`enableJsonResponse`); the connector also accepts SSE POST replies so a server may switch to streaming without a connector change.
- No `Last-Event-ID` resumability: the server keeps no event store, so a dropped stream may miss notifications. Subscriptions themselves survive on the session, and recovery re-subscribes after a session loss.
- MCP sessions are per replica and ephemeral. Behind multiple replicas without sticky sessions, clients see a marked `404` (or an idle stream end) and re-initialize; capacity is bounded at 1,000 sessions per replica and 50 per principal, with a 30-minute idle TTL. Keep ClientIP affinity enabled on the server Service (the chart sets it for multi-replica or autoscaled services) for multi-request session continuity: recovery after a marked 404 costs a handshake and loses in-flight server requests from the old session, so affinity (or equivalent sticky routing) is the operational requirement. The `mcp_session_recoveries` counter records replacements.
- The host, not the connector, owns retry/idempotency of mutations; the connector refuses to replay anything it cannot prove was not applied.
- MCP Apps support depends on the host: the extension, its content type and the stable `2026-01-26` protocol must be negotiated. The preview is static-only — no artifact code, capability, storage, AI, connector or download access — and a host that cannot open links is shown the exact URL instead.
- The handoff is a metadata template, not a tool and not a full read. It lists at most 40 bundle files, 10 open edit tasks, 10 open proposals and 10 readable source pins, and reports any dropped section instead of silently truncating.
- Visual inspection images are bounded per result (at most 4 captures and 4 MiB decoded across viewports) and are never persisted by the server or connector. Clients that strip or downscale image blocks cannot support visual judgment; use a host that preserves MCP image content or hand the exact pinned version to a signed-in human reviewer.

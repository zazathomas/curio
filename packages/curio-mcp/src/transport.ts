/**
 * Streamable HTTP transport used by the stdio connector.
 *
 * The connector is a message-level bridge, not an MCP client: every JSON-RPC line the host
 * writes to stdin is forwarded verbatim to `${CURIO_URL}/mcp`, and every message Curio sends
 * (responses, server→client requests such as `elicitation/create`, and resource notifications)
 * is written to stdout. Forwarding messages instead of re-implementing the protocol keeps
 * `clientInfo`, capabilities, handshake ordering and future protocol features intact.
 *
 * Three transport concerns live here instead of in the proxy:
 *  - incremental SSE parsing (standalone `GET` stream and any `text/event-stream` POST reply)
 *    so long-lived streams never buffer a whole response body in memory;
 *  - bounded queues (outstanding server requests, pending client calls) with stdout
 *    backpressure, so a stalled reader cannot grow the process without limit;
 *  - session recovery: only a Curio-marked session 404 permits replay, so the connector
 *    re-initializes and replays only authorized resource subscriptions. A request whose
 *    connection dropped mid-flight is *never* replayed because it may already have mutated.
 *
 * Node 18+ only: WHATWG `fetch`, `AbortController` and `TextDecoder` are the whole runtime
 * surface. That is why this module does not use the SDK client transport (see
 * `docs/mcp-transport.md` for the recorded evaluation).
 *
 * A message whose `params._meta` carries `io.modelcontextprotocol/protocolVersion` is a
 * 2026-07-28 per-request message: it is sent as its own POST with the spec's standard
 * headers, no MCP session, no initialize handshake, no standalone GET stream and no session
 * recovery. Legacy (2025-era) traffic keeps its existing code path unchanged.
 */

import {
  encodeMcpHeaderValue,
  envelopeClientName,
  isModernMessage,
  isRecord,
  isSafeHeaderValue,
  mcpNameValue,
  modernProtocolVersionClaim,
} from './protocol.js';

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

export interface SseEvent {
  data: string;
  event?: string;
  id?: string;
}

/** Default cap on concurrent server→client requests awaiting a host reply. */
export const MAX_OUTSTANDING_SERVER_REQUESTS = 16;
const DEFAULT_STANDALONE_RETRY_MS = 250;
const DEFAULT_STANDALONE_RETRY_MAX_MS = 30_000;
const DEFAULT_SUBSCRIPTION_RETRY_MS = 1_000;
const DEFAULT_SUBSCRIPTION_RETRY_MAX_MS = 30_000;
const MAX_EVENT_BYTES = 128 * 1024 * 1024; // Includes both representations of a legacy full artifact.
const INTERNAL_ID_PREFIX = 'curio-mcp-internal-';

/** The transport was closed (host EOF or an unrecoverable protocol error). */
export class TransportClosedError extends Error {
  override name = 'TransportClosedError';
}

/**
 * The request may or may not have been applied by Curio: the connection failed after the
 * request was sent but before a definite answer arrived. Never replay it automatically.
 */
export class TransportUncertainError extends Error {
  override name = 'TransportUncertainError';
}

/** Curio answered with a non-JSON-RPC HTTP error (401, 404, 429/503, 5xx, proxy error page). */
export class TransportHttpError extends Error {
  override name = 'TransportHttpError';
  readonly status: number;
  readonly bodyText: string;
  readonly retryAfter: string | undefined;

  constructor(status: number, bodyText: string, retryAfter?: string, message?: string) {
    const retryHint = retryAfter !== undefined ? ` (Retry-After: ${retryAfter})` : '';
    super(message ?? `Curio returned HTTP ${status}${retryHint}${bodyText ? `: ${bodyText.slice(0, 300)}` : ''}`);
    this.status = status;
    this.bodyText = bodyText;
    this.retryAfter = retryAfter;
  }
}

/**
 * Incremental server-sent-events parser (spec: https://html.spec.whatwg.org/multipage/server-sent-events.html).
 * `push` may be called with arbitrary chunk boundaries; only complete events are emitted.
 * Comment lines (`: keep-alive`) and empty priming events are ignored by the caller.
 */
export function createSseParser(onEvent: (event: SseEvent) => void): { push(chunk: string): void; end(): void } {
  let buffer = '';
  let carry = '';
  let eventName: string | undefined;
  let eventId: string | undefined;
  let dataLines: string[] = [];
  let eventBytes = 0;

  const flushEvent = (): void => {
    if (dataLines.length > 0) {
      const event: SseEvent = { data: dataLines.join('\n') };
      if (eventName !== undefined) event.event = eventName;
      if (eventId !== undefined) event.id = eventId;
      onEvent(event);
    }
    eventName = undefined;
    eventId = undefined;
    dataLines = [];
    eventBytes = 0;
  };

  const handleLine = (line: string): void => {
    if (line === '') {
      flushEvent();
      return;
    }
    eventBytes += Buffer.byteLength(line) + 1;
    if (eventBytes > MAX_EVENT_BYTES) throw new TransportClosedError('MCP event exceeds the buffer limit.');
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
    else if (field === 'event') eventName = value;
    else if (field === 'id') eventId = value;
    // `retry` and unknown fields are intentionally ignored.
  };

  const drainLines = (): void => {
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      handleLine(line);
      index = buffer.indexOf('\n');
    }
  };

  return {
    push(chunk: string): void {
      let text = carry + chunk;
      carry = '';
      // Hold back a trailing CR so a CRLF split across chunks stays one terminator.
      if (text.endsWith('\r')) {
        carry = '\r';
        text = text.slice(0, -1);
      }
      buffer += text.replace(/\r\n?/g, '\n');
      drainLines();
      if (eventBytes + Buffer.byteLength(buffer) > MAX_EVENT_BYTES) throw new TransportClosedError('MCP event exceeds the buffer limit.');
    },
    end(): void {
      if (carry) {
        buffer += carry.replace(/\r/g, '\n');
        carry = '';
        drainLines();
      }
      if (buffer.length > 0) {
        const rest = buffer;
        buffer = '';
        for (const line of rest.split('\n')) handleLine(line);
      }
      // A final event without a trailing blank line is still a complete event.
      flushEvent();
    },
  };
}

/**
 * Newline-delimited JSON writer for stdout with bounded buffering.
 *
 * `write()` never blocks: when the destination applies backpressure, lines queue up to
 * `maxQueuedLines`/`maxQueuedBytes`. A producer whose line does not fit must wait for
 * `flush()` before trying again. The reader never discards an accepted response.
 */
export class JsonLineWriter {
  private readonly queue: string[] = [];
  private queuedBytes = 0;
  private waitingForDrain = false;
  private closed = false;
  private readonly flushWaiters: Array<() => void> = [];

  constructor(
    private readonly stream: NodeJS.WritableStream,
    private readonly options: {
      maxQueuedLines?: number;
      maxQueuedBytes?: number;
      onDrain?: () => void;
      onError?: (error: Error) => void;
    } = {},
  ) {}

  private get maxQueuedLines(): number {
    return this.options.maxQueuedLines ?? 256;
  }

  private get maxQueuedBytes(): number {
    return this.options.maxQueuedBytes ?? 8 * 1024 * 1024;
  }

  /** False means the line was not accepted. Producers must wait for drain and retry. */
  write(message: unknown): boolean {
    if (this.closed) throw new TransportClosedError('MCP stdout is closed.');
    let line: string;
    try {
      line = `${JSON.stringify(message)}\n`;
    } catch {
      throw new TransportClosedError('Could not serialize an outbound JSON-RPC message.');
    }
    if (this.waitingForDrain) {
      const bytes = Buffer.byteLength(line);
      if (this.queue.length >= this.maxQueuedLines || this.queuedBytes + bytes > this.maxQueuedBytes) return false;
      this.queue.push(line);
      this.queuedBytes += bytes;
      return true;
    }
    if (!this.writeNow(line)) {
      this.waitingForDrain = true;
      this.armDrain();
    }
    return true;
  }

  /** Producer should stop reading input until the next `onDrain`. */
  get saturated(): boolean {
    return this.waitingForDrain && (this.queue.length >= this.maxQueuedLines || this.queuedBytes >= this.maxQueuedBytes);
  }

  get backlog(): number {
    return this.queue.length;
  }

  async flush(): Promise<void> {
    if (!this.waitingForDrain && this.queue.length === 0) return;
    await new Promise<void>((resolve) => {
      this.flushWaiters.push(resolve);
    });
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.waitingForDrain = false;
    this.resolveFlush();
  }

  private writeNow(line: string): boolean {
    try {
      return this.stream.write(line) !== false;
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
      this.close();
      return true;
    }
  }

  private armDrain(): void {
    const stream = this.stream as NodeJS.WritableStream & {
      once?: (event: string, listener: () => void) => unknown;
    };
    if (typeof stream.once !== 'function') {
      // A destination without events cannot signal backpressure; flush immediately.
      this.waitingForDrain = false;
      this.drainQueue();
      return;
    }
    stream.once('drain', () => {
      this.waitingForDrain = false;
      this.drainQueue();
      this.options.onDrain?.();
    });
  }

  private drainQueue(): void {
    while (this.queue.length > 0 && !this.closed && !this.waitingForDrain) {
      const line = this.queue.shift() as string;
      this.queuedBytes -= Buffer.byteLength(line);
      if (!this.writeNow(line)) {
        this.waitingForDrain = true;
        this.armDrain();
        return;
      }
    }
    if (!this.waitingForDrain && this.queue.length === 0) this.resolveFlush();
  }

  private resolveFlush(): void {
    for (const resolve of this.flushWaiters.splice(0)) resolve();
  }
}

export interface StreamableHttpTransportOptions {
  /** Absolute `…/mcp` URL used with the built-in fetch. */
  endpoint: string;
  /** Base headers for every request (client attribution; static bearer is added by the caller). */
  headers?: Record<string, string>;
  /**
   * Authorized fetch hook (OAuth refresh + redirect guard). It owns the `Authorization`
   * header and receives the request path relative to the Curio base URL.
   */
  authorizedFetch?: ((path: string, init: RequestInit) => Promise<Response>) | undefined;
  fetchImpl?: typeof fetch;
  /** Receives every server→client message: responses, requests and notifications. */
  deliver: (message: JsonRpcMessage) => unknown;
  /** Bound each exchange, not the long-lived subscription stream. */
  requestTimeoutMs?: number;
  /** Tolerated failures (never credentials). */
  diagnostic?: (message: string) => void;
  /** Path handed to `authorizedFetch`; defaults to `/mcp`. */
  path?: string;
  /**
   * Fixed `X-Curio-Client` identity for modern per-request headers (the validated
   * `CURIO_CLIENT_NAME` override). Without it each modern request uses its own envelope
   * `clientInfo.name`, never a value from another request.
   */
  clientName?: string | undefined;
  maxOutstandingServerRequests?: number;
  standaloneRetryDelayMs?: number;
  /** Upper bound on the backoff between event-stream reconnect attempts. */
  standaloneRetryMaxDelayMs?: number;
  /** Delay before retrying a subscription replay refused for capacity after recovery. */
  subscriptionRetryDelayMs?: number;
  /** Upper bound on that subscription replay backoff. */
  subscriptionRetryMaxDelayMs?: number;
  /**
   * Optional cap on consecutive event-stream reconnect attempts. By default the stream is
   * retried for as long as the session is open with a capped exponential backoff, so an idle
   * stream recovers after a replica restart without waiting for the next tool call.
   */
  maxStandaloneRetries?: number;
}

interface PendingClientRequest {
  key: string;
  id: string | number;
  method: string;
  params: Record<string, unknown> | undefined;
  internal: boolean;
  settled: boolean;
  response?: JsonRpcMessage;
}

export interface TransportSendOptions {
  signal?: AbortSignal | undefined;
}

/**
 * Message-level Streamable HTTP transport. One instance owns one MCP session; `send()`
 * forwards a client message, `deliver` reports everything the server pushes back.
 */
export class StreamableHttpTransport {
  private readonly options: StreamableHttpTransportOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly path: string;
  private readonly headers: Record<string, string>;
  /** Constructor headers, kept immutable for modern per-request headers (no legacy leak). */
  private readonly baseHeaders: Record<string, string>;
  private session: string | null = null;
  private protocolVersion: string | null = null;
  private initializeParams: Record<string, unknown> | null = null;
  private initialized = false;
  private closed = false;
  private recovery: Promise<void> | null = null;
  private recoveryCounter = 0;
  private readonly pendingClient = new Map<string, PendingClientRequest>();
  private readonly outstandingServer = new Set<string>();
  private readonly activeSubscriptions = new Set<string>();
  private streamRequested = false;
  private streamAbort: AbortController | null = null;
  private streamOpening: Promise<void> | null = null;
  private streamRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Authorized URIs whose post-recovery replay hit capacity; retried on this session. */
  private readonly pendingResubscriptions = new Set<string>();
  private subscriptionRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Definitive 401/403 seen while reconnecting: no background loop may retry it. */
  private authRejected = false;

  constructor(options: StreamableHttpTransportOptions) {
    if (!options.authorizedFetch) {
      if (typeof (options.fetchImpl ?? fetch) !== 'function') {
        throw new Error('StreamableHttpTransport requires a fetch implementation.');
      }
    }
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.path = options.path ?? '/mcp';
    this.headers = { ...(options.headers ?? {}) };
    this.baseHeaders = { ...(options.headers ?? {}) };
  }

  /** Current MCP session id (`null` before `initialize` succeeds or after close). */
  sessionId(): string | null {
    return this.session;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Resource subscriptions currently held, used to resubscribe after session recovery. */
  subscriptions(): string[] {
    return [...this.activeSubscriptions];
  }

  /** Set/override a header applied to every later request (e.g. `x-curio-client`). */
  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }

  /**
   * Enable and open the standalone SSE stream used for server→client messages. Safe to call
   * repeatedly; resolves once the stream headers arrive (or immediately when unavailable).
   */
  async requestStandaloneStream(): Promise<void> {
    this.streamRequested = true;
    await this.startStandaloneStream();
  }

  /** Resolve once an in-flight standalone-stream connection attempt has finished. */
  async whenStreamReady(): Promise<void> {
    if (this.streamOpening !== null) await this.streamOpening;
  }

  /**
   * Forward one message to Curio. Resolves once the HTTP exchange finished; server messages
   * are reported through `deliver` as they arrive (streaming replies included).
   */
  async send(message: JsonRpcMessage, options: TransportSendOptions = {}): Promise<void> {
    if (this.closed) throw new TransportClosedError('The Curio MCP transport is closed.');
    if (isModernMessage(message)) {
      await this.sendModern(message, options);
      return;
    }
    if (this.recovery) await this.recovery.catch(() => undefined);
    if (message.method === 'initialize') {
      this.initializeParams = message.params ?? {};
    } else if (message.method !== undefined && this.initializeParams === null) {
      throw new TransportClosedError('MCP initialize must be sent before any other message.');
    } else if (message.method === undefined && message.id !== undefined && message.id !== null) {
      // A reply from the host to a server→client request: no longer outstanding.
      this.outstandingServer.delete(JSON.stringify(message.id));
    }
    // A transient failure of the last background re-initialize leaves no session. Recover
    // before sending this *unsent* message; an already-sent, uncertain call is never replayed.
    if (
      this.session === null &&
      this.initializeParams !== null &&
      message.method !== undefined &&
      message.method !== 'initialize'
    ) {
      await this.recover();
    }

    const tracked = this.trackOutbound(message, false);
    try {
      await this.exchangeWithRecovery(message, options, true, false);
      if (tracked && !tracked.settled) throw missingReply();
    } catch (error) {
      if (!tracked?.settled) throw error; // never report a second outcome after a terminal reply
    } finally {
      if (tracked && !tracked.settled) this.pendingClient.delete(tracked.key);
    }
    if (this.streamRequested) await this.startStandaloneStream();
  }

  /**
   * 2026-07-28 per-request POST: headers derived from the host's own envelope, no session, no
   * recovery and no replay. The only automatic retry is the authorizedFetch 401 refresh that
   * happens inside one `performFetch` call (the server refused before executing).
   */
  private async sendModern(message: JsonRpcMessage, options: TransportSendOptions): Promise<void> {
    const method = message.method;
    const requestId = message.id;
    const isRequest = typeof requestId === 'string' || typeof requestId === 'number';
    if (typeof method !== 'string') {
      if (isRequest) {
        await this.deliverModernLocalError(
          requestId,
          -32600,
          'Invalid Request: a modern MCP message must be a request or notification with a method.',
        );
      }
      return;
    }
    const built = this.modernHeaders(message, method);
    if ('error' in built) {
      if (isRequest) {
        await this.deliverModernLocalError(requestId, -32020, built.error);
      } else {
        this.options.diagnostic?.(built.error);
      }
      return;
    }

    const isListen = method === 'subscriptions/listen';
    const controller = new AbortController();
    const callerSignal = options.signal;
    let callerAborted = false;
    const onCallerAbort = (): void => {
      callerAborted = true;
      controller.abort(callerSignal?.reason);
    };
    if (callerSignal?.aborted) {
      callerAborted = true;
      controller.abort(callerSignal.reason);
    } else {
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!isListen) {
      const timeoutMs = this.options.requestTimeoutMs ?? 120_000;
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      timer.unref?.();
    }

    try {
      let response: Response;
      try {
        response = await this.performFetch({
          method: 'POST',
          headers: built.headers,
          body: JSON.stringify(message),
          signal: controller.signal,
        });
      } catch (error) {
        if (callerAborted) throw error;
        // A refresh/credential failure already carries actionable login guidance; do not bury
        // it under an uncertain-outcome message (the server refused before executing).
        if (error instanceof Error && /curio-mcp login|not signed in|session expired/i.test(error.message)) {
          throw error;
        }
        const reason = timedOut
          ? `the request timed out after ${this.options.requestTimeoutMs ?? 120_000} ms`
          : describeError(error);
        throw modernRequestUncertain(method, reason, error);
      }
      await this.handleModernResponse(response, message, method, isRequest, controller.signal);
    } catch (error) {
      if (callerAborted) throw error;
      if (
        error instanceof TransportUncertainError ||
        error instanceof TransportHttpError ||
        error instanceof TransportClosedError
      ) {
        throw error;
      }
      const reason = timedOut
        ? `the request timed out after ${this.options.requestTimeoutMs ?? 120_000} ms`
        : describeError(error);
      throw modernRequestUncertain(method, reason, error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private modernHeaders(
    message: JsonRpcMessage,
    method: string,
  ): { headers: Record<string, string> } | { error: string } {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(this.baseHeaders)) headers[name.toLowerCase()] = value;
    for (const reserved of [
      'accept',
      'content-type',
      'mcp-session-id',
      'mcp-protocol-version',
      'mcp-method',
      'mcp-name',
      'x-curio-client',
    ]) {
      delete headers[reserved];
    }
    headers['content-type'] = 'application/json';
    headers.accept = 'application/json, text/event-stream';
    const version = modernProtocolVersionClaim(message);
    if (version !== null) {
      if (!isSafeHeaderValue(version)) {
        return { error: 'MCP-Protocol-Version header value contains invalid characters.' };
      }
      headers['mcp-protocol-version'] = version;
    }
    if (!isSafeHeaderValue(method)) {
      return { error: 'Mcp-Method header value contains invalid characters.' };
    }
    headers['mcp-method'] = method;
    const name = mcpNameValue(method, message.params);
    if (name !== undefined) headers['mcp-name'] = encodeMcpHeaderValue(name);
    const fixedName = this.options.clientName;
    let clientName: string | null = null;
    if (typeof fixedName === 'string' && isSafeHeaderValue(fixedName)) {
      clientName = fixedName;
    } else {
      const fromEnvelope = envelopeClientName(message);
      if (fromEnvelope !== null && isSafeHeaderValue(fromEnvelope)) clientName = fromEnvelope;
    }
    if (clientName !== null) headers['x-curio-client'] = clientName;
    return { headers };
  }

  private async handleModernResponse(
    response: Response,
    message: JsonRpcMessage,
    method: string,
    isRequest: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const requestId = isRequest ? message.id : undefined;
    const retryAfter = response.headers.get('retry-after') ?? undefined;
    if (response.status === 401) {
      throw new TransportHttpError(401, await readBodyText(response), retryAfter);
    }
    if (!response.ok) {
      const text = await readBodyText(response);
      if (
        isRequest &&
        (response.status === 400 ||
          response.status === 404 ||
          response.status === 429 ||
          response.status === 503)
      ) {
        const rpc = parseJsonRpcErrorResponse(text);
        if (rpc !== null) {
          await this.deliverModernErrorBody(rpc, requestId);
          return;
        }
      }
      throw new TransportHttpError(response.status, text, retryAfter);
    }
    if (response.status === 202 || response.status === 204) {
      await discardBody(response);
      if (isRequest) throw missingModernReply(method);
      return;
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) {
      const answered = await this.consumeModernSse(response, signal, requestId);
      if (isRequest && !answered) throw missingModernReply(method);
      return;
    }
    const text = await response.text().catch((error: unknown) => {
      if (signal.aborted) throw error;
      throw missingModernReply(method);
    });
    if (contentType.includes('application/json') && text.trim().length > 0) {
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw missingModernReply(method);
      }
      const answered = await this.deliverModernPayload(payload, requestId);
      if (isRequest && !answered) throw missingModernReply(method);
      return;
    }
    if (!contentType.includes('application/json') && text.trim().length > 0) {
      this.options.diagnostic?.(`Ignoring a non-JSON response from Curio (HTTP ${response.status}).`);
    }
    if (isRequest) throw missingModernReply(method);
  }

  private async deliverModernErrorBody(
    rpc: JsonRpcMessage,
    requestId: JsonRpcMessage['id'] | undefined,
  ): Promise<void> {
    if (requestId === undefined) {
      this.options.diagnostic?.('Curio answered a modern notification with a JSON-RPC error.');
      return;
    }
    // Modern error bodies (matching id, -32020/-32021/-32022/-32601/-32602) pass through
    // with their data intact; an older server's id-null error gains the request's own id so
    // an automatically negotiating host falls back to initialize immediately.
    await this.options.deliver({
      jsonrpc: '2.0',
      id: rpc.id === requestId ? rpc.id : requestId,
      error: rpc.error,
    });
  }

  private async deliverModernLocalError(
    id: JsonRpcMessage['id'],
    code: number,
    message: string,
  ): Promise<void> {
    await this.options.deliver({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private async consumeModernSse(
    response: Response,
    signal: AbortSignal,
    expectedId: JsonRpcMessage['id'] | undefined,
  ): Promise<boolean> {
    const reader = response.body?.getReader();
    if (!reader) return false;
    const decoder = new TextDecoder();
    const events: string[] = [];
    const parser = createSseParser(({ data }) => events.push(data));
    let answered = false;
    try {
      for (;;) {
        if (signal.aborted) throw abortReason(signal);
        const { done, value } = await reader.read();
        if (signal.aborted) throw abortReason(signal);
        parser.push(decoder.decode(value, { stream: !done }));
        if (done) parser.end();
        for (const event of events) {
          if (signal.aborted) throw abortReason(signal);
          if (!event.trim()) continue;
          let payload: unknown;
          try {
            payload = JSON.parse(event);
          } catch {
            this.options.diagnostic?.('Ignoring an unparseable event from a Curio event stream.');
            continue;
          }
          if (await this.deliverModernPayload(payload, expectedId)) answered = true;
          if (answered) return true;
        }
        events.length = 0;
        if (done) break;
      }
      return answered;
    } catch (error) {
      if (signal.aborted) throw error;
      throw new TransportUncertainError(
        `The Curio response stream ended unexpectedly: ${describeError(error)}. The request may already have been applied.`,
        { cause: error },
      );
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  private async deliverModernPayload(
    payload: unknown,
    expectedId: JsonRpcMessage['id'] | undefined,
  ): Promise<boolean> {
    if (Array.isArray(payload)) {
      let answered = false;
      for (const item of payload) {
        if (await this.deliverModernPayload(item, expectedId)) answered = true;
      }
      return answered;
    }
    if (!isJsonRpcMessageValue(payload)) return false;
    if (payload.method === undefined) {
      if (expectedId === undefined || expectedId === null) return false;
      if (payload.id !== expectedId) return false;
    }
    await this.options.deliver(payload);
    return payload.method === undefined;
  }

  /** Close the transport and end the server-side session (best effort). */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.streamRetryTimer !== null) {
      clearTimeout(this.streamRetryTimer);
      this.streamRetryTimer = null;
    }
    if (this.subscriptionRetryTimer !== null) {
      clearTimeout(this.subscriptionRetryTimer);
      this.subscriptionRetryTimer = null;
    }
    this.pendingResubscriptions.clear();
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.outstandingServer.clear();
    this.pendingClient.clear();
    const session = this.session;
    this.session = null;
    if (this.recovery) await this.recovery.catch(() => undefined);
    if (session === null) return;
    // Release the server-side session (subscriptions, elicitation waiters) right away
    // instead of leaving it for the 30-minute idle sweep.
    const headers: Record<string, string> = { ...this.headers, 'mcp-session-id': session };
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion;
    const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(2_000) : undefined;
    try {
      const response = await this.performFetch({ method: 'DELETE', headers, ...(signal ? { signal } : {}) });
      await discardBody(response);
    } catch {
      // Best effort: a server that is already gone needs no cleanup.
    }
  }

  private trackOutbound(message: JsonRpcMessage, internal: boolean): PendingClientRequest | null {
    if (message.method === undefined || message.id === undefined || message.id === null) return null;
    const key = JSON.stringify(message.id);
    const tracked: PendingClientRequest = {
      key,
      id: message.id,
      method: message.method,
      params: message.params,
      internal,
      settled: false,
    };
    this.pendingClient.set(key, tracked);
    return tracked;
  }

  private async transmitInternal(
    message: JsonRpcMessage,
    allowRecovery: boolean,
  ): Promise<PendingClientRequest | null> {
    const tracked = this.trackOutbound(message, true);
    try {
      await this.exchangeWithRecovery(message, {}, allowRecovery, true);
      if (tracked && !tracked.settled) throw missingReply();
      return tracked;
    } finally {
      if (tracked && !tracked.settled) this.pendingClient.delete(tracked.key);
    }
  }

  private async exchangeWithRecovery(
    message: JsonRpcMessage,
    options: TransportSendOptions,
    allowRecovery: boolean,
    internal: boolean,
    attempt = 0,
  ): Promise<void> {
    const usedSession = this.session;
    const sessionLost = await this.exchange(message, options, usedSession, internal);
    if (!sessionLost) return;
    if (!allowRecovery || attempt >= 1) {
      throw new TransportClosedError(
        'Curio lost this MCP session and it could not be re-established. Re-run the request.',
      );
    }
    // A delayed 404 from a previous generation must not tear down the replacement.
    if (this.recovery) await this.recovery;
    else if (usedSession === this.session) await this.recover();
    if (!this.session || !this.initialized) throw new TransportClosedError('MCP recovery failed; reconnect before retrying.');
    // Open the event stream before replaying the request: a mutation that triggers a
    // resource notification must reach the host, not a not-yet-open stream.
    if (this.streamRequested) await this.startStandaloneStream();
    await this.exchangeWithRecovery(message, options, allowRecovery, internal, attempt + 1);
  }

  /** Perform one POST. Returns true when a `404` proved the session is gone (safe to replay). */
  private async exchange(
    message: JsonRpcMessage,
    options: TransportSendOptions,
    usedSession: string | null,
    internal: boolean,
  ): Promise<boolean> {
    const isInitialize = message.method === 'initialize';
    const deadline = AbortSignal.timeout(this.options.requestTimeoutMs ?? 120_000);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    signal.throwIfAborted();
    const init = this.requestInit(message, signal);
    let response: Response;
    try {
      response = await this.performFetch(init);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new TransportUncertainError(
        `Curio did not answer ${message.method ?? 'the request'}: ${describeError(error)}. ` +
          'The request may already have been applied, so it was not retried automatically.',
        { cause: error },
      );
    }

    if (response.status === 404 && usedSession !== null && !isInitialize) {
      await discardBody(response);
      if (response.headers.get('x-curio-mcp-session') === 'not-found') return true;
      throw new TransportUncertainError('Unconfirmed HTTP 404. The request may already have been applied; it was not retried. Check the result before retrying.');
    }
    // Only an initialize response can assign a session. A late POST cannot roll it back.
    if (isInitialize && response.ok) this.session = response.headers.get('mcp-session-id');
    if (response.status === 401) {
      throw new TransportHttpError(401, await readBodyText(response));
    }
    if (response.status === 202 || response.status === 204) {
      await discardBody(response);
      return false;
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) {
      if (!response.ok) throw new TransportHttpError(response.status, await readBodyText(response));
      await this.consumeSse(response, signal, internal, message.id);
      return false;
    }

    const text = await response.text().catch(() => { throw missingReply(); });
    if (contentType.includes('application/json') && text.trim().length > 0) {
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        if (!response.ok) throw new TransportHttpError(response.status, text);
        throw missingReply();
      }
      await this.dispatchPayload(payload, internal, message.id);
      return false;
    }
    if (!response.ok) throw new TransportHttpError(response.status, text);
    if (text.trim().length > 0) {
      this.options.diagnostic?.(`Ignoring a non-JSON response from Curio (HTTP ${response.status}).`);
    }
    return false;
  }

  private requestInit(message: JsonRpcMessage, signal: AbortSignal | undefined): RequestInit {
    const isInitialize = message.method === 'initialize';
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.headers,
    };
    if (this.session !== null && !isInitialize) headers['mcp-session-id'] = this.session;
    if (this.protocolVersion !== null) headers['mcp-protocol-version'] = this.protocolVersion;
    return {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      ...(signal ? { signal } : {}),
    };
  }

  private async performFetch(init: RequestInit): Promise<Response> {
    if (this.options.authorizedFetch) return this.options.authorizedFetch(this.path, init);
    return this.fetchImpl(this.options.endpoint, init);
  }

  private async dispatchPayload(payload: unknown, internal: boolean, expectedId?: JsonRpcMessage['id']): Promise<void> {
    if (Array.isArray(payload)) {
      for (const item of payload) await this.dispatchPayload(item, internal, expectedId);
      return;
    }
    if (typeof payload === 'object' && payload !== null) {
      const message = payload as JsonRpcMessage;
      if (message.jsonrpc !== '2.0') return;
      if ('method' in message && typeof message.method !== 'string') return;
      if (message.method === undefined) {
        if (message.id !== expectedId || ('result' in message) === ('error' in message)) return;
        if ('error' in message) {
          const error = message.error;
          if (!error || typeof error !== 'object' || !('code' in error) || !Number.isInteger(error.code) ||
              !('message' in error) || typeof error.message !== 'string') return;
        }
      }
      await this.dispatch(message, internal);
    }
  }

  /** Route one server message: response bookkeeping, server requests, notifications, delivery. */
  private async dispatch(message: JsonRpcMessage, internal: boolean): Promise<void> {
    const hasMethod = typeof message.method === 'string';
    const id = message.id;

    if (hasMethod && id !== undefined && id !== null) {
      await this.acceptServerRequest(message);
      return;
    }
    if (hasMethod) {
      if (message.method === 'notifications/cancelled') {
        const cancelled = message.params?.requestId;
        if (typeof cancelled === 'number' || typeof cancelled === 'string') {
          this.outstandingServer.delete(JSON.stringify(cancelled));
        }
      }
      if (!internal) await this.options.deliver(message);
      return;
    }

    if (id === undefined || id === null) return;
    const pending = this.pendingClient.get(JSON.stringify(id));
    if (!pending || pending.id !== id || pending.internal !== internal) return;
    pending.settled = true;
    pending.response = message;
    this.pendingClient.delete(pending.key);
    if (message.error === undefined) this.noteSucceeded(pending);
    if (!internal) await this.options.deliver(message);
  }

  private noteSucceeded(pending: PendingClientRequest): void {
    if (pending.method === 'initialize') {
      this.initialized = true;
      this.authRejected = false;
      const version = (pending.response?.result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      if (typeof version === 'string') this.protocolVersion = version;
      return;
    }
    if (pending.method === 'resources/subscribe') {
      const uri = pending.params?.uri;
      if (typeof uri === 'string') {
        this.activeSubscriptions.add(uri);
        this.streamRequested = true;
        // Open synchronously before the response reaches the host, so a mutation the host
        // sends right after subscribing cannot outrun the stream it expects notifications on.
        void this.startStandaloneStream();
      }
      return;
    }
    if (pending.method === 'resources/unsubscribe') {
      const uri = pending.params?.uri;
      if (typeof uri === 'string') {
        this.activeSubscriptions.delete(uri);
        this.pendingResubscriptions.delete(uri);
        if (this.pendingResubscriptions.size === 0 && this.subscriptionRetryTimer !== null) {
          clearTimeout(this.subscriptionRetryTimer);
          this.subscriptionRetryTimer = null;
        }
      }
    }
  }

  private async acceptServerRequest(message: JsonRpcMessage): Promise<void> {
    const key = JSON.stringify(message.id);
    const limit = this.options.maxOutstandingServerRequests ?? MAX_OUTSTANDING_SERVER_REQUESTS;
    if (this.outstandingServer.size >= limit) {
      this.options.diagnostic?.(
        `Refusing server request "${key}": ${this.outstandingServer.size} are already waiting for the host (limit ${limit}).`,
      );
      await this.rejectServerRequest(
        message.id,
        `The connector is already forwarding ${limit} concurrent server requests to its host; this one was refused.`,
      );
      return;
    }
    this.outstandingServer.add(key);
    await this.options.deliver(message);
  }

  private async rejectServerRequest(id: JsonRpcMessage['id'], reason: string): Promise<void> {
    try {
      await this.exchange(
        { jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: reason } },
        {},
        this.session,
        true,
      );
    } catch {
      // Best effort: the host will time out the request either way.
    }
  }

  private async consumeSse(response: Response, signal: AbortSignal, internal: boolean, expectedId?: JsonRpcMessage['id']): Promise<void> {
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    const events: string[] = [];
    const parser = createSseParser(({ data }) => events.push(data));
    try {
      for (;;) {
        const { done, value } = await reader.read();
        parser.push(decoder.decode(value, { stream: !done }));
        if (done) parser.end();
        for (const event of events) {
          if (!event.trim()) continue;
          let payload: unknown;
          try { payload = JSON.parse(event); } catch {
            this.options.diagnostic?.('Ignoring an unparseable event from a Curio event stream.');
            continue;
          }
          await this.dispatchPayload(payload, internal, expectedId);
          if (expectedId != null && !this.pendingClient.has(JSON.stringify(expectedId))) return;
        }
        events.length = 0;
        if (done) break;
      }
    } catch (error) {
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw error;
      throw new TransportUncertainError(
        `The Curio response stream ended unexpectedly: ${describeError(error)}. The request may already have been applied.`,
        { cause: error },
      );
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  private async startStandaloneStream(): Promise<void> {
    if (this.closed || !this.streamRequested || this.session === null) return;
    if (this.streamOpening !== null) return this.streamOpening;
    if (this.streamAbort !== null) return;
    if (this.recovery !== null) return;
    const opening = this.openStandalone(0).finally(() => {
      if (this.streamOpening === opening) this.streamOpening = null;
    });
    this.streamOpening = opening;
    return opening;
  }

  private async openStandalone(attempt: number): Promise<void> {
    if (this.closed || !this.streamRequested || this.recovery !== null || this.streamAbort) return;
    if (this.session === null) {
      // A previous recovery failed transiently (for example the replacement replica was
      // still draining) and cleared the session. Retry the handshake through the same
      // single-flight recovery path; no host request is replayed here.
      if (this.initializeParams === null) return;
      try {
        await this.recover();
      } catch (error) {
        if (this.closed) return;
        if (isDefinitiveAuthFailure(error)) {
          this.options.diagnostic?.(
            'Curio rejected the credentials while reconnecting; the event stream will not be retried.',
          );
          return;
        }
        this.options.diagnostic?.(
          'Curio could not re-establish the MCP session; retrying the event stream with backoff.',
        );
        this.scheduleStreamRetry(attempt);
        return;
      }
      if (this.closed || this.recovery !== null || this.session === null) return;
    }
    const session = this.session;
    if (session === null) return;
    const controller = new AbortController();
    this.streamAbort = controller;
    const headers: Record<string, string> = {
      accept: 'text/event-stream',
      ...this.headers,
      'mcp-session-id': session,
    };
    if (this.protocolVersion !== null) headers['mcp-protocol-version'] = this.protocolVersion;

    let response: Response;
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs ?? 120_000);
    timer.unref();
    try {
      response = await this.performFetch({ method: 'GET', headers, signal: controller.signal });
    } catch {
      if (this.streamAbort === controller) this.streamAbort = null;
      if (this.closed || this.session !== session) return;
      this.options.diagnostic?.(
        'Could not open the Curio event stream; server requests (elicitations, resource updates) will not arrive until it reconnects.',
      );
      this.scheduleStreamRetry(attempt);
      return;
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 404 && response.headers.get('x-curio-mcp-session') === 'not-found') {
      await discardBody(response);
      if (this.streamAbort === controller) this.streamAbort = null;
      if (this.closed || controller.signal.aborted) return;
      if (this.session === session) {
        try {
          await this.recover();
        } catch (error) {
          if (this.closed) return;
          if (isDefinitiveAuthFailure(error)) {
            this.options.diagnostic?.(
              'Curio rejected the credentials while reconnecting; the event stream will not be retried.',
            );
            return;
          }
          this.options.diagnostic?.(`Curio session recovery failed: ${describeError(error)}`);
        }
      }
      // Recovery replaces `session`, so schedule the stream with whatever id now exists;
      // if it failed transiently the next attempt retries the handshake (session is null).
      this.scheduleStreamRetry(attempt);
      return;
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok || !contentType.includes('text/event-stream')) {
      await discardBody(response);
      if (this.streamAbort === controller) this.streamAbort = null;
      if (response.status === 401 || response.status === 403) {
        // A rejected credential cannot be fixed by retrying the GET; stop the background loop.
        this.authRejected = true;
        this.options.diagnostic?.(
          `Curio rejected the credentials for the event stream (HTTP ${response.status}); it will not be retried.`,
        );
        return;
      }
      if (response.status !== 409) {
        this.options.diagnostic?.(`Curio refused the event stream (HTTP ${response.status}).`);
        this.scheduleStreamRetry(attempt);
      }
      return;
    }

    void this.pumpStandalone(response, controller).catch(() => undefined);
  }

  private async pumpStandalone(response: Response, controller: AbortController): Promise<void> {
    try {
      await this.consumeSse(response, controller.signal, false);
    } catch {
      if (!controller.signal.aborted) {
        this.options.diagnostic?.('The Curio event stream was interrupted; reconnecting.');
      }
    } finally {
      if (this.streamAbort === controller) this.streamAbort = null;
      if (!this.closed && !controller.signal.aborted) this.scheduleStreamRetry(0);
    }
  }

  private scheduleStreamRetry(attempt: number): void {
    if (this.closed || this.authRejected || this.streamRetryTimer !== null) return;
    const max = this.options.maxStandaloneRetries;
    if (max !== undefined && attempt >= max) {
      this.options.diagnostic?.(
        `Giving up on the Curio event stream after ${max} attempts; tool calls still work, but server requests may be missed.`,
      );
      return;
    }
    const base = this.options.standaloneRetryDelayMs ?? DEFAULT_STANDALONE_RETRY_MS;
    const cap = this.options.standaloneRetryMaxDelayMs ?? DEFAULT_STANDALONE_RETRY_MAX_MS;
    // Single timer, capped exponential backoff: a long replica replacement is retried
    // indefinitely without ever having two reconnect attempts in flight.
    const delay = Math.min(base * 2 ** Math.min(attempt, 16), cap);
    const timer = setTimeout(() => {
      if (this.streamRetryTimer === timer) this.streamRetryTimer = null;
      if (this.closed) return;
      const opening = this.openStandalone(attempt + 1).finally(() => {
        if (this.streamOpening === opening) this.streamOpening = null;
      });
      this.streamOpening = opening;
    }, delay);
    timer.unref?.();
    this.streamRetryTimer = timer;
  }

  private scheduleSubscriptionReplay(attempt: number): void {
    if (
      this.closed ||
      this.authRejected ||
      this.subscriptionRetryTimer !== null ||
      this.pendingResubscriptions.size === 0
    ) {
      return;
    }
    const base = this.options.subscriptionRetryDelayMs ?? DEFAULT_SUBSCRIPTION_RETRY_MS;
    const cap = this.options.subscriptionRetryMaxDelayMs ?? DEFAULT_SUBSCRIPTION_RETRY_MAX_MS;
    const delay = Math.min(base * 2 ** Math.min(attempt, 16), cap);
    const timer = setTimeout(() => {
      if (this.subscriptionRetryTimer === timer) this.subscriptionRetryTimer = null;
      if (this.closed) return;
      void this.replayPendingSubscriptions(attempt + 1);
    }, delay);
    timer.unref?.();
    this.subscriptionRetryTimer = timer;
  }

  /**
   * Retry still-desired subscription URIs that were refused for capacity during recovery.
   * Runs on the current session with a single capped timer; a veto (unsubscribe, definitive
   * revocation, close) removes the URI instead of resurrecting it.
   */
  private async replayPendingSubscriptions(attempt: number): Promise<void> {
    if (this.closed || this.authRejected || this.pendingResubscriptions.size === 0) return;
    if (this.recovery !== null || this.session === null) {
      // The event stream/background recovery owns the session right now; try again later.
      this.scheduleSubscriptionReplay(attempt);
      return;
    }
    for (const uri of [...this.pendingResubscriptions]) {
      if (this.closed) return;
      if (!this.activeSubscriptions.has(uri)) {
        this.pendingResubscriptions.delete(uri);
        continue;
      }
      this.recoveryCounter += 1;
      try {
        const tracked = await this.transmitInternal(
          {
            jsonrpc: '2.0',
            id: `${INTERNAL_ID_PREFIX}resubscribe-${this.recoveryCounter}`,
            method: 'resources/subscribe',
            params: { uri },
          },
          false,
        );
        if (tracked?.settled === true) {
          const error = tracked.response?.error;
          if (error === undefined || error === null) {
            this.pendingResubscriptions.delete(uri);
          } else if (!isRetryableSubscriptionError(error)) {
            // Definitive revocation: drop the URI for good.
            this.pendingResubscriptions.delete(uri);
            this.activeSubscriptions.delete(uri);
          }
        }
      } catch (error) {
        if (isDefinitiveAuthFailure(error)) {
          this.authRejected = true;
          return;
        }
        if (error instanceof TransportClosedError) return;
        // Uncertain: keep it for the next bounded attempt.
      }
    }
    if (this.pendingResubscriptions.size > 0) this.scheduleSubscriptionReplay(attempt);
  }

  private recover(): Promise<void> {
    if (this.recovery !== null) return this.recovery;
    const run = this.performRecovery()
      .catch((error: unknown) => {
        if (isDefinitiveAuthFailure(error)) this.authRejected = true;
        throw error;
      })
      .finally(() => {
        if (this.recovery === run) this.recovery = null;
      });
    this.recovery = run;
    return run;
  }

  private async performRecovery(): Promise<void> {
    if (this.closed) throw new TransportClosedError('The Curio MCP transport is closed.');
    const params = this.initializeParams;
    if (params === null) throw new TransportClosedError('Cannot recover an MCP session before initialize.');

    this.options.diagnostic?.('Curio dropped this MCP session; re-initializing and resubscribing (in-flight calls are not replayed).');
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.outstandingServer.clear();
    this.session = null;
    this.initialized = false;

    this.recoveryCounter += 1;
    const initialized = await this.transmitInternal(
      {
        jsonrpc: '2.0',
        id: `${INTERNAL_ID_PREFIX}recover-${this.recoveryCounter}`,
        method: 'initialize',
        params,
      },
      false,
    );
    if (!this.session || !this.initialized || initialized?.response?.error) {
      throw new TransportClosedError('Curio did not establish a replacement session.');
    }
    await this.transmitInternal({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);

    // Replay only subscriptions that were authorized before the session was lost. A
    // definitive server error (revoked grant, tightened scope, unsupported URI) drops the
    // URI for good; a transport failure is *not* proof of revocation, so the URI stays in
    // the set and one bounded retry is made (resources/subscribe is idempotent server-side).
    for (const uri of [...this.activeSubscriptions]) {
      let accepted = false;
      let answered = false;
      for (let attempt = 0; attempt < 2 && !answered; attempt += 1) {
        this.recoveryCounter += 1;
        try {
          const tracked = await this.transmitInternal(
            {
              jsonrpc: '2.0',
              id: `${INTERNAL_ID_PREFIX}resubscribe-${this.recoveryCounter}`,
              method: 'resources/subscribe',
              params: { uri },
            },
            false,
          );
          if (tracked?.settled === true) {
            const error = tracked.response?.error;
            if (error === undefined || error === null) {
              answered = true;
              accepted = true;
            } else if (isRetryableSubscriptionError(error)) {
              // Momentary overload is not a revocation: retry once, then keep the URI so a
              // later recovery can still restore this authorized subscription.
              this.options.diagnostic?.(
                `The replacement replica is at subscription capacity for ${uri}; retrying without dropping it.`,
              );
            } else {
              answered = true;
              accepted = false;
            }
          }
        } catch (error) {
          // The replacement session itself disappeared: keep the subscription so a later
          // recovery can replay it instead of silently losing an authorized stream.
          if (error instanceof TransportClosedError) throw error;
          this.options.diagnostic?.(
            `Could not confirm the replay of ${uri}; retrying once before keeping it for the next recovery.`,
          );
        }
      }
      if (answered && !accepted) {
        this.activeSubscriptions.delete(uri);
        this.pendingResubscriptions.delete(uri);
      } else if (!answered) {
        // Still authorized but momentarily at capacity: retry on this same session instead
        // of waiting for another replica loss to replay it.
        this.pendingResubscriptions.add(uri);
      } else {
        this.pendingResubscriptions.delete(uri);
      }
    }
    if (this.pendingResubscriptions.size > 0) this.scheduleSubscriptionReplay(0);
  }
}

/**
 * Capacity refusal from the Curio subscription admission (kept in sync with
 * `apps/server/src/routes/mcp/resources.ts`). It is a retryable condition, never proof that
 * the caller lost access, so a recovery must not drop the subscription URI.
 *
 * The server also uses `-32002` for the specification's "resource not found" answer (a
 * revoked grant, a tightened scope, a deleted artifact). Only the capacity refusal carries
 * `data.retryable: true`, so the flag — never the code alone — decides whether a URI stays
 * desired; otherwise a denial would be replayed forever.
 */
const SUBSCRIPTION_RETRYABLE_ERROR_CODE = -32002;

function isRetryableSubscriptionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; data?: unknown };
  if (candidate.code !== SUBSCRIPTION_RETRYABLE_ERROR_CODE) return false;
  // The capacity refusal always marks itself; the not-found answer never does.
  return Boolean(
    candidate.data &&
      typeof candidate.data === 'object' &&
      (candidate.data as { retryable?: unknown }).retryable === true,
  );
}

/** Missing/expired credentials cannot be fixed by retrying the handshake. */
function isDefinitiveAuthFailure(error: unknown): boolean {
  return error instanceof TransportHttpError && (error.status === 401 || error.status === 403);
}

function missingReply(): TransportUncertainError {
  return new TransportUncertainError('Missing terminal JSON-RPC response. The request may already have been applied; it was not retried.');
}

function missingModernReply(method: string): TransportUncertainError {
  return new TransportUncertainError(
    `Curio returned no terminal JSON-RPC response for ${method}. The request may already have been applied; it was not retried.`,
  );
}

function modernRequestUncertain(method: string, reason: string, cause: unknown): TransportUncertainError {
  return new TransportUncertainError(
    `Curio did not answer ${method}: ${reason}. The request may already have been applied, so it was not retried automatically.`,
    cause !== undefined ? { cause } : undefined,
  );
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function isJsonRpcMessageValue(value: unknown): value is JsonRpcMessage {
  if (!isRecord(value) || value.jsonrpc !== '2.0') return false;
  const method = value.method;
  if (method !== undefined && typeof method !== 'string') return false;
  const id = value.id;
  if (id !== undefined && id !== null && typeof id !== 'number' && typeof id !== 'string') return false;
  if (method === undefined) {
    const hasResult = Object.hasOwn(value, 'result');
    const hasError = Object.hasOwn(value, 'error');
    if (hasResult === hasError) return false;
    if (hasError) {
      const error = value.error;
      if (
        !isRecord(error) ||
        typeof error.code !== 'number' ||
        !Number.isInteger(error.code) ||
        typeof error.message !== 'string'
      ) {
        return false;
      }
    }
  }
  return true;
}

/** Parse a JSON-RPC error response body (validated) preserving its error object and data. */
function parseJsonRpcErrorResponse(text: string): JsonRpcMessage | null {
  if (text.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.jsonrpc !== '2.0') return null;
  const id = parsed.id;
  if (id !== undefined && id !== null && typeof id !== 'number' && typeof id !== 'string') return null;
  const error = parsed.error;
  if (
    !isRecord(error) ||
    typeof error.code !== 'number' ||
    !Number.isInteger(error.code) ||
    typeof error.message !== 'string'
  ) {
    return null;
  }
  return { jsonrpc: '2.0', id: id ?? null, error };
}
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readBodyText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Already consumed or locked.
  }
}

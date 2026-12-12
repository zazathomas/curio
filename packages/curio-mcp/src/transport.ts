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
 *  - session recovery: a `404` proves the request was not handled, so the connector
 *    re-initializes and replays only authorized resource subscriptions. A request whose
 *    connection dropped mid-flight is *never* replayed because it may already have mutated.
 *
 * Node 18+ only: WHATWG `fetch`, `AbortController` and `TextDecoder` are the whole runtime
 * surface. That is why this module does not use the SDK client transport (see
 * `docs/mcp-transport.md` for the recorded evaluation).
 */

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
const DEFAULT_MAX_STANDALONE_RETRIES = 3;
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

/** Curio answered with a non-JSON-RPC HTTP error (401, 404, 5xx, proxy error page). */
export class TransportHttpError extends Error {
  override name = 'TransportHttpError';
  readonly status: number;
  readonly bodyText: string;

  constructor(status: number, bodyText: string, message?: string) {
    super(message ?? `Curio returned HTTP ${status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ''}`);
    this.status = status;
    this.bodyText = bodyText;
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
  };

  const handleLine = (line: string): void => {
    if (line === '') {
      flushEvent();
      return;
    }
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
 * `maxQueuedLines`/`maxQueuedBytes` and `saturated` turns true so the producer (stdin
 * readline) can pause until `onDrain` fires. `flush()` resolves once everything is written.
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

  /** Write one JSON-RPC message as a single line. */
  write(message: unknown): void {
    if (this.closed) return;
    let line: string;
    try {
      line = `${JSON.stringify(message)}\n`;
    } catch {
      this.options.onError?.(new Error('Could not serialize an outbound JSON-RPC message.'));
      return;
    }
    if (this.waitingForDrain) {
      this.queue.push(line);
      this.queuedBytes += line.length;
      return;
    }
    if (!this.writeNow(line)) {
      this.waitingForDrain = true;
      this.armDrain();
    }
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
      this.queuedBytes -= line.length;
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
  deliver: (message: JsonRpcMessage) => void;
  /** Tolerated failures (never credentials). */
  diagnostic?: (message: string) => void;
  /** Called once when Curio assigns a new MCP session id. */
  onSession?: (sessionId: string) => void;
  /** Path handed to `authorizedFetch`; defaults to `/mcp`. */
  path?: string;
  maxOutstandingServerRequests?: number;
  standaloneRetryDelayMs?: number;
  maxStandaloneRetries?: number;
}

interface PendingClientRequest {
  key: string;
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
    if (message.method === 'initialize') {
      this.initializeParams = message.params ?? {};
    } else if (message.method !== undefined && this.initializeParams === null) {
      throw new TransportClosedError('MCP initialize must be sent before any other message.');
    } else if (message.method === undefined && message.id !== undefined && message.id !== null) {
      // A reply from the host to a server→client request: no longer outstanding.
      this.outstandingServer.delete(String(message.id));
    }

    const tracked = this.trackOutbound(message, false);
    try {
      await this.exchangeWithRecovery(message, options, true, false);
    } finally {
      if (tracked && !tracked.settled) this.pendingClient.delete(tracked.key);
    }
    if (this.streamRequested) await this.startStandaloneStream();
  }

  /** Close the transport and end the server-side session (best effort). */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.streamRetryTimer !== null) {
      clearTimeout(this.streamRetryTimer);
      this.streamRetryTimer = null;
    }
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
    const key = String(message.id);
    const tracked: PendingClientRequest = {
      key,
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
    await this.recover();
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
    const init = this.requestInit(message, options.signal);
    let response: Response;
    try {
      response = await this.performFetch(init);
    } catch (error) {
      if (options.signal?.aborted || isAbortError(error)) throw error;
      throw new TransportUncertainError(
        `Curio did not answer ${message.method ?? 'the request'}: ${describeError(error)}. ` +
          'The request may already have been applied, so it was not retried automatically.',
        { cause: error },
      );
    }

    const responseSession = response.headers.get('mcp-session-id');
    if (responseSession && responseSession !== this.session) {
      this.session = responseSession;
      this.options.onSession?.(responseSession);
    }

    if (response.status === 404 && usedSession !== null && !isInitialize) {
      // The Streamable HTTP spec reserves 404 on a valid-looking session id for "session
      // gone": the server rejected the message before handling it, so replaying is safe.
      await discardBody(response);
      return true;
    }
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
      await this.consumeSse(response, options.signal, internal);
      return false;
    }

    const text = await response.text();
    if (contentType.includes('application/json') && text.trim().length > 0) {
      try {
        this.dispatchPayload(JSON.parse(text), internal);
      } catch {
        if (!response.ok) throw new TransportHttpError(response.status, text);
        this.options.diagnostic?.(`Ignoring an unparseable JSON response from Curio (HTTP ${response.status}).`);
      }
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

  private dispatchPayload(payload: unknown, internal: boolean): void {
    if (Array.isArray(payload)) {
      for (const item of payload) this.dispatchPayload(item, internal);
      return;
    }
    if (typeof payload === 'object' && payload !== null) {
      this.dispatch(payload as JsonRpcMessage, internal);
    }
  }

  /** Route one server message: response bookkeeping, server requests, notifications, delivery. */
  private dispatch(message: JsonRpcMessage, internal: boolean): void {
    const hasMethod = typeof message.method === 'string';
    const id = message.id;

    if (hasMethod && id !== undefined && id !== null) {
      this.acceptServerRequest(message);
      return;
    }
    if (hasMethod) {
      if (message.method === 'notifications/cancelled') {
        const cancelled = message.params?.requestId;
        if (typeof cancelled === 'number' || typeof cancelled === 'string') {
          this.outstandingServer.delete(String(cancelled));
        }
      }
      if (!internal) this.options.deliver(message);
      return;
    }

    if (id !== undefined && id !== null) {
      const pending = this.pendingClient.get(String(id));
      if (pending) {
        pending.settled = true;
        pending.response = message;
        this.pendingClient.delete(pending.key);
        if (message.error === undefined || message.error === null) this.noteSucceeded(pending);
      }
    }
    if (!internal) this.options.deliver(message);
  }

  private noteSucceeded(pending: PendingClientRequest): void {
    if (pending.method === 'initialize') {
      this.initialized = true;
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
      if (typeof uri === 'string') this.activeSubscriptions.delete(uri);
    }
  }

  private acceptServerRequest(message: JsonRpcMessage): void {
    const key = String(message.id);
    const limit = this.options.maxOutstandingServerRequests ?? MAX_OUTSTANDING_SERVER_REQUESTS;
    if (this.outstandingServer.size >= limit) {
      this.options.diagnostic?.(
        `Refusing server request "${key}": ${this.outstandingServer.size} are already waiting for the host (limit ${limit}).`,
      );
      void this.rejectServerRequest(
        message.id,
        `The connector is already forwarding ${limit} concurrent server requests to its host; this one was refused.`,
      );
      return;
    }
    this.outstandingServer.add(key);
    this.options.deliver(message);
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

  private async consumeSse(response: Response, signal: AbortSignal | undefined, internal: boolean): Promise<void> {
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    const parser = createSseParser((event) => {
      const data = event.data.trim();
      if (data.length === 0) return; // priming/keep-alive event
      try {
        this.dispatchPayload(JSON.parse(data), internal);
      } catch {
        this.options.diagnostic?.('Ignoring an unparseable event from a Curio event stream.');
      }
    });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) parser.push(decoder.decode(value, { stream: true }));
      }
      parser.end();
    } catch (error) {
      if (signal?.aborted) throw error;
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
    if (this.streamAbort !== null) return;
    if (this.streamOpening !== null) return this.streamOpening;
    if (this.recovery !== null) return;
    const opening = this.openStandalone(0).finally(() => {
      if (this.streamOpening === opening) this.streamOpening = null;
    });
    this.streamOpening = opening;
    return opening;
  }

  private async openStandalone(attempt: number): Promise<void> {
    if (this.closed || !this.streamRequested || this.session === null || this.recovery !== null) return;
    const session = this.session;
    const controller = new AbortController();
    this.streamAbort = controller;
    const headers: Record<string, string> = {
      accept: 'text/event-stream',
      ...this.headers,
      'mcp-session-id': session,
    };
    if (this.protocolVersion !== null) headers['mcp-protocol-version'] = this.protocolVersion;

    let response: Response;
    try {
      response = await this.performFetch({ method: 'GET', headers, signal: controller.signal });
    } catch {
      if (this.streamAbort === controller) this.streamAbort = null;
      if (this.closed || controller.signal.aborted) return;
      this.options.diagnostic?.(
        'Could not open the Curio event stream; server requests (elicitations, resource updates) will not arrive until it reconnects.',
      );
      this.scheduleStreamRetry(attempt);
      return;
    }

    if (response.status === 404) {
      await discardBody(response);
      if (this.streamAbort === controller) this.streamAbort = null;
      if (!this.closed) {
        await this.recover().catch((error: unknown) => {
          this.options.diagnostic?.(`Curio session recovery failed: ${describeError(error)}`);
        });
      }
      return;
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok || !contentType.includes('text/event-stream')) {
      await discardBody(response);
      if (this.streamAbort === controller) this.streamAbort = null;
      if (response.status !== 409) {
        this.options.diagnostic?.(`Curio refused the event stream (HTTP ${response.status}).`);
        this.scheduleStreamRetry(attempt);
      }
      return;
    }

    void this.pumpStandalone(response, controller).catch(() => undefined);
  }

  private async pumpStandalone(response: Response, controller: AbortController): Promise<void> {
    const reader = response.body?.getReader();
    if (!reader) {
      if (this.streamAbort === controller) this.streamAbort = null;
      return;
    }
    const decoder = new TextDecoder();
    const parser = createSseParser((event) => {
      const data = event.data.trim();
      if (data.length === 0) return;
      try {
        this.dispatchPayload(JSON.parse(data), false);
      } catch {
        this.options.diagnostic?.('Ignoring an unparseable event from the Curio event stream.');
      }
    });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) parser.push(decoder.decode(value, { stream: true }));
      }
      parser.end();
    } catch {
      if (!controller.signal.aborted) {
        this.options.diagnostic?.('The Curio event stream was interrupted; reconnecting.');
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      if (this.streamAbort === controller) this.streamAbort = null;
      if (!this.closed && !controller.signal.aborted) this.scheduleStreamRetry(0);
    }
  }

  private scheduleStreamRetry(attempt: number): void {
    if (this.closed || this.streamRetryTimer !== null) return;
    const max = this.options.maxStandaloneRetries ?? DEFAULT_MAX_STANDALONE_RETRIES;
    if (attempt >= max) {
      this.options.diagnostic?.(
        `Giving up on the Curio event stream after ${max} attempts; tool calls still work, but server requests may be missed.`,
      );
      return;
    }
    const delay = (this.options.standaloneRetryDelayMs ?? DEFAULT_STANDALONE_RETRY_MS) * (attempt + 1);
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

  private recover(): Promise<void> {
    if (this.recovery !== null) return this.recovery;
    let run: Promise<void>;
    run = this.performRecovery().finally(() => {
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
    await this.transmitInternal(
      {
        jsonrpc: '2.0',
        id: `${INTERNAL_ID_PREFIX}recover-${this.recoveryCounter}`,
        method: 'initialize',
        params,
      },
      false,
    );
    await this.transmitInternal({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);

    // Replay only subscriptions that were authorized before the session was lost; anything
    // the server refuses now (revoked grant, tightened scope) is dropped silently.
    for (const uri of [...this.activeSubscriptions]) {
      this.recoveryCounter += 1;
      let accepted = false;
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
        accepted = tracked?.settled === true && (tracked.response?.error === undefined || tracked.response?.error === null);
      } catch {
        accepted = false;
      }
      if (!accepted) this.activeSubscriptions.delete(uri);
    }
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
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

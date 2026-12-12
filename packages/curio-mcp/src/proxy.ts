/**
 * Streamable HTTP bridge for the stdio connector.
 *
 * Reads newline-delimited JSON-RPC from stdin, forwards each message to `${CURIO_URL}/mcp`
 * with Bearer auth (or the OAuth-authorized fetch hook), and writes everything Curio sends
 * back to stdout. Doing a message-level proxy (instead of re-implementing the tool surface)
 * keeps `clientInfo`, capabilities, elicitation, and future protocol features intact.
 *
 * Transport mechanics (incremental SSE, bounded queues, stdout backpressure, cancellation,
 * session recovery) live in `transport.ts`; this module owns the stdio lifecycle, credential
 * guidance, and client attribution.
 */

import { createInterface } from 'node:readline';
import {
  JsonLineWriter,
  StreamableHttpTransport,
  TransportClosedError,
  TransportHttpError,
  TransportUncertainError,
  type JsonRpcMessage,
} from './transport.js';

export interface ProxyOptions {
  url: string;
  /** Static bearer token (`CURIO_TOKEN` compatibility). Ignored when `authorizedFetch` is set. */
  token?: string | undefined;
  /**
   * Authorized fetch hook supplied by the CLI: performs OAuth refresh (serialized across calls
   * and processes), rejects cross-origin redirects, and returns the HTTP response for `path`.
   * When set it owns the `Authorization` header; static tokens continue to work without it.
   */
  authorizedFetch?: ((path: string, init: RequestInit) => Promise<Response>) | undefined;
  /** Auth mode used only to word login guidance in errors (`oauth` vs `static`). */
  authMode?: 'static' | 'oauth' | undefined;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
  /** Extra headers (e.g. X-Curio-Client override). */
  headers?: Record<string, string>;
  /**
   * Fixed `X-Curio-Client` identity. Always-on daemons set this (via `CURIO_CLIENT_NAME`) to the
   * agent's `@handle` so comments the child agent posts through MCP carry `agent_name = handle`
   * instead of the generic MCP `clientInfo.name` (e.g. `pi`), which keeps thread routing exact.
   */
  clientName?: string | undefined;
  /** Called whenever Curio assigns an MCP session id (diagnostics, reconnect tests). */
  onSession?: ((sessionId: string) => void) | undefined;
  /** Buffered stdout lines before stdin pauses (backpressure bound). */
  maxQueuedLines?: number | undefined;
  /** Concurrent server→client requests forwarded before new ones are refused. */
  maxOutstandingServerRequests?: number | undefined;
}

const CLIENT_NAME_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

/** Validate a `CURIO_CLIENT_NAME` override; anything outside the handle alphabet is ignored. */
export function resolveClientNameOverride(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return CLIENT_NAME_PATTERN.test(trimmed) ? trimmed : null;
}

export interface ProxyHandle {
  /** Resolves when stdin closes and all in-flight requests settle. */
  done: Promise<void>;
  sessionId: () => string | null;
}

const MCP_ENDPOINT = '/mcp';
/** Cancellations are remembered briefly so a late response is never surfaced to the host. */
const CANCELLATION_TTL_MS = 60_000;
const MAX_TRACKED_CANCELLATIONS = 1_024;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export function runProxy(options: ProxyOptions): ProxyHandle {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const doFetch = options.fetchImpl ?? fetch;

  const authMode = options.authMode ?? (options.authorizedFetch ? 'oauth' : 'static');
  const token = options.token?.trim();
  if (!options.authorizedFetch && !token) {
    throw new Error('runProxy requires either a static token or an authorizedFetch hook.');
  }

  const baseUrl = options.url.replace(/\/+$/, '');
  const endpoint = `${baseUrl}${MCP_ENDPOINT}`;
  const unauthorizedMessage = (): string =>
    authMode === 'oauth'
      ? `Curio rejected the saved OAuth credentials (401). Run \`curio-mcp login --url ${baseUrl}\` to sign in again.`
      : 'Curio rejected the token (401). Check CURIO_TOKEN and that it has not been revoked.';

  const writeStderr = (text: string): void => {
    try {
      stderr.write(`[curio-mcp] ${text}\n`);
    } catch {
      // stderr gone: nothing useful left to report to.
    }
  };

  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  const writer = new JsonLineWriter(stdout, {
    ...(options.maxQueuedLines !== undefined ? { maxQueuedLines: options.maxQueuedLines } : {}),
    // Stop reading stdin while stdout is backed up instead of buffering without bound.
    onDrain: () => rl.resume(),
    onError: (error) => writeStderr(error.message),
  });
  const write = (payload: unknown): void => {
    writer.write(payload);
    if (writer.saturated) rl.pause();
  };

  /** Requests the host cancelled: their (possibly late) responses must not be written back. */
  const cancelled = new Map<string, number>();
  const controllers = new Map<string, AbortController>();

  const rememberCancellation = (key: string): void => {
    const now = Date.now();
    cancelled.set(key, now);
    for (const [tracked, at] of cancelled) {
      if (now - at > CANCELLATION_TTL_MS || cancelled.size > MAX_TRACKED_CANCELLATIONS) cancelled.delete(tracked);
    }
  };
  const consumeCancellation = (key: string): boolean => cancelled.delete(key);

  const fixedClientName = resolveClientNameOverride(options.clientName);
  let clientName: string | null = fixedClientName;

  const transport = new StreamableHttpTransport({
    endpoint,
    headers: {
      ...(options.authorizedFetch || !token ? {} : { authorization: `Bearer ${token}` }),
      ...(options.headers ?? {}),
    },
    ...(options.authorizedFetch ? { authorizedFetch: options.authorizedFetch } : {}),
    fetchImpl: doFetch,
    deliver: (message: JsonRpcMessage) => {
      const id = message.id;
      if (
        message.method === undefined &&
        (typeof id === 'number' || typeof id === 'string') &&
        consumeCancellation(String(id))
      ) {
        return;
      }
      write(message);
    },
    diagnostic: writeStderr,
    ...(options.onSession
      ? {
          onSession: (sessionId: string) => {
            options.onSession?.(sessionId);
          },
        }
      : {}),
    ...(options.maxOutstandingServerRequests !== undefined
      ? { maxOutstandingServerRequests: options.maxOutstandingServerRequests }
      : {}),
  });

  const handleFailure = (message: JsonRpcMessage, error: unknown): void => {
    const id = message.id;
    if (id === undefined || id === null) {
      if (!isAbortError(error)) {
        writeStderr(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    // A cancelled call gets no reply: the host already told us it does not want the result.
    if (isAbortError(error) || consumeCancellation(String(id))) return;

    let text: string;
    if (error instanceof TransportHttpError) {
      text =
        error.status === 401
          ? unauthorizedMessage()
          : error.status === 404
            ? `Curio returned 404 for ${endpoint}. Check CURIO_URL points at your Curio server.`
            : error.message;
    } else if (error instanceof TransportUncertainError || error instanceof TransportClosedError) {
      text = error.message;
    } else {
      const raw = error instanceof Error ? error.message : String(error);
      // Refresh/revocation failures already carry `curio-mcp login` guidance; don't bury it
      // in a generic connectivity message. Never interpolate credential material here.
      const loginGuidance = /curio-mcp login|not signed in|session expired/i.test(raw);
      text = loginGuidance
        ? raw
        : `Could not reach Curio at ${endpoint}: ${raw}. Verify CURIO_URL, credentials, and network access.`;
    }
    write({ jsonrpc: '2.0', id, error: { code: -32603, message: text } });
  };

  const forward = async (message: JsonRpcMessage): Promise<void> => {
    const key = message.method !== undefined && message.id !== undefined && message.id !== null ? String(message.id) : null;
    const controller = key !== null ? new AbortController() : null;
    if (key !== null && controller !== null) controllers.set(key, controller);
    try {
      await transport.send(message, controller ? { signal: controller.signal } : {});
    } catch (error) {
      handleFailure(message, error);
    } finally {
      if (key !== null) controllers.delete(key);
    }
  };

  const execute = async (message: JsonRpcMessage): Promise<void> => {
    // Never forward a request while the event stream it depends on is still connecting.
    await transport.whenStreamReady();
    await forward(message);
    // A host that advertises elicitation needs the standalone SSE stream open before it makes
    // its first policy-gated call, otherwise `elicitation/create` has nowhere to go.
    if (message.method === 'initialize' && transport.sessionId() !== null) {
      const capabilities = (message.params as { capabilities?: { elicitation?: unknown } } | undefined)?.capabilities;
      if (capabilities?.elicitation) await transport.requestStandaloneStream();
    }
  };

  let handshakeChain: Promise<void> = Promise.resolve();
  const inFlight = new Set<Promise<void>>();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      writeStderr(`Ignoring non-JSON input line: ${trimmed.slice(0, 120)}`);
      return;
    }

    // Record the client identity so Curio can attribute mutations (LC-6).
    if (message.method === 'initialize') {
      const params = message.params as { clientInfo?: { name?: unknown } } | undefined;
      const name = params?.clientInfo?.name;
      if (!fixedClientName && typeof name === 'string' && name.length > 0) {
        clientName = name.slice(0, 64);
      }
      if (clientName) transport.setHeader('x-curio-client', clientName);
    }

    // Cancellation is best effort and must reach Curio immediately, even while another tool
    // call is in flight; the matching HTTP request is aborted so no response is surfaced.
    if (message.method === 'notifications/cancelled') {
      const target = message.params?.requestId;
      if (typeof target === 'number' || typeof target === 'string') {
        rememberCancellation(String(target));
        controllers.get(String(target))?.abort();
      }
    }

    // Handshake ordering: `initialize` (and its `notifications/initialized`) must complete
    // before anything else, so every later request carries the `mcp-session-id` header.
    const isHandshake = message.method === 'initialize' || message.method === 'notifications/initialized';
    const run = isHandshake
      ? (handshakeChain = handshakeChain.catch(() => undefined).then(() => execute(message)))
      : handshakeChain.catch(() => undefined).then(() => execute(message));

    const task = run.finally(() => {
      inFlight.delete(task);
    });
    inFlight.add(task);
  });

  const done = new Promise<void>((resolve) => {
    rl.on('close', () => {
      void (async () => {
        await Promise.allSettled([...inFlight]);
        await writer.flush();
        await transport.close();
        writer.close();
        resolve();
      })();
    });
  });

  return { done, sessionId: () => transport.sessionId() };
}

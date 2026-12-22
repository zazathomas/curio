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
import { isModernMessage } from './protocol.js';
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
  /** Buffered stdout lines before producers wait for drain. */
  maxQueuedLines?: number | undefined;
  requestTimeoutMs?: number;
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
const MAX_ACTIVE = 16;
const MAX_QUEUED = 128;
const MAX_CONTROL = 16;
/** Long-lived modern `subscriptions/listen` streams have their own bound (not the 16 slots). */
const MAX_LISTENS = 8;

interface ActiveController {
  controller: AbortController;
  modern: boolean;
  listen: boolean;
}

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
    onError: (error) => writeStderr(error.message),
  });
  const write = async (payload: unknown): Promise<void> => {
    // A producer that hits the hard queue cap holds its own response until the next drain.
    while (!writer.write(payload)) await writer.flush();
  };

  /** Requests the host cancelled: their (possibly late) responses must not be written back. */
  const cancelled = new Map<string, number>();
  const controllers = new Map<string, ActiveController>();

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
    ...(fixedClientName ? { clientName: fixedClientName } : {}),
    ...(options.authorizedFetch ? { authorizedFetch: options.authorizedFetch } : {}),
    fetchImpl: doFetch,
    ...(options.requestTimeoutMs ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
    deliver: async (message: JsonRpcMessage) => {
      const id = message.id;
      if (
        message.method === undefined &&
        (typeof id === 'number' || typeof id === 'string') &&
        consumeCancellation(JSON.stringify(id))
      ) {
        return;
      }
      await write(message);
    },
    diagnostic: writeStderr,
    ...(options.maxOutstandingServerRequests !== undefined
      ? { maxOutstandingServerRequests: options.maxOutstandingServerRequests }
      : {}),
  });

  const handleFailure = async (message: JsonRpcMessage, error: unknown): Promise<void> => {
    const id = message.id;
    if (id === undefined || id === null) {
      if (!isAbortError(error)) {
        writeStderr(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    // Host replies have server-owned IDs: never turn a failed POST into a client response.
    if (message.method === undefined) {
      writeStderr('Could not deliver the host reply to Curio.');
      return;
    }
    if (consumeCancellation(JSON.stringify(id))) return;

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
    await write({ jsonrpc: '2.0', id, error: { code: -32603, message: text } });
  };

  const forward = async (message: JsonRpcMessage): Promise<void> => {
    const key = message.method !== undefined && message.id !== undefined && message.id !== null ? JSON.stringify(message.id) : null;
    if (key !== null && consumeCancellation(key)) return;
    const modern = isModernMessage(message);
    const controller = key !== null ? new AbortController() : null;
    if (key !== null && controller !== null) {
      controllers.set(key, {
        controller,
        modern,
        listen: modern && message.method === 'subscriptions/listen',
      });
    }
    try {
      await transport.send(message, controller ? { signal: controller.signal } : {});
    } catch (error) {
      await handleFailure(message, error);
    } finally {
      if (key !== null) controllers.delete(key);
    }
  };

  const execute = async (message: JsonRpcMessage): Promise<void> => {
    const modern = isModernMessage(message);
    // Never forward a legacy request while the event stream it depends on is still
    // connecting. Modern requests have no session and no standalone stream to wait for.
    if (!modern && message.method && message.method !== 'notifications/cancelled') {
      await transport.whenStreamReady();
    }
    await forward(message);
    // A host that advertises elicitation needs the standalone SSE stream open before it makes
    // its first policy-gated call, otherwise `elicitation/create` has nowhere to go.
    if (!modern && message.method === 'initialize' && transport.sessionId() !== null) {
      const capabilities = (message.params as { capabilities?: { elicitation?: unknown } } | undefined)?.capabilities;
      if (capabilities?.elicitation) await transport.requestStandaloneStream();
    }
  };

  // Keep a separate lane for host replies and cancellation: a saturated tool queue must
  // not prevent a tool waiting on elicitation from finishing. Only admitted work gets a task.
  const active = new Set<Promise<void>>();
  const control = new Set<Promise<void>>();
  const listening = new Set<Promise<void>>();
  const waiting: JsonRpcMessage[] = [];
  const launch = (message: JsonRpcMessage, lane: Set<Promise<void>>): void => {
    const task = execute(message).catch(() => writeStderr('MCP forwarding failed.')).finally(() => {
      lane.delete(task);
      if (lane === active && waiting.length) launch(waiting.shift()!, active);
    });
    lane.add(task);
  };
  const launchListen = (message: JsonRpcMessage): void => {
    const task = execute(message)
      .catch(() => writeStderr('MCP forwarding failed.'))
      .finally(() => {
        listening.delete(task);
      });
    listening.add(task);
  };

  const done = (async () => {
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let message: JsonRpcMessage;
        try {
          message = JSON.parse(line) as JsonRpcMessage;
          if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error();
        } catch {
          writeStderr('Ignoring invalid JSON-RPC input.');
          continue;
        }
        const modern = isModernMessage(message);
        if (!modern && (message.method === 'initialize' || message.method === 'notifications/initialized')) {
          const params = message.params as { clientInfo?: { name?: unknown } } | undefined;
          const name = params?.clientInfo?.name;
          if (!fixedClientName && typeof name === 'string' && name.length > 0) clientName = name.slice(0, 64);
          if (clientName) transport.setHeader('x-curio-client', clientName);
          await execute(message);
          continue;
        }
        if (message.method === 'notifications/cancelled' || message.method === undefined) {
          const target = message.method === 'notifications/cancelled' ? message.params?.requestId : undefined;
          let modernCancellation = modern;
          if (typeof target === 'number' || typeof target === 'string') {
            const index = waiting.findIndex((request) => request.id === target);
            if (index !== -1) {
              const [removed] = waiting.splice(index, 1);
              if (removed && isModernMessage(removed)) modernCancellation = true;
              continue;
            }
            const key = JSON.stringify(target);
            const entry = controllers.get(key);
            if (entry?.modern) modernCancellation = true;
            rememberCancellation(key);
            entry?.controller.abort();
          }
          // Modern cancellation is the HTTP disconnect (closing the stream): the connector
          // aborts the matching fetch and never forwards notifications/cancelled.
          if (modernCancellation) continue;
          if (control.size >= MAX_CONTROL) await Promise.race(control);
          launch(message, control);
        } else if (modern && message.method === 'subscriptions/listen') {
          if (listening.size >= MAX_LISTENS) {
            if (message.id != null) {
              await write({
                jsonrpc: '2.0',
                id: message.id,
                error: {
                  code: -32000,
                  message: `Curio connector busy: ${MAX_LISTENS} subscriptions/listen streams are already open. Close one before starting another.`,
                },
              });
            } else {
              writeStderr('Curio connector busy: subscriptions/listen limit reached.');
            }
          } else {
            launchListen(message);
          }
        } else if (active.size < MAX_ACTIVE) {
          launch(message, active);
        } else if (waiting.length < MAX_QUEUED) {
          waiting.push(message);
        } else if (message.id != null) {
          await write({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Curio connector busy: request not sent. Retry later.' } });
        } else {
          writeStderr('Curio connector busy: notification not sent.');
        }
      }
      // Stdin EOF is the stdio shutdown signal: abort open long-lived listen streams so the
      // process exits promptly, while ordinary queued/in-flight calls still finish.
      for (const [key, entry] of [...controllers]) {
        if (!entry.listen) continue;
        rememberCancellation(key);
        entry.controller.abort();
      }
      while (active.size || control.size || listening.size) {
        await Promise.all([...active, ...control, ...listening]);
      }
      await writer.flush();
    } finally {
      await transport.close();
      writer.close();
    }
  })();

  return { done, sessionId: () => transport.sessionId() };
}

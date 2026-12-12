/**
 * Streamable HTTP bridge for the stdio connector.
 *
 * Reads newline-delimited JSON-RPC from stdin, forwards each message to `${CURIO_URL}/mcp`
 * with Bearer auth, and writes the server's responses back to stdout. Doing a message-level
 * proxy (instead of re-implementing the tool surface) keeps `clientInfo`, capabilities, and
 * future protocol features intact.
 */

import { createInterface } from 'node:readline';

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

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

function isNotification(message: JsonRpcMessage): boolean {
  return message.method !== undefined && message.id === undefined;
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

  const endpoint = `${options.url.replace(/\/+$/, '')}${MCP_ENDPOINT}`;
  const unauthorizedMessage = (): string =>
    authMode === 'oauth'
      ? `Curio rejected the saved OAuth credentials (401). Run \`curio-mcp login --url ${options.url.replace(/\/+$/, '')}\` to sign in again.`
      : 'Curio rejected the token (401). Check CURIO_TOKEN and that it has not been revoked.';
  let sessionId: string | null = null;
  const fixedClientName = resolveClientNameOverride(options.clientName);
  let clientName: string | null = fixedClientName;
  let handshakeChain: Promise<void> = Promise.resolve();
  const inFlight = new Set<Promise<void>>();

  const write = (payload: unknown): void => {
    stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const writeSseData = (body: string): void => {
    for (const block of body.split('\n\n')) {
      const dataLines = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length === 0) continue;
      const payload = dataLines.join('\n').trim();
      if (payload.length > 0) stdout.write(`${payload}\n`);
    }
  };

  const forward = async (message: JsonRpcMessage): Promise<void> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(options.authorizedFetch || !token ? {} : { authorization: `Bearer ${token}` }),
      ...(options.headers ?? {}),
    };
    if (sessionId) headers['mcp-session-id'] = sessionId;
    if (clientName) headers['x-curio-client'] = clientName;

    const response = options.authorizedFetch
      ? await options.authorizedFetch(MCP_ENDPOINT, {
          method: 'POST',
          headers,
          body: JSON.stringify(message),
        })
      : await doFetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(message),
        });

    const responseSession = response.headers.get('mcp-session-id');
    if (responseSession) sessionId = responseSession;

    // Authentication failures must always surface as actionable JSON-RPC errors, even when the
    // server replies with a JSON error body instead of plain text.
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      if (message.id !== undefined) {
        write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: unauthorizedMessage() } });
      }
      return;
    }

    if (response.status === 202 || response.status === 204) return;
    const contentType = response.headers.get('content-type') ?? '';
    const text = await response.text();
    if (!text) return;

    if (contentType.includes('text/event-stream')) {
      writeSseData(text);
      return;
    }
    if (contentType.includes('application/json')) {
      try {
        write(JSON.parse(text));
        return;
      } catch {
        // Fall through to the transport error below.
      }
    }
    // Non-JSON error body (proxy/auth problem, HTML error page, ...).
    if (!response.ok) {
      const errorMessage =
        response.status === 401
          ? unauthorizedMessage()
          : response.status === 404
            ? `Curio returned 404 for ${endpoint}. Check CURIO_URL points at your Curio server.`
            : `Curio returned HTTP ${response.status}: ${text.slice(0, 300)}`;
      if (message.id !== undefined) {
        write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: errorMessage } });
      }
    }
  };

  const rl = createInterface({ input: stdin, crlfDelay: Infinity });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      stderr.write(`[curio-mcp] Ignoring non-JSON input line: ${trimmed.slice(0, 120)}\n`);
      return;
    }

    // Record the client identity so Curio can attribute mutations (LC-6).
    if (message.method === 'initialize') {
      const params = message.params as { clientInfo?: { name?: unknown } } | undefined;
      const name = params?.clientInfo?.name;
      if (!fixedClientName && typeof name === 'string' && name.length > 0) clientName = name.slice(0, 64);
    }

    const execute = (): Promise<void> =>
      forward(message).catch((error: unknown) => {
        const text = error instanceof Error ? error.message : String(error);
        stderr.write(`[curio-mcp] ${text}\n`);
        if (!isNotification(message) && message.id !== undefined) {
          // Refresh/revocation failures already carry `curio-mcp login` guidance; don't bury it
          // in a generic connectivity message. Never interpolate credential material here.
          const loginGuidance = /curio-mcp login|not signed in|session expired/i.test(text);
          write({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32603,
              message: loginGuidance
                ? text
                : `Could not reach Curio at ${endpoint}: ${text}. Verify CURIO_URL, credentials, and network access.`,
            },
          });
        }
      });

    const isHandshake =
      message.method === 'initialize' || message.method === 'notifications/initialized';
    const run = isHandshake
      ? (handshakeChain = handshakeChain.catch(() => undefined).then(execute))
      : handshakeChain.catch(() => undefined).then(execute);

    const task = run.finally(() => {
      inFlight.delete(task);
    });
    inFlight.add(task);
  });

  const done = new Promise<void>((resolve) => {
    rl.on('close', () => {
      void Promise.allSettled([...inFlight]).then(() => resolve());
    });
  });

  return { done, sessionId: () => sessionId };
}

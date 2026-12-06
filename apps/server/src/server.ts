/**
 * HTTP + WebSocket server factory.
 *
 * `createApp` builds the Hono app; this module attaches the collaboration WebSocket endpoint
 * to a Node HTTP server so production, the e2e harness, and the test suite all exercise the
 * same upgrade path. It also owns the server's timeout profile and the bounded drain used by
 * graceful shutdown.
 */

import { createServer, type Server } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import type { WebSocketServer } from 'ws';
import type { CurioApp } from './index.js';
import type { Logger } from './logger.js';
import { attachCollabWebSocket } from './routes/ws.js';

/**
 * Node HTTP server timeouts.
 *
 * `requestTimeout` bounds how long the server waits to *receive* a request (slow-loris
 * style uploads); it does not limit how long a response may stream, so SSE and WebSocket
 * connections live as long as they need to. `keepAliveTimeout` sits just above the 60 s
 * idle window common load balancers use, and `headersTimeout` must exceed it so that a
 * kept-alive socket is never cut for slow headers before it is retired for being idle.
 * Timeouts are enforced on Node's 30 s `connectionsCheckingInterval`, so they are ceilings
 * with up to 30 s of slack, not precise deadlines.
 */
export const HTTP_SERVER_LIMITS = {
  keepAliveTimeoutMs: 65_000,
  headersTimeoutMs: 70_000,
  requestTimeoutMs: 120_000,
  maxRequestsPerSocket: 1_000,
} as const;

export type HttpServerLimits = { [K in keyof typeof HTTP_SERVER_LIMITS]: number };

/** How long graceful shutdown waits for in-flight requests before force-closing sockets. */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 10_000;
/**
 * Node only closes connections that are idle at the moment `close()`/`closeIdleConnections()`
 * runs, so a socket whose stream ends during the drain stays open until the next sweep.
 */
const IDLE_CONNECTION_SWEEP_MS = 100;
/** Extra time for the listener to finish closing after force-closing the last sockets. */
const FORCE_CLOSE_GRACE_MS = 1_000;

/** Upgraded (WebSocket) sockets are not tracked by `server.closeAllConnections()`. */
const collabServers = new WeakMap<Server, WebSocketServer>();

export function applyHttpServerLimits(server: Server, limits: Partial<HttpServerLimits> = {}): void {
  const { keepAliveTimeoutMs, headersTimeoutMs, requestTimeoutMs, maxRequestsPerSocket } = {
    ...HTTP_SERVER_LIMITS,
    ...limits,
  };
  // Order matters: some Node releases reject a headersTimeout above requestTimeout.
  server.requestTimeout = requestTimeoutMs;
  server.keepAliveTimeout = keepAliveTimeoutMs;
  server.headersTimeout = headersTimeoutMs;
  server.maxRequestsPerSocket = maxRequestsPerSocket;
}

export function createCurioServer(curio: CurioApp, limits: Partial<HttpServerLimits> = {}): Server {
  const server = createServer(getRequestListener(curio.app.fetch));
  applyHttpServerLimits(server, limits);
  const wss = attachCollabWebSocket(server, {
    config: curio.deps.config,
    auth: curio.deps.auth,
    identityPlugin: curio.deps.identityPlugin,
    identity: curio.deps.identity,
    policy: curio.deps.policy,
    repo: curio.deps.repo,
    collab: curio.deps.collab,
    logger: curio.deps.logger,
  });
  collabServers.set(server, wss);
  return server;
}

export interface ShutdownServerOptions {
  /** Drain budget before live sockets are force-closed (default 10 s). */
  timeoutMs?: number;
  logger?: Logger | undefined;
}

export interface ShutdownResult {
  /** True when every connection closed on its own within the budget. */
  drained: boolean;
  /** True when sockets had to be force-closed after the budget expired. */
  forceClosed: boolean;
  /** Wall-clock milliseconds from `close()` to the listener being fully closed. */
  durationMs: number;
}

/**
 * Stop accepting connections and wait for live ones to finish, for at most `timeoutMs`:
 * idle keep-alive sockets are closed as they go idle, WebSocket clients receive a 1001
 * "Going Away" close frame, and whatever is still open at the deadline is torn down.
 */
export async function shutdownServer(
  server: Server,
  options: ShutdownServerOptions = {},
): Promise<ShutdownResult> {
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_DRAIN_TIMEOUT_MS;
  const wss = collabServers.get(server);
  const startedAt = Date.now();
  let forceClosed = false;

  let forceTimer: ReturnType<typeof setTimeout> | null = null;
  const listenerClosed = new Promise<void>((resolve) => {
    server.close(() => {
      if (forceTimer !== null) clearTimeout(forceTimer);
      resolve();
    });
  });
  const forceClose = new Promise<void>((resolve) => {
    forceTimer = setTimeout(() => {
      forceClosed = true;
      for (const client of wss?.clients ?? []) client.terminate();
      server.closeAllConnections();
      resolve();
    }, timeoutMs);
    forceTimer.unref?.();
  });

  const sweeper = setInterval(() => server.closeIdleConnections(), IDLE_CONNECTION_SWEEP_MS);
  sweeper.unref?.();
  server.closeIdleConnections();
  for (const client of wss?.clients ?? []) client.close(1001, 'server shutting down');

  try {
    await Promise.race([listenerClosed, forceClose]);
    if (forceClosed) {
      // Give the freshly destroyed sockets a moment to emit 'close' so the listener can finish.
      await Promise.race([
        listenerClosed,
        new Promise<void>((resolve) => setTimeout(resolve, FORCE_CLOSE_GRACE_MS)),
      ]);
    }
  } finally {
    clearInterval(sweeper);
  }

  const result: ShutdownResult = {
    drained: !forceClosed,
    forceClosed,
    durationMs: Date.now() - startedAt,
  };
  options.logger?.info('http_server_closed', { ...result, timeout_ms: timeoutMs });
  return result;
}

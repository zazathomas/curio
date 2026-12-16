/**
 * Streamable HTTP MCP server at `/mcp` (AI-1..AI-8).
 *
 * This module is the transport route only: it caps the JSON-RPC body, authenticates the
 * credential, owns the ephemeral session table, and composes the typed MCP modules under
 * `./mcp/` — the registry (`tools/list`/scope tables), resource handlers, result shaping and
 * grouped tool handlers. The low-level MCP `Server` keeps `tools/list` scope hiding (AI-3),
 * `tools/call` scope + artifact-role checks (AC-5) and actionable errors (AI-7).
 */

import { Hono } from 'hono';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import type { AppEnv, Actor } from '../context.js';
import { CLIENT_NAME_HEADER, MCP_SESSION_HEADER } from '../middleware/auth.js';
import { recordMcpCheck } from '../services/tokens.js';
import { buildServer } from './mcp/server.js';
import {
  DEFAULT_MCP_SESSION_LIMITS,
  DEFAULT_MCP_SUBSCRIPTION_LIMITS,
  MCP_LIMIT_RETRY_AFTER_SECONDS,
  MCP_METRICS,
  MCP_METRIC_HELP,
  McpSessionLimitError,
  McpSubscriptionAdmission,
  SESSION_SWEEP_INTERVAL_MS,
  SESSION_TTL_MS,
  SessionRegistry,
  sameMcpCredential,
  type McpMetricsSink,
  type McpRouteLimits,
  type SessionAdmission,
  type SessionEntry,
} from './mcp/sessions.js';
import type { McpDeps } from './mcp/contracts.js';
import type { ReadinessGate } from './health.js';

export type { BuiltServer, McpDeps, McpToolName, McpToolResult } from './mcp/contracts.js';
export { MCP_INSTRUCTIONS } from './mcp/registry.js';
export type { McpRouteLimits, McpSessionLimits, McpSubscriptionLimits } from './mcp/sessions.js';
export { DEFAULT_MCP_SESSION_LIMITS, DEFAULT_MCP_SUBSCRIPTION_LIMITS, MCP_METRICS } from './mcp/sessions.js';

export interface McpRouteOptions {
  /** Drain coordination: closes every session and refuses new initializations. */
  readiness?: Pick<ReadinessGate, 'isDraining' | 'onDrain'> | undefined;
  /** Content-free metrics sink (active/initializing state, rejections, recoveries). */
  metrics?: McpMetricsSink | undefined;
  /** Admission bounds and (for tests) the idle TTL/sweep cadence. */
  limits?: McpRouteLimits | undefined;
}

/** 12 MiB MCP JSON-RPC body cap (accommodates 10 MiB artifact payloads + JSON escaping/envelope). */
const MAX_MCP_BODY_BYTES = 12 * 1024 * 1024;

const JSON_RPC_VERSION = '2.0';

/**
 * Structural JSON-RPC validation for a body that already parsed as JSON.
 *
 * The SDK answers every schema failure with `-32700` "Parse error", which hides a client bug
 * behind "invalid JSON". JSON-RPC separates the two: a body that is not a valid message is
 * Invalid Request (`-32600`), and a `params` value that is not an object is Invalid Params
 * (`-32602`). Anything else the SDK's own message schema rejects is also `-32600`, so this
 * route never reports a protocol error as a syntax error.
 */
function invalidEnvelope(parsed: unknown): { code: number; message: string } | null {
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  if (messages.length === 0) {
    return { code: -32600, message: 'Invalid Request: an empty JSON-RPC batch is not a request.' };
  }
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return { code: -32600, message: 'Invalid Request: each JSON-RPC message must be a JSON object.' };
    }
    const record = message as Record<string, unknown>;
    if (record.jsonrpc !== JSON_RPC_VERSION) {
      return {
        code: -32600,
        message: `Invalid Request: "jsonrpc" must be exactly "${JSON_RPC_VERSION}".`,
      };
    }
    // MCP arguments are always named, so an array, `null` or a scalar is a parameter error,
    // not a malformed envelope.
    const params = record.params;
    if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
      const method = typeof record.method === 'string' ? ` for "${record.method}"` : '';
      return { code: -32602, message: `Invalid params: "params"${method} must be a JSON object.` };
    }
    if (!JSONRPCMessageSchema.safeParse(message).success) {
      return {
        code: -32600,
        message:
          'Invalid Request: a JSON-RPC message needs a string "method" (request or notification), or a "result"/"error" reply with a matching "id".',
      };
    }
  }
  return null;
}

async function readMcpPostBody(
  req: Request,
): Promise<{ ok: true; parsedBody: unknown } | { ok: false; status: 413 | 400; body: Record<string, unknown> }> {
  const clHeader = req.headers.get('content-length');
  if (clHeader !== null) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > MAX_MCP_BODY_BYTES) {
      return {
        ok: false,
        status: 413,
        body: {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32000,
            message: `Payload Too Large: Request body must not exceed ${MAX_MCP_BODY_BYTES} bytes (observed ${declared}).`,
          },
        },
      };
    }
  }
  const reader = req.body?.getReader();
  if (!reader) return { ok: true, parsedBody: undefined };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_MCP_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          status: 413,
          body: {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32000,
              message: `Payload Too Large: Request body must not exceed ${MAX_MCP_BODY_BYTES} bytes.`,
            },
          },
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const raw = new TextDecoder('utf-8').decode(combined);
  if (!raw.trim()) return { ok: true, parsedBody: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      status: 400,
      body: {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: Invalid JSON' },
      },
    };
  }
  const envelopeError = invalidEnvelope(parsed);
  if (envelopeError) {
    return { ok: false, status: 400, body: { jsonrpc: '2.0', id: null, error: envelopeError } };
  }
  return { ok: true, parsedBody: parsed };
}

export function mcpRoutes(deps: McpDeps, options: McpRouteOptions = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const metrics = options.metrics;
  const sessionLimits = { ...DEFAULT_MCP_SESSION_LIMITS, ...options.limits?.sessions };
  const subscriptionLimits = { ...DEFAULT_MCP_SUBSCRIPTION_LIMITS, ...options.limits?.subscriptions };
  const sessionTtlMs = options.limits?.sessionTtlMs ?? SESSION_TTL_MS;
  const sweepIntervalMs = options.limits?.sweepIntervalMs ?? SESSION_SWEEP_INTERVAL_MS;
  const sessions = new SessionRegistry(sessionLimits, metrics, sessionTtlMs);
  const subscriptionAdmission = new McpSubscriptionAdmission(
    subscriptionLimits,
    {
      total: () => deps.broker.count(),
      forPrincipal: (principal) => deps.broker.countForUser(principal),
    },
    metrics,
  );

  // A revoked token can no longer authenticate to /mcp, so nothing can use its sessions
  // again. End them as soon as the revocation is heard (from this replica or over the bus)
  // instead of leaving them, and their subscriptions, open until the idle sweep.
  let revocationLatencyMaxMs = -1;
  deps.broker.onTokenRevoked((userId, tokenId) => {
    const startedAt = performance.now();
    sessions.revokeToken(userId, tokenId);
    const elapsed = Math.max(0, Math.round(performance.now() - startedAt));
    if (elapsed > revocationLatencyMaxMs) {
      revocationLatencyMaxMs = elapsed;
      metrics?.gauge(MCP_METRICS.revocationLatencyMs, elapsed, MCP_METRIC_HELP.revocationLatencyMs);
    }
  });

  // Reclaim idle sessions without requiring traffic; the timer is unref'd so it never keeps
  // a process alive. Draining closes everything at once and stops the timer.
  let sweepTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
    sessions.sweep();
  }, sweepIntervalMs);
  sweepTimer.unref?.();
  options.readiness?.onDrain(() => {
    sessions.closeAll();
    if (sweepTimer !== null) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  });

  app.all('/mcp', async (c) => {
    const actor = c.get('actor');
    if (actor.via !== 'agent' || !actor.userId) {
      return c.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32001,
            message:
              'Authentication required. Send "Authorization: Bearer curio_<prefix>_<secret>" (create a token in Curio Settings).',
          },
        },
        401,
      );
    }

    sessions.sweep();
    const drainingResponse = () => {
      c.header('Retry-After', String(MCP_LIMIT_RETRY_AFTER_SECONDS));
      return c.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32000,
            message: `This Curio replica is draining and is not accepting MCP sessions. Retry in ${MCP_LIMIT_RETRY_AFTER_SECONDS} seconds; another replica will serve the request.`,
            data: { reason: 'draining', retry_after: MCP_LIMIT_RETRY_AFTER_SECONDS },
          },
        },
        503,
      );
    };
    if (options.readiness?.isDraining) return drainingResponse();
    let parsedBody: unknown = undefined;
    if (c.req.method === 'POST') {
      // Revocation can arrive after authentication but before the body is parsed and
      // the initialization slot exists. Hand off to the registry without an await gap.
      let revoked = false;
      const stop = deps.broker.onTokenRevoked((owner, token) => {
        if (actor.tokenId && owner === actor.userId && (token === null || token === actor.tokenId)) revoked = true;
      });
      try {
        const parsed = await readMcpPostBody(c.req.raw);
        if (revoked) return c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Authentication required.' } }, 401);
        if (!parsed.ok) return c.json(parsed.body, parsed.status);
        parsedBody = parsed.parsedBody;
      } finally {
        stop();
      }
    }

    if (options.readiness?.isDraining) return drainingResponse();
    const requestedSession = c.req.header(MCP_SESSION_HEADER) ?? undefined;
    const existing = sessions.get(requestedSession);
    if (requestedSession !== undefined && existing === undefined) {
      // A session id that this replica does not know is gone (idle sweep, restart, revoked
      // token). The Streamable HTTP spec tells clients a 404 means "re-initialize"; a fresh
      // transport here would instead answer 400 "Server not initialized", which clients
      // treat as a hard, unrecoverable protocol error.
      metrics?.increment(MCP_METRICS.sessionRecoveries);
      c.header('X-Curio-Mcp-Session', 'not-found');
      return c.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Session not found. Re-initialize to start a new session.' },
        },
        404,
      );
    }
    if (existing) {
      if (!sameMcpCredential(existing.actor, actor)) {
        // 404 (not 403): the Streamable HTTP spec tells clients a 404 on a known session id
        // means the session is gone and they must re-initialize. A 403 is surfaced as a hard
        // error and the client keeps retrying the dead session id. The foreign credential
        // learns nothing beyond "no such session".
        c.header('X-Curio-Mcp-Session', 'not-found');
        return c.json(
          { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'This MCP session belongs to a different token. Re-initialize to start a new session.' } },
          404,
        );
      }
      existing.lastSeen = Date.now();
      // Rotated OAuth access token: keep audit rows pointing at the live token row. The
      // entry's actor is the same object the tool handlers closed over, so mutate in place.
      if (existing.actor.tokenId !== actor.tokenId) {
        existing.actor.tokenId = actor.tokenId;
        existing.actor.tokenName = actor.tokenName;
      }
      const response = await existing.transport.handleRequest(
        c.req.raw,
        parsedBody !== undefined ? { parsedBody } : undefined,
      );
      // Any authenticated request that the transport served is real agent traffic, so the
      // browser's live connection check can stop waiting for `curio_whoami` (AI-3). Failures
      // (4xx/5xx) prove nothing and never count.
      if (response.status < 400) await recordMcpCheck(deps.repo, existing.actor);
      return response;
    }

    // Admit before touching the SDK: a reservation is synchronous, so concurrent
    // initializations can never both take the last per-principal/per-replica slot.
    let admission: SessionAdmission;
    try {
      admission = sessions.admit(actor.userId, actor.tokenId);
    } catch (error) {
      if (!(error instanceof McpSessionLimitError)) throw error;
      metrics?.increment(MCP_METRICS.sessionRejected);
      c.header('Retry-After', String(MCP_LIMIT_RETRY_AFTER_SECONDS));
      return c.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32000,
            message: error.message,
            data: { scope: error.scope, limit: error.limit, retry_after: MCP_LIMIT_RETRY_AFTER_SECONDS },
          },
        },
        error.scope === 'principal' ? 429 : 503,
      );
    }

    // The transport assigns the session id during `initialize`, so the actor is created
    // first and its clientSessionId is filled in as soon as the id exists (LC-6).
    const effective: Actor = {
      ...actor,
      clientSessionId: requestedSession ?? null,
      clientName: c.req.header(CLIENT_NAME_HEADER)?.slice(0, 64) ?? actor.tokenName ?? 'mcp',
    };
    const entryRef: { current?: SessionEntry } = {};
    let invalidated = false;
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (sessionId) => {
        // `effective` is shared with the tool handlers and the session entry; mutate, don't copy.
        effective.clientSessionId = sessionId;
        invalidated = !entryRef.current || !admission.commit(sessionId, entryRef.current);
      },
      onsessionclosed: (sessionId) => {
        sessions.close(sessionId);
      },
    });
    try {
      const built = buildServer(deps, effective, {
        subscriberLimits: subscriptionLimits,
        subscriptions: subscriptionAdmission,
      });
      await built.server.connect(transport);
      entryRef.current = {
        server: built.server,
        transport,
        actor: effective,
        lastSeen: Date.now(),
        dispose: built.dispose,
      };

      deps.logger.debug('mcp_request', {
        method: c.req.method,
        token: actor.tokenName,
        client: effective.clientName,
      });

      const response = await transport.handleRequest(
        c.req.raw,
        parsedBody !== undefined ? { parsedBody } : undefined,
      );
      // An admission may have been cancelled while the SDK was connecting or handling
      // initialize. Never return a session ID that is not owned by this registry.
      if (invalidated || options.readiness?.isDraining ||
          (effective.clientSessionId && sessions.get(effective.clientSessionId) !== entryRef.current)) {
        await response.body?.cancel().catch(() => undefined);
        if (invalidated) {
          built.dispose();
          await transport.close().catch(() => undefined);
        }
        if (options.readiness?.isDraining) return drainingResponse();
        return c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Authentication required.' } }, 401);
      }
      // The `initialize` handshake is a live connection: record it against the credential that
      // authenticated, so a guide stops waiting as soon as an agent connects.
      if (response.status < 400) await recordMcpCheck(deps.repo, effective);
      return response;
    } finally {
      admission.release();
    }
  });

  return app;
}

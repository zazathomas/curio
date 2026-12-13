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
import type { AppEnv, Actor } from '../context.js';
import { CLIENT_NAME_HEADER, MCP_SESSION_HEADER } from '../middleware/auth.js';
import { buildServer } from './mcp/server.js';
import { sameMcpCredential, SessionRegistry, type SessionEntry } from './mcp/sessions.js';
import type { McpDeps } from './mcp/contracts.js';

export type { BuiltServer, McpDeps, McpToolName, McpToolResult } from './mcp/contracts.js';
export { MCP_INSTRUCTIONS } from './mcp/registry.js';

/** 12 MiB MCP JSON-RPC body cap (accommodates 10 MiB artifact payloads + JSON escaping/envelope). */
const MAX_MCP_BODY_BYTES = 12 * 1024 * 1024;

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
  try {
    return { ok: true, parsedBody: JSON.parse(raw) };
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
}

export function mcpRoutes(deps: McpDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const sessions = new SessionRegistry();

  // A revoked token can no longer authenticate to /mcp, so nothing can use its sessions
  // again. End them as soon as the revocation is heard (from this replica or over the bus)
  // instead of leaving them, and their subscriptions, open until the idle sweep.
  deps.broker.onTokenRevoked((userId, tokenId) => {
    sessions.revokeToken(userId, tokenId);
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
    let parsedBody: unknown = undefined;
    if (c.req.method === 'POST') {
      const parsed = await readMcpPostBody(c.req.raw);
      if (!parsed.ok) {
        return c.json(parsed.body, parsed.status);
      }
      parsedBody = parsed.parsedBody;
    }

    const requestedSession = c.req.header(MCP_SESSION_HEADER) ?? undefined;
    const existing = sessions.get(requestedSession);
    if (requestedSession !== undefined && existing === undefined) {
      // A session id that this replica does not know is gone (idle sweep, restart, revoked
      // token). The Streamable HTTP spec tells clients a 404 means "re-initialize"; a fresh
      // transport here would instead answer 400 "Server not initialized", which clients
      // treat as a hard, unrecoverable protocol error.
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
      return existing.transport.handleRequest(
        c.req.raw,
        parsedBody !== undefined ? { parsedBody } : undefined,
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
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (sessionId) => {
        // `effective` is shared with the tool handlers and the session entry; mutate, don't copy.
        effective.clientSessionId = sessionId;
        if (entryRef.current) sessions.register(sessionId, entryRef.current);
      },
      onsessionclosed: (sessionId) => {
        sessions.close(sessionId);
      },
    });
    const built = buildServer(deps, effective);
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

    return transport.handleRequest(
      c.req.raw,
      parsedBody !== undefined ? { parsedBody } : undefined,
    );
  });

  return app;
}

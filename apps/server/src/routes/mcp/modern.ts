/**
 * MCP 2026-07-28 (per-request envelope) serving at `/mcp`.
 *
 * The route in `routes/mcp.ts` handles authentication, draining and body parsing once, then
 * hands modern-classified requests here. There is no session on this era: every request gets
 * a fresh low-level v2 `Server` through a fresh `createMcpHandler` built over that request's
 * actor, so scope, token and grant changes are re-read on the next call and no state is
 * cached between requests.
 */

import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  createMcpHandler,
} from '@modelcontextprotocol/server';
import { chooseClientName } from '@curio/shared';
import type { Actor } from '../../context.js';
import { supportsMcpApps } from '../../services/mcpApp.js';
import { recordMcpCheck } from '../../services/tokens.js';
import {
  MCP_SERVER_INFO,
  type McpDeps,
  type ToolContext,
} from './contracts.js';
import { MCP_INSTRUCTIONS, toolDescriptorsFor } from './registry.js';
import {
  ResourceInvalidParamsError,
  ResourceNotAccessibleError,
  listResourceTemplatesFor,
  listResourcesFor,
  readResourceFor,
  type ResourceDeps,
} from './resources.js';
import { callTool } from './tools/index.js';
import { prepareModernListen, type ModernListenRouteOptions } from './listen.js';
import { createModernApprovals, type ModernApprovals } from './approvals.js';

/** The protocol revision this server implements on the modern path. */
export const MODERN_PROTOCOL_VERSION = '2026-07-28';
/** Maximum client name length recorded on mutations and audit rows (LC-6). */
const MAX_CLIENT_NAME_CHARS = 64;

export interface ModernRequestInput {
  deps: McpDeps;
  actor: Actor;
  request: Request;
  /** The already-parsed JSON body from the shared route read. */
  parsedBody: unknown;
  /** X-Curio-Client header, used only when the request's envelope carries no clientInfo.name. */
  clientNameHeader: string | undefined;
  /** Shared 12 MiB body cap, passed through so the SDK does not impose a smaller one. */
  maxRequestBodySize: number;
  /** MCP route admission, subscription caps and drain signal for listen streams. */
  listen?: ModernListenRouteOptions | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ModernEnvelope {
  clientName: string;
  appHost: boolean;
}

/**
 * Parse the per-request envelope into the two facts the modern surface needs (decision 5):
 * client name from clientInfo.name (max 64 chars), then the X-Curio-Client header, then the
 * token name (self-reported: display and audit only), and whether the request's
 * clientCapabilities negotiated the MCP Apps UI extension.
 */
function readEnvelope(
  envelope: unknown,
  clientNameHeader: string | undefined,
  tokenName: string | null,
): ModernEnvelope {
  let clientName: string | undefined;
  let appHost = false;
  if (isRecord(envelope)) {
    const clientInfo = envelope[CLIENT_INFO_META_KEY];
    if (isRecord(clientInfo) && typeof clientInfo.name === 'string' && clientInfo.name.length > 0) {
      clientName = clientInfo.name.slice(0, MAX_CLIENT_NAME_CHARS);
    }
    appHost = supportsMcpApps(envelope[CLIENT_CAPABILITIES_META_KEY]);
  }
  return {
    clientName: chooseClientName(
      [clientName, clientNameHeader?.slice(0, MAX_CLIENT_NAME_CHARS), tokenName],
      'mcp',
    ),
    appHost,
  };
}

/** Modern requests have no MCP session: never carry a session-derived id forward. */
function modernActor(actor: Actor, clientName: string): Actor {
  return { ...actor, clientSessionId: null, clientName };
}

/** Map a neutral resource refusal to the 2026-07-28 wire error (`-32602` for not found). */
function mapModernResourceError(error: unknown): never {
  if (error instanceof ResourceNotAccessibleError) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message, error.data);
  }
  if (error instanceof ResourceInvalidParamsError) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
  }
  throw error;
}

function modernResourceDeps(deps: McpDeps): ResourceDeps {
  return {
    baseUrl: deps.config.baseUrl,
    repo: deps.repo,
    policy: deps.policy,
    artifacts: deps.artifacts,
    handoff: deps.handoff,
    broker: deps.broker,
  };
}

function buildModernServer(
  deps: McpDeps,
  actor: Actor,
  clientNameHeader: string | undefined,
  approvals: ModernApprovals,
): Server {
  const server = new Server(
    { ...MCP_SERVER_INFO },
    {
      capabilities: { tools: {}, resources: { subscribe: true } },
      instructions: MCP_INSTRUCTIONS,
      requestState: { verify: approvals.verifyRequestState },
    },
  );
  const inspectionEnabled = deps.config.INSPECTION_ENABLED === true;
  const resources = modernResourceDeps(deps);

  server.setRequestHandler('tools/list', async (_request, ctx) => ({
    tools: toolDescriptorsFor(
      actor,
      readEnvelope(ctx.mcpReq.envelope, clientNameHeader, actor.tokenName).appHost,
      { inspectionEnabled },
    ).map((tool) => ({
      ...tool,
      inputSchema: { ...tool.inputSchema, type: 'object' as const },
    })),
  }));

  server.setRequestHandler('tools/call', async (request, ctx) => {
    const envelope = readEnvelope(ctx.mcpReq.envelope, clientNameHeader, actor.tokenName);
    const effective = modernActor(actor, envelope.clientName);
    const toolContext: ToolContext = {
      deps,
      actor: effective,
      clientName: envelope.clientName,
      appHost: envelope.appHost,
      requestId: ctx.mcpReq.id,
      modern: true,
    };
    const outcome = await approvals.callTool({
      toolContext,
      name: request.params.name,
      args: request.params.arguments,
      ctx,
      run: () => callTool(toolContext, request.params.name, request.params.arguments),
    });
    return outcome.kind === 'input_required'
      ? outcome.result
      : server.projectCallToolResult(outcome.result, undefined);
  });

  server.setRequestHandler('resources/list', async (request, ctx) => {
    const { clientName } = readEnvelope(ctx.mcpReq.envelope, clientNameHeader, actor.tokenName);
    const effective = modernActor(actor, clientName);
    try {
      return await listResourcesFor(resources, effective, clientName, request.params);
    } catch (error) {
      throw mapModernResourceError(error);
    }
  });

  server.setRequestHandler('resources/templates/list', async () => listResourceTemplatesFor());

  server.setRequestHandler('resources/read', async (request, ctx) => {
    const { clientName } = readEnvelope(ctx.mcpReq.envelope, clientNameHeader, actor.tokenName);
    const effective = modernActor(actor, clientName);
    try {
      return await readResourceFor(resources, effective, clientName, request.params.uri);
    } catch (error) {
      throw mapModernResourceError(error);
    }
  });

  return server;
}

/** True only when a present Origin parses to the origin of BASE_URL (decision 9). */
function originAllowed(request: Request, baseUrl: string): boolean {
  const header = request.headers.get('origin');
  if (header === null) return true;
  try {
    return new URL(header).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}

function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
  id: string | number | null = null,
): Response {
  return Response.json({ jsonrpc: '2.0', error: { code, message }, id }, { status });
}

/** Serve one modern-classified request from a fresh per-request v2 handler. */
export async function handleModernRequest(input: ModernRequestInput): Promise<Response> {
  const { deps, actor, request, parsedBody, clientNameHeader, maxRequestBodySize } = input;
  if (!originAllowed(request, deps.config.baseUrl)) {
    return jsonRpcErrorResponse(403, -32000, 'Forbidden: Origin header does not match this server.');
  }
  const listen = await prepareModernListen({
    deps,
    actor,
    request,
    parsedBody,
    route: input.listen ?? {},
  });
  if (listen.kind === 'response') return listen.response;
  const approvals = createModernApprovals(deps, actor, parsedBody);
  const handler = createMcpHandler(() => buildModernServer(deps, actor, clientNameHeader, approvals), {
    legacy: 'reject',
    maxRequestBodySize,
    // SDK diagnostics can include request-derived values; keep them out of logs.
    logger: { debug: () => undefined, warn: () => undefined },
    onerror: (error) => deps.logger.debug('mcp_modern_error', { error: error.name }),
    ...(listen.kind === 'listen'
      ? {
          bus: listen.controller.bus,
          maxSubscriptions: 1,
          keepAliveMs: listen.controller.keepAliveMs,
        }
      : {}),
  });
  if (listen.kind === 'listen') listen.controller.bindHandler(handler);
  let holdsStream = false;
  try {
    const response = await handler.fetch(request, {
      parsedBody: listen.kind === 'listen' ? listen.parsedBody : parsedBody,
    });
    if (listen.kind === 'listen') {
      const completed = await listen.controller.complete(response);
      holdsStream = completed.holdsStream;
      if (completed.response.status < 400) await recordMcpCheck(deps.repo, actor);
      return completed.response;
    }
    // Any authenticated modern request served without an HTTP failure is real agent traffic;
    // it stops the browser's live connection check from waiting for `curio_whoami`, as on legacy.
    if (response.status < 400) await recordMcpCheck(deps.repo, actor);
    return response;
  } catch (error) {
    if (listen.kind === 'listen') listen.controller.abort();
    throw error;
  } finally {
    if (!holdsStream) await handler.close().catch(() => undefined);
  }
}

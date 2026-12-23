/**
 * Builds one MCP `Server` per session: instructions, tool discovery and calls, resource
 * handlers and elicitation. The resulting server is stateless apart from its resource
 * subscriptions, which `dispose` releases when the session ends.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { chooseClientName } from '@curio/shared';
import type { Actor } from '../../context.js';
import { supportsMcpApps } from '../../services/mcpApp.js';
import { MCP_INSTRUCTIONS, toolDescriptorsFor } from './registry.js';
import { registerResourceHandlers } from './resources.js';
import { callTool } from './tools/index.js';
import { MCP_SERVER_INFO, type BuiltServer, type McpDeps, type McpToolResult, type ToolContext } from './contracts.js';
import type { SubscribeLimits } from '../../services/broker.js';
import type { McpSubscriptionAdmission } from './sessions.js';

export interface BuildServerOptions {
  /** Subscription admission caps shared with the broker (per artifact, user and replica). */
  subscriberLimits?: SubscribeLimits | undefined;
  /** Replica-wide, content-free live-subscription gauge. */
  subscriptions?: McpSubscriptionAdmission | undefined;
}

export function buildServer(deps: McpDeps, actor: Actor, options: BuildServerOptions = {}): BuiltServer {
  const server = new Server(
    { ...MCP_SERVER_INFO },
    { capabilities: { tools: {}, resources: { subscribe: true } }, instructions: MCP_INSTRUCTIONS },
  );

  const clientName = (): string => {
    const version = server.getClientVersion();
    return chooseClientName([version?.name?.slice(0, 64)], actor.clientName);
  };

  // Session id recorded on every mutation (LC-6) is the MCP session/transport id; the
  // client name is whatever the live transport negotiated.
  const toolContext = (requestId: string | number): ToolContext => ({
    deps,
    actor: { ...actor, clientName: clientName() },
    clientName: clientName(),
    appHost: supportsMcpApps(server.getClientCapabilities()),
    requestId,
  });

  const inspectionEnabled = deps.config.INSPECTION_ENABLED === true;
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolDescriptorsFor(actor, supportsMcpApps(server.getClientCapabilities()), {
      inspectionEnabled,
    }),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const runTool = (): Promise<McpToolResult> =>
      callTool(toolContext(extra.requestId), request.params.name, request.params.arguments);

    // AI-9: when the connected host supports elicitation, HL-2 confirmations are asked
    // inline. Clients without it (or a failed/timed-out prompt) fall back to the
    // pending_action URL + code from the normal gate.
    if (server.getClientCapabilities()?.elicitation) {
      return deps.confirmations.runWithElicitor(async (elicitation) => {
        const result = await server.elicitInput(
          {
            message: elicitation.message,
            // SAFETY: requestedSchema is a plain JSON Schema object built by the confirmation
            // service; the SDK's ElicitRequestFormParams narrows the same shape.
            requestedSchema: elicitation.requestedSchema as never,
          },
          // A host that never answers must not stall the tool call: fall back to email/web.
          { timeout: deps.config.ELICITATION_TIMEOUT_MS },
        );
        return {
          action: result.action,
          ...(result.content ? { content: result.content as Record<string, unknown> } : {}),
        };
      }, runTool);
    }
    return runTool();
  });

  const dispose = registerResourceHandlers(
    server,
    {
      baseUrl: deps.config.baseUrl,
      repo: deps.repo,
      policy: deps.policy,
      artifacts: deps.artifacts,
      handoff: deps.handoff,
      broker: deps.broker,
      ...(options.subscriberLimits ? { subscriberLimits: options.subscriberLimits } : {}),
      ...(options.subscriptions ? { subscriptions: options.subscriptions } : {}),
    },
    actor,
    clientName,
  );

  return { server, dispose };
}

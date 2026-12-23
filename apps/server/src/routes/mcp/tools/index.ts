/**
 * Tool dispatch: scope hiding/denial (AI-3), artifact-scope enforcement, grouped handlers and
 * the audit row written when a tool throws. Discovery and dispatch share the same registry,
 * so a tool that is advertised is always callable with the same required scope.
 */

import { z } from 'zod';
import { hasScope } from '@curio/shared';
import { recordAudit } from '../../../services/audit.js';
import { ConfirmationSuspendedError } from '../../../services/confirmations.js';
import { ServiceError } from '../../../services/errors.js';
import {
  IMPLEMENTED_TOOLS,
  MCP_TOOL_SCOPES,
  PATCH_HUNK_ARGUMENTS,
  acceptedToolArguments,
  advertisedToolArguments,
  artifactScopeFailure,
} from '../registry.js';
import { assertKnownArguments, failure } from '../results.js';
import type { McpToolName, McpToolResult, ToolContext, ToolHandler } from '../contracts.js';
import { artifactWriteHandlers } from './artifactWrites.js';
import { readHandlers } from './reads.js';
import { sharingHandlers } from './sharing.js';
import { commentHandlers } from './comments.js';
import { storageHandlers } from './storage.js';
import { exportHandlers } from './exports.js';
import { inspectionHandlers } from './inspection.js';
import { proposalHandlers } from './proposals.js';

export const TOOL_HANDLERS: Record<McpToolName, ToolHandler> = {
  ...artifactWriteHandlers,
  ...readHandlers,
  ...sharingHandlers,
  ...commentHandlers,
  ...storageHandlers,
  ...exportHandlers,
  ...proposalHandlers,
  ...inspectionHandlers,
} as Record<McpToolName, ToolHandler>;

/** Every advertised tool must have exactly one handler; a missing one is a startup error. */
export function assertHandlersCovered(): void {
  for (const tool of IMPLEMENTED_TOOLS) {
    if (typeof TOOL_HANDLERS[tool] !== 'function') {
      throw new Error(`MCP tool "${tool}" is advertised but has no handler.`);
    }
  }
}
assertHandlersCovered();

export async function callTool(
  ctx: ToolContext,
  rawName: string,
  rawArgs: Record<string, unknown> | undefined,
): Promise<McpToolResult> {
  const name = rawName as McpToolName;
  if (!IMPLEMENTED_TOOLS.includes(name)) {
    return failure(new ServiceError(404, 'unknown_tool', `Unknown tool "${rawName}".`));
  }
  const required = MCP_TOOL_SCOPES[name];
  // `null` is a scope-free tool (curio_whoami): any authenticated credential may call it.
  if (required !== null && !hasScope(ctx.actor.scopes, required)) {
    return failure(
      new ServiceError(
        403,
        'missing_scope',
        `This token lacks the "${required}" scope required by ${name}. Create a token with that scope in Curio Settings.`,
        { required_scope: required, tool: name },
      ),
    );
  }

  const args = rawArgs ?? {};
  try {
    // AI-3: artifact-scoped sub-tokens may only touch their allowlisted artifacts, through
    // every argument that names one, and can never mint a new artifact.
    const scopeFailure = artifactScopeFailure(ctx.actor, name, args);
    if (scopeFailure) return scopeFailure;
    // Reject unknown keys before any handler runs, so a typo can never mutate state or
    // consume an idempotency key. Accepted names come from the advertised schema plus the
    // runtime-only aliases and fields handlers still support.
    assertKnownArguments(name, args, acceptedToolArguments(name), advertisedToolArguments(name));
    if (name === 'curio_patch' && Array.isArray(args.patches)) {
      args.patches.forEach((hunk, index) => {
        if (typeof hunk === 'object' && hunk !== null && !Array.isArray(hunk)) {
          assertKnownArguments(`${name}.patches[${index}]`, hunk as Record<string, unknown>, PATCH_HUNK_ARGUMENTS);
        }
      });
    }
    const handler = TOOL_HANDLERS[name];
    if (!handler) return failure(new ServiceError(404, 'unknown_tool', `Unknown tool "${name}".`));
    return await handler(ctx, args);
  } catch (error) {
    // A modern HL-2 inline prompt suspends the call without failing it; let the handler
    // answer `input_required` instead of recording a tool error.
    if (error instanceof ConfirmationSuspendedError) throw error;
    await recordAudit(ctx.deps.repo, {
      ts: Date.now(),
      actorType: 'agent',
      actorId: ctx.actor.userId,
      action: 'mcp.tool_error',
      ip: ctx.actor.ip,
      details: {
        tool: name,
        client: ctx.clientName,
        error:
          error instanceof ServiceError
            ? error.code
            : error instanceof z.ZodError
              ? 'validation_error'
              : 'internal_error',
      },
    }).catch(() => undefined);
    return failure(error);
  }
}

/**
 * HL-2 inline approval on the MCP 2026-07-28 era (AI-9).
 *
 * The first round queues the pending action through the normal confirmation gate and returns
 * `input_required` with one form elicitation and a signed `requestState`. The client retries
 * the same call with its answer; the state is verified before the handler runs, then the
 * normal tool path re-runs authorization/policy and the gate claims the still-open pending
 * action through `ConfirmationService`. Nothing executes from the stored payload.
 */

import { createHmac } from 'node:crypto';
import { z } from 'zod';
import {
  CLIENT_CAPABILITIES_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type InputRequiredResult,
  type ServerContext,
} from '@modelcontextprotocol/server';
import type { Actor } from '../../context.js';
import {
  canonicalConfirmationJson,
  ConfirmationSuspendedError,
  type ModernApprovalContext,
  type ModernApprovalOutcome,
} from '../../services/confirmations.js';
import { sha256 } from '../../services/crypto.js';
import type { McpDeps, McpToolResult, ToolContext } from './contracts.js';

/** Key of the single embedded elicitation request/response for HL-2 approval. */
const APPROVAL_INPUT_KEY = 'confirmation';
/** Ten-minute inline approval window; never longer than the pending action's own expiry. */
const APPROVAL_STATE_TTL_SECONDS = 600;
const APPROVAL_STATE_TTL_MS = APPROVAL_STATE_TTL_SECONDS * 1000;
/** Domain-separation label for the requestState HMAC key derived from SESSION_SECRET. */
const APPROVAL_STATE_KEY_LABEL = 'curio:mcp:approval-request-state:v1';

/** Only actions the gate can suspend without repeating earlier writes are inline-approvable. */
const INLINE_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  'curio_share',
  'curio_set_governance',
  'curio_delete',
  'curio_update',
  'curio_patch',
  'curio_restore',
]);

const approvalStateSchema = z
  .object({
    v: z.literal(1),
    action: z.string().min(1).max(128),
    uid: z.string().min(1).max(128),
    cred: z.string().min(1).max(256),
    tool: z.string().min(1).max(128),
    args: z.string().regex(/^[a-f0-9]{64}$/),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().nonnegative(),
  })
  .strict();

type ApprovalState = z.infer<typeof approvalStateSchema>;

/** The answer schema is strict on the decision value: an empty accept never approves. */
const approvalDecisionSchema = z.object({ decision: z.enum(['allow', 'deny']) });

export type ModernApprovalCallOutcome =
  | { kind: 'complete'; result: McpToolResult }
  | { kind: 'input_required'; result: InputRequiredResult };

export interface ModernApprovalCall {
  toolContext: ToolContext;
  name: string;
  args: Record<string, unknown> | undefined;
  ctx: ServerContext;
  run: () => Promise<McpToolResult>;
}

export interface ModernApprovals {
  /** Server `requestState.verify` hook: HMAC, expiry, principal and call binding. */
  verifyRequestState: (state: string, ctx: ServerContext) => Promise<ApprovalState>;
  /** Run one tools/call with suspend/resume inline approval when eligible. */
  callTool: (input: ModernApprovalCall) => Promise<ModernApprovalCallOutcome>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Credential identity that survives OAuth access-token rotation (same client, new token). */
function credentialIdentity(actor: Actor): string {
  return actor.oauthClientId ?? actor.tokenId ?? '';
}

function deriveApprovalStateKey(sessionSecret: string): Uint8Array {
  return new Uint8Array(createHmac('sha256', sessionSecret).update(APPROVAL_STATE_KEY_LABEL).digest());
}

/** Tool name and arguments of the single modern tools/call request in this HTTP exchange. */
function readToolCallBinding(
  parsedBody: unknown,
): { tool: string; args: Record<string, unknown>; argsHash: string } | null {
  if (!isRecord(parsedBody) || parsedBody.method !== 'tools/call') return null;
  const params = parsedBody.params;
  if (!isRecord(params) || typeof params.name !== 'string' || params.name.length === 0) return null;
  const rawArgs = params.arguments === undefined ? {} : params.arguments;
  if (!isRecord(rawArgs)) return null;
  return {
    tool: params.name,
    args: rawArgs,
    argsHash: sha256(canonicalConfirmationJson(rawArgs)),
  };
}

/**
 * Whether the request's envelope declares form elicitation. Mirrors the SDK's dependency-free
 * capability reading: a bare `elicitation: {}` implies form support, while an explicit URL-only
 * declaration does not.
 */
function declaresFormElicitation(envelope: unknown): boolean {
  if (!isRecord(envelope)) return false;
  const capabilities = envelope[CLIENT_CAPABILITIES_META_KEY];
  if (!isRecord(capabilities)) return false;
  const elicitation = capabilities.elicitation;
  if (!isRecord(elicitation)) return false;
  if (isRecord(elicitation.form)) return true;
  return elicitation.form === undefined && elicitation.url === undefined;
}

/**
 * Actions whose tool does no writes before its confirmation gate, and that are not sent with
 * an idempotency_key (whose pending result commits with the retry record and must replay the
 * pending handle rather than execute inline).
 */
function inlineApprovalSafe(toolName: string, args: Record<string, unknown>): boolean {
  if (!INLINE_APPROVAL_TOOLS.has(toolName)) return false;
  if (Object.hasOwn(args, 'idempotency_key')) return false;
  if (toolName !== 'curio_set_governance') return true;
  // Mixed governance updates write the other flags before reaching the public-link gate, so a
  // retry would repeat those writes; only a public-link-only call is safe inline.
  return (
    args.public === true &&
    args.agent_proposal_lock === undefined &&
    args.agent_share_lock === undefined &&
    args.forking_disabled === undefined &&
    args.max_versions === undefined &&
    args.truncate === undefined &&
    args.expected_versions === undefined
  );
}

/** Parse a retried request's inputResponses for the HL-2 confirmation key. */
function approvalOutcomeFromResponses(responses: Record<string, unknown> | undefined): ModernApprovalOutcome {
  const view = inputResponse(responses, APPROVAL_INPUT_KEY);
  if (view.kind !== 'elicit') return 'fallback';
  if (view.action === 'decline' || view.action === 'cancel') return 'denied';
  const parsed = approvalDecisionSchema.safeParse(view.content);
  if (!parsed.success) return 'fallback';
  return parsed.data.decision === 'allow' ? 'approved' : 'denied';
}

function invalidRequestState(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid or expired requestState', {
    reason: 'invalid_request_state',
  });
}

export function createModernApprovals(deps: McpDeps, actor: Actor, parsedBody: unknown): ModernApprovals {
  const binding = readToolCallBinding(parsedBody);
  const userId = actor.userId;
  const credential = credentialIdentity(actor);
  const bindingValid = binding !== null && userId !== null && credential.length > 0;
  const bindValue = bindingValid
    ? `${userId}\0${credential}\0tools/call\0${binding.tool}\0${binding.argsHash}`
    : 'invalid';
  const codec = createRequestStateCodec<unknown>({
    key: deriveApprovalStateKey(deps.config.sessionSecret),
    ttlSeconds: APPROVAL_STATE_TTL_SECONDS,
    bind: () => bindValue,
  });

  const verifyStatePayload = (payload: unknown): ApprovalState => {
    if (!bindingValid || !binding || !userId) throw new Error('invalid');
    const parsed = approvalStateSchema.safeParse(payload);
    if (!parsed.success) throw new Error('invalid');
    const state = parsed.data;
    if (
      state.uid !== userId ||
      state.cred !== credential ||
      state.tool !== binding.tool ||
      state.args !== binding.argsHash ||
      state.exp <= Date.now()
    ) {
      throw new Error('invalid');
    }
    return state;
  };

  const resumeState = (input: ModernApprovalCall): ApprovalState | undefined => {
    const raw = input.ctx.mcpReq.requestState<unknown>();
    if (raw === undefined) return undefined;
    const state = verifyStatePayload(raw);
    if (
      !binding ||
      input.name !== binding.tool ||
      sha256(canonicalConfirmationJson(input.args ?? {})) !== binding.argsHash
    ) {
      throw invalidRequestState();
    }
    return state;
  };

  return {
    async verifyRequestState(state, ctx) {
      const decoded = await codec.verify(state, ctx);
      return verifyStatePayload(decoded);
    },

    async callTool(input) {
      const state = resumeState(input);
      const declaresElicitation = declaresFormElicitation(input.ctx.mcpReq.envelope);

      if (state) {
        const outcome: ModernApprovalOutcome = declaresElicitation
          ? approvalOutcomeFromResponses(input.ctx.mcpReq.inputResponses)
          : 'fallback';
        const context: ModernApprovalContext = {
          mode: 'resume',
          pendingId: state.action,
          issuedAt: state.iat,
          outcome,
        };
        return {
          kind: 'complete',
          result: await deps.confirmations.runWithModernApproval(context, input.run),
        };
      }

      // Without a stable credential identity no signed requestState can bind the retry, so
      // fall through to the normal confirmation URL instead of queueing a doomed suspension.
      const suspend =
        bindingValid && declaresElicitation && inlineApprovalSafe(input.name, input.args ?? {});
      const run = suspend
        ? deps.confirmations.runWithModernApproval({ mode: 'suspend' }, input.run)
        : input.run();
      try {
        return { kind: 'complete', result: await run };
      } catch (error) {
        if (!(error instanceof ConfirmationSuspendedError)) throw error;
        if (!bindingValid || !binding || !userId) throw invalidRequestState();
        const issuedAt = Date.now();
        const payload: ApprovalState = {
          v: 1,
          action: error.suspension.pending.id,
          uid: userId,
          cred: credential,
          tool: binding.tool,
          args: binding.argsHash,
          iat: issuedAt,
          exp: Math.min(issuedAt + APPROVAL_STATE_TTL_MS, error.suspension.pending.expires_at),
        };
        const requestState = await codec.mint(payload, input.ctx);
        const elicitation = error.suspension.elicitation;
        return {
          kind: 'input_required',
          result: inputRequired({
            inputRequests: {
              [APPROVAL_INPUT_KEY]: inputRequired.elicit({
                message: elicitation.message,
                requestedSchema: elicitation.requestedSchema,
              }),
            },
            requestState,
          }),
        };
      }
    },
  };
}

/**
 * Human confirmation of agent actions (HL-2, HL-3, HL-4).
 *
 * An agent call that is policy-gated does not execute immediately: it records a
 * `pending_actions` row (24h TTL, human-readable code), notifies the acting user, and
 * returns a confirmation URL. Approving executes the queued action through the same service
 * layer as a human request would.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { generateConfirmationCode, type Capability, type Role } from '@curio/shared';
import type { Actor } from '../context.js';
import type { Artifact, PendingAction, PendingActionKind } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import { uuid } from './crypto.js';
import type { EmailService } from './email.js';
import { ServiceError, accessDenied, invalidRequest, notFound } from './errors.js';
import { checkRateLimit, RATE_LIMITS, type RateLimiter } from '../middleware/rateLimit.js';
import type { PolicyService } from './policy.js';
import type { CurioIdentityPlugin } from '../auth/plugins/types.js';
import { safeEqualHex } from './crypto.js';

export const PENDING_TTL_MS = 24 * 3600 * 1000;

/** Largest privilege delta shown/queued per confirmation (the rest is counted as truncated). */
export const MAX_PENDING_PRIVILEGE_ENTRIES = 50;

/** Shared `connectorToolRefSchema` upper bound; never silently drop a valid declared tool. */
export const MAX_CONNECTOR_TOOL_REF_LENGTH = 200;

type CanonicalJson =
  | null
  | boolean
  | number
  | string
  | readonly CanonicalJson[]
  | { readonly [key: string]: CanonicalJson };

/**
 * Canonical form of a queued payload for HL-2 deduplication: object keys are sorted and
 * primitive arrays are order-insensitive, so two requests that ask for exactly the same thing
 * compare equal even when an agent lists emails or capabilities in a different order.
 */
function canonicalPendingPayload(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** Canonical JSON used for HL-2 payload equality; also binds inline approval state to arguments. */
export function canonicalConfirmationJson(value: unknown): string {
  return canonicalPendingPayload(value);
}

function canonicalize(value: unknown): CanonicalJson {
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalize(item));
    if (items.every((item) => item === null || typeof item !== 'object')) {
      return [...items].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    }
    return items;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  // Payloads come from validated tool input; anything JSON cannot represent (undefined, a
  // function) is recorded as null on both sides of the comparison instead of silently
  // differing between the request and its stored row.
  if (typeof value !== 'object') return null;
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([key, item]) => [key, canonicalize(item)] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(entries);
}

export interface PendingDecision {
  id: string;
  confirmation_url: string;
  code: string;
  expires_at: number;
}

export interface PendingRequest {
  actor: Actor;
  kind: PendingActionKind;
  artifact: Artifact;
  summary: string;
  payload: Record<string, unknown>;
}

/**
 * Called by services before a gated action. Returns a pending decision when confirmation is
 * required (action not executed), or null when policy permits immediate execution.
 *
 * `preflight`/`stage`/`resume` let an idempotent caller split that call around its write
 * transaction: `preflight` answers whether a human is needed (and enforces HL-4) without
 * writing anything, `stage` records the pending row inside the caller's transaction, and
 * `resume` notifies/prompts only after that transaction committed. The split keeps write
 * transactions away from SMTP, plugin notifications and inline elicitation (which waits on
 * a human), while a retry can still find one pending action per request.
 */
export interface PendingGate {
  (request: PendingRequest): Promise<PendingDecision | null>;
  preflight?: (request: PendingRequest) => Promise<boolean>;
  stage?: (request: PendingRequest, tx: Repo) => Promise<PendingDecision | null>;
  resume?: (request: PendingRequest, pending: PendingDecision) => Promise<PendingDecision | null>;
  /** True while a modern multi-round-trip call is re-applying a verified inline answer. */
  resumingInline?: () => boolean;
}

export interface ConfirmationServiceDeps {
  repo: Repo;
  policy: PolicyService;
  email: EmailService;
  limiter: RateLimiter;
  logger: Logger;
  baseUrl: string;
  /** Active identity plugin; delivers HL-2 notices when SMTP is disabled (AUTH-6). */
  identityPlugin?: CurioIdentityPlugin | null;
  /** Lower-cased MCP host names allowed to approve inline; null = any host with the capability. */
  elicitationClientAllowlist?: string[] | null;
}

/** Inline confirmation through MCP elicitation (AI-9). */
export interface ElicitationRequest {
  message: string;
  requestedSchema: {
    type: 'object';
    properties: Record<
      string,
      { type: 'string'; enum?: string[]; description?: string }
    >;
    required?: string[];
  };
}

export interface ElicitationResult {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, unknown>;
}

export type Elicitor = (request: ElicitationRequest) => Promise<ElicitationResult>;

/** Modern 2026-07-28 multi-round-trip confirmation context (AI-9). */
export type ModernApprovalOutcome = 'approved' | 'denied' | 'fallback';

export type ModernApprovalContext =
  | { mode: 'suspend' }
  | {
      mode: 'resume';
      pendingId: string;
      /** When the first round issued the prompt (ms epoch), for response_ms. */
      issuedAt: number;
      outcome: ModernApprovalOutcome;
    };

export interface ConfirmationSuspension {
  request: PendingRequest;
  pending: PendingDecision;
  elicitation: ElicitationRequest;
}

/**
 * Unwinds a modern tool call that suspended on a queued HL-2 confirmation so the MCP
 * handler can answer `input_required` instead of treating the call as a tool error.
 */
export class ConfirmationSuspendedError extends Error {
  constructor(readonly suspension: ConfirmationSuspension) {
    super('confirmation_suspended');
    this.name = 'ConfirmationSuspendedError';
  }
}

export interface PendingActionView {
  id: string;
  kind: string;
  artifact_id: string | null;
  artifact_slug: string | null;
  artifact_title: string | null;
  code: string;
  requested_by: string | null;
  requester_email: string | null;
  token_name: string | null;
  summary: string;
  payload: Record<string, unknown>;
  /** Exact additions carried by this queued change; proposals/pending edits never add any. */
  privilege_changes: PendingPrivilegeChange;
  expires_at: number;
  resolved_at: number | null;
  resolution: string | null;
}

/** One grant the queued action would add (share actions only). */
export interface PendingGrantAddition {
  principal: string;
  principal_kind: 'email' | 'group';
  role: Role;
}

/**
 * The authoritative privilege delta of a queued action, read from the payload recorded when it
 * was queued. Capability additions and connector tools are what the approved version will
 * actually declare; grant additions are who it will actually invite. Text stays bounded.
 */
export interface PendingPrivilegeChange {
  kind: PendingActionKind;
  /** True when approving this action changes who or what can reach the artifact. */
  changes_access: boolean;
  added_capabilities: Capability[];
  added_connector_tools: string[];
  /** False when the queued row predates exact connector-tool deltas (older payload). */
  added_connector_tools_known: boolean;
  /** Full connector-tool set recorded on the request, shown only to explain an older payload. */
  declared_connector_tools: string[];
  grants: PendingGrantAddition[];
  /** True when a list above was cut at `MAX_PENDING_PRIVILEGE_ENTRIES`. */
  truncated: boolean;
}

export type Executor = (action: PendingAction) => Promise<{ summary: string; details?: Record<string, unknown> }>;

/** Request metadata the approve and deny routes must forward for passwordless (plugin) actors. */
export interface DecisionContext {
  /** `Sec-Fetch-Site` request header (`same-origin` for a browser fetch from the SPA). */
  secFetchSite?: string | null;
  /** Human-readable `pending_actions.code`, required under cookie-less plugin auth. */
  code?: string | null;
}

export class ConfirmationService {
  /** Executors registered by the owning services (share, public link, delete, capability). */
  private readonly executors = new Map<PendingActionKind, Executor>();

  /** Request-scoped elicitor, set by the MCP tool handler when the client supports it. */
  private readonly elicitorStorage = new AsyncLocalStorage<Elicitor>();

  /** Request-scoped modern inline approval context (suspend on round 1, resume on retry). */
  private readonly modernApprovalStorage = new AsyncLocalStorage<ModernApprovalContext>();

  /**
   * Decisions that reused an already-open action. Only the request that queued a row audits,
   * prompts and mails it, so `resume` and the inline prompt must not repeat that work.
   */
  private readonly reusedDecisions = new WeakSet<PendingDecision>();

  /** Run one MCP tool call with inline elicitation available to the HL-2 gate. */
  runWithElicitor<T>(elicitor: Elicitor, fn: () => Promise<T>): Promise<T> {
    return this.elicitorStorage.run(elicitor, fn);
  }

  /** Run one modern MCP tool call with multi-round-trip confirmation available to the gate. */
  runWithModernApproval<T>(context: ModernApprovalContext, fn: () => Promise<T>): Promise<T> {
    return this.modernApprovalStorage.run(context, fn);
  }

  constructor(private readonly deps: ConfirmationServiceDeps) {}

  setIdentityPlugin(plugin: CurioIdentityPlugin | null): void {
    this.deps.identityPlugin = plugin;
  }

  registerExecutor(kind: PendingActionKind, executor: Executor): void {
    this.executors.set(kind, executor);
  }

  /**
   * Decide whether an agent action needs confirmation.
   *
   * Share: `POLICY_AGENT_SHARE_CONFIRMATION=all` → always; `external` → only when a target
   * domain differs from the actor's; `off` → only when `agent_share_lock` is set.
   * Public links always confirm; delete confirms when other grantees exist; privileged
   * capabilities on a shared artifact confirm (HL-2, RT-5). An identical still-open
   * confirmation is reused rather than queued twice.
   */
  gate: PendingGate = Object.assign(
    async (request: PendingRequest): Promise<PendingDecision | null> => {
      if (request.actor.via !== 'agent') return null;
      const modern = this.modernApprovalStorage.getStore();
      if (modern?.mode === 'resume') return this.resumeModernInline(request, modern);
      if (!(await this.confirmationRequired(request))) return null;

      // AI-9: ask inline first when the MCP client supports elicitation. The queued action is
      // still recorded, then resolved with the inline decision.
      const elicitor = this.elicitorStorage.getStore();
      if (elicitor) {
        const hostMayElicit = this.hostMayElicit(request);
        if (!hostMayElicit) {
          // O-17: this host is not trusted to answer inline; queue for the web/email path instead.
          this.deps.logger.info('confirmation_elicitation_skipped', {
            client: request.actor.clientName,
            kind: request.kind,
          });
        }
        if (hostMayElicit) {
          const { decision, reused } = await this.create(request, { notify: false });
          // A duplicate of an already-queued action was prompted the first time; asking again
          // would let one action consume two answers.
          return reused ? decision : this.promptInline(request, decision);
        }
      } else if (modern?.mode === 'suspend' && this.hostMayElicit(request)) {
        // Modern multi-round-trip flow: queue the action, then suspend so the handler can
        // return `input_required` with the same prompt and a signed requestState. No email
        // is sent, matching legacy inline behaviour; the action stays in the web Inbox.
        const { decision, reused } = await this.create(request, { notify: false });
        // A duplicate of an already-queued action was prompted the first time; do not prompt
        // again (a replay must never queue a second action or consume two answers).
        if (reused) return decision;
        throw new ConfirmationSuspendedError({
          request,
          pending: decision,
          elicitation: confirmationElicitationRequest(request, decision),
        });
      }
      return (await this.create(request)).decision;
    },
    {
      resumingInline: (): boolean => this.modernApprovalStorage.getStore()?.mode === 'resume',
      /**
       * HL-4 preflight for idempotent callers: it enforces the per-token/per-artifact limits
       * (and audits a trip) before any write transaction opens, and reports whether a human
       * confirmation is actually required. A retry that already found its record never calls
       * this, so retries do not consume the rate limit again.
       */
      preflight: async (request: PendingRequest): Promise<boolean> => {
        if (request.actor.via !== 'agent') return false;
        if (!(await this.confirmationRequired(request))) return false;
        await this.enforceRateLimits(request.actor, request.artifact);
        return true;
      },
      /**
       * Record the pending action inside the caller's write transaction, without notifying or
       * prompting, so a concurrent retry can never queue a second action for the same key.
       * Returns null when current policy no longer requires confirmation.
       */
      stage: async (request: PendingRequest, tx: Repo): Promise<PendingDecision | null> => {
        if (request.actor.via !== 'agent') return null;
        if (!(await this.confirmationRequired(request))) return null;
        const { decision } = await this.create(request, { notify: false, audit: false, tx });
        return decision;
      },
      /**
       * Finish a staged action after the caller committed: ask inline when the host supports
       * it, otherwise send the email/plugin notice. Returns null on an inline approval (the
       * caller executes now), the pending decision on a web/email fallback, and throws when
       * the human declined inline.
       */
      resume: async (request: PendingRequest, pending: PendingDecision): Promise<PendingDecision | null> => {
        // A reused row was audited and noticed by the request that queued it.
        if (this.reusedDecisions.delete(pending)) return pending;
        // The staged row skipped its audit (it may not write inside the caller's transaction),
        // so record `confirmation.requested` before asking anyone.
        await this.auditRequested(request, pending);
        const outcome = await this.promptInline(request, pending);
        if (outcome === null) return null;
        await this.notifyPending(request, pending);
        return pending;
      },
    },
  );

  /** Whether this MCP host may answer HL-2 inline (allowlist, if configured). */
  private hostMayElicit(request: PendingRequest): boolean {
    const hostName = request.actor.clientName?.trim().toLowerCase() ?? '';
    const allowlist = this.deps.elicitationClientAllowlist ?? null;
    return allowlist === null || (hostName.length > 0 && allowlist.includes(hostName));
  }

  /**
   * Re-apply an inline answer carried by a modern retry. Everything the tool path computed
   * (authorization, policy, payload) is checked again before the answer is used; a missing
   * or malformed answer falls back to the still-open confirmation URL.
   */
  private async resumeModernInline(
    request: PendingRequest,
    resume: Extract<ModernApprovalContext, { mode: 'resume' }>,
  ): Promise<PendingDecision | null> {
    const now = Date.now();
    const action = await this.deps.repo.findPendingActionById(resume.pendingId);
    const pending: PendingDecision = {
      id: action?.id ?? resume.pendingId,
      confirmation_url: `${this.deps.baseUrl}/confirm/${action?.id ?? resume.pendingId}`,
      code: action?.code ?? '',
      expires_at: action?.expiresAt ?? 0,
    };
    if (!action || action.resolvedAt !== null || action.expiresAt <= now) {
      throw await this.lostDecisionError(request, pending);
    }
    if (
      action.requestedBy !== request.actor.userId ||
      action.artifactId !== request.artifact.id ||
      action.kind !== request.kind ||
      canonicalPendingPayload(action.payload) !==
        canonicalPendingPayload({ ...request.payload, summary: request.summary })
    ) {
      throw this.mismatchedConfirmationError(request, pending);
    }
    // Policy/content/access changed so this request is no longer gated: fail closed rather
    // than executing (or denying) on an answer for an older request.
    if (!(await this.confirmationRequired(request))) {
      throw this.mismatchedConfirmationError(request, pending);
    }
    // A host removed from the allowlist since the prompt gets the URL fallback, not execution.
    if (!this.hostMayElicit(request)) return pending;
    if (resume.outcome === 'fallback') return pending;
    const approvalPath = {
      channel: 'mcp_elicitation' as const,
      client: request.actor.clientName,
      client_session_id: request.actor.clientSessionId,
      // Measured from when the first round issued the prompt, matching the legacy inline row.
      response_ms: Math.max(0, Date.now() - resume.issuedAt),
    };
    return this.settleInlineDecision(request, pending, resume.outcome, approvalPath);
  }

  private mismatchedConfirmationError(request: PendingRequest, pending: PendingDecision): ServiceError {
    return new ServiceError(
      409,
      'confirmation_conflict',
      'This confirmation no longer matches the current request. Nothing was executed.',
      { confirmation_id: pending.id, kind: request.kind },
    );
  }

  /**
   * Ask the connected MCP host (when it supports elicitation); null means "the human approved
   * inline, execute once", a decision means "fall back to the web/email path", and a denial
   * throws after the pending row is resolved as denied.
   */
  private async promptInline(request: PendingRequest, pending: PendingDecision): Promise<PendingDecision | null> {
    const elicitor = this.elicitorStorage.getStore();
    if (!elicitor || !this.hostMayElicit(request)) return pending;
    const askedAt = Date.now();
    const outcome = await this.elicit(elicitor, request, pending);
    // Who answered and how fast: an auto-accepting host shows up as a sub-second approval
    // from the same client name, which operators can alert on or allowlist away.
    const approvalPath = {
      channel: 'mcp_elicitation' as const,
      client: request.actor.clientName,
      client_session_id: request.actor.clientSessionId,
      response_ms: Date.now() - askedAt,
    };
    return this.settleInlineDecision(request, pending, outcome ?? 'fallback', approvalPath);
  }

  /** Claim, audit and either allow one execution (null) or raise the legacy denial error. */
  private async settleInlineDecision(
    request: PendingRequest,
    pending: PendingDecision,
    outcome: ModernApprovalOutcome,
    approvalPath: {
      channel: 'mcp_elicitation';
      client: string;
      client_session_id: string | null;
      response_ms: number;
    },
  ): Promise<PendingDecision | null> {
    if (outcome === 'approved') {
      // The inline answer is only authoritative if it wins the same conditional update as the
      // web approve/deny routes and the expiry sweep. If a human already denied, approved or
      // the row expired, nothing may execute on the strength of this answer.
      if (!(await this.claimDecision(request, pending, 'approved'))) {
        throw await this.lostDecisionError(request, pending);
      }
      await recordAudit(this.deps.repo, {
        ts: Date.now(),
        actorType: 'agent',
        actorId: request.actor.userId,
        action: 'confirmation.elicited_approved',
        artifactId: request.artifact.id,
        details: { kind: request.kind, code: pending.code, summary: request.summary, ...approvalPath },
      });
      // Returning null means "policy permits immediate execution" — the caller runs the
      // action once; the executor must not also run for an inline approval.
      return null;
    }
    if (outcome === 'denied') {
      if (!(await this.claimDecision(request, pending, 'denied'))) {
        throw await this.lostDecisionError(request, pending);
      }
      await recordAudit(this.deps.repo, {
        ts: Date.now(),
        actorType: 'agent',
        actorId: request.actor.userId,
        action: 'confirmation.elicited_denied',
        artifactId: request.artifact.id,
        details: { kind: request.kind, code: pending.code, summary: request.summary, ...approvalPath },
      });
      throw new ServiceError(
        403,
        'confirmation_denied',
        `The user declined: ${request.summary}. Nothing was changed.`,
        { confirmation_id: pending.id, kind: request.kind },
      );
    }
    // Elicitation failed, timed out, or was malformed → email/web fallback.
    return pending;
  }

  /**
   * Win the single conditional resolution for a pending action, or observe that another
   * decider (web approve/deny, the expiry sweep, or a racing inline answer) got there first.
   * The winner is the only caller allowed to execute or to write the decision audit row.
   */
  private async claimDecision(
    request: PendingRequest,
    pending: PendingDecision,
    decision: 'approved' | 'denied',
  ): Promise<boolean> {
    const claimed = await this.deps.repo.resolvePendingAction(
      pending.id,
      decision,
      request.actor.userId as string,
      Date.now(),
    );
    if (claimed) return true;
    // Operational visibility without the confirmation code or any artifact payload.
    this.deps.logger.warn('confirmation_decision_lost', {
      kind: request.kind,
      confirmation_id: pending.id,
    });
    return false;
  }

  /**
   * Fail closed after losing the resolution race: report the decision that actually won so a
   * stale inline answer can never approve, deny or re-execute a queued action.
   */
  private async lostDecisionError(request: PendingRequest, pending: PendingDecision): Promise<ServiceError> {
    const current = await this.deps.repo.findPendingActionById(pending.id);
    if (!current) {
      return new ServiceError(
        409,
        'confirmation_conflict',
        'This confirmation no longer exists. Nothing was executed.',
        { confirmation_id: pending.id, kind: request.kind },
      );
    }
    if (current.resolution === 'denied') {
      return new ServiceError(
        403,
        'confirmation_denied',
        `The user declined: ${request.summary}. Nothing was changed.`,
        { confirmation_id: pending.id, kind: request.kind },
      );
    }
    if (current.resolution === 'expired' || current.expiresAt <= Date.now()) {
      return new ServiceError(
        400,
        'confirmation_expired',
        'This confirmation expired. Ask the agent to request it again.',
        { confirmation_id: pending.id, kind: request.kind },
      );
    }
    return new ServiceError(
      409,
      'confirmation_conflict',
      'This confirmation was already approved by another request. Nothing was executed here.',
      { confirmation_id: pending.id, kind: request.kind },
    );
  }

  /** Whether policy requires human confirmation for this request (HL-2, HL-3). */
  private async confirmationRequired(request: PendingRequest): Promise<boolean> {
    const policy = await this.deps.policy.get();
    const { kind, artifact, actor } = request;
    if (kind === 'share') {
      const emails = Array.isArray(request.payload.emails) ? (request.payload.emails as string[]) : [];
      const groups = Array.isArray(request.payload.groups) ? (request.payload.groups as string[]) : [];
      const actorDomain = actor.email?.split('@')[1]?.toLowerCase() ?? '';
      const hasExternal = emails.some((email) => (email.split('@')[1]?.toLowerCase() ?? '') !== actorDomain);
      const mode = policy.POLICY_AGENT_SHARE_CONFIRMATION;
      if (mode === 'all') return true;
      if (mode === 'external') {
        if (hasExternal) return true;
        for (const groupName of groups) {
          if (await this.groupNeedsExternalConfirmation(groupName, actorDomain)) return true;
        }
        return false;
      }
      return artifact.agentShareLock;
    }
    if (kind === 'public_link') return true;
    if (kind === 'delete' || kind === 'capability') {
      const grantees = await this.deps.repo.countGrants(artifact.id, ['active', 'pending']);
      return grantees > 0;
    }
    return false;
  }

  private async groupNeedsExternalConfirmation(groupName: string, actorDomain: string): Promise<boolean> {
    const group = await this.deps.repo.findGroupByName(groupName);
    if (!group) return true;
    const members = await this.deps.repo.listGroupMembers(group.id);
    if (members.length === 0) return true;
    for (const member of members) {
      const user = await this.deps.repo.findUserById(member.userId);
      if (!user || (user.email.split('@')[1]?.toLowerCase() ?? '') !== actorDomain) return true;
    }
    return false;
  }

  /** Ask the connected MCP host; null means "fall back to the email/web confirmation". */
  private async elicit(
    elicitor: Elicitor,
    request: PendingRequest,
    pending: PendingDecision,
  ): Promise<'approved' | 'denied' | null> {
    try {
      const result = await elicitor(confirmationElicitationRequest(request, pending));
      if (result.action === 'cancel') return 'denied';
      const decision =
        typeof result.content?.decision === 'string'
          ? result.content.decision
          : result.action === 'accept'
            ? 'allow'
            : 'deny';
      return decision === 'allow' ? 'approved' : 'denied';
    } catch {
      return null;
    }
  }

  /**
   * Queue a pending action, or reuse the identical one that is still open.
   *
   * The returned `reused` flag tells the caller that this request must not audit, prompt or
   * mail again: the request that queued the row already did. Matching covers the same
   * artifact, kind, requester and canonical payload, so an agent that retries a gated
   * capability update, public-link toggle, delete or share with a fresh idempotency key finds
   * the original confirmation instead of flooding the owner with duplicates.
   */
  private async create(
    request: PendingRequest,
    options: { notify?: boolean; audit?: boolean; tx?: Repo } = {},
  ): Promise<{ decision: PendingDecision; reused: boolean }> {
    const actor = request.actor;
    if (!actor.userId) throw accessDenied();
    const repo = options.tx ?? this.deps.repo;
    // A staged action is rate-limited by `preflight` before the caller's transaction opens;
    // enforcing here again would audit inside that transaction (nested transactions are not
    // supported) and charge a retry twice. A duplicate still spends its HL-4 budget, so an
    // agent cannot use identical retries to keep a rate limit from ever tripping.
    if (!options.tx) await this.enforceRateLimits(actor, request.artifact);

    const duplicate = await this.findOpenDuplicate(request, repo);
    if (duplicate) {
      const decision: PendingDecision = {
        id: duplicate.id,
        confirmation_url: `${this.deps.baseUrl}/confirm/${duplicate.id}`,
        code: duplicate.code,
        expires_at: duplicate.expiresAt,
      };
      this.reusedDecisions.add(decision);
      return { decision, reused: true };
    }

    const now = Date.now();
    const action: PendingAction = {
      id: uuid(),
      kind: request.kind,
      artifactId: request.artifact.id,
      payload: { ...request.payload, summary: request.summary },
      code: generateConfirmationCode(),
      requestedBy: actor.userId,
      tokenId: actor.tokenId,
      expiresAt: now + PENDING_TTL_MS,
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
    };
    await (options.tx ?? this.deps.repo).insertPendingAction(action);

    const decision: PendingDecision = {
      id: action.id,
      confirmation_url: `${this.deps.baseUrl}/confirm/${action.id}`,
      code: action.code,
      expires_at: action.expiresAt,
    };
    if (options.audit !== false) await this.auditRequested(request, decision);
    if (options.notify !== false) await this.notifyPending(request, decision);
    return { decision, reused: false };
  }

  /** The identical open confirmation for this request, if one is still pending (HL-2). */
  private async findOpenDuplicate(request: PendingRequest, repo: Repo): Promise<PendingAction | undefined> {
    const userId = request.actor.userId;
    if (!userId) return undefined;
    const now = Date.now();
    const open = (await repo.listPendingActionsForUser(userId)).filter(
      (action) =>
        action.artifactId === request.artifact.id &&
        action.kind === request.kind &&
        action.resolvedAt === null &&
        action.expiresAt > now,
    );
    if (open.length === 0) return undefined;
    const wanted = canonicalPendingPayload({ ...request.payload, summary: request.summary });
    return open.find((action) => canonicalPendingPayload(action.payload) === wanted);
  }

  /** Append the HL-2 `confirmation.requested` audit row (never inside a write transaction). */
  private async auditRequested(request: PendingRequest, pending: PendingDecision): Promise<void> {
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: 'agent',
      actorId: request.actor.userId,
      action: 'confirmation.requested',
      artifactId: request.artifact.id,
      ip: request.actor.ip,
      details: {
        kind: request.kind,
        code: pending.code,
        summary: request.summary,
        token: request.actor.tokenName,
      },
    });
  }

  /** Email/plugin notice for a queued action; both channels redact artifacts and tokens. */
  private async notifyPending(request: PendingRequest, pending: PendingDecision): Promise<void> {
    const actor = request.actor;
    if (!actor.user) return;
    if (this.deps.email.enabled) {
      try {
        await this.deps.email.send(
          this.deps.email.pendingConfirmation({
            to: actor.user.email,
            confirmationUrl: pending.confirmation_url,
            code: pending.code,
            summary: request.summary,
            expiresAt: pending.expires_at,
          }),
        );
      } catch (error) {
        this.deps.logger.warn('confirmation_email_failed', { message: (error as Error).message });
      }
      return;
    }
    if (!this.deps.identityPlugin?.notify) return;
    try {
      await this.deps.identityPlugin.notify({
        kind: 'confirmation',
        toEmail: actor.user.email,
        subject: 'Approve a Curio agent action',
        summary: request.summary,
        url: pending.confirmation_url,
        code: pending.code,
      });
    } catch (error) {
      this.deps.logger.warn('confirmation_plugin_notify_failed', { message: (error as Error).message });
    }
  }

  /**
   * HL-4: rate-limit pending-action creation per credential and per artifact. A tripped
   * limit throws `429` — returning "no decision" would let the caller fall through to
   * immediate execution, which is exactly the bypass this gate exists to prevent.
   */
  private async enforceRateLimits(actor: Actor, artifact: Artifact): Promise<void> {
    const tokenDenied = checkRateLimit(
      this.deps.limiter,
      RATE_LIMITS.pendingActionToken,
      actor.tokenId ?? actor.userId ?? 'anonymous',
    );
    const artifactDenied = checkRateLimit(
      this.deps.limiter,
      RATE_LIMITS.pendingActionArtifact,
      artifact.id,
    );
    const denial = tokenDenied ?? artifactDenied;
    if (!denial) return;
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: 'agent',
      actorId: actor.userId,
      action: 'confirmation.rate_limited',
      artifactId: artifact.id,
      ip: actor.ip,
      details: { rule: denial.rule, limit: denial.limit },
    });
    const subject = denial.rule === RATE_LIMITS.pendingActionArtifact.namespace ? 'artifact' : 'token';
    throw new ServiceError(
      429,
      'rate_limited',
      `Too many confirmation requests for this ${subject} (limit ${denial.limit} per hour). Nothing was executed; retry in ${denial.retryAfterSeconds}s, or ask the owner to review the pending actions first.`,
      { retry_after: denial.retryAfterSeconds, rule: denial.rule, limit: denial.limit },
    );
  }

  private async toView(action: PendingAction): Promise<PendingActionView> {
    const artifact = action.artifactId ? await this.deps.repo.findArtifactById(action.artifactId, { includeDeleted: true }) : undefined;
    const requester = await this.deps.repo.findUserById(action.requestedBy);
    const token = action.tokenId ? await this.deps.repo.findTokenById(action.tokenId) : undefined;
    return {
      id: action.id,
      kind: action.kind,
      artifact_id: action.artifactId,
      artifact_slug: artifact?.slug ?? null,
      artifact_title: artifact?.title ?? null,
      code: action.code,
      requested_by: action.requestedBy,
      requester_email: requester?.email ?? null,
      token_name: token?.name ?? null,
      summary: typeof action.payload.summary === 'string' ? action.payload.summary : `${action.kind} request`,
      payload: action.payload,
      privilege_changes: pendingPrivilegeChange(action.kind, action.payload),
      expires_at: action.expiresAt,
      resolved_at: action.resolvedAt,
      resolution: action.resolution,
    };
  }

  /** Only the acting user may read their own confirmation (HL-2). */
  async get(actor: Actor, id: string): Promise<PendingActionView> {
    if (!actor.userId) throw accessDenied();
    const action = await this.deps.repo.findPendingActionById(id);
    if (!action) throw notFound('Confirmation not found.');
    if (action.requestedBy !== actor.userId) throw accessDenied();
    return this.toView(action);
  }

  async list(actor: Actor): Promise<PendingActionView[]> {
    if (!actor.userId) throw accessDenied();
    const actions = await this.deps.repo.listPendingActionsForUser(actor.userId);
    return Promise.all(actions.map((action) => this.toView(action)));
  }

  /**
   * Approve or deny atomically; the queued action runs only for the winner (HL-2). Both
   * decisions require the confirmation code under cookie-less plugin auth so a local agent
   * sharing the gateway identity can neither approve nor deny the queue.
   */
  async decide(
    actor: Actor,
    id: string,
    decision: 'approve' | 'deny',
    context: DecisionContext = {},
  ): Promise<{ ok: true; resolution: string; summary: string; details?: Record<string, unknown> }> {
    if (!actor.userId) throw accessDenied();
    // HL-2 is a human decision: an agent credential must never approve its own queue.
    if (actor.via !== 'web') {
      throw new ServiceError(
        403,
        'access_denied',
        'Confirmations can only be approved or denied from a signed-in browser session.',
      );
    }
    const action = await this.deps.repo.findPendingActionById(id);
    if (!action) throw notFound('Confirmation not found.');
    if (action.requestedBy !== actor.userId) throw accessDenied();
    this.assertPasswordlessDecision(actor, action, context);
    if (action.resolvedAt !== null) {
      throw invalidRequest(`This confirmation was already ${action.resolution ?? 'resolved'}.`);
    }
    if (action.expiresAt <= Date.now()) {
      await this.deps.repo.resolvePendingAction(id, 'expired', actor.userId, Date.now());
      throw invalidRequest('This confirmation expired. Ask the agent to request it again.');
    }

    const now = Date.now();
    const claimed = await this.deps.repo.resolvePendingAction(
      id,
      decision === 'approve' ? 'approved' : 'denied',
      actor.userId,
      now,
    );
    if (!claimed) throw invalidRequest('This confirmation was already resolved.');

    let summary = decision === 'approve' ? 'Action approved.' : 'Action denied. Nothing was changed.';
    let details: Record<string, unknown> | undefined;
    if (decision === 'approve') {
      const executor = this.executors.get(action.kind);
      if (!executor) throw invalidRequest(`No executor is registered for "${action.kind}" actions.`);
      const result = await executor(action);
      summary = result.summary;
      // Carry the same authoritative additions the confirmation showed, so the approval result
      // names exactly what was granted even when the executor's one-line summary is generic.
      details = { ...(result.details ?? {}), privilege_changes: pendingPrivilegeChange(action.kind, action.payload) };
    }

    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: 'human',
      actorId: actor.userId,
      action: decision === 'approve' ? 'confirmation.approved' : 'confirmation.denied',
      artifactId: action.artifactId,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { kind: action.kind, code: action.code },
    });

    return { ok: true, resolution: decision === 'approve' ? 'approved' : 'denied', summary, ...(details ? { details } : {}) };
  }

  /**
   * Passwordless anti-self-approval (AUTH-6, HL-2): a cookie-less plugin actor shares its
   * tailnet/gateway identity with local agents, so approve and deny both require a same-origin
   * browser context *and* the human-readable code from the pending action. Constant-time compare.
   */
  private assertPasswordlessDecision(actor: Actor, action: PendingAction, context: DecisionContext): void {
    const supplied = (context.code ?? '').trim();
    const matches = supplied.length > 0 && safeEqualHex(supplied.toUpperCase(), action.code.toUpperCase());
    // If a confirmation code is explicitly supplied on any auth mode, reject a wrong code.
    if (supplied.length > 0 && !matches) {
      throw new ServiceError(
        403,
        'invalid_confirmation_code',
        'The supplied confirmation code does not match this pending action.',
        { confirmation_id: action.id },
      );
    }
    if (actor.authSource !== 'plugin') return;
    const sameOrigin = (context.secFetchSite ?? '').trim().toLowerCase() === 'same-origin';
    if (sameOrigin && matches) return;
    throw new ServiceError(
      403,
      'confirmation_code_required',
      'Approving or denying a confirmation under gateway/plugin sign-in requires a same-origin browser request plus the confirmation code shown on the confirmation page. ' +
        'Open the confirmation URL in this browser (do not decide it from an agent) and enter the code.',
      {
        requires: ['Sec-Fetch-Site: same-origin', 'code'],
        confirmation_id: action.id,
        code_present: supplied.length > 0,
        same_origin: sameOrigin,
      },
    );
  }

  /** Sweep expired confirmations so they cannot be approved later. */
  async expireStale(): Promise<number> {
    return this.deps.repo.expirePendingActions(Date.now());
  }
}

/** The exact inline prompt shared by legacy push elicitation and the modern multi-round flow. */
function confirmationElicitationRequest(
  request: PendingRequest,
  pending: PendingDecision,
): ElicitationRequest {
  const privileges = pendingPrivilegeChange(request.kind, request.payload);
  const privilegeText = describePendingPrivilegeChange(privileges);
  return {
    message: `${request.summary}${privilegeText ? `\n\n${privilegeText}` : ''}

Approve this action? Code: ${pending.code}`,
    requestedSchema: {
      type: 'object',
      properties: {
        decision: {
          type: 'string',
          enum: ['allow', 'deny'],
          description: 'allow executes the action once; deny cancels it.',
        },
      },
      required: ['decision'],
    },
  };
}

/**
 * The exact additions of a queued action, read from its immutable payload (never inferred from
 * the artifact's later state). Used by both the web confirmation and inline elicitation, so an
 * owner sees the same authoritative delta whichever way they approve.
 */
export function pendingPrivilegeChange(
  kind: PendingActionKind,
  payload: Record<string, unknown>,
): PendingPrivilegeChange {
  const rawCapabilities = stringArray(payload.added).filter(isCapability);
  const rawAddedTools = stringArray(payload.added_connector_tools).filter((tool) => tool.length <= MAX_CONNECTOR_TOOL_REF_LENGTH);
  const addedToolsKnown = Array.isArray(payload.added_connector_tools);
  const declaredConnectorTools = stringArray(payload.connector_tools)
    .filter((tool) => tool.length <= MAX_CONNECTOR_TOOL_REF_LENGTH)
    .slice(0, MAX_PENDING_PRIVILEGE_ENTRIES);
  const addedCapabilities = rawCapabilities.slice(0, MAX_PENDING_PRIVILEGE_ENTRIES);
  const addedConnectorTools = rawAddedTools.slice(0, MAX_PENDING_PRIVILEGE_ENTRIES);
  const role = isRole(payload.role) ? payload.role : 'viewer';
  const rawEmails = stringArray(payload.emails);
  const rawGroups = stringArray(payload.groups);
  const emails = rawEmails.slice(0, MAX_PENDING_PRIVILEGE_ENTRIES);
  const groups = rawGroups.slice(0, MAX_PENDING_PRIVILEGE_ENTRIES);
  const grants: PendingGrantAddition[] = [
    ...emails.map((principal) => ({ principal, principal_kind: 'email' as const, role })),
    ...groups.map((principal) => ({ principal, principal_kind: 'group' as const, role })),
  ].slice(0, MAX_PENDING_PRIVILEGE_ENTRIES);
  const totalGrants = rawEmails.length + rawGroups.length;
  const changes_access =
    kind === 'share'
      ? grants.length > 0
      : kind === 'capability'
        ? addedCapabilities.length > 0 ||
          (addedToolsKnown ? addedConnectorTools.length > 0 : declaredConnectorTools.length > 0)
        : kind === 'public_link' || kind === 'delete';
  return {
    kind,
    changes_access,
    added_capabilities: addedCapabilities,
    added_connector_tools: addedConnectorTools,
    added_connector_tools_known: addedToolsKnown,
    declared_connector_tools: declaredConnectorTools,
    grants,
    truncated:
      rawCapabilities.length > MAX_PENDING_PRIVILEGE_ENTRIES ||
      rawAddedTools.length > MAX_PENDING_PRIVILEGE_ENTRIES ||
      rawEmails.length > MAX_PENDING_PRIVILEGE_ENTRIES ||
      rawGroups.length > MAX_PENDING_PRIVILEGE_ENTRIES ||
      totalGrants > MAX_PENDING_PRIVILEGE_ENTRIES,
  };
}

/** Short, human-readable lines for inline elicitation; mirrors the web confirmation's list. */
export function describePendingPrivilegeChange(change: PendingPrivilegeChange): string {
  const lines: string[] = [];
  if (change.added_capabilities.length > 0) {
    lines.push(`Adds capabilities: ${change.added_capabilities.map((capability) => `"${capability}"`).join(', ')}`);
  }
  if (change.added_connector_tools.length > 0) {
    lines.push(`Adds connector tools: ${change.added_connector_tools.join(', ')}`);
  } else if (!change.added_connector_tools_known && change.declared_connector_tools.length > 0) {
    // Older queued rows did not record the exact delta. Say so, and show the declared set as
    // context rather than presenting every declared tool as a new addition.
    lines.push(
      `Connector tool additions were not recorded for this older request; it declares: ${change.declared_connector_tools.join(', ')}`,
    );
  }
  if (change.grants.length > 0) {
    lines.push(
      `Adds access for ${change.grants
        .map((grant) => `${grant.principal} (${grant.principal_kind === 'group' ? 'group' : 'email'})`)
        .join(', ')} as ${change.grants[0]?.role ?? 'viewer'}`,
    );
  }
  if (change.kind === 'public_link') lines.push('Enables a public link for anonymous viewers.');
  if (change.kind === 'delete') lines.push('Removes the artifact and access to it.');
  if (change.truncated) lines.push(`Only the first ${MAX_PENDING_PRIVILEGE_ENTRIES} additions are shown.`);
  return lines.join('\n');
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

const CAPABILITY_VALUES: ReadonlySet<string> = new Set(['downloads', 'storage', 'ai.complete', 'connectors']);

function isCapability(value: string): value is Capability {
  return CAPABILITY_VALUES.has(value);
}

const ROLE_VALUES: ReadonlySet<string> = new Set(['owner', 'editor', 'co_owner', 'contributor', 'viewer']);

function isRole(value: unknown): value is Role {
  return typeof value === 'string' && ROLE_VALUES.has(value);
}

/** Convenience for tests and MCP: typed share payload accessors. */
export function sharePayload(action: PendingAction): {
  emails: string[];
  groups: string[];
  role: Role;
  expires_in_hours?: number;
  expires_at?: string;
  /** Explicit unlimited share recorded by newer pending rows; legacy `expires_at: null` rows stay standard-window. */
  never_expires?: true;
  /** AUTH-7: delivery the agent asked for (the executor re-validates it against policy). */
  delivery?: 'magic_link' | 'sso';
} {
  const emails = Array.isArray(action.payload.emails) ? (action.payload.emails as string[]) : [];
  const groups = Array.isArray(action.payload.groups) ? (action.payload.groups as string[]) : [];
  const role = typeof action.payload.role === 'string' ? (action.payload.role as Role) : 'viewer';
  const expires_in_hours =
    typeof action.payload.expires_in_hours === 'number' ? action.payload.expires_in_hours : undefined;
  const expires_at = typeof action.payload.expires_at === 'string' ? action.payload.expires_at : undefined;
  const never_expires = action.payload.never_expires === true ? true : undefined;
  const delivery =
    action.payload.delivery === 'magic_link' || action.payload.delivery === 'sso' ? action.payload.delivery : undefined;
  return {
    emails,
    groups,
    role,
    ...(expires_in_hours !== undefined ? { expires_in_hours } : {}),
    ...(expires_at !== undefined ? { expires_at } : {}),
    ...(never_expires !== undefined ? { never_expires } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
  };
}

/**
 * REST API `/api/v1/*` (AI-8: the MCP server sits on top of these same service functions).
 *
 * Section map: identity + sessions + aliases (M2), artifacts/versions/diff/download (M3),
 * sharing/comments/confirmations (M5), tokens (M6).
 */

import { Hono, type Context } from 'hono';
import { sql } from 'drizzle-orm';
import { z, ZodError } from 'zod';
import {
  SCOPE,
  createAliasSchema,
  createArtifactSchema,
  createCommentSchema,
  aiCompleteSchema,
  connectorCallSchema,
  embedToggleSchema,
  publicNoticeToggleSchema,
  focusModeDefaultSchema,
  bulkExportSchema,
  createFolderSchema,
  createPendingEditSchema,
  exportRequestSchema,
  browserCheckQuerySchema,
  browserCheckSubmitSchema,
  createTokenSchema,
  dependencyUpsertSchema,
  forkLockSchema,
  forkSchema,
  duplicateSchema,
  preferencesUpdateSchema,
  folderGrantSchema,
  hasScope,
  idempotencyKeySchema,
  moveArtifactSchema,
  publicLinkSchema,
  restoreSchema,
  revokeRequestSchema,
  shareLockSchema,
  shareRequestSchema,
  slugSchema,
  createProposalSchema,
  mergeProposalSchema,
  proposalCheckSubmitSchema,
  proposalRenderSideSchema,
  reapplyProposalSchema,
  rejectProposalSchema,
  proposalLockSchema,
  proposalListQuerySchema,
  artifactMaxVersionsSchema,
  artifactExpirySchema,
  agentHeartbeatSchema,
  agentHeartbeatBatchSchema,
  agentProgressSchema,
  agentRunSchema,
  reactionSchema,
  activityQuerySchema,
  inboxQuerySchema,
  inboxMentionDismissSchema,
  commentThreadParamsSchema,
  templateToggleSchema,
  saveAsTemplateSchema,
  instantiateSchema,
  refreshConfigureSchema,
  pendingEditStatusSchema,
  storageQuerySchema,
  storageWriteSchema,
  tagsUpdateSchema,
  updateCommentSchema,
  updatePendingEditSchema,
  diffQuerySchema,
  getArtifactQuerySchema,
  inspectRequestSchema,
  inspectionSummariesQuerySchema,
  listQuerySchema,
  patchArtifactSchema,
  portableArchiveOptionsSchema,
  updateArtifactSchema,
  updateFolderSchema,
  type Role,
  type Scope,
} from '@curio/shared';
import type { Actor, AppEnv } from '../context.js';
import type { AppConfig } from '../config.js';
import type { Repo } from '../db/repo.js';
import { recordAudit } from '../services/audit.js';
import type { AuthService } from '../services/auth.js';
import type { EmailService } from '../services/email.js';
import type { Logger } from '../logger.js';
import { clientIp } from '../middleware/auth.js';
import type { ArtifactService } from '../services/artifacts.js';
import { artifactCountsForActor, loadArtifactVersionMetadataForRead } from '../services/artifacts/reads.js';
import { ServiceError, authenticationRequired, invalidRequest } from '../services/errors.js';
import { cacheHeaders, attachmentHeaders, ifNoneMatchMatches } from '../middleware/security.js';
import { buildRenderDocument, cleanAssetIds } from '../services/render.js';
import { loadThumbnailRenderDocs, loadViewerDescriptor, parseViewerVersion } from '../services/viewerDescriptor.js';
import type { SharingService } from '../services/sharing.js';
import type { CommentService } from '../services/comments.js';
import type { ConfirmationService } from '../services/confirmations.js';
import type { TokenService } from '../services/tokens.js';
import type { FolderService } from '../services/folders.js';
import type { StorageService } from '../services/storage.js';
import type { CollabService } from '../services/collab.js';
import { assertCan, resolveAccess } from '../services/sharing.js';
import type { PendingEditService } from '../services/pendingEdits.js';
import type { AssetService } from '../services/assets.js';
import type { ExportService } from '../services/export.js';
import { checkRateLimit, RATE_LIMITS, type RateLimiter } from '../middleware/rateLimit.js';
import type { PolicyService } from '../services/policy.js';
import type { AiCompleteService } from '../services/aiComplete.js';
import type { ConnectorService } from '../services/connectors.js';
import type { ProposalService } from '../services/proposals.js';
import type { ActivityService } from '../services/activity.js';
import type { BacklinkService } from '../services/backlinks.js';
import type { RefreshService } from '../services/refresh.js';
import { AGENT_ONLINE_TTL_MS, type AgentRegistry } from '../services/agentRegistry.js';
import type { AgentInboxService } from '../services/agentInbox.js';
import type { ReviewInboxService } from '../services/reviewInbox.js';
import type { BrowserCheckService } from '../services/browserChecks.js';
import type { InspectionService } from '../services/inspection.js';
import type { DependencyService } from '../services/dependencies.js';
import type { WorkLaneGate } from '../services/workLimits.js';
import { PortableService } from '../services/portable.js';
import { proposalReviewPath } from '../services/proposalLinks.js';
import { SubscriberLimitError, type Broker, type UserInboxEvent } from '../services/broker.js';
import {
  DEFAULT_SSE_KEEPALIVE_MS,
  SSE_LIMIT_RETRY_AFTER_SECONDS,
  SSE_MAX_QUEUE,
  SSE_SHUTDOWN_RETRY_MS,
  SSE_SUBSCRIBER_LIMITS,
  jitteredKeepaliveMs,
} from './events.js';
import type { ReadinessGate } from './health.js';
import { streamSSE } from 'hono/streaming';

export interface ApiDeps {
  config: AppConfig;
  repo: Repo;
  auth: AuthService;
  email: EmailService;
  artifacts: ArtifactService;
  sharing: SharingService;
  comments: CommentService;
  confirmations: ConfirmationService;
  tokens: TokenService;
  folders: FolderService;
  storage: StorageService;
  collab: CollabService;
  pendingEdits: PendingEditService;
  assets: AssetService;
  exports: ExportService;
  exportGate: WorkLaneGate;
  policy: PolicyService;
  limiter: RateLimiter;
  logger: Logger;
  /** RT-6 in-artifact AI proxy. */
  aiComplete?: AiCompleteService;
  /** RT-7 view-time MCP connector bridge. */
  connectors?: ConnectorService;
  /** M24 staged edit proposals. */
  proposals: ProposalService;
  /** M25 unified activity timeline. */
  activity: ActivityService;
  /** M27 `curio://` backlink index. */
  backlinks: BacklinkService;
  /** M28 living dashboard refresh schedules. */
  refresh: RefreshService;
  /** Lightweight per-user connected agent presence registry. */
  agents: AgentRegistry;
  /** Inbox replay shared by the SSE stream and the one-shot reconcile endpoint. */
  agentInbox: AgentInboxService;
  /** Personal review inbox (mentions, reviewable proposals, live confirmations). */
  reviewInbox: ReviewInboxService;
  /** Version-specific browser checks (desktop + mobile findings). */
  checks: BrowserCheckService;
  /** Opt-in offline visual inspection (`curio_inspect`) and authorized summaries. */
  inspection?: InspectionService;
  /** Explicit, permission-checked source pins (artifact dependencies). */
  dependencies: DependencyService;
  /** Pub/sub broker for user-scoped agent inbox SSE streams and ephemeral live events. */
  broker: Broker;
  /** Shutdown coordination: draining ends live agent-inbox SSE streams with a retry hint. */
  readiness?: ReadinessGate;
  /** Optional overrides (primarily for tests) on the agent-inbox SSE stream. */
  sseKeepaliveMs?: number;
  sseMaxQueue?: number;
  ssePerUserLimit?: number;
}

/** Backwards-compatible alias: service errors are the single error contract. */
export const ApiError = ServiceError;

export function requireActor(c: Context<AppEnv>): Actor & { userId: string; user: NonNullable<Actor['user']> } {
  const actor = c.get('actor');
  if (!actor.userId || !actor.user) {
    throw authenticationRequired();
  }
  return actor as Actor & { userId: string; user: NonNullable<Actor['user']> };
}

/** Result shape shared by every `schema.safeParse` call below. */
type ParseResult<T> = { success: true; data: T } | { success: false; error: { issues: z.ZodIssue[] } };

/**
 * Validate a request with a shared schema or throw a 400. A schema may pin the error code for
 * a lone failed invariant through `params.code` on a custom issue (e.g. PUT without
 * `parent_version` answers `missing_parent_version`, not a generic field error).
 */
function parseOrThrow<T>(result: ParseResult<T>): T {
  if (result.success) return result.data;
  const { issues } = result.error;
  const [only] = issues;
  const pinned = issues.length === 1 && only?.code === 'custom' ? only.params?.code : undefined;
  const summary = issues
    .map((issue) => {
      const path = issue.path.join('.');
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
  throw new ServiceError(400, typeof pinned === 'string' ? pinned : 'invalid_request', summary || 'Invalid request.', {
    issues: issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
  });
}

function absoluteUrl(config: AppConfig, slug: string): string {
  return `${config.baseUrl}/a/${slug}`;
}

/**
 * Optional `Idempotency-Key` header, validated with the schema MCP's `idempotency_key`
 * argument shares. An absent header keeps the pre-idempotency behavior; a malformed value
 * fails before any service mutation or replay record is written.
 */
function idempotencyKeyFrom(c: Context<AppEnv>): string | undefined {
  const raw = c.req.header('idempotency-key');
  if (raw === undefined) return undefined;
  return parseOrThrow(idempotencyKeySchema.safeParse(raw));
}

/**
 * Scope an agent credential needs for a REST route (AI-3 + AC-5 role ∩ scope), or
 * `'human'` for surfaces only a signed-in browser session may drive, or `null` when the
 * route is credential-agnostic (`/api/v1/me`).
 *
 * `tools/list` already hides tools the token cannot use, so REST must enforce the same
 * matrix — otherwise a `curio:read` token could mint tokens or approve confirmations over
 * `/api/v1/*` while `/mcp` refuses it.
 */
export type AgentRouteRule = Scope | 'human' | null;

const HUMAN_ONLY_PREFIXES = [
  '/api/v1/confirmations',
  '/api/v1/tokens',
  '/api/v1/sessions',
  '/api/v1/aliases',
  // The personal review inbox is a browser surface; agents reconcile through
  // `/api/v1/agents/inbox` instead.
  '/api/v1/inbox',
  // Nav-rail counts include the personal review inbox and pending confirmations.
  '/api/v1/workspace',
];

const SHARE_ACTIONS = new Set(['share', 'revoke', 'public', 'share-lock']);

export function agentRouteRule(method: string, path: string): AgentRouteRule {
  if (!path.startsWith('/api/v1/')) return null;
  if (HUMAN_ONLY_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) return 'human';

  // `/api/v1/folders[/:id][/grants]` (AC-7): reading is a read, managing needs write.
  const segments = path.slice('/api/v1/'.length).split('/').filter((segment) => segment.length > 0);
  // Artifact routes are `/artifacts/:slug/:action`; everywhere else the action sits at index 1.
  const [resource, , action] = segments;
  if (resource === 'artifacts' && action === 'live-preview') return 'human';
  if (resource === 'folders') {
    if (method === 'GET' || method === 'HEAD') return SCOPE.READ;
    return SCOPE.WRITE;
  }
  if (resource === 'exports') return SCOPE.EXPORT;
  // Opt-in visual inspection: a dedicated scope, never implied by curio:read.
  if (resource === 'inspect' || resource === 'inspections') return SCOPE.INSPECT;
  if (resource === 'agents') {
    // Run summaries and live progress are written onto a comment thread, so they carry the same
    // authority as posting a comment (AI-3). Presence, listing, the SSE inbox, and the
    // `/agents/:name` disconnect route stay plain reads.
    const agentAction = segments[1];
    const writesCommentThread =
    method !== 'GET' &&
    method !== 'HEAD' &&
    method !== 'DELETE' &&
    (agentAction === 'run' || agentAction === 'progress');
    return writesCommentThread ? SCOPE.COMMENT : SCOPE.READ;
  }
  if (resource !== 'artifacts') return null;
  // Both capture and standalone summary reads use the dedicated scope.
  if (action === 'inspect' || action === 'inspections' || action === 'inspection') return SCOPE.INSPECT;
  if (method === 'GET' || method === 'HEAD') {
    return action === 'download' ? SCOPE.EXPORT : SCOPE.READ;
  }
  if (action === undefined) return method === 'DELETE' ? SCOPE.DELETE : SCOPE.WRITE;
  if (action === 'comments') {
    // Retrying an agent run re-dispatches work to agents; like 🚫, it is a person's decision.
    return segments[4] === 'retry' ? 'human' : SCOPE.COMMENT;
  }
  if (action === 'pending-edits') {
    return method === 'GET' || method === 'HEAD' ? SCOPE.READ : SCOPE.COMMENT;
  }
  if (action === 'star') return method === 'GET' || method === 'HEAD' ? SCOPE.READ : SCOPE.WRITE;
  if (action === 'storage') return method === 'GET' || method === 'HEAD' ? SCOPE.READ : SCOPE.STORAGE_WRITE;
  if (action === 'export') return SCOPE.EXPORT;
  // Portable archives are exports; import is a library-wide write through the default rule.
  if (action === 'portable') return SCOPE.EXPORT;
  // RT-6/RT-7: in-artifact capability calls are driven by a signed-in browser viewer,
  // never by an agent credential (the handler repeats this check).
  if (action === 'complete' || action === 'connectors' || action === 'embed') return 'human';
  if (action === 'assets') return method === 'GET' || method === 'HEAD' ? SCOPE.READ : SCOPE.WRITE;
  // M24: staging, merging, and rejecting proposals are writes; reading them is a read.
  if (action === 'proposals') {
    // Previews and startup checks run in a reviewer's browser; agents have no use for them.
    const leaf = segments[4];
    if (leaf === 'render' || leaf === 'checks') return 'human';
    return method === 'GET' || method === 'HEAD' ? SCOPE.READ : SCOPE.WRITE;
  }
  // Owner-only human guardrail: an agent must never toggle its own proposal lock.
  if (action === 'proposal-lock') return 'human';
  // M25: the activity timeline and mention autocomplete are reads.
  if (action === 'activity' || action === 'mentionables' || action === 'backlinks') return SCOPE.READ;
  // M27: publishing/saving a template and instantiating one are all writes.
  if (action === 'template' || action === 'save-as-template' || action === 'instantiate' || action === 'expiry') return SCOPE.WRITE;
  // M28: reading a refresh schedule is a read; configuring or running one is a write.
  if (action === 'refresh') return method === 'GET' || method === 'HEAD' ? SCOPE.READ : SCOPE.WRITE;
  // Browser checks: agents may read findings (curio:read); only a reviewer's browser session runs them.
  if (action === 'checks') return method === 'GET' || method === 'HEAD' ? SCOPE.READ : 'human';
  // Source pins: reading is a read; declaring, re-pinning, and removing are writes.
  if (action === 'dependencies') return method === 'GET' || method === 'HEAD' ? SCOPE.READ : SCOPE.WRITE;
  if (SHARE_ACTIONS.has(action)) return SCOPE.SHARE;
  return SCOPE.WRITE;
}

function parseAgentInboxCursor(c: Context<AppEnv>): { since: number; skipEventId: string | null } {
  const lastEventId = c.req.header('last-event-id')?.trim();
  const sinceParam = c.req.query('since')?.trim();
  if (lastEventId) {
    const colon = lastEventId.indexOf(':');
    if (colon > 0) {
      const prefix = Number(lastEventId.slice(0, colon));
      if (Number.isFinite(prefix) && prefix >= 0) {
        return { since: Math.floor(prefix), skipEventId: lastEventId.slice(colon + 1) || null };
      }
    } else {
      const parsed = Number(lastEventId);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return { since: Math.floor(parsed), skipEventId: null };
      }
    }
    return { since: Date.now(), skipEventId: null };
  }
  if (sinceParam !== undefined && sinceParam.length > 0) {
    const parsed = Number(sinceParam);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw invalidRequest('since must be a non-negative epoch millisecond timestamp.');
    }
    return { since: Math.floor(parsed), skipEventId: null };
  }
  return { since: Date.now(), skipEventId: null };
}

export type AgentInboxStreamDeps = Pick<
  ApiDeps,
  'config' | 'broker' | 'agentInbox' | 'readiness' | 'sseKeepaliveMs' | 'sseMaxQueue' | 'ssePerUserLimit'
>;

export async function handleAgentInboxEvents(
  c: Context<AppEnv>,
  deps: AgentInboxStreamDeps,
  channel: 'agent' | 'library' = 'agent',
): Promise<Response> {
  const actor = requireActor(c);
  const library = channel === 'library';
  let libraryChanged = false;
  const { since, skipEventId } = parseAgentInboxCursor(c);
  const keepaliveMs = deps.sseKeepaliveMs ?? deps.config.SSE_KEEPALIVE_MS ?? DEFAULT_SSE_KEEPALIVE_MS;
  const maxQueue = deps.sseMaxQueue ?? SSE_MAX_QUEUE;
  const perUserLimit = deps.ssePerUserLimit ?? SSE_SUBSCRIBER_LIMITS.perUser;

  let closed = false;
  let draining = false;
  let dropped = 0;
  const queue: UserInboxEvent[] = [];
  let wake: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clearKeepalive = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const notify = (): void => {
    const resolver = wake;
    wake = null;
    resolver?.();
  };
  const closeStream = (): void => {
    closed = true;
    clearKeepalive();
    notify();
  };

  // Subscribe before starting the SSE response so a per-user cap hit answers with JSON 429
  // (once `streamSSE` begins the HTTP status is locked at 200) and zero live events are missed
  // across the replay boundary.
  let subscription;
  try {
    subscription = deps.broker.subscribeUser(
      actor.userId,
      (event) => {
        if (closed || library) return;
        if (actor.artifactScope && !actor.artifactScope.includes(event.artifact_slug)) return;
        if (queue.length >= maxQueue) {
          queue.shift();
          dropped += 1;
        }
        queue.push(event);
        notify();
      },
      {
        // AUTH-3: a browser-session inbox stream ends when that session is revoked; a
        // token-backed one ends when that token is revoked (neither touches the other).
        sessionId: actor.sessionId ?? null,
        onSessionRevoked: closeStream,
        tokenId: actor.tokenId ?? null,
        onTokenRevoked: closeStream,
        ...(library ? { onLibraryChanged: () => { libraryChanged = true; notify(); } } : {}),
        maxPerUser: perUserLimit,
      },
    );
  } catch (error) {
    if (!(error instanceof SubscriberLimitError)) throw error;
    c.header('Retry-After', String(SSE_LIMIT_RETRY_AFTER_SECONDS));
    return c.json(
      {
        error: 'stream_limit_reached',
        message: error.message,
        scope: error.scope,
        limit: error.limit,
        retry_after: SSE_LIMIT_RETRY_AFTER_SECONDS,
      },
      429,
    );
  }

  let response: Response;
  try {
    response = streamSSE(c, async (stream) => {
      stream.onAbort(closeStream);
      const signal = c.req.raw?.signal;
      if (signal) {
        if (signal.aborted) closeStream();
        else signal.addEventListener('abort', closeStream, { once: true });
      }
      const cancelDrain = deps.readiness
        ? deps.readiness.onDrain(() => {
            draining = true;
            notify();
          })
        : () => undefined;

      const isEnded = (): boolean => closed || stream.aborted || stream.closed;
      const safeWriteSSE = async (
        message: Parameters<typeof stream.writeSSE>[0],
      ): Promise<boolean> => {
        if (isEnded()) return false;
        try {
          await stream.writeSSE(message);
          return true;
        } catch {
          closed = true;
          return false;
        }
      };
      const safeWrite = async (chunk: string): Promise<boolean> => {
        if (isEnded()) return false;
        try {
          await stream.write(chunk);
          return true;
        } catch {
          closed = true;
          return false;
        }
      };

      const deliveredIds = new Set<string>();
      if (skipEventId) deliveredIds.add(skipEventId);
      const deliverEvent = async (event: UserInboxEvent): Promise<boolean> => {
        if (deliveredIds.has(event.event_id)) return true;
        deliveredIds.add(event.event_id);
        if (deliveredIds.size > 2000) {
          const first = deliveredIds.values().next().value;
          if (first !== undefined) deliveredIds.delete(first);
        }
        return safeWriteSSE({
          id: `${event.ts}:${event.event_id}`,
          event: 'agent_inbox',
          data: JSON.stringify(event),
        });
      };

      try {
        const readyOk = await safeWriteSSE({
          event: 'ready',
          data: library ? '{}' : JSON.stringify({
            user_id: actor.userId,
            since,
            ts: Date.now(),
            keepalive_ms: keepaliveMs,
          }),
        });
        if (!readyOk) return;

        // Replay recent human comments (capped at 100) + open pending edit requests across
        // every owned and shared non-public artifact accessible to this actor (paginated).
        if (!library && !isEnded() && !draining) {
          const replay = await deps.agentInbox.replay(actor, since, 100);
          for (const event of replay.events) {
            if (isEnded() || draining || !(await deliverEvent(event))) break;
          }
        }

        while (!isEnded() && !draining) {
          let keepaliveDue = false;
          if (queue.length === 0 && !libraryChanged) {
            await new Promise<void>((resolve) => {
              wake = resolve;
              timer = setTimeout(() => {
                timer = null;
                keepaliveDue = true;
                notify();
              }, jitteredKeepaliveMs(keepaliveMs));
              timer.unref?.();
            });
            clearKeepalive();
          }
          if (isEnded()) break;

          if (libraryChanged) {
            libraryChanged = false;
            if (!(await safeWriteSSE({ event: 'library_changed', data: '{}' }))) break;
          }
          const pending = queue.splice(0, queue.length);
          if (dropped > 0 && pending.length > 0) {
            const missed = dropped;
            dropped = 0;
            if (
              !(await safeWriteSSE({
                event: 'resync',
                data: JSON.stringify({ dropped: missed, limit: maxQueue }),
              }))
            ) {
              break;
            }
          }
          for (const event of pending) {
            if (isEnded() || !(await deliverEvent(event))) break;
          }
          if (isEnded() || draining) break;

          if (keepaliveDue && pending.length === 0) {
            if (!(await safeWrite(': keepalive\n\n'))) break;
          }
        }

        if (draining && !isEnded()) {
          await safeWriteSSE({
            event: 'server_shutdown',
            data: JSON.stringify({ retry_after_ms: SSE_SHUTDOWN_RETRY_MS }),
            retry: SSE_SHUTDOWN_RETRY_MS,
          });
        }
      } catch {
        closed = true;
      } finally {
        closed = true;
        clearKeepalive();
        signal?.removeEventListener('abort', closeStream);
        cancelDrain();
        subscription.unsubscribe();
        notify();
        if (!stream.closed) {
          try {
            await stream.close();
          } catch {
            // Stream may already be closed/aborted by the peer.
          }
        }
      }
    });
  } catch (error) {
    subscription.unsubscribe();
    throw error;
  }

  // Apply after streamSSE() because Hono's streamSSE sets `Cache-Control: no-cache`,
  // overwriting `no-transform` if set beforehand.
  response.headers.set('Cache-Control', 'no-cache, no-transform');
  response.headers.set('X-Accel-Buffering', 'no');
  return response;
}

export function apiRoutes(deps: ApiDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const portable = new PortableService({
    gate: deps.exportGate,
    repo: deps.repo,
    policy: deps.policy,
    artifacts: deps.artifacts,
    assets: deps.assets,
    comments: deps.comments,
    dependencies: deps.dependencies,
    config: deps.config,
    logger: deps.logger,
  });
  const inspectionService = (): InspectionService => {
    if (!deps.inspection) {
      throw new ServiceError(503, 'inspector_unavailable', 'Visual inspection is not wired on this deployment.');
    }
    return deps.inspection;
  };

  // P1-4: ensure any ZodError thrown from a handler returns structured 400 validation_error.
  app.use('/api/*', async (c, next) => {
    await next();
    if (c.error instanceof ZodError) {
      const issues = c.error.issues;
      const summary = issues
        .map((issue) => {
          const path = issue.path.join('.');
          return path ? `${path}: ${issue.message}` : issue.message;
        })
        .join('; ');
      c.error = undefined;
      c.res = c.json(
        {
          error: 'validation_error',
          message: summary || 'Invalid request.',
          issues,
        },
        400,
      );
    }
  });

  // CSRF defense for cookie-authenticated mutations: same-origin Origin is required.
  app.use('/api/*', async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      const actor = c.get('actor');
      const origin = c.req.header('origin');
      if (actor.via === 'web' && origin) {
        const expected = new URL(deps.config.baseUrl).origin;
        if (origin !== expected) {
          return c.json({ error: 'invalid_origin', message: 'Cross-origin mutation rejected.' }, 403);
        }
      }
    }
    await next();
  });

  /**
   * Scope enforcement for agent credentials on REST (AI-3, AC-5). Human sessions keep
   * using their artifact role; anonymous callers stay limited to public-link reads.
   */
  app.use('/api/v1/*', async (c, next) => {
    const actor = c.get('actor');
    if (actor.via !== 'agent') {
      await next();
      return;
    }
    const rule = agentRouteRule(c.req.method.toUpperCase(), c.req.path);
    if (rule === 'human') {
      throw new ServiceError(
        403,
        'access_denied',
        'This action requires a signed-in browser session; API tokens cannot perform it.',
      );
    }
    if (rule !== null && !hasScope(actor.scopes, rule)) {
      throw new ServiceError(
        403,
        'missing_scope',
        `This token lacks the "${rule}" scope required for ${c.req.method} ${c.req.path}. Create a token with that scope in Curio Settings.`,
        { required_scope: rule },
      );
    }
    // AI-3 artifact-scoped sub-tokens: only the allowlisted slugs are reachable.
    if (actor.artifactScope) {
      const segments = c.req.path.slice('/api/v1/'.length).split('/').filter((segment) => segment.length > 0);
      // Library-wide surfaces (bulk exports, folder trees and grants) cannot be narrowed to an
      // artifact allowlist, so an artifact-scoped token must never reach them.
      if (segments[0] === 'exports' || segments[0] === 'folders') {
        throw new ServiceError(
          403,
          'artifact_scope_violation',
          `This token is scoped to ${actor.artifactScope.join(', ')} and cannot use the library-wide ${segments[0] === 'exports' ? 'export' : 'folder'} routes.`,
          { allowed: actor.artifactScope },
        );
      }
      if (segments[0] === 'artifacts') {
        const slug = segments[1];
        if (!slug) {
          if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
            throw new ServiceError(
              403,
              'artifact_scope_violation',
              'This token is limited to specific artifacts and cannot create new ones.',
              { allowed: actor.artifactScope },
            );
          }
        } else if (!actor.artifactScope.includes(slug)) {
          throw new ServiceError(
            403,
            'artifact_scope_violation',
            `This token is scoped to ${actor.artifactScope.join(', ')} and cannot access "${slug}".`,
            { allowed: actor.artifactScope },
          );
        }
      }
    }
    await next();
  });

  app.get('/api/v1/me', (c) => {
    const actor = c.get('actor');
    if (!actor.userId || !actor.user) {
      return c.json({ authenticated: false, auth_mode: deps.config.AUTH_MODE });
    }
    return c.json({
      authenticated: true,
      user: {
        id: actor.user.id,
        email: actor.user.email,
        display_name: actor.user.displayName,
        is_operator: actor.user.isOperator,
      },
      via: actor.via,
      auth_source: actor.authSource ?? 'anonymous',
      token: actor.tokenId ? { id: actor.tokenId, name: actor.tokenName, scopes: actor.scopes } : null,
      session_id: actor.sessionId,
      auth_mode: deps.config.AUTH_MODE,
    });
  });

  /** Row shape of `GET /api/v1/sessions`; `auth_method` is the AUTH-3 sign-in path. */
  interface SessionView {
    id: string;
    created_at: number;
    last_seen_at: number;
    expires_at: number;
    revoked_at: number | null;
    user_agent: string | null;
    ip: string | null;
    auth_method: 'magic_link' | 'oidc' | 'local' | 'plugin' | null;
    current: boolean;
    active: boolean;
  }

  app.get('/api/v1/sessions', async (c) => {
    const actor = requireActor(c);
    const now = Date.now();
    // Live sessions only (WEB-6): revoked or expired sessions are excluded in SQL, before the
    // LIMIT, so a long-dead session can never push a live one off the page.
    const sessions = await deps.repo.listActiveSessions(actor.userId, now);
    const mapped: SessionView[] = sessions.map((session) => ({
      id: session.id,
      created_at: session.createdAt,
      last_seen_at: session.lastSeenAt,
      expires_at: session.expiresAt,
      revoked_at: session.revokedAt,
      user_agent: session.userAgent,
      ip: session.ip,
      // AUTH-3: how this session was established; null for rows older than migration 0032.
      auth_method: session.authMethod,
      current: session.id === actor.sessionId,
      active: session.revokedAt === null && session.expiresAt > now,
    }));
    if (
      actor.sessionId === null &&
      (actor.authSource === 'local_dev' || actor.authSource === 'plugin') &&
      !mapped.some((session) => session.current)
    ) {
      mapped.unshift({
        id: 'current-local',
        created_at: now,
        last_seen_at: now,
        // Cookie-less modes have no session row; report a one-day horizon so `active` and
        // `expires_at` agree instead of an already-expired timestamp next to `active: true`.
        expires_at: now + 24 * 60 * 60 * 1000,
        revoked_at: null,
        user_agent: actor.userAgent ?? null,
        ip: actor.ip ?? null,
        // Cookie-less identities are re-resolved per request, so the "session" is the plugin
        // (or loopback auto-login) itself.
        auth_method: actor.authSource === 'plugin' ? 'plugin' : 'local',
        current: true,
        active: true,
      });
    }
    return c.json({ sessions: mapped });
  });

  app.delete('/api/v1/sessions/:id', async (c) => {
    const actor = requireActor(c);
    const revoked = await deps.auth.revokeSessionById(actor.user, c.req.param('id'));
    if (!revoked) return c.json({ error: 'not_found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/v1/aliases', async (c) => {
    const actor = requireActor(c);
    const aliases = await deps.repo.listAliases(actor.userId);
    return c.json({ primary: actor.user.email, aliases });
  });

  /** Send a verification magic link to a new address (AUTH-5). */
  app.post('/api/v1/aliases', async (c) => {
    const actor = requireActor(c);
    const body = await c.req.json().catch(() => ({}));
    const parsed = createAliasSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', message: 'Enter a valid email address.' }, 400);
    }
    const email = parsed.data.email;
    if (email === actor.user.email) {
      return c.json({ error: 'invalid_request', message: 'That is already your primary email.' }, 400);
    }
    const existingOwner = await deps.repo.findUserByEmail(email);
    if (existingOwner && existingOwner.id !== actor.userId) {
      return c.json(
        { error: 'invalid_request', message: 'That address already belongs to a different Curio account.' },
        400,
      );
    }
    const issued = await deps.auth.issueMagicLink({
      email,
      purpose: 'alias',
      createdBy: actor.userId,
      ip: clientIp(c),
      userAgent: c.req.header('user-agent') ?? null,
    });
    try {
      await deps.email.send(
        deps.email.magicLink({
          to: email,
          link: issued.link,
          ttlMinutes: deps.config.MAGIC_LINK_TTL_MINUTES,
          purpose: 'alias',
        }),
      );
    } catch (error) {
      deps.logger.warn('alias_link_delivery_failed', { message: (error as Error).message });
    }
    return c.json({ ok: true, message: 'Check that inbox to verify the alias.' });
  });

  app.delete('/api/v1/aliases/:email', async (c) => {
    const actor = requireActor(c);
    const email = decodeURIComponent(c.req.param('email')).toLowerCase();
    const removed = await deps.repo.deleteAlias(actor.userId, email);
    if (removed === 0) return c.json({ error: 'not_found' }, 404);
    await recordAudit(deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'auth.alias_removed',
      targetEmail: email,
      ip: actor.ip ?? null,
    });
    return c.json({ ok: true });
  });

  /* ---------------------------- artifacts ---------------------------- */

  app.post('/api/v1/artifacts', async (c) => {
    const actor = requireActor(c);
    const input = parseOrThrow(createArtifactSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.artifacts.create(actor, input, idempotencyKeyFrom(c));
    return c.json({ ...result, url: absoluteUrl(deps.config, result.slug), resource_uri: `curio://${result.slug}` }, 201);
  });

  /**
   * Portable import (Phase 4): one raw `application/zip` body becomes a private v1 owned by
   * the caller. The service validates every header, digest, source byte, and asset before a
   * single transaction commits; nothing is restored from archive-only history or comments.
   */
  app.post('/api/v1/artifacts/import', async (c) => {
    const actor = requireActor(c);
    const contentType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'application/zip') {
      throw new ServiceError(
        415,
        'unsupported_media_type',
        'POST a raw portable archive with Content-Type: application/zip.',
        { expected: 'application/zip', ...(contentType ? { observed: contentType } : {}) },
      );
    }
    const result = await portable.importArtifact(actor, c.req.raw.body, c.req.raw.signal);
    return c.json(result, 201);
  });

  app.get('/api/v1/artifacts', async (c) => {
    const actor = c.get('actor');
    const query = parseOrThrow(listQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams)));
    const result = await deps.artifacts.list(actor, query);
    const thumbnailRenderDocs =
      actor.via === 'web' && actor.userId && query.include_preview === true
        ? await loadThumbnailRenderDocs(
            { config: deps.config, repo: deps.repo, policy: deps.policy },
            result.items,
          )
        : null;
    if (thumbnailRenderDocs && thumbnailRenderDocs.size > 0) {
      c.header('Cache-Control', 'no-store');
      c.header('X-Content-Type-Options', 'nosniff');
    }
    return c.json({
      artifacts: result.items.map((item) => {
        const thumbnailRenderDoc = thumbnailRenderDocs?.get(item.slug);
        return {
          slug: item.slug,
          title: item.title,
          type: item.type,
          icon: item.icon,
          description: item.description,
          capabilities: item.capabilities,
          current_version: item.currentVersion,
          updated_at: item.updatedAt,
          created_at: item.createdAt,
          expires_at: item.expiresAt,
          owner_email: item.ownerEmail,
          owner_display_name: item.ownerDisplayName ?? null,
          role: item.role,
          can_invite: item.canInvite,
          ...(item.openProposals !== undefined && !item.public ? {
            open_proposals: item.openProposals,
            last_change: item.lastChange,
            last_client: item.lastClient,
            active_editors: deps.collab.roomFor(item.id)?.participants ?? 0,
          } : {}),
          public: item.public,
          // UI-UX U4: gallery hold badge; retention sweeps must skip held artifacts (CM-8).
          legal_hold: item.legalHold,
          folder_id: item.folderId,
          forked_from: item.forkedFrom,
          forking_disabled: item.forkingDisabled,
          is_template: item.isTemplate,
          template_category: item.templateCategory,
          template_visibility: item.templateVisibility,
          tags: item.tags ?? [],
          starred: item.starred ?? false,
          ...(item.preview ? { preview: item.preview } : {}),
          ...(item.thumbnailSource ? { thumbnail_source: item.thumbnailSource } : {}),
          ...(item.thumbnailSource && item.thumbnailLanguage ? { thumbnail_language: item.thumbnailLanguage } : {}),
          ...(thumbnailRenderDoc ? { thumbnail_render_doc: thumbnailRenderDoc } : {}),
          url: absoluteUrl(deps.config, item.slug),
        };
      }),
      next_cursor: result.nextCursor,
      ...(result.total !== undefined ? { total: result.total } : {}),
    });
  });

  /** Nav-rail counts: one authenticated request instead of per-scope list/inbox storms. */
  app.get('/api/v1/workspace/counts', async (c) => {
    c.header('Cache-Control', 'no-store');
    const actor = requireActor(c);
    const [artifactCounts, inbox, confirmations] = await Promise.all([
      artifactCountsForActor(deps.repo, deps.policy, actor),
      deps.reviewInbox.list(actor, { limit: 50 }),
      deps.confirmations.list(actor),
    ]);
    return c.json({
      ...artifactCounts,
      review: inbox.items.length,
      pending_confirmations: confirmations.filter((item) => item.resolved_at === null).length,
    });
  });

  app.get('/api/v1/artifacts/:slug', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const params = new URL(c.req.url).searchParams;
    const query = parseOrThrow(getArtifactQuerySchema.safeParse(Object.fromEntries(params)));
    // The view carries mutable comments or version-pinned inspection summaries when opted in,
    // so it must not be revalidated against a content-hash ETag (a 304 would replay a stale body).
    if (query.include_comments === true || query.include_inspection === true) {
      const view = await deps.artifacts.get(actor, slug, {
        version: query.version,
        includeContent: query.include_content !== false,
        includeComments: query.include_comments === true,
      });
      const payload: Record<string, unknown> = {
        ...view,
        url: absoluteUrl(deps.config, view.slug),
      };
      if (query.include_inspection === true) {
        if (!view.version) {
          payload.inspection = null;
        } else {
          payload.inspection = await inspectionService().summaries(actor, slug, {
            version: query.version,
            expected: { artifactId: view.id, version: view.version.version, contentSha256: view.version.content_sha256 },
          });
        }
      }
      return c.json(payload, 200, { 'Cache-Control': 'no-store' });
    }
    const ifNoneMatch = c.req.header('if-none-match');
    if (ifNoneMatch && ifNoneMatch.trim().length > 0) {
      // Validate access and build the ETag from metadata columns only: a matching validator
      // answers 304 without ever reading content, files_json or compiled_js.
      const { entityTag } = await loadArtifactVersionMetadataForRead(
        deps.repo,
        deps.policy,
        actor,
        slug,
        query.version,
      );
      const headers = cacheHeaders(entityTag);
      if (ifNoneMatchMatches(ifNoneMatch, entityTag)) {
        return c.body(null, 304, headers);
      }
    }
    const view = await deps.artifacts.get(actor, slug, {
      version: query.version,
      includeContent: query.include_content !== false,
      includeComments: false,
    });
    // Include the version and the mutable Focus mode default in the validator (RD-9).
    // Restoring an old body or changing the default must invalidate the cached representation.
    const entityTag = `${view.version?.content_sha256 ?? ''}-v${view.version?.version ?? ''}-f${Number(view.focus_mode_default)}`;
    const headers = cacheHeaders(entityTag);
    if (ifNoneMatchMatches(ifNoneMatch, entityTag)) {
      return c.body(null, 304, headers);
    }
    return c.json({ ...view, url: absoluteUrl(deps.config, view.slug) }, 200, headers);
  });

  /** Gallery-identical inert thumbnail summary for the Share view (web sessions only). */
  app.get('/api/v1/artifacts/:slug/preview', async (c) => {
    const actor = c.get('actor');
    const result = await deps.artifacts.preview(actor, c.req.param('slug'));
    return c.json(result, 200, { 'Cache-Control': 'no-store' });
  });

  app.get('/api/v1/artifacts/:slug/versions', async (c) => {
    const actor = c.get('actor');
    const result = await deps.artifacts.versions(actor, c.req.param('slug'));
    return c.json({
      slug: result.artifact.slug,
      current_version: result.artifact.currentVersion,
      versions: result.versions,
    });
  });

  app.get('/api/v1/artifacts/:slug/versions/:n', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const version = Number(c.req.param('n'));
    if (!Number.isInteger(version) || version < 1) throw invalidRequest('Version must be a positive integer.');
    const includeComments = new URL(c.req.url).searchParams.get('include_comments') === 'true';
    if (includeComments) {
      const view = await deps.artifacts.get(actor, slug, { version, includeContent: true });
      return c.json({ ...view, url: absoluteUrl(deps.config, view.slug) }, 200, { 'Cache-Control': 'no-store' });
    }
    const ifNoneMatch = c.req.header('if-none-match');
    if (ifNoneMatch && ifNoneMatch.trim().length > 0) {
      const { entityTag } = await loadArtifactVersionMetadataForRead(
        deps.repo,
        deps.policy,
        actor,
        slug,
        version,
      );
      const headers = cacheHeaders(entityTag);
      if (ifNoneMatchMatches(ifNoneMatch, entityTag)) {
        return c.body(null, 304, headers);
      }
    }
    const view = await deps.artifacts.get(actor, slug, { version, includeContent: true });
    const entityTag = `${view.version?.content_sha256 ?? ''}-v${view.version?.version ?? ''}-f${Number(view.focus_mode_default)}`;
    const headers = cacheHeaders(entityTag);
    if (ifNoneMatchMatches(ifNoneMatch, entityTag)) {
      return c.body(null, 304, headers);
    }
    return c.json({ ...view, url: absoluteUrl(deps.config, view.slug) }, 200, headers);
  });

  app.get('/api/v1/artifacts/:slug/diff', async (c) => {
    const actor = c.get('actor');
    const query = parseOrThrow(diffQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams)));
    const result = await deps.artifacts.diff(actor, c.req.param('slug'), query.from, query.to);
    return c.json(result);
  });

  /** Effective availability + exact-version browser-check findings (authenticated readers). */
  app.get('/api/v1/artifacts/:slug/checks', async (c) => {
    const actor = c.get('actor');
    const query = parseOrThrow(browserCheckQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams)));
    const result = await deps.checks.list(actor, c.req.param('slug'), query);
    return c.json(result, 200, { 'Cache-Control': 'no-store' });
  });

  /** Record one desktop + mobile run from the reviewer's browser (web session, editor+). */
  app.post('/api/v1/artifacts/:slug/checks', async (c) => {
    const actor = requireActor(c);
    const input = parseOrThrow(browserCheckSubmitSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.checks.submit(actor, c.req.param('slug'), input);
    return c.json(result, 201, { 'Cache-Control': 'no-store' });
  });

  const parseInspectRequest = (raw: unknown, slug?: string) => {
    if (slug === undefined) return parseOrThrow(inspectRequestSchema.safeParse(raw));
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw invalidRequest('An inspection request must be a JSON object.');
    }
    if ('source' in raw) {
      const parsed = parseOrThrow(inspectRequestSchema.safeParse(raw));
      if (parsed.source.kind === 'draft' || parsed.source.artifact !== slug) {
        throw invalidRequest('The inspection source must match the artifact in the request path.', {
          artifact: slug,
        });
      }
      return parsed;
    }
    return parseOrThrow(
      inspectRequestSchema.safeParse({
        ...raw,
        source: { kind: 'artifact', artifact: slug },
      }),
    );
  };

  const runInspect = async (c: Context<AppEnv>, slug?: string) => {
    const actor = requireActor(c);
    const raw = await c.req.json<unknown>().catch(() => {
      throw invalidRequest('An inspection request must be valid JSON.');
    });
    const input = parseInspectRequest(raw, slug);
    const result = await inspectionService().inspect(actor, input);
    return c.json(result, 200, { 'Cache-Control': 'no-store' });
  };

  /** Opt-in visual inspection (`curio:inspect`; same service as MCP `curio_inspect`). */
  app.post('/api/v1/inspect', async (c) => runInspect(c));
  app.post('/api/v1/inspections', async (c) => runInspect(c));
  app.post('/api/v1/artifacts/:slug/inspect', async (c) => runInspect(c, c.req.param('slug')));
  app.post('/api/v1/artifacts/:slug/inspection', async (c) => runInspect(c, c.req.param('slug')));
  app.post('/api/v1/artifacts/:slug/inspections', async (c) => runInspect(c, c.req.param('slug')));

  /** Authorized exact-version automated inspection summaries (never images or artifact text). */
  const listInspectionSummaries = async (c: Context<AppEnv>) => {
    const actor = requireActor(c);
    const slug = c.req.param('slug');
    if (!slug) throw invalidRequest('Artifact slug is required.');
    const query = parseOrThrow(
      inspectionSummariesQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams)),
    );
    const result = await inspectionService().summaries(actor, slug, query);
    return c.json(result, 200, { 'Cache-Control': 'no-store' });
  };
  app.get('/api/v1/artifacts/:slug/inspections', listInspectionSummaries);
  app.get('/api/v1/artifacts/:slug/inspection', listInspectionSummaries);
  app.get('/api/v1/artifacts/:slug/inspect', listInspectionSummaries);
  app.get('/api/v1/artifacts/:slug/inspection/summaries', listInspectionSummaries);
  app.get('/api/v1/artifacts/:slug/inspect/summaries', listInspectionSummaries);

  app.put('/api/v1/artifacts/:slug', async (c) => {
    const actor = requireActor(c);
    const input = parseOrThrow(updateArtifactSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.artifacts.update(actor, c.req.param('slug'), input);
    return c.json({ ...result, url: absoluteUrl(deps.config, result.slug), resource_uri: `curio://${result.slug}` });
  });

  app.patch('/api/v1/artifacts/:slug', async (c) => {
    const actor = requireActor(c);
    const input = parseOrThrow(patchArtifactSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.artifacts.patch(actor, c.req.param('slug'), input);
    return c.json({ ...result, url: absoluteUrl(deps.config, result.slug), resource_uri: `curio://${result.slug}` });
  });

  app.delete('/api/v1/artifacts/:slug', async (c) => {
    const actor = requireActor(c);
    const queryPermanent = new URL(c.req.url).searchParams.get('permanent') === 'true';
    const body = (await c.req.json().catch(() => null)) as { permanent?: unknown } | null;
    const permanent = queryPermanent || body?.permanent === true;
    const result = await deps.artifacts.remove(actor, c.req.param('slug'), { permanent });
    return c.json(result);
  });

  /**
   * Assembled sandbox document (RD-2 fallback). Authenticated like any artifact read, and
   * rate-limited for anonymous public-link viewers (AC-4).
   */
  app.get('/api/v1/artifacts/:slug/render-doc', async (c) => {
    const actor = c.get('actor');
    const policy = await deps.policy.get();
    const version = parseViewerVersion(new URL(c.req.url).searchParams.get('version'));
    if (!actor.userId && policy.POLICY_PUBLIC_LINKS) {
      const ipDenied = checkRateLimit(deps.limiter, RATE_LIMITS.publicReadIp, actor.ip ?? 'unknown');
      const artifactDenied = checkRateLimit(
        deps.limiter,
        RATE_LIMITS.publicReadArtifact,
        c.req.param('slug'),
      );
      const denied = ipDenied ?? artifactDenied;
      if (denied) {
        c.header('Retry-After', String(denied.retryAfterSeconds));
        return c.json({ error: 'rate_limited', retry_after: denied.retryAfterSeconds }, 429);
      }
    }
    const loaded = await deps.artifacts.loadForRender(actor, c.req.param('slug'), version);
    const doc = buildRenderDocument({
      config: deps.config,
      policy,
      artifact: loaded.artifact,
      version: loaded.version,
      // Uploaded images become signed, cookie-less URLs; only this artifact's own clean assets.
      assetIds: await cleanAssetIds(deps.repo, loaded.artifact.id),
      // Public-link visitors get no privileged sandbox capability (CO-3, RT-4).
      anonymousViewer: !actor.userId,
    });
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.json({ ...doc, slug: loaded.artifact.slug, title: loaded.artifact.title });
  });

  /**
   * Lightweight viewer path: metadata plus, for an HTML/React artifact, the exact-version
   * render document. Source-driven viewers (Markdown, slides, boards, code, …) receive their
   * exact-version source in the same response because that source *is* what they render.
   *
   * Nothing secondary is attached: no comments, version history, grants, or refresh state.
   * The browser fetches those independently, so an executable preview paints before they land.
   */
  app.get('/api/v1/artifacts/:slug/viewer-descriptor', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const requested = parseViewerVersion(new URL(c.req.url).searchParams.get('version'));
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');

    // Anonymous public-link viewers are rate-limited exactly like render-doc, before any
    // descriptor work is done.
    if (!actor.userId) {
      const policy = await deps.policy.get();
      if (policy.POLICY_PUBLIC_LINKS) {
        const ipDenied = checkRateLimit(deps.limiter, RATE_LIMITS.publicReadIp, actor.ip ?? 'unknown');
        const artifactDenied = checkRateLimit(deps.limiter, RATE_LIMITS.publicReadArtifact, slug);
        const denied = ipDenied ?? artifactDenied;
        if (denied) {
          c.header('Retry-After', String(denied.retryAfterSeconds));
          return c.json({ error: 'rate_limited', retry_after: denied.retryAfterSeconds }, 429);
        }
      }
    }
    const descriptor = await loadViewerDescriptor(
      { config: deps.config, repo: deps.repo, artifacts: deps.artifacts, policy: deps.policy },
      actor,
      slug,
      requested,
    );
    return c.json(descriptor);
  });

  app.get('/api/v1/artifacts/:slug/download', async (c) => {
    const actor = c.get('actor');
    const versionParam = new URL(c.req.url).searchParams.get('version');
    const version = versionParam ? Number(versionParam) : undefined;
    if (versionParam !== null && (!Number.isInteger(version) || (version ?? 0) < 1)) {
      throw invalidRequest('version must be a positive integer.');
    }
    const file = await deps.artifacts.download(actor, c.req.param('slug'), { version });
    const headers = attachmentHeaders(file.filename, file.contentType, file.body.byteLength);
    return c.body(new Uint8Array(file.body), 200, headers);
  });

  /**
   * RT-6: in-artifact streaming completion. Signed-in viewers only; the service enforces
   * capability policy, per-viewer consent is handled by the parent bridge, and the daily
   * budget is reserved before the upstream call.
   */
  app.post('/api/v1/artifacts/:slug/complete', async (c) => {
    const actor = requireActor(c);
    if (!deps.aiComplete) {
      throw new ServiceError(503, 'ai_complete_disabled', 'The AI proxy is not wired on this deployment.');
    }
    if (actor.via !== 'web') {
      throw new ServiceError(
        403,
        'ai_complete_web_only',
        'ai.complete is called by the artifact viewer in a browser session, not by API tokens.',
      );
    }
    const input = parseOrThrow(aiCompleteSchema.safeParse(await c.req.json().catch(() => ({}))));
    // A client that disconnects or cancels aborts the upstream call (request signal), and a
    // response body cancelled after streaming started aborts it too (Hono `onAbort`).
    const cancel = new AbortController();
    const requestSignal = c.req.raw.signal;
    const cancelOnDisconnect = (): void => cancel.abort(requestSignal.reason);
    if (requestSignal.aborted) cancel.abort(requestSignal.reason);
    else requestSignal.addEventListener('abort', cancelOnDisconnect, { once: true });
    const stopWatchingDisconnect = (): void => requestSignal.removeEventListener('abort', cancelOnDisconnect);
    const handle = await deps.aiComplete
      .begin(
        actor,
        c.req.param('slug'),
        { ...input, byokKey: c.req.header('x-curio-byok') ?? null },
        { signal: cancel.signal },
      )
      .catch((error: unknown): never => {
        // Nothing streams, so the request is no longer worth watching.
        stopWatchingDisconnect();
        throw error;
      });
    c.header('Cache-Control', 'no-store');
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => cancel.abort());
      let completed = false;
      try {
        for await (const event of handle.events) {
          if (stream.aborted || stream.closed) break;
          if (event.type === 'delta') {
            await stream.writeSSE({ event: 'delta', data: JSON.stringify({ text: event.text }) });
          } else {
            await stream.writeSSE({
              event: 'done',
              data: JSON.stringify({
                usage: event.usage,
                remaining: event.remaining,
                limit: event.limit,
                model: event.model,
              }),
            });
          }
        }
        completed = true;
      } catch (error) {
        // The viewer is gone when the stream was aborted; nothing can be delivered then.
        if (!stream.aborted && !stream.closed) {
          await stream.writeSSE({
            event: 'error',
            data: JSON.stringify({
              error: error instanceof ServiceError ? error.code : 'ai_complete_failed',
              message: 'The completion stream ended early. Only the tokens consumed so far were charged to your budget.',
            }),
          });
        }
      } finally {
        stopWatchingDisconnect();
        // Releases the upstream connection when the response ended before the model finished.
        if (!completed) cancel.abort();
      }
      await stream.close();
    });
  });

  /**
   * RT-7: one connector tool call as the viewing user. The declaration check happens in
   * the service; the parent bridge has already collected per-action consent.
   */
  app.post('/api/v1/artifacts/:slug/connectors/call', async (c) => {
    const actor = requireActor(c);
    if (!deps.connectors) {
      throw new ServiceError(503, 'connectors_disabled', 'Connectors are not wired on this deployment.');
    }
    if (actor.via !== 'web') {
      throw new ServiceError(
        403,
        'connectors_web_only',
        'Connector tools are invoked by the artifact viewer in a browser session, not by API tokens.',
      );
    }
    const body = parseOrThrow(connectorCallSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.connectors.callTool(actor, c.req.param('slug'), body.tool, body.args ?? {});
    return c.json({ connector: result.connector, tool: result.tool, result: result.result });
  });

  /**
   * RD-3: owner-only embed toggle. Widening `frame-ancestors` needs a public artifact, an
   * enabled public-link policy, and a configured EMBED_FRAME_ANCESTORS allowlist.
   */
  app.post('/api/v1/artifacts/:slug/embed', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(embedToggleSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.sharing.setEmbed(actor, c.req.param('slug'), body.embed_enabled));
  });

  /** Copy-to-clipboard embed snippet for the Share dialog (owner only). */
  app.get('/api/v1/artifacts/:slug/embed', async (c) => {
    return c.json(await deps.sharing.embedSnippet(c.get('actor'), c.req.param('slug')));
  });

  /* ----------------------------- sharing ----------------------------- */

  app.post('/api/v1/artifacts/:slug/public-notice', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(publicNoticeToggleSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.sharing.setPublicNotice(actor, c.req.param('slug'), body.public_notice_enabled));
  });

  app.put('/api/v1/artifacts/:slug/focus-mode-default', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(focusModeDefaultSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.artifacts.setFocusModeDefault(actor, c.req.param('slug'), body.focus_mode_default));
  });

  app.get('/api/v1/artifacts/:slug/sharing', async (c) => {
    const view = await deps.sharing.view(c.get('actor'), c.req.param('slug'));
    return c.json(view);
  });

  app.post('/api/v1/artifacts/:slug/share', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(shareRequestSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.sharing.invite(actor, c.req.param('slug'), {
      emails: body.emails,
      ...(body.groups ? { groups: body.groups } : {}),
      role: body.role as never,
      ...(body.expires_in_hours === undefined ? {} : { expires_in_hours: body.expires_in_hours }),
      ...(body.expires_at === undefined ? {} : { expires_at: body.expires_at }),
      ...(body.delivery === undefined ? {} : { delivery: body.delivery }),
    }, {}, idempotencyKeyFrom(c));
    return c.json(result);
  });

  app.post('/api/v1/artifacts/:slug/revoke', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(revokeRequestSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.sharing.revoke(
      actor,
      c.req.param('slug'),
      body.emails,
      body.groups ?? [],
      idempotencyKeyFrom(c),
    );
    return c.json(result);
  });

  app.post('/api/v1/artifacts/:slug/public', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(publicLinkSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.sharing.setPublic(actor, c.req.param('slug'), body.public, {}, idempotencyKeyFrom(c));
    return c.json(result);
  });

  app.post('/api/v1/artifacts/:slug/share-lock', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(shareLockSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.sharing.setShareLock(actor, c.req.param('slug'), body.agent_share_lock));
  });

  /* ---------------- living dashboard refresh (M28) ---------------- */

  app.get('/api/v1/artifacts/:slug/refresh', async (c) => {
    const actor = c.get('actor');
    return c.json(await deps.refresh.getSchedule(actor, c.req.param('slug')));
  });

  app.put('/api/v1/artifacts/:slug/refresh', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(refreshConfigureSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(
      await deps.refresh.configure(actor, c.req.param('slug'), {
        connector_tool: body.connector_tool,
        args: body.args,
        target_kind: body.target_kind,
        target_key: body.target_key,
        interval_seconds: body.interval_seconds,
        enabled: body.enabled,
      }),
    );
  });

  app.delete('/api/v1/artifacts/:slug/refresh', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.refresh.remove(actor, c.req.param('slug')));
  });

  app.post('/api/v1/artifacts/:slug/refresh/run', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.refresh.runNow(actor, c.req.param('slug')));
  });

  /* ------------------ templates & backlinks (M27) ------------------- */

  /** M27: owner/operator toggle that publishes an artifact as an organization template. */
  app.post('/api/v1/artifacts/:slug/template', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(templateToggleSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.artifacts.markTemplate(actor, c.req.param('slug'), body));
  });

  /** Save a separate, decoupled template copy from an existing readable artifact. */
  /** Set, extend, or clear an artifact's optional auto-expiry (TTL). */
  app.put('/api/v1/artifacts/:slug/expiry', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(artifactExpirySchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.artifacts.setExpiry(actor, c.req.param('slug'), body));
  });

  app.post('/api/v1/artifacts/:slug/save-as-template', async (c) => {
    const actor = requireActor(c);
    if (actor.artifactScope) {
      throw new ServiceError(
        403,
        'scope_required',
        'Artifact-scoped tokens cannot create new template artifacts.',
        { allowed: actor.artifactScope },
      );
    }
    const body = parseOrThrow(saveAsTemplateSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.artifacts.saveAsTemplate(actor, c.req.param('slug'), body), 201);
  });

  /** M27: create a new owned artifact from a readable template. */
  app.post('/api/v1/artifacts/:slug/instantiate', async (c) => {
    const actor = requireActor(c);
    if (actor.artifactScope) {
      throw new ServiceError(
        403,
        'artifact_scope_violation',
        'This token is limited to specific artifacts and cannot create new ones.',
        { allowed: actor.artifactScope },
      );
    }
    const body = parseOrThrow(instantiateSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.artifacts.instantiate(actor, c.req.param('slug'), body);
    return c.json(
      { ...result, url: absoluteUrl(deps.config, result.slug), resource_uri: `curio://${result.slug}` },
      201,
    );
  });

  /** M27: "Referenced by" — access-filtered, so private sources never leak (AC-8). */
  app.get('/api/v1/artifacts/:slug/backlinks', async (c) => {
    const actor = c.get('actor');
    return c.json(await deps.backlinks.list(actor, c.req.param('slug')));
  });

  /* -------------------- explicit source pins (dependencies) -------------------- */

  /** Declared source pins; each is shown only when the caller can read the source (AC-8). */
  app.get('/api/v1/artifacts/:slug/dependencies', async (c) => {
    const actor = c.get('actor');
    const result = await deps.dependencies.list(actor, c.req.param('slug'));
    return c.json(result, 200, { 'Cache-Control': 'no-store' });
  });

  /** Declare or re-pin a source at an exact retained version (signed in, editor or above). */
  app.put('/api/v1/artifacts/:slug/dependencies', async (c) => {
    const actor = requireActor(c);
    const input = parseOrThrow(dependencyUpsertSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.dependencies.declare(actor, c.req.param('slug'), input);
    return c.json(result, 200, { 'Cache-Control': 'no-store' });
  });

  /** Remove the pin on one source (signed in, editor or above). */
  app.delete('/api/v1/artifacts/:slug/dependencies/:source', async (c) => {
    const actor = requireActor(c);
    const source = parseOrThrow(slugSchema.safeParse(c.req.param('source')));
    return c.json(await deps.dependencies.remove(actor, c.req.param('slug'), source));
  });

  /* -------------------------- edit proposals -------------------------- */

  app.get('/api/v1/artifacts/:slug/proposals', async (c) => {
    const actor = c.get('actor');
    const query = parseOrThrow(
      proposalListQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams)),
    );
    return c.json(await deps.proposals.list(actor, c.req.param('slug'), { status: query.status }));
  });

  app.post('/api/v1/artifacts/:slug/proposals', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(createProposalSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.proposals.create(actor, c.req.param('slug'), body, idempotencyKeyFrom(c));
    return c.json({ ...result, proposal_url: proposalReviewPath(c.req.param('slug'), result.proposal.id) }, 201);
  });

  app.get('/api/v1/artifacts/:slug/proposals/:id/diff', async (c) => {
    const actor = c.get('actor');
    return c.json(await deps.proposals.diff(actor, c.req.param('slug'), c.req.param('id')));
  });

  /** Bounded base/staged slide payload of a slides proposal (aligned and rendered by the client). */
  app.get('/api/v1/artifacts/:slug/proposals/:id/slide-diff', async (c) => {
    const actor = c.get('actor');
    return c.json(await deps.proposals.slideDiff(actor, c.req.param('slug'), c.req.param('id')));
  });

  /**
   * Sandbox preview of one side of a proposal for the review drawer (web session only). The
   * descriptor names the token-gated document; the document itself carries no capabilities.
   */
  app.get('/api/v1/artifacts/:slug/proposals/:id/render', async (c) => {
    const actor = c.get('actor');
    const query = parseOrThrow(proposalRenderSideSchema.safeParse(new URL(c.req.url).searchParams.get('side') ?? 'staged'));
    const doc = await deps.proposals.renderDoc(actor, c.req.param('slug'), c.req.param('id'), query);
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.json(doc);
  });

  /** Sanitized startup findings recorded on one staged proposal (never a published version). */
  app.get('/api/v1/artifacts/:slug/proposals/:id/checks', async (c) => {
    const actor = c.get('actor');
    const view = await deps.proposals.listChecks(actor, c.req.param('slug'), c.req.param('id'));
    return c.json(view, 200, { 'Cache-Control': 'no-store' });
  });

  /** Record one desktop + mobile startup run against the proposal's exact staged output. */
  app.post('/api/v1/artifacts/:slug/proposals/:id/checks', async (c) => {
    const actor = requireActor(c);
    const input = parseOrThrow(proposalCheckSubmitSchema.safeParse(await c.req.json().catch(() => ({}))));
    const run = await deps.proposals.submitCheck(actor, c.req.param('slug'), c.req.param('id'), input);
    return c.json(run, 201, { 'Cache-Control': 'no-store' });
  });

  /** Reapply a stale or superseded proposal's original hunks onto the current version as a new proposal. */
  app.post('/api/v1/artifacts/:slug/proposals/:id/reapply', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(reapplyProposalSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.proposals.reapply(actor, c.req.param('slug'), c.req.param('id'), body, idempotencyKeyFrom(c)), 201);
  });

  app.post('/api/v1/artifacts/:slug/proposals/:id/merge', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(mergeProposalSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.proposals.merge(actor, c.req.param('slug'), c.req.param('id'), {
      ...(body.force === undefined ? {} : { force: body.force }),
    }, idempotencyKeyFrom(c));
    return c.json(result);
  });

  app.post('/api/v1/artifacts/:slug/proposals/:id/reject', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(rejectProposalSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.proposals.reject(actor, c.req.param('slug'), c.req.param('id'), body.reason, idempotencyKeyFrom(c)));
  });

  /** M24: owner switch that forces non-owner editors & agents through proposals. */
  app.post('/api/v1/artifacts/:slug/proposal-lock', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(proposalLockSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.proposals.setLock(actor, c.req.param('slug'), body.agent_proposal_lock));
  });

  /** Per-artifact max version limit (default DEFAULT_MAX_VERSIONS_PER_ARTIFACT, explicit 1..ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT). */
  app.put('/api/v1/artifacts/:slug/max-versions', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(artifactMaxVersionsSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(
      await deps.artifacts.setMaxVersions(actor, c.req.param('slug'), body.max_versions, {
        ...(body.truncate ? { truncate: true } : {}),
        ...(body.expected_versions !== undefined ? { expectedVersions: body.expected_versions } : {}),
      }),
    );
  });

  /* ------------------------------ exports ---------------------------- */

  app.post('/api/v1/artifacts/:slug/export', async (c) => {
    const actor = c.get('actor');
    const body = parseOrThrow(exportRequestSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.exports.exportArtifact(actor, c.req.param('slug'), {
      format: body.format,
      ...(body.version === undefined ? {} : { version: body.version }),
      ...(body.pdf === undefined ? {} : { pdf: body.pdf }),
      ...(body.rendered_html === undefined ? {} : { renderedHtml: body.rendered_html }),
    }, idempotencyKeyFrom(c));
    return c.body(new Uint8Array(result.body), 200, {
      'Content-Type': result.contentType,
      'Content-Disposition': `attachment; filename="${result.filename.replace(/[^\w.-]+/g, '_')}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Content-Length': String(result.body.byteLength),
    });
  });

  /**
   * Portable export (Phase 4): `application/zip` attachment with the exact current source,
   * clean assets, and archive-only records behind separate authorization opt-ins.
   */
  app.post('/api/v1/artifacts/:slug/portable', async (c) => {
    const actor = c.get('actor');
    // Strict JSON flags: an empty body keeps both opt-ins off, but malformed JSON is a 400
    // rather than silently defaulting to an archive without requested records.
    const raw = await c.req.text();
    let value: unknown = {};
    if (raw.trim().length > 0) {
      try {
        value = JSON.parse(raw);
      } catch {
        throw invalidRequest('The portable export request body must be valid JSON.');
      }
    }
    const options = parseOrThrow(portableArchiveOptionsSchema.safeParse(value));
    const result = await portable.exportArtifact(actor, c.req.param('slug'), options);
    return c.body(new Uint8Array(result.bytes), 200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${result.filename.replace(/[^\w.-]+/g, '_')}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Content-Length': String(result.bytes.byteLength),
    });
  });

  app.post('/api/v1/exports/bulk', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(bulkExportSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.exports.exportBulk(actor, { scope: body.scope as 'mine' | 'shared' }, idempotencyKeyFrom(c));
    return c.body(new Uint8Array(result.body), 200, {
      'Content-Type': result.contentType,
      'Content-Disposition': `attachment; filename="${result.filename.replace(/[^\w.-]+/g, '_')}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Content-Length': String(result.body.byteLength),
    });
  });

  /* ------------------------------ assets ----------------------------- */

  app.get('/api/v1/artifacts/:slug/assets', async (c) => {
    const actor = c.get('actor');
    return c.json(await deps.assets.list(actor, c.req.param('slug')));
  });

  app.post('/api/v1/artifacts/:slug/assets', async (c) => {
    const actor = requireActor(c);
    const declaredLength = Number(c.req.header('content-length') ?? '0');
    const policy = await deps.policy.get();
    if (Number.isFinite(declaredLength) && declaredLength > policy.MAX_ASSET_BYTES + 1024) {
      throw new ServiceError(
        413,
        'payload_too_large',
        `Upload is ${declaredLength} bytes, exceeding the configured limit of ${policy.MAX_ASSET_BYTES} bytes (MAX_ASSET_BYTES).`,
        { limit: policy.MAX_ASSET_BYTES, observed: declaredLength },
      );
    }
    const form = await c.req.parseBody().catch(() => null);
    const file = form?.['file'];
    if (!(file instanceof File)) {
      throw invalidRequest('Attach the image as the multipart "file" field.');
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const asset = await deps.assets.upload(actor, c.req.param('slug'), {
      filename: file.name || 'upload',
      bytes,
    });
    return c.json({ asset }, 201);
  });

  app.get('/api/v1/artifacts/:slug/assets/:id', async (c) => {
    const actor = c.get('actor');
    const file = await deps.assets.read(actor, c.req.param('slug'), c.req.param('id'));
    return c.body(new Uint8Array(file.bytes), 200, {
      'Content-Type': file.asset.mime,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
      'Cache-Control': 'private, max-age=300',
      'Content-Length': String(file.bytes.byteLength),
    });
  });

  app.delete('/api/v1/artifacts/:slug/assets/:id', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.assets.remove(actor, c.req.param('slug'), c.req.param('id')));
  });

  /* -------------------------- pending edits -------------------------- */

  app.get('/api/v1/artifacts/:slug/pending-edits', async (c) => {
    const actor = c.get('actor');
    const statusParam = new URL(c.req.url).searchParams.get('status') ?? 'open';
    const status = parseOrThrow(pendingEditStatusSchema.safeParse(statusParam));
    return c.json(await deps.pendingEdits.list(actor, c.req.param('slug'), { status }));
  });

  app.post('/api/v1/artifacts/:slug/pending-edits', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(createPendingEditSchema.safeParse(await c.req.json().catch(() => ({}))));
    const request = await deps.pendingEdits.create(actor, c.req.param('slug'), body);
    return c.json({ request }, 201);
  });

  app.patch('/api/v1/artifacts/:slug/pending-edits/:id', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(updatePendingEditSchema.safeParse(await c.req.json().catch(() => ({}))));
    const request = await deps.pendingEdits.update(actor, c.req.param('slug'), c.req.param('id'), {
      status: body.status,
      ...(body.resolved_version === undefined ? {} : { resolvedVersion: body.resolved_version }),
    });
    return c.json({ request });
  });

  /* ------------------------------ storage ---------------------------- */

  app.get('/api/v1/artifacts/:slug/storage', async (c) => {
    const actor = c.get('actor');
    const query = parseOrThrow(storageQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams)));
    if (query.key) {
      return c.json({ namespace: (await deps.storage.usage(actor, c.req.param('slug'))).namespace, record: await deps.storage.get(actor, c.req.param('slug'), query.key) });
    }
    return c.json(await deps.storage.list(actor, c.req.param('slug'), query));
  });

  app.put('/api/v1/artifacts/:slug/storage/:key', async (c) => {
    const actor = c.get('actor');
    const body = parseOrThrow(storageWriteSchema.safeParse(await c.req.json().catch(() => ({}))));
    const record = await deps.storage.set(actor, c.req.param('slug'), decodeURIComponent(c.req.param('key')), body.value, {
      ...(body.if_updated_at === undefined ? {} : { ifUpdatedAt: body.if_updated_at }),
    });
    return c.json({ record });
  });

  app.delete('/api/v1/artifacts/:slug/storage/:key', async (c) => {
    const actor = c.get('actor');
    return c.json(await deps.storage.remove(actor, c.req.param('slug'), decodeURIComponent(c.req.param('key'))));
  });

  app.post('/api/v1/artifacts/:slug/storage/clear', async (c) => {
    const actor = c.get('actor');
    return c.json(await deps.storage.clear(actor, c.req.param('slug')));
  });

  /* ------------------------------ folders ---------------------------- */

  app.get('/api/v1/folders', async (c) => {
    const actor = requireActor(c);
    const folders = await deps.folders.list(actor);
    return c.json({ folders });
  });

  app.post('/api/v1/folders', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(createFolderSchema.safeParse(await c.req.json().catch(() => ({}))));
    const folder = await deps.folders.create(actor, { name: body.name, parentId: body.parent_id ?? null });
    return c.json({ folder }, 201);
  });

  app.get('/api/v1/folders/:id', async (c) => {
    const actor = requireActor(c);
    return c.json({ folder: await deps.folders.view(actor, c.req.param('id')) });
  });

  app.patch('/api/v1/folders/:id', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(updateFolderSchema.safeParse(await c.req.json().catch(() => ({}))));
    const folder = await deps.folders.update(actor, c.req.param('id'), {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.parent_id !== undefined ? { parentId: body.parent_id } : {}),
    });
    return c.json({ folder });
  });

  app.delete('/api/v1/folders/:id', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.folders.remove(actor, c.req.param('id')));
  });

  app.post('/api/v1/folders/:id/grants', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(folderGrantSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.folders.grant(actor, c.req.param('id'), {
      emails: body.emails,
      ...(body.groups ? { groups: body.groups } : {}),
      role: body.role as Role,
    });
    return c.json(result);
  });

  app.post('/api/v1/folders/:id/revoke', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(revokeRequestSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.folders.revoke(actor, c.req.param('id'), body.emails, body.groups ?? []));
  });

  /* ----------------------- stars, tags, filing ----------------------- */

  app.post('/api/v1/artifacts/:slug/star', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.artifacts.star(actor, c.req.param('slug'), true));
  });

  app.delete('/api/v1/artifacts/:slug/star', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.artifacts.star(actor, c.req.param('slug'), false));
  });

  app.put('/api/v1/artifacts/:slug/tags', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(tagsUpdateSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.artifacts.setTags(actor, c.req.param('slug'), body.tags));
  });

  app.patch('/api/v1/artifacts/:slug/folder', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(moveArtifactSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.artifacts.setFolder(actor, c.req.param('slug'), body.folder_id));
  });

  app.post('/api/v1/artifacts/:slug/fork-lock', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(forkLockSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.artifacts.setForkingDisabled(actor, c.req.param('slug'), body.forking_disabled));
  });

  app.post('/api/v1/artifacts/:slug/restore', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(restoreSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.artifacts.restore(actor, c.req.param('slug'), body);
    return c.json({ ...result, url: absoluteUrl(deps.config, result.slug), resource_uri: `curio://${result.slug}` });
  });

  app.post('/api/v1/artifacts/:slug/fork', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(forkSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.artifacts.fork(actor, c.req.param('slug'), body, idempotencyKeyFrom(c));
    return c.json({ ...result, url: absoluteUrl(deps.config, result.slug), resource_uri: `curio://${result.slug}` }, 201);
  });

  /** LC-7: copy an owned artifact along with its uploaded assets. */
  app.post('/api/v1/artifacts/:slug/duplicate', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(duplicateSchema.safeParse(await c.req.json().catch(() => ({}))));
    const result = await deps.artifacts.duplicate(actor, c.req.param('slug'), body);
    return c.json({ ...result, url: absoluteUrl(deps.config, result.slug), resource_uri: `curio://${result.slug}` }, 201);
  });

  /* ----------------------------- comments ---------------------------- */

  app.get('/api/v1/artifacts/:slug/comments', async (c) => {
    const includeResolved = new URL(c.req.url).searchParams.get('resolved') !== 'false';
    const comments = await deps.comments.list(c.get('actor'), c.req.param('slug'), {
      includeResolved,
    });
    return c.json({ comments });
  });

  /**
   * Exact read of one comment thread (the comment and its ancestors) for a viewer who can
   * read comments on `slug`. Never answers for another artifact's comment or while the
   * artifact has a public link (CO-3); agents get exactly the read access they already hold.
   */
  app.get('/api/v1/artifacts/:slug/comments/:id/thread', async (c) => {
    const actor = c.get('actor');
    const params = parseOrThrow(commentThreadParamsSchema.safeParse({ id: c.req.param('id') }));
    c.header('Cache-Control', 'no-store');
    return c.json(await deps.comments.thread(actor, c.req.param('slug'), params.id));
  });

  app.post('/api/v1/artifacts/:slug/comments', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(createCommentSchema.safeParse(await c.req.json().catch(() => ({}))));
    const comment = await deps.comments.add(actor, c.req.param('slug'), {
      body: body.body,
      ...(body.parent_id ? { parent_id: body.parent_id } : {}),
      ...(body.anchor ? { anchor: body.anchor } : {}),
      ...(body.send_to_agent ? { sendToAgent: true } : {}),
    }, idempotencyKeyFrom(c));
    return c.json({ comment }, 201);
  });

  app.post('/api/v1/artifacts/:slug/comments/:id/resolve', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.comments.resolve(actor, c.req.param('slug'), c.req.param('id')));
  });

  app.patch('/api/v1/artifacts/:slug/comments/:id', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(updateCommentSchema.safeParse(await c.req.json().catch(() => ({}))));
    const comment = await deps.comments.edit(actor, c.req.param('slug'), c.req.param('id'), body.body);
    return c.json({ comment });
  });

  app.delete('/api/v1/artifacts/:slug/comments/:id', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.comments.remove(actor, c.req.param('slug'), c.req.param('id')));
  });

  // Human-only (agentRouteRule): ask the agents to retry a failed or cancelled run on a comment.
  app.post('/api/v1/artifacts/:slug/comments/:id/retry', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.comments.retryAgentRun(actor, c.req.param('slug'), c.req.param('id')));
  });

  /* ---------------------- reactions & mentions (M25) ---------------------- */

  app.post('/api/v1/artifacts/:slug/comments/:id/reactions', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(reactionSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(
      await deps.comments.react(actor, c.req.param('slug'), c.req.param('id'), body.emoji as never),
    );
  });

  app.delete('/api/v1/artifacts/:slug/comments/:id/reactions/:emoji', async (c) => {
    const actor = requireActor(c);
    // Hono percent-decodes path params once and leaves malformed sequences (a lone `%`, `%E0%A4%A`)
    // undecoded instead of throwing. Decoding a second time here turned those inputs into an
    // uncaught `URIError` (500); the allowlist below rejects them with a 400.
    const parsed = parseOrThrow(reactionSchema.safeParse({ emoji: c.req.param('emoji') }));
    return c.json(
      await deps.comments.unreact(actor, c.req.param('slug'), c.req.param('id'), parsed.emoji as never),
    );
  });

  /* ------------------ connected always-on agents ------------------ */

  /** Handles the caller currently has registered (online or seen in the last 24 h), for the response of both heartbeat shapes. */
  async function registeredHandles(actor: Actor & { userId: string }): Promise<string[]> {
    return (await deps.agents.listForUser(actor.userId)).map((agent) => agent.handle);
  }

  /**
   * Presence ping for always-on daemons. A single agent sends `agentHeartbeatSchema` and gets
   * `{ agent, ttl_ms, known_handles }`; a daemon running several sends
   * `agentHeartbeatBatchSchema` and gets `{ agents, results, known_handles, ttl_ms }`, where
   * `results` carries one outcome per handle in input order so a handle another daemon holds
   * (409 `handle_in_use`) never drops the rest of the batch.
   */
  app.post('/api/v1/agents/heartbeat', async (c) => {
    const actor = requireActor(c);
    const raw: unknown = await c.req.json().catch(() => ({}));
    if (typeof raw === 'object' && raw !== null && Array.isArray((raw as { agents?: unknown }).agents)) {
      const body = parseOrThrow(agentHeartbeatBatchSchema.safeParse(raw));
      const batch = await deps.agents.heartbeatBatch(actor, body.agents);
      return c.json({
        agents: batch.agents,
        results: batch.results,
        known_handles: await registeredHandles(actor),
        ttl_ms: AGENT_ONLINE_TTL_MS,
      });
    }
    const body = parseOrThrow(agentHeartbeatSchema.safeParse(raw));
    const agent = await deps.agents.heartbeat(actor, body);
    return c.json({ agent, ttl_ms: AGENT_ONLINE_TTL_MS, known_handles: await registeredHandles(actor) });
  });

  app.post('/api/v1/agents/progress', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(agentProgressSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.comments.publishAgentProgress(actor, body));
  });

  // Terminal run summary (duration, step count, status, error) persisted on the comment.
  app.post('/api/v1/agents/run', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(agentRunSchema.safeParse(await c.req.json().catch(() => ({}))));
    return c.json(await deps.comments.recordAgentRun(actor, body));
  });

  app.get('/api/v1/agents', async (c) => {
    const actor = requireActor(c);
    return c.json({ agents: actor.userId ? await deps.agents.listForUser(actor.userId) : [] });
  });

  /**
   * One-shot inbox replay for daemon reconciliation: the same events the SSE stream would
   * replay on connect, without holding a stream open. `since` is a server epoch-ms timestamp.
   */
  app.get('/api/v1/agents/inbox', async (c) => {
    const actor = requireActor(c);
    const sinceParam = c.req.query('since')?.trim();
    const limitParam = c.req.query('limit')?.trim();
    const since = sinceParam ? Number(sinceParam) : Date.now();
    if (!Number.isFinite(since) || since < 0) {
      throw invalidRequest('since must be a non-negative epoch millisecond timestamp.');
    }
    const limit = limitParam ? Number(limitParam) : 100;
    if (!Number.isFinite(limit) || limit < 1) {
      throw invalidRequest('limit must be a positive integer.');
    }
    const result = await deps.agentInbox.replay(actor, Math.floor(since), Math.floor(limit));
    return c.json({ events: result.events, truncated: result.truncated, now: result.now });
  });

  app.get('/api/v1/agents/events', (c) => handleAgentInboxEvents(c, deps));
  // Browser-only invalidations, sharing the user-stream revocation, limits and drain handling.
  app.get('/api/v1/inbox/library-events', (c) => handleAgentInboxEvents(c, deps, 'library'));

  app.delete('/api/v1/agents/:name', async (c) => {
    const actor = requireActor(c);
    const instanceId = new URL(c.req.url).searchParams.get('instance_id');
    const removed = await deps.agents.disconnect(actor, c.req.param('name'), instanceId);
    return c.json({ removed });
  });

  /** Authorized viewers only: `@` autocomplete over the artifact's real principals + caller's connected agents. */
  app.get('/api/v1/artifacts/:slug/mentionables', async (c) => {
    const actor = c.get('actor');
    const base = await deps.comments.mentionables(actor, c.req.param('slug'));
    const agents = actor.userId ? await deps.agents.listForUser(actor.userId) : [];
    return c.json({ ...base, agents });
  });

  /* ------------------------ activity timeline (M25) ---------------------- */

  app.get('/api/v1/artifacts/:slug/activity', async (c) => {
    const actor = c.get('actor');
    const query = parseOrThrow(
      activityQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams)),
    );
    return c.json(await deps.activity.list(actor, c.req.param('slug'), { limit: query.limit }));
  });

  /* ---------------------- personal review inbox ---------------------- */

  /**
   * Signed-in humans only (`agentRouteRule` refuses tokens): open mentions, reviewable
   * proposals, and live confirmations, newest first with keyset paging. Never cached, since
   * eligibility follows the viewer's live permissions.
   */
  app.get('/api/v1/inbox', async (c) => {
    const actor = requireActor(c);
    const query = parseOrThrow(inboxQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams)));
    const page = await deps.reviewInbox.list(actor, { limit: query.limit, cursor: query.cursor });
    c.header('Cache-Control', 'no-store');
    return c.json(page);
  });

  /** Dismiss one mention for the calling user only (idempotent; audited). */
  app.delete('/api/v1/inbox/mentions/:id', async (c) => {
    const actor = requireActor(c);
    const params = parseOrThrow(inboxMentionDismissSchema.safeParse({ id: c.req.param('id') }));
    c.header('Cache-Control', 'no-store');
    return c.json(await deps.reviewInbox.dismissMention(actor, params.id));
  });

  app.get('/api/v1/artifacts/:slug/live-preview', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json(await deps.collab.livePreview(requireActor(c), c.req.param('slug')));
  });

  app.post('/api/v1/artifacts/:slug/snapshot', async (c) => {
    const actor = requireActor(c);
    const policy = await deps.policy.get();
    const access = await resolveAccess(deps.repo, actor, c.req.param('slug'), { policy });
    assertCan(access, 'edit', policy);
    const version = await deps.collab.saveNamed(access.artifact, actor);
    return c.json({
      slug: access.artifact.slug,
      saved: version !== null,
      version,
      message: version === null ? 'Nothing changed since the last snapshot.' : `Saved v${version}.`,
    });
  });

  /* --------------------------- confirmations ------------------------- */

  app.get('/api/v1/confirmations', async (c) => {
    const actor = requireActor(c);
    return c.json({ confirmations: await deps.confirmations.list(actor) });
  });

  app.get('/api/v1/confirmations/:id', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.confirmations.get(actor, c.req.param('id')));
  });

  app.post('/api/v1/confirmations/:id/approve', async (c) => {
    const actor = requireActor(c);
    // AUTH-6/HL-2: cookie-less plugin actors must prove browser context + code.
    const body = await c.req.json().catch(() => ({}));
    const code = typeof (body as { code?: unknown }).code === 'string' ? (body as { code: string }).code : null;
    return c.json(
      await deps.confirmations.decide(actor, c.req.param('id'), 'approve', {
        secFetchSite: c.req.header('sec-fetch-site') ?? null,
        code,
      }),
    );
  });

  app.post('/api/v1/confirmations/:id/deny', async (c) => {
    const actor = requireActor(c);
    const body = await c.req.json().catch(() => ({}));
    const code = typeof (body as { code?: unknown }).code === 'string' ? (body as { code: string }).code : null;
    return c.json(
      await deps.confirmations.decide(actor, c.req.param('id'), 'deny', {
        secFetchSite: c.req.header('sec-fetch-site') ?? null,
        code,
      }),
    );
  });

  /* ------------------------------ tokens ----------------------------- */

  /* --------------------------- preferences --------------------------- */

  /** EM-2/WEB-6: notification preferences (opt-in comment email). */
  app.get('/api/v1/preferences', async (c) => {
    const actor = requireActor(c);
    const prefs = await deps.repo.userPreferences(actor.userId);
    if (!prefs) return c.json({ error: 'not_found' }, 404);
    return c.json(prefs);
  });

  app.put('/api/v1/preferences', async (c) => {
    const actor = requireActor(c);
    const body = parseOrThrow(preferencesUpdateSchema.safeParse(await c.req.json().catch(() => ({}))));
    const prefs = await deps.repo.setUserPreferences(actor.userId, body);
    if (!prefs) return c.json({ error: 'not_found' }, 404);
    await recordAudit(deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'user.preferences_updated',
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { comment_notifications: prefs.comment_notifications },
    });
    return c.json(prefs);
  });

  app.get('/api/v1/tokens/connection', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json(await deps.tokens.connectionStatus(requireActor(c)));
  });

  app.get('/api/v1/tokens', async (c) => {
    const actor = requireActor(c);
    const now = Date.now();
    const tokens = (await deps.tokens.list(actor.user)).filter(
      (token) => token.revokedAt === null && (token.expiresAt === null || token.expiresAt > now),
    );
    return c.json({
      tokens: tokens.map((token) => ({
        id: token.id,
        name: token.name,
        prefix: token.prefix,
        scopes: token.scopes,
        artifact_scope: token.artifactScopeJson ? (JSON.parse(token.artifactScopeJson) as string[]) : null,
        created_at: token.createdAt,
        last_used_at: token.lastUsedAt,
        expires_at: token.expiresAt,
        revoked_at: token.revokedAt,
      })),
    });
  });

  app.post('/api/v1/tokens/revoke-all', async (c) => {
    const actor = requireActor(c);
    if (actor.via !== 'web') {
      throw new ServiceError(
        403,
        'access_denied',
        'This action requires a signed-in browser session; API tokens cannot perform it.',
      );
    }
    const body = parseOrThrow(
      z
        .object({
          scope: z.enum(['all', 'oauth']).default('all'),
          prefix_name: z.string().trim().min(1).max(100).optional(),
        })
        .strict()
        .safeParse(await c.req.json().catch(() => ({}))),
    );
    const now = Date.now();
    const prefixName = body.prefix_name;
    let revokedCount: number;
    // Set when only particular tokens were revoked; null when every token of the user was.
    let revokedIds: string[] | null = null;

    if (body.scope === 'all' && !prefixName) {
      revokedCount = await deps.repo.revokeAllTokens(actor.userId, now);
    } else {
      const outcome = await deps.repo.transaction(async (tx) => {
        const activeRows = await tx.query.all<{ id: string; kind: string; name: string }>(
          sql`SELECT id, kind, name FROM api_tokens WHERE user_id = ${actor.userId} AND revoked_at IS NULL`,
        );
        const matchingIds = activeRows
          .filter((row) => {
            if (body.scope === 'oauth' && row.kind !== 'oauth' && !row.name.startsWith('oauth:')) {
              return false;
            }
            if (prefixName && !row.name.startsWith(prefixName)) {
              return false;
            }
            return true;
          })
          .map((row) => row.id);
        let total = 0;
        for (let i = 0; i < matchingIds.length; i += 200) {
          const batch = matchingIds.slice(i, i + 200);
          const idClauses = sql.join(
            batch.map((id) => sql`${id}`),
            sql`, `,
          );
          const { changes } = await tx.query.run(
            sql`UPDATE api_tokens SET revoked_at = ${now} WHERE user_id = ${actor.userId} AND revoked_at IS NULL AND id IN (${idClauses})`,
          );
          total += changes;
        }
        return { total, ids: matchingIds };
      });
      revokedCount = outcome.total;
      revokedIds = outcome.ids;
    }

    // End the streams those credentials hold open, here and on every replica. Only the
    // revoked tokens lose theirs: tokens outside the chosen scope or name prefix, and
    // browser sessions, keep their streams.
    if (revokedIds === null) deps.broker.tokenRevoked(actor.userId, null);
    else for (const id of revokedIds) deps.broker.tokenRevoked(actor.userId, id);

    await recordAudit(deps.repo, {
      ts: now,
      actorType: 'human',
      actorId: actor.userId,
      action: 'token.revoked_all',
      targetEmail: actor.user.email,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        scope: body.scope,
        ...(prefixName ? { prefix_name: prefixName } : {}),
        revoked_count: revokedCount,
      },
    });
    return c.json({ ok: true, revoked_count: revokedCount, scope: body.scope });
  });

  app.post('/api/v1/tokens', async (c) => {
    const actor = requireActor(c);
    const input = parseOrThrow(createTokenSchema.safeParse(await c.req.json().catch(() => ({}))));
    const created = await deps.tokens.create(actor.user, {
      name: input.name,
      scopes: input.scopes as never,
      expires_at: input.expires_at,
      artifactScope: input.artifact_scope,
    });
    // The plaintext token is returned exactly once and never logged or emailed (EM-3).
    return c.json(
      {
        token: created.token,
        token_record: {
          id: created.record.id,
          name: created.record.name,
          prefix: created.record.prefix,
          scopes: created.record.scopes,
          artifact_scope: created.record.artifactScopeJson ? JSON.parse(created.record.artifactScopeJson) : null,
          created_at: created.record.createdAt,
          expires_at: created.record.expiresAt,
        },
      },
      201,
    );
  });

  app.delete('/api/v1/tokens/:id', async (c) => {
    const actor = requireActor(c);
    return c.json(await deps.tokens.revoke(actor, c.req.param('id')));
  });

  return app;
}

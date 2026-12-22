/**
 * MCP 2026-07-28 `subscriptions/listen` over the broker.
 *
 * A listen request asks one long-lived SSE stream to deliver `notifications/resources/updated`
 * for every listed resource URI. The SDK entry validates the envelope and filter, writes the
 * acknowledgement and owns the wire stream; this module supplies the per-request change-event
 * bus, admits the work under the same bounded subscription admission as legacy
 * `resources/subscribe`, authorizes every requested URI once, and tears the stream down on
 * revocation, credential expiry, drain or disconnect.
 */

import {
  classifyInboundRequest,
  isJsonContentType,
  type McpHttpHandler,
  type ServerEvent,
  type ServerEventBus,
} from '@modelcontextprotocol/server';
import { TOOL_SCOPES, hasScope } from '@curio/shared';
import type { Actor } from '../../context.js';
import type { Access } from '../../services/sharing.js';
import {
  SubscriberLimitError,
  type SubscribeLimits,
  type SubscriptionHandle,
} from '../../services/broker.js';
import { ServiceError } from '../../services/errors.js';
import type { PolicyValues } from '../../services/policy.js';
import {
  DEFAULT_MCP_SUBSCRIPTION_LIMITS,
  MCP_LIMIT_RETRY_AFTER_SECONDS,
  McpSubscriptionLimitError,
  type McpSubscriptionAdmission,
  type McpSubscriptionLimits,
  type SubscriptionReservation,
} from './sessions.js';
import {
  MCP_RETRYABLE_SUBSCRIPTION_CODE,
  resolveSubscriptionAccess,
} from './resources.js';
import type { McpDeps } from './contracts.js';
import { slugFrom } from './uri.js';
import type { ReadinessGate } from '../health.js';

/** The single modern revision this server implements; matches `MODERN_PROTOCOL_VERSION`. */
const MODERN_REVISION = '2026-07-28';

/** Node clamps larger setTimeout delays to 1 ms, so long expiries re-arm in chunks below it. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** Credentials without a token row have no expiry signal, so their stream is capped at 15 minutes. */
const TOKENLESS_STREAM_MAX_MS = 15 * 60 * 1000;

/** MCP route state a modern listen stream needs beyond the shared `McpDeps`. */
export interface ModernListenRouteOptions {
  /** Replica-wide admission shared with the legacy subscribe handlers. */
  subscriptions?: McpSubscriptionAdmission | undefined;
  /** Per-artifact/per-principal/per-replica subscription caps. */
  subscriptionLimits?: McpSubscriptionLimits | undefined;
  /** Drain signal: a draining replica ends every live listen stream gracefully. */
  readiness?: Pick<ReadinessGate, 'isDraining' | 'onDrain'> | undefined;
}

export interface ModernListenPrepareInput {
  deps: McpDeps;
  actor: Actor;
  request: Request;
  parsedBody: unknown;
  route: ModernListenRouteOptions;
}

export interface ModernListenController {
  /** The per-request change-event bus handed to `createMcpHandler`. */
  readonly bus: ServerEventBus;
  /** SSE comment-frame keepalive cadence from `SSE_KEEPALIVE_MS`. */
  readonly keepAliveMs: number;
  bindHandler(handler: McpHttpHandler): void;
  /**
   * Finalize the handler response: if the SDK opened a live stream, subscribe the broker for
   * each authorized URI and return `holdsStream: true` so the caller does not close the
   * handler when `fetch` resolves. Otherwise release all prepared state and return the
   * response to emit (`holdsStream: false`).
   */
  complete(response: Response): Promise<{ response: Response; holdsStream: boolean }>;
  /** Release every resource after the modern request path fails before returning a stream. */
  abort(): void;
}

export type ModernListenPreparation =
  | { kind: 'none' }
  | { kind: 'response'; response: Response }
  | { kind: 'listen'; parsedBody: unknown; controller: ModernListenController };

interface ListenRequestInfo {
  id: string | number;
  body: Record<string, unknown>;
  params: Record<string, unknown>;
  notifications: Record<string, unknown>;
  /** The requested URI list verbatim, or undefined when the filter omitted it. */
  resourceSubscriptions: string[] | undefined;
}

interface ReservationEntry {
  artifactId: string;
  reservation: SubscriptionReservation | undefined;
  committed: boolean;
}

interface CredentialState {
  valid: boolean;
  expiresAt: number | null;
}

interface ListenEventBus extends ServerEventBus {
  readonly listenerCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recognize a modern `subscriptions/listen` request the SDK will serve past its validation
 * ladder, so we can rewrite its filter before `handler.fetch` without pre-empting the SDK's
 * own errors for malformed envelopes, missing headers or invalid params.
 */
function parseListenRequest(request: Request, parsedBody: unknown): ListenRequestInfo | null {
  if (request.method.toUpperCase() === 'POST' && !isJsonContentType(request.headers.get('content-type'))) {
    return null;
  }
  if (!isRecord(parsedBody) || parsedBody.method !== 'subscriptions/listen') return null;
  const protocolVersionHeader = request.headers.get('mcp-protocol-version') ?? undefined;
  const mcpMethodHeader = request.headers.get('mcp-method') ?? undefined;
  const mcpNameHeader = request.headers.get('mcp-name') ?? undefined;
  const outcome = classifyInboundRequest({
    httpMethod: request.method.toUpperCase(),
    ...(protocolVersionHeader !== undefined ? { protocolVersionHeader } : {}),
    ...(mcpMethodHeader !== undefined ? { mcpMethodHeader } : {}),
    ...(mcpNameHeader !== undefined ? { mcpNameHeader } : {}),
    body: parsedBody,
  });
  if (outcome.kind !== 'modern' || outcome.messageKind !== 'request') return null;
  if (outcome.message.method !== 'subscriptions/listen') return null;
  if (outcome.classification.revision !== MODERN_REVISION) return null;
  // Missing standard headers are answered by the SDK's own ladder (`-32020`).
  if (protocolVersionHeader === undefined || mcpMethodHeader === undefined) return null;
  const params = outcome.message.params;
  if (!isRecord(params)) return null;
  const notifications = params.notifications;
  if (!isRecord(notifications)) return null;
  for (const key of ['toolsListChanged', 'promptsListChanged', 'resourcesListChanged'] as const) {
    const value = notifications[key];
    if (value !== undefined && typeof value !== 'boolean') return null;
  }
  const rawSubscriptions = notifications.resourceSubscriptions;
  if (rawSubscriptions !== undefined) {
    if (!Array.isArray(rawSubscriptions)) return null;
    if (!rawSubscriptions.every((uri): uri is string => typeof uri === 'string')) return null;
  }
  return {
    id: outcome.message.id,
    body: parsedBody,
    params,
    notifications,
    resourceSubscriptions: rawSubscriptions,
  };
}

function jsonRpcErrorResponse(
  status: number,
  id: string | number,
  code: number,
  message: string,
  data?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Response {
  return Response.json(
    {
      jsonrpc: '2.0',
      error: { code, message, ...(data !== undefined ? { data } : {}) },
      id,
    },
    { status, headers: extraHeaders },
  );
}

function invalidParamsResponse(id: string | number, message: string): Response {
  return jsonRpcErrorResponse(200, id, -32602, message);
}

/**
 * JSON-RPC retryable capacity refusal, matching legacy `resources/subscribe` data shape while
 * selecting the HTTP status and `Retry-After` header the transport contract names.
 */
function capacityResponse(
  id: string | number,
  scope: 'principal' | 'replica' | 'user' | 'artifact',
  limit: number,
  observed: number | undefined,
  message: string,
): Response {
  const status = scope === 'principal' || scope === 'user' ? 429 : 503;
  return jsonRpcErrorResponse(
    status,
    id,
    MCP_RETRYABLE_SUBSCRIPTION_CODE,
    message,
    {
      retryable: true,
      scope,
      limit,
      ...(observed !== undefined ? { observed } : {}),
      retry_after: MCP_LIMIT_RETRY_AFTER_SECONDS,
    },
    { 'Retry-After': String(MCP_LIMIT_RETRY_AFTER_SECONDS) },
  );
}

function brokerCapacityResponse(
  id: string | number,
  error: SubscriberLimitError,
): Response {
  return capacityResponse(
    id,
    error.scope,
    error.limit,
    undefined,
    `Cannot listen to the requested resources: ${error.message} Retry after an existing subscription is released.`,
  );
}

function isEventStreamResponse(response: Response): boolean {
  return (
    response.status === 200 &&
    (response.headers.get('content-type') ?? '').toLowerCase().startsWith('text/event-stream')
  );
}

/** Copy the SDK's SSE response with the proxy/buffering headers every live stream carries. */
function withListenHeaders(response: Response): Response {
  if (!isEventStreamResponse(response)) return response;
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-cache, no-store, no-transform');
  headers.set('X-Accel-Buffering', 'no');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Build a new body object for the rewritten filter; never mutate the shared parsed input. */
function buildRewrittenBody(info: ListenRequestInfo, authorized: string[]): Record<string, unknown> {
  const notifications =
    info.resourceSubscriptions === undefined
      ? info.notifications
      : { ...info.notifications, resourceSubscriptions: authorized };
  return {
    ...info.body,
    params: {
      ...info.params,
      notifications,
    },
  };
}

/**
 * One URI is authorized like legacy `resources/subscribe`: `curio:read`, a slug `slugFrom`
 * resolves, the credential's artifact allowlist, and current read access. Missing, forbidden
 * and out-of-scope URIs all answer `null`, so a listen filter cannot tell them apart.
 */
async function authorizedArtifactId(
  deps: McpDeps,
  actor: Actor,
  policy: PolicyValues,
  uri: string,
): Promise<string | null> {
  const slug = slugFrom(uri);
  if (!slug) return null;
  if (actor.artifactScope && !actor.artifactScope.includes(slug)) return null;
  try {
    const access: Access = await resolveSubscriptionAccess(deps, actor, actor.clientName, slug, policy);
    return access.artifact.id;
  } catch (error) {
    if (error instanceof ServiceError && (error.status === 403 || error.status === 404)) return null;
    throw error;
  }
}

function createListenBus(onLastUnsubscribe: () => void): ListenEventBus {
  const listeners = new Set<(event: ServerEvent) => void>();
  return {
    publish(event) {
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // A stream that fails to enqueue must not stop delivery to the others.
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      let live = true;
      return () => {
        if (!live) return;
        live = false;
        listeners.delete(listener);
        if (listeners.size === 0) onLastUnsubscribe();
      };
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

interface ListenControllerInput {
  deps: McpDeps;
  actor: Actor;
  route: ModernListenRouteOptions;
  id: string | number;
  /** Authorized URI -> broker artifact id and its pending admission reservation. */
  entries: Map<string, ReservationEntry>;
}

function createListenController(input: ListenControllerInput): ModernListenController {
  const { deps, actor, route, id, entries } = input;
  const subscriptions = route.subscriptions;
  const clientLimits: SubscribeLimits | undefined = route.subscriptionLimits;
  const liveSubscriptions = new Map<string, SubscriptionHandle>();
  /** Updates delivered between broker subscribe and the post-subscribe access re-check. */
  const queuedUpdates = new Map<string, number>();
  let revalidating = true;
  let desired = entries.size;
  let handler: McpHttpHandler | undefined;
  let held = false;
  let disposed = false;
  let ending = false;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let stopTokenListener: (() => void) | undefined;
  let stopDrainListener: (() => void) | undefined;

  function releaseEntry(uri: string): void {
    const entry = entries.get(uri);
    if (!entry) return;
    entries.delete(uri);
    if (entry.committed) subscriptions?.remove();
    else entry.reservation?.release();
    if (desired > 0) {
      desired -= 1;
      subscriptions?.adjustDesired(-1);
    }
  }

  /**
   * Release every resource exactly once: broker subscriptions, admission counts, desired
   * gauge, expiry timer, token-revocation listener, drain listener and the handler itself
   * when this cleanup was triggered by a client cancel or error rather than our own end.
   */
  function cleanup(): void {
    if (disposed) return;
    disposed = true;
    queuedUpdates.clear();
    for (const [uri, handle] of [...liveSubscriptions]) {
      liveSubscriptions.delete(uri);
      handle.unsubscribe();
    }
    for (const uri of [...entries.keys()]) releaseEntry(uri);
    if (desired > 0) {
      const remaining = desired;
      desired = 0;
      subscriptions?.adjustDesired(-remaining);
    }
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
    if (stopTokenListener !== undefined) {
      stopTokenListener();
      stopTokenListener = undefined;
    }
    if (stopDrainListener !== undefined) {
      stopDrainListener();
      stopDrainListener = undefined;
    }
    if (handler !== undefined && !ending) {
      ending = true;
      void handler.close().catch(() => undefined);
    }
  }

  /** Graceful server-side end: `handler.close()` writes the complete result and closes SSE. */
  function endStream(): void {
    if (disposed || ending) return;
    ending = true;
    const current = handler;
    if (current !== undefined) void current.close().catch(() => undefined);
    cleanup();
  }

  function stopUri(uri: string): void {
    if (disposed) return;
    queuedUpdates.delete(uri);
    const handle = liveSubscriptions.get(uri);
    const entry = entries.get(uri);
    if (handle === undefined && entry === undefined) return;
    if (handle !== undefined) {
      liveSubscriptions.delete(uri);
      handle.unsubscribe();
    }
    releaseEntry(uri);
    if (liveSubscriptions.size === 0) endStream();
  }

  /** Re-read the credential row and account state; plugin identities have no token row. */
  async function readCredentialState(): Promise<CredentialState> {
    if (actor.userId !== null) {
      const user = await deps.repo.findUserById(actor.userId);
      if (user === undefined || user.deactivatedAt !== null) return { valid: false, expiresAt: null };
    }
    if (actor.tokenId === null) return { valid: true, expiresAt: null };
    const token = await deps.repo.findTokenById(actor.tokenId);
    if (token === undefined || token.revokedAt !== null || token.userId !== actor.userId) {
      return { valid: false, expiresAt: null };
    }
    if (token.expiresAt !== null && token.expiresAt <= Date.now()) {
      return { valid: false, expiresAt: null };
    }
    return { valid: true, expiresAt: token.expiresAt };
  }

  /** Arm an expiry timer in Node-safe chunks, re-checking the real deadline on each wake. */
  function scheduleExpiry(deadline: number): void {
    if (disposed) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      endStream();
      return;
    }
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      if (disposed) return;
      if (deadline <= Date.now()) {
        endStream();
        return;
      }
      scheduleExpiry(deadline);
    }, Math.min(remaining, MAX_TIMER_DELAY_MS));
    expiryTimer.unref?.();
  }

  const bus = createListenBus(cleanup);

  function bindHandler(value: McpHttpHandler): void {
    handler = value;
  }

  async function complete(response: Response): Promise<{ response: Response; holdsStream: boolean }> {
    if (disposed) return { response: withListenHeaders(response), holdsStream: false };
    if (!isEventStreamResponse(response) || bus.listenerCount === 0) {
      // SDK refusal or an empty honoured filter: the SDK already ended that stream.
      cleanup();
      return { response: withListenHeaders(response), holdsStream: false };
    }

    // Register end listeners before any await so a revocation or drain cannot slip past.
    if (actor.tokenId !== null) {
      const tokenId = actor.tokenId;
      stopTokenListener = deps.broker.onTokenRevoked((userId, revokedTokenId) => {
        if (actor.userId === userId && (revokedTokenId === null || revokedTokenId === tokenId)) {
          endStream();
        }
      });
    }
    if (route.readiness !== undefined) {
      stopDrainListener = route.readiness.onDrain(() => endStream());
    }

    let credential: CredentialState = { valid: false, expiresAt: null };
    if (!disposed) {
      try {
        credential = await readCredentialState();
      } catch (error) {
        cleanup();
        throw error;
      }
      if (!credential.valid && !disposed) endStream();
    }

    if (!disposed) {
      let capacityError: SubscriberLimitError | null = null;
      try {
        for (const [uri, entry] of entries) {
          const handle = deps.broker.subscribe(
            {
              artifactId: entry.artifactId,
              userId: actor.userId,
              tokenId: actor.tokenId,
              publicLink: false,
              deliver: (event) => {
                if (disposed) return;
                if (event.type === 'resource_updated' || event.type === 'version_updated') {
                  if (revalidating) {
                    queuedUpdates.set(uri, (queuedUpdates.get(uri) ?? 0) + 1);
                    return;
                  }
                  bus.publish({ kind: 'resource_updated', uri });
                  return;
                }
                if (event.type === 'access_revoked' || event.type === 'artifact_deleted') {
                  stopUri(uri);
                }
              },
            },
            clientLimits,
          );
          liveSubscriptions.set(uri, handle);
        }
      } catch (error) {
        if (error instanceof SubscriberLimitError) capacityError = error;
        else {
          cleanup();
          throw error;
        }
      }

      if (capacityError !== null) {
        // All-or-nothing: cancel the not-yet-returned stream and release every reservation.
        route.subscriptions?.reject();
        await response.body?.cancel().catch(() => undefined);
        cleanup();
        return { response: brokerCapacityResponse(id, capacityError), holdsStream: false };
      }

      // The broker counts these subscriptions from here on, so hand the reservations over before
      // awaiting anything: holding both would charge a concurrent open twice.
      for (const entry of entries.values()) {
        entry.reservation?.commit();
        entry.committed = true;
      }

      // Re-read the credential, policy and every URI now that the broker subscriptions exist:
      // a revocation, deletion or deactivation between prepare and subscribe was not signalled
      // to this subscriber, so its access must be confirmed again before the stream is held open.
      if (!disposed) {
        try {
          credential = await readCredentialState();
          if (!disposed && credential.valid) {
            const policy = await deps.policy.get();
            const allowed = new Set<string>();
            for (const uri of [...entries.keys()]) {
              if (disposed) break;
              const entry = entries.get(uri);
              if (!entry) continue;
              const artifactId = await authorizedArtifactId(deps, actor, policy, uri);
              if (artifactId !== null && artifactId === entry.artifactId && entries.has(uri)) {
                allowed.add(uri);
              }
            }
            if (!disposed) {
              for (const uri of [...liveSubscriptions.keys()]) {
                if (!allowed.has(uri)) stopUri(uri);
              }
            }
          }
          if (!disposed && !credential.valid) endStream();
        } catch (error) {
          cleanup();
          throw error;
        }
      }

      if (!disposed) {
        revalidating = false;
        for (const [uri, count] of queuedUpdates) {
          if (!liveSubscriptions.has(uri)) continue;
          for (let index = 0; index < count; index += 1) {
            bus.publish({ kind: 'resource_updated', uri });
          }
        }
        queuedUpdates.clear();

        held = true;

        const deadline =
          actor.tokenId === null ? Date.now() + TOKENLESS_STREAM_MAX_MS : credential.expiresAt;
        if (deadline !== null) scheduleExpiry(deadline);
      }
    }

    return { response: withListenHeaders(response), holdsStream: held && !disposed };
  }

  return {
    bus,
    keepAliveMs: deps.config.SSE_KEEPALIVE_MS,
    bindHandler,
    complete,
    abort: cleanup,
  };
}

/**
 * Prepare one modern request for the listen path. Malformed envelopes and header mismatches
 * return `kind: 'none'` so the SDK answers them with its own validation errors; a well-formed
 * listen request is capped and admitted before authorization, then rewritten to its
 * authorized, deduplicated URI list.
 */
export async function prepareModernListen(
  input: ModernListenPrepareInput,
): Promise<ModernListenPreparation> {
  const { deps, actor, request, parsedBody, route } = input;
  const info = parseListenRequest(request, parsedBody);
  if (info === null) return { kind: 'none' };

  const distinct = [...new Set(info.resourceSubscriptions ?? [])];
  const perUserLimit = route.subscriptionLimits?.perUser ?? DEFAULT_MCP_SUBSCRIPTION_LIMITS.perUser;
  if (distinct.length > perUserLimit) {
    return {
      kind: 'response',
      response: invalidParamsResponse(
        info.id,
        `Invalid params: subscriptions/listen requested ${distinct.length} distinct resource URIs; the per-user subscription limit is ${perUserLimit} distinct resource URIs. Request ${perUserLimit} or fewer.`,
      ),
    };
  }

  const principal = actor.userId ?? 'agent';
  const reservations = new Map<string, SubscriptionReservation>();
  if (route.subscriptions !== undefined) {
    for (const uri of distinct) {
      try {
        reservations.set(uri, route.subscriptions.reserve(principal));
      } catch (error) {
        for (const reservation of reservations.values()) reservation.release();
        if (error instanceof McpSubscriptionLimitError) {
          return {
            kind: 'response',
            response: capacityResponse(
              info.id,
              error.scope,
              error.limit,
              error.observed,
              error.message,
            ),
          };
        }
        throw error;
      }
    }
  }

  let desired = distinct.length;
  if (desired > 0) route.subscriptions?.adjustDesired(desired);
  const authorized: { uri: string; artifactId: string }[] = [];
  try {
    if (distinct.length > 0 && hasScope(actor.scopes, TOOL_SCOPES.curio_get)) {
      const policy = await deps.policy.get();
      for (const uri of distinct) {
        const artifactId = await authorizedArtifactId(deps, actor, policy, uri);
        if (artifactId !== null) authorized.push({ uri, artifactId });
      }
    }
  } catch (error) {
    for (const reservation of reservations.values()) reservation.release();
    if (desired > 0) route.subscriptions?.adjustDesired(-desired);
    desired = 0;
    throw error;
  }

  const authorizedSet = new Set(authorized.map((item) => item.uri));
  for (const uri of distinct) {
    if (authorizedSet.has(uri)) continue;
    reservations.get(uri)?.release();
    reservations.delete(uri);
  }
  const released = distinct.length - authorized.length;
  if (released > 0) {
    desired -= released;
    route.subscriptions?.adjustDesired(-released);
  }

  const entries = new Map<string, ReservationEntry>();
  for (const item of authorized) {
    entries.set(item.uri, {
      artifactId: item.artifactId,
      reservation: reservations.get(item.uri),
      committed: false,
    });
  }

  const rewritten = buildRewrittenBody(
    info,
    authorized.map((item) => item.uri),
  );
  return {
    kind: 'listen',
    parsedBody: rewritten,
    controller: createListenController({ deps, actor, route, id: info.id, entries }),
  };
}

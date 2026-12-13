/**
 * SSE live updates per artifact (RD-7). Authorization happens on connect; the stream is
 * closed as soon as access is revoked or the artifact is deleted (AC-6).
 *
 * Hardening: each connection buffers at most `maxQueue` events (oldest dropped, with a
 * `resync` frame so the client refetches instead of replaying a stale backlog), the broker
 * caps concurrent subscribers per artifact and per user, and streams end themselves when the
 * server starts draining so a shutdown never waits on idle live connections.
 */

import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { SCOPE, hasScope } from '@curio/shared';
import type { AppEnv } from '../context.js';
import type { Repo } from '../db/repo.js';
import type { Broker, BrokerEvent, SubscribeLimits } from '../services/broker.js';
import { SubscriberLimitError } from '../services/broker.js';
import type { PolicyService } from '../services/policy.js';
import { assertCan, resolveAccess } from '../services/sharing.js';
import { ServiceError } from '../services/errors.js';
import type { ReadinessGate } from './health.js';

/** Default per-connection backlog before the oldest events are dropped and a `resync` is sent. */
export const SSE_MAX_QUEUE = 500;
/** Concurrent live subscribers allowed per artifact and per user (server-wide, all transports). */
export const SSE_SUBSCRIBER_LIMITS: SubscribeLimits = { perArtifact: 500, perUser: 25 };
/** `Retry-After` for a stream refused by a subscriber cap. */
export const SSE_LIMIT_RETRY_AFTER_SECONDS = 5;
/** Reconnection hint sent with the `server_shutdown` frame when the server drains. */
export const SSE_SHUTDOWN_RETRY_MS = 2_000;
/** Default SSE keepalive interval; stays comfortably below ~15-16 s CDN/proxy idle cutoffs. */
export const DEFAULT_SSE_KEEPALIVE_MS = 10_000;

/**
 * Apply small negative jitter (at most 10%, capped at 1 s) so reconnect waves stagger writes
 * without ever exceeding `baseMs`.
 */
export function jitteredKeepaliveMs(baseMs: number): number {
  const jitterCap = Math.min(1_000, Math.floor(baseMs * 0.1));
  if (jitterCap <= 0) return Math.max(1, Math.floor(baseMs));
  return Math.max(1, Math.floor(baseMs - Math.random() * jitterCap));
}

/** Events that end the stream; they are never dropped from a full backlog. */
const TERMINAL_EVENTS: ReadonlySet<BrokerEvent['type']> = new Set(['access_revoked', 'artifact_deleted']);

export interface EventsDeps {
  repo: Repo;
  policy: PolicyService;
  broker: Broker;
  /** Shutdown coordination: draining ends every live stream with a retry hint. */
  readiness: ReadinessGate;
  maxQueue?: number;
  subscriberLimits?: SubscribeLimits;
  keepaliveMs?: number;
}

export function eventsRoutes(deps: EventsDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const maxQueue = deps.maxQueue ?? SSE_MAX_QUEUE;
  const subscriberLimits = deps.subscriberLimits ?? SSE_SUBSCRIBER_LIMITS;
  const keepaliveMs = deps.keepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS;

  app.get('/api/artifacts/:slug/events', async (c) => {
    const actor = c.get('actor');
    const policy = await deps.policy.get();
    let access;
    try {
      const slug = c.req.param('slug');
      if (actor.via === 'agent') {
        if (!hasScope(actor.scopes, SCOPE.READ)) {
          throw new ServiceError(
            403,
            'missing_scope',
            `This token lacks the "${SCOPE.READ}" scope required for GET ${c.req.path}.`,
            { required_scope: SCOPE.READ },
          );
        }
        if (actor.artifactScope && !actor.artifactScope.includes(slug)) {
          throw new ServiceError(
            403,
            'artifact_scope_violation',
            `This token is scoped to ${actor.artifactScope.join(', ')} and cannot access "${slug}".`,
            { allowed: actor.artifactScope },
          );
        }
      }
      if (!actor.userId && !policy.POLICY_PUBLIC_LINKS) {
        throw new ServiceError(403, 'access_denied', 'You do not have access to this artifact.');
      }
      access = await resolveAccess(deps.repo, actor, slug, { policy });
      assertCan(access, 'read', policy);
    } catch (error) {
      if (error instanceof ServiceError) {
        return c.json({ error: error.code, message: error.message }, error.status as 403);
      }
      throw error;
    }

    const artifactId = access.artifact.id;
    const slug = access.artifact.slug;
    const userId = actor.userId;
    const publicLink = access.viaPublicLink;
    const initialVersion = access.artifact.currentVersion;

    // Per-connection backlog. Events that arrive while the writer is parked (or blocked on
    // a slow consumer) wait here; the cap keeps the newest `maxQueue` and reports the drop.
    let closed = false;
    let draining = false;
    let dropped = 0;
    const queue: BrokerEvent[] = [];
    let wake: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearHeartbeat = (): void => {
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
    const enqueue = (event: BrokerEvent): void => {
      if (closed) return;
      if (queue.length >= maxQueue && !TERMINAL_EVENTS.has(event.type)) {
        // Heartbeats are expendable; terminal events must get through (and end the stream).
        if (event.type === 'keepalive') return;
        const oldest = queue.findIndex((queued) => !TERMINAL_EVENTS.has(queued.type));
        if (oldest !== -1) {
          queue.splice(oldest, 1);
          dropped += 1;
        }
      }
      queue.push(event);
      notify();
    };

    // Subscribe before the stream starts so a refused connection can still answer with a
    // JSON 429/503: once the SSE response is underway the status code is fixed at 200.
    let subscription;
    try {
      subscription = deps.broker.subscribe(
        // AUTH-3: a session-backed stream closes when that session is revoked; a
        // token-backed one closes when that token is revoked (neither touches the other).
        { artifactId, userId, sessionId: actor.sessionId ?? null, tokenId: actor.tokenId ?? null, publicLink, deliver: enqueue },
        subscriberLimits,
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
        // Too many streams for one user is the client's doing (429); a saturated artifact
        // is a server-side capacity problem (503).
        error.scope === 'user' ? 429 : 503,
      );
    }

    let response: Response;
    try {
      response = streamSSE(c, async (stream) => {
        const closeStream = (): void => {
          closed = true;
          clearHeartbeat();
          notify();
        };

        stream.onAbort(closeStream);
        const signal = c.req.raw?.signal;
        if (signal) {
          if (signal.aborted) {
            closeStream();
          } else {
            signal.addEventListener('abort', closeStream, { once: true });
          }
        }
        // A drained server closes its streams politely: EventSource reconnects elsewhere.
        const cancelDrain = deps.readiness.onDrain(() => {
          draining = true;
          notify();
        });

        const safeWriteSSE = async (
          message: Parameters<typeof stream.writeSSE>[0],
        ): Promise<boolean> => {
          if (closed || stream.aborted || stream.closed) return false;
          try {
            await stream.writeSSE(message);
            return true;
          } catch {
            closed = true;
            return false;
          }
        };

        try {
          const readyOk = await safeWriteSSE({
            event: 'ready',
            data: JSON.stringify({ version: initialVersion, artifact: slug }),
          });
          if (!readyOk) return;

          while (!closed && !stream.aborted && !stream.closed) {
            let keepaliveDue = false;
            if (queue.length === 0 && !draining) {
              await new Promise<void>((resolve) => {
                wake = resolve;
                timer = setTimeout(() => {
                  timer = null;
                  keepaliveDue = true;
                  notify();
                }, jitteredKeepaliveMs(keepaliveMs));
                timer.unref?.();
              });
              clearHeartbeat();
            }
            if (closed || stream.aborted || stream.closed) break;

            const pending = queue.splice(0, queue.length);
            if (dropped > 0 && pending.length > 0) {
              // The client missed `dropped` frames: tell it to refetch state rather than
              // apply a partial backlog.
              const missed = dropped;
              dropped = 0;
              if (
                !(await safeWriteSSE({
                  event: 'resync',
                  data: JSON.stringify({ dropped: missed, limit: maxQueue, artifact: slug }),
                }))
              ) {
                break;
              }
            }
            for (const event of pending) {
              if (closed || stream.aborted || stream.closed) break;
              if (event.type === 'keepalive') {
                if (!(await safeWriteSSE({ event: 'ping', data: '{}' }))) break;
                continue;
              }
              if (event.type === 'access_revoked') {
                await safeWriteSSE({ event: 'access_revoked', data: '{}' });
                closed = true;
                break;
              }
              if (event.type === 'artifact_deleted') {
                await safeWriteSSE({ event: 'artifact_deleted', data: JSON.stringify(event) });
                closed = true;
                break;
              }
              if (event.type === 'collab_updated' && actor.via === 'web' && userId && !publicLink) {
                if (!(await safeWriteSSE({ event: 'collab_updated', data: '{}' }))) break;
              }
              if (event.type === 'version_updated') {
                if (!(await safeWriteSSE({ event: 'version_updated', data: JSON.stringify(event) }))) break;
              }
              // M24/M25: proposals and reactions refresh the open browser without a reload.
              if (event.type === 'proposal_created' || event.type === 'proposal_resolved') {
                if (!(await safeWriteSSE({ event: event.type, data: JSON.stringify(event) }))) break;
              }
              if (event.type === 'comment_activity') {
                if (!(await safeWriteSSE({ event: 'comment_activity', data: JSON.stringify(event) }))) break;
              }
              // M28: living dashboard updates for signed-in viewers (metadata only, never values).
              if (event.type === 'storage_updated' && userId && !publicLink) {
                const ok = await safeWriteSSE({
                  event: 'storage_updated',
                  data: JSON.stringify({
                    type: event.type,
                    namespace: event.namespace,
                    key: event.key,
                    updated_at: event.updated_at,
                  }),
                });
                if (!ok) break;
              }
              if (event.type === 'refresh_status' && userId && !publicLink) {
                const ok = await safeWriteSSE({
                  event: 'refresh_status',
                  data: JSON.stringify({
                    type: event.type,
                    status: event.status,
                    last_run_at: event.last_run_at,
                    error: event.error ?? null,
                  }),
                });
                if (!ok) break;
              }
              if (event.type === 'agent_progress' && userId && !publicLink) {
                const ok = await safeWriteSSE({
                  event: 'agent_progress',
                  data: JSON.stringify({
                    type: event.type,
                    comment_id: event.comment_id,
                    handle: event.handle,
                    phase: event.phase,
                    detail: event.detail ?? null,
                    ts: event.ts,
                  }),
                });
                if (!ok) break;
              }
            }
            if (closed || stream.aborted || stream.closed) break;
            if (draining) break;

            if (keepaliveDue && pending.length === 0) {
              await safeWriteSSE({ event: 'ping', data: '{}' });
            }
          }
          if (draining && !closed && !stream.aborted && !stream.closed) {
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
          clearHeartbeat();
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
  });

  return app;
}

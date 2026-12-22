/**
 * Ephemeral MCP session bookkeeping and admission.
 *
 * Sessions exist only in this replica's memory: a session id this replica does not know is
 * gone (idle sweep, restart, revoked token) and the Streamable HTTP spec says the client must
 * re-initialize. Credential continuity is pinned by token id for static tokens and by
 * (user, OAuth client) for rotating access tokens.
 *
 * Admission is bounded twice: per replica and per authenticated principal. A reservation is
 * taken *before* the transport starts `initialize`, so concurrent initializations cannot
 * overshoot either cap; it becomes a live session when the SDK assigns an id and is returned
 * otherwise. Idle sessions are reclaimed by a timer (no traffic required), by `DELETE`, by a
 * credential revocation, and when the replica drains. Every change publishes a content-free
 * gauge or counter; no session, user or token identifier is ever a metric label.
 */

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Actor } from '../../context.js';

export interface SessionEntry {
  server: Server;
  transport: WebStandardStreamableHTTPServerTransport;
  actor: Actor;
  lastSeen: number;
  dispose: () => void;
}

export const SESSION_TTL_MS = 30 * 60 * 1000;
/** How often an idle session is reclaimed even when no request arrives to trigger a sweep. */
export const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;
/** `Retry-After` for a request refused by a session cap or while the replica drains. */
export const MCP_LIMIT_RETRY_AFTER_SECONDS = 5;

export interface McpSessionLimits {
  /** Live + initializing sessions this replica retains. */
  perReplica: number;
  /** Live + initializing sessions one authenticated principal may hold on this replica. */
  perPrincipal: number;
}

export const DEFAULT_MCP_SESSION_LIMITS: McpSessionLimits = {
  perReplica: 1_000,
  perPrincipal: 50,
};

/**
 * MCP resource subscriptions are admitted by the broker, which counts every live stream of
 * the artifact/user whatever the transport (SSE, Yjs collab, MCP). The defaults below mirror
 * the SSE per-artifact/per-user ceilings so MCP subscriptions cannot starve those streams,
 * and add a per-replica ceiling for the whole process.
 */
export interface McpSubscriptionLimits {
  perArtifact: number;
  perUser: number;
  perReplica: number;
}

export const DEFAULT_MCP_SUBSCRIPTION_LIMITS: McpSubscriptionLimits = {
  perArtifact: 500,
  perUser: 25,
  perReplica: 2_000,
};

/** Test/operator seam: any bound may be lowered, and the sweep cadence shortened. */
export interface McpRouteLimits {
  sessions?: Partial<McpSessionLimits> | undefined;
  subscriptions?: Partial<McpSubscriptionLimits> | undefined;
  /** Idle-session TTL; defaults to {@link SESSION_TTL_MS}. */
  sessionTtlMs?: number | undefined;
  /** Sweep timer cadence; defaults to {@link SESSION_SWEEP_INTERVAL_MS}. */
  sweepIntervalMs?: number | undefined;
}

/** Structural metric sink, so the route layer never imports the metrics registry. */
export interface McpMetricsSink {
  increment(name: string, by?: number): void;
  gauge(name: string, value: number, help?: string): void;
  describe(name: string, help: string): void;
}

export const MCP_METRICS = {
  sessionsActive: 'mcp_sessions_active',
  sessionsInitializing: 'mcp_sessions_initializing',
  sessionsAdmitted: 'mcp_sessions_admitted',
  sessionsClosed: 'mcp_sessions_closed',
  sessionsExpired: 'mcp_sessions_expired',
  sessionsRevoked: 'mcp_sessions_revoked',
  sessionsDrained: 'mcp_sessions_drained',
  sessionRejected: 'mcp_sessions_rejected',
  sessionRecoveries: 'mcp_session_recoveries',
  revocationLatencyMs: 'mcp_revocation_latency_ms',
  subscriptionsActive: 'mcp_subscriptions_active',
  subscriptionsInitializing: 'mcp_subscriptions_initializing',
  subscriptionsDesired: 'mcp_subscriptions_desired',
  subscriptionRejected: 'mcp_subscriptions_rejected',
  requestsLegacy: 'mcp_requests_legacy',
  requestsModern: 'mcp_requests_modern',
} as const;

export const MCP_METRIC_HELP = {
  sessionsActive: 'MCP sessions currently retained in this replica\'s memory.',
  sessionsInitializing: 'MCP initialize handshakes currently admitted but not yet assigned a session id.',
  sessionsAdmitted: 'MCP sessions admitted to this replica since startup.',
  sessionsClosed: 'MCP sessions ended by the client (DELETE or an explicit close).',
  sessionsExpired: 'MCP sessions reclaimed after their idle TTL elapsed without traffic.',
  sessionsRevoked: 'MCP sessions ended because their credential (or every credential of the user) was revoked.',
  sessionsDrained: 'MCP sessions ended because this replica started draining.',
  sessionRejected: 'MCP initialize requests refused by a per-principal or per-replica session cap.',
  sessionRecoveries: 'Requests for a session id this replica no longer holds (the client must re-initialize).',
  revocationLatencyMs: 'Longest time observed between a credential revocation and closing its MCP sessions, in milliseconds.',
  subscriptionsActive: 'MCP resource subscriptions currently held by sessions on this replica.',
  subscriptionsInitializing: 'MCP resources/subscribe requests currently holding an admission reservation before authorization completes.',
  subscriptionsDesired: 'MCP resource URIs a session currently wants (live or awaiting authorization) on this replica.',
  subscriptionRejected: 'MCP resources/subscribe requests refused because a subscription cap was reached.',
  requestsLegacy: 'Authenticated /mcp requests served on the 2025-era protocol (initialize + Mcp-Session-Id).',
  requestsModern: 'Authenticated /mcp requests served on the 2026-07-28 per-request envelope era.',
} as const;

export type SessionCloseReason = 'client' | 'idle' | 'revoked' | 'drained';

/** Thrown by `admit()` before anything is created when a session cap is already met. */
export class McpSessionLimitError extends Error {
  readonly scope: 'replica' | 'principal';
  readonly limit: number;

  constructor(scope: 'replica' | 'principal', limit: number) {
    super(
      scope === 'replica'
        ? `This Curio replica already holds its maximum of ${limit} live MCP sessions. Retry in ${MCP_LIMIT_RETRY_AFTER_SECONDS} seconds or run another replica.`
        : `This credential already holds the per-principal maximum of ${limit} live MCP sessions on this replica. Close an idle session or retry after it expires.`,
    );
    this.name = 'McpSessionLimitError';
    this.scope = scope;
    this.limit = limit;
  }
}

/** A checked admission slot; `commit` turns it into a session, `release` gives it back. */
export interface SessionAdmission {
  readonly principal: string;
  readonly tokenId: string | null;
  commit(sessionId: string, entry: SessionEntry): boolean;
  release(): void;
}

export interface SessionStats {
  /** Live sessions retained by this replica. */
  active: number;
  /** Initialize handshakes currently holding an admission slot. */
  initializing: number;
}

export function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((value, index) => value === sb[index]);
}

/**
 * Whether a request may continue an existing MCP session. Static tokens are pinned by
 * `tokenId`. OAuth access tokens rotate every `OAUTH_ACCESS_TOKEN_TTL_SECONDS` and each
 * refresh mints a new `api_tokens` row, so for those the identity is the (user, client)
 * pair; scopes and artifact scope must still match exactly.
 */
export function sameMcpCredential(a: Actor, b: Actor): boolean {
  if (a.userId !== b.userId || a.authSource !== b.authSource) return false;
  const aClient = a.oauthClientId ?? null;
  const bClient = b.oauthClientId ?? null;
  if (aClient !== null || bClient !== null) {
    if (aClient !== bClient) return false;
  } else if (a.tokenId !== b.tokenId) {
    return false;
  }
  if (!sameStringSet(a.scopes, b.scopes)) return false;
  if (a.artifactScope === null && b.artifactScope === null) return true;
  if (a.artifactScope === null || b.artifactScope === null) return false;
  return sameStringSet(a.artifactScope, b.artifactScope);
}

/**
 * In-memory session table shared by the `/mcp` route. Closing a session drops its resource
 * subscriptions, closes its streams and forgets the id; every operation is idempotent.
 */
export class SessionRegistry {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly liveByPrincipal = new Map<string, number>();
  private readonly pendingByPrincipal = new Map<string, number>();
  private readonly reservations = new Set<SessionAdmission>();
  private draining = false;
  private pending = 0;
  private readonly limits: McpSessionLimits;
  private readonly ttlMs: number;

  constructor(
    limits: McpSessionLimits = DEFAULT_MCP_SESSION_LIMITS,
    private readonly metrics?: McpMetricsSink | undefined,
    ttlMs: number = SESSION_TTL_MS,
  ) {
    this.limits = limits;
    this.ttlMs = ttlMs;
    this.describeMetrics();
    this.publishGauges();
  }

  get(sessionId: string | undefined): SessionEntry | undefined {
    return sessionId === undefined ? undefined : this.sessions.get(sessionId);
  }

  /**
   * Reserve admission for one initialize. Throws `McpSessionLimitError` when the per-replica
   * or per-principal cap is already met; the check and the increment run synchronously, so
   * two concurrent initializations can never both take the last slot.
   */
  admit(principal: string, tokenId: string | null = null): SessionAdmission {
    if (this.draining) throw new McpSessionLimitError('replica', this.limits.perReplica);
    if (this.sessions.size + this.pending >= this.limits.perReplica) {
      throw new McpSessionLimitError('replica', this.limits.perReplica);
    }
    const live = this.liveByPrincipal.get(principal) ?? 0;
    const initializing = this.pendingByPrincipal.get(principal) ?? 0;
    if (live + initializing >= this.limits.perPrincipal) {
      throw new McpSessionLimitError('principal', this.limits.perPrincipal);
    }
    this.pending += 1;
    this.pendingByPrincipal.set(principal, initializing + 1);
    this.publishGauges();

    const admission: SessionAdmission = {
      principal,
      tokenId,
      commit: (sessionId: string, entry: SessionEntry): boolean => {
        if (!this.reservations.delete(admission)) return false;
        this.endPending(principal);
        this.add(sessionId, entry);
        this.metrics?.increment(MCP_METRICS.sessionsAdmitted);
        return true;
      },
      release: (): void => {
        if (!this.reservations.delete(admission)) return;
        this.endPending(principal);
        this.publishGauges();
      },
    };
    this.reservations.add(admission);
    return admission;
  }

  /** Direct registration (tests and internal use); caps are enforced by `admit()`. */
  register(sessionId: string, entry: SessionEntry): void {
    this.add(sessionId, entry);
  }

  /** End a session and forget it. A missing id is a no-op. */
  close(
    sessionId: string,
    entry: SessionEntry | undefined = this.sessions.get(sessionId),
    reason: SessionCloseReason = 'client',
  ): void {
    if (!entry) return;
    entry.dispose();
    void entry.transport.close().catch(() => undefined);
    if (this.sessions.get(sessionId) === entry) {
      this.sessions.delete(sessionId);
      this.decrementPrincipal(entry.actor.userId ?? 'agent');
    }
    if (reason === 'idle') this.metrics?.increment(MCP_METRICS.sessionsExpired);
    else if (reason === 'revoked') this.metrics?.increment(MCP_METRICS.sessionsRevoked);
    else if (reason === 'drained') this.metrics?.increment(MCP_METRICS.sessionsDrained);
    else this.metrics?.increment(MCP_METRICS.sessionsClosed);
    this.publishGauges();
  }

  /** Drop sessions that have not been seen for longer than the idle TTL. Returns the count. */
  sweep(now = Date.now()): number {
    const cutoff = now - this.ttlMs;
    let closed = 0;
    for (const [sessionId, entry] of [...this.sessions]) {
      if (entry.lastSeen < cutoff) {
        this.close(sessionId, entry, 'idle');
        closed += 1;
      }
    }
    return closed;
  }

  /** End every session (replica draining); no initialize is admitted afterwards by the route. */
  closeAll(): number {
    this.draining = true;
    for (const pending of this.reservations) pending.release();
    let closed = 0;
    for (const [sessionId, entry] of [...this.sessions]) {
      this.close(sessionId, entry, 'drained');
      closed += 1;
    }
    return closed;
  }

  /**
   * A revoked token can no longer authenticate to /mcp, so nothing can use its sessions
   * again. End them as soon as the revocation is heard (from this replica or over the bus)
   * instead of leaving them, and their subscriptions, open until the idle sweep. A null
   * `tokenId` means "every session this user holds".
   */
  revokeToken(userId: string, tokenId: string | null): number {
    for (const pending of this.reservations) {
      if (pending.principal === userId && pending.tokenId !== null && (tokenId === null || pending.tokenId === tokenId)) {
        pending.release();
      }
    }
    let closed = 0;
    for (const [sessionId, entry] of [...this.sessions]) {
      const { userId: owner, tokenId: credential } = entry.actor;
      if (owner === userId && credential !== null && (tokenId === null || credential === tokenId)) {
        this.close(sessionId, entry, 'revoked');
        closed += 1;
      }
    }
    return closed;
  }

  /** Number of live sessions (diagnostics and scoped tests). */
  get size(): number {
    return this.sessions.size;
  }

  /** Live and initializing counts, used by diagnostics and scoped tests. */
  stats(): SessionStats {
    return { active: this.sessions.size, initializing: this.pending };
  }

  private add(sessionId: string, entry: SessionEntry): void {
    const previous = this.sessions.get(sessionId);
    if (previous && previous !== entry) this.close(sessionId, previous);
    entry.lastSeen = Date.now();
    if (!previous || previous !== entry) {
      this.sessions.set(sessionId, entry);
      this.incrementPrincipal(entry.actor.userId ?? 'agent');
    }
    this.publishGauges();
  }

  private endPending(principal: string): void {
    this.pending = Math.max(0, this.pending - 1);
    const current = this.pendingByPrincipal.get(principal) ?? 0;
    if (current <= 1) this.pendingByPrincipal.delete(principal);
    else this.pendingByPrincipal.set(principal, current - 1);
  }

  private incrementPrincipal(principal: string): void {
    this.liveByPrincipal.set(principal, (this.liveByPrincipal.get(principal) ?? 0) + 1);
  }

  private decrementPrincipal(principal: string): void {
    const current = this.liveByPrincipal.get(principal) ?? 0;
    if (current <= 1) this.liveByPrincipal.delete(principal);
    else this.liveByPrincipal.set(principal, current - 1);
  }

  private describeMetrics(): void {
    if (!this.metrics) return;
    this.metrics.describe(MCP_METRICS.sessionsAdmitted, MCP_METRIC_HELP.sessionsAdmitted);
    this.metrics.describe(MCP_METRICS.sessionsClosed, MCP_METRIC_HELP.sessionsClosed);
    this.metrics.describe(MCP_METRICS.sessionsExpired, MCP_METRIC_HELP.sessionsExpired);
    this.metrics.describe(MCP_METRICS.sessionsRevoked, MCP_METRIC_HELP.sessionsRevoked);
    this.metrics.describe(MCP_METRICS.sessionsDrained, MCP_METRIC_HELP.sessionsDrained);
    this.metrics.describe(MCP_METRICS.sessionRejected, MCP_METRIC_HELP.sessionRejected);
    this.metrics.describe(MCP_METRICS.sessionRecoveries, MCP_METRIC_HELP.sessionRecoveries);
    this.metrics.describe(MCP_METRICS.subscriptionRejected, MCP_METRIC_HELP.subscriptionRejected);
  }

  private publishGauges(): void {
    if (!this.metrics) return;
    this.metrics.gauge(MCP_METRICS.sessionsActive, this.sessions.size, MCP_METRIC_HELP.sessionsActive);
    this.metrics.gauge(MCP_METRICS.sessionsInitializing, this.pending, MCP_METRIC_HELP.sessionsInitializing);
  }
}

/** Live broker counts used to admit a subscription before its async authorization runs. */
export interface McpSubscriptionLiveCounts {
  /** Live artifact subscribers of this replica, whatever the transport. */
  total: () => number;
  /** Live artifact subscribers of one principal, whatever the transport. */
  forPrincipal: (principal: string) => number;
}

/** Thrown when a subscription is refused before authorization; safe for the connector to retry. */
export class McpSubscriptionLimitError extends Error {
  readonly retryable = true;

  constructor(
    readonly scope: 'principal' | 'replica',
    readonly limit: number,
    readonly observed: number,
  ) {
    super(
      `This ${scope === 'principal' ? 'credential' : 'replica'} already has ${observed} live or initializing MCP subscription${observed === 1 ? '' : 's'} (limit ${limit}). Retry after an existing subscription is released.`,
    );
    this.name = 'McpSubscriptionLimitError';
  }
}

/** A checked in-flight subscription slot; `commit` turns it live, `release` gives it back. */
export interface SubscriptionReservation {
  commit(): void;
  release(): void;
}

/**
 * Bounded admission for MCP resource subscriptions. The broker remains authoritative for
 * live subscribers; this registry reserves a slot *before* the async access check so a burst
 * of `resources/subscribe` calls cannot pile up unbounded authorization work, and mirrors
 * active/initializing counts into content-free gauges.
 */
export class McpSubscriptionAdmission {
  private active = 0;
  private pending = 0;
  private desired = 0;
  private readonly pendingByPrincipal = new Map<string, number>();

  constructor(
    private readonly limits: Pick<McpSubscriptionLimits, 'perUser' | 'perReplica'>,
    private readonly liveCounts: McpSubscriptionLiveCounts,
    private readonly metrics?: McpMetricsSink | undefined,
  ) {
    this.metrics?.describe(MCP_METRICS.subscriptionRejected, MCP_METRIC_HELP.subscriptionRejected);
    this.publish();
  }

  reserve(principal: string): SubscriptionReservation {
    const liveForPrincipal = this.liveCounts.forPrincipal(principal);
    const pendingForPrincipal = this.pendingByPrincipal.get(principal) ?? 0;
    if (liveForPrincipal + pendingForPrincipal >= this.limits.perUser) {
      this.metrics?.increment(MCP_METRICS.subscriptionRejected);
      throw new McpSubscriptionLimitError(
        'principal',
        this.limits.perUser,
        liveForPrincipal + pendingForPrincipal,
      );
    }
    const liveTotal = this.liveCounts.total();
    if (liveTotal + this.pending >= this.limits.perReplica) {
      this.metrics?.increment(MCP_METRICS.subscriptionRejected);
      throw new McpSubscriptionLimitError('replica', this.limits.perReplica, liveTotal + this.pending);
    }

    this.pending += 1;
    this.pendingByPrincipal.set(principal, pendingForPrincipal + 1);
    this.publish();

    let committed = false;
    let released = false;
    return {
      commit: (): void => {
        if (committed || released) return;
        committed = true;
        this.endPending(principal);
        this.active += 1;
        this.publish();
      },
      release: (): void => {
        if (committed || released) return;
        released = true;
        this.endPending(principal);
        this.publish();
      },
    };
  }

  /** A live MCP subscription was dropped (unsubscribe, access revocation, session close). */
  remove(): void {
    this.active = Math.max(0, this.active - 1);
    this.publish();
  }

  /** Mirror the per-session desired-URI count; scoped to live or pending entries only. */
  adjustDesired(delta: number): void {
    this.desired = Math.max(0, this.desired + delta);
    this.publish();
  }

  /** Count one refusal by the broker's authoritative live cap. */
  reject(): void {
    this.metrics?.increment(MCP_METRICS.subscriptionRejected);
  }

  get count(): number {
    return this.active;
  }

  get initializing(): number {
    return this.pending;
  }

  private endPending(principal: string): void {
    this.pending = Math.max(0, this.pending - 1);
    const current = this.pendingByPrincipal.get(principal) ?? 0;
    if (current <= 1) this.pendingByPrincipal.delete(principal);
    else this.pendingByPrincipal.set(principal, current - 1);
  }

  private publish(): void {
    if (!this.metrics) return;
    this.metrics.gauge(MCP_METRICS.subscriptionsActive, this.active, MCP_METRIC_HELP.subscriptionsActive);
    this.metrics.gauge(
      MCP_METRICS.subscriptionsInitializing,
      this.pending,
      MCP_METRIC_HELP.subscriptionsInitializing,
    );
    this.metrics.gauge(
      MCP_METRICS.subscriptionsDesired,
      this.desired,
      MCP_METRIC_HELP.subscriptionsDesired,
    );
  }
}

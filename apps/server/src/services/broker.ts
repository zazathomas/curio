/**
 * Pub/sub for SSE live updates (RD-7), with an optional Postgres LISTEN/NOTIFY cross-pod
 * bus so multi-replica deployments fan out artifact events and revocations across pods.
 */

import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Role } from '@curio/shared';
import type { Logger } from '../logger.js';

export const BROKER_CHANNEL = 'curio_events';
/** Postgres NOTIFY caps payloads at 8000 bytes; guard strictly below that ceiling. */
export const MAX_BUS_PAYLOAD_BYTES = 7500;

export type BrokerEvent =
  | { type: 'version_updated'; version: number; updated_at: number; author_via: string }
  | { type: 'artifact_deleted'; updated_at: number }
  | { type: 'access_revoked' }
  /** Role changed (downgrade) for one user; `null` means access was removed. */
  | { type: 'access_changed'; role: Role | null }
  /** Comment or edit request activity for MCP resource subscriptions (CO-4). */
  | { type: 'resource_updated'; reason: 'comment' | 'pending_edit' | 'version' }
  /** M24: a staged edit proposal appeared or was resolved. */
  | { type: 'proposal_created'; proposal_id: string; base_version: number; updated_at: number }
  | {
      type: 'proposal_resolved';
      proposal_id: string;
      status: 'merged' | 'rejected' | 'superseded';
      updated_at: number;
    }
  /** M25: a reaction or mention landed on a comment. */
  | { type: 'comment_activity'; comment_id: string; updated_at: number }
  /** M28: shared storage updated (metadata only, never values). */
  | { type: 'storage_updated'; namespace: 'shared'; key: string; updated_at: number }
  /** M28: living dashboard refresh schedule status update. */
  | { type: 'refresh_status'; status: 'ok' | 'error' | 'paused_error'; last_run_at: number; error?: string | null }
  /** Ephemeral live progress indicator for an always-on agent working on a comment. */
  | { type: 'agent_progress'; comment_id: string; handle: string; phase: string; detail?: string | null; ts: number }
  | { type: 'collab_updated' }
  | { type: 'keepalive' };

/** User-scoped inbox event pushed to always-on agent daemons over `GET /api/v1/agents/events`. */
export interface UserInboxEvent {
  type: 'agent_inbox';
  event_id: string;
  kind: 'comment_created' | 'pending_edit_created' | 'reaction_added';
  artifact_slug: string;
  artifact_id: string;
  comment_id?: string;
  request_id?: string;
  emoji?: string;
  author_email?: string | null;
  author_via?: string;
  parent_id?: string | null;
  sent_to_agent?: boolean;
  /** Lowercased `@handle` mentions extracted from the comment body so daemons can skip unrelated fetches. */
  mentioned_handles?: string[];
  /** True when a human explicitly requested retrying a failed/cancelled run on `comment_id`. */
  retry?: boolean;
  ts: number;
}

export type BrokerBusKind =
  | 'event'
  | 'revoke'
  | 'user_event'
  | 'library_changed'
  | 'user_access'
  | 'user_session'
  | 'user_token'
  | 'collab_update';

export type BrokerBusMessage =
  | {
      origin: string;
      kind: 'event' | 'revoke';
      artifactId: string;
      event: BrokerEvent;
    }
  | {
      origin: string;
      kind: 'user_event';
      userId: string;
      event: UserInboxEvent;
    }
  | {
      origin: string;
      kind: 'library_changed';
      userId: string;
    }
  | {
      origin: string;
      kind: 'user_access';
      userId: string;
      artifactId: string;
      mode: 'revoke' | 'change';
      role: Role | null;
    }
  | {
      /** AUTH-3: a session (or, with `sessionId: null`, every session) of a user was revoked. */
      origin: string;
      kind: 'user_session';
      userId: string;
      sessionId: string | null;
    }
  | {
      /** An API token of a user was revoked; `tokenId: null` revokes every token of that user. */
      origin: string;
      kind: 'user_token';
      userId: string;
      tokenId: string | null;
    }
  | {
      origin: string;
      kind: 'collab_update';
      artifactId: string;
      updateBase64: string;
    };

export interface BrokerBus {
  notify(payload: string): Promise<void>;
  subscribe(handler: (payload: string) => void): Promise<void> | void;
  close(): Promise<void>;
}

/** Minimal `pg.Client` surface used by `PostgresBrokerBus` (also a seam for unit tests). */
export interface PgListenClient {
  connect(): Promise<void>;
  query(text: string, values?: readonly string[]): Promise<void>;
  end(): Promise<void>;
  onNotification(listener: (msg: { channel: string; payload?: string | undefined }) => void): void;
  onError(listener: (err: Error) => void): void;
  onEnd(listener: () => void): void;
  removeAllListeners(): void;
}

function createPgListenClient(connectionString: string): PgListenClient {
  const client = new pg.Client({ connectionString });
  return {
    connect: async () => {
      await client.connect();
    },
    query: async (text, values) => {
      await client.query(text, values ? [...values] : undefined);
    },
    end: async () => {
      await client.end();
    },
    onNotification: (listener) => {
      client.on('notification', listener);
    },
    onError: (listener) => {
      client.on('error', listener);
    },
    onEnd: (listener) => {
      client.on('end', listener);
    },
    removeAllListeners: () => {
      client.removeAllListeners();
    },
  };
}

export interface PostgresBrokerBusOptions {
  logger?: Logger | undefined;
  reconnectBaseDelayMs?: number | undefined;
  clientFactory?: ((connectionString: string) => PgListenClient) | undefined;
}

function detachAndEnd(client: PgListenClient): Promise<void> {
  client.removeAllListeners();
  // Keep a no-op error listener while draining so closing a broken socket cannot throw uncaught.
  client.onError(() => undefined);
  return client.end().catch(() => undefined);
}

export class PostgresBrokerBus implements BrokerBus {
  private readonly connectionString: string;
  private readonly logger: Logger | undefined;
  private readonly reconnectBaseDelayMs: number;
  private readonly clientFactory: (connectionString: string) => PgListenClient;
  private readonly notifyPool: pg.Pool | null;
  private readonly pendingPayloads: string[] = [];
  private client: PgListenClient | null = null;
  private handler: ((payload: string) => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private closed = false;

  constructor(connectionString: string, options: PostgresBrokerBusOptions = {}) {
    this.connectionString = connectionString;
    this.logger = options.logger;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1000;
    this.clientFactory = options.clientFactory ?? createPgListenClient;
    // Route pg_notify through a resilient pool in production so notifications still succeed
    // while the dedicated LISTEN client is reconnecting. Custom clientFactory tests keep using
    // the injected PgListenClient (with a bounded pending queue during disconnects).
    if (options.clientFactory) {
      this.notifyPool = null;
    } else {
      this.notifyPool = new pg.Pool({
        connectionString,
        max: 4,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 30_000,
      });
      this.notifyPool.on('error', (err) => {
        this.logger?.warn('broker_postgres_pool_error', { message: err.message });
      });
    }
  }

  async subscribe(handler: (payload: string) => void): Promise<void> {
    this.handler = handler;
    if (!this.client && !this.closed) {
      await this.connect();
    }
  }

  async notify(payload: string): Promise<void> {
    if (this.closed) return;
    if (this.notifyPool) {
      await this.notifyPool.query('SELECT pg_notify($1, $2)', [BROKER_CHANNEL, payload]);
      return;
    }
    if (!this.client) {
      if (this.pendingPayloads.length < 100) {
        this.pendingPayloads.push(payload);
      }
      return;
    }
    await this.client.query('SELECT pg_notify($1, $2)', [BROKER_CHANNEL, payload]);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.pendingPayloads.length = 0;
    this.handler = null;
    const active = this.client;
    this.client = null;
    if (active) {
      await detachAndEnd(active);
    }
    if (this.notifyPool) {
      await this.notifyPool.end().catch(() => undefined);
    }
  }

  private async connect(): Promise<void> {
    const client = this.clientFactory(this.connectionString);
    client.onNotification((msg) => {
      if (msg.channel === BROKER_CHANNEL && typeof msg.payload === 'string') {
        this.handler?.(msg.payload);
      }
    });
    client.onError((err) => {
      if (this.closed) return;
      this.logger?.warn('broker_postgres_error', { message: err.message });
      this.handleDisconnect(client);
    });
    client.onEnd(() => {
      if (this.closed) return;
      this.logger?.warn('broker_postgres_ended', {});
      this.handleDisconnect(client);
    });

    try {
      await client.connect();
      await client.query(`LISTEN ${BROKER_CHANNEL}`);
    } catch (error) {
      void detachAndEnd(client);
      throw error;
    }

    if (this.closed) {
      await detachAndEnd(client);
      return;
    }
    this.client = client;
    this.reconnectAttempt = 0;
  }

  private handleDisconnect(failedClient: PgListenClient): void {
    if (this.closed) return;
    if (this.client !== null && this.client !== failedClient) return;
    this.client = null;
    void detachAndEnd(failedClient);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null) return;
    const delay = Math.min(this.reconnectBaseDelayMs * 2 ** this.reconnectAttempt, 30_000);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async reconnect(): Promise<void> {
    if (this.closed) return;
    try {
      await this.connect();
      if (this.client && this.pendingPayloads.length > 0) {
        const queued = this.pendingPayloads.splice(0, this.pendingPayloads.length);
        for (const payload of queued) {
          await this.client.query('SELECT pg_notify($1, $2)', [BROKER_CHANNEL, payload]);
        }
      }
      this.logger?.info('broker_postgres_reconnected', {});
    } catch (error) {
      this.logger?.warn('broker_postgres_reconnect_failed', {
        message: error instanceof Error ? error.message : String(error),
      });
      this.scheduleReconnect();
    }
  }
}

function isValidUserInboxEvent(value: unknown): value is UserInboxEvent {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.type !== 'agent_inbox') return false;
  if (typeof candidate.event_id !== 'string' || candidate.event_id.length === 0) return false;
  if (
    candidate.kind !== 'comment_created' &&
    candidate.kind !== 'pending_edit_created' &&
    candidate.kind !== 'reaction_added'
  ) {
    return false;
  }
  if (typeof candidate.artifact_slug !== 'string' || candidate.artifact_slug.length === 0) return false;
  if (typeof candidate.artifact_id !== 'string' || candidate.artifact_id.length === 0) return false;
  if (typeof candidate.ts !== 'number' || !Number.isFinite(candidate.ts)) return false;
  return true;
}

const VALID_ROLES = new Set<string>(['viewer', 'contributor', 'editor', 'co_owner', 'owner']);

function parseBusMessage(payload: string): BrokerBusMessage | null {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.origin !== 'string' || candidate.origin.length === 0) return null;
  if (candidate.kind === 'library_changed') {
    if (typeof candidate.userId !== 'string' || !candidate.userId) return null;
    return { origin: candidate.origin, kind: 'library_changed', userId: candidate.userId };
  }
  if (candidate.kind === 'user_event') {
    if (typeof candidate.userId !== 'string' || candidate.userId.length === 0) return null;
    if (!isValidUserInboxEvent(candidate.event)) return null;
    return {
      origin: candidate.origin,
      kind: 'user_event',
      userId: candidate.userId,
      event: candidate.event,
    };
  }
  if (candidate.kind === 'user_access') {
    if (typeof candidate.userId !== 'string' || candidate.userId.length === 0) return null;
    if (typeof candidate.artifactId !== 'string' || candidate.artifactId.length === 0) return null;
    if (candidate.mode !== 'revoke' && candidate.mode !== 'change') return null;
    if (candidate.role !== null && (typeof candidate.role !== 'string' || !VALID_ROLES.has(candidate.role))) {
      return null;
    }
    return {
      origin: candidate.origin,
      kind: 'user_access',
      userId: candidate.userId,
      artifactId: candidate.artifactId,
      mode: candidate.mode,
      role: candidate.role as Role | null,
    };
  }
  if (candidate.kind === 'user_session') {
    if (typeof candidate.userId !== 'string' || candidate.userId.length === 0) return null;
    if (candidate.sessionId !== null && (typeof candidate.sessionId !== 'string' || candidate.sessionId.length === 0)) {
      return null;
    }
    return { origin: candidate.origin, kind: 'user_session', userId: candidate.userId, sessionId: candidate.sessionId };
  }
  if (candidate.kind === 'user_token') {
    if (typeof candidate.userId !== 'string' || candidate.userId.length === 0) return null;
    if (candidate.tokenId !== null && (typeof candidate.tokenId !== 'string' || candidate.tokenId.length === 0)) {
      return null;
    }
    return { origin: candidate.origin, kind: 'user_token', userId: candidate.userId, tokenId: candidate.tokenId };
  }
  if (candidate.kind === 'collab_update') {
    if (typeof candidate.artifactId !== 'string' || candidate.artifactId.length === 0) return null;
    if (typeof candidate.updateBase64 !== 'string' || candidate.updateBase64.length === 0) return null;
    return {
      origin: candidate.origin,
      kind: 'collab_update',
      artifactId: candidate.artifactId,
      updateBase64: candidate.updateBase64,
    };
  }
  if (candidate.kind !== 'event' && candidate.kind !== 'revoke') return null;
  if (typeof candidate.artifactId !== 'string' || candidate.artifactId.length === 0) return null;
  if (!candidate.event || typeof candidate.event !== 'object') return null;
  const event = candidate.event as Record<string, unknown>;
  if (typeof event.type !== 'string' || event.type.length === 0) return null;
  return {
    origin: candidate.origin,
    kind: candidate.kind,
    artifactId: candidate.artifactId,
    event: candidate.event as BrokerEvent,
  };
}

export interface Subscriber {
  id: string;
  artifactId: string;
  userId: string | null;
  /** AUTH-3: the browser session behind this stream, so revoking it closes the stream. */
  sessionId: string | null;
  /** The API token that authenticated this stream, so revoking the credential closes it. */
  tokenId: string | null;
  publicLink: boolean;
  deliver: (event: BrokerEvent) => void;
}

export interface SubscribeInput {
  artifactId: string;
  userId: string | null;
  /** Omit (or null) for token-, plugin-, or anonymous-authenticated streams. */
  sessionId?: string | null;
  /** The API token behind a token-authenticated stream; omit (or null) for every other kind. */
  tokenId?: string | null;
  publicLink: boolean;
  deliver: (event: BrokerEvent) => void;
}

/**
 * Concurrent-subscriber ceilings a caller asks the broker to enforce on its behalf (SSE
 * streams). Counts cover every live subscriber of that artifact or user, whatever the
 * transport (collab rooms and MCP resource subscriptions included), so the ceilings bound
 * total live interest in an artifact rather than SSE streams alone.
 */
export interface SubscribeLimits {
  /** Max live subscribers for `artifactId`. */
  perArtifact: number;
  /** Max live subscribers for `userId` across every artifact. */
  perUser: number;
  /** Optional max live subscribers for this broker instance (replica), whatever their key. */
  perReplica?: number;
}

/** Thrown by `subscribe()` before anything is registered when a limit is already met. */
export class SubscriberLimitError extends Error {
  constructor(
    readonly scope: 'artifact' | 'user' | 'replica',
    readonly limit: number,
  ) {
    super(`Too many concurrent subscribers for this ${scope} (limit ${limit}).`);
    this.name = 'SubscriberLimitError';
  }
}

export interface SubscriptionHandle {
  id: string;
  unsubscribe: () => void;
}

export interface UserSubscriber {
  id: string;
  userId: string;
  sessionId: string | null;
  /** The API token that authenticated this stream; null for session-, plugin-, or anonymous-backed ones. */
  tokenId: string | null;
  deliver: (event: UserInboxEvent) => void;
  onLibraryChanged: (() => void) | null;
  /** Called once when the session behind this stream is revoked; the stream should end. */
  onSessionRevoked: (() => void) | null;
  /** Called once when the API token behind this stream is revoked; the stream should end. */
  onTokenRevoked: (() => void) | null;
}

export interface SubscribeUserOptions {
  onLibraryChanged?: () => void;
  sessionId?: string | null;
  onSessionRevoked?: () => void;
  /** The API token that authenticated this stream; omit (or null) for session-backed streams. */
  tokenId?: string | null;
  onTokenRevoked?: () => void;
  /** Max concurrent agent-inbox streams for `userId` on this instance. */
  maxPerUser?: number;
}

export interface CollabRoomListener {
  onRemoteUpdate: (update: Uint8Array) => void;
  onRemoteVersion: (version: number, authorVia: string) => void;
}

/**
 * Told about every credential revocation this instance applies, whether it started here
 * (`tokenRevoked`) or arrived over the bus from another replica. For holders of
 * token-authenticated state that lives outside the broker (MCP sessions).
 */
export type TokenRevocationListener = (userId: string, tokenId: string | null) => void;

/**
 * Subscriber indexes keyed by artifact and by user so fan-out, revocation and counting
 * touch only the subscribers of that key instead of scanning every stream on the instance.
 */
function removeFromIndex<T>(index: Map<string, Set<T>>, key: string, subscriber: T): void {
  const bucket = index.get(key);
  if (!bucket) return;
  bucket.delete(subscriber);
  if (bucket.size === 0) index.delete(key);
}

function addToIndex<T>(index: Map<string, Set<T>>, key: string, subscriber: T): void {
  let bucket = index.get(key);
  if (!bucket) {
    bucket = new Set();
    index.set(key, bucket);
  }
  bucket.add(subscriber);
}

export class Broker {
  readonly instanceId: string = randomUUID();
  private readonly subscribers = new Map<string, Subscriber>();
  private readonly byArtifact = new Map<string, Set<Subscriber>>();
  private readonly byUser = new Map<string, Set<Subscriber>>();
  private readonly userSubscribers = new Map<string, UserSubscriber>();
  private readonly byInboxUser = new Map<string, Set<UserSubscriber>>();
  private readonly collabListeners = new Map<string, Set<CollabRoomListener>>();
  private readonly tokenRevocationListeners = new Set<TokenRevocationListener>();
  private counter = 0;
  private bus: BrokerBus | null = null;
  private logger: Logger | undefined;

  async attachBus(bus: BrokerBus, logger?: Logger): Promise<void> {
    if (this.bus) await this.close();
    this.logger = logger;
    this.bus = bus;
    try {
      await bus.subscribe((payload) => {
        this.handleBusMessage(payload);
      });
    } catch (error) {
      this.bus = null;
      await bus.close().catch(() => undefined);
      throw error;
    }
  }

  async attachPostgresBus(
    connectionString: string,
    logger?: Logger,
    options?: Omit<PostgresBrokerBusOptions, 'logger'>,
  ): Promise<void> {
    const bus = new PostgresBrokerBus(connectionString, { ...options, logger });
    await this.attachBus(bus, logger);
  }

  async close(): Promise<void> {
    const active = this.bus;
    this.bus = null;
    if (active) {
      await active.close();
    }
  }

  subscribe(input: SubscribeInput, limits?: SubscribeLimits): SubscriptionHandle {
    if (limits) this.assertSubscriberCapacity(input, limits);
    this.counter += 1;
    const id = `sub-${this.counter}`;
    const subscriber: Subscriber = { id, ...input, sessionId: input.sessionId ?? null, tokenId: input.tokenId ?? null };
    this.subscribers.set(id, subscriber);
    addToIndex(this.byArtifact, subscriber.artifactId, subscriber);
    if (subscriber.userId !== null) addToIndex(this.byUser, subscriber.userId, subscriber);
    return {
      id,
      unsubscribe: () => {
        const current = this.subscribers.get(id);
        if (current) this.removeSubscriber(current);
      },
    };
  }

  publish(artifactId: string, event: BrokerEvent): void {
    this.dispatchLocal(artifactId, event);
    if (event.type !== 'keepalive') {
      this.broadcast('event', artifactId, event);
    }
  }

  /** Subscribe to user-scoped agent inbox events (`GET /api/v1/agents/events`). */
  subscribeUser(
    userId: string,
    deliver: (event: UserInboxEvent) => void,
    options: SubscribeUserOptions = {},
  ): SubscriptionHandle {
    if (options.maxPerUser !== undefined) {
      const currentCount = this.byInboxUser.get(userId)?.size ?? 0;
      if (currentCount >= options.maxPerUser) {
        throw new SubscriberLimitError('user', options.maxPerUser);
      }
    }
    this.counter += 1;
    const id = `usub-${this.counter}`;
    const subscriber: UserSubscriber = {
      id,
      userId,
      sessionId: options.sessionId ?? null,
      tokenId: options.tokenId ?? null,
      deliver,
      onLibraryChanged: options.onLibraryChanged ?? null,
      onSessionRevoked: options.onSessionRevoked ?? null,
      onTokenRevoked: options.onTokenRevoked ?? null,
    };
    this.userSubscribers.set(id, subscriber);
    addToIndex(this.byInboxUser, userId, subscriber);
    return {
      id,
      unsubscribe: () => {
        const current = this.userSubscribers.get(id);
        if (current) this.removeUserSubscriber(current);
      },
    };
  }

  /** Live agent-inbox subscribers on this instance; with `userId`, only that user's (indexed). */
  userCount(userId?: string): number {
    if (!userId) return this.userSubscribers.size;
    return this.byInboxUser.get(userId)?.size ?? 0;
  }

  /** Publish a user-scoped agent inbox event locally and across the cross-pod bus. */
  publishUser(userId: string, event: UserInboxEvent): void {
    this.dispatchUserLocal(userId, event);
    this.broadcastUser(userId, event);
  }

  /** Notify one user's live connections that their effective role changed (AC-6, ED-2). */
  accessChanged(userId: string, artifactId: string, role: Role | null): void {
    this.accessChangedLocal(userId, artifactId, role);
    this.broadcastUserAccess(userId, artifactId, 'change', role);
  }

  /** Close every open stream for a user on an artifact (AC-6 immediate revocation). */
  revokeAccess(userId: string, artifactId: string): void {
    this.revokeAccessLocal(userId, artifactId);
    this.broadcastUserAccess(userId, artifactId, 'revoke', null);
  }

  /**
   * AUTH-3: close every live stream (SSE, Yjs collab, agent inbox) that was opened with the
   * given session cookie, on this pod and across the bus. `sessionId: null` closes all of
   * the user's session-backed streams (deactivation). Streams opened with an API token,
   * a plugin identity, or anonymously carry no session and are never touched here
   * (token-backed streams end through {@link tokenRevoked}).
   */
  sessionRevoked(userId: string, sessionId: string | null): void {
    this.sessionRevokedLocal(userId, sessionId);
    const bus = this.bus;
    if (!bus) return;
    const envelope: BrokerBusMessage = { origin: this.instanceId, kind: 'user_session', userId, sessionId };
    this.sendBusEnvelope(bus, envelope, { kind: 'user_session', user_id: userId });
  }

  /**
   * Close every live stream that was opened with an API token of `userId`: just the one
   * named by `tokenId`, or with `null` every token-backed stream of the user (deactivation,
   * "revoke all"). Applied here first, then relayed across the bus. Browser-session,
   * plugin, and anonymous streams carry no token and are never touched, exactly as
   * `sessionRevoked` never touches a token-backed one.
   */
  tokenRevoked(userId: string, tokenId: string | null): void {
    this.tokenRevokedLocal(userId, tokenId);
    const bus = this.bus;
    if (!bus) return;
    const envelope: BrokerBusMessage = { origin: this.instanceId, kind: 'user_token', userId, tokenId };
    this.sendBusEnvelope(bus, envelope, {
      kind: 'user_token',
      user_id: userId,
      token_id: tokenId ?? 'all',
    });
  }

  /** Be told about every token revocation this instance applies, local or relayed by the bus. */
  onTokenRevoked(listener: TokenRevocationListener): () => void {
    this.tokenRevocationListeners.add(listener);
    return () => {
      this.tokenRevocationListeners.delete(listener);
    };
  }

  /** Current token-revocation listener count (diagnostics and scoped tests). */
  get tokenRevocationListenerCount(): number {
    return this.tokenRevocationListeners.size;
  }

  /** Subscribe an active CollabService room to remote Yjs updates and version commits. */
  subscribeCollab(artifactId: string, listener: CollabRoomListener): { unsubscribe: () => void } {
    let bucket = this.collabListeners.get(artifactId);
    if (!bucket) {
      bucket = new Set();
      this.collabListeners.set(artifactId, bucket);
    }
    bucket.add(listener);
    return {
      unsubscribe: () => {
        const current = this.collabListeners.get(artifactId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) this.collabListeners.delete(artifactId);
      },
    };
  }

  /** Broadcast a Yjs incremental update across pods when it fits within the bus ceiling. */
  publishCollabUpdate(artifactId: string, update: Uint8Array): void {
    const bus = this.bus;
    if (!bus) return;
    const envelope: BrokerBusMessage = {
      origin: this.instanceId,
      kind: 'collab_update',
      artifactId,
      updateBase64: Buffer.from(update).toString('base64'),
    };
    this.sendBusEnvelope(bus, envelope, { kind: 'collab_update', artifact_id: artifactId });
  }

  /** Close every open stream for an artifact (public link disabled, artifact deleted). */
  revokeArtifact(artifactId: string, event: BrokerEvent = { type: 'access_revoked' }): void {
    this.revokeArtifactLocal(artifactId, event);
    this.broadcast('revoke', artifactId, event);
  }

  /** Live subscribers on this instance; with `artifactId`, only that artifact's (indexed). */
  count(artifactId?: string): number {
    if (!artifactId) return this.subscribers.size;
    return this.byArtifact.get(artifactId)?.size ?? 0;
  }

  /** Live artifact subscribers authenticated as `userId` on this instance (indexed). */
  countForUser(userId: string): number {
    return this.byUser.get(userId)?.size ?? 0;
  }

  private assertSubscriberCapacity(input: SubscribeInput, limits: SubscribeLimits): void {
    if (limits.perReplica !== undefined && this.subscribers.size >= limits.perReplica) {
      throw new SubscriberLimitError('replica', limits.perReplica);
    }
    if ((this.byArtifact.get(input.artifactId)?.size ?? 0) >= limits.perArtifact) {
      throw new SubscriberLimitError('artifact', limits.perArtifact);
    }
    if (input.userId !== null && (this.byUser.get(input.userId)?.size ?? 0) >= limits.perUser) {
      throw new SubscriberLimitError('user', limits.perUser);
    }
  }

  private removeSubscriber(subscriber: Subscriber): void {
    this.subscribers.delete(subscriber.id);
    removeFromIndex(this.byArtifact, subscriber.artifactId, subscriber);
    if (subscriber.userId !== null) removeFromIndex(this.byUser, subscriber.userId, subscriber);
  }

  private dispatchLocal(artifactId: string, event: BrokerEvent): void {
    for (const subscriber of this.byArtifact.get(artifactId) ?? []) {
      if (subscriber.publicLink) {
        // Anonymous public viewers only ever receive version bumps, never access/storage/refresh/agent events.
        if (
          event.type === 'access_revoked' ||
          event.type === 'collab_updated' ||
          event.type === 'storage_updated' ||
          event.type === 'refresh_status' ||
          event.type === 'agent_progress'
        ) {
          continue;
        }
      }
      subscriber.deliver(event);
    }
  }

  private revokeArtifactLocal(artifactId: string, event: BrokerEvent): void {
    for (const subscriber of this.byArtifact.get(artifactId) ?? []) {
      subscriber.deliver(event);
      this.removeSubscriber(subscriber);
    }
  }

  private removeUserSubscriber(subscriber: UserSubscriber): void {
    this.userSubscribers.delete(subscriber.id);
    removeFromIndex(this.byInboxUser, subscriber.userId, subscriber);
  }

  private dispatchUserLocal(userId: string, event: UserInboxEvent): void {
    for (const subscriber of this.byInboxUser.get(userId) ?? []) {
      subscriber.deliver(event);
    }
  }

  private broadcast(kind: 'event' | 'revoke', artifactId: string, event: BrokerEvent): void {
    const bus = this.bus;
    if (!bus) return;
    const envelope: BrokerBusMessage = {
      origin: this.instanceId,
      kind,
      artifactId,
      event,
    };
    this.sendBusEnvelope(bus, envelope, { kind, artifact_id: artifactId, event_type: event.type });
  }

  private broadcastUser(userId: string, event: UserInboxEvent): void {
    const bus = this.bus;
    if (!bus) return;
    const envelope: BrokerBusMessage = {
      origin: this.instanceId,
      kind: 'user_event',
      userId,
      event,
    };
    this.sendBusEnvelope(bus, envelope, {
      kind: 'user_event',
      user_id: userId,
      event_type: event.kind,
    });
  }

  private sendBusEnvelope(
    bus: BrokerBus,
    envelope: BrokerBusMessage,
    meta: Record<string, string>,
  ): void {
    const payload = JSON.stringify(envelope);
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (bytes > MAX_BUS_PAYLOAD_BYTES) {
      this.logger?.warn('broker_bus_payload_too_large', {
        bytes,
        limit: MAX_BUS_PAYLOAD_BYTES,
        ...meta,
      });
      return;
    }
    void bus.notify(payload).catch((error: unknown) => {
      this.logger?.warn('broker_bus_notify_failed', {
        message: error instanceof Error ? error.message : String(error),
        ...meta,
      });
    });
  }

  libraryChanged(userId: string): void {
    this.libraryChangedLocal(userId);
    if (this.bus) this.sendBusEnvelope(this.bus, { origin: this.instanceId, kind: 'library_changed', userId }, { kind: 'library_changed' });
  }

  private libraryChangedLocal(userId: string): void {
    for (const subscriber of this.byInboxUser.get(userId) ?? []) subscriber.onLibraryChanged?.();
  }

  private accessChangedLocal(userId: string, artifactId: string, role: Role | null): void {
    this.libraryChangedLocal(userId);
    for (const subscriber of this.byArtifact.get(artifactId) ?? []) {
      if (subscriber.userId === userId) subscriber.deliver({ type: 'access_changed', role });
    }
  }

  private revokeAccessLocal(userId: string, artifactId: string): void {
    this.libraryChangedLocal(userId);
    for (const subscriber of this.byArtifact.get(artifactId) ?? []) {
      if (subscriber.userId === userId) {
        subscriber.deliver({ type: 'access_revoked' });
        this.removeSubscriber(subscriber);
      }
    }
  }

  private sessionRevokedLocal(userId: string, sessionId: string | null): void {
    const matches = (candidate: string | null): boolean =>
      candidate !== null && (sessionId === null || candidate === sessionId);
    for (const subscriber of [...(this.byUser.get(userId) ?? [])]) {
      if (!matches(subscriber.sessionId)) continue;
      subscriber.deliver({ type: 'access_revoked' });
      this.removeSubscriber(subscriber);
    }
    for (const subscriber of [...(this.byInboxUser.get(userId) ?? [])]) {
      if (!matches(subscriber.sessionId)) continue;
      this.removeUserSubscriber(subscriber);
      subscriber.onSessionRevoked?.();
    }
  }

  private tokenRevokedLocal(userId: string, tokenId: string | null): void {
    // The mirror image of `sessionRevokedLocal`: a stream must carry a token at all, and
    // that token must be the revoked one unless every token of the user is being revoked.
    const matches = (candidate: string | null): boolean =>
      candidate !== null && (tokenId === null || candidate === tokenId);
    for (const subscriber of [...(this.byUser.get(userId) ?? [])]) {
      if (!matches(subscriber.tokenId)) continue;
      subscriber.deliver({ type: 'access_revoked' });
      this.removeSubscriber(subscriber);
    }
    for (const subscriber of [...(this.byInboxUser.get(userId) ?? [])]) {
      if (!matches(subscriber.tokenId)) continue;
      this.removeUserSubscriber(subscriber);
      subscriber.onTokenRevoked?.();
    }
    for (const listener of this.tokenRevocationListeners) listener(userId, tokenId);
  }

  private broadcastUserAccess(
    userId: string,
    artifactId: string,
    mode: 'revoke' | 'change',
    role: Role | null,
  ): void {
    const bus = this.bus;
    if (!bus) return;
    const envelope: BrokerBusMessage = {
      origin: this.instanceId,
      kind: 'user_access',
      userId,
      artifactId,
      mode,
      role,
    };
    this.sendBusEnvelope(bus, envelope, {
      kind: 'user_access',
      user_id: userId,
      artifact_id: artifactId,
      mode,
    });
  }

  private handleBusMessage(payload: string): void {
    const message = parseBusMessage(payload);
    if (!message) {
      this.logger?.warn('broker_bus_invalid_message', { bytes: Buffer.byteLength(payload, 'utf8') });
      return;
    }
    if (message.origin === this.instanceId) return;
    if (message.kind === 'library_changed') {
      this.libraryChangedLocal(message.userId);
    } else if (message.kind === 'user_event') {
      this.dispatchUserLocal(message.userId, message.event);
    } else if (message.kind === 'user_access') {
      if (message.mode === 'revoke') {
        this.revokeAccessLocal(message.userId, message.artifactId);
      } else {
        this.accessChangedLocal(message.userId, message.artifactId, message.role);
      }
    } else if (message.kind === 'user_session') {
      this.sessionRevokedLocal(message.userId, message.sessionId);
    } else if (message.kind === 'user_token') {
      this.tokenRevokedLocal(message.userId, message.tokenId);
    } else if (message.kind === 'collab_update') {
      const listeners = this.collabListeners.get(message.artifactId);
      if (listeners && listeners.size > 0) {
        const update = new Uint8Array(Buffer.from(message.updateBase64, 'base64'));
        for (const listener of listeners) {
          listener.onRemoteUpdate(update);
        }
      }
    } else if (message.kind === 'revoke') {
      this.revokeArtifactLocal(message.artifactId, message.event);
    } else {
      this.dispatchLocal(message.artifactId, message.event);
      if (message.event.type === 'version_updated') {
        const listeners = this.collabListeners.get(message.artifactId);
        if (listeners && listeners.size > 0) {
          for (const listener of listeners) {
            listener.onRemoteVersion(message.event.version, message.event.author_via);
          }
        }
      }
    }
  }
}

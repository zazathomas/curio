/**
 * DB-backed per-user connected agent presence registry (multi-pod safe).
 *
 * Always-on agent daemons ping `POST /api/v1/agents/heartbeat` every ~45 s using their
 * scoped `curio_` token. Entries are persisted in `connected_agents`, scoped strictly to
 * the owning `userId` (never leaked across users), enforce single-instance leases via
 * `instance_id`, and prune stale entries older than 24 h.
 *
 * A daemon that runs several agents sends them in one batch (`heartbeatBatch`): every handle
 * is processed with exactly the single-heartbeat lease rules, and a conflicting handle is
 * reported per handle instead of failing or silently dropping the rest of the batch.
 */

import type { Actor } from '../context.js';
import type { Repo } from '../db/repo.js';
import type { ConnectedAgent } from '../db/types.js';
import { ServiceError, accessDenied } from './errors.js';

export const AGENT_ONLINE_TTL_MS = 2 * 60 * 1000;
const AGENT_PRUNE_TTL_MS = 24 * 60 * 60 * 1000;
/** Stale-row pruning runs at most this often per process, outside the heartbeat write lock. */
const AGENT_PRUNE_INTERVAL_MS = 10 * 60 * 1000;

export type ConnectedAgentRecord = ConnectedAgent;

export interface ConnectedAgentView {
  handle: string;
  runner: string;
  description: string | null;
  catch_all: boolean;
  token_name: string | null;
  /** Presence metadata from the daemon's latest heartbeat (null when it never reported one). */
  model: string | null;
  host: string | null;
  /** Runs the daemon reports as active right now (0 when not reported). */
  active_runs: number;
  daemon_version: string | null;
  online: boolean;
  first_seen_at: number;
  last_seen_at: number;
}

export interface AgentHeartbeatInput {
  name: string;
  runner?: string | undefined;
  description?: string | null | undefined;
  catch_all?: boolean | undefined;
  instance_id?: string | undefined;
  model?: string | null | undefined;
  host?: string | null | undefined;
  active_runs?: number | undefined;
  daemon_version?: string | null | undefined;
}

/** One handle's outcome inside a batch: stored, or refused because another daemon holds the lease. */
export type AgentHeartbeatOutcome =
  | { handle: string; ok: true; agent: ConnectedAgentView }
  | {
      handle: string;
      ok: false;
      status: 409;
      error: 'handle_in_use';
      message: string;
      last_seen_at: number | null;
    };

export interface AgentHeartbeatBatchResult {
  /** Views of every accepted heartbeat, in input order. */
  agents: ConnectedAgentView[];
  /** One outcome per input, in input order. */
  results: AgentHeartbeatOutcome[];
}

export class AgentRegistry {
  private lastPruneAt = 0;

  constructor(private readonly repo: Repo) {}

  /**
   * Prune rows older than 24 h at most every 10 minutes. Runs outside the heartbeat
   * transaction so many agents heartbeating every 45 s do not serialize on a DELETE.
   */
  private async maybePrune(now: number): Promise<void> {
    if (now - this.lastPruneAt < AGENT_PRUNE_INTERVAL_MS) return;
    this.lastPruneAt = now;
    await this.repo.pruneConnectedAgents(now - AGENT_PRUNE_TTL_MS).catch(() => undefined);
  }

  async heartbeat(
    actor: Actor,
    input: AgentHeartbeatInput,
    now = Date.now(),
  ): Promise<ConnectedAgentView> {
    if (!actor.userId) throw accessDenied();
    const userId = actor.userId;
    const handle = input.name.trim();
    const handleLower = handle.toLowerCase();
    const incomingInstance = input.instance_id?.trim() || null;

    await this.maybePrune(now);
    const record = await this.repo.transaction(
      async (tx) => {
        const existing = await tx.findConnectedAgent(userId, handleLower, { forUpdate: true });
        const existingOnline =
          existing !== undefined && now - existing.lastSeenAt <= AGENT_ONLINE_TTL_MS;
        if (
          existingOnline &&
          existing.instanceId &&
          incomingInstance &&
          existing.instanceId !== incomingInstance
        ) {
          throw new ServiceError(
            409,
            'handle_in_use',
            `Agent "@${handle}" is already online from another running daemon. Stop the existing daemon or pass a different --name.`,
            { handle, last_seen_at: existing.lastSeenAt },
          );
        }
        const next: ConnectedAgentRecord = {
          userId,
          handleLower,
          handle,
          runner: input.runner?.trim() || existing?.runner || 'pi',
          description:
            input.description !== undefined
              ? input.description?.trim() || null
              : (existing?.description ?? null),
          catchAll: input.catch_all ?? existing?.catchAll ?? false,
          tokenId: actor.tokenId ?? existing?.tokenId ?? null,
          tokenName: actor.tokenName ?? existing?.tokenName ?? null,
          instanceId: incomingInstance ?? existing?.instanceId ?? null,
          // Presence metadata: an explicit value (including null, which clears it) replaces the
          // stored one; a field the daemon omitted keeps whatever its last heartbeat reported.
          model: presenceText(input.model, existing?.model),
          host: presenceText(input.host, existing?.host),
          activeRuns: input.active_runs ?? existing?.activeRuns ?? 0,
          daemonVersion: presenceText(input.daemon_version, existing?.daemonVersion),
          firstSeenAt: existing?.firstSeenAt ?? now,
          lastSeenAt: now,
        };
        const lease = incomingInstance
          ? { onlineCutoff: now - AGENT_ONLINE_TTL_MS, instanceId: incomingInstance }
          : undefined;
        const upserted = await tx.upsertConnectedAgent(next, lease);
        if (!upserted) {
          const winner = await tx.findConnectedAgent(userId, handleLower);
          throw new ServiceError(
            409,
            'handle_in_use',
            `Agent "@${handle}" is already online from another running daemon. Stop the existing daemon or pass a different --name.`,
            { handle, last_seen_at: winner?.lastSeenAt ?? now },
          );
        }
        return next;
      },
      { immediate: true },
    );

    return this.toView(record, now);
  }

  /**
   * Heartbeat several agents of one daemon in a single call. Each handle goes through
   * `heartbeat` on its own, so lease isolation is exactly the single-agent rule: a handle
   * another daemon holds is refused with `handle_in_use` in that handle's result while every
   * other handle is still stored. Any other failure (authorization, storage) is not a
   * per-handle outcome and aborts the batch.
   */
  async heartbeatBatch(
    actor: Actor,
    inputs: AgentHeartbeatInput[],
    now = Date.now(),
  ): Promise<AgentHeartbeatBatchResult> {
    if (!actor.userId) throw accessDenied();
    const agents: ConnectedAgentView[] = [];
    const results: AgentHeartbeatOutcome[] = [];
    for (const input of inputs) {
      const handle = input.name.trim();
      try {
        const agent = await this.heartbeat(actor, input, now);
        agents.push(agent);
        results.push({ handle, ok: true, agent });
      } catch (error) {
        if (!isHandleInUse(error)) throw error;
        results.push({
          handle,
          ok: false,
          // `isHandleInUse` has already established this is a 409 lease refusal.
          status: 409,
          error: 'handle_in_use',
          message: error.message,
          last_seen_at: lastSeenAtOf(error),
        });
      }
    }
    return { agents, results };
  }

  async disconnect(actor: Actor, handle: string, instanceId?: string | null): Promise<boolean> {
    if (!actor.userId) throw accessDenied();
    const handleLower = handle.trim().toLowerCase();
    const trimmedInstance = instanceId?.trim() || null;
    return this.repo.deleteConnectedAgent(actor.userId, handleLower, trimmedInstance);
  }

  /**
   * User ids that currently register any of `handlesLower` (online or recently seen, within the
   * 24 h prune window). Callers must still intersect with artifact access before fanning out.
   */
  async ownersForHandles(handlesLower: string[], now = Date.now()): Promise<Map<string, Set<string>>> {
    const byUser = new Map<string, Set<string>>();
    if (handlesLower.length === 0) return byUser;
    for (const entry of await this.repo.listConnectedAgentsByHandles(handlesLower)) {
      if (now - entry.lastSeenAt > AGENT_PRUNE_TTL_MS) continue;
      let bucket = byUser.get(entry.userId);
      if (!bucket) {
        bucket = new Set();
        byUser.set(entry.userId, bucket);
      }
      bucket.add(entry.handleLower);
    }
    return byUser;
  }

  async listForUser(userId: string, now = Date.now()): Promise<ConnectedAgentView[]> {
    const entries = await this.repo.listConnectedAgentsForUser(userId);
    return entries
      .filter((entry) => now - entry.lastSeenAt <= AGENT_PRUNE_TTL_MS)
      .map((entry) => this.toView(entry, now))
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return b.last_seen_at - a.last_seen_at;
      });
  }

  private toView(record: ConnectedAgentRecord, now: number): ConnectedAgentView {
    return {
      handle: record.handle,
      runner: record.runner,
      description: record.description,
      catch_all: record.catchAll,
      token_name: record.tokenName,
      model: record.model ?? null,
      host: record.host ?? null,
      active_runs: record.activeRuns ?? 0,
      daemon_version: record.daemonVersion ?? null,
      online: now - record.lastSeenAt <= AGENT_ONLINE_TTL_MS,
      first_seen_at: record.firstSeenAt,
      last_seen_at: record.lastSeenAt,
    };
  }
}

/** A reported string is trimmed and emptied to null; an omitted one keeps the stored value. */
function presenceText(incoming: string | null | undefined, existing: string | null | undefined): string | null {
  if (incoming === undefined) return existing ?? null;
  return incoming?.trim() || null;
}

function isHandleInUse(error: unknown): error is ServiceError {
  return error instanceof ServiceError && error.status === 409 && error.code === 'handle_in_use';
}

/** The lease winner's last heartbeat, as attached to a `handle_in_use` refusal. */
function lastSeenAtOf(error: ServiceError): number | null {
  const value = error.details?.last_seen_at;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

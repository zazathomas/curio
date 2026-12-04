/**
 * DB-backed per-user connected agent presence registry (multi-pod safe).
 *
 * Always-on agent daemons ping `POST /api/v1/agents/heartbeat` every ~45 s using their
 * scoped `curio_` token. Entries are persisted in `connected_agents`, scoped strictly to
 * the owning `userId` (never leaked across users), enforce single-instance leases via
 * `instance_id`, and prune stale entries older than 24 h.
 */

import type { Actor } from '../context.js';
import type { Repo } from '../db/repo.js';
import type { ConnectedAgent } from '../db/types.js';
import { ServiceError, accessDenied } from './errors.js';

export const AGENT_ONLINE_TTL_MS = 2 * 60 * 1000;
const AGENT_PRUNE_TTL_MS = 24 * 60 * 60 * 1000;

export type ConnectedAgentRecord = ConnectedAgent;

export interface ConnectedAgentView {
  handle: string;
  runner: string;
  description: string | null;
  catch_all: boolean;
  token_name: string | null;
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
}

export class AgentRegistry {
  constructor(private readonly repo: Repo) {}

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

    const record = await this.repo.transaction(
      async (tx) => {
        await tx.pruneConnectedAgents(now - AGENT_PRUNE_TTL_MS);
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

  async disconnect(actor: Actor, handle: string, instanceId?: string | null): Promise<boolean> {
    if (!actor.userId) throw accessDenied();
    const handleLower = handle.trim().toLowerCase();
    const trimmedInstance = instanceId?.trim() || null;
    return this.repo.deleteConnectedAgent(actor.userId, handleLower, trimmedInstance);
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
      online: now - record.lastSeenAt <= AGENT_ONLINE_TTL_MS,
      first_seen_at: record.firstSeenAt,
      last_seen_at: record.lastSeenAt,
    };
  }
}

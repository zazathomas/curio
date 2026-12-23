/**
 * Local & SCIM groups (AC-7).
 *
 * Groups are grant principals: adding a member grants them every group grant at once, and
 * removing a member revokes inherited access immediately — the persisted grant stays, but
 * the next HTTP/MCP request no longer resolves it and open SSE/Yjs streams are dropped
 * inside the 1 s window (AC-6).
 */

import type { Actor } from '../context.js';
import type { Group, GroupSource, User } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { Broker } from './broker.js';
import { recordAudit } from './audit.js';
import { uuid } from './crypto.js';
import { ServiceError, invalidRequest, notFound } from './errors.js';
import type { PolicyService } from './policy.js';
import { resolveAccess } from './sharing.js';

export interface GroupServiceDeps {
  repo: Repo;
  broker: Broker;
  policy: PolicyService;
  logger: Logger;
}

export interface GroupView {
  id: string;
  name: string;
  external_id: string | null;
  source: GroupSource;
  created_at: number;
  updated_at: number;
  member_count: number;
}

export interface GroupMemberView {
  user_id: string;
  email: string;
  added_at: number;
}

function view(group: Group, memberCount: number): GroupView {
  return {
    id: group.id,
    name: group.name,
    external_id: group.externalId,
    source: group.source,
    created_at: group.createdAt,
    updated_at: group.updatedAt,
    member_count: memberCount,
  };
}

export const GROUP_NAME_PATTERN = /^[a-z0-9][a-z0-9 _.-]{0,63}$/i;

function isUniqueConstraintError(error: unknown, depth = 0): boolean {
  if (typeof error !== 'object' || error === null || depth > 3) return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === '23505') return true;
  if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && /UNIQUE/i.test(message)) return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause !== undefined && cause !== error ? isUniqueConstraintError(cause, depth + 1) : false;
}

export interface SyncOidcMembershipsResult {
  created: string[];
  added: string[];
  removed: string[];
  skippedConflicts: number;
  revokedStreams: number;
}

export interface SyncOidcMembershipsMeta {
  ip?: string | null;
  userAgent?: string | null;
  sessionId?: string | null;
}

export function normalizeGroupName(input: string): string {
  const name = input.trim();
  if (!GROUP_NAME_PATTERN.test(name)) {
    throw invalidRequest(
      'Group names are 1–64 characters: letters, digits, spaces, dots, dashes, or underscores.',
    );
  }
  return name;
}

export class GroupService {
  constructor(private readonly deps: GroupServiceDeps) {}

  async list(): Promise<GroupView[]> {
    const groups = await this.deps.repo.listGroups();
    // One members query for every group, counted per group id.
    const memberCounts = new Map<string, number>();
    for (const member of await this.deps.repo.listGroupMembersForGroups(groups.map((group) => group.id))) {
      memberCounts.set(member.groupId, (memberCounts.get(member.groupId) ?? 0) + 1);
    }
    return groups.map((group) => view(group, memberCounts.get(group.id) ?? 0));
  }

  async get(id: string): Promise<{ group: GroupView; members: GroupMemberView[] }> {
    const group = await this.deps.repo.findGroupById(id);
    if (!group) throw notFound('Group not found.');
    const members = await this.deps.repo.listGroupMembers(id);
    const usersById = new Map(
      (await this.deps.repo.findUsersByIds(members.map((member) => member.userId))).map((user) => [user.id, user]),
    );
    return {
      group: view(group, members.length),
      members: members.map((member) => ({
        user_id: member.userId,
        email: usersById.get(member.userId)?.email ?? '(deleted user)',
        added_at: member.addedAt,
      })),
    };
  }

  async create(
    actor: Actor,
    input: { name: string; source?: GroupSource; externalId?: string | null },
  ): Promise<GroupView> {
    const name = normalizeGroupName(input.name);
    const existing = await this.deps.repo.findGroupByName(name);
    if (existing) {
      throw new ServiceError(409, 'group_exists', `A group named "${name}" already exists.`);
    }
    const now = Date.now();
    const group: Group = {
      id: uuid(),
      name,
      externalId: input.externalId ?? null,
      source: input.source ?? 'local',
      createdAt: now,
      updatedAt: now,
    };
    await this.deps.repo.insertGroup(group);
    await this.audit(actor, 'group.created', { group: name, source: group.source });
    return view(group, 0);
  }

  async rename(actor: Actor, id: string, name: string): Promise<GroupView> {
    const group = await this.deps.repo.findGroupById(id);
    if (!group) throw notFound('Group not found.');
    const normalized = normalizeGroupName(name);
    const clash = await this.deps.repo.findGroupByName(normalized);
    if (clash && clash.id !== id) {
      throw new ServiceError(409, 'group_exists', `A group named "${normalized}" already exists.`);
    }
    await this.deps.repo.renameGroup(id, normalized, Date.now());
    await this.audit(actor, 'group.renamed', { group: normalized, previous: group.name });
    return view({ ...group, name: normalized }, (await this.deps.repo.listGroupMembers(id)).length);
  }

  async remove(actor: Actor, id: string): Promise<{ deleted: true }> {
    const group = await this.deps.repo.findGroupById(id);
    if (!group) throw notFound('Group not found.');
    const members = await this.deps.repo.listGroupMembers(id);
    const affected = await this.revokeGroupAccess(id, members.map((member) => member.userId));
    await this.deps.repo.deleteGroup(id);
    await this.audit(actor, 'group.deleted', { group: group.name, revoked_streams: affected });
    return { deleted: true };
  }

  /** Add a member by user id or email (SCIM sends ids, the admin UI sends emails). */
  async addMember(
    actor: Actor,
    groupId: string,
    target: { userId?: string; email?: string },
  ): Promise<{ member: GroupMemberView; alreadyMember: boolean }> {
    const group = await this.deps.repo.findGroupById(groupId);
    if (!group) throw notFound('Group not found.');
    const user = target.userId
      ? await this.deps.repo.findUserById(target.userId)
      : target.email
        ? await this.deps.repo.findUserByAnyEmail(target.email)
        : undefined;
    if (!user) throw notFound('User not found.');
    const addedAt = Date.now();
    const inserted = await this.deps.repo.addGroupMember({ groupId, userId: user.id, addedAt });
    // A duplicate add is a no-op: it writes no second audit row and keeps the original
    // `added_at`, so the roster never shows a re-added date that never happened.
    if (!inserted) {
      const existing = await this.deps.repo.findGroupMember(groupId, user.id);
      return {
        member: { user_id: user.id, email: user.email, added_at: existing?.addedAt ?? addedAt },
        alreadyMember: true,
      };
    }
    await this.audit(actor, 'group.member_added', { group: group.name, target_email: user.email });
    return { member: { user_id: user.id, email: user.email, added_at: addedAt }, alreadyMember: false };
  }

  /**
   * Remove a member and revoke inherited access immediately (AC-6, AC-7). The user keeps
   * access where a direct or folder grant still applies (the `max(...)` rule).
   */
  async removeMember(actor: Actor, groupId: string, target: { userId?: string; email?: string }): Promise<{ removed: boolean; revoked_streams: number }> {
    const group = await this.deps.repo.findGroupById(groupId);
    if (!group) throw notFound('Group not found.');
    // Same address normalization as addMember, so `Dana@Example.com` removes `dana@example.com`.
    const user = target.userId
      ? await this.deps.repo.findUserById(target.userId)
      : target.email
        ? await this.deps.repo.findUserByAnyEmail(target.email)
        : undefined;
    if (!user) throw notFound('User not found.');
    const removed = await this.deps.repo.removeGroupMember(groupId, user.id);
    const revoked = removed ? await this.revokeGroupAccess(groupId, [user.id]) : 0;
    if (removed) {
      await this.audit(actor, 'group.member_removed', {
        group: group.name,
        target_email: user.email,
        revoked_streams: revoked,
      });
    }
    return { removed, revoked_streams: revoked };
  }

  /**
   * Close live streams for artifacts the group could reach, but only for users who lost
   * access entirely (a direct editor grant must not be interrupted by a group removal).
   */
  async revokeGroupAccess(groupId: string, userIds: string[]): Promise<number> {
    if (userIds.length === 0) return 0;
    const now = Date.now();
    const usersById = new Map(
      (await this.deps.repo.findUsersByIds(userIds)).map((user) => [user.id, user]),
    );
    const artifactIds = new Set<string>();
    for (const grant of await this.deps.repo.listActiveGroupGrants(groupId, now)) {
      artifactIds.add(grant.artifactId);
    }
    const folderIds = new Set<string>();
    for (const grant of await this.deps.repo.listActiveGroupFolderGrants(groupId, now)) {
      folderIds.add(grant.folderId);
    }
    if (folderIds.size > 0) {
      // Folder grants apply to descendants, so walk the tree.
      const folders = await this.deps.repo.listFolders();
      const parentOf = new Map(folders.map((folder) => [folder.id, folder.parentId]));
      for (const folder of folders) {
        let cursor: string | null = folder.id;
        let guard = 0;
        while (cursor && guard < 64) {
          if (folderIds.has(cursor)) {
            for (const id of await this.deps.repo.listArtifactIdsInFolder(folder.id)) artifactIds.add(id);
            break;
          }
          cursor = parentOf.get(cursor) ?? null;
          guard += 1;
        }
      }
    }
    let revoked = 0;
    for (const artifactId of artifactIds) {
      const artifact = await this.deps.repo.findArtifactById(artifactId);
      if (!artifact) continue;
      for (const user of usersById.values()) {
        const stillAllowed = await resolveAccess(
          this.deps.repo,
          {
            kind: 'human',
            userId: user.id,
            email: user.email,
            user,
            scopes: [],
            artifactScope: null,
            tokenId: null,
            tokenName: null,
            sessionId: null,
            clientSessionId: null,
            clientName: 'web',
            via: 'web',
            ip: null,
            userAgent: null,
          },
          artifact.slug,
          { policy: await this.deps.policy.get(), now },
        ).then(
          () => true,
          () => false,
        );
        if (!stillAllowed) {
          this.deps.broker.revokeAccess(user.id, artifact.id);
          revoked += 1;
        }
      }
    }
    return revoked;
  }

  /**
   * Reconcile one user's OIDC group memberships on login. Only `source: 'oidc'` groups and
   * memberships are touched: local/SCIM/plugin groups are never hijacked or mutated, and
   * pre-created `oidc` groups let operators share before a member's first sign-in.
   */
  async syncOidcMemberships(
    user: User,
    matchedGroupNames: readonly string[],
    meta: SyncOidcMembershipsMeta = {},
  ): Promise<SyncOidcMembershipsResult> {
    const result: SyncOidcMembershipsResult = {
      created: [],
      added: [],
      removed: [],
      skippedConflicts: 0,
      revokedStreams: 0,
    };
    const desiredNames: string[] = [];
    const seenNames = new Set<string>();
    for (const raw of matchedGroupNames) {
      const name = raw.trim();
      if (name.length === 0 || !GROUP_NAME_PATTERN.test(name)) continue;
      const key = name.toLowerCase();
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      desiredNames.push(name);
    }

    const existing = await this.deps.repo.findGroupsByNames(desiredNames);
    const existingByKey = new Map(existing.map((group) => [group.name.trim().toLowerCase(), group]));
    const targetGroups: Group[] = [];

    for (const name of desiredNames) {
      const key = name.toLowerCase();
      const found = existingByKey.get(key);
      if (found) {
        if (found.source !== 'oidc') {
          result.skippedConflicts += 1;
          this.deps.logger.warn('oidc_group_source_conflict', {
            groupId: found.id,
            existingSource: found.source,
          });
          continue;
        }
        targetGroups.push(found);
        continue;
      }

      const now = Date.now();
      const group: Group = {
        id: uuid(),
        name,
        externalId: null,
        source: 'oidc',
        createdAt: now,
        updatedAt: now,
      };
      try {
        await this.deps.repo.insertGroup(group);
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;
        // Another login (or admin request) created the group first. Re-check the source so a
        // race into a local/SCIM/plugin group is treated as a conflict rather than a hijack.
        const raced = await this.deps.repo.findGroupByName(name);
        if (!raced) throw error;
        if (raced.source !== 'oidc') {
          result.skippedConflicts += 1;
          this.deps.logger.warn('oidc_group_source_conflict', {
            groupId: raced.id,
            existingSource: raced.source,
          });
          continue;
        }
        existingByKey.set(key, raced);
        targetGroups.push(raced);
        continue;
      }
      existingByKey.set(key, group);
      targetGroups.push(group);
      result.created.push(group.name);
      await this.systemAudit(
        user,
        'group.created',
        { group: group.name, source: 'oidc' },
        meta,
      );
    }

    const desiredIds = new Set(targetGroups.map((group) => group.id));
    const currentOidc = (await this.deps.repo.listGroupsForUser(user.id)).filter(
      (group) => group.source === 'oidc',
    );
    const currentOidcIds = new Set(currentOidc.map((group) => group.id));

    for (const group of targetGroups) {
      if (currentOidcIds.has(group.id)) continue;
      const inserted = await this.deps.repo.addGroupMember({
        groupId: group.id,
        userId: user.id,
        addedAt: Date.now(),
      });
      if (!inserted) continue;
      result.added.push(group.name);
      await this.systemAudit(
        user,
        'group.member_added',
        { group: group.name, target_email: user.email, source: 'oidc' },
        meta,
      );
    }

    for (const group of currentOidc) {
      if (desiredIds.has(group.id)) continue;
      const existingMember = await this.deps.repo.findGroupMember(group.id, user.id);
      const removed = await this.deps.repo.removeGroupMember(group.id, user.id);
      if (!removed) continue;
      let revoked: number;
      try {
        revoked = await this.revokeGroupAccess(group.id, [user.id]);
      } catch (error) {
        // Keep the stale membership retryable if stream revocation fails after the delete.
        await this.deps.repo
          .addGroupMember({
            groupId: group.id,
            userId: user.id,
            addedAt: existingMember?.addedAt ?? Date.now(),
          })
          .catch(() => undefined);
        throw error;
      }
      result.removed.push(group.name);
      result.revokedStreams += revoked;
      await this.systemAudit(
        user,
        'group.member_removed',
        {
          group: group.name,
          target_email: user.email,
          source: 'oidc',
          revoked_streams: revoked,
        },
        meta,
      );
    }

    return result;
  }

  /** Offboarding/SCIM deactivation: drop every membership, then revoke live access. */
  async removeAllMemberships(actor: Actor, userId: string): Promise<{ groups: number; revoked_streams: number }> {
    const memberships = await this.deps.repo.listGroupsForUser(userId);
    let revoked = 0;
    for (const group of memberships) {
      await this.deps.repo.removeGroupMember(group.id, userId);
      revoked += await this.revokeGroupAccess(group.id, [userId]);
    }
    if (memberships.length > 0) {
      await this.audit(actor, 'group.memberships_cleared', { user_id: userId, groups: memberships.length });
    }
    return { groups: memberships.length, revoked_streams: revoked };
  }

  private async systemAudit(
    user: User,
    action: string,
    details: Record<string, unknown>,
    meta: SyncOidcMembershipsMeta,
  ): Promise<void> {
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: 'system',
      actorId: user.id,
      action,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
      sessionId: meta.sessionId ?? null,
      details,
    });
  }

  private async audit(actor: Actor, action: string, details: Record<string, unknown>): Promise<void> {
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : actor.kind === 'anonymous' ? 'system' : 'human',
      actorId: actor.userId,
      action,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details,
    });
  }
}

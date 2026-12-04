/**
 * Folders as optional ACL containers (AC-7, WEB-1).
 *
 * A folder grant applies to every artifact inside it: `resolveAccess` computes
 * `max(direct_grant, folder_grant)` by walking the folder chain, so revoking a folder grant
 * removes inherited access on the next request. Folder management itself stays with the
 * folder owner.
 */

import { maxRole, type Role } from '@curio/shared';
import type { Actor } from '../context.js';
import type { Folder, FolderGrant } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import { uuid } from './crypto.js';
import { emailDomainAllowed, type PolicyService } from './policy.js';
import { accessDenied, invalidRequest, notFound } from './errors.js';
import { folderRoleMap, groupIdsForActor } from './sharing.js';
import type { Broker } from './broker.js';

export interface FolderServiceDeps {
  repo: Repo;
  policy: PolicyService;
  logger: Logger;
  broker: Broker;
}

export interface FolderView {
  id: string;
  name: string;
  parent_id: string | null;
  owner_id: string;
  role: Role;
  artifact_count: number;
  created_at: number;
  grants?: FolderGrant[];
}

export class FolderService {
  constructor(private readonly deps: FolderServiceDeps) {}

  private requireActor(actor: Actor): string {
    if (!actor.userId) throw accessDenied();
    return actor.userId;
  }

  /** Effective role on one folder for this actor (owner, inherited grant, or null). */
  async roleFor(actor: Actor, folderId: string): Promise<Role | null> {
    const folder = await this.deps.repo.findFolderById(folderId);
    if (!folder) return null;
    if (folder.ownerId === actor.userId) return 'owner';
    if (!actor.userId) return null;
    const emails = await this.deps.repo.allEmailsForUser(actor.userId);
    const groupIds = await groupIdsForActor(this.deps.repo, actor);
    const map = await folderRoleMap(this.deps.repo, emails, Date.now(), groupIds);
    return map.get(folderId) ?? null;
  }

  private async toView(folder: Folder, role: Role, includeGrants: boolean): Promise<FolderView> {
    return {
      id: folder.id,
      name: folder.name,
      parent_id: folder.parentId,
      owner_id: folder.ownerId,
      role,
      artifact_count: await this.deps.repo.countFolderArtifacts(folder.id),
      created_at: folder.createdAt,
      ...(includeGrants ? { grants: await this.deps.repo.listFolderGrants(folder.id) } : {}),
    };
  }

  /** Owned folders plus folders inherited through folder grants. */
  async list(actor: Actor): Promise<FolderView[]> {
    const userId = this.requireActor(actor);
    const owned = await this.deps.repo.listFoldersForOwner(userId);
    const emails = await this.deps.repo.allEmailsForUser(userId);
    const groupIds = await groupIdsForActor(this.deps.repo, actor);
    const inherited = await folderRoleMap(this.deps.repo, emails, Date.now(), groupIds);
    const byId = new Map<string, { folder: Folder; role: Role }>();
    for (const folder of owned) byId.set(folder.id, { folder, role: 'owner' });
    if (inherited.size > 0) {
      const missingIds = [...inherited.keys()].filter((id) => !byId.has(id));
      const inheritedFolders = await this.deps.repo.findFoldersByIds(missingIds);
      for (const folder of inheritedFolders) {
        const role = inherited.get(folder.id);
        if (!role) continue;
        byId.set(folder.id, { folder, role });
      }
      for (const [id, entry] of byId) {
        const role = inherited.get(id);
        if (!role) continue;
        const merged = maxRole(entry.role, role);
        if (merged) entry.role = merged;
      }
    }
    const entries = [...byId.values()].sort((a, b) => a.folder.createdAt - b.folder.createdAt);
    const folderIds = entries.map((entry) => entry.folder.id);
    const ownedIds = entries.filter((entry) => entry.role === 'owner').map((entry) => entry.folder.id);
    const [countsByFolder, grantsByFolder] = await Promise.all([
      this.deps.repo.countArtifactsByFolderIds(folderIds),
      this.deps.repo.listFolderGrantsByFolderIds(ownedIds),
    ]);
    return entries.map(({ folder, role }) => ({
      id: folder.id,
      name: folder.name,
      parent_id: folder.parentId,
      owner_id: folder.ownerId,
      role,
      artifact_count: countsByFolder.get(folder.id) ?? 0,
      created_at: folder.createdAt,
      ...(role === 'owner' ? { grants: grantsByFolder.get(folder.id) ?? [] } : {}),
    }));
  }

  async view(actor: Actor, folderId: string): Promise<FolderView> {
    const role = await this.roleFor(actor, folderId);
    if (!role) throw notFound('Folder not found.');
    const folder = await this.deps.repo.findFolderById(folderId);
    if (!folder) throw notFound('Folder not found.');
    return this.toView(folder, role, role === 'owner');
  }

  async create(actor: Actor, input: { name: string; parentId?: string | null }): Promise<FolderView> {
    const userId = this.requireActor(actor);
    const name = input.name.trim();
    if (name.length === 0) throw invalidRequest('Name the folder.');
    let parentId: string | null = null;
    if (input.parentId) {
      const parent = await this.deps.repo.findFolderById(input.parentId);
      if (!parent) throw notFound('Parent folder not found.');
      const role = await this.roleFor(actor, parent.id);
      if (!role || role === 'viewer' || role === 'contributor') throw accessDenied();
      parentId = parent.id;
    }
    const now = Date.now();
    const folder: Folder = { id: uuid(), name, parentId, ownerId: userId, createdAt: now };
    await this.deps.repo.insertFolder(folder);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: userId,
      action: 'folder.created',
      ip: actor.ip,
      sessionId: actor.sessionId,
      details: { folder_id: folder.id, name, parent_id: parentId },
    });
    return this.toView(folder, 'owner', true);
  }

  private async requireOwner(actor: Actor, folderId: string): Promise<Folder> {
    const userId = this.requireActor(actor);
    const folder = await this.deps.repo.findFolderById(folderId);
    if (!folder || folder.ownerId !== userId) throw notFound('Folder not found.');
    return folder;
  }

  async update(
    actor: Actor,
    folderId: string,
    input: { name?: string | undefined; parentId?: string | null | undefined },
  ): Promise<FolderView> {
    const folder = await this.requireOwner(actor, folderId);
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (name.length === 0) throw invalidRequest('Name the folder.');
      await this.deps.repo.renameFolder(folder.id, name);
    }
    if (input.parentId !== undefined) {
      if (input.parentId === folder.id) throw invalidRequest('A folder cannot contain itself.');
      if (input.parentId) {
        const parent = await this.deps.repo.findFolderById(input.parentId);
        if (!parent) throw notFound('Parent folder not found.');
        // Walk up from the prospective parent; finding this folder means a cycle.
        let cursor: string | null = parent.id;
        let guard = 0;
        while (cursor && guard < 64) {
          if (cursor === folder.id) throw invalidRequest('Moving this folder would create a cycle.');
          const next: Folder | undefined = await this.deps.repo.findFolderById(cursor);
          cursor = next?.parentId ?? null;
          guard += 1;
        }
      }
      await this.deps.repo.moveFolder(folder.id, input.parentId ?? null);
    }
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'folder.updated',
      ip: actor.ip,
      details: { folder_id: folder.id, name: input.name ?? null, parent_id: input.parentId ?? null },
    });
    const fresh = await this.deps.repo.findFolderById(folder.id);
    return this.toView(fresh ?? folder, 'owner', true);
  }

  async remove(actor: Actor, folderId: string): Promise<{ deleted: true; unfiled_artifacts: number }> {
    const folder = await this.requireOwner(actor, folderId);
    const count = await this.deps.repo.countFolderArtifacts(folder.id);
    await this.deps.repo.deleteFolder(folder.id);
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'folder.deleted',
      ip: actor.ip,
      details: { folder_id: folder.id, name: folder.name, unfiled_artifacts: count },
    });
    return { deleted: true, unfiled_artifacts: count };
  }

  /** Grant a role on a folder; every artifact inside inherits it (AC-7). */
  async grant(
    actor: Actor,
    folderId: string,
    input: { emails: string[]; groups?: string[]; role: Role },
  ): Promise<{ results: { email: string; status: string; reason?: string; principal_kind?: 'email' | 'group' }[] }> {
    const folder = await this.requireOwner(actor, folderId);
    if (!(['viewer', 'contributor', 'editor', 'co_owner'] as string[]).includes(input.role)) {
      throw invalidRequest('Role must be viewer, contributor, editor, or co_owner.');
    }
    const policy = await this.deps.policy.get();
    const normalized = [...new Set(input.emails.map((email) => email.trim().toLowerCase()))];
    // AC-7: folder grants accept groups, so one grant covers every current/future member.
    const groupNames = [...new Set((input.groups ?? []).map((name) => name.trim()).filter(Boolean))];
    if (normalized.length === 0 && groupNames.length === 0) {
      throw invalidRequest('Provide at least one email address or group.');
    }
    const now = Date.now();
    const results: { email: string; status: string; reason?: string; principal_kind?: 'email' | 'group' }[] = [];
    for (const name of groupNames) {
      const group = await this.deps.repo.findGroupByName(name);
      if (!group) {
        const known = (await this.deps.repo.listGroups()).map((entry) => entry.name);
        throw invalidRequest(`Group "${name}" does not exist. Known groups: ${known.join(', ') || '(none)'}.`, {
          groups: known,
        });
      }
      await this.deps.repo.upsertFolderGrant({
        id: uuid(),
        folderId: folder.id,
        principalKind: 'group',
        principal: group.id,
        role: input.role,
        status: 'active',
        invitedBy: actor.userId,
        invitedAt: now,
        expiresAt: null,
      });
      results.push({ email: group.name, status: 'granted', principal_kind: 'group' });
      for (const artifactId of await this.deps.repo.listArtifactIdsInFolder(folder.id)) {
        for (const member of await this.deps.repo.listGroupMembers(group.id)) {
          this.deps.broker.accessChanged(member.userId, artifactId, input.role);
        }
      }
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'folder.granted',
        ip: actor.ip,
        sessionId: actor.sessionId,
        details: { folder_id: folder.id, role: input.role, group: group.name },
      });
    }
    for (const email of normalized) {
      if (!emailDomainAllowed(email, policy.POLICY_EMAIL_DOMAINS)) {
        results.push({ email, status: 'blocked', reason: 'email_domain_not_allowed' });
        continue;
      }
      const existingUser = await this.deps.repo.findUserByAnyEmail(email);
      await this.deps.repo.upsertFolderGrant({
        id: uuid(),
        folderId: folder.id,
        principalKind: 'email',
        principal: email,
        role: input.role,
        status: existingUser ? 'active' : 'pending',
        invitedBy: actor.userId,
        invitedAt: now,
        expiresAt: null,
      });
      results.push({ email, status: existingUser ? 'granted' : 'invited' });
      if (existingUser) {
        // Live rooms inside the folder pick up the new inherited role immediately (AC-6).
        for (const artifactId of await this.deps.repo.listArtifactIdsInFolder(folder.id)) {
          this.deps.broker.accessChanged(existingUser.id, artifactId, input.role);
        }
      }
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'folder.granted',
        targetEmail: email,
        ip: actor.ip,
        sessionId: actor.sessionId,
        details: { folder_id: folder.id, role: input.role },
      });
    }
    return { results };
  }

  async revoke(
    actor: Actor,
    folderId: string,
    emails: string[],
    groups: string[] = [],
  ): Promise<{ results: { email: string; status: string; principal_kind?: 'email' | 'group' }[] }> {
    const folder = await this.requireOwner(actor, folderId);
    const results: { email: string; status: string; principal_kind?: 'email' | 'group' }[] = [];
    for (const name of groups) {
      const group = await this.deps.repo.findGroupByName(name.trim());
      if (!group) {
        results.push({ email: name, status: 'not_found', principal_kind: 'group' });
        continue;
      }
      const revoked = await this.deps.repo.revokeFolderGrant(folder.id, group.id, 'group');
      results.push({ email: group.name, status: revoked ? 'revoked' : 'not_found', principal_kind: 'group' });
      if (revoked) {
        for (const artifactId of await this.deps.repo.listArtifactIdsInFolder(folder.id)) {
          for (const member of await this.deps.repo.listGroupMembers(group.id)) {
            this.deps.broker.revokeAccess(member.userId, artifactId);
          }
        }
        await recordAudit(this.deps.repo, {
          ts: Date.now(),
          actorType: actor.via === 'agent' ? 'agent' : 'human',
          actorId: actor.userId,
          action: 'folder.revoked',
          ip: actor.ip,
          sessionId: actor.sessionId,
          details: { folder_id: folder.id, group: group.name },
        });
      }
    }
    for (const raw of emails) {
      const email = raw.trim().toLowerCase();
      const revoked = await this.deps.repo.revokeFolderGrant(folder.id, email);
      results.push({ email, status: revoked ? 'revoked' : 'not_found' });
      if (revoked) {
        const grantee = await this.deps.repo.findUserByAnyEmail(email);
        if (grantee) {
          for (const artifactId of await this.deps.repo.listArtifactIdsInFolder(folder.id)) {
            this.deps.broker.revokeAccess(grantee.id, artifactId);
          }
        }
        await recordAudit(this.deps.repo, {
          ts: Date.now(),
          actorType: actor.via === 'agent' ? 'agent' : 'human',
          actorId: actor.userId,
          action: 'folder.revoked',
          targetEmail: email,
          ip: actor.ip,
          details: { folder_id: folder.id },
        });
      }
    }
    return { results };
  }
}

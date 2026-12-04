/**
 * Operator tools (AD-1..AD-4): policy updates with reconciliation, offboarding,
 * artifact takedown/transfer, and audit search/verification/export.
 */

import type { Actor } from '../context.js';
import type { AuditFilter, Repo } from '../db/repo.js';
import type { AuditEntry } from '../db/types.js';
import type { Logger } from '../logger.js';
import { recordAudit, verifyAuditChain, exportAuditJsonl, type ChainVerification } from './audit.js';
import { ServiceError, invalidRequest, notFound } from './errors.js';
import type { PolicyService, PolicyValues } from './policy.js';
import type { Broker } from './broker.js';
import type { EmailService } from './email.js';
import type { GroupService } from './groups.js';

export interface AdminDeps {
  repo: Repo;
  policy: PolicyService;
  broker: Broker;
  email: EmailService;
  logger: Logger;
  baseUrl: string;
  /** AC-7: group memberships are cleared on deactivation/offboarding. */
  groups?: GroupService | null;
}

/** snake_case aliases of `ChainVerification` returned by `GET /api/v1/admin/audit/verify`. */
export interface AuditChainVerificationAliases {
  chain_head: string;
  first_bad_id: number | null;
  expected_prev_hash: string | null;
  actual_prev_hash: string | null;
}

export interface OffboardResult {
  userId: string;
  sessionsRevoked: number;
  tokensRevoked: number;
  invitesExpired: number;
  artifactsTransferred: number;
  artifactsDeleted: number;
  ownedArtifactSlugs: string[];
}

export class AdminService {
  constructor(private readonly deps: AdminDeps) {}

  /**
   * Operator check (AD-1, AC-5): the account must be an operator *and*, for agent
   * credentials, the token must carry the `admin` scope. Role ∩ scope, so an operator's
   * default agent token (`curio:read|write|export`) cannot reach operator routes, and an
   * `admin`-scoped token held by a non-operator account cannot either.
   */
  requireOperator(actor: Actor): void {
    if (actor.user?.isOperator !== true) {
      throw new ServiceError(
        403,
        'access_denied',
        'Operator access requires an operator account (set OPERATOR_EMAILS).',
      );
    }
    if (actor.via === 'agent' && !actor.scopes.includes('admin')) {
      throw new ServiceError(
        403,
        'missing_scope',
        'This token lacks the "admin" scope required for operator routes. Create a token with the "admin" scope in Curio Settings.',
        { required_scope: 'admin' },
      );
    }
  }

  /**
   * Non-throwing counterpart of {@link requireOperator} (same role ∩ scope rule) for
   * routes that hide themselves from unauthorized callers instead of denying them.
   */
  isOperator(actor: Actor): boolean {
    return actor.user?.isOperator === true && (actor.via !== 'agent' || actor.scopes.includes('admin'));
  }

  async getPolicy(): Promise<{ policy: PolicyValues; reconcile_notes: string[] }> {
    const policy = await this.deps.policy.get();
    return { policy, reconcile_notes: [] };
  }

  async updatePolicy(
    actor: Actor,
    patch: Partial<PolicyValues>,
  ): Promise<{ policy: PolicyValues; reconciliation: Awaited<ReturnType<PolicyService['reconcile']>> }> {
    this.requireOperator(actor);
    return this.deps.policy.update(patch, {
      userId: actor.userId ?? 'system',
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
    });
  }

  /**
   * Revocation-only deactivation used by SCIM (AC-7): revoke sessions and tokens, expire
   * outstanding invites, and drop group memberships (which also closes live streams).
   * Artifacts are deliberately left in place — SCIM deactivation is not a takedown.
   * The caller is already authenticated (operator or SCIM bearer token), so this does not
   * repeat `requireOperator`.
   */
  async deactivate(
    actor: Actor,
    userId: string,
  ): Promise<{ sessions: number; tokens: number; invites: number; groups: number; revoked_streams: number }> {
    const user = await this.deps.repo.findUserById(userId);
    if (!user) throw notFound('User not found.');
    const now = Date.now();
    const sessions = await this.deps.repo.revokeAllSessions(userId, now);
    const tokens = await this.deps.repo.revokeAllTokens(userId, now);
    const invites = await this.deps.repo.expireGrantsForEmails([user.email], now);
    const memberships = this.deps.groups
      ? await this.deps.groups.removeAllMemberships(actor, userId)
      : { groups: 0, revoked_streams: 0 };
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'admin.user_deactivated',
      targetEmail: user.email,
      ip: actor.ip,
      userAgent: actor.userAgent,
      details: {
        sessions_revoked: sessions,
        tokens_revoked: tokens,
        invites_expired: invites,
        groups_removed: memberships.groups,
        revoked_streams: memberships.revoked_streams,
        client: actor.clientName,
      },
    });
    return { sessions, tokens, invites, groups: memberships.groups, revoked_streams: memberships.revoked_streams };
  }

  /** Offboard a user: revoke sessions/tokens, expire invites, transfer or delete artifacts (AD-4). */
  async offboard(actor: Actor, userId: string, transferTo?: string): Promise<OffboardResult> {
    this.requireOperator(actor);
    if (actor.userId && actor.userId === userId) {
      throw new ServiceError(
        400,
        'cannot_offboard_self',
        'Operators cannot offboard their own account. Have another operator offboard this account instead.',
      );
    }
    const user = await this.deps.repo.findUserById(userId);
    if (!user) throw notFound('User not found.');
    if (transferTo) {
      if (transferTo === userId) {
        throw invalidRequest('Cannot transfer artifacts to the user being offboarded.');
      }
      const target = await this.deps.repo.findUserById(transferTo);
      if (!target) throw invalidRequest('Transfer target user not found.');
    }

    const now = Date.now();
    const policy = await this.deps.policy.get();
    const graceDays = Math.max(1, policy.RETENTION_PURGE_GRACE_DAYS);
    const sessionsRevoked = await this.deps.repo.revokeAllSessions(userId, now);
    const tokensRevoked = await this.deps.repo.revokeAllTokens(userId, now);
    const invitesExpired = await this.deps.repo.expireGrantsForEmails([user.email], now);
    const artifacts = await this.deps.repo.listArtifactsForOwner(userId);

    let artifactsTransferred = 0;
    let artifactsDeleted = 0;
    for (const artifact of artifacts) {
      if (transferTo) {
        await this.deps.repo.transferArtifact(artifact.id, transferTo, now);
        artifactsTransferred += 1;
      } else {
        await this.deps.repo.softDeleteArtifact(artifact.id, now, now + graceDays * 24 * 3600 * 1000);
        this.deps.broker.revokeArtifact(artifact.id);
        artifactsDeleted += 1;
      }
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: 'human',
        actorId: actor.userId,
        action: transferTo ? 'admin.artifact_transferred' : 'admin.artifact_deleted',
        artifactId: artifact.id,
        targetEmail: user.email,
        ip: actor.ip,
        details: { reason: 'offboarding', to: transferTo ?? null },
      });
    }

    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: 'human',
      actorId: actor.userId,
      action: 'admin.user_offboarded',
      targetEmail: user.email,
      ip: actor.ip,
      userAgent: actor.userAgent,
      details: {
        sessions_revoked: sessionsRevoked,
        tokens_revoked: tokensRevoked,
        invites_expired: invitesExpired,
        artifacts_transferred: artifactsTransferred,
        artifacts_deleted: artifactsDeleted,
      },
    });

    return {
      userId,
      sessionsRevoked,
      tokensRevoked,
      invitesExpired,
      artifactsTransferred,
      artifactsDeleted,
      ownedArtifactSlugs: artifacts.map((artifact) => artifact.slug),
    };
  }

  /** Operator takedown: soft delete with a recorded reason (AD-4). */
  async takedown(actor: Actor, slug: string, reason: string): Promise<{ slug: string }> {
    this.requireOperator(actor);
    const artifact = await this.deps.repo.findArtifactBySlug(slug);
    if (!artifact) throw notFound();
    const now = Date.now();
    await this.deps.repo.softDeleteArtifact(artifact.id, now, now + 30 * 24 * 3600 * 1000);
    this.deps.broker.revokeArtifact(artifact.id);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: 'human',
      actorId: actor.userId,
      action: 'admin.artifact_taken_down',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      details: { slug, reason: reason.slice(0, 500) },
    });
    return { slug };
  }

  async transfer(actor: Actor, slug: string, toUserId: string): Promise<{ slug: string; owner_id: string }> {
    this.requireOperator(actor);
    const artifact = await this.deps.repo.findArtifactBySlug(slug);
    if (!artifact) throw notFound();
    const target = await this.deps.repo.findUserById(toUserId);
    if (!target) throw invalidRequest('Target user not found.');
    await this.deps.repo.transferArtifact(artifact.id, target.id, Date.now());
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: 'human',
      actorId: actor.userId,
      action: 'admin.artifact_transferred',
      artifactId: artifact.id,
      targetEmail: target.email,
      ip: actor.ip,
      details: { slug },
    });
    return { slug, owner_id: target.id };
  }

  /**
   * Operator un-delete (AD-4): bring back a soft-deleted artifact while it is still inside
   * its purge grace window. Versions, grants, comments, and assets were never removed by the
   * soft delete, so clearing `deleted_at` is the whole restore. Live artifacts (409
   * `not_deleted`) and rows whose grace window has elapsed but which the sweep has not yet
   * purged (409 `grace_window_expired`) are refused; a purged or unknown slug is a 404.
   */
  async restore(
    actor: Actor,
    slug: string,
  ): Promise<{ slug: string; restored: true; owner_id: string; deleted_at: number; purge_after: number | null }> {
    this.requireOperator(actor);
    const artifact = await this.deps.repo.findArtifactBySlugAnyState(slug);
    if (!artifact) throw notFound('Artifact not found.');
    const now = Date.now();
    if (artifact.deletedAt === null) {
      throw new ServiceError(409, 'not_deleted', 'This artifact is not deleted.', { slug: artifact.slug });
    }
    if (artifact.purgeAfter !== null && artifact.purgeAfter <= now) {
      throw new ServiceError(
        409,
        'grace_window_expired',
        `The purge grace window for this artifact elapsed at ${new Date(artifact.purgeAfter).toISOString()}, so it can no longer be restored.`,
        { slug: artifact.slug, purge_after: artifact.purgeAfter },
      );
    }
    await this.deps.repo.restoreArtifact(artifact.id, now);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'admin.artifact_restored',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug: artifact.slug,
        deleted_at: artifact.deletedAt,
        purge_after: artifact.purgeAfter,
        client: actor.clientName,
      },
    });
    return {
      slug: artifact.slug,
      restored: true,
      owner_id: artifact.ownerId,
      deleted_at: artifact.deletedAt,
      purge_after: artifact.purgeAfter,
    };
  }

  async audit(
    actor: Actor,
    filter: AuditFilter,
  ): Promise<{ entries: (AuditEntry & { actor_email: string | null })[]; next_before_id: number | null }> {
    this.requireOperator(actor);
    const entries = await this.deps.repo.listAudit(filter);
    const emailCache = new Map<string, string | null>();
    const enriched: (AuditEntry & { actor_email: string | null })[] = [];
    for (const entry of entries) {
      let actorEmail: string | null = null;
      if (entry.actorId) {
        if (!emailCache.has(entry.actorId)) {
          const user = await this.deps.repo.findUserById(entry.actorId);
          emailCache.set(entry.actorId, user?.email ?? null);
        }
        actorEmail = emailCache.get(entry.actorId) ?? null;
      }
      enriched.push({ ...entry, actor_email: actorEmail });
    }
    const last = entries.at(-1);
    return { entries: enriched, next_before_id: last ? last.id : null };
  }

  /**
   * AD-3 tamper check for the operator console. The camelCase fields come from
   * `verifyAuditChain`; the snake_case aliases are the wire contract the web client reads,
   * so a broken chain always names the exact row instead of reporting "row unknown".
   */
  async verify(actor: Actor): Promise<ChainVerification & AuditChainVerificationAliases> {
    this.requireOperator(actor);
    const verification = await verifyAuditChain(this.deps.repo);
    return {
      ...verification,
      chain_head: verification.chainHead,
      first_bad_id: verification.firstBadId,
      expected_prev_hash: verification.expectedPrevHash,
      actual_prev_hash: verification.actualPrevHash,
    };
  }

  async exportAudit(actor: Actor, filter: AuditFilter): Promise<{ jsonl: string; chain_head: string; rows: number }> {
    this.requireOperator(actor);
    const exported = await exportAuditJsonl(this.deps.repo, filter);
    return { jsonl: exported.jsonl, chain_head: exported.chainHead, rows: exported.rows };
  }
}

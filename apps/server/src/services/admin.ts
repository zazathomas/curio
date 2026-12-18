/**
 * Operator tools (AD-1..AD-4): policy updates with reconciliation, offboarding,
 * artifact takedown/transfer, and audit search/verification/export.
 */

import { chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';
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
  /** Directory for SQLite backups written by `backupDatabase` (unset on Postgres). */
  backupDir?: string | null;
}

export interface DatabaseBackupView {
  path: string;
  bytes: number;
  duration_ms: number;
  created_at: number;
}

/** snake_case aliases of `ChainVerification` returned by `GET /api/v1/admin/audit/verify`. */
export interface AuditChainVerificationAliases {
  chain_head: string;
  first_bad_id: number | null;
  expected_prev_hash: string | null;
  actual_prev_hash: string | null;
}

/** Operator-facing account summary (`GET /api/v1/admin/users`); snake_case like the other admin wire shapes. */
export interface AdminUserSummary {
  id: string;
  email: string;
  display_name: string | null;
  is_operator: boolean;
  /** Verified aliases, lowercased, oldest first. */
  aliases: string[];
  created_at: number;
  last_seen_at: number | null;
}

export interface OffboardResult {
  userId: string;
  sessionsRevoked: number;
  tokensRevoked: number;
  invitesExpired: number;
  /** Group memberships dropped (AC-7): a group grant no longer resolves for this user. */
  groupsRemoved: number;
  /** Live streams closed because a dropped membership was the user's last grant. */
  groupStreamsRevoked: number;
  artifactsTransferred: number;
  artifactsDeleted: number;
  /** Artifacts left untouched because they are under legal hold (no `force_legal_hold`). */
  artifactsHeld: number;
  ownedArtifactSlugs: string[];
  heldArtifactSlugs: string[];
}

export interface LegalHoldOverride {
  /** Proceed against artifacts under legal hold; the override is written to the audit row. */
  forceLegalHold?: boolean;
}

export interface OffboardOptions extends LegalHoldOverride {
  /** New owner for the offboarded user's artifacts, by user id (UUID). */
  transferTo?: string;
  /** New owner by primary email or verified alias (the admin console's email picker). */
  transferToEmail?: string;
  /** Operator note recorded on the audit row (bounded by the request schema, never content). */
  reason?: string | null;
}

function legalHoldRefusal(artifact: { slug: string; title: string; legalHoldReason: string | null }): ServiceError {
  return new ServiceError(
    409,
    'legal_hold',
    `"${artifact.title}" is under legal hold (${artifact.legalHoldReason ?? 'no reason recorded'}), so it cannot be taken down. ` +
      'Release the hold first, or pass force_legal_hold: true to override (the override is audited).',
    { slug: artifact.slug, legal_hold_reason: artifact.legalHoldReason },
  );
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
    // The durable flag comes first: every sign-in path checks it, so a session minted in a
    // race (or a later OIDC assertion) can never resurrect a deactivated account.
    await this.deps.repo.setUserDeactivatedAt(userId, now);
    const sessions = await this.deps.repo.revokeAllSessions(userId, now);
    // AUTH-3: close the live SSE / collab / inbox streams those sessions were holding open.
    this.deps.broker.sessionRevoked(userId, null);
    const tokens = await this.deps.repo.revokeAllTokens(userId, now);
    // ...and the streams and MCP sessions those tokens held open (every replica).
    this.deps.broker.tokenRevoked(userId, null);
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

  /**
   * Operator user search across primary email, display name, and verified aliases.
   * Aliases for the whole page load in one query, so a result set never fans out per user.
   */
  async searchUsers(actor: Actor, input: { q?: string; limit?: number } = {}): Promise<AdminUserSummary[]> {
    this.requireOperator(actor);
    const users = await this.deps.repo.searchUsers(input.q ?? '', input.limit ?? 20);
    const aliasesByUser = new Map<string, string[]>();
    for (const alias of await this.deps.repo.listAliasesForUsers(users.map((user) => user.id))) {
      const emails = aliasesByUser.get(alias.userId);
      if (emails) emails.push(alias.email);
      else aliasesByUser.set(alias.userId, [alias.email]);
    }
    return users.map((user) => ({
      id: user.id,
      email: user.email,
      display_name: user.displayName,
      is_operator: user.isOperator,
      aliases: aliasesByUser.get(user.id) ?? [],
      created_at: user.createdAt,
      last_seen_at: user.lastSeenAt,
    }));
  }

  /**
   * Offboard a user (AD-4): revoke sessions/tokens, expire invites, drop every group
   * membership (AC-7, which also closes streams the groups were keeping open), then
   * transfer or delete artifacts. `userIdOrEmail` is a user id, primary email, or verified
   * alias, so the console can hand over what its email picker selected. Artifacts under legal
   * hold are transferred like any other but are never deleted unless `forceLegalHold` is
   * set, in which case the audit row records the override.
   */
  async offboard(actor: Actor, userIdOrEmail: string, options: OffboardOptions = {}): Promise<OffboardResult> {
    this.requireOperator(actor);
    const user =
      (await this.deps.repo.findUserById(userIdOrEmail)) ??
      (userIdOrEmail.includes('@') ? await this.deps.repo.findUserByAnyEmail(userIdOrEmail) : undefined);
    if (!user) throw notFound('User not found.');
    // Checked against the resolved account, so an operator cannot reach themselves through
    // their email or an alias either.
    if (actor.userId === user.id) {
      throw new ServiceError(
        400,
        'cannot_offboard_self',
        'Operators cannot offboard their own account. Have another operator offboard this account instead.',
      );
    }
    const { transferTo, transferToEmail } = options;
    const target = transferTo
      ? await this.deps.repo.findUserById(transferTo)
      : transferToEmail
        ? await this.deps.repo.findUserByAnyEmail(transferToEmail)
        : undefined;
    let newOwnerId: string | undefined;
    if (transferTo || transferToEmail) {
      if (!target) throw invalidRequest('Transfer target user not found.');
      if (target.id === user.id) {
        throw invalidRequest('Cannot transfer artifacts to the user being offboarded.');
      }
      newOwnerId = target.id;
    }

    const now = Date.now();
    const policy = await this.deps.policy.get();
    const graceDays = Math.max(1, policy.RETENTION_PURGE_GRACE_DAYS);
    const sessionsRevoked = await this.deps.repo.revokeAllSessions(user.id, now);
    this.deps.broker.sessionRevoked(user.id, null);
    const tokensRevoked = await this.deps.repo.revokeAllTokens(user.id, now);
    this.deps.broker.tokenRevoked(user.id, null);
    const invitesExpired = await this.deps.repo.expireGrantsForEmails([user.email], now);
    const memberships = this.deps.groups
      ? await this.deps.groups.removeAllMemberships(actor, user.id)
      : { groups: 0, revoked_streams: 0 };
    const artifacts = await this.deps.repo.listArtifactsForOwner(user.id);
    const reason = options.reason?.trim() ?? '';

    let artifactsTransferred = 0;
    let artifactsDeleted = 0;
    const heldArtifactSlugs: string[] = [];
    for (const artifact of artifacts) {
      if (newOwnerId) {
        await this.deps.repo.transferArtifact(artifact.id, newOwnerId, now);
        artifactsTransferred += 1;
      } else if (artifact.legalHold && !options.forceLegalHold) {
        // AGENTS.md §2.7: nothing under legal hold is deleted without an explicit, audited override.
        heldArtifactSlugs.push(artifact.slug);
        await recordAudit(this.deps.repo, {
          ts: now,
          actorType: 'human',
          actorId: actor.userId,
          action: 'admin.artifact_delete_refused',
          artifactId: artifact.id,
          targetEmail: user.email,
          ip: actor.ip,
          details: { reason: 'offboarding', legal_hold: true, legal_hold_reason: artifact.legalHoldReason },
        });
        continue;
      } else {
        await this.deps.repo.softDeleteArtifact(artifact.id, now, now + graceDays * 24 * 3600 * 1000);
        this.deps.broker.revokeArtifact(artifact.id);
        artifactsDeleted += 1;
      }
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: 'human',
        actorId: actor.userId,
        action: newOwnerId ? 'admin.artifact_transferred' : 'admin.artifact_deleted',
        artifactId: artifact.id,
        targetEmail: user.email,
        ip: actor.ip,
        details: {
          reason: 'offboarding',
          to: newOwnerId ?? null,
          ...(artifact.legalHold && !newOwnerId
            ? { legal_hold_override: true, legal_hold_reason: artifact.legalHoldReason }
            : {}),
        },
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
        groups_removed: memberships.groups,
        group_streams_revoked: memberships.revoked_streams,
        artifacts_transferred: artifactsTransferred,
        artifacts_deleted: artifactsDeleted,
        artifacts_held: heldArtifactSlugs.length,
        ...(reason ? { reason } : {}),
        ...(options.forceLegalHold ? { legal_hold_override: true } : {}),
      },
    });

    return {
      userId: user.id,
      sessionsRevoked,
      tokensRevoked,
      invitesExpired,
      groupsRemoved: memberships.groups,
      groupStreamsRevoked: memberships.revoked_streams,
      artifactsTransferred,
      artifactsDeleted,
      artifactsHeld: heldArtifactSlugs.length,
      ownedArtifactSlugs: artifacts.map((artifact) => artifact.slug),
      heldArtifactSlugs,
    };
  }

  /**
   * Operator takedown: soft delete with a recorded reason (AD-4), using the live purge grace.
   * Refuses artifacts under legal hold with `409 legal_hold` unless `forceLegalHold` is set.
   */
  async takedown(actor: Actor, slug: string, reason: string, override: LegalHoldOverride = {}): Promise<{ slug: string }> {
    this.requireOperator(actor);
    const artifact = await this.deps.repo.findArtifactBySlug(slug);
    if (!artifact) throw notFound();
    if (artifact.legalHold && !override.forceLegalHold) throw legalHoldRefusal(artifact);
    const now = Date.now();
    const policy = await this.deps.policy.get();
    const graceDays = Math.max(1, policy.RETENTION_PURGE_GRACE_DAYS);
    await this.deps.repo.softDeleteArtifact(artifact.id, now, now + graceDays * 24 * 3600 * 1000);
    this.deps.broker.revokeArtifact(artifact.id);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: 'human',
      actorId: actor.userId,
      action: 'admin.artifact_taken_down',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      details: {
        slug,
        reason: reason.slice(0, 500),
        purge_grace_days: graceDays,
        ...(artifact.legalHold ? { legal_hold_override: true, legal_hold_reason: artifact.legalHoldReason } : {}),
      },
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
  ): Promise<{ entries: (AuditEntry & { actor_email: string | null })[]; next_before_id: number | null; total: number }> {
    this.requireOperator(actor);
    const countFilter: AuditFilter = { ...filter, beforeId: undefined, limit: undefined, offset: undefined };
    const [entries, total] = await Promise.all([
      this.deps.repo.listAudit(filter),
      this.deps.repo.countAudit(countFilter),
    ]);
    const actorIds = [...new Set(entries.flatMap((entry) => (entry.actorId ? [entry.actorId] : [])))];
    const emailsById = new Map((await this.deps.repo.findUsersByIds(actorIds)).map((user) => [user.id, user.email]));
    const enriched = entries.map((entry) => ({
      ...entry,
      actor_email: (entry.actorId && emailsById.get(entry.actorId)) || null,
    }));
    const last = entries.at(-1);
    return { entries: enriched, next_before_id: last ? last.id : null, total };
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

  /**
   * Operator-triggered consistent online copy of the SQLite database into `backupDir`
   * (`curio-<ISO timestamp>.db`, server-generated so callers never choose a path). Audited.
   */
  async backupDatabase(actor: Actor): Promise<DatabaseBackupView> {
    this.requireOperator(actor);
    if (this.deps.repo.dialect !== 'sqlite') {
      throw new ServiceError(
        400,
        'unsupported_dialect',
        'Built-in backups cover SQLite only. Use pg_dump or your provider\'s point-in-time recovery for Postgres.',
      );
    }
    const dir = this.deps.backupDir?.trim();
    if (!dir) {
      throw new ServiceError(400, 'backup_dir_unset', 'Set BACKUP_DIR to enable database backups.');
    }
    const now = Date.now();
    const fileName = `curio-${new Date(now).toISOString().replace(/[:.]/g, '-')}.db`;
    const dest = path.join(dir, fileName);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const result = await this.deps.repo.backupDatabase(dest);
    await chmod(dest, 0o600).catch(() => undefined);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'admin.database_backup',
      ip: actor.ip,
      userAgent: actor.userAgent,
      details: { file: fileName, bytes: result.bytes, duration_ms: result.durationMs, client: actor.clientName },
    });
    this.deps.logger.info('database_backup_written', { file: fileName, bytes: result.bytes, duration_ms: result.durationMs });
    return { path: result.path, bytes: result.bytes, duration_ms: result.durationMs, created_at: now };
  }

  /** Operator view of the database's structural health plus a fresh `quick_check` on SQLite. */
  async databaseHealth(actor: Actor): Promise<{ dialect: string; ok: boolean; reason: string | null; detail: string | null }> {
    this.requireOperator(actor);
    const health = await this.deps.repo.integrityCheck();
    return { dialect: this.deps.repo.dialect, ok: health.ok, reason: health.reason ?? null, detail: health.detail ?? null };
  }

  async exportAudit(actor: Actor, filter: AuditFilter): Promise<{ jsonl: string; chain_head: string; rows: number }> {
    this.requireOperator(actor);
    const exported = await exportAuditJsonl(this.deps.repo, filter);
    return { jsonl: exported.jsonl, chain_head: exported.chainHead, rows: exported.rows };
  }
}

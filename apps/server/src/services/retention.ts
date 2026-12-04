/**
 * Retention automation & legal hold (CM-8, AD-4).
 *
 * Sweeps are deliberately boring and auditable: soft-delete past `RETENTION_DAYS`, purge
 * soft-deleted artifacts after `RETENTION_PURGE_GRACE_DAYS`, and *never* touch an artifact
 * with `legal_hold = true`. Every automated deletion writes an audit row and notifies the
 * owner before the change takes effect.
 */

import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { Artifact } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { Broker } from './broker.js';
import type { EmailService } from './email.js';
import { recordAudit } from './audit.js';
import { ServiceError } from './errors.js';
import type { CurioIdentityPlugin } from '../auth/plugins/types.js';
import type { PolicyService } from './policy.js';
import type { AssetStore } from './assetStore.js';

export interface RetentionDeps {
  repo: Repo;
  broker: Broker;
  email: EmailService;
  logger: Logger;
  baseUrl: string;
  retentionDays: number;
  purgeGraceDays: number;
  policy?: PolicyService;
  /** Zero-SMTP delivery for owner notices (AUTH-6). */
  identityPlugin?: CurioIdentityPlugin | null;
  /** Optional asset blob store for cleanup of unreferenced blobs on permanent purge. */
  assetStore?: AssetStore | undefined;
  /** Sweep interval; 0 disables the background timer (tests drive `run()` directly). */
  intervalMs?: number;
}

export interface RetentionItem {
  slug: string;
  title: string;
  owner_email: string | null;
  legal_hold: boolean;
}

export interface RetentionReport {
  dry_run: boolean;
  retention_days: number;
  purge_grace_days: number;
  soft_deleted: RetentionItem[];
  purged: RetentionItem[];
  /** Live artifacts inside the retention window that are protected by legal hold. */
  held: RetentionItem[];
  /** Soft-deleted artifacts waiting for their purge date (informational). */
  pending_purge: RetentionItem[];
}

const DAY_MS = 24 * 3600 * 1000;

export class RetentionService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private readonly deps: RetentionDeps) {}

  get enabled(): boolean {
    return this.deps.retentionDays > 0;
  }

  private async effectivePurgeGraceDays(): Promise<number> {
    if (this.deps.policy) {
      const live = await this.deps.policy.get();
      if (typeof live.RETENTION_PURGE_GRACE_DAYS === 'number' && live.RETENTION_PURGE_GRACE_DAYS >= 0) {
        return live.RETENTION_PURGE_GRACE_DAYS;
      }
    }
    return this.deps.purgeGraceDays;
  }

  /**
   * Soft-delete artifacts whose per-artifact TTL (`expires_at`) has elapsed,
   * honoring `legal_hold` and keeping the standard purge grace window.
   */
  async sweepExpiredArtifacts(now = Date.now()): Promise<number> {
    const graceDays = await this.effectivePurgeGraceDays();
    const expired = await this.deps.repo.listExpiredArtifacts(now);
    let count = 0;
    for (const artifact of expired) {
      if (artifact.legalHold) continue;
      const purgeAfter = now + graceDays * DAY_MS;
      const claimed = await this.deps.repo.softDeleteArtifact(artifact.id, now, purgeAfter);
      if (!claimed) continue;
      this.deps.broker.revokeArtifact(artifact.id, { type: 'artifact_deleted', updated_at: now });
      await this.audit('artifact.expired', artifact, {
        expires_at: artifact.expiresAt,
        purge_after: purgeAfter,
      });
      count += 1;
    }
    return count;
  }

  /** Run one sweep. `dryRun` reports what would happen without changing anything. */
  async run(options: { dryRun?: boolean; now?: number } = {}): Promise<RetentionReport> {
    const dryRun = options.dryRun === true;
    const now = options.now ?? Date.now();
    const graceDays = await this.effectivePurgeGraceDays();
    const report: RetentionReport = {
      dry_run: dryRun,
      retention_days: this.deps.retentionDays,
      purge_grace_days: graceDays,
      soft_deleted: [],
      purged: [],
      held: [],
      pending_purge: [],
    };
    if (!this.enabled) return report;

    const cutoff = now - this.deps.retentionDays * DAY_MS;
    const [expired, purgeable, heldRows, deletedRows] = await Promise.all([
      this.deps.repo.listRetentionCandidates(cutoff),
      this.deps.repo.listPurgeCandidates(now),
      this.deps.repo.listHeldArtifacts(200),
      this.deps.repo.listDeletedArtifacts(200),
    ]);
    const ownerIds = [
      ...expired.map((a) => a.ownerId),
      ...purgeable.map((a) => a.ownerId),
      ...heldRows.map((a) => a.ownerId),
      ...deletedRows.map((a) => a.ownerId),
    ];
    const ownerEmailById = new Map(
      (await this.deps.repo.findUsersByIds(ownerIds)).map((user) => [user.id, user.email]),
    );
    const toItem = (artifact: Artifact): RetentionItem => ({
      slug: artifact.slug,
      title: artifact.title,
      owner_email: ownerEmailById.get(artifact.ownerId) ?? null,
      legal_hold: artifact.legalHold,
    });

    for (const artifact of expired) {
      const item = toItem(artifact);
      if (artifact.legalHold) {
        report.held.push(item);
        continue;
      }
      if (dryRun) {
        report.soft_deleted.push(item);
        continue;
      }
      const purgeAfter = now + graceDays * DAY_MS;
      const claimed = await this.deps.repo.softDeleteArtifact(artifact.id, now, purgeAfter);
      if (!claimed) continue;
      await this.notifyOwner(artifact, 'soft_deleted', purgeAfter, ownerEmailById.get(artifact.ownerId));
      this.deps.broker.revokeArtifact(artifact.id, { type: 'artifact_deleted', updated_at: now });
      await this.audit('retention.soft_deleted', artifact, {
        retention_days: this.deps.retentionDays,
        purge_after: purgeAfter,
      });
      report.soft_deleted.push(item);
    }

    for (const artifact of purgeable) {
      const item = toItem(artifact);
      // Belt and braces: a hold placed between the two queries must still win.
      if (artifact.legalHold) {
        report.held.push(item);
        continue;
      }
      if (dryRun) {
        report.purged.push(item);
        continue;
      }
      const assetShas = this.deps.assetStore
        ? [...new Set((await this.deps.repo.listAssets(artifact.id)).map((a) => a.sha256))]
        : [];
      const claimed = await this.deps.repo.purgeArtifact(artifact.id);
      if (!claimed) continue;
      if (this.deps.assetStore && assetShas.length > 0) {
        for (const sha of assetShas) {
          if ((await this.deps.repo.countAssetsBySha(sha)) === 0) {
            await this.deps.assetStore.delete(sha).catch((err: unknown) => {
              this.deps.logger.warn('retention_asset_delete_failed', { sha, message: (err as Error).message });
            });
          }
        }
      }
      await this.notifyOwner(artifact, 'purged', undefined, ownerEmailById.get(artifact.ownerId));
      this.deps.broker.revokeArtifact(artifact.id, { type: 'artifact_deleted', updated_at: now });
      await this.audit('retention.purged', artifact, { retention_days: this.deps.retentionDays });
      report.purged.push(item);
    }

    for (const artifact of heldRows) {
      if (!report.held.some((entry) => entry.slug === artifact.slug)) report.held.push(toItem(artifact));
    }
    for (const artifact of deletedRows) {
      report.pending_purge.push(toItem(artifact));
    }
    return report;
  }

  /** Legal hold toggle (operator surface). Held artifacts are exempt from every sweep. */
  async setLegalHold(
    actor: Actor,
    slug: string,
    held: boolean,
    reason?: string | null,
  ): Promise<{ slug: string; legal_hold: boolean; reason: string | null }> {
    const artifact = await this.deps.repo.findArtifactBySlugAnyState(slug);
    if (!artifact) throw new ServiceError(404, 'not_found', 'Artifact not found.');
    const now = Date.now();
    const normalized = held ? (reason?.trim() || 'Legal hold placed by an operator') : null;
    await this.deps.repo.setArtifactLegalHold(artifact.id, held, normalized, now);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: held ? 'retention.legal_hold_placed' : 'retention.legal_hold_released',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug: artifact.slug, reason: normalized },
    });
    return { slug: artifact.slug, legal_hold: held, reason: normalized };
  }

  /** Start the background interval (no-op when retention is disabled). */
  start(): void {
    if (!this.enabled || this.timer) return;
    const interval = this.deps.intervalMs ?? 6 * 3600 * 1000;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      this.run()
        .catch((error: unknown) =>
          this.deps.logger.warn('retention_sweep_failed', { message: (error as Error).message }),
        )
        .finally(() => {
          this.running = false;
        });
    }, interval);
    // Never hold the process open for a sweep.
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async notifyOwner(
    artifact: Artifact,
    action: 'soft_deleted' | 'purged',
    purgeAfter?: number,
    knownEmail?: string,
  ): Promise<void> {
    const ownerEmail = knownEmail ?? (await this.deps.repo.findUserById(artifact.ownerId))?.email;
    if (!ownerEmail) return;
    const artifactUrl = `${this.deps.baseUrl}/a/${artifact.slug}`;
    if (this.deps.email.enabled) {
      try {
        await this.deps.email.send(
          this.deps.email.retentionNotice({
            to: ownerEmail,
            title: artifact.title,
            slug: artifact.slug,
            action,
            ...(purgeAfter ? { purgeAfter } : {}),
            artifactUrl,
          }),
        );
      } catch (error) {
        this.deps.logger.warn('retention_notice_failed', { message: (error as Error).message });
      }
      return;
    }
    if (this.deps.identityPlugin?.notify) {
      try {
        await this.deps.identityPlugin.notify({
          kind: 'sharing_changed',
          toEmail: ownerEmail,
          subject:
            action === 'soft_deleted'
              ? `Curio will purge "${artifact.title}"`
              : `Curio purged "${artifact.title}"`,
          summary:
            action === 'soft_deleted'
              ? 'The retention policy soft-deleted this artifact.'
              : 'The retention policy permanently deleted this artifact.',
          url: artifactUrl,
        });
      } catch (error) {
        this.deps.logger.warn('retention_notice_failed', { message: (error as Error).message });
      }
    }
  }

  private async audit(action: string, artifact: Artifact, details: Record<string, unknown>): Promise<void> {
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: 'system',
      actorId: null,
      action,
      artifactId: artifact.id,
      targetEmail: null,
      details: { ...details, slug: artifact.slug, title: artifact.title, legal_hold: artifact.legalHold },
    });
  }
}

/** Retention is never disabled by request input — only by config. */
export function retentionConfig(config: AppConfig): { retentionDays: number; purgeGraceDays: number } {
  return { retentionDays: config.retentionDays, purgeGraceDays: config.RETENTION_PURGE_GRACE_DAYS };
}

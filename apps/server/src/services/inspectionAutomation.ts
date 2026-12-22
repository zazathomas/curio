/**
 * Optional automatic post-publish visual inspection.
 *
 * Only active when the operator explicitly enables both `INSPECTION_AUTO_PUBLISH` and
 * `INSPECTION_STORE_SUMMARIES` (with inspection itself enabled). Scheduling is synchronous,
 * in-memory and bounded so publication paths never wait on the offline worker; the database
 * claim deduplicates exact `(artifact, version, content_sha256)` across replicas, and only
 * sanitized summaries are retained. Every failure is logged and swallowed: automated
 * inspection can never change checks, sharing, proposal outcomes or publication results.
 */

import { randomUUID } from 'node:crypto';
import {
  INSPECTABLE_MIME_TYPES,
  INSPECT_DEFAULT_VIEWPORTS,
  inspectRequestSchema,
  type InspectRequest,
} from '@curio/shared';
import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { Repo } from '../db/repo.js';
import type { Artifact, User } from '../db/types.js';
import { MAX_INSPECTION_CLAIM_TTL_MS } from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { PublishedVersionEvent } from './artifacts/types.js';
import { PolicyService } from './policy.js';
import { resolveAccess } from './sharing.js';
import { assertInspectionActorLive, type InspectionService } from './inspection.js';
import { reauthorizeInspectionSource, type ResolvedInspectionSource } from './inspectionSources.js';

const INSPECTABLE_SET = new Set<string>(INSPECTABLE_MIME_TYPES);

export interface InspectionAutomationDeps {
  repo: Repo;
  policy: PolicyService;
  config: AppConfig;
  logger: Logger;
  inspection: InspectionService;
  /** Bounded in-memory backlog (queued + running) for scheduled auto inspections. */
  maxBacklog?: number | undefined;
  /** Maximum concurrent automatic inspection requests on this instance. */
  maxConcurrent?: number | undefined;
  now?: (() => number) | undefined;
}

interface PendingAutoRun {
  key: string;
  event: PublishedVersionEvent;
}

export class InspectionAutomation {
  private readonly maxBacklog: number;
  private readonly maxConcurrent: number;
  private readonly now: () => number;
  private readonly pendingKeys = new Set<string>();
  private readonly queue: PendingAutoRun[] = [];
  private active = 0;

  constructor(private readonly deps: InspectionAutomationDeps) {
    this.maxBacklog = this.positive(deps.maxBacklog, 16);
    this.maxConcurrent = this.positive(deps.maxConcurrent, 2);
    this.now = deps.now ?? (() => Date.now());
  }

  private positive(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : fallback;
  }

  get enabled(): boolean {
    return (
      this.deps.config.INSPECTION_ENABLED === true &&
      this.deps.config.INSPECTION_AUTO_PUBLISH === true &&
      this.deps.config.INSPECTION_STORE_SUMMARIES === true
    );
  }

  /** Test/introspection helper: queued + active automatic inspections on this instance. */
  backlog(): number {
    return this.pendingKeys.size;
  }

  /**
   * Enqueue one committed publication for asynchronous automatic inspection. Synchronous and
   * best-effort: skips unsupported types, duplicate exact versions and a full backlog without
   * ever throwing into the publishing caller.
   */
  schedule(event: PublishedVersionEvent): void {
    try {
      if (!this.enabled) return;
      if (event.type && !INSPECTABLE_SET.has(event.type)) return;
      if (!Number.isInteger(event.version) || event.version < 1) return;
      if (!/^[0-9a-f]{64}$/.test(event.contentSha256)) return;
      if (!event.artifactId && !event.slug) return;
      const key = `${event.artifactId ?? `slug:${event.slug}`}:${event.version}:${event.contentSha256}`;
      if (this.pendingKeys.has(key)) return;
      if (this.pendingKeys.size >= this.maxBacklog) {
        this.deps.logger.warn('inspection.auto_backlog_full', {
          slug: event.slug,
          version: event.version,
          limit: this.maxBacklog,
        });
        return;
      }
      this.pendingKeys.add(key);
      this.queue.push({ key, event });
      this.drain();
    } catch (error) {
      this.deps.logger.warn('inspection.auto_schedule_failed', {
        slug: event.slug,
        version: event.version,
        message: (error as Error).message,
      });
    }
  }

  private drain(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift() as PendingAutoRun;
      this.active += 1;
      void this.runScheduled(next.event)
        .catch((error: unknown) => {
          this.deps.logger.warn('inspection.auto_failed', {
            slug: next.event.slug,
            version: next.event.version,
            message: (error as Error).message,
          });
        })
        .finally(() => {
          this.active -= 1;
          this.pendingKeys.delete(next.key);
          this.drain();
        });
    }
  }

  private internalActor(
    user: User,
    base: Partial<Actor> = {},
  ): Actor {
    const scopes = [...new Set([...(base.scopes ?? []), 'curio:read', 'curio:inspect'])] as Actor['scopes'];
    return {
      kind: base.kind ?? 'agent',
      userId: user.id,
      email: user.email,
      user,
      scopes,
      artifactScope: base.artifactScope ?? null,
      tokenId: base.tokenId ?? null,
      tokenName: base.tokenName ?? null,
      sessionId: base.sessionId ?? null,
      clientSessionId: base.clientSessionId ?? null,
      clientName: 'inspection-auto',
      via: 'agent',
      authSource: 'token',
      groups: base.groups ?? [],
      ip: null,
      userAgent: null,
    };
  }

  private async actorFor(event: PublishedVersionEvent, artifact: Artifact): Promise<Actor | null> {
    if (event.actor && event.actor.userId) {
      // Keep the publisher's principal/credential provenance for reauthorization, but the
      // operator-enabled automatic run itself carries the internal inspection scope.
      const user = event.actor.user ?? (await this.deps.repo.findUserById(event.actor.userId));
      if (!user) return null;
      const base: Partial<Actor> = {
        ...event.actor,
        kind: 'agent',
        via: 'agent',
        clientName: 'inspection-auto',
      };
      return this.internalActor(user, base);
    }
    const actorUserId = event.actorUserId ?? event.ownerId;
    if (actorUserId) {
      const user = await this.deps.repo.findUserById(actorUserId);
      if (user) return this.internalActor(user);
    }
    const owner = await this.deps.repo.findUserById(artifact.ownerId);
    return owner ? this.internalActor(owner) : null;
  }

  private async runScheduled(event: PublishedVersionEvent): Promise<void> {
    if (!this.enabled) return;
    const artifact = event.artifactId === undefined
      ? await this.deps.repo.findArtifactBySlug(event.slug)
      : await this.deps.repo.findArtifactById(event.artifactId);
    if (!artifact || artifact.slug !== event.slug) return;
    if (!INSPECTABLE_SET.has(artifact.type)) return;
    if (event.type && !INSPECTABLE_SET.has(event.type)) return;

    const actor = await this.actorFor(event, artifact);
    if (!actor) return;

    // Permission check happens through the same resolver the manual path uses.
    try {
      const policy = await this.deps.policy.get();
      await resolveAccess(this.deps.repo, actor, artifact.slug, { policy });
    } catch {
      return;
    }

    const now = this.now();
    const claim = await this.deps.repo.acquireInspectionClaim({
      artifactId: artifact.id,
      version: event.version,
      contentSha256: event.contentSha256,
      trigger: 'publish',
      now,
      expiresAt: now + MAX_INSPECTION_CLAIM_TTL_MS,
      claimId: randomUUID(),
    });
    if (claim.outcome !== 'claimed') return;
    const claimId = claim.claim.claimId;
    let claimReleased = false;
    try {
      let request: InspectRequest;
      try {
        request = inspectRequestSchema.parse({
          source: { kind: 'artifact', artifact: artifact.slug, version: event.version },
          viewports: [...INSPECT_DEFAULT_VIEWPORTS],
        });
      } catch {
        return;
      }
      // Resolve under the same admission and deadline as manual calls, checking the publication
      // pin before rendering and reauthorizing again immediately before summary storage.
      let pinned: ResolvedInspectionSource | undefined;
      const combined = await this.deps.inspection.inspect(actor, request, {
        trigger: 'publish',
        onPinned: (source) => { pinned = source; },
        publication: { artifactId: artifact.id, version: event.version, contentSha256: event.contentSha256 },
      });
      // Claim ownership fence and all viewport summaries commit in one transaction: a stale
      // holder cannot write after a takeover and a failure leaves no partial set behind.
      const persisted = await this.deps.repo.transaction(async (tx) => {
        const owned = await tx.releaseInspectionClaim(
          artifact.id,
          event.version,
          event.contentSha256,
          claimId,
        );
        if (!owned || !pinned || claim.claim.expiresAt <= this.now()) return false;
        const source = pinned;
        const authorize = async () => {
          await reauthorizeInspectionSource(actor, source, {
            repo: tx, policy: new PolicyService(tx, this.deps.config),
          });
          await assertInspectionActorLive(actor, tx, this.now());
        };
        await authorize();
        for (const result of combined.results) {
          const summary = result.summary;
          if (
            summary.source_kind !== 'artifact' ||
            summary.artifact !== artifact.slug ||
            summary.version !== event.version ||
            summary.content_sha256 !== event.contentSha256
          ) {
            continue;
          }
          // Automated runs are non-interactive and never comparisons; keep the stricter guard
          // even though the repository validates these too.
          if (summary.step_count !== 0 || summary.compare_version !== undefined) continue;
          await tx.upsertInspectionSummary({
            artifactId: artifact.id,
            version: event.version,
            contentSha256: event.contentSha256,
            trigger: 'publish',
            summary,
            recordedAt: this.now(),
          });
        }
        // Postgres upserts can wait on row locks. Roll back both viewports if authority
        // changed during that wait (SQLite holds BEGIN IMMEDIATE throughout).
        if (tx.dialect === 'postgres') await authorize();
        // Returning false would commit the rows already written above.
        if (claim.claim.expiresAt <= this.now()) throw new Error('Inspection claim expired before commit');
        return true;
      });
      claimReleased = true;
      if (!persisted) return;
    } finally {
      if (!claimReleased) {
        await this.deps.repo
          .releaseInspectionClaim(artifact.id, event.version, event.contentSha256, claimId)
          .catch(() => undefined);
      }
    }
  }
}

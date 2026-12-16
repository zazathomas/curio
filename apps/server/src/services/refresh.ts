/**
 * Living / auto-refreshing dashboards (M28).
 *
 * A refresh schedule names one allowlisted connector tool, a target inside the artifact
 * (a bundle file such as `data.json`, or a `shared` storage key), and an interval. Refreshes
 * run server-side through `ConnectorService`, so the same declaration, capability, and
 * read-only checks apply as at view time (RT-7). Scheduled runs execute under the identity of
 * the person who configured the schedule, and audit metadata only — never response payloads.
 */

import { isBundleCapable, hasRole } from '@curio/shared';
import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { ArtifactRefreshSchedule } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { Broker } from './broker.js';
import type { ArtifactService } from './artifacts.js';
import type { ConnectorService } from './connectors.js';
import type { PolicyService } from './policy.js';
import type { StorageService } from './storage.js';
import { ServiceError, accessDenied, invalidRequest, notFound } from './errors.js';
import { assertCan, resolveAccess } from './sharing.js';
import { recordAudit } from './audit.js';
import { splitToolRef } from './connectors.js';
import { storageKeySchema } from '@curio/shared';

export interface RefreshServiceDeps {
  repo: Repo;
  policy: PolicyService;
  config: AppConfig;
  logger: Logger;
  artifacts: ArtifactService;
  connectors: ConnectorService;
  storage: StorageService;
  broker: Broker;
  baseUrl: string;
  /** Test seam: per-artifact interactive refresh floor; production uses REFRESH_RATE_LIMIT_MS. */
  rateLimitMs?: number | undefined;
}

export interface RefreshView {
  connector_tool: string;
  args: Record<string, unknown>;
  target_kind: 'bundle_file' | 'storage_key';
  target_key: string;
  interval_seconds: number;
  enabled: boolean;
  last_run_at: number | null;
  last_success_at: number | null;
  last_status: string | null;
  last_error: string | null;
  consecutive_failures: number;
  next_run_at: number | null;
  updated_at: number;
  /** Floor enforced by REFRESH_MIN_INTERVAL_SECONDS. */
  min_interval_seconds: number;
}

export type RefreshScheduleView = RefreshView;

export interface RefreshInput {
  connector_tool: string;
  args?: Record<string, unknown> | undefined;
  target_kind: 'bundle_file' | 'storage_key';
  target_key: string;
  interval_seconds: number;
  enabled: boolean;
}

/** One interactive run per artifact per 15 s (HL-4 style limiter, scoped to refreshes). */
export const REFRESH_RATE_LIMIT_MS = 15_000;
/** Scheduler tick: due schedules are checked at this cadence. */
export const REFRESH_TICK_MS = 5_000;
/** Consecutive refresh failures before the circuit breaker pauses the schedule. */
export const CIRCUIT_BREAKER_THRESHOLD = 10;

/**
 * Exponential backoff with +/-20% jitter (capped at 1 hour base) for failed refreshes.
 * Formula: min(intervalSeconds * 2^min(failures, 5), 3600) * (0.8 + rand * 0.4) in ms.
 */
export function computeBackoffDelayMs(
  intervalSeconds: number,
  consecutiveFailures: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.min(Math.max(0, consecutiveFailures), 5);
  const baseSeconds = Math.min(Math.max(0, intervalSeconds) * 2 ** exponent, 3600);
  const jitter = 0.8 + random() * 0.4;
  return Math.round(baseSeconds * 1000 * jitter);
}

export class RefreshService {
  private readonly lastInteractiveRun = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(private readonly deps: RefreshServiceDeps) {}

  private view(schedule: ArtifactRefreshSchedule): RefreshView {
    return {
      connector_tool: schedule.connectorTool,
      args: schedule.args,
      target_kind: schedule.targetKind,
      target_key: schedule.targetKey,
      interval_seconds: schedule.intervalSeconds,
      enabled: schedule.enabled,
      last_run_at: schedule.lastRunAt,
      last_success_at: schedule.lastSuccessAt,
      last_status: schedule.lastStatus,
      last_error: schedule.lastError,
      consecutive_failures: schedule.consecutiveFailures,
      next_run_at: schedule.nextRunAt,
      updated_at: schedule.updatedAt,
      min_interval_seconds: this.deps.config.REFRESH_MIN_INTERVAL_SECONDS,
    };
  }

  /** Read the schedule (viewers may see it; only owners may change it). */
  async getSchedule(actor: Actor, slug: string): Promise<{ schedule: RefreshView | null; can_configure: boolean }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    const schedule = await this.deps.repo.findRefreshSchedule(access.artifact.id);
    return {
      schedule: schedule ? this.view(schedule) : null,
      can_configure: hasRole(access.role, 'owner'),
    };
  }

  /** Owner-only configuration, validated against policy, connectors, and targets. */
  async configure(actor: Actor, slug: string, input: RefreshInput): Promise<{ schedule: RefreshView }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (!hasRole(access.role, 'owner')) throw accessDenied();
    if (!policy.CAP_CONNECTORS) {
      throw new ServiceError(
        403,
        'capability_blocked',
        'CAP_CONNECTORS is disabled by operator policy, so living dashboards cannot refresh.',
      );
    }
    const artifact = access.artifact;

    if (!artifact.capabilities.includes('connectors')) {
      throw invalidRequest(
        `"${artifact.title}" does not declare the "connectors" capability, so a refresh schedule cannot invoke connector tools.`,
      );
    }

    // The connector tool must exist, be allowlisted, and be verified read-only.
    const parts = splitToolRef(input.connector_tool);
    if (!parts) {
      throw invalidRequest(
        `"${input.connector_tool}" is not a valid connector tool reference. Use "<connector>/<tool>", e.g. "github/search_issues".`,
      );
    }
    const readOnly = await this.deps.connectors.isReadOnlyTool(input.connector_tool);
    if (!readOnly.readOnly) {
      throw new ServiceError(422, 'connector_tool_not_read_only', readOnly.reason ?? 'Tool is not read-only.', {
        tool: input.connector_tool,
      });
    }
    if (!artifact.connectorTools.includes(input.connector_tool)) {
      throw invalidRequest(
        `"${artifact.title}" does not declare "${input.connector_tool}" in connector_tools. Declared tools: ${artifact.connectorTools.join(', ') || '(none)'}.`,
      );
    }

    // Intervals: 0 is on-demand only; otherwise honour the configured floor.
    if (input.interval_seconds !== 0 && input.interval_seconds < this.deps.config.REFRESH_MIN_INTERVAL_SECONDS) {
      throw invalidRequest(
        `interval_seconds is ${input.interval_seconds}, below REFRESH_MIN_INTERVAL_SECONDS (${this.deps.config.REFRESH_MIN_INTERVAL_SECONDS}). Use 0 for on-demand only.`,
      );
    }

    // Targets: bundle paths and storage keys are validated by their own rules.
    if (input.target_kind === 'bundle_file') {
      if (!isBundleCapable(artifact.type)) {
        throw invalidRequest(
          `"${artifact.title}" is a single-file ${artifact.type} artifact, so a bundle_file refresh target is not available. Use target_kind "storage_key" instead.`,
        );
      }
      const { validateBundlePath } = await import('@curio/shared');
      const check = validateBundlePath(input.target_key);
      if (!check.ok) throw invalidRequest(check.message, { path: input.target_key });
    } else {
      const keyCheck = storageKeySchema.safeParse(input.target_key);
      if (!keyCheck.success) {
        throw invalidRequest(
          `"${input.target_key}" is not a valid storage key: ${keyCheck.error.issues[0]?.message ?? 'invalid key'}.`,
        );
      }
      if (!artifact.capabilities.includes('storage')) {
        throw invalidRequest(
          `"${artifact.title}" does not declare the "storage" capability, so it cannot refresh a storage key.`,
        );
      }
      if (artifact.storageMode === 'personal') {
        throw new ServiceError(
          422,
          'storage_mode_incompatible',
          `"${artifact.title}" uses personal storage (storage_mode: "personal"), which is private per viewer and cannot be refreshed by a shared schedule. Republish with storage_mode: "shared" or target a bundle_file instead.`,
          { storage_mode: artifact.storageMode, target_kind: input.target_kind },
        );
      }
    }

    const now = Date.now();
    const existing = await this.deps.repo.findRefreshSchedule(artifact.id);
    const nextRunAt = input.interval_seconds > 0 ? now + input.interval_seconds * 1000 : null;
    const schedule: ArtifactRefreshSchedule = {
      artifactId: artifact.id,
      connectorTool: input.connector_tool,
      args: input.args ?? {},
      targetKind: input.target_kind,
      targetKey: input.target_key,
      intervalSeconds: input.interval_seconds,
      enabled: input.enabled,
      lastRunAt: existing?.lastRunAt ?? null,
      lastSuccessAt: existing?.lastSuccessAt ?? null,
      lastStatus: existing?.lastStatus ?? null,
      lastError: existing?.lastError ?? null,
      nextRunAt,
      consecutiveFailures: 0,
      createdBy: actor.userId,
      updatedAt: now,
    };
    await this.deps.repo.upsertRefreshSchedule(schedule);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.refresh_configured',
      artifactId: artifact.id,
      ip: actor.ip,
      sessionId: actor.sessionId,
      details: {
        slug,
        connector: parts.connector,
        tool: parts.tool,
        target_kind: input.target_kind,
        target_key: input.target_key,
        interval_seconds: input.interval_seconds,
        enabled: input.enabled,
      },
    });
    return { schedule: this.view(schedule) };
  }

  async remove(actor: Actor, slug: string): Promise<{ deleted: boolean }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (!hasRole(access.role, 'owner')) throw accessDenied();
    const deleted = await this.deps.repo.deleteRefreshSchedule(access.artifact.id);
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.refresh_cleared',
      artifactId: access.artifact.id,
      ip: actor.ip,
      details: { slug, deleted },
    });
    return { deleted };
  }

  /** On-demand refresh (editor+), rate-limited per artifact. */
  async runNow(actor: Actor, slug: string): Promise<{ status: string; target_key: string; version?: number | null }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    const artifact = access.artifact;
    const schedule = await this.deps.repo.findRefreshSchedule(artifact.id);
    if (!schedule) throw notFound('This artifact has no refresh schedule. Configure one in the Inspect drawer first.');
    if (!schedule.enabled && schedule.lastStatus !== 'paused_error') {
      throw invalidRequest('The refresh schedule for this artifact is disabled. Enable it before running a refresh.');
    }

    const now = Date.now();
    const rateLimitMs = this.deps.rateLimitMs ?? REFRESH_RATE_LIMIT_MS;
    this.pruneInteractiveRuns(now, rateLimitMs);
    const last = this.lastInteractiveRun.get(artifact.id) ?? 0;
    if (now - last < rateLimitMs) {
      const retryAfter = Math.ceil((rateLimitMs - (now - last)) / 1000);
      throw new ServiceError(
        429,
        'rate_limited',
        `A refresh already ran in the last ${Math.round(rateLimitMs / 1000)} seconds; retry in ${retryAfter}s.`,
        { retry_after: retryAfter },
      );
    }
    this.lastInteractiveRun.set(artifact.id, now);
    return this.execute(actor, artifact.id, schedule, 'manual');
  }

  private pruneInteractiveRuns(now: number, rateLimitMs: number): void {
    for (const [artifactId, ts] of this.lastInteractiveRun) {
      if (now - ts >= rateLimitMs) {
        this.lastInteractiveRun.delete(artifactId);
      }
    }
  }

  private nextSuccessRunAt(intervalSeconds: number, finished: number): number | null {
    if (intervalSeconds <= 0) return null;
    const intervalMs = intervalSeconds * 1000;
    return finished + intervalMs + Math.round(intervalMs * 0.1 * Math.random());
  }

  private async recordRefreshFailure(
    actor: Actor,
    artifactId: string,
    slug: string,
    schedule: ArtifactRefreshSchedule,
    trigger: 'manual' | 'schedule',
    started: number,
    finished: number,
    error: unknown,
  ): Promise<void> {
    const parts = splitToolRef(schedule.connectorTool);
    const message = error instanceof ServiceError ? error.message : (error as Error).message;
    const nextFailures = schedule.consecutiveFailures + 1;
    const isPermanent = error instanceof ServiceError && (error.status === 403 || error.status === 422);
    const shouldPause =
      isPermanent || nextFailures >= CIRCUIT_BREAKER_THRESHOLD || schedule.lastStatus === 'paused_error';
    const status = shouldPause ? 'paused_error' : 'error';
    const nextRunAt =
      shouldPause || schedule.intervalSeconds <= 0
        ? null
        : finished + computeBackoffDelayMs(schedule.intervalSeconds, nextFailures);
    const truncatedError = message.slice(0, 500);
    await this.deps.repo.recordRefreshRun(artifactId, {
      lastRunAt: finished,
      status,
      error: truncatedError,
      updatedAt: finished,
      consecutiveFailures: nextFailures,
      nextRunAt,
      ...(shouldPause ? { enabled: false } : {}),
    });
    this.deps.broker.publish(artifactId, {
      type: 'refresh_status',
      status,
      last_run_at: finished,
      error: truncatedError,
    });
    await recordAudit(this.deps.repo, {
      ts: finished,
      actorType: actor.via === 'agent' ? 'agent' : 'system',
      actorId: actor.userId,
      action: 'artifact.refresh_failed',
      artifactId,
      details: {
        slug,
        trigger,
        connector: parts?.connector ?? null,
        tool: parts?.tool ?? null,
        error: error instanceof ServiceError ? error.code : 'refresh_failed',
        status,
        consecutive_failures: nextFailures,
        duration_ms: Math.max(0, finished - started),
      },
    });
  }

  /**
   * Execute one refresh: call the connector tool, write the payload into the target, and
   * record metadata-only status on the schedule plus an `artifact.refreshed` audit row.
   */
  private async execute(
    actor: Actor,
    artifactId: string,
    schedule: ArtifactRefreshSchedule,
    trigger: 'manual' | 'schedule',
    clockNow?: number,
  ): Promise<{ status: string; target_key: string; version?: number | null }> {
    const started = Date.now();
    const artifact = await this.deps.repo.findArtifactById(artifactId);
    if (!artifact) throw notFound('Artifact no longer exists.');
    const slug = artifact.slug;
    const parts = splitToolRef(schedule.connectorTool);
    try {
      const result = await this.deps.connectors.callTool(actor, slug, schedule.connectorTool, schedule.args);
      const payload = JSON.stringify(result.result ?? null, null, 2);
      let version: number | null = null;
      if (schedule.targetKind === 'bundle_file') {
        const current = await this.deps.repo.findVersion(artifact.id, artifact.currentVersion);
        if (!current) throw notFound('The current version is missing.');
        const files = { ...(current.files ?? {}) };
        files[schedule.targetKey] = payload;
        const written = await this.deps.artifacts.update(
          actor,
          slug,
          {
            files,
            parent_version: artifact.currentVersion,
            change_note: `Data refresh (${schedule.connectorTool})`,
          },
          { skipCapabilityGate: true, skipProposalLock: true, pruneOldestDataRefresh: true },
        );
        version = written.version;
      } else {
        await this.deps.storage.set(actor, slug, schedule.targetKey, JSON.parse(payload) as unknown);
      }
      const finished = clockNow !== undefined ? Math.max(Date.now(), clockNow) : Date.now();
      const nextRunAt = this.nextSuccessRunAt(schedule.intervalSeconds, finished);
      const reenable = schedule.lastStatus === 'paused_error';
      await this.deps.repo.recordRefreshRun(artifact.id, {
        lastRunAt: finished,
        status: 'ok',
        error: null,
        updatedAt: finished,
        consecutiveFailures: 0,
        nextRunAt,
        ...(reenable ? { enabled: true } : {}),
      });
      if (schedule.targetKind === 'storage_key') {
        this.deps.broker.publish(artifact.id, {
          type: 'storage_updated',
          namespace: 'shared',
          key: schedule.targetKey,
          updated_at: finished,
        });
      }
      this.deps.broker.publish(artifact.id, {
        type: 'refresh_status',
        status: 'ok',
        last_run_at: finished,
        error: null,
      });
      // Viewers holding a storage-backed dashboard refresh from the SSE signal.
      this.deps.broker.publish(artifact.id, {
        type: 'resource_updated',
        reason: 'version',
      });
      await recordAudit(this.deps.repo, {
        ts: finished,
        actorType: actor.via === 'agent' ? 'agent' : 'system',
        actorId: actor.userId,
        action: 'artifact.refreshed',
        artifactId: artifact.id,
        details: {
          slug,
          trigger,
          connector: parts?.connector ?? null,
          tool: parts?.tool ?? null,
          target_kind: schedule.targetKind,
          target_key: schedule.targetKey,
          bytes: payload.length,
          status: 'ok',
          duration_ms: Math.max(0, finished - started),
        },
      });
      return { status: 'ok', target_key: schedule.targetKey, version };
    } catch (error) {
      const finished = clockNow !== undefined ? Math.max(Date.now(), clockNow) : Date.now();
      await this.recordRefreshFailure(actor, artifact.id, slug, schedule, trigger, started, finished, error);
      throw error;
    }
  }

  /* ------------------------------ scheduler ------------------------------ */

  /** Start the background sweep (no-op when REFRESH_SCHEDULER_ENABLED=false). */
  start(): void {
    if (!this.deps.config.REFRESH_SCHEDULER_ENABLED || this.timer) return;
    this.timer = setInterval(() => void this.tick(), REFRESH_TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Run due schedules atomically claimed for this replica (executes under the creator's identity). */
  async tick(now = Date.now()): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let ran = 0;
    try {
      const schedules = await this.deps.repo.claimDueRefreshSchedules(now, 20);
      for (const schedule of schedules) {
        const creator = schedule.createdBy ? await this.deps.repo.findUserById(schedule.createdBy) : undefined;
        if (!creator) {
          // Offboarded creator: pause the schedule and stop trying.
          const errMsg = 'Schedule creator no longer exists; reconfigure the schedule.';
          const lastRunAt = schedule.lastRunAt ?? now;
          await this.deps.repo.recordRefreshRun(schedule.artifactId, {
            lastRunAt,
            status: 'paused_error',
            error: errMsg,
            updatedAt: now,
            consecutiveFailures: schedule.consecutiveFailures + 1,
            enabled: false,
            nextRunAt: null,
          });
          this.deps.broker.publish(schedule.artifactId, {
            type: 'refresh_status',
            status: 'paused_error',
            last_run_at: lastRunAt,
            error: errMsg,
          });
          continue;
        }
        const actor: Actor = {
          kind: 'agent',
          via: 'agent',
          userId: creator.id,
          email: creator.email,
          user: creator,
          scopes: [],
          artifactScope: null,
          tokenId: null,
          tokenName: null,
          sessionId: null,
          clientSessionId: null,
          clientName: 'refresh-scheduler',
          authSource: 'token',
          groups: [],
          ip: null,
          userAgent: null,
        };
        try {
          await this.execute(actor, schedule.artifactId, schedule, 'schedule', now);
          ran += 1;
        } catch (error) {
          // Errors are already recorded on the schedule; never crash the tick.
          this.deps.logger.warn('refresh_schedule_failed', {
            artifact_id: schedule.artifactId,
            message: (error as Error).message,
          });
        }
      }
    } finally {
      this.ticking = false;
    }
    return ran;
  }
}

/**
 * Version-specific browser checks: desktop + mobile findings recorded from a reviewer's
 * browser for one exact version of an HTML or React artifact.
 *
 * Contract (REST `GET|POST /api/v1/artifacts/:slug/checks`, MCP `curio_get
 * include_checks=true`):
 * - Records are version-keyed, bounded (latest `MAX_CHECK_RUNS_PER_VERSION` runs per
 *   version), stamped with the server clock, and hold only enums and bounded integers —
 *   never a message, URL, selector, stack, or any other artifact-derived string (AC-8).
 * - Only a signed-in browser session with `edit` rights may submit. Authenticated readers
 *   see them; anonymous public-link visitors never do. Agents can read (curio:read) but
 *   never submit.
 * - `ARTIFACT_CHECKS_ENABLED=false` removes the surface: nothing is recorded or exposed.
 * - Findings never gate sharing or approval. They feed one content-free, deduplicated
 *   measurement (see `recordEffectiveShare`).
 */

import {
  SANDBOXED_MIME_TYPES,
  type BrowserCheckOutcome,
  type BrowserCheckQuery,
  type BrowserCheckSubmitInput,
} from '@curio/shared';
import type { Actor } from '../context.js';
import type { AppConfig } from '../config.js';
import type { Artifact, ArtifactCheckRun, BrowserCheckStatus } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import { uuid } from './crypto.js';
import { accessDenied, unprocessable } from './errors.js';
import type { PolicyService } from './policy.js';
import { assertCan, loadVersion, resolveAccess } from './sharing.js';

/** Latest runs kept per (artifact, version); older re-runs are pruned on insert. */
export const MAX_CHECK_RUNS_PER_VERSION = 10;

/**
 * Prometheus counters (no artifact labels). Denominator: `checks_failed_versions` counts
 * distinct failed (artifact, version) pairs resolved by whichever came first — a newer
 * passing version (`checks_corrected_before_share`) or an effective share while the failure
 * still stood (`checks_uncorrected_at_share`); the two always sum to the denominator.
 * `checks_corrected_after_share` is the subset of `uncorrected_at_share` failures that later
 * received a newer passing version, so it never exceeds `checks_uncorrected_at_share`.
 */
export const CHECK_METRICS = {
  failedVersions: 'checks_failed_versions',
  correctedBeforeShare: 'checks_corrected_before_share',
  uncorrectedAtShare: 'checks_uncorrected_at_share',
  correctedAfterShare: 'checks_corrected_after_share',
} as const;

/** `# HELP` text published on `/metrics` for each counter above (one sentence per counter). */
export const CHECK_METRIC_HELP: Record<(typeof CHECK_METRICS)[keyof typeof CHECK_METRICS], string> = {
  [CHECK_METRICS.failedVersions]:
    'Distinct artifact versions whose latest browser check failed and that were since resolved, by a newer passing version or by an effective share.',
  [CHECK_METRICS.correctedBeforeShare]:
    'Failed versions resolved by a newer passing version before any effective share.',
  [CHECK_METRICS.uncorrectedAtShare]:
    'Failed versions that were still failing at the moment the artifact was first effectively shared.',
  [CHECK_METRICS.correctedAfterShare]:
    'Subset of checks_uncorrected_at_share failures that later received a newer passing version.',
};

export interface BrowserCheckErrorView {
  category: string;
  line: number | null;
  column: number | null;
}

export interface BrowserCheckViewportView {
  outcome: BrowserCheckOutcome;
  error: BrowserCheckErrorView | null;
}

export interface BrowserCheckRunView {
  id: string;
  version: number;
  status: BrowserCheckStatus;
  recorded_at: number;
  recorded_by: string;
  desktop: BrowserCheckViewportView;
  mobile: BrowserCheckViewportView;
}

/** Effective availability plus the exact-version findings. */
export interface BrowserChecksView {
  slug: string;
  /** `ARTIFACT_CHECKS_ENABLED` on this deployment. */
  enabled: boolean;
  /** The version's MIME type can be checked in a browser (text/html, application/vnd.curio.react). */
  applicable: boolean;
  version: number;
  /** Status of the latest run for this version, or null when it has never been checked. */
  status: BrowserCheckStatus | null;
  runs: BrowserCheckRunView[];
}

export interface BrowserCheckServiceDeps {
  repo: Repo;
  policy: PolicyService;
  config: Pick<AppConfig, 'ARTIFACT_CHECKS_ENABLED'>;
  /** In-process counters; incremented only when the database reports a new resolution. */
  metrics: MetricsRegistry;
  logger: Logger;
}

/** The slice of the metrics registry a measurement service needs. */
export interface MetricsRegistry {
  increment(name: string, by?: number): void;
  /** Publish `# HELP` text for a counter on `/metrics`. */
  describe(name: string, help: string): void;
}

/** Shape shared by the parsed input and the stored row; the category is widened to `string` for storage. */
export interface ViewportResultLike {
  outcome: BrowserCheckOutcome;
  error?: { category: string; line?: number | null | undefined; column?: number | null | undefined } | null | undefined;
}

/** Sanitized viewport finding: an outcome plus, at most, a category and two positions (AC-8). */
export function viewportView(result: ViewportResultLike): BrowserCheckViewportView {
  const { outcome, error } = result;
  return {
    outcome,
    error: error ? { category: error.category, line: error.line ?? null, column: error.column ?? null } : null,
  };
}

/** `error` if any viewport errored, `pass` when both passed, otherwise `inconclusive`. */
export function statusOf(desktop: ViewportResultLike, mobile: ViewportResultLike): BrowserCheckStatus {
  if (desktop.outcome === 'error' || mobile.outcome === 'error') return 'error';
  if (desktop.outcome === 'pass' && mobile.outcome === 'pass') return 'pass';
  return 'inconclusive';
}

/** True for the MIME types that can start in a sandboxed browser (HTML and React). */
export function isCheckableType(type: string): boolean {
  return (SANDBOXED_MIME_TYPES as readonly string[]).includes(type);
}

/** Latest run per key (re-runs replace earlier findings for that exact key). */
export function latestRunByKey<K extends string | number, T>(
  runs: readonly T[],
  keyOf: (run: T) => K,
  atOf: (run: T) => number,
): Map<K, T> {
  const latest = new Map<K, T>();
  for (const run of runs) {
    const key = keyOf(run);
    const current = latest.get(key);
    if (!current || atOf(run) >= atOf(current)) latest.set(key, run);
  }
  return latest;
}

function runView(run: ArtifactCheckRun): BrowserCheckRunView {
  return {
    id: run.id,
    version: run.version,
    status: run.status,
    recorded_at: run.recordedAt,
    recorded_by: run.recordedBy,
    desktop: viewportView(run.desktop),
    mobile: viewportView(run.mobile),
  };
}

/** Latest run per version (re-runs replace earlier findings for that exact version). */
function latestRunByVersion(runs: ArtifactCheckRun[]): Map<number, ArtifactCheckRun> {
  return latestRunByKey(runs, (run) => run.version, (run) => run.recordedAt);
}

export class BrowserCheckService {
  constructor(private readonly deps: BrowserCheckServiceDeps) {
    for (const [name, help] of Object.entries(CHECK_METRIC_HELP)) this.deps.metrics.describe(name, help);
  }

  get enabled(): boolean {
    return this.deps.config.ARTIFACT_CHECKS_ENABLED;
  }

  private isCheckable(type: string): boolean {
    return isCheckableType(type);
  }

  /**
   * Record one desktop + mobile run for an exact version. Web sessions only, editor or
   * above. Fails closed when disabled, when the version is missing or pruned, or when the
   * version's type cannot run in a browser.
   */
  async submit(actor: Actor, slug: string, input: BrowserCheckSubmitInput): Promise<BrowserCheckRunView> {
    // Agents never submit: the run happens in a reviewer's browser (re-checked at the route layer).
    if (actor.via !== 'web') throw accessDenied();
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    if (!actor.userId) throw accessDenied();
    if (!this.enabled) {
      throw unprocessable(
        'checks_disabled',
        'Browser checks are disabled on this deployment (ARTIFACT_CHECKS_ENABLED=false).',
      );
    }
    // Exact version: a pruned version answers `version_pruned`, a missing one `not_found`.
    const version = await loadVersion(this.deps.repo, access.artifact, input.version, policy);
    if (!this.isCheckable(version.type)) {
      throw unprocessable(
        'check_type_unsupported',
        `Browser checks run on ${SANDBOXED_MIME_TYPES.join(' and ')} artifacts; version ${input.version} of this artifact is ${version.type}.`,
        { version: input.version, type: version.type, supported_types: [...SANDBOXED_MIME_TYPES] },
      );
    }

    const now = Date.now();
    const desktop = viewportView(input.desktop);
    const mobile = viewportView(input.mobile);
    const run: ArtifactCheckRun = {
      id: uuid(),
      artifactId: access.artifact.id,
      version: version.version,
      status: statusOf(input.desktop, input.mobile),
      recordedAt: now,
      recordedBy: actor.userId,
      desktop,
      mobile,
    };
    await this.deps.repo.transaction(async (tx) => {
      await tx.insertCheckRun(run);
      await tx.pruneCheckRuns(access.artifact.id, version.version, MAX_CHECK_RUNS_PER_VERSION);
    });

    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: 'human',
      actorId: actor.userId,
      action: 'artifact.check_recorded',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        version: run.version,
        status: run.status,
        desktop: desktop.outcome,
        mobile: mobile.outcome,
      },
    });

    // A newer passing version resolves every still-open failure below it.
    if (run.status === 'pass') await this.resolveCorrections(access.artifact, run.version, now);
    return runView(run);
  }

  /** Effective availability and the sanitized runs for one exact version (default: current). */
  async list(actor: Actor, slug: string, query: BrowserCheckQuery = {}): Promise<BrowserChecksView> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    // Authenticated readers only: public-link visitors never see review findings.
    if (access.anonymous || !actor.userId) throw accessDenied();
    const versionNumber = query.version ?? access.artifact.currentVersion;
    const version = await loadVersion(this.deps.repo, access.artifact, versionNumber, policy);
    const applicable = this.isCheckable(version.type);
    const runs = this.enabled && applicable ? await this.deps.repo.listCheckRuns(access.artifact.id) : [];
    const forVersion = runs.filter((run) => run.version === version.version);
    return {
      slug: access.artifact.slug,
      enabled: this.enabled,
      applicable,
      version: version.version,
      status: forVersion.length > 0 ? forVersion[forVersion.length - 1]!.status : null,
      runs: forVersion.map(runView),
    };
  }

  /**
   * Effective share of an artifact (grants written by `SharingService.invite`, directly or
   * through HL-2 approval, or a public link enabled): every version whose latest run still
   * fails and that has not been resolved by a newer passing version is recorded once as
   * `uncorrected_at_share`. Never throws into the share path.
   */
  async recordEffectiveShare(artifact: Pick<Artifact, 'id'>): Promise<void> {
    if (!this.enabled) return;
    try {
      const latest = latestRunByVersion(await this.deps.repo.listCheckRuns(artifact.id));
      const now = Date.now();
      for (const [failedVersion, run] of [...latest].sort(([a], [b]) => a - b)) {
        if (run.status !== 'error') continue;
        const created = await this.deps.repo.insertCheckOutcome({
          artifactId: artifact.id,
          failedVersion,
          resolution: 'uncorrected_at_share',
          resolvedAt: now,
          passingVersion: null,
          correctedAfterShareAt: null,
        });
        if (created) {
          this.deps.metrics.increment(CHECK_METRICS.uncorrectedAtShare);
          this.deps.metrics.increment(CHECK_METRICS.failedVersions);
        }
      }
    } catch (error) {
      this.deps.logger.warn('checks_share_measurement_failed', { message: (error as Error).message });
    }
  }

  /**
   * A newer passing version closes out every open failure below it: never shared while it
   * stood → `corrected_before_share`; already shared → `corrected_after_share` (once).
   */
  private async resolveCorrections(artifact: Pick<Artifact, 'id'>, passingVersion: number, now: number): Promise<void> {
    try {
      const latest = latestRunByVersion(await this.deps.repo.listCheckRuns(artifact.id));
      for (const [failedVersion, run] of [...latest].sort(([a], [b]) => a - b)) {
        if (failedVersion >= passingVersion || run.status !== 'error') continue;
        const created = await this.deps.repo.insertCheckOutcome({
          artifactId: artifact.id,
          failedVersion,
          resolution: 'corrected_before_share',
          resolvedAt: now,
          passingVersion,
          correctedAfterShareAt: null,
        });
        if (created) {
          this.deps.metrics.increment(CHECK_METRICS.correctedBeforeShare);
          this.deps.metrics.increment(CHECK_METRICS.failedVersions);
          continue;
        }
        if (await this.deps.repo.markCheckCorrectedAfterShare(artifact.id, failedVersion, passingVersion, now)) {
          this.deps.metrics.increment(CHECK_METRICS.correctedAfterShare);
        }
      }
    } catch (error) {
      this.deps.logger.warn('checks_correction_measurement_failed', { message: (error as Error).message });
    }
  }

  /** Periodic sweep: drop runs whose version row no longer exists (defense in depth beside the prune hooks). */
  async pruneOrphans(): Promise<number> {
    return this.deps.repo.deleteOrphanedCheckRuns();
  }
}

/**
 * Visual inspection service (`curio_inspect`, Phase 5).
 *
 * Composes authorized source resolution, bounded request validation, offline render package
 * construction, the hardened inspection queue, reauthorization before returning any pixels
 * or storing summaries, metadata-only auditing and typed sanitized failures. The service
 * never launches a browser; the queue's separate offline worker does.
 */

import { randomUUID } from 'node:crypto';
import {
  INSPECTABLE_MIME_TYPES,
  MAX_INSPECT_DEADLINE_MS,
  buildInspectSummary,
  inspectCombinedResultSchema,
  inspectJobOptionsForViewport,
  inspectRequestSchema,
  inspectResultSchema,
  type InspectCombinedResult,
  type InspectSource,
  type InspectDiagnostics,
  type InspectErrorCategory,
  type InspectErrorCode,
  type InspectErrorDetails,
  type InspectFailureResult,
  type InspectOptions,
  type InspectProvenance,
  type InspectRenderPackage,
  type InspectRequest,
  type InspectResult,
} from '@curio/shared';
import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { Repo } from '../db/repo.js';
import type { ArtifactInspectionSummary, InspectionTrigger } from '../db/types.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import { ServiceError, accessDenied, invalidRequest } from './errors.js';
import {
  buildInspectRenderPackage,
} from './inspectionRender.js';
import {
  InspectionQueueService,
  type InspectionQueueLimits,
  type InspectionQueueSubmitOptions,
} from './inspectionQueue.js';
import {
  loadInspectionAssets,
  reauthorizeInspectionSource,
  resolveInspectionSource,
  type InspectionSourceDeps,
  type InspectionSourceInput,
  type ResolvedInspectionSource,
} from './inspectionSources.js';
import type { PolicyService } from './policy.js';
import { assertCan, loadVersion, resolveAccess } from './sharing.js';

const INSPECT_SCOPE = 'curio:inspect';
const INSPECTABLE_SET = new Set<string>(INSPECTABLE_MIME_TYPES);

/** Minimal queue surface; tests inject a fake and production injects the real client. */
export interface InspectionQueueLike {
  execute(job: InspectRenderPackage, options?: InspectionQueueSubmitOptions): Promise<InspectResult>;
  readonly enabled?: boolean;
}

export interface InspectionServiceDeps {
  repo: Repo;
  policy: PolicyService;
  artifacts?: InspectionSourceDeps['artifacts'];
  prepareAndScan?: InspectionSourceDeps['prepareAndScan'];
  assets?: InspectionSourceDeps['assets'];
  config: AppConfig;
  logger: Logger;
  /** Injectable queue (tests); defaults to the real hardened queue client. */
  queue?: InspectionQueueLike | undefined;
  queueLimits?: InspectionQueueLimits | undefined;
  /** Vendor directory used by offline rendering (string or lazy getter). */
  vendorDir?: string | (() => string | undefined) | undefined;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface InspectionCallOptions {
  signal?: AbortSignal | undefined;
  /** Provenance of the run for metadata-only audit rows. */
  trigger?: InspectionTrigger | undefined;
}

export interface InspectionSummariesQuery {
  version?: number | undefined;
}

export interface InspectionSummariesView {
  slug: string;
  enabled: boolean;
  applicable: boolean;
  version: number;
  content_sha256: string;
  summaries: ArtifactInspectionSummary[];
}

function emptyDiagnostics(): InspectDiagnostics {
  return {
    entries: [],
    console_error_count: 0,
    page_error_count: 0,
    failed_request_count: 0,
    csp_violation_count: 0,
    visible_text_chars: 0,
    visible_media: 0,
    sampled_nodes: 0,
    truncated: false,
    interactive_total: 0,
    interactive_unnamed: 0,
    images_total: 0,
    images_without_alt: 0,
    lang_missing: false,
    accessibility_hints: [],
    capability_limitations: [],
  };
}

function actorType(actor: Actor): 'human' | 'agent' | 'system' {
  if (actor.via === 'agent') return 'agent';
  if (actor.via === 'web') return 'human';
  return 'system';
}

/** Dedicated opt-in scope: agents must carry `curio:inspect`; interactive editors are allowed. */
function requireInspectAuthority(actor: Actor): void {
  if (actor.kind === 'anonymous' || actor.via === 'anonymous' || !actor.userId) throw accessDenied();
  if (actor.via === 'agent' && !(actor.scopes as readonly string[]).includes(INSPECT_SCOPE)) {
    throw new ServiceError(
      403,
      'missing_scope',
      `Visual inspection requires the opt-in "${INSPECT_SCOPE}" scope.`,
      { required_scope: INSPECT_SCOPE },
    );
  }
}

function assertArtifactScope(actor: Actor, slug: string): void {
  if (!actor.artifactScope) return;
  if (actor.artifactScope.includes(slug)) return;
  throw new ServiceError(
    403,
    'artifact_scope_violation',
    `This token is scoped to ${actor.artifactScope.join(', ')} and cannot access "${slug}".`,
    { allowed: actor.artifactScope },
  );
}

/**
 * Re-check that the credential and account behind an actor are still live. Catches token and
 * session revocation or account deactivation that happened while a capture was in flight,
 * even when the underlying artifact grant still exists.
 */
export async function assertInspectionActorLive(actor: Actor, repo: Repo, now = Date.now()): Promise<void> {
  if (!actor.userId) throw accessDenied();
  const user = await repo.findUserById(actor.userId);
  if (!user || user.deactivatedAt !== null) throw accessDenied();
  if (actor.tokenId) {
    const token = await repo.findTokenById(actor.tokenId);
    if (!token || token.revokedAt !== null || (token.expiresAt !== null && token.expiresAt <= now)) {
      throw accessDenied();
    }
  }
  if (actor.sessionId) {
    const session = await repo.findSessionById(actor.sessionId);
    if (!session || session.revokedAt !== null || session.expiresAt <= now) throw accessDenied();
  }
}

/** Provenance reported with the combined result, including comparison pins. */
export function inspectionProvenanceFor(resolved: ResolvedInspectionSource): InspectProvenance {
  const base = resolved.primary.provenance;
  if (!resolved.compare) return base;
  const compare = resolved.compare.provenance;
  return {
    ...base,
    compare_version: compare.version as number,
    compare_content_sha256: compare.content_sha256,
    ...(compare.rendered_sha256 !== undefined ? { compare_rendered_sha256: compare.rendered_sha256 } : {}),
  };
}

function failureResultFor(
  jobId: string,
  provenance: InspectProvenance,
  options: InspectOptions,
  failure: {
    code: InspectErrorCode;
    category: InspectErrorCategory;
    message: string;
    retryable?: boolean;
    details?: InspectErrorDetails;
  },
  elapsedMs = 0,
): InspectFailureResult {
  const elapsed = Math.min(Math.max(0, Math.floor(elapsedMs)), options.deadline_ms, MAX_INSPECT_DEADLINE_MS);
  const renderFailure = new Set<InspectErrorCode>([
    'render_timeout',
    'renderer_crashed',
    'render_failed',
    'interaction_failed',
    'locator_not_found',
    'locator_ambiguous',
    'comparison_failed',
  ]).has(failure.code);
  const status = renderFailure ? 'render_failed' : 'unavailable';
  const diagnostics = emptyDiagnostics();
  const summary = buildInspectSummary({
    job_id: jobId,
    provenance,
    status,
    error_code: failure.code,
    viewport: options.viewport,
    theme: options.theme,
    ...(options.slide !== undefined ? { slide: options.slide } : {}),
    capture_count: 0,
    capture_bytes: 0,
    step_count: options.steps.length,
    elapsed_ms: elapsed,
    diagnostics,
  });
  return inspectResultSchema.parse({
    status,
    job_id: jobId,
    elapsed_ms: elapsed,
    provenance,
    error: {
      code: failure.code,
      category: failure.category,
      message: failure.message.slice(0, 500),
      ...(failure.retryable !== undefined ? { retryable: failure.retryable } : {}),
      ...(failure.details !== undefined ? { details: failure.details } : {}),
    },
    visual_judgment: 'not_available',
    summary,
  }) as InspectFailureResult;
}

/** Combine child results into the validated fan-out wire shape. */
export function combineInspectionResults(input: {
  deadline_ms: number;
  elapsed_ms: number;
  results: InspectResult[];
}): InspectCombinedResult {
  const results = input.results;
  const totalCaptures = results.reduce((sum, result) => sum + result.summary.capture_count, 0);
  const totalBytes = results.reduce((sum, result) => sum + result.summary.capture_bytes, 0);
  const maxChildElapsed = results.reduce((max, result) => Math.max(max, result.elapsed_ms), 0);
  const elapsed = Math.min(
    input.deadline_ms,
    Math.max(maxChildElapsed, Math.max(0, Math.floor(input.elapsed_ms))),
  );
  const status: InspectCombinedResult['status'] = results.every((result) => result.status === 'ok')
    ? 'ok'
    : results.some((result) => result.status === 'render_failed')
      ? 'render_failed'
      : 'unavailable';
  return inspectCombinedResultSchema.parse({
    status,
    elapsed_ms: elapsed,
    deadline_ms: input.deadline_ms,
    results,
    capture_count: totalCaptures,
    capture_bytes: totalBytes,
    visual_judgment: status === 'ok' ? 'required' : 'not_available',
  });
}

type CombinedFailure = {
  code: InspectErrorCode;
  category: InspectErrorCategory;
  message: string;
  retryable?: boolean;
  details?: InspectErrorDetails;
};

export class InspectionService {
  private readonly queue: InspectionQueueLike;
  private readonly now: () => number;

  constructor(private readonly deps: InspectionServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.queue =
      deps.queue ??
      new InspectionQueueService({
        config: deps.config,
        logger: deps.logger,
        ...(deps.queueLimits ? { queueLimits: deps.queueLimits } : {}),
      });
  }

  get enabled(): boolean {
    return this.deps.config.INSPECTION_ENABLED === true;
  }

  get sourceDeps(): InspectionSourceDeps {
    return {
      repo: this.deps.repo,
      policy: this.deps.policy,
      ...(this.deps.artifacts ? { artifacts: this.deps.artifacts } : {}),
      ...(this.deps.prepareAndScan ? { prepareAndScan: this.deps.prepareAndScan } : {}),
      ...(this.deps.assets ? { assets: this.deps.assets } : {}),
    };
  }

  private vendorDir(): string | undefined {
    const value = this.deps.vendorDir;
    return typeof value === 'function' ? value() : value;
  }

  /** Authorized source resolution for callers that need to pin before running. */
  async resolve(actor: Actor, input: InspectSource | InspectionSourceInput): Promise<ResolvedInspectionSource> {
    requireInspectAuthority(actor);
    return resolveInspectionSource(actor, input, this.sourceDeps);
  }

  /** Revalidate the actor, artifact permission and exact digest of a previously resolved source. */
  async reauthorize(actor: Actor, resolved: ResolvedInspectionSource): Promise<void> {
    requireInspectAuthority(actor);
    await assertInspectionActorLive(actor, this.deps.repo, this.now());
    await reauthorizeInspectionSource(actor, resolved, this.sourceDeps);
  }

  private parseRequest(input: unknown): InspectRequest {
    const parsed = inspectRequestSchema.safeParse(input);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw invalidRequest(first?.message ?? 'Invalid inspection request.', {
        ...(first ? { path: first.path.join('.') } : {}),
      });
    }
    return parsed.data;
  }

  /**
   * Run one `curio_inspect` request: validate, resolve and pin the exact source, fan out one
   * offline job per requested viewport, revalidate before returning, and audit metadata only.
   */
  async inspect(actor: Actor, input: unknown, options: InspectionCallOptions = {}): Promise<InspectCombinedResult> {
    requireInspectAuthority(actor);
    const request = this.parseRequest(input);
    const resolved = await resolveInspectionSource(actor, request, this.sourceDeps);
    return this.inspectResolved(actor, request, resolved, options);
  }

  /** Execute an already parsed request against an already resolved pinned source. */
  async inspectResolved(
    actor: Actor,
    request: InspectRequest,
    resolved: ResolvedInspectionSource,
    options: InspectionCallOptions = {},
  ): Promise<InspectCombinedResult> {
    if (!INSPECTABLE_SET.has(resolved.primary.type)) {
      throw new ServiceError(
        422,
        'unsupported',
        `Artifact type "${resolved.primary.type}" cannot be rendered for inspection.`,
        { type: resolved.primary.type },
      );
    }
    const provenance = inspectionProvenanceFor(resolved);
    const startedAt = this.now();

    if (!this.enabled) {
      const results = request.viewports.map((viewport) => {
        const jobOptions = inspectJobOptionsForViewport(request, viewport);
        return failureResultFor(
          randomUUID(),
          provenance,
          jobOptions,
          {
            code: 'worker_unavailable',
            category: 'unavailable',
            message: 'Visual inspection is disabled on this server (INSPECTION_ENABLED).',
            details: { reason: 'spawn_failed' },
          },
          0,
        );
      });
      await this.reauthorize(actor, resolved);
      const combined = combineInspectionResults({
        deadline_ms: request.deadline_ms,
        elapsed_ms: this.now() - startedAt,
        results,
      });
      await this.audit(actor, request, resolved, combined, options.trigger ?? 'manual');
      return combined;
    }

    const assets = await loadInspectionAssets(actor, resolved, this.sourceDeps);
    const policy = await this.deps.policy.get();
    const jobs: InspectRenderPackage[] = [];
    for (const viewport of request.viewports) {
      const jobOptions = inspectJobOptionsForViewport(request, viewport);
      jobs.push(
        await buildInspectRenderPackage({
          jobId: randomUUID(),
          resolved,
          assets,
          policy,
          options: jobOptions,
          vendorDir: this.vendorDir(),
        }),
      );
    }

    const settled = await Promise.allSettled(
      jobs.map((job) =>
        this.queue.execute(job, {
          ...(options.signal ? { signal: options.signal } : {}),
          actor,
        }),
      ),
    );
    const rejected = settled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
    if (rejected) {
      // Admission/quota/cancellation failures are typed ServiceErrors; surface them unchanged.
      throw rejected.reason;
    }
    const results = settled.map((entry) => (entry as PromiseFulfilledResult<InspectResult>).value);

    // Revocation, pruning or payload drift while the worker was running suppresses the result.
    await this.reauthorize(actor, resolved);
    const combined = combineInspectionResults({
      deadline_ms: request.deadline_ms,
      elapsed_ms: this.now() - startedAt,
      results,
    });
    await this.audit(actor, request, resolved, combined, options.trigger ?? 'manual');
    return combined;
  }

  private async audit(
    actor: Actor,
    request: InspectRequest,
    resolved: ResolvedInspectionSource,
    combined: InspectCombinedResult,
    trigger: InspectionTrigger,
  ): Promise<void> {
    const fp = resolved.fingerprint;
    const firstFailure = combined.results.find((result): result is InspectFailureResult => result.status !== 'ok');
    const errorCode = firstFailure ? firstFailure.error.code : null;
    const details: Record<string, unknown> = {
      source_kind: fp.sourceKind,
      trigger,
      content_sha256: fp.contentSha256,
      viewport_count: request.viewports.length,
      viewports: request.viewports.map((viewport) =>
        typeof viewport === 'string' ? viewport : 'custom',
      ),
      theme: request.theme,
      capture_count: combined.capture_count,
      capture_bytes: combined.capture_bytes,
      elapsed_ms: combined.elapsed_ms,
      status: combined.status,
      step_count: request.steps.length,
      diagnostics: request.diagnostics,
      ...(fp.slug !== null ? { slug: fp.slug } : {}),
      ...(fp.version !== null ? { version: fp.version } : {}),
      ...(fp.proposalId !== null ? { proposal_id: fp.proposalId } : {}),
      ...(fp.proposalSide !== null ? { proposal_side: fp.proposalSide } : {}),
      ...(fp.baseVersion !== null ? { base_version: fp.baseVersion } : {}),
      ...(fp.compareVersion !== null ? { compare_version: fp.compareVersion } : {}),
      ...(fp.compareContentSha256 !== null
        ? { compare_content_sha256: fp.compareContentSha256 }
        : {}),
      ...(request.slide !== undefined ? { slide: request.slide } : {}),
      ...(errorCode !== null ? { error_code: errorCode } : {}),
      ...(request.source.kind === 'draft' ? { draft: true } : {}),
    };
    await recordAudit(this.deps.repo, {
      ts: this.now(),
      actorType: actorType(actor),
      actorId: actor.userId,
      action: 'artifact.inspected',
      ...(fp.artifactId !== null ? { artifactId: fp.artifactId } : {}),
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details,
    });
  }

  /**
   * Authorized exact-version read of the retained sanitized automated summaries. Never exposes
   * public-link visitors, and filters to the exact version content hash.
   */
  async summaries(
    actor: Actor,
    slug: string,
    query: InspectionSummariesQuery | number = {},
  ): Promise<InspectionSummariesView> {
    const normalized = typeof query === 'number' ? { version: query } : query;
    requireInspectAuthority(actor);
    await assertInspectionActorLive(actor, this.deps.repo, this.now());
    assertArtifactScope(actor, slug);
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.anonymous || access.viaPublicLink) throw accessDenied();
    assertCan(access, 'read', policy);
    if (normalized.version !== undefined) assertCan(access, 'read_history', policy);
    const version = await loadVersion(
      this.deps.repo,
      access.artifact,
      normalized.version ?? access.artifact.currentVersion,
      policy,
    );
    const storeEnabled =
      this.deps.config.INSPECTION_ENABLED === true &&
      this.deps.config.INSPECTION_STORE_SUMMARIES === true;
    const applicable = INSPECTABLE_SET.has(version.type);
    const summaries = storeEnabled && applicable
      ? await this.deps.repo.listInspectionSummaries(access.artifact.id, {
          version: version.version,
          contentSha256: version.contentSha256,
          now: this.now(),
        })
      : [];
    return {
      slug: access.artifact.slug,
      enabled: storeEnabled,
      applicable,
      version: version.version,
      content_sha256: version.contentSha256,
      summaries,
    };
  }

  /** Aliases used by route/MCP handlers. */
  listSummaries(
    actor: Actor,
    slug: string,
    query: InspectionSummariesQuery | number = {},
  ): Promise<InspectionSummariesView> {
    return this.summaries(actor, slug, query);
  }

  readSummaries(
    actor: Actor,
    slug: string,
    query: InspectionSummariesQuery | number = {},
  ): Promise<InspectionSummariesView> {
    return this.summaries(actor, slug, query);
  }

  /** Bounded retention sweep: expired claims/summaries and orphaned rows. */
  async sweepRetention(now = this.now()): Promise<{ claims: number; summaries: number; orphans: number }> {
    const claims = await this.deps.repo.deleteExpiredInspectionClaims(now);
    const summaries = await this.deps.repo.deleteExpiredInspectionSummaries(now);
    const orphans = await this.deps.repo.deleteOrphanedInspectionSummaries();
    return { claims, summaries, orphans };
  }
}


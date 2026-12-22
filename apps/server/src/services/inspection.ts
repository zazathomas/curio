/**
 * Visual inspection service (`curio_inspect`, Phase 5).
 *
 * Composes authorized source resolution, bounded request validation, offline render package
 * construction, the hardened inspection queue, reauthorization before returning any pixels
 * or storing summaries, metadata-only auditing and typed sanitized failures. The service
 * never launches a browser; the queue's separate offline worker does.
 */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  INSPECTABLE_MIME_TYPES,
  INSPECT_DEFAULT_COMPARISON_THRESHOLDS,
  MAX_INSPECT_DEADLINE_MS,
  MIN_INSPECT_JOB_DEADLINE_MS,
  MIME,
  buildInspectSummary,
  inspectFailureStatus,
  inspectCombinedResultSchema,
  inspectJobOptionsForViewport,
  inspectPhysicalSize,
  inspectRequestSchema,
  inspectResultSchema,
  matchesInspectCaptureSize,
  resolveInspectViewport,
  sameInspectProvenance,
  type InspectCombinedResult,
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
  INSPECTION_RETRY_AFTER_SECONDS,
  MAX_INSPECTION_CONCURRENT_JOBS,
  MAX_INSPECTION_JOBS_PER_CREDENTIAL,
  MAX_INSPECTION_JOBS_PER_USER,
  MAX_INSPECTION_QUEUE_JOBS,
  InspectionQueueService,
  type InspectionQueueLimits,
  type InspectionQueueSubmitOptions,
} from './inspectionQueue.js';
import {
  loadInspectionAssets,
  reauthorizeInspectionSource,
  resolveInspectionSource,
  unavailableInspectionPin,
  type InspectionSourceDeps,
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
  /** Exact committed publication expected by the automatic scheduler. */
  publication?: { artifactId: string; version: number; contentSha256: string };
  /** Internal only: retain source and asset pins for the scheduler's commit fence. */
  onPinned?: (resolved: ResolvedInspectionSource) => void;
}

export interface InspectionSummariesQuery {
  version?: number | undefined;
  /** Bind an expansion to the selected view without promoting current reads to history reads. */
  expected?: { artifactId: string; version: number; contentSha256: string };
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
  const status = inspectFailureStatus(failure.code);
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

/** Sanitized timeout error for slow preparation or a late worker result. */
function inspectionTimeoutError(limitMs: number, observedMs: number): ServiceError {
  const limit = Math.min(Math.max(0, Math.floor(limitMs)), MAX_INSPECT_DEADLINE_MS);
  const observed = Math.max(0, Math.floor(observedMs));
  return new ServiceError(
    504,
    'inspection_timeout',
    `Visual inspection exceeded its ${limit}ms deadline (observed ${observed}ms).`,
    { reason: 'timeout', limit_ms: limit, observed_ms: observed },
  );
}

/** Sanitized mismatch error when a worker result does not match its pinned job. */
function inspectionResultInvalidError(): ServiceError {
  return new ServiceError(
    502,
    'inspection_result_invalid',
    'The inspection worker returned a result that does not match the pinned source, viewport, theme or requested captures.',
    { reason: 'invalid_payload' },
  );
}

/** Combine child results into the validated fan-out wire shape (never clamps late work). */
export function combineInspectionResults(input: {
  deadline_ms: number;
  elapsed_ms: number;
  results: InspectResult[];
}): InspectCombinedResult {
  const results = input.results;
  const totalCaptures = results.reduce((sum, result) => sum + result.summary.capture_count, 0);
  const totalBytes = results.reduce((sum, result) => sum + result.summary.capture_bytes, 0);
  const maxChildElapsed = results.reduce((max, result) => Math.max(max, result.elapsed_ms), 0);
  const totalChildElapsed = results.reduce((sum, result) => sum + result.elapsed_ms, 0);
  if (totalChildElapsed > input.deadline_ms) {
    throw inspectionTimeoutError(input.deadline_ms, totalChildElapsed);
  }
  const elapsed = Math.max(maxChildElapsed, Math.max(0, Math.floor(input.elapsed_ms)));
  if (elapsed > input.deadline_ms) {
    throw inspectionTimeoutError(input.deadline_ms, elapsed);
  }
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

function expectedResultProvenance(job: InspectRenderPackage): InspectProvenance {
  const base = job.source.provenance;
  if (!job.compare_source) return base;
  const compare = job.compare_source.provenance;
  return {
    ...base,
    compare_version: compare.version as number,
    compare_content_sha256: compare.content_sha256,
    ...(compare.rendered_sha256 !== undefined
      ? { compare_rendered_sha256: compare.rendered_sha256 }
      : {}),
  };
}

function sameResolvedViewport(
  viewport: Parameters<typeof resolveInspectViewport>[0],
  expected: ReturnType<typeof resolveInspectViewport>,
): boolean {
  const resolved = resolveInspectViewport(viewport);
  return (
    resolved.kind === expected.kind &&
    resolved.width === expected.width &&
    resolved.height === expected.height &&
    resolved.device_scale_factor === expected.device_scale_factor
  );
}

/** Verify one worker result against the exact pinned job before returning or storing it. */
function assertResultMatchesJob(job: InspectRenderPackage, result: InspectResult): void {
  if (result.job_id !== job.job_id) throw inspectionResultInvalidError();
  const expected = expectedResultProvenance(job);
  if (result.provenance !== undefined) {
    if (!sameInspectProvenance(result.provenance, expected)) throw inspectionResultInvalidError();
  } else if (result.status === 'ok') {
    throw inspectionResultInvalidError();
  }
  const { options } = job;
  if (result.status === 'ok' && result.comparison) {
    const panel = inspectPhysicalSize(options.viewport);
    if (result.comparison.total_pixels !== panel.width * panel.height) throw inspectionResultInvalidError();
  }
  // Derive the persistable fields from the submitted package, not worker-supplied labels.
  const summary = buildInspectSummary({
    job_id: job.job_id,
    provenance: expected,
    status: result.status,
    ...(result.status !== 'ok' ? { error_code: result.error.code } : {}),
    viewport: options.viewport,
    theme: options.theme,
    ...(options.slide !== undefined ? { slide: options.slide } : {}),
    step_count: options.steps.length,
    elapsed_ms: result.elapsed_ms,
    capture_count: result.status === 'ok' ? result.captures.length : 0,
    capture_bytes: result.status === 'ok' ? result.captures.reduce((sum, c) => sum + c.byte_length, 0) : 0,
    diagnostics: result.status === 'ok' ? result.diagnostics : emptyDiagnostics(),
    ...(result.status === 'ok' && result.comparison ? { comparison: result.comparison } : {}),
  });
  // Failures have no separate diagnostics payload to derive counts or limitations from.
  if (result.status !== 'ok') summary.diagnostics = result.summary.diagnostics;
  if (!isDeepStrictEqual(summary, result.summary)) throw inspectionResultInvalidError();
  if (result.status === 'ok') {
    const viewport = resolveInspectViewport(options.viewport);
    const thresholds = job.compare_source ? options.comparison ?? INSPECT_DEFAULT_COMPARISON_THRESHOLDS : undefined;
    if (!isDeepStrictEqual(result.comparison?.thresholds, thresholds)) throw inspectionResultInvalidError();
    // The worker emits initial pixels (or ordered tiles), then explicit captures, then the composite.
    const segments = options.capture.mode === 'segmented' ? options.capture.segments : undefined;
    const steps = options.steps.flatMap((step, index) => step.action === 'capture' ? [{ index, id: step.id, fullPage: step.full_page === true }] : []);
    const initial = segments ?? 1;
    if (result.captures.length !== initial + steps.length + (job.compare_source ? 1 : 0)) {
      throw inspectionResultInvalidError();
    }
    for (const [index, capture] of result.captures.entries()) {
      const step = steps[index - initial];
      const kind = index < initial ? (segments ? 'segment' : 'initial') : step ? 'step' : 'comparison';
      const segment = kind === 'segment' ? { index: index + 1, count: segments } : undefined;
      if (
        capture.kind !== kind || capture.step_index !== step?.index ||
        !matchesInspectCaptureSize(capture, kind === 'initial' ? options.capture.mode === 'full_page' : step?.fullPage === true) ||
        (step?.id !== undefined && capture.id !== step.id) ||
        !isDeepStrictEqual(capture.geometry.segment, segment) ||
        capture.mime !== `image/${job.options.capture.format}` ||
        !sameResolvedViewport(capture.viewport, viewport) ||
        capture.theme !== job.options.theme ||
        capture.slide !== job.options.slide
      ) {
        throw inspectionResultInvalidError();
      }
    }
  }
}

export class InspectionService {
  private readonly queue: InspectionQueueLike;
  private readonly now: () => number;
  private readonly inFlight = new Set<{ user: string | null; credential: string | null; jobs: number }>();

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

  /** Reserve before the first await. Queue admission still enforces shared disk and worker limits. */
  private reserve(actor: Actor, jobs: number): () => void {
    const limits = this.deps.queueLimits;
    const entry = { user: actor.userId, credential: actor.tokenId ?? actor.sessionId, jobs };
    let total = jobs, user = jobs, credential = jobs;
    for (const active of this.inFlight) {
      total += active.jobs;
      if (entry.user === active.user) user += active.jobs;
      if (entry.credential === active.credential) credential += active.jobs;
    }
    if (user > (limits?.maxJobsPerUser ?? MAX_INSPECTION_JOBS_PER_USER) ||
        (entry.credential && credential > (limits?.maxJobsPerCredential ?? MAX_INSPECTION_JOBS_PER_CREDENTIAL))) {
      throw new ServiceError(429, 'rate_limited', 'Too many inspections in progress for this user or credential.', {
        retry_after: INSPECTION_RETRY_AFTER_SECONDS,
      });
    }
    if (this.inFlight.size >= (limits?.maxConcurrent ?? MAX_INSPECTION_CONCURRENT_JOBS) ||
        total > (limits?.maxJobs ?? MAX_INSPECTION_QUEUE_JOBS)) {
      throw new ServiceError(503, 'work_overloaded', 'Inspection preparation is at capacity.', {
        lane: 'inspection', reason: 'queue_full', retry_after: INSPECTION_RETRY_AFTER_SECONDS,
      });
    }
    this.inFlight.add(entry);
    return () => this.inFlight.delete(entry);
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
    const startedAt = this.now();
    requireInspectAuthority(actor);
    const request = this.parseRequest(input);
    const release = this.reserve(actor, request.viewports.length);
    // Some preparation (including transpilation) cannot be cancelled. Bound the caller's wait,
    // but keep its reservation until the work actually settles so timeouts cannot bypass admission.
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(inspectionTimeoutError(request.deadline_ms, this.now() - startedAt));
        controller.abort();
      }, Math.max(0, startedAt + request.deadline_ms - this.now()));
    });
    try {
      const work = this.runAdmitted(actor, request, { ...options, signal }, startedAt).finally(release);
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async runAdmitted(
    actor: Actor,
    request: InspectRequest,
    options: InspectionCallOptions,
    startedAt: number,
  ): Promise<InspectCombinedResult> {
    const deadlineAt = startedAt + request.deadline_ms;
    const checkBudget = () => {
      if (options.signal?.aborted) throw new ServiceError(503, 'inspection_cancelled', 'The inspection request was cancelled.');
      if (this.now() >= deadlineAt) throw inspectionTimeoutError(request.deadline_ms, this.now() - startedAt);
    };
    const unavailable = async (
      provenance: InspectProvenance,
      artifactId: string | null,
      failure: Parameters<typeof failureResultFor>[3],
      resolved?: ResolvedInspectionSource,
    ) => {
      const results = request.viewports.map((viewport) =>
        failureResultFor(randomUUID(), provenance, inspectJobOptionsForViewport(request, viewport), failure));
      await assertInspectionActorLive(actor, this.deps.repo, this.now());
      const combined = combineInspectionResults({
        deadline_ms: request.deadline_ms,
        elapsed_ms: this.now() - startedAt,
        results,
      });
      await this.audit(actor, request, provenance, artifactId, combined, options.trigger ?? 'manual');
      if (resolved) {
        await this.reauthorize(actor, resolved);
      } else {
        requireInspectAuthority(actor);
        await assertInspectionActorLive(actor, this.deps.repo, this.now());
        const current = await unavailableInspectionPin(actor, request, this.deps);
        if (current.artifactId !== artifactId || !sameInspectProvenance(current.provenance, provenance)) {
          throw new ServiceError(409, 'inspection_source_changed', 'The inspection source changed during the request.');
        }
      }
      checkBudget();
      return combined;
    };
    checkBudget();
    if (!this.enabled || this.queue.enabled === false) {
      const { provenance, artifactId } = await unavailableInspectionPin(actor, request, this.deps);
      return unavailable(provenance, artifactId, {
        code: 'worker_unavailable', category: 'unavailable', details: { reason: 'spawn_failed' },
        message: 'Visual inspection is disabled on this server (INSPECTION_ENABLED).',
      });
    }

    const resolved = await resolveInspectionSource(actor, request, this.sourceDeps);
    checkBudget();
    const pin = options.publication;
    const fp = resolved.fingerprint;
    if (pin && (fp.artifactId !== pin.artifactId || fp.version !== pin.version || fp.contentSha256 !== pin.contentSha256)) {
      throw new ServiceError(409, 'inspection_source_changed', 'The committed publication no longer matches.');
    }
    if (!INSPECTABLE_SET.has(resolved.primary.type)) {
      throw new ServiceError(422, 'unsupported', `Artifact type "${resolved.primary.type}" cannot be rendered for inspection.`, {
        type: resolved.primary.type,
      });
    }
    const assets = await loadInspectionAssets(actor, resolved, this.sourceDeps);
    checkBudget();
    options.onPinned?.(resolved);
    const policy = await this.deps.policy.get();
    const builtJobs: InspectRenderPackage[] = [];
    for (const viewport of request.viewports) {
      checkBudget();
      const jobOptions = inspectJobOptionsForViewport(request, viewport);
      try {
        builtJobs.push(await buildInspectRenderPackage({
          jobId: randomUUID(), resolved, assets, policy, options: jobOptions, vendorDir: this.vendorDir(),
        }));
      } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        const unsupportedScene = resolved.primary.type === MIME.EXCALIDRAW && error.code === 'unsupported';
        const missingRenderer = resolved.primary.type === MIME.MERMAID && error.code === 'vendor_unavailable';
        if (!unsupportedScene && !missingRenderer) throw error;
        await this.reauthorize(actor, resolved);
        return unavailable(inspectionProvenanceFor(resolved), fp.artifactId, {
          code: unsupportedScene ? 'unsupported' : 'inspector_unavailable', category: 'unavailable',
          message: 'The offline renderer cannot display this diagram. Review it in the editor.',
        }, resolved);
      }
    }

    // Rendering may await vendor I/O after the clean blobs were read.
    checkBudget();
    await this.reauthorize(actor, resolved);
    // Preparation consumed part of the aggregate budget: shrink every child job's deadline
    // and the queue's wait budget to what actually remains, or refuse before queueing.
    const remainingMs = deadlineAt - this.now();
    if (remainingMs < builtJobs.length * MIN_INSPECT_JOB_DEADLINE_MS) {
      throw inspectionTimeoutError(request.deadline_ms, this.now() - startedAt);
    }
    const perJobDeadlineMs = Math.floor(remainingMs / builtJobs.length);
    const jobs: InspectRenderPackage[] = builtJobs.map((job) => ({
      ...job,
      options: { ...job.options, deadline_ms: perJobDeadlineMs },
    }));
    const queueBudgetMs = deadlineAt - this.now();
    if (queueBudgetMs < MIN_INSPECT_JOB_DEADLINE_MS) {
      throw inspectionTimeoutError(request.deadline_ms, this.now() - startedAt);
    }

    const settled = await Promise.allSettled(
      jobs.map((job) =>
        this.queue.execute(job, {
          ...(options.signal ? { signal: options.signal } : {}),
          timeoutMs: Math.max(1, deadlineAt - this.now()),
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

    const wallElapsed = this.now() - startedAt;
    if (wallElapsed > request.deadline_ms) {
      throw inspectionTimeoutError(request.deadline_ms, wallElapsed);
    }
    for (const result of results) {
      if (result.elapsed_ms > perJobDeadlineMs) {
        throw inspectionTimeoutError(perJobDeadlineMs, result.elapsed_ms);
      }
    }
    const totalChildElapsed = results.reduce((sum, result) => sum + result.elapsed_ms, 0);
    if (totalChildElapsed > request.deadline_ms) {
      throw inspectionTimeoutError(request.deadline_ms, totalChildElapsed);
    }
    results.forEach((result, index) => assertResultMatchesJob(jobs[index]!, result));

    // Revocation, pruning or payload drift while the worker was running suppresses the result.
    await this.reauthorize(actor, resolved);
    const combined = combineInspectionResults({
      deadline_ms: request.deadline_ms,
      elapsed_ms: this.now() - startedAt,
      results,
    });
    await this.audit(actor, request, inspectionProvenanceFor(resolved), fp.artifactId, combined, options.trigger ?? 'manual');
    // The audit transaction can wait behind other writers while access changes.
    await this.reauthorize(actor, resolved);
    checkBudget();
    return combined;
  }

  private async audit(
    actor: Actor,
    request: InspectRequest,
    provenance: InspectProvenance,
    artifactId: string | null,
    combined: InspectCombinedResult,
    trigger: InspectionTrigger,
  ): Promise<void> {
    const firstFailure = combined.results.find((result): result is InspectFailureResult => result.status !== 'ok');
    const errorCode = firstFailure ? firstFailure.error.code : null;
    const details: Record<string, unknown> = {
      source_kind: provenance.source_kind,
      trigger,
      content_sha256: provenance.content_sha256,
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
      ...(provenance.artifact !== undefined ? { slug: provenance.artifact } : {}),
      ...(provenance.version !== undefined ? { version: provenance.version } : {}),
      ...(provenance.proposal_id !== undefined ? { proposal_id: provenance.proposal_id } : {}),
      ...(provenance.proposal_side !== undefined ? { proposal_side: provenance.proposal_side } : {}),
      ...(provenance.base_version !== undefined ? { base_version: provenance.base_version } : {}),
      ...(provenance.compare_version !== undefined ? { compare_version: provenance.compare_version } : {}),
      ...(provenance.compare_content_sha256 !== undefined ? { compare_content_sha256: provenance.compare_content_sha256 } : {}),
      ...(request.slide !== undefined ? { slide: request.slide } : {}),
      ...(errorCode !== null ? { error_code: errorCode } : {}),
      ...(request.source.kind === 'draft' ? { draft: true } : {}),
    };
    await recordAudit(this.deps.repo, {
      ts: this.now(),
      actorType: actorType(actor),
      actorId: actor.userId,
      action: 'artifact.inspected',
      ...(artifactId !== null ? { artifactId } : {}),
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
    const authorize = async () => {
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
      return { access, version };
    };
    const { access, version } = await authorize();
    const expected = normalized.expected;
    if (expected && (access.artifact.id !== expected.artifactId || version.version !== expected.version ||
        version.contentSha256 !== expected.contentSha256)) {
      throw new ServiceError(409, 'inspection_source_changed', 'The selected artifact version changed. Retry the read.');
    }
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
    if (storeEnabled && applicable) {
      const live = await authorize();
      if (live.access.artifact.id !== access.artifact.id || live.version.version !== version.version ||
          live.version.contentSha256 !== version.contentSha256) {
        throw new ServiceError(409, 'inspection_source_changed', 'The selected artifact version changed. Retry the read.');
      }
    }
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


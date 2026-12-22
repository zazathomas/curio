/**
 * Offline inspection engine: validates one render package, launches a fresh sandboxed
 * Chromium process, renders/replays/captures/compares pinned snapshots, and returns a strict
 * `InspectResult` with bounded images, sanitized diagnostics and content-free summaries.
 */

import type { Browser } from 'playwright-core';
import sharp from 'sharp';
import { matchesSnapshot } from './snapshot.js';
import {
  INSPECT_DEFAULT_COMPARISON_THRESHOLDS,
  MAX_INSPECT_DEADLINE_MS,
  MAX_INSPECT_IMAGE_BYTES,
  MAX_INSPECT_IMAGE_PIXELS,
  MAX_INSPECT_DIAGNOSTIC_ENTRIES,
  MAX_INSPECT_ACCESSIBILITY_HINTS,
  buildInspectSummary,
  inspectFailureStatus,
  inspectCompositeSize,
  inspectPhysicalSize,
  inspectErrorDetailsSchema,
  inspectRenderPackageSchema,
  inspectResultSchema,
  type InspectCapture,
  type InspectComparisonResult,
  type InspectDiagnostics,
  type InspectErrorDetails,
  type InspectFailureResult,
  type InspectProvenance,
  type InspectRenderPackage,
  type InspectResult,
  type InspectSuccessResult,
} from '@curio/shared';
import { compareScreenshots, composeComparisonImage } from './browser/compare.js';
import {
  InspectionError,
  isInspectionError,
} from './browser/errors.js';
import {
  emptyDiagnostics,
  launchInspectionChromium,
  renderSnapshot,
} from './browser/frame.js';

export { InspectionError } from './browser/errors.js';
export { launchInspectionChromium } from './browser/frame.js';
export { buildDocument } from './browser/document.js';

const MAX_SAFE_TEXT = 500;

function safeMessage(message: string): string {
  const firstLine = (message.split('\n', 1)[0] ?? '').trim();
  return (firstLine.length > 0 ? firstLine : 'The inspection failed.').slice(0, MAX_SAFE_TEXT);
}

function launchFailure(error: unknown): InspectionError {
  const message = error instanceof Error ? error.message : String(error);
  if (/ENOENT|not found|executable doesn't exist|couldn't find|no such file/i.test(message)) {
    return new InspectionError(
      'inspector_unavailable',
      'unavailable',
      'Chromium could not be launched for isolated inspection.',
      { details: { reason: 'spawn_failed' } },
    );
  }
  return new InspectionError(
    'isolation_unavailable',
    'unavailable',
    'The isolated Chromium sandbox could not be started; inspection failed closed.',
    { details: { reason: 'isolation' } },
  );
}

function toInspectionError(error: unknown): InspectionError {
  if (isInspectionError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/crash|target (?:page|closed)|browser has been closed|renderer process/i.test(message)) {
    return new InspectionError('renderer_crashed', 'render', 'The isolated renderer crashed.');
  }
  if (/timeout|deadline/i.test(message)) {
    return new InspectionError('render_timeout', 'budget', 'Inspection exceeded its deadline.');
  }
  return new InspectionError('render_failed', 'render', 'The inspection render failed.');
}

function provenanceFor(job: InspectRenderPackage): InspectProvenance {
  const base = job.source.provenance;
  if (!job.compare_source) return base;
  const compare = job.compare_source.provenance;
  return {
    ...base,
    compare_version: compare.version!,
    compare_content_sha256: compare.content_sha256,
    ...(compare.rendered_sha256 !== undefined ? { compare_rendered_sha256: compare.rendered_sha256 } : {}),
  };
}

function sanitizeDetails(details: InspectErrorDetails | undefined): InspectErrorDetails | undefined {
  if (!details) return undefined;
  const parsed = inspectErrorDetailsSchema.safeParse(details);
  return parsed.success ? parsed.data : undefined;
}

function failureResult(
  job: InspectRenderPackage,
  error: InspectionError,
  startedAt: number,
): InspectFailureResult {
  const elapsed = Math.min(Math.max(0, Date.now() - startedAt), job.options.deadline_ms, MAX_INSPECT_DEADLINE_MS);
  const status = inspectFailureStatus(error.code);
  const provenance = provenanceFor(job);
  const diagnostics = error.diagnostics ?? emptyDiagnostics();
  const summary = buildInspectSummary({
    job_id: job.job_id,
    provenance,
    status,
    error_code: error.code,
    viewport: job.options.viewport,
    theme: job.options.theme,
    ...(job.options.slide !== undefined ? { slide: job.options.slide } : {}),
    capture_count: 0,
    capture_bytes: 0,
    step_count: job.options.steps.length,
    elapsed_ms: elapsed,
    diagnostics,
  });
  const details = sanitizeDetails(error.details);
  const result: InspectFailureResult = {
    status,
    job_id: job.job_id,
    elapsed_ms: elapsed,
    provenance,
    error: {
      code: error.code,
      category: error.category,
      message: safeMessage(error.message),
      ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
      ...(details !== undefined ? { details } : {}),
    },
    visual_judgment: 'not_available',
    summary,
  };
  return inspectResultSchema.parse(result) as InspectFailureResult;
}

async function imageDimensions(buffer: Buffer): Promise<{ width: number; height: number }> {
  const meta = await sharp(buffer).metadata();
  if (!meta.width || !meta.height) {
    throw new InspectionError('comparison_failed', 'render', 'The comparison composite could not be decoded.');
  }
  return { width: meta.width, height: meta.height };
}

/** Keep the primary layout sample, but report runtime errors and findings from both replays. */
function comparisonDiagnostics(primary: InspectDiagnostics, comparison: InspectDiagnostics): InspectDiagnostics {
  const entries = [
    ...primary.entries.map((entry) => ({ ...entry, source: 'primary' as const })),
    ...comparison.entries.map((entry) => ({ ...entry, source: 'comparison' as const })),
  ];
  const hints = [
    ...primary.accessibility_hints.map((hint) => ({ ...hint, source: 'primary' as const })),
    ...comparison.accessibility_hints.map((hint) => ({ ...hint, source: 'comparison' as const })),
  ];
  return {
    ...primary,
    entries: entries.slice(0, MAX_INSPECT_DIAGNOSTIC_ENTRIES),
    accessibility_hints: hints.slice(0, MAX_INSPECT_ACCESSIBILITY_HINTS),
    truncated: primary.truncated || comparison.truncated || entries.length > MAX_INSPECT_DIAGNOSTIC_ENTRIES || hints.length > MAX_INSPECT_ACCESSIBILITY_HINTS,
    console_error_count: Math.min(1_000_000, primary.console_error_count + comparison.console_error_count),
    page_error_count: Math.min(1_000_000, primary.page_error_count + comparison.page_error_count),
    failed_request_count: Math.min(1_000_000, primary.failed_request_count + comparison.failed_request_count),
    csp_violation_count: Math.min(1_000_000, primary.csp_violation_count + comparison.csp_violation_count),
  };
}

async function runInspection(
  job: InspectRenderPackage,
  startedAt: number,
  controller: AbortController,
): Promise<InspectResult> {
  const deadlineAt = startedAt + job.options.deadline_ms;
  let browser: Browser | null = null;
  const onAbort = (): void => {
    if (browser) void browser.close().catch(() => undefined);
  };
  try {
    try {
      browser = await launchInspectionChromium();
    } catch (error) {
      throw launchFailure(error);
    }
    controller.signal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted || Date.now() >= deadlineAt) {
      throw new InspectionError('render_timeout', 'budget', 'Inspection exceeded its deadline.');
    }

    // Reserve the composite up front. Discarded comparison replay captures are subject
    // to the same cumulative limit as the retained primary captures.
    const compositeSize = inspectCompositeSize(inspectPhysicalSize(job.options.viewport));
    const capturePixelBudget = MAX_INSPECT_IMAGE_PIXELS - (job.compare_source ? compositeSize.width * compositeSize.height : 0);
    const primary = await renderSnapshot(browser, {
      snapshot: job.source,
      options: job.options,
      deadlineAt,
      emitCaptures: true,
      capturePixelBudget,
    });

    let diagnostics = primary.diagnostics;
    let comparisonMetrics: InspectComparisonResult | undefined;
    let comparisonCapture: InspectCapture | null = null;

    if (job.compare_source) {
      const compare = await renderSnapshot(browser, {
        snapshot: job.compare_source,
        options: job.options,
        deadlineAt,
        emitCaptures: false,
        capturePixelBudget,
      });
      diagnostics = comparisonDiagnostics(primary.diagnostics, compare.diagnostics);
      const compareScreenshot = compare.finalViewportScreenshot;
      const thresholds = job.options.comparison ?? INSPECT_DEFAULT_COMPARISON_THRESHOLDS;
      let pixel;
      try {
        pixel = await compareScreenshots(primary.finalViewportScreenshot, compareScreenshot, thresholds);
      } catch {
        throw new InspectionError('comparison_failed', 'render', 'The version screenshots could not be compared.');
      }
      const baseVersion = job.source.provenance.version!;
      const compareVersion = job.compare_source.provenance.version!;
      const baseSha = job.source.provenance.content_sha256;
      const compareSha = job.compare_source.provenance.content_sha256;
      comparisonMetrics = {
        base_version: baseVersion,
        compare_version: compareVersion,
        base_content_sha256: baseSha,
        compare_content_sha256: compareSha,
        pixel_diff_count: pixel.pixel_diff_count,
        total_pixels: pixel.total_pixels,
        diff_ratio: pixel.diff_ratio,
        changed: pixel.changed,
        thresholds: {
          pixel_threshold: thresholds.pixel_threshold,
          max_diff_ratio: thresholds.max_diff_ratio,
          ignore_antialiasing: thresholds.ignore_antialiasing,
        },
      };
      let composite: Buffer;
      try {
        composite = await composeComparisonImage({
          base: primary.finalViewportScreenshot,
          compare: compareScreenshot,
          overlayRaw: pixel.overlayRaw,
          overlayWidth: pixel.width,
          overlayHeight: pixel.height,
          baseLabel: `BASE v${baseVersion}`,
          compareLabel: `COMPARE v${compareVersion}`,
          format: job.options.capture.format,
        });
      } catch {
        throw new InspectionError('comparison_failed', 'render', 'The comparison composite could not be rendered.');
      }
      const totalPrimaryBytes = primary.captures.reduce((sum, capture) => sum + capture.byte_length, 0);
      if (composite.byteLength > MAX_INSPECT_IMAGE_BYTES || totalPrimaryBytes + composite.byteLength > MAX_INSPECT_IMAGE_BYTES) {
        throw new InspectionError('payload_too_large', 'budget', 'Comparison images exceed the total image byte limit.', {
          details: {
            reason: 'oversized',
            limit_bytes: MAX_INSPECT_IMAGE_BYTES,
            observed_bytes: totalPrimaryBytes + composite.byteLength,
          },
        });
      }
      let dims: { width: number; height: number };
      try {
        dims = await imageDimensions(composite);
      } catch {
        throw new InspectionError('comparison_failed', 'render', 'The comparison composite could not be decoded.');
      }
      const usedIds = new Set(primary.captures.map((capture) => capture.id));
      for (const step of job.options.steps) {
        if (step.action === 'capture' && step.id !== undefined) usedIds.add(step.id);
      }
      let comparisonId = 'comparison';
      let suffix = 1;
      while (usedIds.has(comparisonId)) {
        comparisonId = `comparison-${suffix}`;
        suffix += 1;
      }
      comparisonCapture = {
        id: comparisonId,
        kind: 'comparison',
        mime: job.options.capture.format === 'jpeg' ? 'image/jpeg' : 'image/png',
        data_base64: composite.toString('base64'),
        byte_length: composite.byteLength,
        width: dims.width,
        height: dims.height,
        geometry: primary.geometry,
        viewport: job.options.viewport,
        theme: job.options.theme,
        ...(primary.slide !== undefined ? { slide: primary.slide } : {}),
      };
    }

    if (Date.now() > deadlineAt) {
      throw new InspectionError('render_timeout', 'budget', 'Inspection exceeded its deadline.');
    }

    const captures: InspectCapture[] = [
      ...primary.captures,
      ...(comparisonCapture ? [comparisonCapture] : []),
    ];
    if (captures.length === 0) {
      throw new InspectionError('render_failed', 'render', 'The inspection produced no captures.');
    }
    const captureBytes = captures.reduce((sum, capture) => sum + capture.byte_length, 0);
    const elapsed = Math.min(Math.max(0, Date.now() - startedAt), job.options.deadline_ms, MAX_INSPECT_DEADLINE_MS);
    const provenance = provenanceFor(job);
    const slide = primary.slide ?? job.options.slide;
    const summary = buildInspectSummary({
      job_id: job.job_id,
      provenance,
      status: 'ok',
      viewport: job.options.viewport,
      theme: job.options.theme,
      ...(slide !== undefined ? { slide } : {}),
      capture_count: captures.length,
      capture_bytes: captureBytes,
      step_count: job.options.steps.length,
      elapsed_ms: elapsed,
      diagnostics,
      ...(comparisonMetrics ? { comparison: comparisonMetrics } : {}),
    });
    const result: InspectSuccessResult = {
      status: 'ok',
      job_id: job.job_id,
      elapsed_ms: elapsed,
      provenance,
      captures,
      diagnostics,
      ...(comparisonMetrics ? { comparison: comparisonMetrics } : {}),
      visual_judgment: 'required',
      summary,
    };
    return inspectResultSchema.parse(result);
  } finally {
    controller.signal.removeEventListener('abort', onAbort);
    if (browser) {
      await Promise.race([
        browser.close().catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000);
          timer.unref?.();
        }),
      ]);
    }
  }
}

/**
 * Execute one validated inspection package in a fresh, sandboxed Chromium process.
 * Malformed packages reject with a typed `InspectionError`; runtime, isolation, timeout,
 * interaction and comparison failures return a schema-valid `unavailable`/`render_failed` result.
 */
export async function executeInspection(input: InspectRenderPackage): Promise<InspectResult> {
  const parsed = inspectRenderPackageSchema.safeParse(input);
  if (!parsed.success) {
    const oversized = parsed.error.issues.some((issue) =>
      /exceeding|limit|too large|max(?:imum)?/i.test(issue.message),
    );
    throw new InspectionError(
      oversized ? 'payload_too_large' : 'invalid_job',
      oversized ? 'budget' : 'validation',
      oversized ? 'The inspection job exceeds a configured size limit.' : 'The inspection job is malformed.',
    );
  }
  const job = parsed.data;
  if (!matchesSnapshot(job.source) || (job.compare_source && !matchesSnapshot(job.compare_source))) {
    throw new InspectionError('invalid_job', 'validation', 'Inspection package digest mismatch.');
  }
  const startedAt = Date.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new InspectionError('render_timeout', 'budget', `Inspection exceeded its ${job.options.deadline_ms}ms deadline.`, {
          details: {
            reason: 'timeout',
            limit_ms: job.options.deadline_ms,
            observed_ms: job.options.deadline_ms,
          },
        }),
      );
    }, job.options.deadline_ms);
    timer.unref?.();
  });
  const work = runInspection(job, startedAt, controller);
  try {
    return await Promise.race([work, timeoutPromise]);
  } catch (error) {
    return failureResult(job, toInspectionError(error), startedAt);
  } finally {
    if (timer) clearTimeout(timer);
    // If the timeout won the race, make sure the isolated Chromium process is torn down.
    if (controller.signal.aborted) {
      void work.catch(() => undefined);
    }
  }
}

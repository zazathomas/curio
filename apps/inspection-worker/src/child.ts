/**
 * Per-job child lifecycle for the offline inspection queue.
 *
 * Every accepted job runs in its own detached Node process (and therefore its own process
 * group). The parent enforces a wall deadline across the whole group, kills descendants on
 * timeout/cancellation/completion, validates the child's result (including decoded image
 * dimensions and encoding) and maps transport failures to typed `InspectResult` failures.
 * Child stdout/stderr never include artifact content; logs are structured and bounded.
 */

import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, opendir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  MAX_INSPECT_DEADLINE_MS,
  MAX_INSPECT_IMAGE_BYTES,
  MAX_INSPECT_IMAGE_PIXELS,
  MAX_INSPECTION_RESULT_BYTES,
  buildInspectSummary,
  inspectFailureStatus,
  inspectRenderPackageSchema,
  inspectResultSchema,
  type InspectDiagnostics,
  type InspectErrorCategory,
  type InspectErrorCode,
  type InspectErrorDetails,
  type InspectFailureResult,
  type InspectProvenance,
  type InspectRenderPackage,
  type InspectResult,
  type InspectSuccessResult,
} from '@curio/shared';
import { InspectionError, isInspectionError } from './browser/errors.js';
import { executeInspection } from './engine.js';

/** Upper bound for one serialized job file package (two maximum snapshots plus envelopes). */
export const MAX_INSPECTION_JOB_BYTES = 96 * 1024 * 1024;
export { MAX_INSPECTION_RESULT_BYTES };
export const DEFAULT_CHILD_GRACE_MS = 3_000;
export const DEFAULT_CHILD_MEMORY_MB = 512;

const MAX_CHILD_STDERR_CHARS = 4_000;

export interface InspectionChildFailureInit {
  code: InspectErrorCode;
  category: InspectErrorCategory;
  message: string;
  retryable?: boolean;
  details?: InspectErrorDetails;
}

/** Typed failure raised by the parent when a child process fails or violates its contract. */
export class InspectionChildFailure extends Error {
  readonly code: InspectErrorCode;
  readonly category: InspectErrorCategory;
  readonly retryable?: boolean;
  readonly details?: InspectErrorDetails;
  readonly cancelled: boolean;

  constructor(init: InspectionChildFailureInit, options: { cancelled?: boolean } = {}) {
    super(init.message);
    this.name = 'InspectionChildFailure';
    this.code = init.code;
    this.category = init.category;
    if (init.retryable !== undefined) this.retryable = init.retryable;
    if (init.details !== undefined) this.details = init.details;
    this.cancelled = options.cancelled === true;
  }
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

/**
 * Build a schema-valid failure result for a valid package. Used when the child process is
 * killed/times out/crashes or returns an unreadable/invalid result.
 */
export function failureResultForJob(
  job: InspectRenderPackage,
  failure: InspectionChildFailureInit,
  elapsedMs = 0,
): InspectFailureResult {
  const elapsed = Math.min(
    Math.max(0, Math.floor(elapsedMs)),
    job.options.deadline_ms,
    MAX_INSPECT_DEADLINE_MS,
  );
  const status = inspectFailureStatus(failure.code);
  const provenance = provenanceFor(job);
  const diagnostics = emptyDiagnostics();
  const summary = buildInspectSummary({
    job_id: job.job_id,
    provenance,
    status,
    error_code: failure.code,
    viewport: job.options.viewport,
    theme: job.options.theme,
    ...(job.options.slide !== undefined ? { slide: job.options.slide } : {}),
    capture_count: 0,
    capture_bytes: 0,
    step_count: job.options.steps.length,
    elapsed_ms: elapsed,
    diagnostics,
  });
  const result: InspectFailureResult = {
    status,
    job_id: job.job_id,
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
  };
  return inspectResultSchema.parse(result) as InspectFailureResult;
}

/** Build a failure result when the original package could not be trusted/parsed. */
export function syntheticFailureResult(
  jobId: string,
  failure: InspectionChildFailureInit,
  elapsedMs = 0,
): InspectFailureResult {
  const status = inspectFailureStatus(failure.code);
  const provenance: InspectProvenance = { source_kind: 'draft', content_sha256: '0'.repeat(64) };
  const elapsed = Math.min(Math.max(0, Math.floor(elapsedMs)), MAX_INSPECT_DEADLINE_MS);
  const summary = buildInspectSummary({
    job_id: jobId,
    provenance,
    status,
    error_code: failure.code,
    viewport: 'desktop',
    theme: 'light',
    capture_count: 0,
    capture_bytes: 0,
    step_count: 0,
    elapsed_ms: elapsed,
    diagnostics: emptyDiagnostics(),
  });
  const result: InspectFailureResult = {
    status,
    job_id: jobId,
    elapsed_ms: elapsed,
    error: {
      code: failure.code,
      category: failure.category,
      message: failure.message.slice(0, 500),
      ...(failure.retryable !== undefined ? { retryable: failure.retryable } : {}),
      ...(failure.details !== undefined ? { details: failure.details } : {}),
    },
    visual_judgment: 'not_available',
    summary,
  };
  return inspectResultSchema.parse(result) as InspectFailureResult;
}

/** Verify decoded image bytes match their declared MIME encoding and dimensions. */
export async function validateInspectionResultImages(result: InspectResult): Promise<void> {
  if (result.status !== 'ok') return;
  const success = result as InspectSuccessResult;
  let totalBytes = 0;
  let totalPixels = 0;
  for (const capture of success.captures) {
    totalPixels += capture.width * capture.height;
    if (totalPixels > MAX_INSPECT_IMAGE_PIXELS) throw new Error('capture pixel budget exceeded');
    totalBytes += capture.byte_length;
    if (totalBytes > MAX_INSPECT_IMAGE_BYTES) {
      throw new Error('captures exceed the total image byte limit');
    }
    const buffer = Buffer.from(capture.data_base64, 'base64');
    if (buffer.byteLength !== capture.byte_length) {
      throw new Error('capture byte_length does not match decoded base64');
    }
    const image = sharp(buffer, { failOn: 'warning', limitInputPixels: capture.width * capture.height });
    const meta = await image.metadata();
    const expectedFormat = capture.mime === 'image/png' ? 'png' : 'jpeg';
    if (meta.format !== expectedFormat) {
      throw new Error('capture encoding does not match declared MIME type');
    }
    if (meta.width !== capture.width || meta.height !== capture.height) {
      throw new Error('capture dimensions do not match declared image dimensions');
    }
    // Decode every scanline without decoder-side downsampling; retain one byte per pixel.
    await image.timeout({ seconds: 2 }).greyscale().raw().toBuffer();
  }
}

/** Parse and validate a worker result string against the exact requested job identity. */
export async function parseInspectionChildResult(text: string, expectedJobId: string): Promise<InspectResult> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    throw new InspectionChildFailure({
      code: 'worker_unavailable',
      category: 'unavailable',
      message: 'The inspection worker returned an unreadable result.',
      details: { reason: 'unreadable_result' },
    });
  }
  const parsed = inspectResultSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new InspectionChildFailure({
      code: 'worker_unavailable',
      category: 'unavailable',
      message: 'The inspection worker returned an invalid result.',
      details: { reason: 'invalid_payload' },
    });
  }
  if (parsed.data.job_id !== expectedJobId) {
    throw new InspectionChildFailure({
      code: 'worker_unavailable',
      category: 'unavailable',
      message: 'The inspection worker returned a result for a different job.',
      details: { reason: 'invalid_payload' },
    });
  }
  try {
    await validateInspectionResultImages(parsed.data);
  } catch {
    throw new InspectionChildFailure({
      code: 'worker_unavailable',
      category: 'unavailable',
      message: 'The inspection worker returned an invalid image payload.',
      details: { reason: 'invalid_payload', limit_bytes: MAX_INSPECT_IMAGE_BYTES },
    });
  }
  return parsed.data;
}

export class InspectionCleanupFailure extends Error {}

/** A kill request is not confirmation: keep the job slot until the group is gone. */
async function terminateJobGroup(pid: number | undefined): Promise<void> {
  if (!pid || pid <= 0) return;
  const deadline = Date.now() + 2_000;
  let signal: NodeJS.Signals | 0 = 'SIGKILL';
  do {
    try {
      process.kill(-pid, signal);
      signal = 0;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return;
      // Darwin may return EPERM while the last group member is being reaped.
      if (code !== 'EPERM') break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  throw new InspectionCleanupFailure('Could not confirm inspection process group termination.');
}

function childEntryPath(override: string | undefined): string {
  if (override && override.trim().length > 0) return override;
  const here = fileURLToPath(import.meta.url);
  return here.endsWith('.ts')
    ? fileURLToPath(new URL('./index.ts', import.meta.url))
    : fileURLToPath(new URL('./index.js', import.meta.url));
}

async function workspaceRoot(): Promise<string> {
  const root = path.join(tmpdir(), `curio-inspection-${process.geteuid?.()}`);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.geteuid?.() || (info.mode & 0o777) !== 0o700) {
    throw new InspectionCleanupFailure('Unsafe inspection temporary directory.');
  }
  return root;
}

const supervisorStarted = Date.now() - process.uptime() * 1000;

/** Bounded restart recovery, including PID reuse after a container restart. */
export async function recoverInspectionWorkspaces(): Promise<void> {
  const root = await workspaceRoot();
  let remaining = 16;
  for await (const entry of await opendir(root)) {
    const match = /^job-(\d{1,10})-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const dir = path.join(root, entry.name);
    const pid = Number(match[1]);
    if (pid === process.pid) {
      const info = await lstat(dir).catch(() => null);
      if (!info || info.mtimeMs >= supervisorStarted) continue;
    } else {
      try {
        process.kill(pid, 0);
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
      }
    }
    await rm(dir, { recursive: true, force: true });
    if (--remaining === 0) break;
  }
}

function childEnv(workspace: string): NodeJS.ProcessEnv {
  // Preserve Playwright's installed browser lookup on developer hosts, not the
  // parent's HOME or writable config. Packaged workers use an explicit binary.
  const cache = process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Caches') :
    process.env.XDG_CACHE_HOME || path.join(homedir(), '.cache');
  return {
    PATH: process.env.PATH ?? '',
    HOME: workspace,
    XDG_CONFIG_HOME: workspace,
    XDG_CACHE_HOME: workspace,
    TMPDIR: workspace,
    ...(process.env.INSPECT_CHROMIUM_PATH || process.env.CHROMIUM_PATH ? {} : {
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(cache, 'ms-playwright'),
    }),
    ...(process.env.NODE_ENV ? { NODE_ENV: process.env.NODE_ENV } : {}),
    ...(process.env.INSPECT_CHROMIUM_PATH ? { INSPECT_CHROMIUM_PATH: process.env.INSPECT_CHROMIUM_PATH } : {}),
    ...(process.env.CHROMIUM_PATH ? { CHROMIUM_PATH: process.env.CHROMIUM_PATH } : {}),
    INSPECTION_NO_NETWORK: '1',
  };
}

export interface RunInspectionChildOptions {
  graceMs?: number | undefined;
  maxMemoryMb?: number | undefined;
  childEntry?: string | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Execute one validated job in a fresh detached child process group. Resolves only with a
 * validated result for `job.job_id`; any timeout/crash/cancel rejects and tears the entire
 * process group down before settling.
 */
export async function runInspectionChildProcess(
  job: InspectRenderPackage,
  options: RunInspectionChildOptions = {},
): Promise<InspectResult> {
  const serialized = JSON.stringify(job);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_INSPECTION_JOB_BYTES) {
    throw new InspectionChildFailure({
      code: 'payload_too_large',
      category: 'budget',
      message: 'The inspection job exceeds the configured package size limit.',
      details: { reason: 'oversized', limit_bytes: MAX_INSPECTION_JOB_BYTES },
    });
  }
  const entry = childEntryPath(options.childEntry ?? process.env.INSPECTION_CHILD_ENTRY);
  const isTs = entry.endsWith('.ts') || entry.endsWith('.mts');
  const maxMemoryMb = options.maxMemoryMb ?? DEFAULT_CHILD_MEMORY_MB;
  const graceMs = options.graceMs ?? DEFAULT_CHILD_GRACE_MS;
  const wallMs = Math.min(
    job.options.deadline_ms + Math.max(0, graceMs),
    MAX_INSPECT_DEADLINE_MS + Math.max(0, graceMs),
  );
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw new InspectionChildFailure({
      code: 'isolation_unavailable', category: 'unavailable', message: 'Job process groups unavailable.',
    });
  }
  const source = import.meta.url.endsWith('.ts');
  const preload = new URL(source ? './browser/jobGroup.ts' : './browser/jobGroup.js', import.meta.url);
  const args = [
    `--max-old-space-size=${maxMemoryMb}`,
    ...(source || isTs ? ['--import', 'tsx'] : []),
    '--import', preload.href,
    entry,
    '--child',
  ];

  const workspace = await mkdtemp(path.join(await workspaceRoot(), `job-${process.pid}-`));
  let pid: number | undefined;
  try {
    const child = spawn(process.execPath, args, {
      env: childEnv(workspace),
      // fd 3 is a lifetime pipe, not a PID file. The peer sees EOF even on SIGKILL.
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      detached: true,
    });
    pid = child.pid;
    const lifetime = child.stdio[3];
    if (!lifetime) {
      child.once('error', () => {});
      throw new InspectionCleanupFailure('Inspection lifetime pipe unavailable.');
    }
    lifetime.on('error', () => lifetime.destroy());
    child.once('exit', () => lifetime.destroy());
    return await superviseChild(child, job, serialized, wallMs, options.signal);
  } finally {
    await terminateJobGroup(pid);
    await rm(workspace, { recursive: true, force: true, maxRetries: 2 }).catch(() => {
      throw new InspectionCleanupFailure('Could not remove inspection workspace.');
    });
  }
}

function superviseChild(
  child: import('node:child_process').ChildProcessWithoutNullStreams,
  job: InspectRenderPackage, serialized: string, wallMs: number, signal: AbortSignal | undefined,
): Promise<InspectResult> {
  let settled = false;
  let stdoutBytes = 0;
  const stdout: Buffer[] = [];
  let stderrChars = 0;
  const startedAt = Date.now();

  return new Promise<InspectResult>((resolve, reject) => {
    const settleReject = (failure: InspectionChildFailure): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(failure);
    };
    const settleResolve = (result: InspectResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onAbort = (): void => {
      settleReject(
        new InspectionChildFailure(
          {
            code: 'worker_unavailable',
            category: 'unavailable',
            message: 'The inspection worker was stopped before the job completed.',
            retryable: true,
            details: { reason: 'worker_crashed' },
          },
          { cancelled: true },
        ),
      );
    };
    const timer = setTimeout(() => {
      settleReject(
        new InspectionChildFailure({
          code: 'render_timeout',
          category: 'budget',
          message: `Inspection exceeded its ${job.options.deadline_ms}ms deadline.`,
          details: {
            reason: 'timeout',
            limit_ms: job.options.deadline_ms,
            observed_ms: Math.min(Date.now() - startedAt, Number.MAX_SAFE_INTEGER),
          },
        }),
      );
    }, wallMs);
    timer.unref?.();
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_INSPECTION_RESULT_BYTES) {
        settleReject(
          new InspectionChildFailure({
            code: 'worker_unavailable',
            category: 'unavailable',
            message: 'The inspection worker returned an oversized result.',
            details: { reason: 'oversized', limit_bytes: MAX_INSPECTION_RESULT_BYTES },
          }),
        );
        return;
      }
      stdout.push(Buffer.from(chunk));
    });
    child.stderr.on('data', (chunk: Buffer) => {
      // Drain stderr without keeping unbounded data or logging child-provided text.
      if (stderrChars < MAX_CHILD_STDERR_CHARS) stderrChars += chunk.byteLength;
    });
    child.on('error', (error) => {
      settleReject(
        new InspectionChildFailure({
          code: 'worker_unavailable',
          category: 'unavailable',
          message: `The inspection worker child process could not be started (${error.name}).`,
          details: { reason: 'spawn_failed' },
        }),
      );
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        settleReject(
          new InspectionChildFailure({
            code: 'renderer_crashed',
            category: 'render',
            message: signal
              ? `The inspection worker exited unexpectedly (signal ${signal}).`
              : `The inspection worker exited unexpectedly (code ${code ?? 'null'}).`,
            details: { reason: 'worker_crashed' },
          }),
        );
        return;
      }
      const text = Buffer.concat(stdout).toString('utf8');
      void parseInspectionChildResult(text, job.job_id)
        .then(settleResolve, (error: unknown) => {
          settleReject(
            error instanceof InspectionChildFailure
              ? error
              : new InspectionChildFailure({
                  code: 'worker_unavailable',
                  category: 'unavailable',
                  message: 'The inspection worker returned an invalid result.',
                  details: { reason: 'unreadable_result' },
                }),
          );
        });
    });

    child.stdin.on('error', () => undefined);
    child.stdin.end(serialized);
  });
}

function readStdinBounded(maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;
    process.stdin.on('data', (chunk: Buffer) => {
      if (failed) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        failed = true;
        reject(new Error('stdin exceeded the maximum job size'));
        process.stdin.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    process.stdin.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', (error) => {
      if (!failed) reject(error);
    });
  });
}

function writeStdout(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

/**
 * Child-mode entrypoint: read one package from stdin bounded before parsing, execute the
 * inspection engine and emit one validated result JSON document on stdout. Never writes
 * screenshots or raw artifact content to disk or logs.
 */
export async function runInspectionChildMode(): Promise<void> {
  if (process.env.INSPECTION_NO_NETWORK !== '0') {
    globalThis.fetch = (() =>
      Promise.reject(new Error('The inspection worker has no network access.'))) as typeof fetch;
  }
  let input: string;
  try {
    input = await readStdinBounded(MAX_INSPECTION_JOB_BYTES);
  } catch {
    await writeStdout(
      JSON.stringify({
        status: 'unavailable',
        job_id: '00000000-0000-4000-8000-000000000000',
        elapsed_ms: 0,
        error: {
          code: 'payload_too_large',
          category: 'budget',
          message: 'The inspection job exceeds the configured package size limit.',
          details: { reason: 'oversized', limit_bytes: MAX_INSPECTION_JOB_BYTES },
        },
        visual_judgment: 'not_available',
        summary: buildInspectSummary({
          job_id: '00000000-0000-4000-8000-000000000000',
          provenance: { source_kind: 'draft', content_sha256: '0'.repeat(64) },
          status: 'unavailable',
          error_code: 'payload_too_large',
          viewport: 'desktop',
          theme: 'light',
          capture_count: 0,
          capture_bytes: 0,
          step_count: 0,
          elapsed_ms: 0,
          diagnostics: emptyDiagnostics(),
        }),
      }),
    );
    return;
  }

  let parsed: ReturnType<typeof inspectRenderPackageSchema.safeParse>;
  try {
    parsed = inspectRenderPackageSchema.safeParse(JSON.parse(input));
  } catch {
    await writeStdout(
      JSON.stringify({
        status: 'unavailable',
        job_id: '00000000-0000-4000-8000-000000000000',
        elapsed_ms: 0,
        error: {
          code: 'invalid_job',
          category: 'validation',
          message: 'The inspection job is malformed.',
          details: { reason: 'invalid_payload' },
        },
        visual_judgment: 'not_available',
        summary: buildInspectSummary({
          job_id: '00000000-0000-4000-8000-000000000000',
          provenance: { source_kind: 'draft', content_sha256: '0'.repeat(64) },
          status: 'unavailable',
          error_code: 'invalid_job',
          viewport: 'desktop',
          theme: 'light',
          capture_count: 0,
          capture_bytes: 0,
          step_count: 0,
          elapsed_ms: 0,
          diagnostics: emptyDiagnostics(),
        }),
      }),
    );
    return;
  }
  if (!parsed.success) {
    const oversized = parsed.error.issues.some((issue) => /exceeding|limit|too large|max(?:imum)?/i.test(issue.message));
    const jobId = '00000000-0000-4000-8000-000000000000';
    await writeStdout(
      JSON.stringify(
        syntheticFailureResult(jobId, {
          code: oversized ? 'payload_too_large' : 'invalid_job',
          category: oversized ? 'budget' : 'validation',
          message: oversized
            ? 'The inspection job exceeds a configured size limit.'
            : 'The inspection job is malformed.',
          details: { reason: oversized ? 'oversized' : 'invalid_payload' },
        }),
      ),
    );
    return;
  }

  const job = parsed.data;
  const startedAt = Date.now();
  let result: InspectResult;
  try {
    result = await executeInspection(job);
  } catch (error) {
    const failure: InspectionChildFailureInit = isInspectionError(error)
      ? {
          code: (error as InspectionError).code,
          category: (error as InspectionError).category,
          message: (error as InspectionError).message,
          ...((error as InspectionError).retryable !== undefined
            ? { retryable: (error as InspectionError).retryable }
            : {}),
          ...((error as InspectionError).details !== undefined
            ? { details: (error as InspectionError).details }
            : {}),
        }
      : {
          code: 'worker_unavailable',
          category: 'unavailable',
          message: 'The inspection engine failed unexpectedly.',
          details: { reason: 'worker_crashed' },
        };
    result = failureResultForJob(job, failure, Date.now() - startedAt);
  }
  await writeStdout(JSON.stringify(result));
}

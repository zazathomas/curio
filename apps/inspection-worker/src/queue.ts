/**
 * Hardened filesystem queue for the offline inspection worker.
 *
 * Layout under one private volume (all directories 0700, files 0600):
 *   inbox/<uuid>.job.json       server admission writes atomically
 *   processing/<uuid>.job.json  atomically claimed by exactly one worker
 *   outbox/<uuid>.result.json   compact JWE sealed before staging (no plaintext pixels)
 *
 * Queue entries are UUID-named only. Reads use O_NOFOLLOW + lstat, enforce byte limits before
 * parsing, verify the package identity against the filename, and reject malformed/oversized
 * jobs without launching a browser. Every job runs in its own detached child process group
 * (see child.ts) with a wall deadline and mandatory descendant cleanup.
 */

import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { link, lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { CompactEncrypt, importJWK } from 'jose';
import { z } from 'zod';
import {
  INSPECTION_QUEUE_ENTRY,
  MAX_INSPECTION_SEALED_RESULT_BYTES,
  hashInspectionFiles,
  openInspectionQueueDirs,
  readInspectionFile,
  inspectRenderPackageSchema,
  inspectResultSchema,
  type InspectRenderSnapshot,
  type InspectResult,
} from '@curio/shared';
import {
  InspectionChildFailure,
  InspectionCleanupFailure,
  MAX_INSPECTION_JOB_BYTES,
  MAX_INSPECTION_RESULT_BYTES,
  failureResultForJob,
  recoverInspectionWorkspaces,
  runInspectionChildProcess,
  syntheticFailureResult,
  validateInspectionResultImages,
  type InspectionChildFailureInit,
} from './child.js';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export { MAX_INSPECTION_JOB_BYTES, MAX_INSPECTION_RESULT_BYTES };

/** Worker-side backpressure: stop claiming new jobs while outbox retains this many results. */
export const MAX_INSPECTION_OUTBOX_JOBS = 64;
export const MAX_INSPECTION_OUTBOX_BYTES = 128 * 1024 * 1024;
export const DEFAULT_QUEUE_CONCURRENCY = 2;
export const MAX_QUEUE_CONCURRENCY = 4;
export const DEFAULT_STALE_MS = 600_000;

const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const JOB_SUFFIX = '.job.json';
const RESULT_SUFFIX = '.result.json';
const TEMP_SUFFIX = '.tmp';

export type QueueLogLevel = 'debug' | 'info' | 'warn' | 'error';
export type QueueLogger = (level: QueueLogLevel, msg: string, fields?: Record<string, unknown>) => void;

export class QueueFileError extends Error {
  constructor(
    readonly code: 'invalid_job' | 'payload_too_large' | 'unsafe_path' | 'unreadable',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'QueueFileError';
  }
}

export interface InspectionQueueDirs {
  root: string;
  inbox: string;
  processing: string;
  outbox: string;
}

export function jobFileName(jobId: string): string {
  if (!UUID_RE.test(jobId)) throw new QueueFileError('invalid_job', 'Inspection job_id must be a UUID.');
  return `${jobId}${JOB_SUFFIX}`;
}

export function resultFileName(jobId: string): string {
  if (!UUID_RE.test(jobId)) throw new QueueFileError('invalid_job', 'Inspection job_id must be a UUID.');
  return `${jobId}${RESULT_SUFFIX}`;
}

/** Create/verify the queue tree with private permissions and no symlinks. */
export async function ensurePrivateQueueDirs(root: string): Promise<InspectionQueueDirs> {
  const absolute = path.resolve(root);
  const dirs = await openInspectionQueueDirs(absolute);
  await dirs.close();
  return {
    root: absolute, inbox: path.join(absolute, 'inbox'),
    processing: path.join(absolute, 'processing'), outbox: path.join(absolute, 'outbox'),
  };
}

type PinnedQueue = Awaited<ReturnType<typeof openInspectionQueueDirs>>;

function safeQueuePath(dir: string, name: string): string {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new QueueFileError('unsafe_path', 'Unsafe queue entry name.');
  }
  const full = path.join(dir, name);
  if (path.dirname(full) !== dir) {
    throw new QueueFileError('unsafe_path', 'Queue entry escaped its directory.');
  }
  return full;
}

/** Read a regular file without following symlinks, rejecting oversize before parsing. */
export async function readBoundedPrivateFile(filePath: string, maxBytes: number): Promise<Buffer> {
  let handle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | NO_FOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      throw new QueueFileError('unsafe_path', 'Refusing to follow a symlink in the inspection queue.');
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) {
      throw new QueueFileError('unsafe_path', 'Queue entries must be regular files.');
    }
    if (info.size > maxBytes) {
      throw new QueueFileError('payload_too_large', 'Inspection queue file exceeds its byte limit.', {
        reason: 'oversized',
        limit_bytes: maxBytes,
        observed_bytes: info.size,
      });
    }
    return await readInspectionFile(handle, info.size);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Atomically publish a private file inside `dir` (write temp 0600, fsync, rename). */
async function writeAtomicPrivateFile(
  dirs: PinnedQueue, finalName: string, data: string, ownsClaim: () => Promise<boolean>,
): Promise<void> {
  const dir = dirs.outbox;
  if (!finalName || finalName.startsWith('.') || finalName.includes('/') || finalName.includes('\\') || finalName.includes('\0')) {
    throw new QueueFileError('unsafe_path', 'Unsafe queue file name.');
  }
  const finalPath = safeQueuePath(dir, finalName);
  // The server removes processing, this exact stage, then the result, in order.
  // Once the claim is checked with the stage open, withdrawal either defeats the
  // rename or removes the published result. Never recreate a withdrawn stage.
  const tempPath = safeQueuePath(dir, `.${finalName}${TEMP_SUFFIX}`);
  const handle = await open(tempPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NO_FOLLOW, 0o600);
  try {
    if (!(await ownsClaim())) return;
    await handle.writeFile(data, 'utf8');
    await handle.sync();
    await dirs.check();
    if (await ownsClaim()) await rename(tempPath, finalPath);
  } finally {
    await handle.close().catch(() => undefined);
    await safeUnlink(tempPath).catch(() => undefined);
  }
}

/** Remove a queue file/link without ever following a symlink. */
export async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // A stale/broken link or concurrently removed entry is fine.
      if ((error as NodeJS.ErrnoException).code !== 'EISDIR') throw error;
    }
  }
}

export interface QueueRetention {
  jobs: number;
  bytes: number;
}

async function sweepDir(dir: string, maxAgeMs: number): Promise<QueueRetention> {
  const cutoff = Date.now() - maxAgeMs;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { jobs: 0, bytes: 0 };
    throw error;
  }
  let jobs = 0;
  let bytes = 0;
  for (const name of entries) {
    if (!INSPECTION_QUEUE_ENTRY.test(name)) continue;
    let full: string;
    try {
      full = safeQueuePath(dir, name);
    } catch {
      continue;
    }
    let info;
    try {
      info = await lstat(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (info.isSymbolicLink()) {
      // Never follow a link placed in the queue; unlink only the link itself.
      await safeUnlink(full);
      continue;
    }
    if (!info.isFile()) continue;
    if (info.mtimeMs < cutoff) {
      await safeUnlink(full);
      continue;
    }
    bytes += info.size;
    if (!name.startsWith('.')) jobs += 1;
  }
  return { jobs, bytes };
}

export async function sweepInspectionQueueDir(dir: string, maxAgeMs: number): Promise<QueueRetention> {
  const name = path.basename(dir);
  if (name !== 'inbox' && name !== 'processing' && name !== 'outbox') throw new Error('Invalid queue directory.');
  const dirs = await openInspectionQueueDirs(path.dirname(dir));
  try {
    return await sweepDir(dirs[name], maxAgeMs);
  } finally {
    await dirs.close();
  }
}

async function queueRetention(dirs: PinnedQueue, maxAgeMs: number): Promise<QueueRetention> {
  const inbox = await sweepDir(dirs.inbox, maxAgeMs);
  const processing = await sweepDir(dirs.processing, maxAgeMs);
  const outbox = await sweepDir(dirs.outbox, maxAgeMs);
  return {
    jobs: inbox.jobs + processing.jobs + outbox.jobs,
    bytes: inbox.bytes + processing.bytes + outbox.bytes,
  };
}

class JobLoadError extends Error {
  constructor(readonly failure: InspectionChildFailureInit) {
    super(failure.message);
    this.name = 'JobLoadError';
  }
}

// Reject legacy unkeyed jobs before launch. The renderer only receives `job`.
const coordinate = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const queuedJob = z.object({
  job: inspectRenderPackageSchema,
  job_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  result_key: z.object({ kty: z.literal('EC'), crv: z.literal('P-256'), x: coordinate, y: coordinate }).strict(),
}).strict();

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function matchesSnapshot(snapshot: InspectRenderSnapshot): boolean {
  const { provenance, rendered_html, files, content, assets } = snapshot;
  if (files) {
    if (hashInspectionFiles(files) !== provenance.rendered_sha256) return false;
  } else if (rendered_html != null) {
    if (sha256(rendered_html) !== provenance.rendered_sha256) return false;
  } else {
    // Raw source follows the same domain separation as Curio's contentSha256.
    if (content == null || sha256(`single\n${content}`) !== provenance.content_sha256) return false;
    if (provenance.rendered_sha256 && sha256(content) !== provenance.rendered_sha256) return false;
  }
  return Object.values(assets ?? {}).every((asset) =>
    sha256(Buffer.from(asset.data_base64, 'base64')) === asset.sha256);
}

async function loadJobFile(processingPath: string, stem: string) {
  let buffer: Buffer;
  try {
    buffer = await readBoundedPrivateFile(processingPath, MAX_INSPECTION_JOB_BYTES);
  } catch (error) {
    if (error instanceof QueueFileError) {
      if (error.code === 'payload_too_large') {
        throw new JobLoadError({
          code: 'payload_too_large',
          category: 'budget',
          message: 'The inspection job exceeds the configured package size limit.',
          details: {
            reason: 'oversized',
            limit_bytes: MAX_INSPECTION_JOB_BYTES,
            ...(typeof error.details.observed_bytes === 'number'
              ? { observed_bytes: error.details.observed_bytes }
              : {}),
          },
        });
      }
      throw new JobLoadError({
        code: 'invalid_job',
        category: 'validation',
        message: 'The inspection job file is malformed or unsafe.',
        details: { reason: 'invalid_payload' },
      });
    }
    throw new JobLoadError({
      code: 'invalid_job',
      category: 'validation',
      message: 'The inspection job file could not be read.',
      details: { reason: 'invalid_payload' },
    });
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(buffer.toString('utf8'));
  } catch {
    throw new JobLoadError({
      code: 'invalid_job',
      category: 'validation',
      message: 'The inspection job file is not valid JSON.',
      details: { reason: 'invalid_payload' },
    });
  }
  const parsed = queuedJob.safeParse(parsedJson);
  if (!parsed.success) {
    const oversized = parsed.error.issues.some((issue) => /exceeding|limit|too large|max(?:imum)?/i.test(issue.message));
    throw new JobLoadError({
      code: oversized ? 'payload_too_large' : 'invalid_job',
      category: oversized ? 'budget' : 'validation',
      message: oversized
        ? 'The inspection job exceeds a configured size limit.'
        : 'The inspection job package is malformed.',
      details: { reason: oversized ? 'oversized' : 'invalid_payload' },
    });
  }
  if (parsed.data.job.job_id !== stem) {
    throw new JobLoadError({
      code: 'invalid_job',
      category: 'validation',
      message: 'The inspection job identity does not match its queue file.',
      details: { reason: 'invalid_payload' },
    });
  }
  const { job, result_key } = parsed.data;
  const digest = sha256(JSON.stringify(job));
  if (digest !== parsed.data.job_sha256 || !matchesSnapshot(job.source) ||
      (job.compare_source && !matchesSnapshot(job.compare_source))) {
    throw new JobLoadError({
      code: 'invalid_job', category: 'validation', message: 'Inspection package digest mismatch.',
      details: { reason: 'invalid_payload' },
    });
  }
  const key = await importJWK(result_key, 'ECDH-ES');
  return { job, key, digest };
}

function failureFromQueueError(error: unknown): InspectionChildFailureInit {
  if (error instanceof JobLoadError) return error.failure;
  if (error instanceof InspectionChildFailure) {
    return {
      code: error.code,
      category: error.category,
      message: error.message,
      ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
    };
  }
  if (error instanceof QueueFileError) {
    return error.code === 'payload_too_large'
      ? {
          code: 'payload_too_large',
          category: 'budget',
          message: 'The inspection job exceeds the configured package size limit.',
          details: { reason: 'oversized', limit_bytes: MAX_INSPECTION_JOB_BYTES },
        }
      : {
          code: 'invalid_job',
          category: 'validation',
          message: 'The inspection job file is unsafe or unreadable.',
          details: { reason: 'invalid_payload' },
        };
  }
  return {
    code: 'worker_unavailable',
    category: 'unavailable',
    message: 'The inspection worker failed to process the job.',
    details: { reason: 'worker_crashed' },
  };
}

export interface RunInspectionQueueOptions {
  root: string;
  once?: boolean | undefined;
  concurrency?: number | undefined;
  staleMs?: number | undefined;
  graceMs?: number | undefined;
  childEntry?: string | undefined;
  signal?: AbortSignal | undefined;
  log?: QueueLogger | undefined;
}

function envPositiveInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function sleep(ms: number, keepProcessAlive = false): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // Job work keeps the loop alive through its child process handles; an idle daemon
    // must hold a ref'd timer or Node exits on the unsettled top-level await.
    if (!keepProcessAlive) timer.unref?.();
  });
}

async function writeResult(
  dirs: PinnedQueue,
  jobId: string,
  result: InspectResult,
  digest: string,
  key: Awaited<ReturnType<typeof importJWK>>,
  ownsClaim: () => Promise<boolean>,
): Promise<void> {
  if (!(await ownsClaim())) return;
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_INSPECTION_RESULT_BYTES) {
    throw new QueueFileError('payload_too_large', 'Inspection result exceeds the configured byte limit.');
  }
  const sealed = await new CompactEncrypt(Buffer.from(serialized))
    .setProtectedHeader({ alg: 'ECDH-ES', enc: 'A256GCM', kid: jobId, job_sha256: digest }).encrypt(key);
  if (sealed.length > MAX_INSPECTION_SEALED_RESULT_BYTES) {
    throw new QueueFileError('payload_too_large', 'Sealed inspection reply exceeds its reservation.');
  }
  await writeAtomicPrivateFile(dirs, resultFileName(jobId), sealed, ownsClaim);
}

/** Validate a result produced by a child before publishing it for the server. */
async function validateWorkerResult(result: InspectResult, jobId: string): Promise<InspectResult> {
  const parsed = inspectResultSchema.safeParse(result);
  if (!parsed.success || parsed.data.job_id !== jobId) {
    throw new Error('child result failed schema or identity validation');
  }
  await validateInspectionResultImages(parsed.data);
  return parsed.data;
}

/**
 * Run the queue consumer loop until cancelled (or until the current backlog drains in `once`
 * mode). Bounded concurrency, wall deadlines, stale recovery and outbox backpressure are
 * enforced here; browsers only ever run in detached child process groups.
 */
export async function runInspectionQueue(options: RunInspectionQueueOptions): Promise<void> {
  const dirs = await openInspectionQueueDirs(options.root);
  const log: QueueLogger = options.log ?? (() => undefined);
  const concurrency = Math.min(
    MAX_QUEUE_CONCURRENCY,
    Math.max(
      1,
      options.concurrency ??
        envPositiveInt('INSPECTION_WORKER_CONCURRENCY', DEFAULT_QUEUE_CONCURRENCY, 1, MAX_QUEUE_CONCURRENCY),
    ),
  );
  const staleMs =
    options.staleMs ?? envPositiveInt('INSPECTION_QUEUE_STALE_MS', DEFAULT_STALE_MS, 1, 7 * 24 * 3600_000);
  const graceMs =
    options.graceMs ?? envPositiveInt('INSPECTION_WORKER_GRACE_MS', 3_000, 10, 60_000);
  const childEntry = options.childEntry ?? process.env.INSPECTION_CHILD_ENTRY;
  const maxMemoryMb = envPositiveInt('INSPECTION_WORKER_MAX_MEMORY_MB', 512, 64, 16_384);

  const active = new Map<string, Promise<void>>();
  const controllers = new Map<string, AbortController>();
  let stopping = options.signal?.aborted === true;
  let cleanupFailure: InspectionCleanupFailure | undefined;
  const onStop = (): void => {
    stopping = true;
    for (const controller of controllers.values()) controller.abort();
  };
  if (options.signal) {
    if (options.signal.aborted) onStop();
    else options.signal.addEventListener('abort', onStop, { once: true });
  }

  let lastSweepAt = 0;
  log('info', 'inspection_worker_queue_started', {
    queue_dir: options.root,
    concurrency,
    stale_ms: staleMs,
    grace_ms: graceMs,
  });

  const processClaimed = async (
    stem: string, processingPath: string, controller: AbortController, identity: { dev: bigint; ino: bigint },
  ): Promise<void> => {
    const ownsClaim = async (): Promise<boolean> => {
      const info = await lstat(processingPath, { bigint: true }).catch(() => null);
      return !!info && info.dev === identity.dev && info.ino === identity.ino && info.nlink === 1n;
    };
    let checking = false;
    const watch = setInterval(async () => {
      if (checking || controller.signal.aborted) return;
      checking = true;
      if (!(await ownsClaim())) controller.abort();
      checking = false;
    }, 50);
    const startedAt = Date.now();
    try {
      // A replay may have waited in the inbox until the original finished.
      try {
        await lstat(safeQueuePath(dirs.outbox, resultFileName(stem)));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      let loaded: Awaited<ReturnType<typeof loadJobFile>>;
      try {
        loaded = await loadJobFile(processingPath, stem);
      } catch (error) {
        const failure = failureFromQueueError(error);
        const result = syntheticFailureResult(stem, failure, Date.now() - startedAt);
        // No validated recipient: only this fixed synthetic rejection may be unsealed.
        await writeAtomicPrivateFile(dirs, resultFileName(stem), JSON.stringify(result), ownsClaim).catch(() => undefined);
        log('warn', 'inspection_job_rejected', {
          job_id: stem,
          error_code: failure.code,
          duration_ms: Date.now() - startedAt,
        });
        return;
      }

      const { job, key, digest } = loaded;
      const publish = (result: InspectResult) => writeResult(dirs, stem, result, digest, key, ownsClaim);
      if (!(await ownsClaim())) return;
      if (controller.signal.aborted) {
        const failure: InspectionChildFailureInit = {
          code: 'worker_unavailable',
          category: 'unavailable',
          message: 'The inspection worker was stopped before the job completed.',
          retryable: true,
          details: { reason: 'worker_crashed' },
        };
        await publish(failureResultForJob(job, failure, Date.now() - startedAt)).catch(
          () => undefined,
        );
        return;
      }

      let result: InspectResult;
      try {
        const childResult = await runInspectionChildProcess(job, {
          graceMs,
          maxMemoryMb,
          ...(childEntry ? { childEntry } : {}),
          signal: controller.signal,
        });
        // Re-validate in the queue supervisor before publishing anything to the server.
        result = await validateWorkerResult(childResult, job.job_id);
      } catch (error) {
        if (error instanceof InspectionCleanupFailure) {
          // Do not reuse a slot whose descendants could not be accounted for.
          cleanupFailure = error;
          onStop();
        }
        const failure = failureFromQueueError(error);
        result = failureResultForJob(job, failure, Date.now() - startedAt);
      }
      try {
        await publish(result);
      } catch {
        // A result that cannot be serialized/published still becomes a bounded failure.
        await publish(
          failureResultForJob(
            job,
            {
              code: 'worker_unavailable',
              category: 'unavailable',
              message: 'The inspection worker result exceeded its output bound.',
              details: { reason: 'oversized', limit_bytes: MAX_INSPECTION_RESULT_BYTES },
            },
            Date.now() - startedAt,
          ),
        ).catch(() => undefined);
      }
      log(result.status === 'ok' ? 'info' : 'warn', 'inspection_job_finished', {
        job_id: job.job_id,
        status: result.status,
        ...(result.status === 'ok' ? {} : { error_code: result.error.code }),
        duration_ms: Date.now() - startedAt,
        capture_bytes: result.status === 'ok' ? result.summary.capture_bytes : 0,
      });
    } catch {
      // Unexpected worker-side error: still clean the processing file below, never log content.
      log('error', 'inspection_job_supervisor_failed', { job_id: stem });
    } finally {
      clearInterval(watch);
      controllers.delete(stem);
      if (await ownsClaim()) await safeUnlink(processingPath).catch(() => undefined);
    }
  };

  try {
    while (true) {
      if (stopping) break;
      await dirs.check();
      if (Date.now() - lastSweepAt >= Math.min(60_000, Math.max(50, staleMs))) {
        lastSweepAt = Date.now();
        await recoverInspectionWorkspaces();
        await queueRetention(dirs, staleMs).catch(() => undefined);
      }

      if (stopping) break;

      // Backpressure: do not claim more work while uncollected results fill the outbox.
      const outbox = await sweepDir(dirs.outbox, staleMs);
      if (outbox.jobs >= MAX_INSPECTION_OUTBOX_JOBS || outbox.bytes >= MAX_INSPECTION_OUTBOX_BYTES) {
        if (options.once && active.size === 0) return;
        await sleep(200, true);
        continue;
      }

      let claimed = false;
      if (active.size < concurrency) {
        let names: string[];
        try {
          names = await readdir(dirs.inbox);
        } catch {
          names = [];
        }
        names = names
          .filter((name) => {
            if (!name.endsWith(JOB_SUFFIX) || name.startsWith('.')) return false;
            const stem = name.slice(0, -JOB_SUFFIX.length);
            return UUID_RE.test(stem);
          })
          .sort();
        for (const name of names) {
          if (stopping || active.size >= concurrency) break;
          const stem = name.slice(0, -JOB_SUFFIX.length);
          if (active.has(stem)) continue;
          const inboxPath = path.join(dirs.inbox, name);
          const processingPath = path.join(dirs.processing, name);
          let info;
          try {
            info = await lstat(inboxPath, { bigint: true });
          } catch {
            continue;
          }
          if (!info.isFile() || info.nlink !== 1n) {
            await safeUnlink(inboxPath).catch(() => undefined);
            continue;
          }
          // link is atomic and no-replace across consumers. Drop the inbox name
          // before the single-link ownership and bounded read checks below.
          try {
            await link(inboxPath, processingPath);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'ENOENT') continue;
            if (code !== 'EEXIST') throw error;
            await safeUnlink(inboxPath);
            continue;
          }
          await safeUnlink(inboxPath);
          const controller = new AbortController();
          if (stopping) controller.abort();
          controllers.set(stem, controller);
          const task = processClaimed(stem, processingPath, controller, info).finally(() => {
            active.delete(stem);
          });
          active.set(stem, task);
          claimed = true;
        }
      }

      if (claimed) continue;

      if (active.size === 0) {
        if (options.once) break;
        await sleep(200, true);
        continue;
      }
      // Jobs are running; poll briefly so cancellations/stop signals stay responsive.
      await Promise.race([
        sleep(50),
        ...Array.from(active.values()).map((task) => task.catch(() => undefined)),
      ]);
    }
  } finally {
    options.signal?.removeEventListener('abort', onStop);
    for (const controller of controllers.values()) controller.abort();
    await Promise.allSettled(Array.from(active.values()));
    await dirs.close();
    log('info', 'inspection_worker_queue_stopped', { queue_dir: options.root });
  }
  if (cleanupFailure) throw cleanupFailure;
}

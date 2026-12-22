/**
 * Server-side client for the offline visual inspection queue.
 *
 * The server never launches a browser. It validates a strict `InspectRenderPackage`, bounds
 * queue admission across server processes with fenced staging files, enforces global +
 * per-user + per-credential quotas, publishes UUID-named job files to a private volume, and
 * validates the worker result (schema, exact job identity, decoded image encoding/dimensions)
 * before deleting every transient queue file. Malformed/oversized jobs and unavailable or
 * misbehaving workers fail closed as typed unavailable results.
 */

import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { compactDecrypt, exportJWK, generateKeyPair } from 'jose';
import {
  INSPECTION_QUEUE_ENTRY,
  MAX_INSPECTION_RESULT_BYTES,
  MAX_INSPECTION_SEALED_RESULT_BYTES as MAX_SEALED_RESULT_BYTES,
  MAX_INSPECT_DEADLINE_MS,
  MAX_INSPECT_IMAGE_BYTES,
  MAX_INSPECT_IMAGE_PIXELS,
  MIN_INSPECT_JOB_DEADLINE_MS,
  openInspectionQueueDirs,
  readInspectionFile,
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
} from '@curio/shared';
import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { ServiceError } from './errors.js';

const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;

/** Hard queue bounds shared by all server replicas through the private queue volume. */
export const MAX_INSPECTION_QUEUE_JOBS = 32;
export const MAX_INSPECTION_QUEUE_BYTES = 128 * 1024 * 1024;
export const MAX_INSPECTION_JOB_BYTES = 96 * 1024 * 1024;
export { MAX_INSPECTION_RESULT_BYTES };
/** Per-user and per-credential in-flight quotas (queued + running). */
export const MAX_INSPECTION_JOBS_PER_USER = 8;
export const MAX_INSPECTION_JOBS_PER_CREDENTIAL = 4;
/** Server-side concurrency/backpressure limits while awaiting workers. */
export const MAX_INSPECTION_CONCURRENT_JOBS = 8;
export const MAX_INSPECTION_QUEUED_WAITERS = 16;
export const INSPECTION_RETRY_AFTER_SECONDS = 5;
export const DEFAULT_INSPECTION_WAIT_GRACE_MS = 8_000;
export const DEFAULT_INSPECTION_STALE_MS = 10 * 60_000;

type WorkerErrorReason =
  | 'timeout'
  | 'worker_crashed'
  | 'spawn_failed'
  | 'unreadable_result'
  | 'invalid_payload'
  | 'oversized'
  | 'queue_inspection_failed';

type ResultFailureReason = 'worker_crashed' | 'unreadable_result' | 'invalid_payload' | 'oversized';

interface FailureInit {
  code: InspectErrorCode;
  category: InspectErrorCategory;
  message: string;
  retryable?: boolean;
  details?: InspectErrorDetails;
}

export interface InspectionQueueLimits {
  maxJobs?: number | undefined;
  maxBytes?: number | undefined;
  maxJobsPerUser?: number | undefined;
  maxJobsPerCredential?: number | undefined;
  maxConcurrent?: number | undefined;
  maxQueuedWaiters?: number | undefined;
  waitTimeoutMs?: number | undefined;
  waitGraceMs?: number | undefined;
  staleMs?: number | undefined;
  admissionLockStaleMs?: number | undefined;
  pollMs?: number | undefined;
}

export interface InspectionQueuePrincipal {
  userId?: string | null | undefined;
  credentialId?: string | null | undefined;
}

export interface InspectionQueueActorLike {
  userId: string | null;
  tokenId?: string | null;
  sessionId?: string | null;
}

export interface InspectionQueueSubmitOptions {
  signal?: AbortSignal | undefined;
  principal?: InspectionQueuePrincipal | undefined;
  /** Convenience aliases used by service/MCP callers. */
  userId?: string | null | undefined;
  credentialId?: string | null | undefined;
  actor?: InspectionQueueActorLike | undefined;
  /** Total remaining request budget, including admission and result validation. */
  timeoutMs?: number | undefined;
}

export interface InspectionQueueDeps {
  config: AppConfig;
  logger?: Logger | undefined;
  queueLimits?: InspectionQueueLimits | undefined;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

type QueueDirs = Awaited<ReturnType<typeof openInspectionQueueDirs>>;
class QueueDeadline extends Error {}

function checkBudget(deadline: number, signal?: AbortSignal): void {
  if (signal?.aborted) throw new ServiceError(503, 'inspection_cancelled', 'The inspection request was cancelled.');
  if (Date.now() >= deadline) throw new QueueDeadline();
}

interface Retention {
  jobs: number;
  bytes: number;
}

const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => noopLogger,
};

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : fallback;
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

/** Build a schema-valid failure result for a validated package (never includes raw job content). */
export function inspectionFailureResult(
  job: InspectRenderPackage,
  failure: FailureInit,
  elapsedMs = 0,
): InspectFailureResult {
  const elapsed = Math.min(
    Math.max(0, Math.floor(elapsedMs)),
    job.options.deadline_ms,
    MAX_INSPECT_DEADLINE_MS,
  );
  const status = inspectFailureStatus(failure.code);
  const provenance = provenanceFor(job);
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
    diagnostics: emptyDiagnostics(),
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

function queueError(code: WorkerErrorReason, message: string, fields: Record<string, unknown> = {}): ServiceError {
  return new ServiceError(
    503,
    'inspection_queue_unavailable',
    `${message} (${code}). Retry shortly or ask the operator to check the inspection queue volume and its permissions.`,
    { reason: code, retry_after: INSPECTION_RETRY_AFTER_SECONDS, ...fields },
  );
}

function safePath(dir: string, name: string): string {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new Error('Unsafe inspection queue entry name.');
  }
  const full = path.join(dir, name);
  if (path.dirname(full) !== dir) throw new Error('Inspection queue entry escaped its directory.');
  return full;
}

async function unlinkSafe(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'EISDIR') throw error;
  }
}

async function readPrivateBounded(filePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | NO_FOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('Queue entry is not a private regular file.');
    if (info.size > maxBytes) {
      const error = new Error('Queue file exceeds its byte limit.');
      (error as NodeJS.ErrnoException).code = 'EMSGSIZE';
      (error as { observedBytes?: number }).observedBytes = info.size;
      throw error;
    }
    return await readInspectionFile(handle, info.size);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

interface AdmissionLock {
  staging: string;
  handle: FileHandle;
  release(): Promise<void>;
}

async function writeAtomicPrivate(
  dirs: QueueDirs, lock: AdmissionLock, finalPath: string, data: string, deadline: number, signal?: AbortSignal,
): Promise<void> {
  await lock.handle.writeFile(data, 'utf8');
  await lock.handle.sync();
  await dirs.check();
  checkBudget(deadline, signal);
  // The rename consumes the lease itself. If reclamation won the unlink race,
  // even a suspended owner with an open descriptor can no longer publish.
  await rename(lock.staging, finalPath);
}

async function sweepDir(dir: string, maxAgeMs: number, deadline: number, reserveReplies: boolean): Promise<Retention> {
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
    checkBudget(deadline);
    if (!INSPECTION_QUEUE_ENTRY.test(name)) continue;
    let full: string;
    try {
      full = safePath(dir, name);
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
      await unlinkSafe(full);
      continue;
    }
    if (!info.isFile()) continue;
    if (info.mtimeMs < cutoff) {
      await unlinkSafe(full);
      continue;
    }
    bytes += info.size;
    if (name.startsWith('.')) continue;
    jobs += 1;
    // The job itself holds the reservation through claim and result staging.
    // Count temporary files too, conservatively overcounting during handoff.
    if (reserveReplies && name.endsWith('.job.json')) bytes += MAX_SEALED_RESULT_BYTES;
  }
  return { jobs, bytes };
}

async function sweepPinned(dirs: QueueDirs, maxAgeMs: number, deadline: number, reserveReplies = false): Promise<Retention> {
  await dirs.check();
  // Scan in transfer order so a moving job cannot escape both counts.
  const inbox = await sweepDir(dirs.inbox, maxAgeMs, deadline, reserveReplies);
  const processing = await sweepDir(dirs.processing, maxAgeMs, deadline, reserveReplies);
  const outbox = await sweepDir(dirs.outbox, maxAgeMs, deadline, false);
  return {
    jobs: inbox.jobs + processing.jobs + outbox.jobs,
    bytes: inbox.bytes + processing.bytes + outbox.bytes,
  };
}

export async function sweepInspectionQueue(root: string, maxAgeMs: number): Promise<Retention> {
  let dirs: QueueDirs | undefined;
  try {
    dirs = await openInspectionQueueDirs(root);
    return await sweepPinned(dirs, maxAgeMs, Infinity);
  } catch (error) {
    throw queueError('queue_inspection_failed', 'The inspection queue directory could not be inspected.', {
      error_code: (error as NodeJS.ErrnoException).code ?? 'unknown',
    });
  } finally {
    await dirs?.close();
  }
}

async function validateResultImages(result: InspectResult): Promise<void> {
  if (result.status !== 'ok') return;
  let totalBytes = 0;
  let totalPixels = 0;
  for (const capture of result.captures) {
    totalPixels += capture.width * capture.height;
    if (totalPixels > MAX_INSPECT_IMAGE_PIXELS) throw new Error('capture pixel budget exceeded');
    totalBytes += capture.byte_length;
    if (totalBytes > MAX_INSPECT_IMAGE_BYTES) throw new Error('capture byte budget exceeded');
    const buffer = Buffer.from(capture.data_base64, 'base64');
    if (buffer.byteLength !== capture.byte_length) throw new Error('capture length mismatch');
    const image = sharp(buffer, { failOn: 'warning', limitInputPixels: capture.width * capture.height });
    const meta = await image.metadata();
    const expectedFormat = capture.mime === 'image/png' ? 'png' : 'jpeg';
    if (meta.format !== expectedFormat) throw new Error('capture encoding mismatch');
    if (meta.width !== capture.width || meta.height !== capture.height) {
      throw new Error('capture dimensions mismatch');
    }
    // Decode every scanline without decoder-side downsampling; retain one byte per pixel.
    await image.timeout({ seconds: 2 }).greyscale().raw().toBuffer();
  }
}

/** Validate a queue result document against schema, job identity and decoded image metadata. */
export async function validateInspectionQueueResult(
  text: string,
  expectedJobId: string,
): Promise<{ ok: true; result: InspectResult } | { ok: false; reason: ResultFailureReason }> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'unreadable_result' };
  }
  const parsed = inspectResultSchema.safeParse(json);
  if (!parsed.success) return { ok: false, reason: 'invalid_payload' };
  if (parsed.data.job_id !== expectedJobId) return { ok: false, reason: 'invalid_payload' };
  try {
    await validateResultImages(parsed.data);
  } catch {
    return { ok: false, reason: 'invalid_payload' };
  }
  return { ok: true, result: parsed.data };
}

/** Only the public half crosses the queue. Losing the request (including a server
 * restart) permanently discards access to any staged or snapshotted response. */
async function inspectionReplyChannel(jobId: string) {
  const { publicKey, privateKey } = await generateKeyPair('ECDH-ES', { crv: 'P-256', extractable: false });
  const resultKey = await exportJWK(publicKey);
  // Keep the final admission pin off-volume too: a rewritten queue digest must
  // not allow the worker's reply to be attributed to the original package.
  let jobDigest: string;
  return {
    serialize(job: InspectRenderPackage): string {
      try {
        const payload = JSON.stringify(job);
        jobDigest = createHash('sha256').update(payload).digest('hex');
        return `{"job":${payload},"job_sha256":"${jobDigest}","result_key":${JSON.stringify(resultKey)}}`;
      } catch {
        throw new ServiceError(400, 'invalid_request', 'Inspection job could not be serialized.');
      }
    },
    async open(sealed: string): Promise<string> {
      if (sealed.length > MAX_SEALED_RESULT_BYTES) throw new Error('Oversized inspection reply.');
      const { protectedHeader, plaintext } = await compactDecrypt(sealed, privateKey, {
        keyManagementAlgorithms: ['ECDH-ES'], contentEncryptionAlgorithms: ['A256GCM'],
      });
      if (protectedHeader.kid !== jobId || protectedHeader.job_sha256 !== jobDigest ||
          plaintext.byteLength > MAX_INSPECTION_RESULT_BYTES) {
        throw new Error('Invalid inspection reply.');
      }
      return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
    },
  };
}

/**
 * Server queue client. Construct once per server process and share across routes/services.
 */
export class InspectionQueueService {
  private readonly logger: Logger;
  private readonly maxJobs: number;
  private readonly maxBytes: number;
  private readonly maxJobsPerUser: number;
  private readonly maxJobsPerCredential: number;
  private readonly maxConcurrent: number;
  private readonly maxQueuedWaiters: number;
  private readonly waitTimeoutMs: number;
  private readonly waitGraceMs: number;
  private readonly staleMs: number;
  private readonly admissionLockStaleMs: number;
  private readonly pollMs: number;
  private readonly userActive = new Map<string, number>();
  private readonly credentialActive = new Map<string, number>();
  private activeSlots = 0;
  private readonly waiters: Waiter[] = [];

  constructor(private readonly deps: InspectionQueueDeps) {
    this.logger = deps.logger ?? noopLogger;
    const limits = deps.queueLimits ?? {};
    this.maxJobs = positiveLimit(limits.maxJobs, MAX_INSPECTION_QUEUE_JOBS);
    this.maxBytes = positiveLimit(limits.maxBytes, MAX_INSPECTION_QUEUE_BYTES);
    this.maxJobsPerUser = positiveLimit(limits.maxJobsPerUser, MAX_INSPECTION_JOBS_PER_USER);
    this.maxJobsPerCredential = positiveLimit(limits.maxJobsPerCredential, MAX_INSPECTION_JOBS_PER_CREDENTIAL);
    this.maxConcurrent = positiveLimit(limits.maxConcurrent, MAX_INSPECTION_CONCURRENT_JOBS);
    this.maxQueuedWaiters = typeof limits.maxQueuedWaiters === 'number' && limits.maxQueuedWaiters >= 0
      ? limits.maxQueuedWaiters
      : MAX_INSPECTION_QUEUED_WAITERS;
    this.waitTimeoutMs = positiveLimit(limits.waitTimeoutMs, 15_000);
    this.waitGraceMs =
      typeof limits.waitGraceMs === 'number' && limits.waitGraceMs >= 0
        ? limits.waitGraceMs
        : DEFAULT_INSPECTION_WAIT_GRACE_MS;
    this.staleMs = positiveLimit(limits.staleMs, DEFAULT_INSPECTION_STALE_MS);
    this.admissionLockStaleMs = positiveLimit(limits.admissionLockStaleMs, 10_000);
    this.pollMs = positiveLimit(limits.pollMs, 50);
  }

  get enabled(): boolean {
    return this.deps.config.INSPECTION_ENABLED === true;
  }

  /** Current in-flight quota counts (test/introspection helper). */
  quotas(): { users: Record<string, number>; credentials: Record<string, number> } {
    return {
      users: Object.fromEntries(this.userActive),
      credentials: Object.fromEntries(this.credentialActive),
    };
  }

  private principalFrom(options: InspectionQueueSubmitOptions): { userId: string | null; credentialId: string | null } {
    const actor = options.actor;
    const userId = options.userId ?? options.principal?.userId ?? actor?.userId ?? null;
    const credentialId =
      options.credentialId ??
      options.principal?.credentialId ??
      actor?.tokenId ??
      actor?.sessionId ??
      null;
    return { userId, credentialId };
  }

  private reserveQuotas(userId: string | null, credentialId: string | null): void {
    const userCount = userId ? (this.userActive.get(userId) ?? 0) : 0;
    const credentialCount = credentialId ? (this.credentialActive.get(credentialId) ?? 0) : 0;
    if (userId && userCount >= this.maxJobsPerUser) {
      throw new ServiceError(
        429,
        'rate_limited',
        `Too many visual inspections are already in progress for this user (limit ${this.maxJobsPerUser}). Wait for one to finish and retry.`,
        { scope: 'inspection_user', limit: this.maxJobsPerUser, active: userCount, retry_after: INSPECTION_RETRY_AFTER_SECONDS },
      );
    }
    if (credentialId && credentialCount >= this.maxJobsPerCredential) {
      throw new ServiceError(
        429,
        'rate_limited',
        `Too many visual inspections are already in progress for this credential (limit ${this.maxJobsPerCredential}). Wait for one to finish and retry.`,
        {
          scope: 'inspection_credential',
          limit: this.maxJobsPerCredential,
          active: credentialCount,
          retry_after: INSPECTION_RETRY_AFTER_SECONDS,
        },
      );
    }
    if (userId) this.userActive.set(userId, userCount + 1);
    if (credentialId) this.credentialActive.set(credentialId, credentialCount + 1);
  }

  private releaseQuotas(userId: string | null, credentialId: string | null): void {
    if (userId) {
      const next = (this.userActive.get(userId) ?? 1) - 1;
      if (next <= 0) this.userActive.delete(userId);
      else this.userActive.set(userId, next);
    }
    if (credentialId) {
      const next = (this.credentialActive.get(credentialId) ?? 1) - 1;
      if (next <= 0) this.credentialActive.delete(credentialId);
      else this.credentialActive.set(credentialId, next);
    }
  }

  private acquireSlot(deadline: number, signal?: AbortSignal): Promise<() => void> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(new QueueDeadline());
    if (signal?.aborted) {
      return Promise.reject(new ServiceError(503, 'inspection_cancelled', 'The inspection request was cancelled.'));
    }
    if (this.activeSlots < this.maxConcurrent) {
      this.activeSlots += 1;
      return Promise.resolve(this.slotReleaser());
    }
    if (this.waiters.length >= this.maxQueuedWaiters) {
      return Promise.reject(
        new ServiceError(
          503,
          'work_overloaded',
          `Visual inspection is at capacity on this instance (${this.activeSlots} of ${this.maxConcurrent} slots busy). Retry shortly.`,
          {
            lane: 'inspection',
            reason: 'queue_full',
            limit: this.maxConcurrent,
            queued_limit: this.maxQueuedWaiters,
            retry_after: INSPECTION_RETRY_AFTER_SECONDS,
          },
        ),
      );
    }
    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      const waiter: Waiter = {
        resolve: () => {
          if (settled) return;
          settled = true;
          clearTimeout(waiter.timer);
          signal?.removeEventListener('abort', onAbort);
          // The released slot transfers directly to this waiter.
          resolve(this.slotReleaser());
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(waiter.timer);
          signal?.removeEventListener('abort', onAbort);
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(error);
        },
        timer: setTimeout(() => {
          if (remaining <= this.waitTimeoutMs) return waiter.reject(new QueueDeadline());
          waiter.reject(
            new ServiceError(
              503,
              'work_overloaded',
              `Visual inspection waited ${this.waitTimeoutMs}ms for a free slot and was refused. Retry shortly.`,
              {
                lane: 'inspection',
                reason: 'queue_timeout',
                limit: this.maxConcurrent,
                wait_timeout_ms: this.waitTimeoutMs,
                retry_after: INSPECTION_RETRY_AFTER_SECONDS,
              },
            ),
          );
        }, Math.min(remaining, this.waitTimeoutMs)),
      };
      const onAbort = (): void => {
        waiter.reject(new ServiceError(503, 'inspection_cancelled', 'The inspection request was cancelled.'));
      };
      waiter.timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private slotReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next.resolve();
        return;
      }
      this.activeSlots = Math.max(0, this.activeSlots - 1);
    };
  }

  private async acquireAdmissionLock(dirs: QueueDirs, jobFile: string, requestDeadline: number, signal?: AbortSignal): Promise<AdmissionLock> {
    const deadline = Math.min(requestDeadline, Date.now() + Math.min(5_000, this.admissionLockStaleMs * 5));
    while (Date.now() < deadline) {
      checkBudget(requestDeadline, signal);
      // Announce before looking for competitors. Only a sole contender may start
      // accounting; later contenders must see its file until publication or eviction.
      // Keep abandoned stages in the existing private inbox sweep, not at volume root.
      const name = `.${jobFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      const staging = safePath(dirs.inbox, name);
      const handle = await open(staging, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NO_FOLLOW, 0o600);
      const release = async () => {
        await handle.close().catch(() => undefined);
        await unlinkSafe(staging).catch(() => undefined);
      };
      let acquired = false;
      try {
        let busy = false;
        const contenders = (await readdir(dirs.inbox)).filter((other) => other !== name &&
          INSPECTION_QUEUE_ENTRY.test(other) && /\.job\.json\.\d+\.[a-f0-9]{12}\.tmp$/.test(other));
        const legacy = safePath(dirs.root, '.admission.lock');
        for (const entry of [legacy, ...contenders.map((other) => safePath(dirs.inbox, other))]) {
          try {
            const info = await lstat(entry);
            if (info.mtimeMs >= Date.now() - this.admissionLockStaleMs) {
              busy = true;
              break;
            }
            // Legacy empty lock directories may remain after an upgrade.
            if (entry === legacy && info.isDirectory()) await rmdir(entry);
            else await unlink(entry);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        if (!busy && (await handle.stat()).nlink === 1) {
          acquired = true;
          return { staging, handle, release };
        }
      } finally {
        if (!acquired) await release();
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(deadline - Date.now(), 5 + Math.random() * 45));
        timer.unref?.();
      });
    }
    checkBudget(requestDeadline, signal);
    throw queueError('timeout', 'The inspection queue admission lock could not be acquired.');
  }

  private async runQueuedJob(
    job: InspectRenderPackage,
    options: InspectionQueueSubmitOptions,
    startedAt: number,
    deadline: number,
  ): Promise<InspectResult> {
    // Generate keys only for admitted jobs, inside the caller's time and concurrency bounds.
    const reply = await inspectionReplyChannel(job.job_id);
    checkBudget(deadline, options.signal);
    let serialized = reply.serialize(job);
    const serializedBytes = Buffer.byteLength(serialized, 'utf8');
    if (serializedBytes > MAX_INSPECTION_JOB_BYTES) {
      throw new ServiceError(
        413,
        'payload_too_large',
        `Inspection job is ${serializedBytes} bytes, exceeding the limit of ${MAX_INSPECTION_JOB_BYTES} bytes.`,
        { limit: MAX_INSPECTION_JOB_BYTES, observed: serializedBytes },
      );
    }
    let dirs: QueueDirs;
    try {
      dirs = await openInspectionQueueDirs(this.deps.config.INSPECTION_QUEUE_DIR);
    } catch (error) {
      throw queueError('queue_inspection_failed', 'The inspection queue directory could not be prepared.', {
        error_code: (error as NodeJS.ErrnoException).code ?? 'unknown',
      });
    }

    const jobFile = `${job.job_id}.job.json`;
    const resultFile = `${job.job_id}.result.json`;
    const inboxPath = safePath(dirs.inbox, jobFile);
    const processingPath = safePath(dirs.processing, jobFile);
    const outboxPath = safePath(dirs.outbox, resultFile);

    let lock: AdmissionLock | undefined;
    let published = false;
    try {
      lock = await this.acquireAdmissionLock(dirs, jobFile, deadline, options.signal);
      const retention = await sweepPinned(dirs, this.staleMs, deadline, true);
      // A second caller must never acquire withdrawal rights over a live UUID.
      for (const entry of [inboxPath, processingPath]) {
        try {
          await lstat(entry);
          throw queueError('invalid_payload', 'This inspection job is already queued.');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      checkBudget(deadline, options.signal);
      if (retention.jobs + 1 > this.maxJobs || retention.bytes + serializedBytes + MAX_SEALED_RESULT_BYTES > this.maxBytes) {
        throw new ServiceError(
          503,
          'work_overloaded',
          `Visual inspection queue is full (${retention.jobs} of ${this.maxJobs} jobs, ${retention.bytes} of ${this.maxBytes} bytes retained). Retry shortly.`,
          {
            lane: 'inspection',
            reason: 'queue_full',
            queue_jobs: retention.jobs,
            queue_bytes: retention.bytes,
            incoming_job_bytes: serializedBytes,
            incoming_reply_reservation: MAX_SEALED_RESULT_BYTES,
            job_limit: this.maxJobs,
            byte_limit: this.maxBytes,
            retry_after: INSPECTION_RETRY_AFTER_SECONDS,
          },
        );
      }
      try {
        const remaining = Math.floor(deadline - Date.now());
        if (remaining < MIN_INSPECT_JOB_DEADLINE_MS) throw new QueueDeadline();
        if (remaining < job.options.deadline_ms) {
          const reduced = inspectRenderPackageSchema.safeParse({
            ...job, options: { ...job.options, deadline_ms: remaining },
          });
          if (!reduced.success) throw new QueueDeadline();
          serialized = reply.serialize(reduced.data);
        }
        await writeAtomicPrivate(dirs, lock, inboxPath, serialized, deadline, options.signal);
        published = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOSPC' || code === 'EDQUOT' || code === 'EPERM' || code === 'EACCES' || code === 'EROFS') {
          throw queueError('queue_inspection_failed', 'The inspection job could not be published to the queue.', {
            error_code: code,
          });
        }
        throw error;
      } finally {
        await lock.release();
        lock = undefined;
      }

      let lastError: ResultFailureReason | undefined;
      while (Date.now() < deadline) {
        checkBudget(deadline, options.signal);
        await dirs.check();
        let resultText: string | undefined;
        try {
          const info = await lstat(outboxPath);
          if (!info.isFile() || info.nlink !== 1) {
            lastError = 'invalid_payload';
            break;
          }
          const buffer = await readPrivateBounded(outboxPath, MAX_SEALED_RESULT_BYTES);
          resultText = await reply.open(buffer.toString('utf8'));
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            // Not ready yet.
          } else if (code === 'EMSGSIZE') {
            lastError = 'oversized';
            break;
          } else if (code === 'ELOOP') {
            await unlinkSafe(outboxPath).catch(() => undefined);
            lastError = 'invalid_payload';
            break;
          } else if (code === 'EACCES' || code === 'EPERM' || code === 'EIO') {
            throw queueError('queue_inspection_failed', 'The inspection queue result could not be read.', {
              error_code: code,
            });
          } else {
            lastError = 'invalid_payload';
            break;
          }
        }
        if (resultText !== undefined) {
          const validated = await validateInspectionQueueResult(resultText, job.job_id);
          await dirs.check();
          checkBudget(deadline, options.signal);
          if (!validated.ok) {
            lastError = validated.reason;
            break;
          }
          this.logger.debug('inspection.job_finished', {
            job_id: job.job_id,
            status: validated.result.status,
            ...(validated.result.status === 'ok' ? {} : { error_code: validated.result.error.code }),
            duration_ms: Date.now() - startedAt,
          });
          return validated.result;
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, Math.min(this.pollMs, deadline - Date.now()));
          timer.unref?.();
        });
      }

      const elapsed = Math.max(0, Date.now() - startedAt);
      if (lastError !== undefined) {
        this.logger.warn('inspection.job_failed', {
          job_id: job.job_id,
          reason: lastError,
          duration_ms: elapsed,
        });
        const failure: FailureInit =
          lastError === 'oversized'
            ? {
                code: 'worker_unavailable',
                category: 'unavailable',
                message: `The inspection worker returned a result exceeding ${MAX_INSPECTION_RESULT_BYTES} bytes.`,
                details: { reason: 'oversized', limit_bytes: MAX_INSPECTION_RESULT_BYTES },
              }
            : {
                code: 'worker_unavailable',
                category: 'unavailable',
                message: 'The inspection worker returned an unreadable or invalid result.',
                details: {
                  reason: lastError === 'worker_crashed' ? 'worker_crashed' : lastError,
                },
              };
        return inspectionFailureResult(job, failure, elapsed);
      }

      throw new QueueDeadline();
    } catch (error) {
      if (error instanceof QueueDeadline || error instanceof ServiceError) throw error;
      throw queueError('queue_inspection_failed', 'The inspection queue directory could not be inspected.', {
        error_code: (error as NodeJS.ErrnoException).code ?? 'unknown',
      });
    } finally {
      if (lock) await lock.release().catch(() => undefined);
      if (published) {
        // Withdraw in transfer order. The worker checks the processing claim
        // after opening its result stage.
        await unlinkSafe(inboxPath).catch(() => undefined);
        await unlinkSafe(processingPath).catch(() => undefined);
        await unlinkSafe(safePath(dirs.outbox, `.${resultFile}.tmp`)).catch(() => undefined);
        await unlinkSafe(outboxPath).catch(() => undefined);
      }
      await dirs.close();
    }
  }

  /**
   * Validate, admit and execute one pinned inspection package through the offline worker.
   * Admission/quota/cancellation refusals throw `ServiceError`; per-job transport, timeout,
   * malformed-result and disabled-worker failures return a typed `unavailable` result.
   */
  async execute(jobInput: InspectRenderPackage, options: InspectionQueueSubmitOptions = {}): Promise<InspectResult> {
    const startedAt = Date.now();
    const parsed = inspectRenderPackageSchema.safeParse(jobInput);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const pathLabel = first?.path.join('.') || 'job';
      throw new ServiceError(400, 'invalid_request', `Invalid inspection job at ${pathLabel}: ${first?.message ?? 'malformed package'}.`);
    }
    const job = parsed.data;
    if (!this.enabled) {
      this.logger.debug('inspection.disabled', { job_id: job.job_id });
      return inspectionFailureResult(job, {
        code: 'worker_unavailable',
        category: 'unavailable',
        message: 'Visual inspection is disabled on this server (INSPECTION_ENABLED).',
        details: { reason: 'spawn_failed' },
      });
    }

    const { userId, credentialId } = this.principalFrom(options);
    this.reserveQuotas(userId, credentialId);
    const waitBudget = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
      ? Math.min(options.timeoutMs, MAX_INSPECT_DEADLINE_MS + this.waitGraceMs)
      : job.options.deadline_ms + this.waitGraceMs;
    const deadline = startedAt + waitBudget;
    let releaseSlot: (() => void) | undefined;
    try {
      releaseSlot = await this.acquireSlot(deadline, options.signal);
      checkBudget(deadline, options.signal);
      return await this.runQueuedJob(job, options, startedAt, deadline);
    } catch (error) {
      if (!(error instanceof QueueDeadline)) throw error;
      const elapsed = Math.max(0, Date.now() - startedAt);
      const limitMs = Math.max(1, Math.floor(Math.min(job.options.deadline_ms, waitBudget)));
      this.logger.warn('inspection.timeout', { job_id: job.job_id, limit_ms: limitMs, observed_ms: elapsed });
      return inspectionFailureResult(job, {
        code: 'worker_unavailable', category: 'unavailable', retryable: true,
        message: `Visual inspection did not finish within the job deadline (limit ${limitMs}ms, observed ${elapsed}ms).`,
        details: { reason: 'timeout', limit_ms: limitMs, observed_ms: elapsed },
      }, elapsed);
    } finally {
      releaseSlot?.();
      this.releaseQuotas(userId, credentialId);
    }
  }

  /** Alias for service callers that phrase work as running a package. */
  async run(job: InspectRenderPackage, options: InspectionQueueSubmitOptions = {}): Promise<InspectResult> {
    return this.execute(job, options);
  }

  /** Alias for callers that phrase work as submitting a package. */
  async submit(job: InspectRenderPackage, options: InspectionQueueSubmitOptions = {}): Promise<InspectResult> {
    return this.execute(job, options);
  }
}

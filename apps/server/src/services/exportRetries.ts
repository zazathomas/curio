/**
 * Durable, optional idempotency for single and bulk exports.
 *
 * An export is not a database mutation, so its replay record cannot commit in the same
 * transaction as the worker job. This service instead claims one durable job identity
 * (`idempotency_records` + a job UUID) before dispatching, pins the original inputs with the
 * claim, and finalizes the ready reference and the export audit row in one transaction. The
 * bytes themselves live in a bounded, permission-restricted spool file so a lost-response
 * retry never has to run the no-network worker again.
 *
 * A retry never re-dispatches an uncertain job. A claim that is still pending is awaited up to
 * the worker budget; after that — or when its spool file was swept — the caller gets a terminal
 * `export_result_unavailable`/`export_result_expired` error and must use a new key. Replays
 * always reauthorize the pinned inputs first, so a revoked grant, deleted version, or pruned
 * artifact can never release a stale download.
 */

import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { EXPORT_FORMATS, type ExportFormat } from '@curio/shared';
import type { Repo } from '../db/repo.js';
import type { AuditInput } from '../db/types.js';
import { getRequestId } from '../requestContext.js';
import { nextPrevHash, recordAudit as appendAuditRow } from './audit.js';
import { ServiceError, authenticationRequired, invalidRequest, payloadTooLarge } from './errors.js';
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_TTL_MS,
  idempotencyInputHash,
} from './idempotency.js';

/** Poll interval while a parallel retry waits for the winning job to finish. */
export const EXPORT_RETRY_POLL_MS = 50;
/** Hard ceiling on a replayed body; first attempts are already capped by MAX_DOWNLOAD_BYTES/worker I/O. */
export const MAX_EXPORT_RETRY_RESULT_BYTES = 512 * 1024 * 1024;
/** Extra slack after the worker wall-clock limit before a pending claim is declared uncertain. */
const PENDING_GRACE_MS = 5_000;
const RETRY_DIR_MODE = 0o700;
const RESULT_FILE_MODE = 0o600;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESULT_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.bin$/i;
const OPERATION_MAX_LENGTH = 64;

export type ExportRetryOperation = 'export.artifact' | 'export.bulk';

export interface ExportRetryRequest {
  principalId: string;
  operation: ExportRetryOperation;
  key?: string | null | undefined;
  /** Artifact slug for single exports, scope for bulk exports. Part of the input hash. */
  target?: string | null | undefined;
  /** Normalized request input, hashed only; never persisted. */
  input: unknown;
}

export interface ExportRetryOutput {
  filename: string;
  contentType: string;
  body: Uint8Array;
  format: ExportFormat;
  version: number;
}

export interface ExportRetryPreparation<P> {
  /** Value handed to `execute` (pinned versions, loaded policies, candidate rows). */
  context: P;
  /**
   * Content-free pinned inputs persisted with the claim (artifact ids, slugs, version, scope).
   * `authorizeReplay` receives these fields back before any bytes are released.
   */
  pin: Record<string, unknown>;
}

export interface ExportRetryExecution {
  output: ExportRetryOutput;
  /**
   * Audit row appended exactly once with the first successful execution. Omit for raw
   * downloads, which are audited by `ArtifactService.download` before this returns.
   */
  audit?: AuditInput | null | undefined;
  /** Additional content-free metadata for the replay reference (never bytes or credentials). */
  reference?: Record<string, unknown> | undefined;
}

export interface ExportRetryHooks<P> {
  /** Authorize and pin the original inputs. Runs before the claim, so refusals write no record. */
  prepare: () => Promise<ExportRetryPreparation<P>>;
  /** Run the conversion. Must not write the export audit row itself. */
  execute: (jobId: string, context: P) => Promise<ExportRetryExecution>;
  /** Reauthorize the pinned inputs before replaying stored bytes or a stored failure. */
  authorizeReplay: (reference: Record<string, unknown>) => Promise<void>;
}

export interface ExportRetryDeps {
  repo: Repo;
  /** Directory for bounded result spool files (0700; files 0600). */
  dir: () => string;
  /** Worker wall-clock limit, used to bound how long a pending claim is awaited. */
  workerTimeoutMs: number;
  /** Injectable clock for expiry tests. */
  now?: (() => number) | undefined;
}

interface Fingerprint {
  principalId: string;
  operation: string;
  key: string;
  inputHash: string;
  target: string | null;
}

interface StoredFailure {
  status: number;
  code: string;
  message: string;
  details: Record<string, unknown> | null;
}

interface ReadyReference {
  status: 'ready';
  jobId: string;
  resultFile: string;
  filename: string;
  contentType: string;
  format: ExportFormat;
  version: number;
  bytes: number;
  sha256: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizeKey(key: string | null | undefined): string | null {
  if (key === null || key === undefined) return null;
  const trimmed = key.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw invalidRequest(
      `Idempotency keys must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} characters (got ${trimmed.length}).`,
      { limit: IDEMPOTENCY_KEY_MAX_LENGTH, observed: trimmed.length },
    );
  }
  return trimmed;
}

function normalizeOperation(operation: string): string {
  const trimmed = operation.trim();
  if (trimmed.length === 0 || trimmed.length > OPERATION_MAX_LENGTH) {
    throw new ServiceError(500, 'idempotency_operation_invalid', 'Invalid internal idempotency operation.');
  }
  return trimmed;
}

function mismatch(operation: string): ServiceError {
  return new ServiceError(
    409,
    'idempotency_mismatch',
    'This idempotency key was already used for a different request. Retry with a new key.',
    { operation },
  );
}

function corrupt(): ServiceError {
  return new ServiceError(
    500,
    'idempotency_corrupt',
    'The stored export result could not be replayed. Retry with a new idempotency key.',
  );
}

function resultExpired(): ServiceError {
  return new ServiceError(
    410,
    'export_result_expired',
    'The stored export result is no longer available. Retry with a new idempotency key to export again.',
  );
}

function resultUnavailable(operation: string): ServiceError {
  return new ServiceError(
    410,
    'export_result_unavailable',
    'This export was interrupted before its result was stored. It will not be re-dispatched automatically; retry with a new idempotency key.',
    { operation },
  );
}

/** Only client-safe service errors are cached; internal failures are replaced by generic wording. */
function storedFailure(error: unknown): StoredFailure {
  if (error instanceof ServiceError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      details: error.details ?? null,
    };
  }
  return {
    status: 500,
    code: 'export_failed',
    message: 'The export failed unexpectedly. Retry with a new idempotency key.',
    details: null,
  };
}

function parseReference(referenceJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(referenceJson);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fall through */
  }
  throw corrupt();
}

function toReady(reference: Record<string, unknown>): ReadyReference {
  const jobId = reference.job_id;
  const resultFile = reference.result_file;
  const filename = reference.filename;
  const contentType = reference.content_type;
  const format = reference.format;
  const version = reference.version;
  const bytes = reference.bytes;
  const sha256 = reference.sha256;
  if (
    reference.status !== 'ready' ||
    typeof jobId !== 'string' ||
    !UUID_RE.test(jobId) ||
    typeof resultFile !== 'string' ||
    !RESULT_FILE_RE.test(resultFile) ||
    path.basename(resultFile) !== resultFile ||
    resultFile !== `${jobId}.bin` ||
    typeof filename !== 'string' ||
    filename.length === 0 ||
    typeof contentType !== 'string' ||
    contentType.length === 0 ||
    typeof format !== 'string' ||
    !(EXPORT_FORMATS as readonly string[]).includes(format) ||
    typeof version !== 'number' ||
    !Number.isInteger(version) ||
    version < 0 ||
    typeof bytes !== 'number' ||
    !Number.isInteger(bytes) ||
    bytes < 0 ||
    bytes > MAX_EXPORT_RETRY_RESULT_BYTES ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(sha256)
  ) {
    throw corrupt();
  }
  return {
    status: 'ready',
    jobId,
    resultFile,
    filename,
    contentType,
    format: format as ExportFormat,
    version,
    bytes,
    sha256,
  };
}

function toFailure(reference: Record<string, unknown>): StoredFailure {
  const error = reference.error;
  if (error === null || typeof error !== 'object' || Array.isArray(error)) throw corrupt();
  const record = error as Record<string, unknown>;
  if (
    typeof record.status !== 'number' ||
    !Number.isInteger(record.status) ||
    record.status < 400 ||
    record.status > 599 ||
    typeof record.code !== 'string' ||
    record.code.length === 0 ||
    typeof record.message !== 'string' ||
    record.message.length === 0
  ) {
    throw corrupt();
  }
  const details =
    record.details !== null && typeof record.details === 'object' && !Array.isArray(record.details)
      ? (record.details as Record<string, unknown>)
      : null;
  return { status: record.status, code: record.code, message: record.message, details };
}

/**
 * Coordinates durable job claims, bounded result files, and atomic ready-reference/audit
 * finalization for both single and bulk exports.
 */
export class ExportRetries {
  constructor(private readonly deps: ExportRetryDeps) {}

  private get repo(): Repo {
    return this.deps.repo;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  async run<P>(request: ExportRetryRequest, hooks: ExportRetryHooks<P>): Promise<ExportRetryOutput> {
    const key = normalizeKey(request.key);
    if (!key) {
      const prepared = await hooks.prepare();
      const execution = await hooks.execute(randomUUID(), prepared.context);
      if (execution.audit) await this.recordAudit(execution.audit);
      return execution.output;
    }
    if (!request.principalId) throw authenticationRequired();

    const operation = normalizeOperation(request.operation);
    const target = typeof request.target === 'string' && request.target.trim() ? request.target.trim() : null;
    const inputHash = idempotencyInputHash(operation, target, request.input);
    const fingerprint: Fingerprint = { principalId: request.principalId, operation, key, inputHash, target };

    for (;;) {
      const record = await this.repo.findIdempotencyRecord(fingerprint.principalId, operation, key);
      if (!record) {
        // Authorize and pin before claiming so a refusal never leaves a replay record behind.
        const prepared = await hooks.prepare();
        await this.ensureDir();
        const jobId = randomUUID();
        const claimed = await this.claim(fingerprint, jobId, prepared.pin);
        if (!claimed) continue;
        return this.executeClaimed(fingerprint, jobId, prepared.context, hooks);
      }

      const now = this.now();
      if (record.expiresAt <= now) {
        const removed = await this.repo.deleteExpiredIdempotencyRecord(
          fingerprint.principalId,
          operation,
          key,
          now,
        );
        if (removed === 0) continue;
        await this.removeStoredResult(record.referenceJson);
        continue;
      }
      if (record.inputHash !== inputHash) throw mismatch(operation);

      const reference = parseReference(record.referenceJson);
      if (reference.status === 'ready') return this.replayReady(reference, hooks);
      if (reference.status === 'failed') {
        await hooks.authorizeReplay(reference);
        const failure = toFailure(reference);
        throw new ServiceError(failure.status, failure.code, failure.message, failure.details ?? undefined);
      }
      if (reference.status !== 'pending') throw corrupt();

      // Never dispatch a second worker for a claim that is already in flight. A parallel
      // retry polls for the winner; an interrupted claim becomes a terminal error.
      const deadline = record.createdAt + this.deps.workerTimeoutMs + PENDING_GRACE_MS;
      if (this.now() >= deadline) throw resultUnavailable(operation);
      await sleep(EXPORT_RETRY_POLL_MS);
    }
  }

  /** Insert the claim atomically; a racing retry that loses returns false and re-reads the winner. */
  private async claim(fingerprint: Fingerprint, jobId: string, pin: Record<string, unknown>): Promise<boolean> {
    const now = this.now();
    return this.repo.transaction(async (tx) => {
      // Opportunistic maintenance, matching the shared idempotency primitive.
      await tx.deleteExpiredIdempotencyRecords(now);
      return tx.insertIdempotencyRecord({
        principalId: fingerprint.principalId,
        operation: fingerprint.operation,
        key: fingerprint.key,
        inputHash: fingerprint.inputHash,
        target: fingerprint.target,
        referenceJson: JSON.stringify({ status: 'pending', job_id: jobId, ...pin }),
        createdAt: now,
        expiresAt: now + IDEMPOTENCY_TTL_MS,
      });
    });
  }

  private async executeClaimed<P>(
    fingerprint: Fingerprint,
    jobId: string,
    context: P,
    hooks: ExportRetryHooks<P>,
  ): Promise<ExportRetryOutput> {
    let execution: ExportRetryExecution;
    try {
      execution = await hooks.execute(jobId, context);
    } catch (error) {
      await this.markFailed(fingerprint, jobId, storedFailure(error));
      throw error;
    }

    const body = execution.output.body;
    if (body.byteLength > MAX_EXPORT_RETRY_RESULT_BYTES) {
      const error = payloadTooLarge(
        `Export is ${body.byteLength} bytes, exceeding the replay spool limit of ${MAX_EXPORT_RETRY_RESULT_BYTES} bytes.`,
        { limit: MAX_EXPORT_RETRY_RESULT_BYTES, observed: body.byteLength },
      );
      await this.markFailed(fingerprint, jobId, storedFailure(error));
      throw error;
    }
    const resultFile = `${jobId}.bin`;
    try {
      await this.writeResult(resultFile, body);
      const reference = {
        status: 'ready',
        result_file: resultFile,
        filename: execution.output.filename,
        content_type: execution.output.contentType,
        format: execution.output.format,
        version: execution.output.version,
        bytes: body.byteLength,
        sha256: sha256Hex(body),
        ...(execution.reference ?? {}),
      };
      const finalized = await this.finalize(fingerprint, jobId, reference, execution.audit ?? null);
      if (!finalized) throw corrupt();
    } catch (error) {
      await rm(this.resultPath(resultFile), { force: true }).catch(() => undefined);
      await this.markFailed(fingerprint, jobId, storedFailure(error));
      throw error;
    }
    return execution.output;
  }

  /**
   * Atomically flip the pending claim to ready and append its audit row. The row lock (Postgres)
   * or BEGIN IMMEDIATE (SQLite) makes a concurrent finalizer observe the ready state instead of
   * writing a second audit row.
   */
  private async finalize(
    fingerprint: Fingerprint,
    jobId: string,
    reference: Record<string, unknown>,
    audit: AuditInput | null,
  ): Promise<boolean> {
    return this.repo.transaction(async (tx) => {
      await this.lockClaim(tx, fingerprint);
      const record = await tx.findIdempotencyRecord(
        fingerprint.principalId,
        fingerprint.operation,
        fingerprint.key,
      );
      if (!record || record.expiresAt <= this.now()) return false;
      const current = parseReference(record.referenceJson);
      if (current.status !== 'pending' || current.job_id !== jobId) return false;
      const ready = { ...current, ...reference };
      // The claim already names the job; keep that identity even if a caller-supplied
      // reference tried to replace it.
      ready.job_id = jobId;
      if (audit) await this.appendAudit(tx, audit);
      await tx.setIdempotencyRecordReference(
        fingerprint.principalId,
        fingerprint.operation,
        fingerprint.key,
        JSON.stringify(ready),
      );
      return true;
    });
  }

  private async markFailed(fingerprint: Fingerprint, jobId: string, failure: StoredFailure): Promise<void> {
    try {
      await this.repo.transaction(async (tx) => {
        await this.lockClaim(tx, fingerprint);
        const record = await tx.findIdempotencyRecord(
          fingerprint.principalId,
          fingerprint.operation,
          fingerprint.key,
        );
        if (!record || record.expiresAt <= this.now()) return;
        const current = parseReference(record.referenceJson);
        if (current.status !== 'pending' || current.job_id !== jobId) return;
        await tx.setIdempotencyRecordReference(
          fingerprint.principalId,
          fingerprint.operation,
          fingerprint.key,
          JSON.stringify({ ...current, status: 'failed', error: failure }),
        );
      });
    } catch {
      // The original conversion error is more useful than a bookkeeping failure.
    }
  }

  private async lockClaim(tx: Repo, fingerprint: Fingerprint): Promise<void> {
    const lock = tx.dialect === 'postgres' ? sql` FOR UPDATE` : sql``;
    await tx.query.get(
      sql`SELECT idempotency_key FROM idempotency_records
        WHERE principal_id = ${fingerprint.principalId}
          AND operation = ${fingerprint.operation}
          AND idempotency_key = ${fingerprint.key}${lock}`,
    );
  }

  private async replayReady<P>(
    reference: Record<string, unknown>,
    hooks: ExportRetryHooks<P>,
  ): Promise<ExportRetryOutput> {
    const ready = toReady(reference);
    // Fresh authorization first: never read or release the stored body for a revoked caller.
    await hooks.authorizeReplay(reference);
    const body = await this.readResult(ready);
    return {
      filename: ready.filename,
      contentType: ready.contentType,
      body,
      format: ready.format,
      version: ready.version,
    };
  }

  private async readResult(ready: ReadyReference): Promise<Uint8Array> {
    const file = this.resultPath(ready.resultFile);
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size !== ready.bytes || info.size > MAX_EXPORT_RETRY_RESULT_BYTES) {
        throw resultExpired();
      }
      const body = new Uint8Array(await readFile(file));
      if (body.byteLength !== ready.bytes || sha256Hex(body) !== ready.sha256) throw resultExpired();
      return body;
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw resultExpired();
    }
  }

  private resultPath(resultFile: string): string {
    if (!RESULT_FILE_RE.test(resultFile) || path.basename(resultFile) !== resultFile) throw corrupt();
    return path.join(this.deps.dir(), resultFile);
  }

  private async ensureDir(): Promise<void> {
    const dir = this.deps.dir();
    try {
      await mkdir(dir, { recursive: true, mode: RETRY_DIR_MODE });
      // mkdir does not tighten an existing directory; result files must never be listable by peers.
      await chmod(dir, RETRY_DIR_MODE).catch(() => undefined);
    } catch {
      throw new ServiceError(
        503,
        'export_retry_unavailable',
        'Idempotent exports are unavailable because the export retry spool directory cannot be created. Retry without an idempotency key or ask the operator to check the export queue volume.',
      );
    }
  }

  private async writeResult(resultFile: string, body: Uint8Array): Promise<void> {
    await this.ensureDir();
    await this.sweep();
    const destination = this.resultPath(resultFile);
    const temporary = path.join(this.deps.dir(), `.${resultFile}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, body, { mode: RESULT_FILE_MODE, flag: 'wx' });
      await rename(temporary, destination);
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw new ServiceError(
        503,
        'export_retry_unavailable',
        'The export completed but its result could not be stored for idempotent replay. Retry without an idempotency key or ask the operator to check the export queue volume.',
      );
    }
  }

  /** Bounded lifecycle: drop spool files past the 24-hour idempotency window on each write. */
  private async sweep(): Promise<void> {
    const dir = this.deps.dir();
    const cutoff = this.now() - IDEMPOTENCY_TTL_MS;
    const entries = await readdir(dir).catch(() => [] as string[]);
    for (const name of entries) {
      const full = path.join(dir, name);
      try {
        const info = await stat(full);
        if (info.isFile() && info.mtimeMs < cutoff) await rm(full, { force: true }).catch(() => undefined);
      } catch {
        // Removed concurrently.
      }
    }
  }

  private async removeStoredResult(referenceJson: string): Promise<void> {
    try {
      const reference = parseReference(referenceJson);
      if (reference.status !== 'ready' || typeof reference.result_file !== 'string') return;
      await rm(this.resultPath(reference.result_file), { force: true }).catch(() => undefined);
    } catch {
      // A corrupt reference has no safe file path to remove; the sweep handles orphans.
    }
  }

  private async recordAudit(input: AuditInput): Promise<void> {
    // Non-keyed exports keep the pre-idempotency behavior: one audit row after the export.
    await appendAuditRow(this.repo, input);
  }

  private async appendAudit(tx: Repo, input: AuditInput): Promise<void> {
    const requestId = getRequestId();
    const details =
      requestId && (input.details === undefined || input.details === null || !('request_id' in input.details))
        ? { ...(input.details ?? {}), request_id: requestId }
        : input.details;
    await tx.acquireChainLock(tx);
    const head = await tx.latestAudit();
    await tx.insertAuditRaw({ ...input, details, prevHash: nextPrevHash(head) });
  }
}

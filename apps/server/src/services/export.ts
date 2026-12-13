/**
 * Export orchestration (EX-2, EX-3).
 *
 * Conversions run in the sandboxed export worker (stdin/stdout subprocess or a filesystem
 * queue consumed by a `network_mode: none` container). The worker has hard wall-clock and
 * heap limits, never touches the network, and every exported artifact is audited.
 */

import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXPORT_MIME_TYPES,
  MIME,
  pdfExportOptionsSchema,
  type ExportArtifactPayload,
  type ExportAssetPayload,
  type ExportFormat,
  type ExportJob,
  type ExportResultMessage,
  type PdfExportOptions,
  maxRole,
  type Role,
} from '@curio/shared';
import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { ArtifactVersion, AuditInput } from '../db/types.js';
import {
  MAX_VERSION_REF_LOOKUP,
  type ArtifactSummaryRow,
  type Repo,
  type VersionRef,
} from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { AssetStore } from './assetStore.js';
import { ServiceError, accessDenied, invalidRequest, payloadTooLarge } from './errors.js';
import type { PolicyService, PolicyValues } from './policy.js';
import {
  assertCan,
  folderRoleMap,
  groupIdsForActor,
  loadVersion,
  resolveAccess,
  type Access,
} from './sharing.js';
import type { ArtifactService } from './artifacts.js';
import { ExportRetries, type ExportRetryExecution } from './exportRetries.js';
import { buildStandaloneHtml, sanitizeRenderedHtmlSnapshot } from './standaloneHtml.js';
import { WorkLaneGate } from './workLimits.js';

export const MAX_BULK_ARTIFACTS = 200;
export const MAX_BULK_RAW_BYTES = 64 * 1024 * 1024;
/** Listing page size for bulk exports; the repository never returns more than 100 rows per page. */
const BULK_EXPORT_PAGE_SIZE = 100;
/**
 * Exact version pairs resolved per statement. A bulk export reads its pinned versions in
 * bounded chunks in candidate order, so SQL work grows by chunk rather than by the size of
 * the library, and no statement exceeds the repository's parameter cap.
 */
export const BULK_VERSION_CHUNK = MAX_VERSION_REF_LOOKUP;
/**
 * Payload bytes one batched version read may retain. Small versions still batch up to
 * `BULK_VERSION_CHUNK` pairs, while a version whose stored payload alone exceeds this budget
 * is read by itself, so peak retained bytes stay near the budget instead of scaling with the
 * number of rows in a chunk.
 */
export const MAX_BULK_PAYLOAD_READ_BYTES = 8 * 1024 * 1024;
/** Total bytes of clean uploaded assets inlined into one export; larger blobs are skipped, never fatal. */
export const MAX_EXPORT_ASSET_BYTES = 16 * 1024 * 1024;
const MAX_STDIO_BYTES = 512 * 1024 * 1024;
const MAX_STDERR_LOG_CHARS = 1_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPORT_RETRY_AFTER_SECONDS = 5;
/** Hard cap on jobs waiting in the filesystem queue before submission is refused. */
export const MAX_EXPORT_QUEUE_JOBS = 64;
/** Hard cap on bytes retained by queue/outbox files; stale entries are swept before this is enforced. */
export const MAX_EXPORT_QUEUE_BYTES = 256 * 1024 * 1024;

type WorkerFailureReason = 'timeout' | 'worker_crashed' | 'spawn_failed' | 'unreadable_result';

/** A worker transport failure (as opposed to a conversion result), mapped to a client-safe error by `runWorker`. */
class WorkerFailure extends Error {
  constructor(
    readonly reason: WorkerFailureReason,
    /** Raw diagnostics for the server log only; never sent to clients. */
    readonly diagnostics: Record<string, unknown>,
    message: string,
  ) {
    super(message);
    this.name = 'WorkerFailure';
  }
}

function isExportResultMessage(value: unknown): value is ExportResultMessage {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.job_id !== 'string') return false;
  if (record.ok === true) {
    return typeof record.filename === 'string' && typeof record.mime === 'string' && typeof record.data_base64 === 'string';
  }
  return record.ok === false && typeof record.error === 'string' && typeof record.message === 'string';
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseWorkerResult(text: string): ExportResultMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!isExportResultMessage(parsed)) {
    throw new WorkerFailure('unreadable_result', { result_chars: text.length }, 'Export worker returned an unreadable result.');
  }
  return parsed;
}

/** Client-safe wording per failure reason; never includes worker stderr, stacks, or artifact content. */
function failureMessage(job: ExportJob, reason: string, details: Record<string, unknown>): string {
  const label = `${job.format.toUpperCase()} export`;
  switch (reason) {
    case 'renderer_crashed': {
      const limit =
        typeof details.memory_limit_mb === 'number'
          ? `${details.memory_limit_mb} MB, EXPORT_WORKER_MAX_MEMORY_MB`
          : 'EXPORT_WORKER_MAX_MEMORY_MB';
      return `${label} failed because the Chromium renderer crashed, most likely by exceeding the worker memory limit (${limit}). Export a smaller artifact or ask the operator to raise the limit.`;
    }
    case 'renderer_failed': {
      // Only PDF and PNG go through Chromium, so the wording names what it was asked to do.
      const action = job.format === 'pdf' ? 'print the document' : 'render the document';
      return `${label} failed because Chromium could not ${action}; it may be too large or complex to lay out. Simplify the document or choose a different export format.`;
    }
    case 'worker_crashed': {
      const exit = typeof details.exit === 'string' ? ` (${details.exit})` : '';
      // Signals (SIGKILL from the kernel OOM killer) point at the heap limit; a plain exit code is a worker bug.
      const oom = String(details.exit).startsWith('signal')
        ? ', most likely by exceeding the worker memory limit (EXPORT_WORKER_MAX_MEMORY_MB)'
        : '';
      return `${label} failed because the export worker exited unexpectedly${exit}${oom}. Export a smaller artifact or ask the operator to check the worker logs.`;
    }
    case 'spawn_failed':
      return `${label} failed because the export worker could not be started. Ask the operator to check the worker configuration (EXPORT_WORKER_ENTRY).`;
    case 'unreadable_result':
      return `${label} failed because the export worker returned an unreadable result. Retry the export or ask the operator to check the worker logs.`;
    default:
      return `${label} failed in the export worker. Retry the export or choose a different format.`;
  }
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

export interface ExportQueueRetention {
  jobs: number;
  bytes: number;
}

/**
 * Sweep one queue directory past the worker budget and report what remains. Bounds both the
 * number of retained jobs and their bytes, so a stuck consumer cannot grow the spool forever.
 */
function queueInspectionFailed(dir: string, error: unknown): ServiceError {
  const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
  return new ServiceError(
    503,
    'export_queue_unavailable',
    `The export queue directory could not be inspected (${code}). Retry the export shortly or ask the operator to check the export queue volume and its permissions.`,
    { reason: 'queue_inspection_failed', retry_after: EXPORT_RETRY_AFTER_SECONDS },
  );
}

export async function sweepExportQueue(dir: string, maxAgeMs: number): Promise<ExportQueueRetention> {
  const cutoff = Date.now() - maxAgeMs;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    // A missing queue directory is simply empty; any other failure is unsafe to ignore.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { jobs: 0, bytes: 0 };
    throw queueInspectionFailed(dir, error);
  }
  let jobs = 0;
  let bytes = 0;
  for (const name of entries) {
    const full = path.join(dir, name);
    let info;
    try {
      info = await stat(full);
    } catch (error) {
      // The entry disappeared between readdir and stat; anything else must fail closed.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw queueInspectionFailed(full, error);
    }
    if (!info.isFile()) continue;
    if (info.mtimeMs < cutoff) {
      try {
        await rm(full, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw queueInspectionFailed(full, error);
      }
      continue;
    }
    jobs += 1;
    bytes += info.size;
  }
  return { jobs, bytes };
}

export interface ExportServiceDeps {
  repo: Repo;
  policy: PolicyService;
  config: AppConfig;
  logger: Logger;
  artifacts: ArtifactService;
  /** Blob backend for the clean uploaded assets inlined into exports (defaults to `ASSETS_DIR`). */
  assetStore?: AssetStore;
  /** Vendor bundle directory for standalone HTML exports; resolved per export so tests can swap it. */
  vendorDir?: () => string;
  /** Durable spool for idempotent export results; defaults to `<EXPORT_QUEUE_DIR>/retries`. */
  retryDir?: () => string;
  /** Admission gate for the whole export (preparation through worker completion); wired at composition. */
  gate?: WorkLaneGate | undefined;
  /** Test/staging seam for queue retention bounds; defaults to the exported constants. */
  queueLimits?: { maxJobs?: number; maxBytes?: number } | undefined;
}

export interface ExportArtifactOptions {
  format: ExportFormat;
  version?: number | undefined;
  /** Visual-fidelity layout options forwarded to the worker for `pdf`. */
  pdf?: PdfExportOptions | undefined;
  /** Script-stripped DOM snapshot from the web viewer, required for headless React PDF/PNG exports. */
  renderedHtml?: string | undefined;
}

export interface ExportOutput {
  filename: string;
  contentType: string;
  body: Uint8Array;
  format: ExportFormat;
  version: number;
}

/** Inputs pinned before an idempotent export is claimed; the worker only ever sees these. */
type PreparedArtifactExport =
  | {
      mode: 'raw';
      access: Access;
      policy: PolicyValues;
      versionNumber: number;
    }
  | {
      mode: 'html';
      access: Access;
      policy: PolicyValues;
      versionNumber: number;
      version: ArtifactVersion;
    }
  | {
      mode: 'worker';
      access: Access;
      policy: PolicyValues;
      versionNumber: number;
      version: ArtifactVersion;
      format: Exclude<ExportFormat, 'raw' | 'html'>;
      pdf: PdfExportOptions | undefined;
      snapshot: string | undefined;
    };

interface PreparedBulkExport {
  scope: 'mine' | 'shared';
  artifacts: ExportArtifactPayload[];
  includedIds: Set<string>;
}

function payloadFor(version: Pick<ArtifactVersion, 'title' | 'type' | 'version' | 'language' | 'content' | 'files'>, slug: string): ExportArtifactPayload {
  return {
    slug,
    title: version.title,
    type: version.type,
    version: version.version,
    language: version.language,
    content: version.content,
    files: version.files,
  };
}

/** Identity of one exact `(artifact, version)` pair; artifact ids are UUIDs, so `:` is unambiguous. */
function versionRefKey(artifactId: string, version: number): string {
  return `${artifactId}:${version}`;
}

/**
 * Split accepted versions into payload fetches that are pair- and byte-bounded. Small
 * versions batch up to `BULK_VERSION_CHUNK` pairs; a row larger than the read budget is
 * fetched alone, so evaluating the cumulative byte cap never requires materializing a whole
 * chunk of large payloads first. Order is preserved, so the caller can append payloads in
 * candidate order.
 */
export function planVersionReadGroups<T extends { ref: VersionRef; byteSize: number }>(
  entries: readonly T[],
): T[][] {
  const groups: T[][] = [];
  let group: T[] = [];
  let groupBytes = 0;
  for (const entry of entries) {
    const overBudget = group.length > 0 && groupBytes + entry.byteSize > MAX_BULK_PAYLOAD_READ_BYTES;
    if (group.length >= BULK_VERSION_CHUNK || overBudget) {
      groups.push(group);
      group = [];
      groupBytes = 0;
    }
    group.push(entry);
    groupBytes += entry.byteSize;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/** Whether the caller may download a shared artifact under `role`; a refusal is a silent skip, never an error. */
function canDownload(item: ArtifactSummaryRow, role: Role | null, policy: PolicyValues): boolean {
  try {
    assertCan({ artifact: item, role, anonymous: false, viaPublicLink: false, grant: null }, 'download', policy);
    return true;
  } catch {
    return false;
  }
}

/** Default vendor bundle directory (`apps/server/vendor`, or `VENDOR_DIR` in container images). */
function defaultVendorDir(): string {
  return process.env.VENDOR_DIR ?? fileURLToPath(new URL('../../vendor', import.meta.url));
}

/** The service boundary re-validates layout options so REST and MCP cannot drift (AI-8). */
function parsePdfOptions(value: PdfExportOptions | undefined): PdfExportOptions | undefined {
  if (value === undefined) return undefined;
  const parsed = pdfExportOptionsSchema.safeParse(value);
  if (!parsed.success) {
    throw invalidRequest(
      'Invalid pdf export options. Allowed: layout (auto, continuous, paginated), page_size (A4, Letter), orientation (portrait, landscape), media (auto, screen, print).',
      { issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })) },
    );
  }
  return parsed.data;
}

export class ExportService {
  private readonly assetStore: AssetStore | undefined;
  private readonly retries: ExportRetries;
  private readonly gate: WorkLaneGate;
  private readonly maxQueueJobs: number;
  private readonly maxQueueBytes: number;
  /** Serializes the per-instance capacity check + job publish so concurrent submitters cannot race. */
  private queueSubmission: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ExportServiceDeps) {
    this.assetStore = deps.assetStore;
    this.gate = deps.gate ?? WorkLaneGate.create('export');
    this.maxQueueJobs = deps.queueLimits?.maxJobs ?? MAX_EXPORT_QUEUE_JOBS;
    this.maxQueueBytes = deps.queueLimits?.maxBytes ?? MAX_EXPORT_QUEUE_BYTES;
    this.retries = new ExportRetries({
      repo: deps.repo,
      dir: () => deps.retryDir?.() ?? path.join(deps.config.EXPORT_QUEUE_DIR, 'retries'),
      workerTimeoutMs: deps.config.EXPORT_WORKER_TIMEOUT_MS,
    });
  }

  private get config(): AppConfig {
    return this.deps.config;
  }

  private vendorDir(): string {
    return this.deps.vendorDir?.() ?? defaultVendorDir();
  }

  /**
   * Uploaded assets that may leave the server with an export (CM-7): only rows whose scan
   * state is `clean`, keyed by asset id. Missing or oversized blobs are skipped so one bad
   * asset never fails an export; non-clean assets are never read from the store at all.
   */
  async loadCleanAssets(artifactId: string): Promise<Record<string, ExportAssetPayload>> {
    const assets: Record<string, ExportAssetPayload> = {};
    if (!this.assetStore) return assets;
    let total = 0;
    for (const asset of await this.deps.repo.listAssets(artifactId)) {
      if (asset.scanState !== 'clean') continue;
      if (asset.bytes > MAX_EXPORT_ASSET_BYTES) continue;
      try {
        const bytes = await this.assetStore.get(asset.sha256);
        if (total + bytes.byteLength > MAX_EXPORT_ASSET_BYTES) continue;
        total += bytes.byteLength;
        assets[asset.id] = { mime: asset.mime, data_base64: Buffer.from(bytes).toString('base64') };
      } catch {
        this.deps.logger.warn('export.asset_skipped', { asset_id: asset.id, reason: 'unreadable' });
      }
    }
    return assets;
  }

  /** One `artifact.exported` audit row per successful export, naming the format, size and snapshot use. */
  private exportAuditInput(
    access: Access,
    actor: Actor,
    slug: string,
    version: number,
    format: ExportFormat,
    bytes: number,
    extra: Record<string, unknown>,
  ): AuditInput {
    return {
      ts: Date.now(),
      actorType: access.anonymous ? 'anonymous' : actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.exported',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        format,
        version,
        bytes,
        public_link: access.viaPublicLink,
        client: actor.clientName,
        ...extra,
      },
    };
  }

  /** AI-3: an artifact-scoped credential may only export a slug on its allowlist. */
  private assertArtifactScope(actor: Actor, slug: string): void {
    if (!actor.artifactScope) return;
    if (actor.artifactScope.includes(slug)) return;
    throw new ServiceError(
      403,
      'artifact_scope_violation',
      `This token is scoped to ${actor.artifactScope.join(', ')} and cannot access "${slug}".`,
      { allowed: actor.artifactScope },
    );
  }

  /** Where the worker entry lives (workspace source in dev, deployed dist in containers). */
  workerEntry(): string {
    const override = this.config.EXPORT_WORKER_ENTRY;
    if (override) return override;
    if (this.config.NODE_ENV === 'production') return '/app/export-worker/dist/index.js';
    return path.resolve(process.cwd(), 'apps/export-worker/src/index.ts');
  }

  private workerEnv(): NodeJS.ProcessEnv {
    return {
      NODE_ENV: this.config.NODE_ENV,
      PATH: process.env.PATH ?? '',
      ...(this.config.CHROMIUM_PATH ? { CHROMIUM_PATH: this.config.CHROMIUM_PATH } : {}),
      // EX-2: the worker must never make outbound requests.
      EXPORT_NO_NETWORK: '1',
      // Share the limits so the worker's own timeout and crash reports name the same values (PERF-1, PERF-2).
      EXPORT_WORKER_TIMEOUT_MS: String(this.config.EXPORT_WORKER_TIMEOUT_MS),
      EXPORT_WORKER_MAX_MEMORY_MB: String(this.config.EXPORT_WORKER_MAX_MEMORY_MB),
    };
  }

  /** Run one job in a subprocess with a wall-clock kill and a heap cap. */
  private async runProcess(job: ExportJob): Promise<ExportResultMessage> {
    const entry = this.workerEntry();
    const tsEntry = entry.endsWith('.ts');
    const args = [
      `--max-old-space-size=${this.config.EXPORT_WORKER_MAX_MEMORY_MB}`,
      ...(tsEntry ? ['--import', 'tsx'] : []),
      entry,
    ];
    const child = spawn(process.execPath, args, {
      env: this.workerEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    const limit = this.config.EXPORT_WORKER_TIMEOUT_MS;
    const stderrTail = (): string => Buffer.concat(stderr).toString('utf8').slice(0, MAX_STDERR_LOG_CHARS);
    const result = await new Promise<ExportResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        killProcessGroup(child.pid, 'SIGKILL');
        reject(new WorkerFailure('timeout', {}, `Export worker timed out after ${limit}ms (EXPORT_WORKER_TIMEOUT_MS).`));
      }, limit);
      timer.unref?.();
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > MAX_STDIO_BYTES) {
          killProcessGroup(child.pid, 'SIGKILL');
          return;
        }
        stdout.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 200) stderr.push(chunk);
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(
          new WorkerFailure(
            'spawn_failed',
            { spawn_error: error.message, stderr: stderrTail() },
            `Export worker could not be started: ${error.message}`,
          ),
        );
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(
            new WorkerFailure(
              'worker_crashed',
              { exit_code: code, signal, stderr: stderrTail() },
              `Export worker exited with code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}.`,
            ),
          );
          return;
        }
        try {
          resolve(parseWorkerResult(Buffer.concat(stdout).toString('utf8')));
        } catch (error) {
          reject(error);
        }
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(JSON.stringify(job));
    });
    return result;
  }

  /** Queue mode: written to a shared volume consumed by the no-network worker container. */
  private async runQueue(job: ExportJob): Promise<ExportResultMessage> {
    if (!UUID_RE.test(job.job_id)) {
      throw invalidRequest('Export job_id must be a valid UUID.');
    }
    const root = this.config.EXPORT_QUEUE_DIR;
    const inbox = path.join(root, 'inbox');
    const outbox = path.join(root, 'outbox');
    await mkdir(inbox, { recursive: true });
    await mkdir(outbox, { recursive: true });

    const staleAgeMs = Math.max(this.config.EXPORT_WORKER_TIMEOUT_MS * 2, 5 * 60_000);
    const tmpJobFile = path.join(inbox, `.${job.job_id}.job.json.tmp`);
    const jobFile = path.join(inbox, `${job.job_id}.job.json`);
    const resultFile = path.join(outbox, `${job.job_id}.result.json`);
    const serializedJob = JSON.stringify(job);
    const incomingBytes = Buffer.byteLength(serializedJob, 'utf8');
    // One per-instance critical section: sweep, inspect and publish cannot interleave with
    // another submitter, so the checks include the incoming job and never over-admit.
    await this.serializeQueueSubmission(async () => {
      const inboxRetention = await sweepExportQueue(inbox, staleAgeMs);
      const outboxRetention = await sweepExportQueue(outbox, staleAgeMs);
      const retainedHandles = inboxRetention.jobs + outboxRetention.jobs;
      const retainedBytes = inboxRetention.bytes + outboxRetention.bytes;
      this.gate.reportRetained(retainedBytes);
      if (retainedHandles + 1 > this.maxQueueJobs || retainedBytes + incomingBytes > this.maxQueueBytes) {
        throw this.gate.reject('queue_full', {
          queue_jobs: retainedHandles,
          queue_bytes: retainedBytes,
          incoming_job_bytes: incomingBytes,
          job_limit: this.maxQueueJobs,
          byte_limit: this.maxQueueBytes,
        });
      }
      await writeFile(tmpJobFile, serializedJob, 'utf8');
      await rename(tmpJobFile, jobFile);
    });
    const deadline = Date.now() + this.config.EXPORT_WORKER_TIMEOUT_MS;
    try {
      while (Date.now() < deadline) {
        try {
          return parseWorkerResult(await readFile(resultFile, 'utf8'));
        } catch (error) {
          if (error instanceof WorkerFailure) throw error;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      throw new WorkerFailure(
        'timeout',
        { mode: 'queue' },
        `Export worker did not answer within ${this.config.EXPORT_WORKER_TIMEOUT_MS}ms (EXPORT_WORKER_TIMEOUT_MS).`,
      );
    } finally {
      await rm(tmpJobFile, { force: true }).catch(() => undefined);
      await rm(jobFile, { force: true }).catch(() => undefined);
      await rm(resultFile, { force: true }).catch(() => undefined);
      const inboxRemaining = await sweepExportQueue(inbox, staleAgeMs).catch(() => null);
      const outboxRemaining = await sweepExportQueue(outbox, staleAgeMs).catch(() => null);
      if (inboxRemaining && outboxRemaining) {
        this.gate.reportRetained(inboxRemaining.bytes + outboxRemaining.bytes);
      }
    }
  }

  /** Chain queue submissions per service instance; a failed submission does not block later ones. */
  private serializeQueueSubmission<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queueSubmission.then(work, work);
    this.queueSubmission = result.then(() => undefined, () => undefined);
    return result;
  }

  /** 504 naming the configured limit and the observed duration, with a retry hint (PERF-1, REST-1). */
  private exportTimeout(
    job: ExportJob,
    startedAt: number,
    workerDetails: Record<string, unknown> = {},
  ): ServiceError {
    const limitMs = finiteNumber(workerDetails.limit_ms) ?? this.config.EXPORT_WORKER_TIMEOUT_MS;
    const observedMs = finiteNumber(workerDetails.observed_ms) ?? Math.max(0, Date.now() - startedAt);
    this.deps.logger.warn('export.timeout', { format: job.format, limit_ms: limitMs, observed_ms: observedMs });
    return new ServiceError(
      504,
      'export_timeout',
      `${job.format.toUpperCase()} export timed out after ${observedMs}ms (limit ${limitMs}ms, EXPORT_WORKER_TIMEOUT_MS). Export a smaller artifact or ask the operator to raise the limit.`,
      { format: job.format, limit_ms: limitMs, observed_ms: observedMs, retry_after: EXPORT_RETRY_AFTER_SECONDS },
    );
  }

  /** 502 with a client-safe message; raw worker diagnostics go to the server log only (PERF-2, REST-1). */
  private exportFailed(
    job: ExportJob,
    startedAt: number,
    reason: string,
    diagnostics: Record<string, unknown>,
    details: Record<string, unknown> = {},
  ): ServiceError {
    this.deps.logger.error('export.failed', {
      format: job.format,
      reason,
      duration_ms: Math.max(0, Date.now() - startedAt),
      ...diagnostics,
    });
    return new ServiceError(502, 'export_failed', failureMessage(job, reason, details), {
      format: job.format,
      reason,
      ...details,
    });
  }

  private async runWorker(job: ExportJob): Promise<{ filename: string; mime: string; data: Uint8Array }> {
    const startedAt = Date.now();
    let result: ExportResultMessage;
    try {
      result =
        this.config.EXPORT_WORKER_MODE === 'queue' ? await this.runQueue(job) : await this.runProcess(job);
    } catch (error) {
      if (!(error instanceof WorkerFailure)) throw error;
      if (error.reason === 'timeout') throw this.exportTimeout(job, startedAt);
      const details =
        error.reason === 'worker_crashed'
          ? {
              exit: error.diagnostics.signal
                ? `signal ${String(error.diagnostics.signal)}`
                : `code ${String(error.diagnostics.exit_code)}`,
            }
          : {};
      throw this.exportFailed(job, startedAt, error.reason, error.diagnostics, details);
    }
    if (!result.ok) {
      if (result.error === 'unsupported' || result.message.startsWith('Unsupported:')) {
        const message =
          result.message.replace(/^Unsupported:\s*/, '') || 'Export is not supported for this artifact.';
        const artifactType = job.artifacts[0]?.type;
        throw new ServiceError(400, 'unsupported', message, {
          format: job.format,
          ...(artifactType ? { type: artifactType } : {}),
        });
      }
      const details = result.details ?? {};
      if (result.error === 'export_timeout') throw this.exportTimeout(job, startedAt, details);
      if (result.error === 'renderer_crashed') {
        throw this.exportFailed(
          job,
          startedAt,
          'renderer_crashed',
          { worker_message: result.message, worker_details: details },
          { memory_limit_mb: finiteNumber(details.memory_limit_mb) ?? this.config.EXPORT_WORKER_MAX_MEMORY_MB },
        );
      }
      if (result.error === 'renderer_failed') {
        // Chromium could not print or screenshot a live page. The worker's own message is logged
        // for operators, but clients get the fixed wording above, never Playwright's call log.
        throw this.exportFailed(job, startedAt, 'renderer_failed', {
          worker_error: result.error,
          worker_message: result.message,
        });
      }
      throw this.exportFailed(job, startedAt, 'worker_error', {
        worker_error: result.error,
        worker_message: result.message,
      });
    }
    const data = new Uint8Array(Buffer.from(result.data_base64, 'base64'));
    return { filename: result.filename, mime: result.mime, data };
  }

  /** Authorize and export one artifact version (EX-2, EX-3). */
  async exportArtifact(
    actor: Actor,
    slug: string,
    options: ExportArtifactOptions,
    idempotencyKey?: string,
  ): Promise<ExportOutput> {
    // The slot covers preparation, the durable claim and the worker run; it is released on
    // success, exception, timeout and queued wait alike.
    return this.gate.run(() => this.exportArtifactOnce(actor, slug, options, idempotencyKey));
  }

  private async exportArtifactOnce(
    actor: Actor,
    slug: string,
    options: ExportArtifactOptions,
    idempotencyKey?: string,
  ): Promise<ExportOutput> {
    return this.retries.run<PreparedArtifactExport>(
      {
        principalId: actor.userId ?? '',
        operation: 'export.artifact',
        key: idempotencyKey,
        target: slug,
        input: {
          format: options.format,
          version: options.version ?? null,
          pdf: options.pdf ?? null,
          rendered_html: options.renderedHtml ?? null,
        },
      },
      {
        prepare: async () => {
          const prepared = await this.prepareArtifactExport(actor, slug, options);
          return {
            context: prepared,
            pin: {
              artifact_id: prepared.access.artifact.id,
              slug,
              version: prepared.versionNumber,
              format: options.format,
            },
          };
        },
        execute: (jobId, prepared) => this.executeArtifactExport(actor, slug, prepared, jobId),
        authorizeReplay: (reference) => this.authorizeArtifactReplay(actor, reference),
      },
    );
  }

  /** Authorize, pin and validate every input before a single export is claimed. */
  private async prepareArtifactExport(
    actor: Actor,
    slug: string,
    options: ExportArtifactOptions,
  ): Promise<PreparedArtifactExport> {
    this.assertArtifactScope(actor, slug);
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });

    if (options.format === 'raw') {
      // Raw download keeps the Phase 1 behavior and audit entry.
      if (access.anonymous) {
        if (!access.artifact.capabilities.includes('downloads') || !policy.CAP_DOWNLOADS) {
          throw new ServiceError(
            403,
            'downloads_required',
            'Public-link visitors can download only when the artifact declares the "downloads" capability.',
          );
        }
      } else {
        assertCan(access, 'download', policy);
      }
      return {
        mode: 'raw',
        access,
        policy,
        versionNumber: options.version ?? access.artifact.currentVersion,
      };
    }

    if (access.anonymous) {
      // EX-3: public-link visitors may export only when the artifact declares downloads.
      if (!access.artifact.capabilities.includes('downloads') || !policy.CAP_DOWNLOADS) {
        throw new ServiceError(
          403,
          'downloads_required',
          'Public-link visitors can export only when the artifact declares the "downloads" capability.',
        );
      }
    } else {
      assertCan(access, 'download', policy);
    }
    const versionNumber =
      access.anonymous && options.version !== undefined && options.version !== access.artifact.currentVersion
        ? access.artifact.currentVersion
        : (options.version ?? access.artifact.currentVersion);
    const version = await loadVersion(this.deps.repo, access.artifact, versionNumber);

    if (options.format === 'html') {
      return { mode: 'html', access, policy, versionNumber, version };
    }

    const supported: ExportFormat[] = ['pdf', 'docx', 'pptx', 'xlsx', 'png', 'zip'];
    if (!supported.includes(options.format)) {
      throw invalidRequest(`Export format "${options.format}" is not supported for this artifact.`);
    }
    const pdf = parsePdfOptions(options.pdf);
    const visual = options.format === 'pdf' || options.format === 'png';
    // Only pdf/png render markup, so a snapshot is ignored (rather than rejected) for the rest.
    const snapshot = visual && options.renderedHtml?.trim() ? sanitizeRenderedHtmlSnapshot(options.renderedHtml) : undefined;
    if (visual && version.type === MIME.REACT && !snapshot) {
      throw invalidRequest(
        'Direct server-side PDF/PNG export is not available for React artifacts because the export worker runs with JavaScript disabled for security. Use format "html" for a self-contained offline HTML export, or export PDF/PNG from the Curio web viewer.',
        { format: options.format, type: version.type, alternatives: ['html'] },
      );
    }
    return {
      mode: 'worker',
      access,
      policy,
      versionNumber,
      version,
      format: options.format as Exclude<ExportFormat, 'raw' | 'html'>,
      pdf,
      snapshot,
    };
  }

  /** Run the pinned conversion. Auditing is deferred so a keyed export can commit it exactly once. */
  private async executeArtifactExport(
    actor: Actor,
    slug: string,
    prepared: PreparedArtifactExport,
    jobId: string,
  ): Promise<ExportRetryExecution> {
    if (prepared.mode === 'raw') {
      const file = await this.deps.artifacts.download(actor, slug, { version: prepared.versionNumber });
      return {
        output: {
          filename: file.filename,
          contentType: file.contentType,
          body: file.body,
          format: 'raw',
          version: prepared.versionNumber,
        },
        // The Phase 1 download path audits `artifact.downloaded` itself; never duplicate it.
        audit: null,
        reference: { format: 'raw' },
      };
    }

    if (prepared.mode === 'html') {
      // Built on the server from the stored version: no worker, no JS execution, same gates.
      const body = await buildStandaloneHtml(prepared.version, slug, {
        vendorDir: this.vendorDir(),
        assets: await this.loadCleanAssets(prepared.access.artifact.id),
      });
      if (body.byteLength > prepared.policy.MAX_DOWNLOAD_BYTES) {
        throw payloadTooLarge(
          `Export is ${body.byteLength} bytes, exceeding the configured limit of ${prepared.policy.MAX_DOWNLOAD_BYTES} bytes (MAX_DOWNLOAD_BYTES).`,
          { limit: prepared.policy.MAX_DOWNLOAD_BYTES, observed: body.byteLength },
        );
      }
      return {
        output: {
          filename: `${slug}-v${prepared.versionNumber}.html`,
          contentType: EXPORT_MIME_TYPES.html,
          body,
          format: 'html',
          version: prepared.versionNumber,
        },
        audit: this.exportAuditInput(
          prepared.access,
          actor,
          slug,
          prepared.versionNumber,
          'html',
          body.byteLength,
          {},
        ),
        reference: { format: 'html' },
      };
    }

    const { access, policy, version, versionNumber, format, pdf, snapshot } = prepared;
    const visual = format === 'pdf' || format === 'png';
    const job: ExportJob = {
      // The durable claim's job id doubles as the worker job identity, so a retry never mints a new one.
      job_id: jobId,
      format,
      artifacts: [
        {
          ...payloadFor(version, slug),
          ...(snapshot ? { rendered_html: snapshot } : {}),
          ...(visual ? { assets: await this.loadCleanAssets(access.artifact.id) } : {}),
        },
      ],
      ...(pdf ? { options: { pdf } } : {}),
    };
    const result = await this.runWorker(job);
    if (result.data.byteLength > policy.MAX_DOWNLOAD_BYTES) {
      throw payloadTooLarge(
        `Export is ${result.data.byteLength} bytes, exceeding the configured limit of ${policy.MAX_DOWNLOAD_BYTES} bytes (MAX_DOWNLOAD_BYTES).`,
        { limit: policy.MAX_DOWNLOAD_BYTES, observed: result.data.byteLength },
      );
    }
    return {
      output: {
        filename: result.filename,
        contentType: result.mime || EXPORT_MIME_TYPES[format],
        body: result.data,
        format,
        version: versionNumber,
      },
      audit: this.exportAuditInput(access, actor, slug, versionNumber, format, result.data.byteLength, {
        snapshot: Boolean(snapshot),
        assets: job.artifacts[0]?.assets ? Object.keys(job.artifacts[0].assets).length : 0,
        ...(pdf ? { pdf } : {}),
      }),
      reference: { format },
    };
  }

  /** Fresh authorization and input-existence check before a stored single export is released. */
  private async authorizeArtifactReplay(actor: Actor, reference: Record<string, unknown>): Promise<void> {
    const slug = typeof reference.slug === 'string' ? reference.slug : '';
    const artifactId = typeof reference.artifact_id === 'string' ? reference.artifact_id : '';
    const versionNumber = reference.version;
    const format = typeof reference.format === 'string' ? reference.format : '';
    if (
      !slug ||
      !artifactId ||
      typeof versionNumber !== 'number' ||
      !Number.isInteger(versionNumber) ||
      versionNumber < 1 ||
      !format
    ) {
      throw new ServiceError(
        500,
        'idempotency_corrupt',
        'The stored export result could not be replayed. Retry with a new idempotency key.',
      );
    }
    this.assertArtifactScope(actor, slug);
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.artifact.id !== artifactId) throw accessDenied();
    if (access.anonymous) {
      if (!access.artifact.capabilities.includes('downloads') || !policy.CAP_DOWNLOADS) {
        throw new ServiceError(
          403,
          'downloads_required',
          format === 'raw'
            ? 'Public-link visitors can download only when the artifact declares the "downloads" capability.'
            : 'Public-link visitors can export only when the artifact declares the "downloads" capability.',
        );
      }
      // Public-link visitors never gain access to a historical version through a replay.
      if (versionNumber !== access.artifact.currentVersion) throw accessDenied();
    } else {
      assertCan(access, 'download', policy);
    }
    // Pinned inputs: a pruned/deleted version must never release a stale export body.
    if (!(await this.deps.repo.findVersion(artifactId, versionNumber))) throw accessDenied();
  }

  /**
   * Authorized bulk export candidates in immutable ID order, yielded one listing page at a
   * time so a large library is never materialized. `slugs` bounds a replay or release
   * recheck to the pinned set, and stopping the iteration stops the listing after that page.
   */
  private async *bulkCandidatePages(
    actor: Actor,
    scope: 'mine' | 'shared',
    slugs?: string[],
  ): AsyncGenerator<ArtifactSummaryRow[]> {
    if (!actor.userId) throw invalidRequest('Sign in to export your library.');
    const policy = await this.deps.policy.get();
    const allowed = actor.artifactScope ? new Set(actor.artifactScope) : null;
    const selected = slugs && allowed ? slugs.filter((slug) => allowed.has(slug)) : slugs ?? actor.artifactScope;
    const emails = await this.deps.repo.allEmailsForUser(actor.userId);
    // AC-7: "shared" matches the gallery (ArtifactService.list): grants to any verified
    // email, group grants, and the roles inherited from grants on containing folders.
    const groupIds = scope === 'shared' ? await groupIdsForActor(this.deps.repo, actor) : [];
    const folderRoles =
      scope === 'shared' ? await folderRoleMap(this.deps.repo, emails, Date.now(), groupIds) : new Map<string, Role>();

    let cursor: string | undefined;
    for (;;) {
      // Defense in depth for AI-3: the REST layer refuses artifact-scoped tokens on library-wide
      // exports, and the query stays allowlisted even if another caller reaches this method.
      const page = await this.deps.repo.listArtifacts({
        scope,
        userId: actor.userId,
        emails,
        limit: BULK_EXPORT_PAGE_SIZE,
        orderById: true,
        ...(cursor ? { cursor } : {}),
        ...(scope === 'shared' ? { folderIds: [...folderRoles.keys()], groupIds } : {}),
        ...(selected ? { slugs: selected } : {}),
      });
      const downloadable = page.items.filter((item) => {
        if (item.ownerId === actor.userId) return true;
        // Shared artifacts only export when the caller can download them.
        const role = item.folderId ? maxRole(item.role as Role, folderRoles.get(item.folderId) ?? null) : (item.role as Role);
        return canDownload(item, role, policy);
      });
      if (downloadable.length > 0) yield downloadable;
      if (!page.nextCursor || page.items.length === 0) return;
      cursor = page.nextCursor;
    }
  }

  /**
   * Reauthorize every pinned bulk input without retaining the listing. The walk stops as soon
   * as it has seen the whole pinned set (the slug filter cannot list anything else), and a
   * member that is missing or no longer downloadable denies the whole operation.
   */
  private async assertPinnedBulkInputs(
    actor: Actor,
    scope: 'mine' | 'shared',
    pinned: Set<string>,
    slugs: string[],
  ): Promise<void> {
    const seen = new Set<string>();
    for await (const page of this.bulkCandidatePages(actor, scope, slugs)) {
      for (const item of page) {
        if (!pinned.has(item.id) || seen.has(item.id)) throw accessDenied();
        seen.add(item.id);
      }
      if (seen.size >= pinned.size) break;
    }
    if (pinned.size === 0 || seen.size !== pinned.size) throw accessDenied();
  }

  /** Bulk ZIP of the caller's artifacts (EX-2). Never hold a database transaction over worker I/O. */
  async exportBulk(
    actor: Actor,
    options: { scope?: 'mine' | 'shared' } = {},
    idempotencyKey?: string,
  ): Promise<ExportOutput> {
    return this.gate.run(() => this.exportBulkOnce(actor, options, idempotencyKey));
  }

  private async exportBulkOnce(
    actor: Actor,
    options: { scope?: 'mine' | 'shared' } = {},
    idempotencyKey?: string,
  ): Promise<ExportOutput> {
    const scope = options.scope ?? 'mine';
    return this.retries.run<PreparedBulkExport>(
      {
        principalId: actor.userId ?? '',
        operation: 'export.bulk',
        key: idempotencyKey,
        target: scope,
        input: { scope },
      },
      {
        prepare: async () => {
          const prepared = await this.prepareBulkExport(actor, scope);
          return {
            context: prepared,
            pin: {
              scope: prepared.scope,
              artifact_ids: [...prepared.includedIds],
              slugs: prepared.artifacts.map((item) => item.slug),
            },
          };
        },
        execute: (jobId, prepared) => this.executeBulkExport(actor, prepared, jobId),
        authorizeReplay: (reference) => this.authorizeBulkReplay(actor, reference),
      },
    );
  }

  /** Load one bounded chunk's cheap size metadata, keyed by `(artifact, version)`. */
  private async loadVersionSizes(items: ArtifactSummaryRow[]): Promise<Map<string, number>> {
    const refs: VersionRef[] = items.map((item) => ({ artifactId: item.id, version: item.currentVersion }));
    const rows = await this.deps.repo.findVersionSizes(refs);
    return new Map(rows.map((row) => [versionRefKey(row.artifactId, row.version), row.byteSize]));
  }

  /** List and pin the exact artifacts and versions a bulk export will contain. */
  private async prepareBulkExport(actor: Actor, scope: 'mine' | 'shared'): Promise<PreparedBulkExport> {
    // Pass 1 (metadata only): stream the authorized listing, read each pinned version's stored
    // size, and settle the artifact ceiling and the cumulative byte cap in candidate order.
    // A refused export therefore never materializes a payload.
    const accepted: { item: ArtifactSummaryRow; ref: VersionRef; byteSize: number }[] = [];
    let downloadableCount = 0;
    let totalRawBytes = 0;
    let overArtifactLimit = false;
    for await (const page of this.bulkCandidatePages(actor, scope)) {
      for (let offset = 0; offset < page.length; offset += BULK_VERSION_CHUNK) {
        const chunk = page.slice(offset, offset + BULK_VERSION_CHUNK);
        if (overArtifactLimit) {
          // The refusal names the whole scope, so keep counting the remaining candidates.
          downloadableCount += chunk.length;
          continue;
        }
        const sizes = await this.loadVersionSizes(chunk);
        for (const item of chunk) {
          downloadableCount += 1;
          // The current version can be pruned or deleted between listing and loading; skip it quietly.
          const byteSize = sizes.get(versionRefKey(item.id, item.currentVersion));
          if (byteSize === undefined) continue;
          if (accepted.length >= MAX_BULK_ARTIFACTS) {
            // Never a truncated archive: refuse before any worker job or payload read.
            overArtifactLimit = true;
            continue;
          }
          // `byte_size` is the stored raw payload size (the content, or every bundle file),
          // which is exactly what the worker would receive. Using it keeps the byte cap on the
          // same artifact as the serial walk without reading a payload first.
          const nextTotalBytes = totalRawBytes + byteSize;
          if (nextTotalBytes > MAX_BULK_RAW_BYTES) {
            throw payloadTooLarge(
              `Bulk export input is ${nextTotalBytes} bytes, exceeding the configured limit of ${MAX_BULK_RAW_BYTES} bytes (64 MiB).`,
              { limit: MAX_BULK_RAW_BYTES, observed: nextTotalBytes },
            );
          }
          totalRawBytes = nextTotalBytes;
          accepted.push({ item, ref: { artifactId: item.id, version: item.currentVersion }, byteSize });
        }
      }
    }
    if (overArtifactLimit) {
      throw payloadTooLarge(
        `Bulk export found ${downloadableCount} downloadable artifacts in this scope, exceeding the limit of ${MAX_BULK_ARTIFACTS} artifacts per export. Remove artifacts you no longer need from this scope, then try again.`,
        { limit: MAX_BULK_ARTIFACTS, observed: downloadableCount },
      );
    }

    // Pass 2: fetch payloads in byte-aware groups, in candidate order, and build the worker
    // inputs. A version pruned between the passes is skipped exactly as before.
    const artifacts: ExportArtifactPayload[] = [];
    const includedIds = new Set<string>();
    for (const group of planVersionReadGroups(accepted)) {
      const rows = await this.deps.repo.findVersionsByRefs(group.map((entry) => entry.ref));
      const versions = new Map(rows.map((row) => [versionRefKey(row.artifactId, row.version), row]));
      for (const entry of group) {
        const version = versions.get(versionRefKey(entry.ref.artifactId, entry.ref.version));
        if (!version) continue;
        includedIds.add(entry.item.id);
        artifacts.push(payloadFor(version, entry.item.slug));
      }
    }
    if (artifacts.length === 0) throw invalidRequest('There are no artifacts to export in that scope.');
    return { scope, artifacts, includedIds };
  }

  private async executeBulkExport(
    actor: Actor,
    prepared: PreparedBulkExport,
    jobId: string,
  ): Promise<ExportRetryExecution> {
    const job: ExportJob = {
      // Reuse the durable claim's identity so a retry never schedules a second worker job.
      job_id: jobId,
      format: 'zip',
      artifacts: prepared.artifacts,
      options: { bulk: true },
    };
    const result = await this.runWorker(job);
    // A grant, group, folder, ownership or policy can change during conversion. Never release
    // a stale archive or reveal which member was lost. Compare IDs, not just reusable slugs.
    await this.assertPinnedBulkInputs(
      actor,
      prepared.scope,
      prepared.includedIds,
      prepared.artifacts.map((item) => item.slug),
    );
    const policy = await this.deps.policy.get();
    if (result.data.byteLength > policy.MAX_DOWNLOAD_BYTES) {
      throw payloadTooLarge(
        `Bulk export is ${result.data.byteLength} bytes, exceeding MAX_DOWNLOAD_BYTES (${policy.MAX_DOWNLOAD_BYTES}).`,
        { limit: policy.MAX_DOWNLOAD_BYTES, observed: result.data.byteLength },
      );
    }
    return {
      output: {
        filename: result.filename,
        contentType: result.mime,
        body: result.data,
        format: 'zip',
        version: 0,
      },
      audit: {
        ts: Date.now(),
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'exports.bulk',
        ip: actor.ip,
        userAgent: actor.userAgent,
        sessionId: actor.sessionId,
        details: { scope: prepared.scope, artifacts: prepared.artifacts.length, bytes: result.data.byteLength },
      },
    };
  }

  /** Reauthorize every pinned bulk input; a single lost grant denies the whole replay. */
  private async authorizeBulkReplay(actor: Actor, reference: Record<string, unknown>): Promise<void> {
    const scope = reference.scope === 'mine' || reference.scope === 'shared' ? reference.scope : null;
    const artifactIds = Array.isArray(reference.artifact_ids)
      ? reference.artifact_ids.filter((id): id is string => typeof id === 'string')
      : [];
    const slugs = Array.isArray(reference.slugs)
      ? reference.slugs.filter((slug): slug is string => typeof slug === 'string')
      : [];
    if (!scope || artifactIds.length === 0 || artifactIds.length !== slugs.length) {
      throw new ServiceError(
        500,
        'idempotency_corrupt',
        'The stored export result could not be replayed. Retry with a new idempotency key.',
      );
    }
    const pinned = new Set(artifactIds);
    await this.assertPinnedBulkInputs(actor, scope, pinned, slugs);
  }
}

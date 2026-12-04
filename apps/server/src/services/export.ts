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
import {
  EXPORT_MIME_TYPES,
  type ExportArtifactPayload,
  type ExportFormat,
  type ExportJob,
  type ExportResultMessage,
} from '@curio/shared';
import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { ArtifactVersion } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import { uuid } from './crypto.js';
import { ServiceError, invalidRequest, payloadTooLarge } from './errors.js';
import type { PolicyService } from './policy.js';
import { assertCan, loadVersion, resolveAccess } from './sharing.js';
import type { ArtifactService } from './artifacts.js';

export const MAX_BULK_ARTIFACTS = 200;
export const MAX_BULK_RAW_BYTES = 64 * 1024 * 1024;
const MAX_STDIO_BYTES = 512 * 1024 * 1024;
const MAX_STDERR_LOG_CHARS = 1_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPORT_RETRY_AFTER_SECONDS = 5;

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

async function sweepStaleFiles(dir: string, maxAgeMs: number): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const name of entries) {
    const full = path.join(dir, name);
    try {
      const info = await stat(full);
      if (info.isFile() && info.mtimeMs < cutoff) {
        await rm(full, { force: true }).catch(() => undefined);
      }
    } catch {
      // Removed concurrently.
    }
  }
}

export interface ExportServiceDeps {
  repo: Repo;
  policy: PolicyService;
  config: AppConfig;
  logger: Logger;
  artifacts: ArtifactService;
}

export interface ExportOutput {
  filename: string;
  contentType: string;
  body: Uint8Array;
  format: ExportFormat;
  version: number;
}

function payloadFor(version: ArtifactVersion, slug: string): ExportArtifactPayload {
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

export class ExportService {
  constructor(private readonly deps: ExportServiceDeps) {}

  private get config(): AppConfig {
    return this.deps.config;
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
    await sweepStaleFiles(outbox, staleAgeMs).catch(() => undefined);

    const tmpJobFile = path.join(inbox, `.${job.job_id}.job.json.tmp`);
    const jobFile = path.join(inbox, `${job.job_id}.job.json`);
    const resultFile = path.join(outbox, `${job.job_id}.result.json`);
    await writeFile(tmpJobFile, JSON.stringify(job), 'utf8');
    await rename(tmpJobFile, jobFile);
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
    }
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

  /** Authorize and export one artifact version (EX-3). */
  async exportArtifact(
    actor: Actor,
    slug: string,
    options: { format: ExportFormat; version?: number | undefined },
  ): Promise<ExportOutput> {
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
      const file = await this.deps.artifacts.download(actor, slug, {
        ...(options.version === undefined ? {} : { version: options.version }),
      });
      return {
        filename: file.filename,
        contentType: file.contentType,
        body: file.body,
        format: 'raw',
        version: options.version ?? access.artifact.currentVersion,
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
    const supported: ExportFormat[] = [
      'pdf',
      'docx',
      'pptx',
      'xlsx',
      'png',
      'zip',
    ];
    if (!supported.includes(options.format)) {
      throw invalidRequest(`Export format "${options.format}" is not supported for this artifact.`);
    }

    const job: ExportJob = {
      job_id: uuid(),
      format: options.format as Exclude<ExportFormat, 'raw'>,
      artifacts: [payloadFor(version, slug)],
    };
    const result = await this.runWorker(job);
    if (result.data.byteLength > policy.MAX_DOWNLOAD_BYTES) {
      throw payloadTooLarge(
        `Export is ${result.data.byteLength} bytes, exceeding the configured limit of ${policy.MAX_DOWNLOAD_BYTES} bytes (MAX_DOWNLOAD_BYTES).`,
        { limit: policy.MAX_DOWNLOAD_BYTES, observed: result.data.byteLength },
      );
    }
    await recordAudit(this.deps.repo, {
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
        format: options.format,
        version: versionNumber,
        bytes: result.data.byteLength,
        public_link: access.viaPublicLink,
        client: actor.clientName,
      },
    });
    return {
      filename: result.filename,
      contentType: result.mime || EXPORT_MIME_TYPES[options.format as Exclude<ExportFormat, 'raw'>],
      body: result.data,
      format: options.format,
      version: versionNumber,
    };
  }

  /** Bulk ZIP of the caller's artifacts (EX-2). */
  async exportBulk(actor: Actor, options: { scope?: 'mine' | 'shared' } = {}): Promise<ExportOutput> {
    if (!actor.userId) throw invalidRequest('Sign in to export your library.');
    const policy = await this.deps.policy.get();
    const scope = options.scope ?? 'mine';
    const emails = await this.deps.repo.allEmailsForUser(actor.userId);
    // Defense in depth for AI-3: the REST layer refuses artifact-scoped tokens on library-wide
    // exports, and the query stays allowlisted even if another caller reaches this method.
    const listed = await this.deps.repo.listArtifacts({
      scope,
      userId: actor.userId,
      emails,
      limit: MAX_BULK_ARTIFACTS,
      ...(actor.artifactScope ? { slugs: actor.artifactScope } : {}),
    });
    const artifacts: ExportArtifactPayload[] = [];
    let totalRawBytes = 0;
    for (const item of listed.items) {
      if (item.ownerId !== actor.userId) {
        // Shared artifacts only export when the caller can download them.
        try {
          assertCan({ artifact: item, role: item.role as never, anonymous: false, viaPublicLink: false, grant: null }, 'download', policy);
        } catch {
          continue;
        }
      }
      const version = await this.deps.repo.findVersion(item.id, item.currentVersion);
      if (version) {
        let itemBytes = version.content ? Buffer.byteLength(version.content, 'utf8') : 0;
        if (version.files) {
          for (const content of Object.values(version.files)) {
            itemBytes += Buffer.byteLength(content, 'utf8');
          }
        }
        totalRawBytes += itemBytes;
        if (totalRawBytes > MAX_BULK_RAW_BYTES) {
          throw payloadTooLarge(
            `Bulk export input is ${totalRawBytes} bytes, exceeding the configured limit of ${MAX_BULK_RAW_BYTES} bytes (64 MiB).`,
            { limit: MAX_BULK_RAW_BYTES, observed: totalRawBytes },
          );
        }
        artifacts.push(payloadFor(version, item.slug));
      }
    }
    if (artifacts.length === 0) throw invalidRequest('There are no artifacts to export in that scope.');
    const job: ExportJob = {
      job_id: uuid(),
      format: 'zip',
      artifacts,
      options: { bulk: true },
    };
    const result = await this.runWorker(job);
    if (result.data.byteLength > policy.MAX_DOWNLOAD_BYTES) {
      throw payloadTooLarge(
        `Bulk export is ${result.data.byteLength} bytes, exceeding MAX_DOWNLOAD_BYTES (${policy.MAX_DOWNLOAD_BYTES}).`,
        { limit: policy.MAX_DOWNLOAD_BYTES, observed: result.data.byteLength },
      );
    }
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'exports.bulk',
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { scope, artifacts: artifacts.length, bytes: result.data.byteLength },
    });
    return {
      filename: result.filename,
      contentType: result.mime,
      body: result.data,
      format: 'zip',
      version: 0,
    };
  }
}

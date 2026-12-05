#!/usr/bin/env node
/**
 * Sandboxed export worker (EX-2).
 *
 * Two modes:
 *  - stdin/stdout: the server spawns this process with one JSON job and reads one result.
 *  - `--queue <dir>`: a long-running worker with no network namespace (`network_mode: none`
 *    in Docker Compose) consumes `inbox/*.job.json` and writes `outbox/<id>.result.json`.
 *
 * Dependencies are pure JS converters plus local Chromium for PDF; the worker never makes
 * outbound requests, and the PDF renderer aborts every non-inline URL.
 */

import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ExportJob, ExportResultMessage } from '@curio/shared';
import {
  ExportTimeoutError,
  convert,
  describeError,
  toExportFailure,
  type ExportFailure,
} from './converters.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LOG_LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function logThreshold(): number {
  const raw = (process.env.EXPORT_WORKER_LOG_LEVEL ?? 'info').toLowerCase();
  return LOG_LEVELS[raw as LogLevel] ?? LOG_LEVELS.info;
}

/**
 * Structured JSON logs on stderr only: stdout carries the stdin/stdout job protocol. Fields
 * are limited to identifiers, limits, and timings, never artifact content or titles.
 */
function log(level: LogLevel, msg: string, fields: Record<string, unknown> = {}): void {
  if (LOG_LEVELS[level] < logThreshold()) return;
  process.stderr.write(`${JSON.stringify({ level, ts: new Date().toISOString(), msg, ...fields })}\n`);
}

function logJobFailure(job: ExportJob, failure: ExportFailure, durationMs: number): void {
  // Renderer crashes and print/render failures, like any unclassified failure, are operator-visible
  // errors; timeouts and unsupported formats are expected outcomes and only warn.
  const logAsError =
    failure.error === 'renderer_crashed' ||
    failure.error === 'renderer_failed' ||
    failure.error === 'export_failed';
  log(logAsError ? 'error' : 'warn', 'export_job_failed', {
    job_id: job.job_id,
    format: job.format,
    error: failure.error,
    message: failure.message,
    duration_ms: durationMs,
    ...(failure.details ?? {}),
  });
}

process.on('uncaughtException', (error) => {
  log('error', 'export_worker_crashed', { error: describeError(error) });
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  log('error', 'export_worker_unhandled_rejection', { error: describeError(reason) });
  process.exit(1);
});

function jobTimeoutMs(): number {
  const parsed = Number(process.env.EXPORT_WORKER_TIMEOUT_MS ?? 30_000);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : 30_000;
}

function staleQueueMs(): number {
  const parsed = Number(process.env.EXPORT_QUEUE_STALE_MS ?? 600_000);
  return Number.isFinite(parsed) && parsed >= 60_000 ? parsed : 600_000;
}

if (process.env.EXPORT_NO_NETWORK !== '0') {
  // Belt-and-braces: no converter needs the network, so any attempt is a bug or an attack.
  globalThis.fetch = (() =>
    Promise.reject(new Error('The export worker has no network access.'))) as typeof fetch;
}

async function handle(job: ExportJob, parentSignal?: AbortSignal): Promise<ExportResultMessage> {
  const timeoutMs = jobTimeoutMs();
  const startedAt = Date.now();
  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = convert(job, { timeoutMs, signal: controller.signal });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Reject before aborting: the abort closes Chromium, whose "Target closed" error would
        // otherwise win the race below and hide the timeout.
        reject(new ExportTimeoutError(timeoutMs, Date.now() - startedAt));
        controller.abort();
      }, timeoutMs);
      timer.unref?.();
    });
    const output = await Promise.race([work, timeoutPromise]);
    log('debug', 'export_job_finished', {
      job_id: job.job_id,
      format: job.format,
      duration_ms: Date.now() - startedAt,
      bytes: output.data.byteLength,
    });
    return {
      ok: true,
      job_id: job.job_id,
      filename: output.filename,
      mime: output.mime,
      data_base64: output.data.toString('base64'),
    };
  } catch (error) {
    const failure = toExportFailure(error);
    logJobFailure(job, failure, Date.now() - startedAt);
    return { ok: false, job_id: job.job_id, ...failure };
  } finally {
    if (timer) clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

async function runOnce(): Promise<void> {
  const input = await readStdin();
  let job: ExportJob;
  try {
    job = JSON.parse(input) as ExportJob;
  } catch {
    await writeStdout(
      JSON.stringify({ ok: false, job_id: 'unknown', error: 'invalid_job', message: 'stdin was not JSON' }),
    );
    return;
  }
  await writeStdout(JSON.stringify(await handle(job)));
}

/**
 * Write the job result and resolve only once it has left Node's write queue. The result pipe
 * is asynchronous on macOS, so `process.exit()` straight after a large write truncates the output
 * at the OS pipe buffer (64 KiB) and the server rejects the job as an unreadable result.
 */
function writeStdout(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

async function sweepStaleDir(dir: string, maxAgeMs: number): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const name of entries) {
    const full = path.join(dir, name);
    try {
      const info = await stat(full);
      if (info.isFile() && info.mtimeMs < cutoff) {
        await unlink(full).catch(() => undefined);
      }
    } catch {
      // File removed concurrently.
    }
  }
}

async function writeAtomicResult(outbox: string, jobId: string, result: ExportResultMessage): Promise<void> {
  if (!UUID_RE.test(jobId)) return;
  const tmpFile = path.join(outbox, `.${jobId}.result.json.tmp`);
  const finalFile = path.join(outbox, `${jobId}.result.json`);
  await writeFile(tmpFile, JSON.stringify(result), 'utf8');
  await rename(tmpFile, finalFile);
}

async function runQueue(root: string, once: boolean): Promise<void> {
  const inbox = path.join(root, 'inbox');
  const processing = path.join(root, 'processing');
  const outbox = path.join(root, 'outbox');
  await mkdir(inbox, { recursive: true });
  await mkdir(processing, { recursive: true });
  await mkdir(outbox, { recursive: true });

  let stopping = false;
  let activeJobController: AbortController | null = null;
  const onStop = (): void => {
    stopping = true;
    activeJobController?.abort();
  };
  process.on('SIGTERM', onStop);
  process.on('SIGINT', onStop);

  const staleMs = staleQueueMs();
  let lastSweepAt = 0;
  log('info', 'export_worker_queue_started', { queue_dir: root, stale_ms: staleMs });

  while (!stopping) {
    const now = Date.now();
    if (now - lastSweepAt >= 60_000) {
      lastSweepAt = now;
      await Promise.all([
        sweepStaleDir(inbox, staleMs),
        sweepStaleDir(processing, staleMs),
        sweepStaleDir(outbox, staleMs),
      ]);
    }

    const files = (await readdir(inbox))
      .filter((file) => file.endsWith('.job.json') && !file.startsWith('.'))
      .sort();
    if (files.length === 0) {
      if (once) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    for (const file of files) {
      if (stopping) break;
      const inboxPath = path.join(inbox, file);
      const processingPath = path.join(processing, file);
      try {
        await rename(inboxPath, processingPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }

      const stem = file.replace(/\.job\.json$/, '');
      try {
        const parsed = JSON.parse(await readFile(processingPath, 'utf8')) as Partial<ExportJob>;
        if (!parsed || typeof parsed !== 'object' || typeof parsed.job_id !== 'string' || !UUID_RE.test(parsed.job_id)) {
          await writeAtomicResult(outbox, stem, {
            ok: false,
            job_id: UUID_RE.test(stem) ? stem : 'invalid',
            error: 'invalid_job',
            message: 'job_id must be a valid UUID',
          });
          continue;
        }
        const job = parsed as ExportJob;
        activeJobController = new AbortController();
        const result = await handle(job, activeJobController.signal);
        await writeAtomicResult(outbox, job.job_id, result);
      } catch (error) {
        // Node's JSON SyntaxErrors quote the offending input, so log only the error class.
        log('error', 'export_job_unreadable', { job_id: stem, error: error instanceof Error ? error.name : 'Error' });
        await writeAtomicResult(outbox, stem, {
          ok: false,
          job_id: UUID_RE.test(stem) ? stem : 'invalid',
          error: 'invalid_job',
          message: 'could not read job',
        });
      } finally {
        activeJobController = null;
        await unlink(processingPath).catch(() => undefined);
      }
    }
    if (once) return;
  }
}

const queueIndex = process.argv.indexOf('--queue');
if (queueIndex !== -1) {
  const dir =
    process.argv[queueIndex + 1] ?? process.env.EXPORT_QUEUE_DIR ?? '/data/export-queue';
  await runQueue(dir, process.env.EXPORT_QUEUE_ONCE === '1');
  process.exit(0);
} else {
  await runOnce();
  process.exit(0);
}

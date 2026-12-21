#!/usr/bin/env node
/**
 * Sandboxed inspection worker entrypoint.
 *
 * Modes:
 *  - `--queue <dir>`: consume the private filesystem queue (inbox/processing/outbox), one
 *    detached child process group per job; designed for a `network_mode: none` container.
 *  - `--child`: internal per-job entrypoint (run one package from stdin to stdout).
 *  - default: run one stdin/stdout job (`INSPECTION_QUEUE_ONCE` is only for queue mode).
 */

import { runInspectionChildMode } from './child.js';
import { runInspectionQueue, type QueueLogLevel } from './queue.js';

const LOG_LEVELS: Record<QueueLogLevel | 'silent', number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

function logThreshold(): number {
  const raw = (process.env.INSPECTION_WORKER_LOG_LEVEL ?? 'info').trim().toLowerCase();
  return LOG_LEVELS[raw as keyof typeof LOG_LEVELS] ?? LOG_LEVELS.info;
}

function log(level: QueueLogLevel, msg: string, fields: Record<string, unknown> = {}): void {
  if (LOG_LEVELS[level] < logThreshold()) return;
  const record: Record<string, unknown> = { level, ts: new Date().toISOString(), msg };
  for (const [key, value] of Object.entries(fields)) {
    // Only identifiers, enums, limits and timings ever appear in worker logs.
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      value === null
    ) {
      record[key] = typeof value === 'string' ? value.slice(0, 200) : value;
    }
  }
  process.stderr.write(`${JSON.stringify(record)}\n`);
}

process.on('uncaughtException', (error) => {
  log('error', 'inspection_worker_crashed', { error: error.name });
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  log('error', 'inspection_worker_unhandled_rejection', {
    error: reason instanceof Error ? reason.name : 'Unknown',
  });
  process.exit(1);
});

if (process.env.INSPECTION_NO_NETWORK !== '0') {
  globalThis.fetch = (() =>
    Promise.reject(new Error('The inspection worker has no network access.'))) as typeof fetch;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--child')) {
    await runInspectionChildMode();
    return;
  }
  const queueIndex = args.indexOf('--queue');
  if (queueIndex !== -1) {
    const root = args[queueIndex + 1] ?? process.env.INSPECTION_QUEUE_DIR ?? '/data/inspection-queue';
    const controller = new AbortController();
    const stop = (): void => controller.abort();
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    await runInspectionQueue({
      root,
      once: process.env.INSPECTION_QUEUE_ONCE === '1',
      signal: controller.signal,
      log,
    });
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    return;
  }
  await runInspectionChildMode();
}

try {
  await main();
  process.exit(0);
} catch (error) {
  // Never print untrusted input or paths from malformed job content.
  log('error', 'inspection_worker_failed', {
    error: error instanceof Error ? error.name : 'Unknown',
  });
  process.exit(1);
}

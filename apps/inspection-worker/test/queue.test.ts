/**
 * Hardened inspection queue worker tests: strict schema/identity rejection, no symlink
 * following, private permissions, process-group deadline kills, bounded concurrency, stale
 * recovery and guaranteed queue/process cleanup.
 */

import { lstat, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { MIME, inspectRenderPackageSchema, inspectResultSchema } from '@curio/shared';
import { ensurePrivateQueueDirs, runInspectionQueue, sweepInspectionQueueDir } from '../src/queue.js';

const SHA = 'a'.repeat(64);
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function tempDir(prefix = 'curio-inspect-queue-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function jobId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function makeJob(id: string, overrides: Record<string, unknown> = {}) {
  return inspectRenderPackageSchema.parse({
    job_id: id,
    source: {
      provenance: { source_kind: 'draft', content_sha256: SHA },
      type: MIME.HTML,
      title: 'Fixture',
      content: '<!doctype html><html><body>ok</body></html>',
    },
    options: { viewport: 'desktop', deadline_ms: 500 },
    ...overrides,
  });
}

/** A valid, bounded unavailable result shape understood by the server client. */
function failureJson(id: string): string {
  return JSON.stringify({
    status: 'unavailable',
    job_id: id,
    elapsed_ms: 1,
    error: {
      code: 'worker_unavailable',
      category: 'unavailable',
      message: 'The inspection worker is unavailable.',
      details: { reason: 'worker_crashed' },
    },
    visual_judgment: 'not_available',
    summary: {
      job_id: id,
      source_kind: 'draft',
      content_sha256: SHA,
      status: 'unavailable',
      error_code: 'worker_unavailable',
      visual_judgment: 'not_available',
      viewport_kind: 'desktop',
      viewport_width: 1280,
      viewport_height: 800,
      theme: 'light',
      capture_count: 0,
      capture_bytes: 0,
      step_count: 0,
      elapsed_ms: 1,
      diagnostics: {
        entry_count: 0,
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
        accessibility_hint_count: 0,
        accessibility_hint_kinds: [],
        capability_limitations: [],
      },
    },
  });
}

async function writeFakeChild(dir: string, body: string): Promise<string> {
  const script = path.join(dir, 'fake-child.mjs');
  await writeFile(script, body, 'utf8');
  return script;
}

async function writeJob(dirs: { inbox: string }, id: string, job: unknown): Promise<void> {
  await writeFile(path.join(dirs.inbox, `${id}.job.json`), typeof job === 'string' ? job : JSON.stringify(job), {
    mode: 0o600,
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForDead(pid: number, timeoutMs = 3000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!pidAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(pidAlive(pid), `process ${pid} survived`).toBe(false);
}

describe('inspection worker queue: validation, permissions and isolation', () => {
  it('writes a validated private result atomically and cleans all transient job files', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const id = jobId(1);
    await writeJob(dirs, id, makeJob(id));
    const script = await writeFakeChild(
      root,
      `let input='';process.stdin.setEncoding('utf8');for await (const c of process.stdin) input+=c;const job=JSON.parse(input);const id=job.job_id;process.stdout.write(${JSON.stringify(failureJson('__ID__'))}.replaceAll('__ID__',id));`,
    );
    await runInspectionQueue({ root, once: true, concurrency: 1, graceMs: 2_000, childEntry: script });

    expect(await readdir(dirs.inbox)).toEqual([]);
    expect(await readdir(dirs.processing)).toEqual([]);
    const results = await readdir(dirs.outbox);
    expect(results).toEqual([`${id}.result.json`]);
    const raw = await readFile(path.join(dirs.outbox, results[0]!), 'utf8');
    const parsed = inspectResultSchema.parse(JSON.parse(raw));
    expect(parsed.job_id).toBe(id);
    expect(parsed.status).toBe('unavailable');
    expect((await stat(path.join(dirs.outbox, results[0]!))).mode & 0o777).toBe(0o600);
    for (const dir of [dirs.root, dirs.inbox, dirs.processing, dirs.outbox]) {
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
    }
  });

  it('rejects malformed and identity-mismatched jobs without launching a child and never follows symlinks', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const outside = path.join(root, 'outside-secret.txt');
    await writeFile(outside, 'TOP_SECRET_OUTSIDE', 'utf8');
    const marker = path.join(root, 'child-ran.txt');
    const script = await writeFakeChild(
      root,
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    );

    const malformedId = jobId(2);
    const mismatchId = jobId(3);
    const symlinkId = jobId(4);
    await writeJob(dirs, malformedId, '{not json');
    await writeJob(dirs, mismatchId, makeJob(jobId(99)));
    await symlink(outside, path.join(dirs.inbox, `${symlinkId}.job.json`));
    await writeFile(path.join(dirs.inbox, 'not-a-uuid.job.json'), '{}', { mode: 0o600 });

    await runInspectionQueue({ root, once: true, concurrency: 2, graceMs: 2_000, childEntry: script });

    expect(await lstat(marker).catch(() => null)).toBeNull();
    expect(await readFile(outside, 'utf8')).toBe('TOP_SECRET_OUTSIDE');
    expect(await lstat(path.join(dirs.inbox, `${symlinkId}.job.json`)).catch(() => null)).toBeNull();
    expect(await readdir(dirs.inbox)).toEqual(['not-a-uuid.job.json']);
    expect(await readdir(dirs.processing)).toEqual([]);
    const outbox = (await readdir(dirs.outbox)).sort();
    expect(outbox).toEqual([`${malformedId}.result.json`, `${mismatchId}.result.json`].sort());
    for (const name of outbox) {
      const parsed = inspectResultSchema.parse(JSON.parse(await readFile(path.join(dirs.outbox, name), 'utf8')));
      expect(parsed.status).toBe('unavailable');
      if (parsed.status !== 'ok') expect(parsed.error.code).toBe('invalid_job');
    }
  });

  it('sweeps stale entries and symlinks without touching unrelated targets', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const outside = path.join(root, 'keep-me.txt');
    await writeFile(outside, 'KEEP', 'utf8');
    const old = new Date(Date.now() - 60_000);
    for (const dir of [dirs.inbox, dirs.processing, dirs.outbox]) {
      const stale = path.join(dir, `${jobId(5)}.job.json`);
      await writeFile(stale, '{}', { mode: 0o600 });
      await utimes(stale, old, old);
    }
    const link = path.join(dirs.outbox, `${jobId(6)}.result.json`);
    await symlink(outside, link);
    const swept = await sweepInspectionQueueDir(dirs.outbox, 1_000);
    expect(swept.jobs).toBe(0);
    expect(await lstat(link).catch(() => null)).toBeNull();
    expect(await readFile(outside, 'utf8')).toBe('KEEP');
    expect(await readdir(dirs.inbox)).toEqual([`${jobId(5)}.job.json`]);
  });
});

describe('inspection worker queue: deadlines, process groups and concurrency', () => {
  it('kills the child process group including hung browser descendants on deadline', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const pidsFile = path.join(root, 'pids.json');
    const script = await writeFakeChild(
      root,
      `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
process.stdin.resume();
setInterval(() => {}, 1000);
`,
    );
    const id = jobId(7);
    const job = makeJob(id);
    job.options.deadline_ms = 400;
    await writeJob(dirs, id, job);

    const started = Date.now();
    await runInspectionQueue({ root, once: true, concurrency: 1, graceMs: 200, childEntry: script });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(5_000);

    const pids = JSON.parse(await readFile(pidsFile, 'utf8')) as { child: number; grandchild: number };
    await waitForDead(pids.child);
    await waitForDead(pids.grandchild);

    const result = inspectResultSchema.parse(
      JSON.parse(await readFile(path.join(dirs.outbox, `${id}.result.json`), 'utf8')),
    );
    expect(result.status).toBe('render_failed');
    if (result.status !== 'ok') {
      expect(result.error.code).toBe('render_timeout');
      expect(result.error.details?.reason).toBe('timeout');
    }
    expect(await readdir(dirs.inbox)).toEqual([]);
    expect(await readdir(dirs.processing)).toEqual([]);
  });

  it('bounds concurrency across queued jobs and cleans each process group after completion', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const trace = path.join(root, 'trace.jsonl');
    const script = await writeFakeChild(
      root,
      `
import { appendFileSync } from 'node:fs';
let input='';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const job = JSON.parse(input);
const id = job.job_id;
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ type: 'start', id, ts: Date.now(), pid: process.pid }) + '\\n');
await new Promise((resolve) => setTimeout(resolve, 150));
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ type: 'end', id, ts: Date.now(), pid: process.pid }) + '\\n');
process.stdout.write(${JSON.stringify(failureJson('__ID__'))}.replaceAll('__ID__', id));
`,
    );
    const ids = [jobId(8), jobId(9), jobId(10), jobId(11)];
    for (const id of ids) await writeJob(dirs, id, makeJob(id));

    await runInspectionQueue({ root, once: true, concurrency: 2, graceMs: 2_000, childEntry: script });

    const events = (await readFile(trace, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: 'start' | 'end'; id: string; ts: number; pid: number });
    expect(events).toHaveLength(8);
    const intervals = new Map<string, { start: number; end: number; pid: number }>();
    for (const event of events) {
      const entry = intervals.get(event.id) ?? { start: 0, end: 0, pid: event.pid };
      if (event.type === 'start') entry.start = event.ts;
      else entry.end = event.ts;
      entry.pid = event.pid;
      intervals.set(event.id, entry);
    }
    const points = events.map((event) => ({ ts: event.ts, delta: event.type === 'start' ? 1 : -1 }));
    points.sort((a, b) => (a.ts === b.ts ? a.delta - b.delta : a.ts - b.ts));
    let active = 0;
    let maxActive = 0;
    for (const point of points) {
      active += point.delta;
      maxActive = Math.max(maxActive, active);
    }
    expect(maxActive).toBe(2);
    for (const entry of intervals.values()) await waitForDead(entry.pid);
    expect(await readdir(dirs.inbox)).toEqual([]);
    expect(await readdir(dirs.processing)).toEqual([]);
    expect((await readdir(dirs.outbox)).sort()).toEqual(ids.map((id) => `${id}.result.json`).sort());
  });

  it('cleans up a cancelled worker job and leaves no child process or screenshot file', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const pidFile = path.join(root, 'child.pid');
    const script = await writeFakeChild(
      root,
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stdin.resume(); setInterval(() => {}, 1000);`,
    );
    const id = jobId(12);
    const job = makeJob(id);
    job.options.deadline_ms = 5_000;
    await writeJob(dirs, id, job);

    const controller = new AbortController();
    const running = runInspectionQueue({
      root,
      once: false,
      concurrency: 1,
      graceMs: 2_000,
      childEntry: script,
      signal: controller.signal,
    });
    const until = Date.now() + 3_000;
    while (!(await lstat(pidFile).catch(() => null)) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    controller.abort();
    await running;
    const pid = Number(await readFile(pidFile, 'utf8'));
    await waitForDead(pid);
    expect(await readdir(dirs.inbox)).toEqual([]);
    expect(await readdir(dirs.processing)).toEqual([]);
    const all = await readdir(root);
    expect(all.some((name) => /\.(?:png|jpe?g)$/i.test(name))).toBe(false);
  });
});

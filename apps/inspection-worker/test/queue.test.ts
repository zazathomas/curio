/**
 * Hardened inspection queue worker tests: strict schema/identity rejection, no symlink
 * following, private permissions, process-group deadline kills, bounded concurrency, stale
 * recovery and guaranteed queue/process cleanup.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { compactDecrypt, exportJWK, generateKeyPair } from 'jose';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MIME, buildInspectSummary, inspectRenderPackageSchema, inspectResultSchema } from '@curio/shared';
import { ensurePrivateQueueDirs, readBoundedPrivateFile, runInspectionQueue, sweepInspectionQueueDir } from '../src/queue.js';
import { recoverInspectionWorkspaces, runInspectionChildProcess } from '../src/child.js';

const content = '<!doctype html><html><body>ok</body></html>';
const SHA = createHash('sha256').update(`single\n${content}`).digest('hex');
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
      content,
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

async function writeJob(dirs: { inbox: string }, id: string, job: unknown) {
  const { publicKey, privateKey } = await generateKeyPair('ECDH-ES');
  const digest = createHash('sha256').update(JSON.stringify(job)).digest('hex');
  const payload = typeof job === 'string' ? job : JSON.stringify({ job, job_sha256: digest, result_key: await exportJWK(publicKey) });
  await writeFile(path.join(dirs.inbox, `${id}.job.json`), payload, { mode: 0o600 });
  return async (raw: string) => {
    const { plaintext, protectedHeader } = await compactDecrypt(raw, privateKey);
    expect(protectedHeader).toMatchObject({ alg: 'ECDH-ES', enc: 'A256GCM', kid: id, job_sha256: digest });
    return inspectResultSchema.parse(JSON.parse(new TextDecoder().decode(plaintext)));
  };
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
    const decrypt = await writeJob(dirs, id, makeJob(id));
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
    const parsed = await decrypt(raw);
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
    const unkeyedId = jobId(18);
    await writeJob(dirs, unkeyedId, JSON.stringify(makeJob(unkeyedId)));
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
    expect(outbox).toEqual([malformedId, mismatchId, unkeyedId].map((id) => `${id}.result.json`).sort());
    for (const name of outbox) {
      const parsed = inspectResultSchema.parse(JSON.parse(await readFile(path.join(dirs.outbox, name), 'utf8')));
      expect(parsed.status).toBe('unavailable');
      if (parsed.status !== 'ok') expect(parsed.error.code).toBe('invalid_job');
    }
  });

  it('never replaces another consumer’s live claim with a duplicate UUID', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const id = jobId(23);
    const job = makeJob(id, { options: { deadline_ms: 5000 } });
    const decrypt = await writeJob(dirs, id, job);
    const marker = path.join(root, 'starts');
    const release = path.join(root, 'release');
    const script = await writeFakeChild(root, `
      import { appendFileSync, existsSync } from 'node:fs';
      appendFileSync(${JSON.stringify(marker)}, 'x');
      while (!existsSync(${JSON.stringify(release)})) await new Promise(r => setTimeout(r, 10));
      process.stdout.write(${JSON.stringify(failureJson(id))});
    `);
    const options = { root, once: true, concurrency: 1, childEntry: script };
    const first = runInspectionQueue(options);
    try {
      await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toBe('x'), { timeout: 3000 });
      const claim = path.join(dirs.processing, `${id}.job.json`);
      const original = await stat(claim, { bigint: true });
      await writeJob(dirs, id, job);
      await runInspectionQueue(options);
      expect((await stat(claim, { bigint: true })).ino).toBe(original.ino);
      expect(await readdir(dirs.inbox)).toEqual([]);
    } finally {
      await writeFile(release, 'go');
      await first;
    }
    expect(await readFile(marker, 'utf8')).toBe('x');
    expect(await readdir(dirs.outbox)).toEqual([`${id}.result.json`]);
    expect(await decrypt(await readFile(path.join(dirs.outbox, `${id}.result.json`), 'utf8')))
      .toEqual(inspectResultSchema.parse(JSON.parse(failureJson(id))));
  });

  it('rejects wrong or missing representation and asset pins even with a fresh envelope digest', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const marker = path.join(root, 'started');
    const script = await writeFakeChild(root, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'x');`);
    const { provenance, type } = makeJob(jobId(1)).source;
    const artifact = { ...provenance, source_kind: 'artifact', version: 1, artifact: 'demo' };
    const sources = [
      { source: { provenance, type, content: 'changed' } },
      { source: { provenance, type, rendered_html: content } },
      { source: { provenance: { ...provenance, rendered_sha256: SHA }, type, files: { 'index.html': content } } },
      ...[{}, { sha256: SHA }].map(pin => ({ source: { provenance, type, content,
        assets: { 'a.png': { mime: 'image/png', byte_length: 1, data_base64: 'YQ==', ...pin } } } })),
      { source: { provenance: artifact, type, content }, compare_source: {
        provenance: { ...artifact, version: 2, rendered_sha256: SHA }, type, rendered_html: content,
      } },
    ];
    for (const [index, snapshots] of sources.entries()) {
      const id = jobId(30 + index);
      await writeJob(dirs, id, makeJob(id, snapshots));
    }
    await runInspectionQueue({ root, once: true, childEntry: script });
    expect(await lstat(marker).catch(() => null)).toBeNull();
    expect(await readdir(dirs.outbox)).toHaveLength(sources.length);
    for (const name of await readdir(dirs.outbox)) {
      expect(JSON.parse(await readFile(path.join(dirs.outbox, name), 'utf8')))
        .toMatchObject({ status: 'unavailable', error: { code: 'invalid_job' } });
    }
  });

  it('rejects a writerless FIFO without losing the only slot or blocking shutdown', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const fifo = path.join(dirs.inbox, `${jobId(13)}.job.json`);
    execFileSync('mkfifo', [fifo]);
    await expect(readBoundedPrivateFile(fifo, 1024)).rejects.toMatchObject({ code: 'unsafe_path' });
    const id = jobId(14);
    await writeJob(dirs, id, makeJob(id));
    const script = await writeFakeChild(root, `process.stdin.resume();process.stdout.write(${JSON.stringify(failureJson(id))});`);
    const controller = new AbortController();
    const running = runInspectionQueue({ root, signal: controller.signal, concurrency: 1, childEntry: script });
    const result = path.join(dirs.outbox, `${id}.result.json`);
    const start = Date.now();
    while (!(await lstat(result).catch(() => null)) && Date.now() - start < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    controller.abort();
    await running;
    expect(Date.now() - start).toBeLessThan(3500);
    expect(await readdir(dirs.inbox)).toEqual([]);
    expect(await readdir(dirs.outbox)).toEqual([`${id}.result.json`]);
  });

  it('fails closed if the outbox is replaced after startup, including during a job', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const outside = await tempDir();
    for (const name of ['unrelated.txt', `${jobId(15)}.result.json`]) {
      await writeFile(path.join(outside, name), 'KEEP');
      await utimes(path.join(outside, name), 1, 1);
    }
    const id = jobId(16);
    await writeJob(dirs, id, makeJob(id));
    const script = await writeFakeChild(root, `
      import { renameSync, symlinkSync } from 'node:fs';
      renameSync(${JSON.stringify(dirs.outbox)}, ${JSON.stringify(path.join(root, 'old'))});
      symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(dirs.outbox)});
      process.stdout.write(${JSON.stringify(failureJson(id))});
    `);
    await expect(runInspectionQueue({ root, once: true, childEntry: script })).rejects.toThrow(/directory changed/);
    expect((await readdir(outside)).sort()).toEqual([`${jobId(15)}.result.json`, 'unrelated.txt']);
    expect(await readdir(path.join(root, 'old'))).toEqual([]);
    expect(await readdir(dirs.processing)).toEqual([]);
  });

  it('publishes no image when the child returns a schema-valid PNG with corrupt scanlines', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const id = jobId(17);
    const job = makeJob(id);
    const decrypt = await writeJob(dirs, id, job);
    const png = await sharp({ create: { width: 1280, height: 800, channels: 3, background: 'red' } }).png().toBuffer();
    png.writeUInt32BE(0, png.indexOf('IDAT') + 4);
    expect(await sharp(png).metadata()).toMatchObject({ width: 1280, height: 800 });
    const diagnostics = {
      entries: [], console_error_count: 0, page_error_count: 0, failed_request_count: 0, csp_violation_count: 0,
      visible_text_chars: 0, visible_media: 0, sampled_nodes: 0, truncated: false, interactive_total: 0,
      interactive_unnamed: 0, images_total: 0, images_without_alt: 0, lang_missing: false,
      accessibility_hints: [], capability_limitations: [],
    };
    const summary = buildInspectSummary({
      job_id: id, provenance: job.source.provenance, status: 'ok', viewport: 'desktop', theme: 'light',
      capture_count: 1, capture_bytes: png.length, step_count: 0, elapsed_ms: 1, diagnostics,
    });
    const payload = inspectResultSchema.parse({
      status: 'ok', job_id: id, elapsed_ms: 1, provenance: job.source.provenance, diagnostics, summary,
      visual_judgment: 'required', captures: [{
        id: 'initial', kind: 'initial', mime: 'image/png', width: 1280, height: 800, viewport: 'desktop', theme: 'light',
        byte_length: png.length, data_base64: png.toString('base64'), geometry: {
          viewport_width: 1280, viewport_height: 800, content_width: 1280, content_height: 800,
          scroll_x: 0, scroll_y: 0, device_scale_factor: 1,
        },
      }],
    });
    const script = await writeFakeChild(root, `process.stdout.write(${JSON.stringify(JSON.stringify(payload))});`);
    await runInspectionQueue({ root, once: true, childEntry: script });
    const result = await decrypt(await readFile(path.join(dirs.outbox, `${id}.result.json`), 'utf8'));
    expect(result).toMatchObject({ status: 'unavailable', error: { code: 'worker_unavailable', details: { reason: 'invalid_payload' } } });
    expect(result).not.toHaveProperty('captures');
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
    const unrelated = path.join(dirs.outbox, 'unrelated.tmp');
    await writeFile(unrelated, 'KEEP');
    await utimes(unrelated, old, old);
    const link = path.join(dirs.outbox, `${jobId(6)}.result.json`);
    await symlink(outside, link);
    const swept = await sweepInspectionQueueDir(dirs.outbox, 1_000);
    expect(swept.jobs).toBe(0);
    expect(await lstat(link).catch(() => null)).toBeNull();
    expect(await readFile(outside, 'utf8')).toBe('KEEP');
    expect(await readFile(unrelated, 'utf8')).toBe('KEEP');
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
    const decrypt = await writeJob(dirs, id, job);

    const started = Date.now();
    await runInspectionQueue({ root, once: true, concurrency: 1, graceMs: 200, childEntry: script });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(5_000);

    const pids = JSON.parse(await readFile(pidsFile, 'utf8')) as { child: number; grandchild: number };
    await waitForDead(pids.child);
    await waitForDead(pids.grandchild);

    const result = await decrypt(await readFile(path.join(dirs.outbox, `${id}.result.json`), 'utf8'));
    expect(result.status).toBe('render_failed');
    if (result.status !== 'ok') {
      expect(result.error.code).toBe('render_timeout');
      expect(result.error.details?.reason).toBe('timeout');
    }
    expect(await readdir(dirs.inbox)).toEqual([]);
    expect(await readdir(dirs.processing)).toEqual([]);
  });

  it.each(['timeout', 'cancel', 'crash'])('contains a detached browser-like child on %s before settling', async (mode) => {
    const root = await tempDir();
    const marker = path.join(root, 'pid');
    const script = await writeFakeChild(root, `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const browser = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      browser.unref();
      writeFileSync(${JSON.stringify(marker)}, String(browser.pid));
      ${mode === 'crash' ? 'process.exit(2);' : 'setInterval(() => {}, 1000);'}
    `);
    const controller = new AbortController();
    const job = makeJob(jobId(18));
    const pending = runInspectionChildProcess(job, { childEntry: script, signal: controller.signal, graceMs: mode === 'timeout' ? 400 : 3000 });
    if (mode === 'cancel') {
      const until = Date.now() + 3000;
      while (!(await lstat(marker).catch(() => null)) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      controller.abort();
    }
    await expect(pending).rejects.toMatchObject(mode === 'cancel' ? { cancelled: true } : {
      code: mode === 'timeout' ? 'render_timeout' : 'renderer_crashed',
    });
    expect(pidAlive(Number(await readFile(marker, 'utf8')))).toBe(false);
  });

  it('kills even a stopped job group when the queue supervisor dies abruptly', async () => {
    const root = await tempDir();
    const marker = path.join(root, 'orphan.json');
    const entry = await writeFakeChild(root, `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const browser = spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
      writeFileSync(${JSON.stringify(marker)}, JSON.stringify([process.pid,browser.pid]));
      process.kill(process.pid,'SIGSTOP');
    `);
    const runner = new URL('../src/child.ts', import.meta.url).href;
    const supervisor = spawn(process.execPath, ['--import','tsx','--input-type=module','-e',`
      import { runInspectionChildProcess } from ${JSON.stringify(runner)};
      await runInspectionChildProcess(${JSON.stringify(makeJob(jobId(17)))}, {childEntry:${JSON.stringify(entry)}, graceMs:10000});
    `], { stdio:'ignore', env: { ...process.env, TMPDIR: root } });
    let pids: number[] = [];
    try {
      await vi.waitFor(async () => { pids = JSON.parse(await readFile(marker,'utf8')); }, { timeout:5000 });
      supervisor.kill('SIGKILL');
      for (const pid of pids) await waitForDead(pid);
    } finally {
      supervisor.kill('SIGKILL');
      for (const pid of pids) if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  });

  it('recovers abandoned job roots but skips current jobs and unrelated entries', async () => {
    const tmp = await tempDir();
    vi.stubEnv('TMPDIR', tmp);
    try {
      await recoverInspectionWorkspaces();
      const root = path.join(tmp, `curio-inspection-${process.geteuid?.()}`);
      const live = await mkdtemp(path.join(root, `job-${process.pid}-`));
      const old = await mkdtemp(path.join(root, `job-${process.pid}-`));
      await writeFile(path.join(old, 'profile'), 'temporary');
      await utimes(old, 1, 1);
      const unrelated = await mkdtemp(path.join(root, 'other-'));
      await recoverInspectionWorkspaces();
      expect((await readdir(root)).sort()).toEqual([path.basename(live), path.basename(unrelated)].sort());
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['cancel', 'timeout', 'crash'])('reaps a hung sandboxed Playwright Chromium and its workspace on %s', async (mode) => {
    const root = await tempDir();
    const marker = path.join(root, 'browser.pid');
    const frame = new URL('../src/browser/frame.ts', import.meta.url).href;
    const script = await writeFakeChild(root, `
      import childProcess from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      let browserPid, profile;
      const spawn = childProcess.spawn;
      childProcess.spawn = (...args) => {
        const child = spawn(...args);
        if (args[1]?.includes('--remote-debugging-pipe')) {
          browserPid = child.pid;
          profile = args[1].find(a => a.startsWith('--user-data-dir=')).split('=')[1];
        }
        return child;
      };
      const { launchInspectionChromium } = await import(${JSON.stringify(frame)});
      const browser = await launchInspectionChromium();
      await browser.newPage();
      process.kill(browserPid, 'SIGSTOP');
      const { TMPDIR, HOME, XDG_CONFIG_HOME, XDG_CACHE_HOME } = process.env;
      writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ browserPid, profile, TMPDIR, HOME, XDG_CONFIG_HOME, XDG_CACHE_HOME }));
      ${mode === 'crash' ? "process.kill(process.pid, 'SIGKILL');" : 'setInterval(() => {}, 1000);'}
    `);
    const controller = new AbortController();
    const job = makeJob(jobId(19));
    job.options.deadline_ms = mode === 'timeout' ? 4000 : 10000;
    const pending = runInspectionChildProcess(job, { childEntry: script, signal: controller.signal, graceMs: 0 });
    if (mode === 'cancel') {
      const until = Date.now() + 8000;
      while (!(await lstat(marker).catch(() => null)) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      controller.abort();
    }
    await expect(pending).rejects.toMatchObject(mode === 'cancel' ? { cancelled: true } : {
      code: mode === 'timeout' ? 'render_timeout' : 'renderer_crashed',
    });
    const info = JSON.parse(await readFile(marker, 'utf8'));
    expect(pidAlive(info.browserPid)).toBe(false);
    expect(info.TMPDIR).toContain(`/job-${process.pid}-`);
    expect(info).toMatchObject({ HOME: info.TMPDIR, XDG_CONFIG_HOME: info.TMPDIR, XDG_CACHE_HOME: info.TMPDIR });
    expect(info.profile.startsWith(`${info.TMPDIR}/`)).toBe(true);
    await expect(lstat(info.TMPDIR)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('bounds concurrency across queued jobs and cleans each process group after completion', async () => {
    const root = await tempDir();
    const dirs = await ensurePrivateQueueDirs(root);
    const trace = path.join(root, 'trace.jsonl');
    const script = await writeFakeChild(
      root,
      `
import { appendFileSync, readFileSync } from 'node:fs';
let input='';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const job = JSON.parse(input);
const id = job.job_id;
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ type: 'start', id, ts: Date.now(), pid: process.pid }) + '\\n');
// Hold until a second job is running too, however slowly it starts; then linger so that a third
// job, if the limit were not enforced, would be caught overlapping.
const until = Date.now() + 10_000;
while (readFileSync(${JSON.stringify(trace)}, 'utf8').split('"start"').length < 3 && Date.now() < until) {
  await new Promise((resolve) => setTimeout(resolve, 10));
}
await new Promise((resolve) => setTimeout(resolve, 150));
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ type: 'end', id, ts: Date.now(), pid: process.pid }) + '\\n');
process.stdout.write(${JSON.stringify(failureJson('__ID__'))}.replaceAll('__ID__', id));
`,
    );
    const ids = [jobId(8), jobId(9), jobId(10), jobId(11)];
    for (const id of ids) {
      const job = makeJob(id);
      job.options.deadline_ms = 15_000;
      await writeJob(dirs, id, job);
    }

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

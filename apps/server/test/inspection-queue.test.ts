/**
 * Server inspection queue client tests: disabled/unavailable workers, private queue
 * admission, cross-instance bounded concurrency, quotas, malformed/oversized results,
 * image encoding/dimension validation, symlink safety, cancellation and cleanup.
 */

import { lstat, mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import {
  MIME,
  buildInspectSummary,
  inspectRenderPackageSchema,
  inspectResultSchema,
  type InspectDiagnostics,
  type InspectRenderPackage,
  type InspectResult,
} from '@curio/shared';
import { loadConfig, type AppConfig } from '../src/config.js';
import {
  InspectionQueueService,
  MAX_INSPECTION_JOBS_PER_CREDENTIAL,
  MAX_INSPECTION_JOBS_PER_USER,
  inspectionFailureResult,
  validateInspectionQueueResult,
} from '../src/services/inspectionQueue.js';

const SHA = 'a'.repeat(64);
const dirs: string[] = [];
const timers: ReturnType<typeof setTimeout>[] = [];

afterEach(async () => {
  for (const timer of timers.splice(0)) clearTimeout(timer);
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function tempDir(prefix = 'curio-server-inspect-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function jobId(n: number): string {
  return `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function makeJob(id: string, deadline = 500): InspectRenderPackage {
  return inspectRenderPackageSchema.parse({
    job_id: id,
    source: {
      provenance: { source_kind: 'draft', content_sha256: SHA },
      type: MIME.HTML,
      title: 'Fixture',
      content: '<!doctype html><html><body>ok</body></html>',
    },
    options: { viewport: 'desktop', deadline_ms: deadline },
  });
}

function testConfig(queueDir: string, extra: Record<string, string> = {}): AppConfig {
  return loadConfig({
    NODE_ENV: 'test',
    BASE_URL: 'http://localhost:3000',
    SQLITE_PATH: ':memory:',
    SESSION_SECRET: 'x'.repeat(40),
    AUTH_MODE: 'local',
    LOG_LEVEL: 'silent',
    INSPECTION_ENABLED: 'true',
    INSPECTION_QUEUE_DIR: queueDir,
    ...extra,
  });
}

function diagnostics(): InspectDiagnostics {
  return {
    entries: [],
    console_error_count: 0,
    page_error_count: 0,
    failed_request_count: 0,
    csp_violation_count: 0,
    visible_text_chars: 4,
    visible_media: 0,
    sampled_nodes: 2,
    truncated: false,
    interactive_total: 0,
    interactive_unnamed: 0,
    images_total: 0,
    images_without_alt: 0,
    lang_missing: false,
    accessibility_hints: [],
    capability_limitations: ['storage_disabled', 'external_network_blocked'],
  };
}

async function successResult(job: InspectRenderPackage): Promise<Extract<InspectResult, { status: 'ok' }>> {
  const png = await sharp({
    create: { width: 8, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const diagnosticsValue = diagnostics();
  const captureBytes = png.byteLength;
  const summary = buildInspectSummary({
    job_id: job.job_id,
    provenance: job.source.provenance,
    status: 'ok',
    viewport: job.options.viewport,
    theme: job.options.theme,
    capture_count: 1,
    capture_bytes: captureBytes,
    step_count: 0,
    elapsed_ms: 10,
    diagnostics: diagnosticsValue,
  });
  const result = inspectResultSchema.parse({
    status: 'ok',
    job_id: job.job_id,
    elapsed_ms: 10,
    provenance: job.source.provenance,
    captures: [
      {
        id: 'initial',
        kind: 'initial',
        mime: 'image/png',
        data_base64: png.toString('base64'),
        byte_length: captureBytes,
        width: 8,
        height: 8,
        geometry: {
          viewport_width: 1280,
          viewport_height: 800,
          content_width: 8,
          content_height: 8,
          scroll_x: 0,
          scroll_y: 0,
          device_scale_factor: 1,
        },
        viewport: 'desktop',
        theme: 'light',
      },
    ],
    diagnostics: diagnosticsValue,
    visual_judgment: 'required',
    summary,
  });
  if (result.status !== 'ok') throw new Error('Expected a successful fixture');
  return result;
}

async function waitForFile(filePath: string, timeoutMs = 2_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await lstat(filePath).then(() => true, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${path.basename(filePath)}`);
}

async function writeResultFile(outbox: string, id: string, content: string | Buffer): Promise<void> {
  const temp = path.join(outbox, `.${id}.${Math.random().toString(36).slice(2)}.tmp`);
  await writeFile(temp, content);
  await rename(temp, path.join(outbox, `${id}.result.json`));
}

function respondWith(
  queueDir: string,
  id: string,
  make: () => Promise<string | Buffer>,
): Promise<void> {
  const inboxFile = path.join(queueDir, 'inbox', `${id}.job.json`);
  const outbox = path.join(queueDir, 'outbox');
  return (async () => {
    await waitForFile(inboxFile);
    const content = await make();
    await writeResultFile(outbox, id, content);
  })();
}

describe('inspection queue server client: availability and admission', () => {
  it('returns a typed unavailable result when inspection is disabled, without touching the queue', async () => {
    const root = await tempDir();
    const queueDir = path.join(root, 'queue');
    const service = new InspectionQueueService({ config: testConfig(queueDir, { INSPECTION_ENABLED: 'false' }) });
    expect(service.enabled).toBe(false);
    const result = await service.execute(makeJob(jobId(1)));
    expect(result.status).toBe('unavailable');
    if (result.status !== 'ok') {
      expect(result.error.code).toBe('worker_unavailable');
      expect(result.visual_judgment).toBe('not_available');
    }
    expect(await lstat(queueDir).catch(() => null)).toBeNull();
  });

  it('rejects malformed packages before queueing', async () => {
    const root = await tempDir();
    const queueDir = path.join(root, 'queue');
    const service = new InspectionQueueService({ config: testConfig(queueDir) });
    const malformed = { job_id: 'not-a-uuid', source: {}, options: {} } as unknown as InspectRenderPackage;
    await expect(service.execute(malformed)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(await lstat(queueDir).catch(() => null)).toBeNull();
  });

  it('runs a valid queued job, validates its image result and removes every transient file', async () => {
    const root = await tempDir();
    const queueDir = path.join(root, 'queue');
    const svc = new InspectionQueueService({ config: testConfig(queueDir) });
    const id = jobId(2);
    const job = makeJob(id);
    let response: string | Buffer = '';
    const responder = respondWith(queueDir, id, async () => {
      response = JSON.stringify(await successResult(job));
      return response;
    });
    const result = await svc.execute(job, { actor: { userId: 'u1', tokenId: 't1' } });
    await responder;
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.captures).toHaveLength(1);
      expect(result.summary.capture_count).toBe(1);
    }
    for (const sub of ['inbox', 'processing', 'outbox']) {
      expect(await readdir(path.join(queueDir, sub))).toEqual([]);
    }
    expect(svc.quotas()).toEqual({ users: {}, credentials: {} });
  });

  it('admits simultaneous first submissions and rejects an unsafe existing directory', async () => {
    const queue = path.join(await tempDir(), 'queue');
    const config = testConfig(queue);
    await Promise.all([41, 42].map(async (n) => {
      const job = makeJob(jobId(n));
      const responder = respondWith(queue, job.job_id, async () => JSON.stringify(await successResult(job)));
      const result = await new InspectionQueueService({ config }).execute(job);
      await responder;
      expect(result.status).toBe('ok');
    }));
    await rm(path.join(queue, 'processing'), { recursive: true });
    await symlink(await tempDir(), path.join(queue, 'processing'));
    await expect(new InspectionQueueService({ config }).execute(makeJob(jobId(43))))
      .rejects.toMatchObject({ code: 'inspection_queue_unavailable' });
  });

  it('never reads or cleans through a directory substituted during result polling', async () => {
    const root = await tempDir();
    const outside = await tempDir();
    const job = makeJob(jobId(44));
    const name = `${job.job_id}.result.json`;
    const sentinel = JSON.stringify(await successResult(job));
    await writeFile(path.join(outside, name), sentinel);
    const svc = new InspectionQueueService({ config: testConfig(root), queueLimits: { pollMs: 100 } });
    const pending = svc.execute(job);
    await waitForFile(path.join(root, 'inbox', `${job.job_id}.job.json`));
    await rename(path.join(root, 'outbox'), path.join(root, 'previous'));
    await symlink(outside, path.join(root, 'outbox'));
    await expect(pending).rejects.toMatchObject({ code: 'inspection_queue_unavailable' });
    expect(await readFile(path.join(outside, name), 'utf8')).toBe(sentinel);
    expect(await readdir(outside)).toEqual([name]);
    expect(await readdir(path.join(root, 'inbox'))).toEqual([]);
  });

  it('does not follow a replacement inbox between initialization and admission', async () => {
    const root = await tempDir();
    const outside = await tempDir();
    const sentinel = path.join(outside, `${jobId(45)}.job.json`);
    await writeFile(sentinel, 'KEEP');
    await utimes(sentinel, 1, 1);
    const lock = path.join(root, '.admission.lock');
    await mkdir(lock);
    const svc = new InspectionQueueService({ config: testConfig(root) });
    const pending = svc.execute(makeJob(jobId(46)));
    await waitForFile(path.join(root, 'outbox'));
    await rename(path.join(root, 'inbox'), path.join(root, 'previous'));
    await symlink(outside, path.join(root, 'inbox'));
    await rm(lock, { recursive: true });
    await expect(pending).rejects.toMatchObject({ code: 'inspection_queue_unavailable' });
    expect(await readFile(sentinel, 'utf8')).toBe('KEEP');
    expect(await readdir(outside)).toEqual([path.basename(sentinel)]);
  });

  it('charges slot and admission lock waits to the same request deadline and releases quotas', async () => {
    const root = await tempDir();
    const svc = new InspectionQueueService({ config: testConfig(root), queueLimits: { maxConcurrent: 1, pollMs: 10 } });
    const controller = new AbortController();
    const first = svc.execute(makeJob(jobId(47), 5_000), { signal: controller.signal });
    const firstName = `${jobId(47)}.job.json`;
    await waitForFile(path.join(root, 'inbox', firstName));
    const request = { timeoutMs: 80, userId: 'waiter', credentialId: 'token' };
    const timeout = { status: 'unavailable', error: { details: { reason: 'timeout' } } };
    try {
      const start = Date.now();
      expect(await svc.execute(makeJob(jobId(48)), request)).toMatchObject(timeout);
      expect(Date.now() - start).toBeLessThan(800);
      expect(svc.quotas()).toEqual({ users: {}, credentials: {} });
      expect(await readdir(path.join(root, 'inbox'))).toEqual([firstName]);
    } finally {
      controller.abort();
      await expect(first).rejects.toMatchObject({ code: 'inspection_cancelled' });
    }
    await mkdir(path.join(root, '.admission.lock'));
    const start = Date.now();
    expect(await svc.execute(makeJob(jobId(49)), request)).toMatchObject(timeout);
    expect(Date.now() - start).toBeLessThan(800);
    expect(svc.quotas()).toEqual({ users: {}, credentials: {} });
    expect(await readdir(path.join(root, 'inbox'))).toEqual([]);
  });

  it('rejects malformed, mismatched and invalid-image results as unavailable and cleans up', async () => {
    const root = await tempDir();
    const queueDir = path.join(root, 'queue');
    const svc = new InspectionQueueService({ config: testConfig(queueDir), queueLimits: { waitGraceMs: 100, pollMs: 5 } });
    const id = jobId(3);
    const job = makeJob(id, 100);

    const malformed = respondWith(queueDir, id, async () => '{not-json');
    const result = await svc.execute(job);
    await malformed;
    expect(result.status).toBe('unavailable');
    if (result.status !== 'ok') {
      expect(result.error.code).toBe('worker_unavailable');
      expect(result.error.details?.reason).toBe('unreadable_result');
    }

    const id2 = jobId(4);
    const job2 = makeJob(id2, 100);
    const wrongIdentity = inspectResultSchema.parse(await successResult(job2));
    const shuffled = { ...wrongIdentity, job_id: jobId(99) };
    const mismatched = respondWith(queueDir, id2, async () => JSON.stringify(shuffled));
    const result2 = await svc.execute(job2);
    await mismatched;
    expect(result2.status).toBe('unavailable');
    if (result2.status !== 'ok') expect(result2.error.details?.reason).toBe('invalid_payload');

    const id3 = jobId(5);
    const job3 = makeJob(id3, 100);
    const badDims = await successResult(job3);
    badDims.captures[0]!.width = 9;
    const badDimsResponder = respondWith(queueDir, id3, async () => JSON.stringify(badDims));
    const result3 = await svc.execute(job3);
    await badDimsResponder;
    expect(result3.status).toBe('unavailable');
    if (result3.status !== 'ok') expect(result3.error.details?.reason).toBe('invalid_payload');

    const id4 = jobId(6);
    const job4 = makeJob(id4, 100);
    const badMime = await successResult(job4);
    badMime.captures[0]!.mime = 'image/jpeg';
    const badMimeResponder = respondWith(queueDir, id4, async () => JSON.stringify(badMime));
    const result4 = await svc.execute(job4);
    await badMimeResponder;
    expect(result4.status).toBe('unavailable');
    if (result4.status !== 'ok') expect(result4.error.details?.reason).toBe('invalid_payload');

    const job5 = makeJob(jobId(50));
    const corrupt = await successResult(job5);
    const capture = corrupt.captures[0]!;
    const png = Buffer.from(capture.data_base64, 'base64');
    png.writeUInt32BE(0, png.indexOf('IDAT') + 4);
    capture.data_base64 = png.toString('base64');
    const corruptResponder = respondWith(queueDir, job5.job_id, async () => JSON.stringify(inspectResultSchema.parse(corrupt)));
    const result5 = await svc.execute(job5);
    await corruptResponder;
    expect(result5).toMatchObject({ status: 'unavailable', error: { details: { reason: 'invalid_payload' } } });
    expect(result5).not.toHaveProperty('captures');

    for (const sub of ['inbox', 'processing', 'outbox']) {
      expect(await readdir(path.join(queueDir, sub))).toEqual([]);
    }
  });

  it('fails closed with a bounded timeout result when no worker answers', async () => {
    const root = await tempDir();
    const queueDir = path.join(root, 'queue');
    const svc = new InspectionQueueService({
      config: testConfig(queueDir),
      queueLimits: { waitGraceMs: 40, pollMs: 5 },
    });
    const job = makeJob(jobId(7), 50);
    const started = Date.now();
    const result = await svc.execute(job);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(result.status).toBe('unavailable');
    if (result.status !== 'ok') {
      expect(result.error.code).toBe('worker_unavailable');
      expect(result.error.details?.reason).toBe('timeout');
      expect(result.error.details?.limit_ms).toBe(50);
    }
    for (const sub of ['inbox', 'processing', 'outbox']) {
      expect(await readdir(path.join(queueDir, sub))).toEqual([]);
    }
  });

  it('bounds admission atomically across service instances and enforces per-user/credential quotas', async () => {
    const root = await tempDir();
    const queueDir = path.join(root, 'queue');
    const config = testConfig(queueDir);
    const svc1 = new InspectionQueueService({
      config,
      queueLimits: { maxJobs: 1, waitGraceMs: 200, pollMs: 5 },
    });
    const svc2 = new InspectionQueueService({
      config,
      queueLimits: { maxJobs: 1, waitGraceMs: 200, pollMs: 5 },
    });
    const controller = new AbortController();
    const firstId = jobId(8);
    const first = svc1.execute(makeJob(firstId, 2_000), { signal: controller.signal });
    await waitForFile(path.join(queueDir, 'inbox', `${firstId}.job.json`));
    await expect(
      svc2.execute(makeJob(jobId(9), 100)),
    ).rejects.toMatchObject({ status: 503, code: 'work_overloaded', details: { reason: 'queue_full' } });
    controller.abort();
    await expect(first).rejects.toMatchObject({ status: 503, code: 'inspection_cancelled' });
    expect(await readdir(path.join(queueDir, 'inbox'))).toEqual([]);

    const quotaSvc = new InspectionQueueService({
      config,
      queueLimits: { maxJobs: 8, waitGraceMs: 80, pollMs: 5, maxJobsPerUser: 1, maxJobsPerCredential: 1 },
    });
    const cu = new AbortController();
    const q1 = quotaSvc.execute(makeJob(jobId(10), 1_000), {
      signal: cu.signal,
      principal: { userId: 'user-a', credentialId: 'cred-a' },
    });
    await waitForFile(path.join(queueDir, 'inbox', `${jobId(10)}.job.json`));
    await expect(
      quotaSvc.execute(makeJob(jobId(11), 60), {
        principal: { userId: 'user-b', credentialId: 'cred-a' },
      }),
    ).rejects.toMatchObject({ status: 429, code: 'rate_limited', details: { scope: 'inspection_credential' } });
    await expect(
      quotaSvc.execute(makeJob(jobId(12), 60), {
        principal: { userId: 'user-a', credentialId: 'cred-b' },
      }),
    ).rejects.toMatchObject({ status: 429, code: 'rate_limited', details: { scope: 'inspection_user' } });
    cu.abort();
    await expect(q1).rejects.toMatchObject({ status: 503, code: 'inspection_cancelled' });
    expect(MAX_INSPECTION_JOBS_PER_USER).toBeGreaterThanOrEqual(MAX_INSPECTION_JOBS_PER_CREDENTIAL);
  });

  it('recovers stale queue entries before enforcing capacity and never follows symlinks to unrelated paths', async () => {
    const root = await tempDir();
    const queueDir = path.join(root, 'queue');
    const inbox = path.join(queueDir, 'inbox');
    const outbox = path.join(queueDir, 'outbox');
    await mkdir(inbox, { recursive: true, mode: 0o700 });
    await mkdir(outbox, { recursive: true, mode: 0o700 });
    await mkdir(path.join(queueDir, 'processing'), { recursive: true, mode: 0o700 });
    const unrelated = path.join(inbox, '.other.tmp');
    await writeFile(unrelated, 'KEEP');
    await utimes(unrelated, 1, 1);
    const staleJob = path.join(inbox, `${jobId(20)}.job.json`);
    await writeFile(staleJob, '{}', { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    await utimes(staleJob, old, old);

    const outside = path.join(root, 'outside.json');
    const id = jobId(21);
    const job = makeJob(id, 60);
    const validResult = JSON.stringify(inspectResultSchema.parse(await successResult(job)));
    await writeFile(outside, validResult, 'utf8');
    const linkPath = path.join(outbox, `${id}.result.json`);
    await symlink(outside, linkPath);
    const linkOld = new Date(Date.now() - 60_000);
    await utimes(linkPath, linkOld, linkOld).catch(() => undefined);

    const svc = new InspectionQueueService({
      config: testConfig(queueDir),
      queueLimits: { maxJobs: 1, staleMs: 1_000, waitGraceMs: 200, pollMs: 5 },
    });
    const responder = respondWith(queueDir, id, async () => validResult);
    const result = await svc.execute(job);
    await responder;
    expect(result.status).toBe('ok');
    expect(await readFile(unrelated, 'utf8')).toBe('KEEP');
    expect(await readFile(outside, 'utf8')).toBe(validResult);
    expect(await lstat(linkPath).catch(() => null)).toBeNull();
  });
});

describe('inspection result validation helpers', () => {
  it('decodes pixels before accepting a PNG or JPEG, not just the image metadata', async () => {
    const result = await successResult(makeJob(jobId(33)));
    const capture = result.captures[0]!;
    const png = Buffer.from(capture.data_base64, 'base64');
    const jpeg = await sharp(png).jpeg().toBuffer();
    const corrupt = Buffer.from(png);
    corrupt.writeUInt32BE(0, corrupt.indexOf('IDAT') + 4);
    expect(await sharp(corrupt).metadata()).toMatchObject({ format: 'png', width: 8, height: 8 });
    for (const [image, mime, expected] of [
      [jpeg, 'image/jpeg', true], [jpeg, 'image/png', false], [corrupt, 'image/png', false],
      [png.subarray(0, -12), 'image/png', false], [Buffer.from('image:main'), 'image/png', false],
    ] as const) {
      const payload = {
        ...result, captures: [{ ...capture, mime, data_base64: image.toString('base64'), byte_length: image.length }],
        summary: { ...result.summary, capture_bytes: image.length },
      };
      expect((await validateInspectionQueueResult(JSON.stringify(payload), result.job_id)).ok).toBe(expected);
    }
  });

  it('rejects images whose encoding or dimensions do not match decoded bytes', async () => {
    const job = makeJob(jobId(30));
    const ok = await successResult(job);
    expect((await validateInspectionQueueResult(JSON.stringify(ok), job.job_id)).ok).toBe(true);
    const wrongDims = await successResult(job);
    wrongDims.captures[0]!.height = 10;
    expect(await validateInspectionQueueResult(JSON.stringify(wrongDims), job.job_id)).toEqual({
      ok: false,
      reason: 'invalid_payload',
    });
    const wrongId = { ...ok, job_id: jobId(31) };
    expect(await validateInspectionQueueResult(JSON.stringify(wrongId), job.job_id)).toEqual({
      ok: false,
      reason: 'invalid_payload',
    });
    expect(await validateInspectionQueueResult('not json', job.job_id)).toEqual({
      ok: false,
      reason: 'unreadable_result',
    });
  });

  it('builds schema-valid failure results without retaining images or raw content', async () => {
    const job = makeJob(jobId(32));
    const failure = inspectionFailureResult(job, {
      code: 'render_timeout',
      category: 'budget',
      message: 'Inspection exceeded its deadline.',
      details: { reason: 'timeout', limit_ms: 50, observed_ms: 51 },
    });
    expect(inspectResultSchema.safeParse(failure).success).toBe(true);
    expect(failure.status).toBe('render_failed');
    expect(failure.summary.capture_count).toBe(0);
    expect(failure.visual_judgment).toBe('not_available');
  });
});

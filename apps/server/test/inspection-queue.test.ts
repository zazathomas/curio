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

async function successResult(job: InspectRenderPackage, options: { width?: number; height?: number; mime?: string } = {}): Promise<InspectResult> {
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
  return inspectResultSchema.parse({
    status: 'ok',
    job_id: job.job_id,
    elapsed_ms: 10,
    provenance: job.source.provenance,
    captures: [
      {
        id: 'initial',
        kind: 'initial',
        mime: options.mime ?? 'image/png',
        data_base64: png.toString('base64'),
        byte_length: captureBytes,
        width: options.width ?? 8,
        height: options.height ?? 8,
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
    const badDims = await successResult(job3, { width: 9 });
    const badDimsResponder = respondWith(queueDir, id3, async () => JSON.stringify(badDims));
    const result3 = await svc.execute(job3);
    await badDimsResponder;
    expect(result3.status).toBe('unavailable');
    if (result3.status !== 'ok') expect(result3.error.details?.reason).toBe('invalid_payload');

    const id4 = jobId(6);
    const job4 = makeJob(id4, 100);
    const badMime = await successResult(job4, { mime: 'image/jpeg' });
    const badMimeResponder = respondWith(queueDir, id4, async () => JSON.stringify(badMime));
    const result4 = await svc.execute(job4);
    await badMimeResponder;
    expect(result4.status).toBe('unavailable');
    if (result4.status !== 'ok') expect(result4.error.details?.reason).toBe('invalid_payload');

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
    expect(await readFile(outside, 'utf8')).toBe(validResult);
    expect(await lstat(linkPath).catch(() => null)).toBeNull();
  });
});

describe('inspection result validation helpers', () => {
  it('rejects schema-valid images whose encoding or dimensions do not match decoded bytes', async () => {
    const job = makeJob(jobId(30));
    const ok = await successResult(job);
    expect((await validateInspectionQueueResult(JSON.stringify(ok), job.job_id)).ok).toBe(true);
    const wrongDims = await successResult(job, { height: 10 });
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

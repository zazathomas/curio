/**
 * Server inspection queue client tests: disabled/unavailable workers, private queue
 * admission, cross-instance bounded concurrency, quotas, malformed/oversized results,
 * image encoding/dimension validation, symlink safety, cancellation and cleanup.
 */

import { createHash } from 'node:crypto';
import { lstat, mkdtemp, mkdir, open, readFile, readdir, rename, rm, symlink, utimes, writeFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInspectionQueue } from '../../inspection-worker/src/queue.js';
import sharp from 'sharp';
import { CompactEncrypt, compactDecrypt, generateKeyPair, importJWK } from 'jose';
import {
  MIME,
  MAX_INSPECTION_SEALED_RESULT_BYTES,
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

const sha256 = (input: string) => createHash('sha256').update(input).digest('hex');
const content = '<!doctype html><html><body>ok</body></html>';
const SHA = sha256(`single\n${content}`);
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
      content,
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
    create: { width: 1280, height: 800, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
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
        width: 1280,
        height: 800,
        geometry: {
          viewport_width: 1280,
          viewport_height: 800,
          content_width: 1280,
          content_height: 800,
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
    const { result_key, job_sha256 } = JSON.parse(await readFile(inboxFile, 'utf8'));
    const content = await make();
    const sealed = await new CompactEncrypt(Buffer.from(content))
      .setProtectedHeader({ alg: 'ECDH-ES', enc: 'A256GCM', kid: id, job_sha256 }).encrypt(await importJWK(result_key, 'ECDH-ES'));
    await writeResultFile(outbox, id, sealed);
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

  it('leaves only ciphertext across interruption and rejects snapshots after restart', async () => {
    const root = await tempDir();
    const job = makeJob(jobId(65), 5000);
    const result = await successResult(job);
    const childEntry = path.join(await tempDir(), 'child.mjs');
    await writeFile(childEntry, `process.stdin.resume(); process.stdout.write(${JSON.stringify(JSON.stringify(result))});`);
    const config = testConfig(root);
    const inbox = path.join(root, 'inbox', `${job.job_id}.job.json`);
    const outbox = path.join(root, 'outbox', `${job.job_id}.result.json`);
    // Publish normally, but keep only the on-volume request as if the server stopped.
    const stop = new AbortController();
    const first = new InspectionQueueService({ config }).execute(job, { signal: stop.signal });
    await waitForFile(inbox);
    const snapshot = await readFile(inbox, 'utf8');
    expect(JSON.parse(snapshot)).toEqual({ job, job_sha256: sha256(JSON.stringify(job)),
      result_key: { kty: 'EC', crv: 'P-256', x: expect.any(String), y: expect.any(String) } });
    stop.abort();
    await expect(first).rejects.toMatchObject({ code: 'inspection_cancelled' });
    await writeFile(inbox, snapshot, { mode: 0o600 });
    await runInspectionQueue({ root, once: true, childEntry });
    const sealed = await readFile(outbox, 'utf8');
    expect(sealed).not.toContain(result.captures[0]!.data_base64);
    expect(sealed).not.toContain('data_base64');
    expect(sealed.split('.')).toHaveLength(5);
    const restartedKeys = await generateKeyPair('ECDH-ES');
    await expect(compactDecrypt(sealed, restartedKeys.privateKey)).rejects.toThrow();
    // Even reusing the exact job ID cannot recover the retained result, nor downgrade to plaintext.
    expect(await new InspectionQueueService({ config }).execute(job))
      .toMatchObject({ status: 'unavailable', summary: { capture_count: 0 } });
    const pending = new InspectionQueueService({ config }).execute(job);
    await waitForFile(inbox);
    await writeResultFile(path.dirname(outbox), job.job_id, JSON.stringify(result));
    expect(await pending).toMatchObject({ status: 'unavailable', summary: { capture_count: 0 } });
    const restarted = new InspectionQueueService({ config }).execute(job);
    await waitForFile(inbox);
    await runInspectionQueue({ root, once: true, childEntry });
    expect(await restarted).toEqual(result);
  });

  it.each(['html', 'content', 'bundle', 'asset', 'comparison', 'title'])('rejects post-admission changes to %s before launch', async (part) => {
    const root = await tempDir();
    const job = makeJob(jobId(66), 5000);
    const provenance = { source_kind: 'artifact', artifact: 'demo', version: 2, content_sha256: SHA };
    const source = { type: MIME.HTML, rendered_html: content, provenance: { ...provenance, rendered_sha256: sha256(content) } };
    const pinned = inspectRenderPackageSchema.parse({
      ...job,
      source: part === 'bundle' ? {
        type: MIME.HTML, files: { 'index.html': content },
        provenance: { ...provenance, rendered_sha256: sha256(`inspection-files\nindex.html\n${content}\n`) },
      } : part === 'content' ? job.source : {
        ...source, title: 'Fixture',
        assets: { 'pic.png': { mime: 'image/png', byte_length: 1, data_base64: 'YQ==', sha256: sha256('a') } },
      },
      ...(part === 'comparison' ? { compare_source: { ...source, provenance: { ...source.provenance, version: 1 } } } : {}),
    });
    const childEntry = path.join(root, 'child.mjs');
    const marker = path.join(root, 'started');
    await writeFile(childEntry, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'x');`);
    const pending = new InspectionQueueService({ config: testConfig(root) }).execute(pinned);
    const file = path.join(root, 'inbox', `${job.job_id}.job.json`);
    await waitForFile(file);
    const original = await readFile(file, 'utf8');
    const envelope = JSON.parse(original);
    const changed = envelope.job.source;
    const replacement = content.replace('ok', 'no');
    if (part === 'html') changed.rendered_html = replacement;
    if (part === 'content') changed.content = replacement;
    if (part === 'bundle') changed.files['index.html'] = replacement;
    if (part === 'asset') changed.assets['pic.png'].data_base64 = 'Yg==';
    if (part === 'comparison') envelope.job.compare_source.rendered_html = replacement;
    if (part === 'title') changed.title = 'Changed';
    expect(JSON.stringify(envelope)).toHaveLength(original.length);
    expect(inspectRenderPackageSchema.parse(envelope.job)).not.toEqual(pinned);
    await writeFile(file, JSON.stringify(envelope));
    await runInspectionQueue({ root, once: true, childEntry });
    expect(await pending).toMatchObject({ status: 'unavailable', summary: { capture_count: 0 } });
    await expect(lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retains the admission digest when a queued package and its digest are both rewritten', async () => {
    const root = await tempDir();
    const job = makeJob(jobId(67), 5000);
    const childEntry = path.join(root, 'child.mjs');
    await writeFile(childEntry, `process.stdin.resume(); process.stdout.write(${JSON.stringify(JSON.stringify(await successResult(job)))});`);
    const pending = new InspectionQueueService({ config: testConfig(root) }).execute(job);
    const file = path.join(root, 'inbox', `${job.job_id}.job.json`);
    await waitForFile(file);
    const envelope = JSON.parse(await readFile(file, 'utf8'));
    envelope.job.source.title = 'Other';
    envelope.job_sha256 = sha256(JSON.stringify(envelope.job));
    await writeFile(file, JSON.stringify(envelope));
    await runInspectionQueue({ root, once: true, childEntry });
    expect(await pending).toMatchObject({ status: 'unavailable', summary: { capture_count: 0 } });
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
    // Listen first: the job may be refused as soon as the directory is swapped.
    const refused = expect(pending).rejects.toMatchObject({ code: 'inspection_queue_unavailable' });
    await rename(path.join(root, 'outbox'), path.join(root, 'previous'));
    await symlink(outside, path.join(root, 'outbox'));
    await refused;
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
    // Listen first: the job may be refused as soon as the directory is swapped.
    const refused = expect(pending).rejects.toMatchObject({ code: 'inspection_queue_unavailable' });
    await rename(path.join(root, 'inbox'), path.join(root, 'previous'));
    await symlink(outside, path.join(root, 'inbox'));
    await rm(lock, { recursive: true });
    await refused;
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

  it('times out before publication when admission leaves time for only one comparison wait', async () => {
    const root = await tempDir();
    const lock = path.join(root, '.admission.lock');
    await mkdir(lock);
    const job = makeJob(jobId(68), 1200);
    const source = (version: number) => ({ ...job.source, provenance: {
      source_kind: 'artifact', artifact: 'demo', version, content_sha256: SHA,
    } });
    const comparison = inspectRenderPackageSchema.parse({
      ...job, source: source(2), compare_source: source(1),
      options: { ...job.options, steps: [{ action: 'wait_for', timeout_ms: 500 }] },
    });
    const probe = await open(root, 'r');
    const prototype: FileHandle = Object.getPrototypeOf(probe);
    await probe.close();
    const sync = vi.spyOn(prototype, 'sync');
    try {
      const pending = new InspectionQueueService({ config: testConfig(root) }).execute(comparison, { timeoutMs: 1200 });
      await waitForFile(path.join(root, 'inbox'));
      await new Promise((resolve) => setTimeout(resolve, 350));
      await rm(lock, { recursive: true });
      expect(await pending).toMatchObject({ status: 'unavailable', error: { details: { reason: 'timeout' } } });
      expect(sync).not.toHaveBeenCalled();
      expect(await readdir(path.join(root, 'inbox'))).toEqual([]);
    } finally {
      sync.mockRestore();
    }
  });

  it('rejects malformed, mismatched and invalid-image results as unavailable and cleans up', async () => {
    const root = await tempDir();
    const queueDir = path.join(root, 'queue');
    const svc = new InspectionQueueService({ config: testConfig(queueDir), queueLimits: { waitGraceMs: 100, pollMs: 5 } });
    // Generous deadlines: the fake worker answers at once, and a slow disk must not time a job out first.
    const id = jobId(3);
    const job = makeJob(id, 5000);

    const malformed = respondWith(queueDir, id, async () => '{not-json');
    const result = await svc.execute(job);
    await malformed;
    expect(result.status).toBe('unavailable');
    if (result.status !== 'ok') {
      expect(result.error.code).toBe('worker_unavailable');
      expect(result.error.details?.reason).toBe('unreadable_result');
    }

    const id2 = jobId(4);
    const job2 = makeJob(id2, 5000);
    const wrongIdentity = inspectResultSchema.parse(await successResult(job2));
    const shuffled = { ...wrongIdentity, job_id: jobId(99) };
    const mismatched = respondWith(queueDir, id2, async () => JSON.stringify(shuffled));
    const result2 = await svc.execute(job2);
    await mismatched;
    expect(result2.status).toBe('unavailable');
    if (result2.status !== 'ok') expect(result2.error.details?.reason).toBe('invalid_payload');

    const id3 = jobId(5);
    const job3 = makeJob(id3, 5000);
    const badDims = await successResult(job3);
    badDims.captures[0]!.width = 9;
    const badDimsResponder = respondWith(queueDir, id3, async () => JSON.stringify(badDims));
    const result3 = await svc.execute(job3);
    await badDimsResponder;
    expect(result3.status).toBe('unavailable');
    if (result3.status !== 'ok') expect(result3.error.details?.reason).toBe('invalid_payload');

    const id4 = jobId(6);
    const job4 = makeJob(id4, 5000);
    const badMime = await successResult(job4);
    badMime.captures[0]!.mime = 'image/jpeg';
    const badMimeResponder = respondWith(queueDir, id4, async () => JSON.stringify(badMime));
    const result4 = await svc.execute(job4);
    await badMimeResponder;
    expect(result4.status).toBe('unavailable');
    if (result4.status !== 'ok') expect(result4.error.details?.reason).toBe('invalid_payload');

    const tinyJob = makeJob(jobId(51), 5000);
    const tiny = await successResult(tinyJob);
    const pixel = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } }).png().toBuffer();
    Object.assign(tiny.captures[0]!, { width: 1, height: 1, data_base64: pixel.toString('base64'), byte_length: pixel.length });
    tiny.summary.capture_bytes = pixel.length;
    const tinyResponder = respondWith(queueDir, tinyJob.job_id, async () => JSON.stringify(tiny));
    const rejected = await svc.execute(tinyJob);
    await tinyResponder;
    expect(rejected).toMatchObject({ status: 'unavailable', error: { details: { reason: 'invalid_payload' } }, summary: { capture_count: 0 } });
    expect(rejected).not.toHaveProperty('captures');

    const job5 = makeJob(jobId(50), 5000);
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

  it('fences a stalled publisher after takeover without releasing its successor', async () => {
    const root = await tempDir();
    const config = testConfig(root);
    const queueLimits = { maxJobs: 1, admissionLockStaleMs: 100, pollMs: 5 };
    const first = new InspectionQueueService({ config, queueLimits });
    const second = new InspectionQueueService({ config, queueLimits });
    const probe = await open(root, 'r');
    const prototype: FileHandle = Object.getPrototypeOf(probe);
    await probe.close();
    const started = [false, false];
    const resume: Array<() => void> = [];
    const stall = (index: number) => new Promise<void>((resolve) => {
      resume[index] = resolve;
      started[index] = true;
    });
    const sync = vi.spyOn(prototype, 'sync').mockImplementationOnce(() => stall(0)).mockImplementationOnce(() => stall(1));
    const controller = new AbortController();
    const submit = (service: InspectionQueueService, n: number) => service.execute(makeJob(jobId(n), 3000),
      { signal: controller.signal }).catch((error: unknown) => error);
    const old = submit(first, 60);
    let current: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(started[0]).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 150));
      current = submit(second, 61);
      await vi.waitFor(() => expect(started[1]).toBe(true));
      const before = await readdir(path.join(root, 'inbox'));
      expect(before).toHaveLength(1);
      expect(before[0]).toContain(`.${jobId(61)}.job.json.`);
      resume[0]!();
      expect(await old).toMatchObject({ code: 'inspection_queue_unavailable' });
      expect(await readdir(path.join(root, 'inbox'))).toEqual(before);
      resume[1]!();
      await waitForFile(path.join(root, 'inbox', `${jobId(61)}.job.json`));
      expect(await submit(first, 62)).toMatchObject({ code: 'work_overloaded' });
      expect(await readdir(path.join(root, 'inbox'))).toEqual([`${jobId(61)}.job.json`]);
    } finally {
      sync.mockRestore();
      controller.abort();
      for (const release of resume) release();
      await Promise.all([old, current]);
    }
  });

  it('withdraws a running worker claim, kills the delayed image producer and leaves no late result', async () => {
    const root = await tempDir();
    const job = makeJob(jobId(63), 5000);
    const childEntry = path.join(root, 'delayed.mjs');
    const pidFile = path.join(root, 'pid');
    await writeFile(childEntry, `import { writeFileSync } from 'node:fs';
      process.stdin.resume(); writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setTimeout(() => process.stdout.write(${JSON.stringify(JSON.stringify(await successResult(job)))}), 1200);`);
    const svc = new InspectionQueueService({ config: testConfig(root), queueLimits: { pollMs: 5 } });
    const controller = new AbortController();
    const pending = svc.execute(job, { signal: controller.signal });
    await waitForFile(path.join(root, 'inbox', `${job.job_id}.job.json`));
    const worker = runInspectionQueue({ root, once: true, childEntry });
    await waitForFile(pidFile, 4000);
    const pid = Number(await readFile(pidFile, 'utf8'));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'inspection_cancelled' });
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 900 });
    await worker;
    await new Promise((resolve) => setTimeout(resolve, 1250));
    for (const name of ['inbox', 'processing', 'outbox']) expect(await readdir(path.join(root, name))).toEqual([]);
  });

  it('withdraws an image already staged by the worker before its atomic result rename', async () => {
    const root = await tempDir();
    const job = makeJob(jobId(64), 5000);
    const childEntry = path.join(root, 'image.mjs');
    await writeFile(childEntry, `process.stdin.resume(); process.stdout.write(${JSON.stringify(JSON.stringify(await successResult(job)))});`);
    const controller = new AbortController();
    const svc = new InspectionQueueService({ config: testConfig(root), queueLimits: { pollMs: 5 } });
    const pending = svc.execute(job, { signal: controller.signal });
    await waitForFile(path.join(root, 'inbox', `${job.job_id}.job.json`));
    const probe = await open(root, 'r');
    const prototype: FileHandle = Object.getPrototypeOf(probe);
    await probe.close();
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    const sync = vi.spyOn(prototype, 'sync').mockImplementationOnce(() => paused);
    const worker = runInspectionQueue({ root, once: true, childEntry });
    try {
      await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce(), { timeout: 3000 });
      const staged = await readFile(path.join(root, 'outbox', `.${job.job_id}.result.json.tmp`), 'utf8');
      expect(staged.split('.')).toHaveLength(5);
      expect(staged).not.toContain('data_base64');
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: 'inspection_cancelled' });
      expect(await readdir(path.join(root, 'outbox'))).toEqual([]);
    } finally {
      resume();
      sync.mockRestore();
      await worker;
    }
    for (const name of ['inbox', 'processing', 'outbox']) expect(await readdir(path.join(root, name))).toEqual([]);
  });

  it('reserves sealed replies across consumers and counts live staging bytes until withdrawal or reclamation', async () => {
    const root = await tempDir();
    const config = testConfig(root);
    const queueLimits = { maxBytes: 2 * MAX_INSPECTION_SEALED_RESULT_BYTES + 4096, pollMs: 10 };
    const a = new InspectionQueueService({ config, queueLimits });
    const b = new InspectionQueueService({ config, queueLimits });
    const controller = new AbortController();
    const first = a.execute(makeJob(jobId(70), 5000), { signal: controller.signal });
    const name = `${jobId(70)}.job.json`;
    await waitForFile(path.join(root, 'inbox', name));
    await rename(path.join(root, 'inbox', name), path.join(root, 'processing', name));
    const stage = path.join(root, 'outbox', `.${jobId(71)}.result.json.tmp`);
    const full = { code: 'work_overloaded', details: { reason: 'queue_full' } };
    let second: Promise<InspectResult> | undefined;
    try {
      await expect(b.execute(makeJob(jobId(70)))).rejects.toMatchObject({ code: 'inspection_queue_unavailable' });
      const held = makeJob(jobId(71));
      const { publicKey } = await generateKeyPair('ECDH-ES');
      const sealed = await new CompactEncrypt(Buffer.from(JSON.stringify(await successResult(held))))
        .setProtectedHeader({ alg: 'ECDH-ES', enc: 'A256GCM', kid: held.job_id, job_sha256: sha256(JSON.stringify(held)) })
        .encrypt(publicKey);
      expect(sealed.length).toBeGreaterThan(4096);
      await writeFile(stage, sealed);
      await expect(b.execute(makeJob(jobId(72)))).rejects.toMatchObject(full);
      const published = path.join(root, 'outbox', `${held.job_id}.result.json`);
      await rename(stage, published);
      await expect(b.execute(makeJob(jobId(72)))).rejects.toMatchObject(full);
      await utimes(published, 1, 1);
      second = b.execute(makeJob(jobId(72), 5000), { signal: controller.signal });
      await waitForFile(path.join(root, 'inbox', `${jobId(72)}.job.json`));
      await expect(a.execute(makeJob(jobId(73)))).rejects.toMatchObject(full);
    } finally {
      controller.abort();
      await Promise.all([first, second].filter(Boolean).map(p => expect(p).rejects.toMatchObject({ code: 'inspection_cancelled' })));
    }
    const next = makeJob(jobId(74));
    const responder = respondWith(root, next.job_id, async () => JSON.stringify(await successResult(next)));
    expect(await a.execute(next)).toMatchObject({ status: 'ok' });
    await responder;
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
      svc2.execute(makeJob(jobId(9), 2_000)),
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
    expect(await sharp(corrupt).metadata()).toMatchObject({ format: 'png', width: 1280, height: 800 });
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

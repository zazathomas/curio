/**
 * Phase 4 bounded overload and admission metrics (assessment item 4.4).
 *
 * Every costly lane (export preparation/worker, esbuild transpilation, AI streams and
 * connector calls) has a per-instance slot cap plus a bounded wait queue. This suite uses
 * deterministic blocked-work fixtures to prove that:
 *  - excess work is refused promptly with the stable `503 work_overloaded` error and a
 *    `Retry-After` hint, while ordinary reads keep working;
 *  - a slot is held through the real end of the work and returned to baseline after
 *    completion, errors, aborts and queued hand-offs;
 *  - oversized upstream responses are bounded and queue retention is swept;
 *  - `/metrics` exposes content-free, low-cardinality lane gauges/counters with HELP text.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../src/context.js';
import type { Connector } from '../src/db/types.js';
import { Metrics } from '../src/routes/health.js';
import { AiCompleteService, MAX_AI_UPSTREAM_BYTES } from '../src/services/aiComplete.js';
import {
  ConnectorService,
  MAX_CONNECTOR_RESPONSE_BYTES,
  mcpCall,
} from '../src/services/connectors.js';
import { ServiceError } from '../src/services/errors.js';
import {
  ExportService,
  MAX_EXPORT_QUEUE_BYTES,
  MAX_EXPORT_QUEUE_JOBS,
  sweepExportQueue,
} from '../src/services/export.js';
import { setTranspileWorkLimit, transpile } from '../src/services/transpile.js';
import {
  WORK_LANES,
  WorkLaneGate,
  workMetricName,
  workRejectionMetricName,
  type WorkLane,
  type WorkRejectionReason,
} from '../src/services/workLimits.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
let tempDir = '';

afterEach(async () => {
  setTranspileWorkLimit(null);
  if (harness) await harness.close();
  harness = undefined;
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = '';
});

async function webActor(h: Harness, session: Session): Promise<Actor> {
  return {
    kind: 'human',
    userId: session.userId,
    email: session.email,
    user: (await h.repo.findUserById(session.userId)) ?? null,
    scopes: [],
    artifactScope: null,
    tokenId: null,
    tokenName: null,
    sessionId: null,
    clientSessionId: null,
    clientName: 'web',
    via: 'web',
    authSource: 'session',
    ip: null,
    userAgent: null,
  };
}

function expectOverload(error: unknown, lane: WorkLane, reason: WorkRejectionReason): ServiceError {
  expect(error).toBeInstanceOf(ServiceError);
  const serviceError = error as ServiceError;
  expect(serviceError.status).toBe(503);
  expect(serviceError.code).toBe('work_overloaded');
  expect(serviceError.message).toContain('Retry in');
  expect(serviceError.details).toMatchObject({
    lane,
    reason,
    limit: expect.any(Number),
    queued_limit: expect.any(Number),
    retry_after: expect.any(Number),
  });
  return serviceError;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('per-instance admission lanes', () => {
  for (const lane of WORK_LANES) {
    it(`${lane} refuses excess work while a slot is held and returns to baseline`, async () => {
      const metrics = new Metrics();
      const gate = WorkLaneGate.create(
        lane,
        { maxConcurrent: 1, maxQueued: 1, waitTimeoutMs: 2_000, retryAfterSeconds: 3 },
        metrics,
      );
      const first = await gate.acquire();
      let resume!: () => void;
      const queued = gate.run(
        async () =>
          new Promise<string>((resolve) => {
            resume = () => resolve('queued-finished');
          }),
      );
      await vi.waitFor(() => expect(gate.snapshot().queued).toBe(1));

      const rejected = await gate.run(async () => 'never').catch((error: unknown) => error);
      expectOverload(rejected, lane, 'queue_full');
      expect(gate.snapshot()).toMatchObject({ lane, active: 1, queued: 1 });

      // The queued work takes the slot as soon as it is released, and only then finishes.
      first.release();
      await vi.waitFor(() => expect(typeof resume).toBe('function'));
      resume();
      await expect(queued).resolves.toBe('queued-finished');
      await vi.waitFor(() => expect(gate.snapshot()).toMatchObject({ active: 0, queued: 0 }));

      const snapshot = metrics.snapshot();
      expect(snapshot.counters[workRejectionMetricName(lane, 'queue_full')]).toBe(1);
      expect(snapshot.counters[workMetricName(lane, 'admitted')]).toBe(2);
      expect(snapshot.counters[workMetricName(lane, 'completed')]).toBe(2);
      expect(snapshot.gauges[workMetricName(lane, 'active')]).toBe(0);
      expect(snapshot.gauges[workMetricName(lane, 'queued')]).toBe(0);
      expect(snapshot.gauges[workMetricName(lane, 'retained_bytes')]).toBe(0);
      expect(snapshot.helps[workRejectionMetricName(lane, 'queue_full')]).toBeTruthy();
    });
  }

  it('distinguishes immediate overload from a bounded queue timeout', async () => {
    const metrics = new Metrics();
    const overloadGate = WorkLaneGate.create(
      'connector',
      { maxConcurrent: 1, maxQueued: 0, waitTimeoutMs: 20, retryAfterSeconds: 2 },
      metrics,
    );
    const held = await overloadGate.acquire();
    const overloaded = await overloadGate.run(async () => 'never').catch((error: unknown) => error);
    expectOverload(overloaded, 'connector', 'overloaded');
    held.release();

    const timeoutGate = WorkLaneGate.create(
      'connector',
      { maxConcurrent: 1, maxQueued: 1, waitTimeoutMs: 20, retryAfterSeconds: 2 },
      metrics,
    );
    const timeoutHold = await timeoutGate.acquire();
    const timedOut = await timeoutGate.run(async () => 'never').catch((error: unknown) => error);
    const timedOutError = expectOverload(timedOut, 'connector', 'queue_timeout');
    expect(timedOutError.details).toMatchObject({ wait_timeout_ms: 20 });
    timeoutHold.release();
    expect(timeoutGate.snapshot()).toMatchObject({ active: 0, queued: 0 });

    const snapshot = metrics.snapshot();
    expect(snapshot.counters[workRejectionMetricName('connector', 'overloaded')]).toBe(1);
    expect(snapshot.counters[workRejectionMetricName('connector', 'queue_timeout')]).toBe(1);
  });
});

describe('export lane integration', () => {
  it('rejects a second export while the worker runs, keeps reads available, and releases the slot', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'curio-overload-export-'));
    const marker = path.join(tempDir, 'worker-started');
    const release = path.join(tempDir, 'worker-release');
    const entry = path.join(tempDir, 'worker.mjs');
    await writeFile(
      entry,
      [
        "import { appendFileSync, existsSync } from 'node:fs';",
        "let input = '';",
        'for await (const chunk of process.stdin) input += chunk;',
        'const job = JSON.parse(input);',
        `appendFileSync(${JSON.stringify(marker)}, job.job_id + '\\n');`,
        `const deadline = Date.now() + 15_000;`,
        `while (!existsSync(${JSON.stringify(release)})) {`,
        "  if (Date.now() > deadline) { process.stderr.write('release timeout'); process.exit(1); }",
        '  await new Promise((resolve) => setTimeout(resolve, 10));',
        '}',
        'process.stdout.write(JSON.stringify({',
        '  ok: true,',
        '  job_id: job.job_id,',
        "  filename: job.format === 'zip' ? 'curio-export.zip' : job.artifacts[0].slug + '-v' + job.artifacts[0].version + '.' + job.format,",
        "  mime: job.format === 'zip' ? 'application/zip' : 'application/octet-stream',",
        "  data_base64: Buffer.from('EXPORT-BODY').toString('base64'),",
        '}));',
        '',
      ].join('\n'),
      'utf8',
    );
    harness = await createHarness({
      env: {
        EXPORT_WORKER_ENTRY: entry,
        EXPORT_WORKER_TIMEOUT_MS: '20000',
        EXPORT_QUEUE_DIR: path.join(tempDir, 'queue'),
      },
    });
    const h = harness;
    const owner = await signIn(h, 'overload-export@example.com');
    const artifact = await createArtifact(h, owner, { content: '# Export overload\n' });
    const actor = await webActor(h, owner);
    const gate = WorkLaneGate.create(
      'export',
      { maxConcurrent: 1, maxQueued: 0, waitTimeoutMs: 200, retryAfterSeconds: 3 },
      h.curio.deps.metrics,
    );
    const service = new ExportService({
      repo: h.curio.deps.repo,
      policy: h.curio.deps.policy,
      config: h.curio.deps.config,
      logger: h.curio.deps.logger,
      artifacts: h.curio.deps.artifacts,
      gate,
    });

    const first = service.exportArtifact(actor, artifact.slug, { format: 'docx' });
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5_000, interval: 20 });
    expect(gate.snapshot()).toMatchObject({ active: 1, queued: 0 });

    const rejected = await service
      .exportArtifact(actor, artifact.slug, { format: 'docx' })
      .catch((error: unknown) => error);
    expectOverload(rejected, 'export', 'overloaded');

    // Ordinary artifact reads never share the export lane.
    const read = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect(read.status, JSON.stringify(read.body)).toBe(200);

    const counters = h.curio.deps.metrics.snapshot().counters;
    expect(counters[workMetricName('export', 'admitted')]).toBe(1);
    expect(counters[workRejectionMetricName('export', 'overloaded')]).toBe(1);
    const exposition = await jsonRequest(h.app, '/metrics');
    expect(exposition.status).toBe(200);
    expect(exposition.text).toContain('# HELP curio_work_export_active ');
    expect(exposition.text).toContain('# TYPE curio_work_export_active gauge');
    expect(exposition.text).toContain('curio_work_export_active 1');
    expect(exposition.text).toContain('# HELP curio_work_export_rejected_overloaded_total ');
    expect(exposition.text).toContain('curio_work_export_rejected_overloaded_total 1');
    // Never label metrics by user-controlled names.
    expect(exposition.text).not.toContain(artifact.slug);

    await writeFile(release, 'go', 'utf8');
    const output = await first;
    expect(Buffer.from(output.body).toString('utf8')).toBe('EXPORT-BODY');
    await vi.waitFor(() => expect(gate.snapshot()).toMatchObject({ active: 0, queued: 0 }));
    expect(h.curio.deps.metrics.snapshot().counters[workMetricName('export', 'completed')]).toBe(1);
  }, 30_000);
});

describe('transpile lane integration', () => {
  it('refuses a second esbuild job while the first holds the only slot', async () => {
    const metrics = new Metrics();
    const gate = WorkLaneGate.create(
      'transpile',
      { maxConcurrent: 1, maxQueued: 0, waitTimeoutMs: 100, retryAfterSeconds: 2 },
      metrics,
    );
    setTranspileWorkLimit(gate);
    const first = transpile({ content: 'export default function App() { return <main>first</main>; }' });
    const rejected = await transpile({ content: 'export default function App() { return <main>second</main>; }' }).catch(
      (error: unknown) => error,
    );
    expectOverload(rejected, 'transpile', 'overloaded');
    expect((await first).ok).toBe(true);
    await vi.waitFor(() => expect(gate.snapshot()).toMatchObject({ active: 0, queued: 0 }));
    expect(metrics.snapshot().counters[workMetricName('transpile', 'completed')]).toBe(1);
    expect(metrics.snapshot().counters[workRejectionMetricName('transpile', 'overloaded')]).toBe(1);
  });
});

describe('AI lane integration', () => {
  async function aiFixture(): Promise<{ h: Harness; slug: string; actor: Actor }> {
    harness = await createHarness({
      env: {
        CAP_AI_COMPLETE: 'true',
        MODEL_BASE_URL: 'http://127.0.0.1:9/v1',
        MODEL_API_KEY: 'test-model-key',
      },
    });
    const h = harness;
    const owner = await signIn(h, 'overload-ai@example.com');
    const artifact = await createArtifact(h, owner, {
      title: 'AI overload',
      type: 'text/html',
      content: '<div>ai</div>',
      capabilities: ['ai.complete'],
    });
    return { h, slug: artifact.slug, actor: await webActor(h, owner) };
  }

  it('refuses a second stream while the first upstream call is blocked, then releases on completion', async () => {
    const { h, slug, actor } = await aiFixture();
    const metrics = new Metrics();
    const gate = WorkLaneGate.create(
      'ai',
      { maxConcurrent: 1, maxQueued: 0, waitTimeoutMs: 100, retryAfterSeconds: 4 },
      metrics,
    );
    let releaseFetch!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let markStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fetchImpl: typeof fetch = async () => {
      markStarted();
      await hold;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'),
          );
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
            ),
          );
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const service = new AiCompleteService({
      repo: h.curio.deps.repo,
      policy: h.curio.deps.policy,
      config: h.curio.deps.config,
      logger: h.curio.deps.logger,
      metrics,
      gate,
      fetchImpl,
    });

    const first = service.begin(actor, slug, { messages: [{ role: 'user', content: 'ping' }] });
    await fetchStarted;
    expect(gate.snapshot()).toMatchObject({ active: 1, queued: 0 });

    const rejected = await service
      .begin(actor, slug, { messages: [{ role: 'user', content: 'again' }] })
      .catch((error: unknown) => error);
    expectOverload(rejected, 'ai', 'overloaded');

    const read = await webRequest(h, await signIn(h, 'overload-ai@example.com'), `/api/v1/artifacts/${slug}`);
    expect(read.status).toBe(200);

    releaseFetch();
    const handle = await first;
    const events: string[] = [];
    for await (const event of handle.events) events.push(event.type);
    expect(events).toContain('done');
    await vi.waitFor(() => expect(gate.snapshot()).toMatchObject({ active: 0, queued: 0, retainedBytes: 0 }));
    expect(metrics.snapshot().counters[workMetricName('ai', 'completed')]).toBe(1);
  }, 30_000);

  it('bounds upstream response bytes and returns the slot after the aborted stream', async () => {
    const { h, slug, actor } = await aiFixture();
    const metrics = new Metrics();
    const gate = WorkLaneGate.create('ai', { maxConcurrent: 1, maxQueued: 0 }, metrics);
    const fetchImpl: typeof fetch = async () =>
      new Response('x'.repeat(MAX_AI_UPSTREAM_BYTES + 1), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    const service = new AiCompleteService({
      repo: h.curio.deps.repo,
      policy: h.curio.deps.policy,
      config: h.curio.deps.config,
      logger: h.curio.deps.logger,
      metrics,
      gate,
      fetchImpl,
    });

    const handle = await service.begin(actor, slug, { messages: [{ role: 'user', content: 'ping' }] });
    const error = await (async () => {
      for await (const _event of handle.events) {
        // Drain; the bounded reader throws before any complete frame is delivered.
      }
    })().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ServiceError);
    expect((error as ServiceError).code).toBe('ai_response_too_large');
    expect((error as ServiceError).details).toMatchObject({
      limit: MAX_AI_UPSTREAM_BYTES,
      observed: MAX_AI_UPSTREAM_BYTES + 1,
    });
    await vi.waitFor(() => expect(gate.snapshot()).toMatchObject({ active: 0, queued: 0, retainedBytes: 0 }));
    expect(metrics.snapshot().counters[workMetricName('ai', 'failed')]).toBe(1);
  }, 30_000);
});

describe('connector lane integration', () => {
  it('refuses a second call while the first upstream session is blocked and releases on completion', async () => {
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true' } });
    const h = harness;
    const owner = await signIn(h, 'overload-connector@example.com');
    const now = Date.now();
    const connector: Connector = {
      id: randomUUID(),
      name: 'mock',
      url: 'http://connector.test/mcp',
      authKind: 'none',
      authSecretRef: null,
      allowedTools: ['ping'],
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };
    await h.repo.insertConnector(connector);
    const artifact = await createArtifact(h, owner, {
      title: 'Connector overload',
      type: 'text/html',
      content: '<div>connector</div>',
      capabilities: ['connectors'],
      connector_tools: ['mock/ping'],
    });
    const actor = await webActor(h, owner);
    const metrics = new Metrics();
    const gate = WorkLaneGate.create(
      'connector',
      { maxConcurrent: 1, maxQueued: 0, waitTimeoutMs: 100, retryAfterSeconds: 5 },
      metrics,
    );
    let releaseSession!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    let markStarted!: () => void;
    const sessionStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fetchImpl: typeof fetch = async (_url, init) => {
      const message = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (message.method === 'initialize') {
        markStarted();
        await hold;
        return jsonResponse({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-connector', version: '1.0.0' },
          },
        });
      }
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return jsonResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: 'pong' }], structuredContent: { pong: true } },
      });
    };
    const service = new ConnectorService({
      repo: h.curio.deps.repo,
      policy: h.curio.deps.policy,
      config: h.curio.deps.config,
      logger: h.curio.deps.logger,
      gate,
      fetchImpl,
    });

    const first = service.callTool(actor, artifact.slug, 'mock/ping', { q: 'first' });
    await sessionStarted;
    expect(gate.snapshot()).toMatchObject({ active: 1, queued: 0 });

    const rejected = await service
      .callTool(actor, artifact.slug, 'mock/ping', { q: 'second' })
      .catch((error: unknown) => error);
    expectOverload(rejected, 'connector', 'overloaded');

    const read = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect(read.status).toBe(200);

    releaseSession();
    await expect(first).resolves.toMatchObject({ connector: 'mock', tool: 'ping' });
    await vi.waitFor(() => expect(gate.snapshot()).toMatchObject({ active: 0, queued: 0, retainedBytes: 0 }));
    expect(metrics.snapshot().counters[workMetricName('connector', 'completed')]).toBe(1);
  }, 30_000);

  it('bounds connector upstream response bytes', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response('x'.repeat(MAX_CONNECTOR_RESPONSE_BYTES + 1), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const error = await mcpCall(
      fetchImpl,
      'http://connector.test/mcp',
      'tools/call',
      {},
      {},
      null,
    ).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ServiceError);
    expect((error as ServiceError).code).toBe('connector_response_too_large');
    expect((error as ServiceError).details).toMatchObject({
      method: 'tools/call',
      limit: MAX_CONNECTOR_RESPONSE_BYTES,
      observed: MAX_CONNECTOR_RESPONSE_BYTES + 1,
    });
  });
});

describe('export queue retention', () => {
  it('sweeps stale queue files and reports only the retained jobs and bytes', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'curio-overload-queue-'));
    const dir = path.join(tempDir, 'inbox');
    await mkdir(dir, { recursive: true });
    const stale = path.join(dir, 'stale.job.json');
    const fresh = path.join(dir, 'fresh.job.json');
    await writeFile(stale, 'stale', 'utf8');
    await writeFile(fresh, 'fresh-data', 'utf8');
    const old = (Date.now() - 120_000) / 1000;
    await utimes(stale, old, old);

    const retention = await sweepExportQueue(dir, 60_000);
    expect(retention).toEqual({ jobs: 1, bytes: Buffer.byteLength('fresh-data') });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(MAX_EXPORT_QUEUE_JOBS).toBeGreaterThan(0);
    expect(MAX_EXPORT_QUEUE_BYTES).toBeGreaterThan(0);
  });
});

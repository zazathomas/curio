/**
 * M28 — living / auto-refreshing dashboards.
 *
 * A mock Streamable HTTP MCP server advertises one read-only tool and one mutating tool. The
 * suite proves: only read-only tools can back a schedule (RT-7), on-demand and scheduled runs
 * write the target and audit metadata only, and the status/SSE plumbing reaches open viewers.
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { BrokerEvent } from '../src/services/broker.js';
import { createHarness, type Harness } from './helpers.js';
import { grant, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
let upstreams: Server[] = [];

interface MockTool {
  name: string;
  annotations: Record<string, unknown>;
}

async function mockConnector(
  tools: MockTool[],
  payload: Record<string, unknown> | (() => Record<string, unknown>) = { metric: 42 },
): Promise<string> {
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      const respond = (body: Record<string, unknown>): void => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (message.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (message.method === 'initialize') {
        respond({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'metrics', version: '1.0.0' },
          },
        });
        return;
      }
      if (message.method === 'tools/list') {
        respond({
          jsonrpc: '2.0',
          id: message.id,
          result: { tools: tools.map((tool) => ({ ...tool, description: tool.name, inputSchema: { type: 'object' } })) },
        });
        return;
      }
      if (message.method === 'tools/call') {
        try {
          const resolved = typeof payload === 'function' ? payload() : payload;
          respond({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(resolved) }],
              structuredContent: resolved,
              isError: false,
            },
          });
        } catch (err) {
          respond({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              content: [{ type: 'text', text: (err as Error).message }],
              isError: true,
            },
          });
        }
        return;
      }
      respond({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `unknown ${message.method}` } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  upstreams.push(server);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return `http://127.0.0.1:${port}/mcp`;
}

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  for (const server of upstreams) await new Promise<void>((resolve) => server.close(() => resolve()));
  upstreams = [];
});

async function setupConnector(
  h: Harness,
  tools: MockTool[],
  payload?: Record<string, unknown> | (() => Record<string, unknown>),
): Promise<string> {
  const url = await mockConnector(tools, payload);
  await h.repo.insertConnector({
    id: crypto.randomUUID(),
    name: 'metrics',
    url,
    authKind: 'none',
    authSecretRef: null,
    allowedTools: tools.map((tool) => tool.name),
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  return url;
}

async function bundleArtifact(
  h: Harness,
  owner: Session,
  tool: string,
  maxVersions?: number,
): Promise<{ slug: string; id: string }> {
  const created = await webRequest(h, owner, '/api/v1/artifacts', {
    method: 'POST',
    body: {
      title: 'Live dashboard',
      type: 'text/html',
      files: {
        'index.html':
          '<!doctype html><html><body><div id="root"></div><script>fetch("./data.json").then(r=>r.json()).then(d=>{document.getElementById("root").textContent=JSON.stringify(d)})</script></body></html>',
        'data.json': '{"metric": 0}',
      },
      capabilities: ['connectors', 'storage'],
      connector_tools: [tool],
      storage_mode: 'shared',
      ...(maxVersions !== undefined ? { max_versions: maxVersions } : {}),
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const slug = (created.body as { slug: string }).slug;
  const artifact = await h.repo.findArtifactBySlug(slug);
  return { slug, id: artifact!.id };
}

describe('M28 living dashboards', () => {
  it('accepts a verified read-only tool and rejects mutating tools and short intervals', async () => {
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true', REFRESH_MIN_INTERVAL_SECONDS: '60' } });
    await setupConnector(harness, [
      { name: 'read_metric', annotations: { readOnlyHint: true } },
      { name: 'delete_all', annotations: { destructiveHint: true } },
    ]);
    const owner = await signIn(harness, 'refresh-owner@example.com');
    const artifact = await bundleArtifact(harness, owner, 'metrics/read_metric');

    const bad = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/delete_all',
        target_kind: 'bundle_file',
        target_key: 'data.json',
        interval_seconds: 0,
      },
    });
    expect(bad.status).toBe(422);
    expect((bad.body as { error: string }).error).toBe('connector_tool_not_read_only');

    const unverified = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/unlisted',
        target_kind: 'bundle_file',
        target_key: 'data.json',
        interval_seconds: 0,
      },
    });
    expect(unverified.status).toBe(422);

    const tooFast = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'bundle_file',
        target_key: 'data.json',
        interval_seconds: 5,
      },
    });
    expect(tooFast.status).toBe(400);
    expect(String((tooFast.body as { message: string }).message)).toContain('REFRESH_MIN_INTERVAL_SECONDS');

    const ok = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'bundle_file',
        target_key: 'data.json',
        interval_seconds: 60,
        enabled: true,
      },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((ok.body as { schedule: { interval_seconds: number } }).schedule.interval_seconds).toBe(60);
  });

  it('refreshes on demand into a new bundle version, audits metadata only, and rate-limits', async () => {
    // Scheduler off: this test asserts exact version numbers and audit counts, so nothing else may run a refresh.
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true', REFRESH_SCHEDULER_ENABLED: 'false' } });
    await setupConnector(harness, [{ name: 'read_metric', annotations: { readOnlyHint: true } }], { metric: 99 });
    const owner = await signIn(harness, 'refresh-run@example.com');
    const artifact = await bundleArtifact(harness, owner, 'metrics/read_metric');
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'bundle_file',
        target_key: 'data.json',
        interval_seconds: 0,
      },
    });

    // An open viewer receives the fresh version over SSE (broker publish).
    const events: { type: string; version?: number }[] = [];
    const subscription = harness.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: owner.userId,
      publicLink: false,
      deliver: (event) => events.push({ type: event.type, ...('version' in event ? { version: event.version } : {}) }),
    });

    const ran = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh/run`, {
      method: 'POST',
    });
    expect(ran.status, JSON.stringify(ran.body)).toBe(200);
    subscription.unsubscribe();
    expect(events.some((event) => event.type === 'version_updated' && event.version === 2)).toBe(true);
    expect((ran.body as { version: number }).version).toBe(2);

    const latest = await harness.repo.findVersion(artifact.id, 2);
    expect(latest?.files?.['data.json']).toContain('99');
    expect(latest?.changeNote).toContain('Data refresh');

    const schedule = await harness.repo.findRefreshSchedule(artifact.id);
    expect(schedule?.lastStatus).toBe('ok');
    expect(schedule?.lastRunAt).toBeTypeOf('number');

    const audit = await harness.repo.listAudit({ artifactId: artifact.id, action: 'artifact.refreshed' });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toMatchObject({
      connector: 'metrics',
      tool: 'read_metric',
      target_key: 'data.json',
      status: 'ok',
    });
    // Connector result fields never reach the audit log.
    expect(audit[0]?.details).not.toHaveProperty('metric');

    const again = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh/run`, {
      method: 'POST',
    });
    expect(again.status).toBe(429);
    expect((again.body as { error: string }).error).toBe('rate_limited');
  });

  it('writes a storage-key target and lets the scheduler run due schedules', async () => {
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true', REFRESH_SCHEDULER_ENABLED: 'false' } });
    await setupConnector(harness, [{ name: 'read_metric', annotations: { readOnlyHint: true } }], { metric: 7 });
    const owner = await signIn(harness, 'refresh-storage@example.com');
    const artifact = await bundleArtifact(harness, owner, 'metrics/read_metric');
    const configured = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'storage_key',
        target_key: 'latest',
        interval_seconds: 60,
        enabled: true,
      },
    });
    expect(configured.status, JSON.stringify(configured.body)).toBe(200);
    const initialNextRunAt = (configured.body as { schedule: { next_run_at: number | null } }).schedule.next_run_at;
    expect(initialNextRunAt).toBeTypeOf('number');

    // Before the first interval elapses the scheduler stays quiet; once due it refreshes.
    expect(await harness.curio.deps.refresh.tick(Date.now())).toBe(0);
    expect(await harness.curio.deps.refresh.tick(initialNextRunAt!)).toBe(1);
    const stored = await harness.repo.readStorage(artifact.id, 'shared', '', 'latest');
    expect(stored?.valueJson).toContain('7');
    const schedule = await harness.repo.findRefreshSchedule(artifact.id);
    expect(schedule?.lastStatus).toBe('ok');
    const firstRun = schedule?.lastRunAt ?? 0;

    // Inside the new interval window the scheduler stays quiet…
    expect(await harness.curio.deps.refresh.tick(firstRun + 30_000)).toBe(0);
    // …and refreshes again once the jittered interval elapses (interval + up to 10% jitter).
    expect(await harness.curio.deps.refresh.tick(firstRun + 67_000)).toBe(1);
  });

  it('enforces owner configuration and editor-or-above manual runs', async () => {
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true' } });
    await setupConnector(harness, [{ name: 'read_metric', annotations: { readOnlyHint: true } }]);
    const owner = await signIn(harness, 'refresh-roles-owner@example.com');
    const artifact = await bundleArtifact(harness, owner, 'metrics/read_metric');
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'bundle_file',
        target_key: 'data.json',
        interval_seconds: 0,
      },
    });

    await grant(harness, artifact.id, 'refresh-viewer@example.com', 'viewer');
    const viewer = await signIn(harness, 'refresh-viewer@example.com');
    const configureDenied = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'bundle_file',
        target_key: 'data.json',
        interval_seconds: 0,
      },
    });
    expect(configureDenied.status).toBe(403);
    const runDenied = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/refresh/run`, {
      method: 'POST',
    });
    expect(runDenied.status).toBe(403);

    // The schedule is still visible to the viewer (they see the pill in the UI).
    const view = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/refresh`);
    expect(view.status).toBe(200);
    expect((view.body as { can_configure: boolean }).can_configure).toBe(false);
  });

  it('rejects target_kind="storage_key" when artifact storage_mode is "personal"', async () => {
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true' } });
    await setupConnector(harness, [{ name: 'read_metric', annotations: { readOnlyHint: true } }]);
    const owner = await signIn(harness, 'refresh-personal@example.com');
    const created = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Personal dashboard',
        type: 'text/html',
        content: '<!doctype html><html><body>personal</body></html>',
        capabilities: ['connectors', 'storage'],
        connector_tools: ['metrics/read_metric'],
        storage_mode: 'personal',
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const slug = (created.body as { slug: string }).slug;

    const rejected = await webRequest(harness, owner, `/api/v1/artifacts/${slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'storage_key',
        target_key: 'latest',
        interval_seconds: 60,
        enabled: true,
      },
    });
    expect(rejected.status).toBe(422);
    expect((rejected.body as { error: string }).error).toBe('storage_mode_incompatible');
    expect(String((rejected.body as { message: string }).message)).toContain('shared');
  });

  it('bypasses agent_proposal_lock on scheduled bundle_file refreshes', async () => {
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true', REFRESH_SCHEDULER_ENABLED: 'false' } });
    await setupConnector(harness, [{ name: 'read_metric', annotations: { readOnlyHint: true } }], { metric: 123 });
    const owner = await signIn(harness, 'refresh-lock@example.com');
    const artifact = await bundleArtifact(harness, owner, 'metrics/read_metric');

    // Enable agent_proposal_lock so normal agent writes are routed to proposals.
    const locked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposal-lock`, {
      method: 'POST',
      body: { agent_proposal_lock: true },
    });
    expect(locked.status, JSON.stringify(locked.body)).toBe(200);

    const configured = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'bundle_file',
        target_key: 'data.json',
        interval_seconds: 60,
        enabled: true,
      },
    });
    expect(configured.status, JSON.stringify(configured.body)).toBe(200);

    expect(await harness.curio.deps.refresh.tick(Date.now() + 65_000)).toBe(1);
    const updated = await harness.repo.findArtifactById(artifact.id);
    expect(updated?.currentVersion).toBe(2);
    const v2 = await harness.repo.findVersion(artifact.id, 2);
    expect(v2?.files?.['data.json']).toContain('123');

    const proposals = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals?status=open`);
    expect(proposals.status).toBe(200);
    expect((proposals.body as { proposals: unknown[] }).proposals).toHaveLength(0);
  });

  it('prunes oldest data-refresh versions past the 5-version cap and falls back to oldest non-current', async () => {
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true', REFRESH_SCHEDULER_ENABLED: 'false' } });
    let counter = 0;
    await setupConnector(
      harness,
      [{ name: 'read_metric', annotations: { readOnlyHint: true } }],
      () => ({ metric: ++counter }),
    );
    const owner = await signIn(harness, 'refresh-prune@example.com');

    // Case 1: v1 initial + 6 scheduled refreshes -> ends at v7, keeps 5 versions, preserves v1, prunes oldest data-refresh versions (v2, v3).
    const artifact = await bundleArtifact(harness, owner, 'metrics/read_metric', 5);
    const configured = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'bundle_file',
        target_key: 'data.json',
        interval_seconds: 60,
        enabled: true,
      },
    });
    expect(configured.status, JSON.stringify(configured.body)).toBe(200);

    let clock = Date.now() + 65_000;
    for (let i = 0; i < 6; i += 1) {
      expect(await harness.curio.deps.refresh.tick(clock)).toBe(1);
      clock += 70_000;
    }
    const afterRoll = await harness.repo.findArtifactById(artifact.id);
    expect(afterRoll?.currentVersion).toBe(7);
    const remaining = await harness.repo.listVersionMetadata(artifact.id);
    expect(remaining.map((v) => v.version).sort((a, b) => a - b)).toEqual([1, 4, 5, 6, 7]);
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`, { method: 'DELETE' });

    // Case 2: artifact already has 5 manual versions (none is an automatic refresh) -> falls back to pruning oldest non-current (v1).
    const manual = await bundleArtifact(harness, owner, 'metrics/read_metric', 5);
    for (let v = 1; v < 5; v += 1) {
      const put = await webRequest(harness, owner, `/api/v1/artifacts/${manual.slug}`, {
        method: 'PUT',
        body: {
          files: {
            'index.html': '<!doctype html><html><body>manual</body></html>',
            'data.json': JSON.stringify({ manual: v + 1 }),
          },
          parent_version: v,
          change_note: `Manual edit ${v + 1}`,
        },
      });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
    }
    const configuredManual = await webRequest(harness, owner, `/api/v1/artifacts/${manual.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'bundle_file',
        target_key: 'data.json',
        interval_seconds: 60,
        enabled: true,
      },
    });
    expect(configuredManual.status, JSON.stringify(configuredManual.body)).toBe(200);

    expect(await harness.curio.deps.refresh.tick(clock + 70_000)).toBe(1);
    const manualAfter = await harness.repo.findArtifactById(manual.id);
    expect(manualAfter?.currentVersion).toBe(6);
    const manualVersions = await harness.repo.listVersionMetadata(manual.id);
    expect(manualVersions.map((v) => v.version).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6]);
  });

  it('publishes storage_updated and refresh_status broker and SSE events (metadata only, signed-in only)', async () => {
    harness = await createHarness({
      env: {
        CAP_CONNECTORS: 'true',
        CAP_STORAGE: 'true',
        POLICY_PUBLIC_LINKS: 'true',
        REFRESH_SCHEDULER_ENABLED: 'false',
      },
    });
    let shouldFail = false;
    await setupConnector(
      harness,
      [{ name: 'read_metric', annotations: { readOnlyHint: true } }],
      () => {
        if (shouldFail) throw new Error('upstream exploded');
        return { metric: 987654, secretValue: 'never-in-sse' };
      },
    );
    const owner = await signIn(harness, 'refresh-events@example.com');
    const artifact = await bundleArtifact(harness, owner, 'metrics/read_metric');
    const configured = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`, {
      method: 'PUT',
      body: {
        connector_tool: 'metrics/read_metric',
        target_kind: 'storage_key',
        target_key: 'metrics_blob',
        interval_seconds: 60,
        enabled: true,
      },
    });
    expect(configured.status, JSON.stringify(configured.body)).toBe(200);

    // Subscribe both a signed-in viewer and a public-link subscriber on the broker.
    const signedInEvents: BrokerEvent[] = [];
    const publicEvents: BrokerEvent[] = [];
    const subSignedIn = harness.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: owner.userId,
      publicLink: false,
      deliver: (event) => signedInEvents.push(event),
    });
    const subPublic = harness.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: null,
      publicLink: true,
      deliver: (event) => publicEvents.push(event),
    });

    // Also attach a real SSE stream as the signed-in owner.
    const controller = new AbortController();
    const sseResponse = await harness.app.fetch(
      new Request(`${harness.config.baseUrl}/api/artifacts/${artifact.slug}/events`, {
        headers: { cookie: `curio_session=${owner.cookie}` },
        signal: controller.signal,
      }),
    );
    expect(sseResponse.status).toBe(200);
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const readUntil = async (needle: string, timeoutMs = 5000): Promise<string> => {
      const deadline = Date.now() + timeoutMs;
      while (!sseBuffer.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}; buffer=${sseBuffer}`);
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), 150),
          ),
        ]);
        if (chunk.value) sseBuffer += decoder.decode(chunk.value, { stream: true });
      }
      return sseBuffer;
    };

    await readUntil('event: ready');

    // Run a successful storage_key refresh via scheduler tick.
    const t0 = Date.now() + 65_000;
    expect(await harness.curio.deps.refresh.tick(t0)).toBe(1);
    await readUntil('event: storage_updated');
    await readUntil('event: refresh_status');

    expect(signedInEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'storage_updated',
          namespace: 'shared',
          key: 'metrics_blob',
        }),
        expect.objectContaining({
          type: 'refresh_status',
          status: 'ok',
          error: null,
        }),
      ]),
    );
    // Anonymous public-link subscribers never receive storage_updated or refresh_status.
    expect(publicEvents.some((e) => e.type === 'storage_updated' || e.type === 'refresh_status')).toBe(false);
    // SSE payload contains metadata only, never values.
    expect(sseBuffer).toContain('"key":"metrics_blob"');
    expect(sseBuffer).not.toContain('987654');
    expect(sseBuffer).not.toContain('never-in-sse');

    // Now simulate an upstream error and verify refresh_status error event is published.
    shouldFail = true;
    signedInEvents.length = 0;
    const scheduleBeforeErr = await harness.repo.findRefreshSchedule(artifact.id);
    const errTickAt = (scheduleBeforeErr?.nextRunAt ?? t0 + 70_000) + 1_000;
    expect(await harness.curio.deps.refresh.tick(errTickAt)).toBe(0);
    await readUntil('"status":"error"');

    expect(signedInEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'refresh_status',
          status: 'error',
        }),
      ]),
    );

    subSignedIn.unsubscribe();
    subPublic.unsubscribe();
    controller.abort();
    await reader.cancel().catch(() => undefined);
  });
});

/**
 * P1 Living Dashboard resilience tests:
 * - Atomic multi-replica lease claiming (`claimDueRefreshSchedules`)
 * - Exponential backoff with +/-20% jitter bounds (`computeBackoffDelayMs`)
 * - Circuit breaker tripping at 10 consecutive failures (`paused_error` + disabled)
 * - Immediate circuit breaker trip on permanent 403/422 errors
 * - Manual `runNow()` acting as half-open probe recovery
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { CIRCUIT_BREAKER_THRESHOLD, computeBackoffDelayMs } from '../src/services/refresh.js';
import { createHarness, type Harness } from './helpers.js';
import { signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
let upstreams: Server[] = [];

interface ConnectorController {
  mode: 'ok' | 'transient_500' | 'tool_error';
  payload: Record<string, unknown>;
  calls: number;
}

async function mockControllableConnector(controller: ConnectorController): Promise<string> {
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method?: string;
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
          result: {
            tools: [
              {
                name: 'read_metric',
                description: 'Read metric',
                annotations: { readOnlyHint: true },
                inputSchema: { type: 'object' },
              },
            ],
          },
        });
        return;
      }
      if (message.method === 'tools/call') {
        controller.calls += 1;
        if (controller.mode === 'transient_500') {
          res.writeHead(503, { 'content-type': 'text/plain' });
          res.end('upstream unavailable');
          return;
        }
        if (controller.mode === 'tool_error') {
          respond({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              content: [{ type: 'text', text: 'transient failure' }],
              isError: true,
            },
          });
          return;
        }
        respond({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(controller.payload) }],
            structuredContent: controller.payload,
            isError: false,
          },
        });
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

async function setupConnector(h: Harness, controller: ConnectorController): Promise<string> {
  const url = await mockControllableConnector(controller);
  const id = crypto.randomUUID();
  await h.repo.insertConnector({
    id,
    name: 'metrics',
    url,
    authKind: 'none',
    authSecretRef: null,
    allowedTools: ['read_metric'],
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  return id;
}

async function createDashboardArtifact(h: Harness, owner: Session): Promise<{ slug: string; id: string }> {
  const created = await webRequest(h, owner, '/api/v1/artifacts', {
    method: 'POST',
    body: {
      title: 'Resilient dashboard',
      type: 'text/html',
      files: {
        'index.html': '<!doctype html><html><body>dashboard</body></html>',
        'data.json': '{"metric": 0}',
      },
      capabilities: ['connectors', 'storage'],
      connector_tools: ['metrics/read_metric'],
      storage_mode: 'shared',
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const slug = (created.body as { slug: string }).slug;
  const artifact = await h.repo.findArtifactBySlug(slug);
  return { slug, id: artifact!.id };
}

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  for (const server of upstreams) await new Promise<void>((resolve) => server.close(() => resolve()));
  upstreams = [];
});

describe('living dashboard refresh resilience', () => {
  it('computes exponential backoff with +/-20% jitter bounds and 1h cap', () => {
    expect(CIRCUIT_BREAKER_THRESHOLD).toBe(10);

    // interval=60s, failures=1 => base 120s => [96_000, 144_000]
    expect(computeBackoffDelayMs(60, 1, () => 0)).toBe(96_000);
    expect(computeBackoffDelayMs(60, 1, () => 0.5)).toBe(120_000);
    expect(computeBackoffDelayMs(60, 1, () => 1)).toBe(144_000);

    // interval=60s, failures=3 => base 60 * 8 = 480s => [384_000, 576_000]
    expect(computeBackoffDelayMs(60, 3, () => 0)).toBe(384_000);
    expect(computeBackoffDelayMs(60, 3, () => 1)).toBe(576_000);

    // Exponent caps at 2^5 = 32: failures=5 and failures=9 yield identical bounds for 60s (1920s base).
    expect(computeBackoffDelayMs(60, 5, () => 0.5)).toBe(1_920_000);
    expect(computeBackoffDelayMs(60, 9, () => 0.5)).toBe(1_920_000);

    // Base caps at 3600s (1 hour): interval=300s, failures=4 => min(4800, 3600) = 3600s => [2_880_000, 4_320_000].
    expect(computeBackoffDelayMs(300, 4, () => 0)).toBe(2_880_000);
    expect(computeBackoffDelayMs(300, 4, () => 0.5)).toBe(3_600_000);
    expect(computeBackoffDelayMs(300, 4, () => 1)).toBe(4_320_000);

    // Default random stays within [0.8, 1.2] bounds over many samples.
    for (let i = 0; i < 50; i += 1) {
      const delay = computeBackoffDelayMs(60, 2); // base 240s
      expect(delay).toBeGreaterThanOrEqual(192_000);
      expect(delay).toBeLessThanOrEqual(288_000);
    }
  });

  it('atomically claims due schedules once across concurrent replicas and advances leases', async () => {
    harness = await createHarness({
      env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true', REFRESH_SCHEDULER_ENABLED: 'false' },
    });
    const controller: ConnectorController = { mode: 'ok', payload: { metric: 1 }, calls: 0 };
    await setupConnector(harness, controller);
    const owner = await signIn(harness, 'claim-owner@example.com');
    const dueArtifact = await createDashboardArtifact(harness, owner);
    const legacyNullArtifact = await createDashboardArtifact(harness, owner);
    const futureArtifact = await createDashboardArtifact(harness, owner);
    const disabledArtifact = await createDashboardArtifact(harness, owner);

    const now = Date.now();
    await harness.repo.upsertRefreshSchedule({
      artifactId: dueArtifact.id,
      connectorTool: 'metrics/read_metric',
      args: {},
      targetKind: 'storage_key',
      targetKey: 'latest',
      intervalSeconds: 60,
      enabled: true,
      lastRunAt: now - 120_000,
      lastStatus: 'ok',
      lastError: null,
      nextRunAt: now - 1_000,
      consecutiveFailures: 0,
      createdBy: owner.userId,
      updatedAt: now - 120_000,
    });
    await harness.repo.upsertRefreshSchedule({
      artifactId: legacyNullArtifact.id,
      connectorTool: 'metrics/read_metric',
      args: {},
      targetKind: 'storage_key',
      targetKey: 'latest',
      intervalSeconds: 90,
      enabled: true,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      nextRunAt: null, // Simulates a pre-0024 row with NULL next_run_at
      consecutiveFailures: 0,
      createdBy: owner.userId,
      updatedAt: now - 120_000,
    });
    await harness.repo.upsertRefreshSchedule({
      artifactId: futureArtifact.id,
      connectorTool: 'metrics/read_metric',
      args: {},
      targetKind: 'storage_key',
      targetKey: 'latest',
      intervalSeconds: 60,
      enabled: true,
      lastRunAt: now,
      lastStatus: 'ok',
      lastError: null,
      nextRunAt: now + 30_000,
      consecutiveFailures: 0,
      createdBy: owner.userId,
      updatedAt: now,
    });
    await harness.repo.upsertRefreshSchedule({
      artifactId: disabledArtifact.id,
      connectorTool: 'metrics/read_metric',
      args: {},
      targetKind: 'storage_key',
      targetKey: 'latest',
      intervalSeconds: 60,
      enabled: false,
      lastRunAt: null,
      lastStatus: 'paused_error',
      lastError: 'paused',
      nextRunAt: now - 1_000,
      consecutiveFailures: 10,
      createdBy: owner.userId,
      updatedAt: now - 120_000,
    });

    // Simulate two replicas racing to claim due schedules at the same timestamp.
    const [claimA, claimB] = await Promise.all([
      harness.repo.claimDueRefreshSchedules(now, 20),
      harness.repo.claimDueRefreshSchedules(now, 20),
    ]);

    const allClaimed = [...claimA, ...claimB];
    expect(allClaimed).toHaveLength(2);
    expect(new Set(allClaimed.map((row) => row.artifactId))).toEqual(
      new Set([dueArtifact.id, legacyNullArtifact.id]),
    );
    // One replica gets both due rows and the second concurrent claim gets 0 rows (no overlap).
    expect([claimA.length, claimB.length].sort((a, b) => a - b)).toEqual([0, 2]);

    // Leases are immediately persisted at now + intervalSeconds * 1000.
    const leasedDue = await harness.repo.findRefreshSchedule(dueArtifact.id);
    const leasedLegacy = await harness.repo.findRefreshSchedule(legacyNullArtifact.id);
    expect(leasedDue?.nextRunAt).toBe(now + 60_000);
    expect(leasedLegacy?.nextRunAt).toBe(now + 90_000);

    // An immediate subsequent claim sees 0 due schedules.
    expect(await harness.repo.claimDueRefreshSchedules(now + 10_000, 20)).toHaveLength(0);

    // Once the lease expires (e.g. claiming replica crashed), another replica can reclaim it.
    const reclaimed = await harness.repo.claimDueRefreshSchedules(now + 60_000, 20);
    expect(reclaimed.map((row) => row.artifactId)).toEqual([dueArtifact.id, futureArtifact.id].sort((a, b) => {
      // futureArtifact was due at now + 30_000, dueArtifact lease expires at now + 60_000
      return a === futureArtifact.id ? -1 : b === futureArtifact.id ? 1 : 0;
    }));
  });

  it('backs off exponentially, trips circuit breaker at 10 failures, and recovers via manual runNow()', async () => {
    harness = await createHarness({
      env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true', REFRESH_SCHEDULER_ENABLED: 'false' },
    });
    const controller: ConnectorController = { mode: 'transient_500', payload: { metric: 42 }, calls: 0 };
    await setupConnector(harness, controller);
    const owner = await signIn(harness, 'breaker-owner@example.com');
    const artifact = await createDashboardArtifact(harness, owner);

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
    const initialSchedule = (
      configured.body as { schedule: { next_run_at: number | null; consecutive_failures: number } }
    ).schedule;
    expect(initialSchedule.consecutive_failures).toBe(0);
    expect(initialSchedule.next_run_at).toBeTypeOf('number');

    let nextTickAt = initialSchedule.next_run_at!;

    // Failures 1..9: exponential backoff with jitter bounds, schedule stays enabled.
    for (let failure = 1; failure < CIRCUIT_BREAKER_THRESHOLD; failure += 1) {
      expect(await harness.curio.deps.refresh.tick(nextTickAt)).toBe(0);
      const sched = await harness.repo.findRefreshSchedule(artifact.id);
      expect(sched?.consecutiveFailures).toBe(failure);
      expect(sched?.lastStatus).toBe('error');
      expect(sched?.enabled).toBe(true);
      expect(sched?.nextRunAt).toBeTypeOf('number');

      const minDelay = computeBackoffDelayMs(60, failure, () => 0);
      const maxDelay = computeBackoffDelayMs(60, failure, () => 1);
      const observedDelay = sched!.nextRunAt! - sched!.lastRunAt!;
      expect(observedDelay).toBeGreaterThanOrEqual(minDelay);
      expect(observedDelay).toBeLessThanOrEqual(maxDelay);

      // Scheduler does not re-run before backoff expires.
      expect(await harness.curio.deps.refresh.tick(sched!.nextRunAt! - 1)).toBe(0);
      nextTickAt = sched!.nextRunAt!;
    }

    // Failure 10: circuit breaker trips to paused_error + enabled=false + next_run_at=null.
    expect(await harness.curio.deps.refresh.tick(nextTickAt)).toBe(0);
    const tripped = await harness.repo.findRefreshSchedule(artifact.id);
    expect(tripped?.consecutiveFailures).toBe(CIRCUIT_BREAKER_THRESHOLD);
    expect(tripped?.lastStatus).toBe('paused_error');
    expect(tripped?.enabled).toBe(false);
    expect(tripped?.nextRunAt).toBeNull();
    expect(controller.calls).toBe(CIRCUIT_BREAKER_THRESHOLD);

    // GET schedule view exposes consecutive_failures and next_run_at.
    const viewRes = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh`);
    expect(viewRes.status).toBe(200);
    const view = (
      viewRes.body as {
        schedule: {
          enabled: boolean;
          last_status: string | null;
          consecutive_failures: number;
          next_run_at: number | null;
        };
      }
    ).schedule;
    expect(view.enabled).toBe(false);
    expect(view.last_status).toBe('paused_error');
    expect(view.consecutive_failures).toBe(10);
    expect(view.next_run_at).toBeNull();

    // Scheduler ignores paused schedule even far in the future.
    expect(await harness.curio.deps.refresh.tick(nextTickAt + 86_400_000)).toBe(0);
    expect(controller.calls).toBe(CIRCUIT_BREAKER_THRESHOLD);

    // Half-open recovery: connector becomes healthy, manual runNow() probes & re-enables schedule.
    controller.mode = 'ok';
    controller.payload = { metric: 99 };
    const probe = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh/run`, {
      method: 'POST',
    });
    expect(probe.status, JSON.stringify(probe.body)).toBe(200);

    const recovered = await harness.repo.findRefreshSchedule(artifact.id);
    expect(recovered?.enabled).toBe(true);
    expect(recovered?.lastStatus).toBe('ok');
    expect(recovered?.lastError).toBeNull();
    expect(recovered?.consecutiveFailures).toBe(0);
    expect(recovered?.nextRunAt).toBeTypeOf('number');
    const recoveryDelay = recovered!.nextRunAt! - recovered!.lastRunAt!;
    expect(recoveryDelay).toBeGreaterThanOrEqual(60_000);
    expect(recoveryDelay).toBeLessThanOrEqual(66_000);

    const stored = await harness.repo.readStorage(artifact.id, 'shared', '', 'latest');
    expect(stored?.valueJson).toContain('99');

    // Scheduled refreshes resume normally after half-open recovery.
    controller.payload = { metric: 100 };
    expect(await harness.curio.deps.refresh.tick(recovered!.nextRunAt!)).toBe(1);
    const updatedStored = await harness.repo.readStorage(artifact.id, 'shared', '', 'latest');
    expect(updatedStored?.valueJson).toContain('100');
  });

  it('trips the circuit breaker immediately on permanent 403/422 errors and blocks runNow on manually disabled schedules', async () => {
    harness = await createHarness({
      env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true', REFRESH_SCHEDULER_ENABLED: 'false' },
    });
    const controller: ConnectorController = { mode: 'ok', payload: { metric: 1 }, calls: 0 };
    const connectorId = await setupConnector(harness, controller);
    const owner = await signIn(harness, 'perm-owner@example.com');
    const artifact = await createDashboardArtifact(harness, owner);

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
    expect(configured.status).toBe(200);
    const dueAt = (configured.body as { schedule: { next_run_at: number } }).schedule.next_run_at;

    // Disabling the connector causes callTool() to throw a permanent 403 ServiceError.
    await harness.repo.updateConnector(connectorId, { enabled: false }, Date.now());
    expect(await harness.curio.deps.refresh.tick(dueAt)).toBe(0);

    const paused = await harness.repo.findRefreshSchedule(artifact.id);
    expect(paused?.lastStatus).toBe('paused_error');
    expect(paused?.enabled).toBe(false);
    expect(paused?.nextRunAt).toBeNull();
    expect(paused?.consecutiveFailures).toBe(1);

    // Re-enable connector, then explicitly disable the schedule via configure (not paused_error).
    await harness.repo.updateConnector(connectorId, { enabled: true }, Date.now());
    await harness.repo.upsertRefreshSchedule({
      ...paused!,
      enabled: false,
      lastStatus: 'ok',
      lastError: null,
      consecutiveFailures: 0,
      updatedAt: Date.now(),
    });

    const denied = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/refresh/run`, {
      method: 'POST',
    });
    expect(denied.status).toBe(400);
  });
});

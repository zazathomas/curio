/**
 * P2 Living Dashboard scale improvements:
 *  - Broker cross-pod fanout via Postgres LISTEN/NOTIFY (with self-origin deduplication,
 *    payload size guard, and reconnect handling).
 *  - Configurable MAX_STORAGE_VALUE_BYTES (256 KiB default, live policy override, 1 MiB ceiling).
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  Broker,
  BROKER_CHANNEL,
  MAX_BUS_PAYLOAD_BYTES,
  type BrokerBus,
  type BrokerEvent,
  type PgListenClient,
} from '../src/services/broker.js';
import { silentLogger } from '../src/logger.js';
import { createHarness, TEST_POSTGRES_URL, testConfig, type Harness } from './helpers.js';
import { createArtifact, signIn, webRequest, type Session } from './support.js';

/** In-memory broadcast hub mimicking Postgres LISTEN/NOTIFY (echoes to all listeners, including sender). */
class InMemoryBusHub {
  readonly listeners = new Set<(payload: string) => void>();
  readonly sent: string[] = [];

  createBus(): BrokerBus {
    let localHandler: ((payload: string) => void) | null = null;
    return {
      subscribe: (handler) => {
        localHandler = handler;
        this.listeners.add(handler);
      },
      notify: async (payload) => {
        this.sent.push(payload);
        // Echo to every connected peer (including sender) just like Postgres NOTIFY.
        for (const listener of this.listeners) {
          listener(payload);
        }
      },
      close: async () => {
        if (localHandler) {
          this.listeners.delete(localHandler);
          localHandler = null;
        }
      },
    };
  }
}

class FakePgClient implements PgListenClient {
  connected = false;
  ended = false;
  readonly queries: Array<{ text: string; values?: readonly string[] | undefined }> = [];
  private notificationListeners: Array<(msg: { channel: string; payload?: string | undefined }) => void> = [];
  private errorListeners: Array<(err: Error) => void> = [];
  private endListeners: Array<() => void> = [];

  async connect(): Promise<void> {
    this.connected = true;
  }

  async query(text: string, values?: readonly string[]): Promise<void> {
    this.queries.push({ text, values });
  }

  async end(): Promise<void> {
    this.ended = true;
  }

  onNotification(listener: (msg: { channel: string; payload?: string | undefined }) => void): void {
    this.notificationListeners.push(listener);
  }

  onError(listener: (err: Error) => void): void {
    this.errorListeners.push(listener);
  }

  onEnd(listener: () => void): void {
    this.endListeners.push(listener);
  }

  removeAllListeners(): void {
    this.notificationListeners = [];
    this.errorListeners = [];
    this.endListeners = [];
  }

  emitNotification(channel: string, payload: string): void {
    for (const listener of [...this.notificationListeners]) {
      listener({ channel, payload });
    }
  }

  emitError(err: Error): void {
    for (const listener of [...this.errorListeners]) {
      listener(err);
    }
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('Broker cross-pod bus (LISTEN/NOTIFY)', () => {
  it('fans out events and revocations across instances without duplicating to the origin', async () => {
    const hub = new InMemoryBusHub();
    const podA = new Broker();
    const podB = new Broker();
    expect(podA.instanceId).not.toBe(podB.instanceId);

    await podA.attachBus(hub.createBus(), silentLogger);
    await podB.attachBus(hub.createBus(), silentLogger);

    const receivedA: BrokerEvent[] = [];
    const receivedB: BrokerEvent[] = [];
    const receivedOther: BrokerEvent[] = [];

    podA.subscribe({
      artifactId: 'art-1',
      userId: 'user-a',
      publicLink: false,
      deliver: (event) => receivedA.push(event),
    });
    podB.subscribe({
      artifactId: 'art-1',
      userId: 'user-b',
      publicLink: false,
      deliver: (event) => receivedB.push(event),
    });
    podB.subscribe({
      artifactId: 'art-2',
      userId: 'user-b',
      publicLink: false,
      deliver: (event) => receivedOther.push(event),
    });

    const versionEvent: BrokerEvent = {
      type: 'version_updated',
      version: 3,
      updated_at: 1_700_000_000_000,
      author_via: 'agent',
    };
    podA.publish('art-1', versionEvent);
    await flushMicrotasks();

    // Local subscriber on podA gets it exactly once (self-origin notification dropped).
    expect(receivedA).toEqual([versionEvent]);
    // Remote subscriber on podB receives it via the bus without re-publishing.
    expect(receivedB).toEqual([versionEvent]);
    expect(receivedOther).toEqual([]);
    expect(hub.sent).toHaveLength(1);
    expect(JSON.parse(hub.sent[0] ?? '{}')).toEqual({
      origin: podA.instanceId,
      kind: 'event',
      artifactId: 'art-1',
      event: versionEvent,
    });

    // Keepalive stays local and is never broadcast over the bus.
    podA.publish('art-1', { type: 'keepalive' });
    await flushMicrotasks();
    expect(hub.sent).toHaveLength(1);
    expect(receivedB).toHaveLength(1);

    // Revocation fans out and removes remote subscribers as well.
    const deleteEvent: BrokerEvent = { type: 'artifact_deleted', updated_at: 1_700_000_000_500 };
    podA.revokeArtifact('art-1', deleteEvent);
    await flushMicrotasks();

    expect(receivedA[receivedA.length - 1]).toEqual(deleteEvent);
    expect(receivedB[receivedB.length - 1]).toEqual(deleteEvent);
    expect(podA.count('art-1')).toBe(0);
    expect(podB.count('art-1')).toBe(0);
    expect(podB.count('art-2')).toBe(1);
    expect(hub.sent).toHaveLength(2);

    await podA.close();
    await podB.close();
  });

  it('guards bus payloads to <= 7500 bytes while preserving local delivery', async () => {
    const hub = new InMemoryBusHub();
    const podA = new Broker();
    const podB = new Broker();
    await podA.attachBus(hub.createBus(), silentLogger);
    await podB.attachBus(hub.createBus(), silentLogger);

    const receivedA: BrokerEvent[] = [];
    const receivedB: BrokerEvent[] = [];
    const hugeArtifactId = 'a'.repeat(MAX_BUS_PAYLOAD_BYTES + 100);
    podA.subscribe({
      artifactId: hugeArtifactId,
      userId: 'u1',
      publicLink: false,
      deliver: (e) => receivedA.push(e),
    });
    podB.subscribe({
      artifactId: hugeArtifactId,
      userId: 'u2',
      publicLink: false,
      deliver: (e) => receivedB.push(e),
    });

    podA.publish(hugeArtifactId, { type: 'version_updated', version: 2, updated_at: Date.now(), author_via: 'web' });
    await flushMicrotasks();

    expect(receivedA).toHaveLength(1);
    expect(receivedB).toHaveLength(0);
    expect(hub.sent).toHaveLength(0);

    await podA.close();
    await podB.close();
  });

  it('issues LISTEN/pg_notify via PostgresBrokerBus and reconnects gracefully after a client error', async () => {
    const clients: FakePgClient[] = [];
    const broker = new Broker();
    await broker.attachPostgresBus('postgres://fake:fake@localhost/db', silentLogger, {
      reconnectBaseDelayMs: 15,
      clientFactory: () => {
        const client = new FakePgClient();
        clients.push(client);
        return client;
      },
    });

    expect(clients).toHaveLength(1);
    expect(clients[0]?.connected).toBe(true);
    expect(clients[0]?.queries).toEqual([{ text: `LISTEN ${BROKER_CHANNEL}`, values: undefined }]);

    const received: BrokerEvent[] = [];
    broker.subscribe({
      artifactId: 'art-pg',
      userId: 'u1',
      publicLink: false,
      deliver: (e) => received.push(e),
    });

    // Outgoing publish invokes pg_notify with JSON envelope.
    broker.publish('art-pg', { type: 'version_updated', version: 2, updated_at: 100, author_via: 'web' });
    await flushMicrotasks();
    expect(clients[0]?.queries[1]?.text).toBe('SELECT pg_notify($1, $2)');
    expect(clients[0]?.queries[1]?.values?.[0]).toBe(BROKER_CHANNEL);
    const sentEnvelope = JSON.parse(clients[0]?.queries[1]?.values?.[1] ?? '{}') as { origin: string; kind: string };
    expect(sentEnvelope).toMatchObject({ origin: broker.instanceId, kind: 'event' });

    // Simulate connection drop -> reconnect creates a fresh client and re-runs LISTEN.
    clients[0]?.emitError(new Error('connection reset by peer'));
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(clients[0]?.ended).toBe(true);
    expect(clients).toHaveLength(2);
    expect(clients[1]?.connected).toBe(true);
    expect(clients[1]?.queries[0]).toEqual({ text: `LISTEN ${BROKER_CHANNEL}`, values: undefined });

    // Notifications arriving on the reconnected client dispatch locally.
    const remoteEvent: BrokerEvent = { type: 'version_updated', version: 4, updated_at: 200, author_via: 'agent' };
    clients[1]?.emitNotification(
      BROKER_CHANNEL,
      JSON.stringify({ origin: 'other-pod-id', kind: 'event', artifactId: 'art-pg', event: remoteEvent }),
    );
    expect(received[received.length - 1]).toEqual(remoteEvent);

    await broker.close();
    expect(clients[1]?.ended).toBe(true);
  });

  describe.skipIf(!TEST_POSTGRES_URL)('real Postgres LISTEN/NOTIFY parity', () => {
    it('fans out events between two Broker instances connected to Postgres', async () => {
      const url = TEST_POSTGRES_URL as string;
      const podA = new Broker();
      const podB = new Broker();
      await podA.attachPostgresBus(url, silentLogger);
      await podB.attachPostgresBus(url, silentLogger);

      try {
        const receivedA: BrokerEvent[] = [];
        const receivedB: BrokerEvent[] = [];
        let resolveRemote!: () => void;
        const remoteReady = new Promise<void>((resolve) => {
          resolveRemote = resolve;
        });

        podA.subscribe({
          artifactId: 'pg-live-art',
          userId: 'u1',
          publicLink: false,
          deliver: (event) => receivedA.push(event),
        });
        podB.subscribe({
          artifactId: 'pg-live-art',
          userId: 'u2',
          publicLink: false,
          deliver: (event) => {
            receivedB.push(event);
            resolveRemote();
          },
        });

        const event: BrokerEvent = {
          type: 'version_updated',
          version: 7,
          updated_at: Date.now(),
          author_via: 'agent',
        };
        podA.publish('pg-live-art', event);

        await Promise.race([
          remoteReady,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Timed out waiting for Postgres NOTIFY fanout')), 3000),
          ),
        ]);
        // Allow any echoed self-notification to settle and verify it was deduplicated.
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(receivedA).toEqual([event]);
        expect(receivedB).toEqual([event]);
      } finally {
        await podA.close();
        await podB.close();
      }
    });
  });
});

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function storageArtifact(h: Harness, owner: Session): Promise<{ slug: string; id: string }> {
  return createArtifact(h, owner, {
    title: 'Living Dashboard',
    type: 'text/html',
    content: '<p>dashboard</p>',
    capabilities: ['storage'],
    storage_mode: 'shared',
  });
}

async function putStorage(
  h: Harness,
  session: Session,
  slug: string,
  key: string,
  value: unknown,
): Promise<Awaited<ReturnType<typeof webRequest>>> {
  return webRequest(h, session, `/api/v1/artifacts/${slug}/storage/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: { value },
  });
}

describe('configurable MAX_STORAGE_VALUE_BYTES', () => {
  it('defaults to 256 KiB, accepts a 100 KiB JSON dashboard payload, and rejects values above the cap with observed + limit', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'true' } });
    const owner = await signIn(harness, 'dash-owner@example.com');
    const artifact = await storageArtifact(harness, owner);

    const policy = await harness.curio.deps.policy.get();
    expect(policy.MAX_STORAGE_VALUE_BYTES).toBe(262_144);

    // 100 KiB JSON dashboard dataset (would have failed under the old 64 KiB cap).
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      id: index,
      metric: `service-${index}`,
      value: index * 1.5,
      note: 'x'.repeat(55),
    }));
    const payloadBytes = Buffer.byteLength(JSON.stringify({ rows }), 'utf8');
    expect(payloadBytes).toBeGreaterThan(95 * 1024);
    expect(payloadBytes).toBeLessThan(262_144);

    const accepted = await putStorage(harness, owner, artifact.slug, 'dashboard:metrics', { rows });
    expect(accepted.status).toBe(200);
    expect((accepted.body as { record: { byte_size: number } }).record.byte_size).toBe(payloadBytes);

    // Above 256 KiB default limit -> 413 naming both observed size and configured limit.
    const oversized = { blob: 'y'.repeat(262_144) };
    const oversizedBytes = Buffer.byteLength(JSON.stringify(oversized), 'utf8');
    const rejected = await putStorage(harness, owner, artifact.slug, 'dashboard:too-big', oversized);
    expect(rejected.status).toBe(413);
    expect(rejected.body).toMatchObject({
      error: 'storage_quota_exceeded',
      scope: 'value',
      limit: 262_144,
      observed: oversizedBytes,
    });
    const message = String((rejected.body as { message: string }).message);
    expect(message).toContain(String(oversizedBytes));
    expect(message).toContain('262144');
  });

  it('respects live operator policy overrides and validates bounds (1024..1048576)', async () => {
    harness = await createHarness({
      env: {
        CAP_STORAGE: 'true',
        OPERATOR_EMAILS: 'operator@example.com',
      },
    });
    const operator = await signIn(harness, 'operator@example.com');
    const artifact = await storageArtifact(harness, operator);

    // 300 KiB payload initially fails at the 256 KiB default.
    const medium = { series: 'z'.repeat(300 * 1024) };
    const before = await putStorage(harness, operator, artifact.slug, 'metrics:300k', medium);
    expect(before.status).toBe(413);
    expect(before.body).toMatchObject({ error: 'storage_quota_exceeded', limit: 262_144 });

    // Operator raises MAX_STORAGE_VALUE_BYTES to 512 KiB via live policy endpoint.
    const raise = await webRequest(harness, operator, '/api/v1/admin/policies', {
      method: 'PUT',
      body: { MAX_STORAGE_VALUE_BYTES: 524_288 },
    });
    expect(raise.status).toBe(200);
    expect((raise.body as { policy: { MAX_STORAGE_VALUE_BYTES: number } }).policy.MAX_STORAGE_VALUE_BYTES).toBe(
      524_288,
    );

    // The same 300 KiB payload now succeeds immediately.
    const afterRaise = await putStorage(harness, operator, artifact.slug, 'metrics:300k', medium);
    expect(afterRaise.status).toBe(200);

    // Operator tightens the limit to 32 KiB -> 50 KiB payload now fails with limit=32768.
    const tighten = await webRequest(harness, operator, '/api/v1/admin/policies', {
      method: 'PUT',
      body: { MAX_STORAGE_VALUE_BYTES: 32_768 },
    });
    expect(tighten.status).toBe(200);

    const fiftyK = { series: 'w'.repeat(50 * 1024) };
    const fiftyKBytes = Buffer.byteLength(JSON.stringify(fiftyK), 'utf8');
    const afterTighten = await putStorage(harness, operator, artifact.slug, 'metrics:50k', fiftyK);
    expect(afterTighten.status).toBe(413);
    expect(afterTighten.body).toMatchObject({
      error: 'storage_quota_exceeded',
      scope: 'value',
      limit: 32_768,
      observed: fiftyKBytes,
    });
    const tightenMsg = String((afterTighten.body as { message: string }).message);
    expect(tightenMsg).toContain('32768');
    expect(tightenMsg).toContain(String(fiftyKBytes));

    // Out-of-bounds policy updates are rejected by Zod.
    const aboveCeiling = await webRequest(harness, operator, '/api/v1/admin/policies', {
      method: 'PUT',
      body: { MAX_STORAGE_VALUE_BYTES: 1_048_577 },
    });
    expect(aboveCeiling.status).toBe(400);

    const belowMin = await webRequest(harness, operator, '/api/v1/admin/policies', {
      method: 'PUT',
      body: { MAX_STORAGE_VALUE_BYTES: 512 },
    });
    expect(belowMin.status).toBe(400);

    // Defense-in-depth: even if settings holds an unclamped value, StorageService clamps to 1 MiB.
    await harness.repo.setSetting('MAX_STORAGE_VALUE_BYTES', 2_000_000, operator.userId, Date.now());
    harness.curio.deps.policy.invalidate();
    const overCeiling = { blob: 'q'.repeat(1_048_576) };
    const clampedReject = await putStorage(harness, operator, artifact.slug, 'metrics:over-1m', overCeiling);
    expect(clampedReject.status).toBe(413);
    expect(clampedReject.body).toMatchObject({
      error: 'storage_quota_exceeded',
      scope: 'value',
      limit: 1_048_576,
    });
  });

  it('validates MAX_STORAGE_VALUE_BYTES in loadConfig()', () => {
    expect(testConfig().MAX_STORAGE_VALUE_BYTES).toBe(262_144);
    expect(testConfig({ MAX_STORAGE_VALUE_BYTES: '524288' }).MAX_STORAGE_VALUE_BYTES).toBe(524_288);
    expect(() => testConfig({ MAX_STORAGE_VALUE_BYTES: '512' })).toThrow(/MAX_STORAGE_VALUE_BYTES/);
    expect(() => testConfig({ MAX_STORAGE_VALUE_BYTES: '1048577' })).toThrow(/MAX_STORAGE_VALUE_BYTES/);
  });
});

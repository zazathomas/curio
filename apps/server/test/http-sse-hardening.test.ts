/**
 * HTTP/SSE hardening regression suite.
 *
 *  - The Node server carries keep-alive, headers, request and per-socket request timeouts
 *    without cutting SSE or WebSocket connections.
 *  - Each SSE connection buffers a bounded backlog: beyond the cap the oldest events are
 *    dropped and the client receives a `resync` frame.
 *  - Subscriber caps answer with JSON 503 (per artifact) / 429 (per user) plus Retry-After.
 *  - Broker fan-out only touches the subscribers of the published artifact, and unsubscribe
 *    and revocation clean the indexes.
 *  - Shutdown fails `/readyz` first, ends SSE streams with a retry hint, closes WebSocket
 *    clients with 1001, awaits `server.close()` within a bounded drain, then stops services.
 */

import { once } from 'node:events';
import type { Server } from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shutdownCurio, type CurioApp } from '../src/index.js';
import {
  HTTP_SERVER_LIMITS,
  SHUTDOWN_DRAIN_TIMEOUT_MS,
  createCurioServer,
  shutdownServer,
} from '../src/server.js';
import { SSE_LIMIT_RETRY_AFTER_SECONDS, SSE_MAX_QUEUE, SSE_SHUTDOWN_RETRY_MS } from '../src/routes/events.js';
import { Broker, SubscriberLimitError, type BrokerEvent } from '../src/services/broker.js';
import { silentLogger } from '../src/logger.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, mintToken, signIn, type Session } from './support.js';
import { TestCollabClient } from './collab-client.js';

let harness: Harness | undefined;
let servers: Server[] = [];

afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers = [];
  if (harness) await harness.close();
  harness = undefined;
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(10);
  }
}

function listen(server: Server): Promise<string> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected a TCP address'));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

interface SseFrame {
  event: string;
  data: string;
  retry?: number;
}

/** Incremental SSE parser over a streaming response (real socket or in-process fetch). */
function sseReader(response: Response): {
  frames: SseFrame[];
  readUntil: (predicate: (frames: SseFrame[]) => boolean, label: string) => Promise<void>;
  readToEnd: () => Promise<SseFrame[]>;
  cancel: () => Promise<void>;
} {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: SseFrame[] = [];
  let buffer = '';

  const parse = (): void => {
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const frame: SseFrame = { event: 'message', data: '' };
      const dataLines: string[] = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) frame.event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        else if (line.startsWith('retry:')) frame.retry = Number(line.slice(6).trim());
      }
      frame.data = dataLines.join('\n');
      frames.push(frame);
      boundary = buffer.indexOf('\n\n');
    }
  };

  const pull = async (timeoutMs = 5000): Promise<boolean> => {
    const chunk = await Promise.race([
      reader.read(),
      sleep(timeoutMs).then(() => {
        throw new Error('Timed out waiting for an SSE chunk');
      }),
    ]);
    if (chunk.done) {
      return false;
    }
    buffer += decoder.decode(chunk.value, { stream: true });
    parse();
    return true;
  };

  return {
    frames,
    readUntil: async (predicate, label) => {
      while (!predicate(frames)) {
        if (!(await pull())) break;
      }
      if (!predicate(frames)) throw new Error(`Stream ended before ${label}; saw ${frames.map((f) => f.event).join(', ')}`);
    },
    readToEnd: async () => {
      while (await pull(10_000)) {
        /* drain */
      }
      return frames;
    },
    cancel: async () => {
      await reader.cancel().catch(() => undefined);
    },
  };
}

/** In-process SSE connection (no socket) that the test can abort. */
async function openStream(
  h: Harness,
  session: Session,
  slug: string,
): Promise<{ response: Response; reader: ReturnType<typeof sseReader>; abort: () => void }> {
  const controller = new AbortController();
  const response = await h.app.fetch(
    new Request(`http://localhost:3000/api/artifacts/${slug}/events`, {
      headers: { cookie: `curio_session=${session.cookie}` },
      signal: controller.signal,
    }),
  );
  const reader = sseReader(response);
  return { response, reader, abort: () => controller.abort() };
}

const versionEvent = (version: number): BrokerEvent => ({
  type: 'version_updated',
  version,
  updated_at: 1_700_000_000_000 + version,
  author_via: 'web',
});

describe('Node HTTP server timeouts', () => {
  it('applies keep-alive, headers, request and per-socket request limits (overridable)', async () => {
    harness = await createHarness();
    const server = createCurioServer(harness.curio);
    expect(server.keepAliveTimeout).toBe(HTTP_SERVER_LIMITS.keepAliveTimeoutMs);
    // Above the 60 s idle window of typical load balancers, and the parser outlasts it.
    expect(server.keepAliveTimeout).toBeGreaterThanOrEqual(65_000);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
    expect(server.requestTimeout).toBe(HTTP_SERVER_LIMITS.requestTimeoutMs);
    expect(server.maxRequestsPerSocket).toBe(HTTP_SERVER_LIMITS.maxRequestsPerSocket);
    expect(server.maxRequestsPerSocket).toBeGreaterThan(0);
  });

  it('keeps an SSE stream alive past requestTimeout and retires idle keep-alive sockets', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'timeouts-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    // A tightened profile proves the semantics quickly: the request timeout must bound only
    // how long the server waits to *receive* a request, never how long a response streams.
    const server = createCurioServer(harness.curio, {
      requestTimeoutMs: 1000,
      headersTimeoutMs: 1000,
      keepAliveTimeoutMs: 300,
    });
    expect(server.headersTimeout).toBe(1000);
    const baseUrl = await listen(server);

    const stream = await fetch(`${baseUrl}/api/artifacts/${artifact.slug}/events`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseReader(stream);
    await reader.readUntil((frames) => frames.some((f) => f.event === 'ready'), 'ready frame');

    await sleep(1500); // Longer than requestTimeout and headersTimeout.
    harness.curio.deps.broker.publish(artifact.id, versionEvent(2));
    await reader.readUntil((frames) => frames.some((f) => f.event === 'version_updated'), 'live event');
    expect(reader.frames.find((f) => f.event === 'version_updated')?.data).toContain('"version":2');
    await reader.cancel();

    // An idle keep-alive connection is closed by the server once keepAliveTimeout elapses.
    const socket = net.connect(Number(new URL(baseUrl).port), '127.0.0.1');
    await once(socket, 'connect');
    let received = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('utf8');
    });
    socket.write('GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
    await waitFor(() => received.includes('"status":"ok"'), 'healthz response');
    const ended = once(socket, 'end');
    await Promise.race([ended, sleep(3000).then(() => {
      throw new Error('Idle keep-alive socket was not retired');
    })]);
  });
});

describe('SSE backlog and subscriber caps', () => {
  it('bounds the per-connection backlog: oldest events dropped, a resync frame sent, heartbeats dropped first', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'backlog-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const stream = await openStream(harness, owner, artifact.slug);
    expect(stream.response.status).toBe(200);
    await stream.reader.readUntil((frames) => frames.some((f) => f.event === 'ready'), 'ready frame');

    // A burst larger than the backlog cap lands while the writer is parked: the cap keeps
    // the newest SSE_MAX_QUEUE events and reports how many were dropped.
    const burst = SSE_MAX_QUEUE + 100;
    for (let version = 1; version <= burst; version += 1) {
      harness.curio.deps.broker.publish(artifact.id, versionEvent(version));
    }
    // A heartbeat arriving on a full backlog is discarded rather than evicting a real event.
    harness.curio.deps.broker.publish(artifact.id, { type: 'keepalive' });
    harness.curio.deps.broker.revokeArtifact(artifact.id, { type: 'artifact_deleted', updated_at: 1 });

    const frames = await stream.reader.readToEnd();
    const events = frames.map((f) => f.event);
    expect(events[0]).toBe('ready');
    expect(events[1]).toBe('resync');
    expect(JSON.parse(frames[1]!.data)).toEqual({ dropped: 100, limit: SSE_MAX_QUEUE, artifact: artifact.slug });
    expect(events).not.toContain('ping');
    expect(events.filter((e) => e === 'version_updated')).toHaveLength(SSE_MAX_QUEUE);
    const updates = frames.filter((f) => f.event === 'version_updated').map((f) => JSON.parse(f.data).version as number);
    expect(updates[0]).toBe(101);
    expect(updates[updates.length - 1]).toBe(burst);
    // Terminal events are never dropped from a full backlog.
    expect(events[events.length - 1]).toBe('artifact_deleted');
    await waitFor(() => harness!.curio.deps.broker.count(artifact.id) === 0, 'subscription cleanup');
  });

  it('refuses a stream for a saturated artifact with 503 + Retry-After, and admits it once capacity frees up', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'cap-artifact-owner@example.com');
    const artifact = await createArtifact(harness, owner);

    const broker = harness.curio.deps.broker;
    const fillers = Array.from({ length: 500 }, () =>
      broker.subscribe({
        artifactId: artifact.id,
        userId: null,
        publicLink: true,
        deliver: () => undefined,
      }),
    );
    const refused = await jsonRequest(harness.app, `/api/artifacts/${artifact.slug}/events`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe(String(SSE_LIMIT_RETRY_AFTER_SECONDS));
    expect(refused.body).toMatchObject({
      error: 'stream_limit_reached',
      scope: 'artifact',
      limit: 500,
      retry_after: SSE_LIMIT_RETRY_AFTER_SECONDS,
    });
    expect(String((refused.body as { message: string }).message)).toContain('500');

    for (const filler of fillers) filler.unsubscribe();
    const admitted = await openStream(harness, owner, artifact.slug);
    expect(admitted.response.status).toBe(200);
    await admitted.reader.readUntil((frames) => frames.some((f) => f.event === 'ready'), 'ready frame');
    admitted.abort();
  });

  it('caps concurrent streams per user with 429 + Retry-After and releases the slot when a stream closes', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'cap-user-owner@example.com');
    const artifact = await createArtifact(harness, owner);

    const streams = [];
    for (let index = 0; index < 25; index += 1) {
      streams.push(await openStream(harness, owner, artifact.slug));
      expect(streams[index]!.response.status).toBe(200);
    }
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(25);

    const refused = await jsonRequest(harness.app, `/api/artifacts/${artifact.slug}/events`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe(String(SSE_LIMIT_RETRY_AFTER_SECONDS));
    expect(refused.body).toMatchObject({ error: 'stream_limit_reached', scope: 'user', limit: 25 });

    // Closing one stream frees exactly one slot.
    streams.pop()!.abort();
    await waitFor(() => harness!.curio.deps.broker.count(artifact.id) === 24, 'slot release');
    const admitted = await openStream(harness, owner, artifact.slug);
    expect(admitted.response.status).toBe(200);
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(25);

    for (const stream of [...streams, admitted]) stream.abort();
    await waitFor(() => harness!.curio.deps.broker.count(artifact.id) === 0, 'all streams closed');
  });
});

describe('Broker indexed fan-out', () => {
  it('dispatches only to the matching artifact and cleans its indexes on unsubscribe and revocation', async () => {
    const broker = new Broker();
    const seen = new Map<string, BrokerEvent[]>();
    const subscribe = (artifactId: string, userId: string | null, publicLink: boolean, bucket: string) =>
      broker.subscribe({
        artifactId,
        userId,
        publicLink,
        deliver: (event) => {
          seen.set(bucket, [...(seen.get(bucket) ?? []), event]);
        },
      });
    const got = (bucket: string): BrokerEvent[] => seen.get(bucket) ?? [];

    const userOnA = subscribe('a', 'u1', false, 'a');
    subscribe('b', 'u1', false, 'b');
    subscribe('a', null, true, 'public');
    subscribe('a', 'u2', false, 'u2');

    broker.publish('a', versionEvent(1));
    expect(got('a')).toEqual([versionEvent(1)]);
    expect(got('b')).toEqual([]);
    expect(got('public')).toEqual([versionEvent(1)]);
    expect(got('u2')).toEqual([versionEvent(1)]);
    // Anonymous public viewers never receive access/storage/refresh/agent events.
    broker.publish('a', { type: 'storage_updated', namespace: 'shared', key: 'k', updated_at: 1 });
    expect(got('public')).toHaveLength(1);
    expect(got('a')).toHaveLength(2);
    expect(broker.count('a')).toBe(3);
    expect(broker.count('b')).toBe(1);
    expect(broker.count()).toBe(4);

    // Unsubscribe removes the subscriber from the artifact index: no further delivery.
    userOnA.unsubscribe();
    expect(broker.count('a')).toBe(2);
    broker.publish('a', versionEvent(2));
    expect(got('a')).toHaveLength(2);
    // Double unsubscribe is harmless.
    userOnA.unsubscribe();
    expect(broker.count('a')).toBe(2);

    // Role changes and revocation reach only the addressed user on that artifact.
    const backOnA = subscribe('a', 'u1', false, 'a');
    broker.accessChanged('u1', 'a', 'viewer');
    expect(got('a').at(-1)).toEqual({ type: 'access_changed', role: 'viewer' });
    // u2 on the same artifact saw version(1), the storage update and version(2), nothing more.
    expect(got('u2')).toHaveLength(3);
    expect(got('b')).toEqual([]);
    broker.revokeAccess('u1', 'a');
    expect(got('a').at(-1)).toEqual({ type: 'access_revoked' });
    expect(broker.count('a')).toBe(2);
    expect(broker.count('b')).toBe(1);

    // Artifact-wide revocation drops the rest and leaves the other artifact alone.
    broker.revokeArtifact('a', { type: 'artifact_deleted', updated_at: 5 });
    expect(got('public').at(-1)).toEqual({ type: 'artifact_deleted', updated_at: 5 });
    expect(broker.count('a')).toBe(0);
    expect(broker.count('b')).toBe(1);
    backOnA.unsubscribe();

    // The user index was cleaned up too: u1 has exactly one live subscriber left (on b),
    // so a per-user allowance of 2 admits one more and refuses the following one. Stale
    // entries from the revoked/unsubscribed streams would make the first call throw.
    const limits = { perArtifact: 10, perUser: 2 };
    const limited = broker.subscribe({ artifactId: 'c', userId: 'u1', publicLink: false, deliver: () => undefined }, limits);
    expect(() =>
      broker.subscribe({ artifactId: 'd', userId: 'u1', publicLink: false, deliver: () => undefined }, limits),
    ).toThrow(new SubscriberLimitError('user', 2));
    limited.unsubscribe();
    expect(() =>
      broker.subscribe({ artifactId: 'd', userId: 'u1', publicLink: false, deliver: () => undefined }, limits),
    ).not.toThrow();
    await broker.close();
  });

  it('throws SubscriberLimitError before registering anything when a limit is already met', () => {
    const broker = new Broker();
    const limits = { perArtifact: 2, perUser: 1 };
    const first = broker.subscribe({ artifactId: 'x', userId: 'u1', publicLink: false, deliver: () => undefined }, limits);
    // Per-artifact cap (anonymous viewers count toward the artifact only).
    broker.subscribe({ artifactId: 'x', userId: null, publicLink: true, deliver: () => undefined }, limits);
    expect(() => broker.subscribe({ artifactId: 'x', userId: null, publicLink: true, deliver: () => undefined }, limits)).toThrow(
      new SubscriberLimitError('artifact', 2),
    );
    // Per-user cap applies across artifacts.
    expect(() => broker.subscribe({ artifactId: 'y', userId: 'u1', publicLink: false, deliver: () => undefined }, limits)).toThrow(
      new SubscriberLimitError('user', 1),
    );
    expect(broker.count()).toBe(2);
    first.unsubscribe();
    expect(() => broker.subscribe({ artifactId: 'y', userId: 'u1', publicLink: false, deliver: () => undefined }, limits)).not.toThrow();
    // Callers that pass no limits (collab rooms, MCP subscriptions) are never refused.
    for (let index = 0; index < 5; index += 1) {
      expect(() => broker.subscribe({ artifactId: 'y', userId: 'u1', publicLink: false, deliver: () => undefined })).not.toThrow();
    }
  });
});

describe('Graceful shutdown', () => {
  it('fails /readyz as soon as draining starts and recovers if the drain is cancelled', async () => {
    harness = await createHarness();
    const before = await jsonRequest(harness.app, '/readyz');
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ status: 'ok', checks: { database: 'ok' } });

    harness.curio.deps.readiness.setDraining(true);
    const during = await jsonRequest(harness.app, '/readyz');
    expect(during.status).toBe(503);
    expect(during.body).toEqual({ status: 'draining', checks: { lifecycle: 'draining' } });
    // Liveness keeps reporting ok: the process is healthy, it is just going away.
    expect((await jsonRequest(harness.app, '/healthz')).status).toBe(200);

    harness.curio.deps.readiness.setDraining(false);
    expect((await jsonRequest(harness.app, '/readyz')).status).toBe(200);
  });

  it('drains: readiness fails first, SSE streams end with a retry hint, WebSockets get 1001, server.close is awaited, then services stop', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'drain-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    const server = createCurioServer(harness.curio);
    const baseUrl = await listen(server);
    const port = Number(new URL(baseUrl).port);

    const stream = await fetch(`${baseUrl}/api/artifacts/${artifact.slug}/events`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    const reader = sseReader(stream);
    await reader.readUntil((frames) => frames.some((f) => f.event === 'ready'), 'ready frame');
    const client = new TestCollabClient({ port, slug: artifact.slug, cookie: owner.cookie });
    await client.ready;
    expect(harness.curio.deps.broker.count(artifact.id)).toBeGreaterThanOrEqual(2);

    const closeSpy = vi.spyOn(harness.curio, 'close');

    const result = await shutdownCurio(harness.curio, server, { drainTimeoutMs: 5000, logger: silentLogger });
    expect(result).toMatchObject({ drained: true, forceClosed: false });
    expect(result.durationMs).toBeLessThan(5000);
    expect(server.listening).toBe(false);
    expect(harness.curio.deps.readiness.isDraining).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(0);

    const frames = await reader.readToEnd();
    expect(frames.at(-1)?.event).toBe('server_shutdown');
    expect(frames.at(-1)?.retry).toBe(SSE_SHUTDOWN_RETRY_MS);
    expect(JSON.parse(frames.at(-1)!.data)).toEqual({ retry_after_ms: SSE_SHUTDOWN_RETRY_MS });
    await vi.waitFor(() => expect(client.closed).toEqual({ code: 1001, reason: 'server shutting down' }));

    // A stream opened after the drain began (new connection racing the shutdown) ends at once.
    harness.curio.deps.readiness.setDraining(false);
    harness.curio.deps.readiness.setDraining(true);
    const late = await openStream(harness, owner, artifact.slug);
    const lateFrames = await late.reader.readToEnd();
    expect(lateFrames.map((f) => f.event)).toEqual(['ready', 'server_shutdown']);
    client.close();
  });

  it('force-closes connections that outlive the drain budget', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'force-owner@example.com');
    const server = createCurioServer(harness.curio);
    const baseUrl = await listen(server);

    // The agent inbox stream does not participate in the drain handshake, so it is still an
    // active HTTP response when the budget expires (an idle keep-alive socket is not enough:
    // the idle sweeps would close it immediately).
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const stream = await fetch(`${baseUrl}/api/v1/agents/events`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(stream.status).toBe(200);
    const reader = sseReader(stream);
    await reader.readUntil((frames) => frames.some((f) => f.event === 'ready'), 'ready frame');

    const result = await shutdownServer(server, { timeoutMs: 300, logger: silentLogger });
    expect(result).toMatchObject({ drained: false, forceClosed: true });
    expect(result.durationMs).toBeGreaterThanOrEqual(300);
    expect(result.durationMs).toBeLessThan(SHUTDOWN_DRAIN_TIMEOUT_MS);
    expect(server.listening).toBe(false);
    // A force-closed socket surfaces as a read error on the client, never as a clean frame.
    await reader.readToEnd().catch(() => undefined);
    expect(reader.frames.at(-1)?.event).not.toBe('server_shutdown');
    await reader.cancel();
  });

  it('closes a server that never listened without hanging', async () => {
    harness = await createHarness();
    const server = createCurioServer(harness.curio as CurioApp);
    const result = await shutdownServer(server, { timeoutMs: 1000, logger: silentLogger });
    expect(result).toMatchObject({ drained: true, forceClosed: false });
    expect(server.listening).toBe(false);
  });
});

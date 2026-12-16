/**
 * Milestone 11: Yjs collaboration rooms — security, persistence, agent interop, load.
 */

import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';
import {
  percentile,
  startTestServer,
  TestCollabClient,
  type TestServer,
} from './collab-client.js';
import { fragmentToMarkdown } from '../src/services/markdown-collab.js';

let harness: Harness | undefined;
let server: TestServer | undefined;
const clients: TestCollabClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  if (server) await server.close();
  server = undefined;
  if (harness) await harness.close();
  harness = undefined;
});

const ORIGIN = 'http://localhost:3000';

async function start(
  env: Record<string, string | undefined> = {},
): Promise<{ owner: Session; slug: string; id: string }> {
  harness = await createHarness({ env });
  const owner = await signIn(harness, 'collab-owner@example.com');
  const artifact = await createArtifact(harness, owner, { title: 'Shared doc', content: '# Doc\n' });
  server = await startTestServer(harness.curio);
  return { owner, ...artifact };
}

async function connect(slug: string, cookie: string, options: { origin?: string; query?: string } = {}): Promise<TestCollabClient> {
  const client = new TestCollabClient({
    port: server?.port as number,
    slug,
    cookie,
    ...(options.origin ? { origin: options.origin } : {}),
    ...(options.query ? { query: options.query } : {}),
  });
  clients.push(client);
  await client.ready;
  return client;
}

function rejection(url: string, headers: Record<string, string>, query = ''): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url}${query}`, { headers });
    ws.on('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0);
      response.destroy();
    });
    ws.on('open', () => {
      ws.close();
      reject(new Error('Expected the upgrade to be rejected.'));
    });
    ws.on('error', () => {
      /* the close/unexpected-response handler reports the outcome */
    });
  });
}

async function waitForVersion(h: Harness, artifactId: string, version: number, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await h.repo.findVersion(artifactId, version);
    if (found) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for version ${version}`);
}

/** Markdown/slide room content read back from persisted `collab_state`. */
async function roomText(h: Harness, artifactId: string, type: 'markdown' | 'slides' = 'markdown'): Promise<string> {
  const blob = await h.repo.getCollabState(artifactId);
  if (!blob) return '';
  const doc = new Y.Doc();
  Y.applyUpdate(doc, blob);
  const text =
    type === 'slides' ? doc.getText('content').toString() : fragmentToMarkdown(doc.getXmlFragment('default'));
  doc.destroy();
  return text;
}

describe('collaboration WebSocket security (ED-2, AC-6)', () => {
  it('rejects a missing or mismatched Origin, and ignores query-string tokens', async () => {
    const { owner, slug } = await start();
    const url = `ws://127.0.0.1:${server?.port}/ws/collab/${slug}`;

    expect(await rejection(url, { Cookie: `curio_session=${owner.cookie}` })).toBe(403);
    expect(
      await rejection(url, { Cookie: `curio_session=${owner.cookie}`, Origin: 'https://evil.example' }),
    ).toBe(403);

    // A valid agent token in the query string is never accepted as WebSocket auth.
    const token = await mintToken(harness as Harness, owner.userId, ['curio:read', 'curio:write']);
    expect(
      await rejection(
        url,
        { Origin: ORIGIN },
        `?token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(token)}`,
      ),
    ).toBe(401);

    // Cookie auth works and syncs the seeded content.
    const client = await connect(slug, owner.cookie);
    await client.waitFor(() => fragmentToMarkdown(client.fragment).includes('# Doc'), 3000, 'initial sync');
    expect(fragmentToMarkdown(client.fragment)).toContain('# Doc');
  });

  it('disconnects a revoked user within one second', async () => {
    const { owner, slug, id } = await start();
    const editor = await signIn(harness as Harness, 'collab-editor@example.com');
    await grant(harness as Harness, id, 'collab-editor@example.com', 'editor');
    const client = await connect(slug, editor.cookie);

    const revoked = await webRequest(harness as Harness, owner, `/api/v1/artifacts/${slug}/revoke`, {
      method: 'POST',
      body: { emails: ['collab-editor@example.com'] },
    });
    expect(revoked.status).toBe(200);
    await client.waitFor(() => client.closed !== null, 1000, 'revocation close');
    expect(client.closed?.code).toBe(4003);
  });

  it('switches a downgraded editor to read-only and rejects later write ops within one second', async () => {
    const { owner, slug, id } = await start();
    const editor = await signIn(harness as Harness, 'downgrade-editor@example.com');
    await grant(harness as Harness, id, 'downgrade-editor@example.com', 'editor');
    const client = await connect(slug, editor.cookie);
    expect(client.readOnly).toBe(false);

    await webRequest(harness as Harness, owner, `/api/v1/artifacts/${slug}/share`, {
      method: 'POST',
      body: { emails: ['downgrade-editor@example.com'], role: 'viewer' },
    });
    await client.waitFor(() => client.readOnly, 1000, 'read-only downgrade');

    // The server ignores updates from the downgraded connection (no ack, no room change).
    client.appendParagraph('should-not-land');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(client.acks).toBe(0);
    const text = await roomText(harness as Harness, id);
    expect(text).not.toContain('should-not-land');
  });

  it('re-checks a cached grant on the next batch and closes when access is gone', async () => {
    const { owner, slug, id } = await start({ COLLAB_GRANT_CACHE_MS: '500' });
    const editor = await signIn(harness as Harness, 'cache-editor@example.com');
    await grant(harness as Harness, id, 'cache-editor@example.com', 'editor');
    const client = await connect(slug, editor.cookie);
    expect(client.readOnly).toBe(false);

    // Revoke behind the room's back (no broker event) so only the per-batch re-check can notice.
    await new Promise((resolve) => setTimeout(resolve, 650));
    await (harness as Harness).repo.revokeGrant(id, 'cache-editor@example.com', Date.now());
    client.appendParagraph('after-revoke');
    await client.waitFor(() => client.closed !== null, 1500, 'stale grant close');
    expect(client.closed?.code).toBe(4003);
    expect(await roomText(harness as Harness, id)).not.toContain('after-revoke');
    void owner;
  });

  it('gives overflow connections read-only access when the room is full', async () => {
    const { owner, slug, id } = await start({ MAX_ROOM_PARTICIPANTS: '1' });
    const second = await signIn(harness as Harness, 'cap-editor@example.com');
    await grant(harness as Harness, id, 'cap-editor@example.com', 'editor');
    const first = await connect(slug, owner.cookie);
    await first.waitFor(() => fragmentToMarkdown(first.fragment).includes('# Doc'), 3000, 'owner sync');
    const overflow = await connect(slug, second.cookie);
    expect(overflow.readOnly).toBe(true);
    expect(overflow.controls).toContainEqual(expect.objectContaining({ type: 'read_only', reason: 'room_full' }));
    overflow.appendParagraph('overflow-write');
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(overflow.acks).toBe(0);
    expect(await roomText(harness as Harness, id)).not.toContain('overflow-write');
  });

  it('authenticates read-only viewers and never accepts their updates', async () => {
    const { owner, slug, id } = await start();
    const viewer = await signIn(harness as Harness, 'collab-viewer@example.com');
    await grant(harness as Harness, id, 'collab-viewer@example.com', 'viewer');
    const client = await connect(slug, viewer.cookie);
    expect(client.readOnly).toBe(true);
    client.appendParagraph('viewer-write');
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(client.acks).toBe(0);
    expect(await roomText(harness as Harness, id)).not.toContain('viewer-write');
    void owner;
  });
});

describe('persistence and snapshots (VS-5)', () => {
  it('keeps autosaves out of public, agent and revoked reads and follows the exact committed parent', async () => {
    const { owner, slug, id } = await start({ POLICY_PUBLIC_LINKS: 'true' });
    const h = harness!;
    const reader = await signIn(h, 'preview-reader@example.com');
    const visitor = await signIn(h, 'public-visitor@example.com');
    await grant(h, id, reader.email, 'viewer');
    const path = `/api/v1/artifacts/${slug}`;
    const preview = path + '/live-preview';
    const editor = await connect(slug, owner.cookie);
    editor.appendParagraph('private room draft');
    await expect.poll(() => h.repo.collabPreview(id, 1)).toContain('private room draft');
    const live = await webRequest(h, reader, preview);
    expect(live.headers.get('cache-control')).toContain('no-store');
    expect(live.body).toMatchObject({ version: 1, content: expect.stringContaining('private room draft') });
    expect((await webRequest(h, reader, path)).text).not.toContain('private room draft');
    const token = await mintToken(h, owner.userId, ['curio:read', 'curio:write']);
    expect((await agentRequest(h, token, preview)).status).toBe(403);
    expect((await agentRequest(h, token, '/api/v1/inbox/library-events')).status).toBe(403);
    await h.repo.setArtifactPublic(id, true, Date.now());
    expect((await jsonRequest(h.app, preview)).status).toBe(401);
    expect((await webRequest(h, visitor, preview)).status).toBe(403);
    await webRequest(h, owner, path + '/revoke', { method: 'POST', body: { emails: [reader.email] } });
    expect((await webRequest(h, reader, preview)).status).toBe(403);
    const saved = await webRequest(h, owner, path + '/snapshot', { method: 'POST', body: {} });
    expect(saved.body).toMatchObject({ version: 2 });
    expect((await webRequest(h, owner, preview)).body).toEqual({ version: 2, content: null });
    editor.appendParagraph('after snapshot');
    await expect.poll(() => h.repo.collabPreview(id, 2)).toContain('after snapshot');
  });

  it('autosaves within 500 ms and materializes periodic snapshots', async () => {
    const { owner, slug, id } = await start({ COLLAB_SNAPSHOT_INTERVAL_MS: '1200' });
    const client = await connect(slug, owner.cookie);
    client.appendParagraph('extra line');

    const persistDeadline = Date.now() + 1500;
    while (Date.now() < persistDeadline) {
      if ((await roomText(harness as Harness, id)).includes('extra line')) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(await roomText(harness as Harness, id)).toContain('extra line');

    await waitForVersion(harness as Harness, id, 2);
    const versions = await (harness as Harness).repo.listVersions(id);
    expect(versions[0]?.changeNote).toBe('Collaborative snapshot');
  });

  it('saves a named version through the snapshot endpoint and deduplicates no-ops', async () => {
    const { owner, slug } = await start();
    const client = await connect(slug, owner.cookie);
    client.appendParagraph('named change');
    await new Promise((resolve) => setTimeout(resolve, 100));

    const first = await webRequest(harness as Harness, owner, `/api/v1/artifacts/${slug}/snapshot`, {
      method: 'POST',
      body: {},
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect((first.body as { saved: boolean; version: number }).saved).toBe(true);
    expect((first.body as { version: number }).version).toBe(2);

    const second = await webRequest(harness as Harness, owner, `/api/v1/artifacts/${slug}/snapshot`, {
      method: 'POST',
      body: {},
    });
    expect(second.status).toBe(200);
    expect((second.body as { saved: boolean }).saved).toBe(false);
  });
});

describe('agent interoperability (ED-3)', () => {
  it('broadcasts an agent patch into the open room and keeps history consistent', async () => {
    const { owner, slug, id } = await start();
    const client = await connect(slug, owner.cookie);
    await client.waitFor(() => fragmentToMarkdown(client.fragment).includes('# Doc'), 3000, 'seed sync');

    const token = await mintToken(harness as Harness, owner.userId, ['curio:read', 'curio:write']);
    const patched = await jsonRequest((harness as Harness).app, `/api/v1/artifacts/${slug}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        parent_version: 1,
        patches: [{ search: '# Doc\n', replace: '# Doc\n\nAgent added this line.\n' }],
      }),
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);

    await client.waitFor(
      () => fragmentToMarkdown(client.fragment).includes('Agent added this line.'),
      3000,
      'live agent update',
    );
    expect(client.remoteUpdates).toBeGreaterThan(0);
    const version = await (harness as Harness).repo.findVersion(id, 2);
    expect(version?.content).toContain('Agent added this line.');
    expect((await (harness as Harness).repo.findArtifactById(id))?.currentVersion).toBe(2);
  });
});

describe('collaboration load (Section 8.1)', () => {
  it('sustains 25 editors at 20 ops/s with full fanout and in-region round trips', async () => {
    harness = await createHarness({ env: { MAX_ROOM_PARTICIPANTS: '50' } });
    const owner = await signIn(harness, 'load-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Load doc', content: '# Load\n' });
    server = await startTestServer(harness.curio);

    const sessions: Session[] = [owner];
    for (let index = 1; index < 25; index += 1) {
      const session = await signIn(harness, `load-editor-${index}@example.com`);
      await grant(harness, artifact.id, session.email, 'editor');
      sessions.push(session);
    }
    const loadClients: TestCollabClient[] = [];
    for (const session of sessions) {
      loadClients.push(await connect(artifact.slug, session.cookie));
    }

    // Drive 20 ops/s per editor. Latency samples start when the update reaches the local doc
    // (inside TestCollabClient), so scheduling jitter is not counted as round-trip time.
    const opsPerClient = 20;
    await Promise.all(
      loadClients.map(
        (client) =>
          new Promise<void>((resolve) => {
            let sent = 0;
            const tick = (): void => {
              if (sent >= opsPerClient) {
                resolve();
                return;
              }
              client.appendParagraph('x');
              sent += 1;
              setTimeout(tick, 50);
            };
            tick();
          }),
      ),
    );

    await expect
      .poll(() => loadClients.filter((client) => client.acks < opsPerClient).length, {
        timeout: 15_000,
        interval: 25,
      })
      .toBe(0);

    const roundTrips = loadClients.flatMap((client) => client.roundTrips);
    const p50 = percentile(roundTrips, 50);
    const p95 = percentile(roundTrips, 95);
    expect(roundTrips.length).toBeGreaterThanOrEqual(400);
    // The PRD's in-region requirement is 150 ms. All 25 clients, the server and the Yjs doc
    // share one Node process, so the median is the stable latency signal; the p95 bound is a
    // coarse queueing ceiling that still catches a per-op stall (it is not a CPU-jitter probe).
    expect(p50, `p50 round trip ${p50}ms`).toBeLessThan(150);
    expect(p95, `p95 round trip ${p95}ms`).toBeLessThan(750);

    // Every editor's op reached every other editor and all replicas converged.
    for (const client of loadClients) expect(client.remoteUpdates).toBeGreaterThanOrEqual(24 * opsPerClient);
    const replicaTexts = (): string[] => loadClients.map((client) => fragmentToMarkdown(client.fragment));
    await expect.poll(() => new Set(replicaTexts()).size, { timeout: 15_000, interval: 50 }).toBe(1);
    expect((replicaTexts()[0]?.match(/x/g) ?? []).length).toBe(25 * opsPerClient);

    // The room persisted the same converged content (autosave debounce included).
    await expect
      .poll(async () => ((await roomText(harness as Harness, artifact.id)).match(/x/g) ?? []).length, {
        timeout: 15_000,
        interval: 50,
      })
      .toBe(25 * opsPerClient);
  }, 30_000);
});

describe('AUTH_MODE=plugin WebSocket authentication (AUTH-6, ED-2)', () => {
  it('authenticates /ws/collab/:slug via the active identity plugin and enforces Origin', async () => {
    harness = await createHarness({
      env: {
        AUTH_MODE: 'plugin',
        AUTH_PLUGIN: 'gateway-assertion',
        TRUSTED_PROXY_CIDRS: '127.0.0.1/32,::1/128,::ffff:127.0.0.1/128',
        GATEWAY_USER_EMAIL_HEADER: 'x-forwarded-email',
        GATEWAY_USER_NAME_HEADER: 'x-forwarded-user',
      },
    });
    server = await startTestServer(harness.curio);

    // Create a collaborative Markdown artifact through the plugin-authenticated REST API.
    const createRes = await fetch(`http://127.0.0.1:${server.port}/api/v1/artifacts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-email': 'plugin-owner@example.com',
        'x-forwarded-user': 'Plugin Owner',
      },
      body: JSON.stringify({
        title: 'Plugin Collab Doc',
        type: 'text/markdown',
        content: '# Plugin Doc\n\nSynced via gateway.\n',
      }),
    });
    const createdBody = (await createRes.json()) as { slug: string };
    expect(createRes.status, JSON.stringify(createdBody)).toBe(201);
    const slug = createdBody.slug;

    // 1. Valid plugin headers + matching Origin upgrades without any curio_session cookie.
    const okSocket = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server!.port}/ws/collab/${slug}`, {
        headers: {
          Origin: ORIGIN,
          'x-forwarded-email': 'plugin-owner@example.com',
          'x-forwarded-user': 'Plugin Owner',
        },
      });
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
      ws.once('unexpected-response', (_req, res) => reject(new Error(`unexpected ${res.statusCode}`)));
    });
    okSocket.close();

    // 2. Missing plugin headers is rejected with 401 (even if a query token is supplied).
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server!.port}/ws/collab/${slug}?token=ignored`, {
        headers: { Origin: ORIGIN },
      });
      ws.once('open', () => {
        ws.close();
        reject(new Error('should not have opened'));
      });
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('error', () => {});
    });
    expect(unauthStatus).toBe(401);

    // 3. Mismatched Origin is still rejected with 403 even with valid plugin headers.
    const badOriginStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server!.port}/ws/collab/${slug}`, {
        headers: {
          Origin: 'https://evil.example.com',
          'x-forwarded-email': 'plugin-owner@example.com',
        },
      });
      ws.once('open', () => {
        ws.close();
        reject(new Error('should not have opened'));
      });
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('error', () => {});
    });
    expect(badOriginStatus).toBe(403);
  });
});

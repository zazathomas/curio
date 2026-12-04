/**
 * WebSocket upgrade hardening (ED-2): a rejected upgrade answers with the HTTP reason phrase
 * that matches its status code, access is checked before the collaborative-type check (so a
 * private artifact's type never leaks), and the actor IP comes from the shared `clientIp`
 * helper — a spoofed `X-Forwarded-For` from an untrusted socket peer is ignored.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { randomBytes } from 'node:crypto';
import { getRequestListener } from '@hono/node-server';
import WebSocket from 'ws';
import type { PeerInfo } from '../src/auth/plugins/peer.js';
import type { Actor } from '../src/context.js';
import { attachCollabWebSocket, type CollabWsDeps } from '../src/routes/ws.js';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, signIn, type Session } from './support.js';

const ORIGIN = 'http://localhost:3000';
const TRUSTED_PROXIES = '10.0.0.0/8';

let harness: Harness | undefined;
let server: Server | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  server = undefined;
  if (harness) await harness.close();
  harness = undefined;
});

/**
 * Boot the real app plus a WebSocket server. `peer` is the test seam for proxy scenarios:
 * an in-process socket is always loopback (a trusted proxy), so trusted and untrusted
 * peers are injected the way `createHarness({ peer })` does for the Hono request path.
 */
async function start(env: Record<string, string | undefined> = {}, peer?: PeerInfo): Promise<Session> {
  harness = await createHarness({ env });
  const h = harness as Harness;
  const owner = await signIn(h, 'ws-owner@example.com');
  server = createServer(getRequestListener(h.curio.app.fetch));
  const deps: CollabWsDeps = {
    config: h.curio.deps.config,
    auth: h.curio.deps.auth,
    identityPlugin: h.curio.deps.identityPlugin,
    identity: h.curio.deps.identity,
    policy: h.curio.deps.policy,
    repo: h.curio.deps.repo,
    collab: h.curio.deps.collab,
    logger: h.curio.deps.logger,
    ...(peer ? { peerResolver: () => peer } : {}),
  };
  attachCollabWebSocket(server, deps);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return owner;
}

function port(): number {
  return (server!.address() as AddressInfo).port;
}

/** Send a WebSocket upgrade by hand and return the raw HTTP/1.1 response. */
function rawUpgrade(path: string, headers: Record<string, string>): Promise<string> {
  const target = port();
  return new Promise((resolve, reject) => {
    const socket = connect(target, '127.0.0.1', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${target}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      ];
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    const done = (): void => resolve(Buffer.concat(chunks).toString('latin1'));
    socket.on('end', done);
    socket.on('close', done);
    socket.on('error', reject);
  });
}

function statusLine(raw: string): string {
  return raw.split('\r\n', 1)[0] ?? '';
}

function jsonBody(raw: string): unknown {
  const separator = raw.indexOf('\r\n\r\n');
  if (separator === -1) return undefined;
  try {
    return JSON.parse(raw.slice(separator + 4));
  } catch {
    return undefined;
  }
}

/** Complete a real upgrade as `cookie` and return the actor the room was opened with. */
async function upgradeActor(
  slug: string,
  cookie: string,
  headers: Record<string, string> = {},
): Promise<Actor> {
  const connectSpy = vi.spyOn((harness as Harness).curio.deps.collab, 'connect');
  connectSpy.mockClear();
  const ws = new WebSocket(`ws://127.0.0.1:${port()}/ws/collab/${slug}`, {
    headers: { Origin: ORIGIN, Cookie: `curio_session=${cookie}`, ...headers },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
    ws.once('unexpected-response', (_request, response) => {
      reject(new Error(`upgrade rejected with ${response.statusCode}`));
      response.destroy();
    });
  });
  const deadline = Date.now() + 3000;
  while (connectSpy.mock.calls.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
    ws.close();
  });
  const input = connectSpy.mock.calls[0]?.[0];
  expect(input, 'the room should have been opened').toBeDefined();
  return input!.actor;
}

describe('WebSocket upgrade rejections (ED-2)', () => {
  it('answers with the HTTP reason phrase that matches the status code', async () => {
    const owner = await start();
    const h = harness as Harness;
    const doc = await createArtifact(h, owner, { title: 'Collab doc', content: '# Doc\n' });
    const page = await createArtifact(h, owner, {
      title: 'Static page',
      type: 'text/html',
      content: '<p>Hello</p>',
    });
    const cookie = `curio_session=${owner.cookie}`;

    // Authorized, but the artifact type has no live room: 400 Bad Request.
    const notCollaborative = await rawUpgrade(`/ws/collab/${page.slug}`, { Origin: ORIGIN, Cookie: cookie });
    expect(statusLine(notCollaborative)).toBe('HTTP/1.1 400 Bad Request');
    expect(jsonBody(notCollaborative)).toEqual({ error: 'not_collaborative' });

    // Missing Origin: 403 Forbidden (a mismatched Origin takes the same path).
    const noOrigin = await rawUpgrade(`/ws/collab/${doc.slug}`, { Cookie: cookie });
    expect(statusLine(noOrigin)).toBe('HTTP/1.1 403 Forbidden');
    expect(jsonBody(noOrigin)).toEqual({ error: 'invalid_origin' });

    // No session cookie: 401 Unauthorized; a query token never authenticates the socket.
    const anonymous = await rawUpgrade(`/ws/collab/${doc.slug}?token=curio_ignored`, { Origin: ORIGIN });
    expect(statusLine(anonymous)).toBe('HTTP/1.1 401 Unauthorized');
    expect(jsonBody(anonymous)).toEqual({ error: 'authentication_required' });
  });

  it('denies access before the collaborative-type check so a private artifact type never leaks', async () => {
    const owner = await start();
    const h = harness as Harness;
    const stranger = await signIn(h, 'ws-stranger@example.com');
    const page = await createArtifact(h, owner, {
      title: 'Private page',
      type: 'text/html',
      content: '<p>Hello</p>',
    });

    const denied = await rawUpgrade(`/ws/collab/${page.slug}`, {
      Origin: ORIGIN,
      Cookie: `curio_session=${stranger.cookie}`,
    });
    expect(statusLine(denied)).toBe('HTTP/1.1 403 Forbidden');
    expect(jsonBody(denied)).toEqual({ error: 'access_denied' });
  });
});

describe('WebSocket actor IP (shared clientIp trusted-proxy rules)', () => {
  it('ignores X-Forwarded-For from a socket peer outside the trusted proxies', async () => {
    const owner = await start({ TRUSTED_PROXY_CIDRS: TRUSTED_PROXIES }, { address: '203.0.113.50', port: 4321 });
    const doc = await createArtifact(harness as Harness, owner, { title: 'Doc', content: '# Doc\n' });

    const actor = await upgradeActor(doc.slug, owner.cookie, { 'X-Forwarded-For': '198.51.100.9' });
    expect(actor.ip).toBe('203.0.113.50');
  });

  it('takes the rightmost untrusted hop from a TRUSTED_PROXY_CIDRS peer', async () => {
    const owner = await start({ TRUSTED_PROXY_CIDRS: TRUSTED_PROXIES }, { address: '10.0.0.5', port: 443 });
    const doc = await createArtifact(harness as Harness, owner, { title: 'Doc', content: '# Doc\n' });

    const actor = await upgradeActor(doc.slug, owner.cookie, {
      'X-Forwarded-For': '8.8.8.8, 198.51.100.7, 10.0.0.2',
    });
    expect(actor.ip).toBe('198.51.100.7');
  });

  it('honours X-Forwarded-For from the loopback reverse proxy and otherwise records the peer address', async () => {
    const owner = await start({ TRUSTED_PROXY_CIDRS: TRUSTED_PROXIES });
    const doc = await createArtifact(harness as Harness, owner, { title: 'Doc', content: '# Doc\n' });

    const proxied = await upgradeActor(doc.slug, owner.cookie, { 'X-Forwarded-For': '198.51.100.7' });
    expect(proxied.ip).toBe('198.51.100.7');

    const direct = await upgradeActor(doc.slug, owner.cookie);
    expect(direct.ip).toBe('127.0.0.1');
  });
});

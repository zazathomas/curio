/**
 * MCP 2026-07-28 `subscriptions/listen` over the broker (task B).
 *
 * Every scenario drives a real HTTP server: the official v2 client opens the listen stream
 * and receives change notifications, while raw fetch covers the wire validation, refusal
 * frames, headers, abrupt disconnects and capacity races. Mutations use the real REST/MCP
 * routes (never mocked services).
 */

import { rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import { SCOPE } from '@curio/shared';
import { loadConfig } from '../src/config.js';
import { createApp, type CurioApp } from '../src/index.js';
import { createCurioServer } from '../src/server.js';
import { createLogger } from '../src/logger.js';
import {
  closeTestDb,
  createTestDb,
  jsonRequest,
  testEnv,
  TEST_POSTGRES_URL,
  type Harness,
} from './helpers.js';
import { createArtifact, grant, signIn, webRequest, type Session } from './support.js';
import { hashToken } from '../src/services/crypto.js';
import type { ApiToken } from '../src/db/types.js';
import { MCP_METRICS, type McpRouteLimits } from '../src/routes/mcp.js';
import { MCP_RETRYABLE_SUBSCRIPTION_CODE } from '../src/routes/mcp/resources.js';

const MODERN_VERSION = '2026-07-28';

const openServers: Server[] = [];
const openHarnesses: Harness[] = [];
const closers: (() => Promise<void>)[] = [];
const rawAborts: (() => void)[] = [];

afterEach(async () => {
  for (const abort of rawAborts.splice(0)) abort();
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const server of openServers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const h of openHarnesses.splice(0)) await h.close();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await sleep(15);
  }
}

function listen(server: Server): Promise<string> {
  openServers.push(server);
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

interface StartedServer {
  h: Harness;
  url: string;
  server: Server;
}

async function startServer(options: {
  limits?: McpRouteLimits;
  env?: Record<string, string | undefined>;
} = {}): Promise<StartedServer> {
  const env: Record<string, string | undefined> = { ...options.env };
  if (TEST_POSTGRES_URL) env.DATABASE_URL = TEST_POSTGRES_URL;
  const config = loadConfig(testEnv(env));
  const db = await createTestDb();
  const curio: CurioApp = await createApp({
    config,
    db,
    logger: createLogger('silent'),
    ...(options.limits ? { mcpLimits: options.limits } : {}),
  });
  const server = createCurioServer(curio);
  const url = await listen(server);
  const h: Harness = {
    app: curio.app,
    curio,
    db,
    repo: curio.deps.repo,
    config,
    close: async () => {
      await curio.close();
      await closeTestDb(db);
      await rm(config.emailSinkDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
  openHarnesses.push(h);
  return { h, url, server };
}

function modernMeta(): Record<string, unknown> {
  return {
    [PROTOCOL_VERSION_META_KEY]: MODERN_VERSION,
    [CLIENT_INFO_META_KEY]: { name: 'raw-listen-client', version: '1.0.0' },
    [CLIENT_CAPABILITIES_META_KEY]: {},
  };
}

interface MintOptions {
  scopes?: readonly string[];
  artifactScope?: string[];
  name?: string;
  kind?: 'static' | 'oauth';
  expiresAt?: number | null;
  oauthClientId?: string | null;
}

async function mintScoped(
  h: Harness,
  userId: string,
  options: MintOptions = {},
): Promise<{ token: string; id: string }> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  const id = crypto.randomUUID();
  const record: ApiToken = {
    id,
    userId,
    kind: options.kind ?? 'static',
    name: options.name ?? 'listen-token',
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes: [...(options.scopes ?? [SCOPE.READ])],
    artifactScopeJson: options.artifactScope ? JSON.stringify(options.artifactScope) : null,
    oauthClientId: options.oauthClientId ?? null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: options.expiresAt ?? null,
    revokedAt: null,
  };
  await h.repo.insertToken(record);
  return { token, id };
}

async function connectModernHeaders(url: string, headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers },
  });
  const client = new Client(
    { name: 'modern-listen-client', version: '1.0.0' },
    {
      versionNegotiation: { mode: 'auto' },
      logger: { debug: () => undefined, warn: () => undefined },
    },
  );
  await client.connect(transport);
  closers.push(async () => {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  });
  return client;
}

async function connectModern(url: string, token: string): Promise<Client> {
  return connectModernHeaders(url, { authorization: `Bearer ${token}` });
}

const GATEWAY_SECRET = 'gateway-hmac-secret-that-is-long-enough-32';
const GATEWAY_ISSUER = 'https://aperture.example.com';
const GATEWAY_AUDIENCE = 'curio';

function pluginEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    AUTH_MODE: 'plugin',
    AUTH_PLUGIN: 'gateway-assertion',
    GATEWAY_JWT_SECRET: GATEWAY_SECRET,
    GATEWAY_JWT_ISSUER: GATEWAY_ISSUER,
    GATEWAY_JWT_AUDIENCE: GATEWAY_AUDIENCE,
    ...overrides,
  };
}

async function gatewayAuthHeader(claims: Record<string, unknown>): Promise<Record<string, string>> {
  const assertion = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(GATEWAY_ISSUER)
    .setAudience(GATEWAY_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(GATEWAY_SECRET));
  return { 'x-curio-assertion': assertion };
}

/** Cookie session for a provisioned user in plugin deployments (no local-login route). */
async function pluginSession(h: Harness, email: string): Promise<Session> {
  const user = await h.curio.deps.auth.provisionUser(email);
  const session = await h.curio.deps.auth.createSession(user, {}, null, 'oidc');
  return { cookie: session.token, userId: user.id, email: user.email };
}

function trackUpdates(client: Client): string[] {
  const received: string[] = [];
  client.setNotificationHandler('notifications/resources/updated', (notification) => {
    received.push(notification.params.uri);
  });
  return received;
}

interface RawListenRequest {
  response: Response;
  abort: () => void;
}

async function rawListenFetch(
  url: string,
  token: string,
  id: string | number,
  filter: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<RawListenRequest> {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  rawAborts.push(abort);
  const response = await fetch(`${url}/mcp`, {
    method: 'POST',
    signal: controller.signal,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MODERN_VERSION,
      'mcp-method': 'subscriptions/listen',
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'subscriptions/listen',
      params: { _meta: modernMeta(), notifications: filter },
    }),
  });
  return { response, abort };
}

interface SseFrame {
  event: string;
  data: string;
  comment: boolean;
}

interface RawSseStream {
  frames: SseFrame[];
  ended: () => boolean;
  waitFor: (predicate: (frames: SseFrame[]) => boolean, label: string, timeoutMs?: number) => Promise<void>;
  readToEnd: (timeoutMs?: number) => Promise<SseFrame[]>;
}

function rawSseStream(response: Response): RawSseStream {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: SseFrame[] = [];
  let buffer = '';
  let ended = false;
  const parse = (): void => {
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const frame: SseFrame = { event: 'message', data: '', comment: false };
      const dataLines: string[] = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) frame.event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        else if (line.startsWith(':')) frame.comment = true;
      }
      frame.data = dataLines.join('\n');
      frames.push(frame);
      boundary = buffer.indexOf('\n\n');
    }
  };
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        parse();
      }
    } catch {
      /* aborted or cancelled */
    } finally {
      ended = true;
    }
  })();
  const stream: RawSseStream = {
    frames,
    ended: () => ended,
    waitFor: async (predicate, label, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(frames)) {
        if (ended) throw new Error(`Stream ended before ${label}; saw ${frames.map((f) => f.event).join(', ')}`);
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
        await sleep(10);
      }
    },
    readToEnd: async (timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (!ended) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for SSE stream to end.');
        await sleep(10);
      }
      return frames;
    },
  };
  return stream;
}

function frameJson(frame: SseFrame): Record<string, unknown> | null {
  if (!frame.data) return null;
  try {
    const parsed: unknown = JSON.parse(frame.data);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function ackNotifications(frames: SseFrame[]): Record<string, unknown> | null {
  for (const frame of frames) {
    const message = frameJson(frame);
    if (message?.method !== 'notifications/subscriptions/acknowledged') continue;
    const params = message.params;
    if (typeof params === 'object' && params !== null && !Array.isArray(params)) {
      const notifications = (params as Record<string, unknown>).notifications;
      if (typeof notifications === 'object' && notifications !== null && !Array.isArray(notifications)) {
        return notifications as Record<string, unknown>;
      }
    }
  }
  return null;
}

function completeResultFrames(frames: SseFrame[]): number {
  return frames.filter((frame) => {
    const result = frameJson(frame)?.result;
    return (
      typeof result === 'object' &&
      result !== null &&
      !Array.isArray(result) &&
      (result as Record<string, unknown>).resultType === 'complete'
    );
  }).length;
}

function updateFrameCount(frames: SseFrame[]): number {
  return frames.filter((frame) => frameJson(frame)?.method === 'notifications/resources/updated').length;
}

async function openRawListen(
  url: string,
  token: string,
  id: string | number,
  filter: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<{ response: Response; stream: RawSseStream; abort: () => void }> {
  const { response, abort } = await rawListenFetch(url, token, id, filter, extraHeaders);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type') ?? '').toContain('text/event-stream');
  const stream = rawSseStream(response);
  await stream.waitFor((frames) => ackNotifications(frames) !== null, 'subscriptions/listen acknowledgement');
  return { response, stream, abort };
}

async function openLegacySession(url: string, token: string): Promise<string> {
  const response = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy-listen', version: '1.0.0' } },
    }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const sessionId = response.headers.get('mcp-session-id') ?? '';
  expect(sessionId).toBeTruthy();
  await response.text();
  const initialized = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  await initialized.text();
  return sessionId;
}

async function legacyRpc(
  url: string,
  token: string,
  sessionId: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method, params }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

async function closeLegacySession(url: string, token: string, sessionId: string): Promise<void> {
  const response = await fetch(`${url}/mcp`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}`, 'mcp-session-id': sessionId },
  });
  await response.text().catch(() => undefined);
}

function gauges(h: Harness): Record<string, number> {
  return h.curio.deps.metrics.snapshot().gauges;
}

function listenerBaseline(h: Harness): { drain: number; token: number } {
  return {
    drain: h.curio.deps.readiness.listenerCount,
    token: h.curio.deps.broker.tokenRevocationListenerCount,
  };
}

async function waitClean(h: Harness): Promise<void> {
  await waitFor(
    () =>
      h.curio.deps.broker.count() === 0 &&
      (gauges(h)[MCP_METRICS.subscriptionsActive] ?? 0) === 0 &&
      (gauges(h)[MCP_METRICS.subscriptionsInitializing] ?? 0) === 0 &&
      (gauges(h)[MCP_METRICS.subscriptionsDesired] ?? 0) === 0,
    'listen cleanup',
  );
}

async function seedOperator(h: Harness, email: string): Promise<Session> {
  const session = await signIn(h, email);
  await h.repo.setUserOperator(session.userId, true);
  return session;
}

/* ---------------------------------------------------------------------------------------------- */
/* Delivery, capability and stream lifecycle                                                       */
/* ---------------------------------------------------------------------------------------------- */

describe('modern subscriptions/listen delivery', () => {
  it('advertises resources.subscribe and delivers publish, patch, comment-to-agent and proposal merge', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-delivery@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Listen doc', content: '# v1\n' });
    const token = await mintScoped(h, owner.userId);
    const uri = `curio://${artifact.slug}`;
    const client = await connectModern(url, token.token);
    expect(client.getDiscoverResult()?.capabilities?.resources).toEqual({ subscribe: true });
    expect(client.getDiscoverResult()?.capabilities?.resources).not.toHaveProperty('listChanged');
    const received = trackUpdates(client);

    const sub = await client.listen({ resourceSubscriptions: [uri], toolsListChanged: true });
    expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [uri] });
    expect(h.curio.deps.broker.count(artifact.id)).toBe(1);
    expect(gauges(h)[MCP_METRICS.subscriptionsActive]).toBe(1);
    expect(gauges(h)[MCP_METRICS.subscriptionsDesired]).toBe(1);

    // Publish (PUT) -> version_updated.
    const published = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    await waitFor(() => received.length >= 1, 'publish notification');
    expect(received).toEqual([uri]);

    // Patch (PATCH) -> version_updated.
    const patched = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PATCH',
      body: { parent_version: 2, patches: [{ search: '# v2', replace: '# v3' }] },
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    await waitFor(() => received.length >= 2, 'patch notification');
    expect(received).toEqual([uri, uri]);

    // Comment sent to an agent -> version_updated + resource_updated (legacy sends both too).
    const commented = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: '@agent please review', send_to_agent: true },
    });
    expect(commented.status, JSON.stringify(commented.body)).toBe(201);
    await waitFor(() => received.length >= 4, 'comment-to-agent notifications');
    expect(received).toEqual([uri, uri, uri, uri]);

    // Proposal merge -> version_updated.
    const proposal = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { content: '# v4 merged\n', title: 'Merge me' },
    });
    expect(proposal.status, JSON.stringify(proposal.body)).toBe(201);
    const proposalId = (proposal.body as { proposal: { id: string } }).proposal.id;
    await sleep(50);
    expect(received).toHaveLength(4);
    const merged = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/merge`, {
      method: 'POST',
      body: {},
    });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    await waitFor(() => received.length >= 5, 'proposal merge notification');
    expect(received).toEqual([uri, uri, uri, uri, uri]);

    await sub.close();
    await waitClean(h);
  });
});

describe('modern subscriptions/listen authorization', () => {
  it('accepts pinned and bundle-file URIs and notifies the exact requested URIs like legacy subscribe', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-uris@example.com');
    const artifact = await createArtifact(h, owner, { title: 'URI doc', content: '# v1\n' });
    const token = await mintScoped(h, owner.userId);
    const pinned = `curio://${artifact.slug}/v/1`;
    const file = `curio://${artifact.slug}/files/notes.md`;
    const base = `curio://${artifact.slug}`;

    const sessionId = await openLegacySession(url, token.token);
    for (const uri of [pinned, file]) {
      const subscribed = await legacyRpc(url, token.token, sessionId, 'resources/subscribe', { uri });
      expect(subscribed.status, JSON.stringify(subscribed.body)).toBe(200);
      expect(subscribed.body.error).toBeUndefined();
    }
    expect(h.curio.deps.broker.count(artifact.id)).toBe(2);

    const client = await connectModern(url, token.token);
    const received = trackUpdates(client);
    const sub = await client.listen({ resourceSubscriptions: [pinned, file, base] });
    expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [pinned, file, base] });
    expect(h.curio.deps.broker.count(artifact.id)).toBe(5);

    const published = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    await waitFor(() => received.length >= 3, 'pinned/files notifications');
    expect([...received].sort()).toEqual([base, file, pinned].sort());

    await sub.close();
    await closeLegacySession(url, token.token, sessionId);
    await waitClean(h);
  });

  it('answers forbidden and missing URIs identically and drops both from the honoured filter', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-forbidden-owner@example.com');
    const privateArtifact = await createArtifact(h, owner, { title: 'Private', content: '# private\n' });
    const stranger = await signIn(h, 'listen-stranger@example.com');
    const strangerToken = await mintScoped(h, stranger.userId);
    const baseline = listenerBaseline(h);

    const missing = await rawListenFetch(url, strangerToken.token, 'listen:compare', {
      resourceSubscriptions: ['curio://no-such-artifact-for-listen'],
    });
    const forbidden = await rawListenFetch(url, strangerToken.token, 'listen:compare', {
      resourceSubscriptions: [`curio://${privateArtifact.slug}`],
    });
    const [missingText, forbiddenText] = await Promise.all([missing.response.text(), forbidden.response.text()]);
    expect(missing.response.status).toBe(200);
    expect(forbidden.response.status).toBe(200);
    expect(missing.response.headers.get('content-type')).toContain('text/event-stream');
    expect(forbidden.response.headers.get('content-type')).toContain('text/event-stream');
    expect(missingText).toBe(forbiddenText);
    expect(missingText).toContain('notifications/subscriptions/acknowledged');
    expect(missingText).toContain('"notifications":{}');
    expect(missingText).toContain('"resultType":"complete"');
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);

    // Mixed request: only the readable artifact is honoured, never either inaccessible URI.
    const mixed = await openRawListen(url, strangerToken.token, 'listen:mixed', {
      resourceSubscriptions: [`curio://${privateArtifact.slug}`, 'curio://no-such-artifact-for-listen'],
    });
    expect(ackNotifications(mixed.stream.frames)).toEqual({});
    mixed.abort();
    await waitClean(h);

    // Only list-change types are requested (not advertised): acknowledge empty and end.
    const changed = await rawListenFetch(url, strangerToken.token, 'listen:listchanged', {
      toolsListChanged: true,
      promptsListChanged: true,
      resourcesListChanged: true,
    });
    const changedText = await changed.response.text();
    expect(changed.response.status).toBe(200);
    expect(changedText).toContain('"notifications":{}');
    expect(changedText).toContain('"resultType":"complete"');
    expect(changedText).not.toContain('toolsListChanged');
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);
  });

  it('honours only in-scope URIs for artifact-scoped credentials', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-scope@example.com');
    const allowed = await createArtifact(h, owner, { title: 'Allowed', content: '# allowed\n' });
    const other = await createArtifact(h, owner, { title: 'Other', content: '# other\n' });
    const scoped = await mintScoped(h, owner.userId, { artifactScope: [allowed.slug] });
    const client = await connectModern(url, scoped.token);
    const received = trackUpdates(client);

    const sub = await client.listen({
      resourceSubscriptions: [`curio://${allowed.slug}`, `curio://${other.slug}`],
    });
    expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [`curio://${allowed.slug}`] });
    expect(h.curio.deps.broker.count(allowed.id)).toBe(1);

    const otherUpdate = await webRequest(h, owner, `/api/v1/artifacts/${other.slug}`, {
      method: 'PUT',
      body: { content: '# other v2\n', parent_version: 1 },
    });
    expect(otherUpdate.status).toBe(200);
    await sleep(100);
    expect(received).toEqual([]);

    const allowedUpdate = await webRequest(h, owner, `/api/v1/artifacts/${allowed.slug}`, {
      method: 'PUT',
      body: { content: '# allowed v2\n', parent_version: 1 },
    });
    expect(allowedUpdate.status).toBe(200);
    await waitFor(() => received.length >= 1, 'scoped allowed notification');
    expect(received).toEqual([`curio://${allowed.slug}`]);
    await sub.close();
    await waitClean(h);

    const outOfScopeOnly = await client.listen({ resourceSubscriptions: [`curio://${other.slug}`] });
    expect(outOfScopeOnly.honoredFilter).toEqual({});
    await expect(outOfScopeOnly.closed).resolves.toBe('graceful');
    await waitClean(h);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Revocation, deletion, expiration, drain and cleanup                                             */
/* ---------------------------------------------------------------------------------------------- */

describe('modern subscriptions/listen ending and cleanup', () => {
  it('stops each revoked URI for good, keeps the rest, and ends gracefully on the last revocation', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-revoke-owner@example.com');
    const reader = await signIn(h, 'listen-revoke-reader@example.com');
    const first = await createArtifact(h, owner, { title: 'First', content: '# first\n' });
    const second = await createArtifact(h, owner, { title: 'Second', content: '# second\n' });
    await grant(h, first.id, reader.email, 'viewer');
    await grant(h, second.id, reader.email, 'viewer');
    const token = await mintScoped(h, reader.userId);
    const baseline = listenerBaseline(h);
    const client = await connectModern(url, token.token);
    const received = trackUpdates(client);

    const firstUri = `curio://${first.slug}`;
    const secondUri = `curio://${second.slug}`;
    const sub = await client.listen({ resourceSubscriptions: [firstUri, secondUri] });
    expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [firstUri, secondUri] });
    expect(h.curio.deps.broker.count()).toBe(2);

    const revokedFirst = await webRequest(h, owner, `/api/v1/artifacts/${first.slug}/revoke`, {
      method: 'POST',
      body: { emails: [reader.email] },
    });
    expect(revokedFirst.status, JSON.stringify(revokedFirst.body)).toBe(200);
    await waitFor(() => h.curio.deps.broker.count() === 1, 'first grant revocation');
    expect(gauges(h)[MCP_METRICS.subscriptionsActive]).toBe(1);
    expect(gauges(h)[MCP_METRICS.subscriptionsDesired]).toBe(1);

    // No notification may reach the revoked URI after revocation.
    const updateFirst = await webRequest(h, owner, `/api/v1/artifacts/${first.slug}`, {
      method: 'PUT',
      body: { content: '# first v2\n', parent_version: 1 },
    });
    expect(updateFirst.status).toBe(200);
    await sleep(100);
    expect(received).toEqual([]);

    const updateSecond = await webRequest(h, owner, `/api/v1/artifacts/${second.slug}`, {
      method: 'PUT',
      body: { content: '# second v2\n', parent_version: 1 },
    });
    expect(updateSecond.status).toBe(200);
    await waitFor(() => received.length >= 1, 'remaining URI notification');
    expect(received).toEqual([secondUri]);

    let closed = false;
    void sub.closed.then(() => {
      closed = true;
    });
    expect(closed).toBe(false);
    const revokedSecond = await webRequest(h, owner, `/api/v1/artifacts/${second.slug}/revoke`, {
      method: 'POST',
      body: { emails: [reader.email] },
    });
    expect(revokedSecond.status, JSON.stringify(revokedSecond.body)).toBe(200);
    await expect(sub.closed).resolves.toBe('graceful');
    expect(received).toEqual([secondUri]);
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);
  });

  it('ends gracefully on artifact deletion and cleans every resource', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-delete@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Delete doc', content: '# delete\n' });
    const token = await mintScoped(h, owner.userId);
    const baseline = listenerBaseline(h);
    const client = await connectModern(url, token.token);
    const sub = await client.listen({ resourceSubscriptions: [`curio://${artifact.slug}`] });
    expect(h.curio.deps.broker.count(artifact.id)).toBe(1);

    const deleted = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: h.config.baseUrl },
    });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    await expect(sub.closed).resolves.toBe('graceful');
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);
  });

  it('ends gracefully on token revocation and on user deactivation', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-token-owner@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Token doc', content: '# token\n' });
    const baseline = listenerBaseline(h);

    const revokedToken = await mintScoped(h, owner.userId, { name: 'revoke-listen' });
    const client = await connectModern(url, revokedToken.token);
    const sub = await client.listen({ resourceSubscriptions: [`curio://${artifact.slug}`] });
    expect(h.curio.deps.broker.count()).toBe(1);
    const revoked = await jsonRequest(h.app, `/api/v1/tokens/${revokedToken.id}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: h.config.baseUrl },
    });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    await expect(sub.closed).resolves.toBe('graceful');
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);

    // Deactivating the user (offboard) ends every listener of that user's token.
    const ops = await seedOperator(h, 'listen-ops@example.com');
    const leaver = await signIn(h, 'listen-leaver@example.com');
    await grant(h, artifact.id, leaver.email, 'viewer');
    const leaverToken = await mintScoped(h, leaver.userId, { name: 'leaver-listen' });
    const leaverClient = await connectModern(url, leaverToken.token);
    const leaverSub = await leaverClient.listen({ resourceSubscriptions: [`curio://${artifact.slug}`] });
    expect(h.curio.deps.broker.countForUser(leaver.userId)).toBe(1);
    const offboarded = await webRequest(h, ops, `/api/v1/admin/users/${leaver.userId}/offboard`, {
      method: 'POST',
      body: {},
    });
    expect(offboarded.status, JSON.stringify(offboarded.body)).toBe(200);
    await expect(leaverSub.closed).resolves.toBe('graceful');
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);
  });

  it('ends gracefully when the credential expires and allows re-listening with a fresh token', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-expiry@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Expiry doc', content: '# expiry\n' });
    const baseline = listenerBaseline(h);
    const shortLived = await mintScoped(h, owner.userId, {
      kind: 'oauth',
      oauthClientId: 'oauth-listen-client',
      expiresAt: Date.now() + 350,
    });
    const client = await connectModern(url, shortLived.token);
    const sub = await client.listen({ resourceSubscriptions: [`curio://${artifact.slug}`] });
    expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [`curio://${artifact.slug}`] });
    await expect(sub.closed).resolves.toBe('graceful');
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);

    const fresh = await mintScoped(h, owner.userId, {
      kind: 'oauth',
      oauthClientId: 'oauth-listen-client',
    });
    const freshClient = await connectModern(url, fresh.token);
    const freshSub = await freshClient.listen({ resourceSubscriptions: [`curio://${artifact.slug}`] });
    expect(freshSub.honoredFilter).toEqual({ resourceSubscriptions: [`curio://${artifact.slug}`] });
    await freshSub.close();
    await waitClean(h);
  });

  it('keeps a 90-day token listen stream open instead of ending on a clamped timer', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-long-lived@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Long doc', content: '# long\n' });
    const uri = `curio://${artifact.slug}`;
    const baseline = listenerBaseline(h);
    const longLived = await mintScoped(h, owner.userId, {
      name: 'long-listen',
      expiresAt: Date.now() + 90 * 24 * 60 * 60 * 1000,
    });
    const client = await connectModern(url, longLived.token);
    const received = trackUpdates(client);
    const sub = await client.listen({ resourceSubscriptions: [uri] });
    expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [uri] });

    let closed = false;
    void sub.closed.then(() => {
      closed = true;
    });
    await sleep(150);
    expect(closed).toBe(false);
    expect(h.curio.deps.broker.count(artifact.id)).toBe(1);

    const updated = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# long v2\n', parent_version: 1 },
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    await waitFor(() => received.length >= 1, '90-day token notification');
    expect(received).toEqual([uri]);

    await sub.close();
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);
  });

  it('re-checks a grant revoked between authorization and broker subscription and drops queued updates', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-gap-owner@example.com');
    const reader = await signIn(h, 'listen-gap-reader@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Gap doc', content: '# gap\n' });
    await grant(h, artifact.id, reader.email, 'viewer');
    const token = await mintScoped(h, reader.userId);
    const uri = `curio://${artifact.slug}`;
    const baseline = listenerBaseline(h);

    const originalFindToken = h.repo.findTokenById.bind(h.repo);
    const originalFindArtifact = h.repo.findArtifactBySlug.bind(h.repo);
    let revoked = false;
    let queuedUpdatePublished = false;
    vi.spyOn(h.repo, 'findTokenById').mockImplementation(async (id) => {
      if (!revoked) {
        revoked = true;
        const result = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}/revoke`, {
          method: 'POST',
          body: { emails: [reader.email] },
        });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
      }
      return originalFindToken(id);
    });
    vi.spyOn(h.repo, 'findArtifactBySlug').mockImplementation(async (slug, options) => {
      if (!queuedUpdatePublished && h.curio.deps.broker.count(artifact.id) > 0) {
        queuedUpdatePublished = true;
        const updated = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`, {
          method: 'PUT',
          body: { content: '# gap v2\n', parent_version: 1 },
        });
        expect(updated.status, JSON.stringify(updated.body)).toBe(200);
      }
      return originalFindArtifact(slug, options);
    });

    const raw = await rawListenFetch(url, token.token, 'listen:gap-revoke', {
      resourceSubscriptions: [uri],
    });
    expect(raw.response.status).toBe(200);
    const stream = rawSseStream(raw.response);
    await stream.readToEnd(3000);
    expect(ackNotifications(stream.frames)).toEqual({ resourceSubscriptions: [uri] });
    expect(completeResultFrames(stream.frames)).toBe(1);
    expect(updateFrameCount(stream.frames)).toBe(0);
    expect(h.curio.deps.broker.count()).toBe(0);
    expect(gauges(h)[MCP_METRICS.subscriptionsActive]).toBe(0);
    expect(gauges(h)[MCP_METRICS.subscriptionsInitializing]).toBe(0);
    expect(gauges(h)[MCP_METRICS.subscriptionsDesired]).toBe(0);
    expect(listenerBaseline(h)).toEqual(baseline);
  });

  it('ends a listen stream whose artifact was deleted between authorization and broker subscription', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-gap-delete@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Gap delete', content: '# delete\n' });
    const token = await mintScoped(h, owner.userId);
    const uri = `curio://${artifact.slug}`;
    const baseline = listenerBaseline(h);
    const originalFindToken = h.repo.findTokenById.bind(h.repo);
    let deleted = false;
    vi.spyOn(h.repo, 'findTokenById').mockImplementation(async (id) => {
      if (!deleted) {
        deleted = true;
        const result = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}`, {
          method: 'DELETE',
          headers: { cookie: `curio_session=${owner.cookie}`, origin: h.config.baseUrl },
        });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
      }
      return originalFindToken(id);
    });

    const raw = await rawListenFetch(url, token.token, 'listen:gap-delete', {
      resourceSubscriptions: [uri],
    });
    expect(raw.response.status).toBe(200);
    const stream = rawSseStream(raw.response);
    await stream.readToEnd(3000);
    expect(ackNotifications(stream.frames)).toEqual({ resourceSubscriptions: [uri] });
    expect(completeResultFrames(stream.frames)).toBe(1);
    expect(updateFrameCount(stream.frames)).toBe(0);
    expect(h.curio.deps.broker.count()).toBe(0);
    expect(listenerBaseline(h)).toEqual(baseline);
  });

  it('ends a listen stream when the account is deactivated between token read and broker subscription', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-gap-owner2@example.com');
    const reader = await signIn(h, 'listen-gap-deactivated@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Gap deactivate', content: '# deactivate\n' });
    await grant(h, artifact.id, reader.email, 'viewer');
    const token = await mintScoped(h, reader.userId);
    const uri = `curio://${artifact.slug}`;
    const baseline = listenerBaseline(h);
    const originalFindToken = h.repo.findTokenById.bind(h.repo);
    let deactivated = false;
    vi.spyOn(h.repo, 'findTokenById').mockImplementation(async (id) => {
      if (!deactivated) {
        deactivated = true;
        await h.repo.setUserDeactivatedAt(reader.userId, Date.now());
      }
      return originalFindToken(id);
    });

    const raw = await rawListenFetch(url, token.token, 'listen:gap-deactivate', {
      resourceSubscriptions: [uri],
    });
    expect(raw.response.status).toBe(200);
    const stream = rawSseStream(raw.response);
    await stream.readToEnd(3000);
    expect(ackNotifications(stream.frames)).toEqual({ resourceSubscriptions: [uri] });
    expect(completeResultFrames(stream.frames)).toBe(1);
    expect(updateFrameCount(stream.frames)).toBe(0);
    expect(h.curio.deps.broker.count()).toBe(0);
    expect(listenerBaseline(h)).toEqual(baseline);
  });

  it('ends gracefully on drain and releases readiness/broker listeners', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-drain@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Drain doc', content: '# drain\n' });
    const token = await mintScoped(h, owner.userId);
    const baseline = listenerBaseline(h);
    const client = await connectModern(url, token.token);
    const sub = await client.listen({ resourceSubscriptions: [`curio://${artifact.slug}`] });
    expect(h.curio.deps.broker.count()).toBe(1);
    expect(h.curio.deps.readiness.listenerCount).toBe(baseline.drain + 1);
    expect(h.curio.deps.broker.tokenRevocationListenerCount).toBe(baseline.token + 1);

    h.curio.deps.readiness.setDraining(true);
    await expect(sub.closed).resolves.toBe('graceful');
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);
  });

  it('cleans up on client disconnect and keeps broker, gauge and listener counts flat for 50 repeats', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-repeat@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Repeat doc', content: '# repeat\n' });
    const token = await mintScoped(h, owner.userId);
    const baseline = listenerBaseline(h);
    const client = await connectModern(url, token.token);

    // Ordinary requests register nothing on the broker or the readiness gate.
    await client.listTools();
    expect(h.curio.deps.broker.count()).toBe(0);
    expect(listenerBaseline(h)).toEqual(baseline);

    const uri = `curio://${artifact.slug}`;
    for (let index = 0; index < 50; index += 1) {
      const sub = await client.listen({ resourceSubscriptions: [uri] });
      expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [uri] });
      expect(h.curio.deps.broker.count(artifact.id)).toBe(1);
      expect(gauges(h)[MCP_METRICS.subscriptionsActive]).toBe(1);
      expect(gauges(h)[MCP_METRICS.subscriptionsDesired]).toBe(1);
      expect(h.curio.deps.readiness.listenerCount).toBe(baseline.drain + 1);
      expect(h.curio.deps.broker.tokenRevocationListenerCount).toBe(baseline.token + 1);

      await sub.close();
      await waitClean(h);
      expect(h.curio.deps.broker.count(artifact.id)).toBe(0);
      expect(gauges(h)[MCP_METRICS.subscriptionsActive]).toBe(0);
      expect(gauges(h)[MCP_METRICS.subscriptionsDesired]).toBe(0);
      expect(gauges(h)[MCP_METRICS.subscriptionsInitializing]).toBe(0);
      expect(listenerBaseline(h)).toEqual(baseline);
    }

    // Abrupt socket disconnect (no notifications/cancelled) also cleans up through request.signal.
    const raw = await openRawListen(url, token.token, 'listen:abort', { resourceSubscriptions: [uri] });
    expect(h.curio.deps.broker.count(artifact.id)).toBe(1);
    expect(h.curio.deps.readiness.listenerCount).toBe(baseline.drain + 1);
    expect(h.curio.deps.broker.tokenRevocationListenerCount).toBe(baseline.token + 1);
    raw.abort();
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Bounds and wire headers                                                                         */
/* ---------------------------------------------------------------------------------------------- */

describe('modern subscriptions/listen bounds and headers', () => {
  it('refuses more distinct URIs than the per-user cap before any admission or database work', async () => {
    const { h, url } = await startServer({
      limits: { sessions: { perPrincipal: 10, perReplica: 10 }, subscriptions: { perArtifact: 10, perUser: 2, perReplica: 10 } },
    });
    const owner = await signIn(h, 'listen-uri-cap@example.com');
    const artifacts = [
      await createArtifact(h, owner, { title: 'Cap one', content: '# one\n' }),
      await createArtifact(h, owner, { title: 'Cap two', content: '# two\n' }),
      await createArtifact(h, owner, { title: 'Cap three', content: '# three\n' }),
      await createArtifact(h, owner, { title: 'Cap four', content: '# four\n' }),
    ];
    const token = await mintScoped(h, owner.userId);
    const baseline = listenerBaseline(h);
    const beforeRejected = h.curio.deps.metrics.snapshot().counters[MCP_METRICS.subscriptionRejected] ?? 0;

    const refused = await rawListenFetch(url, token.token, 'listen:too-many', {
      resourceSubscriptions: artifacts.slice(0, 3).map((artifact) => `curio://${artifact.slug}`),
    });
    const body = (await refused.response.json()) as {
      jsonrpc?: string;
      id?: unknown;
      error?: { code?: number; message?: string; data?: Record<string, unknown> };
    };
    expect(refused.response.status).toBe(200);
    expect(body.jsonrpc).toBe('2.0');
    expect(body.id).toBe('listen:too-many');
    expect(body.error?.code).toBe(-32602);
    expect(body.error?.message).toContain('3 distinct resource URIs');
    expect(body.error?.message).toContain('limit is 2');
    expect(body.error?.data).toBeUndefined();
    expect(h.curio.deps.broker.count()).toBe(0);
    expect(gauges(h)[MCP_METRICS.subscriptionsActive]).toBe(0);
    expect(gauges(h)[MCP_METRICS.subscriptionsInitializing]).toBe(0);
    expect(gauges(h)[MCP_METRICS.subscriptionsDesired]).toBe(0);
    expect(h.curio.deps.metrics.snapshot().counters[MCP_METRICS.subscriptionRejected] ?? 0).toBe(beforeRejected);
    expect(listenerBaseline(h)).toEqual(baseline);

    // Duplicates collapse: two distinct URIs is still within the cap.
    const deduped = await openRawListen(url, token.token, 'listen:dedupe', {
      resourceSubscriptions: [
        `curio://${artifacts[0]!.slug}`,
        `curio://${artifacts[0]!.slug}`,
        `curio://${artifacts[1]!.slug}`,
        `curio://${artifacts[0]!.slug}`,
      ],
    });
    expect(ackNotifications(deduped.stream.frames)).toEqual({
      resourceSubscriptions: [`curio://${artifacts[0]!.slug}`, `curio://${artifacts[1]!.slug}`],
    });
    expect(h.curio.deps.broker.count()).toBe(2);
    deduped.abort();
    await waitClean(h);
  });

  it('admits concurrent opens atomically and refuses principal (429) and replica (503) capacity', async () => {
    const { h, url } = await startServer({
      limits: { sessions: { perPrincipal: 10, perReplica: 10 }, subscriptions: { perArtifact: 10, perUser: 2, perReplica: 2 } },
    });
    const alice = await signIn(h, 'listen-cap-alice@example.com');
    const bob = await signIn(h, 'listen-cap-bob@example.com');
    const carol = await signIn(h, 'listen-cap-carol@example.com');
    const aliceArtifacts = [
      await createArtifact(h, alice, { title: 'Alice A', content: '# a\n' }),
      await createArtifact(h, alice, { title: 'Alice B', content: '# b\n' }),
      await createArtifact(h, alice, { title: 'Alice C', content: '# c\n' }),
      await createArtifact(h, alice, { title: 'Alice D', content: '# d\n' }),
    ];
    const bobArtifact = await createArtifact(h, bob, { title: 'Bob A', content: '# bob\n' });
    const carolArtifact = await createArtifact(h, carol, { title: 'Carol A', content: '# carol\n' });
    const aliceToken = await mintScoped(h, alice.userId);
    const bobToken = await mintScoped(h, bob.userId);
    const carolToken = await mintScoped(h, carol.userId);
    const baseline = listenerBaseline(h);

    // All-or-nothing admission: one live slot + a two-URI listen cannot reserve partially.
    const first = await openRawListen(url, aliceToken.token, 'listen:alice-1', {
      resourceSubscriptions: [`curio://${aliceArtifacts[0]!.slug}`],
    });
    const partial = await rawListenFetch(url, aliceToken.token, 'listen:partial', {
      resourceSubscriptions: [
        `curio://${aliceArtifacts[1]!.slug}`,
        `curio://${aliceArtifacts[2]!.slug}`,
      ],
    });
    const partialBody = (await partial.response.json()) as { error?: { code?: number; data?: Record<string, unknown> } };
    expect(partial.response.status).toBe(429);
    expect(partial.response.headers.get('retry-after')).toBe('5');
    expect(partialBody.error?.code).toBe(MCP_RETRYABLE_SUBSCRIPTION_CODE);
    expect(partialBody.error?.data).toMatchObject({ retryable: true, scope: 'principal', limit: 2, retry_after: 5 });
    expect(h.curio.deps.broker.count()).toBe(1);
    expect(gauges(h)[MCP_METRICS.subscriptionsActive]).toBe(1);
    expect(gauges(h)[MCP_METRICS.subscriptionsDesired]).toBe(1);
    expect(gauges(h)[MCP_METRICS.subscriptionsInitializing]).toBe(0);

    // Concurrent opens: two principals each race for the single remaining replica slot; only one wins.
    const [bobOpen, carolOpen] = await Promise.all([
      rawListenFetch(url, bobToken.token, 'listen:bob-race', {
        resourceSubscriptions: [`curio://${bobArtifact.slug}`],
      }),
      rawListenFetch(url, carolToken.token, 'listen:carol-race', {
        resourceSubscriptions: [`curio://${carolArtifact.slug}`],
      }),
    ]);
    const opened = [bobOpen, carolOpen].filter((item) => item.response.status === 200);
    const refused = [bobOpen, carolOpen].filter((item) => item.response.status !== 200);
    expect(opened).toHaveLength(1);
    expect(refused).toHaveLength(1);
    const refusalBody = (await refused[0]!.response.json()) as {
      error?: { code?: number; data?: Record<string, unknown> };
    };
    expect(refused[0]!.response.status).toBe(503);
    expect(refused[0]!.response.headers.get('retry-after')).toBe('5');
    expect(refusalBody.error?.code).toBe(MCP_RETRYABLE_SUBSCRIPTION_CODE);
    expect(refusalBody.error?.data).toMatchObject({ retryable: true, scope: 'replica', limit: 2, retry_after: 5 });
    const openedStream = rawSseStream(opened[0]!.response);
    await openedStream.waitFor((frames) => ackNotifications(frames) !== null, 'race winner ack');
    expect(h.curio.deps.broker.count()).toBe(2);
    expect(gauges(h)[MCP_METRICS.subscriptionsActive]).toBe(2);

    // Releasing the first stream frees capacity for a retry on the replica.
    first.abort();
    await waitFor(() => h.curio.deps.broker.count() === 1, 'first slot release');
    const retriedToken = bobOpen.response.status === 503 ? bobToken : carolToken;
    const retriedUri = bobOpen.response.status === 503 ? `curio://${bobArtifact.slug}` : `curio://${carolArtifact.slug}`;
    const retried = await openRawListen(url, retriedToken.token, 'listen:retried', {
      resourceSubscriptions: [retriedUri],
    });
    expect(h.curio.deps.broker.count()).toBe(2);
    retried.abort();
    opened[0]!.abort();
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);
  });

  it('serves SSE headers and keepalives without compression buffering over HTTP', async () => {
    const { h, url } = await startServer({ env: { SSE_KEEPALIVE_MS: '5000' } });
    const owner = await signIn(h, 'listen-headers@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Headers doc', content: '# headers\n' });
    const token = await mintScoped(h, owner.userId);
    const raw = await rawListenFetch(
      url,
      token.token,
      'listen:headers',
      { resourceSubscriptions: [`curio://${artifact.slug}`] },
      { 'accept-encoding': 'gzip' },
    );
    expect(raw.response.status).toBe(200);
    expect(raw.response.headers.get('content-type')).toContain('text/event-stream');
    expect(raw.response.headers.get('cache-control')).toContain('no-cache');
    expect(raw.response.headers.get('cache-control')).toContain('no-store');
    expect(raw.response.headers.get('x-accel-buffering')).toBe('no');
    expect(raw.response.headers.get('content-encoding')).toBeNull();
    const stream = rawSseStream(raw.response);
    await stream.waitFor((frames) => ackNotifications(frames) !== null, 'ack frame');
    await stream.waitFor((frames) => frames.some((frame) => frame.comment), 'keepalive comment frame', 6500);
    raw.abort();
    await waitClean(h);
  });

  it('keeps legacy resources/subscribe working beside modern listen', async () => {
    const { h, url } = await startServer();
    const owner = await signIn(h, 'listen-legacy@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Mixed doc', content: '# mixed\n' });
    const token = await mintScoped(h, owner.userId);
    const sessionId = await openLegacySession(url, token.token);
    const subscribed = await legacyRpc(url, token.token, sessionId, 'resources/subscribe', {
      uri: `curio://${artifact.slug}`,
    });
    expect(subscribed.status, JSON.stringify(subscribed.body)).toBe(200);
    expect(subscribed.body.error).toBeUndefined();
    expect(h.curio.deps.broker.count(artifact.id)).toBe(1);

    const client = await connectModern(url, token.token);
    const received = trackUpdates(client);
    const sub = await client.listen({ resourceSubscriptions: [`curio://${artifact.slug}`] });
    expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [`curio://${artifact.slug}`] });
    expect(h.curio.deps.broker.count(artifact.id)).toBe(2);

    const updated = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# mixed v2\n', parent_version: 1 },
    });
    expect(updated.status).toBe(200);
    await waitFor(() => received.length >= 1, 'modern notification beside legacy');
    expect(received).toEqual([`curio://${artifact.slug}`]);

    const unsubscribed = await legacyRpc(url, token.token, sessionId, 'resources/unsubscribe', {
      uri: `curio://${artifact.slug}`,
    });
    expect(unsubscribed.status).toBe(200);
    expect(h.curio.deps.broker.count(artifact.id)).toBe(1);
    await sub.close();
    await closeLegacySession(url, token.token, sessionId);
    await waitClean(h);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Plugin/gateway identities on the modern path                                                   */
/* ---------------------------------------------------------------------------------------------- */

describe('modern subscriptions/listen with a plugin identity', () => {
  it('lets a gateway-authenticated user use tools, resources and listen on the modern path', async () => {
    const { h, url } = await startServer({ env: pluginEnv() });
    const owner = await pluginSession(h, 'gateway-listen-owner@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Gateway doc', content: '# gateway\n' });
    const uri = `curio://${artifact.slug}`;
    const headers = await gatewayAuthHeader({
      sub: 'gw-listen-owner',
      email: owner.email,
      scp: 'curio:read curio:write',
    });
    const baseline = listenerBaseline(h);
    const client = await connectModernHeaders(url, headers);

    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toContain('curio_get');
    const got = await client.callTool({ name: 'curio_get', arguments: { artifact: artifact.slug } });
    expect(got.isError, JSON.stringify(got)).toBeFalsy();
    expect(got.structuredContent).toMatchObject({ version: { content: '# gateway\n' } });

    const resources = await client.listResources();
    expect(resources.resources.map((resource) => resource.uri)).toContain(uri);
    const read = await client.readResource({ uri });
    expect(read.contents[0]).toMatchObject({ uri, text: '# gateway\n' });

    const received = trackUpdates(client);
    const sub = await client.listen({ resourceSubscriptions: [uri] });
    expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [uri] });
    expect(h.curio.deps.broker.count(artifact.id)).toBe(1);
    const updated = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# gateway v2\n', parent_version: 1 },
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    await waitFor(() => received.length >= 1, 'gateway listen notification');
    expect(received).toEqual([uri]);
    await sub.close();
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);
  });

  it('bounds a tokenless gateway listen stream to 15 minutes and ends it gracefully', async () => {
    const { h } = await startServer({ env: pluginEnv() });
    const owner = await pluginSession(h, 'gateway-bound-owner@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Gateway bound', content: '# bound\n' });
    const uri = `curio://${artifact.slug}`;
    const headers = await gatewayAuthHeader({ sub: 'gw-bound-owner', email: owner.email, scp: 'curio:read' });
    const baseline = listenerBaseline(h);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let text: string;
    try {
      const response = await h.app.fetch(
        new Request(`${h.config.baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            ...headers,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': MODERN_VERSION,
            'mcp-method': 'subscriptions/listen',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 'listen:bound',
            method: 'subscriptions/listen',
            params: { _meta: modernMeta(), notifications: { resourceSubscriptions: [uri] } },
          }),
        }),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type') ?? '').toContain('text/event-stream');
      expect(h.curio.deps.broker.count(artifact.id)).toBe(1);
      const bodyPromise = response.text();
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000 - 1000);
      expect(h.curio.deps.broker.count(artifact.id)).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      text = await bodyPromise;
    } finally {
      vi.useRealTimers();
    }
    expect(text).toContain('notifications/subscriptions/acknowledged');
    expect(text).toContain('"resultType":"complete"');
    expect(h.curio.deps.broker.count()).toBe(0);
    await waitClean(h);
    expect(listenerBaseline(h)).toEqual(baseline);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Cross-replica fan-out and revocation over Postgres LISTEN/NOTIFY                               */
/* ---------------------------------------------------------------------------------------------- */

describe.skipIf(!TEST_POSTGRES_URL)('modern subscriptions/listen across replicas (Postgres)', () => {
  it('delivers a mutation published on another replica and ends on a remote token revocation', async () => {
    const config = loadConfig(testEnv({ DATABASE_URL: TEST_POSTGRES_URL }));
    const db = await createTestDb('postgres');
    const curioA = await createApp({
      config,
      db,
      logger: createLogger('silent'),
      skipMigrations: true,
      skipStartupOrphanSweep: true,
    });
    const curioB = await createApp({
      config,
      db,
      logger: createLogger('silent'),
      skipMigrations: true,
      skipStartupOrphanSweep: true,
    });
    const serverA = createCurioServer(curioA);
    const serverB = createCurioServer(curioB);
    let client: Client | undefined;
    try {
      const urlA = await listen(serverA);
      await listen(serverB);
      const hA: Harness = {
        app: curioA.app,
        curio: curioA,
        db,
        repo: curioA.deps.repo,
        config,
        close: async () => undefined,
      };
      const hB: Harness = {
        app: curioB.app,
        curio: curioB,
        db,
        repo: curioB.deps.repo,
        config,
        close: async () => undefined,
      };
      const ownerA = await signIn(hA, 'listen-replica@example.com');
      const ownerB = await signIn(hB, 'listen-replica@example.com');
      const artifact = await createArtifact(hA, ownerA, { title: 'Replica doc', content: '# replica\n' });
      const token = await mintScoped(hA, ownerA.userId, { name: 'replica-token' });
      client = await connectModern(urlA, token.token);
      const received = trackUpdates(client);
      const sub = await client.listen({ resourceSubscriptions: [`curio://${artifact.slug}`] });
      expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [`curio://${artifact.slug}`] });
      expect(curioA.deps.broker.count(artifact.id)).toBe(1);
      expect(curioB.deps.broker.count(artifact.id)).toBe(0);

      // Publish through replica B: the Postgres bus carries the event to replica A's stream.
      const updated = await webRequest(hB, ownerB, `/api/v1/artifacts/${artifact.slug}`, {
        method: 'PUT',
        body: { content: '# replica v2\n', parent_version: 1 },
      });
      expect(updated.status, JSON.stringify(updated.body)).toBe(200);
      await waitFor(() => received.length >= 1, 'cross-replica notification', 8000);
      expect(received).toEqual([`curio://${artifact.slug}`]);

      // Revoke the token on replica B: replica A ends the listen stream via the bus.
      const revoked = await webRequest(hB, ownerB, `/api/v1/tokens/${token.id}`, { method: 'DELETE' });
      expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
      await expect(sub.closed).resolves.toBe('graceful');
      await waitClean(hA);
    } finally {
      await client?.close().catch(() => undefined);
      await serverA.closeAllConnections?.();
      await serverB.closeAllConnections?.();
      await new Promise<void>((resolve) => serverA.close(() => resolve()));
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
      await curioA.close();
      await curioB.close();
      await closeTestDb(db);
    }
  });
});


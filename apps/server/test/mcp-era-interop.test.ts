/**
 * Protocol-era interop: the official v1 SDK client (2025-era `initialize` + session) and
 * the official v2 client (auto-negotiating 2026-07-28) work on the same artifact at the
 * same time against one running server over real HTTP.
 */

import { rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as LegacyTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike as LegacyFetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ElicitRequestSchema,
  ResourceUpdatedNotificationSchema,
  type ClientCapabilities,
} from '@modelcontextprotocol/sdk/types.js';
import { SCOPE } from '@curio/shared';
import { loadConfig } from '../src/config.js';
import { createApp, type CurioApp } from '../src/index.js';
import { createCurioServer } from '../src/server.js';
import { createLogger } from '../src/logger.js';
import {
  closeTestDb,
  createTestDb,
  testEnv,
  TEST_POSTGRES_URL,
  type Harness,
} from './helpers.js';
import { createArtifact, signIn } from './support.js';
import { hashToken } from '../src/services/crypto.js';
import type { ApiToken } from '../src/db/types.js';
import { MCP_METRICS } from '../src/routes/mcp.js';

let harness: Harness | undefined;
let baseUrl = '';
let server: Server | undefined;
const closers: (() => Promise<void>)[] = [];

beforeAll(async () => {
  const env: Record<string, string | undefined> = { POLICY_AGENT_SHARE_CONFIRMATION: 'all' };
  if (TEST_POSTGRES_URL) env.DATABASE_URL = TEST_POSTGRES_URL;
  const config = loadConfig(testEnv(env));
  const db = await createTestDb();
  const curio: CurioApp = await createApp({ config, db, logger: createLogger('silent') });
  server = createCurioServer(curio);
  baseUrl = await listen(server);
  harness = {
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
});

afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

afterAll(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  if (harness) await harness.close();
});

function listen(httpServer: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => {
      const address = httpServer.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected a TCP address'));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await sleep(15);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function structured(result: unknown): Record<string, unknown> {
  if (!isRecord(result)) return {};
  const value = result.structuredContent;
  return isRecord(value) ? value : {};
}

function toolText(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result.content)) return '';
  const parts: string[] = [];
  for (const block of result.content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function toolFailed(result: unknown): boolean {
  return isRecord(result) && result.isError === true;
}

interface HttpReply {
  status: number;
  body: Record<string, unknown>;
}

async function httpJson(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<HttpReply> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await res.text();
  const parsed: unknown = text.length > 0 ? JSON.parse(text) : {};
  return { status: res.status, body: isRecord(parsed) ? parsed : {} };
}

function sessionHeaders(owner: { cookie: string }): Record<string, string> {
  return {
    cookie: `curio_session=${owner.cookie}`,
    origin: harness!.config.baseUrl,
  };
}

interface MintedToken {
  token: string;
  id: string;
  name: string;
}

async function mintScoped(
  h: Harness,
  userId: string,
  options: { scopes?: readonly string[]; name?: string } = {},
): Promise<MintedToken> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  const id = crypto.randomUUID();
  const name = options.name ?? 'mcp-era-interop-token';
  const record: ApiToken = {
    id,
    userId,
    kind: 'static',
    name,
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes: [...(options.scopes ?? [SCOPE.READ])],
    artifactScopeJson: null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await h.repo.insertToken(record);
  return { token, id, name };
}

interface SseObservation {
  fetch: LegacyFetchLike;
  waitForSse: (timeoutMs?: number) => Promise<void>;
}

/** Wrap the real fetch so a test can wait until the legacy client's GET stream is open. */
function observeLegacySseOpen(): SseObservation {
  let opened = false;
  const waiters: (() => void)[] = [];
  const resolveAll = (): void => {
    opened = true;
    for (const resolve of waiters.splice(0)) resolve();
  };
  const observedFetch: LegacyFetchLike = async (input, init) => {
    const target = typeof input === 'string' ? input : input.toString();
    // The legacy client may only talk to this test's running Curio server.
    if (target !== `${baseUrl}/mcp`) throw new Error(`Unexpected legacy client URL: ${target}`);
    const response = await fetch(`${baseUrl}/mcp`, init);
    const method = (init?.method ?? 'GET').toUpperCase();
    const contentType = response.headers.get('content-type') ?? '';
    if (method === 'GET' && response.ok && contentType.includes('text/event-stream')) resolveAll();
    return response;
  };
  return {
    fetch: observedFetch,
    waitForSse: (timeoutMs = 5000) =>
      opened
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Legacy SSE stream did not open.')), timeoutMs);
            waiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          }),
  };
}

async function connectLegacy(
  token: string,
  options: { name?: string; capabilities?: ClientCapabilities } = {},
): Promise<{ client: LegacyClient; waitForSse: () => Promise<void> }> {
  const sse = observeLegacySseOpen();
  const transport = new LegacyTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: sse.fetch,
  });
  const client = new LegacyClient(
    { name: options.name ?? 'legacy-v1-client', version: '1.0.0' },
    { ...(options.capabilities ? { capabilities: options.capabilities } : {}) },
  );
  await client.connect(transport);
  closers.push(async () => {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  });
  return { client, waitForSse: sse.waitForSse };
}

async function connectModern(
  token: string,
  options: { name?: string; capabilities?: Record<string, unknown> } = {},
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client(
    { name: options.name ?? 'modern-v2-client', version: '1.0.0' },
    {
      ...(options.capabilities ? { capabilities: options.capabilities } : {}),
      versionNegotiation: { mode: 'auto' },
      logger: { debug: () => undefined, warn: () => undefined },
    },
  );
  await client.connect(transport);
  expect(client.getProtocolEra()).toBe('modern');
  expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
  closers.push(async () => {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  });
  return client;
}

describe('MCP 2025-era and 2026-07-28 clients on one running server', () => {
  it('legacy creates, modern patches, and both see the same tools and tool errors', async () => {
    const h = harness!;
    const owner = await signIn(h, 'interop-edit@example.com');
    const token = await mintScoped(h, owner.userId, {
      scopes: [SCOPE.READ, SCOPE.WRITE],
      name: 'interop-edit-token',
    });
    const legacy = await connectLegacy(token.token, { name: 'interop-legacy-editor' });
    const modern = await connectModern(token.token, { name: 'interop-modern-editor' });
    await legacy.waitForSse();

    // tools/list is identical for the same credential in both eras.
    const legacyTools = [...(await legacy.client.listTools()).tools].sort((a, b) => a.name.localeCompare(b.name));
    const modernTools = [...(await modern.listTools()).tools].sort((a, b) => a.name.localeCompare(b.name));
    expect(modernTools.length).toBeGreaterThan(0);
    expect(modernTools).toEqual(legacyTools);
    expect(modernTools.map((tool) => tool.name)).toContain('curio_create');

    // Legacy creates the artifact; modern patches the same artifact.
    const created = await legacy.client.callTool({
      name: 'curio_create',
      arguments: { title: 'Interop doc', type: 'text/markdown', content: '# v1\n' },
    });
    expect(toolFailed(created)).toBe(false);
    const createdBody = structured(created);
    const slug = String(createdBody.slug);
    expect(createdBody.version).toBe(1);

    const patched = await modern.callTool({
      name: 'curio_patch',
      arguments: {
        artifact: slug,
        parent_version: 1,
        patches: [{ search: '# v1', replace: '# v2' }],
      },
    });
    expect(toolFailed(patched)).toBe(false);
    expect(structured(patched).version).toBe(2);

    const legacyRead = structured(await legacy.client.callTool({ name: 'curio_get', arguments: { artifact: slug } }));
    const modernRead = structured(await modern.callTool({ name: 'curio_get', arguments: { artifact: slug } }));
    expect(legacyRead.version).toMatchObject({ content: '# v2\n' });
    expect(modernRead.version).toMatchObject({ content: '# v2\n' });

    // A stale parent_version produces the identical conflict payload and error text in both.
    const staleArgs = { artifact: slug, parent_version: 1, patches: [{ search: '# v2', replace: '# v3' }] };
    const legacyConflict = await legacy.client.callTool({ name: 'curio_patch', arguments: staleArgs });
    const modernConflict = await modern.callTool({ name: 'curio_patch', arguments: staleArgs });
    expect(toolFailed(legacyConflict)).toBe(true);
    expect(toolFailed(modernConflict)).toBe(true);
    expect(structured(modernConflict)).toEqual(structured(legacyConflict));
    expect(structured(modernConflict)).toMatchObject({
      error: 'version_conflict',
      current_version: 2,
      parent_version: 1,
    });
    expect(toolText(modernConflict)).toBe(toolText(legacyConflict));
    expect(toolText(modernConflict)).toContain('# v2');

    // A second tool error (uniform non-enumerating denial) has the same text in both eras.
    const missingArgs = { artifact: 'interop-no-such-artifact' };
    const legacyMissing = await legacy.client.callTool({ name: 'curio_get', arguments: missingArgs });
    const modernMissing = await modern.callTool({ name: 'curio_get', arguments: missingArgs });
    expect(toolFailed(legacyMissing)).toBe(true);
    expect(toolFailed(modernMissing)).toBe(true);
    expect(structured(modernMissing)).toEqual(structured(legacyMissing));
    expect(structured(modernMissing)).toMatchObject({ error: 'access_denied' });
    expect(toolText(modernMissing)).toBe(toolText(legacyMissing));
  });

  it('legacy subscriber and modern listener both hear each publish, and token revocation ends both', async () => {
    const h = harness!;
    const owner = await signIn(h, 'interop-listen@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Interop listen', content: '# listen v1\n' });
    const token = await mintScoped(h, owner.userId, { name: 'interop-listen-token' });
    const uri = `curio://${artifact.slug}`;
    const sessionsBefore = h.curio.deps.metrics.snapshot().gauges[MCP_METRICS.sessionsActive] ?? 0;

    const legacy = await connectLegacy(token.token, { name: 'interop-legacy-listener' });
    expect(h.curio.deps.metrics.snapshot().gauges[MCP_METRICS.sessionsActive]).toBe(sessionsBefore + 1);
    await legacy.waitForSse();
    const legacyUpdates: string[] = [];
    legacy.client.setNotificationHandler(ResourceUpdatedNotificationSchema, (notification) => {
      legacyUpdates.push(notification.params.uri);
    });
    await legacy.client.subscribeResource({ uri });

    const modern = await connectModern(token.token, { name: 'interop-modern-listener' });
    const modernUpdates: string[] = [];
    modern.setNotificationHandler('notifications/resources/updated', (notification) => {
      modernUpdates.push(notification.params.uri);
    });
    const sub = await modern.listen({ resourceSubscriptions: [uri] });
    expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [uri] });
    await waitFor(() => h.curio.deps.broker.count(artifact.id) === 2, 'legacy and modern subscriptions');

    // Each publish reaches the legacy subscription and the modern listen stream together.
    for (const [version, content] of [
      [2, '# listen v2\n'],
      [3, '# listen v3\n'],
    ] as const) {
      const published = await httpJson(`/api/v1/artifacts/${artifact.slug}`, {
        method: 'PUT',
        headers: sessionHeaders(owner),
        body: { content, parent_version: version - 1 },
      });
      expect(published.status, JSON.stringify(published.body)).toBe(200);
      const expected = version - 1;
      await waitFor(
        () => legacyUpdates.length >= expected && modernUpdates.length >= expected,
        `publish v${version} reaching both eras`,
      );
    }
    expect(legacyUpdates).toEqual([uri, uri]);
    expect(modernUpdates).toEqual([uri, uri]);

    // Revoking the shared token ends the modern listen stream and the legacy session/subscription.
    const revoked = await httpJson(`/api/v1/tokens/${token.id}`, {
      method: 'DELETE',
      headers: sessionHeaders(owner),
    });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    await expect(sub.closed).resolves.toBe('graceful');
    await waitFor(() => h.curio.deps.broker.count() === 0, 'legacy subscription cleanup on revocation');
    expect(h.curio.deps.metrics.snapshot().gauges[MCP_METRICS.sessionsActive]).toBe(sessionsBefore);

    // Neither era can authenticate after the revocation.
    await expect(legacy.client.callTool({ name: 'curio_whoami', arguments: {} })).rejects.toThrow(/Authentication required/);
    await expect(modern.callTool({ name: 'curio_whoami', arguments: {} })).rejects.toThrow();
    const modernReply = await httpJson('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token.token}`,
        accept: 'application/json, text/event-stream',
      },
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'raw-interop', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      },
    });
    expect(modernReply.status).toBe(401);
  });

  it('approvals work inline from the legacy v1 client and from the modern v2 client', async () => {
    const h = harness!;
    const owner = await signIn(h, 'interop-approve@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Interop approvals', content: '# approvals\n' });
    const token = await mintScoped(h, owner.userId, {
      scopes: [SCOPE.READ, SCOPE.WRITE, SCOPE.SHARE],
      name: 'interop-approve-token',
    });

    const legacy = await connectLegacy(token.token, {
      name: 'interop-legacy-approver',
      capabilities: { elicitation: {} },
    });
    await legacy.waitForSse();
    const legacyPrompts: string[] = [];
    legacy.client.setRequestHandler(ElicitRequestSchema, async (request) => {
      const params = request.params;
      if (!('requestedSchema' in params)) throw new Error('expected a form elicitation');
      legacyPrompts.push(params.message);
      return { action: 'accept', content: { decision: 'allow' } };
    });

    const modern = await connectModern(token.token, {
      name: 'interop-modern-approver',
      capabilities: { elicitation: {} },
    });
    const modernPrompts: string[] = [];
    modern.setRequestHandler('elicitation/create', async (request) => {
      const params = request.params;
      if (!('requestedSchema' in params)) throw new Error('expected a form elicitation');
      modernPrompts.push(params.message);
      return { action: 'accept', content: { decision: 'allow' } };
    });

    const legacyShare = await legacy.client.callTool({
      name: 'curio_share',
      arguments: { artifact: artifact.slug, emails: ['legacy-approved@example.com'], role: 'viewer' },
    });
    expect(toolFailed(legacyShare)).toBe(false);
    expect(structured(legacyShare).results).toEqual([
      expect.objectContaining({ email: 'legacy-approved@example.com', status: 'invited' }),
    ]);

    const modernShare = await modern.callTool({
      name: 'curio_share',
      arguments: { artifact: artifact.slug, emails: ['modern-approved@example.com'], role: 'viewer' },
    });
    expect(toolFailed(modernShare)).toBe(false);
    expect(structured(modernShare).results).toEqual([
      expect.objectContaining({ email: 'modern-approved@example.com', status: 'invited' }),
    ]);

    expect(legacyPrompts).toHaveLength(1);
    expect(legacyPrompts[0]).toContain('legacy-approved@example.com');
    expect(modernPrompts).toHaveLength(1);
    expect(modernPrompts[0]).toContain('modern-approved@example.com');

    expect(await h.repo.findGrant(artifact.id, 'legacy-approved@example.com')).toMatchObject({ status: 'pending' });
    expect(await h.repo.findGrant(artifact.id, 'modern-approved@example.com')).toMatchObject({ status: 'pending' });

    const audits = await h.repo.listAudit({ artifactId: artifact.id });
    const approvals = audits.filter((row) => row.action === 'confirmation.elicited_approved');
    expect(approvals).toHaveLength(2);
    expect(approvals.map((row) => (row.details as { client?: string }).client).sort()).toEqual([
      'interop-legacy-approver',
      'interop-modern-approver',
    ]);
    for (const approval of approvals) {
      expect(approval.details).toMatchObject({ channel: 'mcp_elicitation', response_ms: expect.any(Number) });
    }
  });
});

/**
 * MCP 2026-07-28 (modern) serving beside the 2025-era protocol on `/mcp`.
 *
 * Everything here drives the real app through wire traffic: the official v2 Client over
 * Hono's `app.fetch` (auto and pinned version negotiation), the legacy v1 Client, and raw
 * HTTP for the validation ladder, transport headers and refusal frames.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  Client,
  StreamableHTTPClientTransport,
  type FetchLike,
} from '@modelcontextprotocol/client';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as LegacyTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ALL_SCOPES, DEFAULT_TOKEN_SCOPES, SCOPE } from '@curio/shared';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, signIn, type Session } from './support.js';
import { hashToken } from '../src/services/crypto.js';
import type { ApiToken } from '../src/db/types.js';
import { MCP_APP_MIME_TYPE, MCP_APP_RESOURCE_URI } from '../src/services/mcpApp.js';
import { MAX_BOUNDED_RESPONSE_BYTES } from '../src/services/boundedReads.js';
import { CURIO_VERSION } from '../src/version.js';
import { MCP_INSTRUCTIONS, MCP_METRICS } from '../src/routes/mcp.js';

const MODERN_VERSION = '2026-07-28';
const MCP_URL = 'http://localhost:3000/mcp';

let harness: Harness | undefined;
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
  if (harness) await harness.close();
  harness = undefined;
});

interface MintedToken {
  token: string;
  id: string;
  name: string;
}

async function mintScoped(
  h: Harness,
  userId: string,
  options: {
    scopes?: readonly string[];
    artifactScope?: string[];
    name?: string;
  } = {},
): Promise<MintedToken> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  const id = crypto.randomUUID();
  const name = options.name ?? 'mcp-modern-token';
  const record: ApiToken = {
    id,
    userId,
    kind: 'static',
    name,
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes: [...(options.scopes ?? DEFAULT_TOKEN_SCOPES)],
    artifactScopeJson: options.artifactScope ? JSON.stringify(options.artifactScope) : null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await h.repo.insertToken(record);
  return { token, id, name };
}

function appFetch(h: Harness): FetchLike {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    return h.app.fetch(new Request(url, init));
  };
}

interface ConnectedModern {
  client: Client;
  transport: StreamableHTTPClientTransport;
}

async function connectModern(
  h: Harness,
  token: string,
  options: {
    name?: string;
    capabilities?: Record<string, unknown>;
    versionNegotiation?: { mode?: 'auto' | 'legacy' | { pin: string } };
    headers?: Record<string, string>;
  } = {},
): Promise<ConnectedModern> {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: {
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.headers ?? {}),
      },
    },
    fetch: appFetch(h),
  });
  const client = new Client(
    { name: options.name ?? 'modern-client', version: '1.0.0' },
    {
      ...(options.capabilities ? { capabilities: options.capabilities } : {}),
      versionNegotiation: options.versionNegotiation ?? { mode: 'auto' },
      logger: { debug: () => undefined, warn: () => undefined },
    },
  );
  await client.connect(transport);
  closers.push(async () => {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  });
  return { client, transport };
}

interface ConnectedLegacy {
  client: LegacyClient;
  transport: LegacyTransport;
}

async function connectLegacy(
  h: Harness,
  token: string,
  headers: Record<string, string> = {},
): Promise<ConnectedLegacy> {
  const transport = new LegacyTransport(new URL(MCP_URL), {
    requestInit: { headers: { authorization: `Bearer ${token}`, ...headers } },
    fetch: appFetch(h),
  });
  const client = new LegacyClient({ name: 'legacy-v1-client', version: '1.0.0' });
  await client.connect(transport);
  closers.push(async () => {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  });
  return { client, transport };
}

interface RpcError {
  code?: number;
  message?: string;
  data?: Record<string, unknown>;
}

interface RpcReplyBody {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: RpcError;
}

interface RawReply {
  status: number;
  headers: Headers;
  text: string;
  body: RpcReplyBody;
}

async function rawPost(
  h: Harness,
  token: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<RawReply> {
  const res = await h.app.fetch(
    new Request(`${h.config.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
  const text = await res.text();
  let parsed: RpcReplyBody = {};
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as RpcReplyBody;
    } catch {
      parsed = {};
    }
  }
  return { status: res.status, headers: res.headers, text, body: parsed };
}

interface ModernEnvelopeOptions {
  clientName?: string;
  clientCapabilities?: Record<string, unknown>;
  includeClientInfo?: boolean;
}

function modernMeta(options: ModernEnvelopeOptions = {}): Record<string, unknown> {
  return {
    [PROTOCOL_VERSION_META_KEY]: MODERN_VERSION,
    ...(options.includeClientInfo === false
      ? {}
      : { [CLIENT_INFO_META_KEY]: { name: options.clientName ?? 'raw-modern', version: '1.0.0' } }),
    [CLIENT_CAPABILITIES_META_KEY]: options.clientCapabilities ?? {},
  };
}

interface ModernRawOptions extends ModernEnvelopeOptions {
  id?: string | number;
  params?: Record<string, unknown>;
  envelope?: Record<string, unknown>;
  headers?: Record<string, string>;
  methodHeader?: string;
  protocolVersionHeader?: string;
}

async function rawModern(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  options: ModernRawOptions = {},
): Promise<RawReply> {
  const envelope = modernMeta(options);
  const bodyParams: Record<string, unknown> = {
    ...params,
    _meta: { ...envelope, ...(options.envelope ?? {}) },
  };
  const headers: Record<string, string> = {
    'mcp-protocol-version': options.protocolVersionHeader ?? MODERN_VERSION,
    'mcp-method': options.methodHeader ?? method,
  };
  if (method === 'tools/call' && typeof bodyParams.name === 'string') headers['mcp-name'] = bodyParams.name;
  if (method === 'resources/read' && typeof bodyParams.uri === 'string') headers['mcp-name'] = bodyParams.uri;
  return rawPost(
    h,
    token,
    { jsonrpc: '2.0', id: options.id ?? 1, method, params: bodyParams },
    { ...headers, ...(options.headers ?? {}) },
  );
}

async function rawLegacy(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<RawReply> {
  const headers: Record<string, string> = {};
  if (sessionId) headers['mcp-session-id'] = sessionId;
  return rawPost(h, token, { jsonrpc: '2.0', id: 1, method, params }, headers);
}

async function openLegacySession(h: Harness, token: string, clientName = 'legacy-session'): Promise<string> {
  const init = await rawLegacy(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: clientName, version: '1.0.0' },
  });
  expect(init.status, JSON.stringify(init.body)).toBe(200);
  const sessionId = init.headers.get('mcp-session-id') ?? '';
  expect(sessionId).toBeTruthy();
  await rawPost(h, token, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': sessionId });
  return sessionId;
}

function structured(result: object): Record<string, unknown> {
  const value = (result as { structuredContent?: unknown }).structuredContent;
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

async function signInAndToken(
  h: Harness,
  email: string,
  options: Parameters<typeof mintScoped>[2] = {},
): Promise<{ session: Session; token: MintedToken }> {
  const session = await signIn(h, email);
  const token = await mintScoped(h, session.userId, options);
  return { session, token };
}

/* ---------------------------------------------------------------------------------------------- */
/* Era negotiation, capabilities and tools parity                                                  */
/* ---------------------------------------------------------------------------------------------- */

describe('modern era negotiation and discovery', () => {
  it('negotiates the modern era with auto and pinned clients and advertises tools/resources', async () => {
    harness = await createHarness();
    const { token } = await signInAndToken(harness, 'modern-discover@example.com');

    const auto = await connectModern(harness, token.token);
    expect(auto.client.getProtocolEra()).toBe('modern');
    expect(auto.client.getNegotiatedProtocolVersion()).toBe(MODERN_VERSION);
    const discover = auto.client.getDiscoverResult();
    expect(discover?.supportedVersions).toEqual([MODERN_VERSION]);
    expect(discover?.capabilities).toEqual({ tools: {}, resources: { subscribe: true } });
    expect(discover?.capabilities?.tools).not.toHaveProperty('listChanged');
    expect(discover?.capabilities?.resources).toHaveProperty('subscribe', true);
    expect(discover?.capabilities?.resources).not.toHaveProperty('listChanged');
    expect(discover?.instructions).toBe(MCP_INSTRUCTIONS);
    expect(auto.client.getServerVersion()).toEqual({ name: 'curio', version: CURIO_VERSION });

    const pinned = await connectModern(harness, token.token, {
      name: 'pinned-client',
      versionNegotiation: { mode: { pin: MODERN_VERSION } },
    });
    expect(pinned.client.getProtocolEra()).toBe('modern');
    expect(pinned.client.getNegotiatedProtocolVersion()).toBe(MODERN_VERSION);
  });

  it('advertises the same tools as legacy for default, read-only and all scopes', async () => {
    harness = await createHarness();
    const session = await signIn(harness, 'modern-tools@example.com');
    const scopeSets: { label: string; scopes: readonly string[] }[] = [
      { label: 'default', scopes: DEFAULT_TOKEN_SCOPES },
      { label: 'read-only', scopes: [SCOPE.READ] },
      { label: 'all', scopes: ALL_SCOPES },
    ];
    for (const set of scopeSets) {
      const token = await mintScoped(harness, session.userId, { scopes: set.scopes, name: `token-${set.label}` });
      const modern = await connectModern(harness, token.token);
      const legacy = await connectLegacy(harness, token.token);
      const modernTools = [...(await modern.client.listTools()).tools].sort((a, b) => a.name.localeCompare(b.name));
      const legacyTools = [...(await legacy.client.listTools()).tools].sort((a, b) => a.name.localeCompare(b.name));
      expect(modernTools, set.label).toEqual(legacyTools);
      expect(modernTools.length, set.label).toBeGreaterThan(0);
      if (set.label === 'read-only') {
        expect(modernTools.map((tool) => tool.name)).not.toContain('curio_create');
      }
      if (set.label === 'all') {
        expect(modernTools.map((tool) => tool.name)).toContain('curio_comment_add');
      }
    }
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Tools: create, get, patch, propose, parity, scope and artifact scope                            */
/* ---------------------------------------------------------------------------------------------- */

describe('modern tools/call', () => {
  it('creates, reads, patches and proposes over the modern wire', async () => {
    harness = await createHarness();
    const { token } = await signInAndToken(harness, 'modern-crud@example.com');

    const { client } = await connectModern(harness, token.token, { name: 'crud-modern' });
    const created = structured(await client.callTool({
      name: 'curio_create',
      arguments: { title: 'Modern doc', type: 'text/markdown', content: '# v1\n' },
    }));
    const slug = created.slug as string;
    expect(created.version).toBe(1);
    expect(created.url).toBe(`http://localhost:3000/a/${slug}`);

    const got = structured(await client.callTool({ name: 'curio_get', arguments: { artifact: slug } }));
    expect((got.version as { content: string }).content).toBe('# v1\n');

    const patched = structured(await client.callTool({
      name: 'curio_patch',
      arguments: {
        artifact: slug,
        parent_version: 1,
        patches: [{ search: '# v1', replace: '# v2' }],
      },
    }));
    expect(patched.version).toBe(2);

    const proposed = structured(await client.callTool({
      name: 'curio_propose',
      arguments: { artifact: slug, title: 'Modern proposal', content: '# v3\n' },
    }));
    expect(proposed.proposal_id).toBeTruthy();
    expect(proposed.proposal_url).toContain(slug);
  });

  it('matches the legacy stale parent_version error exactly', async () => {
    harness = await createHarness();
    const { session, token } = await signInAndToken(harness, 'modern-conflict@example.com');
    await createArtifact(harness, session, { title: 'Conflict doc', content: '# start\n' });
    const list = await jsonRequest(harness.app, '/api/v1/artifacts?scope=mine', {
      headers: { authorization: `Bearer ${token.token}` },
    });
    const slug = (list.body as { artifacts: { slug: string }[] }).artifacts[0]?.slug ?? '';
    expect(slug).toBeTruthy();
    // Publish v2 through the modern path so both eras read the same current version.
    const modern = await connectModern(harness, token.token);
    await modern.client.callTool({
      name: 'curio_update',
      arguments: { artifact: slug, parent_version: 1, content: '# v2\n' },
    });
    const staleArgs = {
      artifact: slug,
      parent_version: 1,
      patches: [{ search: '# v2', replace: '# v3' }],
    };

    const modernResult = structured(await modern.client.callTool({ name: 'curio_patch', arguments: staleArgs }));
    const legacySession = await openLegacySession(harness, token.token);
    const legacyReply = await rawLegacy(
      harness,
      token.token,
      'tools/call',
      { name: 'curio_patch', arguments: staleArgs },
      legacySession,
    );
    const legacyResult = legacyReply.body.result?.structuredContent as Record<string, unknown>;
    expect(modernResult).toEqual(legacyResult);
    expect(modernResult).toMatchObject({
      error: 'version_conflict',
      current_version: 2,
      parent_version: 1,
    });
    expect(String(modernResult.diff)).toContain('# v2');
  });

  it('hides scoped tools and refuses a call missing its scope', async () => {
    harness = await createHarness();
    const { token } = await signInAndToken(harness, 'modern-scope@example.com', {
      scopes: [SCOPE.READ],
      name: 'read-only-token',
    });
    const { client } = await connectModern(harness, token.token);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toContain('curio_get');
    expect(tools).not.toContain('curio_create');

    const result = await client.callTool({
      name: 'curio_create',
      arguments: { title: 'Nope', type: 'text/markdown', content: '# nope\n' },
    });
    expect(result.isError).toBe(true);
    expect(structured(result)).toMatchObject({
      error: 'missing_scope',
      required_scope: SCOPE.WRITE,
      tool: 'curio_create',
    });
  });

  it('applies artifactScope to modern tool calls and resource listing', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'modern-artifact-scope@example.com');
    const first = await createArtifact(harness, owner, { title: 'Allowed doc', content: '# allowed\n' });
    const second = await createArtifact(harness, owner, { title: 'Other doc', content: '# other\n' });
    const scoped = await mintScoped(harness, owner.userId, {
      scopes: [SCOPE.READ, SCOPE.WRITE],
      artifactScope: [first.slug],
      name: 'scoped-token',
    });

    const { client } = await connectModern(harness, scoped.token);
    const allowed = await client.callTool({ name: 'curio_get', arguments: { artifact: first.slug } });
    expect(allowed.isError).not.toBe(true);

    const denied = await client.callTool({ name: 'curio_get', arguments: { artifact: second.slug } });
    expect(denied.isError).toBe(true);
    expect(structured(denied)).toMatchObject({ error: 'artifact_scope_violation' });

    const mintDenied = await client.callTool({
      name: 'curio_create',
      arguments: { title: 'Blocked', type: 'text/markdown', content: '# blocked\n' },
    });
    expect(structured(mintDenied)).toMatchObject({ error: 'artifact_scope_violation' });

    const resources = await client.listResources();
    expect(resources.resources.map((resource) => resource.uri)).toEqual([`curio://${first.slug}`]);
  });

  it('rejects curio_list scope session on modern with an actionable invalid_request', async () => {
    harness = await createHarness();
    const { session, token } = await signInAndToken(harness, 'modern-session-scope@example.com', {
      scopes: [SCOPE.READ],
    });
    await createArtifact(harness, session, { title: 'Listed doc', content: '# listed\n' });

    const modern = await connectModern(harness, token.token);
    const modernResult = await modern.client.callTool({
      name: 'curio_list',
      arguments: { scope: 'session' },
    });
    expect(modernResult.isError).toBe(true);
    expect(structured(modernResult)).toMatchObject({ error: 'invalid_request', suggested_scope: 'mine' });
    expect(String(structured(modernResult).message)).toContain('scope "mine"');
    expect(String(structured(modernResult).message)).toContain('most recent');

    const legacySession = await openLegacySession(harness, token.token);
    const legacyReply = await rawLegacy(
      harness,
      token.token,
      'tools/call',
      { name: 'curio_list', arguments: { scope: 'session' } },
      legacySession,
    );
    const legacyResult = legacyReply.body.result as { isError?: boolean };
    expect(legacyResult.isError).not.toBe(true);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Resources                                                                                       */
/* ---------------------------------------------------------------------------------------------- */

describe('modern resources', () => {
  it('paginates resources, lists templates, and reads artifact, handoff and app resources', async () => {
    harness = await createHarness();
    const { session, token } = await signInAndToken(harness, 'modern-resources@example.com', {
      scopes: [SCOPE.READ],
    });
    for (let index = 0; index < 51; index += 1) {
      await createArtifact(harness, session, { title: `Page doc ${index}`, content: `# doc ${index}\n` });
    }
    const target = await createArtifact(harness, session, { title: 'Target doc', content: '# target\n' });

    const firstPage = await rawModern(harness, token.token, 'resources/list', {}, { id: 41 });
    expect(firstPage.status).toBe(200);
    const firstResult = firstPage.body.result as {
      resources: { uri: string }[];
      nextCursor?: string;
    };
    expect(firstResult.resources).toHaveLength(50);
    expect(firstResult.nextCursor).toBeTruthy();
    const secondPage = await rawModern(
      harness,
      token.token,
      'resources/list',
      { cursor: firstResult.nextCursor },
      { id: 42 },
    );
    const secondResult = secondPage.body.result as { resources: { uri: string }[]; nextCursor?: string };
    expect(secondResult.resources.length).toBeGreaterThanOrEqual(1);
    expect(secondResult.nextCursor).toBeUndefined();

    const { client } = await connectModern(harness, token.token);
    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates.map((template) => template.uriTemplate)).toEqual([
      'curio://{slug}',
      'curio://{slug}/v/{version}',
      'curio://{slug}/files/{path}',
      'curio://{slug}/handoff',
    ]);

    const body = await client.readResource({ uri: `curio://${target.slug}` });
    expect(body.contents[0]).toMatchObject({
      uri: `curio://${target.slug}`,
      mimeType: 'text/markdown',
      text: '# target\n',
    });
    const handoff = await client.readResource({ uri: `curio://${target.slug}/handoff` });
    const handoffText = (handoff.contents[0] as { text?: string }).text ?? '';
    expect(handoffText.length).toBeGreaterThan(0);
    expect(handoffText).toContain(target.slug);

    const app = await client.readResource({ uri: MCP_APP_RESOURCE_URI });
    expect(app.contents[0]).toMatchObject({
      uri: MCP_APP_RESOURCE_URI,
      mimeType: MCP_APP_MIME_TYPE,
    });
  });

  it('answers a missing resource identically to a forbidden one', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'modern-resource-owner@example.com');
    const privateArtifact = await createArtifact(harness, owner, { title: 'Private', content: '# private\n' });
    const stranger = await signIn(harness, 'modern-resource-stranger@example.com');
    const strangerToken = await mintScoped(harness, stranger.userId, { scopes: [SCOPE.READ] });

    const missing = await rawModern(harness, strangerToken.token, 'resources/read', {
      uri: 'curio://no-such-artifact-anywhere',
    }, { id: 51 });
    const forbidden = await rawModern(harness, strangerToken.token, 'resources/read', {
      uri: `curio://${privateArtifact.slug}`,
    }, { id: 52 });
    expect(missing.status).toBe(200);
    expect(forbidden.status).toBe(200);
    expect(missing.body.error?.code).toBe(-32602);
    expect(forbidden.body.error?.code).toBe(-32602);
    expect(missing.body.error).toEqual(forbidden.body.error);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Transport, identity, origin, draining and lifecycle                                             */
/* ---------------------------------------------------------------------------------------------- */

describe('modern transport and lifecycle', () => {
  it('never mints or honours mcp-session-id and leaves the legacy session registry untouched', async () => {
    harness = await createHarness();
    const { token } = await signInAndToken(harness, 'modern-no-session@example.com', { scopes: [SCOPE.READ] });

    const reply = await rawModern(harness, token.token, 'tools/list', {}, {
      id: 71,
      headers: { 'mcp-session-id': 'bogus-session-id' },
    });
    expect(reply.status).toBe(200);
    expect(reply.body.id).toBe(71);
    expect((reply.body.result as { tools: unknown[] }).tools.length).toBeGreaterThan(0);
    expect(reply.headers.get('mcp-session-id')).toBeNull();
    expect(harness!.curio.deps.metrics.snapshot().gauges[MCP_METRICS.sessionsActive]).toBe(0);
  });

  it('takes effect on the next request for token revocation, scope changes and grant revocation', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'modern-live-state@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Live doc', content: '# live\n' });

    // Token revocation between two modern calls.
    const token = await mintScoped(harness, owner.userId, {
      scopes: [SCOPE.READ, SCOPE.WRITE],
      name: 'revoke-me',
    });
    const first = await rawModern(harness, token.token, 'tools/list', {}, { id: 81 });
    expect(first.status).toBe(200);
    await harness.repo.revokeToken(owner.userId, token.id, Date.now());
    harness.curio.deps.broker.tokenRevoked(owner.userId, token.id);
    const second = await rawModern(harness, token.token, 'tools/list', {}, { id: 82 });
    expect(second.status).toBe(401);
    expect(second.headers.get('www-authenticate')).toContain('Bearer');
    expect(second.headers.get('www-authenticate')).toContain('resource_metadata=');

    // Grant revocation and scope change are re-read on the next request (nothing cached).
    const reader = await signIn(harness, 'modern-grantee@example.com');
    const grantToken = await mintScoped(harness, reader.userId, {
      scopes: [SCOPE.READ, SCOPE.WRITE],
      name: 'grantee-token',
    });
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      folderId: null,
      principalKind: 'email',
      principal: reader.email,
      role: 'editor',
      status: 'active',
      invitedBy: null,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });
    const beforeRevoke = await rawModern(harness, grantToken.token, 'tools/call', {
      name: 'curio_get',
      arguments: { artifact: artifact.slug },
    }, { id: 83 });
    expect(beforeRevoke.status).toBe(200);
    expect((beforeRevoke.body.result as { isError?: boolean }).isError).not.toBe(true);

    await harness.repo.revokeGrant(artifact.id, reader.email, Date.now());
    const afterRevoke = await rawModern(harness, grantToken.token, 'tools/call', {
      name: 'curio_get',
      arguments: { artifact: artifact.slug },
    }, { id: 84 });
    // Artifact access refusal stays a uniform access_denied tool result without leaking existence.
    expect(afterRevoke.status).toBe(200);
    expect((afterRevoke.body.result as { isError?: boolean }).isError).toBe(true);
    expect(afterRevoke.body.result?.structuredContent).toMatchObject({ error: 'access_denied' });

    // Scope changes are re-read on the next request as well.
    const mutable = await mintScoped(harness, owner.userId, {
      scopes: [SCOPE.READ, SCOPE.WRITE],
      name: 'scope-change-token',
    });
    const beforeScope = await rawModern(harness, mutable.token, 'tools/list', {}, { id: 85 });
    expect(
      (beforeScope.body.result as { tools: { name: string }[] }).tools.map((tool) => tool.name),
    ).toContain('curio_create');
    await harness.db.run(
      sql`UPDATE api_tokens SET scopes_json = ${JSON.stringify([SCOPE.READ])} WHERE id = ${mutable.id}`,
    );
    const afterScope = await rawModern(harness, mutable.token, 'tools/list', {}, { id: 86 });
    expect(
      (afterScope.body.result as { tools: { name: string }[] }).tools.map((tool) => tool.name),
    ).not.toContain('curio_create');
    const refusedWrite = await rawModern(harness, mutable.token, 'tools/call', {
      name: 'curio_create',
      arguments: { title: 'Nope', type: 'text/markdown', content: '# nope\n' },
    }, { id: 87 });
    expect((refusedWrite.body.result as { structuredContent?: Record<string, unknown> }).structuredContent).toMatchObject({
      error: 'missing_scope',
    });
  });

  it('applies the Origin rule on the modern path only', async () => {
    harness = await createHarness();
    const { token } = await signInAndToken(harness, 'modern-origin@example.com', { scopes: [SCOPE.READ] });
    const allowed = await rawModern(harness, token.token, 'tools/list', {}, {
      headers: { origin: 'http://localhost:3000' },
    });
    expect(allowed.status).toBe(200);
    const noOrigin = await rawModern(harness, token.token, 'tools/list');
    expect(noOrigin.status).toBe(200);
    for (const origin of ['http://evil.example', 'http://localhost:3001', 'null']) {
      const denied = await rawModern(harness, token.token, 'tools/list', {}, { headers: { origin } });
      expect(denied.status, origin).toBe(403);
      expect(denied.body.error?.code, origin).toBe(-32000);
    }
  });

  it('keeps /mcp unavailable on RENDER_ORIGIN', async () => {
    const renderOrigin = 'http://render.localhost:3000';
    harness = await createHarness({ env: { RENDER_ORIGIN: renderOrigin } });
    const { token } = await signInAndToken(harness, 'modern-render@example.com', { scopes: [SCOPE.READ] });
    const res = await harness.app.fetch(
      new Request(`${renderOrigin}/mcp`, {
        method: 'POST',
        headers: {
          host: 'render.localhost',
          authorization: `Bearer ${token.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
    );
    expect(res.status).toBe(404);
  });

  it('refuses modern requests with 503 Retry-After while draining', async () => {
    harness = await createHarness();
    const { token } = await signInAndToken(harness, 'modern-drain@example.com', { scopes: [SCOPE.READ] });
    const before = await rawModern(harness, token.token, 'tools/list');
    expect(before.status).toBe(200);
    harness.curio.deps.readiness.setDraining(true);
    const drained = await rawModern(harness, token.token, 'tools/list', {}, { id: 91 });
    expect(drained.status).toBe(503);
    expect(drained.headers.get('retry-after')).toBe('5');
    expect(drained.body.error?.data).toMatchObject({ reason: 'draining' });
  });

  it('adds MCP Apps metadata only when the request envelope negotiates the UI extension', async () => {
    harness = await createHarness();
    const { session, token } = await signInAndToken(harness, 'modern-apps@example.com', {
      scopes: [SCOPE.READ, SCOPE.WRITE],
    });
    const artifact = await createArtifact(harness, session, { title: 'Preview doc', content: '# preview\n' });
    const uiCapabilities = {
      extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [MCP_APP_MIME_TYPE] } },
    };

    const app = await connectModern(harness, token.token, { capabilities: uiCapabilities });
    const appTools = (await app.client.listTools()).tools;
    const appGet = appTools.find((tool) => tool.name === 'curio_get');
    expect(appGet?._meta).toEqual({
      ui: { resourceUri: MCP_APP_RESOURCE_URI, visibility: ['model', 'app'] },
    });
    for (const tool of appTools) {
      if (tool.name !== 'curio_get') expect(tool, tool.name).not.toHaveProperty('_meta');
    }
    const appResult = await app.client.callTool({ name: 'curio_get', arguments: { artifact: artifact.slug } });
    const appMeta = appResult._meta as Record<string, unknown> | undefined;
    expect((appMeta?.ui as { resourceUri?: string } | undefined)?.resourceUri).toBe(MCP_APP_RESOURCE_URI);
    expect(appMeta?.['curio/preview']).toBeTruthy();

    const plain = await connectModern(harness, token.token, { name: 'plain-client' });
    const plainTools = (await plain.client.listTools()).tools;
    expect(plainTools.find((tool) => tool.name === 'curio_get')).not.toHaveProperty('_meta');
    const plainResult = await plain.client.callTool({ name: 'curio_get', arguments: { artifact: artifact.slug } });
    const plainMeta = plainResult._meta as Record<string, unknown> | undefined;
    expect(plainMeta?.ui).toBeUndefined();
    expect(plainMeta?.['curio/preview']).toBeUndefined();
  });

  it('records the envelope client name on audit rows and comments', async () => {
    harness = await createHarness();
    const { token } = await signInAndToken(harness, 'modern-identity@example.com', {
      scopes: [SCOPE.READ, SCOPE.WRITE, SCOPE.COMMENT],
      name: 'token-fallback-name',
    });
    const { client } = await connectModern(harness, token.token, {
      name: 'modern-audit-client',
      headers: { 'x-curio-client': 'header-should-lose' },
    });
    const created = structured(await client.callTool({
      name: 'curio_create',
      arguments: { title: 'Audited doc', type: 'text/markdown', content: '# audit\n' },
    }));
    const slug = created.slug as string;
    const artifact = await harness.repo.findArtifactBySlug(slug);
    const audits = await harness.repo.listAudit({ artifactId: artifact!.id, action: 'artifact.created' });
    expect(audits).toHaveLength(1);
    expect((audits[0]?.details as { client?: string }).client).toBe('modern-audit-client');

    const commentResult = structured(await client.callTool({
      name: 'curio_comment_add',
      arguments: { artifact: slug, body: 'Modern comment body.' },
    }));
    expect((commentResult.comment as { agent_name?: string }).agent_name).toBe('modern-audit-client');

    // Without envelope clientInfo the X-Curio-Client header is the fallback.
    const fallback = await rawModern(harness, token.token, 'tools/call', {
      name: 'curio_create',
      arguments: { title: 'Header named doc', type: 'text/markdown', content: '# header\n' },
    }, {
      includeClientInfo: false,
      headers: { 'x-curio-client': 'header-fallback-client' },
    });
    expect(fallback.status).toBe(200);
    const fallbackSlug = (fallback.body.result?.structuredContent as { slug?: string }).slug as string;
    const fallbackArtifact = await harness.repo.findArtifactBySlug(fallbackSlug);
    const fallbackAudits = await harness.repo.listAudit({
      artifactId: fallbackArtifact!.id,
      action: 'artifact.created',
    });
    expect((fallbackAudits[0]?.details as { client?: string }).client).toBe('header-fallback-client');
  });

  it('keeps a legacy v1 client working in the same process beside modern clients', async () => {
    harness = await createHarness();
    const { token } = await signInAndToken(harness, 'modern-and-legacy@example.com');
    const modern = await connectModern(harness, token.token);
    const modernCreated = structured(await modern.client.callTool({
      name: 'curio_create',
      arguments: { title: 'Modern then legacy', type: 'text/markdown', content: '# v1\n' },
    }));
    const slug = modernCreated.slug as string;

    const legacy = await connectLegacy(harness, token.token);
    const legacyTools = (await legacy.client.listTools()).tools.map((tool) => tool.name);
    expect(legacyTools).toContain('curio_get');
    const legacyRead = await legacy.client.callTool({ name: 'curio_get', arguments: { artifact: slug } });
    expect(structured(legacyRead)).toMatchObject({ slug });
    expect((structured(legacyRead).version as { content: string }).content).toBe('# v1\n');

    const counters = harness.curio.deps.metrics.snapshot().counters;
    expect(counters[MCP_METRICS.requestsModern]).toBeGreaterThanOrEqual(1);
    expect(counters[MCP_METRICS.requestsLegacy]).toBeGreaterThanOrEqual(1);
  });

  it('records a connection check for modern discover, tools/list and tools/call', async () => {
    harness = await createHarness();
    const session = await signIn(harness, 'modern-check@example.com');
    const userId = session.userId;
    const checkOf = async (id: string): Promise<number | null> => {
      const row = await harness!.db.get<{ last_mcp_check_at: number | null }>(
        sql`SELECT last_mcp_check_at FROM api_tokens WHERE id = ${id}`,
      );
      return row?.last_mcp_check_at ?? null;
    };

    // A successful modern server/discover probe (the connect-time handshake) records the check.
    const discoverToken = await mintScoped(harness, userId, { scopes: [SCOPE.READ], name: 'discover-check' });
    expect(await checkOf(discoverToken.id)).toBeNull();
    await connectModern(harness, discoverToken.token);
    expect(await checkOf(discoverToken.id)).toBeGreaterThan(0);

    // tools/list and tools/call also record it.
    const listToken = await mintScoped(harness, userId, { scopes: [SCOPE.READ], name: 'list-check' });
    expect((await rawModern(harness, listToken.token, 'tools/list')).status).toBe(200);
    expect(await checkOf(listToken.id)).toBeGreaterThan(0);

    const callToken = await mintScoped(harness, userId, { scopes: [SCOPE.READ], name: 'call-check' });
    const called = await rawModern(harness, callToken.token, 'tools/call', {
      name: 'curio_whoami',
      arguments: {},
    });
    expect(called.status).toBe(200);
    expect(await checkOf(callToken.id)).toBeGreaterThan(0);

    const connection = await harness.repo.mcpConnection(userId, Date.now());
    expect(connection.checkedAt).toBeGreaterThan(0);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Wire errors, unsupported methods and the 256 KiB bounded response bound                         */
/* ---------------------------------------------------------------------------------------------- */

describe('modern wire errors and refusals', () => {
  it('returns the ladder errors with their HTTP statuses and does not pre-empt them', async () => {
    harness = await createHarness();
    const { token } = await signInAndToken(harness, 'modern-wire-errors@example.com', { scopes: [SCOPE.READ] });

    // Header/body mismatch: Mcp-Method names a different method than the body.
    const mismatch = await rawPost(
      harness,
      token.token,
      {
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/list',
        params: { _meta: modernMeta() },
      },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'tools/call' },
    );
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error?.code).toBe(-32020);

    // Unsupported protocol version claim.
    const unsupported = await rawPost(
      harness,
      token.token,
      {
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/list',
        params: { _meta: { ...modernMeta(), [PROTOCOL_VERSION_META_KEY]: '2099-01-01' } },
      },
      { 'mcp-protocol-version': '2099-01-01', 'mcp-method': 'tools/list' },
    );
    expect(unsupported.status).toBe(400);
    expect(unsupported.body.error?.code).toBe(-32022);

    // Malformed envelope: missing required clientCapabilities key.
    const malformedEnvelope = await rawPost(
      harness,
      token.token,
      {
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/list',
        params: { _meta: { [PROTOCOL_VERSION_META_KEY]: MODERN_VERSION } },
      },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'tools/list' },
    );
    expect(malformedEnvelope.status).toBe(400);
    expect(malformedEnvelope.body.error?.code).toBe(-32602);

    // Unknown method on a valid modern envelope: 404 with -32601.
    const unknown = await rawPost(
      harness,
      token.token,
      {
        jsonrpc: '2.0',
        id: 104,
        method: 'curio/nope',
        params: { _meta: modernMeta() },
      },
      { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'curio/nope' },
    );
    expect(unknown.status).toBe(404);
    expect(unknown.body.error?.code).toBe(-32601);

    // Broken JSON stays ours (-32700, HTTP 400).
    const broken = await rawPost(harness, token.token, '{not json');
    expect(broken.status).toBe(400);
    expect(broken.body.error?.code).toBe(-32700);
  });

  it('ignores a junk MCP-Protocol-Version header so legacy envelope errors stay unchanged', async () => {
    harness = await createHarness();
    const { token } = await signInAndToken(harness, 'junk-version-header@example.com', { scopes: [SCOPE.READ] });

    const invalid = { jsonrpc: '1.0', id: 7, method: 'tools/list', params: {} };
    const legacy = await rawPost(harness, token.token, invalid);
    expect(legacy.status).toBe(400);
    expect(legacy.body.error?.code).toBe(-32600);

    const junkHeader = await rawPost(harness, token.token, invalid, { 'mcp-protocol-version': 'foo' });
    expect(junkHeader.status).toBe(400);
    expect(junkHeader.body).toEqual(legacy.body);
  });

  it('keeps bounded modern responses within the 256 KiB wire bound', async () => {
    harness = await createHarness();
    const { session, token } = await signInAndToken(harness, 'modern-bounded@example.com', {
      scopes: [SCOPE.READ, SCOPE.WRITE],
    });
    // Many short lines give the page divisor room to shrink the source projection.
    const content = Array.from({ length: 3000 }, (_, index) => `line ${index} ${'x'.repeat(24)}`).join('\n');
    const artifact = await createArtifact(harness, session, { title: 'Bounded doc', content });

    const small = await rawModern(harness, token.token, 'tools/call', {
      name: 'curio_get',
      arguments: { artifact: artifact.slug, line_start: 1 },
    }, { id: 'x' });
    expect(small.status).toBe(200);
    const baseBytes = Buffer.byteLength(small.text, 'utf8');
    expect(baseBytes).toBeLessThan(MAX_BOUNDED_RESPONSE_BYTES);

    // One byte over the bound forces the bounded result to shrink to the next divisor. With the
    // modern resultType/_meta overhead excluded from the sizing, the unsized page would exceed
    // MAX_BOUNDED_RESPONSE_BYTES on the wire.
    const idLength = MAX_BOUNDED_RESPONSE_BYTES + 2 - baseBytes;
    const longId = 'i'.repeat(idLength);
    const atLimit = await rawModern(harness, token.token, 'tools/call', {
      name: 'curio_get',
      arguments: { artifact: artifact.slug, line_start: 1 },
    }, { id: longId });
    expect(atLimit.status).toBe(200);
    expect((atLimit.body.result as { isError?: boolean }).isError).not.toBe(true);
    expect(Buffer.byteLength(atLimit.text, 'utf8')).toBeLessThanOrEqual(MAX_BOUNDED_RESPONSE_BYTES);
  });
});

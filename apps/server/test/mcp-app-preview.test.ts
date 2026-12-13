/**
 * MCP Apps static preview (Phase 3, item 3.1).
 *
 * The extension is negotiated per client: only a host that advertises
 * `io.modelcontextprotocol/ui` with `text/html;profile=mcp-app` gets `_meta.ui` on
 * `curio_get` and the trusted `ui://curio/preview.html` resource. Text-only hosts keep
 * the legacy result byte-for-byte. The preview is pinned to the exact immutable version
 * returned, is inert and bounded, and never carries executable artifact source.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { hashToken } from '../src/services/crypto.js';
import type { ApiToken } from '../src/db/types.js';
import { MAX_BOUNDED_RESPONSE_BYTES } from '../src/services/boundedReads.js';
import {
  MAX_PREVIEW_CHARS,
  MCP_APP_MIME_TYPE,
  MCP_APP_PROTOCOL_VERSION,
  MCP_APP_RESOURCE_URI,
  previewResourceHtml,
  supportsMcpApps,
} from '../src/services/mcpApp.js';

let harness: Harness | undefined;
let messageId = 0;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

type Capabilities = Record<string, unknown>;

const UI_CAPABILITIES: Capabilities = {
  extensions: {
    'io.modelcontextprotocol/ui': { mimeTypes: [MCP_APP_MIME_TYPE] },
  },
};

async function signIn(h: Harness, email: string): Promise<{ cookie: string; userId: string }> {
  const login = await jsonRequest(h.app, '/auth/local-login', { method: 'POST', body: JSON.stringify({ email }) });
  const user = await h.repo.findUserByEmail(email);
  return {
    cookie: (login.headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1] ?? '',
    userId: user!.id,
  };
}

async function issueToken(
  h: Harness,
  userId: string,
  scopes: string[],
  artifactScope?: string[],
): Promise<string> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  const record: ApiToken = {
    id: crypto.randomUUID(),
    userId,
    kind: 'static',
    name: 'mcp-app-token',
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes,
    artifactScopeJson: artifactScope ? JSON.stringify(artifactScope) : null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await h.repo.insertToken(record);
  return token;
}

interface RpcResponse {
  status: number;
  sessionId: string | null;
  body: {
    jsonrpc: string;
    id: number | string | null;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

async function rpc(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<RpcResponse> {
  messageId += 1;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const res = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: messageId, method, params }),
    }),
  );
  const text = await res.text();
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id'),
    body: text ? (JSON.parse(text) as RpcResponse['body']) : { jsonrpc: '2.0', id: null },
  };
}

async function notify(h: Harness, token: string, method: string, sessionId: string): Promise<void> {
  await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method }),
    }),
  );
}

async function openSession(h: Harness, token: string, capabilities: Capabilities = {}): Promise<string> {
  const init = await rpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities,
    clientInfo: { name: 'mcp-app-test-host', version: '1.0.0' },
  });
  expect(init.status, JSON.stringify({ capabilities, body: init.body })).toBe(200);
  expect(init.sessionId).toBeTruthy();
  await notify(h, token, 'notifications/initialized', init.sessionId as string);
  return init.sessionId as string;
}

interface CallOutcome {
  isError: boolean;
  data: Record<string, unknown>;
  text: string;
  result: Record<string, unknown>;
}

async function callRaw(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<CallOutcome> {
  const response = await rpc(h, token, 'tools/call', { name, arguments: args }, sessionId);
  const result = (response.body.result ?? {}) as Record<string, unknown>;
  return {
    isError: result.isError === true,
    data: (result.structuredContent as Record<string, unknown> | undefined) ?? {},
    text: ((result.content as { text?: string }[] | undefined)?.[0]?.text) ?? '',
    result,
  };
}

function previewOf(result: Record<string, unknown>): Record<string, unknown> {
  const meta = result._meta as Record<string, unknown> | undefined;
  expect(meta, 'curio_get should carry MCP Apps metadata').toBeDefined();
  expect(meta?.ui).toEqual({ resourceUri: MCP_APP_RESOURCE_URI });
  return meta?.['curio/preview'] as Record<string, unknown>;
}

async function create(
  h: Harness,
  token: string,
  session: string,
  body: Record<string, unknown>,
): Promise<{ slug: string; version: number }> {
  const created = await callRaw(h, token, session, 'curio_create', body);
  expect(created.isError, created.text).toBe(false);
  return { slug: String(created.data.slug), version: Number(created.data.version) };
}

describe('MCP Apps negotiated static preview', () => {
  it('advertises and attaches a pinned preview only to a compatible host, leaving legacy results intact', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const legacySession = await openSession(harness, token);

    const artifact = await create(harness, token, legacySession, {
      title: 'Preview fixture',
      type: 'text/markdown',
      content: '# Alpha\n\nfirst body\n',
    });
    const patched = await callRaw(harness, token, legacySession, 'curio_patch', {
      artifact: artifact.slug,
      parent_version: 1,
      patches: [{ search: 'first body', replace: 'second body' }],
    });
    expect(patched.isError, patched.text).toBe(false);

    // A text-only host sees the exact legacy descriptors and result.
    const legacyList = await rpc(harness, token, 'tools/list', {}, legacySession);
    const legacyTools = (legacyList.body.result as { tools: Record<string, unknown>[] }).tools;
    const legacyGet = legacyTools.find((tool) => tool.name === 'curio_get');
    expect(legacyGet).toBeDefined();
    expect(legacyGet).not.toHaveProperty('_meta');

    const legacyCall = await callRaw(harness, token, legacySession, 'curio_get', { artifact: artifact.slug });
    expect(legacyCall.isError).toBe(false);
    expect(legacyCall.result).not.toHaveProperty('_meta');

    // A host that negotiated the extension receives the resource reference on the tool and
    // on the result, plus a preview pinned to the exact version returned.
    const appSession = await openSession(harness, token, UI_CAPABILITIES);
    const appList = await rpc(harness, token, 'tools/list', {}, appSession);
    const appTools = (appList.body.result as { tools: Record<string, unknown>[] }).tools;
    const appGet = appTools.find((tool) => tool.name === 'curio_get');
    expect(appGet?._meta).toEqual({
      ui: { resourceUri: MCP_APP_RESOURCE_URI, visibility: ['model', 'app'] },
    });
    for (const tool of appTools) {
      if (tool.name !== 'curio_get') expect(tool, `${String(tool.name)} must stay UI-free`).not.toHaveProperty('_meta');
    }
    // The tool roster does not change when the extension is negotiated.
    expect(appTools.map((tool) => tool.name).sort()).toEqual(legacyTools.map((tool) => tool.name).sort());

    const appCall = await callRaw(harness, token, appSession, 'curio_get', { artifact: artifact.slug });
    expect(appCall.isError).toBe(false);
    const preview = previewOf(appCall.result);
    expect(preview).toMatchObject({
      schema: 1,
      kind: 'curio.preview',
      slug: artifact.slug,
      title: 'Preview fixture',
      type: 'text/markdown',
      version: 2,
      url: new URL(`/a/${artifact.slug}/v/2`, harness.config.baseUrl).toString(),
      preview: { available: true, truncated: false },
    });
    expect(String((preview.preview as Record<string, unknown>).text)).toContain('second body');

    // Legacy representations are byte-for-byte identical; the trusted payload lives in `_meta`.
    expect(appCall.result.content).toEqual(legacyCall.result.content);
    expect(appCall.result.structuredContent).toEqual(legacyCall.result.structuredContent);
  });

  it('serves the fixed trusted app resource to read credentials only and keeps it out of discovery', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-resource@example.com');
    const reader = await issueToken(harness, owner.userId, ['curio:read']);
    const readSession = await openSession(harness, reader, UI_CAPABILITIES);

    const first = await rpc(harness, reader, 'resources/read', { uri: MCP_APP_RESOURCE_URI }, readSession);
    const contents = (first.body.result as {
      contents: { uri: string; mimeType: string; text: string; _meta?: Record<string, unknown> }[];
    }).contents;
    expect(contents).toHaveLength(1);
    expect(contents[0]?.uri).toBe(MCP_APP_RESOURCE_URI);
    expect(contents[0]?.mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(contents[0]?._meta).toEqual({ ui: { csp: {}, prefersBorder: true } });
    const html = contents[0]?.text ?? '';
    expect(html).toBe(previewResourceHtml(harness.config.baseUrl));
    // Deterministic: no per-request nonce or user data.
    const second = await rpc(harness, reader, 'resources/read', { uri: MCP_APP_RESOURCE_URI }, readSession);
    expect((second.body.result as { contents: { text: string }[] }).contents[0]?.text).toBe(html);

    // Restrictive, offline CSP; the app has no remote dependency and no artifact execution.
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain("script-src 'unsafe-inline'");
    expect(html).toContain("frame-src 'none'");
    expect(html).toContain("object-src 'none'");
    // Stable MCP Apps protocol literal, independent of the server's typed constant.
    expect(MCP_APP_PROTOCOL_VERSION).toBe('2026-01-26');
    expect(html).toContain("var PROTOCOL_VERSION = '2026-01-26';");
    expect(html).toContain("protocolVersion: '2026-01-26'");
    expect(html).toContain('result.protocolVersion !== PROTOCOL_VERSION');
    for (const protocol of ['ui/initialize', 'ui/notifications/initialized', 'ui/notifications/tool-result', 'ui/open-link']) {
      expect(html).toContain(protocol);
    }
    const remote = [...html.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((match) => match[0]);
    for (const url of remote) expect(url.startsWith(harness.config.baseUrl)).toBe(true);
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('<img');

    // Discovery pagination is unchanged: the UI-only resource is not an artifact row.
    const list = await rpc(harness, reader, 'resources/list', {}, readSession);
    expect((list.body.result as { resources: { uri: string }[] }).resources).toEqual([]);

    // Without curio:read the resource is refused with the same scope guidance as other reads.
    const writer = await issueToken(harness, owner.userId, ['curio:write']);
    const writerSession = await openSession(harness, writer, UI_CAPABILITIES);
    const denied = await rpc(harness, writer, 'resources/read', { uri: MCP_APP_RESOURCE_URI }, writerSession);
    expect(denied.body.result).toBeUndefined();
    expect(denied.body.error?.message).toContain('curio:read');

    // An artifact-scoped credential may read the fixed document (it contains no artifact data).
    const scoped = await issueToken(harness, owner.userId, ['curio:read'], ['not-this-one']);
    const scopedSession = await openSession(harness, scoped, UI_CAPABILITIES);
    const scopedRead = await rpc(harness, scoped, 'resources/read', { uri: MCP_APP_RESOURCE_URI }, scopedSession);
    expect((scopedRead.body.result as { contents: { uri: string }[] }).contents[0]?.uri).toBe(MCP_APP_RESOURCE_URI);
  });

  it('pins historical versions and never leaks a newer version into the preview', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-history@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const session = await openSession(harness, token, UI_CAPABILITIES);
    const artifact = await create(harness, token, session, {
      title: 'History fixture',
      type: 'text/markdown',
      content: 'ALPHA-MARKER\n',
    });
    const patched = await callRaw(harness, token, session, 'curio_patch', {
      artifact: artifact.slug,
      parent_version: 1,
      patches: [{ search: 'ALPHA-MARKER', replace: 'BETA-MARKER' }],
    });
    expect(patched.isError, patched.text).toBe(false);

    const current = await callRaw(harness, token, session, 'curio_get', { artifact: artifact.slug });
    const currentPreview = previewOf(current.result);
    expect(currentPreview.version).toBe(2);
    expect(String((currentPreview.preview as Record<string, unknown>).text)).toContain('BETA-MARKER');

    const historical = await callRaw(harness, token, session, 'curio_get', { artifact: artifact.slug, version: 1 });
    expect(historical.isError).toBe(false);
    const preview = previewOf(historical.result);
    expect(preview).toMatchObject({
      version: 1,
      url: new URL(`/a/${artifact.slug}/v/1`, harness.config.baseUrl).toString(),
      preview: { available: true },
    });
    expect(String((preview.preview as Record<string, unknown>).text)).toContain('ALPHA-MARKER');
    expect(JSON.stringify(preview)).not.toContain('BETA-MARKER');
    expect(JSON.stringify(historical.result)).not.toContain('BETA-MARKER');

    // A pruned/missing version is still a uniform failure with no preview payload.
    const missing = await callRaw(harness, token, session, 'curio_get', { artifact: artifact.slug, version: 99 });
    expect(missing.isError).toBe(true);
    expect(missing.result).not.toHaveProperty('_meta');
    expect(missing.text).not.toContain('BETA-MARKER');
  });

  it('keeps metadata-only, conditional and bounded reads free of extra source', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-bounded@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const session = await openSession(harness, token, UI_CAPABILITIES);
    const lines = Array.from({ length: 400 }, (_, index) => `line-${String(index).padStart(3, '0')}`);
    lines.push('TAIL-MARKER');
    const artifact = await create(harness, token, session, {
      title: 'Bounded fixture',
      type: 'text/markdown',
      content: `${lines.join('\n')}\n`,
    });
    const metadata = await callRaw(harness, token, session, 'curio_get', {
      artifact: artifact.slug,
      include_content: false,
    });
    expect(metadata.isError, metadata.text).toBe(false);
    const metadataPreview = previewOf(metadata.result);
    expect(metadataPreview).toMatchObject({ version: 1, preview: { available: false, text: null } });
    expect(JSON.stringify(metadataPreview)).not.toContain('line-000');
    expect(JSON.stringify(metadataPreview)).not.toContain('TAIL-MARKER');
    expect((metadata.data.version as Record<string, unknown>).content).toBeNull();

    const bounded = await callRaw(harness, token, session, 'curio_get', {
      artifact: artifact.slug,
      line_start: 1,
      line_end: 2,
    });
    expect(bounded.isError, bounded.text).toBe(false);
    const boundedPreview = previewOf(bounded.result);
    expect(boundedPreview).toMatchObject({ version: 1, preview: { available: false, text: null } });
    const read = bounded.data.read as Record<string, unknown>;
    expect(String(read.source)).toContain('line-000');
    expect(JSON.stringify(bounded.result)).not.toContain('TAIL-MARKER');
    expect(
      Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: bounded.result })),
    ).toBeLessThanOrEqual(MAX_BOUNDED_RESPONSE_BYTES);

    // Conditional unchanged reads return metadata only.
    const hash = String((metadata.data.version as Record<string, unknown>).content_sha256);
    const unchanged = await callRaw(harness, token, session, 'curio_get', {
      artifact: artifact.slug,
      if_sha256: hash,
    });
    expect(unchanged.isError, unchanged.text).toBe(false);
    const unchangedPreview = previewOf(unchanged.result);
    expect(unchangedPreview).toMatchObject({ preview: { available: false, text: null } });
    expect(JSON.stringify(unchanged.result)).not.toContain('TAIL-MARKER');

    // A bundle manifest is likewise content-free.
    const bundle = await create(harness, token, session, {
      title: 'Bundle fixture',
      type: 'text/html',
      files: { 'index.html': '<main>BUNDLE-BODY</main>' },
    });
    const manifest = await callRaw(harness, token, session, 'curio_get', { artifact: bundle.slug, manifest: true });
    expect(manifest.isError, manifest.text).toBe(false);
    expect(previewOf(manifest.result)).toMatchObject({ preview: { available: false } });
    expect(JSON.stringify(manifest.result)).not.toContain('BUNDLE-BODY');
  });

  it('offers nothing to hosts that did not negotiate this content type', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-unsupported@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const creator = await openSession(harness, token);
    const artifact = await create(harness, token, creator, {
      title: 'Unsupported fixture',
      type: 'text/markdown',
      content: 'body\n',
    });

    const unsupported: Capabilities[] = [
      {},
      { extensions: {} },
      { extensions: { 'io.modelcontextprotocol/ui': {} } },
      { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [] } } },
      { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html'] } } },
      { extensions: { 'io.modelcontextprotocol/other': { mimeTypes: [MCP_APP_MIME_TYPE] } } },
    ];
    for (const capabilities of unsupported) {
      const session = await openSession(harness, token, capabilities);
      const list = await rpc(harness, token, 'tools/list', {}, session);
      const tools = (list.body.result as { tools: { name: string; _meta?: unknown }[] }).tools;
      expect(tools.find((tool) => tool.name === 'curio_get')?._meta, JSON.stringify(capabilities)).toBeUndefined();
      const result = await callRaw(harness, token, session, 'curio_get', { artifact: artifact.slug });
      expect(result.result, JSON.stringify(capabilities)).not.toHaveProperty('_meta');
      expect(result.text).toContain('body');
    }
  });

  it('returns no preview for denied, missing or out-of-scope artifacts', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-owner@example.com');
    const viewer = await signIn(harness, 'preview-viewer@example.com');
    const ownerToken = await issueToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share']);
    const ownerSession = await openSession(harness, ownerToken);
    const artifact = await create(harness, ownerToken, ownerSession, {
      title: 'Private preview',
      type: 'text/markdown',
      content: 'SECRET-BODY\n',
    });
    const record = await harness.repo.findArtifactBySlug(artifact.slug);
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: record!.id,
      folderId: null,
      principalKind: 'email',
      principal: 'preview-viewer@example.com',
      role: 'viewer',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });

    const viewerToken = await issueToken(harness, viewer.userId, ['curio:read']);
    const viewerSession = await openSession(harness, viewerToken, UI_CAPABILITIES);
    const allowed = await callRaw(harness, viewerToken, viewerSession, 'curio_get', { artifact: artifact.slug });
    expect(allowed.isError).toBe(false);
    expect(previewOf(allowed.result).version).toBe(1);

    const revoked = await callRaw(harness, ownerToken, ownerSession, 'curio_revoke', {
      artifact: artifact.slug,
      emails: ['preview-viewer@example.com'],
    });
    expect(revoked.isError, revoked.text).toBe(false);

    const denied = await callRaw(harness, viewerToken, viewerSession, 'curio_get', { artifact: artifact.slug });
    expect(denied.isError).toBe(true);
    expect(denied.result).not.toHaveProperty('_meta');
    expect(denied.text).not.toContain('Private preview');
    expect(denied.text).not.toContain('SECRET-BODY');

    const missing = await callRaw(harness, viewerToken, viewerSession, 'curio_get', { artifact: 'no-such-artifact' });
    expect(missing.isError).toBe(true);
    expect(missing.result).not.toHaveProperty('_meta');
    expect(missing.text).not.toContain('Private preview');

    const scoped = await issueToken(harness, owner.userId, ['curio:read'], ['another-artifact']);
    const scopedSession = await openSession(harness, scoped, UI_CAPABILITIES);
    const outOfScope = await callRaw(harness, scoped, scopedSession, 'curio_get', { artifact: artifact.slug });
    expect(outOfScope.isError).toBe(true);
    expect(outOfScope.data.error).toBe('artifact_scope_violation');
    expect(outOfScope.result).not.toHaveProperty('_meta');
    expect(outOfScope.text).not.toContain('SECRET-BODY');
  });

  it('rejects malformed capability envelopes without treating them as UI support', () => {
    for (const value of [
      null,
      undefined,
      'text/html;profile=mcp-app',
      [],
      { extensions: null },
      { extensions: [] },
      { extensions: { 'io.modelcontextprotocol/ui': null } },
      { extensions: { 'io.modelcontextprotocol/ui': [] } },
      { extensions: { 'io.modelcontextprotocol/ui': {} } },
      { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: 'text/html;profile=mcp-app' } } },
      { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [] } } },
      { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html'] } } },
    ]) {
      expect(supportsMcpApps(value), JSON.stringify(value)).toBe(false);
    }
    expect(supportsMcpApps(UI_CAPABILITIES)).toBe(true);
    expect(
      supportsMcpApps({
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: ['text/html', MCP_APP_MIME_TYPE] },
        },
      }),
    ).toBe(true);
  });

  it('pins preview links to the deployment path, not the origin root', async () => {
    harness = await createHarness({ env: { BASE_URL: 'http://localhost:3000/team/curio' } });
    const owner = await signIn(harness, 'preview-prefix@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const session = await openSession(harness, token, UI_CAPABILITIES);
    const { slug } = await create(harness, token, session, { title: 'Prefix', type: 'text/html', content: '<p>Hello</p>' });
    const result = await callRaw(harness, token, session, 'curio_get', { artifact: slug, preview_only: true });
    const expected = 'http://localhost:3000/team/curio/a/' + slug + '/v/1';
    expect(result.data.url).toBe(expected);
    expect(previewOf(result.result).url).toBe(expected);
  });

  it('keeps the complete preview-only envelope source-free for executables and bundles without changing full reads', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-envelope@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const session = await openSession(harness, token, UI_CAPABILITIES);
    const plain = await openSession(harness, token);
    for (const body of [
      { type: 'text/html', content: '<h1>BODY_MARKER</h1>' },
      { type: 'application/vnd.curio.react', content: 'export default function App(){return <main>BODY_MARKER</main>}' },
      { type: 'image/svg+xml', content: '<svg xmlns="http://www.w3.org/2000/svg"><text>BODY_MARKER</text></svg>' },
      { type: 'text/html', files: { 'index.html': '<p>BODY_MARKER</p>', 'app.js': 'const x=1;' } },
    ]) {
      const { slug } = await create(harness, token, session, { title: 'Only metadata', ...body });
      const args = { artifact: slug, preview_only: true };
      const call = await callRaw(harness, token, session, 'curio_get', args);
      expect(previewOf(call.result).preview).toMatchObject({ available: false, text: null });
      expect(call.data).toMatchObject({ slug, version: 1, untrusted: true });
      expect(JSON.stringify(call.result)).not.toMatch(/BODY_MARKER|app\.js/);
      const fallback = await callRaw(harness, token, plain, 'curio_get', args);
      expect(fallback.result._meta).toBeUndefined();
      expect(fallback.data).toEqual(call.data);
      const full = await callRaw(harness, token, session, 'curio_get', { artifact: slug });
      expect(JSON.stringify(full.data)).toContain('BODY_MARKER');
      for (const incompatible of [{ file: 'app.js' }, { include_content: true }, { include_comments: true }]) {
        const refused = await callRaw(harness, token, session, 'curio_get', { ...args, ...incompatible });
        expect(refused.data.error).toBe('invalid_request');
        expect(refused.result._meta).toBeUndefined();
      }
    }
  });

  it.each(['\n', '\r', '\r\n', 'mixed'])('normalizes preview line endings and clips only beyond line 80 (%j)', async (ending) => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-lines@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const session = await openSession(harness, token, UI_CAPABILITIES);
    for (const count of [80, 81]) {
      const content = Array.from({ length: count }, (_, i) =>
        (i === 0 ? '' : ending === 'mixed' ? ['\r', '\r\n', '\n'][i % 3] : ending) + 'line🌍' + (i + 1),
      ).join('');
      const { slug } = await create(harness, token, session, { title: 'Lines', type: 'text/markdown', content });
      const reply = await callRaw(harness, token, session, 'curio_get', { artifact: slug, preview_only: true });
      expect(previewOf(reply.result).preview).toMatchObject({
        lines: 80, truncated: count > 80,
        text: Array.from({ length: 80 }, (_, index) => 'line🌍' + (index + 1)).join('\n'),
      });
      expect(JSON.stringify(reply.result)).not.toContain('line🌍81');
    }
  });

  it('bounds and neutralizes inert text, and never exposes executable source in preview metadata', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-inert@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const session = await openSession(harness, token, UI_CAPABILITIES);
    const longBody = `<script>window.pwned=1</script>\u202e\u0007${'A'.repeat(MAX_PREVIEW_CHARS + 500)}`;
    const markdown = await create(harness, token, session, {
      title: 'Inert fixture',
      type: 'text/markdown',
      content: longBody,
    });
    const markdownResult = await callRaw(harness, token, session, 'curio_get', { artifact: markdown.slug });
    const excerpt = previewOf(markdownResult.result).preview as Record<string, unknown>;
    expect(excerpt.available).toBe(true);
    expect(excerpt.truncated).toBe(true);
    const text = String(excerpt.text);
    expect(Array.from(text).length).toBeLessThanOrEqual(MAX_PREVIEW_CHARS);
    expect(text).not.toContain('\u202e');
    expect(text).not.toContain('\u0007');
    // Markup is only ever inert text for the preview app (rendered with textContent).
    expect(text).toContain('<script>');

    for (const [type, body] of [
      ['text/html', '<script>window.pwned=1</script><h1>HTML-BODY</h1>'],
      ['image/svg+xml', '<svg onload="window.pwned=1"><text>SVG-BODY</text></svg>'],
    ] as const) {
      const artifact = await create(harness, token, session, { title: `${type} fixture`, type, content: body });
      const result = await callRaw(harness, token, session, 'curio_get', { artifact: artifact.slug });
      const preview = previewOf(result.result);
      expect(preview.preview).toMatchObject({ available: false, text: null });
      expect(JSON.stringify(preview)).not.toContain('HTML-BODY');
      expect(JSON.stringify(preview)).not.toContain('SVG-BODY');
      expect(JSON.stringify(preview)).not.toContain('pwned');
    }

    const bundle = await create(harness, token, session, {
      title: 'Executable bundle',
      type: 'text/html',
      files: { 'index.html': '<script>window.pwned=1</script>' },
    });
    const bundleResult = await callRaw(harness, token, session, 'curio_get', { artifact: bundle.slug });
    const bundlePreview = previewOf(bundleResult.result);
    expect(bundlePreview.preview).toMatchObject({ available: false, text: null });
    expect(JSON.stringify(bundlePreview)).not.toContain('pwned');
  });
});

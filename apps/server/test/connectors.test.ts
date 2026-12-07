/**
 * Phase 3 Milestone 18 — view-time MCP connectors (RT-7).
 *
 * A mock Streamable HTTP MCP server proves publish-time tool validation, runtime
 * declaration enforcement, server-side execution as the viewing user, and audit rows that
 * carry connector + tool names without arguments or responses.
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import { jwtVerify } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';

let harness: Harness | undefined;
let upstreams: Server[] = [];

interface CapturedCall {
  method: string;
  authorization: string | null;
  params: Record<string, unknown>;
}

async function mockMcpServer(
  captured: CapturedCall[],
  options: { tools?: string[] } = {},
): Promise<string> {
  const tools = options.tools ?? ['search_issues', 'comment_on_issue'];
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const message = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
      const respond = (payload: Record<string, unknown>): void => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (message.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      captured.push({
        method: message.method ?? '',
        authorization: req.headers.authorization ?? null,
        params: message.params ?? {},
      });
      if (message.method === 'initialize') {
        respond({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-connector', version: '1.0.0' },
          },
        });
        return;
      }
      if (message.method === 'tools/list') {
        respond({
          jsonrpc: '2.0',
          id: message.id,
          result: { tools: tools.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })) },
        });
        return;
      }
      if (message.method === 'tools/call') {
        const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
        respond({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            content: [{ type: 'text', text: `pong:${String(args.q ?? '')}` }],
            structuredContent: { pong: args.q ?? null, tool: message.params?.name ?? null },
            isError: false,
          },
        });
        return;
      }
      respond({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `unknown method ${message.method}` } });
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

async function sessionFor(h: Harness, email: string): Promise<{ cookie: string; userId: string }> {
  const user = await h.curio.deps.auth.provisionUser(email);
  const session = await h.curio.deps.auth.createSession(user, {}, null, 'oidc');
  return { cookie: session.token, userId: user.id };
}

async function addConnector(h: Harness, cookie: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await jsonRequest(h.app, '/api/v1/admin/connectors', {
    method: 'POST',
    headers: { cookie: `curio_session=${cookie}` },
    body: JSON.stringify(body),
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return (response.body as { connector: Record<string, unknown> }).connector;
}

describe('view-time MCP connectors (RT-7)', () => {
  it('validates connector declarations at publish time and lists what is available', async () => {
    const captured: CapturedCall[] = [];
    const url = await mockMcpServer(captured);
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await sessionFor(harness, 'ops@example.com');
    await addConnector(harness, ops.cookie, {
      name: 'github',
      url,
      auth_kind: 'none',
      allowed_tools: ['search_issues'],
    });
    const owner = await sessionFor(harness, 'connector-owner@example.com');

    const unknownConnector = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        type: 'text/html',
        title: 'Connector artifact',
        content: '<div></div>',
        capabilities: ['connectors'],
        connector_tools: ['jira/search'],
      }),
    });
    expect(unknownConnector.status).toBe(422);
    const unknownBody = unknownConnector.body as { error: string; configured: string[]; available: string[] };
    expect(unknownBody.error).toBe('connector_not_found');
    expect(unknownBody.configured).toEqual(['github']);
    expect(unknownBody.available).toEqual(['github/search_issues']);

    const disallowedTool = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        type: 'text/html',
        title: 'Connector artifact',
        content: '<div></div>',
        capabilities: ['connectors'],
        connector_tools: ['github/comment_on_issue'],
      }),
    });
    expect(disallowedTool.status).toBe(422);
    expect((disallowedTool.body as { error: string }).error).toBe('connector_tool_not_allowed');
    expect((disallowedTool.body as { available: string[] }).available).toEqual(['github/search_issues']);

    // Declarations without the capability are refused too.
    const noCapability = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        type: 'text/html',
        title: 'Connector artifact',
        content: '<div></div>',
        connector_tools: ['github/search_issues'],
      }),
    });
    expect(noCapability.status).toBe(400);

    const ok = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        type: 'text/html',
        title: 'Connector artifact',
        content: '<div></div>',
        capabilities: ['connectors'],
        connector_tools: ['github/search_issues'],
      }),
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const slug = (ok.body as { slug: string }).slug;
    const stored = await harness.repo.findArtifactBySlug(slug);
    expect(stored?.connectorTools).toEqual(['github/search_issues']);
  });

  it('executes a declared tool as the viewing user with a forward-user JWT, auditing names only', async () => {
    const captured: CapturedCall[] = [];
    const url = await mockMcpServer(captured);
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await sessionFor(harness, 'ops@example.com');
    await addConnector(harness, ops.cookie, {
      name: 'github',
      url,
      auth_kind: 'forward_user_jwt',
      allowed_tools: ['search_issues'],
    });
    const owner = await sessionFor(harness, 'caller@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        type: 'text/html',
        title: 'Connector caller',
        content: '<div></div>',
        capabilities: ['connectors'],
        connector_tools: ['github/search_issues'],
      }),
    });
    const slug = (created.body as { slug: string }).slug;

    const response = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/connectors/call`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ tool: 'github/search_issues', args: { q: 'open bugs' } }),
    });
    expect(response.status, response.text).toBe(200);
    const body = response.body as { connector: string; tool: string; result: { pong: string; tool: string } };
    expect(body.connector).toBe('github');
    expect(body.tool).toBe('search_issues');
    expect(body.result.pong).toBe('open bugs');

    // The upstream saw a signed user assertion, not the session cookie.
    const call = captured.find((entry) => entry.method === 'tools/call');
    expect(call?.authorization?.startsWith('Bearer ')).toBe(true);
    const token = (call?.authorization ?? '').slice('Bearer '.length);
    const verified = await jwtVerify(token, new TextEncoder().encode(harness.config.sessionSecret));
    expect(verified.payload.sub).toBe(owner.userId);
    expect(verified.payload.email).toBe('caller@example.com');

    const audit = await harness.repo.listAudit({ action: 'connector.call' });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details?.connector).toBe('github');
    expect(audit[0]?.details?.tool).toBe('search_issues');
    // Arguments and results never reach the audit chain.
    expect(JSON.stringify(audit[0]?.details ?? {})).not.toContain('open bugs');
    expect(JSON.stringify(audit[0]?.details ?? {})).not.toContain('pong');
  });

  it('refuses undeclared tools at runtime and blocks anonymous or agent callers', async () => {
    const captured: CapturedCall[] = [];
    const url = await mockMcpServer(captured);
    harness = await createHarness({
      env: { CAP_CONNECTORS: 'true', POLICY_PUBLIC_LINKS: 'true', OPERATOR_EMAILS: 'ops@example.com' },
    });
    const ops = await sessionFor(harness, 'ops@example.com');
    await addConnector(harness, ops.cookie, {
      name: 'github',
      url,
      auth_kind: 'none',
      allowed_tools: ['search_issues', 'comment_on_issue'],
    });
    const owner = await sessionFor(harness, 'undeclared@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        type: 'text/html',
        title: 'Declared tools',
        content: '<div></div>',
        capabilities: ['connectors'],
        connector_tools: ['github/search_issues'],
      }),
    });
    const slug = (created.body as { slug: string }).slug;

    const undeclared = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/connectors/call`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ tool: 'github/comment_on_issue', args: { body: 'hi' } }),
    });
    expect(undeclared.status).toBe(403);
    expect((undeclared.body as { error: string }).error).toBe('connector_tool_undeclared');
    expect(captured.some((entry) => entry.method === 'tools/call')).toBe(false);

    // Public link enabled: anonymous visitors still cannot reach connectors.
    await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/public`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ public: true }),
    });
    const anonymous = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/connectors/call`, {
      method: 'POST',
      body: JSON.stringify({ tool: 'github/search_issues', args: { q: 'x' } }),
    });
    expect(anonymous.status).toBe(401);

    // Agent credentials are refused: connector calls belong to the viewer bridge.
    const minted = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ name: 'connector-agent', scopes: ['curio:read', 'curio:write'] }),
    });
    const token = (minted.body as { token: string }).token;
    const agent = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/connectors/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'github/search_issues', args: { q: 'x' } }),
    });
    expect(agent.status).toBe(403);
    expect(captured.some((entry) => entry.method === 'tools/call')).toBe(false);
  });

  it('probes a connector with tools/list and honours the enabled switch', async () => {
    const captured: CapturedCall[] = [];
    const url = await mockMcpServer(captured, { tools: ['search_issues', 'list_repos'] });
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await sessionFor(harness, 'ops@example.com');
    const connector = await addConnector(harness, ops.cookie, {
      name: 'github',
      url,
      auth_kind: 'none',
      allowed_tools: ['search_issues'],
    });
    const probe = await jsonRequest(harness.app, `/api/v1/admin/connectors/${String(connector.id)}/probe`, {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
    });
    expect(probe.status, JSON.stringify(probe.body)).toBe(200);
    expect((probe.body as { tools: string[] }).tools).toEqual(['search_issues', 'list_repos']);
    expect((probe.body as { server: string }).server).toBe('mock-connector');

    const disabled = await jsonRequest(harness.app, `/api/v1/admin/connectors/${String(connector.id)}`, {
      method: 'PATCH',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disabled.status).toBe(200);
    const publisher = await sessionFor(harness, 'disabled-check@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${publisher.cookie}` },
      body: JSON.stringify({
        type: 'text/html',
        title: 'Disabled connector',
        content: '<div></div>',
        capabilities: ['connectors'],
        connector_tools: ['github/search_issues'],
      }),
    });
    expect(created.status).toBe(422);
    expect((created.body as { error: string }).error).toBe('connector_disabled');
  });

  it('queues HL-2 confirmation when an agent expands connector_tools on a shared artifact', async () => {
    const captured: CapturedCall[] = [];
    const url = await mockMcpServer(captured);
    harness = await createHarness({ env: { CAP_CONNECTORS: 'true', OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await sessionFor(harness, 'ops@example.com');
    await addConnector(harness, ops.cookie, {
      name: 'github',
      url,
      auth_kind: 'none',
      allowed_tools: ['search_issues', 'comment_on_issue'],
    });
    const owner = await sessionFor(harness, 'expand@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        type: 'text/html',
        title: 'Expandable',
        content: '<div></div>',
        capabilities: ['connectors'],
        connector_tools: ['github/search_issues'],
      }),
    });
    const slug = (created.body as { slug: string }).slug;
    const artifact = await harness.repo.findArtifactBySlug(slug);
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact!.id,
      folderId: null,
      principalKind: 'email',
      principal: 'someone@example.com',
      role: 'viewer',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });
    const minted = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ name: 'expander', scopes: ['curio:read', 'curio:write'] }),
    });
    const token = (minted.body as { token: string }).token;
    const update = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        capabilities: ['connectors'],
        connector_tools: ['github/search_issues', 'github/comment_on_issue'],
        parent_version: 1,
      }),
    });
    expect(update.status, JSON.stringify(update.body)).toBe(200);
    expect((update.body as { pending_confirmation?: boolean }).pending_confirmation).toBe(true);
    const pending = await harness.repo.listPendingActionsForUser(owner.userId);
    expect(pending[0]?.kind).toBe('capability');
    expect(JSON.stringify(pending[0]?.payload)).toContain('github/comment_on_issue');
  });
});

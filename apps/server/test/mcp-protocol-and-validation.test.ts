/**
 * Lane-2 MCP regressions (AI-7, AI-8, AC-8).
 *
 * - A JSON body that is valid JSON but not a valid JSON-RPC message answers `-32600`; a
 *   `params` value that is not an object answers `-32602`; only broken JSON is `-32700`.
 * - `resources/*` answers `-32602` for a malformed URI or cursor and the uniform `-32002`
 *   "resource not found" for a missing *or* forbidden artifact (AC-8). A refusal is never
 *   marked `data.retryable`, which is the only thing that tells it apart from the `-32002`
 *   capacity refusal the connector is allowed to replay (PRD AI-15).
 * - Tool input errors point at the argument that is wrong (`curio_fork.artifact`,
 *   `curio_diff.from_version`, an unknown `curio_get` key).
 * - `curio_whoami` needs no scope, so a share-only credential can diagnose itself.
 * - A `parent_version` that was never published names the missing version instead of
 *   pointing at an empty diff.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, mintToken, signIn } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

let messageId = 0;

interface RpcError {
  code: number;
  message: string;
  data?: Record<string, unknown>;
}

interface RpcReply {
  status: number;
  sessionId: string | null;
  body: { result?: Record<string, unknown>; error?: RpcError };
}

/** POST a raw JSON-RPC body (string bodies exercise JSON syntax errors). */
async function postMcp(
  h: Harness,
  token: string,
  body: unknown,
  sessionId?: string,
): Promise<RpcReply> {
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
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
  const text = await res.text();
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id'),
    body: text ? (JSON.parse(text) as RpcReply['body']) : {},
  };
}

async function rpc(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<RpcReply> {
  messageId += 1;
  return postMcp(h, token, { jsonrpc: '2.0', id: messageId, method, params }, sessionId);
}

async function openSession(h: Harness, token: string, clientName = 'protocol-agent'): Promise<string> {
  const init = await rpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: clientName, version: '1.0.0' },
  });
  expect(init.status, JSON.stringify(init.body)).toBe(200);
  const sessionId = init.sessionId;
  expect(sessionId).toBeTruthy();
  await postMcp(h, token, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId ?? undefined);
  return sessionId as string;
}

interface ToolOutcome {
  isError: boolean;
  data: Record<string, unknown>;
}

async function callTool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolOutcome> {
  const response = await rpc(h, token, 'tools/call', { name, arguments: args }, sessionId);
  const result = response.body.result as
    | { structuredContent?: Record<string, unknown>; isError?: boolean }
    | undefined;
  return { isError: result?.isError === true, data: result?.structuredContent ?? {} };
}

function issueList(data: Record<string, unknown>): { path: (string | number)[]; message: string; code: string }[] {
  return (data.issues ?? []) as { path: (string | number)[]; message: string; code: string }[];
}

describe('JSON-RPC envelope vs JSON syntax errors', () => {
  it('answers -32700 only for broken JSON and -32600/-32602 for invalid messages', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'envelope@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read']);

    const syntax = await postMcp(harness, token, '{not json');
    expect(syntax.status).toBe(400);
    expect(syntax.body.error).toMatchObject({ code: -32700 });

    for (const body of [
      { id: 1, method: 'tools/list', params: {} },
      { jsonrpc: '1.0', id: 1, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 1 },
      ['not an object'],
      [],
    ]) {
      const reply = await postMcp(harness, token, body);
      expect(reply.status, JSON.stringify(body)).toBe(400);
      expect(reply.body.error?.code, JSON.stringify(body)).toBe(-32600);
    }

    for (const params of ['not-an-object', [1, 2], null]) {
      const reply = await postMcp(harness, token, { jsonrpc: '2.0', id: 1, method: 'tools/list', params });
      expect(reply.status, JSON.stringify(params)).toBe(400);
      expect(reply.body.error?.code, JSON.stringify(params)).toBe(-32602);
      expect(reply.body.error?.message).toContain('params');
    }

    // A well-formed request is still served.
    const valid = await postMcp(harness, token, {
      jsonrpc: '2.0',
      id: 99,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ok', version: '1' } },
    });
    expect(valid.status).toBe(200);
    expect(valid.body.result).toBeTruthy();
  });
});

describe('resources/* JSON-RPC error codes', () => {
  it('separates invalid params from the uniform not-found answer', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'resources-owner@example.com');
    const stranger = await signIn(harness, 'resources-stranger@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const sessionId = await openSession(harness, token);

    const missing = await rpc(harness, token, 'resources/read', { uri: 'curio://no-such-artifact' }, sessionId);
    expect(missing.body.error?.code).toBe(-32002);

    const strangerToken = await mintToken(harness, stranger.userId, ['curio:read']);
    const strangerSession = await openSession(harness, strangerToken);
    const forbidden = await rpc(
      harness,
      strangerToken,
      'resources/read',
      { uri: `curio://${artifact.slug}` },
      strangerSession,
    );
    expect(forbidden.body.error?.code).toBe(-32002);
    // AC-8: a missing artifact and a forbidden one are byte-identical answers.
    expect(missing.body.error?.message).toBe(forbidden.body.error?.message);
    expect(missing.body.error?.message).toContain('Resource not found or you do not have access to it.');
    expect(missing.body.error?.message).not.toContain(artifact.slug);

    for (const uri of [
      `https://curio.example.com/r/${artifact.slug}`,
      `curio://${artifact.slug}?version=1`,
      `curio://${artifact.slug}/files/missing.txt`,
    ]) {
      const reply = await rpc(harness, token, 'resources/read', { uri }, sessionId);
      // A malformed URI is invalid params; a nonexistent bundle file is not-found.
      expect(reply.body.error?.code, uri).toBe(uri.includes('missing.txt') ? -32002 : -32602);
    }

    const badCursor = await rpc(harness, token, 'resources/list', { cursor: 'not-a-real-cursor' }, sessionId);
    expect(badCursor.body.error?.code).toBe(-32602);
    expect(badCursor.body.error?.message).toContain('cursor');

    const badSubscribe = await rpc(
      harness,
      token,
      'resources/subscribe',
      { uri: 'https://example.com/elsewhere' },
      sessionId,
    );
    expect(badSubscribe.body.error?.code).toBe(-32602);

    // A denied subscribe is the same definitive not-found answer as a denied read: `-32002` is
    // both the specification's "resource not found" and the capacity refusal the connector may
    // replay, so the two are told apart by `data.retryable` alone (PRD AI-15). A revoked grant
    // must never carry the flag, or the connector would replay the URI forever.
    const deniedSubscribe = await rpc(
      harness,
      strangerToken,
      'resources/subscribe',
      { uri: `curio://${artifact.slug}` },
      strangerSession,
    );
    expect(deniedSubscribe.body.error?.code).toBe(-32002);
    expect(deniedSubscribe.body.error?.message).toBe(missing.body.error?.message);
    expect(deniedSubscribe.body.error?.data?.retryable).not.toBe(true);
  });
});

describe('tool argument errors name the offending field', () => {
  it('reports a missing curio_fork artifact at path ["artifact"]', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'fork-args@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openSession(harness, token);

    const fork = await callTool(harness, token, sessionId, 'curio_fork', {});
    expect(fork.isError).toBe(true);
    expect(fork.data.error).toBe('validation_error');
    expect(issueList(fork.data)[0]).toMatchObject({ path: ['artifact'], message: 'Required' });
  });

  it('rejects a backwards curio_diff instead of diffing backwards', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'diff-order@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openSession(harness, token);

    const backwards = await callTool(harness, token, sessionId, 'curio_diff', {
      artifact: artifact.slug,
      from_version: 2,
      to_version: 1,
    });
    expect(backwards.isError).toBe(true);
    expect(backwards.data.error).toBe('validation_error');
    expect(String(backwards.data.message)).toContain('from_version must be <= to_version');
    expect(issueList(backwards.data)[0]).toMatchObject({ path: ['from_version'] });
  });

  it('rejects an unknown curio_get option instead of silently ignoring it', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'get-typo@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const sessionId = await openSession(harness, token);

    const typo = await callTool(harness, token, sessionId, 'curio_get', {
      artifact: artifact.slug,
      include_comment: true,
    });
    expect(typo.isError).toBe(true);
    expect(typo.data.error).toBe('validation_error');
    expect(issueList(typo.data)).toContainEqual(
      expect.objectContaining({ code: 'unrecognized_keys', keys: ['include_comment'] }),
    );

    // The documented legacy aliases still parse.
    const legacy = await callTool(harness, token, sessionId, 'curio_get', {
      artifact: artifact.slug,
      include_manifest: true,
    });
    expect(legacy.isError, JSON.stringify(legacy.data)).toBe(false);
  });
});

describe('curio_whoami is scope-free', () => {
  it('is discovered and callable with a share-only credential', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'whoami-share@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:share']);
    const sessionId = await openSession(harness, token);

    const list = await rpc(harness, token, 'tools/list', {}, sessionId);
    const names = ((list.body.result as { tools: { name: string }[] }).tools ?? []).map((tool) => tool.name);
    expect(names).toContain('curio_whoami');
    expect(names).not.toContain('curio_get');
    expect(names).not.toContain('curio_create');

    const whoami = await callTool(harness, token, sessionId, 'curio_whoami');
    expect(whoami.isError, JSON.stringify(whoami.data)).toBe(false);
    expect(whoami.data.token).toMatchObject({ scopes: ['curio:share'] });
    expect(whoami.data.tools_visible).toContain('curio_whoami');
    expect(whoami.data.tools_visible).not.toContain('curio_get');
  });
});

describe('version_conflict for an unpublished parent_version', () => {
  it('names the missing version instead of pointing at an empty diff', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'conflict-missing-parent@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openSession(harness, token);

    const conflict = await callTool(harness, token, sessionId, 'curio_update', {
      artifact: artifact.slug,
      content: '# from nowhere\n',
      parent_version: 99,
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.data).toMatchObject({
      error: 'version_conflict',
      current_version: 1,
      parent_version: 99,
      diff: '',
    });
    expect(String(conflict.data.message)).toContain('parent_version 99 does not exist');
    expect(String(conflict.data.message)).not.toContain('Rebase using the diff below');
  });
});

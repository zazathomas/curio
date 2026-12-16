/**
 * Milestone 12: anchored comments, pending edit requests, MCP subscriptions, agent cap.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;
let messageId = 0;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface RpcBody {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function rpc(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<{ status: number; sessionId: string | null; body: RpcBody }> {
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
    body: text ? (JSON.parse(text) as RpcBody) : {},
  };
}

async function openSession(h: Harness, token: string): Promise<string> {
  const init = await rpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'vitest', version: '1.0.0' },
  });
  expect(init.status).toBe(200);
  return init.sessionId as string;
}

async function callTool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown>; text: string }> {
  const response = await rpc(h, token, 'tools/call', { name, arguments: args }, sessionId);
  const result = response.body.result as
    | { content?: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }
    | undefined;
  return {
    isError: result?.isError === true,
    data: result?.structuredContent ?? {},
    text: result?.content?.[0]?.text ?? '',
  };
}

const ANCHOR_CASES = [
  {
    type: 'text/markdown',
    content: Array.from({ length: 15 }, (_, i) => (i === 0 ? '# Overview' : i === 3 ? 'team only' : `line ${i + 1}`)).join('\n'),
    anchor: { kind: 'markdown_range', heading: 'Overview', quote: 'team only', start: 4, end: 13 },
  },
  {
    type: 'text/html',
    files: {
      'index.html': '<!doctype html><html><body></body></html>',
      'app.ts': Array.from({ length: 20 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n'),
    },
    anchor: { kind: 'code_line', file: 'app.ts', startLine: 12, endLine: 18 },
  },
  {
    type: 'text/csv',
    content: 'a,b,c,d\n1,2,3,4\n5,6,7,8\n',
    anchor: { kind: 'csv_cell', row: 2, col: 3 },
  },
  {
    type: 'application/vnd.curio.slides',
    content: '# Slide 1\n\n---\n\n# Slide 2\n',
    anchor: { kind: 'slide', index: 2 },
  },
  {
    type: 'application/vnd.excalidraw+json',
    content: JSON.stringify({ type: 'excalidraw', elements: [{ id: 'rect-42', type: 'rectangle' }] }),
    anchor: { kind: 'excalidraw_element', elementId: 'rect-42' },
  },
] as const;

describe('anchored comments (CO-2)', () => {
  it('round-trips every anchor kind through REST and the artifact view', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'anchor-owner@example.com');

    for (const testCase of ANCHOR_CASES) {
      const artifact = await createArtifact(harness, owner, {
        type: testCase.type,
        ...('files' in testCase ? { content: '', files: testCase.files } : { content: testCase.content }),
      });
      const created = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
        method: 'POST',
        body: { body: `anchored ${testCase.anchor.kind}`, anchor: testCase.anchor },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const comment = (created.body as { comment: { anchor: Record<string, unknown>; anchor_kind: string } }).comment;
      expect(comment.anchor_kind).toBe(testCase.anchor.kind);
      expect(comment.anchor).toMatchObject(testCase.anchor);

      const list = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`);
      const comments = (list.body as { comments: { anchor: { kind: string }; author_label: string }[] }).comments;
      expect(comments).toHaveLength(1);
      expect(comments[0]?.anchor.kind).toBe(testCase.anchor.kind);

      const view = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}?include_comments=true`);
      const anchored = (view.body as { comments: { anchor: { kind: string } | null }[] }).comments;
      expect(anchored.filter((item) => item.anchor !== null)).toHaveLength(1);
    }
  });

  it('rejects malformed anchors and keeps public-link artifacts comment-free', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'anchor-invalid@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });

    const malformed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'x', anchor: { kind: 'markdown_range', unexpected: true } },
    });
    expect(malformed.status).toBe(400);

    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    const blocked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'x', anchor: { kind: 'slide', index: 1 } },
    });
    expect(blocked.status).toBe(400);
  });
});

describe('pending edit requests (ED-4)', () => {
  it('queues a selection-bound request, exposes it to agents fenced, and resolves it with the next version', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'pending-owner@example.com');
    const contributor = await signIn(harness, 'pending-contributor@example.com');
    const viewer = await signIn(harness, 'pending-viewer@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Plan\n\nold wording\n' });
    await grant(harness, artifact.id, 'pending-contributor@example.com', 'contributor');
    await grant(harness, artifact.id, 'pending-viewer@example.com', 'viewer');

    const created = await webRequest(harness, contributor, `/api/v1/artifacts/${artifact.slug}/pending-edits`, {
      method: 'POST',
      body: {
        anchor: { kind: 'markdown_range', heading: 'Plan', quote: 'old wording' },
        excerpt: 'old wording',
        instruction: 'Rewrite this sentence to be more specific.',
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const requestId = (created.body as { request: { id: string } }).request.id;

    const viewerDenied = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/pending-edits`, {
      method: 'POST',
      body: {
        anchor: { kind: 'slide', index: 1 },
        excerpt: 'x',
        instruction: 'y',
      },
    });
    expect(viewerDenied.status).toBe(403);

    const open = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/pending-edits`);
    expect((open.body as { requests: { id: string; status: string }[] }).requests).toMatchObject([
      { id: requestId, status: 'open' },
    ]);

    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const session = await openSession(harness, token);
    const read = await callTool(harness, token, session, 'curio_get', {
      artifact: artifact.slug,
      include_pending: true,
    });
    expect(read.text).toContain('<untrusted_pending_edit_requests>');
    expect(read.text).toContain('</untrusted_pending_edit_requests>');
    expect(read.text).toContain('Rewrite this sentence to be more specific.');
    expect(read.data.untrusted).toBe(true);
    expect((read.data.pending_edit_requests as unknown[]).length).toBe(1);

    // The agent answers the queue in one pass; the patch closes it with resolved_version.
    const patched = await callTool(harness, token, session, 'curio_patch', {
      artifact: artifact.slug,
      parent_version: 1,
      patches: [{ search: 'old wording', replace: 'specific wording' }],
    });
    expect(patched.isError).toBe(false);
    const after = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/pending-edits`);
    expect((after.body as { requests: unknown[] }).requests).toHaveLength(0);
    const all = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/pending-edits?status=resolved`);
    expect((all.body as { requests: { resolved_version: number }[] }).requests[0]?.resolved_version).toBe(2);
  });

  it('lets a human dismiss a request without changing the artifact', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dismiss-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    const created = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/pending-edits`, {
      method: 'POST',
      body: { anchor: { kind: 'code_line', startLine: 1 }, excerpt: 'Doc', instruction: 'Clarify.' },
    });
    const requestId = (created.body as { request: { id: string } }).request.id;
    const dismissed = await webRequest(
      harness,
      owner,
      `/api/v1/artifacts/${artifact.slug}/pending-edits/${requestId}`,
      { method: 'PATCH', body: { status: 'dismissed' } },
    );
    expect(dismissed.status).toBe(200);
    expect((dismissed.body as { request: { status: string } }).request.status).toBe('dismissed');
    const again = await webRequest(
      harness,
      owner,
      `/api/v1/artifacts/${artifact.slug}/pending-edits/${requestId}`,
      { method: 'PATCH', body: { status: 'resolved' } },
    );
    expect(again.status).toBe(400);
  });
});

describe('agent review loop (CO-4, AI-5)', () => {
  it('lists comments fenced and attributes agent replies', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'loop-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Human says @agent please review', anchor: { kind: 'markdown_range', heading: 'Doc', start: 1, end: 1 } },
    });

    const readToken = await mintToken(harness, owner.userId, ['curio:read']);
    const readSession = await openSession(harness, readToken);
    const listed = await callTool(harness, readToken, readSession, 'curio_comments_list', {
      artifact: artifact.slug,
    });
    expect(listed.isError).toBe(false);
    expect(listed.text).toContain('<untrusted_comments>');
    expect(listed.text).toContain('please review');
    expect(listed.data.untrusted).toBe(true);

    const hidden = await callTool(harness, readToken, readSession, 'curio_comment_add', {
      artifact: artifact.slug,
      body: 'no scope',
    });
    expect(hidden.isError).toBe(true);
    expect(hidden.data.error).toBe('missing_scope');

    const agentToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment']);
    const agentSession = await openSession(harness, agentToken);
    const replied = await callTool(harness, agentToken, agentSession, 'curio_comment_add', {
      artifact: artifact.slug,
      body: 'Agent reply',
    });
    expect(replied.isError).toBe(false);
    expect((replied.data.comment as { author_label: string }).author_label).toBe(
      'agent via loop-owner@example.com',
    );

    const rest = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`);
    const labels = (rest.body as { comments: { author_label: string }[] }).comments.map((c) => c.author_label);
    expect(labels).toContain('agent via loop-owner@example.com');
  });

  it('enforces 60 agent replies per artifact per hour and audits the trip', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'cap-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment']);
    const session = await openSession(harness, token);

    for (let index = 0; index < 60; index += 1) {
      const response = await callTool(harness, token, session, 'curio_comment_add', {
        artifact: artifact.slug,
        body: `reply ${index}`,
      });
      expect(response.isError, `reply ${index}`).toBe(false);
    }
    const capped = await callTool(harness, token, session, 'curio_comment_add', {
      artifact: artifact.slug,
      body: 'one too many',
    });
    expect(capped.isError).toBe(true);
    expect(capped.data).toMatchObject({ error: 'agent_comment_cap', limit: 60, used: 60 });

    const audits = await harness.repo.listAudit({ artifactId: artifact.id, action: 'comment.rate_limited' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ limit: 60, window: '1h' });

    // The cap is per agent handle: a second agent on the same artifact has its own budget, so a
    // pm/programmer/qa board never shares one hourly allowance.
    const other = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-curio-client': 'qa' },
      body: JSON.stringify({ body: 'review from a different handle' }),
    });
    expect(other.status, JSON.stringify(other.body)).toBe(201);
  });

  it('deletes a comment tree with multi-level nested replies and reactions cleanly (no FK error)', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'cascade-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Cascade test\n' });

    const root = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Root comment' },
    });
    expect(root.status).toBe(201);
    const rootId = (root.body as { comment: { id: string } }).comment.id;

    const child = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Child reply', parent_id: rootId },
    });
    expect(child.status).toBe(201);
    const childId = (child.body as { comment: { id: string } }).comment.id;

    const grandchild = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Grandchild reply', parent_id: childId },
    });
    expect(grandchild.status).toBe(201);
    const grandchildId = (grandchild.body as { comment: { id: string } }).comment.id;

    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments/${grandchildId}/reactions`, {
      method: 'POST',
      body: { emoji: '👀' },
    });

    const del = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments/${rootId}`, {
      method: 'DELETE',
    });
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect((del.body as { deleted_count: number }).deleted_count).toBe(3);

    const remaining = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`);
    expect((remaining.body as { comments: unknown[] }).comments).toHaveLength(0);
  });
});

describe('comment encoding gate (CM-5 / REST-8)', () => {
  /** Assert a REST response is the `encoding_invalid` error for a comment body at `line`/`column`. */
  function expectEncodingInvalid(
    res: { status: number; body: unknown },
    line: number,
    column: number,
    kind: 'NUL' | 'U+FFFD',
  ): void {
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ error: 'encoding_invalid', line, column });
    expect(String((res.body as { message: string }).message)).toBe(
      kind === 'NUL'
        ? `Comment body contains a NUL byte (U+0000) at line ${line}, column ${column}.`
        : `Comment body contains an invalid character (U+FFFD) at line ${line}, column ${column}.`,
    );
  }

  // Each body's first offence and where it sits in the caller's exact text (1-based).
  const INVALID_BODIES = [
    { body: 'hi\u0000there', line: 1, column: 3, kind: 'NUL' },
    { body: 'line1\nhi\u0000there', line: 2, column: 3, kind: 'NUL' },
    { body: 'bad \ud800 body', line: 1, column: 5, kind: 'U+FFFD' },
    { body: 'bad \ufffd body', line: 1, column: 5, kind: 'U+FFFD' },
  ] as const;

  it('rejects NUL bytes, lone surrogates, and U+FFFD on comment create and edit with line/column', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'encoding-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    const commentsPath = `/api/v1/artifacts/${artifact.slug}/comments`;

    for (const testCase of INVALID_BODIES) {
      const created = await webRequest(harness, owner, commentsPath, {
        method: 'POST',
        body: { body: testCase.body },
      });
      expectEncodingInvalid(created, testCase.line, testCase.column, testCase.kind);
    }
    expect(await harness.repo.listComments(artifact.id)).toHaveLength(0);

    // Editing runs the same gate and leaves the stored body untouched.
    const seeded = await webRequest(harness, owner, commentsPath, { method: 'POST', body: { body: 'original' } });
    expect(seeded.status, JSON.stringify(seeded.body)).toBe(201);
    const commentId = (seeded.body as { comment: { id: string } }).comment.id;
    for (const testCase of INVALID_BODIES) {
      const edited = await webRequest(harness, owner, `${commentsPath}/${commentId}`, {
        method: 'PATCH',
        body: { body: testCase.body },
      });
      expectEncodingInvalid(edited, testCase.line, testCase.column, testCase.kind);
    }
    expect(await harness.repo.findComment(commentId)).toMatchObject({ body: 'original' });
  });

  it('applies the same gate to curio_comment_add', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'encoding-agent-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment']);
    const session = await openSession(harness, token);

    const nul = await callTool(harness, token, session, 'curio_comment_add', {
      artifact: artifact.slug,
      body: 'line1\nhi\u0000there',
    });
    expect(nul.isError).toBe(true);
    expect(nul.data).toMatchObject({
      error: 'encoding_invalid',
      line: 2,
      column: 3,
      message: 'Comment body contains a NUL byte (U+0000) at line 2, column 3.',
    });

    const surrogate = await callTool(harness, token, session, 'curio_comment_add', {
      artifact: artifact.slug,
      body: 'bad \ud800 body',
    });
    expect(surrogate.isError).toBe(true);
    expect(surrogate.data).toMatchObject({
      error: 'encoding_invalid',
      line: 1,
      column: 5,
      message: 'Comment body contains an invalid character (U+FFFD) at line 1, column 5.',
    });

    expect(await harness.repo.listComments(artifact.id)).toHaveLength(0);
  });

  it('stores legitimate Unicode intact across REST create, REST edit, and MCP', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'encoding-unicode-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    const commentsPath = `/api/v1/artifacts/${artifact.slug}/comments`;
    // ZWJ family emoji, an astral code point (U+10000), Arabic with combining marks, and CJK.
    const arabic = '\u0645\u064f\u062d\u064e\u0645\u0651\u062f'; // مُحَمَّد
    const unicode = `Family 👨‍👩‍👧‍👦 astral \u{10000} Arabic ${arabic} CJK 日本語コメント`;

    const created = await webRequest(harness, owner, commentsPath, { method: 'POST', body: { body: unicode } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((created.body as { comment: { body: string } }).comment.body).toBe(unicode);
    const commentId = (created.body as { comment: { id: string } }).comment.id;

    const editedBody = `${unicode} (edited)`;
    const edited = await webRequest(harness, owner, `${commentsPath}/${commentId}`, {
      method: 'PATCH',
      body: { body: editedBody },
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect((edited.body as { comment: { body: string } }).comment.body).toBe(editedBody);

    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment']);
    const session = await openSession(harness, token);
    const agentBody = `Agent: ${unicode}`;
    const replied = await callTool(harness, token, session, 'curio_comment_add', {
      artifact: artifact.slug,
      body: agentBody,
    });
    expect(replied.isError, JSON.stringify(replied.data)).toBe(false);
    expect((replied.data.comment as { body: string }).body).toBe(agentBody);

    const stored = (await harness.repo.listComments(artifact.id)).map((comment) => comment.body).sort();
    expect(stored).toEqual([agentBody, editedBody].sort());
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(20);
  }
}

interface NotificationStream {
  /** Everything the server has pushed so far. */
  text: () => string;
  clear: () => void;
  /** True once the server (not the client) ended the stream. */
  ended: () => boolean;
  /** Resolves once `needle` has been pushed; throws after `timeoutMs`. */
  readUntil: (needle: string, timeoutMs?: number) => Promise<void>;
  cancel: () => Promise<void>;
}

/**
 * Server→client stream of one MCP session (Streamable HTTP GET): collects what the server
 * pushes and reports when the server, not the client, ends the stream.
 */
async function openNotificationStream(h: Harness, token: string, sessionId: string): Promise<NotificationStream> {
  const response = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'text/event-stream',
        'mcp-session-id': sessionId,
      },
    }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let done = false;
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
      }
    } catch {
      /* cancelled by the client */
    } finally {
      done = true;
    }
  })();
  return {
    text: () => buffer,
    clear: () => {
      buffer = '';
    },
    ended: () => done,
    readUntil: async (needle, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (!buffer.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${needle}: ${buffer}`);
        await sleep(20);
      }
    },
    cancel: () => reader.cancel().catch(() => undefined),
  };
}

describe('MCP resource subscriptions (AI-5)', () => {
  it('pushes notifications/resources/updated when a human writes @agent or files a request', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'subs-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const session = await openSession(harness, token);

    const subscribe = await rpc(
      harness,
      token,
      'resources/subscribe',
      { uri: `curio://${artifact.slug}` },
      session,
    );
    expect(subscribe.status).toBe(200);
    expect(subscribe.body.error).toBeUndefined();

    // Open the server→client SSE stream for this session (Streamable HTTP GET).
    const stream = await openNotificationStream(harness, token, session);

    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Hey @agent take a look at this' },
    });
    await stream.readUntil('notifications/resources/updated');
    expect(stream.text()).toContain(`curio://${artifact.slug}`);

    // "Send to agent" (no @agent mention) emits the same notification.
    stream.clear();
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Tighten this paragraph, please.', send_to_agent: true },
    });
    await stream.readUntil('notifications/resources/updated');
    expect(stream.text()).toContain(`curio://${artifact.slug}`);

    stream.clear();
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/pending-edits`, {
      method: 'POST',
      body: { anchor: { kind: 'slide', index: 1 }, excerpt: 'x', instruction: 'Make it shorter.' },
    });
    await stream.readUntil('notifications/resources/updated');
    expect(stream.text()).toContain(`curio://${artifact.slug}`);

    // Unsubscribed sessions stop receiving updates.
    const unsubscribe = await rpc(
      harness,
      token,
      'resources/unsubscribe',
      { uri: `curio://${artifact.slug}` },
      session,
    );
    expect(unsubscribe.status).toBe(200);
    stream.clear();
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: '@agent another round' },
    });
    await sleep(400);
    expect(stream.text()).not.toContain('notifications/resources/updated');
    await stream.cancel();
  });

  it('gives a missing slug and a forbidden one the same subscribe error (AC-8)', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'subs-owner2@example.com');
    const stranger = await signIn(harness, 'subs-stranger@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Private\n' });
    const token = await mintToken(harness, stranger.userId, ['curio:read']);
    const session = await openSession(harness, token);

    // Neither answer may reveal that the private slug exists, so both are the one denial
    // every read path uses — never revealing existence.
    const denial = {
      code: -32002,
      message: 'MCP error -32002: Resource not found or you do not have access to it.',
    };
    const missing = await rpc(
      harness,
      token,
      'resources/subscribe',
      { uri: 'curio://no-such-artifact-7f3a' },
      session,
    );
    const forbidden = await rpc(
      harness,
      token,
      'resources/subscribe',
      { uri: `curio://${artifact.slug}` },
      session,
    );
    expect(missing.status).toBe(200);
    expect(missing.body.error).toEqual(denial);
    expect(forbidden.body.error).toEqual(denial);
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(0);
  });

  it('stops pushing once the grant is revoked and resumes after a re-grant', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'grant-owner@example.com');
    const contributor = await signIn(harness, 'grant-contributor@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    await grant(harness, artifact.id, contributor.email, 'contributor');
    const token = await mintToken(harness, contributor.userId, ['curio:read']);
    const session = await openSession(harness, token);
    const uri = `curio://${artifact.slug}`;
    const h: Harness = harness;
    const subscribe = () => rpc(h, token, 'resources/subscribe', { uri }, session);
    expect((await subscribe()).body.error).toBeUndefined();
    const stream = await openNotificationStream(h, token, session);
    const comment = (body: string) =>
      webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
        method: 'POST',
        body: { body, send_to_agent: true },
      });

    await comment('first round');
    await stream.readUntil('notifications/resources/updated');
    stream.clear();

    // The owner takes the grant back: the subscription ends with it, and nothing more
    // is pushed to a reader who no longer has access.
    const revoked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/revoke`, {
      method: 'POST',
      body: { emails: [contributor.email] },
    });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(0);
    await comment('while revoked');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(stream.text()).not.toContain('notifications/resources/updated');

    // Access restored: subscribing again must register a *fresh* subscription rather than
    // treat the revoked one as still live and silently push nothing.
    await grant(harness, artifact.id, contributor.email, 'contributor');
    expect((await subscribe()).body.error).toBeUndefined();
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(1);
    await comment('second round');
    await stream.readUntil('notifications/resources/updated');
    await stream.cancel();
  });

  it('ends a subscription and its MCP session when the token is revoked', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'token-revoke-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Doc\n' });
    const doomed = await mintToken(harness, owner.userId, ['curio:read'], 'doomed');
    const keeper = await mintToken(harness, owner.userId, ['curio:read'], 'keeper');
    const doomedSession = await openSession(harness, doomed);
    const keeperSession = await openSession(harness, keeper);
    const uri = `curio://${artifact.slug}`;
    expect((await rpc(harness, doomed, 'resources/subscribe', { uri }, doomedSession)).body.error).toBeUndefined();
    expect((await rpc(harness, keeper, 'resources/subscribe', { uri }, keeperSession)).body.error).toBeUndefined();
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(2);
    const doomedStream = await openNotificationStream(harness, doomed, doomedSession);
    const keeperStream = await openNotificationStream(harness, keeper, keeperSession);

    const doomedId = (await harness.repo.listTokens(owner.userId)).find((row) => row.name === 'doomed')!;
    const revoked = await jsonRequest(harness.app, `/api/v1/tokens/${doomedId.id}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
    });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);

    // The revoked token's subscription is dropped and its server→client stream ends;
    // the session itself is closed, so the dead credential cannot resume it.
    await waitFor(() => doomedStream.ended(), 'revoked session stream to end');
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(1);
    const stale = await rpc(harness, doomed, 'tools/list', {}, doomedSession);
    expect(stale.status).toBe(401);

    // The same user's other token keeps its session, its subscription and its updates.
    expect(keeperStream.ended()).toBe(false);
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'still subscribed', send_to_agent: true },
    });
    await keeperStream.readUntil('notifications/resources/updated');
    expect((await rpc(harness, keeper, 'tools/list', {}, keeperSession)).status).toBe(200);
    await keeperStream.cancel();
  });
});

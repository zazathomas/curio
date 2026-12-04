/**
 * Regression suite: `@mentions` in agent-authored comments.
 *
 * A comment posted with an agent credential (REST bearer token or `curio_comment_add`) must
 * resolve and persist `comment_mentions` rows exactly like a human comment, so the returned
 * view (and `curio_comments_list`) carries a populated `mentions[]` instead of `[]`.
 * Agent-targeting rules stay untouched: `sent_to_agent` is only ever set for `via = "web"`.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';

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

interface Mention {
  principal_kind: string;
  principal: string;
}

interface CommentView {
  id: string;
  author_via: string;
  sent_to_agent: boolean;
  mentions: Mention[];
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

/** Call an MCP tool and return its structured content. */
async function callTool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const response = await rpc(h, token, 'tools/call', { name, arguments: args }, sessionId);
  const result = response.body.result as
    | { structuredContent?: Record<string, unknown>; isError?: boolean }
    | undefined;
  return { isError: result?.isError === true, data: result?.structuredContent ?? {} };
}

/** Post a comment with an agent credential through REST. */
async function agentRestComment(
  h: Harness,
  token: string,
  slug: string,
  body: string,
): Promise<{ status: number; comment: CommentView }> {
  const res = await jsonRequest(h.app, `/api/v1/artifacts/${slug}/comments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'x-curio-client': 'pi-bot' },
    body: JSON.stringify({ body }),
  });
  return { status: res.status, comment: (res.body as { comment: CommentView }).comment };
}

async function setup(): Promise<{
  owner: Session;
  grantee: Session;
  slug: string;
  token: string;
}> {
  harness = await createHarness();
  const owner = await signIn(harness, 'agent-mention-owner@example.com');
  const grantee = await signIn(harness, 'agent-mention-grantee@example.com');
  const artifact = await createArtifact(harness, owner, { title: 'Agent mention doc' });
  await grant(harness, artifact.id, 'agent-mention-grantee@example.com', 'contributor');
  const token = await mintToken(
    harness,
    owner.userId,
    ['curio:read', 'curio:comment'],
    'agent-mentions',
  );
  return { owner, grantee, slug: artifact.slug, token };
}

describe('agent-authored comments resolve @mentions', () => {
  it('stores and returns the mention when an agent token posts @owner@example.com over REST', async () => {
    const { owner, slug, token } = await setup();

    const { status, comment } = await agentRestComment(
      harness!,
      token,
      slug,
      `Thanks for the review. @${owner.email} please confirm the fix lands.`,
    );
    expect(status).toBe(201);

    expect(comment.author_via).toBe('agent');
    expect(comment.sent_to_agent).toBe(false);
    expect(comment.mentions).toEqual([{ principal_kind: 'email', principal: owner.email }]);

    // The row is persisted, not just echoed back in the POST response.
    expect(await harness!.repo.listMentions(comment.id)).toEqual([
      { commentId: comment.id, principalKind: 'email', principal: owner.email },
    ]);
  });

  it('resolves an @mentioned active grantee and ignores principals without access', async () => {
    const { grantee, slug, token } = await setup();
    await signIn(harness!, 'agent-mention-stranger@example.com');

    const { comment } = await agentRestComment(
      harness!,
      token,
      slug,
      `@${grantee.email} can you take a look? (cc @agent-mention-stranger@example.com)`,
    );
    expect(comment.mentions).toEqual([{ principal_kind: 'email', principal: grantee.email }]);
    expect(comment.mentions.map((m) => m.principal)).not.toContain('agent-mention-stranger@example.com');
  });

  it('returns mentions of an agent comment through GET /comments and curio_comments_list', async () => {
    const { owner, grantee, slug, token } = await setup();
    const { comment } = await agentRestComment(
      harness!,
      token,
      slug,
      `@${owner.email} and @${grantee.email}: please review.`,
    );
    expect(comment.mentions.length).toBeGreaterThan(0);

    const listed = await webRequest(harness!, grantee, `/api/v1/artifacts/${slug}/comments`);
    expect(listed.status).toBe(200);
    const view = (listed.body as { comments: CommentView[] }).comments.find((c) => c.id === comment.id);
    expect(view?.author_via).toBe('agent');
    expect(view?.mentions).toEqual(
      expect.arrayContaining([
        { principal_kind: 'email', principal: owner.email },
        { principal_kind: 'email', principal: grantee.email },
      ]),
    );

    const sessionId = await openSession(harness!, token);
    const tool = await callTool(harness!, token, sessionId, 'curio_comments_list', { artifact: slug });
    expect(tool.isError).toBe(false);
    const mcpComments = (tool.data.comments as CommentView[]).filter((c) => c.id === comment.id);
    expect(mcpComments).toHaveLength(1);
    expect(mcpComments[0]?.mentions.map((m) => m.principal).sort()).toEqual(
      [owner.email, grantee.email].sort(),
    );
  });

  it('persists mentions for comments authored through the curio_comment_add MCP tool', async () => {
    const { owner, grantee, slug, token } = await setup();
    const sessionId = await openSession(harness!, token);

    const tool = await callTool(harness!, token, sessionId, 'curio_comment_add', {
      artifact: slug,
      body: `Draft updated. @${grantee.email} please verify, and @${owner.email} FYI.`,
    });
    expect(tool.isError, JSON.stringify(tool.data)).toBe(false);
    const comment = tool.data.comment as CommentView;
    expect(comment.author_via).toBe('agent');
    expect(comment.sent_to_agent).toBe(false);
    expect(comment.mentions.map((m) => m.principal).sort()).toEqual(
      [owner.email, grantee.email].sort(),
    );
    expect((await harness!.repo.listMentions(comment.id)).length).toBe(2);
  });

  it('keeps agent targeting unchanged: an agent reply never sets sent_to_agent', async () => {
    const { slug, token } = await setup();
    const { comment } = await agentRestComment(
      harness!,
      token,
      slug,
      '@agent @pi please pick this up.',
    );
    expect(comment.author_via).toBe('agent');
    expect(comment.sent_to_agent).toBe(false);
    // Generic handles that match no principal resolve to nothing, as for human comments.
    expect(comment.mentions).toEqual([]);
    expect(await harness!.repo.listMentions(comment.id)).toEqual([]);
  });

  it('re-resolves mentions when an agent edits its own comment body', async () => {
    const { owner, grantee, slug, token } = await setup();
    const { comment } = await agentRestComment(harness!, token, slug, 'Posted for review.');
    expect(comment.mentions).toEqual([]);

    const edited = await jsonRequest(harness!.app, `/api/v1/artifacts/${slug}/comments/${comment.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'x-curio-client': 'pi-bot' },
      body: JSON.stringify({ body: `Updated. @${owner.email} and @${grantee.email} please look.` }),
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const view = (edited.body as { comment: CommentView }).comment;
    expect(view.mentions.map((m) => m.principal).sort()).toEqual([owner.email, grantee.email].sort());
    expect((await harness!.repo.listMentions(comment.id)).length).toBe(2);

    // Removing a mention drops its row instead of leaving a stale principal behind.
    const trimmed = await jsonRequest(harness!.app, `/api/v1/artifacts/${slug}/comments/${comment.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'x-curio-client': 'pi-bot' },
      body: JSON.stringify({ body: `Thanks @${owner.email}.` }),
    });
    expect(trimmed.status).toBe(200);
    expect(((trimmed.body as { comment: CommentView }).comment).mentions).toEqual([
      { principal_kind: 'email', principal: owner.email },
    ]);
    expect(await harness!.repo.listMentions(comment.id)).toEqual([
      { commentId: comment.id, principalKind: 'email', principal: owner.email },
    ]);

    // One `comment.mentioned` audit entry (flagged as an edit); nobody newly addressed later.
    const audit = await harness!.repo.listAudit({ action: 'comment.mentioned' });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actorType).toBe('agent');
    expect(audit[0]?.details).toMatchObject({ comment_id: comment.id, count: 2, edited: true });
  });

  it('records a comment.mentioned audit entry for agent-authored mentions without the body', async () => {
    const { owner, slug, token } = await setup();
    const { comment } = await agentRestComment(harness!, token, slug, `@${owner.email} done.`);
    expect(comment.mentions).toHaveLength(1);

    const audit = await harness!.repo.listAudit({ action: 'comment.mentioned' });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain('done.');
  });
});

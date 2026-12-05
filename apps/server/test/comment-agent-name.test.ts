/**
 * Structured `comments.agent_name` persistence and ephemeral `POST /api/v1/agents/progress`
 * SSE fanout (P1 Always-On Agent Daemon upgrades), including supervisor-equivalent targeting.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { BrokerEvent } from '../src/services/broker.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface CommentResponse {
  id: string;
  author_via: string;
  agent_name: string | null;
  body: string;
}

describe('structured comments.agent_name', () => {
  it('persists agent_name for agent comments and null for human comments across all views', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'agent-attr@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Review doc\n' });
    const token = await mintToken(
      harness,
      owner.userId,
      ['curio:read', 'curio:comment'],
      'claude-ui',
    );

    // 1. Human comment -> agent_name is null.
    const humanRes = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: '@pi-sec please review this' },
    });
    expect(humanRes.status, JSON.stringify(humanRes.body)).toBe(201);
    const humanComment = (humanRes.body as { comment: CommentResponse }).comment;
    expect(humanComment.author_via).toBe('web');
    expect(humanComment.agent_name).toBeNull();

    // 2. Agent comment with explicit X-Curio-Client header -> records header value.
    const namedAgentRes = await jsonRequest(
      harness.app,
      `/api/v1/artifacts/${artifact.slug}/comments`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-curio-client': 'pi-sec',
        },
        body: JSON.stringify({ body: 'Looks clean after CSP audit.', parent_id: humanComment.id }),
      },
    );
    expect(namedAgentRes.status, JSON.stringify(namedAgentRes.body)).toBe(201);
    const namedAgentComment = (namedAgentRes.body as { comment: CommentResponse }).comment;
    expect(namedAgentComment.author_via).toBe('agent');
    expect(namedAgentComment.agent_name).toBe('pi-sec');

    // 3. Agent comment without X-Curio-Client header -> falls back to token name.
    const tokenNamedRes = await jsonRequest(
      harness.app,
      `/api/v1/artifacts/${artifact.slug}/comments`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ body: 'UI spacing updated.', parent_id: humanComment.id }),
      },
    );
    expect(tokenNamedRes.status, JSON.stringify(tokenNamedRes.body)).toBe(201);
    const tokenNamedComment = (tokenNamedRes.body as { comment: CommentResponse }).comment;
    expect(tokenNamedComment.author_via).toBe('agent');
    expect(tokenNamedComment.agent_name).toBe('claude-ui');

    // Verify GET /comments returns structured agent_name.
    const listRes = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`);
    expect(listRes.status).toBe(200);
    const listed = (listRes.body as { comments: CommentResponse[] }).comments;
    expect(listed.map((c) => ({ via: c.author_via, agent_name: c.agent_name }))).toEqual([
      { via: 'web', agent_name: null },
      { via: 'agent', agent_name: 'pi-sec' },
      { via: 'agent', agent_name: 'claude-ui' },
    ]);

    // Verify GET /api/v1/artifacts/:slug?include_comments=true exposes agent_name too.
    const viewRes = await webRequest(
      harness,
      owner,
      `/api/v1/artifacts/${artifact.slug}?include_comments=true`,
    );
    expect(viewRes.status).toBe(200);
    const viewComments = (viewRes.body as { comments: CommentResponse[] }).comments;
    expect(viewComments.map((c) => ({ via: c.author_via, agent_name: c.agent_name }))).toEqual([
      { via: 'web', agent_name: null },
      { via: 'agent', agent_name: 'pi-sec' },
      { via: 'agent', agent_name: 'claude-ui' },
    ]);
  });
});

describe('ephemeral live progress (POST /api/v1/agents/progress)', () => {
  it('fans out agent_progress over signed-in SSE without writing to DB and excludes public links', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'progress-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Live doc\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment'], 'pi-sec');

    const created = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: '@pi-sec check this' },
    });
    const commentId = (created.body as { comment: { id: string } }).comment.id;

    // Subscribe both a signed-in broker listener and a public-link broker listener.
    const signedInEvents: BrokerEvent[] = [];
    const publicEvents: BrokerEvent[] = [];
    const subSignedIn = harness.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: owner.userId,
      publicLink: false,
      deliver: (event) => signedInEvents.push(event),
    });
    const subPublic = harness.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: null,
      publicLink: true,
      deliver: (event) => publicEvents.push(event),
    });

    // Attach a real SSE stream as the signed-in owner.
    const controller = new AbortController();
    const sseRes = await harness.app.fetch(
      new Request(`${harness.config.baseUrl}/api/artifacts/${artifact.slug}/events`, {
        headers: { cookie: `curio_session=${owner.cookie}` },
        signal: controller.signal,
      }),
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const readUntil = async (needle: string, timeoutMs = 5000): Promise<string> => {
      const deadline = Date.now() + timeoutMs;
      while (!sseBuffer.includes(needle)) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${needle}; buffer=${sseBuffer}`);
        }
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), 100),
          ),
        ]);
        if (chunk.value) sseBuffer += decoder.decode(chunk.value, { stream: true });
      }
      return sseBuffer;
    };

    try {
      await readUntil('event: ready');

      const commentsBefore = await harness.repo.listComments(artifact.id);
      const auditBefore = await harness.repo.listAudit({ artifactId: artifact.id, limit: 100 });

      const progressRes = await jsonRequest(harness.app, '/api/v1/agents/progress', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          slug: artifact.slug,
          comment_id: commentId,
          handle: 'pi-sec',
          phase: 'working',
          detail: 'Running curio_patch',
        }),
      });
      expect(progressRes.status, JSON.stringify(progressRes.body)).toBe(200);
      expect((progressRes.body as { ok: boolean }).ok).toBe(true);

      await readUntil('event: agent_progress');
      expect(sseBuffer).toContain(`"comment_id":"${commentId}"`);
      expect(sseBuffer).toContain('"handle":"pi-sec"');
      expect(sseBuffer).toContain('"phase":"working"');
      expect(sseBuffer).toContain('"detail":"Running curio_patch"');

      expect(signedInEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'agent_progress',
            comment_id: commentId,
            handle: 'pi-sec',
            phase: 'working',
            detail: 'Running curio_patch',
          }),
        ]),
      );
      // Public-link subscribers must never receive agent_progress events.
      expect(publicEvents.some((e) => e.type === 'agent_progress')).toBe(false);

      // Purely ephemeral: no DB writes to comments or audit_log.
      const commentsAfter = await harness.repo.listComments(artifact.id);
      const auditAfter = await harness.repo.listAudit({ artifactId: artifact.id, limit: 100 });
      expect(commentsAfter.length).toBe(commentsBefore.length);
      expect(auditAfter.length).toBe(auditBefore.length);
    } finally {
      controller.abort();
      subSignedIn.unsubscribe();
      subPublic.unsubscribe();
    }
  });

  it('enforces authentication, artifact access, contributor role, and schema validation', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'prog-auth-owner@example.com');
    const viewer = await signIn(harness, 'prog-auth-viewer@example.com');
    const stranger = await signIn(harness, 'prog-auth-stranger@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Secret\n' });
    await grant(harness, artifact.id, viewer.email, 'viewer');

    const viewerToken = await mintToken(harness, viewer.userId, ['curio:read', 'curio:comment'], 'viewer-bot');
    const strangerToken = await mintToken(harness, stranger.userId, ['curio:read', 'curio:comment'], 'stranger-bot');
    const ownerToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment'], 'owner-bot');

    // Unauthenticated -> 401.
    const unauth = await jsonRequest(harness.app, '/api/v1/agents/progress', {
      method: 'POST',
      body: JSON.stringify({ slug: artifact.slug, comment_id: 'c1', handle: 'bot', phase: 'thinking' }),
    });
    expect(unauth.status).toBe(401);

    // Stranger with no grant -> 403.
    const denied = await jsonRequest(harness.app, '/api/v1/agents/progress', {
      method: 'POST',
      headers: { authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({ slug: artifact.slug, comment_id: 'c1', handle: 'bot', phase: 'thinking' }),
    });
    expect(denied.status).toBe(403);

    // Read-only viewer cannot broadcast agent progress -> 403.
    const viewerDenied = await jsonRequest(harness.app, '/api/v1/agents/progress', {
      method: 'POST',
      headers: { authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({ slug: artifact.slug, comment_id: 'c1', handle: 'bot', phase: 'thinking' }),
    });
    expect(viewerDenied.status).toBe(403);

    // Invalid phase / overlong detail -> 400.
    const badPhase = await jsonRequest(harness.app, '/api/v1/agents/progress', {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ slug: artifact.slug, comment_id: 'c1', handle: 'bot', phase: 'sleeping' }),
    });
    expect(badPhase.status).toBe(400);

    const longDetail = await jsonRequest(harness.app, '/api/v1/agents/progress', {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        slug: artifact.slug,
        comment_id: 'c1',
        handle: 'bot',
        phase: 'working',
        detail: 'x'.repeat(161),
      }),
    });
    expect(longDetail.status).toBe(400);
  });
});

/* ----------- agent progress targeting: supervisor-equivalent `shouldAgentHandleComment` ----------- */

interface ProgressBody {
  slug: string;
  comment_id: string;
  handle: string;
  phase: 'thinking' | 'working' | 'done';
  detail?: string;
}

function progressRequest(h: Harness, token: string, body: ProgressBody) {
  return jsonRequest(h.app, '/api/v1/agents/progress', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function humanComment(
  h: Harness,
  session: Session,
  slug: string,
  body: string,
  extra: { parent_id?: string; send_to_agent?: boolean } = {},
): Promise<string> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}/comments`, {
    method: 'POST',
    body: { body, ...extra },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as { comment: { id: string } }).comment.id;
}

/** Agent reply posted with an explicit `X-Curio-Client`, so `agent_name` is persisted. */
async function agentComment(
  h: Harness,
  token: string,
  slug: string,
  clientName: string,
  body: string,
  parentId?: string,
): Promise<string> {
  const res = await jsonRequest(h.app, `/api/v1/artifacts/${slug}/comments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'x-curio-client': clientName },
    body: JSON.stringify({ body, ...(parentId ? { parent_id: parentId } : {}) }),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as { comment: { id: string } }).comment.id;
}

async function heartbeat(h: Harness, token: string, name: string, catchAll: boolean): Promise<void> {
  const res = await jsonRequest(h.app, '/api/v1/agents/heartbeat', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ name, runner: 'pi', catch_all: catchAll }),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** Pre-`agent_name` agent reply: only the `[@handle]` body prefix identifies the author. */
async function insertLegacyAgentComment(
  h: Harness,
  artifactId: string,
  authorId: string,
  body: string,
  parentId: string | null,
): Promise<string> {
  const id = crypto.randomUUID();
  await h.repo.insertComment({
    id,
    artifactId,
    anchorKind: null,
    anchorJson: null,
    version: 1,
    authorId,
    authorVia: 'agent',
    agentName: null,
    parentId,
    body,
    sentToAgent: false,
    createdAt: Date.now(),
    resolvedAt: null,
  });
  return id;
}

/** Comment rows + artifact-scoped audit rows, to prove progress calls never touch storage. */
async function persistenceSnapshot(h: Harness, artifactId: string): Promise<{ comments: number; audit: number }> {
  const [comments, audit] = await Promise.all([
    h.repo.listComments(artifactId),
    h.repo.listAudit({ artifactId, limit: 1000 }),
  ]);
  return { comments: comments.length, audit: audit.length };
}

function expectAccessDenied(res: Awaited<ReturnType<typeof progressRequest>>): void {
  expect(res.status, JSON.stringify(res.body)).toBe(403);
  expect((res.body as { error: string }).error).toBe('access_denied');
}

const SCOPES = ['curio:read', 'curio:comment'];

describe('agent progress targeting (POST /api/v1/agents/progress)', () => {
  it('returns 404 when comment_id does not exist or belongs to a different artifact', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'target-404@example.com');
    const artifactA = await createArtifact(h, owner, { content: '# A\n' });
    const artifactB = await createArtifact(h, owner, { content: '# B\n' });
    const token = await mintToken(h, owner.userId, SCOPES, 'bot-a');
    const commentId = await humanComment(h, owner, artifactA.slug, '@bot-a look here');

    const events: BrokerEvent[] = [];
    const deliver = (event: BrokerEvent): void => {
      events.push(event);
    };
    const subA = h.curio.deps.broker.subscribe({ artifactId: artifactA.id, userId: owner.userId, publicLink: false, deliver });
    const subB = h.curio.deps.broker.subscribe({ artifactId: artifactB.id, userId: owner.userId, publicLink: false, deliver });
    const before = await Promise.all([persistenceSnapshot(h, artifactA.id), persistenceSnapshot(h, artifactB.id)]);

    const missing = await progressRequest(h, token, {
      slug: artifactA.slug,
      comment_id: '00000000-0000-4000-8000-000000000000',
      handle: 'bot-a',
      phase: 'thinking',
    });
    expect(missing.status, JSON.stringify(missing.body)).toBe(404);
    expect((missing.body as { error: string }).error).toBe('not_found');

    // A direct @mention cannot bridge artifacts: the comment lives on A, the request names B.
    const cross = await progressRequest(h, token, {
      slug: artifactB.slug,
      comment_id: commentId,
      handle: 'bot-a',
      phase: 'working',
    });
    expect(cross.status, JSON.stringify(cross.body)).toBe(404);
    expect((cross.body as { error: string }).error).toBe('not_found');

    expect(events).toEqual([]);
    const after = await Promise.all([persistenceSnapshot(h, artifactA.id), persistenceSnapshot(h, artifactB.id)]);
    expect(after).toEqual(before);
    subA.unsubscribe();
    subB.unsubscribe();
  });

  it('returns 403 when the handle is not mentioned or targeted by the comment', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'target-403@example.com');
    const artifact = await createArtifact(h, owner, { content: '# Untargeted\n' });
    const botA = await mintToken(h, owner.userId, SCOPES, 'bot-a');
    const botB = await mintToken(h, owner.userId, SCOPES, 'bot-b');
    // A registered but non-catch_all agent is still just a named handle.
    await heartbeat(h, botA, 'bot-a', false);

    const plain = await humanComment(h, owner, artifact.slug, 'Just a note for the review.');
    const other = await humanComment(h, owner, artifact.slug, '@bot-b please check this');
    const atAgent = await humanComment(h, owner, artifact.slug, '@agent can someone review');
    const atPi = await humanComment(h, owner, artifact.slug, '@pi take a look');
    const sent = await humanComment(h, owner, artifact.slug, 'Please review this', { send_to_agent: true });
    // bot-a *is* mentioned here, so a sibling that was not mentioned cannot piggyback on it.
    const mentioned = await humanComment(h, owner, artifact.slug, '@bot-a over to you');

    const events: BrokerEvent[] = [];
    const sub = h.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: owner.userId,
      publicLink: false,
      deliver: (event) => events.push(event),
    });
    const before = await persistenceSnapshot(h, artifact.id);

    // bot-a is nowhere addressed on any of these.
    for (const commentId of [plain, other, atAgent, atPi, sent]) {
      expectAccessDenied(await progressRequest(h, botA, { slug: artifact.slug, comment_id: commentId, handle: 'bot-a', phase: 'working' }));
    }
    expectAccessDenied(await progressRequest(h, botB, { slug: artifact.slug, comment_id: mentioned, handle: 'bot-b', phase: 'working' }));

    expect(events).toEqual([]);
    expect(await persistenceSnapshot(h, artifact.id)).toEqual(before);
    sub.unsubscribe();
  });

  it('allows a directly mentioned handle (case-insensitive) and fans out agent_progress', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'target-200@example.com');
    const artifact = await createArtifact(h, owner, { content: '# Mentioned\n' });
    const botA = await mintToken(h, owner.userId, SCOPES, 'bot-a');
    const commentId = await humanComment(h, owner, artifact.slug, '@Bot-A please review this');

    const events: BrokerEvent[] = [];
    const sub = h.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: owner.userId,
      publicLink: false,
      deliver: (event) => events.push(event),
    });
    const before = await persistenceSnapshot(h, artifact.id);

    const res = await progressRequest(h, botA, {
      slug: artifact.slug,
      comment_id: commentId,
      handle: 'bot-a',
      phase: 'working',
      detail: 'Reading the thread',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ts = (res.body as { ok: boolean; ts: number }).ts;
    expect((res.body as { ok: boolean }).ok).toBe(true);
    expect(typeof ts).toBe('number');
    expect(events).toEqual([
      { type: 'agent_progress', comment_id: commentId, handle: 'bot-a', phase: 'working', detail: 'Reading the thread', ts },
    ]);

    // The submitted handle is echoed back verbatim even when its case differs from the mention.
    const upper = await progressRequest(h, botA, {
      slug: artifact.slug,
      comment_id: commentId,
      handle: 'BOT-A',
      phase: 'done',
    });
    expect(upper.status, JSON.stringify(upper.body)).toBe(200);
    expect(events.at(-1)).toMatchObject({ type: 'agent_progress', handle: 'BOT-A', phase: 'done', detail: null });

    expect(await persistenceSnapshot(h, artifact.id)).toEqual(before);
    sub.unsubscribe();
  });

  it('allows an agent to report progress on replies to its own comment and rejects other agents', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'target-reply@example.com');
    const artifact = await createArtifact(h, owner, { content: '# Thread\n' });
    const botA = await mintToken(h, owner.userId, SCOPES, 'bot-a');
    const botB = await mintToken(h, owner.userId, SCOPES, 'bot-b');
    const botLegacy = await mintToken(h, owner.userId, SCOPES, 'bot-legacy');
    const root = await humanComment(h, owner, artifact.slug, '@bot-a please review');

    // Structured `agent_name` identifies the parent's author.
    const botAReplyId = await agentComment(h, botA, artifact.slug, 'bot-a', '[@bot-a] Reviewed; looks good.', root);
    const humanReply = await humanComment(h, owner, artifact.slug, 'Thanks — one more thing on line 3', {
      parent_id: botAReplyId,
    });
    // Legacy parent rows only carry the `[@handle]` body prefix.
    const legacyReply = await insertLegacyAgentComment(h, artifact.id, owner.userId, '[@bot-legacy] Done here.', root);
    const humanLegacyReply = await humanComment(h, owner, artifact.slug, 'Following up on the legacy thread', {
      parent_id: legacyReply,
    });

    const events: BrokerEvent[] = [];
    const sub = h.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: owner.userId,
      publicLink: false,
      deliver: (event) => events.push(event),
    });
    const before = await persistenceSnapshot(h, artifact.id);

    const own = await progressRequest(h, botA, { slug: artifact.slug, comment_id: humanReply, handle: 'bot-a', phase: 'working' });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    const legacy = await progressRequest(h, botLegacy, {
      slug: artifact.slug,
      comment_id: humanLegacyReply,
      handle: 'bot-legacy',
      phase: 'working',
    });
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(200);

    // A different agent cannot hijack the reply, in either direction, and never falls through to catch_all.
    expectAccessDenied(await progressRequest(h, botB, { slug: artifact.slug, comment_id: humanReply, handle: 'bot-b', phase: 'working' }));
    expectAccessDenied(await progressRequest(h, botA, { slug: artifact.slug, comment_id: humanLegacyReply, handle: 'bot-a', phase: 'working' }));
    expectAccessDenied(await progressRequest(h, botLegacy, { slug: artifact.slug, comment_id: humanReply, handle: 'bot-legacy', phase: 'working' }));

    expect(events.map((event) => (event.type === 'agent_progress' ? event.handle : event.type))).toEqual(['bot-a', 'bot-legacy']);
    expect(await persistenceSnapshot(h, artifact.id)).toEqual(before);
    sub.unsubscribe();
  });

  it('lets a registered catch_all agent answer generic triggers, but not when another agent is addressed', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'catchall-owner@example.com');
    const contributor = await signIn(h, 'catchall-contrib@example.com');
    const artifact = await createArtifact(h, owner, { content: '# Catch-all\n' });
    await grant(h, artifact.id, contributor.email, 'contributor');
    const catchAll = await mintToken(h, owner.userId, SCOPES, 'catch-all');
    const botA = await mintToken(h, owner.userId, SCOPES, 'bot-a');
    // A contributor's credential may speak for a handle the *owner* registered as catch_all.
    const contributorToken = await mintToken(h, contributor.userId, SCOPES, 'contrib-bot');
    await heartbeat(h, catchAll, 'catch-all', true);
    await heartbeat(h, botA, 'bot-a', false);

    const atAgent = await humanComment(h, owner, artifact.slug, '@agent please review');
    const atPi = await humanComment(h, owner, artifact.slug, '@pi take a look');
    const sent = await humanComment(h, owner, artifact.slug, 'Please review this', { send_to_agent: true });
    const other = await humanComment(h, owner, artifact.slug, '@bot-a you handle this one');
    // Reply to an agent comment with no specific handle: only catch_all may continue it.
    const unattributed = await insertLegacyAgentComment(h, artifact.id, owner.userId, 'On it.', null);
    const unattributedReply = await humanComment(h, owner, artifact.slug, 'Status?', { parent_id: unattributed });

    const events: BrokerEvent[] = [];
    const sub = h.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: owner.userId,
      publicLink: false,
      deliver: (event) => events.push(event),
    });
    const before = await persistenceSnapshot(h, artifact.id);
    const slug = artifact.slug;

    for (const commentId of [atAgent, atPi, sent, unattributedReply]) {
      const res = await progressRequest(h, catchAll, { slug, comment_id: commentId, handle: 'catch-all', phase: 'thinking' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    const viaContributor = await progressRequest(h, contributorToken, {
      slug,
      comment_id: atAgent,
      handle: 'catch-all',
      phase: 'thinking',
    });
    expect(viaContributor.status, JSON.stringify(viaContributor.body)).toBe(200);

    // Another specific agent was addressed, so catch_all must stay out of the thread.
    expectAccessDenied(await progressRequest(h, catchAll, { slug, comment_id: other, handle: 'catch-all', phase: 'thinking' }));
    // Generic triggers are reserved for catch_all; a merely registered handle does not qualify.
    for (const commentId of [atAgent, atPi, sent, unattributedReply]) {
      expectAccessDenied(await progressRequest(h, botA, { slug, comment_id: commentId, handle: 'bot-a', phase: 'thinking' }));
    }

    expect(events).toHaveLength(5);
    expect(events.every((event) => event.type === 'agent_progress' && event.handle === 'catch-all')).toBe(true);
    expect(await persistenceSnapshot(h, artifact.id)).toEqual(before);
    sub.unsubscribe();
  });
});

describe('run summaries (POST /api/v1/agents/run)', () => {
  const runRequest = (h: Harness, token: string, body: Record<string, unknown>) =>
    jsonRequest(h.app, '/api/v1/agents/run', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  const baseRun = (slug: string, commentId: string) => ({
    slug,
    comment_id: commentId,
    handle: 'pi-sec',
    started_at: 1_700_000_000_000,
    ended_at: 1_700_000_042_000,
    duration_ms: 42_000,
    step_count: 12,
  });

  it('persists the latest run per (comment, handle) and exposes it on the comment', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'run-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Live doc\n' });
    const token = await mintToken(harness, owner.userId, SCOPES, 'pi-sec');
    const created = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: '@pi-sec check this' },
    });
    const commentId = (created.body as { comment: { id: string } }).comment.id;

    // Done: no error is stored, even if one is sent.
    const done = await runRequest(harness, token, { ...baseRun(artifact.slug, commentId), status: 'done', error: 'ignored' });
    expect(done.status, JSON.stringify(done.body)).toBe(200);

    const listed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`);
    const comment = (listed.body as { comments: { id: string; agent_runs: Record<string, unknown>[] }[] }).comments.find(
      (c) => c.id === commentId,
    );
    expect(comment?.agent_runs).toHaveLength(1);
    expect(comment?.agent_runs[0]).toMatchObject({
      handle: 'pi-sec',
      status: 'done',
      duration_ms: 42_000,
      step_count: 12,
      error: null,
    });
    expect(comment?.agent_runs[0]).not.toHaveProperty('id');
    expect(comment?.agent_runs[0]).not.toHaveProperty('artifactId');

    // The artifact page's initial load (include_comments=true) carries the same summaries.
    const withComments = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}?include_comments=true`);
    const inline = (withComments.body as { comments: { id: string; agent_runs: { status: string }[] }[] }).comments.find(
      (c) => c.id === commentId,
    );
    expect(inline?.agent_runs.map((run) => run.status)).toEqual(['done']);

    // A failed re-run replaces the summary (one row per comment + handle) and keeps its reason.
    const failed = await runRequest(harness, token, {
      ...baseRun(artifact.slug, commentId),
      status: 'error',
      step_count: 3,
      error: 'pi exited with code 1: tests failed',
    });
    expect(failed.status).toBe(200);
    const rows = await harness.repo.listAgentRuns([commentId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'error', stepCount: 3, error: 'pi exited with code 1: tests failed' });

    // Cancelled runs default to a neutral reason when none is supplied.
    const cancelled = await runRequest(harness, token, { ...baseRun(artifact.slug, commentId), status: 'cancelled' });
    expect(cancelled.status).toBe(200);
    expect((await harness.repo.listAgentRuns([commentId]))[0]).toMatchObject({ status: 'cancelled', error: null });
  });

  it('applies the same targeting and access rules as the progress channel', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'run-auth-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Live doc\n' });
    const token = await mintToken(harness, owner.userId, SCOPES, 'pi-sec');
    const other = await signIn(harness, 'run-stranger@example.com');
    const created = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'nobody mentioned' },
    });
    const commentId = (created.body as { comment: { id: string } }).comment.id;

    // Unauthenticated -> 401.
    expect((await jsonRequest(harness.app, '/api/v1/agents/run', { method: 'POST', body: '{}' })).status).toBe(401);
    // Stranger without a grant -> 403 access_denied.
    const denied = await runRequest(harness, await mintToken(harness, other.userId, SCOPES, 'snooper'), {
      ...baseRun(artifact.slug, commentId),
      status: 'done',
      handle: 'snooper',
    });
    expect(denied.status).toBe(403);
    // Mentioned nowhere: the agent is not targeted.
    const notTargeted = await runRequest(harness, token, { ...baseRun(artifact.slug, commentId), status: 'done' });
    expect(notTargeted.status).toBe(403);
    // Unknown comment -> 404.
    const missing = await runRequest(harness, token, { ...baseRun(artifact.slug, 'does-not-exist'), status: 'done' });
    expect(missing.status).toBe(404);
    // Nothing was written.
    expect(await harness.repo.listAgentRuns([commentId])).toEqual([]);
  });

  it('rejects malformed summaries with the limit and observed value', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'run-validation@example.com');
    const bad = await runRequest(harness, await mintToken(harness, owner.userId, SCOPES), {
      slug: 'x',
      comment_id: 'c',
      handle: 'pi-sec',
      status: 'finished',
      started_at: 0,
      ended_at: 10,
      duration_ms: 10,
      step_count: 1,
    });
    expect(bad.status).toBe(400);
    const tooLong = await runRequest(harness, await mintToken(harness, owner.userId, SCOPES, 'pi-b'), {
      slug: 'x',
      comment_id: 'c',
      handle: 'pi-b',
      status: 'error',
      started_at: 0,
      ended_at: 10,
      duration_ms: 10,
      step_count: 1,
      error: 'e'.repeat(501),
    });
    expect(tooLong.status).toBe(400);
    expect(JSON.stringify(tooLong.body)).toMatch(/500/);
  });
});

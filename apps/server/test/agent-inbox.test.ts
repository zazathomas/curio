import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { loadConfig } from '../src/config.js';
import type { AppEnv } from '../src/context.js';
import { handleAgentInboxEvents } from '../src/routes/api.js';
import { ReadinessGate } from '../src/routes/health.js';
import { AgentInboxService } from '../src/services/agentInbox.js';
import { Broker, type BrokerBus, type BrokerEvent, type UserInboxEvent } from '../src/services/broker.js';
import { silentLogger } from '../src/logger.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface ParsedSseFrame {
  event: string;
  id: string | null;
  data: string;
}

class SseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = '';
  private readonly frames: ParsedSseFrame[] = [];

  constructor(response: Response) {
    if (!response.body) throw new Error('Expected streaming SSE response body');
    this.reader = response.body.getReader();
  }

  private drainFrames(): void {
    while (true) {
      const idx = this.buffer.indexOf('\n\n');
      if (idx === -1) break;
      const raw = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      let event = 'message';
      let id: string | null = null;
      const dataLines: string[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:')) event = line.slice('event:'.length).trim();
        else if (line.startsWith('id:')) id = line.slice('id:'.length).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trimStart());
      }
      if (dataLines.length > 0) {
        this.frames.push({ event, id, data: dataLines.join('\n') });
      }
    }
  }

  async nextFrame(timeoutMs = 5_000): Promise<ParsedSseFrame> {
    this.drainFrames();
    if (this.frames.length > 0) return this.frames.shift()!;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      const result = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for SSE frame`)), remaining),
        ),
      ]);
      if (result.done) throw new Error('SSE stream closed before next frame arrived');
      this.buffer += this.decoder.decode(result.value, { stream: true });
      this.drainFrames();
      if (this.frames.length > 0) return this.frames.shift()!;
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for SSE frame`);
  }

  async close(): Promise<void> {
    await this.reader.cancel().catch(() => undefined);
  }
}

describe('user-scoped SSE agent inbox & named @handle sent_to_agent', () => {
  it('enforces auth & curio:read scope on GET /api/v1/agents/events', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'alice-sse-auth@example.com');
    const writeOnlyToken = await mintToken(harness, alice.userId, ['curio:write']);

    const unauth = await harness.app.request('http://localhost:3000/api/v1/agents/events');
    expect(unauth.status).toBe(401);

    const noRead = await harness.app.request('http://localhost:3000/api/v1/agents/events', {
      headers: { authorization: `Bearer ${writeOnlyToken}` },
    });
    expect(noRead.status).toBe(403);
  });

  it('replays human comments and open edit requests via ?since= and Last-Event-ID', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'alice-replay@example.com');
    const artifact = await createArtifact(harness, alice, { title: 'Replay Doc', content: '# Hello\n\nWorld\n' });
    const token = await mintToken(harness, alice.userId, ['curio:read', 'curio:comment']);

    const beforeTs = Date.now() - 1_000;

    // Human comment -> replayed.
    const c1 = await webRequest(harness, alice, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Human comment to replay' },
    });
    expect(c1.status).toBe(201);
    const commentId = (c1.body as { comment: { id: string } }).comment.id;

    // Agent comment -> must NOT be replayed.
    const agentReply = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'Agent reply', parent_id: commentId },
    });
    expect(agentReply.status).toBe(201);

    // Open pending edit request -> replayed.
    const editReq = await webRequest(harness, alice, `/api/v1/artifacts/${artifact.slug}/pending-edits`, {
      method: 'POST',
      body: {
        anchor: { kind: 'markdown_range', quote: 'World' },
        excerpt: 'World',
        instruction: 'Change World to Curio',
      },
    });
    expect(editReq.status).toBe(201);
    const requestId = (editReq.body as { request: { id: string } }).request.id;

    // Replay with ?since=beforeTs.
    const res1 = await harness.app.request(`http://localhost:3000/api/v1/agents/events?since=${beforeTs}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res1.status).toBe(200);
    const reader1 = new SseReader(res1);
    try {
      const ready = await reader1.nextFrame();
      expect(ready.event).toBe('ready');

      const ev1 = await reader1.nextFrame();
      const ev2 = await reader1.nextFrame();
      const payloads = [JSON.parse(ev1.data) as UserInboxEvent, JSON.parse(ev2.data) as UserInboxEvent];
      expect(payloads.map((p) => p.kind).sort()).toEqual(['comment_created', 'pending_edit_created']);

      const commentFrame = payloads[0]!.kind === 'comment_created' ? ev1 : ev2;
      const commentEvent = payloads.find((p) => p.kind === 'comment_created')!;
      const editEvent = payloads.find((p) => p.kind === 'pending_edit_created')!;
      expect(commentEvent.comment_id).toBe(commentId);
      expect(commentEvent.artifact_slug).toBe(artifact.slug);
      expect(editEvent.request_id).toBe(requestId);
      expect(commentFrame.id).toBeTruthy();

      // Reconnecting with Last-Event-ID of the first comment skips that comment and keeps newer events.
      const res2 = await harness.app.request('http://localhost:3000/api/v1/agents/events', {
        headers: {
          authorization: `Bearer ${token}`,
          'last-event-id': commentFrame.id!,
        },
      });
      expect(res2.status).toBe(200);
      const reader2 = new SseReader(res2);
      try {
        const ready2 = await reader2.nextFrame();
        expect(ready2.event).toBe('ready');
        const nextEv = await reader2.nextFrame();
        const parsed = JSON.parse(nextEv.data) as UserInboxEvent;
        expect(parsed.kind).toBe('pending_edit_created');
        expect(parsed.request_id).toBe(requestId);
      } finally {
        await reader2.close();
      }
    } finally {
      await reader1.close();
    }
  });

  it('streams live comment_created, pending_edit_created, and 🚫 reaction_added events and isolates users', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'alice-live@example.com');
    const bob = await signIn(harness, 'bob-live@example.com');
    const artifact = await createArtifact(harness, alice, { title: 'Live Inbox', content: '# Live\n' });
    const aliceToken = await mintToken(harness, alice.userId, ['curio:read', 'curio:comment']);
    const bobToken = await mintToken(harness, bob.userId, ['curio:read']);

    const aliceStream = await harness.app.request('http://localhost:3000/api/v1/agents/events', {
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    const bobStream = await harness.app.request('http://localhost:3000/api/v1/agents/events', {
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(aliceStream.status).toBe(200);
    expect(bobStream.status).toBe(200);

    const aliceReader = new SseReader(aliceStream);
    const bobReader = new SseReader(bobStream);
    try {
      expect((await aliceReader.nextFrame()).event).toBe('ready');
      expect((await bobReader.nextFrame()).event).toBe('ready');

      // 1. Live comment_created
      const commentRes = await webRequest(harness, alice, `/api/v1/artifacts/${artifact.slug}/comments`, {
        method: 'POST',
        body: { body: '@agent review this' },
      });
      expect(commentRes.status).toBe(201);
      const commentId = (commentRes.body as { comment: { id: string } }).comment.id;

      const f1 = await aliceReader.nextFrame();
      expect(f1.event).toBe('agent_inbox');
      const e1 = JSON.parse(f1.data) as UserInboxEvent;
      expect(e1).toMatchObject({
        type: 'agent_inbox',
        kind: 'comment_created',
        artifact_slug: artifact.slug,
        comment_id: commentId,
        sent_to_agent: true,
        author_via: 'web',
      });

      // 2. Live pending_edit_created
      const editRes = await webRequest(harness, alice, `/api/v1/artifacts/${artifact.slug}/pending-edits`, {
        method: 'POST',
        body: {
          anchor: { kind: 'markdown_range', quote: 'Live' },
          excerpt: 'Live',
          instruction: 'Make it Live Inbox v2',
        },
      });
      expect(editRes.status).toBe(201);
      const requestId = (editRes.body as { request: { id: string } }).request.id;

      const f2 = await aliceReader.nextFrame();
      const e2 = JSON.parse(f2.data) as UserInboxEvent;
      expect(e2).toMatchObject({
        type: 'agent_inbox',
        kind: 'pending_edit_created',
        artifact_slug: artifact.slug,
        request_id: requestId,
      });

      // 3. Live 🚫 reaction_added
      const reactRes = await webRequest(
        harness,
        alice,
        `/api/v1/artifacts/${artifact.slug}/comments/${commentId}/reactions`,
        { method: 'POST', body: { emoji: '🚫' } },
      );
      expect(reactRes.status).toBe(200);

      const f3 = await aliceReader.nextFrame();
      const e3 = JSON.parse(f3.data) as UserInboxEvent;
      expect(e3).toMatchObject({
        type: 'agent_inbox',
        kind: 'reaction_added',
        artifact_slug: artifact.slug,
        comment_id: commentId,
        emoji: '🚫',
      });

      // Bob must NOT receive any of Alice's inbox events.
      await expect(bobReader.nextFrame(150)).rejects.toThrow(/Timed out/);
    } finally {
      await aliceReader.close();
      await bobReader.close();
    }
  });

  it('sets sent_to_agent=true and emits resource_updated for registered @pi-sec mentions and replies to agent comments', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'alice-named@example.com');
    const artifact = await createArtifact(harness, alice, { title: 'Sec Review', content: '# Code\n' });
    const token = await mintToken(harness, alice.userId, ['curio:read', 'curio:comment']);

    // Register @pi-sec for Alice.
    const hb = await jsonRequest(harness.app, '/api/v1/agents/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: 'pi-sec', runner: 'pi', catch_all: false }),
    });
    expect(hb.status).toBe(200);

    const resourceEvents: BrokerEvent[] = [];
    const sub = harness.curio.deps.broker.subscribe({
      artifactId: artifact.id,
      userId: alice.userId,
      publicLink: false,
      deliver: (ev) => {
        if (ev.type === 'resource_updated') resourceEvents.push(ev);
      },
    });

    try {
      // Named mention @pi-sec sets sent_to_agent = true and emits resource_updated.
      const named = await webRequest(harness, alice, `/api/v1/artifacts/${artifact.slug}/comments`, {
        method: 'POST',
        body: { body: '@pi-sec check this endpoint' },
      });
      expect(named.status).toBe(201);
      const namedComment = (named.body as { comment: { id: string; sent_to_agent: boolean } }).comment;
      expect(namedComment.sent_to_agent).toBe(true);
      expect(resourceEvents).toHaveLength(1);

      // Unregistered handle does NOT set sent_to_agent.
      const unknown = await webRequest(harness, alice, `/api/v1/artifacts/${artifact.slug}/comments`, {
        method: 'POST',
        body: { body: '@someone-else hello' },
      });
      expect(unknown.status).toBe(201);
      expect((unknown.body as { comment: { sent_to_agent: boolean } }).comment.sent_to_agent).toBe(false);
      expect(resourceEvents).toHaveLength(1);

      // Agent replies, then human replies directly to the agent comment without any @mention -> sent_to_agent = true!
      const agentCommentRes = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/comments`, {
        method: 'POST',
        body: { body: '[@pi-sec] Looks good overall.', parent_id: namedComment.id },
      });
      expect(agentCommentRes.status).toBe(201);
      const agentCommentId = (agentCommentRes.body as { comment: { id: string } }).comment.id;

      const followUp = await webRequest(harness, alice, `/api/v1/artifacts/${artifact.slug}/comments`, {
        method: 'POST',
        body: { body: 'Can you double check CSRF headers too?', parent_id: agentCommentId },
      });
      expect(followUp.status).toBe(201);
      expect((followUp.body as { comment: { sent_to_agent: boolean } }).comment.sent_to_agent).toBe(true);
      expect(resourceEvents).toHaveLength(2);
    } finally {
      sub.unsubscribe();
    }
  });

  it('GET /api/v1/agents/inbox replays the same events as the SSE catch-up in one request, with the server clock', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'alice-inbox@example.com');
    const artifact = await createArtifact(harness, alice, { title: 'Inbox Doc', content: '# Hello\n\nWorld\n' });
    const token = await mintToken(harness, alice.userId, ['curio:read', 'curio:comment']);
    const beforeTs = Date.now() - 1_000;

    const c1 = await webRequest(harness, alice, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: '@agent summarize this' },
    });
    expect(c1.status).toBe(201);
    const commentId = (c1.body as { comment: { id: string } }).comment.id;
    const agentReply = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: '[@pi] done', parent_id: commentId },
    });
    expect(agentReply.status).toBe(201);
    const editReq = await webRequest(harness, alice, `/api/v1/artifacts/${artifact.slug}/pending-edits`, {
      method: 'POST',
      body: { anchor: { kind: 'markdown_range', quote: 'World' }, excerpt: 'World', instruction: 'Rename' },
    });
    expect(editReq.status).toBe(201);

    const res = await jsonRequest(harness.app, `/api/v1/agents/inbox?since=${beforeTs}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = res.body as { events: UserInboxEvent[]; truncated: boolean; now: number };
    expect(body.truncated).toBe(false);
    expect(typeof body.now).toBe('number');
    expect(body.events.map((e) => e.kind)).toEqual(['comment_created', 'pending_edit_created']);
    expect(body.events[0]).toMatchObject({ comment_id: commentId, artifact_slug: artifact.slug, author_via: 'web' });
    // Agent-authored comments never replay.
    expect(body.events.some((e) => e.comment_id === (agentReply.body as { comment: { id: string } }).comment.id)).toBe(false);

    // A cursor at "now" returns nothing; bad cursors are rejected; auth is required.
    const empty = await jsonRequest(harness.app, `/api/v1/agents/inbox?since=${Date.now() + 60_000}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect((empty.body as { events: unknown[] }).events).toEqual([]);
    const bad = await jsonRequest(harness.app, '/api/v1/agents/inbox?since=-5', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(bad.status).toBe(400);
    const anon = await jsonRequest(harness.app, '/api/v1/agents/inbox');
    expect(anon.status).toBe(401);
  });

  it('fans comment_created out to a shared collaborator whose registered agent is @mentioned, never to outsiders', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'owner-fanout@example.com');
    const collaborator = await signIn(harness, 'collab-fanout@example.com');
    const outsider = await signIn(harness, 'outsider-fanout@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Fanout Doc', content: '# Doc\n' });
    // An accepted (active) grant; invitations stay pending until the magic link is redeemed.
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      folderId: null,
      principalKind: 'email',
      principal: collaborator.email,
      role: 'editor',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });

    // Both the collaborator and an outsider register an agent called @reviewer.
    for (const [session, label] of [
      [collaborator, 'collab'],
      [outsider, 'outsider'],
    ] as const) {
      const token = await mintToken(harness, session.userId, ['curio:read', 'curio:comment'], label);
      const hb = await jsonRequest(harness.app, '/api/v1/agents/heartbeat', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: 'reviewer', runner: 'pi', catch_all: false, instance_id: `inst-${label}` }),
      });
      expect(hb.status).toBe(200);
    }

    const received = new Map<string, UserInboxEvent[]>();
    const subs = [owner, collaborator, outsider].map((session) =>
      harness!.curio.deps.broker.subscribeUser(session.userId, (ev) => {
        const bucket = received.get(session.userId) ?? [];
        bucket.push(ev);
        received.set(session.userId, bucket);
      }),
    );
    try {
      const res = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
        method: 'POST',
        body: { body: '@reviewer please take a look' },
      });
      expect(res.status).toBe(201);
      expect((res.body as { comment: { sent_to_agent: boolean } }).comment.sent_to_agent).toBe(true);
      expect(received.get(owner.userId)?.map((e) => e.kind)).toEqual(['comment_created']);
      expect(received.get(collaborator.userId)?.map((e) => e.kind)).toEqual(['comment_created']);
      expect(received.get(outsider.userId)).toBeUndefined();
    } finally {
      for (const sub of subs) sub.unsubscribe();
    }
  });

  it('treats an agent comment that @mentions another registered handle as a hand-off (sent_to_agent), never a self-mention', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'alice-handoff@example.com');
    const artifact = await createArtifact(harness, alice, { title: 'Handoff Doc', content: '# Doc\n' });
    const token = await mintToken(harness, alice.userId, ['curio:read', 'curio:comment'], 'programmer');
    for (const [name, inst] of [
      ['programmer', 'p1'],
      ['qa', 'q1'],
    ] as const) {
      const hb = await jsonRequest(harness.app, '/api/v1/agents/heartbeat', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ name, runner: 'pi', instance_id: inst }),
      });
      expect(hb.status).toBe(200);
    }
    const inbox: UserInboxEvent[] = [];
    const sub = harness.curio.deps.broker.subscribeUser(alice.userId, (ev) => inbox.push(ev));
    try {
      const post = (body: string) =>
        jsonRequest(harness!.app, `/api/v1/artifacts/${artifact.slug}/comments`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'x-curio-client': 'programmer' },
          body: JSON.stringify({ body }),
        });
      const handoff = await post('[@programmer] Implemented. @qa please review.');
      expect(handoff.status).toBe(201);
      expect((handoff.body as { comment: { sent_to_agent: boolean; agent_name: string } }).comment).toMatchObject({
        sent_to_agent: true,
        agent_name: 'programmer',
      });
      const selfOnly = await post('[@programmer] Note to self: @programmer remember this.');
      expect((selfOnly.body as { comment: { sent_to_agent: boolean } }).comment.sent_to_agent).toBe(false);
      const generic = await post('[@programmer] @agent anyone?');
      expect((generic.body as { comment: { sent_to_agent: boolean } }).comment.sent_to_agent).toBe(false);
      expect(inbox.filter((e) => e.kind === 'comment_created').map((e) => e.sent_to_agent)).toEqual([true, false, false]);
    } finally {
      sub.unsubscribe();
    }
  });

  it('fans out publishUser events across Broker instances via BrokerBus kind=user_event', async () => {
    const listeners = new Set<(payload: string) => void>();
    const makeBus = (): BrokerBus => {
      let handler: ((payload: string) => void) | null = null;
      return {
        subscribe: (fn) => {
          handler = fn;
          listeners.add(fn);
        },
        notify: async (payload) => {
          for (const listener of listeners) listener(payload);
        },
        close: async () => {
          if (handler) listeners.delete(handler);
        },
      };
    };

    const podA = new Broker();
    const podB = new Broker();
    await podA.attachBus(makeBus(), silentLogger);
    await podB.attachBus(makeBus(), silentLogger);

    const seenA: UserInboxEvent[] = [];
    const seenB: UserInboxEvent[] = [];
    const subA = podA.subscribeUser('user-1', (ev) => seenA.push(ev));
    const subB = podB.subscribeUser('user-1', (ev) => seenB.push(ev));

    const event: UserInboxEvent = {
      type: 'agent_inbox',
      event_id: 'comment:c-1',
      kind: 'comment_created',
      artifact_slug: 'doc-1',
      artifact_id: 'art-1',
      comment_id: 'c-1',
      ts: Date.now(),
    };

    podA.publishUser('user-1', event);
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(seenA).toHaveLength(1);
    expect(seenB).toHaveLength(1);
    expect(seenB[0]).toEqual(event);

    subA.unsubscribe();
    subB.unsubscribe();
    await podA.close();
    await podB.close();
  });

  it('sets Cache-Control: no-cache, no-transform, advertises keepalive_ms, sends keepalives, and cleans up on abort', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'alice-sse-ka@example.com');
    const token = await mintToken(harness, alice.userId, ['curio:read']);

    // Config validation: default 10s, bounded to [5000, 60000].
    const baseEnv = {
      NODE_ENV: 'test',
      BASE_URL: 'http://127.0.0.1:3000',
      SQLITE_PATH: ':memory:',
      SESSION_SECRET: 'a'.repeat(32),
    };
    expect(loadConfig(baseEnv).SSE_KEEPALIVE_MS).toBe(10_000);
    expect(loadConfig({ ...baseEnv, SSE_KEEPALIVE_MS: '5000' }).SSE_KEEPALIVE_MS).toBe(5_000);
    expect(() => loadConfig({ ...baseEnv, SSE_KEEPALIVE_MS: '1000' })).toThrow(/SSE_KEEPALIVE_MS/);
    expect(() => loadConfig({ ...baseEnv, SSE_KEEPALIVE_MS: '61000' })).toThrow(/SSE_KEEPALIVE_MS/);

    // Mount the inbox stream with a fast keepalive interval to verify `: keepalive\n\n`,
    // per-user 429 limit, drain `server_shutdown`, and broker unsubscribe on abort.
    const readiness = new ReadinessGate();
    const aliceUser = (await harness.repo.findUserById(alice.userId))!;
    const agentInbox = new AgentInboxService({
      repo: harness.repo,
      artifacts: harness.curio.deps.artifacts,
    });
    const fastApp = new Hono<AppEnv>();
    fastApp.use('*', async (c, next) => {
      c.set('actor', {
        kind: 'agent',
        userId: alice.userId,
        email: alice.email,
        user: aliceUser,
        scopes: ['curio:read'],
        artifactScope: null,
        tokenId: 'tok-fast',
        tokenName: 'fast',
        sessionId: null,
        clientSessionId: null,
        clientName: 'fast',
        via: 'agent',
        authSource: 'token',
        ip: null,
        userAgent: null,
      });
      await next();
    });
    fastApp.get('/api/v1/agents/events', (c) =>
      handleAgentInboxEvents(c, {
        config: harness!.curio.deps.config,
        broker: harness!.curio.deps.broker,
        agentInbox,
        readiness,
        sseKeepaliveMs: 40,
        ssePerUserLimit: 2,
        sseMaxQueue: 2,
      }),
    );

    // Real app route also preserves `no-transform` after Hono's streamSSE().
    const prodRes = await harness.app.request('http://localhost:3000/api/v1/agents/events', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(prodRes.status).toBe(200);
    expect(prodRes.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(prodRes.headers.get('x-accel-buffering')).toBe('no');
    const prodReader = new SseReader(prodRes);
    const prodReady = await prodReader.nextFrame();
    expect(prodReady.event).toBe('ready');
    expect(JSON.parse(prodReady.data)).toMatchObject({ keepalive_ms: 10_000 });
    await prodReader.close();

    // Fast route emits `: keepalive\n\n` comments and enforces per-user cap (429).
    const controller = new AbortController();
    const res1 = await fastApp.request('http://localhost:3000/api/v1/agents/events', { signal: controller.signal });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('cache-control')).toBe('no-cache, no-transform');
    const reader1 = res1.body!.getReader();
    const decoder = new TextDecoder();
    let seen = '';
    const deadline = Date.now() + 2_000;
    while (!seen.includes(': keepalive\n\n') && Date.now() < deadline) {
      const { done, value } = await reader1.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
    expect(seen).toContain('"keepalive_ms":40');
    expect(seen).toContain(': keepalive\n\n');

    const res2 = await fastApp.request('http://localhost:3000/api/v1/agents/events');
    expect(res2.status).toBe(200);
    const reader2 = res2.body!.getReader();

    // Third stream for the same user exceeds `ssePerUserLimit: 2` -> 429 + Retry-After.
    const limited = await fastApp.request('http://localhost:3000/api/v1/agents/events');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('5');
    expect(await limited.json()).toMatchObject({ error: 'stream_limit_reached', scope: 'user', limit: 2 });

    // Draining sends `server_shutdown` and unsubscribes both streams cleanly.
    readiness.setDraining(true);
    let tail2 = '';
    for (let i = 0; i < 10; i += 1) {
      const { done, value } = await reader2.read();
      if (value) tail2 += decoder.decode(value, { stream: true });
      if (done) break;
    }
    expect(tail2).toContain('event: server_shutdown');
    expect(tail2).toContain('retry: 2000');

    controller.abort();
    await reader1.cancel().catch(() => undefined);
    await reader2.cancel().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(harness.curio.deps.broker.userCount(alice.userId)).toBe(0);

    // Verify bounded queue overflow drops oldest and emits `event: resync` (sseMaxQueue: 2).
    readiness.setDraining(false);
    const resQueue = await fastApp.request('http://localhost:3000/api/v1/agents/events');
    expect(resQueue.status).toBe(200);
    const queueReader = resQueue.body!.getReader();
    // Wait for initial `ready` before publishing a burst of 4 events (queue cap is 2).
    await queueReader.read();
    for (let i = 1; i <= 4; i += 1) {
      harness.curio.deps.broker.publishUser(alice.userId, {
        type: 'agent_inbox',
        event_id: `comment:burst-${i}`,
        kind: 'comment_created',
        artifact_slug: 'burst-doc',
        artifact_id: 'art-burst',
        comment_id: `burst-${i}`,
        ts: Date.now() + i,
      });
    }
    let burstText = '';
    const burstDeadline = Date.now() + 2_000;
    while (!burstText.includes('comment:burst-4') && Date.now() < burstDeadline) {
      const { done, value } = await queueReader.read();
      if (done) break;
      burstText += decoder.decode(value, { stream: true });
    }
    expect(burstText).toContain('event: resync');
    expect(burstText).toContain('comment:burst-4');
    await queueReader.cancel().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(harness.curio.deps.broker.userCount(alice.userId)).toBe(0);
  });
});

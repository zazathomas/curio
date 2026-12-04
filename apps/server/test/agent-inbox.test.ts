import { afterEach, describe, expect, it } from 'vitest';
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
});

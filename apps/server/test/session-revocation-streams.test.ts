/**
 * AUTH-3: revoking a session closes the live streams it was holding open (SSE events, Yjs
 * collab sockets, agent inbox) on this pod and across the broker bus, while streams on the
 * user's other sessions, token-authenticated streams, and other users stay untouched.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, mintToken, signIn, type Session } from './support.js';
import { startTestServer, TestCollabClient, type TestServer } from './collab-client.js';
import { Broker, type BrokerBus } from '../src/services/broker.js';

let harness: Harness | undefined;
let server: TestServer | undefined;
const clients: TestCollabClient[] = [];
const readers: { cancel: () => Promise<void> }[] = [];

afterEach(async () => {
  for (const reader of readers.splice(0)) await reader.cancel().catch(() => undefined);
  for (const client of clients.splice(0)) client.close();
  if (server) await server.close();
  server = undefined;
  if (harness) await harness.close();
  harness = undefined;
});

const ORIGIN = 'http://localhost:3000';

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

interface SseFrame {
  event: string;
  data: string;
}

/** Minimal SSE consumer: collects frames and reports when the server ended the stream. */
function sseReader(response: Response): { frames: SseFrame[]; ended: () => boolean; cancel: () => Promise<void> } {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: SseFrame[] = [];
  let buffer = '';
  let done = false;
  const parse = (): void => {
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const frame: SseFrame = { event: 'message', data: '' };
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) frame.event = line.slice(6).trim();
        else if (line.startsWith('data:')) frame.data += line.slice(5).trimStart();
      }
      frames.push(frame);
      boundary = buffer.indexOf('\n\n');
    }
  };
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        parse();
      }
    } catch {
      /* cancelled */
    } finally {
      done = true;
    }
  })();
  const handle = {
    frames,
    ended: () => done,
    cancel: async () => {
      await reader.cancel().catch(() => undefined);
    },
  };
  readers.push(handle);
  return handle;
}

async function openEvents(port: number, slug: string, auth: { cookie?: string; token?: string }): Promise<ReturnType<typeof sseReader>> {
  const response = await fetch(`http://127.0.0.1:${port}/api/artifacts/${slug}/events`, {
    headers: auth.cookie ? { cookie: `curio_session=${auth.cookie}` } : { authorization: `Bearer ${auth.token}` },
  });
  expect(response.status).toBe(200);
  const reader = sseReader(response);
  await waitFor(() => reader.frames.some((frame) => frame.event === 'ready'), 'ready frame');
  return reader;
}

async function openCollab(port: number, slug: string, cookie: string): Promise<TestCollabClient> {
  const client = new TestCollabClient({ port, slug, cookie, origin: ORIGIN });
  clients.push(client);
  await client.ready;
  return client;
}

async function sessionIdOf(h: Harness, session: Session): Promise<string> {
  const me = await jsonRequest(h.app, '/api/v1/me', { headers: { cookie: `curio_session=${session.cookie}` } });
  return String((me.body as { session_id: string }).session_id);
}

describe('session revocation closes live streams (AUTH-3)', () => {
  it('ends the revoked session\'s SSE and collab streams, keeps the user\'s other session and a token stream open', async () => {
    harness = await createHarness();
    const laptop = await signIn(harness, 'alice@example.com');
    const phone = await signIn(harness, 'alice@example.com');
    const artifact = await createArtifact(harness, laptop, { title: 'Shared', content: '# Doc\n' });
    const token = await mintToken(harness, laptop.userId, ['curio:read']);
    server = await startTestServer(harness.curio);

    const laptopEvents = await openEvents(server.port, artifact.slug, { cookie: laptop.cookie });
    const phoneEvents = await openEvents(server.port, artifact.slug, { cookie: phone.cookie });
    const tokenEvents = await openEvents(server.port, artifact.slug, { token });
    const laptopCollab = await openCollab(server.port, artifact.slug, laptop.cookie);
    const phoneCollab = await openCollab(server.port, artifact.slug, phone.cookie);

    // Revoke the laptop session from the phone (Settings → Active sessions → Revoke).
    const laptopSessionId = await sessionIdOf(harness, laptop);
    const revoked = await jsonRequest(harness.app, `/api/v1/sessions/${laptopSessionId}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${phone.cookie}`, origin: ORIGIN },
    });
    expect(revoked.status).toBe(200);

    await waitFor(() => laptopEvents.ended(), 'laptop SSE to end');
    expect(laptopEvents.frames.some((frame) => frame.event === 'access_revoked')).toBe(true);
    await waitFor(() => laptopCollab.closed !== null, 'laptop collab socket to close');
    expect(laptopCollab.closed).toMatchObject({ code: 4003, reason: 'access_revoked' });

    // Everything else is still live and still receives events.
    harness.curio.deps.broker.publish(artifact.id, {
      type: 'version_updated',
      version: 2,
      updated_at: Date.now(),
      author_via: 'web',
    });
    await waitFor(() => phoneEvents.frames.some((frame) => frame.event === 'version_updated'), 'phone event');
    await waitFor(() => tokenEvents.frames.some((frame) => frame.event === 'version_updated'), 'token event');
    expect(phoneEvents.ended()).toBe(false);
    expect(tokenEvents.ended()).toBe(false);
    expect(phoneCollab.closed).toBeNull();
  });

  it('closes the agent-inbox stream of a revoked browser session', async () => {
    harness = await createHarness();
    const laptop = await signIn(harness, 'bob@example.com');
    const phone = await signIn(harness, 'bob@example.com');
    server = await startTestServer(harness.curio);

    const response = await fetch(`http://127.0.0.1:${server.port}/api/v1/agents/events`, {
      headers: { cookie: `curio_session=${laptop.cookie}` },
    });
    expect(response.status).toBe(200);
    const inbox = sseReader(response);
    await waitFor(() => inbox.frames.some((frame) => frame.event === 'ready'), 'inbox ready');

    const laptopSessionId = await sessionIdOf(harness, laptop);
    await jsonRequest(harness.app, `/api/v1/sessions/${laptopSessionId}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${phone.cookie}`, origin: ORIGIN },
    });
    await waitFor(() => inbox.ended(), 'inbox stream to end');
  });

  it('closes streams swept by POLICY_SSO_DOMAINS, but not SSO-backed ones', async () => {
    harness = await createHarness({
      env: {
        AUTH_MODE: 'hybrid',
        OIDC_ISSUER: 'https://issuer.example.com',
        OIDC_CLIENT_ID: 'curio',
        OPERATOR_EMAILS: 'ops@company.com',
      },
    });
    const auth = harness.curio.deps.auth;
    const opsUser = await auth.provisionUser('ops@company.com');
    const ops = await auth.createSession(opsUser, {}, null, 'oidc');
    const alice = await auth.provisionUser('alice@company.com');
    const magic = await auth.createSession(alice, {}, null, 'magic_link');
    const sso = await auth.createSession(alice, {}, null, 'oidc');
    const aliceSession: Session = { cookie: magic.token, userId: alice.id, email: alice.email };
    const artifact = await createArtifact(harness, aliceSession, { title: 'Doc', content: '# Doc\n' });
    server = await startTestServer(harness.curio);

    const magicEvents = await openEvents(server.port, artifact.slug, { cookie: magic.token });
    const ssoEvents = await openEvents(server.port, artifact.slug, { cookie: sso.token });
    const magicCollab = await openCollab(server.port, artifact.slug, magic.token);

    const updated = await jsonRequest(harness.app, '/api/v1/admin/policies', {
      method: 'PUT',
      headers: { cookie: `curio_session=${ops.token}`, origin: ORIGIN },
      body: JSON.stringify({ POLICY_SSO_DOMAINS: ['company.com'] }),
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);

    await waitFor(() => magicEvents.ended(), 'magic-link SSE to end');
    await waitFor(() => magicCollab.closed !== null, 'magic-link collab to close');
    expect(ssoEvents.ended()).toBe(false);
  });

  it('honours a user_session bus message from another pod and ignores malformed ones', () => {
    const sent: string[] = [];
    let onMessage: ((payload: string) => void) | null = null;
    const bus: BrokerBus = {
      notify: async (payload) => {
        sent.push(payload);
      },
      subscribe: (handler) => {
        onMessage = handler;
      },
      close: async () => undefined,
    };
    const broker = new Broker();
    return (async () => {
      await broker.attachBus(bus);
      const delivered: string[] = [];
      broker.subscribe({ artifactId: 'a1', userId: 'u1', sessionId: 's1', publicLink: false, deliver: (e) => delivered.push(`s1:${e.type}`) });
      broker.subscribe({ artifactId: 'a1', userId: 'u1', sessionId: 's2', publicLink: false, deliver: (e) => delivered.push(`s2:${e.type}`) });
      broker.subscribe({ artifactId: 'a1', userId: 'u1', publicLink: false, deliver: (e) => delivered.push(`token:${e.type}`) });
      let inboxClosed = 0;
      broker.subscribeUser('u1', () => undefined, { sessionId: 's1', onSessionRevoked: () => (inboxClosed += 1) });

      // Local revocation goes out on the bus.
      broker.sessionRevoked('u1', 's1');
      expect(delivered).toEqual(['s1:access_revoked']);
      expect(inboxClosed).toBe(1);
      expect(JSON.parse(sent.at(-1)!)).toMatchObject({ kind: 'user_session', userId: 'u1', sessionId: 's1' });
      expect(broker.count('a1')).toBe(2);

      // A remote pod revoking every session of u1 closes s2 but never the token stream.
      onMessage!(JSON.stringify({ origin: 'other-pod', kind: 'user_session', userId: 'u1', sessionId: null }));
      expect(delivered).toEqual(['s1:access_revoked', 's2:access_revoked']);
      expect(broker.count('a1')).toBe(1);

      // Malformed envelopes are dropped.
      onMessage!(JSON.stringify({ origin: 'other-pod', kind: 'user_session', userId: 'u1', sessionId: 42 }));
      onMessage!(JSON.stringify({ origin: 'other-pod', kind: 'user_session', sessionId: null }));
      expect(broker.count('a1')).toBe(1);
      await broker.close();
    })();
  });
});

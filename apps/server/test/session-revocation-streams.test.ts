/**
 * AUTH-3: revoking a session closes the live streams it was holding open (SSE events, Yjs
 * collab sockets, agent inbox) on this pod and across the broker bus, while streams on the
 * user's other sessions, token-authenticated streams, and other users stay untouched.
 *
 * The mirror image: revoking an API token (directly, in bulk, through a replayed OAuth
 * refresh token, or by deactivating its user) closes the streams and MCP sessions that
 * token authenticated, on this pod and across the bus, while browser-session streams and
 * other tokens' streams stay open. Session revocation and token revocation never overlap.
 */

import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, type Session } from './support.js';
import { startTestServer, TestCollabClient, type TestServer } from './collab-client.js';
import { Broker, type BrokerBus } from '../src/services/broker.js';
import { ANONYMOUS, type Actor } from '../src/context.js';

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

async function openInbox(
  port: number,
  auth: { cookie?: string; token?: string },
): Promise<ReturnType<typeof sseReader>> {
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/agents/events`, {
    headers: auth.cookie ? { cookie: `curio_session=${auth.cookie}` } : { authorization: `Bearer ${auth.token}` },
  });
  expect(response.status).toBe(200);
  const reader = sseReader(response);
  await waitFor(() => reader.frames.some((frame) => frame.event === 'ready'), 'inbox ready');
  return reader;
}

/** Row id of the token minted under `name` (how the REST token routes address it). */
async function tokenIdOf(h: Harness, userId: string, name: string): Promise<string> {
  const token = (await h.repo.listTokens(userId)).find((candidate) => candidate.name === name);
  if (!token) throw new Error(`No token named "${name}".`);
  return token.id;
}

/** Revoke one token the way Settings does (DELETE /api/v1/tokens/:id from a browser session). */
function revokeToken(h: Harness, session: Session, tokenId: string): Promise<{ status: number; body: unknown }> {
  return jsonRequest(h.app, `/api/v1/tokens/${tokenId}`, {
    method: 'DELETE',
    headers: { cookie: `curio_session=${session.cookie}`, origin: ORIGIN },
  });
}

/** "Revoke all" the way Settings does. */
function revokeAllTokens(h: Harness, session: Session, body: Record<string, unknown>) {
  return jsonRequest(h.app, '/api/v1/tokens/revoke-all', {
    method: 'POST',
    headers: { cookie: `curio_session=${session.cookie}`, origin: ORIGIN },
    body: JSON.stringify(body),
  });
}

/**
 * MCP session over real HTTP, subscribed to `curio://slug` with its server→client stream
 * open. `ended` flips once the server (not the client) closes that stream.
 */
async function openMcpSubscription(
  port: number,
  token: string,
  slug: string,
): Promise<{ ended: () => boolean }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const post = async (method: string, params: Record<string, unknown>, sessionId?: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...headers, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return {
      status: response.status,
      sessionId: response.headers.get('mcp-session-id'),
      body: (await response.json()) as { error?: unknown },
    };
  };
  const init = await post('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'vitest', version: '1.0.0' },
  });
  expect(init.status).toBe(200);
  const sessionId = init.sessionId as string;
  expect((await post('resources/subscribe', { uri: `curio://${slug}` }, sessionId)).body.error).toBeUndefined();

  const stream = await fetch(`http://127.0.0.1:${port}/mcp`, {
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream', 'mcp-session-id': sessionId },
  });
  expect(stream.status).toBe(200);
  const reader = stream.body!.getReader();
  let done = false;
  void (async () => {
    try {
      while (!(await reader.read()).done) {
        // Drain: the caller only needs to know when the server ends the stream.
      }
    } catch {
      /* cancelled by the client */
    } finally {
      done = true;
    }
  })();
  return { ended: () => done };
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

  it.each(['agents/events', 'inbox/library-events'])('closes the %s stream of a revoked browser session', async (path) => {
    harness = await createHarness();
    const laptop = await signIn(harness, 'bob@example.com');
    const phone = await signIn(harness, 'bob@example.com');
    server = await startTestServer(harness.curio);

    const response = await fetch(`http://127.0.0.1:${server.port}/api/v1/${path}`, {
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

  it('ends the streams of a revoked API token and leaves other tokens and browser sessions alone', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'token-revoke@example.com');
    const artifact = await createArtifact(harness, alice, { title: 'Token revocation', content: '# Doc\n' });
    const doomed = await mintToken(harness, alice.userId, ['curio:read'], 'doomed');
    const keeper = await mintToken(harness, alice.userId, ['curio:read'], 'keeper');
    server = await startTestServer(harness.curio);

    const doomedEvents = await openEvents(server.port, artifact.slug, { token: doomed });
    const keeperEvents = await openEvents(server.port, artifact.slug, { token: keeper });
    const browserEvents = await openEvents(server.port, artifact.slug, { cookie: alice.cookie });
    const doomedInbox = await openInbox(server.port, { token: doomed });
    const keeperInbox = await openInbox(server.port, { token: keeper });
    const browserInbox = await openInbox(server.port, { cookie: alice.cookie });

    const revoked = await revokeToken(harness, alice, await tokenIdOf(harness, alice.userId, 'doomed'));
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);

    // The revoked token's artifact stream ends with the revocation frame and its inbox
    // stream ends as well.
    await waitFor(() => doomedEvents.ended(), 'revoked token SSE to end');
    expect(doomedEvents.frames.some((frame) => frame.event === 'access_revoked')).toBe(true);
    await waitFor(() => doomedInbox.ended(), 'revoked token inbox to end');

    // The same user's other token and browser session keep every stream, and keep
    // receiving events.
    harness.curio.deps.broker.publish(artifact.id, {
      type: 'version_updated',
      version: 2,
      updated_at: Date.now(),
      author_via: 'web',
    });
    await waitFor(() => keeperEvents.frames.some((frame) => frame.event === 'version_updated'), 'keeper SSE event');
    await waitFor(() => browserEvents.frames.some((frame) => frame.event === 'version_updated'), 'browser SSE event');
    expect(keeperEvents.ended()).toBe(false);
    expect(browserEvents.ended()).toBe(false);
    expect(keeperInbox.ended()).toBe(false);
    expect(browserInbox.ended()).toBe(false);
  });

  it('ends the streams and MCP subscription of a token after its OAuth refresh token is replayed', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'oauth-replay@example.com');
    const artifact = await createArtifact(harness, alice, { title: 'Family', content: '# Doc\n' });
    const staticToken = await mintToken(harness, alice.userId, ['curio:read'], 'static');

    // A CLI login: one authorization code, then one refresh rotation.
    const redirectUri = 'http://127.0.0.1:43210/callback';
    const oauth = harness.curio.deps.oauth;
    const client = await oauth.registerClient({ clientName: 'Vitest CLI', redirectUris: [redirectUri] });
    const verifier = randomBytes(48).toString('base64url');
    const issued = await oauth.exchangeCode({
      clientId: client.id,
      redirectUri,
      codeVerifier: verifier,
      code: await oauth.createAuthCode({
        clientId: client.id,
        redirectUri,
        scopes: ['curio:read'],
        artifactScope: null,
        codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
        user: (await harness.repo.findUserByEmail(alice.email))!,
      }),
    });
    const rotated = await oauth.exchangeRefresh({ clientId: client.id, refreshToken: issued.refresh_token });

    server = await startTestServer(harness.curio);
    const firstTokenEvents = await openEvents(server.port, artifact.slug, { token: issued.access_token });
    const rotatedTokenEvents = await openEvents(server.port, artifact.slug, { token: rotated.access_token });
    const staticEvents = await openEvents(server.port, artifact.slug, { token: staticToken });
    const familyInbox = await openInbox(server.port, { token: rotated.access_token });
    const staticInbox = await openInbox(server.port, { token: staticToken });
    const mcp = await openMcpSubscription(server.port, rotated.access_token, artifact.slug);
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(4);

    // Replaying the superseded refresh token revokes the whole family (AI-3) ...
    await expect(oauth.exchangeRefresh({ clientId: client.id, refreshToken: issued.refresh_token })).rejects.toThrow(
      'Refresh token reuse detected',
    );
    // ... which ends every stream and MCP session its access tokens had opened.
    await waitFor(() => firstTokenEvents.ended(), 'first access token SSE to end');
    await waitFor(() => rotatedTokenEvents.ended(), 'rotated access token SSE to end');
    expect(firstTokenEvents.frames.some((frame) => frame.event === 'access_revoked')).toBe(true);
    await waitFor(() => familyInbox.ended(), 'family inbox to end');
    await waitFor(() => mcp.ended(), 'family MCP session stream to end');
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(1);

    // The user's static token is a different credential and keeps its streams.
    expect(staticEvents.ended()).toBe(false);
    expect(staticInbox.ended()).toBe(false);
  });

  it('ends every token-backed stream of a deactivated user and no one else\'s', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'deactivate-alice@example.com');
    const bob = await signIn(harness, 'deactivate-bob@example.com');
    const artifact = await createArtifact(harness, alice, { title: 'Deactivation', content: '# Doc\n' });
    const aliceFirst = await mintToken(harness, alice.userId, ['curio:read'], 'first');
    const aliceSecond = await mintToken(harness, alice.userId, ['curio:read'], 'second');
    const bobToken = await mintToken(harness, bob.userId, ['curio:read'], 'bob');
    // Bob is a viewer, so the same artifact carries everyone's stream.
    await grant(harness, artifact.id, bob.email, 'viewer');
    server = await startTestServer(harness.curio);

    const aliceFirstEvents = await openEvents(server.port, artifact.slug, { token: aliceFirst });
    const aliceSecondEvents = await openEvents(server.port, artifact.slug, { token: aliceSecond });
    const aliceBrowserEvents = await openEvents(server.port, artifact.slug, { cookie: alice.cookie });
    const bobEvents = await openEvents(server.port, artifact.slug, { token: bobToken });
    const bobBrowserEvents = await openEvents(server.port, artifact.slug, { cookie: bob.cookie });
    const aliceSecondInbox = await openInbox(server.port, { token: aliceSecond });
    const bobInbox = await openInbox(server.port, { token: bobToken });

    // SCIM deactivation: sessions, tokens, and the streams both of them hold open.
    const ops = await harness.curio.deps.auth.provisionUser('ops@example.com');
    const operator: Actor = {
      ...ANONYMOUS,
      kind: 'human',
      userId: ops.id,
      email: ops.email,
      user: ops,
      clientName: 'web',
      via: 'web',
      authSource: 'session',
    };
    await harness.curio.deps.admin.deactivate(operator, alice.userId);

    await waitFor(() => aliceFirstEvents.ended(), 'first token SSE to end');
    await waitFor(() => aliceSecondEvents.ended(), 'second token SSE to end');
    await waitFor(() => aliceBrowserEvents.ended(), 'browser SSE to end');
    await waitFor(() => aliceSecondInbox.ended(), 'token inbox to end');
    expect(bobEvents.ended()).toBe(false);
    expect(bobBrowserEvents.ended()).toBe(false);
    expect(bobInbox.ended()).toBe(false);
  });

  it('ends only the streams of the tokens that "revoke all" actually revoked', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'bulk-revoke@example.com');
    const artifact = await createArtifact(harness, alice, { title: 'Bulk revoke', content: '# Doc\n' });
    const prod = await mintToken(harness, alice.userId, ['curio:read'], 'prod/alpha');
    const other = await mintToken(harness, alice.userId, ['curio:read'], 'beta');
    server = await startTestServer(harness.curio);
    const prodEvents = await openEvents(server.port, artifact.slug, { token: prod });
    const otherEvents = await openEvents(server.port, artifact.slug, { token: other });
    const browserEvents = await openEvents(server.port, artifact.slug, { cookie: alice.cookie });

    // Revoking by name prefix ends the matching token's stream and no other.
    const byName = await revokeAllTokens(harness, alice, { scope: 'all', prefix_name: 'prod/' });
    expect(byName.status, JSON.stringify(byName.body)).toBe(200);
    expect(byName.body).toMatchObject({ ok: true, revoked_count: 1 });
    await waitFor(() => prodEvents.ended(), 'name-matched token SSE to end');
    expect(otherEvents.ended()).toBe(false);
    expect(browserEvents.ended()).toBe(false);

    // Revoking everything ends the remaining token stream; the browser session is not a
    // token and keeps its stream.
    const every = await revokeAllTokens(harness, alice, { scope: 'all' });
    expect(every.status, JSON.stringify(every.body)).toBe(200);
    await waitFor(() => otherEvents.ended(), 'remaining token SSE to end');
    expect(browserEvents.ended()).toBe(false);
  });

  it('relays token revocation between replicas over the bus and keeps it apart from session revocation', async () => {
    // One bus shared by two replicas: every payload reaches every subscriber.
    const handlers: ((payload: string) => void)[] = [];
    const sent: string[] = [];
    const bus: BrokerBus = {
      notify: async (payload) => {
        sent.push(payload);
        for (const handler of [...handlers]) handler(payload);
      },
      subscribe: (handler) => {
        handlers.push(handler);
      },
      close: async () => undefined,
    };
    const podA = new Broker();
    const podB = new Broker();
    await podA.attachBus(bus);
    await podB.attachBus(bus);

    const events: string[] = [];
    const heard: string[] = [];
    podA.onTokenRevoked((userId, tokenId) => heard.push(`${userId}:${tokenId ?? '*'}`));
    /** Artifact stream of `u1` authenticated by a browser session or by a token. */
    const stream = (pod: Broker, label: string, credential: { sessionId?: string; tokenId?: string }) =>
      pod.subscribe({
        artifactId: 'a1',
        userId: 'u1',
        publicLink: false,
        deliver: (event) => events.push(`${label}:${event.type}`),
        ...credential,
      });
    const inbox = (pod: Broker, label: string, credential: { sessionId?: string; tokenId?: string }) =>
      pod.subscribeUser('u1', () => events.push(`${label}:inbox`), {
        ...credential,
        onSessionRevoked: () => events.push(`${label}:session_revoked`),
        onTokenRevoked: () => events.push(`${label}:token_revoked`),
      });
    stream(podA, 'a-session', { sessionId: 's1' });
    stream(podA, 'a-token-a', { tokenId: 'tok-a' });
    stream(podA, 'a-token-b', { tokenId: 'tok-b' });
    stream(podB, 'b-session', { sessionId: 's1' });
    stream(podB, 'b-token-a', { tokenId: 'tok-a' });
    inbox(podA, 'a-inbox-session', { sessionId: 's1' });
    inbox(podA, 'a-inbox-token-a', { tokenId: 'tok-a' });
    inbox(podB, 'b-inbox-token-b', { tokenId: 'tok-b' });

    // Revoking one token on pod A ends that token's streams on both pods — and only those.
    podA.tokenRevoked('u1', 'tok-a');
    expect([...events].sort()).toEqual([
      'a-inbox-token-a:token_revoked',
      'a-token-a:access_revoked',
      'b-token-a:access_revoked',
    ]);
    expect(JSON.parse(sent.at(-1)!)).toEqual({
      origin: podA.instanceId,
      kind: 'user_token',
      userId: 'u1',
      tokenId: 'tok-a',
    });
    expect(heard).toEqual(['u1:tok-a']);
    expect(podA.count('a1')).toBe(2);
    expect(podB.count('a1')).toBe(1);

    // A session revocation closes session-backed streams on both pods and never a
    // token-backed one.
    events.length = 0;
    podA.sessionRevoked('u1', 's1');
    expect([...events].sort()).toEqual([
      'a-inbox-session:session_revoked',
      'a-session:access_revoked',
      'b-session:access_revoked',
    ]);
    expect(podA.count('a1')).toBe(1);
    expect(podB.count('a1')).toBe(0);
    expect(heard).toEqual(['u1:tok-a']);

    // Another replica revoking every token of the user ends the remaining token streams
    // here too, and is heard by the listener on this pod.
    events.length = 0;
    podB.tokenRevoked('u1', null);
    expect([...events].sort()).toEqual(['a-token-b:access_revoked', 'b-inbox-token-b:token_revoked']);
    expect(podA.count('a1')).toBe(0);
    expect(podA.userCount('u1')).toBe(0);
    expect(podB.userCount('u1')).toBe(0);
    expect(heard).toEqual(['u1:tok-a', 'u1:*']);

    // Malformed envelopes are dropped: a surviving stream is left alone.
    stream(podA, 'a-token-c', { tokenId: 'tok-c' });
    for (const handler of handlers) {
      handler(JSON.stringify({ origin: 'other-pod', kind: 'user_token', userId: 'u1', tokenId: 42 }));
      handler(JSON.stringify({ origin: 'other-pod', kind: 'user_token', tokenId: null }));
    }
    expect(podA.count('a1')).toBe(1);

    await podA.close();
    await podB.close();
  });
});

/**
 * Phase 4.2 — bounded MCP sessions and subscriptions.
 *
 * Sessions are ephemeral in one replica. Admission is bounded per replica and per principal
 * *before* the SDK starts a handshake, so concurrent initializations cannot overshoot a cap.
 * Idle TTL, DELETE, credential revocation and draining reclaim the retained state. Resource
 * subscriptions go through the broker's per-artifact/per-principal caps plus a per-replica
 * cap; ordinary reads keep working while an unrelated initialize is refused.
 *
 * Every scenario runs on SQLite or Postgres, depending on `TEST_DATABASE_URL`.
 */

import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionRegistry } from '../src/routes/mcp/sessions.js';
import { loadConfig } from '../src/config.js';
import { createApp, type CurioApp } from '../src/index.js';
import { createLogger } from '../src/logger.js';
import { closeTestDb, createTestDb, jsonRequest, testEnv, TEST_POSTGRES_URL, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn } from './support.js';
import { MCP_METRICS, type McpRouteLimits } from '../src/routes/mcp.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function createLimitedHarness(limits: McpRouteLimits): Promise<Harness> {
  const env: Record<string, string | undefined> = {};
  if (TEST_POSTGRES_URL) env.DATABASE_URL = TEST_POSTGRES_URL;
  const config = loadConfig(testEnv(env));
  const db = await createTestDb();
  const curio: CurioApp = await createApp({
    config,
    db,
    logger: createLogger('silent'),
    mcpLimits: limits,
  });
  return {
    app: curio.app,
    curio,
    db,
    repo: curio.deps.repo,
    config,
    close: async () => {
      await curio.close();
      await closeTestDb(db);
      await rm(config.emailSinkDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

let nextId = 1;

async function mcpRpc(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<{ status: number; sessionId: string | null; headers: Headers; body: Record<string, unknown> }> {
  nextId += 1;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const response = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params }),
    }),
  );
  const text = await response.text();
  return {
    status: response.status,
    sessionId: response.headers.get('mcp-session-id'),
    headers: response.headers,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

function initialize(h: Harness, token: string) {
  return mcpRpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'phase4-sessions', version: '1.0.0' },
  });
}

async function openSession(h: Harness, token: string): Promise<string> {
  const init = await initialize(h, token);
  expect(init.status, JSON.stringify(init.body)).toBe(200);
  expect(init.sessionId).toBeTruthy();
  const sessionId = init.sessionId as string;
  const initialized = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }),
  );
  await initialized.text();
  return sessionId;
}

async function closeSession(h: Harness, token: string, sessionId: string): Promise<number> {
  const response = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}`, 'mcp-session-id': sessionId },
    }),
  );
  await response.text().catch(() => undefined);
  return response.status;
}

function errorData(body: Record<string, unknown>): Record<string, unknown> {
  const error = body.error as { data?: Record<string, unknown> } | undefined;
  return error?.data ?? {};
}

function errorMessage(body: Record<string, unknown>): string {
  return String((body.error as { message?: unknown } | undefined)?.message ?? '');
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('bounded MCP sessions (Phase 4.2)', () => {
  it('caps concurrent initializations per replica and keeps existing reads available', async () => {
    harness = await createLimitedHarness({
      sessions: { perReplica: 2, perPrincipal: 10 },
      sweepIntervalMs: 60_000,
    });
    const owner = await signIn(harness, 'replica-cap@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const attempts = await Promise.all([0, 1, 2].map(() => initialize(harness!, token)));
    const admitted = attempts.filter((attempt) => attempt.status === 200);
    const rejected = attempts.filter((attempt) => attempt.status !== 200);
    expect(admitted).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.status).toBe(503);
    expect(rejected[0]!.headers.get('retry-after')).toBe('5');
    expect(errorData(rejected[0]!.body).scope).toBe('replica');
    expect(errorData(rejected[0]!.body).limit).toBe(2);

    const sessions = admitted.map((attempt) => attempt.sessionId as string);
    for (const sessionId of sessions) {
      const list = await mcpRpc(harness, token, 'tools/list', {}, sessionId);
      expect(list.status).toBe(200);
      expect(list.body.error).toBeUndefined();
    }

    const metrics = harness.curio.deps.metrics.snapshot();
    expect(metrics.gauges[MCP_METRICS.sessionsActive]).toBe(2);
    expect(metrics.gauges[MCP_METRICS.sessionsInitializing]).toBe(0);
    expect(metrics.counters[MCP_METRICS.sessionsAdmitted]).toBe(2);
    expect(metrics.counters[MCP_METRICS.sessionRejected]).toBe(1);

    expect(await closeSession(harness, token, sessions[0]!)).toBe(200);
    await waitFor(
      () => harness!.curio.deps.metrics.snapshot().gauges[MCP_METRICS.sessionsActive] === 1,
      'a closed session to free its slot',
    );
    const replacement = await initialize(harness, token);
    expect(replacement.status).toBe(200);
  });

  it('caps sessions per principal without affecting another principal on the same replica', async () => {
    harness = await createLimitedHarness({
      sessions: { perReplica: 10, perPrincipal: 1 },
      sweepIntervalMs: 60_000,
    });
    const alice = await signIn(harness, 'principal-cap-alice@example.com');
    const bob = await signIn(harness, 'principal-cap-bob@example.com');
    const aliceToken = await mintToken(harness, alice.userId, ['curio:read'], 'alice');
    const bobToken = await mintToken(harness, bob.userId, ['curio:read'], 'bob');

    const first = await openSession(harness, aliceToken);
    const overflow = await initialize(harness, aliceToken);
    expect(overflow.status).toBe(429);
    expect(overflow.headers.get('retry-after')).toBe('5');
    expect(errorData(overflow.body).scope).toBe('principal');

    // Another principal still gets its own slot on this replica.
    const bobSession = await openSession(harness, bobToken);
    expect(bobSession).not.toBe(first);
    expect((await mcpRpc(harness, bobToken, 'tools/list', {}, bobSession)).status).toBe(200);

    expect(await closeSession(harness, aliceToken, first)).toBe(200);
    const retry = await initialize(harness, aliceToken);
    expect(retry.status).toBe(200);
  });

  it('reclaims an idle session on the timer without any traffic and frees its slot', async () => {
    harness = await createLimitedHarness({
      sessions: { perReplica: 1, perPrincipal: 1 },
      sessionTtlMs: 120,
      sweepIntervalMs: 20,
    });
    const owner = await signIn(harness, 'idle-ttl@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const abandoned = await openSession(harness, token);
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.sessionsActive]).toBe(1);

    // No request is made in between: the sweep timer itself must reclaim the session.
    await waitFor(
      () => harness!.curio.deps.metrics.snapshot().gauges[MCP_METRICS.sessionsActive] === 0,
      'idle session sweep',
    );
    const metrics = harness.curio.deps.metrics.snapshot();
    expect(metrics.counters[MCP_METRICS.sessionsExpired]).toBeGreaterThanOrEqual(1);

    const fresh = await initialize(harness, token);
    expect(fresh.status).toBe(200);
    expect(fresh.sessionId).not.toBeNull();

    // A straggler holding the reclaimed id gets the marked 404 clients recover from, and the
    // reconnect metric counts it without naming the session.
    const stale = await mcpRpc(harness, token, 'tools/list', {}, abandoned);
    expect(stale.status).toBe(404);
    expect(stale.headers.get('x-curio-mcp-session')).toBe('not-found');
    expect(harness.curio.deps.metrics.snapshot().counters[MCP_METRICS.sessionRecoveries]).toBe(1);
  });

  it.each(['drain', 'revocation'])('invalidates an outstanding initialization during %s', async (reason) => {
    const h = harness = await createLimitedHarness({ sweepIntervalMs: 60_000 });
    const owner = await signIn(h, 'initializing@example.com');
    const token = await mintToken(h, owner.userId, ['curio:read']);
    const admit = SessionRegistry.prototype.admit;
    const spy = vi.spyOn(SessionRegistry.prototype, 'admit').mockImplementationOnce(function (
      this: SessionRegistry, principal, tokenId,
    ) {
      const slot = admit.call(this, principal, tokenId);
      expect(this.stats().initializing).toBe(1);
      if (reason === 'drain') h.curio.deps.readiness.setDraining(true);
      else h.curio.deps.broker.tokenRevoked(principal, tokenId ?? null);
      expect(this.stats().initializing).toBe(0);
      return slot;
    });
    try {
      const response = await initialize(h, token);
      expect(response.status).toBe(reason === 'drain' ? 503 : 401);
      if (reason === 'drain') expect(response.headers.get('retry-after')).toBe('5');
      expect(response.sessionId).toBeNull();
      const gauges = h.curio.deps.metrics.snapshot().gauges;
      expect(gauges[MCP_METRICS.sessionsActive]).toBe(0);
      expect(gauges[MCP_METRICS.sessionsInitializing]).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('closes every session on drain, refuses new ones, and reports the retained state', async () => {
    harness = await createLimitedHarness({ sweepIntervalMs: 60_000 });
    const owner = await signIn(harness, 'drain@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const first = await openSession(harness, token);
    const second = await openSession(harness, token);

    harness.curio.deps.readiness.setDraining(true);
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.sessionsActive]).toBe(0);
    expect(harness.curio.deps.metrics.snapshot().counters[MCP_METRICS.sessionsDrained]).toBe(2);

    const refused = await initialize(harness, token);
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('5');
    expect(errorData(refused.body).reason).toBe('draining');
    // A straggler is told to retry elsewhere (503 + Retry-After), not to re-initialize on a
    // replica that is going away.
    const stale = await mcpRpc(harness, token, 'tools/list', {}, first);
    expect(stale.status).toBe(503);
    expect(stale.headers.get('retry-after')).toBe('5');
    expect(second).not.toBe(first);
  });
});

describe('bounded MCP resource subscriptions (Phase 4.2)', () => {
  it('caps subscriptions per principal and replica, releases them, and keeps ordinary reads available', async () => {
    harness = await createLimitedHarness({
      sessions: { perReplica: 10, perPrincipal: 5 },
      subscriptions: { perArtifact: 10, perUser: 2, perReplica: 3 },
      sweepIntervalMs: 60_000,
    });
    const alice = await signIn(harness, 'subscription-caps@example.com');
    const bob = await signIn(harness, 'subscription-caps-bob@example.com');
    const aliceToken = await mintToken(harness, alice.userId, ['curio:read']);
    const bobToken = await mintToken(harness, bob.userId, ['curio:read']);
    const first = await createArtifact(harness, alice, { title: 'Sub one', content: '# one\n' });
    const second = await createArtifact(harness, alice, { title: 'Sub two', content: '# two\n' });
    const third = await createArtifact(harness, alice, { title: 'Sub three', content: '# three\n' });
    for (const artifact of [first, second, third]) {
      await grant(harness, artifact.id, bob.email, 'viewer');
    }

    const aliceSession = await openSession(harness, aliceToken);
    for (const artifact of [first, second]) {
      const subscribed = await mcpRpc(
        harness,
        aliceToken,
        'resources/subscribe',
        { uri: `curio://${artifact.slug}` },
        aliceSession,
      );
      expect(subscribed.body.error, JSON.stringify(subscribed.body)).toBeUndefined();
    }
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsActive]).toBe(2);

    const perPrincipal = await mcpRpc(
      harness,
      aliceToken,
      'resources/subscribe',
      { uri: `curio://${third.slug}` },
      aliceSession,
    );
    expect(perPrincipal.body.error).toBeDefined();
    expect(errorMessage(perPrincipal.body)).toContain('limit 2');
    expect(harness.curio.deps.metrics.snapshot().counters[MCP_METRICS.subscriptionRejected]).toBe(1);

    // Ordinary authorized reads are unaffected by the subscription cap.
    const read = await mcpRpc(
      harness,
      aliceToken,
      'tools/call',
      { name: 'curio_get', arguments: { artifact: third.slug } },
      aliceSession,
    );
    expect(read.body.error, JSON.stringify(read.body)).toBeUndefined();

    // Unsubscribing frees the slot immediately.
    expect(
      (
        await mcpRpc(
          harness,
          aliceToken,
          'resources/unsubscribe',
          { uri: `curio://${first.slug}` },
          aliceSession,
        )
      ).body.error,
    ).toBeUndefined();
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsActive]).toBe(1);
    expect(
      (
        await mcpRpc(
          harness,
          aliceToken,
          'resources/subscribe',
          { uri: `curio://${third.slug}` },
          aliceSession,
        )
      ).body.error,
    ).toBeUndefined();
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsActive]).toBe(2);

    // Alice's two subscriptions plus Bob's first reach the replica cap of three.
    const bobSession = await openSession(harness, bobToken);
    expect(
      (
        await mcpRpc(
          harness,
          bobToken,
          'resources/subscribe',
          { uri: `curio://${first.slug}` },
          bobSession,
        )
      ).body.error,
    ).toBeUndefined();
    expect(harness.curio.deps.broker.count()).toBe(3);
    const perReplica = await mcpRpc(
      harness,
      bobToken,
      'resources/subscribe',
      { uri: `curio://${second.slug}` },
      bobSession,
    );
    expect(perReplica.body.error).toBeDefined();
    expect(errorMessage(perReplica.body), JSON.stringify(perReplica.body)).toContain('replica');
    expect(errorMessage(perReplica.body), JSON.stringify(perReplica.body)).toContain('limit 3');
    expect(harness.curio.deps.broker.count()).toBe(3);
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsActive]).toBe(3);
    expect((await mcpRpc(harness, bobToken, 'tools/list', {}, bobSession)).status).toBe(200);

    // Closing Bob's session disposes its broker subscription and the shared gauge.
    expect(await closeSession(harness, bobToken, bobSession)).toBe(200);
    await waitFor(
      () => harness!.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsActive] === 2,
      'subscription release on session close',
    );
    expect(harness.curio.deps.broker.count()).toBe(2);
  });

  it('bounds in-flight subscription reservations before authorization and frees them', async () => {
    harness = await createLimitedHarness({
      sessions: { perReplica: 10, perPrincipal: 5 },
      subscriptions: { perArtifact: 10, perUser: 2, perReplica: 5 },
      sweepIntervalMs: 60_000,
    });
    const owner = await signIn(harness, 'inflight-subs@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const artifacts: { slug: string; id: string }[] = [];
    for (let index = 0; index < 4; index += 1) {
      artifacts.push(await createArtifact(harness, owner, { title: `Inflight ${index}`, content: `# ${index}\n` }));
    }
    const session = await openSession(harness, token);

    // All four handlers start at once. Only two may reserve an admission slot *before*
    // authorization; the rest fail immediately with the retryable capacity code.
    const results = await Promise.all(
      artifacts.map((artifact) =>
        mcpRpc(harness!, token, 'resources/subscribe', { uri: `curio://${artifact.slug}` }, session),
      ),
    );
    const accepted = results
      .map((result, index) => ({ result, artifact: artifacts[index]! }))
      .filter((entry) => entry.result.body.error === undefined);
    const refused = results.filter((result) => result.body.error !== undefined);
    expect(accepted).toHaveLength(2);
    expect(refused).toHaveLength(2);
    for (const result of refused) {
      expect((result.body.error as { code?: number }).code).toBe(-32002);
      expect(errorData(result.body).retryable).toBe(true);
      expect(errorMessage(result.body)).toContain('limit 2');
    }
    const metrics = harness.curio.deps.metrics.snapshot();
    expect(metrics.gauges[MCP_METRICS.subscriptionsActive]).toBe(2);
    expect(metrics.gauges[MCP_METRICS.subscriptionsInitializing]).toBe(0);
    expect(metrics.counters[MCP_METRICS.subscriptionRejected]).toBe(2);
    expect(harness.curio.deps.broker.count()).toBe(2);

    // Freeing one slot lets a previously refused URI through.
    const dropped = accepted[0]!.artifact;
    expect(
      (
        await mcpRpc(harness, token, 'resources/unsubscribe', { uri: `curio://${dropped.slug}` }, session)
      ).body.error,
    ).toBeUndefined();
    const retried = artifacts.find((artifact) => artifact.slug !== dropped.slug && !accepted.some((entry) => entry.artifact.slug === artifact.slug));
    expect(retried).toBeTruthy();
    expect(
      (
        await mcpRpc(harness, token, 'resources/subscribe', { uri: `curio://${retried!.slug}` }, session)
      ).body.error,
    ).toBeUndefined();
    expect(harness.curio.deps.broker.count()).toBe(2);
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsInitializing]).toBe(0);
  });

  it('cancels a pending subscription on unsubscribe without leaking a reservation', async () => {
    harness = await createLimitedHarness({
      sessions: { perReplica: 10, perPrincipal: 5 },
      subscriptions: { perArtifact: 10, perUser: 1, perReplica: 2 },
      sweepIntervalMs: 60_000,
    });
    const owner = await signIn(harness, 'pending-unsubscribe@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const artifact = await createArtifact(harness, owner, { title: 'Pending unsubscribe', content: '# one\n' });
    const session = await openSession(harness, token);
    const uri = `curio://${artifact.slug}`;

    const subscribing = mcpRpc(harness, token, 'resources/subscribe', { uri }, session);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const unsubscribed = await mcpRpc(harness, token, 'resources/unsubscribe', { uri }, session);
    const subscribed = await subscribing;
    expect(subscribed.body.error).toBeUndefined();
    expect(unsubscribed.body.error).toBeUndefined();

    // Whether the unsubscribe cancelled the authorization or removed the live entry, the
    // result is the same: no broker subscriber and no leaked reservation.
    await waitFor(
      () =>
        harness!.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsActive] === 0 &&
        harness!.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsInitializing] === 0,
      'pending subscription cleanup',
    );
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(0);

    // A later subscribe must not inherit the cancelled pending entry.
    const again = await mcpRpc(harness, token, 'resources/subscribe', { uri }, session);
    expect(again.body.error).toBeUndefined();
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(1);
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsActive]).toBe(1);
  });

  it('clears desired subscription state after failed authorization and admission', async () => {
    harness = await createLimitedHarness({
      sessions: { perReplica: 10, perPrincipal: 5 },
      subscriptions: { perArtifact: 10, perUser: 1, perReplica: 2 },
      sweepIntervalMs: 60_000,
    });
    const owner = await signIn(harness, 'desired-cleanup@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const first = await createArtifact(harness, owner, { title: 'Desired one', content: '# one\n' });
    const second = await createArtifact(harness, owner, { title: 'Desired two', content: '# two\n' });
    const session = await openSession(harness, token);

    // Distinct unauthorized URIs must not accumulate any desired state.
    for (const slug of ['missing-one', 'missing-two', 'missing-three']) {
      const response = await mcpRpc(harness, token, 'resources/subscribe', { uri: `curio://${slug}` }, session);
      expect(response.body.error).toBeDefined();
    }
    let metrics = harness.curio.deps.metrics.snapshot();
    expect(metrics.gauges[MCP_METRICS.subscriptionsActive]).toBe(0);
    expect(metrics.gauges[MCP_METRICS.subscriptionsInitializing]).toBe(0);
    expect(metrics.gauges[MCP_METRICS.subscriptionsDesired]).toBe(0);

    // A live subscription stays desired; a capacity-refused distinct URI leaves it untouched.
    expect(
      (
        await mcpRpc(harness, token, 'resources/subscribe', { uri: `curio://${first.slug}` }, session)
      ).body.error,
    ).toBeUndefined();
    const refused = await mcpRpc(
      harness,
      token,
      'resources/subscribe',
      { uri: `curio://${second.slug}` },
      session,
    );
    expect(refused.body.error).toBeDefined();
    metrics = harness.curio.deps.metrics.snapshot();
    expect(metrics.gauges[MCP_METRICS.subscriptionsDesired]).toBe(1);
    expect(metrics.gauges[MCP_METRICS.subscriptionsActive]).toBe(1);

    // Unsubscribe clears both the live and desired entry; the refused URI then fits.
    await mcpRpc(harness, token, 'resources/unsubscribe', { uri: `curio://${first.slug}` }, session);
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsDesired]).toBe(0);
    expect(
      (
        await mcpRpc(harness, token, 'resources/subscribe', { uri: `curio://${second.slug}` }, session)
      ).body.error,
    ).toBeUndefined();
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsDesired]).toBe(1);
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsActive]).toBe(1);
  });

  it('ends the sessions and subscriptions of a revoked token and records content-free metrics', async () => {
    harness = await createLimitedHarness({ sweepIntervalMs: 60_000 });
    const owner = await signIn(harness, 'subscription-revoke@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read'], 'doomed');
    const artifact = await createArtifact(harness, owner, { title: 'Revoked subscriptions', content: '# one\n' });
    const session = await openSession(harness, token);
    expect(
      (
        await mcpRpc(
          harness,
          token,
          'resources/subscribe',
          { uri: `curio://${artifact.slug}` },
          session,
        )
      ).body.error,
    ).toBeUndefined();
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(1);

    const tokenRow = (await harness.repo.listTokens(owner.userId)).find((row) => row.name === 'doomed');
    expect(tokenRow).toBeTruthy();
    const revoked = await jsonRequest(harness.app, `/api/v1/tokens/${tokenRow!.id}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
    });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);

    await waitFor(
      () => harness!.curio.deps.metrics.snapshot().gauges[MCP_METRICS.sessionsActive] === 0,
      'revoked session to close',
    );
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(0);
    expect(harness.curio.deps.metrics.snapshot().gauges[MCP_METRICS.subscriptionsActive]).toBe(0);
    const metrics = harness.curio.deps.metrics.snapshot();
    expect(metrics.counters[MCP_METRICS.sessionsRevoked]).toBeGreaterThanOrEqual(1);
    expect(metrics.gauges[MCP_METRICS.revocationLatencyMs]).toBeGreaterThanOrEqual(0);
    // No identifier ever becomes a metric name.
    const names = [...Object.keys(metrics.counters), ...Object.keys(metrics.gauges)].join('\n');
    expect(names).not.toContain(owner.userId);
    expect(names).not.toContain(tokenRow!.id);
    expect(names).not.toContain('subscription-revoke@example.com');
  });
});

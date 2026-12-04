import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../src/context.js';
import { AGENT_ONLINE_TTL_MS, AgentRegistry } from '../src/services/agentRegistry.js';
import { ServiceError } from '../src/services/errors.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

describe('connected always-on agent registry (heartbeat + mentionables)', () => {
  it('registers agents per user via heartbeat, surfaces them in /api/v1/agents & mentionables, and isolates across users', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'alice-agents@example.com');
    const bob = await signIn(harness, 'bob-agents@example.com');
    const artifact = await createArtifact(harness, alice, { title: 'Security Board', content: '# Notes\n' });
    const aliceToken = await mintToken(harness, alice.userId, ['curio:read', 'curio:comment']);

    // Alice's daemon sends a heartbeat.
    const hb = await jsonRequest(harness.app, '/api/v1/agents/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        name: 'pi-sec',
        runner: 'pi',
        description: 'Security reviewer',
        catch_all: false,
      }),
    });
    expect(hb.status, JSON.stringify(hb.body)).toBe(200);
    expect((hb.body as { agent: { handle: string; online: boolean } }).agent).toMatchObject({
      handle: 'pi-sec',
      online: true,
    });

    // Alice sees @pi-sec in /api/v1/agents and in artifact /mentionables.
    const aliceAgents = await webRequest(harness, alice, '/api/v1/agents');
    expect(aliceAgents.status).toBe(200);
    expect((aliceAgents.body as { agents: { handle: string }[] }).agents.map((a) => a.handle)).toContain('pi-sec');

    const mentionables = await webRequest(harness, alice, `/api/v1/artifacts/${artifact.slug}/mentionables`);
    expect(mentionables.status).toBe(200);
    expect(
      (mentionables.body as { agents: { handle: string; online: boolean }[] }).agents,
    ).toEqual(expect.arrayContaining([expect.objectContaining({ handle: 'pi-sec', online: true })]));

    // Bob does NOT see Alice's private connected agents.
    const bobAgents = await webRequest(harness, bob, '/api/v1/agents');
    expect(bobAgents.status).toBe(200);
    expect((bobAgents.body as { agents: unknown[] }).agents).toHaveLength(0);

    // Instance lease: first instance claims @pi-lease; a second instance gets 409 handle_in_use.
    const claim1 = await jsonRequest(harness.app, '/api/v1/agents/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: 'pi-lease', runner: 'pi', instance_id: 'inst-1' }),
    });
    expect(claim1.status).toBe(200);

    // Same instance refreshes cleanly.
    const refresh1 = await jsonRequest(harness.app, '/api/v1/agents/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: 'pi-lease', runner: 'pi', instance_id: 'inst-1' }),
    });
    expect(refresh1.status).toBe(200);

    // Different instance while inst-1 is online -> 409 handle_in_use.
    const conflict = await jsonRequest(harness.app, '/api/v1/agents/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: 'pi-lease', runner: 'pi', instance_id: 'inst-2' }),
    });
    expect(conflict.status).toBe(409);
    expect((conflict.body as { error: string }).error).toBe('handle_in_use');

    // Clean disconnect by inst-1 releases the handle so inst-2 can claim it immediately.
    const disc = await jsonRequest(harness.app, '/api/v1/agents/pi-lease?instance_id=inst-1', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(disc.status).toBe(200);

    const claim2 = await jsonRequest(harness.app, '/api/v1/agents/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: 'pi-lease', runner: 'pi', instance_id: 'inst-2' }),
    });
    expect(claim2.status).toBe(200);
  });

  it('persists presence and enforces 409 handle_in_use leases across separate AgentRegistry instances sharing a Repo', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'alice-multipod@example.com');
    const bob = await signIn(harness, 'bob-multipod@example.com');

    const podA = new AgentRegistry(harness.repo);
    const podB = new AgentRegistry(harness.repo);

    const aliceActor: Actor = {
      kind: 'agent',
      userId: alice.userId,
      email: 'alice-multipod@example.com',
      user: null,
      scopes: ['curio:read', 'curio:comment'],
      artifactScope: null,
      tokenId: 'tok-alice-1',
      tokenName: 'laptop-daemon',
      sessionId: null,
      clientSessionId: null,
      clientName: 'pi-sec',
      via: 'agent',
      authSource: 'token',
      ip: null,
      userAgent: null,
    };

    const t0 = 1_750_000_000_000;
    const registered = await podA.heartbeat(
      aliceActor,
      {
        name: 'pi-sec',
        runner: 'pi',
        description: 'Security reviewer',
        catch_all: true,
        instance_id: 'inst-a',
      },
      t0,
    );
    expect(registered).toMatchObject({
      handle: 'pi-sec',
      runner: 'pi',
      description: 'Security reviewer',
      catch_all: true,
      token_name: 'laptop-daemon',
      online: true,
      first_seen_at: t0,
      last_seen_at: t0,
    });

    // Pod B reads the persisted row immediately (simulating multi-pod or restart).
    const podBList = await podB.listForUser(alice.userId, t0 + 10_000);
    expect(podBList).toHaveLength(1);
    expect(podBList[0]).toMatchObject({
      handle: 'pi-sec',
      runner: 'pi',
      description: 'Security reviewer',
      catch_all: true,
      token_name: 'laptop-daemon',
      online: true,
      first_seen_at: t0,
      last_seen_at: t0,
    });

    // Per-user isolation across pods.
    expect(await podB.listForUser(bob.userId, t0 + 10_000)).toEqual([]);

    // Conflicting instance on Pod B (including case-insensitive handle) -> 409 handle_in_use.
    await expect(
      podB.heartbeat(aliceActor, { name: 'PI-SEC', runner: 'pi', instance_id: 'inst-b' }, t0 + 30_000),
    ).rejects.toMatchObject({
      status: 409,
      code: 'handle_in_use',
    } satisfies Partial<ServiceError>);

    // Mismatched instance cannot disconnect the active lease on Pod B.
    expect(await podB.disconnect(aliceActor, 'pi-sec', 'inst-b')).toBe(false);
    expect(await podA.listForUser(alice.userId, t0 + 30_000)).toHaveLength(1);

    // Once the online TTL expires, Pod B marks the agent offline and allows a new instance to take over.
    const afterTtl = t0 + AGENT_ONLINE_TTL_MS + 1_000;
    const offlineList = await podB.listForUser(alice.userId, afterTtl);
    expect(offlineList).toHaveLength(1);
    expect(offlineList[0]?.online).toBe(false);

    const takeover = await podB.heartbeat(
      aliceActor,
      { name: 'pi-sec', runner: 'claude', instance_id: 'inst-b' },
      afterTtl,
    );
    expect(takeover).toMatchObject({
      handle: 'pi-sec',
      runner: 'claude',
      online: true,
      first_seen_at: t0,
      last_seen_at: afterTtl,
    });

    // Pod A observes the updated runner & online state, and enforces inst-b's lease against inst-a.
    await expect(
      podA.heartbeat(aliceActor, { name: 'pi-sec', runner: 'pi', instance_id: 'inst-a' }, afterTtl + 1_000),
    ).rejects.toMatchObject({ status: 409, code: 'handle_in_use' });

    // Clean disconnect by inst-b on Pod A removes the row across pods.
    expect(await podA.disconnect(aliceActor, 'pi-sec', 'inst-b')).toBe(true);
    expect(await podB.listForUser(alice.userId, afterTtl + 2_000)).toEqual([]);

    // Stale 24h pruning removes expired records from the DB.
    const tPrune = afterTtl + 10_000;
    await podA.heartbeat(aliceActor, { name: 'stale-bot', runner: 'pi', instance_id: 'inst-s' }, tPrune);
    expect(await podB.listForUser(alice.userId, tPrune + 24 * 60 * 60 * 1000 + 1)).toEqual([]);
  });
});

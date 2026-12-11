/**
 * Server-side always-on agent optimizations:
 *
 * 1. Inverted inbox replay: scan the new events first, authorize only the artifacts they name,
 *    and never walk the library when nothing changed.
 * 2. Presence heartbeat: model/host/active runs/daemon version on a single ping, and a batch
 *    that isolates a leased handle's 409 from the rest of the batch.
 * 3. Run telemetry: model and token counts persisted on the latest run and returned on comments.
 * 4. Run retry: human-only re-dispatch of a comment's agent run.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../src/context.js';
import type { Comment } from '../src/db/types.js';
import { AgentInboxService } from '../src/services/agentInbox.js';
import { AGENT_ONLINE_TTL_MS } from '../src/services/agentRegistry.js';
import type { UserInboxEvent } from '../src/services/broker.js';
import { agentRouteRule } from '../src/routes/api.js';
import { hashToken } from '../src/services/crypto.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import {
  agentRequest,
  createArtifact,
  grant,
  mintToken,
  signIn,
  webRequest,
  type Session,
} from './support.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

type CommentView = { id: string; created_at: number; sent_to_agent: boolean; agent_runs: Record<string, unknown>[] };

async function addComment(
  session: Session,
  slug: string,
  body: string,
): Promise<CommentView> {
  const res = await webRequest(harness!, session, `/api/v1/artifacts/${slug}/comments`, {
    method: 'POST',
    body: { body },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as { comment: CommentView }).comment;
}

async function heartbeat(token: string, body: Record<string, unknown>): Promise<Awaited<ReturnType<typeof jsonRequest>>> {
  return jsonRequest(harness!.app, '/api/v1/agents/heartbeat', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function retry(session: Session, slug: string, commentId: string): Promise<Awaited<ReturnType<typeof jsonRequest>>> {
  return webRequest(harness!, session, `/api/v1/artifacts/${slug}/comments/${commentId}/retry`, { method: 'POST' });
}

/** AI-3 artifact-scoped token: usable only on `slugs`, like a daemon token minted for one artifact. */
async function mintScopedToken(userId: string, slugs: string[]): Promise<string> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  await harness!.repo.insertToken({
    id: crypto.randomUUID(),
    userId,
    kind: 'static',
    name: 'scoped',
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes: ['curio:read'],
    artifactScopeJson: JSON.stringify(slugs),
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  });
  return token;
}

/** Token actor as the service layer receives it (for direct service calls). */
function tokenActor(session: Session): Actor {
  return {
    kind: 'agent',
    userId: session.userId,
    email: session.email,
    user: null,
    scopes: ['curio:read'],
    artifactScope: null,
    tokenId: 'tok-agent-optimizations',
    tokenName: 'daemon',
    sessionId: null,
    clientSessionId: null,
    clientName: 'daemon',
    via: 'agent',
    authSource: 'token',
    ip: null,
    userAgent: null,
  };
}

/** Every user-scoped inbox event delivered to `userId` from now on. */
function collectInbox(userId: string): { events: UserInboxEvent[]; stop: () => void } {
  const events: UserInboxEvent[] = [];
  const subscription = harness!.curio.deps.broker.subscribeUser(userId, (event) => events.push(event));
  return { events, stop: () => subscription.unsubscribe() };
}

async function inbox(token: string, since: number): Promise<{ events: UserInboxEvent[]; truncated: boolean; now: number }> {
  const res = await jsonRequest(harness!.app, `/api/v1/agents/inbox?since=${since}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { events: UserInboxEvent[]; truncated: boolean; now: number };
}

describe('inverted agent inbox replay', () => {
  it('answers an idle window with two indexed scans and no artifact lookup', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'idle-owner@example.com');
    // Two owned artifacts prove the replay no longer pages through the library to find nothing.
    await createArtifact(harness, alice, { title: 'Idle one', content: '# One\n' });
    await createArtifact(harness, alice, { title: 'Idle two', content: '# Two\n' });
    const token = await mintToken(harness, alice.userId, ['curio:read']);

    const queries = vi.spyOn(harness.repo.query, 'all');
    const libraryWalk = vi.spyOn(harness.repo, 'listArtifacts');
    const artifactLookup = vi.spyOn(harness.repo, 'listArtifactsByIds');
    try {
      const replay = await new AgentInboxService({ repo: harness.repo }).replay(tokenActor(alice), Date.now() - 60_000);
      expect(replay.events).toEqual([]);
      expect(replay.truncated).toBe(false);
      expect(typeof replay.now).toBe('number');
      // One range scan per table (comments, pending edits) and nothing else.
      expect(queries).toHaveBeenCalledTimes(2);
      expect(libraryWalk).not.toHaveBeenCalled();
      expect(artifactLookup).not.toHaveBeenCalled();
    } finally {
      queries.mockRestore();
      libraryWalk.mockRestore();
      artifactLookup.mockRestore();
    }

    const res = await inbox(token, Date.now() - 60_000);
    expect(res.truncated).toBe(false);
  });

  it('scans new events first and keeps only owned or shared non-public artifacts, with mentioned_handles', async () => {
    // Public links are an operator policy; the public-artifact case needs them enabled.
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const alice = await signIn(harness, 'filter-alice@example.com');
    const bob = await signIn(harness, 'filter-bob@example.com');
    const mallory = await signIn(harness, 'filter-mallory@example.com');
    const aliceToken = await mintToken(harness, alice.userId, ['curio:read', 'curio:comment']);

    const owned = await createArtifact(harness, alice, { title: 'Owned', content: '# Owned\n' });
    const shared = await createArtifact(harness, bob, { title: 'Shared', content: '# Shared\n' });
    const foldered = await createArtifact(harness, bob, { title: 'Foldered', content: '# Foldered\n' });
    const linked = await createArtifact(harness, alice, { title: 'Linked', content: '# Linked\n' });
    const trashed = await createArtifact(harness, alice, { title: 'Trashed', content: '# Trashed\n' });
    const scopedIn = await createArtifact(harness, alice, { title: 'Scoped in', content: '# Scoped\n' });
    const scopedOut = await createArtifact(harness, alice, { title: 'Scoped out', content: '# Scoped\n' });
    const foreign = await createArtifact(harness, mallory, { title: 'Foreign', content: '# Foreign\n' });

    // Written before the cursor: never replayed.
    const old = await addComment(alice, owned.slug, 'older than the cursor');
    const since = old.created_at + 1;

    const mentioned = await addComment(alice, owned.slug, 'Please have @Reviewer and @pi-sec look at this');
    // Alice is granted only after the comment exists; replay checks access now, not at creation time.
    const sharedComment = await addComment(bob, shared.slug, 'shared with alice later');
    await grant(harness, shared.id, alice.email, 'editor');

    const folder = await webRequest(harness, bob, '/api/v1/folders', { method: 'POST', body: { name: 'Replay folder' } });
    expect(folder.status, JSON.stringify(folder.body)).toBe(201);
    const folderId = (folder.body as { folder: { id: string } }).folder.id;
    const folderGrant = await webRequest(harness, bob, `/api/v1/folders/${folderId}/grants`, {
      method: 'POST',
      body: { emails: [alice.email], role: 'viewer' },
    });
    expect(folderGrant.status, JSON.stringify(folderGrant.body)).toBe(200);
    const filed = await webRequest(harness, bob, `/api/v1/artifacts/${foldered.slug}/folder`, {
      method: 'PATCH',
      body: { folder_id: folderId },
    });
    expect(filed.status, JSON.stringify(filed.body)).toBe(200);
    const folderedComment = await addComment(bob, foldered.slug, 'reached through a folder grant');

    const linkedComment = await addComment(alice, linked.slug, 'written before the link was enabled');
    const publicLink = await webRequest(harness, alice, `/api/v1/artifacts/${linked.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(publicLink.status, JSON.stringify(publicLink.body)).toBe(200);

    const trashedComment = await addComment(alice, trashed.slug, 'deleted with its artifact');
    const removed = await webRequest(harness, alice, `/api/v1/artifacts/${trashed.slug}`, { method: 'DELETE' });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);

    const foreignComment = await addComment(mallory, foreign.slug, 'nobody else may see this');
    const foreignEdit = await webRequest(harness, mallory, `/api/v1/artifacts/${foreign.slug}/pending-edits`, {
      method: 'POST',
      body: { anchor: { kind: 'markdown_range', quote: 'Foreign' }, excerpt: 'Foreign', instruction: 'Rename' },
    });
    expect(foreignEdit.status, JSON.stringify(foreignEdit.body)).toBe(201);

    const scopedInComment = await addComment(alice, scopedIn.slug, 'inside the token scope');
    const scopedOutComment = await addComment(alice, scopedOut.slug, 'outside the token scope');

    // Agent-authored comments replay only as hand-offs (an @mention of a registered handle).
    expect((await heartbeat(aliceToken, { name: 'qa', instance_id: 'qa-1' })).status).toBe(200);
    const agentComment = (body: string) =>
      jsonRequest(harness!.app, `/api/v1/artifacts/${owned.slug}/comments`, {
        method: 'POST',
        headers: { authorization: `Bearer ${aliceToken}`, 'x-curio-client': 'programmer' },
        body: JSON.stringify({ body }),
      });
    const handoffRes = await agentComment('[@programmer] Implemented. @qa please review.');
    expect(handoffRes.status, JSON.stringify(handoffRes.body)).toBe(201);
    expect((handoffRes.body as { comment: { sent_to_agent: boolean } }).comment.sent_to_agent).toBe(true);
    const handoff = (handoffRes.body as { comment: { id: string } }).comment;
    const plainReplyRes = await agentComment('[@programmer] standalone reply');
    expect(plainReplyRes.status, JSON.stringify(plainReplyRes.body)).toBe(201);
    expect((plainReplyRes.body as { comment: { sent_to_agent: boolean } }).comment.sent_to_agent).toBe(false);
    const plainReply = (plainReplyRes.body as { comment: { id: string } }).comment;

    const edit = await webRequest(harness, alice, `/api/v1/artifacts/${owned.slug}/pending-edits`, {
      method: 'POST',
      body: { anchor: { kind: 'markdown_range', quote: 'Owned' }, excerpt: 'Owned', instruction: 'Rename' },
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(201);
    const requestId = (edit.body as { request: { id: string } }).request.id;

    const libraryWalk = vi.spyOn(harness.repo, 'listArtifacts');
    const artifactLookup = vi.spyOn(harness.repo, 'listArtifactsByIds');
    try {
      const { events, truncated } = await inbox(aliceToken, since);
      expect(truncated).toBe(false);

      // Owned artifacts (including the two that only an artifact-scoped token separates),
      // folder-inherited and shared artifacts replay; public, deleted, other users' private, and
      // pre-cursor rows never do.
      const replayedComments = events.flatMap((event) => (event.kind === 'comment_created' ? [event.comment_id] : []));
      expect(replayedComments).toEqual([
        mentioned.id,
        sharedComment.id,
        folderedComment.id,
        scopedInComment.id,
        scopedOutComment.id,
        handoff.id,
      ]);
      const replayedEdits = events.flatMap((event) => (event.kind === 'pending_edit_created' ? [event.request_id] : []));
      expect(replayedEdits).toEqual([requestId]);
      for (const hidden of [old.id, linkedComment.id, trashedComment.id, foreignComment.id, plainReply.id]) {
        expect(replayedComments, hidden).not.toContain(hidden);
      }

      // Events come back oldest first, and comment events name the handles mentioned in the body.
      expect(events).toEqual([...events].sort((a, b) => a.ts - b.ts || a.event_id.localeCompare(b.event_id)));
      expect(events.find((event) => event.comment_id === mentioned.id)).toMatchObject({
        type: 'agent_inbox',
        kind: 'comment_created',
        event_id: `comment:${mentioned.id}`,
        artifact_slug: owned.slug,
        artifact_id: owned.id,
        author_email: alice.email,
        author_via: 'web',
        parent_id: null,
        mentioned_handles: ['reviewer', 'pi-sec'],
      });
      expect(events.find((event) => event.comment_id === sharedComment.id)).toMatchObject({
        artifact_slug: shared.slug,
        author_email: bob.email,
        mentioned_handles: [],
      });
      expect(events.find((event) => event.comment_id === handoff.id)).toMatchObject({
        author_via: 'agent',
        sent_to_agent: true,
        // `[@programmer]` is the legacy reply prefix, not a mention; only @qa is addressed.
        mentioned_handles: ['qa'],
      });
      expect(events.find((event) => event.request_id === requestId)).toMatchObject({
        kind: 'pending_edit_created',
        artifact_slug: owned.slug,
        author_email: alice.email,
        author_via: 'web',
      });

      // No library walk: the candidate artifacts were authorized through one lookup.
      expect(libraryWalk).not.toHaveBeenCalled();
      expect(artifactLookup).toHaveBeenCalledTimes(1);
    } finally {
      libraryWalk.mockRestore();
      artifactLookup.mockRestore();
    }

    // Another user's daemon sees only its own artifacts.
    const malloryToken = await mintToken(harness, mallory.userId, ['curio:read']);
    const malloryView = await inbox(malloryToken, since);
    const malloryIds = malloryView.events.map((event) => event.comment_id ?? event.request_id);
    expect(malloryIds).toHaveLength(2);
    expect(malloryIds).toEqual(expect.arrayContaining([foreignComment.id, foreignEditId(foreignEdit)]));

    // An artifact-scoped token sees only its allowlisted slugs, even among owned artifacts.
    const scopedToken = await mintScopedToken(alice.userId, [scopedIn.slug]);
    const scopedView = await inbox(scopedToken, since);
    expect(scopedView.events.map((event) => event.comment_id)).toEqual([scopedInComment.id]);
    expect(scopedView.events.some((event) => event.comment_id === scopedOutComment.id)).toBe(false);
  });

  it('bounds a replay to `limit` events per kind, oldest first, and reports truncated', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'cap-alice@example.com');
    const artifact = await createArtifact(harness, alice, { title: 'Cap', content: '# Cap\n' });
    const base = Date.now() - 100_000;
    const total = 501;
    for (let i = 0; i < total; i += 1) {
      const comment: Comment = {
        id: `cap-${String(i).padStart(3, '0')}`,
        artifactId: artifact.id,
        anchorKind: null,
        anchorJson: null,
        version: 1,
        authorId: alice.userId,
        authorVia: 'web',
        agentName: null,
        parentId: null,
        body: `bulk ${i}`,
        sentToAgent: false,
        createdAt: base + i,
        resolvedAt: null,
      };
      await harness.repo.insertComment(comment);
    }
    const service = new AgentInboxService({ repo: harness.repo });

    const first = await service.replay(tokenActor(alice), base, 100);
    expect(first.events).toHaveLength(100);
    expect(first.truncated).toBe(true);
    expect(first.events.map((event) => event.comment_id)).toEqual(
      Array.from({ length: 100 }, (_, i) => `cap-${String(i).padStart(3, '0')}`),
    );
    expect(first.events.map((event) => event.ts)).toEqual([...first.events.map((event) => event.ts)].sort((a, b) => a - b));

    // Continuing from the last delivered timestamp resumes exactly where the first replay stopped.
    const resumed = await service.replay(tokenActor(alice), first.events[99]!.ts + 1, 100);
    expect(resumed.events).toHaveLength(100);
    expect(resumed.truncated).toBe(true);
    expect(resumed.events[0]!.comment_id).toBe('cap-100');
    expect(resumed.events[99]!.comment_id).toBe('cap-199');

    // The tail fits: the last replay is complete and not truncated.
    const tail = await service.replay(tokenActor(alice), base + 500, 100);
    expect(tail.events.map((event) => event.comment_id)).toEqual(['cap-500']);
    expect(tail.truncated).toBe(false);

    // `limit` is clamped to the 100-event ceiling however large the caller asks for.
    const oversized = await service.replay(tokenActor(alice), base, 100_000);
    expect(oversized.events).toHaveLength(100);
    expect(oversized.truncated).toBe(true);
  });
});

/** Request id of a created pending edit response. */
function foreignEditId(res: Awaited<ReturnType<typeof jsonRequest>>): string {
  return (res.body as { request: { id: string } }).request.id;
}

describe('agent presence heartbeat', () => {
  it('stores and returns presence metadata on a single heartbeat, keeping values a later ping omits', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'presence-alice@example.com');
    const bob = await signIn(harness, 'presence-bob@example.com');
    const aliceToken = await mintToken(harness, alice.userId, ['curio:read']);
    const bobToken = await mintToken(harness, bob.userId, ['curio:read']);

    const first = await heartbeat(aliceToken, {
      name: 'pi-sec',
      runner: 'pi',
      instance_id: 'inst-1',
      model: ' gpt-5-codex ',
      host: 'laptop-01',
      active_runs: 2,
      daemon_version: '0.9.1',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toEqual({
      agent: {
        handle: 'pi-sec',
        runner: 'pi',
        description: null,
        catch_all: false,
        token_name: 'regression',
        model: 'gpt-5-codex',
        host: 'laptop-01',
        active_runs: 2,
        daemon_version: '0.9.1',
        online: true,
        first_seen_at: expect.any(Number),
        last_seen_at: expect.any(Number),
      },
      ttl_ms: 120_000,
      known_handles: ['pi-sec'],
    });

    // A ping that omits the metadata keeps what the daemon last reported.
    const quiet = await heartbeat(aliceToken, { name: 'pi-sec', instance_id: 'inst-1' });
    expect(quiet.status).toBe(200);
    expect((quiet.body as { agent: Record<string, unknown> }).agent).toMatchObject({
      model: 'gpt-5-codex',
      host: 'laptop-01',
      active_runs: 2,
      daemon_version: '0.9.1',
    });

    // An explicit null clears a text field; a reported active_runs replaces the old count.
    const cleared = await heartbeat(aliceToken, { name: 'pi-sec', instance_id: 'inst-1', model: null, active_runs: 0 });
    expect(cleared.status).toBe(200);
    expect((cleared.body as { agent: Record<string, unknown> }).agent).toMatchObject({
      model: null,
      host: 'laptop-01',
      active_runs: 0,
      daemon_version: '0.9.1',
    });

    // A daemon that reports no metadata gets the neutral defaults.
    const plain = await heartbeat(aliceToken, { name: 'pi-plain', runner: 'claude' });
    expect(plain.status).toBe(200);
    expect((plain.body as { agent: Record<string, unknown> }).agent).toMatchObject({
      handle: 'pi-plain',
      model: null,
      host: null,
      active_runs: 0,
      daemon_version: null,
    });
    expect([...((plain.body as { known_handles: string[] }).known_handles)].sort()).toEqual(['pi-plain', 'pi-sec']);

    // The stored row and the listing expose the same values the heartbeat returned.
    expect(await harness.repo.findConnectedAgent(alice.userId, 'pi-sec')).toMatchObject({
      instanceId: 'inst-1',
      model: null,
      host: 'laptop-01',
      activeRuns: 0,
      daemonVersion: '0.9.1',
    });
    const listed = await webRequest(harness, alice, '/api/v1/agents');
    const agents = (listed.body as { agents: Record<string, unknown>[] }).agents;
    expect(agents.find((agent) => agent.handle === 'pi-plain')).toMatchObject({
      model: null,
      host: null,
      active_runs: 0,
      daemon_version: null,
    });

    // `known_handles` lists only the caller's own registrations, never another user's.
    const bobHeartbeat = await heartbeat(bobToken, { name: 'pi-sec', instance_id: 'bob-1' });
    expect(bobHeartbeat.status, JSON.stringify(bobHeartbeat.body)).toBe(200);
    expect((bobHeartbeat.body as { known_handles: string[] }).known_handles).toEqual(['pi-sec']);
    expect(await harness.repo.listConnectedAgentsForUser(bob.userId)).toHaveLength(1);
    expect(AGENT_ONLINE_TTL_MS).toBe(120_000);
  });

  it('handles a batch per handle: valid handles are stored and a leased handle is refused 409 on its own', async () => {
    harness = await createHarness();
    const alice = await signIn(harness, 'batch-alice@example.com');
    const token = await mintToken(harness, alice.userId, ['curio:read']);

    // Another daemon currently holds @busy.
    const holder = await heartbeat(token, { name: 'busy', instance_id: 'inst-holder', host: 'other-host' });
    expect(holder.status, JSON.stringify(holder.body)).toBe(200);
    const holderSeenAt = (holder.body as { agent: { last_seen_at: number } }).agent.last_seen_at;

    const batch = await heartbeat(token, {
      agents: [
        { name: 'alpha', instance_id: 'inst-batch', model: 'model-a', active_runs: 1 },
        { name: 'busy', instance_id: 'inst-batch' },
        { name: 'gamma', instance_id: 'inst-batch', daemon_version: '1.2.3', host: 'batch-host' },
      ],
    });
    expect(batch.status, JSON.stringify(batch.body)).toBe(200);
    const body = batch.body as {
      agents: Record<string, unknown>[];
      results: Record<string, unknown>[];
      known_handles: string[];
      ttl_ms: number;
    };
    expect(body.agents.map((agent) => agent.handle)).toEqual(['alpha', 'gamma']);
    expect(body.agents[0]).toMatchObject({ model: 'model-a', active_runs: 1 });
    expect(body.agents[1]).toMatchObject({ daemon_version: '1.2.3', host: 'batch-host' });
    // One outcome per input, in input order: the conflict is that handle's result alone.
    expect(body.results).toHaveLength(3);
    expect(body.results[0]).toMatchObject({ handle: 'alpha', ok: true, agent: { handle: 'alpha' } });
    expect(body.results[1]).toEqual({
      handle: 'busy',
      ok: false,
      status: 409,
      error: 'handle_in_use',
      message: expect.stringContaining('@busy'),
      last_seen_at: holderSeenAt,
    });
    expect(body.results[2]).toMatchObject({ handle: 'gamma', ok: true, agent: { handle: 'gamma' } });
    expect(body.ttl_ms).toBe(120_000);
    expect([...body.known_handles].sort()).toEqual(['alpha', 'busy', 'gamma']);

    // The refusal stored nothing for the batch instance and left the holder's lease intact.
    expect(await harness.repo.findConnectedAgent(alice.userId, 'busy')).toMatchObject({
      instanceId: 'inst-holder',
      host: 'other-host',
    });
    const asBatchInstance = await heartbeat(token, { name: 'busy', instance_id: 'inst-batch' });
    expect(asBatchInstance.status).toBe(409);
    expect((asBatchInstance.body as { error: string }).error).toBe('handle_in_use');
    const asHolder = await heartbeat(token, { name: 'busy', instance_id: 'inst-holder' });
    expect(asHolder.status).toBe(200);

    // The batch schema validates every agent before any is stored.
    const malformed = await heartbeat(token, { agents: [{ name: 'valid-one' }, { name: 'bad name!' }] });
    expect(malformed.status).toBe(400);
    expect(await harness.repo.findConnectedAgent(alice.userId, 'valid-one')).toBeUndefined();
    expect((await heartbeat(token, { agents: [] })).status).toBe(400);
    // A single heartbeat stays strict: it neither accepts a batch key nor unknown metadata.
    const mixed = await heartbeat(token, { name: 'solo', agents: [{ name: 'nested' }] });
    expect(mixed.status).toBe(400);
    expect(await harness.repo.findConnectedAgent(alice.userId, 'solo')).toBeUndefined();
    expect(await harness.repo.findConnectedAgent(alice.userId, 'nested')).toBeUndefined();
  });
});

describe('agent run telemetry', () => {
  it('persists the model and token counts of the latest run and returns them on comment views', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'telemetry-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Telemetry', content: '# Telemetry\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment'], 'pi-sec');
    const comment = await addComment(owner, artifact.slug, '@pi-sec summarize this');
    const run = (extra: Record<string, unknown>) =>
      jsonRequest(harness!.app, '/api/v1/agents/run', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          slug: artifact.slug,
          comment_id: comment.id,
          handle: 'pi-sec',
          status: 'done',
          started_at: 1_700_000_000_000,
          ended_at: 1_700_000_042_000,
          duration_ms: 42_000,
          step_count: 12,
          ...extra,
        }),
      });
    const listedRuns = async (): Promise<Record<string, unknown>[]> => {
      const res = await webRequest(harness!, owner, `/api/v1/artifacts/${artifact.slug}/comments`);
      const found = (res.body as { comments: CommentView[] }).comments.find((entry) => entry.id === comment.id);
      return found!.agent_runs;
    };

    const done = await run({ model: 'gpt-5-codex', input_tokens: 12_345, output_tokens: 678, cache_read_tokens: 9_000 });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toEqual({ ok: true, ts: expect.any(Number) });
    expect(await listedRuns()).toEqual([
      {
        handle: 'pi-sec',
        status: 'done',
        started_at: 1_700_000_000_000,
        ended_at: 1_700_000_042_000,
        duration_ms: 42_000,
        step_count: 12,
        error: null,
        model: 'gpt-5-codex',
        input_tokens: 12_345,
        output_tokens: 678,
        cache_read_tokens: 9_000,
      },
    ]);
    expect(await harness.repo.listAgentRuns([comment.id])).toMatchObject([
      { model: 'gpt-5-codex', inputTokens: 12_345, outputTokens: 678, cacheReadTokens: 9_000 },
    ]);
    // The artifact page's inline comments carry the same summaries.
    const page = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}?include_comments=true`);
    const inline = (page.body as { comments: CommentView[] }).comments.find((entry) => entry.id === comment.id);
    expect(inline!.agent_runs).toEqual(await listedRuns());

    // The latest run wins: a re-run that reports no telemetry replaces the previous values.
    const bare = await run({ status: 'error', step_count: 3, error: 'tests failed' });
    expect(bare.status, JSON.stringify(bare.body)).toBe(200);
    expect(await listedRuns()).toEqual([
      expect.objectContaining({ status: 'error', step_count: 3, model: null, input_tokens: null, output_tokens: null, cache_read_tokens: null }),
    ]);

    // Telemetry is validated like the rest of the summary, before anything is written.
    expect((await run({ input_tokens: -1 })).status).toBe(400);
    expect((await run({ cache_read_tokens: 1.5 })).status).toBe(400);
    expect((await run({ total_tokens: 5 })).status).toBe(400);
  });
});

describe('run retry (POST /api/v1/artifacts/:slug/comments/:id/retry)', () => {
  it('is human-only and limited to the owner, editors, or the author of the comment', async () => {
    // The route rule refuses agent credentials before the handler, and only for the retry leaf.
    expect(agentRouteRule('POST', '/api/v1/artifacts/s/comments/c/retry')).toBe('human');
    expect(agentRouteRule('POST', '/api/v1/artifacts/s/comments/c/resolve')).toBe('curio:comment');
    expect(agentRouteRule('POST', '/api/v1/artifacts/s/comments/c/reactions')).toBe('curio:comment');

    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'retry-owner@example.com');
    const editor = await signIn(harness, 'retry-editor@example.com');
    const author = await signIn(harness, 'retry-author@example.com');
    const viewer = await signIn(harness, 'retry-viewer@example.com');
    const contributor = await signIn(harness, 'retry-contributor@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Retry auth', content: '# Retry\n' });
    await grant(harness, artifact.id, editor.email, 'editor');
    await grant(harness, artifact.id, viewer.email, 'viewer');
    await grant(harness, artifact.id, contributor.email, 'contributor');
    const thread = await addComment(editor, artifact.slug, '@pi-sec check this');
    // `author` wrote their comment while they could comment, then was downgraded to viewer: the
    // author rule still lets them retry their own comment, but nobody else's.
    await grant(harness, artifact.id, author.email, 'contributor');
    const own = await addComment(author, artifact.slug, 'my own note for the agent');
    await grant(harness, artifact.id, author.email, 'viewer');
    const ownerToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment', 'curio:write']);

    // Allowed: the owner, an editor, and the author of the comment (even with a viewer role).
    for (const [session, commentId] of [
      [owner, thread.id],
      [editor, thread.id],
      [author, own.id],
    ] as const) {
      const res = await retry(session, artifact.slug, commentId);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ ok: true, comment_id: commentId, retried: true, ts: expect.any(Number) });
    }

    // Refused with a uniform 403: a viewer (even one who authored a different comment), a
    // contributor who did not author the comment, and any agent credential, the owner's own included.
    for (const session of [author, viewer, contributor]) {
      const res = await retry(session, artifact.slug, thread.id);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body).toMatchObject({ error: 'access_denied' });
    }
    const asAgent = await agentRequest(harness, ownerToken, `/api/v1/artifacts/${artifact.slug}/comments/${thread.id}/retry`, {
      method: 'POST',
    });
    expect(asAgent.status).toBe(403);
    expect(asAgent.body).toMatchObject({ error: 'access_denied' });
    // The service repeats the rule for any caller that reaches it without the route rule.
    await expect(harness.curio.deps.comments.retryAgentRun(tokenActor(owner), artifact.slug, thread.id)).rejects.toMatchObject({
      status: 403,
      code: 'access_denied',
    });
    // Nothing about the refused requests reached the agents or the audit log.
    expect(await harness.repo.listAudit({ action: 'agent.run.retried', artifactId: artifact.id })).toHaveLength(3);

    // Anonymous callers are unauthenticated; a missing or cross-artifact comment is a 404.
    const anonymous = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/comments/${thread.id}/retry`, {
      method: 'POST',
    });
    expect(anonymous.status).toBe(401);
    const other = await createArtifact(harness, owner, { title: 'Other', content: '# Other\n' });
    const otherComment = await addComment(owner, other.slug, 'lives on another artifact');
    for (const commentId of ['no-such-comment', otherComment.id]) {
      const res = await retry(owner, artifact.slug, commentId);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    }

    // A public link closes the comment surface to retries as well, even for the owner (CO-3).
    const linked = await createArtifact(harness, owner, { title: 'Linked', content: '# Linked\n' });
    const linkedComment = await addComment(owner, linked.slug, 'written before the link was enabled');
    const publicLink = await webRequest(harness, owner, `/api/v1/artifacts/${linked.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(publicLink.status, JSON.stringify(publicLink.body)).toBe(200);
    const onPublic = await retry(owner, linked.slug, linkedComment.id);
    expect(onPublic.status).toBe(403);
    expect(onPublic.body).toMatchObject({ error: 'access_denied' });
  });

  it('clears ❌ and 🚫 reactions, audits the request, and re-dispatches a retry inbox event', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'retry-effects-owner@example.com');
    const editor = await signIn(harness, 'retry-effects-editor@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Retry effects', content: '# Effects\n' });
    await grant(harness, artifact.id, editor.email, 'editor');
    const ownerToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment'], 'pi-sec');
    const editorToken = await mintToken(harness, editor.userId, ['curio:read']);
    // The owner runs @pi-sec, so the comment below is routed to an agent.
    expect((await heartbeat(ownerToken, { name: 'pi-sec', instance_id: 'owner-1' })).status).toBe(200);

    const ownerInbox = collectInbox(owner.userId);
    const editorInbox = collectInbox(editor.userId);
    try {
      const comment = await addComment(editor, artifact.slug, '@pi-sec and @reviewer please check');
      // A live comment_created event already carries the handles named in the body.
      const created = ownerInbox.events.find((event) => event.comment_id === comment.id && event.retry !== true);
      expect(created).toMatchObject({
        type: 'agent_inbox',
        kind: 'comment_created',
        artifact_slug: artifact.slug,
        sent_to_agent: true,
        mentioned_handles: ['pi-sec', 'reviewer'],
      });
      expect(created!.retry).toBeUndefined();

      const reactions = `/api/v1/artifacts/${artifact.slug}/comments/${comment.id}/reactions`;
      const react = (emoji: string) => webRequest(harness!, editor, reactions, { method: 'POST', body: { emoji } });
      // A failed run left ❌ from the daemon and from a reader; a human then cancelled with 🚫.
      expect((await agentRequest(harness, ownerToken, reactions, { method: 'POST', body: { emoji: '❌' } })).status).toBe(200);
      expect((await react('❌')).status).toBe(200);
      expect((await react('🚫')).status).toBe(200);
      // An unrelated reaction must survive the retry.
      expect((await react('👍')).status).toBe(200);
      const emojis = async () => (await harness!.repo.listReactions([comment.id])).map((reaction) => reaction.emoji).sort();
      expect(await emojis()).toEqual(['❌', '❌', '👍', '🚫']);

      const retried = await retry(editor, artifact.slug, comment.id);
      expect(retried.status, JSON.stringify(retried.body)).toBe(200);

      // Only the failure marker and the cancel signal were removed, whoever placed them.
      expect(await emojis()).toEqual(['👍']);
      const listed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`);
      const view = (listed.body as { comments: { id: string; reactions: unknown[] }[] }).comments.find((entry) => entry.id === comment.id);
      expect(view!.reactions).toEqual([{ emoji: '👍', count: 1, mine: false }]);

      // The audit row records who retried what, and nothing of the comment body (AC-8).
      const audits = await harness.repo.listAudit({ action: 'agent.run.retried', artifactId: artifact.id });
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actorType: 'human', actorId: editor.userId, artifactId: artifact.id });
      expect(audits[0]!.details).toMatchObject({ slug: artifact.slug, comment_id: comment.id });
      expect(JSON.stringify(audits)).not.toContain('please check');

      // The owner's daemon is asked to retry; the editor runs no agent yet, so nothing was sent to them.
      const ownerRetries = () => ownerInbox.events.filter((event) => event.retry === true);
      expect(ownerRetries()).toHaveLength(1);
      expect(ownerRetries()[0]).toMatchObject({
        type: 'agent_inbox',
        kind: 'comment_created',
        artifact_slug: artifact.slug,
        artifact_id: artifact.id,
        comment_id: comment.id,
        author_email: editor.email,
        author_via: 'web',
        parent_id: null,
        sent_to_agent: true,
        mentioned_handles: ['pi-sec', 'reviewer'],
        retry: true,
      });
      expect(ownerRetries()[0]!.event_id).toMatch(new RegExp(`^comment:${comment.id}:retry:\\d+$`));
      expect(editorInbox.events.filter((event) => event.retry === true)).toEqual([]);

      // Once the editor runs a connected agent of their own (not one named in the comment),
      // their daemon is woken too, and every retry is published as its own event.
      expect((await heartbeat(editorToken, { name: 'editor-bot', instance_id: 'editor-1' })).status).toBe(200);
      expect((await retry(editor, artifact.slug, comment.id)).status).toBe(200);
      expect(editorInbox.events.filter((event) => event.retry === true)).toHaveLength(1);
      expect(ownerRetries()).toHaveLength(2);
    } finally {
      ownerInbox.stop();
      editorInbox.stop();
    }
  });
});

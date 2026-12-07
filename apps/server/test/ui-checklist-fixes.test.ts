/**
 * Regression suite for UI checklist server-side fixes (#1, #4, #8, #12, #13).
 */

import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { createCurioServer } from '../src/server.js';
import { hashToken } from '../src/services/crypto.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;
let servers: http.Server[] = [];

afterEach(async () => {
  for (const srv of servers) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  servers = [];
  if (harness) await harness.close();
  harness = undefined;
});

function startHttpServer(h: Harness): Promise<{ server: http.Server; baseUrl: string }> {
  const server = createCurioServer(h.curio);
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP address'));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('#1: Board parent_id: null on parent card deletion', () => {
  const BOARD_WITH_HIERARCHY = {
    version: 1 as const,
    columns: [
      { id: 'todo', title: 'To Do' },
      { id: 'done', title: 'Done' },
    ],
    cards: [
      { id: 'epic-1', column_id: 'todo', title: 'Epic Parent', type: 'epic' as const },
      { id: 'sub-1', column_id: 'todo', title: 'Orphaned Child', type: 'subtask' as const, parent_id: 'epic-1' },
      { id: 'other-1', column_id: 'todo', title: 'Unrelated Task', type: 'task' as const },
    ],
  };

  it('cleanly deletes a parent card while setting parent_id: null on its child (fresh and stale 3-way merge)', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'board-parent-null@example.com');
    const created = await createArtifact(harness, owner, {
      title: 'Hierarchy Board',
      type: 'application/vnd.curio.board+json',
      content: JSON.stringify(BOARD_WITH_HIERARCHY, null, 2),
    });

    // 1. Fresh parent_version: delete epic-1 and set sub-1.parent_id = null.
    const freshUpdate = {
      ...BOARD_WITH_HIERARCHY,
      cards: [
        { id: 'sub-1', column_id: 'todo', title: 'Orphaned Child', type: 'subtask' as const, parent_id: null },
        { id: 'other-1', column_id: 'todo', title: 'Unrelated Task', type: 'task' as const },
      ],
    };
    const resFresh = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: JSON.stringify(freshUpdate, null, 2), change_note: 'Delete epic-1' },
    });
    expect(resFresh.status, JSON.stringify(resFresh.body)).toBe(200);
    expect((resFresh.body as { version: number }).version).toBe(2);

    const viewAfterFresh = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`);
    const parsedFresh = JSON.parse(
      (viewAfterFresh.body as { version: { content: string } }).version.content,
    ) as typeof freshUpdate;
    expect(parsedFresh.cards.find((c) => c.id === 'epic-1')).toBeUndefined();
    expect(parsedFresh.cards.find((c) => c.id === 'sub-1')?.parent_id).toBeNull();

    // 2. Stale parent_version 3-way merge:
    // Reset to a board with parent + child + unrelated card at v3.
    const baseV3 = {
      ...BOARD_WITH_HIERARCHY,
      cards: [
        { id: 'epic-2', column_id: 'todo', title: 'Epic 2', type: 'epic' as const },
        { id: 'sub-2', column_id: 'todo', title: 'Child 2', type: 'subtask' as const, parent_id: 'epic-2' },
        { id: 'other-2', column_id: 'todo', title: 'Unrelated 2', type: 'task' as const },
      ],
    };
    const putV3 = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PUT',
      body: { parent_version: 2, content: JSON.stringify(baseV3, null, 2) },
    });
    expect(putV3.status).toBe(200);

    // Concurrent writer A moves unrelated card other-2 -> done (v4).
    const moveUnrelated = {
      ...baseV3,
      cards: [
        baseV3.cards[0]!,
        baseV3.cards[1]!,
        { id: 'other-2', column_id: 'done', title: 'Unrelated 2', type: 'task' as const },
      ],
    };
    const putV4 = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PUT',
      body: { parent_version: 3, content: JSON.stringify(moveUnrelated, null, 2) },
    });
    expect(putV4.status).toBe(200);

    // Concurrent writer B (stale parent_version: 3) deletes epic-2 and sets sub-2.parent_id = null.
    const deleteParentStale = {
      ...baseV3,
      cards: [
        { id: 'sub-2', column_id: 'todo', title: 'Child 2', type: 'subtask' as const, parent_id: null },
        baseV3.cards[2]!,
      ],
    };
    const putV5 = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PUT',
      body: { parent_version: 3, content: JSON.stringify(deleteParentStale, null, 2) },
    });
    expect(putV5.status, JSON.stringify(putV5.body)).toBe(200);
    expect((putV5.body as { version: number }).version).toBe(5);

    const viewAfterMerge = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`);
    const parsedMerge = JSON.parse(
      (viewAfterMerge.body as { version: { content: string } }).version.content,
    ) as { cards: { id: string; column_id: string; parent_id?: string | null }[] };
    expect(parsedMerge.cards.find((c) => c.id === 'epic-2')).toBeUndefined();
    expect(parsedMerge.cards.find((c) => c.id === 'sub-2')?.parent_id).toBeNull();
    expect(parsedMerge.cards.find((c) => c.id === 'other-2')?.column_id).toBe('done');

    // 3. Conflict check: if concurrent writer A added a new child referencing epic-3 while writer B deleted epic-3 -> 409.
    const baseV6 = {
      ...BOARD_WITH_HIERARCHY,
      cards: [
        { id: 'epic-3', column_id: 'todo', title: 'Epic 3', type: 'epic' as const },
        { id: 'other-3', column_id: 'todo', title: 'Other 3', type: 'task' as const },
      ],
    };
    expect(
      (
        await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
          method: 'PUT',
          body: { parent_version: 5, content: JSON.stringify(baseV6, null, 2) },
        })
      ).status,
    ).toBe(200);
    const addChild = {
      ...baseV6,
      cards: [
        ...baseV6.cards,
        { id: 'new-child', column_id: 'todo', title: 'New Child', type: 'subtask' as const, parent_id: 'epic-3' },
      ],
    };
    expect(
      (
        await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
          method: 'PUT',
          body: { parent_version: 6, content: JSON.stringify(addChild, null, 2) },
        })
      ).status,
    ).toBe(200);
    const deleteEpic3 = {
      ...baseV6,
      cards: [{ id: 'other-3', column_id: 'todo', title: 'Other 3', type: 'task' as const }],
    };
    const conflictRes = await webRequest(harness, owner, `/api/v1/artifacts/${created.slug}`, {
      method: 'PUT',
      body: { parent_version: 6, content: JSON.stringify(deleteEpic3, null, 2) },
    });
    expect(conflictRes.status).toBe(409);
  });
});

describe('#4: SSE /api/artifacts/:slug/events chunked framing & clean shutdown', () => {
  it('sets no-transform headers, streams updates, and closes chunked transfer cleanly on revocation without premature-close errors', async () => {
    harness = await createHarness();
    const { baseUrl } = await startHttpServer(harness);
    const owner = await signIn(harness, 'sse-owner@example.com');
    const viewer = await signIn(harness, 'sse-viewer@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# SSE Test\n' });
    await grant(harness, artifact.id, 'sse-viewer@example.com', 'viewer');

    const { status, headers, chunks, closedCleanly } = await new Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      chunks: string;
      closedCleanly: boolean;
    }>((resolve, reject) => {
      let body = '';
      let endedCleanly = false;
      const req = http.get(
        `${baseUrl}/api/artifacts/${artifact.slug}/events`,
        { headers: { cookie: `curio_session=${viewer.cookie}` } },
        (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            body += chunk;
            if (body.includes('event: ready') && !body.includes('version_updated')) {
              void webRequest(harness!, owner, `/api/v1/artifacts/${artifact.slug}`, {
                method: 'PUT',
                body: { parent_version: 1, content: '# SSE Updated\n' },
              });
            } else if (body.includes('event: version_updated') && !body.includes('access_revoked')) {
              void webRequest(harness!, owner, `/api/v1/artifacts/${artifact.slug}/revoke`, {
                method: 'POST',
                body: { emails: ['sse-viewer@example.com'] },
              });
            }
          });
          res.on('end', () => {
            endedCleanly = res.complete;
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              chunks: body,
              closedCleanly: endedCleanly,
            });
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      setTimeout(() => {
        req.destroy(new Error(`Timed out waiting for clean SSE close; body=${body}`));
      }, 5000).unref();
    });

    expect(status).toBe(200);
    expect(headers['content-type']).toContain('text/event-stream');
    expect(headers['cache-control']).toBe('no-cache, no-transform');
    expect(headers['x-accel-buffering']).toBe('no');
    expect(closedCleanly).toBe(true);
    expect(chunks).toContain('event: ready');
    expect(chunks).toContain('event: version_updated');
    expect(chunks).toContain('event: access_revoked');
  });

  it('cleans up broker subscriptions when client aborts abruptly', async () => {
    harness = await createHarness();
    const { baseUrl } = await startHttpServer(harness);
    const owner = await signIn(harness, 'sse-abort@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# Abort Test\n' });

    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/api/artifacts/${artifact.slug}/events`,
        { headers: { cookie: `curio_session=${owner.cookie}` } },
        (res) => {
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            buf += chunk;
            if (buf.includes('event: ready')) {
              req.destroy();
              setTimeout(resolve, 50);
            }
          });
          res.on('error', () => {
            // Expected on abrupt req.destroy()
          });
        },
      );
      req.on('error', () => {
        // Expected on req.destroy()
      });
      setTimeout(() => reject(new Error('Timed out waiting for SSE ready')), 4000).unref();
    });

    // Publishing after client abort must not throw or crash.
    expect(() => {
      harness!.curio.deps.broker.publish(artifact.id, {
        type: 'version_updated',
        version: 2,
        updated_at: Date.now(),
        author_via: 'web',
      });
    }).not.toThrow();
  });
});

describe('#8: @mentions parsing for handles, connected agents, and board_card comments', () => {
  it('resolves connected agent @handles and authorized @localpart handles without leaking outsiders', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'owner-mention@example.com');
    const alice = await signIn(harness, 'alice-member@example.com');
    const outsider = await signIn(harness, 'outsider-user@example.com');
    expect(outsider.userId).toBeTruthy();

    const board = await createArtifact(harness, owner, {
      title: 'Mention Board',
      type: 'application/vnd.curio.board+json',
      content: JSON.stringify({
        version: 1,
        columns: [{ id: 'todo', title: 'To Do' }],
        cards: [{ id: 'c1', column_id: 'todo', title: 'Fix mentions' }],
      }),
    });
    await grant(harness, board.id, 'alice-member@example.com', 'contributor');

    // Register a connected agent for owner.
    const agentToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:comment'], 'pi-sec');
    const hb = await jsonRequest(harness.app, '/api/v1/agents/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ name: 'pi-sec', runner: 'pi' }),
    });
    expect(hb.status).toBe(200);

    // Post a board_card comment mentioning @pi-sec, @alice-member, and @outsider-user.
    const posted = await webRequest(harness, owner, `/api/v1/artifacts/${board.slug}/comments`, {
      method: 'POST',
      body: {
        body: '@pi-sec please audit and @alice-member please review (ignore @outsider-user)',
        anchor: { kind: 'board_card', cardId: 'c1', cardTitle: 'Fix mentions' },
      },
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const comment = (
      posted.body as {
        comment: {
          id: string;
          sent_to_agent: boolean;
          anchor_kind: string;
          mentions: { principal_kind: string; principal: string }[];
        };
      }
    ).comment;
    expect(comment.sent_to_agent).toBe(true);
    expect(comment.anchor_kind).toBe('board_card');
    expect(comment.mentions).toEqual(
      expect.arrayContaining([
        { principal_kind: 'email', principal: 'pi-sec' },
        { principal_kind: 'email', principal: 'alice-member@example.com' },
      ]),
    );
    expect(comment.mentions.map((m) => m.principal)).not.toContain('outsider-user');
    expect(comment.mentions.map((m) => m.principal)).not.toContain('outsider-user@example.com');

    // Verify GET /api/v1/artifacts/:slug?include_comments=true also returns the populated mentions.
    const artifactView = await webRequest(
      harness,
      alice,
      `/api/v1/artifacts/${board.slug}?include_comments=true`,
    );
    expect(artifactView.status).toBe(200);
    const viewComments = (
      artifactView.body as {
        comments: { id: string; mentions: { principal_kind: string; principal: string }[] }[];
      }
    ).comments;
    expect(viewComments).toHaveLength(1);
    expect(viewComments[0]?.mentions).toEqual(
      expect.arrayContaining([
        { principal_kind: 'email', principal: 'pi-sec' },
        { principal_kind: 'email', principal: 'alice-member@example.com' },
      ]),
    );
  });
});

describe('#12: Stale oauth:* token filtering, pruning, and POST /api/v1/tokens/revoke-all', () => {
  it('hides expired and revoked tokens from GET /api/v1/tokens and prunes expired oauth tokens on issue', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'tokens-stale@example.com');

    // Create an active static token.
    const activeStatic = await webRequest(harness, owner, '/api/v1/tokens', {
      method: 'POST',
      body: { name: 'my-static-token', scopes: ['curio:read'] },
    });
    expect(activeStatic.status).toBe(201);

    // Create another static token and manually expire it.
    const expiredStatic = await webRequest(harness, owner, '/api/v1/tokens', {
      method: 'POST',
      body: {
        name: 'expired-static',
        scopes: ['curio:read'],
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      },
    });
    expect(expiredStatic.status).toBe(201);
    const expiredId = (expiredStatic.body as { token_record: { id: string } }).token_record.id;
    await harness.db.run(sql`UPDATE api_tokens SET expires_at = ${Date.now() - 1000} WHERE id = ${expiredId}`);

    // Register an OAuth client and mint an access token, then backdate its expiry to simulate stale oauth:pi rows.
    const reg = await jsonRequest(harness.app, '/oauth/register', {
      method: 'POST',
      body: JSON.stringify({ client_name: 'pi', redirect_uris: ['http://127.0.0.1:43210/callback'] }),
    });
    const clientId = (reg.body as { client_id: string }).client_id;
    const verifier = randomBytes(48).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const approve = await jsonRequest(harness.app, '/oauth/authorize', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'curio:read',
        decision: 'approve',
      }),
    });
    const code = new URL(approve.headers.get('location')!).searchParams.get('code')!;
    const tok1 = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_verifier: verifier,
      }),
    });
    expect(tok1.status).toBe(200);
    const firstAccessHash = hashToken((tok1.body as { access_token: string }).access_token);
    const refresh1 = (tok1.body as { refresh_token: string }).refresh_token;

    // Expire the first OAuth access token.
    await harness.db.run(
      sql`UPDATE api_tokens SET expires_at = ${Date.now() - 5000} WHERE token_hash = ${firstAccessHash}`,
    );

    // GET /api/v1/tokens must exclude both the expired static token and the expired oauth:pi token.
    const listBeforeRefresh = await webRequest(harness, owner, '/api/v1/tokens');
    expect(listBeforeRefresh.status).toBe(200);
    const namesBefore = (listBeforeRefresh.body as { tokens: { name: string }[] }).tokens.map((t) => t.name);
    expect(namesBefore).toEqual(['my-static-token']);

    // Refreshing prunes the expired oauth:pi row from DB and issues one fresh oauth:pi token.
    const tok2 = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refresh1 }),
    });
    expect(tok2.status).toBe(200);
    expect(await harness.repo.findTokenByHash(firstAccessHash)).toBeUndefined();

    const listAfterRefresh = await webRequest(harness, owner, '/api/v1/tokens');
    const namesAfter = (listAfterRefresh.body as { tokens: { name: string }[] }).tokens.map((t) => t.name);
    expect(namesAfter.sort()).toEqual(['my-static-token', 'oauth:pi']);
  });

  it('supports POST /api/v1/tokens/revoke-all with scope filtering, agent rejection, and audit trail', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'revoke-all@example.com');

    const staticTokRes = await webRequest(harness, owner, '/api/v1/tokens', {
      method: 'POST',
      body: { name: 'laptop-static', scopes: ['curio:read'] },
    });
    const staticToken = (staticTokRes.body as { token: string }).token;

    const oauthLikeRes = await webRequest(harness, owner, '/api/v1/tokens', {
      method: 'POST',
      body: { name: 'oauth:pi', scopes: ['curio:read'] },
    });
    const oauthLikeToken = (oauthLikeRes.body as { token: string }).token;

    // Agent credentials must never call revoke-all (human-only surface).
    const asAgent = await jsonRequest(harness.app, '/api/v1/tokens/revoke-all', {
      method: 'POST',
      headers: { authorization: `Bearer ${staticToken}` },
      body: JSON.stringify({ scope: 'all' }),
    });
    expect(asAgent.status).toBe(403);

    // Revoke only oauth-scoped tokens -> laptop-static stays active.
    const revokeOauth = await webRequest(harness, owner, '/api/v1/tokens/revoke-all', {
      method: 'POST',
      body: { scope: 'oauth' },
    });
    expect(revokeOauth.status, JSON.stringify(revokeOauth.body)).toBe(200);
    expect(revokeOauth.body).toMatchObject({ ok: true, revoked_count: 1, scope: 'oauth' });

    const oauthCheck = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { authorization: `Bearer ${oauthLikeToken}` },
    });
    expect(oauthCheck.body).toMatchObject({ authenticated: false });

    const staticCheck = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { authorization: `Bearer ${staticToken}` },
    });
    expect(staticCheck.body).toMatchObject({ authenticated: true });

    // Revoke all remaining tokens.
    const revokeAll = await webRequest(harness, owner, '/api/v1/tokens/revoke-all', {
      method: 'POST',
      body: { scope: 'all' },
    });
    expect(revokeAll.status).toBe(200);
    expect(revokeAll.body).toMatchObject({ ok: true, revoked_count: 1, scope: 'all' });

    const staticAfter = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { authorization: `Bearer ${staticToken}` },
    });
    expect(staticAfter.body).toMatchObject({ authenticated: false });

    const listEmpty = await webRequest(harness, owner, '/api/v1/tokens');
    expect((listEmpty.body as { tokens: unknown[] }).tokens).toEqual([]);

    const audits = await harness.repo.listAudit({ action: 'token.revoked_all' });
    expect(audits).toHaveLength(2);
  });
});

describe('#13: GET /api/v1/sessions synthetic current session for local_dev and plugin modes', () => {
  it('returns synthetic current-local session in LOCAL_DEV_AUTO_LOGIN mode', async () => {
    harness = await createHarness({ env: { LOCAL_DEV_AUTO_LOGIN: 'true' } });
    const res = await jsonRequest(harness.app, '/api/v1/sessions', {
      headers: { 'user-agent': 'PlaywrightTest/1.0' },
    });
    expect(res.status).toBe(200);
    const sessions = (res.body as { sessions: Record<string, unknown>[] }).sessions;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: 'current-local',
      current: true,
      active: true,
      revoked_at: null,
      user_agent: 'PlaywrightTest/1.0',
    });
    expect(typeof sessions[0]?.created_at).toBe('number');
    expect(typeof sessions[0]?.last_seen_at).toBe('number');
    expect(typeof sessions[0]?.expires_at).toBe('number');
  });

  it('returns synthetic current-local session in cookie-less plugin auth mode', async () => {
    const secret = 'gateway-hmac-secret-that-is-long-enough-32';
    const issuer = 'https://gateway.example.com';
    const audience = 'curio';
    harness = await createHarness({
      env: {
        AUTH_MODE: 'plugin',
        AUTH_PLUGIN: 'gateway-assertion',
        GATEWAY_JWT_SECRET: secret,
        GATEWAY_JWT_ISSUER: issuer,
        GATEWAY_JWT_AUDIENCE: audience,
        SESSION_SECRET: 'test-session-secret-test-session-secret-32',
      },
      peer: { address: '127.0.0.1', port: 12345 },
    });
    const jwt = await new SignJWT({ email: 'plugin-user@example.com' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('plugin-user-1')
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(secret));

    const res = await jsonRequest(harness.app, '/api/v1/sessions', {
      headers: {
        'x-curio-assertion': jwt,
        'user-agent': 'PluginBrowser/2.0',
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const sessions = (res.body as { sessions: Record<string, unknown>[] }).sessions;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: 'current-local',
      current: true,
      active: true,
      revoked_at: null,
      user_agent: 'PluginBrowser/2.0',
    });
  });

  it('does not duplicate synthetic entry when authenticated via a real cookie session', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'cookie-session@example.com');
    const res = await webRequest(harness, owner, '/api/v1/sessions');
    expect(res.status).toBe(200);
    const sessions = (res.body as { sessions: { id: string; current: boolean }[] }).sessions;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).not.toBe('current-local');
    expect(sessions[0]?.current).toBe(true);
  });
});

describe('#13b: GET /api/v1/sessions hides revoked sessions (WEB-6)', () => {
  it('lists only live sessions after another session is revoked', async () => {
    harness = await createHarness();
    const first = await signIn(harness, 'sessions-live@example.com');
    // A second, independent session for the same user.
    const secondLogin = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'sessions-live@example.com' }),
    });
    expect(secondLogin.status).toBe(200);

    type Row = { id: string; current: boolean; active: boolean; revoked_at: number | null };
    const before = (await webRequest(harness, first, '/api/v1/sessions')).body as { sessions: Row[] };
    expect(before.sessions).toHaveLength(2);
    expect(before.sessions.every((session) => session.active && session.revoked_at === null)).toBe(true);
    const other = before.sessions.find((session) => !session.current);
    expect(other).toBeTruthy();

    const revoked = await webRequest(harness, first, `/api/v1/sessions/${other!.id}`, { method: 'DELETE' });
    expect(revoked.status).toBe(200);

    const after = (await webRequest(harness, first, '/api/v1/sessions')).body as { sessions: Row[] };
    expect(after.sessions.map((session) => session.id)).not.toContain(other!.id);
    expect(after.sessions).toHaveLength(1);
    expect(after.sessions[0]?.current).toBe(true);
    expect(after.sessions[0]?.revoked_at).toBeNull();
  });
});

describe('#13c: GET /api/v1/sessions filters live sessions in SQL before LIMIT 100', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  /** A session that is dead at `now`: either revoked, or past its expiry. */
  async function insertDeadSession(
    h: Harness,
    userId: string,
    id: string,
    kind: 'revoked' | 'expired',
    now: number,
    lastSeenAt: number,
  ): Promise<void> {
    await h.repo.insertSession({
      id,
      userId,
      tokenHash: `dead-${id}`,
      createdAt: lastSeenAt,
      lastSeenAt,
      // Expired rows lapsed a second ago; revoked rows were still live when they were revoked.
      expiresAt: kind === 'expired' ? now - 1_000 : now + DAY_MS,
      revokedAt: kind === 'revoked' ? now : null,
      userAgent: `dead-${kind}`,
      ip: null,
      authMethod: 'local',
    });
  }

  it('keeps the live session listed when 100 revoked or expired sessions were seen more recently', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'sessions-limit@example.com');
    const live = (await harness.repo.listSessions(owner.userId))[0]!;
    expect(live.revokedAt).toBeNull();

    // 60 revoked + 40 expired rows, every one touched after the real session. Filtering after the
    // LIMIT would let these fill the whole page and hide the live session.
    const now = Date.now();
    for (let i = 0; i < 100; i++) {
      await insertDeadSession(harness, owner.userId, `dead-${i}`, i < 60 ? 'revoked' : 'expired', now, now + 10_000 + i);
    }

    // The unfiltered listing is indeed crowded out; the SQL-level filter is not.
    expect((await harness.repo.listSessions(owner.userId)).map((session) => session.id)).not.toContain(live.id);
    expect((await harness.repo.listActiveSessions(owner.userId, now)).map((session) => session.id)).toEqual([live.id]);

    const res = await webRequest(harness, owner, '/api/v1/sessions');
    expect(res.status).toBe(200);
    const sessions = (res.body as { sessions: Record<string, unknown>[] }).sessions;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: live.id,
      current: true,
      active: true,
      revoked_at: null,
      expires_at: live.expiresAt,
    });
  });

  it('gives the synthetic current-local session a future expires_at consistent with active: true', async () => {
    harness = await createHarness({ env: { LOCAL_DEV_AUTO_LOGIN: 'true' } });
    const before = Date.now();
    const res = await jsonRequest(harness.app, '/api/v1/sessions');
    expect(res.status).toBe(200);
    const [session] = (res.body as { sessions: { id: string; expires_at: number; active: boolean }[] }).sessions;
    expect(session?.id).toBe('current-local');
    expect(session?.active).toBe(true);
    // One day from the request, not the request instant itself (which would read as already expired).
    expect(session?.expires_at).toBeGreaterThanOrEqual(before + DAY_MS);
    expect(session?.expires_at).toBeLessThanOrEqual(Date.now() + DAY_MS);
  });
});

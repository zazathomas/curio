/**
 * Regression suite for PHASE-1-VALIDATION items 1, 2, and 3.
 *
 * 1. No privilege escalation to operator through an `admin`-scoped API token.
 * 2. Agents cannot self-approve HL-2 confirmations, and REST enforces token scopes.
 * 3. A tripped HL-4 rate limit rejects the call instead of executing it.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { agentRouteRule } from '../src/routes/api.js';
import { hashToken } from '../src/services/crypto.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

/** AI-3 artifact-scoped sub-token with `curio:read` + the given scopes, limited to `artifactScope`. */
async function mintArtifactScopedToken(
  h: Harness,
  userId: string,
  scopes: string[],
  artifactScope: string[],
  name: string,
): Promise<string> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  await h.repo.insertToken({
    id: crypto.randomUUID(),
    userId,
    kind: 'static',
    name,
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes,
    artifactScopeJson: JSON.stringify(artifactScope),
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  });
  return token;
}

describe('operator scope is not self-service (AD-1)', () => {
  it('refuses an admin-scoped token for a non-operator account', async () => {
    harness = await createHarness();
    const user = await signIn(harness, 'not-operator@example.com');

    const res = await webRequest(harness, user, '/api/v1/tokens', {
      method: 'POST',
      body: { name: 'escalation', scopes: ['admin'] },
    });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'access_denied' });
    expect(await harness.repo.listTokens(user.userId)).toHaveLength(0);
    // Default scopes still work, so this is a targeted refusal, not a broken endpoint.
    const ok = await webRequest(harness, user, '/api/v1/tokens', { method: 'POST', body: { name: 'fine' } });
    expect(ok.status).toBe(201);
  });

  it('lets an operator account mint an admin-scoped token explicitly', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'operator-token@example.com' } });
    const operator = await signIn(harness, 'operator-token@example.com');

    const res = await webRequest(harness, operator, '/api/v1/tokens', {
      method: 'POST',
      body: { name: 'ops', scopes: ['curio:read', 'admin'] },
    });

    expect(res.status).toBe(201);
    expect((res.body as { token_record: { scopes: string[] } }).token_record.scopes).toEqual(['curio:read', 'admin']);
  });

  it("denies an operator's default agent token on /api/v1/admin/* (role ∩ scope)", async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'operator-agent@example.com' } });
    const operator = await signIn(harness, 'operator-agent@example.com');
    const defaultToken = await mintToken(harness, operator.userId, ['curio:read', 'curio:write', 'curio:export']);

    const read = await agentRequest(harness, defaultToken, '/api/v1/admin/policies');
    expect(read.status).toBe(403);
    expect(read.body).toMatchObject({ error: 'missing_scope', required_scope: 'admin' });

    const write = await agentRequest(harness, defaultToken, '/api/v1/admin/policies', {
      method: 'PUT',
      body: { POLICY_PUBLIC_LINKS: true },
    });
    expect(write.status).toBe(403);
    expect((await harness.curio.deps.policy.get()).POLICY_PUBLIC_LINKS).toBe(false);

    const audit = await agentRequest(harness, defaultToken, '/api/v1/admin/audit');
    expect(audit.status).toBe(403);
  });

  it('accepts an operator account presenting an admin-scoped token', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'operator-both@example.com' } });
    const operator = await signIn(harness, 'operator-both@example.com');
    const adminToken = await mintToken(harness, operator.userId, ['curio:read', 'admin']);

    const res = await agentRequest(harness, adminToken, '/api/v1/admin/policies');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ policy: { CAP_DOWNLOADS: true } });
  });

  it('denies an admin-scoped token held by a non-operator account', async () => {
    harness = await createHarness();
    const user = await signIn(harness, 'holds-admin-scope@example.com');
    // A legacy or hand-inserted token must not be enough on its own.
    const adminToken = await mintToken(harness, user.userId, ['curio:read', 'admin']);

    const res = await agentRequest(harness, adminToken, '/api/v1/admin/policies');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'access_denied' });
  });
});

describe('agents cannot decide their own confirmations (HL-2)', () => {
  it('rejects approve and deny from an agent credential and leaves the action pending', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'self-approve@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const share = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['victim@example.com'], role: 'editor' },
    });
    expect(share.status).toBe(200);
    const pendingId = (share.body as { pending: { id: string } }).pending.id;

    for (const decision of ['approve', 'deny']) {
      const res = await agentRequest(harness, token, `/api/v1/confirmations/${pendingId}/${decision}`, {
        method: 'POST',
      });
      expect(res.status, decision).toBe(403);
      expect(res.body).toMatchObject({ error: 'access_denied' });
    }

    // Nothing was granted, nothing was resolved, and no human approval was audited.
    expect(await harness.repo.findGrant(artifact.id, 'victim@example.com')).toBeUndefined();
    const pending = await harness.repo.findPendingActionById(pendingId);
    expect(pending?.resolvedAt).toBeNull();
    expect((await harness.repo.listAudit({ action: 'confirmation.approved' }))).toHaveLength(0);
    expect((await harness.repo.listAudit({ action: 'confirmation.denied' }))).toHaveLength(0);
    // The agent cannot even read the queue.
    expect((await agentRequest(harness, token, '/api/v1/confirmations')).status).toBe(403);
  });

  it('refuses token, session, and alias surfaces for agent credentials', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'agent-surface@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:export']);

    const mint = await agentRequest(harness, token, '/api/v1/tokens', {
      method: 'POST',
      body: { name: 'agent-minted', scopes: ['curio:delete'] },
    });
    expect(mint.status).toBe(403);
    expect(await harness.repo.listTokens(owner.userId)).toHaveLength(1);

    expect((await agentRequest(harness, token, '/api/v1/tokens')).status).toBe(403);
    expect((await agentRequest(harness, token, '/api/v1/sessions')).status).toBe(403);
    expect((await agentRequest(harness, token, '/api/v1/aliases', {
      method: 'POST',
      body: { email: 'alias@example.com' },
    })).status).toBe(403);
  });
});

describe('REST enforces token scopes for agent credentials (AI-3, AC-5)', () => {
  it('maps the whole route surface, including the credential-agnostic and operator paths', () => {
    // Human-session-only surfaces (HL-2 confirmations are exempt from agent decisions).
    for (const path of ['/api/v1/confirmations', '/api/v1/confirmations/x/approve', '/api/v1/tokens', '/api/v1/tokens/x', '/api/v1/sessions', '/api/v1/sessions/x', '/api/v1/aliases', '/api/v1/aliases/a@b.test']) {
      expect(agentRouteRule('POST', path), path).toBe('human');
      expect(agentRouteRule('GET', path), path).toBe('human');
    }
    // Credential-agnostic identity, and operator routes that re-check is_operator + scope.
    expect(agentRouteRule('GET', '/api/v1/me')).toBeNull();
    expect(agentRouteRule('GET', '/api/v1/admin/policies')).toBeNull();
    expect(agentRouteRule('PUT', '/api/v1/admin/policies')).toBeNull();
    // Artifact matrix.
    expect(agentRouteRule('GET', '/api/v1/artifacts')).toBe('curio:read');
    expect(agentRouteRule('GET', '/api/v1/artifacts/s/versions/2')).toBe('curio:read');
    expect(agentRouteRule('GET', '/api/v1/artifacts/s/render-doc')).toBe('curio:read');
    expect(agentRouteRule('GET', '/api/v1/artifacts/s/download')).toBe('curio:export');
    expect(agentRouteRule('POST', '/api/v1/artifacts')).toBe('curio:write');
    expect(agentRouteRule('PATCH', '/api/v1/artifacts/s')).toBe('curio:write');
    expect(agentRouteRule('DELETE', '/api/v1/artifacts/s')).toBe('curio:delete');
    expect(agentRouteRule('POST', '/api/v1/artifacts/s/comments')).toBe('curio:comment');
    expect(agentRouteRule('POST', '/api/v1/artifacts/s/comments/c/resolve')).toBe('curio:comment');
    // Starring is caller state, so reading stays a read but mutating needs curio:write.
    expect(agentRouteRule('GET', '/api/v1/artifacts/s/star')).toBe('curio:read');
    expect(agentRouteRule('POST', '/api/v1/artifacts/s/star')).toBe('curio:write');
    expect(agentRouteRule('DELETE', '/api/v1/artifacts/s/star')).toBe('curio:write');
    for (const action of ['share', 'revoke', 'public', 'share-lock']) {
      expect(agentRouteRule('POST', `/api/v1/artifacts/s/${action}`), action).toBe('curio:share');
    }
    // Always-on agent routes: presence, listing, SSE inbox, and disconnect are reads, while the
    // run summary and live progress write onto a comment thread and so need curio:comment.
    expect(agentRouteRule('GET', '/api/v1/agents')).toBe('curio:read');
    expect(agentRouteRule('GET', '/api/v1/agents/events')).toBe('curio:read');
    expect(agentRouteRule('POST', '/api/v1/agents/heartbeat')).toBe('curio:read');
    expect(agentRouteRule('DELETE', '/api/v1/agents/pi')).toBe('curio:read');
    // `/agents/:name` is the disconnect route even when the agent is literally named `run`.
    expect(agentRouteRule('DELETE', '/api/v1/agents/run')).toBe('curio:read');
    expect(agentRouteRule('POST', '/api/v1/agents/run')).toBe('curio:comment');
    expect(agentRouteRule('POST', '/api/v1/agents/progress')).toBe('curio:comment');
    expect(agentRouteRule('PUT', '/api/v1/agents/run')).toBe('curio:comment');
  });

  it('maps every artifact route to the scope in the matrix', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'scope-owner@example.com');
    const artifact = await createArtifact(harness, owner, { capabilities: ['downloads'] });
    const readOnly = await mintToken(harness, owner.userId, ['curio:read']);

    // Reads are allowed with curio:read.
    expect((await agentRequest(harness, readOnly, `/api/v1/artifacts/${artifact.slug}`)).status).toBe(200);
    expect((await agentRequest(harness, readOnly, '/api/v1/artifacts')).status).toBe(200);
    expect((await agentRequest(harness, readOnly, `/api/v1/artifacts/${artifact.slug}/versions`)).status).toBe(200);
    expect((await agentRequest(harness, readOnly, `/api/v1/artifacts/${artifact.slug}/diff?from=1`)).status).toBe(200);
    expect((await agentRequest(harness, readOnly, `/api/v1/artifacts/${artifact.slug}/sharing`)).status).toBe(200);
    expect((await agentRequest(harness, readOnly, `/api/v1/artifacts/${artifact.slug}/render-doc`)).status).toBe(200);

    // Writes, downloads, comments, sharing, and deletion each need their own scope.
    const cases: { method: string; path: string; scope: string; body?: unknown }[] = [
      { method: 'POST', path: '/api/v1/artifacts', scope: 'curio:write', body: { title: 'x', type: 'text/plain', content: 'x' } },
      { method: 'PUT', path: `/api/v1/artifacts/${artifact.slug}`, scope: 'curio:write', body: { content: '# nope' } },
      { method: 'PATCH', path: `/api/v1/artifacts/${artifact.slug}`, scope: 'curio:write', body: { parent_version: 1, patches: [{ search: 'v1', replace: 'v2' }] } },
      { method: 'GET', path: `/api/v1/artifacts/${artifact.slug}/download`, scope: 'curio:export' },
      { method: 'POST', path: `/api/v1/artifacts/${artifact.slug}/comments`, scope: 'curio:comment', body: { body: 'hi' } },
      { method: 'POST', path: `/api/v1/artifacts/${artifact.slug}/star`, scope: 'curio:write' },
      { method: 'DELETE', path: `/api/v1/artifacts/${artifact.slug}/star`, scope: 'curio:write' },
      { method: 'POST', path: `/api/v1/artifacts/${artifact.slug}/share`, scope: 'curio:share', body: { emails: ['x@example.com'], role: 'viewer' } },
      { method: 'POST', path: `/api/v1/artifacts/${artifact.slug}/public`, scope: 'curio:share', body: { public: true } },
      { method: 'DELETE', path: `/api/v1/artifacts/${artifact.slug}`, scope: 'curio:delete' },
    ];
    for (const testCase of cases) {
      const res = await agentRequest(harness, readOnly, testCase.path, {
        method: testCase.method,
        ...(testCase.body === undefined ? {} : { body: testCase.body }),
      });
      expect(res.status, `${testCase.method} ${testCase.path}`).toBe(403);
      expect(res.body, `${testCase.method} ${testCase.path}`).toMatchObject({
        error: 'missing_scope',
        required_scope: testCase.scope,
      });
    }

    // Nothing mutated while the token was under-scoped.
    const after = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(after?.currentVersion).toBe(1);
    expect(after?.public).toBe(false);
    expect(await harness.repo.listComments(artifact.id)).toHaveLength(0);
    expect(await harness.repo.countGrants(artifact.id)).toBe(0);
    expect(await harness.repo.isStarred(owner.userId, artifact.id)).toBe(false);
  });

  it('allows the writes a fully scoped token is supposed to allow', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'scope-full@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, [
      'curio:read',
      'curio:write',
      'curio:export',
      'curio:comment',
      'curio:share',
      'curio:delete',
    ]);

    expect((await agentRequest(harness, token, '/api/v1/artifacts', {
      method: 'POST',
      body: { title: 'Agent made', type: 'text/markdown', content: '# hi' },
    })).status).toBe(201);
    expect((await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PATCH',
      body: { parent_version: 1, patches: [{ search: '# v1', replace: '# v2' }] },
    })).status).toBe(200);
    expect((await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'agent note' },
    })).status).toBe(201);
    expect((await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/download`)).status).toBe(200);
  });

  it('keeps starring a write for a curio:read token (PHASE-2 validation item 4)', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'scope-star@example.com');
    const artifact = await createArtifact(harness, owner);
    const readOnly = await mintToken(harness, owner.userId, ['curio:read']);

    const starred = await agentRequest(harness, readOnly, `/api/v1/artifacts/${artifact.slug}/star`, { method: 'POST' });
    expect(starred.status).toBe(403);
    expect(starred.body).toMatchObject({ error: 'missing_scope', required_scope: 'curio:write' });
    expect(await harness.repo.isStarred(owner.userId, artifact.id)).toBe(false);

    const writer = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const allowed = await agentRequest(harness, writer, `/api/v1/artifacts/${artifact.slug}/star`, { method: 'POST' });
    expect(allowed.status).toBe(200);
    expect(await harness.repo.isStarred(owner.userId, artifact.id)).toBe(true);

    const unstarred = await agentRequest(harness, writer, `/api/v1/artifacts/${artifact.slug}/star`, { method: 'DELETE' });
    expect(unstarred.status).toBe(200);
    expect(await harness.repo.isStarred(owner.userId, artifact.id)).toBe(false);
  });

  it('requires curio:comment for agent run summaries and live progress, and honors artifactScope', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'agent-run-scope@example.com');
    const artifact = await createArtifact(harness, owner);
    const other = await createArtifact(harness, owner);
    const created = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: '@pi-sec check this' },
    });
    expect(created.status).toBe(201);
    const commentId = (created.body as { comment: { id: string } }).comment.id;

    const progressBody = { slug: artifact.slug, comment_id: commentId, handle: 'pi-sec', phase: 'working' };
    const runBody = {
      slug: artifact.slug,
      comment_id: commentId,
      handle: 'pi-sec',
      status: 'done',
      started_at: 1_700_000_000_000,
      ended_at: 1_700_000_001_000,
      duration_ms: 1_000,
      step_count: 1,
    };
    const routes: { path: string; body: unknown }[] = [
      { path: '/api/v1/agents/progress', body: progressBody },
      { path: '/api/v1/agents/run', body: runBody },
    ];

    // 1. A read-only token is refused at the scope gate before any handler runs.
    const readOnly = await mintToken(harness, owner.userId, ['curio:read'], 'read-only');
    for (const route of routes) {
      const res = await agentRequest(harness, readOnly, route.path, { method: 'POST', body: route.body });
      expect(res.status, route.path).toBe(403);
      expect(res.body, route.path).toMatchObject({ error: 'missing_scope', required_scope: 'curio:comment' });
    }
    // Presence and listing stay readable with the same token.
    expect((await agentRequest(harness, readOnly, '/api/v1/agents')).status).toBe(200);

    // 2. A curio:comment token scoped to another artifact is refused by the body slug (the REST
    //    middleware can only check slugs in the path, so the service enforces this one).
    const commentScope = ['curio:read', 'curio:comment'];
    const scopedToken = await mintArtifactScopedToken(harness, owner.userId, commentScope, [other.slug], 'other-artifact-only');
    for (const route of routes) {
      const res = await agentRequest(harness, scopedToken, route.path, { method: 'POST', body: route.body });
      expect(res.status, route.path).toBe(403);
      expect(res.body, route.path).toMatchObject({ error: 'artifact_scope_violation', allowed: [other.slug] });
    }

    // Nothing was written by either refusal: no run row and no audit claim.
    expect(await harness.repo.listAgentRuns([commentId])).toEqual([]);
    expect(await harness.repo.listAudit({ action: 'agent.run.recorded' })).toHaveLength(0);

    // 3. A curio:comment token scoped to this artifact passes both gates.
    const allowedToken = await mintArtifactScopedToken(harness, owner.userId, commentScope, [artifact.slug], 'this-artifact-only');
    for (const route of routes) {
      const res = await agentRequest(harness, allowedToken, route.path, { method: 'POST', body: route.body });
      expect(res.status, route.path).toBe(200);
    }
    expect(await harness.repo.listAgentRuns([commentId])).toHaveLength(1);
  });
});

describe('HL-4 rate limits reject instead of executing', () => {
  it('trips the per-token confirmation limit without granting access', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'hl4-share@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    for (let i = 0; i < 10; i++) {
      const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
        method: 'POST',
        body: { emails: [`guest-${i}@example.com`], role: 'viewer' },
      });
      expect(res.status, `share ${i}`).toBe(200);
      expect((res.body as { results: { status: string }[] }).results[0]?.status).toBe('pending_confirmation');
    }

    const limited = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['bypass@example.com'], role: 'editor' },
    });
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ error: 'rate_limited', rule: 'pending_action_token', limit: 10 });
    expect(typeof (limited.body as { retry_after: number }).retry_after).toBe('number');
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);

    // The gated action did not run: no grant, no invite email, no audit claim.
    expect(await harness.repo.findGrant(artifact.id, 'bypass@example.com')).toBeUndefined();
    expect((await harness.repo.listAudit({ action: 'share.invited' }))).toHaveLength(0);
    expect((await harness.repo.listAudit({ action: 'confirmation.rate_limited' })).length).toBeGreaterThan(0);
  });

  it('trips the per-token limit without deleting the artifact', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'hl4-delete@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'other@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:delete']);

    for (let i = 0; i < 10; i++) {
      const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, { method: 'DELETE' });
      expect(res.status, `delete ${i}`).toBe(200);
      expect(res.body).toMatchObject({ deleted: false, pending_confirmation: true });
    }

    const limited = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, { method: 'DELETE' });
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ error: 'rate_limited' });
    expect(await harness.repo.findArtifactBySlug(artifact.slug)).toBeTruthy();
  });

  it('trips the per-artifact limit through a second credential', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'hl4-artifact@example.com');
    const artifact = await createArtifact(harness, owner);
    // Three credentials stay under the 10/hour per-token limit while together exceeding
    // the 20/hour per-artifact limit.
    const tokens = [
      await mintToken(harness, owner.userId, ['curio:share'], 'first'),
      await mintToken(harness, owner.userId, ['curio:share'], 'second'),
      await mintToken(harness, owner.userId, ['curio:share'], 'third'),
    ];

    let accepted = 0;
    let limited: Awaited<ReturnType<typeof agentRequest>> | undefined;
    for (let round = 0; round < 7 && !limited; round++) {
      for (const token of tokens) {
        const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
          method: 'POST',
          body: { emails: [`guest-${round}-${accepted}@example.com`], role: 'viewer' },
        });
        if (res.status === 429) {
          limited = res;
          break;
        }
        expect(res.status).toBe(200);
        accepted += 1;
      }
    }

    expect(accepted).toBe(20);
    expect(limited).toBeDefined();
    expect(limited!.body).toMatchObject({ error: 'rate_limited', rule: 'pending_action_artifact', limit: 20 });
    expect((limited!.body as { retry_after: number }).retry_after).toBeGreaterThan(0);
    expect(await harness.repo.countGrants(artifact.id)).toBe(0);
  });
});

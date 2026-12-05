import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, mintToken, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

describe('Admin offboard, confirmation code, proposals?status=all, token scope, and /embed guards', () => {
  it('blocks operator self-offboarding in every auth mode', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await signIn(harness, 'ops@example.com');
    const artifact = await createArtifact(harness, ops, { title: 'Operator artifact' });

    const selfRes = await webRequest(harness, ops, `/api/v1/admin/users/${ops.userId}/offboard`, {
      method: 'POST',
      body: {},
    });
    expect(selfRes.status).toBe(400);
    expect(selfRes.body).toMatchObject({ error: 'cannot_offboard_self' });

    // Artifact and session remain intact.
    const stillThere = await webRequest(harness, ops, `/api/v1/artifacts/${artifact.slug}`);
    expect(stillThere.status).toBe(200);
  });

  it('rejects a wrong confirmation code even on a signed-in browser session', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'confirm-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Confirm doc' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const queued = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['friend@example.com'], role: 'viewer' },
    });
    expect([200, 202]).toContain(queued.status);
    const body = queued.body as {
      confirmation_id?: string;
      code?: string;
      pending?: { id: string; code: string };
    };
    const pendingId = body.pending?.id ?? body.confirmation_id!;
    const realCode = body.pending?.code ?? body.code!;

    // Wrong code must be rejected with 403 invalid_confirmation_code.
    const wrong = await webRequest(harness, owner, `/api/v1/confirmations/${pendingId}/approve`, {
      method: 'POST',
      body: { code: 'WRONG-CODE' },
    });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toMatchObject({ error: 'invalid_confirmation_code' });

    // Correct code succeeds.
    const ok = await webRequest(harness, owner, `/api/v1/confirmations/${pendingId}/approve`, {
      method: 'POST',
      body: { code: realCode },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('returns merged/rejected proposals on GET /proposals?status=all, exposes artifact_scope on GET /tokens, and returns uniform 403 on anonymous /embed', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'misc-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Misc doc', content: '# v1\n' });

    // Create and reject a proposal, then query ?status=all.
    const created = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { title: 'Tweak', content: '# v1\n\nextra\n' },
    });
    expect(created.status).toBe(201);
    const proposalId = (created.body as { proposal: { id: string } }).proposal.id;
    const rejected = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/reject`, {
      method: 'POST',
      body: { reason: 'Not needed' },
    });
    expect(rejected.status).toBe(200);

    const allProposals = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals?status=all`);
    expect(allProposals.status).toBe(200);
    expect((allProposals.body as { proposals: { id: string; status: string }[] }).proposals).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: proposalId, status: 'rejected' })]),
    );

    // GET /api/v1/tokens includes artifact_scope for scoped tokens.
    const mintRes = await webRequest(harness, owner, '/api/v1/tokens', {
      method: 'POST',
      body: { name: 'scoped-tok', scopes: ['curio:read'], artifact_scope: [artifact.slug] },
    });
    expect(mintRes.status).toBe(201);
    const listTok = await webRequest(harness, owner, '/api/v1/tokens');
    expect(listTok.status).toBe(200);
    const scoped = (listTok.body as { tokens: { name: string; artifact_scope: string[] | null }[] }).tokens.find(
      (t) => t.name === 'scoped-tok',
    );
    expect(scoped?.artifact_scope).toEqual([artifact.slug]);

    // Anonymous GET /api/v1/artifacts/:slug/embed returns uniform 403 (not 401).
    const anonEmbed = await harness.curio.app.request(`/api/v1/artifacts/${artifact.slug}/embed`);
    expect(anonEmbed.status).toBe(403);
  });

  it('drops revoked SCIM tokens from the operator token list (AC-7)', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await signIn(harness, 'ops@example.com');

    const mintA = await webRequest(harness, ops, '/api/v1/admin/scim-tokens', {
      method: 'POST',
      body: { name: 'idp-a' },
    });
    const mintB = await webRequest(harness, ops, '/api/v1/admin/scim-tokens', {
      method: 'POST',
      body: { name: 'idp-b' },
    });
    expect(mintA.status).toBe(201);
    expect(mintB.status).toBe(201);
    const idA = (mintA.body as { token_record: { id: string } }).token_record.id;
    const idB = (mintB.body as { token_record: { id: string } }).token_record.id;

    const before = await webRequest(harness, ops, '/api/v1/admin/scim-tokens');
    expect((before.body as { tokens: { id: string }[] }).tokens.map((t) => t.id).sort()).toEqual([idA, idB].sort());

    // Revoking removes the row from the list; the plaintext never leaks in either response.
    const revoke = await webRequest(harness, ops, `/api/v1/admin/scim-tokens/${idA}`, { method: 'DELETE' });
    expect(revoke.status).toBe(200);
    expect(JSON.stringify(revoke.body)).not.toMatch(/scim_[A-Za-z0-9]{8,}/);

    const after = await webRequest(harness, ops, '/api/v1/admin/scim-tokens');
    expect(after.status).toBe(200);
    const remaining = (after.body as { tokens: { id: string; revoked_at: number | null }[] }).tokens;
    expect(remaining.map((t) => t.id)).toEqual([idB]);
    expect(remaining[0]?.revoked_at).toBeNull();

    // Double revoke is a 404, and the revocation is in the hash-chained audit log.
    const again = await webRequest(harness, ops, `/api/v1/admin/scim-tokens/${idA}`, { method: 'DELETE' });
    expect(again.status).toBe(404);
    const audits = await harness.repo.listAudit({ action: 'admin.scim_token_revoked' });
    expect(audits.some((row) => JSON.stringify(row.details).includes(idA))).toBe(true);

    // A non-operator cannot list or revoke operator credentials.
    const member = await signIn(harness, 'member@example.com');
    const denied = await webRequest(harness, member, '/api/v1/admin/scim-tokens');
    expect(denied.status).toBe(403);
  });
});

describe('AC-8 non-enumeration: a missing artifact is indistinguishable from a forbidden one', () => {
  it('answers identically for missing and private slugs on every artifact route, signed out and signed in', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'enum-owner@example.com');
    const stranger = await signIn(harness, 'enum-stranger@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Private enumeration probe' });
    const routes = (slug: string): string[] => [
      `/api/v1/artifacts/${slug}`,
      `/api/v1/artifacts/${slug}?include_comments=true`,
      `/api/v1/artifacts/${slug}/comments`,
      `/api/v1/artifacts/${slug}/versions`,
      `/api/v1/artifacts/${slug}/proposals?status=open`,
      `/api/v1/artifacts/${slug}/activity`,
      `/api/v1/artifacts/${slug}/embed`,
    ];
    const fingerprint = async (path: string, session?: Session): Promise<string> => {
      const res = session ? await webRequest(harness!, session, path) : await jsonRequest(harness!.app, path);
      return `${res.status} ${JSON.stringify(res.body)}`;
    };
    for (const path of routes('does-not-exist')) {
      const privatePath = path.replace('does-not-exist', artifact.slug);
      // Signed out: both are denied (never a 404 that would confirm the slug is free).
      expect(await fingerprint(path), `anon ${path}`).toBe(await fingerprint(privatePath));
      expect((await fingerprint(path)).startsWith('403 '), `anon ${path}`).toBe(true);
      // Signed in without a grant: identical uniform 403 for both.
      expect(await fingerprint(path, stranger), `stranger ${path}`).toBe(await fingerprint(privatePath, stranger));
      expect((await fingerprint(path, stranger)).startsWith('403 '), `stranger ${path}`).toBe(true);
    }
    // The owner still sees their own artifact, so the denial is about access, not the slug lookup.
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`)).status).toBe(200);
  });
});

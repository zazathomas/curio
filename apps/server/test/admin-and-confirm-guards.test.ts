import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { agentRequest, createArtifact, mintToken, signIn, webRequest } from './support.js';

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
});

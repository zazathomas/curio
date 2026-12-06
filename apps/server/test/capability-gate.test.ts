/**
 * Regression suite for PHASE-1-VALIDATION items 6 and 7.
 *
 * 6. HL-2 executors must not swap the shared confirmation gate (TOCTOU).
 * 7. Adding a privileged capability (`storage`, `ai.complete`, `connectors` — RT-5) to a shared
 *    artifact needs a human confirmation, and approval commits the queued version.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface PendingBody {
  pending_confirmation?: boolean;
  confirmation_id?: string;
  confirmation_url?: string;
  code?: string;
  version: number;
  capabilities: string[];
}

describe('RT-5 privileged capability confirmation (HL-2)', () => {
  // `storage` is a privileged capability (RT-5) and needs operator policy to be enabled.
  const privileged = { env: { CAP_STORAGE: 'true' } };

  it('queues an agent capability addition on a shared artifact and applies it on approval', async () => {
    harness = await createHarness(privileged);
    const owner = await signIn(harness, 'rt5-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'teammate@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['storage'], parent_version: 1 },
    });
    expect(res.status).toBe(200);
    const body = res.body as PendingBody;
    expect(body.pending_confirmation).toBe(true);
    expect(body.confirmation_url).toContain('/confirm/');
    // Nothing was written yet.
    expect(body.version).toBe(1);
    expect(body.capabilities).toEqual([]);
    const before = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(before?.currentVersion).toBe(1);
    expect(before?.capabilities).toEqual([]);
    const pending = await harness.repo.listPendingActionsForUser(owner.userId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.kind).toBe('capability');

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${body.confirmation_id}/approve`, {
      method: 'POST',
    });
    expect(approved.status).toBe(200);
    const after = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(after?.currentVersion).toBe(2);
    expect(after?.capabilities).toEqual(['storage']);
    const version = await harness.repo.findVersion(artifact.id, 2);
    expect(version?.capabilities).toEqual(['storage']);
    expect(version?.content).toBe('# v1\n');

    // The approval is audited as a human decision, and the queued write as an agent one.
    const actions = (await harness.repo.listAudit({ artifactId: artifact.id })).map((entry) => entry.action);
    expect(actions).toContain('confirmation.requested');
    expect(actions).toContain('confirmation.approved');
    expect(actions).toContain('artifact.updated');
  });

  it('does not queue when nobody else can reach the artifact', async () => {
    harness = await createHarness(privileged);
    const owner = await signIn(harness, 'rt5-unshared@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['storage'], parent_version: 1 },
    });
    expect(res.status).toBe(200);
    expect((res.body as PendingBody).pending_confirmation).toBeUndefined();
    expect((res.body as PendingBody).version).toBe(2);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.capabilities).toEqual(['storage']);
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(0);
  });

  it('does not queue a capability the artifact already declares', async () => {
    harness = await createHarness(privileged);
    const owner = await signIn(harness, 'rt5-existing@example.com');
    const artifact = await createArtifact(harness, owner, { capabilities: ['storage'] });
    await grant(harness, artifact.id, 'reader@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['storage'], content: '# v2\n', parent_version: 1 },
    });
    expect(res.status).toBe(200);
    expect((res.body as PendingBody).pending_confirmation).toBeUndefined();
    expect((res.body as PendingBody).version).toBe(2);
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(0);
  });

  it('queues a capability added through curio_patch and applies it on approval', async () => {
    harness = await createHarness(privileged);
    const owner = await signIn(harness, 'rt5-patch@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'reviewer@example.com', 'contributor');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PATCH',
      body: {
        parent_version: 1,
        capabilities: ['storage'],
        patches: [{ search: '# v1', replace: '# v2 patched' }],
      },
    });
    expect(res.status).toBe(200);
    const body = res.body as PendingBody;
    expect(body.pending_confirmation).toBe(true);
    expect(body.version).toBe(1);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.currentVersion).toBe(1);

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${body.confirmation_id}/approve`, {
      method: 'POST',
    });
    expect(approved.status).toBe(200);
    const after = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(after?.currentVersion).toBe(2);
    expect(after?.capabilities).toEqual(['storage']);
    expect((await harness.repo.findVersion(artifact.id, 2))?.content).toBe('# v2 patched\n');
  });

  it('still enforces the artifact role before queueing anything', async () => {
    harness = await createHarness(privileged);
    const owner = await signIn(harness, 'rt5-role-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'viewer-agent@example.com', 'viewer');
    const viewer = await signIn(harness, 'viewer-agent@example.com');
    const token = await mintToken(harness, viewer.userId, ['curio:read', 'curio:write']);

    const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['storage'], parent_version: 1 },
    });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'access_denied' });
    expect(await harness.repo.listPendingActionsForUser(viewer.userId)).toHaveLength(0);
  });
});

describe('HL-2 executors never swap the shared gate (TOCTOU)', () => {
  it('approves a share without calling sharing.setGate and keeps gating later agent calls', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'toctou-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const first = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['first@example.com'], role: 'viewer' },
    });
    const firstPending = (first.body as { pending: { id: string } }).pending.id;

    const sharing = harness.curio.deps.sharing;
    let gateSwaps = 0;
    const install = sharing.setGate.bind(sharing);
    sharing.setGate = (gate) => {
      gateSwaps += 1;
      install(gate);
    };

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${firstPending}/approve`, {
      method: 'POST',
    });
    expect(approved.status).toBe(200);
    expect(gateSwaps).toBe(0);
    expect((await harness.repo.findGrant(artifact.id, 'first@example.com'))?.status).toBe('pending');

    // The gate is still armed for the next agent call.
    const second = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['second@example.com'], role: 'editor' },
    });
    expect(second.status).toBe(200);
    expect((second.body as { results: { status: string }[] }).results[0]?.status).toBe('pending_confirmation');
    expect(await harness.repo.findGrant(artifact.id, 'second@example.com')).toBeUndefined();
  });

  it('applies two parallel approvals without letting a third agent call slip past', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'toctou-parallel@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const pendingIds: string[] = [];
    for (const email of ['a@example.com', 'b@example.com']) {
      const res = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
        method: 'POST',
        body: { emails: [email], role: 'viewer' },
      });
      pendingIds.push((res.body as { pending: { id: string } }).pending.id);
    }

    // `afterEach` resets the module-level handle, so pin it for the closure below.
    const active = harness as Harness;
    const approvals = await Promise.all(
      pendingIds.map((id) =>
        webRequest(active, owner, `/api/v1/confirmations/${id}/approve`, { method: 'POST' }),
      ),
    );
    expect(approvals.map((res) => res.status)).toEqual([200, 200]);
    expect(await harness.repo.countGrants(artifact.id)).toBe(2);

    const third = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['c@example.com'], role: 'viewer' },
    });
    expect((third.body as { results: { status: string }[] }).results[0]?.status).toBe('pending_confirmation');
    expect(await harness.repo.findGrant(artifact.id, 'c@example.com')).toBeUndefined();
  });

  it('keeps gating public-link enablement after an approval', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'toctou-public@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const enable = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    const pendingId = (enable.body as { confirmation_id: string }).confirmation_id;
    const sharing = harness.curio.deps.sharing;
    let gateSwaps = 0;
    const install = sharing.setGate.bind(sharing);
    sharing.setGate = (gate) => {
      gateSwaps += 1;
      install(gate);
    };

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${pendingId}/approve`, {
      method: 'POST',
    });
    expect(approved.status).toBe(200);
    expect(gateSwaps).toBe(0);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(true);

    // A later enablement still queues (nothing to execute, but the gate must answer).
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: false },
    });
    const again = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect((again.body as { pending_confirmation?: boolean }).pending_confirmation).toBe(true);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(false);
  });
});

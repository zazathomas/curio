/**
 * HL-2 dedupe (P2 #12): an agent that retries a gated capability update, public-link toggle,
 * delete or share with a fresh idempotency key finds the still-open confirmation instead of
 * queueing a second one. A changed payload, a re-request after the row was resolved, and the
 * HL-4 rate limit all keep working exactly as before.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface PendingConfirmation {
  pending_confirmation?: boolean;
  confirmation_id?: string;
  confirmation_url?: string;
  code?: string;
  version?: number;
  public?: boolean;
  deleted?: boolean;
}

/** Audit rows for queued confirmations: the request that queues one audits exactly once. */
async function requestedConfirmations(h: Harness, artifactId: string): Promise<number> {
  return (await h.repo.listAudit({ artifactId, action: 'confirmation.requested' })).length;
}

describe('HL-2 keeps one open confirmation per identical action', () => {
  it('reuses the open capability confirmation for an identical retry', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'true' } });
    const owner = await signIn(harness, 'dedupe-capability@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'teammate@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const first = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['storage'], parent_version: 1 },
    });
    expect(first.status).toBe(200);
    const firstBody = first.body as PendingConfirmation;
    expect(firstBody.pending_confirmation).toBe(true);

    const retry = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['storage'], parent_version: 1 },
    });
    expect(retry.status).toBe(200);
    const retryBody = retry.body as PendingConfirmation;
    expect(retryBody.confirmation_id).toBe(firstBody.confirmation_id);
    expect(retryBody.code).toBe(firstBody.code);

    // One row and one audit entry: the retry neither queued nor re-notified anything.
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(1);
    expect(await requestedConfirmations(harness, artifact.id)).toBe(1);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.currentVersion).toBe(1);
  });

  it('still queues a confirmation per artifact for the same change', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'true' } });
    const owner = await signIn(harness, 'dedupe-different@example.com');
    const first = await createArtifact(harness, owner, { title: 'First shared doc' });
    const second = await createArtifact(harness, owner, { title: 'Second shared doc' });
    for (const artifact of [first, second]) {
      await grant(harness, artifact.id, 'teammate@example.com', 'viewer');
    }
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const requests = await Promise.all(
      [first, second].map((artifact) =>
        agentRequest(harness!, token, `/api/v1/artifacts/${artifact.slug}`, {
          method: 'PUT',
          body: { capabilities: ['storage'], parent_version: 1 },
        }),
      ),
    );
    const ids = requests.map((response) => (response.body as PendingConfirmation).confirmation_id);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(2);
  });

  it('queues a new confirmation once the previous identical one was resolved', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'true' } });
    const owner = await signIn(harness, 'dedupe-resolved@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'teammate@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const request = () =>
      agentRequest(harness!, token, `/api/v1/artifacts/${artifact.slug}`, {
        method: 'PUT',
        body: { capabilities: ['storage'], parent_version: 1 },
      });
    const first = await request();
    const firstBody = first.body as PendingConfirmation;

    const denied = await webRequest(harness, owner, `/api/v1/confirmations/${firstBody.confirmation_id}/deny`, {
      method: 'POST',
    });
    expect(denied.status).toBe(200);

    const again = await request();
    const againBody = again.body as PendingConfirmation;
    expect(againBody.pending_confirmation).toBe(true);
    expect(againBody.confirmation_id).not.toBe(firstBody.confirmation_id);
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(1);
  });

  it('reuses the open public-link confirmation for an identical retry', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'dedupe-public@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const first = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(first.status).toBe(200);
    const firstBody = first.body as PendingConfirmation;
    expect(firstBody.pending_confirmation).toBe(true);

    const retry = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(retry.status).toBe(200);
    expect((retry.body as PendingConfirmation).confirmation_id).toBe(firstBody.confirmation_id);
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(1);
    expect(await requestedConfirmations(harness, artifact.id)).toBe(1);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(false);
  });

  it('reuses the open delete confirmation for an identical retry', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'dedupe-delete@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'other@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:delete']);

    const first = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, { method: 'DELETE' });
    expect(first.status).toBe(200);
    const firstBody = first.body as PendingConfirmation;
    expect(firstBody).toMatchObject({ deleted: false, pending_confirmation: true });

    const retry = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, { method: 'DELETE' });
    expect(retry.status).toBe(200);
    expect((retry.body as PendingConfirmation).confirmation_id).toBe(firstBody.confirmation_id);
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(1);
    expect(await requestedConfirmations(harness, artifact.id)).toBe(1);
    expect(await harness.repo.findArtifactBySlug(artifact.slug)).toBeTruthy();
  });

  it('reuses the open share confirmation for a retry that names a group', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'dedupe-share-group@example.com');
    const artifact = await createArtifact(harness, owner);
    await harness.repo.insertGroup({
      id: crypto.randomUUID(),
      name: 'design',
      externalId: null,
      source: 'local',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:share']);

    const request = () =>
      agentRequest(harness!, token, `/api/v1/artifacts/${artifact.slug}/share`, {
        method: 'POST',
        body: { groups: ['design'], role: 'viewer' },
      });
    const first = await request();
    expect(first.status).toBe(200);
    const firstPending = (first.body as { pending?: { id: string } }).pending;
    expect(firstPending?.id).toBeTruthy();

    const retry = await request();
    expect(retry.status).toBe(200);
    expect((retry.body as { pending?: { id: string } }).pending?.id).toBe(firstPending?.id);
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(1);
    expect(await requestedConfirmations(harness, artifact.id)).toBe(1);
    expect(await harness.repo.countGrants(artifact.id)).toBe(0);
  });
});

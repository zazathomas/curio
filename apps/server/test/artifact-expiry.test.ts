import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, signIn, webRequest } from './support.js';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

describe('per-artifact auto-expiry (TTL)', () => {
  it('supports expires_in_hours on create, PUT /expiry, immediate read-time enforcement, and soft-delete sweep (honoring legal_hold)', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops-exp@example.com' } });
    const owner = await signIn(harness, 'ops-exp@example.com');
    const viewer = await signIn(harness, 'viewer-exp@example.com');

    // Create a plain-text snippet with 24h TTL.
    const created = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Temp Debug Log',
        type: 'text/plain',
        content: 'line 1\nline 2\nline 3',
        expires_in_hours: 24,
      },
    });
    expect(created.status).toBe(201);
    const slug = (created.body as { slug: string }).slug;

    const detail = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`);
    expect(detail.status).toBe(200);
    const expiresAt = (detail.body as { expires_at: number | null }).expires_at;
    expect(typeof expiresAt).toBe('number');
    expect((expiresAt as number) > Date.now()).toBe(true);

    // Non-owner cannot change expiry.
    const row = (await harness.repo.findArtifactBySlug(slug))!;
    await grant(harness, row.id, viewer.email, 'editor');
    const forbidden = await webRequest(harness, viewer, `/api/v1/artifacts/${slug}/expiry`, {
      method: 'PUT',
      body: { expires_at: null },
    });
    expect(forbidden.status).toBe(403);

    // Owner can clear and re-set expiry.
    const cleared = await webRequest(harness, owner, `/api/v1/artifacts/${slug}/expiry`, {
      method: 'PUT',
      body: { expires_at: null },
    });
    expect(cleared.status).toBe(200);
    expect((cleared.body as { expires_at: number | null }).expires_at).toBeNull();

    // Force an elapsed expiry timestamp in the DB to test immediate denial + soft-delete sweep.
    const past = Date.now() - 5_000;
    await harness.repo.setArtifactExpiry(row.id, past, Date.now());

    // SEC-1: an expired artifact is denied with the uniform 403, indistinguishable from a
    // slug that never existed.
    const readExpired = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`);
    expect(readExpired.status).toBe(403);
    expect(readExpired.body).toEqual({ error: 'access_denied', message: 'You do not have access to this artifact.' });

    const listed = await webRequest(harness, owner, '/api/v1/artifacts?scope=mine');
    expect((listed.body as { artifacts: { slug: string }[] }).artifacts.map((a) => a.slug)).not.toContain(slug);

    // Legal hold protects an expired artifact from both access denial and sweep.
    const heldArtifact = await createArtifact(harness, owner, { title: 'Held Snippet', content: 'keep me' });
    const heldRow = (await harness.repo.findArtifactBySlug(heldArtifact.slug))!;
    await harness.repo.setArtifactLegalHold(heldRow.id, true, 'Compliance hold', Date.now());
    await harness.repo.setArtifactExpiry(heldRow.id, past, Date.now());

    const readHeld = await webRequest(harness, owner, `/api/v1/artifacts/${heldArtifact.slug}`);
    expect(readHeld.status).toBe(200);

    // Sweep soft-deletes the expired non-held artifact with a purge grace window, skips held.
    const swept = await harness.curio.deps.retention.sweepExpiredArtifacts(Date.now());
    expect(swept).toBe(1);

    const afterSweep = await harness.repo.findArtifactById(row.id, { includeDeleted: true });
    expect(afterSweep?.deletedAt).not.toBeNull();
    expect(afterSweep?.purgeAfter).not.toBeNull();

    const heldAfterSweep = await harness.repo.findArtifactById(heldRow.id, { includeDeleted: true });
    expect(heldAfterSweep?.deletedAt).toBeNull();
  });
});

/**
 * HL-2 / AUTH-6: denying a confirmation is gated exactly like approving it.
 *
 * A cookie-less plugin actor shares its gateway identity with local agents, so
 * `POST /api/v1/confirmations/:id/deny` must require `Sec-Fetch-Site: same-origin` plus the
 * matching confirmation code. A wrong or missing code answers 403 (same error shape as
 * approve) and leaves the action pending; the correct code resolves it as denied.
 */

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, mintToken, signIn, webRequest } from './support.js';

const GATEWAY_SECRET = 'gateway-hmac-secret-that-is-long-enough-32';
const GATEWAY_ISSUER = 'https://aperture.example.com';
const GATEWAY_AUDIENCE = 'curio';
const OWNER = 'deny-owner@example.com';
const READER = 'blocked@example.com';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

/** Signed gateway assertion for the owner (AUTH-6 `gateway-assertion` plugin). */
async function ownerAssertion(): Promise<string> {
  return new SignJWT({ sub: 'gw-deny-owner', email: OWNER })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(GATEWAY_ISSUER)
    .setAudience(GATEWAY_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(GATEWAY_SECRET));
}

interface Pending {
  id: string;
  code: string;
}

/** Queue an agent share that needs confirmation; returns the pending action. */
async function queueAgentShare(h: Harness, token: string): Promise<{ artifactId: string; pending: Pending }> {
  const created = await agentRequest(h, token, '/api/v1/artifacts', {
    method: 'POST',
    body: { title: 'Deny gate doc', type: 'text/markdown', content: '# v1\n' },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const slug = String((created.body as { slug: string }).slug);

  const share = await agentRequest(h, token, `/api/v1/artifacts/${slug}/share`, {
    method: 'POST',
    body: { emails: [READER], role: 'viewer' },
  });
  expect(share.status, JSON.stringify(share.body)).toBe(200);
  const pending = (share.body as { pending: Pending }).pending;
  expect(pending?.id).toBeTruthy();
  expect(pending.code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);

  const artifact = await h.repo.findArtifactBySlug(slug);
  return { artifactId: artifact!.id, pending };
}

/** Deny as the passwordless plugin actor; `init.headers` replace the browser-context headers. */
async function pluginDeny(
  h: Harness,
  pendingId: string,
  init: { headers?: Record<string, string>; code?: string } = {},
): Promise<Awaited<ReturnType<typeof jsonRequest>>> {
  return jsonRequest(h.app, `/api/v1/confirmations/${pendingId}/deny`, {
    method: 'POST',
    headers: { 'x-curio-assertion': await ownerAssertion(), ...(init.headers ?? {}) },
    body: JSON.stringify(init.code === undefined ? {} : { code: init.code }),
  });
}

async function expectStillPending(h: Harness, artifactId: string, pendingId: string): Promise<void> {
  const row = await h.repo.findPendingActionById(pendingId);
  expect(row?.resolvedAt).toBeNull();
  expect(row?.resolution).toBeNull();
  expect(await h.repo.findGrant(artifactId, READER)).toBeUndefined();
  expect(await h.repo.listAudit({ action: 'confirmation.denied' })).toHaveLength(0);
  expect(await h.repo.listAudit({ action: 'share.invited' })).toHaveLength(0);
}

describe('POST /api/v1/confirmations/:id/deny validates the confirmation code (HL-2, AUTH-6)', () => {
  it('rejects a wrong or missing code from a passwordless plugin actor and accepts the correct one', async () => {
    harness = await createHarness({
      env: {
        AUTH_MODE: 'plugin',
        AUTH_PLUGIN: 'gateway-assertion',
        GATEWAY_JWT_SECRET: GATEWAY_SECRET,
        GATEWAY_JWT_ISSUER: GATEWAY_ISSUER,
        GATEWAY_JWT_AUDIENCE: GATEWAY_AUDIENCE,
        POLICY_AGENT_SHARE_CONFIRMATION: 'all',
      },
    });
    // Plugin deployments have no cookie login; provision the owner and mint an agent token.
    const owner = await harness.curio.deps.auth.provisionUser(OWNER);
    const token = await mintToken(harness, owner.id, ['curio:read', 'curio:write', 'curio:share']);
    const { artifactId, pending } = await queueAgentShare(harness, token);

    // No browser context and no code.
    const bare = await pluginDeny(harness, pending.id);
    expect(bare.status).toBe(403);
    expect(bare.body).toMatchObject({
      error: 'confirmation_code_required',
      confirmation_id: pending.id,
      code_present: false,
      same_origin: false,
    });

    // Same-origin request without the code.
    const noCode = await pluginDeny(harness, pending.id, { headers: { 'sec-fetch-site': 'same-origin' } });
    expect(noCode.status).toBe(403);
    expect(noCode.body).toMatchObject({
      error: 'confirmation_code_required',
      confirmation_id: pending.id,
      requires: ['Sec-Fetch-Site: same-origin', 'code'],
      code_present: false,
      same_origin: true,
    });

    // Same-origin request with a wrong code: same shape as approve.
    const wrongCode = await pluginDeny(harness, pending.id, {
      headers: { 'sec-fetch-site': 'same-origin' },
      code: 'ZZZ-ZZZ',
    });
    expect(wrongCode.status).toBe(403);
    expect(wrongCode.body).toMatchObject({ error: 'invalid_confirmation_code', confirmation_id: pending.id });

    // Correct code from a cross-site request (e.g. an agent driving a foreign page).
    const crossSite = await pluginDeny(harness, pending.id, {
      headers: { 'sec-fetch-site': 'cross-site' },
      code: pending.code,
    });
    expect(crossSite.status).toBe(403);
    expect(crossSite.body).toMatchObject({
      error: 'confirmation_code_required',
      confirmation_id: pending.id,
      code_present: true,
      same_origin: false,
    });

    // None of the rejected attempts touched the queue or created the grant.
    await expectStillPending(harness, artifactId, pending.id);

    // Same-origin request with the correct code denies the action.
    const denied = await pluginDeny(harness, pending.id, {
      headers: { 'sec-fetch-site': 'same-origin' },
      code: pending.code,
    });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    expect(denied.body).toMatchObject({ ok: true, resolution: 'denied' });

    const resolved = await harness.repo.findPendingActionById(pending.id);
    expect(resolved?.resolution).toBe('denied');
    expect(resolved?.resolvedBy).toBe(owner.id);
    expect(resolved?.resolvedAt).toBeTypeOf('number');
    expect(await harness.repo.findGrant(artifactId, READER)).toBeUndefined();
    expect(await harness.repo.listAudit({ action: 'confirmation.denied' })).toHaveLength(1);

    // A resolved confirmation cannot be decided again, even with the right code.
    const again = await pluginDeny(harness, pending.id, {
      headers: { 'sec-fetch-site': 'same-origin' },
      code: pending.code,
    });
    expect(again.status).toBe(400);
    expect(again.body).toMatchObject({ error: 'invalid_request' });
  });

  it('rejects a wrong code on a signed-in browser session but does not require one', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, OWNER);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share']);
    const { artifactId, pending } = await queueAgentShare(harness, token);

    const wrong = await webRequest(harness, owner, `/api/v1/confirmations/${pending.id}/deny`, {
      method: 'POST',
      body: { code: 'ZZZ-ZZZ' },
    });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toMatchObject({ error: 'invalid_confirmation_code', confirmation_id: pending.id });
    await expectStillPending(harness, artifactId, pending.id);

    // Cookie sessions carry browser context already; deny without a code succeeds.
    const denied = await webRequest(harness, owner, `/api/v1/confirmations/${pending.id}/deny`, {
      method: 'POST',
      body: {},
    });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    expect(denied.body).toMatchObject({ ok: true, resolution: 'denied' });
    expect((await harness.repo.findPendingActionById(pending.id))?.resolution).toBe('denied');
    expect(await harness.repo.findGrant(artifactId, READER)).toBeUndefined();
  });
});

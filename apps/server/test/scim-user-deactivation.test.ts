/**
 * SCIM `active` and durable account deactivation (RFC 7643 §4.1.1 `active`, AC-7).
 *
 * `active: false` must persist: revoking sessions and tokens is not enough while an ID token
 * or a live magic link can sign the same account straight back in. `active: true` must clear
 * the flag so a re-enabled identity can authenticate again.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { cookieFrom, signIn } from './support.js';
import { hashToken } from '../src/services/crypto.js';
import type { ScimToken } from '../src/db/types.js';

const SCIM_PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const SCIM_TOKEN = 'scim_test_token_for_deactivation_0123456789';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function mintScimToken(h: Harness): Promise<void> {
  const record: ScimToken = {
    id: crypto.randomUUID(),
    name: 'idp',
    prefix: SCIM_TOKEN.slice(0, 12),
    tokenHash: hashToken(SCIM_TOKEN),
    createdBy: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    revokedAt: null,
  };
  await h.repo.insertScimToken(record);
}

async function scimRequest(
  h: Harness,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await jsonRequest(h.app, path, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${SCIM_TOKEN}` },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  return { status: res.status, body: res.body as Record<string, unknown> };
}

function patchActive(h: Harness, userId: string, value: unknown) {
  return scimRequest(h, `/scim/v2/Users/${userId}`, {
    method: 'PATCH',
    body: { schemas: [SCIM_PATCH_OP], Operations: [{ op: 'replace', path: 'active', value }] },
  });
}

describe('SCIM user deactivation (P2 #15)', () => {
  it('reports and stores `active: false` on create, and `true` for a normal account', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'local' } });
    await mintScimToken(harness);

    const created = await scimRequest(harness, '/scim/v2/Users', { method: 'POST', body: { userName: 'idp@example.com' } });
    expect(created.status).toBe(201);
    expect(created.body.active).toBe(true);

    const disabled = await scimRequest(harness, '/scim/v2/Users', {
      method: 'POST',
      body: { userName: 'gone@example.com', active: false },
    });
    expect(disabled.status).toBe(201);
    expect(disabled.body.active).toBe(false);

    const stored = await harness.repo.findUserByEmail('gone@example.com');
    expect(stored?.deactivatedAt).toEqual(expect.any(Number));

    const fetched = await scimRequest(harness, `/scim/v2/Users/${String(disabled.body.id)}`);
    expect(fetched.body.active).toBe(false);

    const listed = await scimRequest(harness, '/scim/v2/Users');
    const resources = listed.body.Resources as Array<{ userName: string; active: boolean }>;
    expect(resources.find((resource) => resource.userName === 'gone@example.com')?.active).toBe(false);
    expect(resources.find((resource) => resource.userName === 'idp@example.com')?.active).toBe(true);
  });

  it('deactivates through PATCH, blocks sign-in, then reactivates on `active: true`', async () => {
    harness = await createHarness({
      env: { AUTH_MODE: 'local', LOCAL_DEV_AUTO_LOGIN: 'false', OPERATOR_EMAILS: 'ops@example.com' },
    });
    const ops = await signIn(harness, 'ops@example.com');
    await mintScimToken(harness);
    const created = await scimRequest(harness, '/scim/v2/Users', { method: 'POST', body: { userName: 'member@example.com' } });
    const userId = String(created.body.id);

    const session = await signIn(harness, 'member@example.com');
    const live = await jsonRequest(harness.app, '/api/v1/sessions', {
      headers: { cookie: `curio_session=${session.cookie}` },
    });
    expect(live.status).toBe(200);

    const disabled = await patchActive(harness, userId, false);
    expect(disabled.status).toBe(200);
    expect(disabled.body.active).toBe(false);
    expect((await harness.repo.findUserById(userId))?.deactivatedAt).toEqual(expect.any(Number));

    // The cookie that survived the revocation no longer resolves to an actor.
    const stale = await jsonRequest(harness.app, '/api/v1/sessions', {
      headers: { cookie: `curio_session=${session.cookie}` },
    });
    expect(stale.status).toBe(401);

    // A fresh local login fails closed instead of minting a new session.
    const login = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'member@example.com' }),
    });
    expect(login.status).toBe(403);
    expect(login.body).toMatchObject({ error: 'account_deactivated' });

    const enabled = await patchActive(harness, userId, true);
    expect(enabled.status).toBe(200);
    expect(enabled.body.active).toBe(true);
    expect((await harness.repo.findUserById(userId))?.deactivatedAt).toBeNull();
    expect(await harness.repo.listAudit({ action: 'scim.user_reactivated' })).toHaveLength(1);

    const relogin = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'member@example.com' }),
    });
    expect(relogin.status).toBe(200);
    expect(cookieFrom(relogin.headers)).not.toBe('');
    expect(ops.userId).toBeTruthy();
  });

  it('reactivates through PUT with `active: true`', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'local' } });
    await mintScimToken(harness);
    const created = await scimRequest(harness, '/scim/v2/Users', {
      method: 'POST',
      body: { userName: 'puts@example.com', active: false },
    });
    const userId = String(created.body.id);

    const reactivated = await scimRequest(harness, `/scim/v2/Users/${userId}`, {
      method: 'PUT',
      body: { userName: 'puts@example.com', active: true },
    });
    expect(reactivated.status).toBe(200);
    expect(reactivated.body.active).toBe(true);
    expect((await harness.repo.findUserById(userId))?.deactivatedAt).toBeNull();

    const deactivated = await scimRequest(harness, `/scim/v2/Users/${userId}`, {
      method: 'PUT',
      body: { userName: 'puts@example.com', active: false },
    });
    expect(deactivated.body.active).toBe(false);
    expect((await harness.repo.findUserById(userId))?.deactivatedAt).toEqual(expect.any(Number));
  });
});

describe('deactivated accounts cannot use magic links or OIDC', () => {
  it('refuses to redeem a live magic link and leaves the token unconsumed', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'magic_link', SMTP_HOST: 'smtp.test' } });
    const auth = harness.curio.deps.auth;
    const user = await auth.provisionUser('blocked@example.com');
    const issued = await auth.issueMagicLink({ email: 'blocked@example.com', purpose: 'signin' });
    await harness.repo.setUserDeactivatedAt(user.id, Date.now());

    const res = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token: issued.token }),
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_token', reason: 'deactivated' });
    expect(cookieFrom(res.headers)).toBe('');
    // Nothing was consumed, so reactivation does not need a fresh link.
    expect((await harness.repo.findMagicLinkByTokenHash(hashToken(issued.token)))?.usedAt).toBeNull();
  });

  it('sends no magic link to a deactivated address and answers uniformly (AC-8)', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'magic_link', SMTP_HOST: 'smtp.test' } });
    const user = await harness.curio.deps.auth.provisionUser('quiet@example.com');
    await harness.repo.setUserDeactivatedAt(user.id, Date.now());

    const disabled = await jsonRequest(harness.app, '/auth/magic-link', {
      method: 'POST',
      body: JSON.stringify({ email: 'quiet@example.com' }),
    });
    const unknown = await jsonRequest(harness.app, '/auth/magic-link', {
      method: 'POST',
      body: JSON.stringify({ email: 'nobody@example.com' }),
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body).toEqual(unknown.body);
    expect(await harness.repo.countMagicLinksSince('quiet@example.com', 'signin', Date.now() - 60_000)).toBe(0);
  });

  it('fails OIDC sign-in for a deactivated account', async () => {
    harness = await createHarness({ env: { OIDC_ISSUER: 'https://idp.example.com', OIDC_CLIENT_ID: 'curio' } });
    const auth = harness.curio.deps.auth;
    const user = await auth.provisionUser('sso@example.com');
    await harness.repo.setUserDeactivatedAt(user.id, Date.now());

    const result = await auth.completeOidcClaims({ email: 'sso@example.com', email_verified: true }, {});
    expect(result).toEqual({ ok: false, reason: 'deactivated' });
  });
});

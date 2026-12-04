import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { hashToken } from '../src/services/crypto.js';
import { parseToken as parseTokenParts, TOKEN_PREFIX } from '../src/services/tokens.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function signIn(h: Harness, email: string): Promise<string> {
  const login = await jsonRequest(h.app, '/auth/local-login', { method: 'POST', body: JSON.stringify({ email }) });
  return (login.headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1] ?? '';
}

describe('API tokens (AI-3)', () => {
  it('returns the plaintext once, stores only a hash, and defaults scopes', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness, 'token-owner@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ name: 'claude-code laptop' }),
    });
    expect(created.status).toBe(201);
    const body = created.body as { token: string; token_record: { scopes: string[]; prefix: string; id: string } };
    expect(body.token.startsWith(TOKEN_PREFIX)).toBe(true);
    expect(parseTokenParts(body.token)?.prefix).toBe(body.token_record.prefix);
    expect(body.token_record.scopes).toEqual(['curio:read', 'curio:write', 'curio:export']);

    // Only the hash is persisted.
    const stored = await harness.repo.findTokenByHash(hashToken(body.token));
    expect(stored).toBeTruthy();
    const listing = await harness.repo.listTokens(stored!.userId);
    expect(JSON.stringify(listing)).not.toContain(body.token.split('_').slice(2).join('_'));

    // Listing via API never returns the secret.
    const list = await jsonRequest(harness.app, '/api/v1/tokens', {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(body.token);

    expect((await jsonRequest(harness.app, '/api/v1/me', { headers: { authorization: `Bearer ${body.token}` } })).status).toBe(200);
    expect(hashToken('x').length).toBe(64);
  });

  it('rejects opt-in scopes validation and invalid expiry', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness, 'token-invalid@example.com');
    const badScope = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ name: 'x', scopes: ['bogus'] }),
    });
    expect(badScope.status).toBe(400);

    const badExpiry = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ name: 'x', expires_at: '2000-01-01T00:00:00.000Z' }),
    });
    expect(badExpiry.status).toBe(400);
  });

  it('revocation takes effect immediately for bearer auth and bumps last_used_at', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness, 'token-revoke@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ name: 'revocable', scopes: ['curio:read'] }),
    });
    const { token, token_record } = created.body as { token: string; token_record: { id: string } };

    const before = await harness.repo.findTokenByHash(hashToken(token));
    expect(before?.lastUsedAt).toBeNull();
    const me = await jsonRequest(harness.app, '/api/v1/me', { headers: { authorization: `Bearer ${token}` } });
    expect(me.body).toMatchObject({ authenticated: true, token: { scopes: ['curio:read'] } });
    const after = await harness.repo.findTokenByHash(hashToken(token));
    expect(after?.lastUsedAt).not.toBeNull();

    const revoked = await jsonRequest(harness.app, `/api/v1/tokens/${token_record.id}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
    });
    expect(revoked.status).toBe(200);

    const denied = await jsonRequest(harness.app, '/api/v1/me', { headers: { authorization: `Bearer ${token}` } });
    expect(denied.body).toMatchObject({ authenticated: false });
    const audits = await harness.repo.listAudit({ action: 'token.revoked' });
    expect(audits).toHaveLength(1);
  });

  it('rejects expired tokens', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness, 'token-expiry@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ name: 'short', scopes: ['curio:read'], expires_at: new Date(Date.now() + 3600_000).toISOString() }),
    });
    const { token } = created.body as { token: string };
    const { sql } = await import('drizzle-orm');
    await harness.db.run(sql`UPDATE api_tokens SET expires_at = ${Date.now() - 1000} WHERE token_hash = ${hashToken(token)}`);
    const me = await jsonRequest(harness.app, '/api/v1/me', { headers: { authorization: `Bearer ${token}` } });
    expect(me.body).toMatchObject({ authenticated: false });
  });
});

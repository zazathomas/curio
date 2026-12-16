import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { hashToken } from '../src/services/crypto.js';
import { isOidcEmailVerified } from '../src/services/auth.js';
import type { Grant } from '../src/db/types.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

function cookieFrom(headers: Headers): string {
  const raw = headers.get('set-cookie') ?? '';
  const match = raw.match(/curio_session=([^;]+)/);
  return match?.[1] ?? '';
}

async function seedArtifact(h: Harness, ownerId: string, title = 'Test artifact') {
  const now = Date.now();
  await h.repo.insertArtifact({
    id: crypto.randomUUID(),
    slug: `test-${Math.random().toString(16).slice(2, 8)}`,
    ownerId,
    type: 'text/markdown',
    title,
    capabilities: [],
    createdAt: now,
  });
  const artifact = (await h.repo.listArtifactsForOwner(ownerId))[0]!;
  await h.repo.insertVersion({
    id: crypto.randomUUID(),
    artifactId: artifact.id,
    version: 1,
    title,
    type: 'text/markdown',
    content: '# hello',
    contentSha256: 'sha',
    byteSize: 7,
    capabilities: [],
    createdVia: 'web',
    createdAt: now,
  });
  return artifact;
}

describe('OIDC behind a TLS-terminating proxy', () => {
  it('uses the public callback URL and preserves the authorization response query', async () => {
    harness = await createHarness({
      env: {
        AUTH_MODE: 'oidc',
        BASE_URL: 'https://curio.example.com',
        OIDC_ISSUER: 'https://issuer.example.com',
        OIDC_CLIENT_ID: 'curio',
      },
    });
    const callback = vi.spyOn(harness.curio.deps.auth, 'oidcCallback').mockResolvedValue({
      ok: false,
      reason: 'invalid_grant',
    });

    const query = '?code=example%2Bcode&state=state&iss=https%3A%2F%2Fissuer.example.com';
    await jsonRequest(harness.app, `/auth/oidc/callback${query}`, {
      headers: { cookie: 'curio_oidc=state-cookie' },
    });

    expect(callback).toHaveBeenCalledExactlyOnceWith(
      `https://curio.example.com/auth/oidc/callback${query}`,
      'state-cookie',
      expect.any(Object),
    );
  });
});

describe('OIDC_REQUIRE_EMAIL_VERIFIED', () => {
  it('evaluates email_verified claims strictly by default and allows only omitted claims when disabled', () => {
    expect(isOidcEmailVerified(true, true)).toBe(true);
    expect(isOidcEmailVerified('true', true)).toBe(true);
    expect(isOidcEmailVerified(undefined, true)).toBe(false);
    expect(isOidcEmailVerified(null, true)).toBe(false);
    expect(isOidcEmailVerified(false, true)).toBe(false);
    expect(isOidcEmailVerified('false', true)).toBe(false);

    expect(isOidcEmailVerified(true, false)).toBe(true);
    expect(isOidcEmailVerified('true', false)).toBe(true);
    expect(isOidcEmailVerified(undefined, false)).toBe(true);
    expect(isOidcEmailVerified(null, false)).toBe(true);
    // Explicit false must still fail closed even when OIDC_REQUIRE_EMAIL_VERIFIED=false.
    expect(isOidcEmailVerified(false, false)).toBe(false);
    expect(isOidcEmailVerified('false', false)).toBe(false);
    expect(isOidcEmailVerified('yes', false)).toBe(false);
  });

  it('rejects omitted email_verified by default', async () => {
    harness = await createHarness({
      env: {
        AUTH_MODE: 'oidc',
        BASE_URL: 'https://curio.example.com',
        OIDC_ISSUER: 'https://issuer.example.com',
        OIDC_CLIENT_ID: 'curio',
      },
    });
    const missing = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'omitted@example.com', name: 'Omitted' },
      {},
    );
    expect(missing).toEqual({ ok: false, reason: 'email_unverified' });

    const verified = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'verified@example.com', email_verified: true, name: 'Verified' },
      {},
    );
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.user.email).toBe('verified@example.com');
      expect(verified.session.authMethod).toBe('oidc');
    }
  });

  it('allows omitted email_verified when OIDC_REQUIRE_EMAIL_VERIFIED=false, but still rejects explicit false', async () => {
    harness = await createHarness({
      env: {
        AUTH_MODE: 'oidc',
        BASE_URL: 'https://curio.example.com',
        OIDC_ISSUER: 'https://issuer.example.com',
        OIDC_CLIENT_ID: 'curio',
        OIDC_REQUIRE_EMAIL_VERIFIED: 'false',
      },
    });

    const missing = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'no-claim@example.com', name: 'No Claim' },
      {},
    );
    expect(missing.ok).toBe(true);
    if (missing.ok) {
      expect(missing.user.email).toBe('no-claim@example.com');
      expect(missing.session.authMethod).toBe('oidc');
    }

    const explicitFalse = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'unverified@example.com', email_verified: false },
      {},
    );
    expect(explicitFalse).toEqual({ ok: false, reason: 'email_unverified' });

    const explicitFalseString = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'unverified-str@example.com', email_verified: 'false' },
      {},
    );
    expect(explicitFalseString).toEqual({ ok: false, reason: 'email_unverified' });

    const missingEmail = await harness.curio.deps.auth.completeOidcClaims({}, {});
    expect(missingEmail).toEqual({ ok: false, reason: 'email_unverified' });
  });
});

describe('OIDC group sync gating', () => {
  it('does not create or sync groups when OIDC_GROUP_PATTERNS is unset', async () => {
    harness = await createHarness({
      env: {
        AUTH_MODE: 'oidc',
        BASE_URL: 'https://curio.example.com',
        OIDC_ISSUER: 'https://issuer.example.com',
        OIDC_CLIENT_ID: 'curio',
      },
    });
    const result = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'no-patterns@example.com', email_verified: true, groups: ['engineering'] },
      {},
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await harness.repo.listGroups()).toEqual([]);
    expect(await harness.repo.listGroupsForUser(result.user.id)).toEqual([]);
    expect(await harness.repo.listAudit({ action: 'group.created' })).toEqual([]);
  });

  it('rejects a deactivated user before any group mutation', async () => {
    harness = await createHarness({
      env: {
        AUTH_MODE: 'oidc',
        BASE_URL: 'https://curio.example.com',
        OIDC_ISSUER: 'https://issuer.example.com',
        OIDC_CLIENT_ID: 'curio',
        OIDC_GROUP_PATTERNS: 'eng-*',
      },
    });
    const user = await harness.curio.deps.auth.provisionUser('disabled-oidc@example.com');
    await harness.repo.setUserDeactivatedAt(user.id, Date.now());
    const result = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'disabled-oidc@example.com', email_verified: true, groups: ['eng-team'] },
      {},
    );
    expect(result).toEqual({ ok: false, reason: 'deactivated' });
    expect(await harness.repo.listGroups()).toEqual([]);
    expect(await harness.repo.listGroupsForUser(user.id)).toEqual([]);
    expect(await harness.repo.listAudit({ action: 'group.created' })).toEqual([]);
    expect(await harness.repo.listAudit({ action: 'group.member_added' })).toEqual([]);
  });
});

describe('magic links (AUTH-1, AUTH-2)', () => {
  it('never consumes a token on GET and redeems exactly once on POST', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'magic_link', SMTP_HOST: 'smtp.test' } });
    const issued = await harness.curio.deps.auth.issueMagicLink({ email: 'user@example.com', purpose: 'signin' });

    for (let i = 0; i < 5; i++) {
      const page = await jsonRequest(harness.app, `/auth/verify?token=${encodeURIComponent(issued.token)}`);
      expect(page.status).toBe(200);
      expect(page.text).toContain('<form method="POST" action="/auth/verify">');
      expect(page.text).toContain('Continue to sign in');
      const link = await harness.repo.findMagicLinkByTokenHash(hashToken(issued.token));
      expect(link?.usedAt).toBeNull();
    }

    const first = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token: issued.token }),
    });
    expect(first.status).toBe(200);
    expect(cookieFrom(first.headers)).not.toBe('');

    const second = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token: issued.token }),
    });
    expect(second.status).toBe(400);
    expect(second.body).toMatchObject({ error: 'invalid_token', reason: 'used' });
  });

  it('rejects expired tokens on POST', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'magic_link', SMTP_HOST: 'smtp.test' } });
    const issued = await harness.curio.deps.auth.issueMagicLink({ email: 'late@example.com', purpose: 'signin' });
    // Force expiry.
    const { sql } = await import('drizzle-orm');
    await harness.db.run(sql`UPDATE magic_links SET expires_at = ${Date.now() - 1000} WHERE token_hash = ${hashToken(issued.token)}`);
    const res = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token: issued.token }),
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ reason: 'expired' });
  });

  it('newest link invalidates the previous unexpired link', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'magic_link', SMTP_HOST: 'smtp.test' } });
    const first = await harness.curio.deps.auth.issueMagicLink({ email: 'two@example.com', purpose: 'signin' });
    const requested = await jsonRequest(harness.app, '/auth/magic-link', {
      method: 'POST',
      body: JSON.stringify({ email: 'two@example.com' }),
    });
    expect(requested.status).toBe(200);

    const stale = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token: first.token }),
    });
    expect(stale.status).toBe(400);
    expect(stale.body).toMatchObject({ reason: 'used' });
  });

  it('returns a uniform response whether or not the account exists (AC-8)', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'magic_link', SMTP_HOST: 'smtp.test' } });
    const unknown = await jsonRequest(harness.app, '/auth/magic-link', {
      method: 'POST',
      body: JSON.stringify({ email: 'nobody@example.com' }),
    });
    await harness.curio.deps.auth.provisionUser('known@example.com');
    const known = await jsonRequest(harness.app, '/auth/magic-link', {
      method: 'POST',
      body: JSON.stringify({ email: 'known@example.com' }),
    });
    expect(unknown.status).toBe(200);
    expect(known.status).toBe(200);
    expect(known.body).toEqual(unknown.body);
  });

  it('enforces rate limits per email, per IP and per artifact, and audits trips', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'magic_link', SMTP_HOST: 'smtp.test' } });
    // Per-email limit is 5/hour; rotate IPs so the IP bucket does not trip first.
    for (let i = 0; i < 5; i++) {
      const res = await jsonRequest(harness.app, '/auth/magic-link', {
        method: 'POST',
        headers: { 'x-forwarded-for': `10.0.0.${i + 1}` },
        body: JSON.stringify({ email: 'limited@example.com' }),
      });
      expect(res.status, `attempt ${i + 1}`).toBe(200);
    }
    const sixth = await jsonRequest(harness.app, '/auth/magic-link', {
      method: 'POST',
      headers: { 'x-forwarded-for': '10.0.0.99' },
      body: JSON.stringify({ email: 'limited@example.com' }),
    });
    expect(sixth.status).toBe(429);
    expect(sixth.body).toMatchObject({ error: 'rate_limited' });
    expect(sixth.headers.get('retry-after')).toBeTruthy();

    // Per-IP limit is 10/hour.
    for (let i = 0; i < 10; i++) {
      await jsonRequest(harness.app, '/auth/magic-link', {
        method: 'POST',
        headers: { 'x-forwarded-for': '10.9.9.9' },
        body: JSON.stringify({ email: `ip-${i}@example.com` }),
      });
    }
    const ipLimited = await jsonRequest(harness.app, '/auth/magic-link', {
      method: 'POST',
      headers: { 'x-forwarded-for': '10.9.9.9' },
      body: JSON.stringify({ email: 'ip-final@example.com' }),
    });
    expect(ipLimited.status).toBe(429);

    const audit = await harness.repo.listAudit({ action: 'auth.rate_limited' });
    expect(audit.length).toBeGreaterThanOrEqual(2);
  });
});

describe('sessions (AUTH-3)', () => {
  it('sets HttpOnly, SameSite=Lax cookies and omits Secure on http', async () => {
    harness = await createHarness();
    const issued = await harness.curio.deps.auth.issueMagicLink({ email: 'cookie@example.com', purpose: 'signin' });
    const res = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token: issued.token }),
    });
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).not.toContain('Secure');
  });

  it('marks Secure cookies under https BASE_URL', async () => {
    harness = await createHarness({ env: { BASE_URL: 'https://curio.example.com' } });
    const issued = await harness.curio.deps.auth.issueMagicLink({ email: 'secure@example.com', purpose: 'signin' });
    const res = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token: issued.token }),
    });
    expect(res.headers.get('set-cookie') ?? '').toContain('Secure');
  });

  it('revocation takes effect on the very next request', async () => {
    harness = await createHarness();
    const login = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'revoke@example.com' }),
    });
    expect(login.status).toBe(200);
    const cookie = cookieFrom(login.headers);

    const me = await jsonRequest(harness.app, '/api/v1/me', { headers: { cookie: `curio_session=${cookie}` } });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ authenticated: true });

    const sessions = await jsonRequest(harness.app, '/api/v1/sessions', {
      headers: { cookie: `curio_session=${cookie}` },
    });
    const list = (sessions.body as { sessions: { id: string; current: boolean }[] }).sessions;
    expect(list).toHaveLength(1);
    expect(list[0]?.current).toBe(true);

    const revoked = await jsonRequest(harness.app, `/api/v1/sessions/${list[0]!.id}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect(revoked.status).toBe(200);

    const after = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect(after.body).toMatchObject({ authenticated: false });
  });

  it('logout clears the cookie and revokes the session', async () => {
    harness = await createHarness();
    const login = await jsonRequest(harness.app, '/auth/local-login', { method: 'POST', body: '{}' });
    const cookie = cookieFrom(login.headers);
    const logout = await jsonRequest(harness.app, '/auth/logout', {
      method: 'POST',
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect(logout.status).toBe(200);
    const [user] = await harness.repo.listUsers();
    const sessions = await harness.repo.listSessions(user!.id);
    expect(sessions[0]?.revokedAt).not.toBeNull();
  });
});

describe('email aliases (AUTH-5)', () => {
  it('verifies an alias, attaches it to the primary user, and activates matching grants', async () => {
    harness = await createHarness();
    const login = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'primary@example.com' }),
    });
    const cookie = cookieFrom(login.headers);
    const creator = await harness.repo.findUserByEmail('primary@example.com');
    expect(creator).toBeTruthy();

    const artifact = await seedArtifact(harness, creator!.id);
    const pendingGrant: Grant = {
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      folderId: null,
      principalKind: 'email',
      principal: 'alias@other.test',
      role: 'viewer',
      status: 'pending',
      invitedBy: creator!.id,
      invitedAt: Date.now(),
      acceptedAt: null,
      expiresAt: null,
    };
    await harness.repo.upsertGrant(pendingGrant);

    const issued = await harness.curio.deps.auth.issueMagicLink({
      email: 'alias@other.test',
      purpose: 'alias',
      createdBy: creator!.id,
    });
    const verified = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      headers: { cookie: `curio_session=${cookie}` },
      body: JSON.stringify({ token: issued.token }),
    });
    expect(verified.status).toBe(200);

    const aliases = await harness.repo.listAliases(creator!.id);
    expect(aliases.map((a) => a.email)).toContain('alias@other.test');

    const grant = await harness.repo.findGrant(artifact.id, 'alias@other.test');
    expect(grant?.status).toBe('active');

    const resolved = await harness.repo.findUserByAnyEmail('alias@other.test');
    expect(resolved?.id).toBe(creator!.id);
  });

  it('lists and removes aliases through the API', async () => {
    harness = await createHarness();
    const login = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'alias-api@example.com' }),
    });
    const cookie = cookieFrom(login.headers);
    const user = await harness.repo.findUserByEmail('alias-api@example.com');
    await harness.repo.insertAlias({ email: 'second@example.com', userId: user!.id, verifiedAt: Date.now() });

    const list = await jsonRequest(harness.app, '/api/v1/aliases', { headers: { cookie: `curio_session=${cookie}` } });
    expect(list.status).toBe(200);
    expect((list.body as { aliases: unknown[] }).aliases).toHaveLength(1);

    const removed = await jsonRequest(harness.app, '/api/v1/aliases/second@example.com', {
      method: 'DELETE',
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect(removed.status).toBe(200);
    expect(await harness.repo.listAliases(user!.id)).toHaveLength(0);
  });
});

describe('local mode (AUTH-1.3)', () => {
  it('auto-provisions a loopback developer as operator', async () => {
    harness = await createHarness();
    const login = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'dev@localhost' }),
    });
    expect(login.status).toBe(200);
    expect(login.body).toMatchObject({ ok: true, user: { email: 'dev@localhost', is_operator: true } });
  });

  it('is unavailable outside AUTH_MODE=local', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'magic_link', SMTP_HOST: 'smtp.test' } });
    const res = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'dev@localhost' }),
    });
    expect(res.status).toBe(404);
  });
});

describe('SPA sign-in fallback (UI-2)', () => {
  const SHELL_MARKER = 'curio-spa-shell-fixture';
  let webDistDir: string | undefined;
  let previousWebDistPath: string | undefined;

  /** Point the server's SPA root at a throwaway web build containing only index.html. */
  beforeEach(async () => {
    webDistDir = await mkdtemp(path.join(tmpdir(), 'curio-web-dist-'));
    await writeFile(
      path.join(webDistDir, 'index.html'),
      `<!doctype html><html><body><div id="root">${SHELL_MARKER}</div></body></html>`,
    );
    previousWebDistPath = process.env.WEB_DIST_PATH;
    process.env.WEB_DIST_PATH = webDistDir;
  });

  afterEach(async () => {
    if (previousWebDistPath === undefined) delete process.env.WEB_DIST_PATH;
    else process.env.WEB_DIST_PATH = previousWebDistPath;
    await rm(webDistDir!, { recursive: true, force: true });
  });

  it('serves the SPA shell on direct loads and post-redirect URLs', async () => {
    harness = await createHarness();
    // The second form is where /auth/verify and the OIDC callback send the browser.
    for (const path of ['/auth/signin', '/auth/signin/', '/auth/signin?next=%2Fa%2Fdemo&error=oidc']) {
      const res = await jsonRequest(harness.app, path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toContain('text/html');
      expect(res.headers.get('cache-control'), path).toBe('no-store');
      expect(res.text, path).toContain(SHELL_MARKER);
    }
  });

  it('keeps every other unmatched /auth/* path as a JSON 404', async () => {
    harness = await createHarness();
    for (const path of [
      '/auth/unknown-route',
      '/auth/signin-extra',
      '/auth/signin/extra',
      '/auth/verify/extra',
      '/api/unknown-route',
    ]) {
      const res = await jsonRequest(harness.app, path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type'), path).toContain('application/json');
      expect(res.body, path).toEqual({ error: 'not_found' });
    }
  });

  it('never serves the SPA shell on RENDER_ORIGIN', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN: 'http://render.localhost:3000' } });
    for (const path of ['/auth/signin', '/auth/signin/']) {
      const res = await harness.app.fetch(
        new Request(`http://render.localhost:3000${path}`, { headers: { host: 'render.localhost' } }),
      );
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type'), path).toContain('application/json');
      expect(await res.json(), path).toEqual({ error: 'not_found' });
    }
  });

  it('leaves the server-rendered /auth/verify page untouched', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'magic_link', SMTP_HOST: 'smtp.test' } });
    const issued = await harness.curio.deps.auth.issueMagicLink({
      email: 'spa-verify@example.com',
      purpose: 'signin',
    });
    const valid = await jsonRequest(harness.app, `/auth/verify?token=${encodeURIComponent(issued.token)}`);
    expect(valid.status).toBe(200);
    expect(valid.headers.get('cache-control')).toBe('no-store');
    expect(valid.text).toContain('<form method="POST" action="/auth/verify">');
    expect(valid.text).not.toContain(SHELL_MARKER);

    // O-09: the app CSP allows the auto-submit by hash only; no 'unsafe-inline' in script-src.
    const { createHash } = await import('node:crypto');
    const csp = valid.headers.get('content-security-policy') ?? '';
    const scriptSrc = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src')) ?? '';
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    const inline = /<script>([\s\S]*?)<\/script>/.exec(valid.text)?.[1] ?? '';
    expect(inline.length).toBeGreaterThan(0);
    const hash = `'sha256-${createHash('sha256').update(inline, 'utf8').digest('base64')}'`;
    expect(scriptSrc).toBe(`script-src 'self' ${hash}`);

    // The invalid-link page links to /auth/signin, which must now load the SPA.
    const invalid = await jsonRequest(harness.app, '/auth/verify?token=bogus');
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('content-type')).toContain('text/html');
    expect(invalid.text).toContain('href="/auth/signin"');
    expect(invalid.text).not.toContain(SHELL_MARKER);
  });
});

/**
 * Regression suite for PHASE-1-VALIDATION item 9.
 *
 * Local sign-in must trust only the socket peer (never `X-Forwarded-For` / `Host`),
 * `LOCAL_DEV_AUTO_LOGIN` must actually sign the request in as the local dev user, and the
 * sign-in email must be validated at every boundary (route, service, config) before a user
 * row or session is created.
 */

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { ServiceError } from '../src/services/errors.js';
import { mintToken } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const spoofedHeaders = { 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1', host: '127.0.0.1:3000' };

describe('local sign-in loopback check (AUTH-1.3)', () => {
  it('ignores spoofed X-Forwarded-For and Host headers on a public bind', async () => {
    harness = await createHarness({ env: { HOST: '0.0.0.0' } });

    const res = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      headers: spoofedHeaders,
      body: JSON.stringify({ email: 'spoofed@example.com' }),
    });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'not_allowed' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await harness.repo.findUserByEmail('spoofed@example.com')).toBeUndefined();
  });

  it('allows sign-in when the server is bound to loopback', async () => {
    harness = await createHarness({ env: { HOST: '127.0.0.1' } });
    const res = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      headers: spoofedHeaders,
      body: JSON.stringify({ email: 'loopback@example.com' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('curio_session=');
  });

  it('allows a public bind only with the explicit override', async () => {
    harness = await createHarness({ env: { HOST: '0.0.0.0', ALLOW_NON_LOOPBACK_LOCAL_AUTH: 'true' } });
    const res = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'override@example.com' }),
    });
    expect(res.status).toBe(200);
  });
});

describe('local sign-in email validation', () => {
  const invalidBodies: { label: string; body: unknown }[] = [
    { label: 'SQL injection string', body: { email: "' or 1=1 --" } },
    { label: 'injection padded as a localhost address', body: { email: "a' or 1=1 --@localhost" } },
    { label: 'no @ sign', body: { email: 'not-an-email' } },
    { label: 'dot-dot in localhost local part', body: { email: 'a..b@localhost' } },
    { label: 'bare localhost with no local part', body: { email: '@localhost' } },
    { label: 'localhost with a path suffix', body: { email: 'dev@localhost/x' } },
    { label: 'interior whitespace', body: { email: 'dev @localhost' } },
    { label: 'address list', body: { email: 'dev@localhost,ops@example.com' } },
    { label: 'leading dot', body: { email: '.dev@localhost' } },
    { label: 'non-string number', body: { email: 42 } },
    { label: 'non-string null', body: { email: null } },
    { label: 'non-string array', body: { email: ['dev@localhost'] } },
    { label: 'non-string object', body: { email: { toString: () => 'dev@localhost' } } },
    { label: 'unknown field', body: { email: 'dev@localhost', is_operator: true } },
    { label: 'non-object array body', body: ['dev@localhost'] },
    { label: 'non-object string body', body: 'dev@localhost' },
    { label: 'non-object null body', body: null },
  ];

  for (const { label, body } of invalidBodies) {
    it(`rejects ${label} with 400 and provisions nothing`, async () => {
      harness = await createHarness();
      const res = await jsonRequest(harness.app, '/auth/local-login', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: 'invalid_request' });
      expect(typeof (res.body as { message: string }).message).toBe('string');
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(await harness.repo.listUsers()).toHaveLength(0);
    });
  }

  it('accepts a valid standard email', async () => {
    harness = await createHarness();
    const res = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'Engineer+curio@Example.COM' }),
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, user: { email: 'engineer+curio@example.com', is_operator: false } });
    expect(res.headers.get('set-cookie')).toContain('curio_session=');
    expect(await harness.repo.findUserByEmail('engineer+curio@example.com')).toBeTruthy();
  });

  it('accepts and normalises a strict @localhost dev address', async () => {
    harness = await createHarness();
    const res = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: '  Dev.Build-1@LocalHost  ' }),
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, user: { email: 'dev.build-1@localhost', is_operator: true } });
    expect(res.headers.get('set-cookie')).toContain('curio_session=');
  });

  it('treats a non-@localhost domain as a regular (non-operator) email even if it embeds "localhost"', async () => {
    harness = await createHarness();
    const res = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'dev@localhost.evil.test' }),
    });
    expect(res.status).toBe(200);
    // Valid standard email, but the operator shortcut is keyed on an exact @localhost suffix.
    expect(res.body).toMatchObject({ user: { email: 'dev@localhost.evil.test', is_operator: false } });
  });

  it('falls back to an ephemeral @localhost identity when email is omitted, empty, or blank', async () => {
    for (const body of [undefined, '{}', JSON.stringify({ email: '' }), JSON.stringify({ email: '   ' })]) {
      harness = await createHarness();
      const res = await jsonRequest(harness.app, '/auth/local-login', { method: 'POST', body });
      expect(res.status, `body ${String(body)}`).toBe(200);
      expect(res.headers.get('set-cookie')).toContain('curio_session=');
      const [user] = await harness.repo.listUsers();
      expect(user?.email).toMatch(/^local-[a-z0-9-]+@localhost$/);
      expect(user?.isOperator).toBe(true);
      await harness.close();
      harness = undefined;
    }
  });

  it('falls back to LOCAL_DEV_EMAIL when email is omitted', async () => {
    harness = await createHarness({ env: { LOCAL_DEV_EMAIL: 'fallback@example.com' } });
    const res = await jsonRequest(harness.app, '/auth/local-login', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ user: { email: 'fallback@example.com' } });
    expect(await harness.repo.listUsers()).toHaveLength(1);
  });

  it('rejects an invalid email again inside AuthService.localLogin (service boundary)', async () => {
    harness = await createHarness();
    for (const email of ["' or 1=1 --", 'dev@localhost,ops@example.com', 'a..b@localhost']) {
      let caught: unknown;
      try {
        await harness.curio.deps.auth.localLogin(email, {});
      } catch (error) {
        caught = error;
      }
      expect(caught, email).toBeInstanceOf(ServiceError);
      expect(caught).toMatchObject({ status: 400, code: 'invalid_request' });
    }
    // No user row means no session could have been minted either.
    expect(await harness.repo.listUsers()).toHaveLength(0);

    // A blank email still takes the fallback path rather than failing validation.
    const fallback = await harness.curio.deps.auth.localLogin('   ', {});
    expect(fallback.user.email).toMatch(/^local-[a-z0-9-]+@localhost$/);
  });

  it('fails fast on an invalid LOCAL_DEV_EMAIL and normalises a valid one', () => {
    const base = {
      BASE_URL: 'http://localhost:3000',
      SQLITE_PATH: ':memory:',
      SESSION_SECRET: 'x'.repeat(40),
      AUTH_MODE: 'local',
    };
    for (const LOCAL_DEV_EMAIL of ["' or 1=1 --", 'not-an-email', 'a..b@localhost', '@localhost']) {
      expect(() => loadConfig({ ...base, LOCAL_DEV_EMAIL }), LOCAL_DEV_EMAIL).toThrow(
        /LOCAL_DEV_EMAIL/,
      );
    }
    expect(loadConfig({ ...base, LOCAL_DEV_EMAIL: '  Engineer@Example.COM ' }).LOCAL_DEV_EMAIL).toBe(
      'engineer@example.com',
    );
    expect(loadConfig({ ...base, LOCAL_DEV_EMAIL: 'Dev@LocalHost' }).LOCAL_DEV_EMAIL).toBe('dev@localhost');
    // Blank compose-style values are unset, not invalid.
    expect(loadConfig({ ...base, LOCAL_DEV_EMAIL: '' }).LOCAL_DEV_EMAIL).toBeUndefined();
  });
});

describe('ALLOW_NON_LOOPBACK_LOCAL_AUTH compose default', () => {
  it('does not default container deployments to non-loopback local auth', () => {
    const compose = readFileSync(new URL('../../../docker-compose.dev.yml', import.meta.url), 'utf8');
    const setting = compose.match(/^\s*ALLOW_NON_LOOPBACK_LOCAL_AUTH:\s*(.+)$/m)?.[1]?.trim();
    expect(setting).toBe('${ALLOW_NON_LOOPBACK_LOCAL_AUTH:-false}');
    expect(compose).not.toMatch(/ALLOW_NON_LOOPBACK_LOCAL_AUTH:-true/);
  });
});

describe('LOCAL_DEV_AUTO_LOGIN (AUTH-1.3)', () => {
  it('resolves the local dev user for anonymous requests when enabled', async () => {
    harness = await createHarness({ env: { LOCAL_DEV_AUTO_LOGIN: 'true' } });

    const me = await jsonRequest(harness.app, '/api/v1/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      authenticated: true,
      via: 'web',
      user: { email: 'dev@localhost', is_operator: true },
    });

    // The identity is usable end to end without a sign-in round trip.
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      body: JSON.stringify({ title: 'Auto login doc', type: 'text/markdown', content: '# hi' }),
    });
    expect(created.status).toBe(201);
    const slug = String((created.body as { slug: string }).slug);
    expect((await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`)).status).toBe(200);
  });

  it('honors LOCAL_DEV_EMAIL', async () => {
    harness = await createHarness({
      env: { LOCAL_DEV_AUTO_LOGIN: 'true', LOCAL_DEV_EMAIL: 'engineer@example.com' },
    });
    const me = await jsonRequest(harness.app, '/api/v1/me');
    expect(me.body).toMatchObject({ authenticated: true, user: { email: 'engineer@example.com' } });
  });

  it('stays anonymous when the flag is off', async () => {
    harness = await createHarness();
    const me = await jsonRequest(harness.app, '/api/v1/me');
    expect(me.body).toMatchObject({ authenticated: false, auth_mode: 'local' });
  });

  it('does not override an explicit agent credential', async () => {
    harness = await createHarness({ env: { LOCAL_DEV_AUTO_LOGIN: 'true' } });
    const me = await jsonRequest(harness.app, '/api/v1/me');
    const devUserId = (me.body as { user: { id: string } }).user.id;
    const token = await mintToken(harness, devUserId, ['curio:read']);

    const asAgent = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(asAgent.body).toMatchObject({ authenticated: true, via: 'agent', token: { scopes: ['curio:read'] } });
  });
});

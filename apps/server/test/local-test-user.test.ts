/**
 * Regression suite for the non-operator local test user.
 *
 * `LOCAL_TEST_USER_EMAIL` (default `tester@localhost`) names an account that probes and smoke
 * tests sign in as through `POST /auth/local-login`, so automated traffic against an
 * `AUTH_MODE=local` server never runs as the operator. Unlike every other `@localhost`
 * address it is never promoted to operator, and `loadConfig` refuses configurations that
 * would make it one.
 */

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { signIn, webRequest } from './support.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const baseEnv = {
  BASE_URL: 'http://localhost:3000',
  SQLITE_PATH: ':memory:',
  SESSION_SECRET: 'x'.repeat(40),
  AUTH_MODE: 'local',
};

async function loginAs(email: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await jsonRequest(harness!.app, '/auth/local-login', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
  return { status: res.status, body: res.body as Record<string, unknown> };
}

describe('LOCAL_TEST_USER_EMAIL configuration', () => {
  it('defaults to tester@localhost and treats a blank value as unset', () => {
    expect(loadConfig({ ...baseEnv }).LOCAL_TEST_USER_EMAIL).toBe('tester@localhost');
    expect(loadConfig({ ...baseEnv, LOCAL_TEST_USER_EMAIL: '' }).LOCAL_TEST_USER_EMAIL).toBe('tester@localhost');
    expect(loadConfig({ ...baseEnv, LOCAL_TEST_USER_EMAIL: '   ' }).LOCAL_TEST_USER_EMAIL).toBe('tester@localhost');
  });

  it('normalises the address and rejects invalid ones by name', () => {
    expect(loadConfig({ ...baseEnv, LOCAL_TEST_USER_EMAIL: '  Probe.Build-1@LocalHost ' }).LOCAL_TEST_USER_EMAIL).toBe(
      'probe.build-1@localhost',
    );
    for (const LOCAL_TEST_USER_EMAIL of ['not-an-email', 'a..b@localhost', '@localhost', 'dev@localhost/x']) {
      expect(() => loadConfig({ ...baseEnv, LOCAL_TEST_USER_EMAIL }), LOCAL_TEST_USER_EMAIL).toThrow(
        /LOCAL_TEST_USER_EMAIL/,
      );
    }
  });

  it('refuses to start when the test user is also an operator', () => {
    expect(() =>
      loadConfig({ ...baseEnv, OPERATOR_EMAILS: 'operator@localhost, Tester@Localhost' }),
    ).toThrow(/LOCAL_TEST_USER_EMAIL.*tester@localhost.*OPERATOR_EMAILS/);
    expect(() =>
      loadConfig({ ...baseEnv, OPERATOR_EMAILS: 'operator@localhost', LOCAL_TEST_USER_EMAIL: 'operator@localhost' }),
    ).toThrow(/OPERATOR_EMAILS/);
    // A distinct operator list is fine.
    expect(loadConfig({ ...baseEnv, OPERATOR_EMAILS: 'operator@localhost' }).OPERATOR_EMAILS).toEqual([
      'operator@localhost',
    ]);
  });
});

describe('resolveLocalTestUser()', () => {
  it('provisions a non-operator account once and stays stable across calls', async () => {
    harness = await createHarness();
    const first = await harness.curio.deps.auth.resolveLocalTestUser();
    const second = await harness.curio.deps.auth.resolveLocalTestUser();

    expect(first).toMatchObject({ email: 'tester@localhost', isOperator: false, displayName: 'Local test user' });
    expect(second.id).toBe(first.id);
    expect(await harness.repo.listUsers()).toHaveLength(1);
    expect(await harness.repo.findUserByEmail('tester@localhost')).toMatchObject({ isOperator: false });
  });

  it('demotes a row that an earlier @localhost sign-in promoted', async () => {
    harness = await createHarness();
    const promoted = await harness.curio.deps.auth.resolveLocalTestUser();
    await harness.repo.setUserOperator(promoted.id, true);

    const restored = await harness.curio.deps.auth.resolveLocalTestUser();

    expect(restored.isOperator).toBe(false);
    expect(await harness.repo.findUserByEmail('tester@localhost')).toMatchObject({ isOperator: false });
  });

  it('honours a custom address and is never an operator there either', async () => {
    harness = await createHarness({ env: { LOCAL_TEST_USER_EMAIL: 'probe@example.com' } });
    const user = await harness.curio.deps.auth.resolveLocalTestUser();
    expect(user).toMatchObject({ email: 'probe@example.com', isOperator: false });
  });
});

describe('POST /auth/local-login as the test user', () => {
  it('signs in as a regular (non-operator) member', async () => {
    harness = await createHarness();

    const res = await loginAs('  Tester@Localhost ');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, user: { email: 'tester@localhost', is_operator: false } });
    expect(await harness.repo.findUserByEmail('tester@localhost')).toMatchObject({ isOperator: false });
  });

  it('keeps every other @localhost address on the operator shortcut', async () => {
    harness = await createHarness();

    expect((await loginAs('dev@localhost')).body).toMatchObject({
      user: { email: 'dev@localhost', is_operator: true },
    });
    expect((await loginAs('tester@localhost')).body).toMatchObject({
      user: { email: 'tester@localhost', is_operator: false },
    });
    expect(await harness.repo.findUserByEmail('dev@localhost')).toMatchObject({ isOperator: true });
  });

  it('keys the exemption on the configured address, not on the literal', async () => {
    harness = await createHarness({ env: { LOCAL_TEST_USER_EMAIL: 'probe@example.com' } });

    expect((await loginAs('probe@example.com')).body).toMatchObject({
      user: { email: 'probe@example.com', is_operator: false },
    });
    // No longer the test user, so tester@localhost is an ordinary loopback developer again.
    expect((await loginAs('tester@localhost')).body).toMatchObject({
      user: { email: 'tester@localhost', is_operator: true },
    });
  });

  it('does not turn the test user into an operator under LOCAL_DEV_AUTO_LOGIN', async () => {
    harness = await createHarness({
      env: { LOCAL_DEV_AUTO_LOGIN: 'true', LOCAL_DEV_EMAIL: 'tester@localhost' },
    });

    const me = await jsonRequest(harness.app, '/api/v1/me');

    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ authenticated: true, user: { email: 'tester@localhost', is_operator: false } });
    expect(await harness.repo.findUserByEmail('tester@localhost')).toMatchObject({ isOperator: false });
  });
});

describe('test user is treated as a regular member', () => {
  it('is refused by operator routes while the operator account is not', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'operator@localhost' } });
    const tester = await signIn(harness, 'tester@localhost');
    const operator = await signIn(harness, 'operator@localhost');
    expect((await webRequest(harness, operator, '/api/v1/me')).body).toMatchObject({
      user: { is_operator: true },
    });

    const audit = await webRequest(harness, tester, '/api/v1/admin/audit');
    expect(audit.status).toBe(403);
    expect(audit.body).toMatchObject({ error: 'access_denied' });

    const restore = await webRequest(harness, tester, '/api/v1/admin/artifacts/missing/restore', { method: 'POST' });
    expect(restore.status).toBe(403);
    expect(restore.body).toMatchObject({ error: 'access_denied' });
  });

  it('cannot scrape /metrics from a non-loopback bind, but the operator can', async () => {
    harness = await createHarness({
      env: { HOST: '0.0.0.0', ALLOW_NON_LOOPBACK_LOCAL_AUTH: 'true', OPERATOR_EMAILS: 'operator@localhost' },
    });
    const tester = await signIn(harness, 'tester@localhost');
    const operator = await signIn(harness, 'operator@localhost');

    const asTester = await jsonRequest(harness.app, '/metrics', {
      headers: { cookie: `curio_session=${tester.cookie}` },
    });
    expect(asTester.status).toBe(404);
    expect(asTester.body).toEqual({ error: 'not_found' });

    const asOperator = await jsonRequest(harness.app, '/metrics', {
      headers: { cookie: `curio_session=${operator.cookie}` },
    });
    expect(asOperator.status).toBe(200);
    expect(asOperator.text).toContain('curio_up 1');
  });
});

describe('docker-compose.dev.yml', () => {
  it('declares the test user with its default and keeps it out of the operator list', () => {
    const compose = readFileSync(new URL('../../../docker-compose.dev.yml', import.meta.url), 'utf8');
    const testUser = compose.match(/^\s*LOCAL_TEST_USER_EMAIL:\s*(.+)$/m)?.[1]?.trim();
    const operators = compose.match(/^\s*OPERATOR_EMAILS:\s*(.+)$/m)?.[1]?.trim();
    expect(testUser).toBe('${LOCAL_TEST_USER_EMAIL:-tester@localhost}');
    expect(operators).toBe('${OPERATOR_EMAILS:-operator@localhost}');
    expect(compose).toMatch(/non-operator/i);
  });
});

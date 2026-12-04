/**
 * Shared helpers for the security regression suites (PHASE-1-VALIDATION items 1..10).
 *
 * These login through the real local-mode endpoint and mint agent tokens straight into the
 * repository, so the suites exercise the route layer exactly as a browser or an agent would.
 */

import { expect } from 'vitest';
import { jsonRequest, type Harness } from './helpers.js';
import { hashToken } from '../src/services/crypto.js';
import type { ApiToken } from '../src/db/types.js';

export function cookieFrom(headers: Headers): string {
  return (headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1] ?? '';
}

export interface Session {
  cookie: string;
  userId: string;
  email: string;
}

export async function signIn(h: Harness, email: string): Promise<Session> {
  const login = await jsonRequest(h.app, '/auth/local-login', { method: 'POST', body: JSON.stringify({ email }) });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const user = await h.repo.findUserByEmail(email);
  expect(user).toBeTruthy();
  return { cookie: cookieFrom(login.headers), userId: user!.id, email };
}

/**
 * Insert an agent token directly. The REST minting path is deliberately restricted
 * (operator-only `admin`, human-session-only surface), so regression tests that need a
 * credential the API would refuse must build it here.
 */
export async function mintToken(h: Harness, userId: string, scopes: string[], name = 'regression'): Promise<string> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  const record: ApiToken = {
    id: crypto.randomUUID(),
    userId,
    kind: 'static',
    name,
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes,
    artifactScopeJson: null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await h.repo.insertToken(record);
  return token;
}

export async function createArtifact(
  h: Harness,
  session: Session,
  extra: Record<string, unknown> = {},
): Promise<{ slug: string; id: string }> {
  const res = await jsonRequest(h.app, '/api/v1/artifacts', {
    method: 'POST',
    headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
    body: JSON.stringify({ title: 'Regression doc', type: 'text/markdown', content: '# v1\n', ...extra }),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const slug = String((res.body as { slug: string }).slug);
  const artifact = await h.repo.findArtifactBySlug(slug);
  return { slug, id: artifact!.id };
}

export async function grant(h: Harness, artifactId: string, principal: string, role: string): Promise<void> {
  await h.repo.upsertGrant({
    id: crypto.randomUUID(),
    artifactId,
    folderId: null,
    principalKind: 'email',
    principal,
    role,
    status: 'active',
    invitedBy: null,
    invitedAt: Date.now(),
    acceptedAt: Date.now(),
    expiresAt: null,
  });
}

/** Authenticated request as a browser session (adds the same-origin CSRF header). */
export async function webRequest(
  h: Harness,
  session: Session,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Awaited<ReturnType<typeof jsonRequest>>> {
  return jsonRequest(h.app, path, {
    method: init.method,
    headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

/** Authenticated request as an agent credential. */
export async function agentRequest(
  h: Harness,
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Awaited<ReturnType<typeof jsonRequest>>> {
  return jsonRequest(h.app, path, {
    method: init.method,
    headers: { authorization: `Bearer ${token}` },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

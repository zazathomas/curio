/**
 * AUTH-7 invite delivery: the auth mode decides whether an invite may carry a magic link,
 * `POLICY_SSO_DOMAINS` pins domains to SSO, agents can never pick a non-default delivery,
 * and `POST /auth/verify` refuses tokens that policy no longer allows.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, type Session } from './support.js';
import { hashToken } from '../src/services/crypto.js';
import { sharePayload } from '../src/services/confirmations.js';
import { defaultInviteDelivery } from '../src/services/sharing.js';
import { inviteDeliveryCeiling } from '../src/config.js';
import type { Logger } from '../src/logger.js';
import type { PendingAction } from '../src/db/types.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const make = (): Logger => ({
    debug: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    info: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    warn: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    error: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    child: () => make(),
  });
  return { logger: make(), lines };
}

/** Emails "sent" (SMTP is off in tests, so sends are logged as metadata only). */
function sentEmails(lines: string[]): { kind: string; to: string }[] {
  const prefix = 'email_stdout ';
  return lines
    .filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line.slice(prefix.length)) as { kind: string; to: string })
    .map(({ kind, to }) => ({ kind, to }));
}

const OIDC = { OIDC_ISSUER: 'https://issuer.example.com', OIDC_CLIENT_ID: 'curio' };

/** Non-local modes have no cookie login route; mint the session row directly. */
async function sessionFor(h: Harness, email: string): Promise<Session> {
  const user = await h.curio.deps.auth.provisionUser(email);
  const session = await h.curio.deps.auth.createSession(user, {}, null, 'oidc');
  return { cookie: session.token, userId: user.id, email };
}

interface ShareResult {
  email: string;
  status: string;
  delivery?: string;
}

async function share(
  h: Harness,
  session: Session,
  slug: string,
  body: Record<string, unknown>,
): Promise<{ status: number; results: ShareResult[]; body: Record<string, unknown> }> {
  const res = await jsonRequest(h.app, `/api/v1/artifacts/${slug}/share`, {
    method: 'POST',
    headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
    body: JSON.stringify({ role: 'viewer', ...body }),
  });
  const parsed = res.body as Record<string, unknown>;
  return { status: res.status, results: (parsed.results as ShareResult[]) ?? [], body: parsed };
}

async function magicLinksFor(h: Harness, email: string): Promise<number> {
  const { sql } = await import('drizzle-orm');
  const rows = (await h.db.all(sql`SELECT id FROM magic_links WHERE email = ${email}`)) as unknown[];
  return rows.length;
}

/** Plant a token the way a pre-policy deployment would have, bypassing issue-time checks. */
async function plantInviteToken(h: Harness, email: string, artifactId: string | null): Promise<string> {
  const token = `planted-${Math.random().toString(36).slice(2)}`;
  const now = Date.now();
  await h.repo.insertMagicLink({
    id: crypto.randomUUID(),
    email,
    purpose: 'invite',
    artifactId,
    role: 'viewer',
    tokenHash: hashToken(token),
    expiresAt: now + 10 * 60 * 1000,
    usedAt: null,
    createdBy: null,
    createdAt: now,
  });
  return token;
}

describe('invite delivery ceiling', () => {
  it('follows the auth mode and the presence of an identity plugin', () => {
    expect(inviteDeliveryCeiling({ AUTH_MODE: 'magic_link', authPlugin: null })).toEqual(['magic_link']);
    expect(inviteDeliveryCeiling({ AUTH_MODE: 'local', authPlugin: null })).toEqual(['magic_link']);
    expect(inviteDeliveryCeiling({ AUTH_MODE: 'oidc', authPlugin: null })).toEqual(['sso']);
    expect(inviteDeliveryCeiling({ AUTH_MODE: 'plugin', authPlugin: 'tailscale' })).toEqual(['sso']);
    expect(inviteDeliveryCeiling({ AUTH_MODE: 'hybrid', authPlugin: null })).toEqual(['sso', 'magic_link']);
    expect(inviteDeliveryCeiling({ AUTH_MODE: 'magic_link', authPlugin: 'tailscale' })).toEqual(['sso', 'magic_link']);
  });

  it('defaults SSO-only domains and SSO-only modes to the link-less notice', () => {
    expect(defaultInviteDelivery('a@company.com', ['sso', 'magic_link'], ['company.com'])).toBe('sso');
    expect(defaultInviteDelivery('a@gmail.com', ['sso', 'magic_link'], ['company.com'])).toBe('magic_link');
    expect(defaultInviteDelivery('a@gmail.com', ['sso'], [])).toBe('sso');
    expect(defaultInviteDelivery('a@company.com', ['magic_link'], ['company.com'])).toBe('magic_link');
  });

  it('round-trips the requested delivery through the HL-2 share payload', () => {
    const base = { payload: { emails: ['a@b.c'], role: 'viewer' } } as unknown as PendingAction;
    expect(sharePayload(base).delivery).toBeUndefined();
    expect(sharePayload({ ...base, payload: { ...base.payload, delivery: 'sso' } }).delivery).toBe('sso');
    expect(sharePayload({ ...base, payload: { ...base.payload, delivery: 'bogus' } }).delivery).toBeUndefined();
  });
});

describe('AUTH_MODE=oidc (SSO only)', () => {
  it('sends a link-less notice, mints no magic link, and refuses a magic_link request', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ env: { AUTH_MODE: 'oidc', ...OIDC }, logger });
    const owner = await sessionFor(harness, 'owner@company.com');
    const { slug, id } = await createArtifact(harness, owner);

    const shared = await share(harness, owner, slug, { emails: ['alice@partner.com'] });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    expect(shared.results[0]).toMatchObject({ email: 'alice@partner.com', status: 'invited', delivery: 'sso' });
    expect(sentEmails(lines)).toEqual([{ kind: 'invitation_sso', to: 'alice@partner.com' }]);
    expect(await magicLinksFor(harness, 'alice@partner.com')).toBe(0);
    const grants = await harness.repo.listGrants(id);
    expect(grants.find((g) => g.principal === 'alice@partner.com')?.status).toBe('pending');

    const refused = await share(harness, owner, slug, { emails: ['bob@partner.com'], delivery: 'magic_link' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: 'invite_delivery_unavailable' });
    expect(String(refused.body.message)).toContain('AUTH_MODE=oidc');
  });

  it('exposes the ceiling on the sharing view', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'oidc', ...OIDC } });
    const owner = await sessionFor(harness, 'owner@company.com');
    const { slug } = await createArtifact(harness, owner);
    const view = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/sharing`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(view.status).toBe(200);
    expect((view.body as { invite_delivery: unknown }).invite_delivery).toEqual({
      options: ['sso'],
      sso_domains: [],
      override_allowed: false,
    });
  });

  it('never issues sign-in or invite tokens, and refuses a planted invite token on POST /auth/verify', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'oidc', ...OIDC } });
    await expect(
      harness.curio.deps.auth.issueMagicLink({ email: 'alice@partner.com', purpose: 'invite' }),
    ).rejects.toMatchObject({ code: 'invite_delivery_unavailable' });
    await expect(
      harness.curio.deps.auth.issueMagicLink({ email: 'alice@partner.com', purpose: 'signin' }),
    ).rejects.toMatchObject({ code: 'invite_delivery_unavailable' });

    const token = await plantInviteToken(harness, 'alice@partner.com', null);
    const res = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_token', reason: 'sso_required' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await harness.repo.findUserByEmail('alice@partner.com')).toBeUndefined();
    // The token is left untouched: refusing is not the same as consuming.
    expect((await harness.repo.findMagicLinkByTokenHash(hashToken(token)))?.usedAt).toBeNull();
  });

  it('still lets a signed-in user verify an email alias by magic link', async () => {
    harness = await createHarness({ env: { AUTH_MODE: 'oidc', ...OIDC } });
    const owner = await sessionFor(harness, 'owner@company.com');
    const issued = await harness.curio.deps.auth.issueMagicLink({
      email: 'owner.alt@partner.com',
      purpose: 'alias',
      createdBy: owner.userId,
    });
    const res = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token: issued.token }),
    });
    expect(res.status).toBe(200);
    expect(await harness.repo.listAliases(owner.userId)).toHaveLength(1);
  });
});

describe('AUTH_MODE=hybrid with POLICY_SSO_DOMAINS', () => {
  const env = { AUTH_MODE: 'hybrid', ...OIDC, POLICY_SSO_DOMAINS: 'Company.com' };

  it('routes by recipient domain and never lets an SSO-only domain receive a magic link', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ env, logger });
    const owner = await sessionFor(harness, 'owner@company.com');
    const { slug } = await createArtifact(harness, owner);

    const shared = await share(harness, owner, slug, { emails: ['alice@company.com', 'bob@gmail.com'] });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    expect(shared.results).toEqual([
      expect.objectContaining({ email: 'alice@company.com', delivery: 'sso' }),
      expect.objectContaining({ email: 'bob@gmail.com', delivery: 'magic_link' }),
    ]);
    expect(sentEmails(lines)).toEqual([
      { kind: 'invitation_sso', to: 'alice@company.com' },
      { kind: 'invitation', to: 'bob@gmail.com' },
    ]);
    expect(await magicLinksFor(harness, 'alice@company.com')).toBe(0);
    expect(await magicLinksFor(harness, 'bob@gmail.com')).toBe(1);

    const refused = await share(harness, owner, slug, { emails: ['carol@company.com'], delivery: 'magic_link' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: 'sso_required' });
  });

  it('answers the self-service magic-link form uniformly for SSO-only domains without minting a token', async () => {
    harness = await createHarness({ env });
    const res = await jsonRequest(harness.app, '/auth/magic-link', {
      method: 'POST',
      body: JSON.stringify({ email: 'alice@company.com' }),
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, message: 'Check your email for a sign-in link.' });
    expect(await magicLinksFor(harness, 'alice@company.com')).toBe(0);

    const other = await jsonRequest(harness.app, '/auth/magic-link', {
      method: 'POST',
      body: JSON.stringify({ email: 'bob@gmail.com' }),
    });
    expect(other.body).toEqual(res.body);
    expect(await magicLinksFor(harness, 'bob@gmail.com')).toBe(1);
  });

  it('refuses a token minted before the domain became SSO-only (defense in depth)', async () => {
    harness = await createHarness({ env });
    const token = await plantInviteToken(harness, 'alice@company.com', null);
    const res = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ reason: 'sso_required' });
    expect(await harness.repo.findUserByEmail('alice@company.com')).toBeUndefined();
  });

  it('refuses an alias magic link for an SSO-only address', async () => {
    harness = await createHarness({ env });
    const owner = await sessionFor(harness, 'owner@gmail.com');
    const res = await jsonRequest(harness.app, '/api/v1/aliases', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ email: 'owner@company.com' }),
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'sso_required' });
  });
});

describe('AUTH_MODE=hybrid delivery override', () => {
  const env = { AUTH_MODE: 'hybrid', ...OIDC };

  it('is denied for humans unless POLICY_INVITE_DELIVERY_OVERRIDE is on', async () => {
    harness = await createHarness({ env });
    const owner = await sessionFor(harness, 'owner@company.com');
    const { slug } = await createArtifact(harness, owner);

    const denied = await share(harness, owner, slug, { emails: ['bob@gmail.com'], delivery: 'sso' });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: 'invite_delivery_override_denied' });
    expect(await magicLinksFor(harness, 'bob@gmail.com')).toBe(0);

    // Asking for the default explicitly is not an override.
    const explicit = await share(harness, owner, slug, { emails: ['bob@gmail.com'], delivery: 'magic_link' });
    expect(explicit.status).toBe(200);
    expect(explicit.results[0]?.delivery).toBe('magic_link');
  });

  it('lets a human pick SSO when policy allows, but never an agent', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ env: { ...env, POLICY_INVITE_DELIVERY_OVERRIDE: 'true' }, logger });
    const owner = await sessionFor(harness, 'owner@company.com');
    const { slug } = await createArtifact(harness, owner);

    const human = await share(harness, owner, slug, { emails: ['bob@gmail.com'], delivery: 'sso' });
    expect(human.status, JSON.stringify(human.body)).toBe(200);
    expect(human.results[0]).toMatchObject({ delivery: 'sso' });
    expect(sentEmails(lines)).toEqual([{ kind: 'invitation_sso', to: 'bob@gmail.com' }]);
    expect(await magicLinksFor(harness, 'bob@gmail.com')).toBe(0);

    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share']);
    const agent = await agentRequest(harness, token, `/api/v1/artifacts/${slug}/share`, {
      method: 'POST',
      body: { emails: ['carol@gmail.com'], role: 'viewer', delivery: 'sso' },
    });
    expect(agent.status).toBe(403);
    expect(agent.body).toMatchObject({ error: 'invite_delivery_override_denied' });
    // Rejected before the HL-2 gate: nothing was queued for approval either.
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(0);
  });
});

describe('session sign-in method (AUTH-3)', () => {
  it('records magic_link, local and oidc on the session row and reports it in /api/v1/sessions', async () => {
    harness = await createHarness();
    // Local login.
    const login = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'owner@localhost' }),
    });
    expect(login.status).toBe(200);
    const user = await harness.repo.findUserByEmail('owner@localhost');
    expect((await harness.repo.listSessions(user!.id))[0]?.authMethod).toBe('local');

    // Magic link (local mode prints links; redemption is the same code path).
    const issued = await harness.curio.deps.auth.issueMagicLink({ email: 'owner@localhost', purpose: 'signin' });
    const verify = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token: issued.token }),
    });
    expect(verify.status).toBe(200);
    const magicCookie = (verify.headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1] ?? '';

    // A session minted by the OIDC path (what oidcCallback does after verifying the ID token).
    await harness.curio.deps.auth.createSession(user!, {}, null, 'oidc');

    const listed = await jsonRequest(harness.app, '/api/v1/sessions', {
      headers: { cookie: `curio_session=${magicCookie}` },
    });
    expect(listed.status).toBe(200);
    const rows = (listed.body as { sessions: { auth_method: string | null; current: boolean }[] }).sessions;
    expect(rows.map((row) => row.auth_method).sort()).toEqual(['local', 'magic_link', 'oidc']);
    expect(rows.find((row) => row.current)?.auth_method).toBe('magic_link');
  });

  it('reads a pre-0032 row (NULL auth_method) as unknown rather than failing', async () => {
    harness = await createHarness();
    const user = await harness.curio.deps.auth.provisionUser('legacy@localhost');
    const { sql } = await import('drizzle-orm');
    const now = Date.now();
    await harness.db.run(
      sql`INSERT INTO sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at) VALUES ('legacy-s', ${user.id}, 'legacy-hash', ${now}, ${now}, ${now + 60_000})`,
    );
    const session = await harness.repo.findSessionById('legacy-s');
    expect(session?.authMethod).toBeNull();
  });
});

describe('adding a domain to POLICY_SSO_DOMAINS signs out its magic-link sessions (AUTH-7)', () => {
  it('revokes live magic-link sessions for the added domain only, audits each user, and leaves SSO sessions alone', async () => {
    harness = await createHarness({
      env: { AUTH_MODE: 'hybrid', ...OIDC, OPERATOR_EMAILS: 'ops@company.com' },
    });
    const ops = await sessionFor(harness, 'ops@company.com');
    const auth = harness.curio.deps.auth;

    // Alice (company.com) has one magic-link session and one SSO session; Bob (gmail) has a
    // magic-link session; a second company.com user also has an expired magic-link row.
    const alice = await auth.provisionUser('alice@company.com');
    const aliceMagic = await auth.createSession(alice, {}, null, 'magic_link');
    const aliceSso = await auth.createSession(alice, {}, null, 'oidc');
    const bob = await auth.provisionUser('bob@gmail.com');
    const bobMagic = await auth.createSession(bob, {}, null, 'magic_link');
    const carol = await auth.provisionUser('carol@company.com');
    const carolMagic = await auth.createSession(carol, {}, null, 'magic_link');
    const { sql } = await import('drizzle-orm');
    await harness.db.run(sql`UPDATE sessions SET expires_at = ${Date.now() - 1000} WHERE id = ${carolMagic.session.id}`);

    const me = (cookie: string) => jsonRequest(harness!.app, '/api/v1/me', { headers: { cookie: `curio_session=${cookie}` } });
    expect((await me(aliceMagic.token)).body).toMatchObject({ authenticated: true });

    const updated = await jsonRequest(harness.app, '/api/v1/admin/policies', {
      method: 'PUT',
      headers: { cookie: `curio_session=${ops.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ POLICY_SSO_DOMAINS: ['Company.com'] }),
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    const reconciliation = (updated.body as { reconciliation: { ssoSessionsRevoked: number; notes: string[] } })
      .reconciliation;
    expect(reconciliation.ssoSessionsRevoked).toBe(1);
    expect(reconciliation.notes.join(' ')).toContain('company.com');

    expect((await me(aliceMagic.token)).body).toMatchObject({ authenticated: false });
    expect((await me(aliceSso.token)).body).toMatchObject({ authenticated: true });
    expect((await me(bobMagic.token)).body).toMatchObject({ authenticated: true });

    const audit = await harness.repo.listAudit({ action: 'policy.sso_sessions_revoked', limit: 50 });
    expect(audit.map((entry) => entry.targetEmail)).toEqual(['alice@company.com']);
    expect(audit[0]?.details).toMatchObject({ sessions: 1, domains: ['company.com'] });

    // Re-saving the same list is a no-op: nothing else is swept.
    const again = await jsonRequest(harness.app, '/api/v1/admin/policies', {
      method: 'PUT',
      headers: { cookie: `curio_session=${ops.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ POLICY_SSO_DOMAINS: ['company.com'] }),
    });
    expect((again.body as { reconciliation: { ssoSessionsRevoked: number } }).reconciliation.ssoSessionsRevoked).toBe(0);
  });

  it('drops verified aliases in the added domain so a non-SSO primary cannot keep reaching its grants', async () => {
    harness = await createHarness({
      env: { AUTH_MODE: 'hybrid', ...OIDC, OPERATOR_EMAILS: 'ops@company.com' },
    });
    const ops = await sessionFor(harness, 'ops@company.com');
    const auth = harness.curio.deps.auth;

    // Bob signs in with a gmail magic link but verified bob@company.com as an alias earlier.
    const bob = await auth.provisionUser('bob@gmail.com');
    const bobSession = await auth.createSession(bob, {}, null, 'magic_link');
    await harness.repo.insertAlias({ email: 'bob@company.com', userId: bob.id, verifiedAt: Date.now() });
    // Carol's alias is at an unrelated domain and must survive.
    const carol = await auth.provisionUser('carol@gmail.com');
    await harness.repo.insertAlias({ email: 'carol@partner.com', userId: carol.id, verifiedAt: Date.now() });

    // An artifact shared with the company.com alias is readable by Bob today.
    const owner = await sessionFor(harness, 'owner@company.com');
    const { slug, id } = await createArtifact(harness, owner);
    await grant(harness, id, 'bob@company.com', 'viewer');
    const before = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${bobSession.token}` },
    });
    expect(before.status).toBe(200);

    const updated = await jsonRequest(harness.app, '/api/v1/admin/policies', {
      method: 'PUT',
      headers: { cookie: `curio_session=${ops.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ POLICY_SSO_DOMAINS: ['company.com'] }),
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    const reconciliation = (updated.body as { reconciliation: { ssoAliasesRemoved: number; ssoSessionsRevoked: number } })
      .reconciliation;
    expect(reconciliation.ssoAliasesRemoved).toBe(1);
    // Bob's primary is gmail, so his magic-link session itself is not in scope of the sweep.
    expect(reconciliation.ssoSessionsRevoked).toBe(0);

    expect(await harness.repo.listAliases(bob.id)).toEqual([]);
    expect((await harness.repo.listAliases(carol.id)).map((alias) => alias.email)).toEqual(['carol@partner.com']);
    // Still signed in, but the alias-only grant no longer applies: uniform 403, no existence leak.
    const after = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${bobSession.token}` },
    });
    expect(after.status).toBe(403);

    const audit = await harness.repo.listAudit({ action: 'policy.sso_alias_removed', limit: 10 });
    expect(audit.map((entry) => entry.targetEmail)).toEqual(['bob@company.com']);
  });
});

describe('magic-link-only modes', () => {
  it('keeps the existing behaviour and reports delivery=magic_link', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({ logger });
    const login = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'owner@localhost' }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1] ?? '';
    const user = await harness.repo.findUserByEmail('owner@localhost');
    const owner: Session = { cookie, userId: user!.id, email: 'owner@localhost' };
    const { slug } = await createArtifact(harness, owner);

    const shared = await share(harness, owner, slug, { emails: ['bob@gmail.com'] });
    expect(shared.status).toBe(200);
    expect(shared.results[0]).toMatchObject({ delivery: 'magic_link' });
    expect(sentEmails(lines)).toEqual([{ kind: 'invitation', to: 'bob@gmail.com' }]);

    const refused = await share(harness, owner, slug, { emails: ['carol@gmail.com'], delivery: 'sso' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: 'invite_delivery_unavailable' });
  });

  it('rejects invites to an SSO-only domain when no SSO sign-in exists, before writing any grant', async () => {
    harness = await createHarness({ env: { POLICY_SSO_DOMAINS: 'company.com' } });
    const login = await jsonRequest(harness.app, '/auth/local-login', {
      method: 'POST',
      body: JSON.stringify({ email: 'owner@localhost' }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1] ?? '';
    const user = await harness.repo.findUserByEmail('owner@localhost');
    const owner: Session = { cookie, userId: user!.id, email: 'owner@localhost' };
    const { slug, id } = await createArtifact(harness, owner);

    const res = await share(harness, owner, slug, { emails: ['alice@company.com'] });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'sso_unavailable' });
    expect(await harness.repo.listGrants(id)).toHaveLength(0);
  });
});

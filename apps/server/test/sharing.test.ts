import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { hashToken } from '../src/services/crypto.js';
import type { ApiToken } from '../src/db/types.js';
import type { ActorType } from '../src/db/types.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

function cookieFrom(headers: Headers): string {
  return (headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1] ?? '';
}

async function signIn(h: Harness, email: string): Promise<{ cookie: string; userId: string }> {
  const login = await jsonRequest(h.app, '/auth/local-login', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
  expect(login.status).toBe(200);
  const user = await h.repo.findUserByEmail(email);
  return { cookie: cookieFrom(login.headers), userId: user!.id };
}

async function createAgentToken(h: Harness, userId: string, email: string, scopes: string[]): Promise<string> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2)}`;
  const record: ApiToken = {
    id: crypto.randomUUID(),
    userId,
    kind: 'static',
    name: 'agent-test',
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
  void email;
  return token;
}

async function createArtifact(
  h: Harness,
  cookie: string,
  extra: Record<string, unknown> = {},
): Promise<{ slug: string; id: string }> {
  const res = await jsonRequest(h.app, '/api/v1/artifacts', {
    method: 'POST',
    headers: { cookie: `curio_session=${cookie}`, origin: h.config.baseUrl },
    body: JSON.stringify({
      title: 'Shared doc',
      type: 'text/markdown',
      content: '# v1\n',
      ...extra,
    }),
  });
  expect(res.status).toBe(201);
  const slug = String((res.body as { slug: string }).slug);
  const artifact = await h.repo.findArtifactBySlug(slug);
  return { slug, id: artifact!.id };
}

async function grant(h: Harness, artifactId: string, principal: string, role: string): Promise<void> {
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

describe('role matrix (AC-2)', () => {
  it('enforces every capability cell through the REST API', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'owner@example.com');
    const artifact = await createArtifact(harness, owner.cookie, { capabilities: ['downloads'] });

    const cases: { email: string; role: string }[] = [
      { email: 'viewer@example.com', role: 'viewer' },
      { email: 'contributor@example.com', role: 'contributor' },
      { email: 'editor@example.com', role: 'editor' },
    ];
    for (const testCase of cases) {
      await grant(harness, artifact.id, testCase.email, testCase.role);
    }

    const viewer = await signIn(harness, 'viewer@example.com');
    const contributor = await signIn(harness, 'contributor@example.com');
    const editor = await signIn(harness, 'editor@example.com');

    // viewer: read + history, no edit/comment/download/invite.
    expect((await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, { headers: { cookie: `curio_session=${viewer.cookie}` } })).status).toBe(200);
    expect((await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/versions`, { headers: { cookie: `curio_session=${viewer.cookie}` } })).status).toBe(200);
    const viewerEdit = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      headers: { cookie: `curio_session=${viewer.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ content: '# nope', parent_version: 1 }),
    });
    expect(viewerEdit.status).toBe(403);
    expect(viewerEdit.body).toMatchObject({ error: 'access_denied' });
    const viewerComment = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      headers: { cookie: `curio_session=${viewer.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ body: 'hi' }),
    });
    expect(viewerComment.status).toBe(403);
    const viewerDownload = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/download`, {
      headers: { cookie: `curio_session=${viewer.cookie}` },
    });
    expect(viewerDownload.status).toBe(403);
    const viewerInvite = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { cookie: `curio_session=${viewer.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: ['x@example.com'], role: 'viewer' }),
    });
    expect(viewerInvite.status).toBe(403);

    // contributor: comment + download, still no edit.
    const contributorComment = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      headers: { cookie: `curio_session=${contributor.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ body: 'looks good' }),
    });
    expect(contributorComment.status).toBe(201);
    expect(
      (await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/download`, { headers: { cookie: `curio_session=${contributor.cookie}` } })).status,
    ).toBe(200);
    const contributorEdit = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      headers: { cookie: `curio_session=${contributor.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ content: '# nope', parent_version: 1 }),
    });
    expect(contributorEdit.status).toBe(403);

    // editor: edit + invite, but no delete / public link / share lock.
    const editorEdit = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      headers: { cookie: `curio_session=${editor.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ content: '# v2\n', parent_version: 1 }),
    });
    expect(editorEdit.status).toBe(200);
    const editorInvite = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { cookie: `curio_session=${editor.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: ['new@example.com'], role: 'viewer' }),
    });
    expect(editorInvite.status).toBe(200);
    for (const [path, body] of [
      [`/api/v1/artifacts/${artifact.slug}/public`, { public: true }],
      [`/api/v1/artifacts/${artifact.slug}/share-lock`, { agent_share_lock: true }],
    ] as const) {
      const res = await jsonRequest(harness.app, path, {
        method: 'POST',
        headers: { cookie: `curio_session=${editor.cookie}`, origin: harness.config.baseUrl },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
    }
    const editorDelete = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${editor.cookie}`, origin: harness.config.baseUrl },
    });
    expect(editorDelete.status).toBe(403);

    // owner: everything.
    const ownerDelete = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
    });
    expect(ownerDelete.status).toBe(200);
  });
});

describe('HL-2 confirmations (HL-2..HL-4)', () => {
  it('queues agent shares under mode=all, executes on approve, and audits both steps', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'hl2-owner@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    const token = await createAgentToken(harness, owner.userId, 'hl2-owner@example.com', [
      'curio:read',
      'curio:write',
      'curio:share',
    ]);

    const share = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ emails: ['teammate@example.com'], role: 'viewer' }),
    });
    expect(share.status).toBe(200);
    const body = share.body as {
      results: { status: string; confirmation_url?: string; code?: string }[];
      pending: { id: string; confirmation_url: string; code: string };
    };
    expect(body.results[0]?.status).toBe('pending_confirmation');
    expect(body.results[0]?.confirmation_url).toContain('/confirm/');
    expect(body.results[0]?.code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);

    // Nothing is granted yet.
    expect(await harness.repo.findGrant(artifact.id, 'teammate@example.com')).toBeUndefined();
    const pending = await harness.repo.listPendingActionsForUser(owner.userId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.kind).toBe('share');

    // Approve as the human owner.
    const approved = await jsonRequest(harness.app, `/api/v1/confirmations/${body.pending.id}/approve`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
    });
    expect(approved.status).toBe(200);
    const grantRow = await harness.repo.findGrant(artifact.id, 'teammate@example.com');
    expect(grantRow?.status).toBe('pending');
    expect(grantRow?.role).toBe('viewer');

    const audits = await harness.repo.listAudit({ artifactId: artifact.id });
    const actions = audits.map((entry) => entry.action);
    expect(actions).toContain('confirmation.requested');
    expect(actions).toContain('confirmation.approved');
    expect(actions).toContain('share.invited');
  });

  it('deny leaves grants untouched and a resolved confirmation cannot be re-approved', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'hl2-deny@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    const token = await createAgentToken(harness, owner.userId, 'hl2-deny@example.com', ['curio:share']);

    const share = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ emails: ['blocked@example.com'], role: 'editor' }),
    });
    const pendingId = (share.body as { pending: { id: string } }).pending.id;

    const denied = await jsonRequest(harness.app, `/api/v1/confirmations/${pendingId}/deny`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
    });
    expect(denied.status).toBe(200);
    expect(await harness.repo.findGrant(artifact.id, 'blocked@example.com')).toBeUndefined();

    const again = await jsonRequest(harness.app, `/api/v1/confirmations/${pendingId}/approve`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
    });
    expect(again.status).toBe(400);
  });

  it('mode=external only gates cross-domain shares; the artifact lock forces gating in mode=off', async () => {
    harness = await createHarness({
      env: { POLICY_AGENT_SHARE_CONFIRMATION: 'external', OPERATOR_EMAILS: 'agent-owner@example.com' },
    });
    const owner = await signIn(harness, 'agent-owner@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    const token = await createAgentToken(harness, owner.userId, 'agent-owner@example.com', ['curio:share']);

    const internal = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ emails: ['colleague@example.com'], role: 'viewer' }),
    });
    expect((internal.body as { results: { status: string }[] }).results[0]?.status).toBe('invited');

    const external = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ emails: ['someone@other.test'], role: 'viewer' }),
    });
    expect((external.body as { results: { status: string }[] }).results[0]?.status).toBe('pending_confirmation');

    // mode=off without the lock executes immediately.
    await harness.curio.deps.policy.update({ POLICY_AGENT_SHARE_CONFIRMATION: 'off' }, null);
    harness.curio.deps.policy.invalidate();
    const off = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ emails: ['direct@other.test'], role: 'viewer' }),
    });
    expect((off.body as { results: { status: string }[] }).results[0]?.status).toBe('invited');

    // With the per-artifact lock, even mode=off requires confirmation (HL-3).
    const lock = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share-lock`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ agent_share_lock: true }),
    });
    expect(lock.status).toBe(200);
    const locked = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ emails: ['locked@other.test'], role: 'viewer' }),
    });
    expect((locked.body as { results: { status: string }[] }).results[0]?.status).toBe('pending_confirmation');
  });

  it('gates agent deletes when other grantees exist and executes on approval', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'del-owner@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    await grant(harness, artifact.id, 'other@example.com', 'viewer');
    const token = await createAgentToken(harness, owner.userId, 'del-owner@example.com', [
      'curio:read',
      'curio:delete',
    ]);

    const deleted = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(deleted.status).toBe(200);
    const body = deleted.body as { deleted: boolean; pending_confirmation: boolean; confirmation_id: string };
    expect(body.deleted).toBe(false);
    expect(body.pending_confirmation).toBe(true);
    // Still readable because nothing was deleted yet.
    expect(await harness.repo.findArtifactBySlug(artifact.slug)).toBeTruthy();

    const approved = await jsonRequest(harness.app, `/api/v1/confirmations/${body.confirmation_id}/approve`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
    });
    expect(approved.status).toBe(200);
    expect(await harness.repo.findArtifactBySlug(artifact.slug)).toBeUndefined();
  });

  it('expired confirmations cannot be approved', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'exp-owner@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    const token = await createAgentToken(harness, owner.userId, 'exp-owner@example.com', ['curio:share']);
    const share = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ emails: ['late@example.com'], role: 'viewer' }),
    });
    const pendingId = (share.body as { pending: { id: string } }).pending.id;

    const { sql } = await import('drizzle-orm');
    await harness.db.run(sql`UPDATE pending_actions SET expires_at = ${Date.now() - 1000} WHERE id = ${pendingId}`);
    const approved = await jsonRequest(harness.app, `/api/v1/confirmations/${pendingId}/approve`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
    });
    expect(approved.status).toBe(400);
    expect(String((approved.body as { message: string }).message)).toContain('expired');
  });
});

describe('agent public-link confirmation (HL-2)', () => {
  it('queues the enablement and applies it after human approval', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'agent-public@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    const token = await createAgentToken(harness, owner.userId, 'agent-public@example.com', [
      'curio:read',
      'curio:write',
      'curio:share',
    ]);

    const enabled = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ public: true }),
    });
    expect(enabled.status).toBe(200);
    const body = enabled.body as {
      pending_confirmation: boolean;
      confirmation_id: string;
      confirmation_url: string;
      code: string;
    };
    expect(body.pending_confirmation).toBe(true);
    expect(body.confirmation_url).toContain('/confirm/');
    // Nothing changed yet.
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(false);

    const approved = await jsonRequest(harness.app, `/api/v1/confirmations/${body.confirmation_id}/approve`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
    });
    expect(approved.status).toBe(200);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(true);

    // Anonymous visitor can now read the current version.
    const anonymous = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`);
    expect(anonymous.status).toBe(200);
  });
});

describe('public links, comments and revocation (AC-4, AC-6, CO-3)', () => {
  it('public viewers see only the current version and cannot read or post comments', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'pub-owner@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ content: '# v2\n', parent_version: 1 }),
    });
    const enabled = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ public: true }),
    });
    expect(enabled.status).toBe(200);

    const anonymous = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`);
    expect(anonymous.status).toBe(200);
    expect((anonymous.body as { version: { version: number } }).version.version).toBe(2);

    const oldVersion = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}?version=1`);
    expect((oldVersion.body as { version: { version: number } }).version.version).toBe(2);

    const comments = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/comments`);
    expect(comments.status).toBe(403);
    expect(comments.body).toMatchObject({ error: 'access_denied' });

    // Even the owner cannot comment while the artifact is public (CO-3).
    const ownerComment = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ body: 'should fail' }),
    });
    expect(ownerComment.status).toBe(400);
  });

  it('public link is refused when policy forbids it', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'false' } });
    const owner = await signIn(harness, 'nopublic@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    const res = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ public: true }),
    });
    expect(res.status).toBe(400);
    expect(String((res.body as { message: string }).message)).toContain('POLICY_PUBLIC_LINKS');
  });

  it('accepts only eligible invitations for the signed-in browser’s exact verified addresses', async () => {
    const h = harness = await createHarness();
    const owner = await signIn(h, 'live-share-owner@example.com');
    const user = await signIn(h, 'live-share-reader@example.com');
    const alias = 'verified-reader@example.com';
    await h.repo.insertAlias({ userId: user.userId, email: alias, verifiedAt: Date.now() });
    const artifact = await createArtifact(h, owner.cookie);
    const path = `/api/v1/artifacts/${artifact.slug}`;
    const headers = { cookie: `curio_session=${user.cookie}` };
    const token = await createAgentToken(h, user.userId, alias, ['curio:read']);
    const bearer = { authorization: `Bearer ${token}` };
    const future = Date.now() + 60_000;
    const row = { id: crypto.randomUUID(), artifactId: artifact.id, folderId: null, principalKind: 'email' as const,
      principal: alias, role: 'viewer', status: 'pending' as const, invitedBy: owner.userId, invitedAt: Date.now(), acceptedAt: null };
    await h.repo.upsertGrant({ ...row, expiresAt: Date.now() - 1 });
    expect((await jsonRequest(h.app, path, { headers })).status).toBe(403);
    await h.repo.upsertGrant({ ...row, expiresAt: future });
    expect((await jsonRequest(h.app, path, { headers: bearer })).status).toBe(403);
    await jsonRequest(h.app, '/api/v1/artifacts?scope=shared', { headers: bearer });
    expect((await h.repo.findGrant(artifact.id, alias))?.status).toBe('pending');
    await h.repo.upsertGrant({ ...row, id: crypto.randomUUID(), principal: 'verified-reader+tag@example.com', expiresAt: future });
    expect((await jsonRequest(h.app, path, { headers })).status).toBe(200);
    expect(await h.repo.findGrant(artifact.id, alias)).toMatchObject({ status: 'active', expiresAt: future });
    expect((await h.repo.findGrant(artifact.id, 'verified-reader+tag@example.com'))?.status).toBe('pending');
  });

  it('revoking a grant blocks the very next request and closes the SSE stream', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'rev-owner@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    await grant(harness, artifact.id, 'revoked@example.com', 'viewer');
    const grantee = await signIn(harness, 'revoked@example.com');
    expect(
      (await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, { headers: { cookie: `curio_session=${grantee.cookie}` } })).status,
    ).toBe(200);

    const controller = new AbortController();
    const stream = await harness.app.fetch(
      new Request(`http://localhost:3000/api/artifacts/${artifact.slug}/events`, {
        headers: { cookie: `curio_session=${grantee.cookie}` },
        signal: controller.signal,
      }),
    );
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readUntil = async (needle: string): Promise<void> => {
      const deadline = Date.now() + 5000;
      while (!buffer.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${needle}: ${buffer}`);
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), 250)),
        ]);
        if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
      }
    };
    await readUntil('event: ready');

    const revoked = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/revoke`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: ['revoked@example.com'] }),
    });
    expect(revoked.status).toBe(200);
    await readUntil('event: access_revoked');

    const after = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${grantee.cookie}` },
    });
    expect(after.status).toBe(403);
    controller.abort();
    await reader.cancel().catch(() => undefined);
  });
});

describe('policy enforcement and reconciliation (AD-1, AD-2)', () => {
  it('blocks invite domains outside POLICY_EMAIL_DOMAINS', async () => {
    harness = await createHarness({ env: { POLICY_EMAIL_DOMAINS: 'example.com' } });
    const owner = await signIn(harness, 'dom-owner@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    const allowed = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: ['ok@example.com'], role: 'viewer' }),
    });
    expect((allowed.body as { results: { status: string }[] }).results[0]?.status).toBe('invited');
    const blocked = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: ['nope@other.test'], role: 'viewer' }),
    });
    expect((blocked.body as { results: { status: string; reason?: string }[] }).results[0]).toMatchObject({
      status: 'blocked',
      reason: 'email_domain_not_allowed',
    });
  });

  it('tightening POLICY_PUBLIC_LINKS reconciles public artifacts and audits each one', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true', OPERATOR_EMAILS: 'op@example.com' } });
    const owner = await signIn(harness, 'op@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ public: true }),
    });
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(true);

    const update = await jsonRequest(harness.app, '/api/v1/admin/policies', {
      method: 'PUT',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ POLICY_PUBLIC_LINKS: false }),
    });
    expect(update.status).toBe(200);
    const reconciliation = (update.body as { reconciliation: { publicArtifactsUnpublished: number } }).reconciliation;
    expect(reconciliation.publicArtifactsUnpublished).toBe(1);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.public).toBe(false);

    const audits = await harness.repo.listAudit({ action: 'policy.public_link_reconciled' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.artifactId).toBe(artifact.id);
  });

  it('rejects admin endpoints for non-operators', async () => {
    harness = await createHarness();
    const user = await signIn(harness, 'not-op@example.com');
    const res = await jsonRequest(harness.app, '/api/v1/admin/policies', {
      headers: { cookie: `curio_session=${user.cookie}` },
    });
    expect(res.status).toBe(403);
  });

  it('offboards a user: revokes sessions/tokens, expires invites, and deletes owned artifacts', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'admin@example.com' } });
    const admin = await signIn(harness, 'admin@example.com');
    const victim = await signIn(harness, 'leaver@example.com');
    const artifact = await createArtifact(harness, victim.cookie);
    const token = await createAgentToken(harness, victim.userId, 'leaver@example.com', ['curio:read']);
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      folderId: null,
      principalKind: 'email',
      principal: 'leaver@example.com',
      role: 'viewer',
      status: 'pending',
      invitedBy: admin.userId,
      invitedAt: Date.now(),
      acceptedAt: null,
      expiresAt: null,
    });

    const res = await jsonRequest(harness.app, `/api/v1/admin/users/${victim.userId}/offboard`, {
      method: 'POST',
      headers: { cookie: `curio_session=${admin.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ reason: 'left the company' }),
    });
    expect(res.status).toBe(200);
    const body = res.body as { sessionsRevoked: number; tokensRevoked: number; artifactsDeleted: number };
    expect(body.sessionsRevoked).toBeGreaterThanOrEqual(1);
    expect(body.tokensRevoked).toBe(1);
    expect(body.artifactsDeleted).toBe(1);

    const me = await jsonRequest(harness.app, '/api/v1/me', { headers: { cookie: `curio_session=${victim.cookie}` } });
    expect(me.body).toMatchObject({ authenticated: false });
    const tokenUse = await jsonRequest(harness.app, '/api/v1/me', { headers: { authorization: `Bearer ${token}` } });
    expect(tokenUse.body).toMatchObject({ authenticated: false });
    expect(await harness.repo.findArtifactBySlug(artifact.slug)).toBeUndefined();
  });

  it('verifies the audit chain and exports JSONL through the operator API', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'audit@example.com' } });
    const admin = await signIn(harness, 'audit@example.com');
    await createArtifact(harness, admin.cookie);

    const verify = await jsonRequest(harness.app, '/api/v1/admin/audit/verify', {
      headers: { cookie: `curio_session=${admin.cookie}` },
    });
    expect(verify.status).toBe(200);
    const verification = verify.body as { ok: boolean; rows: number; chain_head: string };
    expect(verification.ok).toBe(true);
    expect(verification.rows).toBeGreaterThan(0);
    expect(verification.chain_head).toMatch(/^[0-9a-f]{64}$/);

    const exported = await harness.app.fetch(
      new Request('http://localhost:3000/api/v1/admin/audit/export', {
        headers: { cookie: `curio_session=${admin.cookie}` },
      }),
    );
    expect(exported.status).toBe(200);
    expect(exported.headers.get('content-type')).toContain('application/x-ndjson');
    expect(exported.headers.get('content-disposition')).toContain('attachment');
    const lines = (await exported.text()).trim().split('\n');
    expect(lines.length).toBeGreaterThan(0);
    expect(() => JSON.parse(lines[0]!)).not.toThrow();
  });
});

describe('artifact existence oracle (SEC-1, AC-8)', () => {
  /** The one denial every caller receives, whatever the real reason was. */
  const DENIED = { error: 'access_denied', message: 'You do not have access to this artifact.' };
  const MISSING_SLUG = 'never-existed-sec1';

  /** Raw GET so status and exact body bytes can be compared between two slugs. */
  async function get(
    h: Harness,
    path: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; text: string }> {
    const res = await h.app.fetch(new Request(`http://localhost:3000${path}`, { headers }));
    return { status: res.status, text: await res.text() };
  }

  /** Every MCP POST needs both content types accepted; the transport answers 406 otherwise. */
  async function post(h: Harness, token: string, body: Record<string, unknown>, sessionId?: string): Promise<Response> {
    return h.app.fetch(
      new Request('http://localhost:3000/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
  }

  async function openMcpSession(h: Harness, token: string): Promise<string> {
    const init = await post(h, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'sec1-regression', version: '1.0.0' },
      },
    });
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    await post(h, token, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId!);
    return sessionId!;
  }

  async function callTool(
    h: Harness,
    token: string,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ status: number; isError: boolean; data: unknown; text: string }> {
    const res = await post(
      h,
      token,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
      sessionId,
    );
    const text = await res.text();
    const result = (
      JSON.parse(text) as {
        result?: { isError?: boolean; structuredContent?: unknown; content?: { text: string }[] };
      }
    ).result;
    return { status: res.status, isError: result?.isError === true, data: result?.structuredContent, text };
  }

  it('REST artifact routes answer a forbidden artifact and a nonexistent slug identically', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'sec1-owner@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    const stranger = await signIn(harness, 'sec1-stranger@example.com');

    const routes: [string, (slug: string) => string][] = [
      ['artifact', (slug) => `/api/v1/artifacts/${slug}`],
      ['versions', (slug) => `/api/v1/artifacts/${slug}/versions`],
      ['download', (slug) => `/api/v1/artifacts/${slug}/download`],
      ['render-doc', (slug) => `/api/v1/artifacts/${slug}/render-doc`],
    ];
    const callers: [string, Record<string, string>][] = [
      ['signed-in stranger', { cookie: `curio_session=${stranger.cookie}` }],
      ['anonymous visitor', {}],
    ];
    for (const [route, path] of routes) {
      for (const [caller, headers] of callers) {
        const label = `${route} as ${caller}`;
        const forbidden = await get(harness, path(artifact.slug), headers);
        expect(forbidden.status, label).toBe(403);
        expect(JSON.parse(forbidden.text), label).toEqual(DENIED);
        // The nonexistent slug must be byte-for-byte indistinguishable from the real one.
        expect(await get(harness, path(MISSING_SLUG), headers), label).toEqual(forbidden);
      }
    }
  });

  it('MCP curio_get answers a forbidden artifact and a nonexistent slug identically', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'sec1-mcp-owner@example.com');
    const artifact = await createArtifact(harness, owner.cookie);
    const stranger = await signIn(harness, 'sec1-mcp-stranger@example.com');
    const token = await createAgentToken(harness, stranger.userId, 'sec1-mcp-stranger@example.com', ['curio:read']);
    const sessionId = await openMcpSession(harness, token);

    const forbidden = await callTool(harness, token, sessionId, 'curio_get', { artifact: artifact.slug });
    const missing = await callTool(harness, token, sessionId, 'curio_get', { artifact: MISSING_SLUG });
    for (const outcome of [forbidden, missing]) {
      expect(outcome.isError).toBe(true);
      expect(outcome.data).toEqual(DENIED);
    }
    expect(missing).toEqual(forbidden);
  });

  it('soft-deleted and expired artifacts stay indistinguishable from a nonexistent slug', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'sec1-state-owner@example.com');
    const stranger = await signIn(harness, 'sec1-state-stranger@example.com');
    const asStranger = { cookie: `curio_session=${stranger.cookie}` };
    const baseline = await get(harness, `/api/v1/artifacts/${MISSING_SLUG}`, asStranger);
    expect(baseline.status).toBe(403);
    expect(JSON.parse(baseline.text)).toEqual(DENIED);

    // Soft delete: the answer does not change before vs. after, so deletion is unobservable.
    const deleted = await createArtifact(harness, owner.cookie, { title: 'Deleted doc' });
    expect(await get(harness, `/api/v1/artifacts/${deleted.slug}`, asStranger)).toEqual(baseline);
    const removed = await jsonRequest(harness.app, `/api/v1/artifacts/${deleted.slug}`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
    });
    expect(removed.status).toBe(200);
    expect(await get(harness, `/api/v1/artifacts/${deleted.slug}`, asStranger)).toEqual(baseline);

    // Expiry: an elapsed TTL is denied the same way, even for a caller who could see it before.
    const expired = await createArtifact(harness, owner.cookie, { title: 'Expired doc' });
    await harness.repo.setArtifactExpiry(expired.id, Date.now() - 1_000, Date.now());
    const asOwner = { cookie: `curio_session=${owner.cookie}` };
    expect(await get(harness, `/api/v1/artifacts/${expired.slug}`, asStranger)).toEqual(baseline);
    expect(await get(harness, `/api/v1/artifacts/${expired.slug}`, asOwner)).toEqual(baseline);
  });
});

void (null as unknown as ActorType);

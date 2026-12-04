/**
 * Regression suite for the metrics-restore checklist item.
 *
 * - `GET /metrics` is served only to loopback socket peers or authenticated operators
 *   (session cookie or admin-scoped token). Everyone else gets the uniform 404.
 * - `POST /api/v1/admin/artifacts/:slug/restore` un-deletes a soft-deleted artifact that is
 *   still inside its purge grace window, is operator-only, and writes a hash-chained audit row.
 */

import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createCurioServer } from '../src/server.js';
import { verifyAuditChain } from '../src/services/audit.js';
import { agentRequest, createArtifact, mintToken, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
let server: Server | undefined;

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  if (harness) await harness.close();
  harness = undefined;
});

/** Caller-supplied headers that must never pass for a loopback connection. */
const SPOOFED_LOOPBACK_HEADERS = {
  'x-forwarded-for': '127.0.0.1',
  'x-real-ip': '127.0.0.1',
  host: '127.0.0.1:3000',
};

/** Bind the real HTTP adapter to loopback so the request has an actual socket peer. */
function listenOnLoopback(h: Harness): Promise<string> {
  server = createCurioServer(h.curio);
  return new Promise((resolve, reject) => {
    server!.once('error', reject);
    server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected a TCP address'));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

/** Stable exposition checks; per-request counters only appear once a prior request completed. */
async function expectPrometheus(res: Awaited<ReturnType<typeof jsonRequest>>): Promise<void> {
  expect(res.status, res.text).toBe(200);
  expect(res.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
  expect(res.text).toContain('# TYPE curio_up gauge');
  expect(res.text).toContain('curio_up 1');
  expect(res.text).toContain('# TYPE curio_uptime_seconds gauge');
}

describe('GET /metrics access control', () => {
  it('returns 404 to an anonymous caller on a public bind, ignoring spoofed forwarding headers', async () => {
    harness = await createHarness({ env: { HOST: '0.0.0.0' } });

    const plain = await jsonRequest(harness.app, '/metrics');
    expect(plain.status).toBe(404);
    expect(plain.body).toEqual({ error: 'not_found' });

    const spoofed = await jsonRequest(harness.app, '/metrics', { headers: SPOOFED_LOOPBACK_HEADERS });
    expect(spoofed.status).toBe(404);
    expect(spoofed.body).toEqual({ error: 'not_found' });
    expect(spoofed.text).not.toContain('curio_up');
  });

  it('serves a loopback bind without credentials, whatever headers arrive', async () => {
    harness = await createHarness({ env: { HOST: '127.0.0.1' } });
    await expectPrometheus(
      await jsonRequest(harness.app, '/metrics', { headers: { 'x-forwarded-for': '203.0.113.9' } }),
    );
  });

  it('trusts the real socket peer over the bind address', async () => {
    // No socket (in-process) falls back to the public bind address and is refused...
    harness = await createHarness({ env: { HOST: '0.0.0.0' } });
    const inProcess = await jsonRequest(harness.app, '/metrics');
    expect(inProcess.status).toBe(404);

    // ...while a request that genuinely arrives over loopback is served.
    const baseUrl = await listenOnLoopback(harness);
    const res = await fetch(`${baseUrl}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(await res.text()).toContain('curio_up 1');
  });

  it('serves authenticated operators on a public bind and refuses everyone else', async () => {
    harness = await createHarness({
      env: {
        HOST: '0.0.0.0',
        OPERATOR_EMAILS: 'ops@example.com',
        // Lets the test sign in over the public bind; /metrics never consults this flag.
        ALLOW_NON_LOOPBACK_LOCAL_AUTH: 'true',
      },
    });
    const ops = await signIn(harness, 'ops@example.com');
    const member = await signIn(harness, 'member@example.com');

    // Operator browser session (the sign-ins above already bumped the request counter).
    const viaSession = await jsonRequest(harness.app, '/metrics', {
      headers: { cookie: `curio_session=${ops.cookie}` },
    });
    await expectPrometheus(viaSession);
    expect(viaSession.text).toContain('# TYPE curio_http_requests_total counter');

    // Operator agent token carrying the admin scope.
    const adminToken = await mintToken(harness, ops.userId, ['curio:read', 'admin']);
    await expectPrometheus(await agentRequest(harness, adminToken, '/metrics'));

    // Operator agent token without the admin scope.
    const plainOpsToken = await mintToken(harness, ops.userId, ['curio:read', 'curio:write']);
    const missingScope = await agentRequest(harness, plainOpsToken, '/metrics');
    expect(missingScope.status).toBe(404);
    expect(missingScope.body).toEqual({ error: 'not_found' });

    // Non-operator session, and a non-operator account holding an admin-scoped token.
    const viaMember = await jsonRequest(harness.app, '/metrics', {
      headers: { cookie: `curio_session=${member.cookie}` },
    });
    expect(viaMember.status).toBe(404);
    const memberAdminToken = await mintToken(harness, member.userId, ['admin']);
    expect((await agentRequest(harness, memberAdminToken, '/metrics')).status).toBe(404);
  });
});

describe('POST /api/v1/admin/artifacts/:slug/restore', () => {
  /**
   * Owner creates an artifact and soft-deletes it. With `purgeAfter`, the soft delete is
   * written directly with that deadline (the API always schedules now + grace days).
   */
  async function setup(
    options: { purgeAfter?: number } = {},
  ): Promise<{ h: Harness; ops: Session; owner: Session; slug: string; id: string }> {
    const h = await createHarness({ env: { OPERATOR_EMAILS: 'ops@example.com' } });
    harness = h;
    const ops = await signIn(h, 'ops@example.com');
    const owner = await signIn(h, 'owner@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Restore me' });
    if (options.purgeAfter !== undefined) {
      expect(await h.repo.softDeleteArtifact(artifact.id, options.purgeAfter, options.purgeAfter)).toBe(true);
    } else {
      const removed = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`, { method: 'DELETE' });
      expect(removed.status, JSON.stringify(removed.body)).toBe(200);
      expect(removed.body).toMatchObject({ deleted: true, permanent: false });
    }
    expect(await h.repo.findArtifactBySlug(artifact.slug)).toBeUndefined();
    return { h, ops, owner, slug: artifact.slug, id: artifact.id };
  }

  it('restores a soft-deleted artifact for an operator and audits the action', async () => {
    const { h, ops, owner, slug, id } = await setup();

    const res = await webRequest(h, ops, `/api/v1/admin/artifacts/${slug}/restore`, { method: 'POST' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ slug, restored: true, owner_id: owner.userId });

    const restored = await h.repo.findArtifactBySlug(slug);
    expect(restored?.id).toBe(id);
    expect(restored?.deletedAt).toBeNull();
    expect(restored?.purgeAfter).toBeNull();
    // The owner can read it again.
    expect((await webRequest(h, owner, `/api/v1/artifacts/${slug}`)).status).toBe(200);

    const audits = await h.repo.listAudit({ artifactId: id });
    const entry = audits.find((row) => row.action === 'admin.artifact_restored');
    expect(entry).toMatchObject({ actorId: ops.userId, actorType: 'human' });
    expect(entry?.details).toMatchObject({ slug });
    expect((await verifyAuditChain(h.repo)).ok).toBe(true);
  });

  it('accepts an admin-scoped operator token and records the agent as the actor', async () => {
    const { h, ops, slug, id } = await setup();
    const token = await mintToken(h, ops.userId, ['curio:read', 'admin']);

    const res = await agentRequest(h, token, `/api/v1/admin/artifacts/${slug}/restore`, { method: 'POST' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const entry = (await h.repo.listAudit({ artifactId: id })).find((row) => row.action === 'admin.artifact_restored');
    expect(entry).toMatchObject({ actorId: ops.userId, actorType: 'agent' });
  });

  it('rejects a live artifact with 409 not_deleted', async () => {
    const { h, ops, slug } = await setup();
    const restored = await webRequest(h, ops, `/api/v1/admin/artifacts/${slug}/restore`, { method: 'POST' });
    expect(restored.status).toBe(200);

    const again = await webRequest(h, ops, `/api/v1/admin/artifacts/${slug}/restore`, { method: 'POST' });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: 'not_deleted' });
  });

  it('rejects an artifact whose grace window has elapsed with 409 grace_window_expired', async () => {
    const purgeAfter = Date.now() - 60_000;
    const { h, ops, slug } = await setup({ purgeAfter });

    const res = await webRequest(h, ops, `/api/v1/admin/artifacts/${slug}/restore`, { method: 'POST' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'grace_window_expired', purge_after: purgeAfter });
    expect((await h.repo.findArtifactBySlugAnyState(slug))?.purgeAfter).toBe(purgeAfter);
    expect((await h.repo.listAudit({ action: 'admin.artifact_restored' })).length).toBe(0);
  });

  it('returns 404 for a purged artifact or an unknown slug', async () => {
    const { h, ops, slug, id } = await setup();
    // The retention sweep purges directly; the API hides soft-deleted rows from owners.
    expect(await h.repo.purgeArtifact(id)).toBe(true);

    for (const target of [slug, 'does-not-exist']) {
      const res = await webRequest(h, ops, `/api/v1/admin/artifacts/${target}/restore`, { method: 'POST' });
      expect(res.status, target).toBe(404);
      expect(res.body).toEqual({ error: 'not_found', message: 'Artifact not found.' });
    }
  });

  it('is refused for non-operators, anonymous callers, and tokens without the admin scope', async () => {
    const { h, ops, owner, slug } = await setup();

    const asOwner = await webRequest(h, owner, `/api/v1/admin/artifacts/${slug}/restore`, { method: 'POST' });
    expect(asOwner.status).toBe(403);
    expect(asOwner.body).toMatchObject({ error: 'access_denied' });

    const anonymous = await jsonRequest(h.app, `/api/v1/admin/artifacts/${slug}/restore`, { method: 'POST' });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).toMatchObject({ error: 'authentication_required' });

    // A non-operator account holding an admin-scoped token is still refused (role ∩ scope).
    const memberAdminToken = await mintToken(h, owner.userId, ['admin']);
    const asMemberToken = await agentRequest(h, memberAdminToken, `/api/v1/admin/artifacts/${slug}/restore`, {
      method: 'POST',
    });
    expect(asMemberToken.status).toBe(403);
    expect(asMemberToken.body).toMatchObject({ error: 'access_denied' });

    // An operator's default agent token lacks the admin scope.
    const plainOpsToken = await mintToken(h, ops.userId, ['curio:read', 'curio:write']);
    const asPlainOpsToken = await agentRequest(h, plainOpsToken, `/api/v1/admin/artifacts/${slug}/restore`, {
      method: 'POST',
    });
    expect(asPlainOpsToken.status).toBe(403);
    expect(asPlainOpsToken.body).toMatchObject({ error: 'missing_scope', required_scope: 'admin' });

    // Nothing was restored or audited by any of the refused calls.
    expect(await h.repo.findArtifactBySlug(slug)).toBeUndefined();
    expect((await h.repo.listAudit({ action: 'admin.artifact_restored' })).length).toBe(0);
  });
});

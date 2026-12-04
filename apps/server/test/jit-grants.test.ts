/**
 * M23 — time-bounded (JIT) grants.
 *
 * Covers the three invariants from PHASE-4-COLLAB-PLAN §1.3 item 4 and Milestone M23:
 *   1. an expired grant fails `resolveAccess()` at read time (403, no existence leak),
 *   2. the sweeper marks the grant `expired`, closes open SSE/Yjs streams, and audits
 *      `share.grant_expired`,
 *   3. a JIT window is stored on both pending and active grants and survives activation.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { cookieFrom, createArtifact, signIn } from './support.js';
import { TestCollabClient, startTestServer, type TestServer } from './collab-client.js';

let collabServer: TestServer | undefined;
afterEach(async () => {
  if (collabServer) await collabServer.close();
  collabServer = undefined;
});

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function share(
  h: Harness,
  cursor: { cookie: string },
  slug: string,
  body: Record<string, unknown>,
): Promise<Awaited<ReturnType<typeof jsonRequest>>> {
  return jsonRequest(h.app, `/api/v1/artifacts/${slug}/share`, {
    method: 'POST',
    headers: { cookie: `curio_session=${cursor.cookie}`, origin: h.config.baseUrl },
    body: JSON.stringify(body),
  });
}

/** Read SSE frames until `needle` shows up (or fail loudly). */
function createSseReader(response: Response): { readUntil: (needle: string) => Promise<string>; cancel: () => Promise<void> } {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    readUntil: async (needle: string): Promise<string> => {
      const deadline = Date.now() + 5000;
      while (!buffer.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}; saw: ${buffer}`);
        const chunk = await reader.read();
        if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
        if (chunk.done) break;
      }
      return buffer;
    },
    cancel: async () => {
      await reader.cancel().catch(() => undefined);
    },
  };
}

describe('M23 time-bounded (JIT) grants', () => {
  it('stores a JIT window on a pending invite and preserves it when the grant activates', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-owner@example.com');
    const artifact = await createArtifact(harness, owner);

    const before = Date.now();
    const res = await share(harness, owner, artifact.slug, {
      emails: ['jit-viewer@example.com'],
      role: 'viewer',
      expires_in_hours: 24,
    });
    expect(res.status).toBe(200);
    const results = (res.body as { results: { status: string; expires_at?: number }[] }).results;
    expect(results[0]?.status).toBe('invited');
    expect(results[0]?.expires_at).toBeGreaterThanOrEqual(before + 24 * 3600 * 1000 - 1000);

    const grant = await harness.repo.findGrant(artifact.id, 'jit-viewer@example.com');
    expect(grant?.status).toBe('pending');
    expect(grant?.expiresAt).not.toBeNull();
    const window = (grant?.expiresAt ?? 0) - before;
    expect(window).toBeGreaterThan(23 * 3600 * 1000);
    expect(window).toBeLessThan(25 * 3600 * 1000);

    // Activation (the magic-link accept path) keeps the ORIGINAL deadline.
    await harness.repo.activateGrantsForEmails(['jit-viewer@example.com'], Date.now());
    const activated = await harness.repo.findGrant(artifact.id, 'jit-viewer@example.com');
    expect(activated?.status).toBe('active');
    expect(activated?.expiresAt).toBe(grant?.expiresAt);

    // The grantee can read while the window is open.
    const grantee = await signIn(harness, 'jit-viewer@example.com');
    const read = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${grantee.cookie}` },
    });
    expect(read.status).toBe(200);
  });

  it('applies a JIT window to an immediately-active group grant', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-group-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const group = await harness.repo.findGroupByName('engineering');
    if (!group) {
      await harness.repo.insertGroup({
        id: crypto.randomUUID(),
        name: 'engineering',
        externalId: null,
        source: 'local',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
    const res = await share(harness, owner, artifact.slug, {
      groups: ['engineering'],
      role: 'viewer',
      expires_in_hours: 7 * 24,
    });
    expect(res.status).toBe(200);
    const stored = await harness.repo.findGrant(artifact.id, (await harness.repo.findGroupByName('engineering'))!.id, 'group');
    expect(stored?.status).toBe('active');
    expect((stored?.expiresAt ?? 0) - Date.now()).toBeGreaterThan(6.5 * 24 * 3600 * 1000);
  });

  it('rejects expired or out-of-range JIT windows with an actionable 400', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-bad@example.com');
    const artifact = await createArtifact(harness, owner);

    const past = await share(harness, owner, artifact.slug, {
      emails: ['anyone@example.com'],
      role: 'viewer',
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(past.status).toBe(400);
    expect(String((past.body as { message: string }).message)).toContain('must be in the future');

    const tooLong = await share(harness, owner, artifact.slug, {
      emails: ['anyone@example.com'],
      role: 'viewer',
      expires_in_hours: 9000,
    });
    expect(tooLong.status).toBe(400);
    expect(String((tooLong.body as { message: string }).message)).toContain('8760');

    const both = await share(harness, owner, artifact.slug, {
      emails: ['anyone@example.com'],
      role: 'viewer',
      expires_in_hours: 24,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(both.status).toBe(400);
  });

  it('denies read access the moment the window closes, before any sweep runs', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-read-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const grantee = await signIn(harness, 'jit-read-viewer@example.com');
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      folderId: null,
      principalKind: 'email',
      principal: 'jit-read-viewer@example.com',
      role: 'viewer',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: Date.now() - 1,
    });

    const denied = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${grantee.cookie}` },
    });
    expect(denied.status).toBe(403);
    // AC-8: the uniform denial never leaks the title or the slug.
    expect(String((denied.body as { message: string }).message)).not.toContain('Regression doc');
    expect(JSON.stringify(denied.body)).not.toContain(artifact.slug);
  });

  it('sweeps expired grants, closes the live SSE stream, and audits share.grant_expired', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-sweep-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const grantee = await signIn(harness, 'jit-sweep-viewer@example.com');
    const deadline = Date.now() + 30_000;
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      folderId: null,
      principalKind: 'email',
      principal: 'jit-sweep-viewer@example.com',
      role: 'viewer',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: deadline,
    });

    const controller = new AbortController();
    const stream = await harness.app.fetch(
      new Request(`http://localhost:3000/api/artifacts/${artifact.slug}/events`, {
        headers: { cookie: `curio_session=${grantee.cookie}` },
        signal: controller.signal,
      }),
    );
    expect(stream.status).toBe(200);
    const sse = createSseReader(stream);
    await sse.readUntil('event: ready');
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(1);

    // Nothing to do while the window is still open.
    expect(await harness.curio.deps.sharing.expireActiveGrants(deadline - 1)).toBe(0);
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(1);

    // One tick past the deadline: the grant expires and the stream closes.
    expect(await harness.curio.deps.sharing.expireActiveGrants(deadline)).toBe(1);
    await sse.readUntil('event: access_revoked');
    expect(harness.curio.deps.broker.count(artifact.id)).toBe(0);

    const stored = await harness.repo.findGrant(artifact.id, 'jit-sweep-viewer@example.com');
    expect(stored?.status).toBe('expired');

    const denied = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${grantee.cookie}` },
    });
    expect(denied.status).toBe(403);

    const audit = await harness.repo.listAudit({ artifactId: artifact.id, action: 'share.grant_expired' });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actorType).toBe('system');
    expect(audit[0]?.details).toMatchObject({
      slug: artifact.slug,
      role: 'viewer',
      principal_kind: 'email',
      live_sessions_closed: 1,
    });
    // The audit row records metadata only (no artifact content).
    expect(JSON.stringify(audit[0]?.details)).not.toContain('Regression doc');

    // Idempotent: a second sweep finds nothing left to expire.
    expect(await harness.curio.deps.sharing.expireActiveGrants(deadline + 1)).toBe(0);
    controller.abort();
    await sse.cancel();
  });

  it('exposes the JIT deadline in the sharing view for the UI badge', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-view-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const res = await share(harness, owner, artifact.slug, {
      emails: ['jit-badge@example.com'],
      role: 'editor',
      expires_in_hours: 6,
    });
    expect(res.status).toBe(200);
    const view = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/sharing`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(view.status).toBe(200);
    const grants = (view.body as { grants: { principal: string; expires_at: number | null }[] }).grants;
    const grant = grants.find((entry) => entry.principal === 'jit-badge@example.com');
    expect(grant?.expires_at).toBeTypeOf('number');
    expect((grant?.expires_at ?? 0) - Date.now()).toBeGreaterThan(5.5 * 3600 * 1000);
  });

  it('serves the same JIT window through curio_share over MCP', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-mcp@example.com');
    const artifact = await createArtifact(harness, owner);
    const minted = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ name: 'jit-mcp', scopes: ['curio:read', 'curio:share'] }),
    });
    expect(minted.status).toBe(201);
    const token = (minted.body as { token: string }).token;

    const rpc = async (
      method: string,
      params: Record<string, unknown>,
      sessionId?: string,
    ): Promise<{ status: number; sessionId: string | null; text: string }> => {
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      };
      if (sessionId) headers['mcp-session-id'] = sessionId;
      const res = await harness!.app.fetch(
        new Request('http://localhost:3000/mcp', {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        }),
      );
      return { status: res.status, sessionId: res.headers.get('mcp-session-id'), text: await res.text() };
    };

    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'jit-test', version: '1.0.0' },
    });
    expect(init.status, init.text).toBe(200);
    const sessionId = init.sessionId as string;
    const call = await rpc(
      'tools/call',
      {
        name: 'curio_share',
        arguments: {
          artifact: artifact.slug,
          emails: ['jit-mcp-viewer@example.com'],
          role: 'viewer',
          expires_in_hours: 48,
        },
      },
      sessionId,
    );
    expect(call.status, call.text).toBe(200);
    const payload = JSON.parse(call.text) as {
      result?: { structuredContent?: { results?: { status: string; expires_at?: number }[] } };
    };
    // Agent shares are policy-gated (HL-2) by default, so the window is reported on the
    // pending outcome instead of an executed grant.
    const results = payload.result?.structuredContent?.results ?? [];
    expect(results[0]?.status).toBe('pending_confirmation');

    const pending = await harness.repo.listPendingActionsForUser(owner.userId, true);
    expect(pending[0]?.payload).toMatchObject({ expires_in_hours: 48 });
    void cookieFrom;
  });

  it('disconnects an open Yjs room within one sweep when the grant expires', async () => {
    harness = await createHarness();
    collabServer = await startTestServer(harness.curio);
    const owner = await signIn(harness, 'jit-collab-owner@example.com');
    // Markdown artifacts are collab rooms; the grantee joins as an editor.
    const artifact = await createArtifact(harness, owner);
    const grantee = await signIn(harness, 'jit-collab-viewer@example.com');
    const deadline = Date.now() + 30_000;
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      folderId: null,
      principalKind: 'email',
      principal: 'jit-collab-viewer@example.com',
      role: 'editor',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: deadline,
    });

    const client = new TestCollabClient({
      port: collabServer.port,
      slug: artifact.slug,
      cookie: grantee.cookie,
    });
    await client.ready;
    expect(client.closed).toBeNull();

    // One sweep past the deadline closes the room immediately (well inside 1 s).
    const sweptAt = Date.now();
    expect(await harness.curio.deps.sharing.expireActiveGrants(deadline)).toBe(1);
    const deadlineMs = Date.now() + 1000;
    while (client.closed === null && Date.now() < deadlineMs) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(client.closed).not.toBeNull();
    expect(client.closed?.code).toBe(4003);
    expect(client.closed?.reason).toContain('access_revoked');
    expect(Date.now() - sweptAt).toBeLessThan(1000);
    client.ws.close();
  });
});

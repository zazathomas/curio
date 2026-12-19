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
import type { Actor } from '../src/context.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { cookieFrom, createArtifact, signIn, webRequest } from './support.js';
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

async function humanActor(h: Harness, session: { userId: string; email: string }): Promise<Actor> {
  return {
    kind: 'human',
    userId: session.userId,
    email: session.email,
    user: (await h.repo.findUserById(session.userId)) ?? null,
    scopes: [],
    artifactScope: null,
    tokenId: null,
    tokenName: null,
    sessionId: null,
    clientSessionId: null,
    clientName: 'web',
    via: 'web',
    authSource: 'session',
    ip: null,
    userAgent: null,
  };
}

interface McpShareResult {
  status: number;
  isError: boolean;
  structured: { results?: { status: string; expires_at?: number | null }[] };
  text: string;
}

/** Mint a share-scoped token and invoke curio_share once over Streamable HTTP MCP. */
async function mcpShare(
  h: Harness,
  owner: { cookie: string; userId: string; email: string },
  args: Record<string, unknown>,
): Promise<McpShareResult> {
  const minted = await jsonRequest(h.app, '/api/v1/tokens', {
    method: 'POST',
    headers: { cookie: `curio_session=${owner.cookie}`, origin: h.config.baseUrl },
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
    const res = await h.app.fetch(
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
  const call = await rpc(
    'tools/call',
    { name: 'curio_share', arguments: args },
    init.sessionId as string,
  );
  const body = JSON.parse(call.text) as {
    result?: {
      isError?: boolean;
      structuredContent?: { results?: { status: string; expires_at?: number | null }[] };
      content?: { text: string }[];
    };
  };
  return {
    status: call.status,
    isError: body.result?.isError === true,
    structured: body.result?.structuredContent ?? {},
    text: body.result?.content?.[0]?.text ?? call.text,
  };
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

  it('accepts explicit null expiry for an unlimited grant and renders Never in invitation mail', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-unlimited-owner@example.com');
    const artifact = await createArtifact(harness, owner);

    const viaAt = await share(harness, owner, artifact.slug, {
      emails: ['jit-unlimited-at@example.com'],
      role: 'viewer',
      expires_at: null,
    });
    expect(viaAt.status).toBe(200);
    const viaAtResults = (viaAt.body as { results: { status: string; expires_at?: number | null }[] }).results;
    expect(viaAtResults[0]?.status).toBe('invited');
    expect(viaAtResults[0]?.expires_at).toBeNull();
    const grantAt = await harness.repo.findGrant(artifact.id, 'jit-unlimited-at@example.com');
    expect(grantAt?.status).toBe('pending');
    expect(grantAt?.expiresAt).toBeNull();

    const viaHours = await share(harness, owner, artifact.slug, {
      emails: ['jit-unlimited-hours@example.com'],
      role: 'editor',
      expires_in_hours: null,
    });
    expect(viaHours.status).toBe(200);
    const viaHoursResults = (viaHours.body as { results: { status: string; expires_at?: number | null }[] }).results;
    expect(viaHoursResults[0]?.status).toBe('invited');
    expect(viaHoursResults[0]?.expires_at).toBeNull();
    const grantHours = await harness.repo.findGrant(artifact.id, 'jit-unlimited-hours@example.com');
    expect(grantHours?.status).toBe('pending');
    expect(grantHours?.expiresAt).toBeNull();

    const messages = await harness.curio.deps.email.listLocalMessages();
    const invitation = messages.find(
      (message) => message.kind === 'invitation' && message.to === 'jit-unlimited-at@example.com',
    );
    expect(invitation?.text).toContain('Invitation expires: Never');
    expect(invitation?.html).toContain('<li>Expires: Never</li>');

    const emailService = harness.curio.deps.email;
    const sso = emailService.invitationSso({
      to: 'sso-unlimited@example.com',
      inviterEmail: owner.email,
      title: artifact.slug,
      type: 'text/markdown',
      role: 'viewer',
      expiresAt: null,
      artifactUrl: `${harness.config.baseUrl}/a/${artifact.slug}`,
      reportUrl: `${harness.config.baseUrl}/.well-known/security.txt`,
    });
    expect(sso.text).toContain('Invitation expires: Never');
    expect(sso.html).toContain('<li>Expires: Never</li>');
    const dated = emailService.invitation({
      to: 'dated@example.com',
      inviterEmail: owner.email,
      title: artifact.slug,
      type: 'text/markdown',
      role: 'viewer',
      expiresAt: Date.UTC(2030, 0, 15),
      artifactUrl: `${harness.config.baseUrl}/a/${artifact.slug}`,
      reportUrl: `${harness.config.baseUrl}/.well-known/security.txt`,
    });
    expect(dated.text).toContain('Invitation expires: 2030-01-15');
    expect(dated.html).toContain('<li>Expires: 2030-01-15</li>');
  });

  it('rejects both expiry fields together, including null combinations, across REST, service and MCP', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-both-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const future = new Date(Date.now() + 3_600_000).toISOString();

    for (const body of [
      { emails: ['both-a@example.com'], role: 'viewer', expires_in_hours: 24, expires_at: null },
      { emails: ['both-b@example.com'], role: 'viewer', expires_in_hours: null, expires_at: future },
      { emails: ['both-c@example.com'], role: 'viewer', expires_in_hours: null, expires_at: null },
    ]) {
      const res = await share(harness, owner, artifact.slug, body);
      expect(res.status).toBe(400);
    }

    const actor = await humanActor(harness, owner);
    await expect(
      harness.curio.deps.sharing.invite(actor, artifact.slug, {
        emails: ['both-service@example.com'],
        role: 'viewer',
        expires_in_hours: null,
        expires_at: null,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_expiry' });

    const viaMcp = await mcpShare(harness, owner, {
      artifact: artifact.slug,
      emails: ['both-mcp@example.com'],
      role: 'viewer',
      expires_in_hours: null,
      expires_at: null,
    });
    expect(viaMcp.isError).toBe(true);
    expect(viaMcp.text).toContain('not both');
  });

  it('preserves an active email grant deadline when omitted and clears it when explicitly unlimited', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-clear-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const first = await share(harness, owner, artifact.slug, {
      emails: ['jit-clear@example.com'],
      role: 'viewer',
      expires_in_hours: 6,
    });
    expect(first.status).toBe(200);
    await harness.repo.activateGrantsForEmails(['jit-clear@example.com'], Date.now());
    const timed = await harness.repo.findGrant(artifact.id, 'jit-clear@example.com');
    expect(timed?.status).toBe('active');
    expect(timed?.expiresAt).toBeTypeOf('number');
    const originalDeadline = timed!.expiresAt;

    const omitted = await share(harness, owner, artifact.slug, {
      emails: ['jit-clear@example.com'],
      role: 'editor',
    });
    expect(omitted.status).toBe(200);
    const preserved = await harness.repo.findGrant(artifact.id, 'jit-clear@example.com');
    expect(preserved?.expiresAt).toBe(originalDeadline);

    const cleared = await share(harness, owner, artifact.slug, {
      emails: ['jit-clear@example.com'],
      role: 'editor',
      expires_at: null,
    });
    expect(cleared.status).toBe(200);
    const unlimited = await harness.repo.findGrant(artifact.id, 'jit-clear@example.com');
    expect(unlimited?.expiresAt).toBeNull();
  });

  it('clears a timed group deadline when re-shared with explicit null', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-group-clear@example.com');
    const artifact = await createArtifact(harness, owner);
    if (!(await harness.repo.findGroupByName('engineering'))) {
      await harness.repo.insertGroup({
        id: crypto.randomUUID(),
        name: 'engineering',
        externalId: null,
        source: 'local',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
    const group = (await harness.repo.findGroupByName('engineering'))!;
    const timed = await share(harness, owner, artifact.slug, {
      groups: ['engineering'],
      role: 'viewer',
      expires_in_hours: 24,
    });
    expect(timed.status).toBe(200);
    expect((await harness.repo.findGrant(artifact.id, group.id, 'group'))?.expiresAt).toBeTypeOf('number');

    const cleared = await share(harness, owner, artifact.slug, {
      groups: ['engineering'],
      role: 'viewer',
      expires_at: null,
    });
    expect(cleared.status).toBe(200);
    const unlimited = await harness.repo.findGrant(artifact.id, group.id, 'group');
    expect(unlimited?.status).toBe('active');
    expect(unlimited?.expiresAt).toBeNull();
  });

  it('leaves unlimited pending and active grants untouched by both sweepers', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'jit-sweep-unlimited@example.com');
    const artifact = await createArtifact(harness, owner);
    if (!(await harness.repo.findGroupByName('engineering'))) {
      await harness.repo.insertGroup({
        id: crypto.randomUUID(),
        name: 'engineering',
        externalId: null,
        source: 'local',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
    const group = (await harness.repo.findGroupByName('engineering'))!;
    const pendingRes = await share(harness, owner, artifact.slug, {
      emails: ['jit-sweep-unlimited-viewer@example.com'],
      role: 'viewer',
      expires_in_hours: null,
    });
    expect(pendingRes.status).toBe(200);
    const activeRes = await share(harness, owner, artifact.slug, {
      groups: ['engineering'],
      role: 'viewer',
      expires_at: null,
    });
    expect(activeRes.status).toBe(200);

    expect(await harness.curio.deps.sharing.expireInvites()).toBe(0);
    expect(await harness.curio.deps.sharing.expireActiveGrants(Date.now() + 365 * 24 * 3600 * 1000)).toBe(0);
    expect((await harness.repo.findGrant(artifact.id, 'jit-sweep-unlimited-viewer@example.com'))?.status).toBe('pending');
    expect((await harness.repo.findGrant(artifact.id, group.id, 'group'))?.status).toBe('active');
    expect((await harness.repo.findGrant(artifact.id, 'jit-sweep-unlimited-viewer@example.com'))?.expiresAt).toBeNull();
    expect((await harness.repo.findGrant(artifact.id, group.id, 'group'))?.expiresAt).toBeNull();
  });

  it('queues an unlimited MCP share with never_expires and approves it into expires_at null', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'jit-mcp-unlimited@example.com');
    const artifact = await createArtifact(harness, owner);
    const queued = await mcpShare(harness, owner, {
      artifact: artifact.slug,
      emails: ['jit-mcp-unlimited-viewer@example.com'],
      role: 'viewer',
      expires_at: null,
    });
    expect(queued.status, queued.text).toBe(200);
    expect(queued.isError).toBe(false);
    expect(queued.structured.results?.[0]?.status).toBe('pending_confirmation');
    const pending = (await harness.repo.listPendingActionsForUser(owner.userId, true))[0];
    expect(pending?.payload).toMatchObject({ expires_in_hours: null, expires_at: null, never_expires: true });
    expect(await harness.repo.findGrant(artifact.id, 'jit-mcp-unlimited-viewer@example.com')).toBeUndefined();

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${pending!.id}/approve`, {
      method: 'POST',
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const grant = await harness.repo.findGrant(artifact.id, 'jit-mcp-unlimited-viewer@example.com');
    expect(grant?.status).toBe('pending');
    expect(grant?.expiresAt).toBeNull();
  });

  it('preserves a timed deadline when approving a queued MCP share', async () => {
    harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all' } });
    const owner = await signIn(harness, 'jit-mcp-timed@example.com');
    const artifact = await createArtifact(harness, owner);
    const before = Date.now();
    const queued = await mcpShare(harness, owner, {
      artifact: artifact.slug,
      emails: ['jit-mcp-timed-viewer@example.com'],
      role: 'viewer',
      expires_in_hours: 48,
    });
    expect(queued.status, queued.text).toBe(200);
    const pending = (await harness.repo.listPendingActionsForUser(owner.userId, true))[0];
    expect(pending?.payload).toMatchObject({ expires_in_hours: 48, expires_at: null });
    expect(pending?.payload).not.toHaveProperty('never_expires');

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${pending!.id}/approve`, {
      method: 'POST',
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const grant = await harness.repo.findGrant(artifact.id, 'jit-mcp-timed-viewer@example.com');
    expect(grant?.status).toBe('pending');
    expect(grant?.expiresAt).not.toBeNull();
    expect((grant?.expiresAt ?? 0) - before).toBeGreaterThanOrEqual(48 * 3600 * 1000 - 2000);
    expect((grant?.expiresAt ?? 0) - before).toBeLessThanOrEqual(48 * 3600 * 1000 + 5000);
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

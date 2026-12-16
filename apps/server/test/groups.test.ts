/**
 * Phase 3 Milestone 19 — local & SCIM 2.0 groups (AC-7, AC-6).
 *
 * Effective role is max(direct grant, folder grant, group grant); removing a member
 * revokes HTTP/MCP access on the next request and closes SSE streams inside the 1 s
 * revocation window. SCIM 2.0 creates users and groups and deactivates users.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { hashToken } from '../src/services/crypto.js';
import { startTestServer, TestCollabClient, type TestServer } from './collab-client.js';
import { signIn } from './support.js';
import { parseScimFilter } from '../src/routes/scim.js';
import type { ScimToken, User } from '../src/db/types.js';

let harness: Harness | undefined;
let server: TestServer | undefined;
const clients: TestCollabClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  if (server) await server.close();
  server = undefined;
  if (harness) await harness.close();
  harness = undefined;
});

const SCIM_TOKEN = 'scim_test_token_for_groups_suite_0123456789';

async function mintScimToken(h: Harness, createdBy: string | null = null): Promise<string> {
  const record: ScimToken = {
    id: crypto.randomUUID(),
    name: 'idp',
    prefix: SCIM_TOKEN.slice(0, 12),
    tokenHash: hashToken(SCIM_TOKEN),
    createdBy,
    createdAt: Date.now(),
    lastUsedAt: null,
    revokedAt: null,
  };
  await h.repo.insertScimToken(record);
  return SCIM_TOKEN;
}

function scimRequest(
  h: Harness,
  path: string,
  init: { method?: string; body?: unknown; token?: string } = {},
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  return jsonRequest(h.app, path, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${init.token ?? SCIM_TOKEN}` },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  }) as Promise<{ status: number; body: Record<string, unknown>; text: string }>;
}

async function createArtifactFor(h: Harness, cookie: string, title = 'Grouped doc'): Promise<{
  slug: string;
  artifactId: string;
}> {
  const created = await jsonRequest(h.app, '/api/v1/artifacts', {
    method: 'POST',
    headers: { cookie: `curio_session=${cookie}` },
    body: JSON.stringify({ type: 'text/markdown', title, content: '# hello' }),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const slug = (created.body as { slug: string }).slug;
  const artifact = await h.repo.findArtifactBySlug(slug);
  return { slug, artifactId: artifact!.id };
}

async function directGrant(h: Harness, artifactId: string, email: string, role: string): Promise<void> {
  await h.repo.upsertGrant({
    id: crypto.randomUUID(),
    artifactId,
    folderId: null,
    principalKind: 'email',
    principal: email,
    role,
    status: 'active',
    invitedBy: null,
    invitedAt: Date.now(),
    acceptedAt: Date.now(),
    expiresAt: null,
  });
}

/**
 * Incremental SSE reader: one reader per response, repeated `readUntil` calls reuse it so
 * `ready` and a later `access_revoked` can both be observed on the same stream.
 */
function sseReader(stream: Response): {
  readUntil: (needle: string, timeoutMs?: number) => Promise<{ elapsed: number }>;
  close: () => Promise<void>;
} {
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async readUntil(needle: string, timeoutMs = 2000) {
      const started = Date.now();
      while (!buffer.includes(needle)) {
        if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${needle}: ${buffer}`);
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), 50),
          ),
        ]);
        if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
      }
      return { elapsed: Date.now() - started };
    },
    close: async () => {
      await reader.cancel().catch(() => undefined);
    },
  };
}

describe('group grants (AC-7)', () => {
  it('grants every member access and keeps the strongest of direct, folder and group grants', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await signIn(harness, 'ops@example.com');
    const owner = await signIn(harness, 'group-owner@example.com');
    const { slug, artifactId } = await createArtifactFor(harness, owner.cookie);

    const groupResponse = await jsonRequest(harness.app, '/api/v1/admin/groups', {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ name: 'engineering' }),
    });
    expect(groupResponse.status).toBe(201);
    const group = (groupResponse.body as { group: { id: string } }).group;

    const alice = await signIn(harness, 'alice@example.com');
    const bob = await signIn(harness, 'bob@example.com');
    for (const member of [alice, bob]) {
      const added = await jsonRequest(harness.app, `/api/v1/admin/groups/${group.id}/members`, {
        method: 'POST',
        headers: { cookie: `curio_session=${ops.cookie}` },
        body: JSON.stringify({ email: member.email }),
      });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
    }

    const shared = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/share`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: [], groups: ['engineering'], role: 'viewer' }),
    });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    const results = (shared.body as { results: { email: string; status: string; principal_kind?: string }[] }).results;
    expect(results.find((result) => result.principal_kind === 'group')).toMatchObject({
      email: 'engineering',
      status: 'invited',
    });

    for (const member of [alice, bob]) {
      const read = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
        headers: { cookie: `curio_session=${member.cookie}` },
      });
      expect(read.status).toBe(200);
      expect((read.body as { role: string }).role).toBe('viewer');
    }

    // A direct editor grant outranks the group's viewer grant (max(...)).
    await directGrant(harness, artifactId, 'alice@example.com', 'editor');
    const aliceView = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${alice.cookie}` },
    });
    expect((aliceView.body as { role: string }).role).toBe('editor');
    const bobView = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${bob.cookie}` },
    });
    expect((bobView.body as { role: string }).role).toBe('viewer');

    // Shared-scope listing includes the group-granted artifact for members.
    const listed = await jsonRequest(harness.app, '/api/v1/artifacts?scope=shared', {
      headers: { cookie: `curio_session=${bob.cookie}` },
    });
    expect((listed.body as { artifacts: { slug: string }[] }).artifacts.map((item) => item.slug)).toContain(slug);
  });

  it('revokes inherited access on member removal and closes the SSE stream within a second', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await signIn(harness, 'ops2@example.com');
    const promoter = await harness.repo.findUserByEmail('ops2@example.com');
    await harness.repo.setUserOperator(promoter!.id, true);
    const owner = await signIn(harness, 'directed-owner@example.com');
    const { slug } = await createArtifactFor(harness, owner.cookie);

    const group = (
      (await jsonRequest(harness.app, '/api/v1/admin/groups', {
        method: 'POST',
        headers: { cookie: `curio_session=${ops.cookie}` },
        body: JSON.stringify({ name: 'viewers' }),
      })).body as { group: { id: string } }
    ).group;
    const carol = await signIn(harness, 'carol@example.com');
    await jsonRequest(harness.app, `/api/v1/admin/groups/${group.id}/members`, {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ email: 'carol@example.com' }),
    });
    await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/share`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: [], groups: ['viewers'], role: 'viewer' }),
    });

    const before = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${carol.cookie}` },
    });
    expect(before.status).toBe(200);

    const controller = new AbortController();
    const stream = await harness.app.fetch(
      new Request(`http://localhost:3000/api/artifacts/${slug}/events`, {
        headers: { cookie: `curio_session=${carol.cookie}` },
        signal: controller.signal,
      }),
    );
    expect(stream.status).toBe(200);
    const sse = sseReader(stream);
    await sse.readUntil('event: ready');

    const removal = await jsonRequest(harness.app, `/api/v1/admin/groups/${group.id}/members`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ email: 'carol@example.com' }),
    });
    expect(removal.status, JSON.stringify(removal.body)).toBe(200);
    expect((removal.body as { revoked_streams: number }).revoked_streams).toBeGreaterThanOrEqual(1);

    const revoked = await sse.readUntil('event: access_revoked', 1500);
    expect(revoked.elapsed).toBeLessThan(1000);
    controller.abort();
    await sse.close();

    const after = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${carol.cookie}` },
    });
    expect(after.status).toBe(403);
  });

  it('closes an open Yjs WebSocket within a second when the member is removed from the group', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ws-ops@example.com' } });
    const ops = await signIn(harness, 'ws-ops@example.com');
    const owner = await signIn(harness, 'ws-owner@example.com');
    const { slug } = await createArtifactFor(harness, owner.cookie, 'Live grouped doc');
    const group = (
      (await jsonRequest(harness.app, '/api/v1/admin/groups', {
        method: 'POST',
        headers: { cookie: `curio_session=${ops.cookie}` },
        body: JSON.stringify({ name: 'ws-group' }),
      })).body as { group: { id: string } }
    ).group;
    const member = await signIn(harness, 'ws-member@example.com');
    await jsonRequest(harness.app, `/api/v1/admin/groups/${group.id}/members`, {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ email: 'ws-member@example.com' }),
    });
    await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/share`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: [], groups: ['ws-group'], role: 'editor' }),
    });

    server = await startTestServer(harness.curio);
    const client = new TestCollabClient({
      port: server.port,
      slug,
      cookie: member.cookie,
      origin: harness.config.baseUrl,
    });
    clients.push(client);
    await client.ready;

    const removal = await jsonRequest(harness.app, `/api/v1/admin/groups/${group.id}/members`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ email: 'ws-member@example.com' }),
    });
    expect(removal.status).toBe(200);
    await client.waitFor(() => client.closed !== null, 1000, 'group removal close');
    expect(client.closed?.code).toBe(4003);
  });

  it('does not interrupt a member who still has a direct grant', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops3@example.com' } });
    const ops = await signIn(harness, 'ops3@example.com');
    const owner = await signIn(harness, 'keep-owner@example.com');
    const { slug, artifactId } = await createArtifactFor(harness, owner.cookie);
    const group = (
      (await jsonRequest(harness.app, '/api/v1/admin/groups', {
        method: 'POST',
        headers: { cookie: `curio_session=${ops.cookie}` },
        body: JSON.stringify({ name: 'mixed' }),
      })).body as { group: { id: string } }
    ).group;
    await jsonRequest(harness.app, `/api/v1/admin/groups/${group.id}/members`, {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ email: 'dave@example.com' }),
    });
    await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/share`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: [], groups: ['mixed'], role: 'viewer' }),
    });
    await directGrant(harness, artifactId, 'dave@example.com', 'editor');
    const dave = await signIn(harness, 'dave@example.com');

    const removal = await jsonRequest(harness.app, `/api/v1/admin/groups/${group.id}/members`, {
      method: 'DELETE',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ email: 'dave@example.com' }),
    });
    expect(removal.status).toBe(200);
    expect((removal.body as { revoked_streams: number }).revoked_streams).toBe(0);
    const still = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${dave.cookie}` },
    });
    expect(still.status).toBe(200);
    expect((still.body as { role: string }).role).toBe('editor');
  });

  it('applies folder grants to group members through the folder API', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops5@example.com' } });
    const ops = await signIn(harness, 'ops5@example.com');
    const owner = await signIn(harness, 'folder-owner@example.com');
    const { slug, artifactId } = await createArtifactFor(harness, owner.cookie, 'Filed doc');
    const group = (
      (await jsonRequest(harness.app, '/api/v1/admin/groups', {
        method: 'POST',
        headers: { cookie: `curio_session=${ops.cookie}` },
        body: JSON.stringify({ name: 'filers' }),
      })).body as { group: { id: string } }
    ).group;
    // The user must exist before the admin UI can add them by email.
    const erin = await signIn(harness, 'erin@example.com');
    const added = await jsonRequest(harness.app, `/api/v1/admin/groups/${group.id}/members`, {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ email: 'erin@example.com' }),
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const folder = await jsonRequest(harness.app, '/api/v1/folders', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ name: 'Team folder' }),
    });
    const folderId = (folder.body as { folder: { id: string } }).folder.id;
    await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/folder`, {
      method: 'PATCH',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ folder_id: folderId }),
    });
    const granted = await jsonRequest(harness.app, `/api/v1/folders/${folderId}/grants`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: [], groups: ['filers'], role: 'contributor' }),
    });
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    expect((granted.body as { results: { principal_kind?: string }[] }).results[0]).toMatchObject({
      principal_kind: 'group',
      status: 'granted',
    });

    const view = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${erin.cookie}` },
    });
    expect(view.status).toBe(200);
    expect((view.body as { role: string }).role).toBe('contributor');
    const listed = await jsonRequest(harness.app, '/api/v1/artifacts?scope=shared', {
      headers: { cookie: `curio_session=${erin.cookie}` },
    });
    expect((listed.body as { artifacts: { slug: string }[] }).artifacts.map((item) => item.slug)).toContain(slug);
    expect(await harness.repo.listArtifactIdsInFolder(folderId)).toContain(artifactId);

    const revoked = await jsonRequest(harness.app, `/api/v1/folders/${folderId}/revoke`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: [], groups: ['filers'] }),
    });
    expect(revoked.status).toBe(200);
    const after = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${erin.cookie}` },
    });
    expect(after.status).toBe(403);
  });

  it('honours plugin-asserted group names for grant resolution', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops4@example.com' } });
    const ops = await signIn(harness, 'ops4@example.com');
    const owner = await signIn(harness, 'plugin-owner@example.com');
    const { slug } = await createArtifactFor(harness, owner.cookie);
    await jsonRequest(harness.app, '/api/v1/admin/groups', {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ name: 'sre', source: 'plugin' }),
    });
    await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/share`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: [], groups: ['sre'], role: 'contributor' }),
    });
    const user = await harness.curio.deps.auth.provisionUser('asserted@example.com');
    const access = await harness.curio.deps.sharing.view(
      {
        kind: 'human',
        userId: user.id,
        email: user.email,
        user,
        scopes: [],
        artifactScope: null,
        tokenId: null,
        tokenName: null,
        sessionId: null,
        clientSessionId: null,
        clientName: 'gateway',
        via: 'web',
        authSource: 'plugin',
        groups: ['sre'],
        ip: null,
        userAgent: null,
      },
      slug,
    );
    expect(access.grants.some((grant) => grant.principal_kind === 'group')).toBe(true);
    const view = await harness.curio.deps.artifacts.get(
      {
        kind: 'human',
        userId: user.id,
        email: user.email,
        user,
        scopes: [],
        artifactScope: null,
        tokenId: null,
        tokenName: null,
        sessionId: null,
        clientSessionId: null,
        clientName: 'gateway',
        via: 'web',
        authSource: 'plugin',
        groups: ['sre'],
        ip: null,
        userAgent: null,
      },
      slug,
    );
    expect(view.role).toBe('contributor');
  });
});

describe('MCP group sharing (AC-7)', () => {
  it('shares and revokes group principals through curio_share / curio_revoke', async () => {
    // HL-2 is exercised elsewhere; this test is about group principals over MCP.
    harness = await createHarness({
      env: { OPERATOR_EMAILS: 'mcp-ops@example.com', POLICY_AGENT_SHARE_CONFIRMATION: 'off' },
    });
    const ops = await signIn(harness, 'mcp-ops@example.com');
    const owner = await signIn(harness, 'mcp-owner@example.com');
    const { slug } = await createArtifactFor(harness, owner.cookie, 'MCP grouped');
    const group = (
      (await jsonRequest(harness.app, '/api/v1/admin/groups', {
        method: 'POST',
        headers: { cookie: `curio_session=${ops.cookie}` },
        body: JSON.stringify({ name: 'mcp-group' }),
      })).body as { group: { id: string } }
    ).group;
    const member = await signIn(harness, 'mcp-member@example.com');
    const added = await jsonRequest(harness.app, `/api/v1/admin/groups/${group.id}/members`, {
      method: 'POST',
      headers: { cookie: `curio_session=${ops.cookie}` },
      body: JSON.stringify({ email: 'mcp-member@example.com' }),
    });
    expect(added.status).toBe(201);

    const minted = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ name: 'mcp-share', scopes: ['curio:read', 'curio:share'] }),
    });
    const token = (minted.body as { token: string }).token;
    let messageId = 0;
    const rpc = async (method: string, params: Record<string, unknown>, sessionId?: string) => {
      messageId += 1;
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      if (sessionId) headers['mcp-session-id'] = sessionId;
      const response = await harness!.app.fetch(
        new Request('http://localhost:3000/mcp', {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: messageId, method, params }),
        }),
      );
      const text = await response.text();
      return { sessionId: response.headers.get('mcp-session-id'), body: JSON.parse(text) as Record<string, unknown> };
    };
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'pi', version: '1.0.0' },
    });
    const sessionId = init.sessionId as string;
    const shared = await rpc(
      'tools/call',
      { name: 'curio_share', arguments: { artifact: slug, emails: [], groups: ['mcp-group'], role: 'viewer' } },
      sessionId,
    );
    const result = (shared.body.result ?? {}) as {
      structuredContent?: { results?: { principal_kind?: string }[] };
    };
    expect(JSON.stringify(shared.body), JSON.stringify(shared.body)).not.toContain('"error"');
    expect(result.structuredContent?.results?.[0]).toMatchObject({ principal_kind: 'group' });

    const memberView = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${member.cookie}` },
    });
    expect(memberView.status).toBe(200);

    const revoked = await rpc(
      'tools/call',
      { name: 'curio_revoke', arguments: { artifact: slug, emails: [], groups: ['mcp-group'] } },
      sessionId,
    );
    const revokedResult = revoked.body.result as { structuredContent?: { results?: { status?: string }[] } };
    expect(revokedResult.structuredContent?.results?.[0]?.status).toBe('revoked');
    const after = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${member.cookie}` },
    });
    expect(after.status).toBe(403);
  });
});

describe('SCIM 2.0 provisioning (AC-7)', () => {
  it('requires a bearer token and exposes ServiceProviderConfig', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'scim-ops@example.com' } });
    await mintScimToken(harness);

    const unauthenticated = await jsonRequest(harness.app, '/scim/v2/Users');
    expect(unauthenticated.status).toBe(401);
    expect((unauthenticated.body as { schemas: string[] }).schemas).toContain(
      'urn:ietf:params:scim:api:messages:2.0:Error',
    );

    const config = await scimRequest(harness, '/scim/v2/ServiceProviderConfig');
    expect(config.status).toBe(200);
    expect((config.body as { patch: { supported: boolean } }).patch.supported).toBe(true);
  });

  it('creates users and groups, grants access, and revokes it on member removal and deactivation', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'scim-ops2@example.com' } });
    await signIn(harness, 'scim-ops2@example.com');
    const opsUser = await harness.repo.findUserByEmail('scim-ops2@example.com');
    await mintScimToken(harness, opsUser!.id);
    const owner = await signIn(harness, 'scim-artifact-owner@example.com');
    const { slug } = await createArtifactFor(harness, owner.cookie);

    const createdUser = await scimRequest(harness, '/scim/v2/Users', {
      method: 'POST',
      body: { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'Ivy@Example.com', name: { formatted: 'Ivy' } },
    });
    expect(createdUser.status, JSON.stringify(createdUser.body)).toBe(201);
    const ivyId = (createdUser.body as { id: string }).id;
    expect((createdUser.body as { userName: string }).userName).toBe('ivy@example.com');

    const createdGroup = await scimRequest(harness, '/scim/v2/Groups', {
      method: 'POST',
      body: {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
        displayName: 'Researchers',
        externalId: 'idp-group-1',
        members: [{ value: ivyId }],
      },
    });
    expect(createdGroup.status, JSON.stringify(createdGroup.body)).toBe(201);
    const groupId = (createdGroup.body as { id: string }).id;

    const shared = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/share`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ emails: [], groups: ['Researchers'], role: 'viewer' }),
    });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);

    const ivySession = await harness.curio.deps.auth.createSession(
      (await harness.repo.findUserById(ivyId))!,
      {},
      null,
      'local',
    );
    const beforeRemoval = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${ivySession.token}` },
    });
    expect(beforeRemoval.status).toBe(200);

    // SCIM PATCH removing the member revokes inherited access immediately.
    const patched = await scimRequest(harness, `/scim/v2/Groups/${groupId}`, {
      method: 'PATCH',
      body: {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'remove', path: 'members', value: [{ value: ivyId }] }],
      },
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const afterRemoval = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${ivySession.token}` },
    });
    expect(afterRemoval.status).toBe(403);

    // Deactivating the user revokes sessions and tokens (offboarding revocation path).
    const deactivated = await scimRequest(harness, `/scim/v2/Users/${ivyId}`, {
      method: 'PATCH',
      body: {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'replace', path: 'active', value: false }],
      },
    });
    expect(deactivated.status).toBe(200);
    const afterDeactivation = await jsonRequest(harness.app, `/api/v1/me`, {
      headers: { cookie: `curio_session=${ivySession.token}` },
    });
    expect((afterDeactivation.body as { authenticated: boolean }).authenticated).toBe(false);

    const actions = await harness.repo.listAudit({ limit: 100 });
    const names = actions.map((entry) => entry.action);
    expect(names).toContain('scim.user_created');
    expect(names).toContain('group.member_removed');
    expect(names).toContain('admin.user_deactivated');
  });

  it('lists, filters, renames and deletes groups with SCIM semantics', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'scim-ops3@example.com' } });
    await mintScimToken(harness);
    const created = await scimRequest(harness, '/scim/v2/Groups', {
      method: 'POST',
      body: { displayName: 'Platform', externalId: 'ext-platform' },
    });
    expect(created.status).toBe(201);
    const id = (created.body as { id: string }).id;

    const filtered = await scimRequest(
      harness,
      `/scim/v2/Groups?filter=${encodeURIComponent('displayName eq "Platform"')}`,
    );
    expect(filtered.status).toBe(200);
    expect((filtered.body as { totalResults: number }).totalResults).toBe(1);

    const renamed = await scimRequest(harness, `/scim/v2/Groups/${id}`, {
      method: 'PATCH',
      body: { Operations: [{ op: 'replace', path: 'displayName', value: 'Platform Eng' }] },
    });
    expect(renamed.status).toBe(200);
    expect((renamed.body as { displayName: string }).displayName).toBe('Platform Eng');

    const detail = await scimRequest(harness, `/scim/v2/Groups/${id}`);
    expect((detail.body as { externalId: string }).externalId).toBe('ext-platform');

    const deleted = await scimRequest(harness, `/scim/v2/Groups/${id}`, { method: 'DELETE' });
    expect(deleted.status).toBe(204);
    const missing = await scimRequest(harness, `/scim/v2/Groups/${id}`);
    expect(missing.status).toBe(404);
  });

  it('supports SCIM user replace/delete and rejects duplicate userNames', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'scim-ops4@example.com' } });
    await mintScimToken(harness);
    const first = await scimRequest(harness, '/scim/v2/Users', {
      method: 'POST',
      body: { userName: 'dup@example.com' },
    });
    expect(first.status).toBe(201);
    const duplicate = await scimRequest(harness, '/scim/v2/Users', {
      method: 'POST',
      body: { userName: 'dup@example.com' },
    });
    expect(duplicate.status).toBe(409);

    const id = (first.body as { id: string }).id;
    const replaced = await scimRequest(harness, `/scim/v2/Users/${id}`, {
      method: 'PUT',
      body: { userName: 'dup@example.com', displayName: 'Dup User', active: true },
    });
    expect(replaced.status).toBe(200);
    expect((await harness.repo.findUserById(id))?.displayName).toBe('Dup User');

    const deleted = await scimRequest(harness, `/scim/v2/Users/${id}`, { method: 'DELETE' });
    expect(deleted.status).toBe(204);
  });
});

/** Filters that must never be read as "no filter": injection-shaped, empty, wrong operator, junk. */
const MALFORMED_FILTERS = [
  'userName eq "x" or 1=1',
  'userName eq "x" or userName eq "y"',
  'userName eq "x" and active eq true',
  'not userName eq "x"',
  'or 1=1',
  'and',
  'co',
  'userName co "x"',
  'userName sw "x"',
  'userName pr',
  'userName eq x',
  'userName eq "x',
  'userName eq "" extra',
  '',
  '   ',
];

/** Pagination values that are not integers must be rejected, never defaulted. */
const INVALID_PAGE_PARAMS = [
  'count=abc',
  'count=1.5',
  'count=1e2',
  'count=',
  'count=%2B5',
  'count=99999999999999999999',
  'startIndex=abc',
  'startIndex=2.5',
  'startIndex=',
  'startIndex=99999999999999999999',
];

const filterQuery = (filter: string) => `filter=${encodeURIComponent(filter)}`;
const resourceIds = (response: { body: Record<string, unknown> }): string[] =>
  (response.body.Resources as { id: string }[]).map((resource) => resource.id);

/** Direct inserts (no audit rows) so >200 users can be seeded quickly for paging tests. */
async function seedUsers(h: Harness, count: number): Promise<void> {
  const now = Date.now();
  for (let index = 0; index < count; index += 1) {
    const user: User = {
      id: crypto.randomUUID(),
      email: `paged-${String(index).padStart(4, '0')}@example.com`,
      displayName: null,
      // Identical timestamps on purpose: pages must stay stable on the tie-breaker too.
      createdAt: now,
      lastSeenAt: null,
      isOperator: false,
      commentNotifications: false,
      deactivatedAt: null,
    };
    await h.repo.insertUser(user);
  }
}

describe('SCIM list filtering and pagination (RFC 7644 §3.4.2)', () => {
  it('parses only attributeName eq "value" and unescapes quotes and backslashes', () => {
    const allowed = ['username', 'externalid'];
    expect(parseScimFilter(null, allowed)).toEqual({ ok: true, filter: null });
    expect(parseScimFilter(undefined, allowed)).toEqual({ ok: true, filter: null });
    expect(parseScimFilter('  UserName EQ "a\\"b\\\\c"  ', allowed)).toEqual({
      ok: true,
      filter: { attribute: 'username', value: 'a"b\\c' },
    });
    for (const malformed of MALFORMED_FILTERS) {
      expect(parseScimFilter(malformed, allowed), malformed).toMatchObject({ ok: false });
    }
    expect(parseScimFilter('displayName eq "x"', allowed)).toEqual({
      ok: false,
      detail: expect.stringContaining('displayName'),
    });
    expect(parseScimFilter('urn:ietf:params:scim:schemas:core:2.0:User:emails eq "x"', allowed)).toMatchObject({
      ok: false,
    });
  });

  it('advertises maxResults and rejects malformed or unsupported User filters with invalidFilter', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'scim-ops5@example.com' } });
    await mintScimToken(harness);
    await harness.curio.deps.auth.provisionUser('filter-user@example.com');

    const config = await scimRequest(harness, '/scim/v2/ServiceProviderConfig');
    expect((config.body as { filter: { maxResults: number } }).filter.maxResults).toBe(200);

    // A fail-open parser would answer 200 with every user here.
    for (const filter of [...MALFORMED_FILTERS, 'displayName eq "x"', 'emails eq "x"', 'active eq true']) {
      const rejected = await scimRequest(harness, `/scim/v2/Users?${filterQuery(filter)}`);
      expect(rejected.status, filter).toBe(400);
      expect(rejected.body, filter).toMatchObject({ status: '400', scimType: 'invalidFilter' });
    }
    const empty = await scimRequest(harness, '/scim/v2/Users?filter=');
    expect(empty.status).toBe(400);
    expect(empty.body).toMatchObject({ status: '400', scimType: 'invalidFilter' });

    // A filter that parses but matches nothing is a 200 with zero results, not an error.
    const miss = await scimRequest(harness, `/scim/v2/Users?${filterQuery('userName eq "nobody@example.com"')}`);
    expect(miss.status).toBe(200);
    expect(miss.body).toMatchObject({ totalResults: 0, startIndex: 1, itemsPerPage: 0 });
    expect(miss.body.Resources).toEqual([]);
  });

  it('matches User userName against email only and externalId against the id only', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'scim-ops6@example.com' } });
    await mintScimToken(harness);
    const ivy = await harness.curio.deps.auth.provisionUser('Ivy@Example.com');
    await harness.curio.deps.auth.provisionUser('jack@example.com');

    const byEmail = await scimRequest(harness, `/scim/v2/Users?${filterQuery('userName eq "IVY@example.com"')}`);
    expect(byEmail.status, JSON.stringify(byEmail.body)).toBe(200);
    expect(byEmail.body).toMatchObject({ totalResults: 1, startIndex: 1, itemsPerPage: 1 });
    expect(resourceIds(byEmail)).toEqual([ivy.id]);

    const lowerCaseAttribute = await scimRequest(
      harness,
      `/scim/v2/Users?${filterQuery('username eq "ivy@example.com"')}`,
    );
    expect(resourceIds(lowerCaseAttribute)).toEqual([ivy.id]);

    const byId = await scimRequest(harness, `/scim/v2/Users?${filterQuery(`externalId eq "${ivy.id}"`)}`);
    expect(resourceIds(byId)).toEqual([ivy.id]);

    // The two attributes are strict: an email is not an externalId and an id is not a userName.
    const idAsEmail = await scimRequest(harness, `/scim/v2/Users?${filterQuery(`userName eq "${ivy.id}"`)}`);
    expect(idAsEmail.body).toMatchObject({ totalResults: 0 });
    const emailAsId = await scimRequest(
      harness,
      `/scim/v2/Users?${filterQuery('externalId eq "ivy@example.com"')}`,
    );
    expect(emailAsId.body).toMatchObject({ totalResults: 0 });

    const escaped = await scimRequest(harness, `/scim/v2/Users?${filterQuery('userName eq "ivy\\"x"')}`);
    expect(escaped.status).toBe(200);
    expect(escaped.body).toMatchObject({ totalResults: 0 });
  });

  it('paginates Users per RFC 7644 and caps count at maxResults', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'scim-ops7@example.com' } });
    await mintScimToken(harness);
    await seedUsers(harness, 205);
    const expected = (await harness.repo.listUsers(null)).map((user) => user.id);
    expect(expected.length).toBeGreaterThan(200);
    const total = expected.length;

    const all = await scimRequest(harness, '/scim/v2/Users');
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ totalResults: total, startIndex: 1, itemsPerPage: 200 });
    expect(resourceIds(all)).toEqual(expected.slice(0, 200));

    const capped = await scimRequest(harness, '/scim/v2/Users?count=1000');
    expect(capped.body).toMatchObject({ totalResults: total, startIndex: 1, itemsPerPage: 200 });
    expect(capped.body.itemsPerPage).toBeLessThanOrEqual(200);
    expect(resourceIds(capped)).toEqual(expected.slice(0, 200));

    const middle = await scimRequest(harness, '/scim/v2/Users?startIndex=51&count=50');
    expect(middle.body).toMatchObject({ totalResults: total, startIndex: 51, itemsPerPage: 50 });
    expect(resourceIds(middle)).toEqual(expected.slice(50, 100));

    const tail = await scimRequest(harness, '/scim/v2/Users?startIndex=201&count=1000');
    expect(tail.body).toMatchObject({ totalResults: total, startIndex: 201, itemsPerPage: total - 200 });
    expect(resourceIds(tail)).toEqual(expected.slice(200));

    // Consecutive pages tile the full set without overlaps or gaps.
    const first = resourceIds(await scimRequest(harness, '/scim/v2/Users?count=100'));
    const second = resourceIds(await scimRequest(harness, '/scim/v2/Users?startIndex=101&count=100'));
    const third = resourceIds(await scimRequest(harness, '/scim/v2/Users?startIndex=201&count=100'));
    expect([...first, ...second, ...third]).toEqual(expected);

    const countZero = await scimRequest(harness, '/scim/v2/Users?count=0');
    expect(countZero.body).toMatchObject({ totalResults: total, startIndex: 1, itemsPerPage: 0 });
    expect(countZero.body.Resources).toEqual([]);

    const negativeCount = await scimRequest(harness, '/scim/v2/Users?count=-5');
    expect(negativeCount.body).toMatchObject({ totalResults: total, startIndex: 1, itemsPerPage: 0 });

    const zeroStart = await scimRequest(harness, '/scim/v2/Users?startIndex=0&count=1');
    expect(zeroStart.body).toMatchObject({ startIndex: 1, itemsPerPage: 1 });
    expect(resourceIds(zeroStart)).toEqual(expected.slice(0, 1));
    const negativeStart = await scimRequest(harness, '/scim/v2/Users?startIndex=-3&count=1');
    expect(negativeStart.body).toMatchObject({ startIndex: 1, itemsPerPage: 1 });
    expect(resourceIds(negativeStart)).toEqual(expected.slice(0, 1));

    const beyondEnd = await scimRequest(harness, `/scim/v2/Users?startIndex=${total + 10}`);
    expect(beyondEnd.body).toMatchObject({ totalResults: total, startIndex: total + 10, itemsPerPage: 0 });

    for (const query of INVALID_PAGE_PARAMS) {
      const rejected = await scimRequest(harness, `/scim/v2/Users?${query}`);
      expect(rejected.status, query).toBe(400);
      expect(rejected.body, query).toMatchObject({ status: '400', scimType: 'invalidValue' });
    }
  });

  it('rejects malformed or unsupported Group filters with invalidFilter', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'scim-ops8@example.com' } });
    await mintScimToken(harness);
    const created = await scimRequest(harness, '/scim/v2/Groups', { method: 'POST', body: { displayName: 'alpha' } });
    expect(created.status).toBe(201);

    for (const filter of [...MALFORMED_FILTERS, 'userName eq "alpha"', 'members eq "x"']) {
      const rejected = await scimRequest(harness, `/scim/v2/Groups?${filterQuery(filter)}`);
      expect(rejected.status, filter).toBe(400);
      expect(rejected.body, filter).toMatchObject({ status: '400', scimType: 'invalidFilter' });
    }
    const empty = await scimRequest(harness, '/scim/v2/Groups?filter=');
    expect(empty.status).toBe(400);
    expect(empty.body).toMatchObject({ status: '400', scimType: 'invalidFilter' });

    const miss = await scimRequest(harness, `/scim/v2/Groups?${filterQuery('displayName eq "omega"')}`);
    expect(miss.status).toBe(200);
    expect(miss.body).toMatchObject({ totalResults: 0, startIndex: 1, itemsPerPage: 0 });
  });

  it('matches Group displayName case-insensitively and externalId exactly', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'scim-ops9@example.com' } });
    await mintScimToken(harness);
    const withExternal = await scimRequest(harness, '/scim/v2/Groups', {
      method: 'POST',
      body: { displayName: 'Platform', externalId: 'ext-platform' },
    });
    expect(withExternal.status, JSON.stringify(withExternal.body)).toBe(201);
    const platformId = (withExternal.body as { id: string }).id;
    const plain = await scimRequest(harness, '/scim/v2/Groups', { method: 'POST', body: { displayName: 'Platform Eng' } });
    expect(plain.status).toBe(201);
    const plainId = (plain.body as { id: string }).id;

    const byName = await scimRequest(harness, `/scim/v2/Groups?${filterQuery('displayName eq "PLATFORM"')}`);
    expect(byName.body).toMatchObject({ totalResults: 1, startIndex: 1, itemsPerPage: 1 });
    expect(resourceIds(byName)).toEqual([platformId]);

    const byExternal = await scimRequest(harness, `/scim/v2/Groups?${filterQuery('externalId eq "ext-platform"')}`);
    expect(resourceIds(byExternal)).toEqual([platformId]);

    // `externalId` matches the stored external id only, never the Curio id it falls back to.
    const idAsExternal = await scimRequest(harness, `/scim/v2/Groups?${filterQuery(`externalId eq "${plainId}"`)}`);
    expect(idAsExternal.body).toMatchObject({ totalResults: 0 });

    const exactName = await scimRequest(harness, `/scim/v2/Groups?${filterQuery('displayName eq "Platform Eng"')}`);
    expect(resourceIds(exactName)).toEqual([plainId]);
  });

  it('paginates Groups per RFC 7644', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'scim-ops10@example.com' } });
    await mintScimToken(harness);
    for (const name of ['g-a', 'g-b', 'g-c']) {
      const created = await scimRequest(harness, '/scim/v2/Groups', { method: 'POST', body: { displayName: name } });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
    }
    const names = (response: { body: Record<string, unknown> }) =>
      (response.body.Resources as { displayName: string }[]).map((resource) => resource.displayName);

    const all = await scimRequest(harness, '/scim/v2/Groups');
    expect(all.body).toMatchObject({ totalResults: 3, startIndex: 1, itemsPerPage: 3 });
    expect(names(all)).toEqual(['g-a', 'g-b', 'g-c']);

    const window = await scimRequest(harness, '/scim/v2/Groups?startIndex=2&count=1');
    expect(window.body).toMatchObject({ totalResults: 3, startIndex: 2, itemsPerPage: 1 });
    expect(names(window)).toEqual(['g-b']);
    expect((window.body.Resources as Record<string, unknown>[])[0]).toMatchObject({
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
      members: [],
    });

    const capped = await scimRequest(harness, '/scim/v2/Groups?count=1000');
    expect(capped.body).toMatchObject({ totalResults: 3, startIndex: 1, itemsPerPage: 3 });

    const countZero = await scimRequest(harness, '/scim/v2/Groups?count=0');
    expect(countZero.body).toMatchObject({ totalResults: 3, startIndex: 1, itemsPerPage: 0 });
    expect(countZero.body.Resources).toEqual([]);

    const negativeCount = await scimRequest(harness, '/scim/v2/Groups?count=-1');
    expect(negativeCount.body).toMatchObject({ totalResults: 3, itemsPerPage: 0 });

    const clampedStart = await scimRequest(harness, '/scim/v2/Groups?startIndex=0&count=1');
    expect(clampedStart.body).toMatchObject({ startIndex: 1, itemsPerPage: 1 });
    expect(names(clampedStart)).toEqual(['g-a']);

    const beyondEnd = await scimRequest(harness, '/scim/v2/Groups?startIndex=10');
    expect(beyondEnd.body).toMatchObject({ totalResults: 3, startIndex: 10, itemsPerPage: 0 });

    for (const query of INVALID_PAGE_PARAMS) {
      const rejected = await scimRequest(harness, `/scim/v2/Groups?${query}`);
      expect(rejected.status, query).toBe(400);
      expect(rejected.body, query).toMatchObject({ status: '400', scimType: 'invalidValue' });
    }
  });
});

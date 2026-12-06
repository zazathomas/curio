/**
 * Regression suite for the agent authorization hardening audit (wave 1).
 *
 *  1. AI-3: an artifact-scoped MCP credential can neither mint a new artifact (curio_create,
 *     curio_fork) nor reach an out-of-scope slug through any slug-bearing tool argument.
 *  2. HL-2 / CM-8: an approved agent delete replays through the artifact service, so legal
 *     hold and the requester's role are re-checked, `artifact.deleted` is audited, and the
 *     live RETENTION_PURGE_GRACE_DAYS is applied instead of a hardcoded 30 days.
 *  3. RT-5: only privileged capabilities (storage, ai.complete, connectors) queue a capability
 *     confirmation; adding `downloads` publishes immediately.
 *  4. VS-3 / AI-7: every lost-CAS 409 carries current_version and the unified diff.
 *  5. AI-3: invalid artifact_scope slugs are rejected when a token is minted.
 */

import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest } from './support.js';
import { hashToken } from '../src/services/crypto.js';
import type { ApiToken } from '../src/db/types.js';
import type { NewVersionInput } from '../src/db/repo.js';

const DAY = 24 * 3600 * 1000;
const ALL_AGENT_SCOPES = [
  'curio:read',
  'curio:write',
  'curio:comment',
  'curio:share',
  'curio:delete',
  'curio:storage_write',
  'curio:export',
];

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

/** Static API token with the given scopes, restricted to `artifactScope` slugs when given. */
async function issueToken(
  h: Harness,
  userId: string,
  scopes: string[],
  options: { artifactScope?: string[]; name?: string } = {},
): Promise<string> {
  const token = `curio_${randomBytes(4).toString('hex')}_${randomBytes(16).toString('hex')}`;
  const record: ApiToken = {
    id: crypto.randomUUID(),
    userId,
    kind: 'static',
    name: options.name ?? 'authz-hardening',
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes: scopes as ApiToken['scopes'],
    artifactScopeJson: options.artifactScope ? JSON.stringify(options.artifactScope) : null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await h.repo.insertToken(record);
  return token;
}

interface McpToolPayload {
  isError: boolean;
  data: Record<string, unknown>;
}

let messageId = 0;

async function mcpRpc(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<{ status: number; sessionId: string | null; body: Record<string, unknown> }> {
  messageId += 1;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const res = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: messageId, method, params }),
    }),
  );
  const text = await res.text();
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id'),
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

async function openMcpSession(h: Harness, token: string): Promise<string> {
  const init = await mcpRpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'authz-hardening', version: '1.0.0' },
  });
  expect(init.status).toBe(200);
  expect(init.sessionId).toBeTruthy();
  await mcpRpc(h, token, 'notifications/initialized', {}, init.sessionId as string);
  return init.sessionId as string;
}

async function callTool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolPayload> {
  const response = await mcpRpc(h, token, 'tools/call', { name, arguments: args }, sessionId);
  const result = response.body.result as
    | { isError?: boolean; structuredContent?: Record<string, unknown> }
    | undefined;
  return { isError: result?.isError === true, data: result?.structuredContent ?? {} };
}

/** Queue an agent delete on an artifact that has other grantees (HL-2). */
async function queueAgentDelete(h: Harness, token: string, slug: string): Promise<string> {
  const queued = await agentRequest(h, token, `/api/v1/artifacts/${slug}`, { method: 'DELETE' });
  expect(queued.status, JSON.stringify(queued.body)).toBe(200);
  expect(queued.body).toMatchObject({ deleted: false, pending_confirmation: true });
  return (queued.body as { confirmation_id: string }).confirmation_id;
}

/**
 * Make the next `commitVersion` lose the optimistic-lock race: a concurrent writer lands the
 * same version number first, then the caller's commit reports the lost CAS. Returns a restore fn.
 */
async function loseNextCommitRace(h: Harness, content: string): Promise<() => void> {
  const original = h.repo.commitVersion.bind(h.repo);
  let raced = false;
  h.repo.commitVersion = async (artifactId: string, expectedParent: number | null, version: NewVersionInput) => {
    if (raced) return original(artifactId, expectedParent, version);
    raced = true;
    await original(artifactId, expectedParent, {
      ...version,
      id: crypto.randomUUID(),
      content,
      contentSha256: createHash('sha256').update(content).digest('hex'),
      changeNote: 'concurrent writer',
      createdVia: 'web',
    });
    return false;
  };
  return () => {
    h.repo.commitVersion = original;
  };
}

describe('1. artifact-scoped MCP credentials cannot escape their allowlist (AI-3)', () => {
  it('refuses curio_fork with exactly the curio_create error shape and mints nothing', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'scope-fork@example.com');
    const allowed = await createArtifact(harness, owner);
    const before = (await harness.repo.listArtifactsForOwner(owner.userId)).length;
    const token = await issueToken(harness, owner.userId, ALL_AGENT_SCOPES, {
      artifactScope: [allowed.slug],
    });
    const sessionId = await openMcpSession(harness, token);

    const create = await callTool(harness, token, sessionId, 'curio_create', {
      title: 'Nope',
      type: 'text/plain',
      content: 'nope',
    });
    const fork = await callTool(harness, token, sessionId, 'curio_fork', { artifact: allowed.slug });
    expect(create.isError).toBe(true);
    expect(fork.isError).toBe(true);
    expect(fork.data).toEqual(create.data);
    expect(fork.data).toEqual({
      error: 'artifact_scope_violation',
      message: 'This token is limited to specific artifacts and cannot create new ones.',
      allowed: [allowed.slug],
    });

    // Even a URL or curio:// form of the allowlisted slug cannot fork.
    const forkByUri = await callTool(harness, token, sessionId, 'curio_fork', {
      artifact: `curio://${allowed.slug}`,
    });
    expect(forkByUri.data).toEqual(create.data);
    expect((await harness.repo.listArtifactsForOwner(owner.userId)).length).toBe(before);
    // `tools/list` still advertises both (scope hiding is by curio:* scope, AI-3), so the
    // refusal has to come from the per-call check above.
    const list = await mcpRpc(harness, token, 'tools/list', {}, sessionId);
    const names = ((list.body.result as { tools: { name: string }[] }).tools ?? []).map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['curio_create', 'curio_fork']));
  });

  it('refuses an out-of-scope slug through the artifact argument of every slug-bearing tool', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'scope-args@example.com');
    const allowed = await createArtifact(harness, owner, { title: 'Allowed', content: '# allowed\n' });
    const other = await createArtifact(harness, owner, { title: 'Other', content: '# other\n' });
    const token = await issueToken(harness, owner.userId, ALL_AGENT_SCOPES, {
      artifactScope: [allowed.slug],
    });
    const sessionId = await openMcpSession(harness, token);

    // Derive the tool list from the advertised schemas so a new tool that takes an artifact
    // is covered automatically.
    const list = await mcpRpc(harness, token, 'tools/list', {}, sessionId);
    const tools = (list.body.result as { tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] }).tools;
    const slugTools = tools.filter((tool) => tool.inputSchema.properties && 'artifact' in tool.inputSchema.properties);
    expect(slugTools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'curio_get', 'curio_update', 'curio_patch', 'curio_diff', 'curio_versions', 'curio_delete',
        'curio_share', 'curio_revoke', 'curio_sharing', 'curio_restore', 'curio_fork',
        'curio_storage_read', 'curio_storage_write', 'curio_comments_list', 'curio_comment_add',
        'curio_export', 'curio_propose', 'curio_proposals_list', 'curio_proposal_merge',
        'curio_proposal_reject', 'curio_set_governance',
      ]),
    );

    for (const form of [other.slug, `curio://${other.slug}`, `http://localhost:3000/a/${other.slug}`]) {
      for (const tool of slugTools) {
        const res = await callTool(harness, token, sessionId, tool.name, { artifact: form });
        expect(res.isError, `${tool.name} ${form}`).toBe(true);
        // curio_fork is refused as an artifact-minting tool (see the previous test); every
        // other tool is refused for the out-of-scope target it names.
        const expected =
          tool.name === 'curio_fork'
            ? {
                error: 'artifact_scope_violation',
                message: 'This token is limited to specific artifacts and cannot create new ones.',
                allowed: [allowed.slug],
              }
            : {
                error: 'artifact_scope_violation',
                message: `This token is scoped to ${allowed.slug} and cannot access "${other.slug}".`,
                allowed: [allowed.slug],
              };
        expect(res.data, `${tool.name} ${form}`).toEqual(expected);
      }
    }

    // Malformed artifact arguments are refused as scope violations too, never handed to the
    // tool with a null target.
    for (const args of [{ artifact: '' }, { artifact: { slug: other.slug } }, { artifact: ['x'] }, { artifact: 42 }]) {
      const res = await callTool(harness, token, sessionId, 'curio_get', args);
      expect(res.data.error, JSON.stringify(args)).toBe('artifact_scope_violation');
      expect(res.data.allowed).toEqual([allowed.slug]);
    }

    // Nothing reached the out-of-scope artifact: same version, no grants, no comments, no
    // pending actions, and nothing was deleted.
    const row = await harness.repo.findArtifactBySlug(other.slug, { includeDeleted: true });
    expect(row?.currentVersion).toBe(1);
    expect(row?.deletedAt).toBeNull();
    expect(await harness.repo.countGrants(other.id)).toBe(0);
    expect(await harness.repo.listComments(other.id)).toHaveLength(0);
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(0);
    const errors = await harness.repo.listAudit({ artifactId: other.id });
    expect(errors.map((entry) => entry.action)).not.toContain('artifact.deleted');
  });

  it('still reaches the allowlisted artifact through every accepted slug form', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'scope-allowed@example.com');
    const allowed = await createArtifact(harness, owner, { content: '# allowed\n' });
    const token = await issueToken(harness, owner.userId, ALL_AGENT_SCOPES, {
      artifactScope: [allowed.slug],
    });
    const sessionId = await openMcpSession(harness, token);

    for (const form of [allowed.slug, `curio://${allowed.slug}`, `http://localhost:3000/a/${allowed.slug}`]) {
      const res = await callTool(harness, token, sessionId, 'curio_get', { artifact: form });
      expect(res.isError, form).toBe(false);
      expect(res.data, form).toMatchObject({ slug: allowed.slug, current_version: 1 });
    }

    // A write against the allowlisted artifact goes through.
    const patched = await callTool(harness, token, sessionId, 'curio_patch', {
      artifact: `curio://${allowed.slug}`,
      parent_version: 1,
      patches: [{ search: '# allowed', replace: '# allowed, patched' }],
    });
    expect(patched.isError).toBe(false);
    expect(patched.data).toMatchObject({ version: 2 });
    expect((await harness.repo.findArtifactBySlug(allowed.slug))?.currentVersion).toBe(2);
  });
});

describe('2. an approved agent delete replays through the artifact service (HL-2, CM-8)', () => {
  it('refuses the approved delete while the artifact is under legal hold', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'authz-ops@example.com' } });
    const ops = await signIn(harness, 'authz-ops@example.com');
    const owner = await signIn(harness, 'hold-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'reader@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:delete']);
    const confirmationId = await queueAgentDelete(harness, token, artifact.slug);

    // The hold is placed after the request was queued: the approval must re-check it.
    const hold = await webRequest(harness, ops, `/api/v1/admin/artifacts/${artifact.slug}/legal-hold`, {
      method: 'POST',
      body: { held: true, reason: 'litigation' },
    });
    expect(hold.status, JSON.stringify(hold.body)).toBe(200);

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${confirmationId}/approve`, {
      method: 'POST',
    });
    expect(approved.status).toBe(409);
    expect(approved.body).toMatchObject({ error: 'legal_hold', slug: artifact.slug });

    const row = await harness.repo.findArtifactBySlug(artifact.slug, { includeDeleted: true });
    expect(row?.deletedAt).toBeNull();
    expect(row?.purgeAfter).toBeNull();
    const actions = (await harness.repo.listAudit({ artifactId: artifact.id })).map((entry) => entry.action);
    expect(actions).not.toContain('artifact.deleted');
    expect(actions).not.toContain('artifact.purged');
  });

  it('refuses the approved delete when the requester no longer owns the artifact', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'transfer-owner@example.com');
    const newOwner = await signIn(harness, 'new-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'reader@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:delete']);
    const confirmationId = await queueAgentDelete(harness, token, artifact.slug);

    await harness.repo.transferArtifact(artifact.id, newOwner.userId, Date.now());
    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${confirmationId}/approve`, {
      method: 'POST',
    });
    expect(approved.status).toBe(403);
    expect(approved.body).toEqual({ error: 'access_denied', message: 'You do not have access to this artifact.' });
    expect((await harness.repo.findArtifactBySlug(artifact.slug, { includeDeleted: true }))?.deletedAt).toBeNull();
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'artifact.deleted' })).toHaveLength(0);
  });

  it('writes the artifact.deleted audit row as the agent and applies the live grace period', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'grace-ops@example.com' } });
    const ops = await signIn(harness, 'grace-ops@example.com');
    const owner = await signIn(harness, 'grace-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'reader@example.com', 'viewer');

    // The operator raises the grace period above the old hardcoded 30 days.
    const setPolicy = await webRequest(harness, ops, '/api/v1/admin/policies', {
      method: 'PUT',
      body: { RETENTION_PURGE_GRACE_DAYS: 45 },
    });
    expect(setPolicy.status, JSON.stringify(setPolicy.body)).toBe(200);

    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:delete']);
    const confirmationId = await queueAgentDelete(harness, token, artifact.slug);
    expect((await harness.repo.findArtifactBySlug(artifact.slug, { includeDeleted: true }))?.deletedAt).toBeNull();

    const approved = await webRequest(harness, owner, `/api/v1/confirmations/${confirmationId}/approve`, {
      method: 'POST',
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body).toMatchObject({
      ok: true,
      resolution: 'approved',
      summary: `Deleted "Regression doc". It can be purged after 45 days.`,
      details: { slug: artifact.slug, permanent: false, grace_days: 45 },
    });
    expect((approved.body as { details: { purge_after: number } }).details.purge_after).toBeGreaterThan(Date.now());

    const row = await harness.repo.findArtifactBySlug(artifact.slug, { includeDeleted: true });
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.purgeAfter).not.toBeNull();
    expect(Math.round((row!.purgeAfter! - row!.deletedAt!) / DAY)).toBe(45);

    const audits = await harness.repo.listAudit({ artifactId: artifact.id, action: 'artifact.deleted' });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: 'agent', actorId: owner.userId });
    expect(audits[0]?.details).toMatchObject({ slug: artifact.slug, permanent: false, grace_days: 45, client: 'agent' });
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'artifact.purged' })).toHaveLength(0);
  });
});

describe('3. RT-5 queues only privileged capabilities', () => {
  it('publishes a downloads addition immediately but queues storage on a shared artifact', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'true' } });
    const owner = await signIn(harness, 'rt5-filter@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'teammate@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const downloads = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['downloads'], parent_version: 1 },
    });
    expect(downloads.status, JSON.stringify(downloads.body)).toBe(200);
    expect(downloads.body).toMatchObject({ version: 2, capabilities: ['downloads'] });
    expect(downloads.body).not.toHaveProperty('pending_confirmation');
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(0);

    // A plain content edit on a shared artifact never queues either.
    const edit = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PATCH',
      body: { parent_version: 2, patches: [{ search: '# v1', replace: '# v2' }] },
    });
    expect(edit.status).toBe(200);
    expect(edit.body).not.toHaveProperty('pending_confirmation');

    const storage = await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { capabilities: ['downloads', 'storage'], content: '# v3\n', parent_version: 3 },
    });
    expect(storage.status, JSON.stringify(storage.body)).toBe(200);
    expect(storage.body).toMatchObject({
      pending_confirmation: true,
      version: 3,
      capabilities: ['downloads'],
    });
    const pending = await harness.repo.listPendingActionsForUser(owner.userId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.kind).toBe('capability');
    // The queued action (summary and payload) names the gated addition only.
    expect(pending[0]?.payload.added).toEqual(['storage']);
    expect(pending[0]?.payload.summary).toContain('"storage"');
    expect(pending[0]?.payload.summary).not.toContain('downloads');
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.currentVersion).toBe(3);
  });

  it('publishes a downloads addition through MCP without a confirmation payload', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'rt5-mcp@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'teammate@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openMcpSession(harness, token);

    const res = await callTool(harness, token, sessionId, 'curio_update', {
      artifact: artifact.slug,
      parent_version: 1,
      capabilities: ['downloads'],
    });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ version: 2, capabilities: ['downloads'] });
    expect(res.data).not.toHaveProperty('pending_confirmation');
    expect(res.data).not.toHaveProperty('confirmation_url');
    expect(await harness.repo.listPendingActionsForUser(owner.userId)).toHaveLength(0);
  });
});

describe('4. every lost-CAS 409 carries current_version and the diff (VS-3, AI-7)', () => {
  const RACED = '# v2 from a concurrent writer\n';

  it.each([
    {
      label: 'put',
      prepare: 1,
      request: (slug: string) => ({ method: 'PUT', path: `/api/v1/artifacts/${slug}`, body: { content: '# mine\n', parent_version: 1 } }),
      racedContent: RACED,
      basedOn: 1,
    },
    {
      label: 'patch',
      prepare: 1,
      request: (slug: string) => ({
        method: 'PATCH',
        path: `/api/v1/artifacts/${slug}`,
        body: { parent_version: 1, patches: [{ search: '# v1', replace: '# mine' }] },
      }),
      racedContent: RACED,
      basedOn: 1,
    },
    {
      // A restore is authored against the version that is current when it is requested (v2),
      // so the competing writer lands v3.
      label: 'restore',
      prepare: 2,
      request: (slug: string) => ({ method: 'POST', path: `/api/v1/artifacts/${slug}/restore`, body: { version: 1 } }),
      racedContent: '# v3 from a concurrent writer\n',
      basedOn: 2,
    },
  ])('answers a lost race on $label with the winning version and its diff', async (testCase) => {
    harness = await createHarness();
    const owner = await signIn(harness, `cas-${testCase.label}@example.com`);
    const { slug, id } = await createArtifact(harness, owner, { content: '# v1\n' });
    if (testCase.prepare === 2) {
      const bump = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
        method: 'PUT',
        body: { content: '# v2\n', parent_version: 1 },
      });
      expect(bump.status).toBe(200);
    }

    const restore = await loseNextCommitRace(harness, testCase.racedContent);
    const request = testCase.request(slug);
    let res: Awaited<ReturnType<typeof webRequest>>;
    try {
      res = await webRequest(harness, owner, request.path, { method: request.method, body: request.body });
    } finally {
      restore();
    }
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    const body = res.body as { error: string; current_version: number; parent_version: number; diff: string };
    expect(body.error).toBe('version_conflict');
    expect(body.current_version).toBe(testCase.basedOn + 1);
    expect(body.parent_version).toBe(testCase.basedOn);
    expect(body.diff).toContain(`+${testCase.racedContent.trimEnd()}`);
    // Only the racing writer's version was stored; the caller's was not.
    const versions = await harness.repo.listVersions(id);
    expect(versions.map((version) => version.version).sort((a, b) => a - b)).toEqual(
      Array.from({ length: testCase.basedOn + 1 }, (_, index) => index + 1),
    );
    expect(versions.map((version) => version.content)).not.toContain('# mine\n');

    // Armed with the diff, the caller rebases onto the winning version and succeeds.
    const retry = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      body: { content: '# mine, rebased\n', parent_version: body.current_version },
    });
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect((await harness.repo.findArtifactBySlug(slug))?.currentVersion).toBe(body.current_version + 1);
  });
});

describe('5. artifact_scope slugs are validated when a token is minted (AI-3)', () => {
  it('rejects invalid slugs at the REST schema and in the token service', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'mint-scope@example.com');
    const artifact = await createArtifact(harness, owner);
    const user = await harness.repo.findUserByEmail(owner.email);

    for (const bad of ['Not A Slug', 'curio://quiet-harbor', 'a b', 'abc/', '../etc', 'x'.repeat(129), '']) {
      const res = await webRequest(harness, owner, '/api/v1/tokens', {
        method: 'POST',
        body: { name: 'bad-scope', scopes: ['curio:read'], artifact_scope: [artifact.slug, bad] },
      });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(await harness.repo.listTokens(owner.userId)).toHaveLength(0);

    // The service refuses too, so a non-REST caller cannot persist a wider allowlist.
    await expect(
      harness.curio.deps.tokens.create(user!, { name: 'svc', scopes: ['curio:read'], artifactScope: ['BAD_SLUG'] }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request', details: { invalid_slug: 'BAD_SLUG' } });
    expect(await harness.repo.listTokens(owner.userId)).toHaveLength(0);

    // Valid slugs are deduplicated and stored verbatim.
    const ok = await webRequest(harness, owner, '/api/v1/tokens', {
      method: 'POST',
      body: { name: 'good-scope', scopes: ['curio:read'], artifact_scope: [artifact.slug, artifact.slug] },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect((ok.body as { token_record: { artifact_scope: string[] } }).token_record.artifact_scope).toEqual([artifact.slug]);
    expect(await harness.repo.listTokens(owner.userId)).toHaveLength(1);
  });
});

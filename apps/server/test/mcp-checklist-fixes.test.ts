import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { hashToken } from '../src/services/crypto.js';
import type { ApiToken } from '../src/db/types.js';

let harness: Harness | undefined;
let messageId = 0;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function signIn(h: Harness, email: string): Promise<{ cookie: string; userId: string }> {
  const login = await jsonRequest(h.app, '/auth/local-login', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
  const user = await h.repo.findUserByEmail(email);
  return {
    cookie: (login.headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1] ?? '',
    userId: user!.id,
  };
}

async function issueToken(h: Harness, userId: string, scopes: string[]): Promise<string> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  const record: ApiToken = {
    id: crypto.randomUUID(),
    userId,
    kind: 'static',
    name: 'checklist-token',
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

interface RpcResponse {
  status: number;
  sessionId: string | null;
  body: {
    jsonrpc: string;
    id: number | string | null;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

async function rpc(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<RpcResponse> {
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
    body: text ? (JSON.parse(text) as RpcResponse['body']) : { jsonrpc: '2.0', id: null },
  };
}

async function notify(h: Harness, token: string, method: string, sessionId: string): Promise<void> {
  await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method }),
    }),
  );
}

async function openSession(h: Harness, token: string, clientName = 'checklist-agent'): Promise<string> {
  const init = await rpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: clientName, version: '1.0.0' },
  });
  expect(init.status, JSON.stringify(init.body)).toBe(200);
  const sessionId = init.sessionId;
  expect(sessionId).toBeTruthy();
  await notify(h, token, 'notifications/initialized', sessionId as string);
  return sessionId as string;
}

async function callTool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; data: Record<string, unknown>; text: string }> {
  const response = await rpc(h, token, 'tools/call', { name, arguments: args }, sessionId);
  const result = response.body.result as
    | { content?: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }
    | undefined;
  return {
    isError: result?.isError === true,
    data: result?.structuredContent ?? {},
    text: result?.content?.[0]?.text ?? '',
  };
}

describe('MCP & API checklist fixes (P0-2, P1-4, P1-5, P1-8, P2-1)', () => {
  it('P0-2: requires parent_version on curio_update and REST PUT', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'p02-owner@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openSession(harness, token);

    const toolsList = await rpc(harness, token, 'tools/list', {}, sessionId);
    const tools = (toolsList.body.result as { tools: { name: string; inputSchema: { required?: string[] } }[] }).tools;
    const updateSchema = tools.find((tool) => tool.name === 'curio_update')?.inputSchema;
    expect(updateSchema?.required).toContain('parent_version');

    const created = await callTool(harness, token, sessionId, 'curio_create', {
      title: 'Optimistic lock check',
      type: 'text/markdown',
      content: '# v1\n',
    });
    expect(created.isError).toBe(false);
    const slug = String(created.data.slug);

    // Omitting parent_version is rejected with a structured validation_error and leaves v1 intact.
    const omitted = await callTool(harness, token, sessionId, 'curio_update', {
      artifact: slug,
      content: '# clobbered\n',
    });
    expect(omitted.isError).toBe(true);
    expect(omitted.data.error).toBe('validation_error');
    expect(String(omitted.data.message)).toContain('parent_version');
    expect((await harness.repo.findArtifactBySlug(slug))?.currentVersion).toBe(1);

    // Non-positive parent_version is also rejected cleanly.
    const nonPositive = await callTool(harness, token, sessionId, 'curio_update', {
      artifact: slug,
      content: '# clobbered\n',
      parent_version: 0,
    });
    expect(nonPositive.isError).toBe(true);
    expect(nonPositive.data.error).toBe('validation_error');

    // Valid parent_version=1 advances to v2.
    const valid = await callTool(harness, token, sessionId, 'curio_update', {
      artifact: slug,
      content: '# v2\n',
      parent_version: 1,
    });
    expect(valid.isError).toBe(false);
    expect(valid.data.version).toBe(2);

    // Stale parent_version=1 returns version_conflict with diff.
    const stale = await callTool(harness, token, sessionId, 'curio_update', {
      artifact: slug,
      content: '# stale write\n',
      parent_version: 1,
    });
    expect(stale.isError).toBe(true);
    expect(stale.data).toMatchObject({
      error: 'version_conflict',
      current_version: 2,
      parent_version: 1,
    });
    expect(String(stale.data.diff)).toContain('+# v2');

    // REST PUT requires the same parent_version lock: read the current version, then write against it.
    const current = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'GET',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
    });
    expect(current.status).toBe(200);
    const parentVersion = (current.body as { current_version: number }).current_version;
    expect(parentVersion).toBe(2);
    const restPut = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ content: '# v3 via rest\n', parent_version: parentVersion }),
    });
    expect(restPut.status).toBe(200);
    expect((restPut.body as { version: number }).version).toBe(3);
  });

  it('P1-4: returns structured validation_error instead of internal_error for Zod validation failures', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'p14-owner@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:comment']);
    const sessionId = await openSession(harness, token);

    const created = await callTool(harness, token, sessionId, 'curio_create', {
      title: 'Validation check',
      type: 'text/markdown',
      content: '# Hello\n',
    });
    const slug = String(created.data.slug);

    // Repro 1: bad anchor field type.
    const badAnchorType = await callTool(harness, token, sessionId, 'curio_comment_add', {
      artifact: slug,
      body: 'x',
      anchor: { kind: 'markdown_range', start: 'notanumber' },
    });
    expect(badAnchorType.isError).toBe(true);
    expect(badAnchorType.data.error).toBe('validation_error');
    expect(String(badAnchorType.data.message)).toContain('anchor.start');
    expect(Array.isArray(badAnchorType.data.issues)).toBe(true);
    expect((badAnchorType.data.issues as { path: (string | number)[] }[])[0]?.path).toEqual(['anchor', 'start']);

    // Repro 2: unknown anchor kind.
    const badAnchorKind = await callTool(harness, token, sessionId, 'curio_comment_add', {
      artifact: slug,
      body: 'x',
      anchor: { kind: 'mermaid_node', nodeId: 'A' },
    });
    expect(badAnchorKind.isError).toBe(true);
    expect(badAnchorKind.data.error).toBe('validation_error');
    expect((badAnchorKind.data.issues as { code: string }[])[0]).toMatchObject({ code: 'invalid_union', path: ['anchor', 'kind'] });

    // Repro 3: negative csv_cell row/col.
    const badCsvCell = await callTool(harness, token, sessionId, 'curio_comment_add', {
      artifact: slug,
      body: 'x',
      anchor: { kind: 'csv_cell', row: -1, col: -1 },
    });
    expect(badCsvCell.isError).toBe(true);
    expect(badCsvCell.data.error).toBe('validation_error');
    expect(String(badCsvCell.data.message)).toContain('anchor.row');

    // Repro 4: empty title on curio_create.
    const emptyCreate = await callTool(harness, token, sessionId, 'curio_create', {
      title: '',
      type: 'text/plain',
      content: 'x',
    });
    expect(emptyCreate.isError).toBe(true);
    expect(emptyCreate.data.error).toBe('validation_error');
    expect(String(emptyCreate.data.message)).toContain('title');

    // Audit log records validation_error rather than internal_error.
    const audits = await harness.repo.listAudit({ action: 'mcp.tool_error' });
    expect(audits.length).toBeGreaterThanOrEqual(4);
    for (const row of audits) {
      expect(row.details).toMatchObject({ error: 'validation_error' });
    }
  });

  it('P1-5: rejects empty and whitespace-only titles consistently on curio_create, curio_update, and REST PUT', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'p15-owner@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openSession(harness, token);

    // Whitespace-only title rejected on curio_create.
    const blankCreate = await callTool(harness, token, sessionId, 'curio_create', {
      title: '   \t  ',
      type: 'text/plain',
      content: 'hello',
    });
    expect(blankCreate.isError).toBe(true);
    expect(blankCreate.data.error).toBe('validation_error');
    expect(String(blankCreate.data.message)).toContain('title');

    const created = await callTool(harness, token, sessionId, 'curio_create', {
      title: '  Valid Initial Title  ',
      type: 'text/plain',
      content: 'hello',
    });
    expect(created.isError).toBe(false);
    const slug = String(created.data.slug);
    expect((await harness.repo.findArtifactBySlug(slug))?.title).toBe('Valid Initial Title');

    // Empty and whitespace-only titles rejected on curio_update.
    for (const badTitle of ['', '   \n\t ']) {
      const badUpdate = await callTool(harness, token, sessionId, 'curio_update', {
        artifact: slug,
        parent_version: 1,
        title: badTitle,
      });
      expect(badUpdate.isError).toBe(true);
      expect(badUpdate.data.error).toBe('validation_error');
      expect(String(badUpdate.data.message)).toContain('title');

      const restBadUpdate = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
        method: 'PUT',
        headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
        body: JSON.stringify({ title: badTitle }),
      });
      expect(restBadUpdate.status).toBe(400);
      expect((restBadUpdate.body as { error: string }).error).toBe('invalid_request');
    }

    expect((await harness.repo.findArtifactBySlug(slug))?.currentVersion).toBe(1);
    expect((await harness.repo.findArtifactBySlug(slug))?.title).toBe('Valid Initial Title');

    // Trimmed non-empty title succeeds.
    const validUpdate = await callTool(harness, token, sessionId, 'curio_update', {
      artifact: slug,
      parent_version: 1,
      title: '  Renamed Title  ',
      content: 'updated',
    });
    expect(validUpdate.isError).toBe(false);
    expect((await harness.repo.findArtifactBySlug(slug))?.title).toBe('Renamed Title');
  });

  it('P2-1: rejects unrecognized metadata keys on curio_update and REST PUT instead of silently dropping them', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'p21-owner@example.com');
    const token = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openSession(harness, token);

    const created = await callTool(harness, token, sessionId, 'curio_create', {
      title: 'Strict update',
      type: 'text/plain',
      content: 'v1',
    });
    const slug = String(created.data.slug);

    const rejectedMcp = await callTool(harness, token, sessionId, 'curio_update', {
      artifact: slug,
      parent_version: 1,
      description: 'sneaky',
      tags: ['x'],
    });
    expect(rejectedMcp.isError).toBe(true);
    expect(rejectedMcp.data.error).toBe('validation_error');
    const issues = rejectedMcp.data.issues as { code: string; keys?: string[] }[];
    expect(issues.some((issue) => issue.code === 'unrecognized_keys')).toBe(true);
    expect(issues.find((issue) => issue.code === 'unrecognized_keys')?.keys).toEqual(
      expect.arrayContaining(['description', 'tags']),
    );
    expect((await harness.repo.findArtifactBySlug(slug))?.currentVersion).toBe(1);

    const rejectedRest = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ description: 'sneaky', tags: ['x'], content: 'v2' }),
    });
    expect(rejectedRest.status).toBe(400);
    expect((rejectedRest.body as { error: string }).error).toBe('invalid_request');
    expect((await harness.repo.findArtifactBySlug(slug))?.currentVersion).toBe(1);
  });

  it('P1-8: exposes curio_set_governance gated by curio:share + owner/co_owner, preserving HL-2 and proposal-lock guardrails', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'p18-owner@example.com');
    const editor = await signIn(harness, 'p18-editor@example.com');
    const coOwner = await signIn(harness, 'p18-coowner@example.com');

    const writeOnlyToken = await issueToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const shareToken = await issueToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share']);
    const editorShareToken = await issueToken(harness, editor.userId, ['curio:read', 'curio:share']);
    const coOwnerShareToken = await issueToken(harness, coOwner.userId, ['curio:read', 'curio:write', 'curio:share']);

    const writeSession = await openSession(harness, writeOnlyToken);
    const shareSession = await openSession(harness, shareToken);
    const editorSession = await openSession(harness, editorShareToken);
    const coOwnerSession = await openSession(harness, coOwnerShareToken);

    // Hidden from tools/list without curio:share; direct call returns missing_scope.
    const writeList = await rpc(harness, writeOnlyToken, 'tools/list', {}, writeSession);
    const writeNames = ((writeList.body.result as { tools: { name: string }[] }).tools ?? []).map((t) => t.name);
    expect(writeNames).not.toContain('curio_set_governance');
    const deniedScope = await callTool(harness, writeOnlyToken, writeSession, 'curio_set_governance', {
      artifact: 'missing',
      forking_disabled: true,
    });
    expect(deniedScope.isError).toBe(true);
    expect(deniedScope.data).toMatchObject({ error: 'missing_scope', required_scope: 'curio:share' });

    // Visible in tools/list and curio_whoami with curio:share.
    const shareList = await rpc(harness, shareToken, 'tools/list', {}, shareSession);
    const shareNames = ((shareList.body.result as { tools: { name: string }[] }).tools ?? []).map((t) => t.name);
    expect(shareNames).toContain('curio_set_governance');
    const whoami = await callTool(harness, shareToken, shareSession, 'curio_whoami');
    expect(whoami.data.tools_visible as string[]).toContain('curio_set_governance');

    // Create artifact as owner, grant editor + co_owner.
    const created = await callTool(harness, shareToken, shareSession, 'curio_create', {
      title: 'Governed Artifact',
      type: 'text/markdown',
      content: '# Governed\n',
    });
    const slug = String(created.data.slug);
    const artifact = await harness.repo.findArtifactBySlug(slug);
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact!.id,
      folderId: null,
      principalKind: 'email',
      principal: 'p18-editor@example.com',
      role: 'editor',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact!.id,
      folderId: null,
      principalKind: 'email',
      principal: 'p18-coowner@example.com',
      role: 'co_owner',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });

    // Validation: empty flags or unknown flags fail with validation_error.
    const emptyFlags = await callTool(harness, shareToken, shareSession, 'curio_set_governance', {
      artifact: slug,
    });
    expect(emptyFlags.isError).toBe(true);
    expect(emptyFlags.data.error).toBe('validation_error');

    const unknownFlag = await callTool(harness, shareToken, shareSession, 'curio_set_governance', {
      artifact: slug,
      forking_disabled: true,
      bogus_flag: true,
    });
    expect(unknownFlag.isError).toBe(true);
    expect(unknownFlag.data.error).toBe('validation_error');

    // Non-owner editor cannot change governance flags.
    const editorDenied = await callTool(harness, editorShareToken, editorSession, 'curio_set_governance', {
      artifact: slug,
      forking_disabled: true,
    });
    expect(editorDenied.isError).toBe(true);
    expect(editorDenied.data.error).toBe('access_denied');

    // Security invariant: agent_proposal_lock cannot be toggled over MCP, and fails without mutating other flags.
    const proposalLockDenied = await callTool(harness, shareToken, shareSession, 'curio_set_governance', {
      artifact: slug,
      agent_proposal_lock: true,
      forking_disabled: true,
    });
    expect(proposalLockDenied.isError).toBe(true);
    expect(proposalLockDenied.data.error).toBe('access_denied');
    expect(String(proposalLockDenied.data.message)).toContain('browser session');
    expect((await harness.repo.findArtifactBySlug(slug))?.forkingDisabled).toBe(false);

    // Owner enables agent_share_lock and forking_disabled.
    const locked = await callTool(harness, shareToken, shareSession, 'curio_set_governance', {
      artifact: slug,
      agent_share_lock: true,
      forking_disabled: true,
    });
    expect(locked.isError).toBe(false);
    expect(locked.data).toMatchObject({
      slug,
      agent_share_lock: true,
      forking_disabled: true,
    });
    const afterLock = await harness.repo.findArtifactBySlug(slug);
    expect(afterLock?.agentShareLock).toBe(true);
    expect(afterLock?.forkingDisabled).toBe(true);

    // Forking is now blocked.
    const forked = await callTool(harness, coOwnerShareToken, coOwnerSession, 'curio_fork', {
      artifact: slug,
    });
    expect(forked.isError).toBe(true);
    expect(forked.data.error).toBe('forking_disabled');

    // Co-owner can re-enable forking.
    const unlockedFork = await callTool(harness, coOwnerShareToken, coOwnerSession, 'curio_set_governance', {
      artifact: slug,
      forking_disabled: false,
    });
    expect(unlockedFork.isError).toBe(false);
    expect(unlockedFork.data).toMatchObject({ slug, forking_disabled: false });

    // Enabling public: true via agent queues HL-2 confirmation and leaves public=false until approved.
    const pendingPublic = await callTool(harness, shareToken, shareSession, 'curio_set_governance', {
      artifact: slug,
      public: true,
    });
    expect(pendingPublic.isError).toBe(false);
    expect(pendingPublic.data.status).toBe('pending_confirmation');
    expect(String(pendingPublic.data.confirmation_url)).toContain('/confirm/');
    expect(String(pendingPublic.data.code)).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    expect((await harness.repo.findArtifactBySlug(slug))?.public).toBe(false);

    // Approve confirmation as owner in web session -> public becomes true.
    const approveRes = await jsonRequest(
      harness.app,
      `/api/v1/confirmations/${String(pendingPublic.data.confirmation_id)}/approve`,
      {
        method: 'POST',
        headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
        body: JSON.stringify({ code: pendingPublic.data.code }),
      },
    );
    expect(approveRes.status, JSON.stringify(approveRes.body)).toBe(200);
    expect((await harness.repo.findArtifactBySlug(slug))?.public).toBe(true);

    // Disabling public: false applies immediately.
    const disabledPublic = await callTool(harness, shareToken, shareSession, 'curio_set_governance', {
      artifact: slug,
      public: false,
    });
    expect(disabledPublic.isError).toBe(false);
    expect(disabledPublic.data).toMatchObject({ slug, public: false });
    expect((await harness.repo.findArtifactBySlug(slug))?.public).toBe(false);
  });
});

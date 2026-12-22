/**
 * MCP proposal tools: `curio_proposal_merge` / `curio_proposal_reject` share the REST service
 * (role + agent_proposal_lock checks, secret re-scan on merge, version-conflict diff), the
 * `curio_proposals_list` totals stay correct past 100 proposals, the governance and export tool
 * schemas match their real behaviour, and `/mcp` accepts bodies up to 12 MiB.
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';
import type { EditProposal } from '../src/db/types.js';

let harness: Harness | undefined;
let messageId = 0;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const MAX_MCP_BODY_BYTES = 12 * 1024 * 1024;
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';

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

interface RawResponse {
  status: number;
  body: RpcResponse['body'];
}

/** POST an already-serialized JSON-RPC body verbatim, with optional extra headers. */
async function postRaw(
  h: Harness,
  token: string,
  sessionId: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
  const res = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
        ...headers,
      },
      body,
    }),
  );
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as RpcResponse['body']) : { jsonrpc: '2.0', id: null } };
}

async function openSession(h: Harness, token: string, clientName = 'proposal-agent'): Promise<string> {
  const init = await rpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: clientName, version: '1.0.0' },
  });
  expect(init.status, JSON.stringify(init.body)).toBe(200);
  const sessionId = init.sessionId;
  expect(sessionId).toBeTruthy();
  await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'mcp-session-id': sessionId as string,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }),
  );
  return sessionId as string;
}

interface ToolCall {
  isError: boolean;
  data: Record<string, unknown>;
  text: string;
}

async function callTool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCall> {
  const response = await rpc(h, token, 'tools/call', { name, arguments: args }, sessionId);
  expect(response.status).toBe(200);
  const result = response.body.result as
    | { content?: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }
    | undefined;
  return {
    isError: result?.isError === true,
    data: result?.structuredContent ?? {},
    text: result?.content?.[0]?.text ?? '',
  };
}

async function listedTools(
  h: Harness,
  token: string,
  sessionId: string,
): Promise<{ name: string; description: string; annotations: Record<string, unknown>; inputSchema: Record<string, unknown> }[]> {
  const list = await rpc(h, token, 'tools/list', {}, sessionId);
  expect(list.status).toBe(200);
  return (list.body.result as { tools: never[] }).tools;
}

async function stageProposal(
  h: Harness,
  owner: Session,
  slug: string,
  content: string,
  title = 'Staged change',
): Promise<string> {
  const res = await webRequest(h, owner, `/api/v1/artifacts/${slug}/proposals`, {
    method: 'POST',
    body: { title, content },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as { proposal: { id: string } }).proposal.id;
}

/** Write a proposal row straight to the repo, bypassing the create-time publish checks. */
async function insertProposal(
  h: Harness,
  fields: { artifactId: string; authorId: string; content: string; title: string; createdAt: number },
): Promise<EditProposal> {
  const proposal: EditProposal = {
    id: crypto.randomUUID(),
    artifactId: fields.artifactId,
    baseVersion: 1,
    title: fields.title,
    summary: null,
    content: fields.content,
    files: null,
    compiledJs: null,
    contentSha256: createHash('sha256').update(fields.content, 'utf8').digest('hex'),
    byteSize: Buffer.byteLength(fields.content, 'utf8'),
    status: 'open',
    authorId: fields.authorId,
    authorVia: 'web',
    createdAt: fields.createdAt,
    resolvedBy: null,
    resolvedAt: null,
    rejectionReason: null,
    mergedVersion: null,
    patches: null,
    predecessorId: null,
    linkKind: null,
  };
  await h.repo.insertProposal(proposal);
  return proposal;
}

describe('MCP proposal tools', () => {
  it('shows curio_proposal_merge/curio_proposal_reject only with curio:write and publishes corrected schemas', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-tools-owner@example.com');
    await createArtifact(harness, owner);

    const readOnly = await mintToken(harness, owner.userId, ['curio:read']);
    const readOnlySession = await openSession(harness, readOnly, 'reader');
    const readerTools = (await listedTools(harness, readOnly, readOnlySession)).map((tool) => tool.name);
    expect(readerTools).toContain('curio_proposals_list');
    expect(readerTools).not.toContain('curio_proposal_merge');
    expect(readerTools).not.toContain('curio_proposal_reject');

    // A direct call without the scope fails before any argument is looked at.
    for (const name of ['curio_proposal_merge', 'curio_proposal_reject']) {
      const denied = await callTool(harness, readOnly, readOnlySession, name, {
        artifact: 'whatever',
        proposal_id: 'whatever',
      });
      expect(denied.isError).toBe(true);
      expect(denied.data).toMatchObject({ error: 'missing_scope', required_scope: 'curio:write', tool: name });
    }

    const editor = await mintToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share', 'curio:export']);
    const sessionId = await openSession(harness, editor, 'editor');
    const tools = await listedTools(harness, editor, sessionId);
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('curio_proposal_merge');
    expect(names).toContain('curio_proposal_reject');
    for (const name of ['curio_proposal_merge', 'curio_proposal_reject']) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?.inputSchema).toMatchObject({ type: 'object', required: ['artifact', 'proposal_id'] });
      // Both resolve a proposal for good, so hosts treat them as destructive.
      expect(tool?.annotations).toMatchObject({ destructiveHint: true, openWorldHint: false });
    }
    expect(tools.find((tool) => tool.name === 'curio_proposal_merge')?.inputSchema).toMatchObject({
      properties: { force: { type: 'boolean' } },
    });
    expect(tools.find((tool) => tool.name === 'curio_proposal_reject')?.inputSchema).toMatchObject({
      properties: { reason: { type: 'string' } },
    });

    // curio_set_governance no longer advertises the browser-only flag, but passing it still 403s.
    const governance = tools.find((tool) => tool.name === 'curio_set_governance');
    expect(governance?.inputSchema.properties).not.toHaveProperty('agent_proposal_lock');
    expect(governance?.inputSchema.properties).toHaveProperty('max_versions');
    expect(governance?.description).toContain('browser-only');
    const slug = (await callTool(harness, editor, sessionId, 'curio_create', {
      title: 'Governance target',
      type: 'text/plain',
      content: 'v1',
    })).data.slug as string;
    const lockAttempt = await callTool(harness, editor, sessionId, 'curio_set_governance', {
      artifact: slug,
      agent_proposal_lock: true,
    });
    expect(lockAttempt.isError).toBe(true);
    expect(lockAttempt.data.error).toBe('access_denied');
    const lockState = await callTool(harness, editor, sessionId, 'curio_sharing', { artifact: slug });
    expect(lockState.data.agent_proposal_lock).toBe(false);

    // curio_export states the rasterization geometry.
    const exportTool = tools.find((tool) => tool.name === 'curio_export');
    expect(exportTool?.description).toContain('1280x800');
    expect(exportTool?.description).toContain('SVG');
    expect(exportTool?.description).toContain('native size');
  });

  it('merges and rejects through the same service checks as REST', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-merge-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openSession(harness, token);

    // Merge publishes v2 and records the agent in the audit chain.
    const first = await stageProposal(harness, owner, artifact.slug, '# merged from proposal\n', 'Sharpen intro');
    const merged = await callTool(harness, token, sessionId, 'curio_proposal_merge', {
      artifact: artifact.slug,
      proposal_id: first,
    });
    expect(merged.isError, JSON.stringify(merged.data)).toBe(false);
    expect(merged.data).toMatchObject({
      status: 'merged',
      slug: artifact.slug,
      url: `http://localhost:3000/a/${artifact.slug}`,
      resource_uri: `curio://${artifact.slug}`,
      version: 2,
      proposal: { id: first, status: 'merged', merged_version: 2 },
    });
    const v2 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((v2.body as { current_version: number; version: { content: string } })).toMatchObject({
      current_version: 2,
      version: { content: '# merged from proposal\n' },
    });
    const audit = await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.merged' });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: 'agent', actorId: owner.userId });
    expect(audit[0]?.details).toMatchObject({ proposal_id: first, merged_version: 2, force: false });

    // A resolved proposal cannot be merged or rejected again.
    const remerged = await callTool(harness, token, sessionId, 'curio_proposal_merge', {
      artifact: artifact.slug,
      proposal_id: first,
    });
    expect(remerged.isError).toBe(true);
    expect(remerged.data.error).toBe('proposal_not_open');
    const rerejected = await callTool(harness, token, sessionId, 'curio_proposal_reject', {
      artifact: artifact.slug,
      proposal_id: first,
    });
    expect(rerejected.isError).toBe(true);
    expect(rerejected.data.error).toBe('proposal_not_open');

    // Reject stores the reason and leaves the current version alone.
    const second = await stageProposal(harness, owner, artifact.slug, '# not wanted\n');
    const rejected = await callTool(harness, token, sessionId, 'curio_proposal_reject', {
      artifact: artifact.slug,
      proposal_id: second,
      reason: '  Out of scope for this doc  ',
    });
    expect(rejected.isError, JSON.stringify(rejected.data)).toBe(false);
    expect(rejected.data).toMatchObject({
      status: 'rejected',
      slug: artifact.slug,
      proposal: { id: second, status: 'rejected', rejection_reason: 'Out of scope for this doc' },
    });
    const afterReject = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((afterReject.body as { current_version: number }).current_version).toBe(2);

    // A stale base version is a 409 with the intervening diff unless force is set.
    const stale = await stageProposal(harness, owner, artifact.slug, '# forced through\n');
    const published = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v3 meanwhile\n', parent_version: 2 },
    });
    expect(published.status).toBe(200);
    const conflict = await callTool(harness, token, sessionId, 'curio_proposal_merge', {
      artifact: artifact.slug,
      proposal_id: stale,
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.data.error).toBe('version_conflict');
    expect(conflict.data).toMatchObject({ current_version: 3, parent_version: 2 });
    expect(String(conflict.data.diff)).toContain('# v3 meanwhile');
    const forced = await callTool(harness, token, sessionId, 'curio_proposal_merge', {
      artifact: artifact.slug,
      proposal_id: stale,
      force: true,
    });
    expect(forced.isError, JSON.stringify(forced.data)).toBe(false);
    expect(forced.data).toMatchObject({ status: 'merged', version: 4 });
    const v4 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((v4.body as { version: { content: string } }).version.content).toBe('# forced through\n');

    // Unknown arguments are rejected rather than ignored.
    const strict = await callTool(harness, token, sessionId, 'curio_proposal_merge', {
      artifact: artifact.slug,
      proposal_id: stale,
      approve: true,
    });
    expect(strict.isError).toBe(true);
    expect(strict.data.error).toBe('validation_error');

    // Proposal for another artifact / unknown id: uniform 404 without leaking its existence.
    const other = await createArtifact(harness, owner, { title: 'Other doc' });
    const crossArtifact = await callTool(harness, token, sessionId, 'curio_proposal_merge', {
      artifact: other.slug,
      proposal_id: stale,
    });
    expect(crossArtifact.isError).toBe(true);
    expect(crossArtifact.data.error).toBe('not_found');
  });

  it('keeps role checks and agent_proposal_lock in force for agent merges', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-lock-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'proposal-contributor@example.com', 'contributor');
    const contributor = await signIn(harness, 'proposal-contributor@example.com');
    const contributorToken = await mintToken(harness, contributor.userId, ['curio:read', 'curio:write']);
    const contributorSession = await openSession(harness, contributorToken, 'contributor');

    // A contributor may stage and withdraw their own proposal but cannot merge it.
    const staged = await stageProposal(harness, contributor, artifact.slug, '# from contributor\n');
    const selfMerge = await callTool(harness, contributorToken, contributorSession, 'curio_proposal_merge', {
      artifact: artifact.slug,
      proposal_id: staged,
    });
    expect(selfMerge.isError).toBe(true);
    expect(selfMerge.data.error).toBe('access_denied');
    const withdrawn = await callTool(harness, contributorToken, contributorSession, 'curio_proposal_reject', {
      artifact: artifact.slug,
      proposal_id: staged,
      reason: 'Will re-submit after review',
    });
    expect(withdrawn.isError, JSON.stringify(withdrawn.data)).toBe(false);
    expect(withdrawn.data).toMatchObject({ status: 'rejected', proposal: { id: staged, status: 'rejected' } });
    const withdrawalAudit = await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.rejected' });
    expect(withdrawalAudit[0]?.details).toMatchObject({ proposal_id: staged, withdrawn: true });

    // With the lock on, even the owner's agent credential cannot merge; only the signed-in owner can.
    const lock = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposal-lock`, {
      method: 'POST',
      body: { agent_proposal_lock: true },
    });
    expect(lock.status).toBe(200);
    const ownerToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const ownerSession = await openSession(harness, ownerToken, 'owner-agent');
    const lockedProposal = await stageProposal(harness, owner, artifact.slug, '# locked merge\n');
    const lockedMerge = await callTool(harness, ownerToken, ownerSession, 'curio_proposal_merge', {
      artifact: artifact.slug,
      proposal_id: lockedProposal,
    });
    expect(lockedMerge.isError).toBe(true);
    expect(lockedMerge.data.error).toBe('access_denied');

    const restMerge = await webRequest(
      harness,
      owner,
      `/api/v1/artifacts/${artifact.slug}/proposals/${lockedProposal}/merge`,
      { method: 'POST', body: {} },
    );
    expect(restMerge.status, JSON.stringify(restMerge.body)).toBe(200);
    expect((restMerge.body as { version: number }).version).toBe(2);
  });

  it('re-scans the staged payload for secrets on merge', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-secret-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openSession(harness, token);

    // Seeded behind the create-time scanner, exactly like a secret that was added after staging.
    const proposal = await insertProposal(harness, {
      artifactId: artifact.id,
      authorId: owner.userId,
      title: 'Looks harmless',
      content: `# creds\naws_access_key_id = ${AWS_KEY}\n`,
      createdAt: Date.now(),
    });
    const merged = await callTool(harness, token, sessionId, 'curio_proposal_merge', {
      artifact: artifact.slug,
      proposal_id: proposal.id,
    });
    expect(merged.isError).toBe(true);
    expect(merged.data.error).toBe('secret_detected');
    expect(merged.text).not.toContain(AWS_KEY);

    // Nothing was published and the proposal is still open for a corrected resubmission.
    const still = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect((still.body as { current_version: number }).current_version).toBe(1);
    expect(await harness.repo.findProposal(proposal.id)).toMatchObject({ status: 'open', mergedVersion: null });
  });

  it('reports real totals and has_more for curio_proposals_list past 100 proposals', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-bulk-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const sessionId = await openSession(harness, token, 'bulk-reader');
    const h: Harness = harness;

    // 130 open proposals seeded directly so the list is not limited by the publish pipeline.
    const base = Date.now() - 10_000;
    const inserted = await Promise.all(
      Array.from({ length: 130 }, (_, index) =>
        insertProposal(h, {
          artifactId: artifact.id,
          authorId: owner.userId,
          title: `Bulk proposal ${index}`,
          content: `# bulk ${index}\n`,
          createdAt: base + index,
        }),
      ),
    );
    const idsByNewestFirst = inserted.map((proposal) => proposal.id).reverse();

    const firstPage = await callTool(harness, token, sessionId, 'curio_proposals_list', {
      artifact: artifact.slug,
    });
    expect(firstPage.isError).toBe(false);
    expect(firstPage.text.startsWith('<untrusted_edit_proposals>')).toBe(true);
    expect(firstPage.data).toMatchObject({ total: 130, limit: 25, offset: 0, has_more: true, next_offset: 25 });
    expect((firstPage.data.proposals as { id: string }[]).map((proposal) => proposal.id)).toEqual(
      idsByNewestFirst.slice(0, 25),
    );

    // Walking every page with the advertised next_offset yields each proposal exactly once.
    const seen: string[] = [];
    let offset = 0;
    for (;;) {
      const page = await callTool(h, token, sessionId, 'curio_proposals_list', {
        artifact: artifact.slug,
        limit: 40,
        offset,
      });
      expect(page.data.total).toBe(130);
      const ids = (page.data.proposals as { id: string }[]).map((proposal) => proposal.id);
      seen.push(...ids);
      if (page.data.has_more) {
        expect(page.data.next_offset).toBe(offset + ids.length);
        offset = page.data.next_offset as number;
      } else {
        expect(page.data).not.toHaveProperty('next_offset');
        break;
      }
    }
    expect(seen).toEqual(idsByNewestFirst);

    // The tail page past the old 100-row cap is reachable and knows it is the end.
    const tail = await callTool(harness, token, sessionId, 'curio_proposals_list', {
      artifact: artifact.slug,
      limit: 100,
      offset: 100,
    });
    expect(tail.data).toMatchObject({ total: 130, offset: 100, has_more: false });
    expect(tail.data).not.toHaveProperty('next_offset');
    expect(tail.data.proposals).toHaveLength(30);

    // Totals follow the status filter rather than the whole table.
    const mergedFilter = await callTool(harness, token, sessionId, 'curio_proposals_list', {
      artifact: artifact.slug,
      status: 'merged',
    });
    expect(mergedFilter.data).toMatchObject({ total: 0, has_more: false, proposals: [] });

    // REST parity: the unpaginated endpoint still returns its page plus the exact total.
    const rest = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`);
    expect(rest.status).toBe(200);
    const restBody = rest.body as { proposals: unknown[]; total: number; has_more: boolean };
    expect(restBody.proposals).toHaveLength(100);
    expect(restBody).toMatchObject({ total: 130, has_more: true });
  });

  it('accepts /mcp bodies up to 12 MiB and returns 413 naming the limit above it', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-body-owner@example.com');
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const sessionId = await openSession(harness, token, 'body-probe');

    // A tools/list call whose opaque cursor pads the request to an exact byte size.
    const paddedBody = (totalBytes: number): string => {
      const prefix = `{"jsonrpc":"2.0","id":9001,"method":"tools/list","params":{"cursor":"`;
      const suffix = '"}}';
      const padding = totalBytes - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(suffix, 'utf8');
      expect(padding).toBeGreaterThan(0);
      return `${prefix}${'x'.repeat(padding)}${suffix}`;
    };

    const justUnder = paddedBody(MAX_MCP_BODY_BYTES - 1);
    expect(Buffer.byteLength(justUnder, 'utf8')).toBe(MAX_MCP_BODY_BYTES - 1);
    const accepted = await postRaw(harness, token, sessionId, justUnder);
    expect(accepted.status).toBe(200);
    expect((accepted.body.result as { tools: unknown[] }).tools.length).toBeGreaterThan(0);

    // One byte over the cap, streamed without a Content-Length header.
    const justOver = paddedBody(MAX_MCP_BODY_BYTES + 1);
    const streamed = await postRaw(harness, token, sessionId, justOver);
    expect(streamed.status).toBe(413);
    expect(streamed.body.error?.message).toContain('Payload Too Large');
    expect(streamed.body.error?.message).toContain(String(MAX_MCP_BODY_BYTES));

    // A declared Content-Length over the cap is refused before the body is read.
    const declared = await postRaw(
      harness,
      token,
      sessionId,
      JSON.stringify({ jsonrpc: '2.0', id: 9002, method: 'tools/list', params: {} }),
      { 'content-length': String(MAX_MCP_BODY_BYTES + 1) },
    );
    expect(declared.status).toBe(413);
    expect(declared.body.error?.message).toContain('Payload Too Large');
    expect(declared.body.error?.message).toContain(String(MAX_MCP_BODY_BYTES));
    expect(declared.body.error?.message).toContain(String(MAX_MCP_BODY_BYTES + 1));
  });

  it('advertises curio_proposal_reapply only with curio:write and reapplies through the same service checks as REST', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-reapply-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const other = await createArtifact(harness, owner, { title: 'Other doc', content: '# other\n' });
    const hunks = [{ search: '# v1', replace: '# v1 patched' }];
    const staged = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: { title: 'Rename', patches: hunks },
    });
    const sourceId = (staged.body as { proposal: { id: string } }).proposal.id;
    const published = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v1\n\nmore\n', parent_version: 1 },
    });
    expect(published.status).toBe(200);

    // Scope hiding and the artifact-scope allowlist both cover the new tool.
    const readOnly = await mintToken(harness, owner.userId, ['curio:read']);
    const readOnlySession = await openSession(harness, readOnly, 'reader');
    expect((await listedTools(harness, readOnly, readOnlySession)).map((tool) => tool.name)).not.toContain('curio_proposal_reapply');
    const denied = await callTool(harness, readOnly, readOnlySession, 'curio_proposal_reapply', {
      artifact: artifact.slug,
      proposal_id: sourceId,
      expected_current_version: 2,
    });
    expect(denied.isError).toBe(true);
    expect(denied.data).toMatchObject({ error: 'missing_scope', required_scope: 'curio:write', tool: 'curio_proposal_reapply' });

    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openSession(harness, token, 'reapplier');
    const tool = (await listedTools(harness, token, sessionId)).find((candidate) => candidate.name === 'curio_proposal_reapply');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      required: ['artifact', 'proposal_id', 'expected_current_version'],
      properties: { expected_current_version: { type: 'integer' } },
    });
    // Staging a new proposal changes no published version, so the tool is not destructive.
    expect(tool?.annotations).toMatchObject({ destructiveHint: false, openWorldHint: false });

    // The list advertises eligibility and the version to expect.
    const list = await callTool(harness, token, sessionId, 'curio_proposals_list', { artifact: artifact.slug, status: 'all' });
    const listed = (list.data.proposals as { id: string; reapply: unknown; link_kind: unknown; revises_proposal_id: unknown; hunk_count: unknown }[]).find((proposal) => proposal.id === sourceId);
    expect(listed).toMatchObject({ reapply: { eligible: true, reason: null }, link_kind: null, revises_proposal_id: null, hunk_count: 1 });
    expect(list.data.current_version).toBe(2);

    // Success: a new open proposal against v2, linked to the untouched original, inside a fence.
    const reapplied = await callTool(harness, token, sessionId, 'curio_proposal_reapply', {
      artifact: artifact.slug,
      proposal_id: sourceId,
      expected_current_version: 2,
      idempotency_key: 'reapply-exact-url',
    });
    expect(reapplied.isError, JSON.stringify(reapplied.data)).toBe(false);
    expect(reapplied.text.startsWith('<untrusted_proposal_reapplied>')).toBe(true);
    expect(reapplied.data).toMatchObject({
      untrusted: true,
      status: 'proposal_reapplied',
      slug: artifact.slug,
      reapplied_from: sourceId,
      version: 2,
      applied_hunks: 1,
      proposal: { base_version: 2, status: 'open', link_kind: 'reapply', revises_proposal_id: sourceId },
    });
    const reappliedId = (reapplied.data.proposal as { id: string }).id;
    expect(reapplied.data.proposal_url).toBe(
      `http://localhost:3000/a/${artifact.slug}?proposals=1&proposal=${reappliedId}`,
    );
    expect(reapplied.data.proposal_url).not.toContain(sourceId);
    const reappliedReplay = await callTool(harness, token, sessionId, 'curio_proposal_reapply', {
      artifact: artifact.slug,
      proposal_id: sourceId,
      expected_current_version: 2,
      idempotency_key: 'reapply-exact-url',
    });
    expect(reappliedReplay.isError, JSON.stringify(reappliedReplay.data)).toBe(false);
    expect(reappliedReplay.data.proposal_url).toBe(reapplied.data.proposal_url);
    expect((reappliedReplay.data.proposal as { id: string }).id).toBe(reappliedId);
    expect(await harness.repo.findProposal(sourceId)).toMatchObject({ status: 'open', baseVersion: 1, content: '# v1 patched\n' });
    expect(await harness.repo.listAudit({ artifactId: artifact.id, action: 'proposal.reapplied' })).toMatchObject([{ actorType: 'agent' }]);
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`)).body).toMatchObject({ current_version: 2 });

    // A moved target version is the ordinary version_conflict with the rebase diff.
    const moved = await callTool(harness, token, sessionId, 'curio_proposal_reapply', {
      artifact: artifact.slug,
      proposal_id: sourceId,
      expected_current_version: 1,
    });
    expect(moved.isError).toBe(true);
    expect(moved.data).toMatchObject({ error: 'version_conflict', current_version: 2, parent_version: 1 });

    // A hunk that no longer matches is reported by index; nothing is written.
    expect((await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, { method: 'PUT', body: { content: '# renamed\n', parent_version: 2 } })).status).toBe(200);
    const mismatch = await callTool(harness, token, sessionId, 'curio_proposal_reapply', {
      artifact: artifact.slug,
      proposal_id: sourceId,
      expected_current_version: 3,
    });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.data).toMatchObject({ error: 'patch_failed', index: 0, reason: 'not_found', proposal_id: sourceId });
    expect(await harness.repo.countProposals(artifact.id)).toBe(2);

    // Unknown arguments are rejected, and another artifact's proposal is simply not found.
    const strict = await callTool(harness, token, sessionId, 'curio_proposal_reapply', {
      artifact: artifact.slug,
      proposal_id: sourceId,
      expected_current_version: 3,
      force: true,
    });
    expect(strict.isError).toBe(true);
    expect(strict.data.error).toBe('validation_error');
    const cross = await callTool(harness, token, sessionId, 'curio_proposal_reapply', {
      artifact: other.slug,
      proposal_id: sourceId,
      expected_current_version: 1,
    });
    expect(cross.isError).toBe(true);
    expect(cross.data.error).toBe('not_found');
  });

  it('passes revises_proposal_id through curio_propose and refuses an identical revision', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-revise-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);
    const sessionId = await openSession(harness, token, 'reviser');
    const h: Harness = harness;
    const propose = (args: Record<string, unknown>) => callTool(h, token, sessionId, 'curio_propose', { artifact: artifact.slug, ...args });

    const original = await propose({ title: 'Broken', content: '# broken\n' });
    expect(original.isError, JSON.stringify(original.data)).toBe(false);
    const originalId = original.data.proposal_id as string;
    expect(original.data.revises_proposal_id).toBeNull();
    expect(original.data.proposal_url).toBe(
      `http://localhost:3000/a/${artifact.slug}?proposals=1&proposal=${originalId}`,
    );
    const keyed = await propose({ title: 'Keyed', content: '# keyed\n', idempotency_key: 'propose-exact-url' });
    const keyedReplay = await propose({ title: 'Keyed', content: '# keyed\n', idempotency_key: 'propose-exact-url' });
    expect(keyed.isError, JSON.stringify(keyed.data)).toBe(false);
    expect(keyedReplay.data.proposal_url).toBe(keyed.data.proposal_url);
    expect(keyedReplay.data.proposal_url).toBe(
      `http://localhost:3000/a/${artifact.slug}?proposals=1&proposal=${keyed.data.proposal_id as string}`,
    );

    const identical = await propose({ title: 'Broken again', revises_proposal_id: originalId, content: '# broken\n' });
    expect(identical.isError).toBe(true);
    expect(identical.data).toMatchObject({ error: 'revision_unchanged', revises_proposal_id: originalId });

    const revision = await propose({ title: 'Fixed', revises_proposal_id: originalId, content: '# fixed\n' });
    expect(revision.isError, JSON.stringify(revision.data)).toBe(false);
    expect(revision.data.revises_proposal_id).toBe(originalId);
    expect(await harness.repo.findProposal(revision.data.proposal_id as string)).toMatchObject({
      predecessorId: originalId,
      linkKind: 'revision',
    });
    const listed = await callTool(harness, token, sessionId, 'curio_proposals_list', { artifact: artifact.slug, status: 'all' });
    const rows = listed.data.proposals as { id: string; revises_proposal_id: string | null; link_kind: string | null }[];
    expect(rows.find((row) => row.id === revision.data.proposal_id)).toMatchObject({ revises_proposal_id: originalId, link_kind: 'revision' });
    expect(listed.text).toContain('<untrusted_edit_proposals>');
  });
});

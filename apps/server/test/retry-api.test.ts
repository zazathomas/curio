/**
 * REST and MCP transport contracts for optional 24-hour idempotency.
 *
 * The service suites prove the retry semantics; this suite proves both transports validate
 * the same bounded key schema, pass it to every implemented mutation family, and keep the
 * pre-idempotency (no-key) behavior unchanged. Invalid keys, mismatched payloads and replays
 * after revoked access must fail with the same actionable errors clients already handle.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, type Session } from './support.js';

let harness: Harness | undefined;
const tempDirs: string[] = [];

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Isolate export spool files and optionally relax agent sharing for a test. */
async function createApiHarness(env: Record<string, string> = {}): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'curio-retry-api-'));
  tempDirs.push(dir);
  harness = await createHarness({ env: { EXPORT_QUEUE_DIR: path.join(dir, 'exports'), ...env } });
  return harness;
}

function rest(
  h: Harness,
  session: Session,
  url: string,
  init: { method?: string; body?: unknown; key?: string; token?: string } = {},
): Promise<Awaited<ReturnType<typeof jsonRequest>>> {
  return jsonRequest(h.app, url, {
    method: init.method,
    headers: {
      ...(init.token ? { authorization: `Bearer ${init.token}` } : { cookie: `curio_session=${session.cookie}` }),
      origin: h.config.baseUrl,
      ...(init.key === undefined ? {} : { 'idempotency-key': init.key }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

async function count(h: Harness, query: ReturnType<typeof sql>): Promise<number> {
  const rows = await h.db.all<{ count: number | string }>(query);
  return Number(rows[0]?.count ?? 0);
}

const countArtifacts = (h: Harness): Promise<number> => count(h, sql`SELECT COUNT(*) AS count FROM artifacts`);
const countVersions = (h: Harness, artifactId: string): Promise<number> =>
  count(h, sql`SELECT COUNT(*) AS count FROM artifact_versions WHERE artifact_id = ${artifactId}`);
const countForks = (h: Harness, sourceId: string): Promise<number> =>
  count(h, sql`SELECT COUNT(*) AS count FROM artifacts WHERE forked_from = ${sourceId}`);

async function mailCount(h: Harness): Promise<number> {
  const messages = await h.curio.deps.email.listLocalMessages();
  return messages.filter((message) => message.kind === 'invitation').length;
}

describe('REST Idempotency-Key', () => {
  it('replays keyed creates and leaves unkeyed creates additive', async () => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'rest-create@example.com');
    const body = { title: 'REST create retry', type: 'text/markdown', content: '# one\n' };

    const first = await rest(h, owner, '/api/v1/artifacts', { method: 'POST', body, key: 'rest-create' });
    const replay = await rest(h, owner, '/api/v1/artifacts', { method: 'POST', body, key: 'rest-create' });
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect((replay.body as { slug: string }).slug).toBe((first.body as { slug: string }).slug);
    expect(await countArtifacts(h)).toBe(1);
    expect(await h.repo.listAudit({ action: 'artifact.created' })).toHaveLength(1);

    const unkeyedA = await rest(h, owner, '/api/v1/artifacts', { method: 'POST', body });
    const unkeyedB = await rest(h, owner, '/api/v1/artifacts', { method: 'POST', body });
    expect(unkeyedA.status).toBe(201);
    expect(unkeyedB.status).toBe(201);
    expect((unkeyedB.body as { slug: string }).slug).not.toBe((unkeyedA.body as { slug: string }).slug);
    expect(await countArtifacts(h)).toBe(3);
    expect(await h.repo.listAudit({ action: 'artifact.created' })).toHaveLength(3);
  });

  it('rejects empty and oversized keys before writing anything', async () => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'rest-bad-key@example.com');
    const body = { title: 'Never created', type: 'text/plain', content: 'x' };

    const empty = await rest(h, owner, '/api/v1/artifacts', { method: 'POST', body, key: '' });
    expect(empty.status).toBe(400);
    expect(empty.body).toMatchObject({ error: 'invalid_idempotency_key' });
    expect(String((empty.body as { message: string }).message)).toContain('omit the key');

    const oversized = await rest(h, owner, '/api/v1/artifacts', {
      method: 'POST',
      body,
      key: 'k'.repeat(256),
    });
    expect(oversized.status).toBe(400);
    expect(oversized.body).toMatchObject({ error: 'invalid_idempotency_key' });
    expect(String((oversized.body as { message: string }).message)).toContain('at most 255 characters (got 256)');
    expect(await countArtifacts(h)).toBe(0);
  });

  it('answers 409 when a key is reused with different input and keeps one mutation', async () => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'rest-mismatch@example.com');
    const first = await rest(h, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: { title: 'First', type: 'text/plain', content: 'x' },
      key: 'rest-mismatch',
    });
    expect(first.status).toBe(201);

    const mismatch = await rest(h, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: { title: 'Second', type: 'text/plain', content: 'x' },
      key: 'rest-mismatch',
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body).toMatchObject({ error: 'idempotency_mismatch' });
    expect(String((mismatch.body as { message: string }).message)).toContain('Retry with a new key');
    expect(await countArtifacts(h)).toBe(1);
  });

  it('deduplicates forks and denies a replay after source access is revoked', async () => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'rest-fork-owner@example.com');
    const source = await createArtifact(h, owner, { title: 'Fork source', content: '# source\n' });
    const forker = await signIn(h, 'rest-forker@example.com');
    await grant(h, source.id, forker.email, 'viewer');

    const first = await rest(h, forker, `/api/v1/artifacts/${source.slug}/fork`, {
      method: 'POST',
      body: { title: 'My fork' },
      key: 'rest-fork',
    });
    const replay = await rest(h, forker, `/api/v1/artifacts/${source.slug}/fork`, {
      method: 'POST',
      body: { title: 'My fork' },
      key: 'rest-fork',
    });
    expect(first.status).toBe(201);
    expect((replay.body as { slug: string }).slug).toBe((first.body as { slug: string }).slug);
    expect(await countForks(h, source.id)).toBe(1);
    expect(await h.repo.listAudit({ action: 'artifact.forked' })).toHaveLength(1);

    await h.repo.revokeGrant(source.id, forker.email, Date.now());
    const denied = await rest(h, forker, `/api/v1/artifacts/${source.slug}/fork`, {
      method: 'POST',
      body: { title: 'My fork' },
      key: 'rest-fork',
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: 'access_denied' });

    await grant(h, source.id, forker.email, 'viewer');
    const a = await rest(h, forker, `/api/v1/artifacts/${source.slug}/fork`, { method: 'POST', body: {} });
    const b = await rest(h, forker, `/api/v1/artifacts/${source.slug}/fork`, { method: 'POST', body: {} });
    expect((b.body as { slug: string }).slug).not.toBe((a.body as { slug: string }).slug);
    expect(await countForks(h, source.id)).toBe(3);
  });

  it('deduplicates comments and leaves unkeyed comments additive', async () => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'rest-comment-owner@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Comment target', content: '# target\n' });
    const commenter = await signIn(h, 'rest-commenter@example.com');
    await grant(h, artifact.id, commenter.email, 'contributor');
    const body = { body: 'Please review this.' };

    const first = await rest(h, commenter, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body,
      key: 'rest-comment',
    });
    const replay = await rest(h, commenter, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body,
      key: 'rest-comment',
    });
    expect(first.status).toBe(201);
    expect((replay.body as { comment: { id: string } }).comment.id).toBe(
      (first.body as { comment: { id: string } }).comment.id,
    );
    expect(await h.repo.listComments(artifact.id)).toHaveLength(1);
    expect(await h.repo.listAudit({ action: 'comment.created' })).toHaveLength(1);

    await rest(h, commenter, `/api/v1/artifacts/${artifact.slug}/comments`, { method: 'POST', body });
    await rest(h, commenter, `/api/v1/artifacts/${artifact.slug}/comments`, { method: 'POST', body });
    expect(await h.repo.listComments(artifact.id)).toHaveLength(3);
    expect(await h.repo.listAudit({ action: 'comment.created' })).toHaveLength(3);
  });

  it('deduplicates proposal creation and keyed merges', async () => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'rest-proposal-owner@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Proposal target', content: '# v1\n' });
    const input = { base_version: 1, title: 'Sharpen', content: '# proposed\n' };

    const first = await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: input,
      key: 'rest-proposal',
    });
    const replay = await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, {
      method: 'POST',
      body: input,
      key: 'rest-proposal',
    });
    expect(first.status).toBe(201);
    const proposalId = (first.body as { proposal: { id: string } }).proposal.id;
    expect((replay.body as { proposal: { id: string } }).proposal.id).toBe(proposalId);
    expect(await h.repo.countProposals(artifact.id)).toBe(1);
    expect(await h.repo.listAudit({ artifactId: artifact.id, action: 'proposal.created' })).toHaveLength(1);

    await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, { method: 'POST', body: input });
    await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/proposals`, { method: 'POST', body: input });
    expect(await h.repo.countProposals(artifact.id)).toBe(3);

    const merged = await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/merge`, {
      method: 'POST',
      body: {},
      key: 'rest-merge',
    });
    const mergedReplay = await rest(
      h,
      owner,
      `/api/v1/artifacts/${artifact.slug}/proposals/${proposalId}/merge`,
      { method: 'POST', body: {}, key: 'rest-merge' },
    );
    expect(merged.status).toBe(200);
    expect((mergedReplay.body as { version: number }).version).toBe((merged.body as { version: number }).version);
    expect(await countVersions(h, artifact.id)).toBe(2);
    expect(await h.repo.listAudit({ artifactId: artifact.id, action: 'proposal.merged' })).toHaveLength(1);
  });

  it('deduplicates keyed sharing mutations and keeps unkeyed invites additive', async () => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'rest-share-owner@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Share target', content: '# target\n' });
    const keyed = { emails: ['rest-keyed@example.com'], role: 'viewer' };

    const first = await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: keyed,
      key: 'rest-share',
    });
    const replay = await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: keyed,
      key: 'rest-share',
    });
    expect(first.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(await mailCount(h)).toBe(1);
    expect(await h.repo.countGrants(artifact.id)).toBe(1);
    expect(await h.repo.listAudit({ artifactId: artifact.id, action: 'share.invited' })).toHaveLength(1);

    await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['rest-first@example.com'], role: 'viewer' },
    });
    await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/share`, {
      method: 'POST',
      body: { emails: ['rest-second@example.com'], role: 'viewer' },
    });
    expect(await mailCount(h)).toBe(3);
    expect(await h.repo.countGrants(artifact.id)).toBe(3);

    const revoked = await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/revoke`, {
      method: 'POST',
      body: { emails: ['rest-first@example.com', 'rest-second@example.com'] },
      key: 'rest-revoke',
    });
    const revokeAudit = await h.repo.listAudit({ artifactId: artifact.id, action: 'share.revoked' });
    const revokedReplay = await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/revoke`, {
      method: 'POST',
      body: { emails: ['rest-first@example.com', 'rest-second@example.com'] },
      key: 'rest-revoke',
    });
    expect(revoked.status).toBe(200);
    expect(revokedReplay.body).toEqual(revoked.body);
    expect(await h.repo.listAudit({ artifactId: artifact.id, action: 'share.revoked' })).toHaveLength(
      revokeAudit.length,
    );
  });

  it('deduplicates keyed raw exports and leaves unkeyed exports additive', async () => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'rest-export@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Export target', content: '# exported\n' });
    const body = { format: 'raw' };

    const first = await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/export`, {
      method: 'POST',
      body,
      key: 'rest-export',
    });
    const replay = await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/export`, {
      method: 'POST',
      body,
      key: 'rest-export',
    });
    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replay.text).toBe(first.text);
    expect(await h.repo.listAudit({ artifactId: artifact.id, action: 'artifact.downloaded' })).toHaveLength(1);

    await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/export`, { method: 'POST', body });
    await rest(h, owner, `/api/v1/artifacts/${artifact.slug}/export`, { method: 'POST', body });
    expect(await h.repo.listAudit({ artifactId: artifact.id, action: 'artifact.downloaded' })).toHaveLength(3);
  });
});

/* ------------------------------- MCP transport ------------------------------- */

interface RpcBody {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function rpc(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<{ status: number; sessionId: string | null; body: RpcBody }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const response = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }),
    }),
  );
  const text = await response.text();
  return {
    status: response.status,
    sessionId: response.headers.get('mcp-session-id'),
    body: text ? (JSON.parse(text) as RpcBody) : {},
  };
}

async function openSession(h: Harness, token: string): Promise<string> {
  const init = await rpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'retry-api-test', version: '1.0.0' },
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

async function tool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const response = await rpc(h, token, 'tools/call', { name, arguments: args }, sessionId);
  const result = response.body.result as
    | { isError?: boolean; structuredContent?: Record<string, unknown> }
    | undefined;
  return { isError: result?.isError === true, data: result?.structuredContent ?? {} };
}

describe('MCP idempotency_key', () => {
  it.each(['REST', 'MCP'])('replays equivalent fork and proposal commands starting at %s', async (first) => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'cross-transport@example.com');
    const token = await mintToken(h, owner.userId, ['curio:read', 'curio:write']);
    const session = await openSession(h, token);
    const source = await createArtifact(h, owner);
    const { slug } = source;
    for (const operation of ['fork', 'proposals']) {
      const body = operation === 'fork' ? { title: 'Same fork' } : { title: 'Same proposal', base_version: 1, content: '# Proposed' };
      const invokeRest = async () => {
        const res = await rest(h, owner, '/api/v1/artifacts/' + slug + '/' + operation, { method: 'POST', key: operation, token, body });
        expect(res.status).toBe(201);
      };
      const invokeMcp = async (artifact: string) => {
        const result = await tool(h, token, session, operation === 'fork' ? 'curio_fork' : 'curio_propose', {
          artifact, ...body, idempotency_key: operation,
        });
        expect(result.isError, String(result.data.error)).toBe(false);
      };
      if (first === 'REST') await invokeRest();
      for (const ref of [slug, 'curio://' + slug, h.config.baseUrl + '/a/' + slug]) await invokeMcp(ref);
      if (first === 'MCP') await invokeRest();
    }
    expect(await countForks(h, source.id)).toBe(1);
    expect(await h.repo.listAudit({ artifactId: source.id, action: 'proposal.created' })).toHaveLength(1);
  });

  it('replays keyed creates, forks, comments and proposals while unkeyed calls stay additive', async () => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'mcp-retry-owner@example.com');
    const token = await mintToken(h, owner.userId, [
      'curio:read',
      'curio:write',
      'curio:share',
      'curio:comment',
      'curio:export',
    ]);
    const session = await openSession(h, token);

    const createArgs = { title: 'MCP create retry', type: 'text/markdown', content: '# one\n' };
    const created = await tool(h, token, session, 'curio_create', { ...createArgs, idempotency_key: 'mcp-create' });
    const createdReplay = await tool(h, token, session, 'curio_create', {
      ...createArgs,
      idempotency_key: 'mcp-create',
    });
    expect(created.isError).toBe(false);
    expect(createdReplay.data.slug).toBe(created.data.slug);
    expect(await countArtifacts(h)).toBe(1);

    const unkeyedA = await tool(h, token, session, 'curio_create', createArgs);
    const unkeyedB = await tool(h, token, session, 'curio_create', createArgs);
    expect(unkeyedB.data.slug).not.toBe(unkeyedA.data.slug);
    expect(await countArtifacts(h)).toBe(3);

    const slug = String(created.data.slug);
    const source = await h.repo.findArtifactBySlug(slug);
    const forkArgs = { artifact: slug, title: 'MCP fork' };
    const fork = await tool(h, token, session, 'curio_fork', { ...forkArgs, idempotency_key: 'mcp-fork' });
    const forkReplay = await tool(h, token, session, 'curio_fork', { ...forkArgs, idempotency_key: 'mcp-fork' });
    expect(forkReplay.data.slug).toBe(fork.data.slug);
    expect(await countForks(h, source!.id)).toBe(1);
    await tool(h, token, session, 'curio_fork', forkArgs);
    await tool(h, token, session, 'curio_fork', forkArgs);
    expect(await countForks(h, source!.id)).toBe(3);

    const commentArgs = { artifact: slug, body: 'MCP retry comment' };
    const comment = await tool(h, token, session, 'curio_comment_add', {
      ...commentArgs,
      idempotency_key: 'mcp-comment',
    });
    const commentReplay = await tool(h, token, session, 'curio_comment_add', {
      ...commentArgs,
      idempotency_key: 'mcp-comment',
    });
    expect((commentReplay.data.comment as { id: string }).id).toBe(
      (comment.data.comment as { id: string }).id,
    );
    expect(await h.repo.listComments(source!.id)).toHaveLength(1);
    await tool(h, token, session, 'curio_comment_add', commentArgs);
    await tool(h, token, session, 'curio_comment_add', commentArgs);
    expect(await h.repo.listComments(source!.id)).toHaveLength(3);

    const proposalArgs = { artifact: slug, base_version: 1, content: '# proposed\n' };
    const proposal = await tool(h, token, session, 'curio_propose', {
      ...proposalArgs,
      idempotency_key: 'mcp-proposal',
    });
    const proposalReplay = await tool(h, token, session, 'curio_propose', {
      ...proposalArgs,
      idempotency_key: 'mcp-proposal',
    });
    expect(proposalReplay.data.proposal_id).toBe(proposal.data.proposal_id);
    expect(await h.repo.countProposals(source!.id)).toBe(1);
    await tool(h, token, session, 'curio_propose', proposalArgs);
    await tool(h, token, session, 'curio_propose', proposalArgs);
    expect(await h.repo.countProposals(source!.id)).toBe(3);

    const merged = await tool(h, token, session, 'curio_proposal_merge', {
      artifact: slug,
      proposal_id: proposal.data.proposal_id,
      idempotency_key: 'mcp-merge',
    });
    const mergedReplay = await tool(h, token, session, 'curio_proposal_merge', {
      artifact: slug,
      proposal_id: proposal.data.proposal_id,
      idempotency_key: 'mcp-merge',
    });
    expect(merged.isError).toBe(false);
    expect(mergedReplay.data.version).toBe(merged.data.version);
    expect(await countVersions(h, source!.id)).toBe(2);
    expect(await h.repo.listAudit({ artifactId: source!.id, action: 'proposal.merged' })).toHaveLength(1);
  });

  it('rejects invalid and mismatched keys with actionable errors and no side effects', async () => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'mcp-bad-key@example.com');
    const token = await mintToken(h, owner.userId, ['curio:read', 'curio:write']);
    const session = await openSession(h, token);
    const base = { title: 'Never created', type: 'text/plain', content: 'x' };

    const invalid = await tool(h, token, session, 'curio_create', {
      ...base,
      idempotency_key: 'k'.repeat(256),
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.data).toMatchObject({ error: 'validation_error' });
    expect(String(invalid.data.message)).toContain('at most 255 characters (got 256)');

    const empty = await tool(h, token, session, 'curio_create', { ...base, idempotency_key: '   ' });
    expect(empty.isError).toBe(true);
    expect(String(empty.data.message)).toContain('cannot be empty');
    expect(await countArtifacts(h)).toBe(0);

    const first = await tool(h, token, session, 'curio_create', {
      ...base,
      title: 'First',
      idempotency_key: 'mcp-mismatch',
    });
    expect(first.isError).toBe(false);
    const mismatch = await tool(h, token, session, 'curio_create', {
      ...base,
      title: 'Second',
      idempotency_key: 'mcp-mismatch',
    });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.data).toMatchObject({ error: 'idempotency_mismatch' });
    expect(String(mismatch.data.message)).toContain('Retry with a new key');
    expect(await countArtifacts(h)).toBe(1);
  });

  it('deduplicates keyed share, revoke and export calls', async () => {
    const h = await createApiHarness({ POLICY_AGENT_SHARE_CONFIRMATION: 'off' });
    const owner = await signIn(h, 'mcp-share-owner@example.com');
    const token = await mintToken(h, owner.userId, ['curio:read', 'curio:write', 'curio:share', 'curio:export']);
    const session = await openSession(h, token);
    const created = await tool(h, token, session, 'curio_create', {
      title: 'MCP share target',
      type: 'text/markdown',
      content: '# target\n',
    });
    const slug = String(created.data.slug);
    const artifact = await h.repo.findArtifactBySlug(slug);

    const shareArgs = { artifact: slug, emails: ['mcp-keyed@example.com'], role: 'viewer' };
    const shared = await tool(h, token, session, 'curio_share', { ...shareArgs, idempotency_key: 'mcp-share' });
    const sharedReplay = await tool(h, token, session, 'curio_share', {
      ...shareArgs,
      idempotency_key: 'mcp-share',
    });
    expect(shared.isError).toBe(false);
    expect(sharedReplay.data).toEqual(shared.data);
    expect(await mailCount(h)).toBe(1);
    expect(await h.repo.countGrants(artifact!.id)).toBe(1);

    await tool(h, token, session, 'curio_share', {
      artifact: slug,
      emails: ['mcp-first@example.com'],
      role: 'viewer',
    });
    await tool(h, token, session, 'curio_share', {
      artifact: slug,
      emails: ['mcp-second@example.com'],
      role: 'viewer',
    });
    expect(await mailCount(h)).toBe(3);

    const revokeArgs = {
      artifact: slug,
      emails: ['mcp-first@example.com', 'mcp-second@example.com'],
    };
    const revoked = await tool(h, token, session, 'curio_revoke', {
      ...revokeArgs,
      idempotency_key: 'mcp-revoke',
    });
    const revokeAudit = await h.repo.listAudit({ artifactId: artifact!.id, action: 'share.revoked' });
    const revokedReplay = await tool(h, token, session, 'curio_revoke', {
      ...revokeArgs,
      idempotency_key: 'mcp-revoke',
    });
    expect(revokedReplay.data).toEqual(revoked.data);
    expect(await h.repo.listAudit({ artifactId: artifact!.id, action: 'share.revoked' })).toHaveLength(
      revokeAudit.length,
    );

    const exportArgs = { artifact: slug, format: 'raw' };
    const exported = await tool(h, token, session, 'curio_export', {
      ...exportArgs,
      idempotency_key: 'mcp-export',
    });
    const exportedReplay = await tool(h, token, session, 'curio_export', {
      ...exportArgs,
      idempotency_key: 'mcp-export',
    });
    expect(exported.isError).toBe(false);
    expect(exportedReplay.data).toEqual(exported.data);
    expect(await h.repo.listAudit({ artifactId: artifact!.id, action: 'artifact.downloaded' })).toHaveLength(1);
  });

  it('rejects keyed governance updates unless public is the only setting', async () => {
    const h = await createApiHarness({ POLICY_PUBLIC_LINKS: 'true' });
    const owner = await signIn(h, 'mcp-governance-key@example.com');
    const token = await mintToken(h, owner.userId, ['curio:read', 'curio:write', 'curio:share']);
    const session = await openSession(h, token);
    const created = await tool(h, token, session, 'curio_create', {
      title: 'Governance target',
      type: 'text/markdown',
      content: '# target\n',
    });
    const slug = String(created.data.slug);
    const before = await h.repo.findArtifactBySlug(slug);
    expect(before).toBeTruthy();

    const lockOnly = await tool(h, token, session, 'curio_set_governance', {
      artifact: slug,
      agent_share_lock: true,
      idempotency_key: 'governance-lock',
    });
    expect(lockOnly.isError).toBe(true);
    expect(lockOnly.data).toMatchObject({ error: 'idempotency_key_unsupported' });
    expect(String(lockOnly.data.message)).toContain('public is the sole governance setting');

    const maxVersionsOnly = await tool(h, token, session, 'curio_set_governance', {
      artifact: slug,
      max_versions: 2,
      idempotency_key: 'governance-max',
    });
    expect(maxVersionsOnly.isError).toBe(true);
    expect(maxVersionsOnly.data).toMatchObject({ error: 'idempotency_key_unsupported' });

    const mixed = await tool(h, token, session, 'curio_set_governance', {
      artifact: slug,
      public: true,
      agent_share_lock: true,
      idempotency_key: 'governance-mixed',
    });
    expect(mixed.isError).toBe(true);
    expect(mixed.data).toMatchObject({ error: 'idempotency_key_unsupported' });

    const after = await h.repo.findArtifactBySlug(slug);
    expect(after).toMatchObject({
      public: before!.public,
      agentShareLock: before!.agentShareLock,
      agentProposalLock: before!.agentProposalLock,
      forkingDisabled: before!.forkingDisabled,
      maxVersions: before!.maxVersions,
    });
    expect(await h.repo.listPendingActionsForUser(owner.userId)).toHaveLength(0);

    // Without a key the existing multi-setting behavior is unchanged.
    const unkeyed = await tool(h, token, session, 'curio_set_governance', {
      artifact: slug,
      public: false,
      agent_share_lock: true,
    });
    expect(unkeyed.isError).toBe(false);
    expect(unkeyed.data.agent_share_lock).toBe(true);

    // A keyed public-only update queues one confirmation and replays it without a second.
    const publicOnly = { artifact: slug, public: true, idempotency_key: 'governance-public' };
    const queued = await tool(h, token, session, 'curio_set_governance', publicOnly);
    const queuedReplay = await tool(h, token, session, 'curio_set_governance', publicOnly);
    expect(queued.isError).toBe(false);
    expect(queuedReplay.data).toEqual(queued.data);
    expect(queued.data.status).toBe('pending_confirmation');
    expect(await h.repo.listPendingActionsForUser(owner.userId)).toHaveLength(1);
    expect((await h.repo.findArtifactBySlug(slug))?.public).toBe(false);
  });

  it('denies a keyed replay after the caller loses comment access', async () => {
    const h = await createApiHarness();
    const owner = await signIn(h, 'mcp-revoked-owner@example.com');
    const contributor = await signIn(h, 'mcp-revoked-commenter@example.com');
    const artifact = await createArtifact(h, owner, { title: 'MCP revoked target', content: '# target\n' });
    await grant(h, artifact.id, contributor.email, 'contributor');
    const token = await mintToken(h, contributor.userId, ['curio:read', 'curio:comment']);
    const session = await openSession(h, token);
    const args = { artifact: artifact.slug, body: 'Kept once', idempotency_key: 'mcp-revoked-comment' };

    const first = await tool(h, token, session, 'curio_comment_add', args);
    expect(first.isError).toBe(false);
    await h.repo.revokeGrant(artifact.id, contributor.email, Date.now());

    const denied = await tool(h, token, session, 'curio_comment_add', args);
    expect(denied.isError).toBe(true);
    expect(denied.data).toMatchObject({ error: 'access_denied' });
    expect(await h.repo.listComments(artifact.id)).toHaveLength(1);
  });
});

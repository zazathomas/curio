/**
 * Milestone 10: per-artifact KV storage (ST-1..ST-6, RT-4, RT-5).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
let messageId = 0;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const STORAGE_ENV = { CAP_STORAGE: 'true' };

async function storageArtifact(
  h: Harness,
  owner: Session,
  extra: Record<string, unknown> = {},
): Promise<{ slug: string; id: string }> {
  return createArtifact(h, owner, {
    title: 'Tracker',
    type: 'text/html',
    content: '<p>tracker</p>',
    capabilities: ['storage'],
    storage_mode: 'shared',
    ...extra,
  });
}

async function setValue(
  h: Harness,
  session: Session,
  slug: string,
  key: string,
  value: unknown,
  extra: Record<string, unknown> = {},
): Promise<Awaited<ReturnType<typeof webRequest>>> {
  return webRequest(h, session, `/api/v1/artifacts/${slug}/storage/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: { value, ...extra },
  });
}

async function rpc(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<{ status: number; sessionId: string | null; body: { result?: Record<string, unknown> } }> {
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
    body: text ? (JSON.parse(text) as { result?: Record<string, unknown> }) : {},
  };
}

async function openSession(h: Harness, token: string): Promise<string> {
  const init = await rpc(h, token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'vitest', version: '1.0.0' },
  });
  return init.sessionId as string;
}

describe('storage limits (ST-2, ST-5)', () => {
  it('enforces the default 256 KiB per-value cap with an actionable error', async () => {
    harness = await createHarness({ env: STORAGE_ENV });
    const owner = await signIn(harness, 'quota-owner@example.com');
    const artifact = await storageArtifact(harness, owner);

    const ok = await setValue(harness, owner, artifact.slug, 'small', { visits: 1 });
    expect(ok.status).toBe(200);
    expect((ok.body as { record: { value: { visits: number } } }).record.value).toEqual({ visits: 1 });

    const big = 'x'.repeat(256 * 1024 + 10);
    const tooLarge = await setValue(harness, owner, artifact.slug, 'big', big);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body).toMatchObject({ error: 'storage_quota_exceeded', scope: 'value', limit: 256 * 1024 });
    expect(String((tooLarge.body as { message: string }).message)).toContain('exceeding');
  });

  it('enforces MAX_STORAGE_BYTES per namespace and returns 409 on stale if_updated_at', async () => {
    harness = await createHarness({ env: { ...STORAGE_ENV, MAX_STORAGE_BYTES: '2048' } });
    const owner = await signIn(harness, 'quota-bytes@example.com');
    const artifact = await storageArtifact(harness, owner);

    const first = await setValue(harness, owner, artifact.slug, 'a', 'x'.repeat(1200));
    expect(first.status).toBe(200);
    const overflow = await setValue(harness, owner, artifact.slug, 'b', 'x'.repeat(1200));
    expect(overflow.status).toBe(413);
    expect(overflow.body).toMatchObject({ error: 'storage_quota_exceeded', scope: 'bytes', limit: 2048 });

    // Rewriting the same key with a smaller value is allowed even when the namespace is full.
    const rewrite = await setValue(harness, owner, artifact.slug, 'a', 'short');
    expect(rewrite.status).toBe(200);

    const record = (await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/storage?key=a`)).body as {
      record: { updated_at: number; value: string };
    };
    const stale = await setValue(harness, owner, artifact.slug, 'a', 'newer', {
      if_updated_at: record.record.updated_at - 1,
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: 'storage_conflict', current_updated_at: record.record.updated_at });

    const fresh = await setValue(harness, owner, artifact.slug, 'a', 'newer', {
      if_updated_at: record.record.updated_at,
    });
    expect(fresh.status).toBe(200);
  });

  it('lists records by prefix and reports usage', async () => {
    harness = await createHarness({ env: STORAGE_ENV });
    const owner = await signIn(harness, 'list-owner@example.com');
    const artifact = await storageArtifact(harness, owner);
    await setValue(harness, owner, artifact.slug, 'todo:1', { done: false });
    await setValue(harness, owner, artifact.slug, 'todo:2', { done: true });
    await setValue(harness, owner, artifact.slug, 'note', 'hello');

    const list = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/storage?prefix=todo:`);
    expect(list.status).toBe(200);
    const body = list.body as { namespace: string; records: { key: string }[]; usage: { keys: number } };
    expect(body.namespace).toBe('shared');
    expect(body.records.map((record) => record.key)).toEqual(['todo:1', 'todo:2']);
    expect(body.usage.keys).toBe(3);

    const cleared = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/storage/clear`, {
      method: 'POST',
      body: {},
    });
    expect(cleared.status).toBe(200);
    expect((cleared.body as { cleared: number }).cleared).toBe(3);
  });
});

describe('storage key validation (AI-7 / QA-UX-01)', () => {
  it('names both the 256-character limit and the observed key length', async () => {
    harness = await createHarness({ env: STORAGE_ENV });
    const owner = await signIn(harness, 'key-limit@example.com');
    const artifact = await storageArtifact(harness, owner);

    const tooLong = 'k'.repeat(257);
    const rejected = await setValue(harness, owner, artifact.slug, tooLong, { ok: true });
    expect(rejected.status).toBe(400);
    const message = String((rejected.body as { message: string }).message);
    expect(message).toContain('257');
    expect(message).toContain('256');

    const slash = await setValue(harness, owner, artifact.slug, 'a/b', { ok: true });
    expect(slash.status).toBe(400);
    expect(String((slash.body as { message: string }).message)).toContain('256');

    const atLimit = await setValue(harness, owner, artifact.slug, 'k'.repeat(256), { ok: true });
    expect(atLimit.status).toBe(200);
  });
});

describe('storage authorization (ST-3, ST-4)', () => {
  it('lets viewers read but not write the shared namespace, and lets contributors write', async () => {
    harness = await createHarness({ env: STORAGE_ENV });
    const owner = await signIn(harness, 'role-owner@example.com');
    const viewer = await signIn(harness, 'role-viewer@example.com');
    const contributor = await signIn(harness, 'role-contributor@example.com');
    const artifact = await storageArtifact(harness, owner);
    await grant(harness, artifact.id, 'role-viewer@example.com', 'viewer');
    await grant(harness, artifact.id, 'role-contributor@example.com', 'contributor');
    await setValue(harness, owner, artifact.slug, 'k', { secret: 'value' });

    const viewerRead = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/storage?key=k`);
    expect(viewerRead.status).toBe(200);
    expect((viewerRead.body as { record: { value: unknown } }).record.value).toEqual({ secret: 'value' });

    const viewerWrite = await setValue(harness, viewer, artifact.slug, 'k2', 'nope');
    expect(viewerWrite.status).toBe(403);

    const contributorWrite = await setValue(harness, contributor, artifact.slug, 'k3', 'yes');
    expect(contributorWrite.status).toBe(200);

    // Only the owner may clear the shared namespace.
    const viewerClear = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/storage/clear`, {
      method: 'POST',
      body: {},
    });
    expect(viewerClear.status).toBe(403);
    const contributorClear = await webRequest(
      harness,
      contributor,
      `/api/v1/artifacts/${artifact.slug}/storage/clear`,
      { method: 'POST', body: {} },
    );
    expect(contributorClear.status).toBe(403);
  });

  it('isolates personal namespaces per user id and lets each user clear only their own', async () => {
    harness = await createHarness({ env: STORAGE_ENV });
    const owner = await signIn(harness, 'personal-owner@example.com');
    const other = await signIn(harness, 'personal-other@example.com');
    const artifact = await storageArtifact(harness, owner, { storage_mode: 'personal' });
    await grant(harness, artifact.id, 'personal-other@example.com', 'viewer');

    const mine = await setValue(harness, owner, artifact.slug, 'greeting', 'owner-value');
    expect(mine.status).toBe(200);
    const theirs = await setValue(harness, other, artifact.slug, 'greeting', 'other-value');
    expect(theirs.status).toBe(200);

    const ownerRead = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/storage?key=greeting`);
    expect((ownerRead.body as { record: { value: string } }).record.value).toBe('owner-value');
    const otherRead = await webRequest(harness, other, `/api/v1/artifacts/${artifact.slug}/storage?key=greeting`);
    expect((otherRead.body as { record: { value: string } }).record.value).toBe('other-value');

    // Personal records are stored under the user id, so aliases cannot fork the namespace.
    const rows = await harness.db.all<{ owner_id: string }>(
      (await import('drizzle-orm')).sql`SELECT owner_id FROM artifact_storage WHERE artifact_id = ${artifact.id}`,
    );
    expect(rows.map((row) => row.owner_id).sort()).toEqual([owner.userId, other.userId].sort());

    const cleared = await webRequest(harness, other, `/api/v1/artifacts/${artifact.slug}/storage/clear`, {
      method: 'POST',
      body: {},
    });
    expect(cleared.status).toBe(200);
    expect((cleared.body as { cleared: number }).cleared).toBe(1);
    const stillMine = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/storage?key=greeting`);
    expect(stillMine.status).toBe(200);
    const gone = await webRequest(harness, other, `/api/v1/artifacts/${artifact.slug}/storage?key=greeting`);
    expect(gone.status).toBe(404);
  });

  it('refuses anonymous public-link visitors with sign_in_required', async () => {
    harness = await createHarness({ env: { ...STORAGE_ENV, POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'anon-owner@example.com');
    const artifact = await storageArtifact(harness, owner);
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });

    const anonymous = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/storage?key=anything`);
    expect(anonymous.status).toBe(403);
    expect(anonymous.body).toMatchObject({ error: 'sign_in_required' });
  });

  it('blocks artifacts that do not declare storage, and honors the CAP_STORAGE policy toggle', async () => {
    harness = await createHarness({ env: { CAP_STORAGE: 'false' } });
    const owner = await signIn(harness, 'cap-owner@example.com');
    const declared = await createArtifact(harness, owner, {
      type: 'text/html',
      content: '<p>x</p>',
    });
    const res = await webRequest(harness, owner, `/api/v1/artifacts/${declared.slug}/storage?key=a`);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'capability_blocked', capability: 'storage' });

    // Declaring the capability is refused while the operator policy is off.
    const refused = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
      body: JSON.stringify({
        title: 'Wants storage',
        type: 'text/html',
        content: '<p>x</p>',
        capabilities: ['storage'],
        storage_mode: 'shared',
      }),
    });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ error: 'capability_blocked', capability: 'storage' });
  });
});

describe('agent storage access (ST-6, RT-5)', () => {
  it('hides curio_storage_write from default tokens, writes with the opt-in scope, and fences reads', async () => {
    harness = await createHarness({ env: STORAGE_ENV });
    const owner = await signIn(harness, 'agent-storage@example.com');
    const artifact = await storageArtifact(harness, owner);

    const defaultToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:export']);
    const defaultSession = await openSession(harness, defaultToken);
    const defaultList = await rpc(harness, defaultToken, 'tools/list', {}, defaultSession);
    const defaultTools = ((defaultList.body.result?.tools ?? []) as { name: string }[]).map((tool) => tool.name);
    expect(defaultTools).toContain('curio_storage_read');
    expect(defaultTools).not.toContain('curio_storage_write');

    const writeToken = await mintToken(harness, owner.userId, ['curio:read', 'curio:storage_write']);
    const writeSession = await openSession(harness, writeToken);
    const write = await rpc(
      harness,
      writeToken,
      'tools/call',
      {
        name: 'curio_storage_write',
        arguments: { artifact: artifact.slug, op: 'set', key: 'tracker', value: { visits: 3 } },
      },
      writeSession,
    );
    const writeResult = write.body.result as { structuredContent: { record: { value: { visits: number } } } };
    expect(writeResult.structuredContent.record.value).toEqual({ visits: 3 });

    const audits = await harness.repo.listAudit({ artifactId: artifact.id, action: 'storage.created' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ key: 'tracker', namespace: 'shared' });
    // Never log the value itself.
    expect(JSON.stringify(audits[0]?.details)).not.toContain('visits');

    const read = await rpc(
      harness,
      writeToken,
      'tools/call',
      { name: 'curio_storage_read', arguments: { artifact: artifact.slug, key: 'tracker' } },
      writeSession,
    );
    const readResult = read.body.result as {
      content: { text: string }[];
      structuredContent: { untrusted: boolean; records: { value: { visits: number } }[] };
    };
    expect(readResult.content[0]?.text).toContain('<untrusted_artifact_storage>');
    expect(readResult.content[0]?.text).toContain('</untrusted_artifact_storage>');
    expect(readResult.content[0]?.text).toContain('visits');
    expect(readResult.structuredContent.untrusted).toBe(true);

    const del = await rpc(
      harness,
      writeToken,
      'tools/call',
      { name: 'curio_storage_write', arguments: { artifact: artifact.slug, op: 'delete', key: 'tracker' } },
      writeSession,
    );
    const delResult = del.body.result as { structuredContent: { deleted: boolean } };
    expect(delResult.structuredContent.deleted).toBe(true);
  });

  it('queues adding the storage capability to a shared artifact for human approval (RT-5)', async () => {
    harness = await createHarness({ env: STORAGE_ENV });
    const owner = await signIn(harness, 'rt5-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# shared\n' });
    await grant(harness, artifact.id, 'rt5-grantee@example.com', 'viewer');
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const update = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    expect(update.status).toBe(200);

    const response = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        capabilities: ['storage'],
        parent_version: 2,
        content: '<p>tracker</p>',
      }),
    });
    expect(response.status).toBe(200);
    const body = response.body as { pending_confirmation?: boolean; confirmation_id?: string };
    expect(body.pending_confirmation).toBe(true);
    const fresh = await harness.repo.findArtifactBySlug(artifact.slug);
    expect(fresh?.capabilities).toEqual([]);
    const pending = await harness.repo.listPendingActionsForUser(owner.userId);
    expect(pending[0]?.kind).toBe('capability');
  });
});

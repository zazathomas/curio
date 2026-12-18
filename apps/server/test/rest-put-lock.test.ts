/**
 * REST write contracts on `/api/v1/artifacts`:
 * - PUT requires the `parent_version` optimistic lock (400 `missing_parent_version`,
 *   409 `version_conflict` with a diff when stale).
 * - PATCH is either hunk-based (mints a version) or metadata-only (title/description/icon,
 *   never mints a version, audit logged, legal hold respected) — never both.
 * - GET rejects malformed cursors and unknown query parameters instead of ignoring them.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';
import type { Actor } from '../src/context.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

function putPath(slug: string): string {
  return `/api/v1/artifacts/${slug}`;
}

/** Direct service caller (refresh schedules, confirmation replays) bypassing the REST schema. */
function actorFor(session: Session): Actor {
  return {
    kind: 'human',
    userId: session.userId,
    email: session.email,
    user: null,
    scopes: [],
    artifactScope: null,
    tokenId: null,
    tokenName: null,
    sessionId: null,
    clientSessionId: null,
    clientName: 'web',
    via: 'web',
    ip: '127.0.0.1',
    userAgent: 'vitest',
  };
}

async function currentVersion(slug: string): Promise<number> {
  const row = await harness!.repo.findArtifactBySlug(slug);
  return row!.currentVersion;
}

describe('PUT /api/v1/artifacts/:slug requires the parent_version lock', () => {
  it('rejects a PUT without parent_version with 400 missing_parent_version and writes nothing', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'lock-owner@example.com');
    const { slug, id } = await createArtifact(harness, owner, { title: 'Locked doc', content: '# v1\n' });

    for (const body of [{ content: '# v2\n' }, { title: 'Renamed' }, {}]) {
      const res = await webRequest(harness, owner, putPath(slug), { method: 'PUT', body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body).toMatchObject({ error: 'missing_parent_version' });
      expect((res.body as { message: string }).message).toMatch(/parent_version/);
    }
    // A malformed JSON body is reported the same way rather than crashing.
    const broken = await webRequest(harness, owner, putPath(slug), { method: 'PUT', body: undefined });
    expect(broken.status).toBe(400);
    expect(broken.body).toMatchObject({ error: 'missing_parent_version' });

    expect(await currentVersion(slug)).toBe(1);
    expect(await harness.repo.countVersions(id)).toBe(1);
    expect(await harness.repo.listAudit({ artifactId: id, action: 'artifact.updated' })).toHaveLength(0);
  });

  it('answers a stale parent_version with 409 version_conflict carrying current_version and a diff', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'stale-owner@example.com');
    const { slug } = await createArtifact(harness, owner, { title: 'Stale doc', content: '# v1\n' });

    const second = await webRequest(harness, owner, putPath(slug), {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    expect(second.status, JSON.stringify(second.body)).toBe(200);

    const stale = await webRequest(harness, owner, putPath(slug), {
      method: 'PUT',
      body: { content: '# v3 from v1\n', parent_version: 1 },
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: 'version_conflict', current_version: 2, parent_version: 1 });
    const diff = (stale.body as { diff: string }).diff;
    expect(diff).toContain('-# v1');
    expect(diff).toContain('+# v2');

    const fresh = await webRequest(harness, owner, putPath(slug), {
      method: 'PUT',
      body: { content: '# v3\n', parent_version: 2 },
    });
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
    expect(fresh.body).toMatchObject({ version: 3 });
  });

  it('applies the same guard inside the service for callers that bypass the REST schema', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'service-owner@example.com');
    const { slug, id } = await createArtifact(harness, owner, { content: '# v1\n' });

    await expect(
      harness.curio.deps.artifacts.update(actorFor(owner), slug, { content: '# v2\n' }),
    ).rejects.toMatchObject({ status: 400, code: 'missing_parent_version' });
    expect(await harness.repo.countVersions(id)).toBe(1);
    expect((await harness.repo.findArtifactBySlug(slug))!.title).toBe('Regression doc');
  });

  it('applies the same contract to agent credentials, with scope enforcement ahead of body validation', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'agent-owner@example.com');
    const { slug } = await createArtifact(harness, owner, { content: '# v1\n' });
    const writer = await mintToken(harness, owner.userId, ['curio:write']);
    const readOnly = await mintToken(harness, owner.userId, ['curio:read']);

    const missing = await agentRequest(harness, writer, putPath(slug), { method: 'PUT', body: { content: '# v2\n' } });
    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({ error: 'missing_parent_version' });

    // AC-5: a read-only credential is refused before its body is even looked at.
    const denied = await agentRequest(harness, readOnly, putPath(slug), { method: 'PUT', body: { content: '# v2\n' } });
    expect(denied.status).toBe(403);
    expect(await currentVersion(slug)).toBe(1);
  });
});

describe('PATCH /api/v1/artifacts/:slug metadata-only updates', () => {
  it('updates title/description/icon without minting a version and records an audit entry', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'meta-owner@example.com');
    const { slug, id } = await createArtifact(harness, owner, { title: 'Draft', content: '# v1\n' });

    const res = await webRequest(harness, owner, putPath(slug), {
      method: 'PATCH',
      body: { title: 'Runbook', description: 'How to deploy', icon: '🚀', change_note: 'tidy up' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      slug,
      version: 1,
      title: 'Runbook',
      description: 'How to deploy',
      icon: '🚀',
      applied_hunks: 0,
      metadata_updated: true,
      change_note: 'tidy up',
    });
    expect(res.body).not.toHaveProperty('no_op');

    const view = await webRequest(harness, owner, putPath(slug));
    expect(view.body).toMatchObject({
      title: 'Runbook',
      description: 'How to deploy',
      icon: '🚀',
      current_version: 1,
      version: { version: 1, title: 'Draft' },
    });
    expect(await harness.repo.countVersions(id)).toBe(1);

    const audit = await harness.repo.listAudit({ artifactId: id, action: 'artifact.metadata_updated' });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toMatchObject({
      slug,
      fields: ['title', 'description', 'icon'],
      version: 1,
      legal_hold: false,
      change_note: 'tidy up',
    });
    expect(await harness.repo.listAudit({ artifactId: id, action: 'artifact.patched' })).toHaveLength(0);
  });

  it('clears description and icon with null and reports no_op when nothing changes', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'null-owner@example.com');
    const { slug, id } = await createArtifact(harness, owner, {
      title: 'Described',
      description: 'old text',
      icon: '📌',
      content: '# v1\n',
    });

    const cleared = await webRequest(harness, owner, putPath(slug), {
      method: 'PATCH',
      body: { description: null, icon: null },
    });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body).toMatchObject({ description: null, icon: null, version: 1, metadata_updated: true });

    const unchanged = await webRequest(harness, owner, putPath(slug), {
      method: 'PATCH',
      body: { title: 'Described' },
    });
    expect(unchanged.status).toBe(200);
    expect(unchanged.body).toMatchObject({ no_op: true, version: 1, metadata_updated: true });
    // Only the first (real) edit is audited.
    expect(await harness.repo.listAudit({ artifactId: id, action: 'artifact.metadata_updated' })).toHaveLength(1);
    expect(await harness.repo.countVersions(id)).toBe(1);
  });

  it('honours a supplied parent_version as a lock but does not require one', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'lock-meta-owner@example.com');
    const { slug } = await createArtifact(harness, owner, { content: '# v1\n' });
    await webRequest(harness, owner, putPath(slug), {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });

    const stale = await webRequest(harness, owner, putPath(slug), {
      method: 'PATCH',
      body: { title: 'Stale rename', parent_version: 1 },
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: 'version_conflict', current_version: 2, parent_version: 1 });

    const current = await webRequest(harness, owner, putPath(slug), {
      method: 'PATCH',
      body: { title: 'Fresh rename', parent_version: 2 },
    });
    expect(current.status, JSON.stringify(current.body)).toBe(200);
    expect(current.body).toMatchObject({ title: 'Fresh rename', version: 2 });
  });

  it('requires edit permission like hunk patches', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'perm-owner@example.com');
    const viewer = await signIn(harness, 'perm-viewer@example.com');
    const { slug, id } = await createArtifact(harness, owner, { title: 'Private', content: '# v1\n' });
    await grant(harness, id, viewer.email, 'viewer');

    const denied = await webRequest(harness, viewer, putPath(slug), { method: 'PATCH', body: { title: 'Nope' } });
    expect(denied.status).toBe(403);
    expect((await harness.repo.findArtifactBySlug(slug))!.title).toBe('Private');
  });

  it('respects legal hold: edits metadata without touching versions and records the hold', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'ops@example.com' } });
    const ops = await signIn(harness, 'ops@example.com');
    const owner = await signIn(harness, 'held-owner@example.com');
    const { slug, id } = await createArtifact(harness, owner, { title: 'Held', content: '# v1\n' });
    const hold = await webRequest(harness, ops, `/api/v1/admin/artifacts/${slug}/legal-hold`, {
      method: 'POST',
      body: { held: true, reason: 'dispute' },
    });
    expect(hold.status, JSON.stringify(hold.body)).toBe(200);

    const res = await webRequest(harness, owner, putPath(slug), { method: 'PATCH', body: { title: 'Held (renamed)' } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ title: 'Held (renamed)', version: 1 });
    expect(await harness.repo.countVersions(id)).toBe(1);
    expect((await harness.repo.findArtifactBySlug(slug))!.legalHold).toBe(true);
    const audit = await harness.repo.listAudit({ artifactId: id, action: 'artifact.metadata_updated' });
    expect(audit[0]?.details).toMatchObject({ fields: ['title'], legal_hold: true });
  });

  it('rejects requests that mix hunks with metadata, supply neither, or version fields without hunks', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'shape-owner@example.com');
    const { slug, id } = await createArtifact(harness, owner, { content: '# v1\n' });

    const cases: { body: Record<string, unknown>; path: string }[] = [
      {
        body: { parent_version: 1, patches: [{ search: '# v1', replace: '# v2' }], title: 'Both' },
        path: 'patches',
      },
      { body: { parent_version: 1 }, path: 'patches' },
      { body: {}, path: 'patches' },
      { body: { capabilities: ['downloads'] }, path: 'capabilities' },
      { body: { parent_version: 1, patches: [{ search: '# v1', replace: '# v2' }] }, path: '' },
    ];
    for (const { body, path } of cases) {
      const res = await webRequest(harness, owner, putPath(slug), { method: 'PATCH', body });
      if (path === '') {
        // Control: hunks alone are valid and bump the version.
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body).toMatchObject({ version: 2, applied_hunks: 1 });
        expect(res.body).not.toHaveProperty('metadata_updated');
        continue;
      }
      expect(res.status, JSON.stringify(body)).toBe(400);
      const payload = res.body as { error: string; issues: { path: string }[] };
      expect(payload.error).toBe('invalid_request');
      expect(payload.issues.some((issue) => issue.path === path)).toBe(true);
    }
    expect(await harness.repo.countVersions(id)).toBe(2);
    expect(await harness.repo.listAudit({ artifactId: id, action: 'artifact.metadata_updated' })).toHaveLength(0);
  });
});

describe('GET /api/v1/artifacts list query is strict', () => {
  it('rejects a malformed cursor and unknown parameters with 400', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'list-owner@example.com');
    await createArtifact(harness, owner, { content: '# a\n' });

    const badCursor = await webRequest(harness, owner, '/api/v1/artifacts?cursor=!!!');
    expect(badCursor.status).toBe(400);
    expect(badCursor.body).toMatchObject({ error: 'invalid_request' });

    // Well-formed base64url that does not decode to a cursor is refused by the service
    // instead of silently returning the first page.
    const garbage = await webRequest(harness, owner, `/api/v1/artifacts?cursor=${Buffer.from('not json').toString('base64url')}`);
    expect(garbage.status).toBe(400);
    expect(garbage.body).toMatchObject({ error: 'invalid_request' });
    expect((garbage.body as { message: string }).message).toMatch(/cursor/);

    const unknown = await webRequest(harness, owner, '/api/v1/artifacts?sort=bogus');
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({
      error: 'invalid_request',
      issues: [expect.objectContaining({ path: 'sort', message: expect.stringContaining('bogus') })],
    });
  });

  it('still pages with a server-issued cursor', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'paging-owner@example.com');
    await createArtifact(harness, owner, { title: 'first', content: '# 1\n' });
    await createArtifact(harness, owner, { title: 'second', content: '# 2\n' });

    const page1 = await webRequest(harness, owner, '/api/v1/artifacts?scope=mine&limit=1');
    expect(page1.status).toBe(200);
    const cursor = (page1.body as { next_cursor: string | null }).next_cursor;
    expect(cursor).toBeTruthy();

    const page2 = await webRequest(harness, owner, `/api/v1/artifacts?scope=mine&limit=1&cursor=${cursor}`);
    expect(page2.status, JSON.stringify(page2.body)).toBe(200);
    const slugs = (page2.body as { artifacts: { slug: string }[] }).artifacts.map((a) => a.slug);
    expect(slugs).toHaveLength(1);
    expect(slugs[0]).not.toBe((page1.body as { artifacts: { slug: string }[] }).artifacts[0]!.slug);
  });
});

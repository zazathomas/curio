/**
 * UI-backing server hot paths: workspace nav counts, metadata-only conditional reads,
 * batched group lookup, page-scoped starred lookups, and the cached SPA shell.
 */

import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest } from './support.js';
import type { Actor } from '../src/context.js';
import { groupIdsForActor } from '../src/services/sharing.js';

let harness: Harness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (harness) await harness.close();
  harness = undefined;
});

async function addGroup(h: Harness, name: string, memberIds: string[]): Promise<string> {
  const groupId = crypto.randomUUID();
  await h.repo.insertGroup({
    id: groupId,
    name,
    externalId: null,
    source: 'local',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  for (const userId of memberIds) {
    await h.repo.addGroupMember({ groupId, userId, addedAt: Date.now() });
  }
  return groupId;
}

/** Queue one HL-2 confirmation for its requester and return the pending action id. */
async function queueConfirmation(
  h: Harness,
  token: string,
  title: string,
): Promise<{ artifactId: string; id: string }> {
  const created = await agentRequest(h, token, '/api/v1/artifacts', {
    method: 'POST',
    body: { title, type: 'text/markdown', content: '# gate\n' },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const slug = String((created.body as { slug: string }).slug);
  const share = await agentRequest(h, token, `/api/v1/artifacts/${slug}/share`, {
    method: 'POST',
    body: { emails: ['gate-reader@example.com'], role: 'viewer' },
  });
  expect(share.status, JSON.stringify(share.body)).toBe(200);
  const pending = (share.body as { pending?: { id: string } }).pending;
  expect(pending?.id).toBeTruthy();
  const artifact = (await h.repo.findArtifactBySlug(slug))!;
  return { artifactId: artifact.id, id: pending!.id };
}

describe('GET /api/v1/workspace/counts', () => {
  it('requires authentication, is no-store, and matches list/inbox/confirmation semantics', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'counts-owner@example.com');
    const member = await signIn(h, 'counts-member@example.com');

    // Owner-only artifacts: plain, starred, workspace template, and an expired-but-held one.
    await createArtifact(h, owner, { title: 'Owned plain' });
    const starred = await createArtifact(h, owner, { title: 'Owned starred' });
    const star = await webRequest(h, owner, `/api/v1/artifacts/${starred.slug}/star`, { method: 'POST' });
    expect(star.status).toBe(200);
    const template = await createArtifact(h, owner, { title: 'Owned template' });
    const marked = await webRequest(h, owner, `/api/v1/artifacts/${template.slug}/template`, {
      method: 'POST',
      body: { is_template: true, visibility: 'workspace' },
    });
    expect(marked.status).toBe(200);
    const held = await createArtifact(h, owner, { title: 'Expired legal hold' });
    await h.repo.query.run(sql`UPDATE artifacts SET expires_at = ${Date.now() - 1_000} WHERE id = ${held.id}`);
    await h.repo.setArtifactLegalHold(held.id, true, 'Litigation hold', Date.now());

    // Shared with the member via a direct email grant, a folder grant, and a group grant.
    const direct = await createArtifact(h, owner, { title: 'Direct shared' });
    await grant(h, direct.id, member.email, 'viewer');

    const folderArtifact = await createArtifact(h, owner, { title: 'Folder shared' });
    const folderRes = await webRequest(h, owner, '/api/v1/folders', {
      method: 'POST',
      body: { name: 'Counts folder' },
    });
    expect(folderRes.status, JSON.stringify(folderRes.body)).toBe(201);
    const folderId = (folderRes.body as { folder: { id: string } }).folder.id;
    const moved = await webRequest(h, owner, `/api/v1/artifacts/${folderArtifact.slug}/folder`, {
      method: 'PATCH',
      body: { folder_id: folderId },
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    await h.repo.upsertFolderGrant({
      id: crypto.randomUUID(),
      folderId,
      principalKind: 'email',
      principal: member.email,
      role: 'viewer',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      expiresAt: null,
    });

    const groupArtifact = await createArtifact(h, owner, { title: 'Group shared' });
    const groupId = await addGroup(h, 'counts-team', [member.userId]);
    await h.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: groupArtifact.id,
      folderId: null,
      principalKind: 'group',
      principal: groupId,
      role: 'viewer',
      status: 'active',
      invitedBy: null,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });

    const unauth = await jsonRequest(h.app, '/api/v1/workspace/counts');
    expect(unauth.status).toBe(401);

    const before = await webRequest(h, owner, '/api/v1/workspace/counts');
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.headers.get('cache-control')).toBe('no-store');
    expect(before.body).toEqual({
      all: 7,
      starred: 1,
      templates: 1,
      shared: 0,
      review: 0,
      pending_confirmations: 0,
    });

    const memberBefore = await webRequest(h, member, '/api/v1/workspace/counts');
    expect(memberBefore.status, JSON.stringify(memberBefore.body)).toBe(200);
    expect(memberBefore.body).toEqual({
      all: 0,
      starred: 0,
      templates: 1,
      shared: 3,
      review: 0,
      pending_confirmations: 0,
    });

    // Queue two confirmations, resolve one: counts keep the unresolved one only.
    const agent = await mintToken(h, owner.userId, ['curio:read', 'curio:write', 'curio:share']);
    const first = await queueConfirmation(h, agent, 'Counts gate one');
    const second = await queueConfirmation(h, agent, 'Counts gate two');
    expect(first.id).not.toBe(second.id);
    const denied = await webRequest(h, owner, `/api/v1/confirmations/${second.id}/deny`, {
      method: 'POST',
      body: {},
    });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);

    for (const session of [owner, member]) {
      const counts = await webRequest(h, session, '/api/v1/workspace/counts');
      expect(counts.status, JSON.stringify(counts.body)).toBe(200);
      expect(counts.headers.get('cache-control')).toBe('no-store');
      const body = counts.body as Record<string, number>;

      const total = async (query: string): Promise<number> => {
        const res = await webRequest(h, session, `/api/v1/artifacts?${query}&limit=1&offset=0`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return Number((res.body as { total?: number }).total ?? 0);
      };
      const inbox = await webRequest(h, session, '/api/v1/inbox?limit=50');
      const confirmations = await webRequest(h, session, '/api/v1/confirmations');
      expect(body).toEqual({
        all: await total('scope=mine'),
        starred: await total('scope=mine&starred=true'),
        templates: await total('scope=templates'),
        shared: await total('scope=shared'),
        review: (inbox.body as { items: unknown[] }).items.length,
        pending_confirmations: (confirmations.body as { confirmations: { resolved_at: number | null }[] })
          .confirmations.filter((item) => item.resolved_at === null).length,
      });
    }

    const ownerAfter = await webRequest(h, owner, '/api/v1/workspace/counts');
    expect(ownerAfter.body).toMatchObject({
      all: 9,
      starred: 1,
      templates: 1,
      shared: 0,
      review: 1,
      pending_confirmations: 1,
    });
  });
});

describe('cheap conditional reads (ETag from version metadata)', () => {
  it('answers 304 without loading the body, honors include_comments, and invalidates on content/focus changes', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'etag-owner@example.com');
    const outsider = await signIn(h, 'etag-outsider@example.com');
    const artifact = await createArtifact(h, owner, {
      title: 'Cacheable',
      content: '# v1 body\n',
    });

    const focusFalse = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}/focus-mode-default`, {
      method: 'PUT',
      body: { focus_mode_default: false },
    });
    expect(focusFalse.status, JSON.stringify(focusFalse.body)).toBe(200);

    const fullFalse = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect(fullFalse.status).toBe(200);
    const bodyFalse = fullFalse.body as {
      focus_mode_default: boolean;
      version: { content_sha256: string; version: number };
    };
    const etagFalse = `"${bodyFalse.version.content_sha256}-v${bodyFalse.version.version}-f${Number(bodyFalse.focus_mode_default)}"`;
    expect(fullFalse.headers.get('etag')).toBe(etagFalse);

    const versionFull = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}/versions/1`);
    expect(versionFull.status).toBe(200);
    expect(versionFull.headers.get('etag')).toBe(etagFalse);

    const findFull = vi.spyOn(h.repo, 'findVersion');
    const findMetadata = vi.spyOn(h.repo, 'findVersionMetadata');
    findFull.mockClear();
    findMetadata.mockClear();

    const conditional = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': etagFalse },
    });
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get('etag')).toBe(etagFalse);
    expect(conditional.headers.get('cache-control')).toBe('private, max-age=0, must-revalidate');
    expect(findFull).not.toHaveBeenCalled();
    expect(findMetadata).toHaveBeenCalledTimes(1);

    findFull.mockClear();
    findMetadata.mockClear();
    const conditionalVersion = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}/versions/1`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': etagFalse },
    });
    expect(conditionalVersion.status).toBe(304);
    expect(findFull).not.toHaveBeenCalled();
    expect(findMetadata).toHaveBeenCalledTimes(1);

    // include_comments=true is never revalidated against the content ETag.
    const comment = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}/comments`, {
      method: 'POST',
      body: { body: 'mutable comment' },
    });
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
    const withComments = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}?include_comments=true`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': etagFalse },
    });
    expect(withComments.status).toBe(200);
    expect(withComments.headers.get('cache-control')).toBe('no-store');
    expect((withComments.body as { comments?: unknown[] }).comments).toHaveLength(1);
    const versionWithComments = await jsonRequest(
      h.app,
      `/api/v1/artifacts/${artifact.slug}/versions/1?include_comments=true`,
      { headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': etagFalse } },
    );
    expect(versionWithComments.status).toBe(200);
    expect(versionWithComments.headers.get('cache-control')).toBe('no-store');

    // Changing the Focus mode default invalidates the validator for both values.
    const focusTrue = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}/focus-mode-default`, {
      method: 'PUT',
      body: { focus_mode_default: true },
    });
    expect(focusTrue.status, JSON.stringify(focusTrue.body)).toBe(200);
    const stale = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': etagFalse },
    });
    expect(stale.status).toBe(200);
    const bodyTrue = stale.body as {
      focus_mode_default: boolean;
      version: { content_sha256: string; version: number };
    };
    const etagTrue = `"${bodyTrue.version.content_sha256}-v${bodyTrue.version.version}-f${Number(bodyTrue.focus_mode_default)}"`;
    expect(etagTrue).not.toBe(etagFalse);
    expect(stale.headers.get('etag')).toBe(etagTrue);
    expect(bodyTrue.focus_mode_default).toBe(true);
    const fresh = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': etagTrue },
    });
    expect(fresh.status).toBe(304);

    // Publishing a new version invalidates the old current-version ETag.
    const published = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2 body\n', parent_version: 1 },
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    const oldCurrent = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': etagTrue },
    });
    expect(oldCurrent.status).toBe(200);
    expect(oldCurrent.headers.get('etag')).not.toBe(etagTrue);

    // Historical version 1 still revalidates with its own (current-focus) ETag.
    const historicalFull = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}/versions/1`);
    expect(historicalFull.status).toBe(200);
    const historicalEtag = historicalFull.headers.get('etag');
    expect(historicalEtag).toBe(
      `"${bodyFalse.version.content_sha256}-v1-f${Number(bodyTrue.focus_mode_default)}"`,
    );
    const historical = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}/versions/1`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': historicalEtag ?? '' },
    });
    expect(historical.status).toBe(304);

    // Authorization and existence are decided before a 304 can be returned.
    findMetadata.mockClear();
    const outsiderRead = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${outsider.cookie}`, 'if-none-match': '*' },
    });
    expect(outsiderRead.status).toBe(403);
    expect(findMetadata).not.toHaveBeenCalled();
    const anonymousRead = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { 'if-none-match': '*' },
    });
    expect(anonymousRead.status).toBe(403);
    const missingArtifact = await jsonRequest(h.app, '/api/v1/artifacts/no-such-artifact', {
      headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': '*' },
    });
    expect(missingArtifact.status).toBe(403);
    const missingVersion = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}/versions/99`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': '*' },
    });
    expect(missingVersion.status).toBe(404);
    expect(missingVersion.body).toMatchObject({ error: 'not_found' });
    const badVersion = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}/versions/0`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': '*' },
    });
    expect(badVersion.status).toBe(400);
  });
});

describe('batched group and starred lookups', () => {
  it('resolves asserted group names in one batched query with duplicate/empty handling', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'groups-owner@example.com');
    const user = (await h.repo.findUserByEmail(owner.email))!;
    const alpha = await addGroup(h, 'Alpha Team', [user.id]);
    const beta = await addGroup(h, 'Beta Team', []);

    const actor: Actor = {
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
      clientName: 'plugin',
      via: 'web',
      authSource: 'plugin',
      groups: ['  beta team ', 'BETA TEAM', 'missing'],
      ip: null,
      userAgent: null,
    };
    const singleLookup = vi.spyOn(h.repo, 'findGroupByName');
    const batched = vi.spyOn(h.repo, 'findGroupsByNames');

    const ids = await groupIdsForActor(h.repo, actor);
    expect([...ids].sort()).toEqual([alpha, beta].sort());
    expect(singleLookup).not.toHaveBeenCalled();
    expect(batched).toHaveBeenCalledTimes(1);
    expect(batched.mock.calls[0]?.[0]).toEqual(actor.groups);

    batched.mockClear();
    expect(await h.repo.findGroupsByNames(['  beta team ', 'BETA TEAM', 'missing', ''])).toEqual([
      expect.objectContaining({ id: beta, name: 'Beta Team' }),
    ]);
    expect(await h.repo.findGroupsByNames([])).toEqual([]);
    expect(await h.repo.findGroupsByNames([''])).toEqual([]);

    batched.mockClear();
    const withoutAssertedGroups = await groupIdsForActor(h.repo, { ...actor, groups: [] });
    expect(withoutAssertedGroups).toEqual([alpha]);
    expect(batched).not.toHaveBeenCalled();
  });

  it('scopes starred lookups to page IDs and treats an empty page as empty, not all stars', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'star-owner@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Starred artifact' });
    await h.repo.addStar(owner.userId, artifact.id, Date.now());

    expect(await h.repo.listStarredArtifactIds(owner.userId)).toEqual([artifact.id]);
    expect(await h.repo.listStarredArtifactIds(owner.userId, [])).toEqual([]);
    expect(await h.repo.listStarredArtifactIds(owner.userId, [artifact.id, 'other-id'])).toEqual([artifact.id]);
    expect(await h.repo.listStarredArtifactIds(owner.userId, ['other-id'])).toEqual([]);

    // An empty gallery page must not fall back to scanning every starred row.
    const empty = await webRequest(h, owner, '/api/v1/artifacts?scope=templates&limit=1&offset=0');
    expect(empty.status, JSON.stringify(empty.body)).toBe(200);
    expect((empty.body as { artifacts: unknown[] }).artifacts).toEqual([]);
  });
});

describe('SPA shell caching', () => {
  it('caches index.html per app outside development while keeping guards and no-store', async () => {
    const webDir = await mkdtemp(path.join(tmpdir(), 'curio-hotpaths-web-'));
    const emptyDir = await mkdtemp(path.join(tmpdir(), 'curio-hotpaths-empty-'));
    const previousWebDistPath = process.env.WEB_DIST_PATH;
    try {
      await writeFile(path.join(webDir, 'index.html'), '<!doctype html><div id="root">SPA_V1</div>');
      process.env.WEB_DIST_PATH = webDir;
      harness = await createHarness({
        env: { NODE_ENV: 'test', RENDER_ORIGIN: 'http://render.localhost:3000' },
      });

      const first = await jsonRequest(harness.app, '/');
      expect(first.status).toBe(200);
      expect(first.headers.get('content-type')).toContain('text/html');
      expect(first.headers.get('cache-control')).toBe('no-store');
      expect(first.text).toContain('SPA_V1');

      // Once read, later navigations use the in-memory shell even if the file changes/disappears.
      await writeFile(path.join(webDir, 'index.html'), '<!doctype html><div id="root">SPA_V2</div>');
      const deep = await jsonRequest(harness.app, '/some/deep-link');
      expect(deep.status).toBe(200);
      expect(deep.headers.get('cache-control')).toBe('no-store');
      expect(deep.text).toContain('SPA_V1');
      expect(deep.text).not.toContain('SPA_V2');

      await unlink(path.join(webDir, 'index.html'));
      const signin = await jsonRequest(harness.app, '/auth/signin');
      expect(signin.status).toBe(200);
      expect(signin.headers.get('cache-control')).toBe('no-store');
      expect(signin.text).toContain('SPA_V1');

      // Prime the cache, then verify render-origin and non-SPA paths still answer JSON 404.
      for (const renderPath of ['/', '/auth/signin']) {
        const res = await harness.app.fetch(
          new Request(`http://render.localhost:3000${renderPath}`, {
            headers: { host: 'render.localhost' },
          }),
        );
        expect(res.status, renderPath).toBe(404);
        expect(res.headers.get('content-type'), renderPath).toContain('application/json');
        expect(await res.json(), renderPath).toEqual({ error: 'not_found' });
      }
      for (const nonSpa of ['/api/unknown-route', '/auth/unknown-route', '/assets/missing.js', '/vendor/missing.js']) {
        const res = await jsonRequest(harness.app, nonSpa);
        expect(res.status, nonSpa).toBe(404);
        expect(res.headers.get('content-type'), nonSpa).toContain('application/json');
        expect(res.body, nonSpa).toEqual({ error: 'not_found' });
      }

      await harness.close();
      harness = undefined;

      // A missing build is still a 503 web_build_missing and is never cached as a shell.
      process.env.WEB_DIST_PATH = emptyDir;
      harness = await createHarness({ env: { NODE_ENV: 'test' } });
      for (const buildPath of ['/', '/deep-link']) {
        const missing = await jsonRequest(harness.app, buildPath);
        expect(missing.status, buildPath).toBe(503);
        expect(missing.body, buildPath).toMatchObject({ error: 'web_build_missing' });
      }

      await harness.close();
      harness = undefined;

      // Development keeps reading the shell from disk on every navigation.
      process.env.WEB_DIST_PATH = webDir;
      await writeFile(path.join(webDir, 'index.html'), 'SPA_DEV_1');
      harness = await createHarness({ env: { NODE_ENV: 'development' } });
      const devOne = await jsonRequest(harness.app, '/');
      expect(devOne.text).toContain('SPA_DEV_1');
      await writeFile(path.join(webDir, 'index.html'), 'SPA_DEV_2');
      const devTwo = await jsonRequest(harness.app, '/');
      expect(devTwo.text).toContain('SPA_DEV_2');
    } finally {
      if (harness) {
        await harness.close();
        harness = undefined;
      }
      if (previousWebDistPath === undefined) delete process.env.WEB_DIST_PATH;
      else process.env.WEB_DIST_PATH = previousWebDistPath;
      await rm(webDir, { recursive: true, force: true });
      await rm(emptyDir, { recursive: true, force: true });
    }
  });
});

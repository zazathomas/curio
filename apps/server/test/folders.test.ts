/**
 * Milestone 9: folder ACL inheritance (AC-7), starring/tags (WEB-1), folder scope (LC-4).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, agentRequest, grant, mintToken, signIn, webRequest } from './support.js';

let harness: Harness | undefined;
let messageId = 0;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

/** Minimal Streamable HTTP MCP client (initialize once, then tools/call). */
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

async function createFolder(
  h: Harness,
  owner: { cookie: string },
  name: string,
  parentId?: string,
): Promise<string> {
  const res = await webRequest(h, owner as never, '/api/v1/folders', {
    method: 'POST',
    body: { name, ...(parentId ? { parent_id: parentId } : {}) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return String((res.body as { folder: { id: string } }).folder.id);
}

describe('folder ACL inheritance (AC-7)', () => {
  it('inherits a folder grant, lets a direct grant win, and drops access when the folder grant is revoked', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'fold-owner@example.com');
    const teammate = await signIn(harness, 'fold-teammate@example.com');
    const artifact = await createArtifact(harness, owner);
    const folderId = await createFolder(harness, owner, 'Team docs');

    const filed = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/folder`, {
      method: 'PATCH',
      body: { folder_id: folderId },
    });
    expect(filed.status, JSON.stringify(filed.body)).toBe(200);

    // No access before the folder grant.
    const before = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${teammate.cookie}` },
    });
    expect(before.status).toBe(403);

    const granted = await webRequest(harness, owner, `/api/v1/folders/${folderId}/grants`, {
      method: 'POST',
      body: { emails: ['fold-teammate@example.com'], role: 'viewer' },
    });
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    expect((granted.body as { results: { status: string }[] }).results[0]?.status).toBe('granted');

    const inherited = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${teammate.cookie}` },
    });
    expect(inherited.status).toBe(200);
    expect((inherited.body as { role: string }).role).toBe('viewer');

    // A direct editor grant overrides the inherited viewer grant (max(direct, folder)).
    await grant(harness, artifact.id, 'fold-teammate@example.com', 'editor');
    const direct = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${teammate.cookie}` },
    });
    expect(direct.status).toBe(200);
    expect((direct.body as { role: string }).role).toBe('editor');

    // Revoking the direct grant falls back to the folder role, not to nothing.
    const revokedDirect = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/revoke`, {
      method: 'POST',
      body: { emails: ['fold-teammate@example.com'] },
    });
    expect(revokedDirect.status).toBe(200);
    const fallback = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${teammate.cookie}` },
    });
    expect((fallback.body as { role: string }).role).toBe('viewer');

    // Revoking the folder grant removes inherited access entirely.
    const revokedFolder = await webRequest(harness, owner, `/api/v1/folders/${folderId}/revoke`, {
      method: 'POST',
      body: { emails: ['fold-teammate@example.com'] },
    });
    expect(revokedFolder.status).toBe(200);
    const after = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${teammate.cookie}` },
    });
    expect(after.status).toBe(403);
    expect(after.body).toMatchObject({ error: 'access_denied' });
  });

  it('applies a grant on a parent folder to nested folders and their artifacts', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'nested-owner@example.com');
    const teammate = await signIn(harness, 'nested-viewer@example.com');
    const parentId = await createFolder(harness, owner, 'Parent');
    const childId = await createFolder(harness, owner, 'Child', parentId);
    const artifact = await createArtifact(harness, owner);

    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/folder`, {
      method: 'PATCH',
      body: { folder_id: childId },
    });
    await webRequest(harness, owner, `/api/v1/folders/${parentId}/grants`, {
      method: 'POST',
      body: { emails: ['nested-viewer@example.com'], role: 'contributor' },
    });

    const read = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: `curio_session=${teammate.cookie}` },
    });
    expect(read.status).toBe(200);
    expect((read.body as { role: string }).role).toBe('contributor');

    const folders = await jsonRequest(harness.app, '/api/v1/folders', {
      headers: { cookie: `curio_session=${teammate.cookie}` },
    });
    const list = (folders.body as { folders: { id: string; role: string }[] }).folders;
    expect(list.find((folder) => folder.id === childId)?.role).toBe('contributor');
  });

  it('lists folder contents through scope=folder and shared scope', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'scope-owner@example.com');
    const teammate = await signIn(harness, 'scope-viewer@example.com');
    const folderId = await createFolder(harness, owner, 'Scoped');
    const artifact = await createArtifact(harness, owner, { title: 'Filed doc' });
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/folder`, {
      method: 'PATCH',
      body: { folder_id: folderId },
    });

    const owned = await webRequest(harness, owner, `/api/v1/artifacts?scope=folder&folder_id=${folderId}`);
    expect(owned.status).toBe(200);
    expect((owned.body as { artifacts: { slug: string }[] }).artifacts.map((item) => item.slug)).toEqual([
      artifact.slug,
    ]);

    // Someone else's folder is not listable.
    const denied = await jsonRequest(
      harness.app,
      `/api/v1/artifacts?scope=folder&folder_id=${folderId}`,
      { headers: { cookie: `curio_session=${teammate.cookie}` } },
    );
    expect(denied.status).toBe(403);

    // After the folder grant, the artifact appears in the shared scope.
    await webRequest(harness, owner, `/api/v1/folders/${folderId}/grants`, {
      method: 'POST',
      body: { emails: ['scope-viewer@example.com'], role: 'viewer' },
    });
    const shared = await jsonRequest(harness.app, '/api/v1/artifacts?scope=shared', {
      headers: { cookie: `curio_session=${teammate.cookie}` },
    });
    expect(shared.status).toBe(200);
    const sharedItems = (shared.body as { artifacts: { slug: string; role: string }[] }).artifacts;
    expect(sharedItems.map((item) => item.slug)).toContain(artifact.slug);
    expect(sharedItems.find((item) => item.slug === artifact.slug)?.role).toBe('viewer');
  });

  it('refuses folder management by non-owners and removes the folder without deleting artifacts', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'manage-owner@example.com');
    const teammate = await signIn(harness, 'manage-teammate@example.com');
    const folderId = await createFolder(harness, owner, 'Private');
    const artifact = await createArtifact(harness, owner);
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/folder`, {
      method: 'PATCH',
      body: { folder_id: folderId },
    });

    const foreignGrant = await webRequest(harness, teammate, `/api/v1/folders/${folderId}/grants`, {
      method: 'POST',
      body: { emails: ['manage-teammate@example.com'], role: 'viewer' },
    });
    expect(foreignGrant.status).toBe(404);

    const removed = await webRequest(harness, owner, `/api/v1/folders/${folderId}`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    expect((removed.body as { unfiled_artifacts: number }).unfiled_artifacts).toBe(1);
    const after = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`);
    expect(after.status).toBe(200);
    expect((after.body as { id: string }).id).toBe(artifact.id);
    expect(await harness.repo.findFolderById(folderId)).toBeUndefined();
  });

  it('refuses folder routes for artifact-scoped sub-tokens (PHASE-2 validation item 2)', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'scoped-folder-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await createFolder(harness, owner, 'Existing folder');
    const scopedToken = await webRequest(harness, owner, '/api/v1/tokens', {
      method: 'POST',
      body: { name: 'scoped-folders', scopes: ['curio:read', 'curio:write'], artifact_scope: [artifact.slug] },
    });
    expect(scopedToken.status, JSON.stringify(scopedToken.body)).toBe(201);
    const token = (scopedToken.body as { token: string }).token;

    for (const [method, path] of [
      ['GET', '/api/v1/folders'],
      ['POST', '/api/v1/folders'],
    ] as const) {
      const res = await agentRequest(harness, token, path, {
        method,
        ...(method === 'POST' ? { body: { name: 'Leaked folder' } } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body, `${method} ${path}`).toMatchObject({ error: 'artifact_scope_violation' });
    }

    // The scoped token still reaches its allowlisted artifact.
    expect((await agentRequest(harness, token, `/api/v1/artifacts/${artifact.slug}`)).status).toBe(200);
    // No folder was created by the rejected write.
    expect(await harness.repo.listFoldersForOwner(owner.userId)).toHaveLength(1);
  });
});

describe('starring and tags (WEB-1, LC-4)', () => {
  it('stars an artifact and filters the gallery by star and tag', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'tag-owner@example.com');
    const first = await createArtifact(harness, owner, { title: 'Alpha' });
    const second = await createArtifact(harness, owner, { title: 'Beta' });

    const starred = await webRequest(harness, owner, `/api/v1/artifacts/${first.slug}/star`, { method: 'POST' });
    expect(starred.status).toBe(200);
    const tagged = await webRequest(harness, owner, `/api/v1/artifacts/${second.slug}/tags`, {
      method: 'PUT',
      body: { tags: ['Planning', 'q3'] },
    });
    expect(tagged.status, JSON.stringify(tagged.body)).toBe(200);
    expect((tagged.body as { tags: string[] }).tags).toEqual(['planning', 'q3']);

    const starredList = await webRequest(harness, owner, '/api/v1/artifacts?scope=mine&starred=true');
    expect(starredList.status).toBe(200);
    const starredItems = (starredList.body as { artifacts: { slug: string; starred: boolean }[] }).artifacts;
    expect(starredItems.map((item) => item.slug)).toEqual([first.slug]);
    expect(starredItems[0]?.starred).toBe(true);

    const tagList = await webRequest(harness, owner, '/api/v1/artifacts?scope=mine&tag=planning');
    const tagItems = (tagList.body as { artifacts: { slug: string; tags: string[] }[] }).artifacts;
    expect(tagItems.map((item) => item.slug)).toEqual([second.slug]);
    expect(tagItems[0]?.tags).toEqual(['planning', 'q3']);

    const unstar = await webRequest(harness, owner, `/api/v1/artifacts/${first.slug}/star`, { method: 'DELETE' });
    expect(unstar.status).toBe(200);
    const afterUnstar = await webRequest(harness, owner, '/api/v1/artifacts?scope=mine&starred=true');
    expect((afterUnstar.body as { artifacts: unknown[] }).artifacts).toHaveLength(0);
  });

  it('exposes folder, tag, and star filters through curio_list', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'mcp-tag-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Agent library' });
    const folderId = await createFolder(harness, owner, 'Agent folder');
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/folder`, {
      method: 'PATCH',
      body: { folder_id: folderId },
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/tags`, {
      method: 'PUT',
      body: { tags: ['agents'] },
    });
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write']);

    const init = await rpc(harness, token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'vitest', version: '1.0.0' },
    });
    const sessionId = init.sessionId as string;
    const folderCall = await rpc(
      harness,
      token,
      'tools/call',
      { name: 'curio_list', arguments: { scope: 'folder', folder_id: folderId } },
      sessionId,
    );
    const folderPayload = folderCall.body.result as { structuredContent: { artifacts: { slug: string }[] } };
    expect(folderPayload.structuredContent.artifacts.map((item) => item.slug)).toContain(artifact.slug);

    const tagCall = await rpc(
      harness,
      token,
      'tools/call',
      { name: 'curio_list', arguments: { scope: 'mine', tag: 'agents' } },
      sessionId,
    );
    const tagPayload = tagCall.body.result as { structuredContent: { artifacts: { slug: string }[] } };
    expect(tagPayload.structuredContent.artifacts.map((item) => item.slug)).toEqual([artifact.slug]);
  });
});

import { afterEach, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest } from './support.js';

let app: Harness | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

it('reports actual invitation permissions and inherited access without exposing ancestor principals', async () => {
  const h = app = await createHarness({ env: { POLICY_EDITORS_CAN_INVITE: 'false' } });
  const owner = await signIn(h, 'workspace-owner@example.com');
  const reader = await signIn(h, 'workspace-reader@example.com');
  const editor = await signIn(h, 'workspace-editor@example.com');
  const doc = await createArtifact(h, owner);
  const path = `/api/v1/artifacts/${doc.slug}`;
  const folder = async (name: string, parent_id?: string) => {
    const result = await webRequest(h, owner, '/api/v1/folders', { method: 'POST', body: { name, parent_id } });
    expect(result.status).toBe(201);
    return (result.body as { folder: { id: string } }).folder.id;
  };
  const parent = await folder('Parent');
  const child = await folder('Child', parent);
  await webRequest(h, owner, path + '/folder', { method: 'PATCH', body: { folder_id: child } });
  await webRequest(h, owner, `/api/v1/folders/${parent}/grants`, {
    method: 'POST', body: { emails: [editor.email, reader.email], role: 'editor' },
  });
  const info = await webRequest(h, editor, path + '/sharing');
  expect(info.body).toMatchObject({ inherited_access: true, can_invite: false, can_manage: false, grants: [] });
  expect(info.text).not.toContain(reader.email);
  expect((await webRequest(h, editor, path + '/viewer-descriptor')).body).toMatchObject({ artifact: { can_invite: false } });
  expect((await webRequest(h, editor, path + '/share', { method: 'POST', body: { emails: ['third@example.com'], role: 'viewer' } })).status).toBe(403);
  await grant(h, doc.id, editor.email, 'co_owner');
  expect((await webRequest(h, editor, path + '/sharing')).body).toMatchObject({ can_invite: true, can_manage: true });
  await webRequest(h, owner, `/api/v1/folders/${parent}/revoke`, { method: 'POST', body: { emails: [editor.email, reader.email] } });
  expect((await webRequest(h, owner, path + '/sharing')).body).toMatchObject({ inherited_access: false });
});

it('filters reviewable work before pagination, respects proposal locks and omits browser-only metadata for agents', async () => {
  const h = app = await createHarness();
  const owner = await signIn(h, 'review-owner@example.com');
  const editor = await signIn(h, 'review-editor@example.com');
  const eligible = await createArtifact(h, owner, { title: 'Oldest', content: 'private payload' });
  const locked = await createArtifact(h, owner, { title: 'Locked' });
  const readOnly = await createArtifact(h, owner, { title: 'Not reviewable' });
  for (const doc of [eligible, locked, readOnly]) {
    await grant(h, doc.id, editor.email, doc === readOnly ? 'viewer' : 'editor');
    const result = await webRequest(h, owner, `/api/v1/artifacts/${doc.slug}/proposals`, {
      method: 'POST', body: { title: 'Test change', content: '# New content' },
    });
    expect(result.status).toBe(201);
  }
  await webRequest(h, owner, `/api/v1/artifacts/${locked.slug}/proposal-lock`, {
    method: 'POST', body: { agent_proposal_lock: true },
  });
  const list = await webRequest(h, editor, '/api/v1/artifacts?scope=shared&needs_review=true&limit=1');
  expect(list.body).toMatchObject({ artifacts: [{ slug: eligible.slug, open_proposals: 1, can_invite: true }], next_cursor: null });
  expect(list.text).not.toContain('private payload');
  expect(list.text).not.toContain('New content');
  const token = await mintToken(h, editor.userId, ['curio:read']);
  const agent = await agentRequest(h, token, '/api/v1/artifacts?scope=shared');
  expect(agent.status).toBe(200);
  expect(agent.text).not.toMatch(/open_proposals|active_editors|last_change|can_invite/);
});

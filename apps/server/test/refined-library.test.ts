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

it('serves the Share view a gallery-identical preview only to authorized web readers', async () => {
  const h = app = await createHarness();
  const owner = await signIn(h, 'preview-owner@example.com');
  const stranger = await signIn(h, 'preview-stranger@example.com');
  const doc = await createArtifact(h, owner, { title: 'Field notes', type: 'text/markdown', content: '# Field notes\n\nFirst finding.\n' });

  const single = await webRequest(h, owner, `/api/v1/artifacts/${doc.slug}/preview`);
  expect(single.status).toBe(200);
  const list = await webRequest(h, owner, '/api/v1/artifacts?scope=mine&include_preview=true');
  const card = (list.body as { artifacts: { slug: string; preview: unknown }[] }).artifacts.find((a) => a.slug === doc.slug);
  expect(card?.preview).toBeTruthy();
  // Same extractor and source limits as the grid card.
  expect((single.body as { preview: unknown }).preview).toEqual(card?.preview);

  // Uniform no-access response for someone without a grant (AC-8).
  expect((await webRequest(h, stranger, `/api/v1/artifacts/${doc.slug}/preview`)).status).toBe(403);

  // Agents never receive body excerpts from this UI helper.
  const token = await mintToken(h, owner.userId, ['curio:read']);
  const agent = await agentRequest(h, token, `/api/v1/artifacts/${doc.slug}/preview`);
  expect(agent.status).toBe(200);
  expect(agent.body).toMatchObject({ slug: doc.slug, preview: null });
  expect(agent.text).not.toContain('First finding');
});

it('gives web gallery readers a trimmed live-thumbnail source with the code language, never agents', async () => {
  const h = app = await createHarness();
  const owner = await signIn(h, 'thumb-owner@example.com');
  const code = await createArtifact(h, owner, {
    title: 'Verifier', type: 'application/vnd.curio.code', language: 'typescript', content: 'export const ok = true;\n',
  });
  const html = await createArtifact(h, owner, { title: 'App', type: 'text/html', content: '<h1>App</h1>' });

  const list = await webRequest(h, owner, '/api/v1/artifacts?scope=mine&include_preview=true');
  const rows = (list.body as { artifacts: { slug: string; thumbnail_source?: string; thumbnail_language?: string }[] }).artifacts;
  const codeRow = rows.find((row) => row.slug === code.slug);
  expect(codeRow).toMatchObject({ thumbnail_source: 'export const ok = true;\n', thumbnail_language: 'typescript' });
  // Running apps render from their sandboxed render document instead of a source excerpt.
  expect(rows.find((row) => row.slug === html.slug)?.thumbnail_source).toBeUndefined();

  // Without include_preview there is no source at all.
  const plain = await webRequest(h, owner, '/api/v1/artifacts?scope=mine');
  expect(plain.text).not.toContain('thumbnail_source');

  const single = await webRequest(h, owner, `/api/v1/artifacts/${code.slug}/preview`);
  expect(single.body).toMatchObject({ thumbnail_source: 'export const ok = true;\n', thumbnail_language: 'typescript' });

  const token = await mintToken(h, owner.userId, ['curio:read']);
  const agentList = await agentRequest(h, token, '/api/v1/artifacts?scope=mine&include_preview=true');
  expect(agentList.text).not.toContain('thumbnail_source');
  const agentPreview = await agentRequest(h, token, `/api/v1/artifacts/${code.slug}/preview`);
  expect(agentPreview.body).toMatchObject({ preview: null, thumbnail_source: null });
});

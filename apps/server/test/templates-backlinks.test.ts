/**
 * M27 — organization templates, instantiation, and access-controlled `curio://` backlinks.
 *
 * The security invariant under test: `/backlinks` filters every candidate source through
 * `resolveAccess()`, so a private artifact never leaks its slug, title, or existence (AC-8).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';
import { extractSlugRefs } from '../src/services/backlinks.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface BacklinkBody {
  backlinks: { slug: string; title: string; type: string }[];
}

async function createWithContent(
  h: Harness,
  session: Session,
  content: string,
  extra: Record<string, unknown> = {},
): Promise<{ slug: string; id: string }> {
  return createArtifact(h, session, { content, ...extra });
}

describe('M27 slug reference extraction', () => {
  it('extracts curio://, /a/ and bundle references, ignoring self-references', () => {
    const refs = extractSlugRefs(
      'See curio://alpha-doc-1 and https://curio.example.com/a/beta-doc-2 plus /a/gamma-doc-3 and curio://alpha-doc-1 again, and curio://self-doc-9',
      null,
      'self-doc-9',
    );
    expect(refs).toEqual(['alpha-doc-1', 'beta-doc-2', 'gamma-doc-3']);
  });

  it('reads bundle files as well as single content', () => {
    const refs = extractSlugRefs(null, { 'App.tsx': 'const x = "curio://from-bundle-1";' });
    expect(refs).toEqual(['from-bundle-1']);
  });
});

describe('M27 templates', () => {
  it('publishes a template and lists it under scope=templates with a category filter', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'tpl-owner@example.com');
    const artifact = await createArtifact(harness, owner);

    const marked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/template`, {
      method: 'POST',
      body: { is_template: true, category: 'Runbooks' },
    });
    expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    expect(marked.body).toMatchObject({ is_template: true, template_category: 'Runbooks' });

    const list = await webRequest(harness, owner, '/api/v1/artifacts?scope=templates');
    expect(list.status).toBe(200);
    const templates = (list.body as { artifacts: { slug: string; is_template?: boolean }[] }).artifacts;
    expect(templates.map((entry) => entry.slug)).toContain(artifact.slug);

    const filtered = await webRequest(harness, owner, '/api/v1/artifacts?scope=templates&category=Runbooks');
    expect((filtered.body as { artifacts: { slug: string }[] }).artifacts.map((e) => e.slug)).toContain(artifact.slug);
    const wrongCategory = await webRequest(harness, owner, '/api/v1/artifacts?scope=templates&category=Postmortems');
    expect((wrongCategory.body as { artifacts: { slug: string }[] }).artifacts).toHaveLength(0);

    // A grantee sees the template too; an unrelated user does not.
    await grant(harness, artifact.id, 'tpl-grantee@example.com', 'viewer');
    const grantee = await signIn(harness, 'tpl-grantee@example.com');
    const granteeList = await webRequest(harness, grantee, '/api/v1/artifacts?scope=templates');
    expect((granteeList.body as { artifacts: { slug: string }[] }).artifacts.map((e) => e.slug)).toContain(
      artifact.slug,
    );
    const outsider = await signIn(harness, 'tpl-outsider@example.com');
    const outsiderList = await webRequest(harness, outsider, '/api/v1/artifacts?scope=templates');
    expect((outsiderList.body as { artifacts: { slug: string }[] }).artifacts).toHaveLength(0);

    // Unmarking removes it from discovery.
    const unmarked = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/template`, {
      method: 'POST',
      body: { is_template: false },
    });
    expect((unmarked.body as { is_template: boolean }).is_template).toBe(false);
    const after = await webRequest(harness, owner, '/api/v1/artifacts?scope=templates');
    expect((after.body as { artifacts: { slug: string }[] }).artifacts).toHaveLength(0);
  });

  it('restricts the template flag to the owner (or an operator)', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'tpl-lock-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await grant(harness, artifact.id, 'tpl-lock-editor@example.com', 'editor');
    const editor = await signIn(harness, 'tpl-lock-editor@example.com');
    const denied = await webRequest(harness, editor, `/api/v1/artifacts/${artifact.slug}/template`, {
      method: 'POST',
      body: { is_template: true, category: 'Runbooks' },
    });
    expect(denied.status).toBe(403);
  });

  it('instantiates a template into a new owned artifact with lineage', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'tpl-inst-owner@example.com');
    const template = await createWithContent(harness, owner, '# Postmortem template\n\n## Impact\n');
    await webRequest(harness, owner, `/api/v1/artifacts/${template.slug}/template`, {
      method: 'POST',
      body: { is_template: true, category: 'Postmortems' },
    });
    await grant(harness, template.id, 'tpl-inst-user@example.com', 'viewer');
    const user = await signIn(harness, 'tpl-inst-user@example.com');

    const created = await webRequest(harness, user, `/api/v1/artifacts/${template.slug}/instantiate`, {
      method: 'POST',
      body: { title: 'Incident 42 postmortem' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const body = created.body as { slug: string; forked_from: string; forked_from_slug: string };
    expect(body.forked_from_slug).toBe(template.slug);

    const artifact = await harness.repo.findArtifactBySlug(body.slug);
    expect(artifact?.ownerId).toBe(user.userId);
    expect(artifact?.forkedFrom).toBe(template.id);
    const version = await harness.repo.findVersion(artifact!.id, 1);
    expect(version?.content).toContain('Postmortem template');

    // A non-template cannot be instantiated.
    const plain = await createArtifact(harness, owner);
    const refused = await webRequest(harness, owner, `/api/v1/artifacts/${plain.slug}/instantiate`, {
      method: 'POST',
      body: {},
    });
    expect(refused.status).toBe(400);
    expect((refused.body as { error: string }).error).toBe('not_a_template');
  });

  it('exposes scope=templates through curio_list', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'tpl-mcp-owner@example.com');
    const artifact = await createArtifact(harness, owner);
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/template`, {
      method: 'POST',
      body: { is_template: true, category: 'Runbooks' },
    });
    const token = await mintToken(harness, owner.userId, ['curio:read']);
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const init = await harness.app.fetch(
      new Request('http://localhost:3000/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tpl', version: '1' } },
        }),
      }),
    );
    const sessionId = init.headers.get('mcp-session-id') as string;
    const listed = await harness.app.fetch(
      new Request('http://localhost:3000/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': sessionId },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'curio_list', arguments: { scope: 'templates' } },
        }),
      }),
    );
    const parsed = JSON.parse(await listed.text()) as {
      result: { structuredContent: { artifacts: { slug: string }[] } };
    };
    expect(parsed.result.structuredContent.artifacts.map((entry) => entry.slug)).toContain(artifact.slug);
  });

  it('save-as-template creates a decoupled workspace-wide copy visible to signed-in users & agents (never anonymous)', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'tpl-copy-owner@example.com');
    const colleague = await signIn(harness, 'tpl-copy-colleague@example.com');
    const source = await createArtifact(harness, owner, {
      title: 'Working RFC',
      content: '# RFC v1\n\nOriginal template body.\n',
    });

    // Save as a workspace-wide template copy.
    const saved = await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}/save-as-template`, {
      method: 'POST',
      body: { title: 'Standard RFC Template', category: 'RFC', visibility: 'workspace' },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const tpl = saved.body as {
      slug: string;
      source_slug: string;
      is_template: boolean;
      template_category: string | null;
      template_visibility: string;
    };
    expect(tpl.slug).not.toBe(source.slug);
    expect(tpl.source_slug).toBe(source.slug);
    expect(tpl.is_template).toBe(true);
    expect(tpl.template_category).toBe('RFC');
    expect(tpl.template_visibility).toBe('workspace');

    // Editing the original working doc does NOT mutate the template copy.
    const updated = await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}`, {
      method: 'PUT',
      body: {
        parent_version: 1,
        content: '# RFC v2\n\nPrivate working edits.\n',
        change_note: 'WIP edits',
      },
    });
    expect(updated.status).toBe(200);

    // An unshared signed-in colleague sees the workspace template in scope=templates,
    // reads the original snapshot (not v2 edits), and can instantiate it.
    const colleagueList = await webRequest(harness, colleague, '/api/v1/artifacts?scope=templates');
    expect(colleagueList.status).toBe(200);
    const colleagueSlugs = (colleagueList.body as { artifacts: { slug: string }[] }).artifacts.map((a) => a.slug);
    expect(colleagueSlugs).toContain(tpl.slug);

    const colleagueRead = await webRequest(harness, colleague, `/api/v1/artifacts/${tpl.slug}`);
    expect(colleagueRead.status).toBe(200);
    expect(JSON.stringify(colleagueRead.body)).toContain('Original template body.');
    expect(JSON.stringify(colleagueRead.body)).not.toContain('Private working edits.');

    const instantiated = await webRequest(harness, colleague, `/api/v1/artifacts/${tpl.slug}/instantiate`, {
      method: 'POST',
      body: { title: 'Colleague New RFC' },
    });
    expect(instantiated.status).toBe(201);

    // Colleague's MCP agent also discovers the workspace template automatically.
    const agentToken = await mintToken(harness, colleague.userId, ['curio:read']);
    const headers: Record<string, string> = {
      authorization: `Bearer ${agentToken}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const init = await harness.app.fetch(
      new Request('http://localhost:3000/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tpl-ws', version: '1' } },
        }),
      }),
    );
    const sessionId = init.headers.get('mcp-session-id') as string;
    const mcpListed = await harness.app.fetch(
      new Request('http://localhost:3000/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': sessionId },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'curio_list', arguments: { scope: 'templates' } },
        }),
      }),
    );
    const mcpBody = JSON.parse(await mcpListed.text()) as {
      result: { structuredContent: { artifacts: { slug: string }[] } };
    };
    expect(mcpBody.result.structuredContent.artifacts.map((a) => a.slug)).toContain(tpl.slug);

    // Anonymous visitors are NEVER granted access to workspace templates.
    const anonRes = await harness.app.fetch(new Request(`http://localhost:3000/api/v1/artifacts/${tpl.slug}`));
    expect(anonRes.status).toBe(403);

    // A "shared" visibility template copy stays hidden from unshared colleagues.
    const privateSaved = await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}/save-as-template`, {
      method: 'POST',
      body: { title: 'Private Team Template', visibility: 'shared' },
    });
    expect(privateSaved.status).toBe(201);
    const privateSlug = (privateSaved.body as { slug: string }).slug;
    const colleaguePrivateRead = await webRequest(harness, colleague, `/api/v1/artifacts/${privateSlug}`);
    expect(colleaguePrivateRead.status).toBe(403);
  });
});

describe('M27 backlinks', () => {
  it('lists accessible sources and hides sources the viewer cannot read', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'bl-owner@example.com');
    const target = await createArtifact(harness, owner, { title: 'Target doc' });
    const publicSource = await createWithContent(
      harness,
      owner,
      `# Source A\nSee curio://${target.slug} for details.\n`,
    );
    // The viewer can read the target AND the public source; access to each is independent.
    await grant(harness, target.id, 'bl-viewer@example.com', 'viewer');
    await grant(harness, publicSource.id, 'bl-viewer@example.com', 'viewer');
    const viewer = await signIn(harness, 'bl-viewer@example.com');

    const visible = await webRequest(harness, viewer, `/api/v1/artifacts/${target.slug}/backlinks`);
    expect(visible.status).toBe(200);
    expect((visible.body as BacklinkBody).backlinks.map((entry) => entry.slug)).toContain(publicSource.slug);

    // A private source is invisible to a viewer who cannot read it — not even its slug.
    const ownerTwo = await signIn(harness, 'bl-owner2@example.com');
    const privateSource = await createWithContent(
      harness,
      ownerTwo,
      `# Secret notes\nLinks to curio://${target.slug} privately.\n`,
    );
    const hidden = await webRequest(harness, viewer, `/api/v1/artifacts/${target.slug}/backlinks`);
    const slugs = (hidden.body as BacklinkBody).backlinks.map((entry) => entry.slug);
    expect(slugs).not.toContain(privateSource.slug);
    expect(JSON.stringify(hidden.body)).not.toContain('Secret notes');
    // The owner of the private source sees it, once they can read the target they link to.
    await grant(harness, target.id, 'bl-owner2@example.com', 'viewer');
    const ownerView = await webRequest(harness, ownerTwo, `/api/v1/artifacts/${target.slug}/backlinks`);
    expect((ownerView.body as BacklinkBody).backlinks.map((entry) => entry.slug)).toContain(privateSource.slug);
  });

  it('re-indexes on update and patch and requires read access to the target', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'bl2-owner@example.com');
    const target = await createArtifact(harness, owner, { title: 'Target two' });
    const source = await createWithContent(harness, owner, `Links to /a/${target.slug} today.\n`);

    const listed = await webRequest(harness, owner, `/api/v1/artifacts/${target.slug}/backlinks`);
    expect((listed.body as BacklinkBody).backlinks.map((entry) => entry.slug)).toEqual([source.slug]);

    // An update that drops the reference removes the backlink.
    await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}`, {
      method: 'PUT',
      body: { content: 'No more links here.\n', parent_version: 1 },
    });
    const afterUpdate = await webRequest(harness, owner, `/api/v1/artifacts/${target.slug}/backlinks`);
    expect((afterUpdate.body as BacklinkBody).backlinks).toHaveLength(0);

    // A patch that adds a reference re-adds it.
    await webRequest(harness, owner, `/api/v1/artifacts/${source.slug}`, {
      method: 'PATCH',
      body: {
        parent_version: 2,
        patches: [{ search: 'No more links here.', replace: `Back to curio://${target.slug}.` }],
      },
    });
    const afterPatch = await webRequest(harness, owner, `/api/v1/artifacts/${target.slug}/backlinks`);
    expect((afterPatch.body as BacklinkBody).backlinks.map((entry) => entry.slug)).toEqual([source.slug]);

    const outsider = await signIn(harness, 'bl2-outsider@example.com');
    const denied = await webRequest(harness, outsider, `/api/v1/artifacts/${target.slug}/backlinks`);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).not.toContain(target.slug);
    expect(JSON.stringify(denied.body)).not.toContain('Target two');
  });
});

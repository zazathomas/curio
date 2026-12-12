import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { loadViewerDescriptor } from '../src/services/viewerDescriptor.js';

/**
 * `GET /api/v1/artifacts/:slug/viewer-descriptor` is the viewer's one-round-trip bootstrap:
 * metadata plus the exact-version sandbox document for HTML/React, or the exact source for
 * source-driven viewers. It never carries comments, history, or a second copy of the source.
 */

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function signIn(h: Harness, email: string): Promise<string> {
  const login = await jsonRequest(h.app, '/auth/local-login', { method: 'POST', body: JSON.stringify({ email }) });
  return (login.headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1] ?? '';
}

async function createArtifact(h: Harness, cookie: string, body: Record<string, unknown>): Promise<string> {
  const res = await jsonRequest(h.app, '/api/v1/artifacts', {
    method: 'POST',
    headers: { cookie: `curio_session=${cookie}`, origin: h.config.baseUrl },
    body: JSON.stringify(body),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return String((res.body as { slug: string }).slug);
}

async function publish(h: Harness, cookie: string, slug: string, parentVersion: number, content: string): Promise<void> {
  const res = await jsonRequest(h.app, `/api/v1/artifacts/${slug}`, {
    method: 'PUT',
    headers: { cookie: `curio_session=${cookie}`, origin: h.config.baseUrl },
    body: JSON.stringify({ content, parent_version: parentVersion }),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function descriptor(
  h: Harness,
  slug: string,
  query = '',
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const res = await jsonRequest(h.app, `/api/v1/artifacts/${slug}/viewer-descriptor${query}`, { headers });
  return { status: res.status, body: res.body as Record<string, unknown>, headers: res.headers };
}

interface DescriptorBody {
  artifact: {
    slug: string;
    current_version: number;
    comments?: unknown;
    version: { version: number; type: string; content: string | null; files: unknown; content_sha256: string };
  };
  render_doc: {
    mode: 'origin' | 'srcdoc';
    src?: string;
    html?: string;
    version: number;
    type: string;
    slug: string;
    title: string;
  } | null;
  file_manifest: string[];
}

describe('viewer descriptor (lightweight viewer path)', () => {
  it('paints HTML from metadata plus the exact render document without transferring its source again', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness, 'viewer-descriptor-html@example.com');
    const slug = await createArtifact(harness, cookie, {
      title: 'Descriptor HTML',
      type: 'text/html',
      content: '<!doctype html><html><body><h1 id="painted">painted</h1></body></html>',
    });

    const result = await descriptor(harness, slug, '', { cookie: `curio_session=${cookie}` });
    expect(result.status).toBe(200);
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(result.headers.get('x-content-type-options')).toBe('nosniff');

    const body = result.body as unknown as DescriptorBody;
    // The metadata carries no source and no secondary data.
    expect(body.artifact.version.content).toBeNull();
    expect(body.artifact.version.files).toBeNull();
    expect(body.artifact.comments).toBeUndefined();
    expect(body.artifact.slug).toBe(slug);
    // The only source-bearing payload is the exact version's sandbox document.
    expect(body.render_doc).toMatchObject({
      mode: 'srcdoc',
      version: 1,
      type: 'text/html',
      slug,
      title: 'Descriptor HTML',
    });
    expect(body.render_doc?.html).toContain('id="painted"');
    const full = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}?include_content=true`, {
      headers: { cookie: `curio_session=${cookie}` },
    });
    // The descriptor did not echo the authored body in its metadata half.
    expect(JSON.stringify(body.artifact)).not.toContain('id=\\"painted\\"');
    expect((full.body as { version: { content: string } }).version.content).toContain('id="painted"');
  });

  it('binds the document to an exact historical version and never substitutes the current body', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness, 'viewer-descriptor-history@example.com');
    const slug = await createArtifact(harness, cookie, {
      title: 'Versioned HTML',
      type: 'text/html',
      content: '<!doctype html><html><body><h1 id="one">one</h1></body></html>',
    });
    await publish(harness, cookie, slug, 1, '<!doctype html><html><body><h1 id="two">two</h1></body></html>');

    const v1 = await descriptor(harness, slug, '?version=1', { cookie: `curio_session=${cookie}` });
    expect(v1.status).toBe(200);
    const one = v1.body as unknown as DescriptorBody;
    expect(one.artifact.version.version).toBe(1);
    expect(one.render_doc?.version).toBe(1);
    expect(one.render_doc?.html).toContain('id="one"');
    expect(one.render_doc?.html).not.toContain('id="two"');

    const current = await descriptor(harness, slug, '', { cookie: `curio_session=${cookie}` });
    const latest = current.body as unknown as DescriptorBody;
    expect(latest.artifact.version.version).toBe(2);
    expect(latest.render_doc?.version).toBe(2);
    expect(latest.render_doc?.html).toContain('id="two"');
    expect(latest.render_doc?.html).not.toContain('id="one"');
  });

  it('still sends exact source for source-driven viewers, which cannot paint from metadata', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness, 'viewer-descriptor-markdown@example.com');
    const slug = await createArtifact(harness, cookie, {
      title: 'Notes',
      type: 'text/markdown',
      content: '# first body\n',
    });
    await publish(harness, cookie, slug, 1, '# second body\n');

    const v1 = await descriptor(harness, slug, '?version=1', { cookie: `curio_session=${cookie}` });
    expect(v1.status).toBe(200);
    const body = v1.body as unknown as DescriptorBody;
    expect(body.render_doc).toBeNull();
    expect(body.artifact.version.content).toBe('# first body\n');
    expect(body.artifact.comments).toBeUndefined();

    const current = await descriptor(harness, slug, '', { cookie: `curio_session=${cookie}` });
    expect((current.body as unknown as DescriptorBody).artifact.version.content).toBe('# second body\n');
  });

  it('clamps anonymous public-link viewers to the current version in both halves', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const h = harness;
    const cookie = await signIn(h, 'viewer-descriptor-public@example.com');
    const slug = await createArtifact(h, cookie, {
      title: 'Public HTML',
      type: 'text/html',
      content: '<!doctype html><html><body><h1 id="v1">v1</h1></body></html>',
    });
    await publish(h, cookie, slug, 1, '<!doctype html><html><body><h1 id="v2">v2</h1></body></html>');
    const shared = await jsonRequest(h.app, `/api/v1/artifacts/${slug}/public`, {
      method: 'POST',
      headers: { cookie: `curio_session=${cookie}`, origin: h.config.baseUrl },
      body: JSON.stringify({ public: true }),
    });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);

    const anonymous = await descriptor(h, slug, '?version=1');
    expect(anonymous.status).toBe(200);
    const body = anonymous.body as unknown as DescriptorBody;
    expect(body.artifact.current_version).toBe(2);
    expect(body.artifact.version.version).toBe(2);
    expect(body.render_doc?.version).toBe(2);
    expect(body.render_doc?.html).toContain('id="v2"');
    expect(body.render_doc?.html).not.toContain('id="v1"');
  });

  it('uses RENDER_ORIGIN mode for the executable document while keeping the metadata source-free', async () => {
    harness = await createHarness({
      env: {
        BASE_URL: 'https://curio.example.com',
        RENDER_ORIGIN: 'https://render.curio.example.com',
      },
    });
    const h = harness;
    const cookie = await signIn(h, 'viewer-descriptor-origin@example.com');
    const slug = await createArtifact(h, cookie, {
      title: 'Origin HTML',
      type: 'text/html',
      content: '<!doctype html><html><body><p>origin</p></body></html>',
    });
    const result = await descriptor(h, slug, '', { cookie: `curio_session=${cookie}` });
    expect(result.status).toBe(200);
    const body = result.body as unknown as DescriptorBody;
    expect(body.artifact.version.content).toBeNull();
    expect(body.render_doc?.mode).toBe('origin');
    expect(body.render_doc?.src).toMatch(
      /^https:\/\/render\.curio\.example\.com\/r\/[^/]+\/v\/1\/[0-9]+\.[A-Za-z0-9_-]+\/$/,
    );
    expect(body.render_doc?.html).toBeUndefined();
  });

  it('preserves bundle file names without sending bundle bodies in the metadata half', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness, 'viewer-descriptor-bundle@example.com');
    const slug = await createArtifact(harness, cookie, {
      title: 'Bundle identity',
      type: 'text/html',
      files: {
        'index.html': '<!doctype html><html><body><p>bundle</p></body></html>',
        'app.js': 'export const ok = true;',
      },
    });

    const result = await descriptor(harness, slug, '', { cookie: `curio_session=${cookie}` });
    expect(result.status).toBe(200);
    const body = result.body as unknown as DescriptorBody;
    expect(body.artifact.version.files).toBeNull();
    expect(body.file_manifest.sort()).toEqual(['app.js', 'index.html']);
    // The render document still carries the executable bundle.
    expect(body.render_doc?.html).toContain('<p>bundle</p>');
  });

  it('rejects a malformed version before reading the artifact', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness, 'viewer-descriptor-version@example.com');
    const slug = await createArtifact(harness, cookie, {
      title: 'Bad version',
      type: 'text/html',
      content: '<!doctype html><html><body><p>bad</p></body></html>',
    });
    for (const query of ['?version=0', '?version=-1', '?version=nope']) {
      const result = await descriptor(harness, slug, query, { cookie: `curio_session=${cookie}` });
      expect(result.status, query).toBe(400);
      expect(result.body).toMatchObject({ error: 'invalid_request' });
    }
  });

  it('refuses to pair metadata and a document that still disagree after public re-clamp', async () => {
    harness = await createHarness();
    const h = harness;
    const metadata = (version: number): Record<string, unknown> => ({
      slug: 'race-slug',
      url: '/a/race-slug',
      resource_uri: 'curio://race-slug',
      id: 'artifact-id',
      title: 'Race',
      type: 'text/html',
      capabilities: [],
      current_version: version,
      version: { version, type: 'text/html', content: null, files: null, capabilities: [] },
    });
    let metadataReads = 0;
    const deps = {
      config: h.config,
      repo: h.repo,
      policy: h.curio.deps.policy,
      artifacts: {
        get: async () => {
          metadataReads += 1;
          return metadata(3);
        },
        loadForRender: async () => ({
          artifact: { slug: 'race-slug', title: 'Race', type: 'text/html', id: 'artifact-id' },
          version: {
            version: 4,
            title: 'Race',
            type: 'text/html',
            content: '<!doctype html><html><body><p>v4</p></body></html>',
            files: null,
            capabilities: [],
          },
        }),
      },
    } as never;

    await expect(
      loadViewerDescriptor(deps, {} as never, 'race-slug'),
    ).rejects.toMatchObject({ status: 409, code: 'viewer_descriptor_race' });
    expect(metadataReads).toBe(2);
  });

  it('refuses readers without a grant exactly like the artifact read', async () => {
    harness = await createHarness();
    const h = harness;
    const ownerCookie = await signIn(h, 'viewer-descriptor-owner@example.com');
    const strangerCookie = await signIn(h, 'viewer-descriptor-stranger@example.com');
    const slug = await createArtifact(h, ownerCookie, {
      title: 'Private HTML',
      type: 'text/html',
      content: '<!doctype html><html><body><p>private</p></body></html>',
    });

    const denied = await descriptor(h, slug, '', { cookie: `curio_session=${strangerCookie}` });
    const deniedRead = await jsonRequest(h.app, `/api/v1/artifacts/${slug}`, {
      headers: { cookie: `curio_session=${strangerCookie}` },
    });
    expect(denied.status).toBe(403);
    expect(deniedRead.status).toBe(403);
    expect(denied.body).toEqual(deniedRead.body);
    expect(JSON.stringify(denied.body)).not.toContain('Private HTML');
  });
});

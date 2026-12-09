/**
 * Proposal preview documents (M24): the exact base version and the exact staged payload of a
 * proposal, rendered in the sandbox on both hosts behind tokens of their own purpose.
 *
 * A preview is read-only. It grants no sandbox capability and no BYOK key whatever the base
 * version declares, serves only immutable snapshots (a pruned base version is refused, never
 * replaced by the live content), and its tokens cannot be replayed against another proposal,
 * the other side, another artifact, or the version render routes.
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { createHarness, testConfig, type Harness } from './helpers.js';
import { createArtifact, signIn, webRequest, type Session } from './support.js';
import {
  RENDER_TOKEN_TTL_MS,
  issueProposalRenderToken,
  issueRenderToken,
  verifyProposalRenderToken,
  verifyRenderToken,
  type ProposalRenderBinding,
} from '../src/services/render.js';
import {
  buildProposalOriginDocument,
  buildProposalRenderDocument,
  loadProposalRenderSource,
  type ProposalRenderResult,
} from '../src/services/proposalRender.js';
import { cleanAssetIds } from '../src/services/render.js';
import { envPolicy } from '../src/services/policy.js';
import type { ArtifactVersion, EditProposal } from '../src/db/types.js';

const RENDER_ORIGIN = 'http://render.localhost:3000';
const BASE = 'http://localhost:3000';
const SECRET = 'proposal-render-secret-proposal-render-secret-32';
const CAPABILITY_APIS = ['api.storage', 'api.ai', 'api.connectors', 'api.download'];

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

/** A request that arrives on the render hostname (hostGuard keys off the Host header). */
function renderFetch(h: Harness, path: string, init: { method?: string } = {}): Promise<Response> {
  return Promise.resolve(
    h.app.fetch(new Request(`${RENDER_ORIGIN}${path}`, { ...init, headers: { host: 'render.localhost' } })),
  );
}

async function stage(h: Harness, session: Session, slug: string, body: Record<string, unknown>): Promise<string> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}/proposals`, { method: 'POST', body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as { proposal: { id: string } }).proposal.id;
}

async function publish(h: Harness, session: Session, slug: string, body: Record<string, unknown>): Promise<void> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}`, { method: 'PUT', body });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** The descriptor the authenticated API route hands to the web drawer, built exactly as that route would. */
async function proposalDoc(h: Harness, slug: string, proposalId: string, side: 'base' | 'staged'): Promise<ProposalRenderResult> {
  const artifact = (await h.repo.findArtifactBySlug(slug))!;
  const proposal = (await h.repo.findProposal(proposalId))!;
  const base = (await h.repo.findVersion(artifact.id, proposal.baseVersion)) ?? null;
  return buildProposalRenderDocument({
    config: h.config,
    policy: envPolicy(h.config),
    artifact,
    proposal,
    side,
    base,
    assetIds: await cleanAssetIds(h.repo, artifact.id),
  });
}

function tokenOf(result: ProposalRenderResult): string {
  const source = result.src ?? result.html ?? '';
  const match = source.match(/\/p\/[^/]+\/(base|staged)\/(\d+\.[A-Za-z0-9_-]{43})\//);
  expect(match, 'the preview must carry a proposal token').toBeTruthy();
  return match![2]!;
}

/** Path of a proposal preview on a host: `/r/:slug/p/:id/:side/:token/<file>` or its signed `/api/v1/render` twin. */
function previewPath(result: ProposalRenderResult, file = ''): string {
  const match = (result.src ?? result.html ?? '').match(/(\/(?:r|api\/v1\/render)\/[^"\s]+?\/p\/[^/]+\/(?:base|staged)\/\d+\.[A-Za-z0-9_-]{43}\/)/);
  expect(match, 'the preview must address proposal-scoped resources').toBeTruthy();
  return `${match![1]!}${file}`;
}

function versionFixture(content: string, type = 'text/html', capabilities: string[] = []): ArtifactVersion {
  return {
    id: 'v1',
    artifactId: 'a1',
    version: 1,
    title: 'Widget',
    type,
    language: null,
    content,
    files: null,
    compiledJs: null,
    contentSha256: createHash('sha256').update(`base:${content}`).digest('hex'),
    byteSize: content.length,
    capabilities: capabilities as ArtifactVersion['capabilities'],
    changeNote: null,
    createdBy: null,
    createdVia: 'web',
    sessionId: null,
    createdAt: Date.now(),
  };
}

function proposalFixture(proposal: Partial<EditProposal> = {}): EditProposal {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    artifactId: 'a1',
    baseVersion: 1,
    title: 'Proposed change',
    summary: null,
    content: '<!doctype html><p>staged bytes</p>',
    files: null,
    compiledJs: null,
    contentSha256: createHash('sha256').update('staged').digest('hex'),
    byteSize: 40,
    status: 'open',
    authorId: 'u1',
    authorVia: 'web',
    createdAt: Date.now(),
    resolvedBy: null,
    resolvedAt: null,
    rejectionReason: null,
    mergedVersion: null,
    patches: null,
    predecessorId: null,
    linkKind: null,
    ...proposal,
  };
}

const UNIT_ARTIFACT = { id: 'a1', slug: 'quiet-harbor-4f2a', title: 'Widget', type: 'text/html' };

describe('proposal preview tokens', () => {
  const binding: ProposalRenderBinding = {
    slug: 'quiet-harbor-4f2a',
    proposalId: '11111111-1111-4111-8111-111111111111',
    side: 'staged',
    baseVersion: 1,
    contentSha256: 'a'.repeat(64),
  };

  it('expires after RENDER_TOKEN_TTL_MS and is bound to purpose, slug, proposal, side, base version and payload', () => {
    const now = Date.now();
    const token = issueProposalRenderToken(SECRET, binding, now);
    expect(token).toMatch(/^\d+\.[A-Za-z0-9_-]{43}$/);
    expect(verifyProposalRenderToken(SECRET, { ...binding, token, now: now + 1000 })).toBe(true);
    expect(verifyProposalRenderToken(SECRET, { ...binding, token, now: now + RENDER_TOKEN_TTL_MS })).toBe(false);
    expect(verifyProposalRenderToken(SECRET, { ...binding, token: `${token.slice(0, -1)}x`, now: now + 1000 })).toBe(false);
    expect(verifyProposalRenderToken(SECRET, { ...binding, token: 'not-a-token' })).toBe(false);
    expect(verifyProposalRenderToken('another-secret-another-secret-another-32', { ...binding, token })).toBe(false);
    // Every bound field on its own invalidates the token.
    for (const override of [
      { slug: 'loud-harbor-9z9z' },
      { proposalId: '22222222-2222-4222-8222-222222222222' },
      { side: 'base' as const },
      { baseVersion: 2 },
      { contentSha256: 'b'.repeat(64) },
    ]) {
      expect(verifyProposalRenderToken(SECRET, { ...binding, ...override, token, now: now + 1000 }), JSON.stringify(override)).toBe(false);
    }
  });

  it('never verifies as a version render token, and a version token never verifies as a proposal token', () => {
    const proposalToken = issueProposalRenderToken(SECRET, binding);
    const versionToken = issueRenderToken(SECRET, { slug: binding.slug, version: binding.baseVersion });
    expect(verifyRenderToken(SECRET, { slug: binding.slug, version: 1, token: proposalToken })).toBe(false);
    expect(verifyProposalRenderToken(SECRET, { ...binding, token: versionToken })).toBe(false);
  });
});

describe('proposal preview builder (unit)', () => {
  it('renders the staged payload with no capabilities and no BYOK, whatever the base version declares', () => {
    const config = testConfig();
    const base = versionFixture('<!doctype html><p>base bytes</p>', 'text/html', ['downloads', 'storage', 'ai.complete', 'connectors']);
    const doc = buildProposalRenderDocument({
      config,
      policy: envPolicy(config),
      artifact: UNIT_ARTIFACT,
      proposal: proposalFixture(),
      side: 'staged',
      base,
    });
    expect(doc.mode).toBe('srcdoc');
    expect(doc.side).toBe('staged');
    expect(doc.proposal_id).toBe(proposalFixture().id);
    expect(doc.base_version).toBe(1);
    expect(doc.content_sha256).toBe(proposalFixture().contentSha256);
    expect(doc.capabilities).toEqual([]);
    expect(doc.byok_allowed).toBe(false);
    expect(doc.src).toBeUndefined();
    expect(doc.html).toContain('<p>staged bytes</p>');
    expect(doc.html).not.toContain('base bytes');
    expect(doc.html).toContain('var CAPS = [];');
    for (const api of CAPABILITY_APIS) expect(doc.html, api).not.toContain(api);
    // Ordinary srcdoc shell: meta CSP with no network egress and the offline import map.
    expect(doc.html).toContain("default-src 'none'");
    expect(doc.html).toContain("connect-src 'none'");
    expect(doc.html).toContain('<script type="importmap">');
    // A plain HTML payload has no bundle resources, so nothing addresses the version-scoped path.
    expect(doc.html).not.toContain('/api/v1/render/quiet-harbor-4f2a/v/');
    expect(doc.html).not.toContain('/r/quiet-harbor-4f2a/');
  });

  it('renders the base side from the exact base version, stripped of capabilities, and fails closed without it', () => {
    const config = testConfig();
    const base = versionFixture('<!doctype html><p>base bytes</p>', 'text/html', ['downloads', 'storage']);
    const doc = buildProposalRenderDocument({
      config,
      policy: envPolicy(config),
      artifact: UNIT_ARTIFACT,
      proposal: proposalFixture(),
      side: 'base',
      base,
    });
    expect(doc.side).toBe('base');
    expect(doc.content_sha256).toBe(base.contentSha256);
    expect(doc.html).toContain('<p>base bytes</p>');
    expect(doc.html).not.toContain('staged bytes');
    expect(doc.capabilities).toEqual([]);
    expect(doc.byok_allowed).toBe(false);
    for (const api of CAPABILITY_APIS) expect(doc.html, api).not.toContain(api);
    // The base version row keeps its capabilities; only the preview is reduced.
    expect(base.capabilities).toEqual(['downloads', 'storage']);

    expect(() =>
      buildProposalRenderDocument({ config, policy: envPolicy(config), artifact: UNIT_ARTIFACT, proposal: proposalFixture(), side: 'base', base: null }),
    ).toThrow(/no longer exists/);
    // The staged side does not depend on the base version: the proposal itself is the source.
    const staged = buildProposalRenderDocument({ config, policy: envPolicy(config), artifact: UNIT_ARTIFACT, proposal: proposalFixture(), side: 'staged', base: null });
    expect(staged.html).toContain('<p>staged bytes</p>');
    expect(staged.content_sha256).toBe(proposalFixture().contentSha256);
  });

  it('addresses staged app.js and relative bundle files under the proposal path in srcdoc mode', () => {
    const config = testConfig();
    const reactBase = versionFixture('export default function App() { return <p>base</p>; }', 'application/vnd.curio.react', ['downloads']);
    const react = buildProposalRenderDocument({
      config,
      policy: envPolicy(config),
      artifact: { ...UNIT_ARTIFACT, type: 'application/vnd.curio.react' },
      proposal: proposalFixture({ content: 'export default function App() { return <p>staged</p>; }', compiledJs: 'export default function App() { return React.createElement("p", null, "staged"); }' }),
      side: 'staged',
      base: reactBase,
    });
    const appUrl = react.html!.match(/import App from "([^"]+)"/)![1]!;
    expect(appUrl).toMatch(new RegExp(`^${BASE}/api/v1/render/${UNIT_ARTIFACT.slug}/p/${proposalFixture().id}/staged/\\d+\\.[A-Za-z0-9_-]{43}/app\\.js$`));
    expect(react.html).not.toContain('/v/1/');

    const bundle = buildProposalRenderDocument({
      config,
      policy: envPolicy(config),
      artifact: UNIT_ARTIFACT,
      proposal: proposalFixture({
        content: null,
        files: {
          'index.html': '<!doctype html><html><head><link rel="stylesheet" href="./styles.css"></head><body><script type="module" src="app.js"></script></body></html>',
          'styles.css': 'body{color:#123}',
          'app.js': 'export const ok = true;',
        },
      }),
      side: 'staged',
      base: versionFixture('<!doctype html><html><body><p>base</p></body></html>'),
    });
    const escaped = `${BASE}/api/v1/render/${UNIT_ARTIFACT.slug}/p/${proposalFixture().id}/staged/`.replace(/[./]/g, '\\$&');
    expect(bundle.html).toMatch(new RegExp(`href="${escaped}\\d+\\.[A-Za-z0-9_-]{43}/styles\\.css"`));
    expect(bundle.html).toMatch(new RegExp(`src="${escaped}\\d+\\.[A-Za-z0-9_-]{43}/app\\.js"`));
    expect(bundle.html).not.toContain('<p>base</p>');
    expect(bundle.html).not.toContain('/v/1/');
  });

  it('returns a /r/:slug/p/:id/:side/:token descriptor in origin mode', () => {
    const config = testConfig({ RENDER_ORIGIN });
    const base = versionFixture('<!doctype html><p>base bytes</p>', 'text/html', ['downloads']);
    const staged = buildProposalRenderDocument({
      config,
      policy: envPolicy(config),
      artifact: UNIT_ARTIFACT,
      proposal: proposalFixture(),
      side: 'staged',
      base,
    });
    expect(staged.mode).toBe('origin');
    expect(staged.html).toBeUndefined();
    expect(staged.src).toMatch(
      new RegExp(`^${RENDER_ORIGIN}/r/${UNIT_ARTIFACT.slug}/p/${proposalFixture().id}/staged/\\d+\\.[A-Za-z0-9_-]{43}/$`),
    );
    expect(staged.capabilities).toEqual([]);
    expect(staged.byok_allowed).toBe(false);
    expect(verifyProposalRenderToken(config.sessionSecret, {
      slug: UNIT_ARTIFACT.slug,
      proposalId: proposalFixture().id,
      side: 'staged',
      baseVersion: 1,
      contentSha256: proposalFixture().contentSha256,
      token: tokenOf(staged),
    })).toBe(true);

    const html = buildProposalOriginDocument({
      config,
      policy: envPolicy(config),
      artifact: UNIT_ARTIFACT,
      proposal: proposalFixture(),
      side: 'staged',
      base,
      token: tokenOf(staged),
    });
    expect(html).toContain('<p>staged bytes</p>');
    expect(html).not.toContain('api.download');
    expect(html).not.toContain('"downloads"');
  });
});

describe('proposal previews in srcdoc mode (BASE_URL)', () => {
  it('serves staged bundle resources as inert bytes and never executable HTML on BASE_URL', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-srcdoc@example.com');
    const bundle = await createArtifact(harness, owner, {
      title: 'Bundle',
      type: 'text/html',
      content: '<!doctype html><html><body><p>base one</p></body></html>',
      capabilities: ['downloads'],
    });
    const proposalId = await stage(harness, owner, bundle.slug, {
      title: 'Restyle',
      files: {
        'index.html': '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><p>staged two</p><script type="module" src="app.js"></script></body></html>',
        'styles.css': 'body{color:#123}',
        'app.js': 'export const ok = "staged";',
      },
    });
    const doc = await proposalDoc(harness, bundle.slug, proposalId, 'staged');
    expect(doc.mode).toBe('srcdoc');
    expect(doc.html).toContain('<p>staged two</p>');
    expect(doc.html).not.toContain('base one');
    expect(doc.html).not.toContain('api.download');
    expect(doc.html).not.toContain('"downloads"');

    const cssUrl = doc.html!.match(/href="([^"]*\/styles\.css)"/)![1]!;
    expect(cssUrl).toMatch(new RegExp(`^${BASE}/api/v1/render/${bundle.slug}/p/${proposalId}/staged/\\d+\\.[A-Za-z0-9_-]{43}/styles\\.css$`));
    const css = await harness.app.fetch(new Request(cssUrl));
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toContain('text/css');
    expect(await css.text()).toBe('body{color:#123}');
    const js = await harness.app.fetch(new Request(doc.html!.match(/src="([^"]*\/app\.js)"/)![1]!));
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('text/javascript');
    expect(await js.text()).toBe('export const ok = "staged";');
    for (const res of [css, js]) {
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    // The bundle's HTML is inert on BASE_URL, exactly like a version render's signed files.
    const html = await harness.app.fetch(new Request(`${BASE}${previewPath(doc, 'index.html')}`));
    expect(html.status).toBe(200);
    expect(html.headers.get('content-type')).toContain('text/plain');
    expect(await html.text()).toContain('<p>staged two</p>');

    // The document itself is only ever an API descriptor; nothing navigable lives on BASE_URL.
    const onBase = await harness.app.fetch(new Request(`${BASE}/r/${bundle.slug}/p/${proposalId}/staged/${tokenOf(doc)}/`), {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(onBase.status).toBe(404);
    expect(onBase.headers.get('content-type') ?? '').not.toContain('text/html');
  });

  it('serves the staged and base sides of a React proposal from their own compiled modules', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-react-srcdoc@example.com');
    const widget = await createArtifact(harness, owner, {
      title: 'Counter',
      type: 'application/vnd.curio.react',
      content: 'export default function App() { return <p>BASE-MARKER</p>; }',
      capabilities: ['downloads'],
    });
    const proposalId = await stage(harness, owner, widget.slug, {
      title: 'Rename label',
      content: 'export default function App() { return <p>STAGED-MARKER</p>; }',
    });

    const staged = await proposalDoc(harness, widget.slug, proposalId, 'staged');
    const stagedJs = await harness.app.fetch(new Request(`${BASE}${previewPath(staged, 'app.js')}`));
    expect(stagedJs.status).toBe(200);
    expect(stagedJs.headers.get('content-type')).toContain('text/javascript');
    const stagedText = await stagedJs.text();
    expect(stagedText).toContain('STAGED-MARKER');
    expect(stagedText).not.toContain('BASE-MARKER');

    const base = await proposalDoc(harness, widget.slug, proposalId, 'base');
    const baseJs = await harness.app.fetch(new Request(`${BASE}${previewPath(base, 'app.js')}`));
    expect(baseJs.status).toBe(200);
    const baseText = await baseJs.text();
    expect(baseText).toContain('BASE-MARKER');
    expect(baseText).not.toContain('STAGED-MARKER');
    // The base version declared `downloads`; neither preview document exposes it.
    expect(base.capabilities).toEqual([]);
    expect(base.html).not.toContain('api.download');
    expect(staged.html).not.toContain('api.download');
  });

  it('rewrites only the artifact\u2019s clean uploaded assets into signed, cookie-less URLs', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-assets-srcdoc@example.com');
    const page = await createArtifact(harness, owner, { title: 'Logo page', type: 'text/html', content: '<p>placeholder</p>' });
    const other = await createArtifact(harness, owner, { title: 'Other', type: 'text/html', content: '<p>other</p>' });
    const upload = async (slug: string): Promise<string> => {
      const form = new FormData();
      form.append('file', new Blob([await sharp({ create: { width: 8, height: 8, channels: 3, background: '#3366ff' } }).png().toBuffer()], { type: 'image/png' }), 'logo.png');
      const res = await harness!.app.fetch(
        new Request(`${BASE}/api/v1/artifacts/${slug}/assets`, {
          method: 'POST',
          headers: { cookie: `curio_session=${owner.cookie}`, origin: harness!.config.baseUrl },
          body: form,
        }),
      );
      const text = await res.text();
      expect(res.status, text).toBe(201);
      return (JSON.parse(text) as { asset: { id: string } }).asset.id;
    };
    const own = await upload(page.slug);
    const foreign = await upload(other.slug);
    const restUrl = (slug: string, id: string): string => `/api/v1/artifacts/${slug}/assets/${id}`;
    const proposalId = await stage(harness, owner, page.slug, {
      title: 'Add logos',
      content: `<!doctype html><html><body><img id="own" src="${restUrl(page.slug, own)}"><img id="foreign" src="${restUrl(page.slug, foreign)}"></body></html>`,
    });

    const doc = await proposalDoc(harness, page.slug, proposalId, 'staged');
    const html = doc.html!;
    const signed = html.match(new RegExp(`${BASE}/api/v1/render/assets/${own}/([A-Za-z0-9_.-]+)`));
    expect(signed, 'the artifact\u2019s clean asset gets a signed URL').toBeTruthy();
    expect(html).toContain(`<img id="own" src="${signed![0]}">`);
    expect(html).not.toContain(restUrl(page.slug, own));
    // Another artifact's asset is never signed for this proposal, even under this slug.
    expect(html).toContain(`<img id="foreign" src="${restUrl(page.slug, foreign)}">`);
    expect(html).not.toContain(`/api/v1/render/assets/${foreign}/`);
    const asset = await harness.app.fetch(new Request(signed![0]));
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toBe('image/png');
    expect(asset.headers.get('set-cookie')).toBeNull();
  });

  it('refuses missing or pruned sources and tokens from another proposal, side or purpose', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'preview-denied-srcdoc@example.com');
    const doc = await createArtifact(harness, owner, { title: 'Notes', type: 'text/html', content: '<p>v1 body</p>' });
    const proposalId = await stage(harness, owner, doc.slug, { title: 'Edit', content: '<p>staged body</p>' });
    const staged = await proposalDoc(harness, doc.slug, proposalId, 'staged');
    expect(staged.html).toContain('<p>staged body</p>');
    // Minted exactly as the builder does, from the proposal's own immutable fields.
    const binding: ProposalRenderBinding = {
      slug: doc.slug,
      proposalId,
      side: 'staged',
      baseVersion: 1,
      contentSha256: (await harness.repo.findProposal(proposalId))!.contentSha256,
    };
    const token = issueProposalRenderToken(harness.config.sessionSecret, binding);
    const path = (side: string, tok = token, file = 'index.html'): string =>
      `/api/v1/render/${doc.slug}/p/${proposalId}/${side}/${tok}/${file}`;

    // The staged side is served; the base side serves v1's bytes, not the live content.
    await publish(harness, owner, doc.slug, { parent_version: 1, content: '<p>v2 LIVE body</p>' });
    const base = await proposalDoc(harness, doc.slug, proposalId, 'base');
    expect(base.html).toContain('<p>v1 body</p>');
    expect(base.html).not.toContain('LIVE body');
    expect((await loadProposalRenderSource(harness.repo, doc.slug, proposalId, 'base'))?.snapshot.content).toBe('<p>v1 body</p>');

    // The same token cannot be moved to the other side, and a version token is not a proposal token.
    expect((await harness.app.fetch(new Request(`${BASE}${path('base')}`))).status).toBe(403);
    const versionToken = issueRenderToken(harness.config.sessionSecret, { slug: doc.slug, version: 1 });
    expect((await harness.app.fetch(new Request(`${BASE}${path('staged', versionToken)}`))).status).toBe(403);
    expect((await harness.app.fetch(new Request(`${BASE}${path('staged', `${token.slice(0, -1)}x`)}`))).status).toBe(403);
    // A token whose binding differs in any one field (here: the payload hash) is refused too.
    const rehashed = issueProposalRenderToken(harness.config.sessionSecret, { ...binding, contentSha256: '0'.repeat(64) });
    expect((await harness.app.fetch(new Request(`${BASE}${path('staged', rehashed)}`))).status).toBe(403);
    expect((await harness.app.fetch(new Request(`${BASE}${path('other')}`))).status).toBe(404);
    // Sanity: the untouched token still works after those refusals.
    const served = await harness.app.fetch(new Request(`${BASE}${path('staged')}`));
    expect(served.status).toBe(200);
    expect(await served.text()).toContain('staged body');
    expect(served.headers.get('set-cookie')).toBeNull();

    // A pruned base version fails closed on the base side; the staged side keeps serving the proposal.
    expect(await harness.repo.deleteVersion(doc.id, 1)).toBe(true);
    const pruned = await harness.app.fetch(new Request(`${BASE}${path('base')}`));
    expect(pruned.status).toBe(404);
    expect(await pruned.text()).toBe('{"error":"not_found"}');
    const stillStaged = await harness.app.fetch(new Request(`${BASE}${path('staged')}`));
    expect(stillStaged.status).toBe(200);
    expect(await stillStaged.text()).toContain('staged body');
    // A proposal id that matches nothing is refused the same way.
    const unknown = `/api/v1/render/${doc.slug}/p/00000000-0000-4000-8000-000000000000/staged/${token}/index.html`;
    expect((await harness.app.fetch(new Request(`${BASE}${unknown}`))).status).toBe(404);
  });
});

describe('proposal previews on RENDER_ORIGIN', () => {
  it('serves the selected side and its own resources with the ordinary render CSP and no capabilities', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN } });
    const owner = await signIn(harness, 'preview-origin@example.com');
    const widget = await createArtifact(harness, owner, {
      title: 'Counter',
      type: 'application/vnd.curio.react',
      content: 'export default function App() { return <p>BASE-MARKER</p>; }',
      capabilities: ['downloads'],
    });
    const bundle = await createArtifact(harness, owner, {
      title: 'Bundle',
      type: 'text/html',
      content: '<!doctype html><html><body><p>base one</p></body></html>',
    });
    const widgetProposal = await stage(harness, owner, widget.slug, {
      title: 'Rename label',
      content: 'export default function App() { return <p>STAGED-MARKER</p>; }',
    });
    const bundleProposal = await stage(harness, owner, bundle.slug, {
      title: 'Restyle',
      files: {
        'index.html': '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><p>staged two</p></body></html>',
        'styles.css': 'body{color:#123}',
      },
    });

    const staged = await proposalDoc(harness, widget.slug, widgetProposal, 'staged');
    expect(staged.mode).toBe('origin');
    expect(staged.capabilities).toEqual([]);
    expect(staged.byok_allowed).toBe(false);
    const document = await renderFetch(harness, new URL(staged.src!).pathname);
    expect(document.status).toBe(200);
    expect(document.headers.get('content-type')).toContain('text/html');
    expect(document.headers.get('set-cookie')).toBeNull();
    const csp = document.headers.get('content-security-policy')!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain(`frame-ancestors ${BASE}`);
    expect(csp).not.toContain('frame-ancestors http://localhost:3000 ');
    const html = await document.text();
    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain('var CAPS = [];');
    for (const api of CAPABILITY_APIS) expect(html, api).not.toContain(api);
    expect(html).toContain(`import App from "${RENDER_ORIGIN}${previewPath(staged, 'app.js')}";`);

    const app = await renderFetch(harness, previewPath(staged, 'app.js'));
    expect(app.status).toBe(200);
    expect(app.headers.get('content-type')).toContain('text/javascript');
    expect(app.headers.get('set-cookie')).toBeNull();
    const appText = await app.text();
    expect(appText).toContain('STAGED-MARKER');
    expect(appText).not.toContain('BASE-MARKER');
    const basePath = previewPath(await proposalDoc(harness, widget.slug, widgetProposal, 'base'), 'app.js');
    const baseText = await (await renderFetch(harness, basePath)).text();
    expect(baseText).toContain('BASE-MARKER');
    expect(baseText).not.toContain('STAGED-MARKER');

    // Relative bundle files resolve against the proposal document URL.
    const bundleDoc = await proposalDoc(harness, bundle.slug, bundleProposal, 'staged');
    const bundleHtml = await (await renderFetch(harness, new URL(bundleDoc.src!).pathname)).text();
    expect(bundleHtml).toContain('<p>staged two</p>');
    expect(bundleHtml).toContain('href="styles.css"');
    const css = await renderFetch(harness, previewPath(bundleDoc, 'styles.css'));
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toContain('text/css');
    expect(await css.text()).toBe('body{color:#123}');

    // Host isolation: `/r/*` never serves on BASE_URL, and the signed API twin never serves on the render host.
    const onBase = await harness.app.fetch(new Request(`${BASE}${previewPath(staged, 'app.js')}`), {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(onBase.status).toBe(404);
    const signedOnRender = await renderFetch(harness, previewPath(staged, 'app.js').replace('/r/', '/api/v1/render/'));
    expect(signedOnRender.status).toBe(404);
    expect((await renderFetch(harness, '/api/v1/render/assets/x/y')).status).toBe(404);
  });

  it('rejects tokens from another proposal, side, artifact or purpose, and unknown sides', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN } });
    const owner = await signIn(harness, 'preview-origin-denied@example.com');
    const doc = await createArtifact(harness, owner, { title: 'Notes', type: 'text/html', content: '<!doctype html><html><body><p>v1 body</p></body></html>' });
    const sibling = await createArtifact(harness, owner, { title: 'Sibling', type: 'text/html', content: '<!doctype html><html><body><p>sibling</p></body></html>' });
    const proposalId = await stage(harness, owner, doc.slug, { title: 'Edit', content: '<!doctype html><html><body><p>staged body</p></body></html>' });
    const siblingProposal = await stage(harness, owner, sibling.slug, { title: 'Sibling edit', content: '<!doctype html><html><body><p>sibling staged</p></body></html>' });
    const token = tokenOf(await proposalDoc(harness, doc.slug, proposalId, 'staged'));
    const path = (side: string, tok = token): string => `/r/${doc.slug}/p/${proposalId}/${side}/${tok}/`;

    const denied = async (p: string, host: 'render' | 'base' = 'render'): Promise<Response> =>
      host === 'render' ? renderFetch(harness!, p) : harness!.app.fetch(new Request(`${BASE}${p}`));
    for (const [label, response] of [
      ['other side', await denied(path('base'))],
      ['tampered', await denied(path('staged', `${token.slice(0, -1)}x`))],
      ['version token', await denied(path('staged', issueRenderToken(harness.config.sessionSecret, { slug: doc.slug, version: 1 })))],
      ['expired', await denied(path('staged', issueProposalRenderToken(harness.config.sessionSecret, { slug: doc.slug, proposalId, side: 'staged', baseVersion: 1, contentSha256: (await harness.repo.findProposal(proposalId))!.contentSha256 }, Date.now() - RENDER_TOKEN_TTL_MS - 1000)))],
      ['malformed', await denied(path('staged', '1234567890123.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB'))],
    ] as const) {
      expect(response.status, label).toBe(403);
      expect(response.headers.get('content-type') ?? '', label).not.toContain('text/html');
      expect(response.headers.get('cache-control'), label).toBe('no-store');
      expect(await response.text(), label).not.toContain('staged body');
    }
    // Another artifact's slug, or a proposal id that belongs to another artifact, is simply not found.
    expect((await denied(`/r/${sibling.slug}/p/${proposalId}/staged/${token}/`)).status).toBe(404);
    expect((await denied(`/r/${doc.slug}/p/${siblingProposal}/staged/${token}/`)).status).toBe(404);
    expect((await denied(`/r/${doc.slug}/p/${proposalId}/draft/${token}/`)).status).toBe(404);
    expect((await denied(`/r/${doc.slug}/p/${proposalId}/staged/${token}/`, 'base')).status).toBe(404);

    // Sanity: the genuine URL serves the document and its bundle file on the render host only.
    const ok = await denied(path('staged'));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('staged body');
    const file = await denied(`${path('staged')}index.html`);
    expect(file.status).toBe(200);
    expect(await file.text()).toContain('staged body');
  });

  it('keeps frame-ancestors strict for a preview even when the artifact is public and embed-enabled', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN, POLICY_PUBLIC_LINKS: 'true', EMBED_FRAME_ANCESTORS: 'https://partner.example.com' } });
    const owner = await signIn(harness, 'preview-embed@example.com');
    const doc = await createArtifact(harness, owner, { title: 'Shared', type: 'text/html', content: '<p>v1</p>' });
    const proposalId = await stage(harness, owner, doc.slug, { title: 'Edit', content: '<p>staged</p>' });
    expect(
      (await webRequest(harness, owner, `/api/v1/artifacts/${doc.slug}/public`, { method: 'POST', body: { public: true } })).status,
    ).toBe(200);
    expect(
      (await webRequest(harness, owner, `/api/v1/artifacts/${doc.slug}/embed`, { method: 'POST', body: { embed_enabled: true } })).status,
    ).toBe(200);
    // The public, embeddable version render widens frame-ancestors…
    const versionDoc = await (async () => {
      const res = await harness!.app.fetch(
        new Request(`${BASE}/api/v1/artifacts/${doc.slug}/render-doc`, { headers: { cookie: `curio_session=${owner.cookie}` } }),
      );
      return (await res.json()) as { src: string };
    })();
    const versionCsp = (await renderFetch(harness, new URL(versionDoc.src).pathname)).headers.get('content-security-policy')!;
    expect(versionCsp).toContain('https://partner.example.com');
    // …but a proposal preview is a private review surface and keeps the ordinary CSP.
    const preview = await proposalDoc(harness, doc.slug, proposalId, 'staged');
    const previewCsp = (await renderFetch(harness, new URL(preview.src!).pathname)).headers.get('content-security-policy')!;
    expect(previewCsp).toBe(versionCsp.replace(' https://partner.example.com', ''));
    expect(previewCsp).not.toContain('partner.example.com');
  });
});

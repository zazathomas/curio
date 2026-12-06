/**
 * Uploaded assets inside sandboxed renders (CM-7, RD-2, RD-3).
 *
 * The web editor writes asset URLs as `/api/v1/artifacts/<slug>/assets/<id>`, a session-
 * authenticated BASE_URL route. A `sandbox="allow-scripts"` frame has an opaque origin and
 * no cookies, so it can neither attach the session nor (on RENDER_ORIGIN) reach `/api/*`.
 * The render pipeline therefore rewrites those URLs to short-lived signed ones:
 * `${RENDER_ORIGIN}/assets/<id>/<token>` in origin mode and
 * `${BASE_URL}/api/v1/render/assets/<id>/<token>` in srcdoc mode. Only the rendering
 * artifact's own clean assets are ever signed.
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { createHarness, jsonRequest, testConfig, type Harness } from './helpers.js';
import { createArtifact, signIn, webRequest, type Session } from './support.js';
import {
  RENDER_TOKEN_TTL_MS,
  buildOriginDocument,
  buildRenderDocument,
  cleanAssetIds,
  issueAssetToken,
  rewriteAssetUrls,
  verifyAssetToken,
} from '../src/services/render.js';
import { inlineAssetUrls } from '../src/services/standaloneHtml.js';
import { envPolicy } from '../src/services/policy.js';
import type { ArtifactVersion } from '../src/db/types.js';

const RENDER_ORIGIN = 'http://render.localhost:3000';
const BASE = 'http://localhost:3000';
const SECRET = 'render-assets-secret-render-assets-secret-32';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

interface UploadedAsset {
  id: string;
  sha256: string;
  bytes: number;
}

async function pngBytes(): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width: 12, height: 12, channels: 3, background: '#3366ff' } })
      .png()
      .toBuffer(),
  );
}

/** Upload through the real multipart route; the stored bytes are the re-encoded image. */
async function uploadImage(h: Harness, session: Session, slug: string): Promise<UploadedAsset> {
  const form = new FormData();
  form.append('file', new Blob([(await pngBytes()) as unknown as BlobPart], { type: 'image/png' }), 'logo.png');
  const response = await h.app.fetch(
    new Request(`${BASE}/api/v1/artifacts/${slug}/assets`, {
      method: 'POST',
      headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
      body: form,
    }),
  );
  const text = await response.text();
  expect(response.status, text).toBe(201);
  const asset = (JSON.parse(text) as { asset: UploadedAsset & { scan_state: string } }).asset;
  expect(asset.scan_state).toBe('clean');
  return { id: asset.id, sha256: asset.sha256, bytes: asset.bytes };
}

async function publish(h: Harness, session: Session, slug: string, body: Record<string, unknown>): Promise<void> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}`, { method: 'PUT', body });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function renderDoc(h: Harness, session: Session, slug: string): Promise<Record<string, unknown>> {
  const res = await jsonRequest(h.app, `/api/v1/artifacts/${slug}/render-doc`, {
    headers: { cookie: `curio_session=${session.cookie}` },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as Record<string, unknown>;
}

/** Fetch on the render hostname (hostGuard keys off the Host header). */
function renderFetch(h: Harness, path: string, init: { method?: string } = {}): Promise<Response> {
  return Promise.resolve(
    h.app.fetch(new Request(`${RENDER_ORIGIN}${path}`, { ...init, headers: { host: 'render.localhost' } })),
  );
}

function restUrl(slug: string, assetId: string): string {
  return `/api/v1/artifacts/${slug}/assets/${assetId}`;
}

function signedUrlFrom(html: string, prefix: string, assetId: string): { url: string; token: string } {
  const match = html.match(new RegExp(`${prefix.replace(/[./]/g, '\\$&')}/${assetId}/([A-Za-z0-9_.-]+)`));
  expect(match, `expected a signed URL for ${assetId} in the document`).toBeTruthy();
  return { url: match![0]!, token: match![1]! };
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function versionFixture(content: string, type = 'text/html'): ArtifactVersion {
  return {
    id: 'v1',
    artifactId: 'a1',
    version: 1,
    title: 'Assets',
    type,
    language: null,
    content,
    files: null,
    compiledJs: null,
    contentSha256: 'sha',
    byteSize: content.length,
    capabilities: [],
    changeNote: null,
    createdBy: null,
    createdVia: 'web',
    sessionId: null,
    createdAt: Date.now(),
  };
}

describe('asset URL rewriting (unit)', () => {
  const owned = new Set(['own-1']);

  it('signs only the artifact\'s own asset ids and leaves everything else untouched', () => {
    const html = [
      `<img src="/api/v1/artifacts/mine/assets/own-1">`,
      `<img src="/api/v1/artifacts/someone-else/assets/own-1">`,
      `<img src="/api/v1/artifacts/mine/assets/foreign-9">`,
      `<img src="/api/v1/artifacts/mine/assets/gone-2/sub">`,
      `<div style="background-image:url('/api/v1/artifacts/mine/assets/own-1')">`,
    ].join('\n');
    const out = rewriteAssetUrls(html, owned, SECRET, { base: 'https://render.example.com', prefix: '/assets' });
    const signed = [...out.matchAll(/https:\/\/render\.example\.com\/assets\/(own-1)\/([A-Za-z0-9_.-]+)/g)];
    expect(signed).toHaveLength(3);
    for (const [, assetId, token] of signed) expect(verifyAssetToken(SECRET, { assetId: assetId!, token: token! })).toBe(true);
    // Ownership is decided by the id, never by the slug in the URL; unknown ids stay as written.
    expect(out).toContain(`src="/api/v1/artifacts/mine/assets/foreign-9"`);
    expect(out).toContain(`src="/api/v1/artifacts/mine/assets/gone-2/sub"`);
    expect(out).not.toContain('/api/v1/artifacts/mine/assets/own-1');
    expect(out).not.toContain('/api/v1/artifacts/someone-else/assets/own-1');
  });

  it('is a no-op without assets and idempotent on already-signed URLs', () => {
    expect(rewriteAssetUrls('<img src="/api/v1/artifacts/m/assets/x">', new Set(), SECRET, { base: 'https://r', prefix: '/assets' })).toBe(
      '<img src="/api/v1/artifacts/m/assets/x">',
    );
    const once = rewriteAssetUrls('<img src="/api/v1/artifacts/m/assets/own-1">', owned, SECRET, { base: 'https://r', prefix: '/assets' });
    expect(rewriteAssetUrls(once, owned, SECRET, { base: 'https://r', prefix: '/assets' })).toBe(once);
  });

  it('issues tokens that expire after RENDER_TOKEN_TTL_MS and are timing-safely verified', () => {
    const mintedAt = Date.now() - RENDER_TOKEN_TTL_MS - 60_000;
    const token = rewriteAssetUrls('/api/v1/artifacts/m/assets/own-1', owned, SECRET, { base: 'https://r', prefix: '/assets' }, mintedAt)
      .split('/')
      .pop()!;
    // Valid when checked against a clock inside its TTL, expired against the real one.
    expect(verifyAssetToken(SECRET, { assetId: 'own-1', token, now: mintedAt + 1000 })).toBe(true);
    expect(verifyAssetToken(SECRET, { assetId: 'own-1', token })).toBe(false);
    expect(verifyAssetToken(SECRET, { assetId: 'own-1', token: `${token.slice(0, -1)}x`, now: mintedAt + 1000 })).toBe(false);
    // A token is bound to one asset id.
    expect(verifyAssetToken(SECRET, { assetId: 'own-2', token: issueAssetToken(SECRET, 'own-1'), now: Date.now() })).toBe(false);
  });

  it('produces absolute BASE_URL signed URLs in srcdoc mode and RENDER_ORIGIN signed URLs in origin mode', () => {
    const artifact = { slug: 'abc-123', title: 'Assets', type: 'text/html' };
    const version = versionFixture(`<p>x</p><img src="${restUrl('abc-123', 'own-1')}"><img src="${restUrl('abc-123', 'nope-7')}">`);

    const srcdocConfig = testConfig();
    const srcdoc = buildRenderDocument({
      config: srcdocConfig,
      policy: { CDN_ALLOWLIST: [] } as never,
      artifact,
      version,
      assetIds: owned,
    });
    expect(srcdoc.mode).toBe('srcdoc');
    const signed = signedUrlFrom(srcdoc.html!, `${BASE}/api/v1/render/assets`, 'own-1');
    expect(signed.url.startsWith(`${BASE}/api/v1/render/assets/own-1/`)).toBe(true);
    expect(verifyAssetToken(srcdocConfig.sessionSecret, { assetId: 'own-1', token: signed.token })).toBe(true);
    expect(srcdoc.html).not.toContain(restUrl('abc-123', 'own-1'));
    expect(srcdoc.html).toContain(restUrl('abc-123', 'nope-7'));

    const originConfig = testConfig({ RENDER_ORIGIN });
    const origin = buildOriginDocument({
      config: originConfig,
      policy: envPolicy(originConfig),
      artifact,
      version,
      assetIds: owned,
    });
    expect(origin).toContain(`src="${RENDER_ORIGIN}/assets/own-1/`);
    expect(origin).not.toContain(restUrl('abc-123', 'own-1'));
    expect(origin).toContain(restUrl('abc-123', 'nope-7'));
  });

  it('keeps the standalone export inliner able to turn every signed form into a data URI', () => {
    const assets = { 'own-1': { mime: 'image/png', data_base64: Buffer.from('png-bytes').toString('base64') } };
    const dataUri = `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`;
    for (const form of [
      restUrl('abc-123', 'own-1'),
      `${BASE}${restUrl('abc-123', 'own-1')}`,
      `/assets/own-1/1234567890123.AbC_-xyz`,
      `https://render.example.com/assets/own-1/1234567890123.AbC_-xyz`,
      `${BASE}/api/v1/render/assets/own-1/1234567890123.AbC_-xyz`,
    ]) {
      expect(inlineAssetUrls(`<img src="${form}">`, assets), form).toBe(`<img src="${dataUri}">`);
    }
    expect(inlineAssetUrls(`<img src="${BASE}/api/v1/render/assets/other-9/1234567890123.AbC_-xyz">`, assets)).toContain('/assets/other-9/');
  });
});

describe('uploaded assets in srcdoc renders (CM-7)', () => {
  it('rewrites the HTML entry to signed BASE_URL URLs and serves them without cookies', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'assets-srcdoc@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Logo page', type: 'text/html', content: '<p>placeholder</p>' });
    const other = await createArtifact(harness, owner, { title: 'Other', type: 'text/html', content: '<p>other</p>' });
    const asset = await uploadImage(harness, owner, artifact.slug);
    const foreign = await uploadImage(harness, owner, other.slug);
    await publish(harness, owner, artifact.slug, {
      parent_version: 1,
      content:
        `<!doctype html><html><body><img id="logo" src="${restUrl(artifact.slug, asset.id)}">` +
        `<img id="foreign" src="${restUrl(artifact.slug, foreign.id)}"></body></html>`,
    });

    const doc = await renderDoc(harness, owner, artifact.slug);
    const html = String(doc.html);
    const signed = signedUrlFrom(html, `${BASE}/api/v1/render/assets`, asset.id);
    expect(html).toContain(`<img id="logo" src="${signed.url}">`);
    expect(html).not.toContain(restUrl(artifact.slug, asset.id));
    // Another artifact's asset is never signed, even under this artifact's slug.
    expect(html).toContain(`<img id="foreign" src="${restUrl(artifact.slug, foreign.id)}">`);
    expect(html).not.toContain(`/api/v1/render/assets/${foreign.id}/`);
    expect(verifyAssetToken(harness.config.sessionSecret, { assetId: asset.id, token: signed.token })).toBe(true);

    const res = await harness.app.fetch(new Request(signed.url));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'");
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(res.headers.get('cache-control')).toContain('private');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(Number(res.headers.get('content-length'))).toBe(asset.bytes);
    expect(sha256(new Uint8Array(await res.arrayBuffer()))).toBe(asset.sha256);

    // Forged and expired tokens are refused before any lookup, uniformly.
    for (const token of [`${signed.token.slice(0, -2)}xx`, issueAssetToken(harness.config.sessionSecret, asset.id, Date.now() - RENDER_TOKEN_TTL_MS - 1000)]) {
      const denied = await harness.app.fetch(new Request(`${BASE}/api/v1/render/assets/${asset.id}/${token}`));
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: 'forbidden' });
      expect(denied.headers.get('cache-control')).toBe('no-store');
    }

    // A valid token for a not-yet-clean asset and one for a missing asset answer identically.
    await harness.repo.setAssetScanState(asset.id, 'pending');
    const pending = await harness.app.fetch(new Request(signed.url));
    const missing = await harness.app.fetch(
      new Request(`${BASE}/api/v1/render/assets/00000000-0000-4000-8000-000000000000/${issueAssetToken(harness.config.sessionSecret, '00000000-0000-4000-8000-000000000000')}`),
    );
    expect(pending.status).toBe(404);
    expect(missing.status).toBe(404);
    const pendingBody = await pending.text();
    expect(pendingBody).toBe(await missing.text());
    expect(JSON.parse(pendingBody)).toEqual({ error: 'not_found' });
    expect([...(await cleanAssetIds(harness.repo, artifact.id))]).toEqual([]);
  });

  it('downloads SVG assets on direct navigation while the frame can still embed them', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'assets-svg-srcdoc@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Diagram', type: 'text/html', content: '<p>placeholder</p>' });
    const form = new FormData();
    form.append('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>'], { type: 'image/svg+xml' }), 'dot.svg');
    const upload = await harness.app.fetch(
      new Request(`${BASE}/api/v1/artifacts/${artifact.slug}/assets`, {
        method: 'POST',
        headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
        body: form,
      }),
    );
    const uploadText = await upload.text();
    expect(upload.status, uploadText).toBe(201);
    const id = ((JSON.parse(uploadText) as { asset: { id: string } }).asset).id;
    await publish(harness, owner, artifact.slug, { parent_version: 1, content: `<img src="${restUrl(artifact.slug, id)}">` });

    const html = String((await renderDoc(harness, owner, artifact.slug)).html);
    const res = await harness.app.fetch(new Request(signedUrlFrom(html, `${BASE}/api/v1/render/assets`, id).url));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/svg+xml');
    expect(res.headers.get('content-disposition')).toBe('attachment');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'");
  });

  it('rewrites asset URLs inside compiled React modules and bundle stylesheets', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'assets-srcdoc-react@example.com');
    const react = await createArtifact(harness, owner, {
      title: 'Logo widget',
      type: 'application/vnd.curio.react',
      content: 'export default function App() { return <p>placeholder</p>; }',
    });
    const bundle = await createArtifact(harness, owner, {
      title: 'Bundle',
      type: 'text/html',
      content: '<!doctype html><html><body><p>placeholder</p></body></html>',
    });
    const reactAsset = await uploadImage(harness, owner, react.slug);
    const bundleAsset = await uploadImage(harness, owner, bundle.slug);
    await publish(harness, owner, react.slug, {
      parent_version: 1,
      content: `export default function App() { return <img src="${restUrl(react.slug, reactAsset.id)}" alt="logo" />; }`,
    });
    await publish(harness, owner, bundle.slug, {
      parent_version: 1,
      files: {
        'index.html': '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><p>bundle</p></body></html>',
        'styles.css': `body { background-image: url("${restUrl(bundle.slug, bundleAsset.id)}"); }`,
      },
    });

    const reactDoc = String((await renderDoc(harness, owner, react.slug)).html);
    const appUrl = reactDoc.match(/import App from "([^"]+)"/)![1]!;
    const app = await harness.app.fetch(new Request(appUrl));
    expect(app.status).toBe(200);
    expect(app.headers.get('content-type')).toContain('text/javascript');
    const js = await app.text();
    expect(js).toContain(`"${BASE}/api/v1/render/assets/${reactAsset.id}/`);
    expect(js).not.toContain(restUrl(react.slug, reactAsset.id));

    const bundleDoc = String((await renderDoc(harness, owner, bundle.slug)).html);
    const cssUrl = bundleDoc.match(/href="([^"]*\/styles\.css)"/)![1]!;
    const css = await harness.app.fetch(new Request(cssUrl.startsWith('http') ? cssUrl : `${BASE}${cssUrl}`));
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toContain('text/css');
    expect(await css.text()).toContain(`url("${BASE}/api/v1/render/assets/${bundleAsset.id}/`);
  });
});

describe('uploaded assets in RENDER_ORIGIN renders (RD-3)', () => {
  it('serves the entry document and compiled modules with signed /assets/* URLs', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN } });
    const owner = await signIn(harness, 'assets-origin@example.com');
    const page = await createArtifact(harness, owner, { title: 'Logo page', type: 'text/html', content: '<p>placeholder</p>' });
    const widget = await createArtifact(harness, owner, {
      title: 'Logo widget',
      type: 'application/vnd.curio.react',
      content: 'export default function App() { return <p>placeholder</p>; }',
    });
    const pageAsset = await uploadImage(harness, owner, page.slug);
    const widgetAsset = await uploadImage(harness, owner, widget.slug);
    await publish(harness, owner, page.slug, {
      parent_version: 1,
      content: `<!doctype html><html><body><img src="${restUrl(page.slug, pageAsset.id)}"></body></html>`,
    });
    await publish(harness, owner, widget.slug, {
      parent_version: 1,
      content: `export default function App() { return <img src="${restUrl(widget.slug, widgetAsset.id)}" />; }`,
    });

    const shell = await renderDoc(harness, owner, page.slug);
    expect(shell.mode).toBe('origin');
    const shellPath = new URL(String(shell.src)).pathname;
    const document = await renderFetch(harness, shellPath);
    expect(document.status).toBe(200);
    const html = await document.text();
    const signed = signedUrlFrom(html, `${RENDER_ORIGIN}/assets`, pageAsset.id);
    expect(html).toContain(`<img src="${signed.url}">`);
    expect(html).not.toContain(restUrl(page.slug, pageAsset.id));
    // `img-src 'self'` is what lets the frame load it; nothing else was widened.
    expect(document.headers.get('content-security-policy')).toContain("img-src 'self' data: blob:");
    expect(document.headers.get('content-security-policy')).toContain("connect-src 'none'");

    const assetPath = new URL(signed.url).pathname;
    const asset = await renderFetch(harness, assetPath);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toBe('image/png');
    expect(asset.headers.get('x-content-type-options')).toBe('nosniff');
    expect(asset.headers.get('content-security-policy')).toBe("default-src 'none'");
    expect(asset.headers.get('set-cookie')).toBeNull();
    expect(sha256(new Uint8Array(await asset.arrayBuffer()))).toBe(pageAsset.sha256);

    const widgetSrc = String((await renderDoc(harness, owner, widget.slug)).src);
    const app = await renderFetch(harness, `${new URL(widgetSrc).pathname}app.js`);
    expect(app.status).toBe(200);
    const js = await app.text();
    expect(js).toContain(`"${RENDER_ORIGIN}/assets/${widgetAsset.id}/`);
    expect(js).not.toContain(restUrl(widget.slug, widgetAsset.id));

    // RENDER_ORIGIN gains no route beyond /r/*, /vendor/* and /assets/*.
    expect((await renderFetch(harness, `/api/v1/render/assets/${pageAsset.id}/${signed.token}`)).status).toBe(404);
    expect((await renderFetch(harness, '/api/v1/me')).status).toBe(404);
  });

  it('answers forged, expired and not-clean requests with a uniform 404 on the render origin', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN } });
    const owner = await signIn(harness, 'assets-origin-denied@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Logo page', type: 'text/html', content: '<p>placeholder</p>' });
    const asset = await uploadImage(harness, owner, artifact.slug);
    const secret = harness.config.sessionSecret;
    const valid = issueAssetToken(secret, asset.id);
    expect((await renderFetch(harness, `/assets/${asset.id}/${valid}`)).status).toBe(200);

    const forged = await renderFetch(harness, `/assets/${asset.id}/${valid.slice(0, -2)}xx`);
    expect(forged.status).toBe(404);
    expect(forged.headers.get('cache-control')).toBe('no-store');
    const expired = issueAssetToken(secret, asset.id, Date.now() - RENDER_TOKEN_TTL_MS - 1000);
    expect((await renderFetch(harness, `/assets/${asset.id}/${expired}`)).status).toBe(404);

    await harness.repo.setAssetScanState(asset.id, 'failed');
    const notClean = await renderFetch(harness, `/assets/${asset.id}/${valid}`);
    const missing = await renderFetch(harness, `/assets/00000000-0000-4000-8000-000000000000/${issueAssetToken(secret, '00000000-0000-4000-8000-000000000000')}`);
    expect(notClean.status).toBe(404);
    expect(await notClean.text()).toBe(await missing.text());
  });
});

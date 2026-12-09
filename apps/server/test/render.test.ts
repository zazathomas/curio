import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { buildRenderDocument, buildSrcdocCsp, resetVendorManifestCache } from '../src/services/render.js';
import { buildRenderCsp } from '../src/middleware/security.js';
import { loadConfig } from '../src/config.js';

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
  expect(res.status).toBe(201);
  return String((res.body as { slug: string }).slug);
}

describe('render documents (RD-2 fallback vs RENDER_ORIGIN)', () => {
  it('returns an srcdoc document with import map, bridge and CSP meta when no render origin is set', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness, 'srcdoc@example.com');
    const slug = await createArtifact(harness, cookie, {
      title: 'Fallback page',
      type: 'text/html',
      capabilities: ['downloads'],
      content: '<!doctype html><html><head><title>x</title></head><body><p id="ok">fallback</p><script src="./app.js"></script></body></html>',
    });

    const res = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/render-doc`, {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const doc = res.body as { mode: string; html: string; version: number; capabilities: string[] };
    expect(doc.mode).toBe('srcdoc');
    expect(doc.version).toBe(1);
    expect(doc.capabilities).toEqual(['downloads']);
    expect(res.headers.get('cache-control')).toBe('no-store');

    // The document must carry the offline import map, Tailwind runtime, bridge runtime,
    // and a meta CSP for the opaque origin.
    expect(doc.html).toContain('<script type="importmap">');
    expect(doc.html).toContain('/vendor/react-stack.js');
    expect(doc.html).toContain('/vendor/tailwind-browser.js');
    expect(doc.html).toContain('curio:init');
    // The bridge announces itself over the MessageChannel port, not just via a local event,
    // so the parent frame's "Connecting sandbox…" badge can flip to connected (RD-6).
    expect(doc.html).toMatch(/port\.postMessage\(\{ type: "curio:ready" \}\)/);
    expect(doc.html).toContain('api.download');
    expect(doc.html).toContain('http-equiv="Content-Security-Policy"');
    expect(doc.html).toContain("default-src 'none'");
    expect(doc.html).toContain("connect-src 'none'");
    // It preserves the user's markup and injects the bridge before their scripts.
    expect(doc.html).toContain('<p id="ok">fallback</p>');
    expect(doc.html.indexOf('curio:init')).toBeLessThan(doc.html.indexOf('./app.js'));
    // Never expresses itself as a navigable BASE_URL HTML route: the API returns JSON.
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  it('rewrites bundle asset references to signed, short-lived URLs in fallback mode', async () => {
    harness = await createHarness();
    const cookie = await signIn(harness, 'srcdoc-bundle@example.com');
    const slug = await createArtifact(harness, cookie, {
      title: 'Bundle',
      type: 'text/html',
      files: {
        'index.html': '<!doctype html><html><body><link rel="stylesheet" href="styles.css"><script type="module" src="app.js"></script></body></html>',
        'styles.css': 'body{color:#123}',
        'app.js': 'export const ok = true;',
      },
    });

    const res = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/render-doc`, {
      headers: { cookie: `curio_session=${cookie}` },
    });
    const html = (res.body as { html: string }).html;
    const signedUrls = [...html.matchAll(/\/api\/v1\/render\/[^"']+/g)].map((match) => match[0] ?? '');
    expect(signedUrls.length).toBeGreaterThanOrEqual(2);
    for (const url of signedUrls) {
      expect(url).toMatch(/^\/api\/v1\/render\/[a-z0-9-]+\/v\/1\/[\d]+\.[A-Za-z0-9_-]+\/(app\.js|styles\.css)$/);
    }

    const parsed = signedUrls[0]!.match(
      /^\/api\/v1\/render\/([^/]+)\/v\/(\d+)\/([^/]+)\/(.+)$/,
    );
    expect(parsed).toBeTruthy();
    const [, assetSlug, assetVersion, assetToken] = parsed as unknown as [string, string, string, string, string];
    expect(assetSlug).toBe(slug);
    expect(assetVersion).toBe('1');

    // The signed asset route serves JS/CSS but never executable HTML from BASE_URL.
    const asset = await harness.app.fetch(new Request(`http://localhost:3000${signedUrls[0]}`));
    expect(asset.status).toBe(200);
    expect(asset.headers.get('x-content-type-options')).toBe('nosniff');
    expect(asset.headers.get('access-control-allow-origin')).toBe('*');
    const htmlUrl = `/api/v1/render/${assetSlug}/v/1/${assetToken}/index.html`;
    const htmlFile = await harness.app.fetch(new Request(`http://localhost:3000${htmlUrl}`));
    expect(htmlFile.status).toBe(200);
    expect(htmlFile.headers.get('content-type')).toContain('text/plain');

    // A tampered token is rejected.
    const tampered = `/api/v1/render/${assetSlug}/v/1/9999999999999.deadbeefsignature/app.js`;
    const forbidden = await harness.app.fetch(new Request(`http://localhost:3000${tampered}`));
    expect(forbidden.status).toBe(403);
  });

  it('returns an origin-mode descriptor when RENDER_ORIGIN is configured', () => {
    const config = loadConfig({
      BASE_URL: 'https://curio.example.com',
      RENDER_ORIGIN: 'https://render.curio.example.com',
      SQLITE_PATH: ':memory:',
      SESSION_SECRET: 'render-doc-secret-render-doc-secret-32b',
    });
    const doc = buildRenderDocument({
      config,
      policy: { CDN_ALLOWLIST: [] } as never,
      artifact: { slug: 'abc-123', title: 'T', type: 'text/html' },
      version: {
        id: 'v',
        artifactId: 'a',
        version: 3,
        title: 'T',
        type: 'text/html',
        language: null,
        content: '<p>x</p>',
        files: null,
        compiledJs: null,
        contentSha256: 'x',
        byteSize: 8,
        capabilities: [],
        changeNote: null,
        createdBy: null,
        createdVia: 'web',
        sessionId: null,
        createdAt: Date.now(),
      },
    });
    expect(doc.mode).toBe('origin');
    // RD-5 hardening: the render URL always carries a short-lived HMAC token in its path,
    // so knowing the slug alone is not enough to fetch the document.
    expect(doc.src).toMatch(
      /^https:\/\/render\.curio\.example\.com\/r\/abc-123\/v\/3\/\d+\.[A-Za-z0-9_-]+\/$/,
    );
    expect(doc.html).toBeUndefined();
  });

  it('builds the exact CSP strings, including CDN allowlist expansion', () => {
    const config = loadConfig({
      BASE_URL: 'https://curio.example.com',
      RENDER_ORIGIN: 'https://render.curio.example.com',
      SQLITE_PATH: ':memory:',
      SESSION_SECRET: 'csp-secret-csp-secret-csp-secret-32',
    });
    const base = buildRenderCsp(config, { CDN_ALLOWLIST: [] });
    expect(base).toBe(
      "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-ancestors https://curio.example.com; base-uri 'none'; form-action 'none'",
    );
    const widened = buildRenderCsp(config, { CDN_ALLOWLIST: ['https://cdn.example.com'] });
    expect(widened).toContain("script-src 'self' 'unsafe-inline' https://cdn.example.com");
    expect(widened).toContain("connect-src 'none'");
    const srcdoc = buildSrcdocCsp(config, { CDN_ALLOWLIST: [] });
    expect(srcdoc).toContain("script-src 'unsafe-inline' https://curio.example.com");
    expect(srcdoc).toContain("connect-src 'none'");
  });
});

describe('vendored library subresource integrity (RD-4)', () => {
  const TAILWIND_SRI = `sha384-${'t'.repeat(64)}`;
  const REACT_SRI = `sha384-${'r'.repeat(64)}`;

  async function withVendorDir<T>(files: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
    const dir = await mkdtemp(path.join(tmpdir(), 'curio-vendor-'));
    if (files['manifest.json'] !== undefined) {
      await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(files['manifest.json']), 'utf8');
    }
    const previous = process.env.VENDOR_DIR;
    process.env.VENDOR_DIR = dir;
    resetVendorManifestCache();
    try {
      return await run();
    } finally {
      if (previous === undefined) delete process.env.VENDOR_DIR;
      else process.env.VENDOR_DIR = previous;
      resetVendorManifestCache();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('emits integrity + crossorigin on the Tailwind script and the import map dictionary', async () => {
    await withVendorDir(
      {
        'manifest.json': {
          tailwind: { path: '/vendor/tailwind-browser.js', sri: TAILWIND_SRI },
          files: {
            'tailwind-browser.js': { path: '/vendor/tailwind-browser.js', sri: TAILWIND_SRI, bytes: 10 },
            'react-stack.js': { path: '/vendor/react-stack.js', sri: REACT_SRI, bytes: 20 },
          },
        },
      },
      async () => {
        harness = await createHarness();
        const cookie = await signIn(harness, 'sri@example.com');
        const slug = await createArtifact(harness, cookie, {
          title: 'SRI page',
          type: 'text/html',
          content: '<!doctype html><html><head><title>sri</title></head><body><p>integrity</p></body></html>',
        });
        const res = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/render-doc`, {
          headers: { cookie: `curio_session=${cookie}` },
        });
        expect(res.status).toBe(200);
        const html = (res.body as { html: string }).html;

        expect(html).toContain(`<script src="http://localhost:3000/vendor/tailwind-browser.js" integrity="${TAILWIND_SRI}" crossorigin="anonymous"></script>`);
        // Import map integrity dictionary keys are the resolved absolute URLs (HTML spec).
        expect(html).toContain('"integrity"');
        expect(html).toContain(`"http://localhost:3000/vendor/react-stack.js":"${REACT_SRI}"`);
        expect(html).toContain('"http://localhost:3000/vendor/react-stack.js"');
      },
    );
  });

  it('renders without integrity attributes when the vendor bundle is unbuilt', async () => {
    await withVendorDir({}, async () => {
      harness = await createHarness();
      const cookie = await signIn(harness, 'sri-missing@example.com');
      const slug = await createArtifact(harness, cookie, {
        title: 'No manifest',
        type: 'text/html',
        content: '<!doctype html><html><body><p>no manifest</p></body></html>',
      });
      const res = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/render-doc`, {
        headers: { cookie: `curio_session=${cookie}` },
      });
      expect(res.status).toBe(200);
      const html = (res.body as { html: string }).html;
      expect(html).toContain('<script type="importmap">');
      expect(html).not.toContain('integrity="sha384-');
      expect(html).not.toContain('"integrity"');
    });
  });

  it('omits unused React shim and xyflow.css on plain HTML, and emits modulepreload on React artifacts', async () => {
    const XYFLOW_SRI = `sha384-${'x'.repeat(64)}`;
    await withVendorDir(
      {
        'manifest.json': {
          tailwind: { path: '/vendor/tailwind-browser.js', sri: TAILWIND_SRI },
          files: {
            'tailwind-browser.js': { path: '/vendor/tailwind-browser.js', sri: TAILWIND_SRI, bytes: 10 },
            'react-stack.js': { path: '/vendor/react-stack.js', sri: REACT_SRI, bytes: 20 },
            'xyflow.css': { path: '/vendor/xyflow.css', sri: XYFLOW_SRI, bytes: 15 },
          },
        },
      },
      async () => {
        harness = await createHarness();
        const cookie = await signIn(harness, 'perf@example.com');

        const plainSlug = await createArtifact(harness, cookie, {
          title: 'Plain HTML',
          type: 'text/html',
          content: '<!doctype html><html><body><h1>Static</h1></body></html>',
        });
        const plainRes = await jsonRequest(harness.app, `/api/v1/artifacts/${plainSlug}/render-doc`, {
          headers: { cookie: `curio_session=${cookie}` },
        });
        const plainHtml = (plainRes.body as { html: string }).html;
        expect(plainHtml).not.toContain('globalThis.__curioReact');
        expect(plainHtml).not.toContain('/vendor/xyflow.css');
        expect(plainHtml).not.toContain('rel="modulepreload"');

        const reactSlug = await createArtifact(harness, cookie, {
          title: 'React App',
          type: 'application/vnd.curio.react',
          content: 'export default function App() { return <h1>Hi</h1>; }',
        });
        const reactRes = await jsonRequest(harness.app, `/api/v1/artifacts/${reactSlug}/render-doc`, {
          headers: { cookie: `curio_session=${cookie}` },
        });
        const reactHtml = (reactRes.body as { html: string }).html;
        expect(reactHtml).toContain('globalThis.__curioReact = __reactNs;');
        expect(reactHtml).toContain('<link rel="modulepreload" href="http://localhost:3000/vendor/react-stack.js"');
        expect(reactHtml).toMatch(/<link rel="modulepreload" href="http:\/\/localhost:3000\/api\/v1\/render\/[^"]+\/app\.js"/);
        expect(reactHtml).not.toContain('/vendor/xyflow.css');

        const flowSlug = await createArtifact(harness, cookie, {
          title: 'Flow App',
          type: 'application/vnd.curio.react',
          content: "import { ReactFlow } from '@xyflow/react'; export default function App() { return <ReactFlow />; }",
        });
        const flowRes = await jsonRequest(harness.app, `/api/v1/artifacts/${flowSlug}/render-doc`, {
          headers: { cookie: `curio_session=${cookie}` },
        });
        expect((flowRes.body as { html: string }).html).toContain('/vendor/xyflow.css');
      },
    );
  });
});

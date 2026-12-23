import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { bridgeMessageSchema, MAX_BRIDGE_LINK_URL_LENGTH, type Capability } from '@curio/shared';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import {
  buildCurioBootstrap,
  buildRenderDocument,
  buildSrcdocCsp,
  effectiveCapabilities,
  issueAssetToken,
  issueRenderToken,
  RENDER_TOKEN_BUCKET_MS,
  RENDER_TOKEN_TTL_MS,
  resetVendorManifestCache,
  verifyAssetToken,
  verifyRenderToken,
} from '../src/services/render.js';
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
  expect(res.status, JSON.stringify(res.body)).toBe(201);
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
    expect(doc.html).toMatch(/\/vendor\/(?:[0-9a-f]{16}\/)?react-stack\.js/);
    expect(doc.html).toMatch(/\/vendor\/(?:[0-9a-f]{16}\/)?tailwind-browser\.js/);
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

  it('strips privileged capabilities for anonymous public-link viewers (P3 #24)', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true', CAP_STORAGE: 'true' } });
    const owner = await signIn(harness, 'public-caps@example.com');
    const slug = await createArtifact(harness, owner, {
      title: 'Public app',
      type: 'text/html',
      capabilities: ['downloads', 'storage'],
      content: '<!doctype html><html><body><p id="ok">public</p></body></html>',
    });
    const share = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/public`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner}`, origin: harness.config.baseUrl },
      body: JSON.stringify({ public: true }),
    });
    expect(share.status).toBe(200);

    const signedIn = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/render-doc`, {
      headers: { cookie: `curio_session=${owner}` },
    });
    expect((signedIn.body as { capabilities: string[] }).capabilities).toEqual(['downloads', 'storage']);

    // No cookie: a public-link visitor never receives storage, ai.complete, or connectors.
    const anonymous = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/render-doc`);
    expect(anonymous.status).toBe(200);
    const doc = anonymous.body as { capabilities: string[]; html: string };
    expect(doc.capabilities).toEqual(['downloads']);
    expect(doc.html).toContain('api.download');
    expect(doc.html).not.toContain('api.storage');

    // The viewer descriptor carries the same reduced contract.
    const descriptor = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/viewer-descriptor`);
    expect((descriptor.body as { render_doc: { capabilities: string[] } }).render_doc.capabilities).toEqual(['downloads']);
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

        expect(html).toContain(`<script defer src="http://localhost:3000/vendor/b6db6db6db6db6db/tailwind-browser.js" integrity="${TAILWIND_SRI}" crossorigin="anonymous"></script>`);
        // Import map integrity dictionary keys are the resolved absolute URLs (HTML spec).
        expect(html).toContain('"integrity"');
        expect(html).toContain(`"http://localhost:3000/vendor/aebaebaebaebaeba/react-stack.js":"${REACT_SRI}"`);
        expect(html).toContain('"http://localhost:3000/vendor/aebaebaebaebaeba/react-stack.js"');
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
        expect(plainHtml).not.toContain('/xyflow.css');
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
        expect(reactHtml).toContain('<link rel="modulepreload" href="http://localhost:3000/vendor/aebaebaebaebaeba/react-stack.js"');
        expect(reactHtml).toMatch(/<link rel="modulepreload" href="http:\/\/localhost:3000\/api\/v1\/render\/[^"]+\/app\.js"/);
        expect(reactHtml).not.toContain('/xyflow.css');

        const flowSlug = await createArtifact(harness, cookie, {
          title: 'Flow App',
          type: 'application/vnd.curio.react',
          content: "import { ReactFlow } from '@xyflow/react'; export default function App() { return <ReactFlow />; }",
        });
        const flowRes = await jsonRequest(harness.app, `/api/v1/artifacts/${flowSlug}/render-doc`, {
          headers: { cookie: `curio_session=${cookie}` },
        });
        expect((flowRes.body as { html: string }).html).toContain('/vendor/c71c71c71c71c71c/xyflow.css');
      },
    );
  });

  it('preloads imported vendor modules, defers Tailwind on React shells, and uses lean thumbnail bootstrap', async () => {
    const RECHARTS_SRI = `sha384-${'r'.repeat(64)}`;
    const LUCIDE_SRI = `sha384-${'l'.repeat(64)}`;
    await withVendorDir(
      {
        'manifest.json': {
          tailwind: { path: '/vendor/tailwind-browser.js', sri: TAILWIND_SRI },
          files: {
            'tailwind-browser.js': { path: '/vendor/tailwind-browser.js', sri: TAILWIND_SRI, bytes: 10 },
            'react-stack.js': { path: '/vendor/react-stack.js', sri: REACT_SRI, bytes: 20 },
            'recharts.js': { path: '/vendor/recharts.js', sri: RECHARTS_SRI, bytes: 30 },
            'lucide-react.js': { path: '/vendor/lucide-react.js', sri: LUCIDE_SRI, bytes: 25 },
          },
        },
      },
      async () => {
        harness = await createHarness();
        const cookie = await signIn(harness, 'preload-vendors@example.com');
        const slug = await createArtifact(harness, cookie, {
          title: 'Chart App',
          type: 'application/vnd.curio.react',
          content:
            "import { BarChart } from 'recharts'; import { Star } from 'lucide-react'; export default function App() { return <div><Star /><BarChart /></div>; }",
        });
        const res = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/render-doc`, {
          headers: { cookie: `curio_session=${cookie}` },
        });
        const html = (res.body as { html: string }).html;
        expect(html).toContain(
          `<link rel="modulepreload" href="http://localhost:3000/vendor/aebaebaebaebaeba/recharts.js" integrity="${RECHARTS_SRI}" crossorigin="anonymous">`,
        );
        expect(html).toContain(
          `<link rel="modulepreload" href="http://localhost:3000/vendor/9659659659659659/lucide-react.js" integrity="${LUCIDE_SRI}" crossorigin="anonymous">`,
        );
        expect(html).toContain(
          `<script defer src="http://localhost:3000/vendor/b6db6db6db6db6db/tailwind-browser.js" integrity="${TAILWIND_SRI}" crossorigin="anonymous"></script>`,
        );

        const loaded = await harness.repo.findArtifactBySlug(slug);
        const version = await harness.repo.findVersion(loaded!.id, 1);
        const policy = await harness.curio.deps.policy.get();
        const thumb = buildRenderDocument({
          config: harness.config,
          policy,
          artifact: loaded!,
          version: { ...version!, capabilities: [] },
          anonymousViewer: true,
          thumbnail: true,
        });
        expect(thumb.html).toContain('curio:ready');
        expect(thumb.html).toContain('curio:appearance');
        expect(thumb.html).not.toContain('collectCheckDiagnostics');
        expect(thumb.html!.length).toBeLessThan(html.length);
      },
    );
  });

  it('buckets srcdoc render and asset tokens within RENDER_TOKEN_BUCKET_MS without extending RENDER_TOKEN_TTL_MS', () => {
    const secret = 'test-secret-for-bucketed-render-tokens-32b';
    const base = Math.floor(1_700_000_000_000 / RENDER_TOKEN_BUCKET_MS) * RENDER_TOKEN_BUCKET_MS;
    // Default render-origin tokens stay distinct per timestamp so re-running checks mints a new URL.
    const fresh1 = issueRenderToken(secret, { slug: 'demo', version: 1, now: base + 1_000 });
    const fresh2 = issueRenderToken(secret, { slug: 'demo', version: 1, now: base + 2_000 });
    expect(fresh1).not.toBe(fresh2);

    // Bucketed tokens stay deterministic within RENDER_TOKEN_BUCKET_MS for cacheable bundle assets.
    const t1 = issueRenderToken(secret, { slug: 'demo', version: 1, now: base + 1_000, bucketed: true });
    const t2 = issueRenderToken(secret, { slug: 'demo', version: 1, now: base + 30_000, bucketed: true });
    expect(t1).toBe(t2);
    expect(verifyRenderToken(secret, { slug: 'demo', version: 1, token: t1, now: base + 30_000 })).toBe(true);
    expect(verifyRenderToken(secret, { slug: 'demo', version: 1, token: t1, now: base + RENDER_TOKEN_TTL_MS })).toBe(
      false,
    );

    const a1 = issueAssetToken(secret, 'asset-1', base + 1_000);
    const a2 = issueAssetToken(secret, 'asset-1', base + 30_000);
    expect(a1).toBe(a2);
    expect(verifyAssetToken(secret, { assetId: 'asset-1', token: a1, now: base + 30_000 })).toBe(true);
    expect(verifyAssetToken(secret, { assetId: 'asset-1', token: a1, now: base + RENDER_TOKEN_TTL_MS })).toBe(false);
  });
});

/* ------------- sandbox bootstrap: host-mediated external links (RD-6 curio:open-link) ------------- */

/** The parts of a DOM node the bootstrap's click interceptor reads. */
interface FakeNode {
  nodeType: number;
  tagName?: string;
  parentNode?: FakeNode | null;
  parentElement?: FakeNode | null;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
}

function element(tagName: string, attributes: Record<string, string> = {}, nodeType = 1): FakeNode {
  return {
    nodeType,
    tagName,
    parentNode: null,
    parentElement: null,
    getAttribute: (name) => (Object.hasOwn(attributes, name) ? attributes[name] ?? null : null),
    hasAttribute: (name) => Object.hasOwn(attributes, name),
  };
}

function nest(parent: FakeNode, ...children: FakeNode[]): void {
  for (const child of children) {
    child.parentNode = parent;
    child.parentElement = parent;
  }
}

interface FakeClick {
  isTrusted: boolean;
  button?: number;
  detail?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  defaultPrevented: boolean;
  preventDefaultCalls: number;
  target: FakeNode;
  composedPath?: () => unknown[];
  preventDefault(): void;
}

/** A click as the browser delivers it to a bubble-phase window listener. */
function click(target: FakeNode, overrides: Partial<FakeClick> = {}): FakeClick {
  return {
    isTrusted: true,
    defaultPrevented: false,
    preventDefaultCalls: 0,
    target,
    ...overrides,
    preventDefault(): void {
      this.preventDefaultCalls += 1;
      this.defaultPrevented = true;
    },
  };
}

interface BootedBootstrap {
  /** Runs every handler the bootstrap registered on `window` for an event type. */
  fire(type: string, event: unknown): void;
  listeners(type: string): { handler: (event: unknown) => void; capture?: boolean }[];
  /** Everything posted on the MessageChannel port, in order. */
  posted: unknown[];
  /** Delivers `curio:init` with the port, as the host does on iframe `load`. */
  connect(): void;
  window: unknown;
  document: unknown;
}

function bootBootstrap(options: { capabilities?: Capability[]; url?: unknown } = {}): BootedBootstrap {
  const listeners: Record<string, { handler: (event: unknown) => void; capture?: boolean }[]> = {};
  const posted: unknown[] = [];
  const port = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    start() {},
    postMessage(message: unknown) {
      posted.push(message);
    },
  };
  const window = {
    innerWidth: 390,
    innerHeight: 844,
    addEventListener(type: string, handler: (event: unknown) => void, capture?: boolean) {
      (listeners[type] ??= []).push({ handler, capture });
    },
    dispatchEvent: () => true,
    location: { hash: '' },
  };
  const document = {
    addEventListener() {},
    documentElement: { scrollWidth: 0, scrollHeight: 0 },
    body: { scrollWidth: 0, scrollHeight: 0 },
  };
  const context = createContext({
    window,
    document,
    CustomEvent: class {
      constructor(public type: string, public init?: unknown) {}
    },
    Map,
    Set,
    Object,
    Array,
    String,
    Number,
    Math,
    JSON,
    Date,
    Promise,
    TypeError,
    Error,
    isFinite,
    setTimeout,
    clearTimeout,
    console,
    NodeFilter: { SHOW_TEXT: 4 },
    URL: options.url ?? URL,
  });
  const script = buildCurioBootstrap(options.capabilities ?? []).replace(/^<script>\n/, '').replace(/<\/script>$/, '');
  runInContext(script, context);
  return {
    fire: (type, event) => {
      for (const entry of listeners[type] ?? []) entry.handler(event);
    },
    listeners: (type) => listeners[type] ?? [],
    posted,
    connect: () => {
      for (const entry of listeners.message ?? []) entry.handler({ data: { type: 'curio:init' }, ports: [port] });
    },
    window,
    document,
  };
}

/** `<body><a href=...><span>label</span></a></body>` under the booted document, returning the anchor and its child. */
function anchorTree(boot: BootedBootstrap, attributes: Record<string, string>): { body: FakeNode; anchor: FakeNode; child: FakeNode } {
  const body = element('body');
  const anchor = element('a', attributes);
  const child = element('span');
  nest(body, anchor);
  nest(anchor, child);
  body.parentNode = boot.document as FakeNode;
  return { body, anchor, child };
}

function openLinkRequests(boot: BootedBootstrap): unknown[] {
  return boot.posted.filter((message) => (message as { type?: string } | null)?.type === 'curio:open-link');
}

describe('sandbox bootstrap: host-mediated external links (RD-6 curio:open-link)', () => {
  it('forwards a trusted primary click on an explicit http(s) link, nested child, or SVG anchor as its canonical URL', () => {
    const boot = bootBootstrap();
    boot.connect();
    // One bubble-phase listener on window: element, document and React listeners run first.
    expect(boot.listeners('click')).toHaveLength(1);
    expect(boot.listeners('click')[0]?.capture).not.toBe(true);

    const cases: Array<[description: string, attributes: Record<string, string>, innerTag: string, url: string]> = [
      ['plain https link', { href: 'https://example.com/docs?q=1#top' }, 'span', 'https://example.com/docs?q=1#top'],
      ['target=_blank link', { href: 'https://example.com', target: '_blank' }, 'span', 'https://example.com/'],
      ['plain http link', { href: 'http://example.com/guide?step=2#setup' }, 'span', 'http://example.com/guide?step=2#setup'],
      ['SVG anchor', { href: 'https://example.com/diagram', target: '_blank' }, 'text', 'https://example.com/diagram'],
      ['padded mixed-case scheme and host', { href: '  HTTPS://Example.COM/Docs  ' }, 'span', 'https://example.com/Docs'],
      ['default port and a space in the path', { href: 'https://example.com:443/a b' }, 'span', 'https://example.com/a%20b'],
    ];
    for (const [description, attributes, innerTag, url] of cases) {
      const { anchor, child } = anchorTree(boot, attributes);
      child.tagName = innerTag;
      // A nested child is the click target: the enclosing anchor is what carries the href.
      const event = click(child, { composedPath: () => [child, anchor, boot.document, boot.window] });
      boot.fire('click', event);
      expect(event.defaultPrevented, description).toBe(true);
      expect(event.preventDefaultCalls, description).toBe(1);
      expect(openLinkRequests(boot).at(-1), description).toEqual({ type: 'curio:open-link', url });
      // Nothing is ever sent that the host's schema would refuse.
      expect(bridgeMessageSchema.safeParse(boot.posted.at(-1)).success, description).toBe(true);
    }
    expect(openLinkRequests(boot)).toHaveLength(cases.length);

    // Clicking the anchor itself (not a child) is the same request.
    const direct = anchorTree(boot, { href: 'https://example.com/direct' });
    const event = click(direct.anchor, { composedPath: () => [direct.anchor, direct.body, boot.document, boot.window] });
    boot.fire('click', event);
    expect(event.defaultPrevented).toBe(true);
    expect(openLinkRequests(boot).at(-1)).toEqual({ type: 'curio:open-link', url: 'https://example.com/direct' });
  });

  it('treats Enter on a focused link and Cmd/Ctrl/Shift+click as primary clicks', () => {
    const boot = bootBootstrap();
    boot.connect();
    const variants: Partial<FakeClick>[] = [
      { button: 0, detail: 0 },
      { button: 0, metaKey: true },
      { button: 0, ctrlKey: true },
      { button: 0, shiftKey: true },
      { button: 0, metaKey: true, shiftKey: true },
      { button: undefined },
    ];
    for (const [index, variant] of variants.entries()) {
      const { child, anchor } = anchorTree(boot, { href: `https://example.com/variant/${index}` });
      const event = click(child, { composedPath: () => [child, anchor], ...variant });
      boot.fire('click', event);
      expect(event.defaultPrevented).toBe(true);
      expect(openLinkRequests(boot).at(-1)).toEqual({
        type: 'curio:open-link',
        url: `https://example.com/variant/${index}`,
      });
    }
    expect(openLinkRequests(boot)).toHaveLength(variants.length);
  });

  it('walks event.target up through parentNode, then parentElement, when composedPath is unavailable', () => {
    const boot = bootBootstrap();
    boot.connect();
    const first = anchorTree(boot, { href: 'https://example.com/parent-node' });
    const viaParentNode = click(first.child);
    boot.fire('click', viaParentNode);
    expect(viaParentNode.defaultPrevented).toBe(true);
    expect(openLinkRequests(boot).at(-1)).toEqual({ type: 'curio:open-link', url: 'https://example.com/parent-node' });

    // A node whose parentNode is null falls back to parentElement.
    const second = anchorTree(boot, { href: 'https://example.com/parent-element' });
    second.child.parentNode = null;
    second.anchor.parentNode = null;
    second.body.parentNode = null;
    const viaParentElement = click(second.child);
    boot.fire('click', viaParentElement);
    expect(viaParentElement.defaultPrevented).toBe(true);
    expect(openLinkRequests(boot).at(-1)).toEqual({
      type: 'curio:open-link',
      url: 'https://example.com/parent-element',
    });

    // The walk stops at document and window without throwing when no anchor encloses the target.
    for (const target of [first.body, boot.document, boot.window]) {
      const miss = click(target as FakeNode);
      expect(() => boot.fire('click', miss)).not.toThrow();
      expect(miss.defaultPrevented).toBe(false);
    }
    expect(openLinkRequests(boot)).toHaveLength(2);
  });

  it('skips non-element nodes such as an open shadow root in the composed path', () => {
    const boot = bootBootstrap();
    boot.connect();
    const { anchor, child } = anchorTree(boot, { href: 'https://example.com/shadow' });
    const shadowRoot = element('#shadow-root', {}, 11);
    const event = click(child, { composedPath: () => [child, shadowRoot, anchor, boot.document, boot.window] });
    boot.fire('click', event);
    expect(event.defaultPrevented).toBe(true);
    expect(openLinkRequests(boot)).toEqual([{ type: 'curio:open-link', url: 'https://example.com/shadow' }]);
  });

  it('never touches untrusted, already-cancelled, non-primary, download, or non-http(s) clicks', () => {
    const boot = bootBootstrap();
    boot.connect();
    const external = { href: 'https://example.com/ok' };
    const ignored: Array<[description: string, attributes: Record<string, string>, overrides: Partial<FakeClick>]> = [
      ['synthetic (element.click())', external, { isTrusted: false }],
      ['cancelled by an artifact listener', external, { defaultPrevented: true }],
      ['middle button', external, { button: 1 }],
      ['right button', external, { button: 2 }],
      ['download attribute (empty)', { href: 'https://example.com/report.pdf', download: '' }, {}],
      ['download attribute (named)', { href: 'https://example.com/report.pdf', download: 'report.pdf' }, {}],
      ['anchor without href', { name: 'bookmark' }, {}],
      ['fragment only', { href: '#section-2' }, {}],
      ['root-relative path', { href: '/docs/getting-started' }, {}],
      ['relative path', { href: 'next-page.html' }, {}],
      ['parent-relative path', { href: '../up' }, {}],
      ['protocol-relative', { href: '//cdn.example.com/library.js' }, {}],
      ['mailto:', { href: 'mailto:someone@example.com' }, {}],
      ['javascript:', { href: 'javascript:alert(1)' }, {}],
      ['data:', { href: 'data:text/html,<b>x</b>' }, {}],
      ['blob:', { href: 'blob:https://example.com/6f1c2a' }, {}],
      ['ftp:', { href: 'ftp://example.com/pub' }, {}],
      ['https without the //', { href: 'https:example.com' }, {}],
      ['empty href', { href: '' }, {}],
    ];
    for (const [description, attributes, overrides] of ignored) {
      const { child, anchor } = anchorTree(boot, attributes);
      const event = click(child, { composedPath: () => [child, anchor], ...overrides });
      const before = boot.posted.length;
      boot.fire('click', event);
      // No preventDefault(): the frame keeps whatever default handling the browser gives it.
      expect(event.preventDefaultCalls, description).toBe(0);
      if (!overrides.defaultPrevented) expect(event.defaultPrevented, description).toBe(false);
      expect(boot.posted.length, description).toBe(before);
    }
    expect(openLinkRequests(boot)).toEqual([]);

    // Elements that are not anchors at all.
    const body = anchorTree(boot, {}).body;
    const outside = click(element('button'), { composedPath: () => [body] });
    const target = outside.target;
    target.parentNode = body;
    boot.fire('click', outside);
    expect(outside.defaultPrevented).toBe(false);
    expect(openLinkRequests(boot)).toEqual([]);
  });

  it('blocks the frame\'s own navigation for malformed, credentialed, and overlong http(s) links without forwarding them', () => {
    const boot = bootBootstrap();
    boot.connect();
    const blocked: Array<[description: string, href: string]> = [
      ['scheme only', 'https://'],
      ['host with a forbidden character', 'https://exa mple.com/'],
      ['user and password', 'https://user:pass@example.com/'],
      ['user only', 'https://user@example.com/'],
      ['trusted-looking host spoof', 'https://trusted.example.com@evil.example.com/'],
      ['longer than MAX_BRIDGE_LINK_URL_LENGTH', `https://example.com/${'a'.repeat(MAX_BRIDGE_LINK_URL_LENGTH)}`],
    ];
    for (const [description, href] of blocked) {
      const { anchor } = anchorTree(boot, { href });
      const event = click(anchor, { composedPath: () => [anchor] });
      boot.fire('click', event);
      // Refused links are still cancelled: the sandbox must not navigate to them itself.
      expect(event.defaultPrevented, description).toBe(true);
      expect(event.preventDefaultCalls, description).toBe(1);
    }
    expect(openLinkRequests(boot)).toEqual([]);

    // The limit applies to the canonical URL: a path with a space grows by two characters.
    const longest = `https://example.com/a b${'a'.repeat(MAX_BRIDGE_LINK_URL_LENGTH - 'https://example.com/a%20b'.length)}`;
    const atLimit = anchorTree(boot, { href: longest });
    const accepted = click(atLimit.anchor, { composedPath: () => [atLimit.anchor] });
    boot.fire('click', accepted);
    const sent = openLinkRequests(boot).at(-1) as { url: string };
    expect(sent.url).toHaveLength(MAX_BRIDGE_LINK_URL_LENGTH);
    expect(bridgeMessageSchema.safeParse(boot.posted.at(-1)).success).toBe(true);
  });

  it('refuses a canonical URL that carries an ASCII control character', () => {
    // `new URL()` strips tabs and newlines and percent-encodes other control characters, so
    // the guard is exercised with a parser that reports one.
    const ReportingUrl = class {
      constructor() {
        return { protocol: 'https:', hostname: 'example.com', username: '', password: '', href: 'https://example.com/\u0007' };
      }
    };
    const boot = bootBootstrap({ url: ReportingUrl });
    boot.connect();
    const { anchor } = anchorTree(boot, { href: 'https://example.com/bell' });
    const event = click(anchor, { composedPath: () => [anchor] });
    boot.fire('click', event);
    expect(event.defaultPrevented).toBe(true);
    expect(openLinkRequests(boot)).toEqual([]);
  });

  it('buffers a link clicked before the bridge connects and flushes it on curio:init', () => {
    const boot = bootBootstrap();
    const { anchor } = anchorTree(boot, { href: 'https://example.com/early' });
    const event = click(anchor, { composedPath: () => [anchor] });
    boot.fire('click', event);
    expect(event.defaultPrevented).toBe(true);
    expect(boot.posted).toEqual([]);
    boot.connect();
    expect(boot.posted).toEqual([
      { type: 'curio:open-link', url: 'https://example.com/early' },
      { type: 'curio:ready' },
    ]);
  });

  it('intercepts links with and without capabilities and never widens the sandbox', () => {
    for (const capabilities of [[], ['downloads', 'storage', 'ai.complete', 'connectors']] as Capability[][]) {
      const boot = bootBootstrap({ capabilities });
      boot.connect();
      const { anchor } = anchorTree(boot, { href: 'https://example.com/caps' });
      boot.fire('click', click(anchor, { composedPath: () => [anchor] }));
      expect(openLinkRequests(boot)).toEqual([{ type: 'curio:open-link', url: 'https://example.com/caps' }]);
    }
    const bootstrap = buildCurioBootstrap([]);
    expect(bootstrap).toContain('window.addEventListener("click", function (event) {');
    expect(bootstrap).toContain('send({ type: "curio:open-link", url: parsed.href });');
    for (const relaxation of ['allow-popups', 'allow-top-navigation', 'allow-same-origin', 'link.href']) {
      expect(bootstrap).not.toContain(relaxation);
    }
  });
});

describe('anonymous viewer capability matrix (P3 #24)', () => {
  it('drops every privileged capability for public-link visitors and keeps downloads', () => {
    const policy = {
      CAP_DOWNLOADS: true,
      CAP_STORAGE: true,
      CAP_AI_COMPLETE: true,
      CAP_CONNECTORS: true,
      AI_COMPLETE_AVAILABLE: true,
    };
    const all: Capability[] = ['downloads', 'storage', 'ai.complete', 'connectors'];
    expect(effectiveCapabilities(all, policy)).toEqual(all);
    expect(effectiveCapabilities(all, policy, { anonymousViewer: true })).toEqual(['downloads']);
    expect(effectiveCapabilities(all, policy, { anonymousViewer: false })).toEqual(all);
  });
});

/**
 * Regression suite for PHASE-1-VALIDATION items 4 and 8.
 *
 * 4. `/r/*` on RENDER_ORIGIN is unreachable without a short-lived HMAC render token, so
 *    knowing a slug is not enough to read a private artifact or a historical version.
 * 8. Disabling a capability (AD-2) removes it from render documents that already declare it.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { buildOriginDocument, issueRenderToken, RENDER_TOKEN_TTL_MS } from '../src/services/render.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { envPolicy } from '../src/services/policy.js';
import type { ArtifactVersion } from '../src/db/types.js';
import { createArtifact, signIn, webRequest } from './support.js';

const RENDER_ORIGIN = 'http://render.localhost:3000';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

/** A request that arrives on the render hostname (hostGuard keys off the Host header). */
async function renderFetch(h: Harness, path: string, init: { method?: string } = {}): Promise<Response> {
  return h.app.fetch(
    new Request(`${RENDER_ORIGIN}${path}`, {
      ...(init.method ? { method: init.method } : {}),
      headers: { host: 'render.localhost' },
    }),
  );
}

function tokenFromSrc(src: string): { token: string; path: string } {
  const match = src.match(/\/r\/[^/]+\/v\/\d+\/([^/]+)\/$/);
  expect(match, `src "${src}" must carry a render token`).toBeTruthy();
  return { token: match![1]!, path: src.replace(RENDER_ORIGIN, '') };
}

describe('single-host srcdoc transport (RD-2)', () => {
  it('serves only a fixed sandboxed shell and does not change the app policy', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN: '' } });
    const shell = await harness.app.request('/sandbox/srcdoc-host?html=not-rendered');
    expect(shell.status).toBe(200);
    expect(await shell.text()).not.toContain('not-rendered');
    expect(shell.headers.get('set-cookie')).toBeNull();
    const csp = shell.headers.get('content-security-policy')!.split('; ');
    expect(csp).toEqual(expect.arrayContaining(["default-src 'none'", "connect-src 'none'", 'sandbox allow-scripts', 'frame-ancestors http://localhost:3000']));
    const ordinary = await harness.app.request('/healthz');
    expect(ordinary.headers.get('content-security-policy')?.match(/script-src[^;]*/)?.[0]).not.toContain('unsafe-inline');
    expect(ordinary.headers.get('x-frame-options')).toBe('DENY');
  });

  it('does not serve the fallback shell on either host in render-origin mode', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN } });
    expect((await harness.app.request('/sandbox/srcdoc-host')).status).toBe(404);
    expect((await renderFetch(harness, '/sandbox/srcdoc-host')).status).toBe(404);
  });
});

describe('gallery card documents on RENDER_ORIGIN', () => {
  it('needs the same token and can only remove abilities', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN, CAP_STORAGE: 'true' } });
    const owner = await signIn(harness, 'render-thumbnail@example.com');
    const { slug } = await createArtifact(harness, owner, { type: 'text/html', content: '<h1>Card</h1>', capabilities: ['storage'] });
    const token = issueRenderToken(harness.config.sessionSecret, { slug, version: 1 });
    expect((await renderFetch(harness, `/r/${slug}/v/1/not-a-token/?thumbnail=1`)).status).toBe(403);
    const full = await (await renderFetch(harness, `/r/${slug}/v/1/${token}/`)).text();
    const card = await renderFetch(harness, `/r/${slug}/v/1/${token}/?thumbnail=1`);
    const html = await card.text();
    expect(card.headers.get('content-security-policy')).toContain("connect-src 'none'");
    expect(full).toContain('api.storage');
    expect(html).toContain('curio:thumbnail');
    expect(html).not.toContain('api.storage');
  });
});

describe('RENDER_ORIGIN requires a render token (RD-5)', () => {
  it('refuses /r/* without a token, even for public artifacts and old versions', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN, POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'render-unauth@example.com');
    const artifact = await createArtifact(harness, owner);
    await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    const enabled = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(enabled.status).toBe(200);

    // The artifact is public and has two versions: none of these URLs may serve bytes.
    for (const path of [
      `/r/${artifact.slug}/v/1/`,
      `/r/${artifact.slug}/v/2/`,
      `/r/${artifact.slug}`,
      `/r/${artifact.slug}/v/2/index.html`,
    ]) {
      const res = await renderFetch(harness, path);
      expect([403, 404], path).toContain(res.status);
      expect(res.headers.get('content-type') ?? '', path).not.toContain('text/html');
    }
    // A malformed token is rejected rather than ignored.
    const badToken = await renderFetch(harness, `/r/${artifact.slug}/v/2/not-a-token/`);
    expect(badToken.status).toBe(403);
    expect(await badToken.json()).toMatchObject({ error: 'forbidden' });
  });

  it('serves the shell and bundle assets only through a token issued by render-doc', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN } });
    const owner = await signIn(harness, 'render-token@example.com');
    const artifact = await createArtifact(harness, owner, {
      title: 'React widget',
      type: 'application/vnd.curio.react',
      content: 'export default function App() { return <p>token ok</p>; }',
    });

    const doc = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/render-doc`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    expect(doc.status).toBe(200);
    const body = doc.body as { mode: string; src: string; capabilities: string[] };
    expect(body.mode).toBe('origin');
    const { token, path } = tokenFromSrc(body.src);

    const shell = await renderFetch(harness, path);
    expect(shell.status).toBe(200);
    expect(shell.headers.get('content-type')).toContain('text/html');
    expect(shell.headers.get('set-cookie')).toBeNull();
    expect(shell.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(shell.headers.get('content-security-policy')).toContain("connect-src 'none'");
    const html = await shell.text();
    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain(`/r/${artifact.slug}/v/1/${token}/app.js`);

    const asset = await renderFetch(harness, `${path}app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toContain('text/javascript');
    expect(await asset.text()).toContain('token ok');

    // Missing trailing slash redirects to the canonical token-bearing URL.
    const redirect = await renderFetch(harness, path.replace(/\/$/, ''));
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe(path);

    // The bare-slug convenience URL also needs a valid token.
    const slugRedirect = await renderFetch(harness, `/r/${artifact.slug}/${token}`);
    expect(slugRedirect.status).toBe(302);
    expect(slugRedirect.headers.get('location')).toBe(path);
  });

  it('rejects expired, tampered, and cross-artifact tokens', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN } });
    const owner = await signIn(harness, 'render-invalid@example.com');
    const artifact = await createArtifact(harness, owner);
    const other = await createArtifact(harness, owner, { title: 'Other doc' });
    const secret = harness.config.sessionSecret;

    const valid = tokenFromSrc(
      (
        (await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/render-doc`, {
          headers: { cookie: `curio_session=${owner.cookie}` },
        })).body as { src: string }
      ).src,
    );

    const tampered = `${valid.token.slice(0, -1)}${valid.token.endsWith('A') ? 'B' : 'A'}`;
    expect((await renderFetch(harness, `/r/${artifact.slug}/v/1/${tampered}/`)).status).toBe(403);

    const expired = issueRenderToken(secret, {
      slug: artifact.slug,
      version: 1,
      now: Date.now() - RENDER_TOKEN_TTL_MS - 60_000,
    });
    expect((await renderFetch(harness, `/r/${artifact.slug}/v/1/${expired}/`)).status).toBe(403);

    // A token minted for one artifact/version cannot be replayed against another.
    const crossArtifact = issueRenderToken(secret, { slug: artifact.slug, version: 1 });
    expect((await renderFetch(harness, `/r/${other.slug}/v/1/${crossArtifact}/`)).status).toBe(403);

    // Sanity: the untampered token still works, so the rejections above are about the token.
    expect((await renderFetch(harness, valid.path)).status).toBe(200);
  });

  it('answers an unknown bundle path with 404, never the SPA shell (P3 #23)', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN } });
    // Both prefixes are allowed on the render host, so a miss must stay a miss: serving
    // index.html would hand the sandbox frame an app document as a module/stylesheet.
    for (const path of ['/vendor/missing-lib.js', '/assets/missing-chunk.js', '/nope']) {
      const res = await renderFetch(harness, path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type') ?? '', path).not.toContain('text/html');
      expect(await res.text(), path).not.toContain('<div id="root">');
    }
    // The same exclusion holds on the app origin, so a typo in a chunk URL fails loudly.
    for (const path of ['/vendor/missing-lib.js', '/assets/missing-chunk.js']) {
      const res = await jsonRequest(harness.app, path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type') ?? '', path).not.toContain('text/html');
    }
  });

  it('sends no retired Permissions-Policy on render documents (P3 #5)', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN } });
    const owner = await signIn(harness, 'render-headers@example.com');
    const artifact = await createArtifact(harness, owner);
    const doc = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/render-doc`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    const { path } = tokenFromSrc((doc.body as { src: string }).src);
    const shell = await renderFetch(harness, path);
    expect(shell.status).toBe(200);
    expect(shell.headers.get('permissions-policy')).toBeNull();
    expect(shell.headers.get('x-content-type-options')).toBe('nosniff');
    expect(shell.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('keeps /r/* off the app origin', async () => {
    harness = await createHarness({ env: { RENDER_ORIGIN } });
    const owner = await signIn(harness, 'render-base@example.com');
    const artifact = await createArtifact(harness, owner);
    const doc = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}/render-doc`, {
      headers: { cookie: `curio_session=${owner.cookie}` },
    });
    const { path } = tokenFromSrc((doc.body as { src: string }).src);
    // Even a valid token must not make BASE_URL serve navigable artifact HTML.
    const res = await jsonRequest(harness.app, path, { headers: { cookie: `curio_session=${owner.cookie}` } });
    expect(res.status).toBe(404);
  });
});

describe('capability policy reconciliation in render documents (AD-2)', () => {
  it('drops downloads from render-doc once the operator disables CAP_DOWNLOADS', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'cap-operator@example.com' } });
    const operator = await signIn(harness, 'cap-operator@example.com');
    const artifact = await createArtifact(harness, operator, {
      title: 'Downloadable page',
      type: 'text/html',
      content: '<!doctype html><p id="ok">hi</p>',
      capabilities: ['downloads'],
    });
    const renderDoc = async (): Promise<{ capabilities: string[]; html: string }> => {
      const res = await jsonRequest(harness!.app, `/api/v1/artifacts/${artifact.slug}/render-doc`, {
        headers: { cookie: `curio_session=${operator.cookie}` },
      });
      expect(res.status).toBe(200);
      return res.body as { capabilities: string[]; html: string };
    };

    const before = await renderDoc();
    expect(before.capabilities).toEqual(['downloads']);
    expect(before.html).toContain('api.download');

    const update = await webRequest(harness, operator, '/api/v1/admin/policies', {
      method: 'PUT',
      body: { CAP_DOWNLOADS: false },
    });
    expect(update.status).toBe(200);

    const after = await renderDoc();
    expect(after.capabilities).toEqual([]);
    expect(after.html).not.toContain('api.download');
    expect(after.html).not.toContain('"downloads"');
    // The artifact row still declares the capability; only the sandbox contract is reduced.
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.capabilities).toEqual(['downloads']);
  });

  it('applies the same filter in origin mode', () => {
    const config: AppConfig = loadConfig({
      BASE_URL: 'https://curio.example.com',
      RENDER_ORIGIN: 'https://render.curio.example.com',
      SQLITE_PATH: '/tmp/curio-origin-policy.db',
      SESSION_SECRET: 'origin-policy-secret-origin-policy-secret',
    });
    const version: ArtifactVersion = {
      id: 'v1',
      artifactId: 'a1',
      version: 1,
      title: 'Downloads',
      type: 'text/html',
      language: null,
      content: '<!doctype html><p>x</p>',
      files: null,
      compiledJs: null,
      contentSha256: 'sha',
      byteSize: 20,
      capabilities: ['downloads'],
      changeNote: null,
      createdBy: null,
      createdVia: 'web',
      sessionId: null,
      createdAt: Date.now(),
    };
    const enabled = buildOriginDocument({
      config,
      policy: envPolicy(config),
      artifact: { slug: 'abc-123', title: 'Downloads', type: 'text/html' },
      version,
    });
    expect(enabled).toContain('api.download');

    const disabled = buildOriginDocument({
      config,
      policy: { ...envPolicy(config), CAP_DOWNLOADS: false },
      artifact: { slug: 'abc-123', title: 'Downloads', type: 'text/html' },
      version,
    });
    expect(disabled).not.toContain('api.download');
    expect(disabled).not.toContain('"downloads"');
  });
});

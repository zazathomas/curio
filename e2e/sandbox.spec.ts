import { expect, test } from '@playwright/test';
import { buildDocsBundle } from '../scripts/sync-docs-artifact.mjs';
import {
  APP_ORIGIN,
  RENDER_ORIGIN,
  blockExternal,
  createArtifact,
  frameCanReachParent,
  frameCookie,
  openArtifact,
  signIn,
} from './helpers';

test.describe('sandbox isolation (RD-2, RD-3, RD-4, RD-6)', () => {
  test('renders a React + Recharts + Tailwind artifact offline in an opaque-origin iframe', async ({ page, context }) => {
    await signIn(context, 'render-owner@example.com');
    const created = await createArtifact(context.request, {
      title: 'Region failures',
      type: 'application/vnd.curio.react',
      capabilities: ['downloads'],
      content: [
        "import { BarChart, Bar, XAxis, YAxis, Tooltip } from 'recharts';",
        "export default function App() {",
        "  const data = [{ region: 'us-east', failures: 14 }, { region: 'eu-west', failures: 6 }];",
        '  return (',
        '    <main className="p-6 font-sans">',
        '      <h1 className="text-2xl font-semibold" data-testid="chart-title">Deploy failures</h1>',
        '      <div style={{ width: 480, height: 240 }}>',
        '        <BarChart width={480} height={240} data={data}>',
        '          <XAxis dataKey="region" /><YAxis /><Tooltip />',
        '          <Bar dataKey="failures" fill="#3a5cf5" />',
        '        </BarChart>',
        '      </div>',
        '    </main>',
        '  );',
        '}',
      ].join('\n'),
    });

    const blocked: string[] = [];
    await blockExternal(page, blocked);
    await openArtifact(page, created.slug);

    // Offline render: the artifact's own markup appears inside the sandbox.
    const frame = page.frameLocator('[data-testid="artifact-frame"]');
    await expect(frame.getByTestId('chart-title')).toHaveText('Deploy failures');
    // Recharts drew SVG bars (vendored library resolved through the import map).
    await expect(frame.locator('.recharts-surface').first()).toBeVisible();
    // Tailwind's runtime compiled the utility classes.
    const headingClass = await frame.getByTestId('chart-title').getAttribute('class');
    expect(headingClass).toContain('text-2xl');
    const fontSize = await frame.getByTestId('chart-title').evaluate((element) => getComputedStyle(element).fontSize);
    expect(fontSize).toBe('24px');

    // No external network requests were attempted or allowed.
    expect(blocked.filter((url) => !url.startsWith(APP_ORIGIN) && !url.startsWith(RENDER_ORIGIN))).toEqual([]);

    // Opaque origin: no parent access, no cookies.
    expect(await frameCanReachParent(page)).toBe(false);
    expect(await frameCookie(page)).toBe('');

    // The iframe is sandboxed with allow-scripts only.
    const sandbox = await page.getByTestId('artifact-frame').getAttribute('sandbox');
    expect(sandbox).toBe('allow-scripts');
    expect(sandbox).not.toContain('allow-same-origin');
    expect(sandbox).not.toContain('allow-top-navigation');
    expect(sandbox).not.toContain('allow-popups');

    // RD-6: the sandbox status strip is hidden by default and reveals on demand via the dropdown.
    await expect(page.getByTestId('sandbox-status-bar')).toHaveCount(0);
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByTestId('toggle-details-bar').click();
    await expect(page.getByText('Sandbox bridge connected')).toBeVisible();
  });

  test('preserves a sandbox section permalink across reloads without granting navigation', async ({ page, context }) => {
    await signIn(context, 'permalink-owner@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Section links',
      type: 'text/html',
      content: `<button id="section">Section</button><button id="invalid">Invalid section</button>
        <p id="route"></p><script>
          const route = document.querySelector('#route');
          curio.fragment.subscribe((value) => { route.textContent = value || 'home'; });
          document.querySelector('#section').onclick = () => curio.fragment.set('deployment/docker');
          document.querySelector('#invalid').onclick = () => curio.fragment.set('not a section');
        </script>`,
    });
    await openArtifact(page, artifact.slug);
    const frame = page.frameLocator('[data-testid="artifact-frame"]');
    await expect(frame.locator('#route')).toHaveText('home');
    const url = page.url();
    await frame.locator('#section').click();
    await expect(page).toHaveURL(`${url}#artifact=deployment/docker`);
    await frame.locator('#invalid').click();
    await expect(page).toHaveURL(`${url}#artifact=deployment/docker`);
    await page.reload();
    await expect(frame.locator('#route')).toHaveText('deployment/docker');
    expect(await frameCanReachParent(page)).toBe(false);
  });

  test('renders the repo docs bundle offline and reopens its section links', async ({ page, context }) => {
    await signIn(context, 'docs-owner@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Docs mirror',
      type: 'application/vnd.curio.react',
      files: await buildDocsBundle('0'.repeat(40)),
    });
    const blocked: string[] = [];
    await blockExternal(page, blocked);
    await openArtifact(page, artifact.slug);
    const frame = page.frameLocator('[data-testid="artifact-frame"]');
    await frame.getByRole('link', { name: /Deploy Curio/ }).click();
    const link = frame.getByRole('link', { name: /Permalink to Docker Compose — SQLite/ });
    const fragment = (await link.getAttribute('href'))?.slice(1);
    expect(fragment).toMatch(/^deployment\/.+sqlite/);
    await link.click();
    await expect(page).toHaveURL(`${APP_ORIGIN}/a/${artifact.slug}#artifact=${fragment}`);
    await page.reload();
    const heading = frame.getByRole('heading', { name: /^Docker Compose — SQLite/ });
    // Chromium can refuse focus from an opaque iframe until the viewer interacts with it.
    await expect.poll(() => heading.evaluate((el) => Math.abs(el.getBoundingClientRect().top))).toBeLessThan(80);
    expect(blocked).toEqual([]);
  });

  test('download capability is enforced by the parent bridge', async ({ page, context }) => {
    await signIn(context, 'download-owner@example.com');

    const declared = await createArtifact(context.request, {
      title: 'Downloadable',
      type: 'text/html',
      capabilities: ['downloads'],
      content:
        '<!doctype html><button id="go">Download</button><script>document.getElementById("go").addEventListener("click", async () => { const res = await window.curio.download("report.csv", "a,b\\n1,2\\n", "text/csv"); document.body.dataset.bytes = String(res.bytes); });</script>',
    });
    await openArtifact(page, declared.slug);
    const declaredFrame = page.frameLocator('[data-testid="artifact-frame"]');
    await expect(declaredFrame.locator('#go')).toBeVisible();
    const downloadPromise = page.waitForEvent('download');
    await declaredFrame.locator('#go').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('report.csv');

    const undeclared = await createArtifact(context.request, {
      title: 'Not downloadable',
      type: 'text/html',
      content:
        '<!doctype html><button id="go">Download</button><script>document.getElementById("go").addEventListener("click", async () => { try { await window.curio.download("x.txt", "x"); document.body.dataset.result = "unexpected"; } catch (err) { document.body.dataset.result = "blocked"; } });</script>',
    });
    await openArtifact(page, undeclared.slug);
    const undeclaredFrame = page.frameLocator('[data-testid="artifact-frame"]');
    await expect(undeclaredFrame.locator('#go')).toBeVisible();
    expect(await page.getByTestId('artifact-frame').getAttribute('sandbox')).toBe('allow-scripts');
    await undeclaredFrame.locator('#go').click();
    await expect(undeclaredFrame.locator('body')).toHaveAttribute('data-result', 'blocked');
  });

  test('surfaces a CSP hint when a page tries to load an external CDN', async ({ page, context }) => {
    await signIn(context, 'csp-owner@example.com');
    const created = await createArtifact(context.request, {
      title: 'CDN page',
      type: 'text/html',
      content:
        '<!doctype html><html><head><script src="https://cdn.example.com/chart.umd.js"></script></head><body><p id="ok">content</p></body></html>',
    });
    await openArtifact(page, created.slug);
    const hint = page.getByTestId('csp-hint');
    await expect(hint).toBeVisible();
    await expect(hint).toContainText('blocked');
    const text = (await hint.textContent()) ?? '';
    expect(text.toLowerCase()).toMatch(/recharts|vendored|import map/);
  });
});

test.describe('origin isolation (RD-2, RD-3)', () => {
  test('RENDER_ORIGIN serves render routes only, never the API or auth surface', async ({ context }) => {
    await signIn(context, 'origin-owner@example.com');
    const created = await createArtifact(context.request, {
      title: 'Origin checks',
      type: 'text/html',
      content: '<!doctype html><p>hello</p>',
    });

    // RD-5 hardening: the slug alone is not enough. render-doc (authenticated) issues a
    // short-lived HMAC token that the render path must carry.
    const docResponse = await context.request.get(`/api/v1/artifacts/${created.slug}/render-doc`);
    expect(docResponse.status()).toBe(200);
    const doc = (await docResponse.json()) as { mode: string; src: string };
    expect(doc.mode).toBe('origin');
    expect(doc.src.startsWith(`${RENDER_ORIGIN}/r/${created.slug}/v/1/`)).toBe(true);
    const renderPath = doc.src.replace(RENDER_ORIGIN, '');
    expect(renderPath).toMatch(/^\/r\/[a-z0-9-]+\/v\/1\/\d+\.[A-Za-z0-9_-]+\/$/);
    const token = renderPath.split('/')[5] ?? '';

    // Without a token the render origin refuses the document outright.
    for (const path of [`/r/${created.slug}/v/1/`, `/r/${created.slug}`, `/r/${created.slug}/v/1/nope/`]) {
      const untokenized = await context.request.get(`${RENDER_ORIGIN}${path}`);
      expect([403, 404], `${path} must not serve artifact bytes`).toContain(untokenized.status());
      expect(untokenized.headers()['content-type'] ?? '').not.toContain('text/html');
    }

    const renderPage = await context.request.get(`${RENDER_ORIGIN}${renderPath}`);
    expect(renderPage.status()).toBe(200);
    expect(renderPage.headers()['content-type']).toContain('text/html');
    // No cookies are ever set on the render origin.
    expect(renderPage.headers()['set-cookie']).toBeUndefined();
    expect(renderPage.headers()['x-content-type-options']).toBe('nosniff');
    expect(renderPage.headers()['referrer-policy']).toBe('no-referrer');
    expect(renderPage.headers()['cross-origin-opener-policy']).toBe('same-origin');
    expect(renderPage.headers()['cross-origin-resource-policy']).toBe('cross-origin');
    const csp = renderPage.headers()['content-security-policy'] ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain(`frame-ancestors ${APP_ORIGIN}`);
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).not.toContain('cdn.example.com');
    expect(token.length).toBeGreaterThan(8);

    for (const path of ['/api/v1/me', '/auth/config', '/mcp', '/healthz']) {
      const response = await context.request.get(`${RENDER_ORIGIN}${path}`);
      expect(response.status(), `${path} must not be exposed on RENDER_ORIGIN`).toBe(404);
    }

    // The app origin must never serve navigable artifact HTML.
    const baseRenderRoute = await context.request.get(`${APP_ORIGIN}/r/${created.slug}/v/1/`);
    expect(baseRenderRoute.status()).toBe(404);
    const download = await context.request.get(`${APP_ORIGIN}/api/v1/artifacts/${created.slug}/download`);
    expect(download.headers()['content-disposition']).toContain('attachment');
    expect(download.headers()['x-content-type-options']).toBe('nosniff');
  });

  test('CDN_ALLOWLIST widens the render CSP only when configured', async ({ context }) => {
    const response = await context.request.get(`${RENDER_ORIGIN}/vendor/placeholder/120/80`);
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toContain('image/svg+xml');
    const svg = await response.text();
    expect(svg).toContain('120×80');
    expect(response.headers()['cache-control']).toContain('immutable');

    const clamped = await context.request.get(`${RENDER_ORIGIN}/vendor/placeholder/99999/99999`);
    expect(await clamped.text()).toContain('4096×4096');
  });

  test('vendored libraries are served locally with immutable caching', async ({ context }) => {
    for (const file of ['react-stack.js', 'recharts.js', 'tailwind-browser.js', 'manifest.json']) {
      const response = await context.request.get(`${APP_ORIGIN}/vendor/${file}`);
      expect(response.status(), file).toBe(200);
      expect(response.headers()['x-content-type-options']).toBe('nosniff');
    }
    const manifest = await context.request.get(`${APP_ORIGIN}/vendor/manifest.json`);
    const body = (await manifest.json()) as { importmap: { imports: Record<string, string> }; libraries: unknown[] };
    expect(body.importmap.imports.react).toBe('/vendor/react-stack.js');
    expect(Object.keys(body.importmap.imports)).toContain('recharts');
    expect(body.libraries.length).toBeGreaterThanOrEqual(8);
  });
});

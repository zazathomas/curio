import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, RENDER_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Browser checks (checks-view) run the exact version's render document in a desktop and a mobile
 * preview inside the reviewer's own browser — no reviewer-side install — and record only the run
 * that completed for the version on screen. A script that throws while parsing is an error, a
 * preview that never signals readiness is inconclusive, a cancelled run records nothing, and
 * findings stay pinned to the version that was checked.
 */

const REACT_OK = [
  'export default function App() {',
  '  return <main className="p-4"><h1 data-testid="ok">ok</h1></main>;',
  '}',
].join('\n');

const REACT_OK_V2 = REACT_OK.replace('>ok<', '>ok v2<');

const HTML_THROWS =
  '<!doctype html><html><body><h1>boom</h1><script>\n  throw new Error("immediate failure");\n</script></body></html>';

async function openChecks(page: Page, path: string): Promise<void> {
  await page.goto(path);
  // Checks is grouped inside the refined More menu.
  await page.getByTestId('artifact-more-menu').click();
  await page.getByTestId('checks-button').click();
  await expect(page.getByTestId('browser-checks')).toBeVisible();
  await expect(page.getByTestId('checks-run')).toBeEnabled();
}

async function readRuns(request: APIRequestContext, slug: string, version: number): Promise<Record<string, unknown>[]> {
  const response = await request.get(`${APP_ORIGIN}/api/v1/artifacts/${slug}/checks?version=${version}`);
  expect(response.status(), await response.text()).toBe(200);
  return ((await response.json()) as { runs: Record<string, unknown>[] }).runs;
}

async function expectIsolatedCheckFrames(page: Page): Promise<void> {
  for (const viewport of ['desktop', 'mobile'] as const) {
    const frame = page.getByTestId(`check-frame-${viewport}`);
    expect(await frame.getAttribute('sandbox'), viewport).toBe('allow-scripts');
    const body = page.frameLocator(`[data-testid="check-frame-${viewport}"]`).locator('body');
    // Opaque origin: reaching the parent document throws inside the frame.
    expect(
      await body.evaluate(() => {
        try {
          return window.parent.document !== null;
        } catch {
          return false;
        }
      }),
      viewport,
    ).toBe(false);
  }
  // The desktop and mobile previews are explicit CSS viewports, independent of the reviewer's window.
  const width = (viewport: 'desktop' | 'mobile') =>
    page.frameLocator(`[data-testid="check-frame-${viewport}"]`).locator('body').evaluate(() => window.innerWidth);
  expect(await width('desktop')).toBe(1280);
  expect(await width('mobile')).toBe(390);
}

test.describe('browser checks in the reviewer’s browser', () => {
  test('records a passing run for the exact version and keeps the findings pinned to it', async ({ page, context }) => {
    await signIn(context, 'checks-pass@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Checks pass',
      type: 'application/vnd.curio.react',
      content: REACT_OK,
    });

    await openChecks(page, `/a/${artifact.slug}`);
    await expect(page.getByTestId('browser-checks')).toContainText('Browser checks · v1');
    await expect(page.getByTestId('checks-status')).toHaveText('Latest: not checked');
    await expect(page.getByTestId('checks-never-recorded')).toContainText('before sharing');

    await page.getByTestId('checks-run').click();
    await expect(page.frameLocator('[data-testid="check-frame-desktop"]').getByTestId('ok')).toHaveText('ok');
    await expect(page.frameLocator('[data-testid="check-frame-mobile"]').getByTestId('ok')).toHaveText('ok');
    await expectIsolatedCheckFrames(page);
    // RENDER_ORIGIN mode: the frames load the signed render document, never the app origin.
    expect(await page.getByTestId('check-frame-desktop').getAttribute('src')).toMatch(new RegExp(`^${RENDER_ORIGIN}/r/${artifact.slug}/v/1/`));

    const report = page.getByTestId('checks-report');
    await expect(report).toBeVisible();
    await expect(report).toContainText('Both previews started without errors in this browser.');
    await expect(page.getByTestId('checks-report-desktop')).toHaveAttribute('data-outcome', 'pass');
    await expect(page.getByTestId('checks-report-mobile')).toHaveAttribute('data-outcome', 'pass');
    await expect(page.getByTestId('browser-checks')).toContainText('not a guarantee for other browsers');

    await page.getByTestId('checks-submit').click();
    await expect(page.getByTestId('toast').first()).toContainText('Findings for v1 recorded: pass.');
    await expect(page.getByTestId('checks-submitted')).toBeVisible();
    await expect(page.getByTestId('checks-status')).toHaveText('Latest: pass');
    expect(await readRuns(context.request, artifact.slug, 1)).toMatchObject([
      { version: 1, status: 'pass', desktop: { outcome: 'pass', error: null }, mobile: { outcome: 'pass', error: null } },
    ]);

    // A later click must mint another signed document for this version: an idle panel
    // may remain open past the render URL's ten-minute TTL.
    const oldSrc = await page.getByTestId('check-frame-desktop').getAttribute('src');
    const minted = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/render-doc') && response.ok());
    await page.getByTestId('checks-run').click();
    await minted;
    await expect(page.getByTestId('checks-report')).toBeVisible();
    expect((await page.getByTestId('check-frame-desktop').getAttribute('src')) !== oldSrc).toBe(true);
    await expect(page.getByTestId('checks-report-desktop')).toHaveAttribute('data-outcome', 'pass');
    await expect(page.getByTestId('checks-report-mobile')).toHaveAttribute('data-outcome', 'pass');

    // A new version has no findings; the recorded run stays with v1.
    const publish = await context.request.put(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}`, {
      headers: { origin: APP_ORIGIN },
      data: { content: REACT_OK_V2, parent_version: 1 },
    });
    expect(publish.status(), await publish.text()).toBe(200);
    expect(await readRuns(context.request, artifact.slug, 2)).toEqual([]);

    // Checking a historical version records against that exact version, not the latest one.
    await openChecks(page, `/a/${artifact.slug}/v/1`);
    await expect(page.getByTestId('browser-checks')).toContainText('Browser checks · v1');
    await expect(page.getByTestId('checks-recorded')).toContainText('Recorded for v1');
    await page.getByTestId('checks-run').click();
    await expect(page.getByTestId('checks-report')).toBeVisible();
    await expect(page.getByTestId('checks-submit')).toHaveText('Record findings for v1');
    await page.getByTestId('checks-submit').click();
    await expect(page.getByTestId('checks-submitted')).toContainText('Findings recorded for v1.');
    expect((await readRuns(context.request, artifact.slug, 1)).map((run) => run.version)).toEqual([1, 1]);
    expect(await readRuns(context.request, artifact.slug, 2)).toEqual([]);
  });

  for (const [label, type, content, outcome] of [
    ['HTML', 'text/html', '<!doctype html><p>ok</p>', 'pass'],
    ['React', 'application/vnd.curio.react', REACT_OK, 'pass'],
    ['throwing HTML', 'text/html', HTML_THROWS, 'error'],
  ] as const) {
    test('single-host checks: ' + label, async ({ browser }) => {
      const origin = 'http://127.0.0.1:' + (Number(new URL(APP_ORIGIN).port) + 3);
      const context = await browser.newContext({ baseURL: origin });
      try {
        await signIn(context, 'fallback@example.com', origin);
        const artifact = await createArtifact(context.request, { title: label, type, content }, origin);
        const page = await context.newPage();
        const app = await page.goto('/a/' + artifact.slug);
        const appCsp = await app?.headerValue('content-security-policy');
        expect(appCsp).toContain("script-src 'self'");
        expect(appCsp!.match(/script-src[^;]*/)?.[0]).not.toContain('unsafe-inline');
        if (outcome === 'pass') {
          const preview = page.frameLocator('[data-testid="artifact-frame"]').frameLocator('iframe[srcdoc]');
          await expect(preview.locator('body')).toContainText('ok');
          expect(await preview.locator('body').evaluate(() => self.origin)).toBe('null');
        }
        await page.getByTestId('artifact-more-menu').click();
        await page.getByTestId('checks-button').click();
        await page.getByTestId('checks-run').click();
        for (const size of ['desktop', 'mobile']) {
          const host = page.frameLocator('[data-testid="check-frame-' + size + '"]');
          await expect(host.locator('iframe[srcdoc]')).toHaveAttribute('sandbox', 'allow-scripts');
          await expect(page.getByTestId('checks-report-' + size)).toHaveAttribute('data-outcome', outcome);
        }
      } finally { await context.close(); }
    });
  }

  test('records an immediate script error on both previews instead of passing', async ({ page, context }) => {
    await signIn(context, 'checks-throw@example.com');
    const artifact = await createArtifact(context.request, { title: 'Checks throw', type: 'text/html', content: HTML_THROWS });

    await openChecks(page, `/a/${artifact.slug}`);
    await page.getByTestId('checks-run').click();
    const report = page.getByTestId('checks-report');
    await expect(report).toBeVisible();
    await expect(report).toContainText('Desktop and mobile previews reported errors while starting.');
    for (const viewport of ['desktop', 'mobile'] as const) {
      await expect(page.getByTestId(`checks-report-${viewport}`)).toHaveAttribute('data-outcome', 'error');
      await expect(page.getByTestId(`checks-report-${viewport}`)).toContainText('Error: immediate failure (line ');
    }

    await page.getByTestId('checks-submit').click();
    await expect(page.getByTestId('toast').first()).toContainText('Findings for v1 recorded: error.');
    const runs = await readRuns(context.request, artifact.slug, 1);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      version: 1,
      status: 'error',
      desktop: { outcome: 'error', error: { category: 'runtime' } },
      mobile: { outcome: 'error', error: { category: 'runtime' } },
    });
    const desktop = runs[0]!.desktop as { error: { line: number | null; column: number | null } };
    expect(desktop.error.line).toBeGreaterThan(0);
    // The readable message stays on the reviewer's screen; the record carries no artifact text.
    expect(JSON.stringify(runs)).not.toContain('immediate failure');
    // The toolbar shows the outcome so it is visible before sharing.
    await page.getByTestId('checks-close').click();
    await page.getByTestId('artifact-more-menu').click();
    await expect(page.getByTestId('checks-button')).toHaveAttribute('aria-label', 'Checks (Error)');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('artifact-frame')).toBeVisible();
  });

  test('never records a preview that did not finish starting, and discards a cancelled run', async ({ page, context }) => {
    await signIn(context, 'checks-incomplete@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Checks incomplete',
      type: 'text/html',
      content: '<!doctype html><p>bridge-less</p>',
    });
    // Serve both previews a document without the Curio bootstrap: it loads but never signals readiness.
    await page.route(`${RENDER_ORIGIN}/r/${artifact.slug}/**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body><p data-testid="silent">silent</p></body></html>',
      }),
    );

    await openChecks(page, `/a/${artifact.slug}`);

    // Cancelled before completion: no outcome, no record, and the previews are torn down.
    await page.getByTestId('checks-run').click();
    await expect(page.frameLocator('[data-testid="check-frame-desktop"]').getByTestId('silent')).toBeVisible();
    await page.getByTestId('checks-cancel').click();
    await expect(page.getByTestId('checks-notice')).toHaveText('Run cancelled. Nothing was recorded.');
    await expect(page.getByTestId('checks-submit')).toHaveCount(0);
    await expect(page.getByTestId('checks-report')).toHaveCount(0);
    await expect(page.getByTestId('check-frame-desktop')).toHaveCount(0);
    expect(await readRuns(context.request, artifact.slug, 1)).toEqual([]);

    // Not ready within the readiness timeout: inconclusive with the timeout category, never a pass.
    await page.getByTestId('checks-run').click();
    await expect(page.getByTestId('checks-report')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('checks-report')).toContainText('could not be checked to completion');
    await expect(page.getByTestId('checks-report-desktop')).toHaveAttribute('data-outcome', 'inconclusive');
    await expect(page.getByTestId('checks-report-desktop')).toContainText('Did not finish starting');
    await page.getByTestId('checks-submit').click();
    await expect(page.getByTestId('toast').first()).toContainText('Findings for v1 recorded: inconclusive.');
    expect(await readRuns(context.request, artifact.slug, 1)).toMatchObject([
      {
        version: 1,
        status: 'inconclusive',
        desktop: { outcome: 'inconclusive', error: { category: 'timeout', line: null, column: null } },
        mobile: { outcome: 'inconclusive', error: { category: 'timeout', line: null, column: null } },
      },
    ]);
  });
});

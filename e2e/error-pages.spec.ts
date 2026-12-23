import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Browser verification for the error surfaces: the React ErrorPage stage inside the web shell and
 * the standalone server-rendered error HTML. These checks cover what only a real browser can
 * prove — the stage fills its <main>, the pages render without overflow, recovery links point at
 * real destinations, and uniform 403 answers never reveal whether an artifact exists. The
 * illustration geometry itself is covered by apps/server/test/error-html.test.ts.
 */

const STAGE = '[data-testid="curio-error-page"]';
/** Sub-pixel rounding allowance for edge-to-edge comparisons. */
const EDGE_TOLERANCE_PX = 2;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Bounding box of `selector` plus the document-level horizontal overflow. */
async function measure(page: Page, selector: string): Promise<{ box: Box; overflow: number }> {
  const raw = await page.evaluate((target) => {
    const element = document.querySelector(target);
    if (!element) throw new Error(`Expected element not found: ${target}`);
    const rect = element.getBoundingClientRect();
    return {
      box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  }, selector);
  return raw;
}

/** The error stage stretches edge to edge inside the shell's <main> without page overflow. */
async function expectStageFillsMain(page: Page): Promise<void> {
  const [stage, main] = await Promise.all([measure(page, STAGE), measure(page, 'main#main-canvas')]);
  for (const edge of ['x', 'y', 'width', 'height'] as const) {
    expect(
      Math.abs(stage.box[edge] - main.box[edge]),
      `stage ${edge} (${stage.box[edge].toFixed(2)}) should match <main> ${edge} (${main.box[edge].toFixed(2)})`,
    ).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  }
  expect(stage.overflow, 'documentElement.scrollWidth should not exceed clientWidth').toBeLessThanOrEqual(0);
}

test.describe('error pages in the browser', () => {
  test('shell 404 fills the stage at desktop and mobile and links back to the library', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/no-such-page-layout-check');
    await expect(page.getByTestId('curio-error-page')).toHaveAttribute('data-error-status', '404');
    await expectStageFillsMain(page);
    const home = page.getByTestId('curio-error-page').getByRole('link', { name: '← Back to library' });
    await expect(home).toBeVisible();
    await expect(home).toHaveAttribute('href', '/');

    // The same page must not overflow a phone-width viewport.
    await page.setViewportSize({ width: 375, height: 812 });
    await expectStageFillsMain(page);
    await expect(page.getByTestId('curio-error-page')).toHaveAttribute('data-error-status', '404');
  });

  test('a real HTTP error response renders the standalone page with a sign-in recovery link', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const response = await page.goto('/auth/verify?token=invalid-layout-check');
    expect(response?.status()).toBe(400);
    expect(response?.headers()['content-type']).toContain('text/html');

    const main = await measure(page, 'main');
    expect(Math.abs(main.box.x), 'main should sit on the left viewport edge').toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
    expect(Math.abs(main.box.y), 'main should sit on the top viewport edge').toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
    expect(main.box.width, 'main should fill the viewport width').toBeGreaterThanOrEqual(1440 - EDGE_TOLERANCE_PX);
    expect(main.overflow, 'the server page must not scroll horizontally').toBeLessThanOrEqual(0);

    const recovery = page.locator('main .actions a.btn').first();
    await expect(recovery).toBeVisible();
    await expect(recovery).toHaveAttribute('href', '/auth/signin');
  });

  test('a missing artifact and a forbidden one get the same 403 without leaking existence', async ({ page, context, browser }) => {
    const owner = await browser.newContext();
    await signIn(owner, 'error-enumeration-owner@example.com');
    const secret = await createArtifact(owner.request, {
      title: 'Secret Roadmap',
      type: 'text/markdown',
      content: '# Secret Roadmap\n',
    });
    await owner.close();
    await signIn(context, 'error-enumeration-member@example.com');

    const open = async (path: string) => {
      await page.goto(path);
      const stage = page.getByTestId('curio-error-page');
      await expect(stage).toHaveAttribute('data-error-status', '403');
      await expect(stage).toHaveCount(1);
      return stage;
    };

    // The signed-in member has no grant on this artifact, so it is forbidden…
    const forbidden = await open(`/a/${secret.slug}`);
    // …while a slug that does not exist must answer identically (AC-8 / SEC-1).
    const missing = await open('/a/nonexistent-artifact-enumeration-check');

    for (const stage of [forbidden, missing]) {
      await expect(stage.getByTestId('error-403-hint')).toContainText(
        'The link may be wrong, or the artifact may have been removed or not shared with you.',
      );
      await expect(stage.getByRole('link', { name: '← Back to library' })).toBeVisible();
      await expect(stage).not.toContainText('Secret Roadmap');
      await expect(stage).not.toContainText(secret.slug);
    }
  });

  test('a pruned historical version explains the retention window instead of showing the generic 404', async ({ page, context }) => {
    await signIn(context, 'error-expired-version@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Retention window notes',
      type: 'text/markdown',
      content: '# Version 1\n\nFIRST-CONTENT\n',
      max_versions: 5,
    });

    // Publishing six more versions pushes v1 out of this artifact's five-version window.
    for (let parent = 1; parent <= 6; parent += 1) {
      const response = await context.request.put(`/api/v1/artifacts/${artifact.slug}`, {
        headers: { origin: APP_ORIGIN },
        data: {
          content: `# Version ${parent + 1}\n\nCURRENT-CONTENT v${parent + 1}\n`,
          parent_version: parent,
          change_note: `Publish v${parent + 1}`,
        },
      });
      expect(response.status(), await response.text()).toBe(200);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/a/${artifact.slug}/v/1`);
    const expired = page.getByTestId('expired-version-page');
    await expect(expired).toBeVisible();
    await expect(expired).toHaveAttribute('role', 'region');
    await expect(expired.getByRole('heading', { level: 1, name: 'Version 1 is no longer available' })).toBeVisible();
    await expect(expired).toContainText(
      'Curio keeps up to 5 versions of this artifact. Version 1 has been removed. The current version is v7.',
    );
    await expect(expired).not.toContainText('Retention window notes');
    await expect(page.getByTestId('curio-error-page')).toHaveCount(0);
    await expect(expired.getByRole('link', { name: 'Open v7' })).toHaveAttribute('href', `/a/${artifact.slug}`);
    await expect(expired.getByRole('link', { name: 'Version history' })).toHaveAttribute(
      'href',
      `/a/${artifact.slug}/history`,
    );
    await expect(expired.getByRole('link', { name: 'Library' })).toHaveAttribute('href', '/');
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, 'expired-version page should not scroll horizontally at 390px').toBeLessThanOrEqual(0);

    await expired.getByRole('link', { name: 'Open v7' }).click();
    await expect(page).toHaveURL(new RegExp(`/a/${artifact.slug}$`));
    await expect(page.getByTestId('markdown-readonly-viewer')).toContainText('CURRENT-CONTENT v7');

    await page.goto(`/a/${artifact.slug}/v/99`);
    const generic = page.getByTestId('curio-error-page');
    await expect(generic).toHaveAttribute('data-error-status', '404');
    await expect(page.getByTestId('expired-version-page')).toHaveCount(0);
    await expect(generic).not.toContainText('is no longer available');
  });

  test('core error states render the right page and recovery action', async ({ page, context }) => {
    // Signed out: the operator panel asks for sign-in instead of leaking the route shape.
    await page.goto('/admin');
    const signedOut = page.getByTestId('curio-error-page');
    await expect(signedOut).toHaveAttribute('data-error-status', '401');
    await expect(signedOut.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/auth/signin');

    // A non-operator gets a 403 about the operator role, without the artifact hint.
    await signIn(context, 'error-layout-member@example.com');
    await page.goto('/admin');
    const operator = page.getByTestId('curio-error-page');
    await expect(operator).toHaveAttribute('data-error-status', '403');
    await expect(operator).toContainText('OPERATOR_EMAILS');
    await expect(operator.getByTestId('error-403-hint')).toHaveCount(0);

    // A rate-limited or failing artifact read offers "Try again".
    for (const [status, route, error, message] of [
      [429, '/api/v1/artifacts/error-429-browser-check/viewer-descriptor', 'rate_limited', 'Rate limit.'],
      [500, '/api/v1/artifacts/error-500-browser-check/viewer-descriptor', 'internal_error', 'Failure.'],
    ] as const) {
      const pageGlob = new RegExp(`${route}(?:\\?|$)`);
      await page.route(pageGlob, (intercepted) =>
        intercepted.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error, message }) }),
      );
      await page.goto(`/a/${status === 429 ? 'error-429-browser-check' : 'error-500-browser-check'}`);
      const stage = page.getByTestId('curio-error-page');
      await expect(stage).toHaveAttribute('data-error-status', String(status));
      await expect(stage.getByRole('button', { name: 'Try again' })).toBeVisible();
      await page.unroute(pageGlob);
    }
  });
});

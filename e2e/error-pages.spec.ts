import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { signIn } from './helpers';

/**
 * Layout regression tests for the full-width error pages: the React ErrorPage stage inside the
 * web shell and the standalone server-rendered error HTML. Every assertion reads real bounding
 * boxes, so a reintroduced max-width box, a broken flex chain, or a stretched illustration fails
 * even when the page still looks plausible in a screenshot.
 */

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 375, height: 812 },
} as const;

/** Locked illustration ratio (viewBox 0 0 280 150) shared by both error page templates. */
const ILLUSTRATION_RATIO = 280 / 150;
const RATIO_TOLERANCE = 0.05;
/** Sub-pixel rounding allowance for edge-to-edge comparisons. */
const EDGE_TOLERANCE_PX = 2;

const STAGE = '[data-testid="curio-error-page"]';
const WEB_SELECTORS = {
  stage: STAGE,
  main: 'main#main-canvas',
  illustration: `${STAGE} svg[viewBox="0 0 280 150"]`,
  copy: `${STAGE} div:has(> h1)`,
} as const;
const SERVER_SELECTORS = {
  main: 'main',
  illustration: '.art svg',
} as const;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

interface ViewportMetrics {
  viewportWidth: number;
  viewportHeight: number;
  scrollWidth: number;
  clientWidth: number;
}

/** Bounding boxes for each selector plus the document-level overflow metrics. */
async function measureRects<T extends Record<string, string>>(
  page: Page,
  selectors: T,
): Promise<ViewportMetrics & { [K in keyof T]: Rect }> {
  const raw = await page.evaluate((sel: Record<string, string>) => {
    const rect = (element: Element | null, selector: string): Rect => {
      if (!element) throw new Error(`Expected element not found: ${selector}`);
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
    };
    const result: Record<string, Rect | number> = {
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    };
    for (const [name, selector] of Object.entries(sel)) {
      result[name] = rect(document.querySelector(selector), selector);
    }
    return result;
  }, selectors);
  // Every selector key was populated above, so the record is exactly one Rect per selector.
  return raw as ViewportMetrics & { [K in keyof T]: Rect };
}

type WebGeometry = ViewportMetrics & { [K in keyof typeof WEB_SELECTORS]: Rect };

function expectStageFillsMain({ stage, main }: WebGeometry): void {
  for (const edge of ['x', 'right', 'y', 'bottom'] as const) {
    expect(
      Math.abs(stage[edge] - main[edge]),
      `stage ${edge} edge (${stage[edge].toFixed(2)}) should match <main> ${edge} edge (${main[edge].toFixed(2)})`,
    ).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  }
}

function expectIllustrationUndistorted(illustration: Rect): void {
  const ratio = illustration.width / illustration.height;
  expect(
    Math.abs(ratio - ILLUSTRATION_RATIO),
    `illustration ratio ${ratio.toFixed(4)} should be within ${RATIO_TOLERANCE} of ${ILLUSTRATION_RATIO.toFixed(4)}`,
  ).toBeLessThanOrEqual(RATIO_TOLERANCE);
}

function expectNoHorizontalOverflow({ scrollWidth, clientWidth }: ViewportMetrics): void {
  expect(scrollWidth, 'documentElement.scrollWidth should not exceed clientWidth').toBeLessThanOrEqual(
    clientWidth,
  );
}

interface WebScenario {
  label: string;
  /** Value expected in the stage's `data-error-status` attribute. */
  status: '404' | '401' | '403' | '429' | '500';
  open: (page: Page, context: BrowserContext) => Promise<void>;
  /** Status-specific checks that run after the geometry assertions. */
  alsoExpect?: ((page: Page) => Promise<void>) | undefined;
}

const WEB_SCENARIOS: readonly WebScenario[] = [
  {
    label: 'shell 404 for an unknown route',
    status: '404',
    open: async (page) => {
      await page.goto('/no-such-page-layout-check');
    },
  },
  {
    // SEC-1 / AC-8: a missing artifact is denied exactly like a forbidden one, so the shell
    // renders the 403 page instead of a 404 that would confirm the slug does not exist.
    label: 'full-bleed artifact 403 for a missing or forbidden artifact',
    status: '403',
    open: async (page) => {
      await page.goto('/a/nonexistent-artifact-layout-check');
    },
    alsoExpect: async (page) => {
      // The copy explains the uniform answer without revealing which case applies.
      await expect(page.getByTestId('error-403-hint')).toContainText(
        'The link may be wrong, or the artifact may have been removed or not shared with you.',
      );
    },
  },
  {
    label: '401 on the operator panel when signed out',
    status: '401',
    open: async (page) => {
      await page.goto('/admin');
    },
  },
  {
    label: '403 on the operator panel as a non-operator',
    status: '403',
    open: async (page, context) => {
      await signIn(context, 'error-layout-member@example.com');
      await page.goto('/admin');
    },
    alsoExpect: async (page) => {
      // This 403 is about the operator role, not a missing artifact (AC-8): the artifact hint
      // must stay off the page, and the copy names the fix instead of implying a bad link.
      await expect(page.getByTestId('error-403-hint')).toHaveCount(0);
      await expect(page.getByTestId('curio-error-page')).toContainText('OPERATOR_EMAILS');
    },
  },
  {
    label: '429 when the artifact fetch is rate limited',
    status: '429',
    open: async (page) => {
      await page.route(/\/api\/v1\/artifacts\/error-429-layout-check\/viewer-descriptor(?:\?|$)/, (route) =>
        route.fulfill({
          status: 429,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'rate_limited', message: 'Layout check rate limit.' }),
        }),
      );
      await page.goto('/a/error-429-layout-check');
    },
    alsoExpect: async (page) => {
      await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    },
  },
  {
    label: '500 when the artifact fetch fails',
    status: '500',
    open: async (page) => {
      // The artifact page paints from its viewer descriptor, so fail that exact-version read.
      await page.route(/\/api\/v1\/artifacts\/error-500-layout-check\/viewer-descriptor(?:\?|$)/, (route) =>
        route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'internal_error', message: 'Layout check failure.' }),
        }),
      );
      await page.goto('/a/error-500-layout-check');
    },
    alsoExpect: async (page) => {
      await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    },
  },
];

test.describe('full-width error pages', () => {
  for (const [viewport, size] of Object.entries(VIEWPORTS)) {
    for (const scenario of WEB_SCENARIOS) {
      test(`${scenario.label}: stage fills <main> at ${viewport} ${size.width}x${size.height}`, async ({
        page,
        context,
      }) => {
        await page.setViewportSize(size);
        await scenario.open(page, context);
        await expect(page.getByTestId('curio-error-page')).toHaveAttribute('data-error-status', scenario.status);

        const geometry = await measureRects(page, WEB_SELECTORS);
        expectStageFillsMain(geometry);
        expectIllustrationUndistorted(geometry.illustration);
        expectNoHorizontalOverflow(geometry);
        await scenario.alsoExpect?.(page);
      });
    }

    test(`standalone server error page fills the viewport at ${viewport} ${size.width}x${size.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      const response = await page.goto('/auth/verify?token=invalid-layout-check');
      expect(response?.status()).toBe(400);
      expect(response?.headers()['content-type']).toContain('text/html');
      await expect(page.locator('main')).toBeVisible();

      const geometry = await measureRects(page, SERVER_SELECTORS);
      const { main, illustration, viewportWidth, viewportHeight } = geometry;
      expect(Math.abs(main.x), `main left edge (${main.x}) should sit on the viewport edge`).toBeLessThanOrEqual(
        EDGE_TOLERANCE_PX,
      );
      expect(Math.abs(main.y), `main top edge (${main.y}) should sit on the viewport edge`).toBeLessThanOrEqual(
        EDGE_TOLERANCE_PX,
      );
      expect(
        Math.abs(main.width - viewportWidth),
        `main width (${main.width}) should match the viewport`,
      ).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
      expect(
        Math.abs(main.height - viewportHeight),
        `main height (${main.height}) should match the viewport`,
      ).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
      expectIllustrationUndistorted(illustration);
      expectNoHorizontalOverflow(geometry);
    });
  }

  test('shell 404 illustration scales with the viewport while the copy keeps a readable measure', async ({
    page,
  }) => {
    await page.setViewportSize(VIEWPORTS.desktop);
    await page.goto('/no-such-page-layout-check');
    await expect(page.getByTestId('curio-error-page')).toBeVisible();
    const desktop = await measureRects(page, WEB_SELECTORS);

    await page.setViewportSize(VIEWPORTS.mobile);
    const mobile = await measureRects(page, WEB_SELECTORS);

    expect(desktop.illustration.width, 'desktop illustration should be wider than mobile').toBeGreaterThan(
      mobile.illustration.width,
    );
    expect(desktop.copy.width, 'copy should stay narrower than the desktop stage').toBeLessThan(
      desktop.stage.width,
    );
    const center = (rect: Rect): number => rect.x + rect.width / 2;
    expect(
      Math.abs(center(desktop.copy) - center(desktop.stage)),
      'copy should be centred in the stage rather than stretched edge to edge',
    ).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  });

  test('every illustration label stays inside its box regardless of monospace fallback font', async ({
    browser,
  }) => {
    // Error illustrations rotate through variants (index kept in localStorage); check them all.
    const matrix: Array<[status: string, path: string, variants: number]> = [
      ['404', '/no-such-route-label-check', 5],
      ['403', '/a/missing-forbidden-label-check', 4],
      ['429', '/a/error-429-label-check', 2],
      ['500', '/a/error-500-layout-check', 3],
    ];
    const context = await browser.newContext();
    await signIn(context, 'label-check@example.com');
    const page = await context.newPage();
    // The 429 and 500 scenarios are mocked artifact fetches (same as the scenario table above).
    const serviceError = (status: number, error: string, message: string) => async (route: Route) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify({ error, message }),
      });
    await page.route(
      /\/api\/v1\/artifacts\/error-500-layout-check\/viewer-descriptor(?:\?|$)/,
      serviceError(500, 'internal_error', 'Layout check failure.'),
    );
    await page.route(
      /\/api\/v1\/artifacts\/error-429-label-check\/viewer-descriptor(?:\?|$)/,
      serviceError(429, 'rate_limited', 'Layout check rate limit.'),
    );
    for (const [status, path, variants] of matrix) {
      for (let index = 0; index < variants; index += 1) {
        await page.addInitScript(([key, value]) => localStorage.setItem(key, String(value)), [`curio:error-variant:${status}`, index]);
        for (const width of [320, 375, 1440]) {
          await page.setViewportSize({ width, height: 800 });
          await page.goto(path);
          const stage = page.getByTestId('curio-error-page');
          await expect(stage).toHaveAttribute('data-error-status', status, { timeout: 8000 });
          const { spills, labels } = await page.evaluate(() => {
            const svg = document.querySelector('[data-testid="curio-error-page"] svg[viewBox="0 0 280 150"]');
            const box = svg?.parentElement?.getBoundingClientRect();
            const spills: string[] = [];
            const labels: string[] = [];
            svg?.querySelectorAll('text').forEach((label) => {
              labels.push(label.textContent ?? '');
              const rect = label.getBoundingClientRect();
              if (box && (rect.right > box.right + 1 || rect.left < box.left - 1)) {
                spills.push(`${label.textContent} [${Math.round(rect.left)},${Math.round(rect.right)}] vs box ${Math.round(box.left)},${Math.round(box.right)}`);
              }
            });
            return { spills, labels };
          });
          const at = `${status} variant ${index} @ ${width}px`;
          expect(spills, at).toEqual([]);
          // The rate-limit caption is the label most at risk of running past the right edge on a
          // 320px viewport; make sure it was actually among the labels that were measured.
          if (status === '429' && index === 0) expect(labels, at).toContain('429 · WAIT');
          expectNoHorizontalOverflow(await measureRects(page, WEB_SELECTORS));
        }
      }
    }
    await context.close();
  });
});

import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Refined library browser checks: the shell rail (navigation + folders), the 3/2/1
 * grid, the table's folder hierarchy, and responsive reachability at 390/1024/1440.
 *
 * The suite seeds artifacts through the API and then asserts on the *live* summaries
 * the gallery already fetched — never on simulated data or per-card content requests.
 */

const SEED = [
  { title: 'Release brief', type: 'text/markdown', content: '# Release brief\n' },
  { title: 'Metrics export', type: 'text/csv', content: 'name,value\nrow,1\n' },
  { title: 'Launch page', type: 'text/html', content: '<h1>Launch</h1>' },
  { title: 'Reaction map', type: 'application/vnd.curio.react', content: 'export default () => null;' },
] as const;

async function seedLibrary(context: BrowserContext, email: string): Promise<{ folderId: string }> {
  await signIn(context, email);
  for (const artifact of SEED) {
    await createArtifact(context.request, { ...artifact });
  }
  const folder = await context.request.post('/api/v1/folders', {
    data: { name: 'Release notes' },
    headers: { origin: APP_ORIGIN },
  });
  expect(folder.status(), await folder.text()).toBe(201);
  const folderId = ((await folder.json()) as { folder: { id: string } }).folder.id;
  return { folderId };
}

/** Fail loudly on any horizontal overflow (390 includes the mobile folders control). */
async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

async function cardBoxes(page: Page) {
  return Promise.all(
    SEED.map(async (artifact) => {
      const card = page.getByTestId(`artifact-card-${(await artifactCardSlug(page, artifact.title)) ?? ''}`);
      return card.boundingBox();
    }),
  );
}

/** Resolve a seeded artifact's slug from its rendered link (summary data only). */
async function artifactCardSlug(page: Page, title: string): Promise<string | null> {
  const link = page.getByRole('link', { name: title, exact: true });
  if ((await link.count()) === 0) return null;
  const href = await link.first().getAttribute('href');
  return href?.split('/').pop() ?? null;
}

test.describe('Refined library at 390, 1024 and 1440', () => {
  for (const width of [390, 1024, 1440] as const) {
    test(`${width}px: search finds the first result and the page never overflows`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      await seedLibrary(context, `refined-search-${width}@example.com`);
      await page.goto('/');

      // Search and Create lead the page, above setup/filters/counts.
      const search = page.getByLabel('Search artifacts');
      await expect(search).toBeVisible();
      await expect(page.getByTestId('library-create')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Artifacts' })).toBeVisible();

      await search.fill('Release brief');
      await expect(page.getByRole('link', { name: 'Release brief', exact: true })).toBeVisible();
      await expect(page.getByTestId('library-count')).toHaveText('1 shown');
      await expectNoHorizontalOverflow(page);

      // Folders are reachable: in the rail on desktop, behind a control on small screens.
      if (width >= 1024) {
        await expect(page.getByTestId('folder-tree')).toBeVisible();
        await expect(page.getByTestId('library-folders-toggle')).toBeHidden();
      } else {
        await expect(page.getByTestId('library-folders-toggle')).toBeVisible();
        await page.getByTestId('library-folders-toggle').click();
        const drawer = page.getByRole('dialog', { name: 'Folders' });
        await expect(drawer).toBeVisible();
        await expect(drawer.getByTestId('folder-tree')).toBeVisible();
        await drawer.getByPlaceholder('New folder name').fill('Small screens');
        await drawer.getByRole('button', { name: 'Create folder' }).click();
        await expect(page).toHaveURL(/\?folder=/);
        await expect(page.getByTestId('library-breadcrumb')).toContainText('Small screens');
        await expectNoHorizontalOverflow(page);
      }

      await context.close();
    });
  }

  test('1440px renders three columns, 1024px two, and 390px one', async ({ browser }) => {
    for (const [width, columns] of [
      [1440, 3],
      [1024, 2],
      [390, 1],
    ] as const) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      await seedLibrary(context, `refined-grid-${width}@example.com`);
      await page.goto('/');
      await expect(page.getByTestId('library-grid')).toBeVisible();
      await expect(page.getByTestId(/^artifact-card-/)).toHaveCount(SEED.length);

      const slugs = await Promise.all(SEED.map((artifact) => artifactCardSlug(page, artifact.title)));
      const boxes = await Promise.all(
        slugs.map(async (slug) => page.getByTestId(`artifact-card-${slug}`).boundingBox()),
      );
      const firstRowY = boxes[0]?.y ?? 0;
      const firstRow = boxes.filter((box) => Math.abs((box?.y ?? 0) - firstRowY) <= 2).length;
      expect(firstRow, `${width}px first row`).toBe(columns);

      // Decorative artwork is type-specific and painted from summary data.
      const artwork = page.getByTestId('artifact-artwork');
      await expect(artwork).toHaveCount(SEED.length);
      const variants = await artwork.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute('data-artwork-variant')),
      );
      expect(variants).toEqual(expect.arrayContaining(['markdown', 'csv', 'html', 'react']));
      await expectNoHorizontalOverflow(page);
      await context.close();
    }
  });

  test('the rail collapses to ~66px, persists, keeps F6 regions and hides page overflow', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1024, height: 900 } });
    const page = await context.newPage();
    await seedLibrary(context, 'refined-rail@example.com');
    await page.goto('/');

    const nav = page.getByRole('navigation', { name: 'Primary' });
    const toggle = nav.getByTestId('nav-collapse-toggle');
    const railWidth = async (): Promise<number> => (await nav.boundingBox())?.width ?? 0;
    await expect.poll(railWidth).toBeGreaterThanOrEqual(180);
    await expect.poll(railWidth).toBeLessThanOrEqual(210);

    await toggle.click();
    await expect(nav).toHaveAttribute('data-collapsed', 'true');
    await expect.poll(railWidth).toBeLessThanOrEqual(70);
    await expect.poll(railWidth).toBeGreaterThanOrEqual(60);
    await expectNoHorizontalOverflow(page);

    // F6 still cycles the shell regions after collapsing (folders and content stay reachable).
    await page.keyboard.press('F6');
    const region = await page.evaluate(
      () => document.activeElement?.closest('[data-region]')?.getAttribute('data-region') ?? null,
    );
    expect(['header', 'main', 'rail']).toContain(region);
    await page.keyboard.press('Shift+F6');

    await page.reload();
    await expect(nav).toHaveAttribute('data-collapsed', 'true');
    await expect.poll(railWidth).toBeLessThanOrEqual(70);
    await nav.getByRole('button', { name: 'Expand navigation' }).click();
    await expect.poll(railWidth).toBeGreaterThanOrEqual(180);
    await expectNoHorizontalOverflow(page);
    await context.close();
  });

  test('table view carries folder hierarchy, preserves DnD data, and the view/scope survive reload', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const { folderId } = await seedLibrary(context, 'refined-table@example.com');
    await page.goto('/');
    const slug = await artifactCardSlug(page, SEED[0].title);
    expect(slug).toBeTruthy();
    const moved = await context.request.patch(`/api/v1/artifacts/${slug}/folder`, {
      data: { folder_id: folderId },
      headers: { origin: APP_ORIGIN },
    });
    expect(moved.ok(), await moved.text()).toBeTruthy();

    await page.goto('/');
    await page.getByRole('button', { name: '☰ Table view' }).click();
    await expect(page.getByTestId('gallery-table')).toBeVisible();
    const row = page.getByTestId(`artifact-row-${slug}`);
    await expect(row).toBeVisible();
    await expect(row.getByTestId('artifact-folder-badge')).toHaveText('Release notes');
    await expect(row).toHaveAttribute('draggable', 'true');

    // The view and scope are URL/localStorage-backed, not layout state.
    await page.reload();
    await expect(page.getByTestId('gallery-table')).toBeVisible();
    await expect(page.getByRole('button', { name: '☰ Table view' })).toHaveAttribute('aria-pressed', 'true');

    await page.goto('/?scope=shared');
    await page.reload();
    await expect(page.getByRole('tab', { name: 'Shared with me' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('library-breadcrumb')).toContainText('Library');
    await context.close();
  });

  test('drawing summaries never fetches artifact content per card', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await seedLibrary(context, 'refined-requests@example.com');

    const contentRequests: string[] = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET') return;
      const { pathname } = new URL(request.url());
      if (/^\/api\/v1\/artifacts\/[^/]+$/.test(pathname)) contentRequests.push(pathname);
    });

    await page.goto('/');
    await expect(page.getByTestId(/^artifact-card-/)).toHaveCount(SEED.length);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(page.getByTestId('library-count')).toHaveText('4 shown');
    expect(contentRequests).toEqual([]);
    await context.close();
  });

  test('anonymous visitors get no navigation; artifact header and rail portals stay intact', async ({ browser }) => {
    const anonymous = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const anonPage = await anonymous.newPage();
    await anonPage.goto('/');
    await expect(anonPage.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
    await expect(anonPage.getByTestId('primary-nav-rail')).toHaveCount(0);
    await expect(anonPage.getByRole('button', { name: 'Open navigation menu' })).toHaveCount(0);
    await anonymous.close();

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await seedLibrary(context, 'refined-shell@example.com');
    await page.goto('/');
    const slug = await artifactCardSlug(page, SEED[0].title);
    expect(slug).toBeTruthy();
    await page.goto(`/a/${slug}`);
    await expect(page.getByRole('heading', { name: SEED[0].title })).toBeVisible();
    await expect(page.getByTestId('artifact-top-bar')).toBeVisible();
    await expect(page.locator('header[data-app-header]')).toHaveAttribute('data-artifact-full-header', 'true');
    await expect(page.getByTestId('primary-nav-rail')).toHaveCount(0);

    // The comment rail still portals into the same inline/drawer targets.
    await page.getByRole('button', { name: /Comments/ }).click();
    await expect(page.getByRole('region', { name: 'Comments' })).toBeVisible();
    await expect(page.locator('[data-rail-portal-target="inline"]')).toHaveCount(1);
    await context.close();
  });
});

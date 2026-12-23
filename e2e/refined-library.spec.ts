import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Refined library browser checks: the shell rail (navigation + folders), the 3/2/1
 * grid with its design cards, the list view's thumbnail rows, the animated results
 * region and responsive reachability at 390/1024/1440.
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

async function seedLibrary(
  context: BrowserContext,
  email: string,
): Promise<{ folderId: string; slugs: string[] }> {
  await signIn(context, email);
  const slugs: string[] = [];
  for (const artifact of SEED) {
    const created = await createArtifact(context.request, { ...artifact });
    slugs.push(created.slug);
  }
  const folder = await context.request.post('/api/v1/folders', {
    data: { name: 'Release notes' },
    headers: { origin: APP_ORIGIN },
  });
  expect(folder.status(), await folder.text()).toBe(201);
  const folderId = ((await folder.json()) as { folder: { id: string } }).folder.id;
  return { folderId, slugs };
}

/** Fail loudly on any horizontal overflow (390 includes the mobile chip row). */
async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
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
      await expect(search).toHaveAttribute('placeholder', 'Find an artifact…');
      await expect(page.getByTestId('library-create')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Artifacts' })).toBeVisible();
      await expect(page.getByTestId('library-breadcrumb')).toContainText('Library');

      await search.fill('Release brief');
      await expect(page.getByRole('link', { name: 'Release brief', exact: true })).toBeVisible();
      await expect(page.getByTestId('library-count')).toContainText(/1 artifacts?/);
      await expect(page.getByTestId('library-count')).toContainText('1 shown');
      await expectNoHorizontalOverflow(page);

      // Folders are reachable: in the rail on desktop, behind a control on small screens.
      if (width >= 1024) {
        await expect(page.getByTestId('folder-tree')).toBeVisible();
        await expect(page.getByTestId('library-folders-toggle')).toHaveCount(0);
      } else {
        await expect(page.getByTestId('library-filters')).toBeVisible();
        await expect(page.getByTestId('library-folders-toggle')).toBeVisible();
        await page.getByTestId('library-folders-toggle').click();
        const drawer = page.getByRole('dialog', { name: 'Folders' });
        await expect(drawer).toBeVisible();
        await expect(drawer.getByTestId('folder-tree')).toBeVisible();
        await drawer.getByPlaceholder('New folder name').fill('Small screens');
        await drawer.getByRole('button', { name: 'Create folder' }).click();
        await expect(page).toHaveURL(/\?folder=/);
        await expect(page.getByRole('heading', { name: 'Small screens' })).toBeVisible();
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
      const grid = page.getByTestId('library-grid');
      await expect(grid).toBeVisible();
      const cards = grid.locator(':scope > li');
      await expect(cards).toHaveCount(SEED.length);

      // Measure direct grid items in DOM order; never race card lookups through links.
      const boxes = await cards.evaluateAll((nodes) =>
        nodes.map((node) => {
          const rect = node.getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width };
        }),
      );
      expect(boxes).toHaveLength(SEED.length);
      const firstRowY = boxes[0]?.y ?? 0;
      const firstRow = boxes.filter((box) => Math.abs(box.y - firstRowY) <= 1).length;
      expect(firstRow, `${width}px first row`).toBe(columns);
      // Every cell in the first row has the same width and a distinct x position.
      expect(new Set(boxes.slice(0, columns).map((box) => Math.round(box.width))).size).toBe(1);
      if (columns > 1) expect(boxes[0]!.x).toBeLessThan(boxes[1]!.x);

      // The cards carry the Tactile Precision geometry: 7px corners and a proportional 1.85:1 / 2.1:1 artwork band.
      const design = await cards.first().evaluate((node) => ({
        radius: getComputedStyle(node).borderRadius,
        artwork: getComputedStyle(node.querySelector('.library-artwork')!).aspectRatio,
      }));
      expect(design.radius).toBe('7px');
      expect(design.artwork).toBe(columns === 1 ? '2.1 / 1' : '1.85 / 1');

      // Decorative artwork is type-specific and painted from summary data.
      const artwork = page.getByTestId('artifact-artwork');
      await expect(artwork).toHaveCount(SEED.length);
      const variants = await artwork.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute('data-artwork-variant')),
      );
      expect(variants).toEqual(expect.arrayContaining(['markdown', 'csv', 'html', 'react']));

      // Card hover applies the shared lift (shadow + 2px translate) outside reduced motion.
      const card = cards.first();
      await card.hover();
      await expect
        .poll(() => card.evaluate((node) => getComputedStyle(node).transform))
        .not.toBe('none');
      await expectNoHorizontalOverflow(page);
      await context.close();
    }
  });

  test('list view shows thumbnail rows with folder badges and draggable rows', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const { folderId, slugs } = await seedLibrary(context, 'refined-list@example.com');
    const slug = slugs[0]!;
    const moved = await context.request.patch(`/api/v1/artifacts/${slug}/folder`, {
      data: { folder_id: folderId },
      headers: { origin: APP_ORIGIN },
    });
    expect(moved.ok(), await moved.text()).toBeTruthy();

    await page.goto('/');
    await page.getByRole('button', { name: 'List view' }).click();
    await expect(page.getByTestId('gallery-table')).toBeVisible();
    const row = page.getByTestId(`artifact-row-${slug}`);
    await expect(row).toBeVisible();
    await expect(row.locator('.fileRow-thumb .library-artwork')).toBeVisible();
    await expect(row.getByTestId('artifact-folder-badge')).toHaveText('Release notes');
    await expect(row).toHaveAttribute('draggable', 'true');
    await context.close();
  });

  test('the first results appear at once, view changes animate, and reduced motion stops that', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await seedLibrary(context, 'refined-motion@example.com');
    await page.goto('/');

    const region = page.locator('.curio-screen.library-results');
    await expect(region).toBeVisible();
    const animation = (): Promise<string> => region.evaluate((node) => getComputedStyle(node).animationName);
    expect(await animation()).toBe('none');
    expect(await region.locator('.filecard').first().evaluate((node) => getComputedStyle(node).animationName)).toBe('none');

    // A view change re-keys the region, so the animation plays again on a fresh node.
    await region.evaluate((node) => {
      (node as HTMLElement).dataset.probe = '1';
    });
    await page.getByRole('button', { name: 'List view' }).click();
    await expect(page.locator('.curio-screen.library-results[data-probe="1"]')).toHaveCount(0);
    await expect(page.locator('.curio-screen.library-results')).toBeVisible();
    expect(await animation()).not.toBe('none');

    // The reduced-motion kill-switch disables the screen-enter animation outright.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: 'Grid view' }).click();
    await expect
      .poll(() => page.locator('.curio-screen.library-results').evaluate((node) => getComputedStyle(node).animationName))
      .toBe('none');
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
    await expect(page.getByTestId('library-count')).toContainText('4 shown');
    expect(contentRequests).toEqual([]);
    await context.close();
  });

  test('small screens get a scrolling chip row instead of the rail', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await seedLibrary(context, 'refined-chips@example.com');
    await page.goto('/');

    await expect(page.getByTestId('primary-nav-rail')).toBeHidden();
    const chips = page.getByTestId('library-filters');
    await expect(chips).toBeVisible();
    for (const name of ['All', 'Starred', 'Shared', 'In review', 'Release notes']) {
      await expect(chips.getByRole('link', { name, exact: true })).toBeVisible();
    }
    // The chip row scrolls horizontally instead of forcing page-level overflow.
    expect(await chips.evaluate((node) => getComputedStyle(node).overflowX)).toBe('auto');
    await chips.getByRole('link', { name: 'Starred', exact: true }).click();
    await expect(page).toHaveURL(/\?starred=1$/);
    await expect(page.getByRole('heading', { name: 'Starred' })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await context.close();
  });

  test('artifact header and rail portals stay intact on a full-bleed viewer', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const { slugs } = await seedLibrary(context, 'refined-shell@example.com');
    await page.goto(`/a/${slugs[0]}`);
    await expect(
      page.getByTestId('artifact-top-bar').getByRole('heading', { name: SEED[0].title }),
    ).toBeVisible();
    await expect(page.getByTestId('artifact-top-bar')).toBeVisible();
    await expect(page.locator('header[data-app-header]')).toHaveAttribute('data-artifact-full-header', 'true');
    await expect(page.getByTestId('primary-nav-rail')).toHaveCount(0);

    // The comment rail still portals into the same inline/drawer targets.
    await page.getByRole('button', { name: /Comments/ }).click();
    await expect(page.getByRole('region', { name: 'Comments' })).toBeVisible();
    await expect(page.locator('[data-rail-portal-target="inline"]')).toHaveCount(1);
    await context.close();
  });

  test('rail resizes by dragging within limits, hides eyebrows when collapsed, keeps folder names readable, and aligns cards', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const { folderId, slugs } = await seedLibrary(context, 'refined-rail-resize@example.com');
    expect(
      (
        await context.request.patch(`/api/v1/artifacts/${slugs[0]}/folder`, {
          data: { folder_id: folderId },
          headers: { origin: APP_ORIGIN },
        })
      ).ok(),
    ).toBeTruthy();

    await page.goto('/');
    const nav = page.getByRole('navigation', { name: 'Primary' });
    const handle = nav.getByTestId('nav-resize-handle');
    await expect(handle).toBeVisible();

    // Hover-only folder actions stay out of layout flow at rest so folder names get the full rail width.
    const folderLabel = nav.locator(`[data-folder-id="${folderId}"] span.truncate`).first();
    await expect(folderLabel).toHaveText('Release notes');
    const restActionsWidth = await nav
      .locator(`[data-folder-id="${folderId}"] .folder-row-actions`)
      .evaluate((el) => el.getBoundingClientRect().width);
    expect(restActionsWidth).toBe(0);

    // Drag the resize handle forward, verify clamping at 360px, full folder name visibility, persistence across reload, and reset on dblclick.
    const box = await handle.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + 120);
    await page.mouse.down();
    await page.mouse.move(box!.x + 110, box!.y + 120);
    await page.mouse.up();
    const widened = (await nav.boundingBox())?.width ?? 0;
    expect(widened).toBeGreaterThanOrEqual(280);
    expect(widened).toBeLessThanOrEqual(360);
    const widenedClip = await folderLabel.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(widenedClip).toBeLessThanOrEqual(1);

    await page.reload();
    await expect.poll(async () => (await nav.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(280);

    // Double-click resets to the default 195px width.
    await handle.dblclick();
    await expect.poll(async () => (await nav.boundingBox())?.width ?? 0).toBeLessThanOrEqual(205);

    // Collapsing hides the Workspace/Folders eyebrows completely while keeping the Curio logo visible.
    await nav.getByTestId('nav-collapse-toggle').click();
    const visibleEyebrows = await nav
      .locator('.eyebrow')
      .evaluateAll((nodes) => nodes.filter((node) => getComputedStyle(node).display !== 'none').length);
    expect(visibleEyebrows).toBe(0);
    await expect(nav.getByTestId('nav-brand-logo')).toBeVisible();
    await nav.getByTestId('nav-collapse-toggle').click();

    // Templates sits right after Starred in the rail, and secondary scopes live inside Filters.
    const railLabels = await nav
      .locator('#primary-nav-list a')
      .evaluateAll((links) => links.map((link) => link.textContent?.replace(/\d+$/, '').trim()));
    expect(railLabels.slice(0, 4)).toEqual(['All artifacts', 'Starred', 'Templates', 'Shared']);
    await expect(page.locator('#gallery-scope')).toHaveCount(0);
    await page.getByTestId('gallery-filters-toggle').click();
    await expect(page.getByRole('group', { name: 'Filter by scope' })).toBeVisible();
    await page.keyboard.press('Escape');

    // Card title and type pill align on the same 12px left edge, folder & star sit on the
    // bottom-right meta row keeping the card compact, and type filter chips filter the grid.
    const typeChips = page.getByTestId('library-type-chips');
    await expect(typeChips).toBeVisible();
    await expect(typeChips.getByRole('button', { name: 'All types' })).toHaveAttribute('aria-pressed', 'true');
    await expect(typeChips.getByRole('button', { name: 'Markdown' })).toBeVisible();
    await expect(typeChips.getByRole('button', { name: 'CSV' })).toBeVisible();

    const card = page.getByTestId(`artifact-card-${slugs[0]}`);
    await expect(card.getByTestId('artifact-artwork')).toContainText('Release brief');
    const csvCard = page.getByTestId(`artifact-card-${slugs[1]}`);
    await expect(csvCard.getByTestId('artifact-artwork')).toContainText('name');
    await expect(csvCard.getByTestId('artifact-artwork')).toContainText('row');
    const alignment = await card.evaluate((node) => {
      const cardRect = node.getBoundingClientRect();
      const nameRect = node.querySelector('.filecard-name')!.getBoundingClientRect();
      const typeRect = node.querySelector('.filecard-type-pill')!.getBoundingClientRect();
      const ownerEl = node.querySelector('[data-testid="artifact-owner-badge"]')!;
      const ownerRect = ownerEl.getBoundingClientRect();
      const folderRect = node.querySelector('[data-testid="artifact-folder-badge"]')!.getBoundingClientRect();
      const starRect = node.querySelector('.filecard-star')!.getBoundingClientRect();
      return {
        cardHeight: Math.round(cardRect.height),
        nameLeft: Math.round(nameRect.left - cardRect.left),
        typeLeft: Math.round(typeRect.left - cardRect.left),
        ownerBeforeFolder: ownerRect.right <= folderRect.left + 1,
        ownerOnBottomRow: Math.abs(ownerRect.top + ownerRect.height / 2 - (folderRect.top + folderRect.height / 2)) <= 6,
        ownerTitle: ownerEl.getAttribute('title') ?? '',
        folderOnRight: folderRect.left > typeRect.right,
        starOnBottomRow: Math.abs(starRect.top + starRect.height / 2 - (typeRect.top + typeRect.height / 2)) <= 6,
      };
    });
    expect(alignment.cardHeight).toBeLessThanOrEqual(310);
    expect(alignment.nameLeft).toBeGreaterThanOrEqual(13);
    expect(Math.abs(alignment.nameLeft - alignment.typeLeft)).toBeLessThanOrEqual(1);
    expect(alignment.ownerBeforeFolder).toBe(true);
    expect(alignment.ownerOnBottomRow).toBe(true);
    expect(alignment.ownerTitle).toContain('Owner: You');
    expect(alignment.folderOnRight).toBe(true);
    expect(alignment.starOnBottomRow).toBe(true);
    // Unfiled cards still show the owner avatar right before the star button.
    await expect(csvCard.getByTestId('artifact-owner-badge')).toBeVisible();

    // Clicking a type chip filters the grid while keeping the other workspace type chips visible.
    await typeChips.getByRole('button', { name: 'CSV' }).click();
    await expect(page.getByTestId(`artifact-card-${slugs[1]}`)).toBeVisible();
    await expect(page.getByTestId(`artifact-card-${slugs[0]}`)).toHaveCount(0);
    await expect(typeChips.getByRole('button', { name: 'Markdown' })).toBeVisible();
    await typeChips.getByRole('button', { name: 'All types' }).click();
    await expect(page.getByTestId(`artifact-card-${slugs[0]}`)).toBeVisible();
    await context.close();
  });

  test('paginates at 10 per page with Previous/Next while search indexes all pages', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await signIn(context, 'refined-pagination@example.com');

    // Seed 12 artifacts so page 1 has 10 and page 2 has 2 (oldest two live on page 2).
    const oldest = await createArtifact(context.request, {
      title: 'Zebra archive needle',
      type: 'text/markdown',
      content: '# Zebra archive\n\nDeep index searchable body.\n',
    });
    for (let i = 1; i <= 11; i += 1) {
      await createArtifact(context.request, {
        title: `Paged artifact ${String(i).padStart(2, '0')}`,
        type: 'text/plain',
        content: `Item ${i}`,
      });
    }

    await page.goto('/');
    await expect(page.getByTestId('library-count')).toContainText('12 artifacts');
    await expect(page.getByTestId(/^artifact-card-/)).toHaveCount(10);
    await expect(page.getByTestId('gallery-range')).toHaveText('Showing 1–10 of 12');
    await expect(page.getByTestId('gallery-page-indicator')).toHaveText('Page 1 of 2');
    await expect(page.getByTestId('gallery-prev-page')).toBeDisabled();
    await expect(page.getByTestId('gallery-next-page')).toBeEnabled();
    await expect(page.getByTestId(`artifact-card-${oldest.slug}`)).toHaveCount(0);

    // Next page advances to ?page=2 and displays the remaining 2 items including the oldest.
    await page.getByTestId('gallery-next-page').click();
    await expect(page).toHaveURL(/\?page=2$/);
    await expect(page.getByTestId(/^artifact-card-/)).toHaveCount(2);
    await expect(page.getByTestId('gallery-range')).toHaveText('Showing 11–12 of 12');
    await expect(page.getByTestId('gallery-page-indicator')).toHaveText('Page 2 of 2');
    await expect(page.getByTestId('gallery-next-page')).toBeDisabled();
    await expect(page.getByTestId(`artifact-card-${oldest.slug}`)).toBeVisible();

    // Previous returns to page 1.
    await page.getByTestId('gallery-prev-page').click();
    await expect(page).not.toHaveURL(/page=2/);
    await expect(page.getByTestId(/^artifact-card-/)).toHaveCount(10);

    // Search from page 1 finds the artifact that sits on page 2 (full-index search).
    await page.getByLabel('Search artifacts').fill('Zebra archive');
    await expect(page.getByTestId(`artifact-card-${oldest.slug}`)).toBeVisible();
    await expect(page.getByTestId(/^artifact-card-/)).toHaveCount(1);
    await expect(page.getByTestId('gallery-pagination')).toHaveCount(0);

    // Clear search and verify the toolbar Sort button sits right after Filters, sorts across
    // all pages in grid view, updates ?sort=..., persists across reload, and resets to page 1.
    await page.getByLabel('Search artifacts').fill('');
    await expect(page.getByTestId(/^artifact-card-/)).toHaveCount(10);
    const filtersBox = await page.getByTestId('gallery-filters-toggle').boundingBox();
    const sortToggle = page.getByTestId('gallery-sort-toggle');
    const sortBox = await sortToggle.boundingBox();
    expect(filtersBox).toBeTruthy();
    expect(sortBox).toBeTruthy();
    expect(sortBox!.x).toBeGreaterThanOrEqual(filtersBox!.x + filtersBox!.width);

    await page.getByTestId('gallery-next-page').click();
    await expect(page).toHaveURL(/\?page=2$/);
    await sortToggle.click();
    await page.getByRole('menuitem', { name: 'Title Z–A' }).click();
    await expect(page).toHaveURL(/\?sort=title(%3A|:)desc$/);
    await expect(page.getByTestId('gallery-page-indicator')).toHaveText('Page 1 of 2');
    await expect(page.getByTestId('library-count')).toContainText('Title Z–A');
    // The oldest item ("Zebra archive needle") is now the very first card on page 1!
    await expect(page.getByTestId(/^artifact-card-/).first()).toHaveAttribute(
      'data-testid',
      `artifact-card-${oldest.slug}`,
    );

    // Reloading keeps the URL sort order.
    await page.reload();
    await expect(page.getByTestId('gallery-sort-toggle')).toHaveAttribute('data-sort', 'title:desc');
    await expect(page.getByTestId(/^artifact-card-/).first()).toHaveAttribute(
      'data-testid',
      `artifact-card-${oldest.slug}`,
    );

    // List view uses the same toolbar Sort button with no duplicate dropdown in the list bar.
    await page.getByRole('button', { name: 'List view' }).click();
    await expect(page.getByTestId('gallery-table').getByLabel('Sort artifacts')).toHaveCount(0);
    await expect(page.getByTestId(/^artifact-row-/).first()).toContainText('Zebra archive needle');
    await context.close();
  });
});

import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Refined artifact workspace (viewer task).
 *
 * The header is content first: a Library return, a truncating monospace title with its version
 * marker and star, then Focus, Review change, Share and one More menu. The reader adds a caption
 * above the canvas and a review callout below it, while the right context pane switches between
 * Comments and History. These specs pin the two things a chrome rewrite can silently break — a
 * long title never pushes an action out of the row (at any width, for signed-in, historical and
 * public views), and every grouped control stays reachable exactly once — plus the in-page
 * Review/Share views that replace the canvas without ever unmounting it.
 */

const DESKTOP = { width: 1440, height: 900 } as const;
const PHONE = { width: 390, height: 844 } as const;

const LONG_TITLE =
  'Quarterly platform review — reliability, retention, and the long-tail migration plan for every regional workspace';

/** Assertions shared by every viewport/route the workspace supports. */
async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth, `${label} must not overflow horizontally`).toBeLessThanOrEqual(
    overflow.clientWidth + 1,
  );
}

/** The title lives in a truncating box: its content is wider than what it can paint. */
async function expectTitleTruncated(page: Page, title: string): Promise<void> {
  const heading = page.getByRole('heading', { name: title });
  await expect(heading).toBeVisible();
  await expect(heading).toContainText(title);
  const truncated = await page
    .locator('.workspace-toolbar__title-text')
    .evaluate((element) => element.scrollWidth > element.clientWidth);
  expect(truncated, 'a long title must truncate inside the toolbar cluster').toBe(true);
}

/** Open the single More menu and pick one grouped control by test id. */
async function clickMoreItem(page: Page, testId: string): Promise<void> {
  await page.getByTestId('artifact-more-menu').click();
  await page.getByTestId(testId).click();
}

test('Refined workspace: a long title truncates while every desktop action stays reachable', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  await signIn(context, 'refined-desktop@example.com');
  const artifact = await createArtifact(context.request, {
    title: LONG_TITLE,
    type: 'text/markdown',
    content: '# Refined workspace\n\nBody copy.\n',
  });

  await page.goto(`/a/${artifact.slug}`);
  await expectTitleTruncated(page, LONG_TITLE);
  await expectNoHorizontalOverflow(page, 'artifact workspace');

  // fileTop: Library, title menu, version marker, star, Focus, Review, Comments, Share, More.
  await expect(page.getByTestId('workspace-library-link')).toContainText('Library');
  await expect(page.getByTestId('artifact-actions-menu')).toBeVisible();
  await expect(page.getByTestId('version-select-trigger')).toContainText('v1');
  await expect(page.getByTestId('toolbar-star')).toBeVisible();
  await expect(page.getByTestId('toolbar-focus')).toBeVisible();
  await expect(page.getByTestId('proposals-button')).toBeVisible();
  await expect(page.getByTestId('toolbar-comments-button')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toBeVisible();
  await expect(page.getByTestId('artifact-more-menu')).toBeVisible();

  // Comments button sits between Review and Share in the action bar.
  const actionOrder = await page
    .locator('.workspace-toolbar__actions > button')
    .evaluateAll((buttons) => buttons.map((b) => b.getAttribute('data-testid')));
  expect(actionOrder.indexOf('toolbar-comments-button')).toBeGreaterThan(actionOrder.indexOf('proposals-button'));
  expect(actionOrder.indexOf('toolbar-comments-button')).toBeLessThan(actionOrder.indexOf('share-button'));

  // The star is an inline toggle, independent of every menu.
  const star = page.getByTestId('toolbar-star');
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  await star.click();
  await expect(star).toHaveAttribute('aria-pressed', 'true');

  // Caption above the canvas; the comments/history context pane starts hidden by default.
  await expect(page.locator('.workspace-reader__caption .eyebrow')).toContainText('/ Markdown');
  await expect(page.getByTestId('workspace-next-file')).toHaveCount(0);
  await expect(page.getByTestId('workspace-pane')).toHaveCount(0);

  // Clicking the toolbar Comments button opens the context pane.
  await page.getByTestId('toolbar-comments-button').click();
  await expect(page.getByTestId('workspace-pane')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Comments' })).toBeVisible();

  // History shares that pane and keeps its selection across a Focus round trip.
  await page.getByRole('group', { name: 'Artifact context' }).getByRole('button', { name: 'History' }).click();
  await expect(page.getByTestId('history-pane')).toBeVisible();
  await expect(page.getByTestId('history-row-1')).toContainText('v1');
  await expect(page.getByRole('region', { name: 'Comments' })).toHaveCount(0);
  await page.getByTestId('toolbar-focus').click();
  await expect(page.getByTestId('exit-focus')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('exit-focus')).toHaveCount(0);
  await expect(page.getByTestId('history-pane')).toBeVisible();

  // Version marker opens the picker for every snapshot.
  await page.getByTestId('version-select-trigger').click();
  await expect(page.getByTestId('version-option-1')).toBeVisible();
  await page.keyboard.press('Escape');

  // Every secondary control lives in the one More menu, exactly once when it is open.
  await expect(page.getByTestId('activity-button')).toHaveCount(0);
  await page.getByTestId('artifact-more-menu').click();
  await expect(page.getByTestId('activity-button')).toHaveCount(1);
  await expect(page.getByTestId('checks-button')).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Inspect artifact' }).click();
  await expect(page.getByTestId('inspect-drawer')).toBeVisible();
  await page.keyboard.press('Escape');
  await clickMoreItem(page, 'activity-button');
  await expect(page.getByTestId('activity-drawer')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('activity-drawer')).toHaveCount(0);

  // Review becomes a full-width in-page view over the (still mounted) canvas.
  await page.getByTestId('proposals-button').click();
  await expect(page.getByTestId('proposals-drawer')).toBeVisible();
  await expect(page.locator('[data-workspace-view="review"]')).toBeVisible();
  await expect(page.locator('[data-artifact-canvas]')).toBeHidden();
  await expect(page.getByTestId('view-artifact-button')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('proposals-drawer')).toHaveCount(0);
  await expect(page.locator('[data-workspace-view="review"]')).toHaveCount(0);
  await expect(page.locator('[data-artifact-canvas]')).toBeVisible();

  // Share uses the same frame, and View returns to the artifact.
  await page.getByTestId('share-button').click();
  await expect(page.getByTestId('share-dialog')).toBeVisible();
  await expect(page.locator('[data-workspace-view="share"]')).toBeVisible();
  await expect(page.getByTestId('view-artifact-button')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('share-dialog')).toHaveCount(0);
  await expect(page.locator('[data-workspace-view="share"]')).toHaveCount(0);
  await expect(page.locator('[data-artifact-canvas]')).toBeVisible();

  await expectNoHorizontalOverflow(page, 'artifact workspace after views');
  await context.close();
});

test('Refined workspace at phone width: long titles keep review, focus and Share reachable', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  await signIn(context, 'refined-phone@example.com');
  const artifact = await createArtifact(context.request, {
    title: LONG_TITLE,
    type: 'text/markdown',
    content: '# Refined workspace\n\nBody copy.\n',
  });

  await page.goto(`/a/${artifact.slug}`);
  await expectTitleTruncated(page, LONG_TITLE);
  await expectNoHorizontalOverflow(page, 'phone workspace');

  // The priority controls keep their place in the wrapped action row.
  for (const testId of [
    'workspace-library-link',
    'toolbar-focus',
    'proposals-button',
    'share-button',
    'artifact-more-menu',
  ]) {
    await expect(page.getByTestId(testId)).toBeVisible();
  }
  const share = page.getByRole('button', { name: 'Share', exact: true });
  const shareBox = await share.boundingBox();
  expect(shareBox?.width ?? 0).toBeGreaterThanOrEqual(44);
  expect(shareBox?.height ?? 0).toBeGreaterThanOrEqual(44);

  // Focus is an inline icon control at every width.
  await page.getByTestId('toolbar-focus').click();
  await expect(page.getByTestId('exit-focus')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('exit-focus')).toHaveCount(0);
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const active = document.activeElement;
          return active instanceof HTMLElement && active.closest('[data-artifact-toolbar]') !== null;
        }),
      { message: 'exiting focus mode must return focus to the toolbar' },
    )
    .toBe(true);

  // Comments is grouped in More and opens the phone side-rail drawer.
  await clickMoreItem(page, 'comments-button');
  const rail = page.getByRole('dialog', { name: 'Comments' });
  await expect(rail).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(rail).toHaveCount(0);
  await expect(page.getByTestId('artifact-more-menu')).toBeVisible();

  // Editing (a required workflow) is grouped, not removed: Edit → Done both live in the menu.
  await clickMoreItem(page, 'enter-edit-mode');
  await expect(page.getByTestId('save-named-version')).toBeVisible();
  await clickMoreItem(page, 'exit-edit-mode');
  await expect(page.getByTestId('save-named-version')).toHaveCount(0);

  // Review replaces the canvas in place; View brings the artifact back.
  await page.getByTestId('proposals-button').click();
  await expect(page.locator('[data-workspace-view="review"]')).toBeVisible();
  await expect(page.locator('[data-artifact-canvas]')).toBeHidden();
  await expect(page.getByTestId('view-artifact-button')).toBeVisible();
  await page.getByTestId('view-artifact-button').click();
  await expect(page.locator('[data-workspace-view="review"]')).toHaveCount(0);
  await expect(page.locator('[data-artifact-canvas]')).toBeVisible();

  await expectNoHorizontalOverflow(page, 'phone workspace after views');
  await context.close();
});

test('Refined workspace: the review callout opens Review and hides under focus mode', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  await signIn(context, 'refined-callout@example.com');
  const artifact = await createArtifact(context.request, {
    title: LONG_TITLE,
    type: 'text/markdown',
    content: '# Refined workspace\n\nBody copy.\n',
  });
  const staged = await context.request.post(`/api/v1/artifacts/${artifact.slug}/proposals`, {
    data: { title: 'Sharper opening', content: '# Refined workspace\n\nSharper copy.\n' },
    headers: { origin: APP_ORIGIN },
  });
  expect(staged.ok(), await staged.text()).toBeTruthy();

  await page.goto(`/a/${artifact.slug}`);
  const callout = page.getByTestId('workspace-review-callout');
  await expect(callout).toBeVisible();
  await expect(callout).toContainText('Sharper opening');
  await expect(callout).toContainText('Compare before publishing');
  // An open proposal makes Review the primary action.
  await expect(page.getByTestId('proposals-button')).toContainText('Review change');

  await callout.click();
  await expect(page.locator('[data-workspace-view="review"]')).toBeVisible();
  await expect(page.getByTestId('proposal-diff')).toContainText('Sharper copy');
  await page.keyboard.press('Escape');

  // Focus mode strips the reader chrome (caption and callout) but keeps the canvas.
  await page.getByTestId('toolbar-focus').click();
  await expect(page.getByTestId('exit-focus')).toBeVisible();
  await expect(callout).toBeHidden();
  await expect(page.locator('.workspace-reader__caption')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(callout).toBeVisible();

  await expectNoHorizontalOverflow(page, 'artifact workspace callout');
  await context.close();
});

test('Refined workspace: historical and public views keep the toolbar actions reachable', async ({
  browser,
}) => {
  const owner = await browser.newContext({ viewport: DESKTOP });
  const page = await owner.newPage();
  await signIn(owner, 'refined-views@example.com');
  const artifact = await createArtifact(owner.request, {
    title: LONG_TITLE,
    type: 'text/plain',
    content: 'First version.',
  });
  const endpoint = `/api/v1/artifacts/${artifact.slug}`;
  const headers = { origin: APP_ORIGIN };
  expect(
    (
      await owner.request.put(endpoint, {
        headers,
        data: { content: 'Second version.', parent_version: 1 },
      })
    ).ok(),
  ).toBe(true);

  // Historical snapshot: read-only banner, exact version in the picker, Share preserved.
  await page.goto(`/a/${artifact.slug}/v/1`);
  await expect(page.getByTestId('historical-version-banner')).toBeVisible();
  await expect(page.getByTestId('version-select-trigger')).toContainText('v1');
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toBeVisible();
  await expect(page.getByTestId('toolbar-star')).toBeVisible();
  await expect(page.getByTestId('toolbar-comments-button')).toBeVisible();
  await page.getByTestId('toolbar-comments-button').click();
  await expect(page.getByTestId('workspace-pane')).toBeVisible();
  await expectNoHorizontalOverflow(page, 'historical workspace');

  // Public view: the same chrome without the actions anonymous visitors may not use.
  expect((await owner.request.post(`${endpoint}/public`, { headers, data: { public: true } })).ok()).toBe(true);
  const visitor = await browser.newContext({ viewport: PHONE });
  try {
    const publicPage = await visitor.newPage();
    await publicPage.goto(`/a/${artifact.slug}`);
    await expectTitleTruncated(publicPage, LONG_TITLE);
    await expect(publicPage.getByTestId('workspace-library-link')).toBeVisible();
    await expect(publicPage.getByTestId('artifact-actions-menu')).toBeVisible();
    await expect(publicPage.getByTestId('artifact-more-menu')).toBeVisible();
    await expect(publicPage.getByTestId('proposals-button')).toHaveCount(0);
    await expect(publicPage.getByRole('button', { name: 'Share', exact: true })).toHaveCount(0);
    await expect(publicPage.getByTestId('workspace-pane')).toHaveCount(0);
    await expectNoHorizontalOverflow(publicPage, 'public workspace');
    // The grouped menu still reaches the artifact-level controls without the action row.
    await publicPage.getByTestId('artifact-more-menu').click();
    await expect(publicPage.getByRole('menuitem', { name: 'Inspect artifact' })).toBeVisible();
  } finally {
    await visitor.close();
    await owner.close();
  }
});

test('Refined workspace: Review and Share suspend the context pane, keep View leading, and surface inline discussion', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  await signIn(context, 'refined-polish@example.com');
  const artifact = await createArtifact(context.request, {
    title: 'Launch metrics',
    type: 'text/markdown',
    content: '# Launch metrics\n\nOverall 36%.\n',
  });
  const headers = { origin: APP_ORIGIN };
  expect(
    (
      await context.request.post(`/api/v1/artifacts/${artifact.slug}/comments`, {
        data: { body: 'Can we split activation by channel?' },
        headers,
      })
    ).ok(),
  ).toBe(true);
  expect(
    (
      await context.request.post(`/api/v1/artifacts/${artifact.slug}/proposals`, {
        data: {
          title: 'Split by channel',
          summary: 'Show organic and paid separately.',
          content: '# Launch metrics\n\nOrganic 44% · Paid 28% · Overall 36%.\n',
        },
        headers,
      })
    ).ok(),
  ).toBe(true);

  // Desktop rail shows workspace counts on library load.
  await page.goto('/');
  await expect(page.getByTestId('nav-count-1')).toHaveText('1');

  await page.goto(`/a/${artifact.slug}`);
  const pane = page.locator('aside[data-context-pane]');
  // Context pane starts hidden by default; the toolbar Comments button shows the count (1) and opens it.
  await expect(pane).toHaveCount(0);
  await expect(page.getByTestId('toolbar-comments-button')).toContainText('(1)');
  await page.getByTestId('toolbar-comments-button').click();
  await expect(pane).toBeVisible();
  await expect(page.locator('.comment-pane-title')).toBeVisible();
  // Context pane keeps single 18px outer padding (no triple nested horizontal inset).
  const commentLeftInset = await page.evaluate(() => {
    const aside = document.querySelector('aside[data-context-pane]');
    const title = document.querySelector('.comment-pane-title');
    if (!aside || !title) return -1;
    return Math.round(title.getBoundingClientRect().left - aside.getBoundingClientRect().left);
  });
  expect(commentLeftInset).toBeGreaterThanOrEqual(16);
  expect(commentLeftInset).toBeLessThanOrEqual(24);

  // Opening Review hides the context pane and Focus, places View first, and renders live Discussion (1).
  await page.getByTestId('proposals-button').click();
  await expect(page.locator('[data-workspace-view="review"]')).toBeVisible();
  await expect(pane).toHaveCount(0);
  await expect(page.getByTestId('toolbar-focus')).toHaveCount(0);
  const firstReviewAction = await page
    .locator('.workspace-toolbar__actions > button')
    .first()
    .getAttribute('data-testid');
  expect(firstReviewAction).toBe('view-artifact-button');

  const discussion = page.getByTestId('proposal-discussion');
  await expect(discussion.locator('summary')).toHaveText('Discussion (1)');
  await discussion.locator('summary').click();
  await expect(discussion).toContainText('Can we split activation by channel?');

  // Merging shows Share v2 in the decision bar and transitions cleanly to Share (still without context pane).
  await page.getByTestId('proposal-accept').click();
  const shareAfterMerge = page.getByTestId('proposal-share-version');
  await expect(shareAfterMerge).toContainText('Share v2');
  await shareAfterMerge.click();

  await expect(page.locator('[data-workspace-view="share"]')).toBeVisible();
  await expect(pane).toHaveCount(0);
  await expect(page.getByTestId('toolbar-focus')).toHaveCount(0);
  const firstShareAction = await page
    .locator('.workspace-toolbar__actions > button')
    .first()
    .getAttribute('data-testid');
  expect(firstShareAction).toBe('view-artifact-button');
  await expect(page.getByTestId('share-back-to-gallery')).toContainText('Back to gallery');

  // Returning to View restores the previously open context pane automatically.
  await page.getByTestId('view-artifact-button').click();
  await expect(pane).toBeVisible();
  await expect(page.getByTestId('toolbar-focus')).toBeVisible();

  // Direct close button on the pane closes it, and the toolbar Comments button toggles it back open.
  await page.getByTestId('pane-hide-button').click();
  await expect(pane).toHaveCount(0);
  await page.getByTestId('toolbar-comments-button').click();
  await expect(pane).toBeVisible();

  // A teammate mention lights up the blue notification dot until the user replies.
  const teammate = await browser.newContext({ viewport: DESKTOP });
  await signIn(teammate, 'mina-mention@example.com');
  expect(
    (
      await context.request.post(`/api/v1/artifacts/${artifact.slug}/share`, {
        data: { emails: ['mina-mention@example.com'], role: 'contributor' },
        headers,
      })
    ).ok(),
  ).toBe(true);
  expect(
    (
      await teammate.request.post(`/api/v1/artifacts/${artifact.slug}/comments`, {
        data: { body: 'Hey @refined-polish can you double check this?' },
        headers,
      })
    ).ok(),
  ).toBe(true);
  await teammate.close();

  await page.reload();
  await expect(page.getByTestId('toolbar-comments-button')).toContainText('(2)');
  await expect(page.getByTestId('comments-attention-dot')).toBeVisible();

  // The More menu keeps comfortable clearance from the right edge of the browser viewport.
  await page.getByTestId('artifact-more-menu').click();
  const menuBox = await page.getByRole('menu').boundingBox();
  expect(menuBox).not.toBeNull();
  expect(DESKTOP.width - (menuBox!.x + menuBox!.width)).toBeGreaterThanOrEqual(12);
  await page.keyboard.press('Escape');
  await context.close();
});

test('Refined media viewers: dotted Mermaid/Excalidraw/SVG canvases and Excel-style CSV with plain/native exports', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  await signIn(context, 'refined-media@example.com');
  const headers = { origin: APP_ORIGIN };

  const mermaidArt = await createArtifact(context.request, {
    title: 'Pipeline flow',
    type: 'application/vnd.curio.mermaid',
    content: 'flowchart LR\n  A[Start] --> B[Finish]\n',
  });
  const svgArt = await createArtifact(context.request, {
    title: 'Vector badge',
    type: 'image/svg+xml',
    content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><circle cx="40" cy="40" r="30" fill="#2358c9"/></svg>',
  });
  const excalidrawArt = await createArtifact(context.request, {
    title: 'System sketch',
    type: 'application/vnd.excalidraw+json',
    content: JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [
        { id: 'r1', type: 'rectangle', x: 40, y: 40, width: 120, height: 60, strokeColor: '#1e3a8a', backgroundColor: '#dbeafe', isDeleted: false },
      ],
    }),
  });
  const csvContent = 'Name,Channel,Minutes\nAda,Organic,4\nGrace,Paid,12\n';
  const csvArt = await createArtifact(context.request, {
    title: 'Signup cohort',
    type: 'text/csv',
    content: csvContent,
  });

  // 1. Mermaid: dotted canvas adapts to dark/light mode, and raw export stays plain.
  await page.goto(`/a/${mermaidArt.slug}`);
  const mermaidEl = page.getByTestId('mermaid-figure');
  await expect(mermaidEl.locator('svg')).toBeVisible({ timeout: 10_000 });
  const mermaidBg = await mermaidEl.evaluate((el) => getComputedStyle(el).backgroundImage);
  expect(mermaidBg).toContain('radial-gradient');
  const mermaidRaw = await context.request.post(`/api/v1/artifacts/${mermaidArt.slug}/export`, {
    data: { format: 'raw' },
    headers,
  });
  expect(mermaidRaw.ok()).toBe(true);
  expect(await mermaidRaw.text()).toContain('flowchart LR');

  // 2. SVG: warm dotted artboard canvas, and raw export stays plain SVG without dots.
  await page.goto(`/a/${svgArt.slug}`);
  const svgEl = page.getByTestId('svg-viewer');
  await expect(svgEl.locator('img')).toBeVisible();
  const svgBg = await svgEl.evaluate((el) => getComputedStyle(el).backgroundImage);
  expect(svgBg).toContain('radial-gradient');
  const svgRaw = await context.request.post(`/api/v1/artifacts/${svgArt.slug}/export`, {
    data: { format: 'raw' },
    headers,
  });
  expect(svgRaw.ok()).toBe(true);
  const svgText = await svgRaw.text();
  expect(svgText).toContain('<circle');
  expect(svgText).not.toContain('radial-gradient');

  // 3. Excalidraw: dotted passive overlay, and raw export stays plain Excalidraw JSON.
  await page.goto(`/a/${excalidrawArt.slug}`);
  const excalEl = page.getByTestId('excalidraw-readonly-viewer');
  await expect(excalEl).toBeVisible({ timeout: 10_000 });
  await expect(excalEl.locator('.diagram-dots-overlay')).toBeVisible();
  const excalRaw = await context.request.post(`/api/v1/artifacts/${excalidrawArt.slug}/export`, {
    data: { format: 'raw' },
    headers,
  });
  expect(excalRaw.ok()).toBe(true);
  expect(await excalRaw.text()).toContain('"type":"excalidraw"');

  // 4. CSV: Excel-style grid (A/B/C headers, row numbers, interactive formula bar) + native CSV export default.
  await page.goto(`/a/${csvArt.slug}`);
  const sheet = page.getByTestId('csv-sheet-viewer');
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('.csv-sheet__letters')).toContainText('A');
  await expect(sheet.locator('.csv-sheet__letters')).toContainText('B');
  await expect(sheet.locator('.csv-sheet__letters')).toContainText('C');
  await sheet.locator('td[data-row="0"][data-col="1"]').click();
  await expect(sheet.getByTestId('csv-cell-ref')).toHaveText('B2');
  await expect(sheet.locator('.csv-sheet__formula-val')).toHaveText('Organic');

  // Export dropdown defaults to native CSV (`raw`), and exported CSV has zero viewer chrome.
  await page.getByTestId('artifact-more-menu').click();
  await expect(page.getByTestId('export-format')).toHaveAttribute('data-value', 'raw');
  await expect(page.getByTestId('export-format')).toContainText('CSV (native .csv)');
  await page.keyboard.press('Escape');

  const csvRaw = await context.request.post(`/api/v1/artifacts/${csvArt.slug}/export`, {
    data: { format: 'raw' },
    headers,
  });
  expect(csvRaw.ok()).toBe(true);
  expect(await csvRaw.text()).toBe(csvContent);
  await context.close();
});

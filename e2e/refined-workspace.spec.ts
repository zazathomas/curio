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

  // fileTop: Library, title menu, version marker, star, Focus, Review, Share, More.
  await expect(page.getByTestId('workspace-library-link')).toContainText('Library');
  await expect(page.getByTestId('artifact-actions-menu')).toBeVisible();
  await expect(page.getByTestId('version-select-trigger')).toContainText('v1');
  await expect(page.getByTestId('toolbar-star')).toBeVisible();
  await expect(page.getByTestId('toolbar-focus')).toBeVisible();
  await expect(page.getByTestId('proposals-button')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toBeVisible();
  await expect(page.getByTestId('artifact-more-menu')).toBeVisible();

  // The star is an inline toggle, independent of every menu.
  const star = page.getByTestId('toolbar-star');
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  await star.click();
  await expect(star).toHaveAttribute('aria-pressed', 'true');

  // Caption above the canvas, and the context pane open by default on a wide screen.
  await expect(page.locator('.workspace-reader__caption .eyebrow')).toContainText('/ Markdown');
  await expect(page.getByTestId('workspace-next-file')).toBeVisible();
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
  await page.getByTestId('view-artifact-button').click();
  await expect(page.getByTestId('share-dialog')).toHaveCount(0);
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
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const active = document.activeElement;
          return active instanceof HTMLElement && active.closest('[data-artifact-toolbar]') !== null;
        }),
      { message: 'closing the comments drawer must return focus to the toolbar' },
    )
    .toBe(true);

  // Editing (a required workflow) is grouped, not removed: Edit → Done both live in the menu.
  await clickMoreItem(page, 'enter-edit-mode');
  await expect(page.getByTestId('save-named-version')).toBeVisible();
  await clickMoreItem(page, 'exit-edit-mode');
  await expect(page.getByTestId('save-named-version')).toHaveCount(0);

  // Review replaces the canvas in place; View brings the artifact back.
  await page.getByTestId('proposals-button').click();
  await expect(page.locator('[data-workspace-view="review"]')).toBeVisible();
  await expect(page.locator('[data-artifact-canvas]')).toBeHidden();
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

import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Refined artifact workspace (viewer task).
 *
 * The workspace is content first: one compact hairline toolbar with a library return, a
 * truncating title/version cluster, review/history/focus controls and the primary Share
 * action. These specs pin the two things a chrome rewrite can silently break — a long
 * title never pushes an action out of the row (at any width, for signed-in, historical and
 * public views) and every grouped control stays reachable and restores focus on close.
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

  // The library return, title menu, version picker and full review row are all present.
  await expect(page.getByTestId('workspace-library-link')).toBeVisible();
  await expect(page.getByTestId('artifact-actions-menu')).toBeVisible();
  await expect(page.getByTestId('version-select-trigger')).toContainText('v1');
  await expect(page.getByTestId('activity-button')).toBeVisible();
  await expect(page.getByTestId('proposals-button')).toBeVisible();
  await expect(page.getByTestId('comments-button')).toBeVisible();
  await expect(page.getByTestId('toolbar-focus')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toBeVisible();

  // History opens alongside as the existing accessible drawer and closes with Escape.
  await page.getByTestId('activity-button').click();
  await expect(page.getByTestId('activity-drawer')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('activity-drawer')).toHaveCount(0);

  // Review (proposals) keeps its drawer and its count badge.
  await page.getByTestId('proposals-button').click();
  await expect(page.getByTestId('proposals-drawer')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('proposals-drawer')).toHaveCount(0);

  // Comments renders inline on wide screens and hands focus back to its toolbar control.
  await page.getByTestId('comments-button').click();
  await expect(page.getByRole('region', { name: 'Comments' })).toBeVisible();
  await page.getByTestId('comments-button').click();
  await expect(page.getByTestId('comments-button')).toBeFocused();

  // The grouped secondary actions (exports, details, inspect, source) stay in the title menu.
  await page.getByTestId('artifact-actions-menu').click();
  await expect(page.getByRole('menuitem', { name: 'Inspect artifact' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Inspect artifact' }).click();
  await expect(page.getByTestId('inspect-drawer')).toBeVisible();
  await page.keyboard.press('Escape');

  await expectNoHorizontalOverflow(page, 'artifact workspace after drawers');
  await context.close();
});

test('Refined workspace at phone width: long titles keep review, history and focus mode reachable', async ({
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

  // The priority controls never leave the row, and Share keeps its 44px target.
  for (const testId of ['workspace-library-link', 'activity-button', 'proposals-button', 'comments-button', 'artifact-more-menu']) {
    await expect(page.getByTestId(testId)).toBeVisible();
  }
  const share = page.getByRole('button', { name: 'Share', exact: true });
  await expect(share).toBeVisible();
  const shareBox = await share.boundingBox();
  expect(shareBox?.width ?? 0).toBeGreaterThanOrEqual(44);
  expect(shareBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  // Focus stays one tap away in the grouped menu rather than disappearing.
  await expect(page.getByTestId('toolbar-focus')).toHaveCount(0);

  // Focus mode opens from the menu and Escape restores focus to the toolbar.
  await page.getByTestId('artifact-more-menu').click();
  await page.getByRole('menuitem', { name: 'Focus mode' }).click();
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

  // Comments opens the phone side-rail drawer and restores focus on close.
  await page.getByTestId('comments-button').click();
  const rail = page.getByRole('dialog', { name: 'Comments' });
  await expect(rail).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('comments-button')).toBeFocused();

  // Editing (a required workflow) is grouped, not removed: Edit → Done both live in the menu.
  await page.getByTestId('artifact-more-menu').click();
  await page.getByRole('menuitem', { name: 'Edit artifact' }).click();
  await expect(page.getByTestId('save-named-version')).toBeVisible();
  await page.getByTestId('artifact-more-menu').click();
  await expect(page.getByTestId('exit-edit-mode')).toBeVisible();
  await page.getByTestId('exit-edit-mode').click();
  await expect(page.getByTestId('save-named-version')).toHaveCount(0);

  await expectNoHorizontalOverflow(page, 'phone workspace after drawers');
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
  await expect(page.getByTestId('comments-button')).toBeVisible();
  await expect(page.getByTestId('activity-button')).toBeVisible();
  await expectNoHorizontalOverflow(page, 'historical workspace');

  // Public view: the same content-first chrome, without owner-only actions.
  expect((await owner.request.post(`${endpoint}/public`, { headers, data: { public: true } })).ok()).toBe(true);
  const visitor = await browser.newContext({ viewport: PHONE });
  try {
    const publicPage = await visitor.newPage();
    await publicPage.goto(`/a/${artifact.slug}`);
    await expectTitleTruncated(publicPage, LONG_TITLE);
    await expect(publicPage.getByTestId('workspace-library-link')).toBeVisible();
    await expect(publicPage.getByTestId('artifact-actions-menu')).toBeVisible();
    await expect(publicPage.getByTestId('activity-button')).toBeVisible();
    await expect(publicPage.getByRole('button', { name: 'Share', exact: true })).toHaveCount(0);
    await expectNoHorizontalOverflow(publicPage, 'public workspace');
  } finally {
    await visitor.close();
    await owner.close();
  }
});

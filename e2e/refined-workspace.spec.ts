import { expect, test, type Locator, type Page } from '@playwright/test';
import { APP_ORIGIN, clickArtifactMenuItem, createArtifact, signIn } from './helpers';

/**
 * Refined artifact workspace (viewer task).
 *
 * The header is content first: a Library return, a truncating monospace title with its version
 * marker and star, then Focus, Review change, Share and one More menu. The reader drops the old
 * owner/type caption and goes straight to the canvas, with a review callout below it, while the
 * right context pane switches between Comments and History. These specs pin the two things a
 * chrome rewrite can silently break — a long title never pushes an action out of the row (at any
 * width, for signed-in, historical and public views), and every grouped control stays reachable
 * exactly once — plus the in-page Review/Share views that replace the canvas without ever
 * unmounting it.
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

/**
 * A viewport-filled canvas reaches the browser's bottom edge in normal mode: the shell is
 * `100dvh - chrome` tall, so only the reader's 20px bottom gutter separates the surface from
 * the viewport bottom. It must never grow the page or overflow sideways.
 */
async function expectViewportFilled(surface: Locator, label: string): Promise<void> {
  const bottomGap = (): Promise<number> =>
    surface.evaluate((element) => Math.round(window.innerHeight - element.getBoundingClientRect().bottom));
  const height = (): Promise<number> =>
    surface.evaluate((element) => Math.round(element.getBoundingClientRect().height));
  await expect.poll(height, { message: `${label} must fill the canvas height` }).toBeGreaterThan(600);
  await expect.poll(bottomGap, { message: `${label} must reach the viewport bottom` }).toBeLessThanOrEqual(24);

  const box = await surface.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      width: rect.width,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      scrollHeight: document.documentElement.scrollHeight,
      scrollWidth: document.documentElement.scrollWidth,
    };
  });
  expect(box.width, `${label} must keep the reader width`).toBeGreaterThan(0);
  expect(box.scrollHeight, `${label} must not scroll the page`).toBeLessThanOrEqual(box.viewportHeight + 1);
  expect(box.scrollWidth, `${label} must not overflow horizontally`).toBeLessThanOrEqual(box.viewportWidth + 1);
}

/** Focus mode: the filled surface is square and spans the whole browser viewport. */
async function expectEdgeToEdge(surface: Locator, label: string): Promise<void> {
  const box = await surface.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      left: Math.round(rect.left),
      right: Math.round(rect.right),
      top: Math.round(rect.top),
      bottom: Math.round(rect.bottom),
      borderTop: Number.parseFloat(style.borderTopWidth),
      borderLeft: Number.parseFloat(style.borderLeftWidth),
      radius: style.borderTopLeftRadius,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    };
  });
  expect(box.left, `${label} must sit at the left edge`).toBe(0);
  expect(box.right, `${label} must reach the right edge`).toBe(box.viewportWidth);
  expect(box.top, `${label} must sit at the top edge`).toBe(0);
  expect(box.bottom, `${label} must reach the bottom edge`).toBeGreaterThanOrEqual(box.viewportHeight - 1);
  expect(box.borderTop, `${label} must be borderless`).toBe(0);
  expect(box.borderLeft, `${label} must be borderless`).toBe(0);
  expect(box.radius, `${label} must be square`).toBe('0px');
}

/**
 * Assert Excalidraw's chrome regions render inside the dotted stage: the top toolbar, the left
 * menu and properties panel, the top-right actions and the bottom zoom/undo/help footer.
 * `.diagram-canvas` is `overflow: hidden`, so a region that overhangs an edge is sliced by the
 * viewer. Only regions are measured: Excalidraw's panels scroll their own content, so their
 * children may legitimately sit outside a scrolled panel's visible box.
 */
async function expectExcalidrawChromeContained(host: Locator, label: string): Promise<void> {
  const regions = await host.evaluate((canvas) => {
    const bounds = canvas.getBoundingClientRect();
    const selectors = [
      '.App-menu_top',
      '.App-toolbar-container',
      '.App-menu__left',
      '.layer-ui__wrapper__top-right',
      '.layer-ui__wrapper__footer',
      '.App-bottom-bar',
      '.App-bottom-bar .App-toolbar',
    ];
    return selectors.map((selector) => {
      const node = canvas.querySelector<HTMLElement>(selector);
      const rect = node?.getBoundingClientRect();
      if (!rect || rect.width === 0 || rect.height === 0) return { selector, rendered: false, overhang: null };
      return {
        selector,
        rendered: true,
        overhang: {
          top: Math.round(bounds.top - rect.top),
          left: Math.round(bounds.left - rect.left),
          right: Math.round(rect.right - bounds.right),
          bottom: Math.round(rect.bottom - bounds.bottom),
        },
      };
    });
  });

  // Excalidraw swaps to a mobile layout on narrow stages (bottom bar instead of the top menu),
  // so require a toolbar and a footer region rather than one fixed set of classes.
  const rendered = regions.filter((region) => region.rendered).map((region) => region.selector);
  expect(rendered.length, `${label}: Excalidraw must render its chrome regions`).toBeGreaterThanOrEqual(2);
  expect(
    rendered.some((selector) => ['.App-menu_top', '.App-toolbar-container', '.App-bottom-bar'].includes(selector)),
    `${label}: the Excalidraw toolbar must render`,
  ).toBe(true);
  expect(
    rendered.some((selector) =>
      ['.layer-ui__wrapper__footer', '.App-bottom-bar', '.App-bottom-bar .App-toolbar'].includes(selector),
    ),
    `${label}: the Excalidraw footer must render`,
  ).toBe(true);

  const clipped = regions
    .filter((region) => region.rendered)
    .filter((region) => Math.max(...Object.values(region.overhang!)) > 1)
    .map((region) => ({ selector: region.selector, overhang: region.overhang }));
  expect(clipped, `${label}: every Excalidraw chrome region must stay inside the dotted stage`).toEqual([]);
}

/**
 * The dotted overlay is passive decoration: at a footer control's centre the chrome has to
 * paint above it. `elementsFromPoint` is ordered topmost first and skips `pointer-events: none`
 * elements, so the overlay is made hit-testable for the duration of the probe.
 */
async function expectDotsBehindChrome(host: Locator, label: string): Promise<void> {
  const order = await host.evaluate((canvas) => {
    const overlay = canvas.querySelector<HTMLElement>('.diagram-dots-overlay');
    // Excalidraw renders its footer inside `.layer-ui__wrapper` on wide stages and as the
    // mobile bottom bar on narrow ones; probe whichever is on screen.
    const footer =
      ['.layer-ui__wrapper__footer', '.App-bottom-bar', '.App-toolbar-content']
        .map((selector) => canvas.querySelector<HTMLElement>(selector))
        .find((node) => node !== null && node.getBoundingClientRect().height > 0) ?? null;
    const control =
      [...(footer?.querySelectorAll<HTMLElement>('button, .ToolIcon, label') ?? [])].find((node) => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      }) ?? null;
    if (!overlay || !footer || !control) return null;
    const rect = control.getBoundingClientRect();
    overlay.style.setProperty('pointer-events', 'auto', 'important');
    const stack = document.elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    overlay.style.removeProperty('pointer-events');
    return {
      overlay: stack.indexOf(overlay),
      chrome: stack.findIndex((node) => footer.contains(node)),
    };
  });

  expect(order, `${label}: the dot overlay and the Excalidraw footer must both render`).not.toBeNull();
  expect(order!.chrome, `${label}: the footer control must be under the pointer`).toBeGreaterThanOrEqual(0);
  expect(order!.overlay, `${label}: the dot overlay must paint behind Excalidraw chrome`).toBeGreaterThan(order!.chrome);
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

  // The canvas has no owner/type caption above it; the comments/history pane starts hidden.
  await expect(page.locator('.workspace-reader__caption')).toHaveCount(0);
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

  // Focus mode strips the reader chrome (the callout) but keeps the canvas.
  await page.getByTestId('toolbar-focus').click();
  await expect(page.getByTestId('exit-focus')).toBeVisible();
  await expect(callout).toBeHidden();
  await expect(page.locator('.workspace-reader__caption')).toHaveCount(0);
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

test('Refined SVG and slide viewers fill the viewport, then go edge-to-edge in Focus mode', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  await signIn(context, 'refined-fill@example.com');

  const svgArt = await createArtifact(context.request, {
    title: 'Viewport vector',
    type: 'image/svg+xml',
    content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><circle cx="40" cy="40" r="30" fill="#2358c9"/></svg>',
  });
  const slidesArt = await createArtifact(context.request, {
    title: 'Viewport deck',
    type: 'application/vnd.curio.slides',
    content: '# Viewport cover\n\nOpening slide.\n\n---\n\n## Viewport second\n\nSecond slide.\n',
  });

  // SVG: the warm dotted artboard fills the canvas below the toolbar (no 22rem card).
  await page.goto(`/a/${svgArt.slug}`);
  await expect(page.locator('.workspace-reader')).toHaveAttribute('data-reader-fill', 'viewport');
  const svgEl = page.getByTestId('svg-viewer');
  await expect(svgEl.locator('img')).toBeVisible();
  await expectViewportFilled(svgEl, 'SVG artboard');

  await page.getByTestId('toolbar-focus').click();
  await expect(page.getByTestId('exit-focus')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains('curio-focus')))
    .toBe(true);
  await expectEdgeToEdge(svgEl, 'SVG artboard in Focus mode');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('exit-focus')).toHaveCount(0);

  // Slides: the deck gradient fills the canvas and the stage scales with `contain`, so the
  // controls and filmstrip stay whole inside the viewport instead of being clipped below it.
  await page.goto(`/a/${slidesArt.slug}`);
  await expect(page.locator('.workspace-reader')).toHaveAttribute('data-reader-fill', 'viewport');
  const deck = page.getByTestId('slides-readonly-viewer');
  await expect(deck.locator('.slides-deck__stage .curio-slide-sizer')).toBeVisible();
  await expectViewportFilled(deck, 'Slide deck');
  for (const part of ['.slides-deck__controls', '.curio-filmstrip']) {
    await expect(deck.locator(part), `${part} must render`).toBeVisible();
    const box = await deck.locator(part).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y + box!.height, `${part} must stay inside the viewport`).toBeLessThanOrEqual(DESKTOP.height + 1);
  }
  expect(
    await deck.locator('.curio-filmstrip__face').first().evaluate((face) => face.getBoundingClientRect().height),
  ).toBeGreaterThan(20);

  // Presenting keeps its own full-window overlay and is not clipped by the filled deck.
  await deck.getByRole('button', { name: 'Present' }).click();
  await expect(deck).toHaveClass(/is-presenting/);
  const presented = await deck.boundingBox();
  expect(presented).not.toBeNull();
  expect(Math.round(presented!.x)).toBe(0);
  expect(Math.round(presented!.y)).toBe(0);
  expect(Math.round(presented!.width)).toBe(DESKTOP.width);
  expect(Math.round(presented!.height)).toBe(DESKTOP.height);
  await deck.getByRole('button', { name: 'Exit present' }).click();
  await expect(deck).not.toHaveClass(/is-presenting/);

  await page.getByTestId('toolbar-focus').click();
  await expect(page.getByTestId('exit-focus')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains('curio-focus')))
    .toBe(true);
  await expectEdgeToEdge(deck, 'Slide deck in Focus mode');
  await expect(deck.locator('.slides-deck__controls')).toBeVisible();
  await expect(deck.locator('.curio-filmstrip')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('exit-focus')).toHaveCount(0);
  await context.close();
});

const TABLET = { width: 768, height: 1024 } as const;

test('Refined workspace: no artifact view renders an owner/type caption', async ({ browser }) => {
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  await signIn(context, 'refined-caption@example.com');
  const views = [
    { title: 'Caption free notes', type: 'text/markdown', content: '# Caption free\n\nBody copy.\n' },
    { title: 'Caption free sheet', type: 'text/csv', content: 'Name,Minutes\nAda,4\n' },
    {
      title: 'Caption free board',
      type: 'application/vnd.excalidraw+json',
      content: JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {} }),
    },
    { title: 'Caption free app', type: 'text/html', content: '<h1>Caption free app</h1>' },
  ];

  let firstSlug = '';
  for (const view of views) {
    const artifact = await createArtifact(context.request, view);
    if (!firstSlug) firstSlug = artifact.slug;
    await page.goto(`/a/${artifact.slug}`);
    // The canvas itself has to render, otherwise the count assertions below prove nothing.
    await expect(page.locator('[data-artifact-canvas]')).toBeVisible();
    await expect(page.locator('.workspace-reader__caption')).toHaveCount(0);
    await expect(page.locator('.workspace-reader .eyebrow')).toHaveCount(0);
    // The toolbar still names the artifact, so the reader loses only the duplicate line.
    await expect(page.getByRole('heading', { name: view.title })).toBeVisible();
  }

  // Focus mode keeps the canvas and still renders no caption strip.
  await page.goto(`/a/${firstSlug}`);
  await page.getByTestId('toolbar-focus').click();
  await expect(page.getByTestId('exit-focus')).toBeVisible();
  await expect(page.locator('[data-artifact-canvas]')).toBeVisible();
  await expect(page.locator('.workspace-reader__caption')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Public viewers get the same caption-free reader.
  expect(
    (
      await context.request.post(`/api/v1/artifacts/${firstSlug}/public`, {
        headers: { origin: APP_ORIGIN },
        data: { public: true },
      })
    ).ok(),
  ).toBe(true);
  const visitor = await browser.newContext({ viewport: PHONE });
  try {
    const publicPage = await visitor.newPage();
    await publicPage.goto(`/a/${firstSlug}`);
    await expect(publicPage.locator('[data-artifact-canvas]')).toBeVisible();
    await expect(publicPage.locator('.workspace-reader__caption')).toHaveCount(0);
    await expect(publicPage.locator('.workspace-reader .eyebrow')).toHaveCount(0);
  } finally {
    await visitor.close();
    await context.close();
  }
});

test('Refined Excalidraw: chrome stays inside the dotted stage in read-only and edit modes', async ({
  browser,
}) => {
  for (const viewport of [DESKTOP, TABLET]) {
    const label = `${viewport.width}x${viewport.height}`;
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    await signIn(context, `excalidraw-chrome-${viewport.width}@example.com`);
    const artifact = await createArtifact(context.request, {
      title: 'Control chrome',
      type: 'application/vnd.excalidraw+json',
      content: JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {} }),
    });
    await page.goto(`/a/${artifact.slug}`);

    // Read-only: the passive viewer's toolbar, top-right actions and zoom/undo/help footer.
    const readOnly = page.getByTestId('excalidraw-readonly-viewer');
    await expect(readOnly.locator('canvas').first()).toBeVisible({ timeout: 40_000 });
    // The fit transition must be over: chrome has to be measured once the stage is revealed.
    await expect(readOnly).not.toHaveAttribute('data-fitting', 'true', { timeout: 20_000 });
    await expectExcalidrawChromeContained(readOnly, `${label} read-only`);
    await expectDotsBehindChrome(readOnly, `${label} read-only`);

    if (viewport.width >= 1024) {
      // Stacking must not depend on the theme: repeat the probe on the light canvas.
      await page.evaluate(() => window.localStorage.setItem('curio:theme', 'light'));
      await page.reload();
      await expect(readOnly.locator('canvas').first()).toBeVisible({ timeout: 40_000 });
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
      await expectExcalidrawChromeContained(readOnly, `${label} read-only (light)`);
      await expectDotsBehindChrome(readOnly, `${label} read-only (light)`);
      await page.evaluate(() => window.localStorage.removeItem('curio:theme'));
      await page.reload();
      await expect(readOnly.locator('canvas').first()).toBeVisible({ timeout: 40_000 });
    }

    // Edit mode: the same chrome, plus the left properties panel once a shape is selected.
    await clickArtifactMenuItem(page, 'enter-edit-mode');
    const host = page.getByTestId('excalidraw-host');
    await expect(host.locator('canvas').first()).toBeVisible({ timeout: 40_000 });
    await expectExcalidrawChromeContained(host, `${label} edit`);

    const drawn = await (async (): Promise<boolean> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const rectangleTool = host.locator('label[title^="Rectangle"]');
        await rectangleTool.click();
        await expect(rectangleTool.locator('input')).toBeChecked();
        const box = await host.locator('canvas').last().boundingBox();
        if (!box) continue;
        const startX = box.x + box.width / 2 - 90;
        const startY = box.y + box.height / 2 - 60;
        await page.mouse.move(startX, startY);
        await page.mouse.down();
        await page.mouse.move(startX + 180, startY + 120, { steps: 10 });
        await page.mouse.up();
        try {
          await expect(page.getByTestId('excalidraw-count')).toContainText('1 element(s)', { timeout: 4000 });
          return true;
        } catch {
          /* retry with a fresh measurement */
        }
      }
      return false;
    })();
    expect(drawn, `${label}: the rectangle gesture must create an element`).toBe(true);

    // Selecting the new shape opens the left properties panel on the wide layout; its controls
    // must stay inside the stage too.
    if (viewport.width >= 1024) {
      await expect(host.locator('.App-menu__left')).toBeVisible({ timeout: 10_000 });
    }
    await expectExcalidrawChromeContained(host, `${label} edit with a shape selected`);
    await expectDotsBehindChrome(host, `${label} edit`);
    await context.close();
  }
});

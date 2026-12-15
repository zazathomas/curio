import { expect, test, type Locator, type Page } from '@playwright/test';
import { APP_ORIGIN, blockExternal, createArtifact, signIn } from './helpers';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 834, height: 1194 } });

async function touchSize(locator: Locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  // Device scaling can report the 44px floor a hair under; allow sub-pixel rounding.
  expect(box!.height, `${locator} height`).toBeGreaterThanOrEqual(43.5);
  expect(box!.width, `${locator} width`).toBeGreaterThanOrEqual(43.5);
}

async function center(locator: Locator) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  return { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
}

/** Deliver real browser touches so scrolling, hit testing and pointer cancellation participate. */
async function stroke(page: Page, from: { x: number; y: number }, dx: number, dy: number, hold = 0, cancel = false) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
    if (hold) await page.waitForTimeout(hold);
    if (dx || dy) {
      for (let i = 1; i <= 8; ++i) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove', touchPoints: [{ x: from.x + dx * i / 8, y: from.y + dy * i / 8 }],
        });
      }
      // Model a deliberate stroke, not a fling: keep the finger stationary at the
      // endpoint before lift-off. Linux Chromium otherwise consumes the next tap
      // to stop inertia instead of dispatching a click (even on a non-scrolling canvas).
      if (!cancel) await page.waitForTimeout(100);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
  } finally { await cdp.detach(); }
}

async function fits(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
}

/** Tap one grouped workspace control from the single More menu. */
async function moreItem(page: Page, testId: string) {
  await page.getByTestId('artifact-more-menu').tap();
  await page.getByTestId(testId).tap();
}

test('touch gallery: long press opens actions without navigating; tap to file or open', async ({ page, context }) => {
  await signIn(context, `tablet-library-${test.info().repeatEachIndex}@example.com`);
  const { slug } = await createArtifact(context.request, { title: 'Launch metrics', type: 'text/markdown', content: '# Test' });
  const result = await context.request.post('/api/v1/folders', { headers: { origin: APP_ORIGIN }, data: { name: 'Northstar' } });
  const folder = (await result.json()).folder;
  const parent = await context.request.post('/api/v1/folders', { headers: { origin: APP_ORIGIN }, data: { name: 'Launches' } });
  const parentId = (await parent.json()).folder.id;
  await page.goto('/');
  const card = page.getByTestId(`artifact-card-${slug}`);
  const cover = card.getByTestId('artifact-artwork');
  await touchSize(card.getByRole('button', { name: 'Star Launch metrics' }));
  await stroke(page, await center(cover), 0, 0, 700);
  await expect(page.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible();
  await expect(page).toHaveURL(`${APP_ORIGIN}/`);
  await page.getByTestId(`row-move-to-folder-trigger-${slug}`).tap();
  await page.getByTestId(`row-move-to-folder-option-${folder.id}`).tap();
  await expect(card.getByTestId('artifact-folder-badge')).toHaveText('Northstar');
  await cover.tap();
  await expect(page).toHaveURL(`${APP_ORIGIN}/a/${slug}`);
  await page.getByTestId('workspace-library-link').tap();
  // The toolbar moves when the Owned results and guide toggle replace the skeleton.
  await expect(card.getByTestId('artifact-folder-badge')).toHaveText('Northstar');
  await page.getByTestId('library-folders-toggle').tap();
  await expect(page.getByRole('dialog', { name: 'Folders' })).toBeVisible();
  await page.getByTestId(`folder-actions-${folder.id}`).tap();
  await page.getByRole('menuitem', { name: 'Move folder to…' }).tap();
  await page.getByRole('menuitem', { name: 'Launches', exact: true }).tap();
  const parentNode = page.getByTestId(`folder-node-${parentId}`);
  await expect(parentNode.getByRole('button', { name: 'Collapse Launches' })).toBeVisible();
  await page.getByRole('button', { name: 'Northstar', exact: true }).tap();
  await expect(page.locator('.library-title')).toHaveText('Northstar');
});

test('review, share and rotate while preserving the active proposal and draft invitation', async ({ page, context }) => {
  const external: string[] = [];
  await blockExternal(page, external);
  await signIn(context, 'tablet-review@example.com');
  const { slug } = await createArtifact(context.request, { title: 'Launch dashboard', type: 'text/html', content: '<h1>One</h1>' });
  const response = await context.request.post(`/api/v1/artifacts/${slug}/proposals`, {
    headers: { origin: APP_ORIGIN }, data: { title: 'New chart', content: '<h1>Two</h1>' },
  });
  expect(response.status()).toBe(201);
  await page.goto(`/a/${slug}`);
  for (const width of [640, 768, 834, 1024, 1194, 1280, 390, 834]) {
    await page.setViewportSize({ width, height: width > 900 ? 768 : 1024 });
    for (const name of [
      'workspace-library-link',
      'toolbar-focus',
      'proposals-button',
      'share-button',
      'artifact-more-menu',
    ]) {
      await touchSize(page.getByTestId(name));
    }
    if (width >= 600 && width < 1280) {
      // The header keeps its priority actions while every grouped control meets the touch floor
      // inside the one More menu.
      await page.getByTestId('artifact-more-menu').tap();
      await touchSize(page.getByTestId('activity-button'));
      await touchSize(page.getByTestId('comments-button'));
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu')).toBeHidden();
      await expect(page.getByTestId('toolbar-focus')).toBeVisible();
    }
    await fits(page);
  }
  await page.getByTestId('artifact-more-menu').tap();
  await page.getByTestId('comments-button').tap();
  const comment = page.getByPlaceholder(/Add a comment/);
  await comment.fill('Keep this draft on rotation');
  await page.setViewportSize({ width: 1194, height: 834 });
  await expect(comment).toHaveValue('Keep this draft on rotation');
  await page.setViewportSize({ width: 834, height: 1194 });
  await expect(comment).toHaveValue('Keep this draft on rotation');
  await page.getByRole('button', { name: 'Close Comments', exact: true }).tap();
  await page.getByTestId('proposals-button').tap();
  const modes = page.getByRole('group', { name: 'Comparison view' });
  const strip = page.getByTestId('comparison-swipe');
  await touchSize(modes.getByRole('button', { name: 'Current', exact: true }));
  // Both snapshots start stacked; a right swipe narrows to the current side, a left swipe to proposed.
  await expect(page.getByTestId('proposal-comparison-base')).toBeVisible();
  await expect(page.getByTestId('proposal-comparison-staged')).toBeVisible();
  await stroke(page, await center(strip), 120, 4);
  await expect(page.getByTestId('proposal-comparison-base')).toBeVisible();
  await expect(page.getByTestId('proposal-comparison-staged')).toBeHidden();
  await page.setViewportSize({ width: 1194, height: 834 });
  await expect(page.getByTestId('proposal-comparison-base')).toBeVisible();
  await stroke(page, await center(strip), -120, 4);
  await expect(page.getByTestId('proposal-comparison-staged')).toBeVisible();
  await expect(page.getByTestId('proposal-comparison-frame-staged')).toHaveAttribute('sandbox', 'allow-scripts');
  await touchSize(page.getByTestId('proposal-accept'));
  await page.getByTestId('proposal-accept').tap();
  await expect(page.getByTestId('proposal-decision-note')).toContainText('merged');
  // Review is an in-page view: "View artifact" returns to the reader without a dialog.
  await page.getByTestId('view-artifact-button').tap();
  await page.getByTestId('share-button').tap();
  const invite = page.getByLabel('Invite by email');
  await invite.tap();
  await invite.fill('tablet-friend@example.com');
  await page.setViewportSize({ width: 768, height: 600 });
  await expect(invite).toHaveValue('tablet-friend@example.com');
  await touchSize(page.getByTestId('share-duration'));
  await page.getByTestId('share-duration').tap();
  await touchSize(page.getByRole('menuitem', { name: '7 days' }));
  await page.getByRole('menuitem', { name: '7 days' }).tap();
  const send = page.getByRole('button', { name: 'Invite', exact: true });
  await touchSize(send);
  await send.tap();
  await expect(page.getByTestId('share-people')).toContainText('tablet-friend@example.com');
  await expect(page.getByTestId('share-dialog').getByRole('status')).toBeInViewport();
  expect(external).toEqual([]);
});

test('slide swipes respect cancellation, vertical scrolling, presentation and editor navigation', async ({ page, context }) => {
  await signIn(context, 'tablet-deck@example.com');
  const { slug } = await createArtifact(context.request, { title: 'Slides', type: 'application/vnd.curio.slides', content: '# First\n\n---\n\n# Second\n' });
  await page.goto(`/a/${slug}`);
  const surface = page.locator('.slides-reader-page');
  await stroke(page, await center(surface), -140, 0, 0, true);
  await stroke(page, await center(surface), -12, 100);
  await expect(surface).toContainText('First');
  await stroke(page, await center(surface), -140, 6);
  await expect(surface).toContainText('Second');
  await expect(page).toHaveURL(`${APP_ORIGIN}/a/${slug}#slide-2`);
  await expect(page.getByRole('link', { name: '#slide-2', exact: true })).toHaveAttribute('href', '#slide-2');
  await page.getByRole('button', { name: 'Present', exact: true }).tap();
  const exit = page.getByRole('button', { name: 'Exit present', exact: true });
  await expect(exit).toBeVisible();
  await stroke(page, await center(surface), 140, 6);
  await expect(surface).toContainText('First');
  await expect(page).toHaveURL(`${APP_ORIGIN}/a/${slug}#slide-1`);
  await exit.tap();
  await expect(exit).toBeHidden();
  await moreItem(page, 'enter-edit-mode');
  const preview = page.getByTestId('slide-preview');
  await expect(preview).toContainText('First');
  await stroke(page, await center(preview), -140, 0);
  await expect(preview).toContainText('Second');
  await expect(page.getByTestId('anchor-notice')).toHaveCount(0);
});

test('board grip moves a card, cancelling and panning outside the grip never commit', async ({ page, context }) => {
  await signIn(context, 'tablet-board@example.com');
  const { slug } = await createArtifact(context.request, { title: 'Plan', type: 'application/vnd.curio.board+json', content: JSON.stringify({
    version: 1, columns: ['todo', 'next', 'done', 'later'].map(id => ({ id, title: id })),
    cards: [{ id: 'move', title: 'Review data', column_id: 'todo' }],
  }) });
  await page.goto(`/a/${slug}`);
  const card = page.getByTestId('board-card-move');
  const grip = card.locator('.touch-drag-grip');
  await touchSize(grip);
  const track = page.getByTestId('board-kanban-view');
  await stroke(page, await center(card), -100, 0);
  await expect.poll(() => track.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await track.evaluate(el => { el.scrollLeft = 0; });
  const target = page.getByTestId('board-column-next');
  const delta = (await target.boundingBox())!.x + 90 - (await center(grip)).x;
  await stroke(page, await center(grip), delta, 0, 0, true);
  await expect(page.getByTestId('board-column-todo').getByTestId('board-card-move')).toBeVisible();
  await expect(page.getByTestId('board-card-drawer')).toHaveCount(0);
  await stroke(page, await center(grip), delta, 0);
  await expect(target.getByTestId('board-card-move')).toBeVisible();
  await expect(page.getByTestId('board-card-drawer')).toHaveCount(0);
  await expect(page.getByTestId('board-save-status')).toHaveText('Saved');
  await page.reload();
  await expect(target.getByTestId('board-card-move')).toBeVisible();
  await grip.tap();
  await expect(page.getByTestId('board-card-drawer')).toBeVisible();
  await page.getByLabel('Card status', { exact: true }).tap();
  await page.getByRole('menuitem', { name: 'done', exact: true }).tap();
  await expect(page.getByTestId('board-column-done').getByTestId('board-card-move')).toHaveCount(1);
});

test('Markdown selection commands stay in view and apply to the selected text', async ({ page, context }) => {
  await signIn(context, 'tablet-format@example.com');
  const { slug } = await createArtifact(context.request, { title: 'Notes', type: 'text/markdown', content: 'Selection test' });
  await page.goto(`/a/${slug}`);
  await moreItem(page, 'enter-edit-mode');
  const editor = page.getByTestId('markdown-collab-editor');
  await expect(editor).toContainText('Selection test');
  await editor.tap();
  await page.keyboard.press('ControlOrMeta+a');
  const toolbar = page.getByTestId('selection-toolbar');
  const bold = toolbar.getByRole('button', { name: 'B', exact: true });
  await touchSize(bold);
  await page.setViewportSize({ width: 390, height: 560 });
  await expect(toolbar).toBeInViewport({ ratio: 0.99 });
  await bold.tap();
  await expect(editor.locator('strong')).toContainText('Selection test');
});

test('Excalidraw receives a finger stroke and publishes the resulting shape', async ({ page, context }) => {
  const blocked: string[] = [];
  await blockExternal(page, blocked);
  await signIn(context, 'tablet-sketch@example.com');
  const { slug } = await createArtifact(context.request, {
    title: 'Sketch', type: 'application/vnd.excalidraw+json',
    content: JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {} }),
  });
  await page.goto(`/a/${slug}`);
  await moreItem(page, 'enter-edit-mode');
  const host = page.getByTestId('excalidraw-host');
  const rectangle = host.locator('label[title^="Rectangle"]').first();
  await touchSize(rectangle);
  await rectangle.tap();
  const point = await center(host.locator('canvas').last());
  await stroke(page, { x: point.x - 80, y: point.y - 50 }, 160, 100);
  await expect(page.getByTestId('excalidraw-count')).toContainText('1 element(s)');
  await expect.poll(async () => {
    const preview = await context.request.get(`/api/v1/artifacts/${slug}/live-preview`);
    return (await preview.json()).content;
  }).toContain('rectangle');
  await page.getByTestId('save-named-version').tap();
  await expect(page.getByRole('status').filter({ hasText: 'Saved v2' })).toBeVisible();
  const saved = await context.request.get(`/api/v1/artifacts/${slug}/versions/2`);
  expect(saved.status()).toBe(200);
  const { version } = await saved.json();
  expect(JSON.parse(version.content).elements).toContainEqual(expect.objectContaining({ type: 'rectangle' }));
  await fits(page);
  expect(blocked).toEqual([]);
});

test('CSV scroll and focused edits stay inside a split-screen viewport', async ({ page, context }) => {
  await signIn(context, 'tablet-csv@example.com');
  const { slug } = await createArtifact(context.request, { title: 'Totals', type: 'text/csv', content: 'a,b,c,d,e,f,g,h\n1,2,3,4,5,6,7,8' });
  await page.goto(`/a/${slug}`);
  await moreItem(page, 'enter-edit-mode');
  const cell = page.getByLabel('Row 1 column 8');
  await touchSize(cell);
  await cell.tap();
  await cell.fill('42');
  await page.setViewportSize({ width: 560, height: 650 });
  await expect(cell).toHaveValue('42');
  await fits(page);
  await page.getByRole('button', { name: 'Save as v2' }).tap();
  await expect(page.locator('.csv-reader')).toContainText('42');
});

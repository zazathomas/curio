import { expect, test, type Locator, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 834, height: 1194 } });

/**
 * CI Chromium touch smoke suite. The full tablet workflow (workflow.tablet.ts) is not part of
 * the CI browser run, so these three cases keep long-press, swipe gestures, and touch drag
 * coverage in the nightly/sharded suite.
 */

async function touchSize(locator: Locator) {
  await expect(locator).toBeVisible();
  await locator.evaluate(async (element) => {
    const running: Animation[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
      if (typeof node.getAnimations !== 'function') continue;
      for (const animation of node.getAnimations()) {
        if (animation.playState !== 'running') continue;
        const timing = animation.effect?.getComputedTiming();
        if (timing && Number.isFinite(timing.iterations)) running.push(animation);
      }
    }
    if (running.length > 0) {
      await Promise.all(running.map((animation) => animation.finished.catch(() => undefined)));
    }
  });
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
  await fits(page);
});

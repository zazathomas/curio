import { expect, test, type Page } from '@playwright/test';
import { clickArtifactMenuItem, createArtifact, signIn } from './helpers';

/**
 * CSV editor/viewer upgrades: clicking an empty grid row materializes it and focuses the cell,
 * long and wide sheets scroll both ways under pinned chrome, and columns resize by pointer drag,
 * keyboard and double-click reset.
 */

const WIDE_COLUMNS = 12;
const LONG_ROWS = 140;

function wideCsv(): string {
  const header = Array.from({ length: WIDE_COLUMNS }, (_, column) => `Metric column ${column + 1}`);
  const body = Array.from({ length: LONG_ROWS }, (_, row) =>
    Array.from({ length: WIDE_COLUMNS }, (_, column) => `Region ${row + 1} value ${column + 1} with a long label`),
  );
  return [header, ...body].map((cells) => cells.join(',')).join('\n');
}

function hashOf(page: Page): Promise<string> {
  return Promise.resolve(new URL(page.url()).hash);
}

/** Pointer-drag a column resize handle by `deltaX` CSS pixels. */
async function dragHandle(page: Page, label: string, deltaX: number): Promise<void> {
  const handle = page.getByTestId(`csv-resize-col-${label}`);
  const box = await handle.boundingBox();
  expect(box, `resize handle for column ${label}`).not.toBeNull();
  if (!box) return;
  const centerY = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, centerY);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + deltaX, centerY, { steps: 8 });
  await page.mouse.up();
}

test('edit mode: every empty row creates the rows above it, focuses the cell, and keeps a trailing row', async ({ page, context }) => {
  await signIn(context, 'csv-empty@example.com');
  const { slug } = await createArtifact(context.request, {
    title: 'Signup cohort',
    type: 'text/csv',
    content: 'Name,Minutes\nAda,4\nGrace,12\n',
  });
  await page.goto(`/a/${slug}`);
  await clickArtifactMenuItem(page, 'enter-edit-mode');
  await expect(page.getByTestId('csv-row-count')).toHaveText('2 data rows · 2 columns');

  // Empty trailing rows exist and are interactive in edit mode.
  const fillers = page.locator('.csv-sheet__filler--interactive');
  await expect(fillers.first()).toBeVisible();

  // Clicking column B of the third empty row creates every row above it (0-based row index 5)
  // and focuses that exact input so typing lands nowhere else.
  await fillers.nth(2).getByRole('button', { name: /column B$/ }).click();
  const created = page.locator('.csv-sheet__edit-input[data-cell-row="5"][data-cell-col="1"]');
  await expect(created).toBeVisible();
  await expect(created).toBeFocused();
  await page.keyboard.type('7');
  await expect(created).toHaveValue('7');
  await expect(page.getByTestId('csv-row-count')).toHaveText('5 data rows · 2 columns');
  // The interstitial rows are blank, not copies of an existing row.
  await expect(page.locator('.csv-sheet__edit-input[data-cell-row="4"][data-cell-col="1"]')).toHaveValue('');

  // The row gutter materializes the next empty row in column A, and Enter continues downwards.
  await page.locator('.csv-sheet__filler--interactive').first().getByRole('button', { name: /^Add and edit row \d+$/ }).click();
  const gutterRow = page.locator('.csv-sheet__edit-input[data-cell-row="6"][data-cell-col="0"]');
  await expect(gutterRow).toBeFocused();
  await page.keyboard.type('New');
  await expect(gutterRow).toHaveValue('New');
  await page.keyboard.press('Enter');
  const below = page.locator('.csv-sheet__edit-input[data-cell-row="7"][data-cell-col="0"]');
  await expect(below).toBeFocused();
  await page.keyboard.type('More');
  await expect(below).toHaveValue('More');
  await expect(page.getByTestId('csv-row-count')).toHaveText('7 data rows · 2 columns');
  // A trailing empty row is still available for the next entry.
  await expect(page.locator('.csv-sheet__filler--interactive').first()).toBeVisible();

  // Re-measuring the fill on a viewport change must not steal focus from the edited cell.
  await page.setViewportSize({ width: 1080, height: 720 });
  await expect(below).toBeFocused();
  await expect(below).toHaveValue('More');
  await expect(created).toHaveValue('7');
});

test('viewer: long and wide sheets scroll both ways under pinned letters and row numbers', async ({ page, context }) => {
  await signIn(context, 'csv-scroll@example.com');
  const { slug } = await createArtifact(context.request, {
    title: 'Wide metrics',
    type: 'text/csv',
    content: wideCsv(),
  });
  await page.goto(`/a/${slug}`);
  const sheet = page.getByTestId('csv-sheet-viewer');
  await expect(sheet).toBeVisible();
  const scroll = page.locator('.csv-sheet__scroll');
  await expect(scroll).toBeVisible();

  const metrics = await scroll.evaluate((element) => ({
    clientHeight: element.clientHeight,
    clientWidth: element.clientWidth,
    scrollHeight: element.scrollHeight,
    scrollWidth: element.scrollWidth,
  }));
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);

  const box = await scroll.boundingBox();
  expect(box).not.toBeNull();
  if (!box) return;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 1200);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  // The viewport fill keeps the page itself still: only the sheet scrolls.
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  // Column letters stay pinned to the top of the scroll box.
  const letters = page.locator('.csv-sheet__letters th[data-col-index="1"]');
  const lettersBox = await letters.boundingBox();
  expect(lettersBox).not.toBeNull();
  if (lettersBox) expect(Math.abs(lettersBox.y - box.y)).toBeLessThan(3);

  await page.mouse.wheel(1400, 0);
  await expect.poll(() => scroll.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  // Row numbers stay pinned to the left edge of the scroll box.
  const gutter = page.locator('tbody .csv-sheet__gutter').first();
  const gutterBox = await gutter.boundingBox();
  expect(gutterBox).not.toBeNull();
  if (gutterBox) expect(Math.abs(gutterBox.x - box.x)).toBeLessThan(3);
  const lettersAfter = await letters.boundingBox();
  if (lettersAfter) expect(Math.abs(lettersAfter.y - box.y)).toBeLessThan(3);
  // The corner sticks in both axes, over both the letters and the row numbers.
  const corner = await page.locator('.csv-sheet__corner').boundingBox();
  if (corner) {
    expect(Math.abs(corner.y - box.y)).toBeLessThan(3);
    expect(Math.abs(corner.x - box.x)).toBeLessThan(3);
  }

  // Both directions keep scrolling back to the very start (up/left are not clamped away).
  await page.mouse.wheel(-2000, -2000);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(0);
  await expect.poll(() => scroll.evaluate((element) => element.scrollLeft)).toBe(0);
});

test('columns resize by drag, keyboard and double-click in view and edit modes', async ({ page, context }) => {
  await signIn(context, 'csv-resize@example.com');
  const { slug } = await createArtifact(context.request, {
    title: 'Resizable sheet',
    type: 'text/csv',
    content: 'Region,North,South,East\nQ1,10,12,14\nQ2,8,9,11\n',
  });
  await page.goto(`/a/${slug}`);
  await expect(page.getByTestId('csv-col-B')).toBeVisible();
  const headerB = page.getByTestId('csv-col-B');
  const before = (await headerB.boundingBox())?.width ?? 0;
  expect(before).toBeGreaterThan(0);

  // Pointer drag widens the column and pins the table to fixed layout.
  await dragHandle(page, 'B', 120);
  await expect(page.locator('.csv-sheet__table')).toHaveClass(/is-resized/);
  const dragged = (await headerB.boundingBox())?.width ?? 0;
  expect(dragged).toBeGreaterThan(before + 100);
  // The handle swallowed the press: no column selection link was written.
  expect(await hashOf(page)).toBe('');

  // Keyboard arrows nudge by 16px and Home resets to the auto-fit width.
  const handle = page.getByTestId('csv-resize-col-B');
  await handle.focus();
  await handle.press('ArrowLeft');
  const narrowed = (await headerB.boundingBox())?.width ?? 0;
  expect(narrowed).toBeLessThan(dragged);
  expect(narrowed).toBeGreaterThanOrEqual(56);
  await handle.press('ArrowRight');
  expect((await headerB.boundingBox())?.width ?? 0).toBeGreaterThan(narrowed);

  // Double-click restores the measured content width; the sheet returns to auto layout.
  await handle.dblclick();
  await expect(page.locator('.csv-sheet__table')).not.toHaveClass(/is-resized/);
  const reset = (await headerB.boundingBox())?.width ?? 0;
  expect(Math.abs(reset - before)).toBeLessThan(3);
  expect(await hashOf(page)).toBe('');

  // The grid editor exposes the same handles and leaves the active cell alone.
  await clickArtifactMenuItem(page, 'enter-edit-mode');
  const firstCell = page.locator('.csv-sheet__edit-input[data-cell-row="1"][data-cell-col="0"]');
  await firstCell.click();
  await expect(page.locator('.csv-sheet__cellref')).toHaveText('A2');
  const editHeaderC = page.locator('.csv-sheet__letters th[data-col-index="2"]');
  const editBefore = (await editHeaderC.boundingBox())?.width ?? 0;
  await dragHandle(page, 'C', 96);
  await expect(page.locator('.csv-sheet__table')).toHaveClass(/is-resized/);
  expect((await editHeaderC.boundingBox())?.width ?? 0).toBeGreaterThan(editBefore + 80);
  // Resizing never steals the active cell or the column's remove control.
  await expect(page.locator('.csv-sheet__cellref')).toHaveText('A2');
  await expect(page.getByTestId('csv-remove-col-C')).toBeEnabled();
  await page.getByTestId('csv-remove-col-C').click();
  // Columns are relabelled by position: the former D is now C, and the widths stayed aligned.
  await expect(page.getByTestId('csv-row-count')).toHaveText('2 data rows · 3 columns');
  await expect(page.locator('.csv-sheet__letters th[data-col-index]')).toHaveCount(3);
  await expect(page.getByTestId('csv-remove-col-D')).toHaveCount(0);
});

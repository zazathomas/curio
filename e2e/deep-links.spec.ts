import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Deep links: every shareable UI state is in the URL (replace-state as you move), a fresh tab
 * opened on that URL restores it, and Copy link buttons copy it. Plus the adaptive contrast edge.
 */

const search = (page: Page) => new URL(page.url()).searchParams;
const hash = (page: Page) => new URL(page.url()).hash;

async function proposeHtml(page: Page, slug: string): Promise<string> {
  const res = await page.context().request.post(`/api/v1/artifacts/${slug}/proposals`, {
    data: { title: 'Brighter header', content: '<h1 style="color:teal">Hello again</h1>' },
    headers: { origin: APP_ORIGIN },
  });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { proposal: { id: string } }).proposal.id;
}

test('review: tab, comparison and proposal round-trip through the URL; no Hide preview on Changes', async ({ page, context }) => {
  await signIn(context, 'dl-review@example.com');
  const { slug } = await createArtifact(context.request, { title: 'Page', type: 'text/html', content: '<h1>Hello</h1>' });
  const proposalId = await proposeHtml(page, slug);

  await page.goto(`/a/${slug}?view=review&compare=changes`);
  const compare = page.getByRole('group', { name: 'Comparison view' });
  await expect(compare.getByRole('button', { name: 'Changes' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('proposal-preview-toggle')).toHaveCount(0);
  await expect.poll(() => search(page).get('proposal')).toBe(proposalId);

  await compare.getByRole('button', { name: 'Both' }).click();
  await expect(page.getByTestId('proposal-preview-toggle')).toBeVisible();
  await expect.poll(() => search(page).get('compare')).toBeNull();

  await page.locator('.rs-tab[aria-label="all"]').click();
  await expect.poll(() => search(page).get('tab')).toBe('all');

  // A fresh tab on the copied link lands on the same view, tab and proposal.
  const link = page.url();
  const other = await context.newPage();
  await other.goto(link);
  await expect(other.locator('.rs-tab[aria-label="all"]')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => search(other).get('proposal')).toBe(proposalId);

  await page.getByRole('button', { name: /Back to artifact/ }).click();
  await expect.poll(() => [...search(page).keys()]).toEqual([]);
});

test('activity filter, checks, pane, focus and share links restore their views', async ({ page, context }) => {
  await signIn(context, 'dl-views@example.com');
  const { slug } = await createArtifact(context.request, { title: 'App', type: 'text/html', content: '<h1>Hi</h1>' });

  await page.goto(`/a/${slug}?view=activity&filter=version`);
  await expect(page.getByTestId('activity-filter-version')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('activity-filter-access').click();
  await expect.poll(() => search(page).get('filter')).toBe('access');
  await expect(page.getByTestId('activity-copy-link')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect.poll(() => search(page).get('view')).toBeNull();

  await page.goto(`/a/${slug}?view=checks`);
  await expect(page.getByTestId('checks-close')).toBeVisible();
  await expect(page.getByTestId('checks-copy-link')).toBeVisible();

  await page.goto(`/a/${slug}?pane=history`);
  await expect(page.getByTestId('workspace-pane')).toBeVisible();

  await page.goto(`/a/${slug}?focus=1`);
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('curio-focus'))).toBe(true);

  // The legacy flag still works and is rewritten to the canonical key.
  await page.goto(`/a/${slug}?share=1`);
  await expect(page.getByTestId('share-dialog')).toBeVisible();
  await expect.poll(() => search(page).get('view')).toBe('share');
});

test('CSV cells, ranges, rows and columns are linkable', async ({ page, context }) => {
  await signIn(context, 'dl-csv@example.com');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { slug } = await createArtifact(context.request, {
    title: 'Sheet', type: 'text/csv', content: 'Region,Q1,Q2,Q3\nNorth,10,12,14\nSouth,8,9,11\nEast,5,7,6\nWest,3,4,8\n',
  });
  await page.goto(`/a/${slug}#B3:C5`);
  await expect(page.getByTestId('csv-cell-ref')).toHaveText('B3:C5');
  await expect(page.locator('.csv-sheet__cell.is-in-ref')).toHaveCount(6);

  await page.locator('td[data-ref="D2"]').click();
  await page.locator('td[data-ref="D4"]').click({ modifiers: ['Shift'] });
  await expect.poll(() => hash(page)).toBe('#D2:D4');
  await page.getByTestId('csv-col-B').click();
  await expect.poll(() => hash(page)).toBe('#col-B');
  await page.getByTestId('csv-row-3').click();
  await expect.poll(() => hash(page)).toBe('#row-3');

  await page.getByTestId('csv-copy-link').click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(new URL(copied).hash).toBe('#row-3');
  // Right-click copies a link to that exact cell.
  await page.locator('td[data-ref="C4"]').click({ button: 'right' });
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()).then((text) => new URL(text).hash)).toBe('#C4');
});

test('code line ranges, JSON modes and the board view are linkable', async ({ page, context }) => {
  await signIn(context, 'dl-misc@example.com');
  const code = await createArtifact(context.request, {
    title: 'Code', type: 'application/vnd.curio.code', language: 'typescript', content: 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n',
  });
  await page.goto(`/a/${code.slug}#L2-L3`);
  await expect(page.locator('tr[data-selected="true"]')).toHaveCount(2);
  await page.getByTestId('snippet-line-link-1').click();
  await page.getByTestId('snippet-line-link-4').click({ modifiers: ['Shift'] });
  await expect.poll(() => hash(page)).toBe('#L1-L4');

  const json = await createArtifact(context.request, { title: 'Config', type: 'application/json', content: '{"a":1}' });
  await page.goto(`/a/${json.slug}?json=tree`);
  await expect(page.getByTestId('json-tree-view')).toBeVisible();
  await page.getByTestId('json-mode-table').click();
  await expect.poll(() => search(page).get('json')).toBe('table');

  const board = await createArtifact(context.request, {
    title: 'Board', type: 'application/vnd.curio.board+json', content: JSON.stringify({ version: 1, columns: [{ id: 'todo', title: 'To Do' }], cards: [] }),
  });
  await page.goto(`/a/${board.slug}?board=list`);
  await expect(page.getByTestId('board-view-list')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('board-view-kanban').click();
  await expect.poll(() => search(page).get('board')).toBeNull();
});

test('gallery filters and the Getting started guide are linkable; the guide button stands out', async ({ page, context }) => {
  await signIn(context, 'dl-gallery@example.com');
  await createArtifact(context.request, { title: 'Launch plan', type: 'text/markdown', content: '# Launch\n' });
  await createArtifact(context.request, { title: 'Budget', type: 'text/csv', content: 'a,b\n1,2\n' });

  await page.goto('/?q=launch');
  await expect(page.locator('[data-testid^="artifact-card-"]')).toHaveCount(1);
  await expect(page.locator('[data-testid^="artifact-card-"]')).toContainText('Launch plan');

  await page.goto('/?guide=1&step=review');
  const guide = page.getByTestId('getting-started-modal');
  await expect(guide).toBeVisible();
  await expect(guide.getByRole('heading', { level: 3 })).toContainText('Review a change');
  await expect(page.getByTestId('getting-started-copy-link')).toBeVisible();
  await page.getByTestId('getting-started-close').click();
  await expect.poll(() => search(page).get('guide')).toBeNull();

  const toggle = page.getByTestId('getting-started-toggle');
  await expect(toggle).toBeVisible();
  // Re-renders as the URL drops ?guide; measure once layout has settled.
  await expect.poll(async () => (await toggle.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  const style = await toggle.evaluate((node) => getComputedStyle(node).borderColor);
  expect(style).not.toBe(await page.locator('body').evaluate((node) => getComputedStyle(node).backgroundColor));
});

test('adaptive contrast edge: white app in light mode, navy deck in dark mode, none with enough contrast', async ({ page, context }) => {
  await signIn(context, 'dl-edge@example.com');
  const white = await createArtifact(context.request, {
    title: 'White app', type: 'text/html', content: '<!doctype html><html><body style="margin:0;background:#ffffff"><h1>Plain white</h1></body></html>',
  });
  const teal = await createArtifact(context.request, {
    title: 'Teal app', type: 'text/html', content: '<!doctype html><html><body style="margin:0;background:#0f766e;color:white"><h1>Teal</h1></body></html>',
  });
  const deck = await createArtifact(context.request, { title: 'Deck', type: 'application/vnd.curio.slides', content: '# One\n\n---\n\n# Two\n' });

  await page.addInitScript(() => {
    if (window.top === window) localStorage.setItem('curio:theme', 'light');
  });
  const canvas = page.getByTestId('artifact-canvas');
  await page.goto(`/a/${white.slug}`);
  await expect(canvas).toHaveAttribute('data-edge', 'on-light', { timeout: 10_000 });
  // Navigate within the app so the same canvas survives the artifact switch carrying its old
  // `on-light` edge. The removed attribute is the observable; no settle delay is needed.
  await page.evaluate((next) => {
    window.history.pushState({}, '', next);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, `/a/${teal.slug}`);
  await expect(page.frameLocator('[data-testid="artifact-frame"]').locator('h1')).toHaveText('Teal');
  await expect.poll(() => canvas.getAttribute('data-edge')).toBeNull();

  // Gallery card: the white app's thumbnail gets the edge inside its white card.
  await page.goto('/');
  await expect(page.getByTestId(`artifact-card-${white.slug}`).getByTestId('artifact-artwork')).toHaveAttribute('data-edge', 'on-light', { timeout: 10_000 });

  const dark = await context.newPage();
  await dark.addInitScript(() => {
    if (window.top === window) localStorage.setItem('curio:theme', 'dark');
  });
  await dark.goto(`/a/${deck.slug}`);
  await expect(dark.getByTestId('artifact-canvas')).toHaveAttribute('data-edge', 'on-dark', { timeout: 10_000 });
});

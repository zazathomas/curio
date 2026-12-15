import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, blockExternal, createArtifact, signIn } from './helpers';

const headers = { origin: APP_ORIGIN };
const html = (value: string) => `<div style="width:1200px;text-align:right"><span id="edge">${value}</span></div>`;

async function propose(request: APIRequestContext, slug: string, title: string, content: string) {
  const response = await request.post(`/api/v1/artifacts/${slug}/proposals`, { headers, data: { title, content } });
  expect(response.status()).toBe(201);
  return (await response.json() as { proposal: { id: string } }).proposal.id;
}

async function checkFrame(page: Page, side: 'base' | 'staged') {
  const frame = page.getByTestId(`proposal-comparison-frame-${side}`);
  await expect(frame).toBeVisible();
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  // A visible DOM marker *inside* a frame does not prove the parent didn't crop it.
  await expect.poll(() => frame.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const parent = node.parentElement!.getBoundingClientRect();
    return box.width > 100 && box.right <= parent.right + 0.5 && box.bottom <= parent.bottom + 0.5;
  })).toBe(true);
  const edge = frame.contentFrame().locator('#edge');
  await expect(edge).toHaveText(side === 'base' ? 'Original' : 'Proposed');
  expect(await edge.evaluate((el) => el.getBoundingClientRect().right)).toBeGreaterThan(1100);
}

test('comparison fits late frames, resizes and confines long source lines to the diff', async ({ page, context }) => {
  const external: string[] = [];
  await blockExternal(page, external);
  await signIn(context, 'refined-scale@example.com');
  const { slug } = await createArtifact(context.request, { title: 'Activation', type: 'text/html', content: html('Original') });
  await propose(context.request, slug, 'Change at the right edge', html('Proposed') + `<!--${'long'.repeat(400)}-->`);
  await page.goto(`/a/${slug}?proposals=1`);
  await checkFrame(page, 'base');
  await checkFrame(page, 'staged');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await checkFrame(page, 'staged');
    const body = page.locator('[data-workspace-view="review"]');
    await expect.poll(() => body.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
  }
  expect(external).toEqual([]);
});

test('a stale list cannot repopulate Merged, and rejecting a pinned proposal closes its actions', async ({ page, context }) => {
  await signIn(context, 'refined-status@example.com');
  const { slug } = await createArtifact(context.request, { title: 'Decisions', type: 'text/markdown', content: '# Original' });
  const first = await propose(context.request, slug, 'First change', '# One');
  await propose(context.request, slug, 'Second change', '# Two');
  await page.goto(`/a/${slug}?proposals=1&proposal=${first}`);
  await expect(page.getByTestId('proposal-summary')).toContainText('First change');
  await page.getByTestId('proposal-reject').click();
  await expect(page.getByTestId('proposal-decision-note')).toContainText('rejected');
  await expect(page.getByTestId('proposal-accept')).toHaveCount(0);
  const drawer = page.getByTestId('proposals-drawer');
  let release!: () => void;
  const delay = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/proposals?status=all', async (route) => {
    const response = await route.fetch();
    await delay;
    await route.fulfill({ response });
  });
  const requested = page.waitForRequest((request) => request.url().endsWith('proposals?status=all'));
  const late = page.waitForResponse((response) => response.url().endsWith('proposals?status=all'));
  await drawer.getByRole('button', { name: /^all$/i }).click();
  await requested;
  try {
    await drawer.getByRole('button', { name: /^merged$/i }).click();
    await expect(page.getByTestId('proposals-empty')).toBeVisible();
  } finally {
    release();
  }
  await (await late).finished();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByTestId('proposals-count')).toHaveText('Merged proposals · 0');
  await expect(page.getByTestId('proposal-accept')).toHaveCount(0);
});

test('failed diff and missing preview block merge until retry loads the exact comparison', async ({ page, context }) => {
  await signIn(context, 'refined-failure@example.com');
  const { slug } = await createArtifact(context.request, { title: 'Review', type: 'text/html', content: html('Original') });
  const id = await propose(context.request, slug, 'New report', html('Proposed'));
  const unavailable = { status: 503, json: { error: 'unavailable', message: 'Try again' } };
  await page.route(`**/proposals/${id}/diff`, (route) => route.fulfill(unavailable), { times: 1 });
  await page.route(`**/proposals/${id}/render?side=staged`, (route) => route.fulfill(unavailable), { times: 1 });
  await page.goto(`/a/${slug}?proposals=1`);
  const retry = page.getByRole('button', { name: 'Retry comparison' }).first();
  await expect(retry).toBeVisible();
  await expect(page.getByTestId('proposal-accept')).toBeDisabled();
  await retry.click();
  await expect(page.getByTestId('proposal-comparison-staged-error')).toBeVisible();
  await expect(page.getByTestId('proposal-accept')).toBeDisabled();
  await retry.click();
  await expect(page.getByTestId('proposal-accept')).toBeEnabled();
  await checkFrame(page, 'staged');
});

test('sharing never reports a public artifact as private, even after a failed read', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(context, 'refined-access@example.com');
  const { slug } = await createArtifact(context.request, { title: 'Public report', type: 'text/plain', content: 'Test' });
  const path = `/api/v1/artifacts/${slug}`;
  expect((await context.request.post(`${path}/public`, { headers, data: { public: true } })).ok()).toBe(true);
  await page.route(`**${path}/sharing`, (route) => route.fulfill({ status: 503, json: { error: 'unavailable' } }), { times: 1 });
  await page.goto(`/a/${slug}?share=1`);
  const dialog = page.getByTestId('share-dialog');
  await expect(dialog.getByRole('alert')).toBeInViewport();
  await expect(dialog).not.toContainText('Invite only');
  await expect(dialog.getByRole('button', { name: 'Invite', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Retry' }).click();
  await expect(dialog).toContainText('Public link on');
  await expect(page.getByTestId('share-people')).toContainText('Anyone with the link');
  await expect(dialog).not.toContainText('Only you have access');
  await dialog.getByLabel('Invite by email').fill('refined-guest@example.com');
  await dialog.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(dialog.getByRole('status')).toBeInViewport();
  await dialog.getByTestId('share-advanced').locator('summary').click();
  // A rejected update must never make the public link look private, even transiently.
  let resume!: () => void;
  const wait = new Promise<void>((resolve) => { resume = resolve; });
  await page.route(`**${path}/public`, async (route) => {
    await wait;
    await route.fulfill({ status: 503, json: { error: 'unavailable' } });
  });
  await dialog.getByLabel('Public link').uncheck();
  try {
    await expect(dialog.getByTestId('share-artifact-context')).toContainText('Updating public access');
    await expect(dialog).not.toContainText('Invite only');
    await expect(dialog.getByLabel('Public link')).toBeDisabled();
  } finally {
    resume();
  }
  await expect(dialog.getByTestId('share-artifact-context')).toContainText('Public link on');
  await expect(dialog.getByLabel('Public link')).toBeChecked();
});

test('an authorized editor can invite, without owner controls', async ({ browser, page, context }) => {
  const owner = await browser.newContext();
  await signIn(owner, 'refined-owner@example.com');
  const { slug } = await createArtifact(owner.request, { title: 'Team', type: 'text/markdown', content: '# Team' });
  const editor = 'refined-grantee@example.com';
  expect((await owner.request.post(`/api/v1/artifacts/${slug}/share`, { headers, data: { emails: [editor], role: 'editor' } })).ok()).toBe(true);
  await signIn(context, editor);
  await page.goto(`/a/${slug}`);
  await page.getByTestId('share-button').click();
  const dialog = page.getByTestId('share-dialog');
  await expect(dialog.getByLabel('Invite by email')).toBeVisible();
  await expect(dialog.getByTestId('share-advanced')).toHaveCount(0);
  await dialog.getByLabel('Role', { exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Editor' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Co-owner' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await dialog.getByLabel('Invite by email').fill('refined-viewer@example.com');
  await dialog.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(dialog.getByTestId('share-people')).toContainText('refined-viewer@example.com');
  await owner.close();
});

test('mobile search, artwork, review filter, stars, breadcrumbs and toolbar focus work together', async ({ context, page }) => {
  await signIn(context, `refined-small-${test.info().repeatEachIndex}@example.com`);
  const { slug } = await createArtifact(context.request, { title: 'Launch metrics', type: 'text/markdown', content: '# Launch' });
  await propose(context.request, slug, 'Change', '# Updated');
  await createArtifact(context.request, { title: 'Unrelated', type: 'text/plain', content: 'other' });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/');
  const search = page.getByLabel('Search artifacts');
  await expect(search).toBeVisible();
  expect(await search.evaluate((e) => e.clientWidth)).toBeGreaterThan(190);
  await page.getByTestId('gallery-filters-toggle').click();
  const filters = page.getByRole('dialog', { name: 'Filters' });
  await filters.getByRole('button', { name: 'Needs review' }).click();
  await page.getByTestId('gallery-filters-toggle').click();
  await expect(page.getByTestId('library-count')).toContainText('1 shown');
  const card = page.getByTestId('artifact-card-' + slug);
  await expect(card.getByRole('link', { name: 'Review 1 proposal' })).toBeVisible();
  await card.getByRole('button', { name: 'Star Launch metrics' }).click();
  await expect(card.getByRole('button', { name: 'Unstar Launch metrics' })).toBeVisible();
  await page.getByRole('link', { name: 'Starred' }).click();
  await card.getByRole('button', { name: 'Unstar Launch metrics' }).click();
  await expect(card).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear filters' }).first().click();
  await page.getByRole('link', { name: 'Shared' }).click();
  await expect(page.getByRole('heading', { name: 'Shared with me' })).toBeVisible();
  await expect(page.getByTestId('library-breadcrumb')).toContainText('Library');
  await page.getByRole('link', { name: 'All' }).click();
  await card.getByTestId('artifact-artwork').click();
  await expect(page).toHaveURL(new RegExp(`/a/${slug}$`));
  await expect(page.getByTestId('workspace-library-link')).toBeVisible();
  for (const width of [320, 340, 360, 390, 641, 768]) {
    await page.setViewportSize({ width, height: 740 });
    await expect.poll(() => page.locator('.workspace-toolbar__title-text').evaluate(e => e.clientWidth)).toBeGreaterThan(55);
    const more = page.getByTestId('artifact-more-menu');
    await more.click({ timeout: 2000 });
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('Escape');
    // Radix restores focus asynchronously. Finish closing before resizing or
    // moving focus, otherwise the delayed restore can steal the next Enter.
    await expect(page.getByRole('menu')).toBeHidden();
    await expect(more).toBeFocused();
  }
  // The header actions are reachable by keyboard and open their in-page views.
  await page.getByTestId('proposals-button').focus();
  await expect(page.getByTestId('proposals-button')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-workspace-view="review"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-workspace-view="review"]')).toHaveCount(0);
  await page.getByTestId('share-button').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-workspace-view="share"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-workspace-view="share"]')).toHaveCount(0);
  // Activity is grouped in the More menu and stays a modal drawer.
  await page.getByTestId('artifact-more-menu').click();
  await page.getByTestId('activity-button').click();
  await expect(page.getByTestId('activity-drawer')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('activity-drawer')).toHaveCount(0);
});

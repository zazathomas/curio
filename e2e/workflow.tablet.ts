import { expect, test, type Locator } from '@playwright/test';
import { APP_ORIGIN, blockExternal, createArtifact, signIn } from './helpers';

/** Use taps, not mouse clicks or Chromium-only CDP, on both browser engines. */
test('find, review, merge and share by touch', async ({ context, page }, info) => {
  const external: string[] = [];
  await blockExternal(page, external);
  await signIn(context, `tablet-${info.project.name.toLowerCase().replaceAll(' ', '-')}@example.com`);
  const headers = { origin: APP_ORIGIN };
  const title = 'Launch metrics';
  const { slug } = await createArtifact(context.request, { title, type: 'text/html', content: '<h1>Overall</h1>' });
  const endpoint = `/api/v1/artifacts/${slug}`;
  const response = await context.request.post(`${endpoint}/proposals`, {
    headers, data: { title: 'Break down by channel', content: '<h1>Organic and paid</h1>' },
  });
  expect(response.status()).toBe(201);
  await page.goto('/');
  expect(await page.evaluate(() => matchMedia('(any-pointer: coarse)').matches)).toBe(true);
  const tap = async (control: Locator) => {
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    // Device scaling can report the 44px floor a hair under (43.99998); allow sub-pixel rounding.
    expect(box!.width, `${control} width`).toBeGreaterThanOrEqual(43.5);
    expect(box!.height, `${control} height`).toBeGreaterThanOrEqual(43.5);
    await control.tap();
  };
  const fits = async () => {
    const overflow = await page.locator('html, [data-artifact-toolbar], .rs-body, .rs-share-body')
      .evaluateAll(nodes => nodes.map(node => node.scrollWidth - node.clientWidth));
    expect(Math.max(...overflow)).toBeLessThanOrEqual(1);
  };
  const search = page.getByLabel('Search artifacts');
  await tap(search);
  await search.fill('Launch metrics');
  const card = page.getByTestId(`artifact-card-${slug}`);
  await tap(card.getByRole('button', { name: `Star ${title}` }));
  await expect(card.getByRole('button', { name: `Unstar ${title}` })).toBeVisible();
  await fits();
  await tap(card.getByTestId('artifact-artwork'));
  await expect(page.getByTestId('artifact-frame')).toBeVisible();
  await fits();
  await tap(page.getByTestId('proposals-button'));
  const modes = page.getByRole('group', { name: 'Comparison view' });
  await tap(modes.getByRole('button', { name: 'Current', exact: true }));
  await expect(page.getByTestId('proposal-comparison-base')).toBeVisible();
  await tap(modes.getByRole('button', { name: 'Proposed', exact: true }));
  await expect(page.getByTestId('proposal-comparison-staged')).toBeVisible();
  await fits();
  await tap(page.getByTestId('proposal-accept'));
  await expect(page.getByTestId('proposal-decision-note')).toContainText('merged');
  // Review is an in-page view; "View" returns to the still-mounted reader.
  await tap(page.getByTestId('view-artifact-button'));
  await tap(page.getByTestId('share-button'));
  const address = page.getByLabel('Invite by email');
  await tap(address);
  await address.fill('teammate@example.com');
  await tap(page.getByTestId('share-duration'));
  await tap(page.getByRole('menuitem', { name: '7 days' }));
  await fits();
  await tap(page.getByRole('button', { name: 'Invite', exact: true }));
  await expect(page.getByTestId('share-people')).toContainText('teammate@example.com');
  const sharing = await (await context.request.get(`${endpoint}/sharing`)).json();
  const [grant] = sharing.grants;
  expect(grant.role).toBe('viewer');
  expect(grant.expires_at - grant.invited_at).toBe(7 * 24 * 60 * 60 * 1000);
  expect((await (await context.request.get(endpoint)).json()).current_version).toBe(2);
  expect(external).toEqual([]);
});

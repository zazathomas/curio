import { expect, test } from '@playwright/test';
import { APP_ORIGIN, clickArtifactMenuItem, createArtifact, signIn } from './helpers';

const headers = { origin: APP_ORIGIN };

test('an open Shared tab receives an invite and revocation without signing in again', async ({ context, page, browser }) => {
  const email = 'live-gallery-reader@example.com';
  await signIn(context, email);
  const owner = await browser.newContext();
  await signIn(owner, 'live-gallery-owner@example.com');
  const { slug } = await createArtifact(owner.request, { title: 'Road trip', type: 'text/plain', content: 'Heading north' });
  const connected = page.waitForResponse((r) => r.url().endsWith('/inbox/library-events'));
  await page.goto('/?scope=shared');
  expect((await connected).status()).toBe(200);
  await expect(page.getByText('Nothing shared with you yet')).toBeVisible();
  const post = (action: string) => owner.request.post(`/api/v1/artifacts/${slug}/${action}`, {
    headers, data: { emails: [email], ...(action === 'share' ? { role: 'viewer' } : {}) },
  });
  expect((await post('share')).ok()).toBe(true);
  await expect(page.getByRole('link', { name: 'Road trip', exact: true })).toBeVisible({ timeout: 5000 });
  expect((await context.request.get(`/api/v1/artifacts/${slug}`)).status()).toBe(200);
  expect((await post('revoke')).ok()).toBe(true);
  await expect(page.getByText('Nothing shared with you yet')).toBeVisible({ timeout: 5000 });
  expect((await context.request.get(`/api/v1/artifacts/${slug}`)).status()).toBe(403);
  await owner.close();
});

for (const format of ['markdown', 'slides']) {
  test(`${format}: a signed-in reader follows edits while the pinned snapshot stays unchanged`, async ({ page, context, browser }) => {
    const email = `live-reader-${format}@example.com`;
    await signIn(context, email);
    const owner = await browser.newContext();
    await signIn(owner, `live-author-${format}@example.com`);
    const { slug } = await createArtifact(owner.request, {
      title: `Live ${format}`, content: '# Original\n', type: format === 'markdown' ? 'text/markdown' : 'application/vnd.curio.slides',
    });
    const shared = await owner.request.post(`/api/v1/artifacts/${slug}/share`, { headers, data: { role: 'viewer', emails: [email] } });
    expect(shared.ok()).toBe(true);
    await page.goto(`/a/${slug}`);
    await expect(page.getByRole('heading', { name: 'Original' })).toBeVisible();
    const pinned = await context.newPage();
    await pinned.goto(`/a/${slug}/v/1`);
    await expect(pinned.getByRole('heading', { name: 'Original' })).toBeVisible();
    // Drop the final autosave read once. With no more typing, the viewer must recover itself.
    let interrupted = false;
    await page.route(`**/api/v1/artifacts/${slug}/live-preview`, async (route) => {
      const response = await route.fetch();
      if (!interrupted && (await response.text()).includes('in progress')) {
        interrupted = true;
        await route.fulfill({ status: 503, json: { error: 'unavailable' } });
      } else await route.fulfill({ response });
    });
    const editor = await owner.newPage();
    await editor.goto(`/a/${slug}`);
    await clickArtifactMenuItem(editor, 'enter-edit-mode');
    if (format === 'markdown') {
      const doc = editor.locator('.ProseMirror');
      await expect(doc).toContainText('Original');
      await doc.getByRole('heading', { name: 'Original' }).click();
      await editor.keyboard.press('End');
      await editor.keyboard.type(' in progress');
    } else {
      const source = editor.getByTestId('slides-source');
      await expect(source).toHaveValue(/Original/);
      await source.fill('# Original in progress\n');
    }
    await expect(page.getByRole('heading', { name: 'Original in progress' })).toBeVisible({ timeout: 5000 });
    expect(interrupted).toBe(true);
    await expect(pinned.getByRole('heading', { name: 'Original', exact: true })).toBeVisible();
    const published = await context.request.get(`/api/v1/artifacts/${slug}`);
    expect(await published.json()).toMatchObject({ current_version: 1, version: { content: '# Original\n' } });
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Original in progress' })).toBeVisible();
    await owner.close();
  });
}

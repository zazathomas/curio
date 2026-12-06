import { expect, test } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

test('owner sets the default and viewers can exit until reopening', async ({ browser, page, context }) => {
  await signIn(context, 'focus-owner@example.com');
  const artifact = await createArtifact(context.request, {
    title: 'Focus mode test', type: 'text/plain', content: 'One',
  });
  const path = `/a/${artifact.slug}`;
  const endpoint = `/api/v1/artifacts/${artifact.slug}`;
  const headers = { origin: APP_ORIGIN };
  expect((await context.request.put(endpoint, { headers, data: { content: 'Two', parent_version: 1 } })).ok()).toBe(true);
  expect((await context.request.post(`${endpoint}/public`, { headers, data: { public: true } })).ok()).toBe(true);

  await page.goto(path);
  const exit = page.getByTestId('exit-focus');
  const menu = page.getByTestId('artifact-actions-menu');
  const setting = page.getByRole('menuitemcheckbox', { name: 'Open in Focus mode by default' });
  await menu.click();
  await expect(setting).toHaveAttribute('aria-checked', 'false');
  const set = page.waitForResponse((response) => response.url().endsWith('/focus-mode-default'));
  await setting.click();
  expect((await set).ok()).toBe(true);
  await expect(menu).toBeVisible();

  await page.goto(`${path}/v/1`);
  await expect(exit).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(exit).toHaveCount(0);
  await page.reload();
  await expect(exit).toBeVisible();

  const visitor = await browser.newContext({ baseURL: APP_ORIGIN });
  try {
    const publicPage = await visitor.newPage();
    const publicExit = publicPage.getByTestId('exit-focus');
    await publicPage.goto(path);
    await expect(publicExit).toBeVisible();
    await publicExit.click();
    await expect(publicExit).toHaveCount(0);
    await publicPage.reload();
    await expect(publicExit).toBeVisible();

    await exit.click();
    await menu.click();
    await expect(setting).toHaveAttribute('aria-checked', 'true');
    const unset = page.waitForResponse((response) => response.url().endsWith('/focus-mode-default'));
    await setting.click();
    expect((await unset).ok()).toBe(true);
    await publicPage.reload();
    await expect(publicPage.getByText('Two', { exact: true })).toBeVisible();
    await expect(publicExit).toHaveCount(0);
  } finally {
    await visitor.close();
  }
});

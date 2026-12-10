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

test('viewer shortcuts (f, i, Esc) work when focus is inside a sandboxed HTML artifact without stealing input or artifact-handled Esc', async ({
  page,
  context,
}) => {
  await signIn(context, 'iframe-shortcuts@example.com');
  const html = `<!doctype html>
<html>
  <body>
    <button id="canvas-btn" type="button">Focus canvas</button>
    <input id="artifact-input" type="text" aria-label="Artifact field" />
    <button id="open-local-modal" type="button">Open inner modal</button>
    <div id="local-modal" hidden>Inner modal</div>
    <script>
      const openBtn = document.getElementById('open-local-modal');
      const modal = document.getElementById('local-modal');
      openBtn.addEventListener('click', () => { modal.hidden = false; });
      window.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !modal.hidden) {
          event.preventDefault();
          modal.hidden = true;
        }
      });
    </script>
  </body>
</html>`;
  const artifact = await createArtifact(context.request, {
    title: 'Interactive HTML Shortcuts',
    type: 'text/html',
    content: html,
  });

  await page.goto(`/a/${artifact.slug}`);
  const frame = page.frameLocator('[data-testid="artifact-frame"]');
  const canvasBtn = frame.locator('#canvas-btn');
  await expect(canvasBtn).toBeVisible();

  const exitFocus = page.getByTestId('exit-focus');
  const inspectDrawer = page.getByTestId('inspect-drawer');

  // Click inside the sandboxed iframe so keyboard focus leaves the parent document.
  await canvasBtn.click();
  await page.keyboard.press('f');
  await expect(exitFocus).toBeVisible();

  // Click inside the iframe again while in Focus mode, then press Escape to exit.
  await canvasBtn.click();
  await page.keyboard.press('Escape');
  await expect(exitFocus).toHaveCount(0);

  // Typing inside a form input inside the iframe must NOT trigger Curio shortcuts.
  const input = frame.locator('#artifact-input');
  await input.click();
  await page.keyboard.type('fi');
  await expect(input).toHaveValue('fi');
  await expect(exitFocus).toHaveCount(0);
  await expect(inspectDrawer).toHaveCount(0);

  // Clicking outside the input and pressing `i` opens the Inspect drawer; Escape closes it.
  await canvasBtn.click();
  await page.keyboard.press('i');
  await expect(inspectDrawer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(inspectDrawer).toHaveCount(0);

  // Artifact-owned Escape (preventDefault) closes the inner modal first without exiting Focus mode.
  await canvasBtn.click();
  await page.keyboard.press('f');
  await expect(exitFocus).toBeVisible();
  await frame.locator('#open-local-modal').click();
  await expect(frame.locator('#local-modal')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(frame.locator('#local-modal')).toBeHidden();
  // Confirm no delayed curio:shortcut macrotask exits Focus mode after the modal handled Esc.
  await page.waitForTimeout(150);
  await expect(exitFocus).toBeVisible();
  // Second Escape (no longer handled by the artifact) exits Focus mode.
  await page.keyboard.press('Escape');
  await expect(exitFocus).toHaveCount(0);
});

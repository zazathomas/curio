import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { APP_ORIGIN, clickArtifactMenuItem, closeArtifactMenu, createArtifact, openArtifactMenu, signIn } from './helpers';

/**
 * Milestone 11: two browser contexts co-edit Markdown, slides (with present mode), and an
 * Excalidraw board over Yjs rooms, and snapshots persist (ED-2, ED-3, VS-5).
 */

async function shareAsEditor(
  request: APIRequestContext,
  slug: string,
  email: string,
  role = 'editor',
): Promise<void> {
  const response = await request.post(`${APP_ORIGIN}/api/v1/artifacts/${slug}/share`, {
    data: { emails: [email], role },
    headers: { origin: APP_ORIGIN },
  });
  expect(response.status(), await response.text()).toBe(200);
}

async function secondEditor(browser: Browser, email: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  await signIn(context, email);
  const page = await context.newPage();
  return { context, page };
}

test.describe('collaborative Markdown (ED-2)', () => {
  test('two editors see each other live and a named snapshot persists', async ({ page, context, browser }) => {
    await signIn(context, 'collab-md-owner@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Team notes',
      type: 'text/markdown',
      content: '# Team notes\n\nStart here.\n',
    });
    await shareAsEditor(context.request, artifact.slug, 'collab-md-editor@example.com');
    const { context: editorContext, page: editorPage } = await secondEditor(browser, 'collab-md-editor@example.com');

    await page.goto(`/a/${artifact.slug}`);
    await editorPage.goto(`/a/${artifact.slug}`);
    await clickArtifactMenuItem(page, 'enter-edit-mode');
    await clickArtifactMenuItem(editorPage, 'enter-edit-mode');

    const ownerEditor = page.locator('.ProseMirror');
    const guestEditor = editorPage.locator('.ProseMirror');
    await expect(ownerEditor).toBeVisible();
    await expect(guestEditor).toBeVisible();
    await expect(ownerEditor).toContainText('Start here.');
    await expect(guestEditor).toContainText('Start here.');

    // Presence: both sessions report a shared room.
    await expect(page.getByTestId('collab-presence')).toContainText('editing');
    await expect(editorPage.getByTestId('collab-presence')).toContainText('editing');

    // Owner types; the second browser receives the text without reloading.
    await ownerEditor.click();
    await page.keyboard.press('End');
    await page.keyboard.type('\nLive line from the owner.');
    await expect(guestEditor).toContainText('Live line from the owner.', { timeout: 10_000 });

    // The second editor types back; the owner receives it.
    await guestEditor.click();
    await editorPage.keyboard.press('End');
    await editorPage.keyboard.type('\nReply from the guest.');
    await expect(ownerEditor).toContainText('Reply from the guest.', { timeout: 10_000 });

    // Save a named version and verify the immutable snapshot content.
    await page.getByRole('button', { name: 'Save named version' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved v' })).toBeVisible({ timeout: 10_000 });

    const versions = await context.request.get(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/versions`);
    expect(versions.ok()).toBeTruthy();
    const list = (await versions.json()) as { versions: { version: number; change_note: string | null }[] };
    const latest = list.versions[0];
    expect(latest?.version).toBe(2);
    expect(latest?.change_note).toContain('Named version saved');

    const snapshot = await context.request.get(
      `${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/versions/${latest?.version}`,
    );
    const body = (await snapshot.json()) as { version: { content: string } };
    expect(body.version.content).toContain('Live line from the owner.');
    expect(body.version.content).toContain('Reply from the guest.');

    await editorContext.close();
  });
});

test.describe('collaborative slides (VS-5, CM-6)', () => {
  test('edits sync between browsers and present mode navigates with #slide-N anchors', async ({ page, context, browser }) => {
    await signIn(context, 'slides-owner@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Quarterly deck',
      type: 'application/vnd.curio.slides',
      content: '# One\n\nFirst slide.\n\n---\n\n# Two\n\nSecond slide.\n\n<!-- notes: say hello -->\n',
    });
    await shareAsEditor(context.request, artifact.slug, 'slides-editor@example.com');
    const { context: editorContext, page: editorPage } = await secondEditor(browser, 'slides-editor@example.com');

    await page.goto(`/a/${artifact.slug}`);
    await editorPage.goto(`/a/${artifact.slug}`);
    await clickArtifactMenuItem(page, 'enter-edit-mode');
    await clickArtifactMenuItem(editorPage, 'enter-edit-mode');

    const source = page.getByTestId('slides-source');
    const guestSource = editorPage.getByTestId('slides-source');
    await expect(source).toBeVisible();
    await expect(source).toHaveValue(/First slide/);
    await expect(guestSource).toHaveValue(/First slide/, { timeout: 10_000 });
    await expect(page.getByTestId('slide-counter')).toHaveText('Slide 1 / 2');

    // Deep link + keyboard navigation in present mode.
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByTestId('slide-counter')).toHaveText('Slide 2 / 2');
    expect(page.url()).toContain('#slide-2');
    await expect(page.getByRole('textbox', { name: 'Speaker notes' })).toHaveValue('say hello');

    await page.getByRole('button', { name: 'Present' }).click();
    await expect(page.getByTestId('present-mode')).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('present-mode')).toContainText('2 / 2');
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByTestId('present-mode')).toContainText('1 / 2');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('present-mode')).toHaveCount(0);

    // Owner edits the deck; the guest's editor receives the change live.
    await source.click();
    await page.keyboard.press('End');
    await page.keyboard.type('\n\n---\n\n# Three\n\nAdded live.');
    await expect(guestSource).toHaveValue(/# Three/, { timeout: 10_000 });
    await expect(guestSource).toHaveValue(/Added live\./, { timeout: 10_000 });

    await editorContext.close();
  });
});

test.describe('collaborative Excalidraw (ED-2)', () => {
  test('elements sync element-by-element and snapshots persist the scene', async ({ page, context, browser }) => {
    await signIn(context, 'excalidraw-owner@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Architecture board',
      type: 'application/vnd.excalidraw+json',
      content: JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {} }),
    });
    await shareAsEditor(context.request, artifact.slug, 'excalidraw-editor@example.com');
    const { context: editorContext, page: editorPage } = await secondEditor(browser, 'excalidraw-editor@example.com');
    const reader = await secondEditor(browser, 'canvas-reader@example.com');
    await shareAsEditor(context.request, artifact.slug, 'canvas-reader@example.com', 'viewer');
    await reader.page.goto(`/a/${artifact.slug}`);
    const passive = reader.page.getByTestId('excalidraw-readonly-viewer');
    await expect(passive.locator('canvas').first()).toBeVisible();
    const original = await passive.locator('canvas').first().elementHandle();

    await page.goto(`/a/${artifact.slug}`);
    await editorPage.goto(`/a/${artifact.slug}`);
    await clickArtifactMenuItem(page, 'enter-edit-mode');
    await clickArtifactMenuItem(editorPage, 'enter-edit-mode');

    await expect(page.getByTestId('excalidraw-host')).toBeVisible();
    // Loading the whiteboard bundle (and its fonts) is the heaviest step in the suite.
    await Promise.all([
      expect(page.getByTestId('excalidraw-host').locator('canvas').first()).toBeVisible({ timeout: 40_000 }),
      expect(editorPage.getByTestId('excalidraw-host').locator('canvas').first()).toBeVisible({ timeout: 40_000 }),
    ]);
    await expect(page.getByTestId('excalidraw-count')).toContainText('0 element(s)');

    // Draw a rectangle: pick the rectangle tool from the toolbar, then drag on the canvas.
    // The shape palette and the presence banner can shift the layout, so retry with a fresh
    // canvas measurement until Excalidraw accepts the gesture.
    const host = page.getByTestId('excalidraw-host');
    const drawn = await (async (): Promise<boolean> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await host.locator('label[title^="Rectangle"]').click();
        await page.waitForTimeout(400);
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
    expect(drawn, 'the rectangle gesture created an element').toBe(true);
    // The second browser sees the element arrive live over the room.
    await expect(editorPage.getByTestId('excalidraw-count')).toContainText('1 element(s)', { timeout: 10_000 });
    // No Edit mode, named snapshot or navigation: the existing canvas must actually repaint.
    await expect(passive).toHaveAccessibleName('Whiteboard: 1 visible element');
    expect(await original!.evaluate((node) => node.isConnected)).toBe(true);
    // The read-only viewer has no edit affordance in its More menu either.
    await openArtifactMenu(reader.page);
    await expect(reader.page.getByTestId('enter-edit-mode')).toHaveCount(0);
    await closeArtifactMenu(reader.page);

    await page.getByRole('button', { name: 'Save named version' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved v' })).toBeVisible({ timeout: 10_000 });

    const snapshot = await context.request.get(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}`);
    const body = (await snapshot.json()) as { current_version: number; version: { content: string } };
    expect(body.current_version).toBe(2);
    const scene = JSON.parse(body.version.content) as { elements: { type: string }[] };
    expect(scene.elements.length).toBeGreaterThanOrEqual(1);
    expect(scene.elements[0]?.type).toBe('rectangle');
    const cleared = await context.request.put(`/api/v1/artifacts/${artifact.slug}`, {
      headers: { origin: APP_ORIGIN },
      data: { parent_version: 2, content: JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {} }) },
    });
    expect(cleared.ok()).toBe(true);
    await expect(passive).toHaveAccessibleName('Whiteboard: 0 visible elements');
    await reader.context.close();

    await editorContext.close();
  });
});

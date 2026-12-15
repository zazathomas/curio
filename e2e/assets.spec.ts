import { expect, test } from '@playwright/test';
import { APP_ORIGIN, clickArtifactMenuItem, createArtifact, signIn } from './helpers';

/**
 * Milestone 13 browser flow: upload an image through the asset pipeline, insert it into the
 * collaborative Markdown editor, and verify the snapshot references the served asset (CM-7).
 */

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test.describe('image assets (CM-7)', () => {
  test('uploads, re-encodes, inserts, and persists an image snapshot', async ({ page, context }) => {
    await signIn(context, 'assets-ui@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Chart notes',
      type: 'text/markdown',
      content: '# Chart notes\n\nAdd the revenue chart below.\n',
    });

    await page.goto(`/a/${artifact.slug}`);
    await clickArtifactMenuItem(page, 'enter-edit-mode');
    const editor = page.getByRole('textbox', { name: 'Collaborative Markdown editor' });
    await expect(editor).toBeVisible();

    await page.getByTestId('upload-image-input').setInputFiles({
      name: 'revenue.png',
      mimeType: 'image/png',
      buffer: PNG_1X1,
    });
    await expect(page.getByRole('status').filter({ hasText: 'Inserted revenue.png' })).toBeVisible({
      timeout: 15_000,
    });
    // ProseMirror also inserts a src-less separator next to inline images.
    const image = editor.getByRole('img', { name: 'revenue.png' });
    await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
    await expect(image).toHaveAttribute('src', /\/api\/v1\/artifacts\/[^/]+\/assets\//);

    // The asset row is clean and served with locked-down headers.
    const listed = await context.request.get(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/assets`);
    expect(listed.ok()).toBeTruthy();
    const assets = (await listed.json()) as { assets: { id: string; mime: string; scan_state: string; url: string }[] };
    expect(assets.assets).toHaveLength(1);
    expect(assets.assets[0]).toMatchObject({ mime: 'image/png', scan_state: 'clean' });
    const served = await context.request.get(`${APP_ORIGIN}${assets.assets[0]?.url ?? ''}`);
    expect(served.status()).toBe(200);
    expect(served.headers()['x-content-type-options']).toBe('nosniff');
    expect(served.headers()['content-security-policy']).toContain("default-src 'none'");

    await page.getByRole('button', { name: 'Save named version' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved v' })).toBeVisible({ timeout: 15_000 });

    const snapshot = await context.request.get(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}`);
    const body = (await snapshot.json()) as { current_version: number; version: { content: string } };
    expect(body.current_version).toBe(2);
    expect(body.version.content).toContain('![revenue.png](');
    expect(body.version.content).toContain('/assets/');
  });

  test('rejects a file whose bytes are not an allowed image', async ({ page, context }) => {
    await signIn(context, 'assets-ui-bad@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Bad upload',
      type: 'text/markdown',
      content: '# Doc\n',
    });
    await page.goto(`/a/${artifact.slug}`);
    await clickArtifactMenuItem(page, 'enter-edit-mode');
    await page.getByTestId('upload-image-input').setInputFiles({
      name: 'evil.png',
      mimeType: 'image/png',
      buffer: Buffer.from('<html><script>alert(1)</script></html>'),
    });
    await expect(page.getByRole('status').filter({ hasText: /Unsupported image type/ })).toBeVisible({
      timeout: 15_000,
    });
    const listed = await context.request.get(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/assets`);
    expect(((await listed.json()) as { assets: unknown[] }).assets).toHaveLength(0);
  });
});

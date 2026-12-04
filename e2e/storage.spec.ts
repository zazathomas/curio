import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Milestone 10: `window.curio.storage` over the MessageChannel bridge with per-viewer
 * consent bound to (browser, artifact, version) (ST-3, ST-4, RT-4).
 */

const TRACKER_HTML = `<div id="out">waiting</div>
<script>
(function () {
  async function run() {
    var out = document.getElementById('out');
    if (!window.curio || !window.curio.storage) { out.textContent = 'no-storage'; return; }
    try {
      var existing = await window.curio.storage.get('visits');
      var next = ((existing && existing.value) || 0) + 1;
      await window.curio.storage.set('visits', next);
      out.textContent = 'visits=' + next;
    } catch (error) {
      out.textContent = 'error:' + (error && error.message ? error.message : String(error));
    }
  }
  window.addEventListener('curio:ready', run, { once: true });
})();
</script>`;

const NO_STORAGE_HTML = `<div id="out">waiting</div>
<script>
window.addEventListener('curio:ready', function () {
  document.getElementById('out').textContent =
    window.curio && window.curio.storage ? 'has-storage' : 'no-storage';
});
</script>`;

async function frameText(page: Page, expected: string | RegExp): Promise<void> {
  const out = page.frameLocator('[data-testid="artifact-frame"]').locator('#out');
  await expect(out).toHaveText(expected, { timeout: 10_000 });
}

async function storageValue(
  context: BrowserContext,
  slug: string,
  key: string,
): Promise<number | null> {
  const response = await context.request.get(
    `${APP_ORIGIN}/api/v1/artifacts/${slug}/storage?key=${encodeURIComponent(key)}`,
  );
  if (response.status() === 404) return null;
  expect(response.ok(), await response.text()).toBeTruthy();
  const body = (await response.json()) as { record: { value: number } };
  return body.record.value;
}

test.describe('stateful storage + consent (ST-3, ST-4, RT-4)', () => {
  test('prompts for consent once per version, then reads and writes across reloads', async ({ context, page }) => {
    await signIn(context, 'storage-viewer@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Visit tracker',
      type: 'text/html',
      content: TRACKER_HTML,
      capabilities: ['storage'],
      storage_mode: 'shared',
    });

    await page.goto(`/a/${artifact.slug}`);
    await expect(page.getByTestId('artifact-frame')).toBeVisible();
    await expect(page.getByTestId('storage-consent')).toBeVisible();
    await expect(page.getByTestId('storage-consent')).toContainText('shared');
    await page.getByTestId('storage-consent-allow').click();
    await frameText(page, 'visits=1');
    expect(await storageValue(context, artifact.slug, 'visits')).toBe(1);

    // Reload: the approval is remembered for this (browser, artifact, version).
    await page.reload();
    await frameText(page, 'visits=2');
    await expect(page.getByTestId('storage-consent')).toHaveCount(0);
    expect(await storageValue(context, artifact.slug, 'visits')).toBe(2);

    // A new version asks again, because consent binds to the version. The content must differ
    // from v1 or the server short-circuits with `no_op` and mints nothing.
    const updated = await context.request.put(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}`, {
      data: { content: TRACKER_HTML.replace('waiting', 'waiting-v2'), parent_version: 1, change_note: 'new version' },
      headers: { origin: APP_ORIGIN },
    });
    expect(updated.status(), await updated.text()).toBe(200);
    await page.goto(`/a/${artifact.slug}`);
    await expect(page.getByTestId('storage-consent')).toBeVisible();
    await page.getByTestId('storage-consent-deny').click();
    await frameText(page, /error:.*denied/);
    await page.reload();
    await expect(page.getByTestId('storage-consent')).toBeVisible();
  });

  test('denies storage when the artifact did not declare the capability', async ({ context, page }) => {
    await signIn(context, 'no-storage@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Plain page',
      type: 'text/html',
      content: NO_STORAGE_HTML,
    });

    await page.goto(`/a/${artifact.slug}`);
    await frameText(page, 'no-storage');
    await expect(page.getByTestId('storage-consent')).toHaveCount(0);
    const metadata = await context.request.get(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/storage?key=x`);
    expect(metadata.status()).toBe(422);
  });
});

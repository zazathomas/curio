import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * WEB-6 settings surface: capability approvals for both `storage` and `ai.complete`
 * (RT-4) plus the opt-in comment notification preference (EM-2).
 */

const STORAGE_HTML = `<div id="out">waiting</div>
<script>
window.addEventListener('curio:ready', async function () {
  var out = document.getElementById('out');
  try {
    await window.curio.storage.set('approval-key', 'value');
    out.textContent = 'stored';
  } catch (error) {
    out.textContent = 'error';
  }
}, { once: true });
</script>`;

const AI_HTML = `<div id="out">idle</div>
<script>
window.addEventListener('curio:ready', async function () {
  var out = document.getElementById('out');
  try {
    await window.curio.ai.complete({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 });
    out.textContent = 'done';
  } catch (error) {
    out.textContent = 'error';
  }
}, { once: true });
</script>`;

async function grantConsent(page: Page, testId: 'storage-consent' | 'ai-consent'): Promise<void> {
  const prompt = page.getByTestId(testId);
  await expect(prompt).toBeVisible({ timeout: 15_000 });
  await page.getByTestId(`${testId}-allow`).click();
  await expect(prompt).toHaveCount(0);
}

function storageConsentKey(slug: string, version = 1): string {
  return `curio.storage.consent.${slug}.${version}`;
}

function aiConsentKey(slug: string, version = 1): string {
  return `curio.ai.consent.${slug}.${version}`;
}

test.describe('settings: capability approvals (RT-4, WEB-6)', () => {
  test('lists and revokes storage and ai.complete approvals', async ({ context, page }) => {
    await signIn(context, 'settings-approvals@example.com');

    const storageArtifact = await createArtifact(context.request, {
      title: 'Storage sandbox',
      type: 'text/html',
      content: STORAGE_HTML,
      capabilities: ['storage'],
      storage_mode: 'shared',
    });
    await page.goto(`/a/${storageArtifact.slug}`);
    await expect(page.getByTestId('artifact-frame')).toBeVisible();
    await grantConsent(page, 'storage-consent');
    expect(await page.evaluate((key) => window.localStorage.getItem(key), storageConsentKey(storageArtifact.slug))).toBe(
      'allow',
    );

    const aiArtifact = await createArtifact(context.request, {
      title: 'AI sandbox',
      type: 'text/html',
      content: AI_HTML,
      capabilities: ['ai.complete'],
    });
    await page.goto(`/a/${aiArtifact.slug}`);
    await expect(page.getByTestId('artifact-frame')).toBeVisible();
    await grantConsent(page, 'ai-consent');
    expect(await page.evaluate((key) => window.localStorage.getItem(key), aiConsentKey(aiArtifact.slug))).toBe('allow');

    // Settings shows both approvals, each with its capability badge.
    await page.goto('/settings');
    const rows = page.getByTestId('approval-row');
    await expect(rows).toHaveCount(2);
    const storageRow = page.locator(`[data-testid="approval-row"][data-capability="storage"]`);
    const aiRow = page.locator(`[data-testid="approval-row"][data-capability="ai.complete"]`);
    await expect(storageRow).toContainText(storageArtifact.slug);
    await expect(storageRow.getByTestId('approval-capability')).toHaveText('storage');
    await expect(aiRow).toContainText(aiArtifact.slug);
    await expect(aiRow.getByTestId('approval-capability')).toHaveText('ai.complete');

    // Revoking the storage approval clears the browser grant and the row only.
    await storageRow.getByRole('button', { name: 'Revoke' }).click();
    await expect(storageRow).toHaveCount(0);
    expect(await page.evaluate((key) => window.localStorage.getItem(key), storageConsentKey(storageArtifact.slug))).toBeNull();
    await expect(aiRow).toHaveCount(1);
    expect(await page.evaluate((key) => window.localStorage.getItem(key), aiConsentKey(aiArtifact.slug))).toBe('allow');

    // Revoking the AI approval clears it too.
    await aiRow.getByRole('button', { name: 'Revoke' }).click();
    await expect(aiRow).toHaveCount(0);
    expect(await page.evaluate((key) => window.localStorage.getItem(key), aiConsentKey(aiArtifact.slug))).toBeNull();
    await expect(page.getByTestId('approvals-empty')).toBeVisible();
  });
});

test.describe('settings: notification preferences (EM-2, WEB-6)', () => {
  test('persists the opt-in comment notification preference', async ({ context, page }) => {
    await signIn(context, 'settings-notify@example.com');
    await page.goto('/settings');

    const toggle = page.getByTestId('comment-notifications-toggle');
    await expect(toggle).not.toBeChecked();

    await toggle.check();
    await expect(toggle).toBeChecked();
    await expect(page.getByRole('status')).toContainText('Comment notification emails are on');

    // Persisted server-side, not just in the component.
    const stored = await context.request.get(`${APP_ORIGIN}/api/v1/preferences`);
    expect(stored.status()).toBe(200);
    expect((await stored.json()) as { comment_notifications: boolean }).toEqual({ comment_notifications: true });

    await page.reload();
    await expect(page.getByTestId('comment-notifications-toggle')).toBeChecked();

    await page.getByTestId('comment-notifications-toggle').uncheck();
    const cleared = await context.request.get(`${APP_ORIGIN}/api/v1/preferences`);
    expect((await cleared.json()) as { comment_notifications: boolean }).toEqual({ comment_notifications: false });
  });
});

test.describe('duplicate action (LC-7)', () => {
  test('duplicates an owned artifact from the artifact page', async ({ context, page }) => {
    await signIn(context, 'settings-duplicate@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Duplicate me',
      type: 'text/markdown',
      content: '# Copy source\n',
    });

    await page.goto(`/a/${artifact.slug}`);
    await page.getByRole('button', { name: 'More artifact actions' }).click();
    await page.getByTestId('duplicate-artifact').click();
    await expect(page).toHaveURL(/\/a\/[a-z0-9-]+$/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Duplicate me (copy)' })).toBeVisible({ timeout: 15_000 });
    expect(page.url()).not.toContain(`/a/${artifact.slug}`);
  });
});

import { expect, test, type Page } from '@playwright/test';
import { createArtifact, openArtifact, signIn } from './helpers';

/**
 * Phase 3 Milestone 17: `window.curio.ai.complete` over the MessageChannel bridge with
 * per-viewer consent (RT-4) and streaming (RT-6).
 */

const AI_HTML = `<div id="out">idle</div>
<script>
(function () {
  window.addEventListener('curio:ready', async function () {
    var out = document.getElementById('out');
    if (!window.curio || !window.curio.ai) { out.textContent = 'no-ai'; return; }
    try {
      var text = '';
      var done = await window.curio.ai.complete(
        { messages: [{ role: 'user', content: 'Say hello' }], max_tokens: 32 },
        function (chunk) { text += chunk; out.textContent = 'streaming:' + text; }
      );
      out.textContent = text + '|' + (done && done.usage ? done.usage.total_tokens : 'na');
    } catch (error) {
      out.textContent = 'error:' + (error && error.message ? error.message : String(error));
    }
  }, { once: true });
})();
</script>`;

const NO_AI_HTML = `<div id="out">waiting</div>
<script>
window.addEventListener('curio:ready', function () {
  document.getElementById('out').textContent =
    window.curio && window.curio.ai ? 'has-ai' : 'no-ai';
}, { once: true });
</script>`;

async function frameText(page: Page, expected: string | RegExp): Promise<void> {
  const out = page.frameLocator('[data-testid="artifact-frame"]').locator('#out');
  await expect(out).toHaveText(expected, { timeout: 15_000 });
}

test.describe('in-artifact AI calls (RT-6, RT-4)', () => {
  test('denies without consent, then streams a completion after Allow', async ({ context, page }) => {
    await signIn(context, 'ai-e2e@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'AI playground',
      type: 'text/html',
      content: AI_HTML,
      capabilities: ['ai.complete'],
    });
    await openArtifact(page, artifact.slug);

    // RT-4: consent is required before the first call.
    const consent = page.getByTestId('ai-consent');
    await expect(consent).toBeVisible();
    await expect(consent).toContainText('ai.complete');
    await page.getByTestId('ai-consent-deny').click();
    await frameText(page, /^error:.*denied AI access/);

    // Denial lasts the page load; a reload with Allow streams over the bridge.
    await page.reload();
    await expect(page.getByTestId('ai-consent')).toBeVisible();
    await page.getByTestId('ai-consent-allow').click();
    await frameText(page, 'Hello from the mock model|6');
  });

  test('does not expose ai.complete when the version does not declare it', async ({ context, page }) => {
    await signIn(context, 'ai-e2e@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'No AI here',
      type: 'text/html',
      content: NO_AI_HTML,
    });
    await openArtifact(page, artifact.slug);
    await frameText(page, 'no-ai');
    await expect(page.getByTestId('ai-consent')).toHaveCount(0);
  });
});

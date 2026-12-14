import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Milestone 12 browser flows: anchored comments (CO-2), the pending edit request queue
 * (ED-4), and the agent review loop surface (CO-4).
 */

async function selectText(page: Page, phrase: string): Promise<void> {
  const selected = await page.evaluate((needle) => {
    const root = document.querySelector('.ProseMirror') ?? document.querySelector('.prose') ?? document.body;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const text = node.textContent ?? '';
      const index = text.indexOf(needle);
      const selection = window.getSelection();
      if (index >= 0) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + needle.length);
        selection?.removeAllRanges();
        selection?.addRange(range);
        return true;
      }
      // Fall back to selecting the whole containing paragraph when the editor split the
      // phrase across text nodes (soft wraps, inline marks).
      if (index < 0 && needle.includes(' ') && text.includes(needle.split(' ')[0] ?? '')) {
        const paragraph = node.parentElement;
        if (paragraph) {
          const range = document.createRange();
          range.selectNodeContents(paragraph);
          selection?.removeAllRanges();
          selection?.addRange(range);
          return true;
        }
      }
      node = walker.nextNode();
    }
    return false;
  }, phrase);
  expect(selected, `selected "${phrase}"`).toBe(true);
}

/** Grouped toolbar controls live behind the single More menu. */
async function clickMoreItem(page: Page, testId: string): Promise<void> {
  await page.getByTestId('artifact-more-menu').click();
  await page.getByTestId(testId).click();
}

test.describe('anchored comments (CO-2)', () => {
  test('anchors a comment to the current selection and jumps back to it', async ({ page, context }) => {
    await signIn(context, 'anchors@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Anchored doc',
      type: 'text/markdown',
      content: '# Status\n\nThe billing export still misses refunds.\n\nSecond paragraph.\n',
    });

    await page.goto(`/a/${artifact.slug}`);
    await clickMoreItem(page, 'enter-edit-mode');
    await expect(page.locator('.ProseMirror')).toContainText('billing export');

    await page.getByRole('button', { name: /Comments/ }).click();
    await selectText(page, 'billing export still misses refunds');
    await page.getByRole('textbox', { name: 'Comment' }).click();
    await expect(page.getByTestId('composer-anchor')).toContainText('billing export');
    await page.getByRole('textbox', { name: 'Comment' }).fill('Please reword this for the finance team.');
    await page.getByRole('button', { name: 'Post comment' }).click();

    const anchorChip = page.getByTestId('comment-anchor').first();
    await expect(anchorChip).toContainText('billing export still misses refunds');
    // Clicking the chip re-selects the anchored text in the viewer.
    await anchorChip.click();
    const selectedQuote = await page.evaluate(() => window.getSelection()?.toString() ?? '');
    expect(selectedQuote).toContain('billing export still misses refunds');

    // "Send to agent" posts with the review-loop notification flag.
    await selectText(page, 'Second paragraph');
    await page.getByRole('textbox', { name: 'Comment' }).click();
    await page.getByRole('textbox', { name: 'Comment' }).fill('Agent, tighten this paragraph.');
    await page.getByTestId('send-to-agent').click();
    await expect(page.getByText('Agent, tighten this paragraph.')).toBeVisible();
  });

  test('anchors slide comments to the current slide and navigates back', async ({ page, context }) => {
    await signIn(context, 'slides-anchor@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Anchored deck',
      type: 'application/vnd.curio.slides',
      content: '# One\n\nFirst.\n\n---\n\n# Two\n\nSecond slide body.\n',
    });

    await page.goto(`/a/${artifact.slug}`);
    await clickMoreItem(page, 'enter-edit-mode');
    await expect(page.getByTestId('slide-counter')).toHaveText('Slide 1 / 2');
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByTestId('slide-counter')).toHaveText('Slide 2 / 2');

    await page.getByRole('button', { name: /Comments/ }).click();
    await page.getByRole('textbox', { name: 'Comment' }).click();
    await page.getByRole('textbox', { name: 'Comment' }).fill('This slide needs a chart.');
    await page.getByRole('button', { name: 'Post comment' }).click();

    const chip = page.getByTestId('comment-anchor').first();
    await expect(chip).toContainText('slide 2');
    await page.getByRole('button', { name: 'Prev', exact: true }).click();
    await expect(page.getByTestId('slide-counter')).toHaveText('Slide 1 / 2');
    await chip.click();
    await expect(page.getByTestId('slide-counter')).toHaveText('Slide 2 / 2');
    expect(page.url()).toContain('#slide-2');
  });
});

test.describe('pending edit requests (ED-4)', () => {
  test('queues a selection-bound request and dismisses it', async ({ page, context }) => {
    await signIn(context, 'requests@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Edit queue',
      type: 'text/markdown',
      content: '# Plan\n\nThe rollout starts on Monday.\n',
    });

    await page.goto(`/a/${artifact.slug}`);
    await clickMoreItem(page, 'enter-edit-mode');
    await expect(page.locator('.ProseMirror')).toContainText('rollout starts');
    await selectText(page, 'rollout starts on Monday');
    await clickMoreItem(page, 'request-edit');
    await expect(page.getByTestId('pending-edits')).toBeVisible();
    await page.getByRole('button', { name: 'Use current selection' }).click();
    await page.getByLabel('What should the agent change?').fill('Add the concrete date and owner.');
    await page.getByRole('button', { name: 'Queue edit request' }).click();

    await expect(page.getByTestId('pending-edits')).toContainText('Add the concrete date and owner.');
    await expect(page.getByTestId('pending-edits')).toContainText('rollout starts on Monday');
    // The grouped control carries the open-request count once the drawer is closed.
    await page.getByRole('button', { name: 'Close edit requests drawer' }).click();
    await page.getByTestId('artifact-more-menu').click();
    await expect(page.getByTestId('request-edit')).toContainText('(1)');
    await page.getByTestId('request-edit').click();

    // The queue is visible to agents over MCP (checked in Vitest); dismiss removes it here.
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.getByTestId('pending-edits')).toContainText('No open edit requests.');

    const api = await context.request.get(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/pending-edits`);
    expect(((await api.json()) as { requests: unknown[] }).requests).toHaveLength(0);
  });
});

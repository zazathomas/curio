import { expect, test } from '@playwright/test';
import { createArtifact, signIn } from './helpers';

/**
 * CM-6: Markdown artifacts expose named section anchors.
 *
 * `/a/:slug#heading` assigns deterministic slugified ids to headings and scrolls to the
 * target; an unknown anchor falls back to the top with a non-blocking notice.
 */

const FILLER = Array.from(
  { length: 40 },
  (_, index) => `Paragraph ${index + 1}. Filler text so the later sections sit below the fold.`,
).join('\n\n');

const MARKDOWN = `# Handbook

Short introduction.

## Usage

${FILLER}

## Troubleshooting

Deep-link target sits here at the bottom.

## Usage notes

A second heading whose slug does not collide with "Usage".
`;

test.describe('Markdown section anchors (CM-6)', () => {
  test('scrolls to a known heading and notices an unknown one', async ({ context, page }) => {
    await signIn(context, 'anchors@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Anchor handbook',
      type: 'text/markdown',
      content: MARKDOWN,
    });

    // Direct navigation to a known section lands on it.
    await page.goto(`/a/${artifact.slug}#troubleshooting`);
    const target = page.locator('#troubleshooting');
    await expect(target).toHaveText('Troubleshooting', { timeout: 15_000 });
    await expect(target).toBeInViewport();
    await expect(page.getByTestId('anchor-notice')).toHaveCount(0);

    // Deterministic, slugified ids on every heading.
    await expect(page.locator('#handbook')).toHaveCount(1);
    await expect(page.locator('#usage')).toHaveCount(1);
    await expect(page.locator('#usage-notes')).toHaveCount(1);

    // A hash change inside the page scrolls too (no reload).
    await page.evaluate(() => {
      window.location.hash = '#usage';
    });
    await expect(page.locator('#usage')).toBeInViewport();
    await expect(page.getByTestId('anchor-notice')).toHaveCount(0);

    // An unknown anchor shows a non-blocking notice and leaves the reader at the top.
    await page.goto(`/a/${artifact.slug}#no-such-section`);
    const notice = page.getByTestId('anchor-notice');
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toContainText('no-such-section');
    await expect(notice).toContainText('was not found in this version');
    // The reader lands on the top of the document, not somewhere random.
    await expect(page.locator('#handbook')).toBeInViewport();

    // The rest of the page still works while the notice is shown.
    await expect(page.getByRole('heading', { name: 'Anchor handbook' })).toBeVisible();
  });
});

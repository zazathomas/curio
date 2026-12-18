import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

const DESKTOP = { width: 1440, height: 900 } as const;

async function dragBox(
  page: Page,
  start: { x: number; y: number },
  end: { x: number; y: number },
): Promise<void> {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 6 });
  await page.mouse.up();
}

test.describe('Visual region box-selection comments', () => {
  test('Markdown: drag-to-draw inline comment, auto-exit, eye-toggle with/without Comments rail, and reload persistence', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    await signIn(context, 'region-md@example.com');

    const artifact = await createArtifact(context.request, {
      title: 'Architecture notes',
      type: 'text/markdown',
      content: [
        '# Architecture notes',
        '',
        'The payment gateway routes all webhooks through an idempotent queue before updating ledger rows.',
        '',
        '## Rollout metrics',
        '',
        'Latency dropped by 42% after moving settlement checks off the request path.',
      ].join('\n'),
    });

    await page.goto(`/a/${artifact.slug}`);
    const paragraph = page.getByText('Latency dropped by 42%');
    await expect(paragraph).toBeVisible();

    // Shortcut `a` enters box-select mode; `Esc` exits back to normal cursor.
    const annotateBtn = page.getByTestId('toolbar-annotate-button');
    await expect(annotateBtn).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.press('a');
    await expect(annotateBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('region-capture-surface')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(annotateBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('region-capture-surface')).toHaveCount(0);

    // Enter box-select mode via toolbar button.
    await annotateBtn.click();
    await expect(page.getByTestId('region-capture-surface')).toBeVisible();

    // Strictly drag-to-draw: a single click must NOT open the inline composer.
    const targetBox = await paragraph.boundingBox();
    expect(targetBox).not.toBeNull();
    await page.mouse.click(targetBox!.x + 20, targetBox!.y + 8);
    await expect(page.getByTestId('region-inline-composer')).toHaveCount(0);

    // Drag a box around the paragraph -> inline composer opens with captured text context.
    await dragBox(
      page,
      { x: targetBox!.x - 6, y: targetBox!.y - 6 },
      { x: targetBox!.x + Math.min(260, targetBox!.width), y: targetBox!.y + targetBox!.height + 6 },
    );

    const composer = page.getByTestId('region-inline-composer');
    await expect(composer).toBeVisible();
    await expect(page.getByTestId('region-composer-anchor')).toContainText('Latency dropped');

    await page.getByTestId('region-composer-input').fill('Can we add p95 and p99 numbers here?');
    await page.getByTestId('region-composer-submit').click();

    // Posting exits box-select mode automatically and adds the comment to the comments section.
    await expect(composer).toHaveCount(0);
    await expect(annotateBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('region-capture-surface')).toHaveCount(0);
    await expect(page.getByTestId('toolbar-comments-button')).toContainText('(1)');

    // Reload: Comments rail starts closed, so overlays stay hidden until opened or toggled.
    await page.reload();
    await expect(page.getByTestId('toolbar-comments-button')).toContainText('(1)');
    const eyeToggle = page.getByTestId('toolbar-annotations-toggle');
    await expect(eyeToggle).toBeVisible();
    await expect(eyeToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('[data-region-comment-id]')).toHaveCount(0);

    // Eye-toggle reveals overlays even while Comments rail is closed.
    await eyeToggle.click();
    await expect(eyeToggle).toHaveAttribute('aria-pressed', 'true');
    const overlay = page.locator('[data-region-comment-id]').first();
    await expect(overlay).toBeVisible();

    // Clicking the badge opens the Comments rail and shows the inline comment with its anchor chip.
    await overlay.locator('button').click();
    await expect(page.getByTestId('workspace-pane')).toBeVisible();
    await expect(page.getByText('Can we add p95 and p99 numbers here?')).toBeVisible();
    await expect(page.getByTestId('comment-anchor').first()).toContainText('Latency dropped');

    // Eye-toggle can hide overlays while keeping the Comments rail open.
    await expect(eyeToggle).toHaveAttribute('aria-pressed', 'true');
    await eyeToggle.click();
    await expect(eyeToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('workspace-pane')).toBeVisible();
    await expect(page.locator('[data-region-comment-id]')).toHaveCount(0);

    // Clicking the eye-toggle again brings overlays back; closing the rail hides them again.
    await eyeToggle.click();
    await expect(page.locator('[data-region-comment-id]')).toHaveCount(1);
    await page.getByTestId('pane-hide-button').click();
    await expect(page.getByTestId('workspace-pane')).toHaveCount(0);
    await expect(page.locator('[data-region-comment-id]')).toHaveCount(0);

    await context.close();
  });

  test('Sandboxed HTML iframe: bridge resolves context, tracks scroll, and never leaks comments into iframe DOM', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    await signIn(context, 'region-html@example.com');

    const html = `<!doctype html>
<html>
  <head>
    <style>
      body { margin: 0; font-family: sans-serif; padding: 24px; height: 2200px; }
      #hero-card { width: 320px; padding: 20px; border: 2px solid #2563eb; background: #eff6ff; margin-top: 40px; }
    </style>
  </head>
  <body>
    <div id="hero-card">
      <h2>Monthly Active Users</h2>
      <p>48,200 active accounts</p>
    </div>
  </body>
</html>`;

    const artifact = await createArtifact(context.request, {
      title: 'Sandboxed KPI Card',
      type: 'text/html',
      content: html,
    });

    await page.goto(`/a/${artifact.slug}`);
    const frameLocator = page.frameLocator('[data-testid="artifact-frame"]');
    await expect(frameLocator.locator('#hero-card')).toBeVisible();

    const iframeEl = page.getByTestId('artifact-frame');
    await expect(iframeEl).toHaveAttribute('sandbox', 'allow-scripts');

    const cardBox = await frameLocator.locator('#hero-card').boundingBox();
    expect(cardBox).not.toBeNull();

    // Draw a box around the card inside the sandboxed iframe.
    await page.getByTestId('toolbar-annotate-button').click();
    await dragBox(
      page,
      { x: cardBox!.x + 8, y: cardBox!.y + 8 },
      { x: cardBox!.x + cardBox!.width - 8, y: cardBox!.y + cardBox!.height - 8 },
    );

    const composer = page.getByTestId('region-inline-composer');
    await expect(composer).toBeVisible();
    await expect(page.getByTestId('region-composer-anchor')).toContainText('Monthly Active Users');

    const secretCommentBody = 'PRIVATE_COMMENT_BODY_NEVER_IN_IFRAME';
    await page.getByTestId('region-composer-input').fill(secretCommentBody);
    await page.getByTestId('region-composer-submit').click();
    await expect(composer).toHaveCount(0);

    // Open Comments rail to reveal host-rendered region overlay over the iframe.
    await page.getByTestId('toolbar-comments-button').click();
    await expect(page.getByText(secretCommentBody)).toBeVisible();

    const overlay = page.locator('[data-region-comment-id]').first();
    await expect(overlay).toBeVisible();
    const initialOverlayBox = await overlay.boundingBox();
    expect(initialOverlayBox).not.toBeNull();

    // Scroll inside the sandboxed iframe: the host overlay must track upward with the card!
    await frameLocator.locator('body').evaluate(() => {
      window.scrollTo(0, 80);
    });
    await expect
      .poll(async () => {
        const moved = await overlay.boundingBox();
        return moved ? Math.round(initialOverlayBox!.y - moved.y) : 0;
      })
      .toBeGreaterThanOrEqual(60);

    // AC-8 security invariant: neither comment body nor author email may ever appear inside the iframe DOM.
    const iframeMarkup = await frameLocator.locator('html').evaluate((el) => el.outerHTML);
    expect(iframeMarkup).not.toContain(secretCommentBody);
    expect(iframeMarkup).not.toContain('region-html@example.com');

    await context.close();
  });

  test('Slides & SVG: slide-scoped region jumps across slides, and public links hide all region UI (CO-3)', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    await signIn(context, 'region-slides@example.com');

    const slides = await createArtifact(context.request, {
      title: 'Board Deck',
      type: 'application/vnd.curio.slides',
      content: '# Title Slide\n\nWelcome\n\n---\n\n# Revenue Slide\n\nQ4 ARR reached $4.2M.\n',
    });

    await page.goto(`/a/${slides.slug}`);
    await expect(page.getByTestId('slides-reader-counter')).toContainText('1 / 2');

    // Navigate to slide 2 and draw a region comment on it.
    await page.getByRole('button', { name: 'Next slide' }).click();
    await expect(page.getByTestId('slides-reader-counter')).toContainText('2 / 2');

    const slideEl = page.locator('.curio-slide-sizer').first();
    const slideBox = await slideEl.boundingBox();
    expect(slideBox).not.toBeNull();

    await page.getByTestId('toolbar-annotate-button').click();
    await dragBox(
      page,
      { x: slideBox!.x + slideBox!.width * 0.15, y: slideBox!.y + slideBox!.height * 0.2 },
      { x: slideBox!.x + slideBox!.width * 0.65, y: slideBox!.y + slideBox!.height * 0.6 },
    );

    await expect(page.getByTestId('region-composer-anchor')).toContainText('slide 2');
    await page.getByTestId('region-composer-input').fill('Highlight $4.2M in bold');
    await page.getByTestId('region-composer-submit').click();

    await page.getByTestId('toolbar-comments-button').click();
    await expect(page.locator('[data-region-comment-id]')).toHaveCount(1);

    // Switching back to slide 1 hides slide 2's overlay; clicking the anchor chip jumps back to slide 2.
    await page.getByRole('button', { name: 'Previous slide' }).click();
    await expect(page.getByTestId('slides-reader-counter')).toContainText('1 / 2');
    await expect(page.locator('[data-region-comment-id]')).toHaveCount(0);

    await page.getByTestId('comment-anchor').first().click();
    await expect(page.getByTestId('slides-reader-counter')).toContainText('2 / 2');
    await expect(page.locator('[data-region-comment-id]')).toHaveCount(1);

    // SVG artifact + CO-3 public link isolation: enabling a public link hides annotate controls & overlays.
    const svgArtifact = await createArtifact(context.request, {
      title: 'System Diagram',
      type: 'image/svg+xml',
      content:
        '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="240" viewBox="0 0 400 240"><rect x="20" y="20" width="360" height="200" fill="#dbeafe" stroke="#2563eb" stroke-width="4"/></svg>',
    });

    await page.goto(`/a/${svgArtifact.slug}`);
    const svgImg = page.locator('[data-testid="svg-viewer"] img');
    await expect(svgImg).toBeVisible();
    const imgBox = await svgImg.boundingBox();
    expect(imgBox).not.toBeNull();

    await page.getByTestId('toolbar-annotate-button').click();
    await dragBox(
      page,
      { x: imgBox!.x + 20, y: imgBox!.y + 20 },
      { x: imgBox!.x + imgBox!.width - 20, y: imgBox!.y + imgBox!.height - 20 },
    );
    await page.getByTestId('region-composer-input').fill('Add service labels inside the box');
    await page.getByTestId('region-composer-submit').click();
    await expect(page.getByTestId('toolbar-annotations-toggle')).toBeVisible();

    // Enable public link -> comments & region annotation controls/overlays must vanish (CO-3).
    const pubRes = await context.request.post(`/api/v1/artifacts/${svgArtifact.slug}/public`, {
      data: { public: true },
      headers: { origin: APP_ORIGIN },
    });
    expect(pubRes.ok()).toBe(true);

    await page.reload();
    await expect(page.getByTestId('toolbar-annotate-button')).toHaveCount(0);
    await expect(page.getByTestId('toolbar-annotations-toggle')).toHaveCount(0);
    await expect(page.locator('[data-region-comment-id]')).toHaveCount(0);

    await context.close();
  });
});

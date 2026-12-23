import { expect, test } from '@playwright/test';
import { createArtifact, signIn } from './helpers';

test.describe('UI checklist regression fixes (#2, #5, #6, #7, #8, #9, #10, #11)', () => {
  test('#2 Inbox (reached from the retired /confirmations bookmark) shows only the error alert with Retry on fetch error, then recovers', async ({
    page,
    context,
  }) => {
    await signIn(context, 'inbox-err@example.com');

    let shouldFail = true;
    await page.route(/\/api\/v1\/inbox(\?|$)/, async (route) => {
      if (shouldFail) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'internal_error', message: 'Backend temporarily unavailable.' }),
        });
        return;
      }
      await route.continue();
    });

    // The old list URL is a bookmark that now lands on the Inbox (history replacement).
    await page.goto('/confirmations');
    await expect(page).toHaveURL(/\/inbox$/);
    const alert = page.getByRole('alert');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('Backend temporarily unavailable.');
    await expect(page.getByTestId('empty-state')).toHaveCount(0);
    await expect(page.getByText('Nothing is waiting for you')).toHaveCount(0);

    // Retry loads the real (empty) inbox; the empty state appears only once nothing failed.
    shouldFail = false;
    await alert.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByTestId('empty-state')).toBeVisible();
    await expect(page.getByTestId('empty-state')).toContainText('Nothing is waiting for you');
  });

  test('#5 AdminPage displays accurate MAX_VERSIONS_PER_ARTIFACT hint', async ({ page, context }) => {
    await signIn(context, 'operator@example.com');
    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: 'Operator panel' })).toBeVisible();
    await expect(page.getByText('0 = default (25 rolling versions per artifact; ceiling 100)')).toBeVisible();
    await expect(page.getByText('0 = unlimited')).toHaveCount(0);
  });

  test('#6 NewArtifactModal requires a non-empty trimmed title instead of substituting Untitled', async ({
    page,
    context,
  }) => {
    await signIn(context, 'new-title-req@example.com');
    await page.goto('/');
    await page.getByRole('button', { name: 'New artifact' }).first().click();

    await page.getByLabel('Title', { exact: true }).fill('   ');
    await page.getByRole('button', { name: 'Create artifact' }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('Title is required.');
    await expect(page).toHaveURL(/\/$/);

    await page.getByLabel('Title', { exact: true }).fill('Explicitly Titled');
    await page.getByRole('button', { name: 'Create artifact' }).click();
    await expect(page).toHaveURL(/\/a\/[a-z0-9-]+/);
    await expect(page.locator('h1').first()).toHaveText('Explicitly Titled');
  });

  test('#10 NewArtifactModal can create JSON, Slides, Excalidraw, and React (TSX) presets', async ({
    page,
    context,
  }) => {
    await signIn(context, 'new-presets@example.com');

    const presets: { button: string; title: string; assertion: () => Promise<void> }[] = [
      {
        button: 'JSON',
        title: 'Preset JSON Doc',
        assertion: async () => {
          await expect(page.locator('h1').first()).toHaveText('Preset JSON Doc');
        },
      },
      {
        button: 'Slides',
        title: 'Preset Slide Deck',
        assertion: async () => {
          await expect(page.locator('h1').first()).toHaveText('Preset Slide Deck');
          await expect(page.getByTestId('slides-reader-counter')).toHaveText('1 / 2');
        },
      },
      {
        button: 'Excalidraw',
        title: 'Preset Excalidraw Scene',
        assertion: async () => {
          await expect(page.locator('h1').first()).toHaveText('Preset Excalidraw Scene');
        },
      },
      {
        button: 'React (TSX)',
        title: 'Preset React App',
        assertion: async () => {
          await expect(page.locator('h1').first()).toHaveText('Preset React App');
          await expect(page.getByTestId('artifact-frame')).toBeVisible();
        },
      },
    ];

    for (const preset of presets) {
      await page.goto('/');
      await page.getByRole('button', { name: 'New artifact' }).first().click();
      await page.getByRole('button', { name: preset.button, exact: true }).click();
      await page.getByLabel('Title').fill(preset.title);
      await page.getByRole('button', { name: 'Create artifact' }).click();
      await expect(page).toHaveURL(/\/a\/[a-z0-9-]+/);
      await preset.assertion();
    }
  });

  test('#7, #8, #11 BoardViewer validates curio:// links, renders @mention chips safely, and supports quick priority + tags', async ({
    page,
    context,
  }) => {
    await signIn(context, 'board-fixes@example.com');

    const target = await createArtifact(context.request, {
      title: 'Target Spec',
      type: 'text/markdown',
      content: '# Target Spec\n',
    });

    const board = await createArtifact(context.request, {
      title: 'Checklist Board',
      type: 'application/vnd.curio.board+json',
      content: JSON.stringify(
        {
          version: 1,
          columns: [
            { id: 'todo', title: 'To Do' },
            { id: 'done', title: 'Done' },
          ],
          cards: [
            {
              id: 'card-1',
              column_id: 'todo',
              title: 'Verify links & mentions',
              links: [],
            },
          ],
        },
        null,
        2,
      ),
    });

    await page.goto(`/a/${board.slug}`);

    // #11: Quick "Add card" with Priority and Tags in one step.
    await page.getByTestId('board-add-card-todo').click();
    await page.getByTestId('board-new-card-title-todo').fill('Quick prioritized card');
    await page.getByTestId('board-new-card-priority-todo').click();
    await page.getByRole('menuitem', { name: 'High' }).click();
    await page.getByTestId('board-new-card-tags-todo').fill('security, docs');
    await page.getByTestId('board-new-card-submit').click();

    const newCard = page.locator('[data-testid^="board-card-"]', { hasText: 'Quick prioritized card' });
    await expect(newCard).toBeVisible();
    await expect(newCard).toContainText('high');
    await expect(newCard).toContainText('#security');
    await expect(newCard).toContainText('#docs');

    await expect(page.getByTestId('board-save-status')).toHaveText('Saved');
    await page.reload();
    const reloadedCard = page.locator('[data-testid^="board-card-"]', { hasText: 'Quick prioritized card' });
    await expect(reloadedCard).toContainText('high');
    await expect(reloadedCard).toContainText('#security');
    await expect(reloadedCard).toContainText('#docs');

    // #7: Linked artifact existence validation + #8: @mention chips in card comments.
    await page.getByTestId('board-card-card-1').click();
    const drawer = page.getByTestId('board-card-drawer');
    await expect(drawer).toBeVisible();

    await page.getByTestId('board-add-link-input').fill('curio://does-not-exist-anywhere');
    await page.getByTestId('board-add-link-submit').click();
    await expect(drawer).toContainText('Artifact not found or you do not have access to it.');
    await expect(drawer.getByRole('link', { name: 'curio://does-not-exist-anywhere' })).toHaveCount(0);

    await page.getByTestId('board-add-link-input').fill('/a/does-not-exist-anywhere');
    await page.getByTestId('board-add-link-submit').click();
    await expect(drawer).toContainText('Artifact not found or you do not have access to it.');

    await page.getByTestId('board-add-link-input').fill(`curio://${target.slug}`);
    await page.getByTestId('board-add-link-submit').click();
    await expect(drawer.getByRole('link', { name: `curio://${target.slug}` })).toBeVisible();

    await page.getByTestId('board-add-link-input').fill('https://example.com/spec');
    await page.getByTestId('board-add-link-submit').click();
    await expect(drawer.getByRole('link', { name: 'https://example.com/spec' })).toBeVisible();

    // #8: @mention chips (React elements, no raw HTML injection, email addresses ignored).
    await page
      .getByTestId('board-card-comment-input')
      .fill('Ping @pi-sec and someone@example.com <img src=x onerror=alert(1)>');
    await page.getByRole('button', { name: 'Post comment' }).click();

    const chips = drawer.getByTestId('board-mention-chip');
    await expect(chips).toHaveCount(1);
    await expect(chips.first()).toHaveText('@pi-sec');
    await expect(drawer.locator('img')).toHaveCount(0);
    await expect(drawer).toContainText('<img src=x onerror=alert(1)>');
  });

  test('#9 rail theme switcher offers all 4 themes (system -> light -> dark -> high-contrast) and collapses cleanly', async ({
    page,
    context,
  }) => {
    await signIn(context, 'theme-cycle@example.com');
    await page.goto('/settings');
    await page.evaluate(() => window.localStorage.setItem('curio:theme', 'system'));
    await page.reload();

    // The four-way choice lives directly at the bottom of the navigation rail above the account block.
    const switcher = page.getByTestId('nav-theme-switcher');
    await expect(switcher).toBeVisible();
    await expect(page.getByTestId('nav-theme-label')).toHaveText('System · Light');
    await expect(page.getByTestId('theme-option-system')).toHaveAttribute('aria-pressed', 'true');

    // Confirm the Theme submenu was removed from the account dropdown.
    await page.getByTestId('nav-account').click();
    await expect(page.getByRole('menuitem', { name: /Theme/ })).toHaveCount(0);
    await page.keyboard.press('Escape');

    await page.getByTestId('theme-option-light').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.getByTestId('nav-theme-label')).toHaveText('Light');
    await expect(page.getByTestId('theme-option-light')).toHaveAttribute('aria-pressed', 'true');

    await page.getByTestId('theme-option-dark').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByTestId('nav-theme-label')).toHaveText('Dark');
    await expect(page.getByTestId('theme-option-dark')).toHaveAttribute('aria-pressed', 'true');

    await page.getByTestId('theme-option-high-contrast').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'high-contrast');
    await expect(page.getByTestId('nav-theme-label')).toHaveText('High contrast');
    await expect(page.getByTestId('theme-option-high-contrast')).toHaveAttribute('aria-pressed', 'true');

    await page.getByTestId('theme-option-system').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.getByTestId('theme-option-system')).toHaveAttribute('aria-pressed', 'true');

    // Collapsing the desktop rail replaces the segmented bar with a single cycle icon button.
    await page.getByTestId('nav-collapse-toggle').click();
    await expect(switcher).toHaveCount(0);
    const cycleBtn = page.getByTestId('theme-cycle-button');
    await expect(cycleBtn).toBeVisible();
    await cycleBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await cycleBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.getByTestId('nav-collapse-toggle').click();
    await expect(switcher).toBeVisible();

    // Verify switcher sits cleanly above the account row and fits within the rail at 1024px (176px rail).
    await page.setViewportSize({ width: 1024, height: 768 });
    const [accountBox, switcherBox, railBox] = await Promise.all([
      page.getByTestId('nav-account').boundingBox(),
      switcher.boundingBox(),
      page.getByTestId('primary-nav-rail').boundingBox(),
    ]);
    expect(accountBox && switcherBox && railBox).toBeTruthy();
    expect(accountBox!.y).toBeGreaterThanOrEqual(switcherBox!.y + switcherBox!.height);
    expect(switcherBox!.x + switcherBox!.width).toBeLessThanOrEqual(railBox!.x + railBox!.width);

    // Mobile (< 900px) renders the same 4-way switcher at the bottom of the slide-out drawer.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Open navigation menu' }).click();
    const drawer = page.getByRole('dialog');
    await expect(drawer.getByTestId('nav-theme-switcher')).toBeVisible();
    await drawer.getByTestId('theme-option-light').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(drawer.getByTestId('nav-theme-label')).toHaveText('Light');
  });
});

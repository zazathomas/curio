import { expect, test } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

test.describe('UI checklist regression fixes (#2, #5, #6, #7, #8, #9, #10, #11, #12)', () => {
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
    await expect(page.getByText('0 = default (5 rolling versions per artifact; ceiling 20)')).toBeVisible();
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

  test('#9 user-menu theme picker offers all 4 themes (system -> light -> dark -> high-contrast)', async ({
    page,
    context,
  }) => {
    await signIn(context, 'theme-cycle@example.com');
    await page.goto('/settings');
    await page.evaluate(() => window.localStorage.setItem('curio:theme', 'system'));
    await page.reload();

    // The four-way choice lives in the rail user menu (the old header cycle button is gone).
    const openTheme = async (): Promise<void> => {
      await page.getByTestId('nav-account').click();
      await page.getByTestId('theme-cycle-button').click();
    };
    await openTheme();
    const trigger = page.getByTestId('theme-cycle-button');
    await expect(trigger).toHaveAttribute('aria-label', 'Switch theme (current: System)');
    await expect(page.getByTestId('theme-option-system')).toBeChecked();

    await page.getByTestId('theme-option-light').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    await openTheme();
    await expect(page.getByTestId('theme-cycle-button')).toHaveAttribute('aria-label', 'Switch theme (current: Light)');
    await expect(page.getByTestId('theme-option-light')).toBeChecked();
    await page.getByTestId('theme-option-dark').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await openTheme();
    await page.getByTestId('theme-option-high-contrast').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'high-contrast');

    await openTheme();
    await expect(page.getByTestId('theme-option-high-contrast')).toBeChecked();
    await page.getByTestId('theme-option-system').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await openTheme();
    await expect(page.getByTestId('theme-option-system')).toBeChecked();
  });

  test('#12b SettingsPage hides revoked sessions from the Active sessions list', async ({ page, context }) => {
    await signIn(context, 'sessions-list@example.com');
    await page.goto('/settings');
    const list = page.getByTestId('active-sessions-list');
    const rows = list.getByTestId('active-session-row');
    await expect(rows).toHaveCount(1);
    await expect(list).toContainText('This device');

    // A second real session for the same user appears, then disappears once revoked via the API.
    const second = await context.request.post('/auth/local-login', { data: { email: 'sessions-list@example.com' } });
    expect(second.status()).toBe(200);
    const cookies = (await context.cookies()).filter((cookie) => cookie.name === 'curio_session');
    expect(cookies.length).toBeGreaterThan(0);
    await page.reload();
    await expect(rows).toHaveCount(2);

    // Identify each row by its own text rather than by position: the browser's session is the one
    // marked "This device", the API-created session carries its own user agent.
    const current = rows.filter({ hasText: 'This device' });
    await expect(current).toHaveCount(1);
    const other = (await (await context.request.get('/api/v1/sessions')).json()).sessions.find(
      (session: { current: boolean }) => !session.current,
    ) as { id: string; user_agent: string | null };
    const otherLabel = other.user_agent ?? 'Unknown device';
    const otherRow = rows.filter({ hasText: otherLabel });
    await expect(otherRow).toHaveCount(1);
    await expect(otherRow).not.toContainText('This device');

    const revoked = await context.request.delete(`/api/v1/sessions/${other.id}`);
    expect(revoked.status()).toBe(200);
    await page.reload();
    // Exactly the current session survives: the row with the current-session indicator is still
    // listed and the revoked one is gone, whatever order the server returns them in.
    await expect(rows).toHaveCount(1);
    await expect(current).toHaveCount(1);
    await expect(current).toContainText('This device');
    await expect(list).not.toContainText(otherLabel);
    await expect(list).not.toContainText(/revoked|expired/i);

    // Revoking the current session through the dialog signs out; the list is never stuck on a dead row.
    await current.getByRole('button', { name: 'Revoke' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('This is your current session');
  });

  test('#12 SettingsPage hides expired tokens and supports inline-confirmed bulk Revoke all', async ({
    page,
    context,
  }) => {
    await signIn(context, 'tokens-bulk@example.com');

    // Create two real active tokens via API.
    const t1 = await context.request.post('/api/v1/tokens', {
      data: { name: 'active-token-one', scopes: ['curio:read'] },
      headers: { origin: APP_ORIGIN },
    });
    expect(t1.status()).toBe(201);
    const t2 = await context.request.post('/api/v1/tokens', {
      data: { name: 'active-token-two', scopes: ['curio:read'] },
      headers: { origin: APP_ORIGIN },
    });
    expect(t2.status()).toBe(201);

    // First verify expired tokens are filtered out from the visible list.
    let interceptOnce = true;
    await page.route('**/api/v1/tokens', async (route) => {
      if (interceptOnce && route.request().method() === 'GET') {
        interceptOnce = false;
        const response = await route.fetch();
        const json = (await response.json()) as { tokens: Record<string, unknown>[] };
        json.tokens.push({
          id: 'expired-mock-id',
          name: 'expired-token-hidden',
          prefix: 'deadbeef',
          scopes: ['curio:read'],
          created_at: Date.now() - 120_000,
          last_used_at: null,
          expires_at: Date.now() - 10_000,
          revoked_at: null,
        });
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) });
        return;
      }
      await route.continue();
    });

    await page.goto('/settings');
    const tokenList = page.getByTestId('active-tokens-list');
    await expect(tokenList).toContainText('active-token-one');
    await expect(tokenList).toContainText('active-token-two');
    await expect(tokenList).not.toContainText('expired-token-hidden');

    // Bulk revoke with inline confirmation (no window.confirm).
    let dialogSeen = false;
    page.on('dialog', () => {
      dialogSeen = true;
    });

    await page.getByTestId('revoke-all-tokens-trigger').click();
    await expect(page.getByTestId('revoke-all-tokens-confirm')).toBeVisible();
    await expect(page.getByTestId('revoke-all-tokens-confirm')).toContainText('Revoke all 2 active tokens?');
    await page.getByTestId('revoke-all-tokens-confirm-btn').click();

    await expect(tokenList).toContainText('No active API tokens.');
    await expect(page.getByTestId('revoke-all-tokens-trigger')).toHaveCount(0);
    expect(dialogSeen).toBe(false);

    // Verify both tokens are truly revoked on the server.
    const check = await context.request.get(`${APP_ORIGIN}/api/v1/tokens`);
    const body = (await check.json()) as { tokens: { revoked_at: number | null }[] };
    expect(body.tokens.every((t) => t.revoked_at !== null)).toBe(true);
  });
});

import { expect, test } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/** Description of `card-sec` in `INITIAL_BOARD`; several drafts below revert to it. */
const CARD_SEC_DESCRIPTION = 'Verify connect-src none and SRI hashes.';

const INITIAL_BOARD = JSON.stringify(
  {
    version: 1,
    columns: [
      { id: 'todo', title: 'To Do' },
      { id: 'in_progress', title: 'In Progress' },
      { id: 'in_review', title: 'In Review' },
      { id: 'done', title: 'Done' },
    ],
    cards: [
      {
        id: 'card-epic',
        column_id: 'todo',
        type: 'epic',
        title: 'Security Hardening Q3',
        priority: 'high',
      },
      {
        id: 'card-sec',
        column_id: 'todo',
        type: 'task',
        parent_id: 'card-epic',
        title: 'Audit render CSP',
        description: CARD_SEC_DESCRIPTION,
        assignee: '@pi-sec',
        priority: 'high',
        tags: ['security'],
        links: [],
      },
      {
        id: 'card-ui',
        column_id: 'in_progress',
        title: 'Polish mobile nav',
        assignee: 'alice@example.com',
        priority: 'low',
        tags: ['ui'],
      },
    ],
  },
  null,
  2,
);

test.describe('Task board artifact (application/vnd.curio.board+json)', () => {
  test('supports Kanban & List views, assignee/priority filters, card drawer, Send card to agent, and Edit mode', async ({
    page,
    context,
  }) => {
    await signIn(context, 'board-e2e@example.com');
    const board = await createArtifact(context.request, {
      title: 'Q3 Security Sprint',
      type: 'application/vnd.curio.board+json',
      content: INITIAL_BOARD,
    });

    await page.goto(`/a/${board.slug}`);
    await expect(page.getByTestId('board-kanban-view')).toBeVisible();
    await expect(page.getByTestId('board-card-card-sec')).toContainText('Audit render CSP');
    await expect(page.getByTestId('board-card-card-sec')).toContainText('@pi-sec');

    // Filter to Agents (@) only -> hides human-assigned card.
    await page.getByTestId('board-assignee-filter').click();
    await page.getByRole('menuitem', { name: 'Agents (@)' }).click();
    await expect(page.getByTestId('board-card-card-sec')).toBeVisible();
    await expect(page.getByTestId('board-card-card-ui')).toBeHidden();
    await page.getByTestId('board-assignee-filter').click();
    await page.getByRole('menuitem', { name: 'All assignees' }).click();

    // Switch to List view and back to Kanban.
    await page.getByTestId('board-view-list').click();
    await expect(page.getByTestId('board-list-view')).toBeVisible();
    await expect(page.getByTestId('board-list-row-card-sec')).toContainText('Audit render CSP');
    await page.getByTestId('board-view-kanban').click();

    // Filter by type -> Epic only.
    await page.getByTestId('board-type-filter').click();
    await page.getByRole('menuitem', { name: 'Epic', exact: true }).click();
    await expect(page.getByTestId('board-card-card-epic')).toBeVisible();
    await expect(page.getByTestId('board-card-card-sec')).toBeHidden();
    await page.getByTestId('board-type-filter').click();
    await page.getByRole('menuitem', { name: 'All types' }).click();

    // Open card drawer: title should not open straight into edit input; add a subtask, click "Send card to agent", and reply in-thread.
    await page.getByTestId('board-card-card-sec').click();
    await expect(page.getByTestId('board-card-drawer')).toBeVisible();
    await expect(page.getByTestId('board-card-title-input')).toHaveCount(0);
    await expect(page.getByTestId('board-card-title-button')).toBeVisible();
    await page.getByTestId('board-add-child-input').fill('Check script-src hashes');
    await page.getByTestId('board-add-child-submit').click();
    await expect(page.getByTestId('board-card-drawer')).toContainText('Check script-src hashes');

    await page.getByTestId('board-send-card-to-agent').click();
    await expect(page.getByTestId('board-card-drawer')).toContainText('@pi-sec Please work on card');
    await expect(page.getByTestId('board-card-drawer')).toContainText('sent to agent');

    // Reply in-thread (back-and-forth with agent on the same thread root).
    const replyTrigger = page.locator('[data-testid^="board-reply-trigger-"]').first();
    await replyTrigger.click();
    const replyInput = page.locator('[data-testid^="board-reply-input-"]').first();
    await replyInput.fill('@pi-sec Also double-check frame-ancestors.');
    await page.locator('[data-testid^="board-reply-send-agent-"]').first().click();
    await expect(page.getByTestId('board-card-drawer')).toContainText('Also double-check frame-ancestors.');
    await page.getByRole('button', { name: 'Close card' }).click();

    // Direct instant editing (no modal Edit -> Save dance): add a card and verify it persists across reload.
    await page.getByTestId('board-add-card-todo').click();
    await page.getByTestId('board-new-card-title-todo').fill('Write deployment runbook');
    await page.getByTestId('board-new-card-assignee-todo').fill('@pi-docs');
    await page.getByTestId('board-new-card-submit').click();
    await expect(page.getByTestId('board-kanban-view').getByText('Write deployment runbook')).toBeVisible();
    // Drag card-sec into the Done column and confirm both the new card and drag move persist across reload.
    await page.getByTestId('board-card-card-sec').dragTo(page.getByTestId('board-column-done'));
    await expect(page.getByTestId('board-column-done').getByTestId('board-card-card-sec')).toBeVisible();

    // Wait for debounced auto-save, then reload to confirm persistence.
    await expect(page.getByTestId('board-save-status')).toHaveText('Saved');
    await page.reload();
    await expect(page.getByTestId('board-kanban-view').getByText('Write deployment runbook')).toBeVisible();
    await expect(page.getByTestId('board-column-done').getByTestId('board-card-card-sec')).toBeVisible();
  });

  test('renders historical board versions (/v/1) strictly read-only without mutating live HEAD', async ({
    page,
    context,
  }) => {
    await signIn(context, 'board-history@example.com');
    const board = await createArtifact(context.request, {
      title: 'Sprint History Board',
      type: 'application/vnd.curio.board+json',
      content: INITIAL_BOARD,
    });

    // Publish v2 via API so v1 becomes a historical snapshot.
    const v2Board = JSON.parse(INITIAL_BOARD) as {
      version: 1;
      columns: { id: string; title: string }[];
      cards: { id: string; column_id: string; title: string }[];
    };
    v2Board.cards.push({
      id: 'card-v2',
      column_id: 'done',
      title: 'Shipped in v2',
    });
    const putRes = await context.request.put(`/api/v1/artifacts/${board.slug}`, {
      data: {
        content: JSON.stringify(v2Board, null, 2),
        parent_version: 1,
        change_note: 'Add v2 card',
      },
      headers: { origin: APP_ORIGIN },
    });
    expect(putRes.ok(), await putRes.text()).toBeTruthy();

    // Open historical v1 snapshot.
    await page.goto(`/a/${board.slug}/v/1`);
    await expect(page.getByTestId('historical-version-banner')).toBeVisible();
    await expect(page.getByTestId('historical-version-banner')).toContainText('v1');
    await expect(page.getByTestId('board-card-card-sec')).toBeVisible();
    await expect(page.getByTestId('board-card-card-v2')).toHaveCount(0);

    // Inline add-card controls are hidden in read-only historical view.
    await expect(page.getByTestId('board-add-card-todo')).toHaveCount(0);

    // Open card drawer and verify all editing controls are disabled/absent.
    await page.getByTestId('board-card-card-sec').click();
    await expect(page.getByTestId('board-card-drawer')).toBeVisible();
    await expect(page.getByTestId('board-card-title-input')).toHaveCount(0);
    await expect(page.getByTestId('board-card-type-select')).toBeDisabled();
    await expect(page.getByTestId('board-delete-card-trigger')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close card' }).click();

    // Jump to latest and verify live v2 is untouched and editable.
    await page.getByRole('link', { name: 'Jump to latest' }).click();
    await expect(page.getByTestId('board-card-card-v2')).toBeVisible();
    await expect(page.getByTestId('board-add-card-todo')).toBeVisible();
  });

  test('opens cards via keyboard Enter and resets drawer state when switching cards', async ({
    page,
    context,
  }) => {
    await signIn(context, 'board-kbd@example.com');
    const board = await createArtifact(context.request, {
      title: 'Keyboard & Drawer Reset Board',
      type: 'application/vnd.curio.board+json',
      content: INITIAL_BOARD,
    });

    await page.goto(`/a/${board.slug}`);
    await expect(page.getByTestId('board-kanban-view')).toBeVisible();

    // Focus epic card and open with Enter key.
    const epicCard = page.getByTestId('board-card-card-epic');
    await epicCard.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('board-card-drawer')).toBeVisible();
    await expect(page.getByTestId('board-card-title-button')).toHaveText('Security Hardening Q3');
    await expect(page.getByTestId('board-card-title-input')).toHaveCount(0);

    // Arm delete confirmation and type a draft comment on the epic card.
    await page.getByTestId('board-delete-card-trigger').click();
    await expect(page.getByTestId('board-confirm-delete')).toBeVisible();
    await page.getByTestId('board-card-comment-input').fill('Draft comment on epic');

    // Switch to child card directly from inside the drawer (must not auto-open title edit input).
    await page.getByTestId('board-child-item-card-sec').click();
    await expect(page.getByTestId('board-card-title-button')).toHaveText('Audit render CSP');
    await expect(page.getByTestId('board-card-title-input')).toHaveCount(0);

    // Local drawer state from the previous card must be cleanly reset.
    await expect(page.getByTestId('board-confirm-delete')).toHaveCount(0);
    await expect(page.getByTestId('board-delete-card-trigger')).toBeVisible();
    await expect(page.getByTestId('board-card-comment-input')).toHaveValue('');

    // Parent jump button navigates back up to the epic card (still not in title edit mode).
    await page.getByTestId('board-parent-jump').click();
    await expect(page.getByTestId('board-card-title-button')).toHaveText('Security Hardening Q3');
    await expect(page.getByTestId('board-card-title-input')).toHaveCount(0);
  });

  test('tag edits persist across reload and invalid card links are rejected', async ({ page, context }) => {
    await signIn(context, 'board-dnd@example.com');
    const board = await createArtifact(context.request, {
      title: 'DnD Persistence Board',
      type: 'application/vnd.curio.board+json',
      content: INITIAL_BOARD,
    });

    await page.goto(`/a/${board.slug}`);
    await expect(page.getByTestId('board-kanban-view')).toBeVisible();

    // Pressing "e" on a board must not trap it in an invisible edit mode.
    await page.keyboard.press('e');

    // Add a tag in the card drawer and reject an invalid javascript: link.
    await page.getByTestId('board-card-card-ui').click();
    await page.getByTestId('board-add-tag-input').fill('mobile');
    await page.getByTestId('board-add-tag-submit').click();
    await expect(page.getByTestId('board-card-drawer')).toContainText('#mobile');

    await page.getByTestId('board-add-link-input').fill('javascript:alert(1)');
    await page.getByTestId('board-add-link-submit').click();
    await expect(page.getByTestId('board-card-drawer')).toContainText('Only curio://<slug>');
    await page.getByRole('button', { name: 'Close card' }).click();

    // Wait for the tag edit to save, then reload and confirm it survived. (Drag persistence is
    // covered by the Kanban flow above.)
    await expect(page.getByTestId('board-save-status')).toHaveText('Saved');
    await page.reload();
    await expect(page.getByTestId('board-card-card-ui')).toContainText('#mobile');
  });

  test('each card has a dedicated URL that survives refresh, Back, and shareable links', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await signIn(context, 'board-deeplink@example.com');
    const board = await createArtifact(context.request, {
      title: 'Deep-link board',
      type: 'application/vnd.curio.board+json',
      content: INITIAL_BOARD,
    });

    await page.goto(`/a/${board.slug}`);
    await expect(page.getByTestId('board-kanban-view')).toBeVisible();
    await expect(page).not.toHaveURL(/card=/);
    const drawer = page.getByTestId('board-card-drawer');
    const title = page.getByTestId('board-card-title-button');

    // Opening a card writes ?card=<id> to the address bar (pushed, so Back closes it).
    await page.getByTestId('board-card-card-epic').click();
    await expect(drawer).toBeVisible();
    await expect(title).toHaveText('Security Hardening Q3');
    await expect(page).toHaveURL(new RegExp(`/a/${board.slug}\\?card=card-epic$`));

    // Refresh keeps the same card open instead of resetting the view.
    await page.reload();
    await expect(drawer).toBeVisible();
    await expect(title).toHaveText('Security Hardening Q3');
    await expect(page).toHaveURL(new RegExp(`/a/${board.slug}\\?card=card-epic$`));

    // The copy button puts the card's own URL on the clipboard.
    await page.getByTestId('board-card-copy-link').click();
    await expect(page.getByTestId('board-card-copy-link')).toHaveAttribute('aria-label', 'Link copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      `${APP_ORIGIN}/a/${board.slug}?card=card-epic`,
    );

    // Moving to another card from inside the drawer pushes a second history entry: the URL and
    // the drawer contents both switch to card B.
    await page.getByTestId('board-child-item-card-sec').click();
    await expect(page).toHaveURL(new RegExp(`/a/${board.slug}\\?card=card-sec$`));
    await expect(title).toHaveText('Audit render CSP');

    // Back returns to card A (its drawer reopens from the URL alone), and Back again leaves the
    // artifact with no card selected, which closes the drawer. Forward re-enters card A.
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/a/${board.slug}\\?card=card-epic$`));
    await expect(drawer).toBeVisible();
    await expect(title).toHaveText('Security Hardening Q3');
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/a/${board.slug}$`));
    await expect(drawer).toHaveCount(0);
    await page.goForward();
    await expect(page).toHaveURL(new RegExp(`/a/${board.slug}\\?card=card-epic$`));
    await expect(title).toHaveText('Security Hardening Q3');

    // Closing clears the parameter in place of the current entry.
    await page.getByRole('button', { name: 'Close card' }).click();
    await expect(drawer).toHaveCount(0);
    await expect(page).not.toHaveURL(/card=/);

    // A pasted link opens the card directly; an unknown id closes gracefully with no param left.
    await page.goto(`/a/${board.slug}?card=card-sec`);
    await expect(drawer).toContainText('Audit render CSP');
    await page.getByRole('button', { name: 'Close card' }).click();
    await expect(drawer).toHaveCount(0);
    await expect(page).not.toHaveURL(/card=/);

    await page.goto(`/a/${board.slug}?card=does-not-exist`);
    await expect(page.getByTestId('board-kanban-view')).toBeVisible();
    await expect(page.getByTestId('board-card-drawer')).toHaveCount(0);
    await expect(page).not.toHaveURL(/card=/);
  });

  test('card text edits are explicit: typing never bumps the version, Save commits exactly one, Cancel discards', async ({
    page,
    context,
  }) => {
    await page.clock.install();
    await signIn(context, 'board-explicit-edit@example.com');
    const board = await createArtifact(context.request, {
      title: 'Explicit edit board',
      type: 'application/vnd.curio.board+json',
      content: INITIAL_BOARD,
    });
    const versionOf = async (): Promise<number> =>
      (await (await context.request.get(`/api/v1/artifacts/${board.slug}`)).json()).current_version as number;
    const initialVersion = await versionOf();
    const putRequests: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'PUT') putRequests.push(request.url());
    });

    // Card editing requires the artifact page's Edit mode (same as every other board edit).
    await page.goto(`/a/${board.slug}`);
    await expect(page.getByTestId('board-kanban-view')).toBeVisible();
    await page.keyboard.press('e');
    await page.getByTestId('board-card-card-sec').click();
    const drawer = page.getByTestId('board-card-drawer');
    await expect(drawer).toBeVisible();
    // Read-only until Edit: no description textarea, assignee input disabled. In view mode the
    // description is a <p>, so no label may point at it.
    await expect(drawer.getByTestId('board-card-description')).toHaveText(CARD_SEC_DESCRIPTION);
    await expect(drawer.getByLabel('Description')).toHaveCount(0);
    await expect(drawer.getByLabel(/Assignee/)).toBeDisabled();
    await expect(drawer.getByTestId('board-card-save')).toHaveCount(0);

    // Edit mode enables the fields (the description textarea is properly labelled); typing (with
    // pauses longer than the old 600ms debounce) and blurring never writes a version.
    await drawer.getByTestId('board-card-edit').click();
    const description = drawer.getByTestId('board-card-description');
    await expect(drawer.getByLabel('Description')).toHaveValue(CARD_SEC_DESCRIPTION);
    await description.fill('');
    await description.pressSequentially('Verify ', { delay: 120 });
    // Advance past the old 600ms debounce: drafts stay local, with no save status or PUT.
    await page.clock.fastForward(900);
    await expect(drawer.getByTestId('board-card-unsaved')).toHaveText('Unsaved changes');
    await expect(page.getByTestId('board-save-status')).toHaveCount(0);
    expect(putRequests).toEqual([]);
    expect(await versionOf()).toBe(initialVersion);
    await description.pressSequentially('connect-src', { delay: 120 });
    await drawer.getByLabel(/Assignee/).click(); // blur the textarea
    await page.clock.fastForward(900);
    await expect(description).toHaveValue('Verify connect-src');
    await expect(drawer.getByTestId('board-card-unsaved')).toHaveText('Unsaved changes');
    await expect(page.getByTestId('board-save-status')).toHaveCount(0);
    expect(putRequests).toEqual([]);
    expect(await versionOf()).toBe(initialVersion);

    // Save commits all three fields in a single new version.
    await drawer.getByLabel(/Assignee/).fill('@pi-sec');
    await drawer.getByTestId('board-card-save').click();
    await expect(drawer.getByTestId('board-card-unsaved')).toHaveCount(0);
    await expect(drawer.getByTestId('board-card-edit')).toBeVisible();
    await expect.poll(versionOf).toBe(initialVersion + 1);
    const saved = JSON.parse(
      (await (await context.request.get(`/api/v1/artifacts/${board.slug}`)).json()).version.content as string,
    ) as { cards: { id: string; description: string; assignee: string | null }[] };
    expect(saved.cards.find((c) => c.id === 'card-sec')).toMatchObject({
      description: 'Verify connect-src',
      assignee: '@pi-sec',
    });

    // Cancel discards the draft without a version.
    await drawer.getByTestId('board-card-edit').click();
    await drawer.getByTestId('board-card-description').fill('throwaway text');
    await drawer.getByTestId('board-card-cancel').click();
    await expect(drawer.getByTestId('board-card-description')).toHaveText('Verify connect-src');
    expect(await versionOf()).toBe(initialVersion + 1);
  });

  test('Escape in a draft field leaves Edit mode without saving or closing; an empty title blocks Close', async ({
    page,
    context,
  }) => {
    await signIn(context, 'board-escape-edit@example.com');
    const board = await createArtifact(context.request, {
      title: 'Escape and close guard board',
      type: 'application/vnd.curio.board+json',
      content: INITIAL_BOARD,
    });
    const versionOf = async (): Promise<number> =>
      (await (await context.request.get(`/api/v1/artifacts/${board.slug}`)).json()).current_version as number;
    const initialVersion = await versionOf();

    await page.goto(`/a/${board.slug}`);
    await page.keyboard.press('e');
    await page.getByTestId('board-card-card-sec').click();
    const drawer = page.getByTestId('board-card-drawer');
    const cardUrl = new RegExp(`/a/${board.slug}\\?card=card-sec$`);
    await expect(drawer).toBeVisible();

    // Escape inside the description discards the draft. It used to save it and close the drawer.
    await drawer.getByTestId('board-card-edit').click();
    const description = drawer.getByTestId('board-card-description');
    await description.fill('Draft that Escape must throw away');
    await expect(drawer.getByTestId('board-card-unsaved')).toHaveText('Unsaved changes');
    await description.press('Escape');
    await expect(drawer).toBeVisible();
    await expect(page).toHaveURL(cardUrl);
    await expect(drawer.getByTestId('board-card-description')).toHaveText(CARD_SEC_DESCRIPTION);
    await expect(drawer.getByTestId('board-card-unsaved')).toHaveCount(0);
    await expect(drawer.getByTestId('board-card-edit')).toBeVisible();

    // The same holds for the assignee field, and for a changed title.
    await drawer.getByTestId('board-card-edit').click();
    const assignee = drawer.getByLabel(/Assignee/);
    await assignee.fill('@someone-else');
    await assignee.press('Escape');
    await expect(drawer).toBeVisible();
    await expect(assignee).toBeDisabled();
    await expect(assignee).toHaveValue('@pi-sec');
    await drawer.getByTestId('board-card-edit').click();
    const title = drawer.getByTestId('board-card-title-input');
    await title.fill('Renamed by Escape');
    await title.press('Escape');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId('board-card-title-button')).toHaveText('Audit render CSP');
    expect(await versionOf()).toBe(initialVersion);

    // Clearing the title and closing is refused: both close controls keep the drawer open on this
    // card with the inline error, instead of silently dropping the edit.
    await drawer.getByTestId('board-card-edit').click();
    await title.fill('');
    const titleError = drawer.getByRole('alert').filter({ hasText: 'Title cannot be empty.' });
    await expect(titleError).toBeVisible();
    await expect(drawer.getByTestId('board-card-save')).toBeDisabled();
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(drawer).toBeVisible();
    await expect(titleError).toHaveText('Title cannot be empty.');
    await page.getByRole('button', { name: 'Close card' }).click();
    await expect(drawer).toBeVisible();
    await expect(page).toHaveURL(cardUrl);
    await expect(titleError).toHaveText('Title cannot be empty.');
    expect(await versionOf()).toBe(initialVersion);

    // A valid title clears the error; Save commits it as the one new version, and Close works again.
    await title.fill('Audit render CSP and SRI');
    await expect(titleError).toHaveCount(0);
    await drawer.getByTestId('board-card-save').click();
    await expect(drawer.getByTestId('board-card-edit')).toBeVisible();
    await expect.poll(versionOf).toBe(initialVersion + 1);
    await expect(drawer.getByTestId('board-card-title-button')).toHaveText('Audit render CSP and SRI');
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(drawer).toHaveCount(0);
  });

  test('adding a subtask while the title and description drafts are unsaved keeps all of it', async ({
    page,
    context,
  }) => {
    await signIn(context, 'board-draft-subtask@example.com');
    const board = await createArtifact(context.request, {
      title: 'Draft plus subtask board',
      type: 'application/vnd.curio.board+json',
      content: INITIAL_BOARD,
    });
    const versionOf = async (): Promise<number> =>
      (await (await context.request.get(`/api/v1/artifacts/${board.slug}`)).json()).current_version as number;
    const latestContent = async (): Promise<string> =>
      (await (await context.request.get(`/api/v1/artifacts/${board.slug}`)).json()).version.content as string;
    const initialVersion = await versionOf();

    await page.goto(`/a/${board.slug}`);
    await page.keyboard.press('e');
    await page.getByTestId('board-card-card-sec').click();
    const drawer = page.getByTestId('board-card-drawer');
    await drawer.getByTestId('board-card-edit').click();
    const nextDescription = 'Verify connect-src none, and the SRI hash on every script tag.';
    const nextTitle = 'Audit render CSP and SRI';
    await drawer.getByTestId('board-card-description').fill(nextDescription);
    await drawer.getByTestId('board-card-title-input').fill(nextTitle);
    await expect(drawer.getByTestId('board-card-unsaved')).toHaveText('Unsaved changes');

    // Adding a subtask from the same drawer flushes the pending drafts first, so the new card is
    // added on top of the text edits rather than instead of them.
    await drawer.getByTestId('board-add-child-input').fill('Check script-src hashes');
    await drawer.getByTestId('board-add-child-submit').click();
    const subtask = drawer.getByRole('button', { name: /Check script-src hashes/ });
    await expect(subtask).toBeVisible();
    await expect(subtask).toContainText('SUBTASK');
    await expect(drawer.getByTestId('board-card-unsaved')).toHaveCount(0);
    await expect(drawer.getByTestId('board-card-title-input')).toHaveValue(nextTitle);
    await expect(drawer.getByTestId('board-card-description')).toHaveValue(nextDescription);

    // One version carries both edits, and it survives a reload.
    await expect(page.getByTestId('board-save-status')).toHaveText('Saved');
    expect(await versionOf()).toBe(initialVersion + 1);
    const saved = JSON.parse(await latestContent()) as {
      cards: { id: string; parent_id?: string | null; title: string; description?: string; type?: string }[];
    };
    expect(saved.cards.find((c) => c.id === 'card-sec')).toMatchObject({
      title: nextTitle,
      description: nextDescription,
    });
    expect(saved.cards.find((c) => c.parent_id === 'card-sec' && c.title === 'Check script-src hashes')).toMatchObject({
      type: 'subtask',
      column_id: 'todo',
    });
    // The open card is a deep link, so the reload reopens its drawer with the saved card.
    await page.reload();
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId('board-card-title-button')).toHaveText(nextTitle);
    await expect(drawer.getByTestId('board-card-description')).toHaveText(nextDescription);
    await expect(drawer.getByRole('button', { name: /Check script-src hashes/ })).toBeVisible();
  });

  test('reverting a draft clears "Unsaved changes", disables Save, and Enter on an unchanged title just leaves Edit mode', async ({
    page,
    context,
  }) => {
    await signIn(context, 'board-revert-draft@example.com');
    const board = await createArtifact(context.request, {
      title: 'Revert draft board',
      type: 'application/vnd.curio.board+json',
      content: INITIAL_BOARD,
    });
    const versionOf = async (): Promise<number> =>
      (await (await context.request.get(`/api/v1/artifacts/${board.slug}`)).json()).current_version as number;
    const initialVersion = await versionOf();

    await page.goto(`/a/${board.slug}`);
    await page.keyboard.press('e');
    await page.getByTestId('board-card-card-sec').click();
    const drawer = page.getByTestId('board-card-drawer');
    await drawer.getByTestId('board-card-edit').click();
    const save = drawer.getByTestId('board-card-save');
    const unsaved = drawer.getByTestId('board-card-unsaved');
    const description = drawer.getByTestId('board-card-description');
    // Nothing typed yet: no marker, Save disabled.
    await expect(unsaved).toHaveCount(0);
    await expect(save).toBeDisabled();

    // Typing marks the card dirty; reverting to the saved text clears it again.
    await description.fill('Temporary edit');
    await expect(unsaved).toHaveText('Unsaved changes');
    await expect(save).toBeEnabled();
    await description.fill(CARD_SEC_DESCRIPTION);
    await expect(unsaved).toHaveCount(0);
    await expect(save).toBeDisabled();

    // Surrounding whitespace is not a change either.
    await drawer.getByTestId('board-card-title-input').fill('  Audit render CSP  ');
    await expect(unsaved).toHaveCount(0);
    await expect(save).toBeDisabled();

    // Enter on the unchanged title leaves Edit mode without writing a version.
    await drawer.getByTestId('board-card-title-input').press('Enter');
    await expect(drawer.getByTestId('board-card-edit')).toBeVisible();
    await expect(drawer.getByTestId('board-card-save')).toHaveCount(0);
    await expect(drawer.getByTestId('board-card-title-button')).toHaveText('Audit render CSP');
    expect(await versionOf()).toBe(initialVersion);
  });

  test('a read-only viewer gets no Edit button and no draft state in the card drawer', async ({
    context,
    browser,
  }) => {
    await signIn(context, 'board-viewer-owner@example.com');
    const board = await createArtifact(context.request, {
      title: 'Viewer board',
      type: 'application/vnd.curio.board+json',
      content: INITIAL_BOARD,
    });
    const shared = await context.request.post(`/api/v1/artifacts/${board.slug}/share`, {
      data: { emails: ['board-viewer@example.com'], role: 'viewer' },
      headers: { origin: APP_ORIGIN },
    });
    expect(shared.ok(), await shared.text()).toBeTruthy();

    const viewerContext = await browser.newContext();
    const viewerPage = await viewerContext.newPage();
    await signIn(viewerContext, 'board-viewer@example.com');
    await viewerPage.goto(`/a/${board.slug}`);
    // The page's Edit shortcut does nothing for a viewer.
    await viewerPage.keyboard.press('e');
    await viewerPage.getByTestId('board-card-card-sec').click();
    const drawer = viewerPage.getByTestId('board-card-drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId('board-card-title-button')).toHaveCount(0);
    await expect(drawer.getByTestId('board-card-edit')).toHaveCount(0);
    await expect(drawer.getByTestId('board-card-title-input')).toHaveCount(0);
    await expect(drawer.getByTestId('board-card-save')).toHaveCount(0);
    await expect(drawer.getByTestId('board-card-unsaved')).toHaveCount(0);
    await expect(drawer.getByTestId('board-card-description')).toHaveText(CARD_SEC_DESCRIPTION);
    await expect(drawer.getByLabel(/Assignee/)).toBeDisabled();
    await expect(drawer.getByTestId('board-add-child-input')).toHaveCount(0);
    await expect(drawer.getByTestId('board-delete-card-trigger')).toHaveCount(0);
    await expect(drawer.getByRole('button', { name: 'Close', exact: true })).toHaveCount(0);
    // The title reads as plain text, and the viewer can still close the card.
    await expect(drawer.getByRole('heading', { name: 'Audit render CSP' })).toBeVisible();
    await viewerPage.getByRole('button', { name: 'Close card' }).click();
    await expect(drawer).toHaveCount(0);
    await viewerContext.close();
  });
});

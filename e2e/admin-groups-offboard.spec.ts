import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { createArtifact, signIn } from './helpers';

/**
 * Operator panel in a real browser: requirement codes never reach the screen, the section jump
 * nav is sticky, groups are searchable with typeahead rosters and inline feedback, destructive
 * actions go through accessible (and busy-aware) confirmations, and offboarding picks people by
 * email and clears their group memberships.
 *
 * The source-level guard (`apps/web/test/ui-prd-clean.test.ts`) keeps requirement codes out of the
 * JSX copy; `renderedPrdTags` below checks what the browser actually paints.
 */

const OPERATOR = 'operator@example.com';
/** Directory accounts, provisioned once per run and found by typing these fragments. */
const ALICE = 'alice.team@example.com';
const BOB = 'bob.owner@example.com';

/** Operator sections in document order; each id is a jump-nav target rendered on the page. */
const OPERATOR_SECTIONS = ['policies', 'offboarding', 'retention', 'groups', 'connectors', 'storage', 'audit'];

/**
 * Requirement codes (`AC-7`, `CM-8`, `RT-7`…) rendered on the page: every text node plus the
 * copy-bearing attributes (labels, titles, placeholders, alt text). Standards such as SHA-256
 * are not requirement codes, and audit rows are stored data rather than interface copy.
 */
async function renderedPrdTags(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const CODE = /(?<![\w$-])([A-Z][A-Z0-9]*)-(\d+)(?![\w-])/g;
    const STANDARDS = new Set(['SHA', 'UTF', 'ISO', 'AES', 'TLS', 'RFC', 'IEC', 'ECMA']);
    const NOT_RENDERED = 'script, style, noscript, template, [hidden], [aria-hidden="true"]';
    const AUDIT_ROWS = '[data-testid="audit-table"] tbody';
    const COPY_ATTRIBUTES = [
      'aria-label',
      'aria-description',
      'aria-placeholder',
      'aria-roledescription',
      'aria-valuetext',
      'title',
      'placeholder',
      'alt',
    ];
    const texts: string[] = [document.title];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (parent && !parent.closest(NOT_RENDERED) && !parent.closest(AUDIT_ROWS)) texts.push(node.nodeValue ?? '');
    }
    const elements = document.querySelectorAll(COPY_ATTRIBUTES.map((attribute) => `[${attribute}]`).join(','));
    for (const element of elements) {
      for (const attribute of COPY_ATTRIBUTES) {
        const value = element.getAttribute(attribute);
        if (value) texts.push(value);
      }
    }
    const tags = new Set<string>();
    for (const text of texts) {
      for (const match of text.matchAll(CODE)) {
        if (!STANDARDS.has(match[1]!)) tags.add(`${match[1]}-${match[2]}`);
      }
    }
    return [...tags].sort();
  });
}

interface ToastExpectation {
  title: string;
  description?: string;
  tone: 'info' | 'success' | 'warning' | 'danger';
}

/**
 * Asserts one toast, then empties the toast stack. A toast sits over the bottom-right corner,
 * where it could block a later click — and, once hovered, never auto-dismiss — so every flow
 * acknowledges its notifications before moving on.
 */
async function expectToast(page: Page, expected: ToastExpectation): Promise<void> {
  const toast = page
    .getByTestId('toast')
    .filter({ has: page.locator('p', { hasText: expected.title }) })
    .last();
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute('data-tone', expected.tone);
  // Warnings and failures are announced assertively; everything else politely.
  await expect(toast).toHaveAttribute(
    'role',
    expected.tone === 'danger' || expected.tone === 'warning' ? 'alert' : 'status',
  );
  await expect(toast.locator('p').first()).toHaveText(expected.title);
  if (expected.description) await expect(toast.locator('p').nth(1)).toHaveText(expected.description);
  const hide = page.getByTestId('toast').getByRole('button', { name: 'Hide notification' });
  while ((await hide.count()) > 0) await hide.first().click();
  // Park the pointer away from the toast corner so the next toast is never paused by hover.
  await page.mouse.move(0, 0);
}

/** Vertical distance between an element's top and the bottom of the sticky chrome (header + jump nav). */
function distanceBelowStickyChrome(page: Page, selector: string): Promise<number> {
  return page.evaluate((target) => {
    const element = document.querySelector(target);
    const header = document.querySelector('[data-app-header]');
    const nav = document.querySelector<HTMLElement>('[data-testid="section-jump-nav"]');
    if (!element || !header || !nav) return Number.POSITIVE_INFINITY;
    const chromeBottom = header.getBoundingClientRect().bottom + nav.offsetHeight;
    return Math.round(Math.abs(element.getBoundingClientRect().top - chromeBottom));
  }, selector);
}

interface CreatedGroup {
  id: string;
  /** The group's card, located by id so an inline rename keeps the locator valid. */
  card: Locator;
}

/** Create a group through the form; resolves once its card is on screen. */
async function createGroup(
  page: Page,
  manager: Locator,
  name: string,
  source: 'local' | 'oidc' = 'local',
): Promise<CreatedGroup> {
  await manager.getByTestId('group-name-input').fill(name);
  await manager.getByTestId('group-source-select').selectOption(source);
  await manager.getByTestId('group-create-submit').click();
  await expect(manager.getByTestId('group-create-notice')).toHaveText(`Group "${name}" created.`);
  const named = manager.locator(`[data-testid="group-card"]:has([data-testid="group-name"]:text-is(${JSON.stringify(name)}))`);
  await expect(named).toHaveCount(1);
  const id = ((await named.getByTestId('group-id').textContent()) ?? '').trim();
  await expectToast(page, { title: 'Group created', description: `"${name}" is ready for members.`, tone: 'success' });
  return { id, card: manager.locator(`[data-testid="group-card"]:has([data-testid="group-id"]:text-is(${JSON.stringify(id)}))`) };
}

/** Sign in as the operator and wait for the panel to replace its loading skeleton. */
async function openOperatorPanel(page: Page): Promise<Locator> {
  await signIn(page.context(), OPERATOR);
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: 'Operator panel' })).toBeVisible();
  await expect(page.getByTestId('kpi-strip')).toBeVisible();
  return page.getByTestId('section-jump-nav');
}

test.describe('operator panel: groups, offboarding, and clean copy', () => {
  let aliceContext: BrowserContext | undefined;
  let bobContext: BrowserContext | undefined;

  /** Provision an account through the real local sign-in, inside its own browser context. */
  async function provision(browser: Browser, email: string): Promise<BrowserContext> {
    const context = await browser.newContext();
    await signIn(context, email);
    return context;
  }

  /** The provisioned context for `email`; a failed `beforeAll` aborts the tests, so this only names the account. */
  function signedIn(context: BrowserContext | undefined, email: string): BrowserContext {
    if (!context) throw new Error(`${email} has no browser context`);
    return context;
  }

  test.beforeAll(async ({ browser }) => {
    aliceContext = await provision(browser, ALICE);
    bobContext = await provision(browser, BOB);
  });

  test.afterAll(async () => {
    await aliceContext?.close();
    await bobContext?.close();
  });

  test('/admin shows no requirement codes and its section jump nav is sticky and working', async ({ page }) => {
    const nav = await openOperatorPanel(page);

    // No requirement code reaches the screen — neither the three that used to sit on this page
    // nor any other one, in rendered text or in a label, title, placeholder, or alt attribute.
    expect(await renderedPrdTags(page)).toEqual([]);
    // The scan is live rather than vacuous: a code injected into the page is reported.
    await page.evaluate(() => {
      const probe = document.createElement('p');
      probe.id = 'prd-scan-probe';
      probe.textContent = 'Probe copy (RT-7) and more (CM-8)';
      document.body.append(probe);
    });
    expect(await renderedPrdTags(page)).toEqual(['CM-8', 'RT-7']);
    await page.evaluate(() => document.getElementById('prd-scan-probe')?.remove());
    expect(await renderedPrdTags(page)).toEqual([]);

    // The jump nav is a labelled bar of real in-page links, one per operator section.
    await expect(nav).toHaveAttribute('aria-label', 'Operator sections');
    await expect(nav.getByRole('link')).toHaveCount(OPERATOR_SECTIONS.length);
    for (const section of OPERATOR_SECTIONS) {
      await expect(nav.getByTestId(`section-jump-nav-${section}-heading`)).toHaveAttribute('href', `#${section}-heading`);
      await expect(page.locator(`#${section}-heading`)).toHaveCount(1);
    }

    // Sticky: the page scrolls under it while the bar stays pinned directly below the app header.
    const header = page.locator('header[data-app-header]');
    const headerHeight = await header.evaluate((element) => Math.round(element.getBoundingClientRect().height));
    await page.evaluate(() => window.scrollTo(0, 720));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect.poll(async () => Math.round((await nav.boundingBox())?.y ?? -1)).toBe(headerHeight);

    // Jump: the Groups link is a real anchor. Clicking it sets the hash, marks the link current, and
    // scrolls the section until it sits exactly under the sticky chrome.
    const groupsLink = nav.getByTestId('section-jump-nav-groups-heading');
    await groupsLink.click();
    await expect(page).toHaveURL(/\/admin#groups-heading$/);
    await expect(groupsLink).toHaveAttribute('aria-current', 'location');
    await expect.poll(() => distanceBelowStickyChrome(page, '#groups-heading')).toBeLessThanOrEqual(2);

    // Scroll spy: at the very bottom of the page the last section is the current one.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect(nav.getByTestId('section-jump-nav-audit-heading')).toHaveAttribute('aria-current', 'location');
  });

  test('groups: live search and filters, typeahead roster, inline feedback, inline rename, and confirmed removals', async ({
    page,
  }) => {
    const nav = await openOperatorPanel(page);
    await nav.getByTestId('section-jump-nav-groups-heading').click();
    const manager = page.getByTestId('groups-manager');
    const list = manager.getByTestId('group-list');
    await expect(list).toBeVisible();
    await expect(list).not.toHaveAttribute('aria-busy', 'true');

    const design = await createGroup(page, manager, 'Design Systems');
    const decoy = (await createGroup(page, manager, 'Platform Ops')).card;

    // Live search narrows the list as the operator types: the non-matching group hides at once.
    const search = manager.getByTestId('group-search-input');
    const shown = manager.getByTestId('group-shown-count');
    await search.fill('design');
    await expect(decoy).toHaveCount(0);
    await expect(design.card).toBeVisible();
    await expect(shown).toHaveText(/^1 of \d+ shown$/);

    // Source filters combine with the search. The group is local: the SCIM filter hides it (and
    // the empty result offers a one-click reset), the Local filter keeps it.
    await manager.getByTestId('group-filter-scim').click();
    await expect(design.card).toHaveCount(0);
    await expect(manager.getByTestId('group-list-no-match')).toContainText('No groups match these filters.');
    await manager.getByTestId('group-list-no-match').getByRole('button', { name: 'Clear filters' }).click();
    await expect(search).toHaveValue('');
    await expect(decoy).toBeVisible();
    await expect(design.card).toBeVisible();
    await expect(shown).toHaveText(/^(\d+) of \1 shown$/);
    await manager.getByTestId('group-filter-local').click();
    await expect(manager.getByTestId('group-filter-local')).toHaveAttribute('aria-pressed', 'true');
    await expect(design.card).toBeVisible();
    await expect(decoy).toBeVisible();
    await manager.getByTestId('group-filter-all').click();

    // The roster loads on first expansion: empty, with the count shown on the card.
    const card = design.card;
    await card.getByTestId('group-toggle-members').click();
    await expect(card.getByTestId('group-toggle-members')).toHaveAttribute('aria-expanded', 'true');
    await expect(card.getByTestId('group-members-panel')).toBeVisible();
    await expect(card.getByTestId('group-members-empty')).toHaveText('No members yet. Add the first one below.');
    await expect(card.getByTestId('group-member-count')).toHaveText('0 members');

    // Adding is an ARIA combobox over the user directory: typing a fragment lists the account,
    // and clicking the match fills the picker with her address.
    const input = card.getByTestId('group-member-email-input');
    await input.fill('alice.team');
    const option = card.getByTestId('group-member-email-option').filter({ hasText: ALICE });
    await expect(option).toBeVisible();
    await expect(input).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('listbox', { name: 'Add a member to Design Systems suggestions' })).toBeVisible();
    await option.click();
    await expect(input).toHaveValue(ALICE);
    await expect(card.getByTestId('group-member-picked')).toHaveText(/^Matched: /);
    await card.getByTestId('group-member-add').click();
    const row = card.getByTestId('group-member-row').filter({ hasText: ALICE });
    await expect(card.getByTestId('group-members-list')).toBeVisible();
    await expect(row).toBeVisible();
    // The roster row carries the membership timestamp next to the address.
    await expect(row.getByText(/^Added /)).toHaveText(/^Added .*\d{4}/);
    await expect(card.getByTestId('group-member-count')).toHaveText('1 member');
    await expect(card.getByTestId('group-member-feedback')).toHaveText(`Added ${ALICE} to "Design Systems".`);
    await expect(input).toHaveValue('');
    await expectToast(page, { title: 'Member added', description: `${ALICE} joined "Design Systems".`, tone: 'success' });

    // A malformed address is refused before any request, inline beside the form.
    const feedback = card.getByTestId('group-member-feedback');
    const addButton = card.getByTestId('group-member-add');
    await input.fill('alice.team');
    await addButton.click();
    await expect(feedback).toHaveAttribute('role', 'alert');
    await expect(feedback).toHaveText('"alice.team" is not a valid email address.');
    await expectToast(page, { title: 'Member not added', description: 'Enter a valid email address.', tone: 'warning' });

    // An address with no account behind it is reported the moment the server answers — inline,
    // beside the form, in the viewport, with no jump to a banner elsewhere on the page.
    await input.fill('nobody-here@example.com');
    await expect(card.getByTestId('group-member-email-status')).toHaveText('No matching users');
    await addButton.scrollIntoViewIfNeeded();
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await addButton.click();
    await expect(feedback).toHaveAttribute('role', 'alert');
    await expect(feedback).toContainText('User not found.');
    await expect(feedback).toContainText('nobody-here@example.com');
    // Exactly one alert in the card: the message beside the form, not a page-level banner.
    await expect(card.getByRole('alert')).toHaveCount(1);
    await expect(feedback).toBeInViewport();
    const [feedbackBox, inputBox] = await Promise.all([feedback.boundingBox(), input.boundingBox()]);
    // The message starts under the picker input, in the same column: beside the form, not in a
    // banner elsewhere on the page.
    expect(feedbackBox!.x).toBeGreaterThanOrEqual(inputBox!.x - 1);
    expect(feedbackBox!.y).toBeGreaterThanOrEqual(inputBox!.y + inputBox!.height - 1);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await expect(card.getByTestId('group-member-count')).toHaveText('1 member');
    await expectToast(page, { title: 'Member not added', tone: 'danger' });

    // A member who is already in the group is a no-op with duplicate feedback, not a second row.
    await input.fill(ALICE);
    await addButton.click();
    await expect(feedback).toHaveAttribute('role', 'status');
    await expect(feedback).toHaveAttribute('data-tone', 'status');
    await expect(feedback).toHaveText(`${ALICE} is already a member of "Design Systems".`);
    await expect(card.getByTestId('group-member-count')).toHaveText('1 member');
    await expect(card.getByTestId('group-member-row')).toHaveCount(1);
    await expectToast(page, { title: 'Already a member', description: `${ALICE} is already in "Design Systems".`, tone: 'info' });

    // Inline rename: the name edits in place and the card keeps its identity.
    await card.getByTestId('group-rename-start').click();
    const renameInput = card.getByTestId('group-rename-input');
    await expect(renameInput).toHaveValue('Design Systems');
    await renameInput.fill('Design Core');
    await card.getByTestId('group-rename-save').click();
    await expect(card.getByTestId('group-name')).toHaveText('Design Core');
    await expect(card.getByTestId('group-rename-form')).toHaveCount(0);
    await expectToast(page, {
      title: 'Group renamed',
      description: '"Design Systems" is now called "Design Core".',
      tone: 'success',
    });

    // Member removal is confirmed first; Cancel keeps the member and Confirm removes the row.
    const remove = row.getByTestId('group-member-remove');
    await remove.click();
    const removeDialog = page.getByTestId('group-member-remove-confirm-dialog');
    await expect(removeDialog).toBeVisible();
    await expect(removeDialog.getByTestId('group-member-remove-confirm-title')).toHaveText('Remove member');
    await expect(removeDialog.getByTestId('group-member-remove-confirm-details')).toContainText(ALICE);
    await expect(removeDialog.getByTestId('group-member-remove-confirm-details')).toContainText('Design Core');
    await removeDialog.getByTestId('group-member-remove-confirm-cancel').click();
    await expect(removeDialog).toHaveCount(0);
    await expect(row).toBeVisible();
    await remove.click();
    await removeDialog.getByTestId('group-member-remove-confirm-confirm').click();
    await expect(removeDialog).toHaveCount(0);
    await expect(row).toHaveCount(0);
    await expect(card.getByTestId('group-members-empty')).toBeVisible();
    await expect(card.getByTestId('group-member-count')).toHaveText('0 members');
    await expect(feedback).toContainText(`Removed ${ALICE} from "Design Core".`);
    await expectToast(page, { title: 'Member removed', description: `${ALICE} left "Design Core".`, tone: 'success' });

    // Group deletion is confirmed too. The DELETE response is held back so the busy state is
    // observable: both buttons disable, the confirm button names the running action, and the
    // dialog ignores Escape until the action settles.
    await card.getByTestId('group-delete').click();
    const deleteDialog = page.getByTestId('group-delete-confirm-dialog');
    await expect(deleteDialog).toBeVisible();
    await expect(deleteDialog.getByTestId('group-delete-confirm-title')).toHaveText('Delete group');
    await expect(deleteDialog.getByTestId('group-delete-confirm-details')).toContainText('Design Core');
    await expect(deleteDialog.getByTestId('group-delete-confirm-details')).toContainText('0 members');
    // Dialog copy is scanned as well: the modal hides the rest of the page from assistive tech.
    expect(await renderedPrdTags(page)).toEqual([]);
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    await page.route(`**/api/v1/admin/groups/${design.id}`, async (route) => {
      if (route.request().method() === 'DELETE') await deleteGate;
      await route.continue();
    });
    await deleteDialog.getByTestId('group-delete-confirm-confirm').click();
    await expect(deleteDialog).toHaveAttribute('aria-busy', 'true');
    await expect(deleteDialog.getByTestId('group-delete-confirm-confirm')).toBeDisabled();
    await expect(deleteDialog.getByTestId('group-delete-confirm-confirm')).toHaveText('Deleting…');
    await expect(deleteDialog.getByTestId('group-delete-confirm-cancel')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(deleteDialog).toBeVisible();
    releaseDelete();
    await expect(deleteDialog).toHaveCount(0);
    await expect(card).toHaveCount(0);
    await expectToast(page, { title: 'Group deleted', tone: 'success' });
    const groups = await page.context().request.get('/api/v1/admin/groups');
    expect(groups.status()).toBe(200);
    expect(((await groups.json()) as { groups: { id: string }[] }).groups.map((group) => group.id)).not.toContain(design.id);
  });

  test('groups: OIDC groups can be pre-created, badged, and filtered by source', async ({ page }) => {
    const nav = await openOperatorPanel(page);
    await nav.getByTestId('section-jump-nav-groups-heading').click();
    const manager = page.getByTestId('groups-manager');
    const list = manager.getByTestId('group-list');
    await expect(list).not.toHaveAttribute('aria-busy', 'true');

    const sourceSelect = manager.getByTestId('group-source-select');
    await expect(sourceSelect).toHaveValue('local');
    await expect(manager.getByTestId('group-source-hint')).toHaveCount(0);
    await sourceSelect.selectOption('oidc');
    await expect(manager.getByTestId('group-source-hint')).toContainText('IdP claims');

    const synced = await createGroup(page, manager, 'OIDC Preboarding', 'oidc');
    await expect(sourceSelect).toHaveValue('local');
    await expect(synced.card.getByTestId('group-source')).toHaveText('OIDC');
    await expect(synced.card.getByTestId('group-source')).toHaveClass(/is-positive/);

    const local = await createGroup(page, manager, 'OIDC Local Decoy');
    await expect(local.card.getByTestId('group-source')).toHaveText('Local');

    const oidcFilter = manager.getByTestId('group-filter-oidc');
    await oidcFilter.click();
    await expect(oidcFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(synced.card).toBeVisible();
    await expect(local.card).toHaveCount(0);
    await manager.getByTestId('group-filter-all').click();
    await expect(local.card).toBeVisible();
  });

  test('offboarding: email-picked target and transfer owner, confirmed, with group memberships cleared', async ({
    page,
  }) => {
    const alice = signedIn(aliceContext, ALICE);
    const bob = signedIn(bobContext, BOB);
    // Alice owns one artifact; offboarding hands it to the new owner picked alongside her.
    const handover = await createArtifact(alice.request, {
      title: 'Handover notes',
      type: 'text/markdown',
      content: '# Handover\n',
    });

    const nav = await openOperatorPanel(page);

    // A fresh group with Alice in it: offboarding has to take her out of it.
    await nav.getByTestId('section-jump-nav-groups-heading').click();
    const manager = page.getByTestId('groups-manager');
    await expect(manager.getByTestId('group-list')).not.toHaveAttribute('aria-busy', 'true');
    const crew = await createGroup(page, manager, 'Offboard Crew');
    await crew.card.getByTestId('group-toggle-members').click();
    // The typed address is submitted as typed (the suggestion is optional).
    await crew.card.getByTestId('group-member-email-input').fill(ALICE);
    await crew.card.getByTestId('group-member-add').click();
    await expect(crew.card.getByTestId('group-member-row').filter({ hasText: ALICE })).toBeVisible();
    await expect(crew.card.getByTestId('group-member-count')).toHaveText('1 member');
    await expectToast(page, { title: 'Member added', tone: 'success' });

    // Offboarding picks the account from the directory instead of taking a raw user id.
    await nav.getByTestId('section-jump-nav-offboarding-heading').click();
    const targetPicker = page.getByTestId('offboard-target-picker');
    const targetInput = page.getByTestId('offboard-target-picker-input');
    const submit = page.getByTestId('offboard-submit');
    await expect(submit).toBeDisabled();
    // The operator's own account is never offered: operators cannot offboard themselves.
    await targetInput.fill('operator');
    await expect(page.getByTestId('offboard-target-picker-status')).toHaveText('No matching users');
    const directoryQuery = page.waitForRequest(
      (request) => request.method() === 'GET' && /\/api\/v1\/admin\/users\?q=alice\.team/.test(request.url()),
    );
    await targetInput.fill('alice.team');
    await directoryQuery;
    const targetOption = page.getByTestId('offboard-target-picker-option').filter({ hasText: ALICE });
    await expect(targetOption).toBeVisible();
    await targetOption.click();
    await expect(page.getByTestId('offboard-target-picker-chip')).toContainText(ALICE);
    await expect(targetPicker.getByRole('combobox')).toHaveCount(0);

    // The optional new owner is picked the same way, and can never be the person being offboarded.
    const transferInput = page.getByTestId('offboard-transfer-picker-input');
    await transferInput.fill('alice.team');
    await expect(page.getByTestId('offboard-transfer-picker-status')).toHaveText('No matching users');
    await transferInput.fill('bob.owner');
    await page.getByTestId('offboard-transfer-picker-option').filter({ hasText: BOB }).click();
    await expect(page.getByTestId('offboard-transfer-picker-chip')).toContainText(BOB);
    await expect(submit).toBeEnabled();
    await submit.click();

    // The confirmation names both accounts before anything happens.
    const dialog = page.getByTestId('offboard-confirm-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('offboard-confirm-title')).toHaveText('Offboard user');
    const details = dialog.getByTestId('offboard-confirm-details');
    await expect(details).toContainText(ALICE);
    await expect(details).toContainText(BOB);
    await expect(details).toContainText('All removed');
    await dialog.getByTestId('offboard-confirm-confirm').click();
    await expect(dialog).toHaveCount(0);
    expect(await page.getByTestId('offboard-confirm-error').count()).toBe(0);

    // The structured summary reports what happened, including the group membership removal.
    const summary = page.getByTestId('offboard-result');
    await expect(summary).toContainText('Offboarding summary');
    await expect(summary).toContainText(/Groups removed\s*1/);
    await expect(summary).toContainText(/Artifacts transferred\s*1/);
    await expect(summary).toContainText(/Artifacts deleted\s*0/);
    await expect(summary).toContainText(/Sessions revoked\s*1/);
    expect(await renderedPrdTags(page)).toEqual([]);
    await expectToast(page, { title: 'User offboarded', tone: 'success' });
    // The form is ready for the next offboarding: no picked account lingers.
    await expect(page.getByTestId('offboard-target-picker-chip')).toHaveCount(0);
    await expect(submit).toBeDisabled();

    // Alice is no longer in the group: the card's count and its roster both drop her.
    await nav.getByTestId('section-jump-nav-groups-heading').click();
    await expect(crew.card.getByTestId('group-member-count')).toHaveText('0 members');
    const toggle = crew.card.getByTestId('group-toggle-members');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await expect(crew.card.getByTestId('group-members-empty')).toBeVisible();
    await expect(crew.card.getByTestId('group-member-row')).toHaveCount(0);

    // …on the server as well: the membership is gone, Alice is signed out everywhere, and Bob
    // now owns the artifact she left behind.
    const roster = await page.context().request.get(`/api/v1/admin/groups/${crew.id}`);
    expect(roster.status()).toBe(200);
    expect(((await roster.json()) as { members: unknown[] }).members).toEqual([]);
    const me = await alice.request.get('/api/v1/me');
    expect(((await me.json()) as { authenticated: boolean }).authenticated).toBe(false);
    const adopted = await bob.request.get(`/api/v1/artifacts/${handover.slug}`);
    expect(adopted.status()).toBe(200);
  });
});

import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  ALIGNMENT_TOLERANCE,
  auditControlAlignment,
  expectAlignedRow,
  expectNoHorizontalOverflow,
  expectTextareaRowAligned,
  rectOf,
} from './alignment-helpers';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

const DESKTOP = { width: 1280, height: 900 } as const;
const MOBILE = { width: 375, height: 844 } as const;

const BOARD_CONTENT = JSON.stringify(
  {
    version: 1,
    columns: [
      { id: 'todo', title: 'To Do' },
      { id: 'in_progress', title: 'In Progress' },
      { id: 'done', title: 'Done' },
    ],
    cards: [
      {
        id: 'card-epic',
        column_id: 'todo',
        type: 'epic',
        title: 'Alignment epic',
        priority: 'high',
      },
      {
        id: 'card-sec',
        column_id: 'todo',
        type: 'task',
        parent_id: 'card-epic',
        title: 'Audit control alignment',
        description: 'Check every row.',
        assignee: '@pi-sec',
        priority: 'high',
        tags: ['alignment'],
        links: [],
      },
    ],
  },
  null,
  2,
);

/** Dismiss any toast notifications parked over the bottom-right corner. */
async function dismissToasts(page: Page): Promise<void> {
  const hide = page.getByTestId('toast').getByRole('button', { name: 'Hide notification' });
  while ((await hide.count()) > 0) {
    await hide.first().click();
  }
  await page.mouse.move(0, 0);
}

/** Assert several controls share the same rendered height (not necessarily the same row). */
async function expectMatchingHeights(
  locators: readonly Locator[],
  label: string,
  tolerance = ALIGNMENT_TOLERANCE,
): Promise<void> {
  expect(locators.length, `${label} needs at least two controls`).toBeGreaterThanOrEqual(2);
  const rects = await Promise.all(locators.map((locator) => rectOf(locator)));
  const reference = rects[0]!;
  for (let index = 1; index < rects.length; index += 1) {
    const rect = rects[index]!;
    expect(
      Math.abs(rect.height - reference.height),
      `${label}: control ${index} height ${rect.height}px differs from ${reference.height}px (rect ${JSON.stringify(rect)})`,
    ).toBeLessThanOrEqual(tolerance);
  }
}

async function gotoAdmin(page: Page): Promise<void> {
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: 'Operator panel' })).toBeVisible();
  await expect(page.getByTestId('kpi-strip')).toBeVisible();
  await expect(page.getByTestId('groups-manager')).toBeVisible();
}

async function auditAdminForViewport(page: Page, label: string, width: number): Promise<void> {
  const isDesktop = width >= 768;
  await gotoAdmin(page);
  await auditControlAlignment(page, '.console-page', { label: `admin ${label}` });

  // Workspace branding: Name / Banner text / Banner tone share one 3-column grid row.
  const branding = page.getByTestId('branding-editor');
  await expect(branding.locator('#brand-name')).toBeVisible();
  await expect(branding.locator('#brand-banner-tone')).toBeVisible();
  if (isDesktop) {
    await expectAlignedRow(
      [branding.locator('#brand-name'), branding.locator('#brand-banner-text'), branding.locator('#brand-banner-tone')],
      { label: `branding grid (${label})` },
    );
  }
  await auditControlAlignment(page, '[data-testid="branding-editor"]', { label: `branding ${label}` });

  // Policy rows: CurioSelect and numeric/text inputs keep the same standard control height.
  const policyControls = [
    page.locator('#policy-agent-share'),
    page.locator('#policy-max-versions'),
    page.locator('#policy-purge-grace-days'),
    page.locator('#policy-domains'),
    page.locator('#policy-sso-domains'),
  ];
  await expectMatchingHeights(policyControls, `policy rows (${label})`);

  // Offboarding/takedown grid: the picker inputs and plain console inputs share one control height.
  const offboardPicker = page.getByTestId('offboard-target-picker-input');
  const offboardTransfer = page.getByTestId('offboard-transfer-picker-input');
  const takedownSlug = page.locator('#takedown-slug');
  const takedownReason = page.locator('#takedown-reason');
  await expect(offboardPicker).toBeVisible();
  await expect(offboardTransfer).toBeVisible();
  await expect(takedownSlug).toBeVisible();
  await expect(takedownReason).toBeVisible();
  await expectMatchingHeights(
    [offboardPicker, offboardTransfer, takedownSlug, takedownReason],
    `offboarding/takedown controls (${label})`,
  );

  // Retention hold row: two fields and two action buttons share one bottom-aligned row.
  const holdControls = [
    page.locator('#hold-slug'),
    page.locator('#hold-reason'),
    page.getByTestId('legal-hold-place'),
    page.getByTestId('legal-hold-release'),
  ];
  for (const control of holdControls) await expect(control).toBeVisible();
  if (isDesktop) {
    await expectAlignedRow(holdControls, { label: `retention hold row (${label})` });
  }
  await auditControlAlignment(page, 'section[aria-labelledby="retention-heading"]', {
    label: `retention section ${label}`,
  });

  // Connector 2-column grid: Auth select sits beside the secret env input, Name beside endpoint.
  const connectorForm = page.locator('[data-testid="connector-form"]');
  await connectorForm.scrollIntoViewIfNeeded();
  if (isDesktop) {
    await expectAlignedRow([page.locator('#connector-name'), page.locator('#connector-url')], {
      label: `connector row 1 (${label})`,
    });
    await expectAlignedRow([page.locator('#connector-auth'), page.locator('#connector-secret')], {
      label: `connector row 2 (${label})`,
    });
  }
  await auditControlAlignment(page, '[data-testid="connector-form"]', { label: `connector form ${label}` });

  // Audit filter bar: action/actor text fields and the From/To date fields share one row.
  const auditFilters = [
    page.getByLabel('Filter audit by action'),
    page.getByLabel('Filter audit by actor id'),
    page.locator('#audit-date-from'),
    page.locator('#audit-date-to'),
  ];
  for (const control of auditFilters) await expect(control).toBeVisible();
  if (isDesktop) {
    await expectAlignedRow(auditFilters, { label: `audit filter bar (${label})` });
  }
  await auditControlAlignment(page, 'section[aria-labelledby="audit-heading"]', {
    label: `audit section ${label}`,
  });

  // SCIM token revoke confirmation pair: mint one token, open the inline confirm, compare buttons,
  // then confirm revocation so the shared E2E DB does not leak live SCIM tokens to later specs.
  await page.getByRole('button', { name: 'Mint SCIM token' }).click();
  await expect(page.getByTestId('scim-token')).toBeVisible();
  const scimRow = page.locator('[data-testid="scim-token-row"]').first();
  await expect(scimRow).toBeVisible();
  await scimRow.getByTestId('scim-token-revoke').click();
  const confirmRevoke = scimRow.getByTestId('scim-token-revoke-confirm');
  const cancelRevoke = scimRow.getByRole('button', { name: 'Cancel', exact: true });
  await expect(confirmRevoke).toBeVisible();
  await expectAlignedRow([confirmRevoke, cancelRevoke], { label: `SCIM revoke pair (${label})` });
  await auditControlAlignment(page, '[data-testid="scim-token-row"]', { label: `SCIM row ${label}` });
  await confirmRevoke.click();
  await expect(confirmRevoke).toHaveCount(0);
  await dismissToasts(page);

  // GroupsManager: clean create row, OIDC hint, empty-submit error, then rename and add-member states.
  const groups = page.getByTestId('groups-manager');
  await groups.scrollIntoViewIfNeeded();
  await expect(page.getByTestId('group-list')).not.toHaveAttribute('aria-busy', 'true');
  const createGroupRow = [
    groups.getByTestId('group-name-input'),
    groups.getByTestId('group-source-select'),
    groups.getByTestId('group-create-submit'),
  ];
  if (isDesktop) {
    await expectAlignedRow(createGroupRow, { label: `group create row clean (${label})` });
  }
  await auditControlAlignment(page, '[data-testid="group-create-form"]', { label: `group create clean ${label}` });

  const sourceSelect = groups.getByTestId('group-source-select');
  await sourceSelect.selectOption('oidc');
  await expect(groups.getByTestId('group-source-hint')).toContainText('IdP claims');
  if (isDesktop) {
    await expectAlignedRow(createGroupRow, { label: `group create row with oidc hint (${label})` });
  }
  await auditControlAlignment(page, '[data-testid="group-create-form"]', { label: `group create oidc hint ${label}` });
  await sourceSelect.selectOption('local');

  await groups.getByTestId('group-create-submit').click();
  await expect(groups.getByTestId('group-create-error')).toHaveText('Enter a group name.');
  await dismissToasts(page);
  if (isDesktop) {
    await expectAlignedRow(createGroupRow, { label: `group create row error state (${label})` });
  }
  await auditControlAlignment(page, '[data-testid="group-create-form"]', { label: `group create error ${label}` });

  const groupName = `Alignment ${label} ${Date.now()}`;
  await groups.getByTestId('group-name-input').fill(groupName);
  await groups.getByTestId('group-create-submit').click();
  await expect(groups.getByTestId('group-create-notice')).toHaveText(`Group "${groupName}" created.`);
  await dismissToasts(page);
  const card = groups
    .locator('[data-testid="group-card"]')
    .filter({ has: page.locator('[data-testid="group-name"]', { hasText: groupName }) })
    .first();
  await expect(card).toBeVisible();

  await card.getByTestId('group-rename-start').click();
  await expect(card.getByTestId('group-rename-form')).toBeVisible();
  const renameRow = [
    card.getByTestId('group-rename-input'),
    card.getByTestId('group-rename-save'),
    card.getByTestId('group-rename-cancel'),
  ];
  if (isDesktop) {
    await expectAlignedRow(renameRow, { label: `group rename row clean (${label})` });
  }
  await auditControlAlignment(page, '[data-testid="group-rename-form"]', { label: `group rename clean ${label}` });
  const renameInput = card.getByTestId('group-rename-input');
  await renameInput.fill('bad/name');
  await card.getByTestId('group-rename-save').click();
  await expect(card.getByTestId('group-rename-error')).toContainText('Group names are 1–64 characters');
  await dismissToasts(page);
  if (isDesktop) {
    await expectAlignedRow(renameRow, { label: `group rename row error state (${label})` });
  }
  await auditControlAlignment(page, '[data-testid="group-rename-form"]', { label: `group rename error ${label}` });
  await card.getByTestId('group-rename-cancel').click();
  await expect(card.getByTestId('group-rename-form')).toHaveCount(0);

  const memberForm = card.getByTestId('group-add-member-form');
  const memberRow = [card.getByTestId('group-member-email-input'), card.getByTestId('group-member-add')];
  if (isDesktop) {
    await expectAlignedRow(memberRow, { label: `group add member row clean (${label})` });
  }
  await auditControlAlignment(page, '[data-testid="group-add-member-form"]', { label: `group add member clean ${label}` });
  const memberEmail = card.getByTestId('group-member-email-input');
  await memberEmail.fill('alice.team');
  // Blur closes the directory suggestion popup so it cannot intercept the submit click on phones.
  await memberEmail.blur();
  await card.getByTestId('group-member-add').click();
  await expect(memberForm.getByTestId('group-member-feedback')).toHaveAttribute('role', 'alert');
  await expect(memberForm.getByTestId('group-member-feedback')).toContainText('not a valid email address');
  await dismissToasts(page);
  if (isDesktop) {
    await expectAlignedRow(memberRow, { label: `group add member row error state (${label})` });
  }
  await auditControlAlignment(page, '[data-testid="group-add-member-form"]', { label: `group add member error ${label}` });

  if (!isDesktop) {
    await expectNoHorizontalOverflow(page, `admin at ${width}px`);
  }
}

test.describe('control alignment across Curio', () => {
  test('auditor self-check rejects misaligned input/button, input/dropdown, and textarea rows', async ({
    page,
    context,
  }) => {
    await signIn(context, 'alignment-self-check@example.com');
    await page.goto('/settings');
    await expect(page.locator('h1')).toContainText('Settings');

    await page.evaluate(() => {
      const root = document.createElement('div');
      root.id = 'alignment-self-test';
      root.style.cssText =
        'position:fixed;left:16px;top:16px;z-index:9999;background:#fff;padding:12px;display:flex;flex-direction:column;gap:12px;';
      const inputStyle = 'box-sizing:border-box;width:160px;height:36px;padding:0 8px;border:1px solid #555;';
      const buttonStyle = (height: number) =>
        `box-sizing:border-box;height:${height}px;padding:0 10px;border:1px solid #555;`;
      root.innerHTML = `
        <div id="self-bad-input-button" style="display:flex;gap:8px;align-items:flex-start;">
          <input aria-label="Self test name" style="${inputStyle}" value="Self test" />
          <button type="button" style="${buttonStyle(30)}">Save</button>
        </div>
        <div id="self-bad-input-select" style="display:flex;gap:8px;align-items:flex-start;">
          <input aria-label="Self test filter" style="${inputStyle}" value="Filter" />
          <button type="button" data-curio-select style="${buttonStyle(30)}">All</button>
        </div>
        <div id="self-bad-textarea" style="display:flex;gap:8px;align-items:center;">
          <textarea aria-label="Self test notes" style="box-sizing:border-box;width:200px;height:80px;border:1px solid #555;"></textarea>
          <button type="button" style="${buttonStyle(36)}">Publish</button>
          <button type="button" data-curio-select style="${buttonStyle(36)}">Draft</button>
        </div>
      `;
      document.body.append(root);
    });

    await expect(auditControlAlignment(page, '#alignment-self-test')).rejects.toThrow(/height-mismatch|top-mismatch/);
    const failure = await auditControlAlignment(page, '#alignment-self-test').catch((error: unknown) =>
      error instanceof Error ? error.message : String(error),
    );
    expect(failure).toMatch(/height-mismatch/);
    expect(failure).toMatch(/top-mismatch/);
    expect(failure).toMatch(/textarea-top-mismatch/);

    // Correct the single-line pairs (36px) and top-align the textarea row.
    await page.evaluate(() => {
      for (const id of ['self-bad-input-button', 'self-bad-input-select']) {
        const row = document.getElementById(id);
        row?.querySelectorAll('button').forEach((button) => {
          (button as HTMLElement).style.height = '36px';
        });
      }
      const textareaRow = document.getElementById('self-bad-textarea');
      if (textareaRow) textareaRow.style.alignItems = 'flex-start';
    });
    await auditControlAlignment(page, '#alignment-self-test');

    // The standalone helpers agree with the auditor on the corrected rows.
    await expectAlignedRow(
      [page.locator('#self-bad-input-button input'), page.locator('#self-bad-input-button button')],
      { label: 'self-test input/button' },
    );
    await expectAlignedRow(
      [page.locator('#self-bad-input-select input'), page.locator('#self-bad-input-select [data-curio-select]')],
      { label: 'self-test input/select' },
    );
    await expectTextareaRowAligned(
      page.locator('#self-bad-textarea textarea'),
      [
        page.locator('#self-bad-textarea button').first(),
        page.locator('#self-bad-textarea [data-curio-select]'),
      ],
      { label: 'self-test textarea row' },
    );
  });

  test('Operator panel (/admin) aligns controls on desktop and mobile, including validation errors', async ({
    page,
    context,
  }) => {
    await signIn(context, 'operator@example.com');
    await page.setViewportSize(DESKTOP);
    await auditAdminForViewport(page, 'desktop', DESKTOP.width);
    await page.setViewportSize(MOBILE);
    await auditAdminForViewport(page, 'mobile', MOBILE.width);
  });

  test('Settings page aligns token, export, alias, session, and agent rows on desktop and mobile', async ({
    page,
    context,
  }) => {
    await signIn(context, 'settings-alignment@example.com');

    for (const [label, viewport] of [
      ['desktop', DESKTOP],
      ['mobile', MOBILE],
    ] as const) {
      const isDesktop = viewport.width >= 768;
      await page.setViewportSize(viewport);
      await page.goto('/settings');
      await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
      await expect(page.getByTestId('active-tokens-list')).toBeVisible();
      await auditControlAlignment(page, '.console-page', { label: `settings ${label}` });

      // API token 3-column grid: clean, then empty/invalid submit showing field errors.
      const tokenSection = page.locator('#tokens-section');
      const tokenName = page.locator('#token-name');
      const tokenExpiry = page.locator('#token-expiry');
      const tokenScope = page.locator('#token-artifact-scope');
      await tokenSection.scrollIntoViewIfNeeded();
      if (isDesktop) {
        await expectAlignedRow([tokenName, tokenExpiry, tokenScope], { label: `token grid clean (${label})` });
      }
      await auditControlAlignment(page, '#tokens-section', { label: `token section clean ${label}` });

      await tokenExpiry.fill('2000-01-01');
      await tokenSection.getByRole('button', { name: 'Create token' }).click();
      await expect(page.locator('#token-name-error')).toBeVisible();
      await expect(page.locator('#token-expiry-error')).toBeVisible();
      if (isDesktop) {
        await expectAlignedRow([tokenName, tokenExpiry, tokenScope], { label: `token grid errors (${label})` });
      }
      await auditControlAlignment(page, '#tokens-section', { label: `token section errors ${label}` });

      // Export row: scope select and Download ZIP button.
      const exportSelect = page.locator('#bulk-export-scope');
      const exportButton = page.getByTestId('bulk-export');
      await exportButton.scrollIntoViewIfNeeded();
      await expect(exportSelect).toBeVisible();
      await expect(exportButton).toBeVisible();
      if (isDesktop) {
        await expectAlignedRow([exportSelect, exportButton], { label: `export row (${label})` });
      }
      await auditControlAlignment(page, '#export-section', { label: `export section ${label}` });

      // Email aliases row: clean, then invalid email submit showing the inline error.
      const aliasSection = page.locator('#aliases-section');
      const aliasInput = page.locator('#alias-email');
      const aliasSubmit = aliasSection.getByRole('button', { name: 'Send verification' });
      await aliasInput.scrollIntoViewIfNeeded();
      await expectAlignedRow([aliasInput, aliasSubmit], { label: `alias row clean (${label})` });
      await auditControlAlignment(page, '#aliases-section', { label: `aliases clean ${label}` });
      await aliasInput.fill('not-an-email');
      await aliasSubmit.click();
      await expect(page.locator('#alias-email-error')).toContainText('valid email');
      await expectAlignedRow([aliasInput, aliasSubmit], { label: `alias row error (${label})` });
      await auditControlAlignment(page, '#aliases-section', { label: `aliases error ${label}` });

      // Session revocation confirmation buttons (or a "Revoke all sessions" pair when present).
      const sessionsSection = page.locator('#sessions-section');
      const revokeAllSessions = page.getByRole('button', { name: /revoke all sessions/i });
      await sessionsSection.scrollIntoViewIfNeeded();
      if ((await revokeAllSessions.count()) > 0) {
        await revokeAllSessions.click();
        await auditControlAlignment(page, '#sessions-section', { label: `revoke all sessions (${label})` });
      } else {
        await sessionsSection.scrollIntoViewIfNeeded();
        await page.getByTestId('active-session-row').first().getByRole('button', { name: 'Revoke' }).click();
        const sessionDialog = page.getByTestId('revoke-session-dialog');
        await expect(sessionDialog).toBeVisible();
        await expectAlignedRow(
          [sessionDialog.getByTestId('revoke-session-cancel'), sessionDialog.getByTestId('revoke-session-confirm')],
          { label: `revoke session dialog (${label})` },
        );
        await auditControlAlignment(page, '[data-testid="revoke-session-dialog"]', {
          label: `revoke session dialog ${label}`,
        });
        await sessionDialog.getByTestId('revoke-session-cancel').click();
        await expect(sessionDialog).toHaveCount(0);
      }

      // Agent connect panel: the Copy button shares its row rhythm with the command block.
      const connectPanel = page.getByTestId('connect-agent-panel');
      await connectPanel.scrollIntoViewIfNeeded();
      if (!(await page.locator('#connect-agent-steps').isVisible().catch(() => false))) {
        await page.getByTestId('connect-agent-toggle').click();
      }
      const copyButton = page.getByTestId('copy-agent-command-0');
      await expect(copyButton).toBeVisible();
      const command = page.locator('#connect-agent-steps code.console-command').first();
      const [commandRect, copyRect] = await Promise.all([rectOf(command), rectOf(copyButton)]);
      const commandCenter = commandRect.y + commandRect.height / 2;
      const copyCenter = copyRect.y + copyRect.height / 2;
      expect(Math.abs(commandCenter - copyCenter), `Agent command Copy row center (${label})`).toBeLessThanOrEqual(
        ALIGNMENT_TOLERANCE,
      );
      expect(copyRect.height).toBeGreaterThanOrEqual(30);
      await auditControlAlignment(page, '[data-testid="connect-agent-panel"]', {
        label: `connect agent panel ${label}`,
      });

      if (!isDesktop) {
        await expectNoHorizontalOverflow(page, `settings at ${viewport.width}px`);
      }
    }
  });

  test('Library, filter popover, bulk bar, and New Artifact modal align on desktop and mobile', async ({
    page,
    context,
  }) => {
    await signIn(context, 'library-alignment@example.com');
    await createArtifact(context.request, {
      title: 'Alignment library alpha',
      type: 'text/markdown',
      content: '# Alpha\n',
    });
    await createArtifact(context.request, {
      title: 'Alignment library beta',
      type: 'text/markdown',
      content: '# Beta\n',
    });

    for (const [label, viewport] of [
      ['desktop', DESKTOP],
      ['mobile', MOBILE],
    ] as const) {
      const isDesktop = viewport.width >= 768;
      await page.setViewportSize(viewport);
      await page.goto('/');
      await expect(page.getByRole('heading', { name: 'Artifacts' })).toBeVisible();
      // The view preference persists in localStorage; always start this pass in grid view.
      await page.getByRole('button', { name: 'Grid view' }).click();
      await expect(page.getByTestId(/^artifact-card-/)).toHaveCount(2);

      // Topline actions: Filters button, Sort button, view segmented switch, and New artifact button.
      const filtersToggle = page.getByTestId('gallery-filters-toggle');
      const sortToggle = page.getByTestId('gallery-sort-toggle');
      const viewSwitch = page.locator('.topline .segmented');
      const createButton = page.getByTestId('library-create');
      await expect(filtersToggle).toBeVisible();
      await expect(sortToggle).toBeVisible();
      await expect(viewSwitch).toBeVisible();
      await expect(createButton).toBeVisible();
      if (isDesktop) {
        await expectAlignedRow([filtersToggle, sortToggle, viewSwitch, createButton], { label: `topline actions (${label})` });
      }
      await auditControlAlignment(page, '.topline', { label: `library topline ${label}` });

      // Filter popover: CurioSelect + .filter-input keep the 36px standard height.
      await filtersToggle.click();
      const filterPopover = page.locator('#gallery-filters');
      await expect(filterPopover).toBeVisible();
      await expect(filterPopover.locator('[data-curio-select]')).toBeVisible();
      await expect(filterPopover.locator('.filter-input')).toBeVisible();
      await expectMatchingHeights(
        [filterPopover.locator('[data-curio-select]'), filterPopover.locator('.filter-input')],
        `filter fields (${label})`,
      );
      await auditControlAlignment(page, '#gallery-filters', { label: `filter popover ${label}` });
      await page.keyboard.press('Escape');
      await expect(filterPopover).toHaveCount(0);

      // Bulk action bar after selecting an artifact in list view.
      await page.getByRole('button', { name: 'List view' }).click();
      await expect(page.getByTestId('gallery-table')).toBeVisible();
      await page.locator('input[aria-label^="Select "]').first().check();
      const bulkBar = page.getByTestId('bulk-action-bar');
      await expect(bulkBar).toBeVisible();
      const bulkControls = [
        bulkBar.locator('#bulk-folder'),
        bulkBar.locator('#bulk-tag'),
        bulkBar.getByRole('button', { name: 'Add tag' }),
        bulkBar.getByRole('button', { name: 'Clear selection' }),
      ];
      if (isDesktop) {
        await expectAlignedRow(bulkControls, { label: `bulk action bar (${label})` });
      }
      await auditControlAlignment(page, '[data-testid="bulk-action-bar"]', { label: `bulk bar ${label}` });
      await bulkBar.getByRole('button', { name: 'Clear selection' }).click();
      await expect(bulkBar).toHaveCount(0);

      // New Artifact modal: name input, expiry picker, and footer actions.
      await createButton.click();
      const modal = page.locator('[data-new-artifact]');
      await expect(modal).toBeVisible();
      const nameInput = modal.locator('#new-artifact-name');
      const expirySelect = modal.locator('#new-artifact-expiry');
      await expect(nameInput).toBeVisible();
      await expect(expirySelect).toBeVisible();
      await expectMatchingHeights([nameInput, expirySelect], `new artifact fields (${label})`);
      await expectAlignedRow(
        [modal.getByRole('button', { name: 'Cancel' }), modal.getByRole('button', { name: 'Create artifact' })],
        { label: `new artifact footer (${label})` },
      );
      await auditControlAlignment(page, '[data-new-artifact]', { label: `new artifact modal ${label}` });
      await modal.getByRole('button', { name: 'Cancel' }).click();
      await expect(modal).toHaveCount(0);

      if (!isDesktop) {
        await expectNoHorizontalOverflow(page, `library at ${viewport.width}px`);
      }
    }
  });

  test('Artifact workspace, Share, Inspect, Board surfaces, and History align on desktop and mobile', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    await signIn(context, 'workspace-alignment@example.com');
    const markdown = await createArtifact(context.request, {
      title: 'Alignment workspace doc',
      type: 'text/markdown',
      content: '# Version one\n',
    });
    const updated = await context.request.put(`/api/v1/artifacts/${markdown.slug}`, {
      data: { content: '# Version two\n', parent_version: 1, change_note: 'Second version' },
      headers: { origin: APP_ORIGIN },
    });
    expect(updated.status(), await updated.text()).toBe(200);
    const board = await createArtifact(context.request, {
      title: 'Alignment workspace board',
      type: 'application/vnd.curio.board+json',
      content: BOARD_CONTENT,
    });

    for (const [label, viewport] of [
      ['desktop', DESKTOP],
      ['mobile', MOBILE],
    ] as const) {
      const isDesktop = viewport.width >= 768;
      await page.setViewportSize(viewport);

      // --- Artifact workspace: tags bar, export menu, ShareDialog, InspectDrawer ---
      await page.goto(`/a/${markdown.slug}`);
      await expect(page.getByTestId('artifact-canvas')).toBeVisible();
      await page.getByTestId('artifact-more-menu').click();
      await page.getByTestId('toggle-details-bar').click();
      const tagsBar = page.getByTestId('artifact-tags-bar');
      await expect(tagsBar).toBeVisible();
      const tagInput = tagsBar.locator('#artifact-tags');
      const saveTags = tagsBar.getByRole('button', { name: 'Save tags' });
      await expectAlignedRow([tagInput, saveTags], { label: `artifact tags row (${label})` });
      await auditControlAlignment(page, '[data-testid="artifact-tags-bar"]', { label: `tags bar ${label}` });

      // Actions menu export select + button.
      await page.getByTestId('artifact-more-menu').click();
      const menu = page.getByRole('menu');
      await expect(menu).toBeVisible();
      const exportSelect = page.getByTestId('export-format');
      const exportButton = page.getByTestId('export-run');
      await expectAlignedRow([exportSelect, exportButton], { label: `export menu row (${label})` });
      await auditControlAlignment(page, '[role="menu"]', { label: `actions menu ${label}` });
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();

      // ShareDialog: fields clean, then validation errors on the email and group forms.
      await page.getByTestId('share-button').click();
      const share = page.getByTestId('share-dialog');
      await expect(share).toBeVisible();
      const shareFields = share.locator('.fields');
      await expect(shareFields).toBeVisible();
      const roleSelect = share.locator('#share-role');
      const durationSelect = share.locator('#share-duration');
      if (isDesktop) {
        await expectAlignedRow([roleSelect, durationSelect], { label: `share fields clean (${label})` });
      }
      await auditControlAlignment(page, '[data-testid="share-dialog"] .fields', { label: `share fields ${label}` });

      await share.getByRole('button', { name: 'Invite', exact: true }).click();
      await expect(share.locator('#share-email-error')).toHaveText('Enter an email address.');
      if (isDesktop) {
        await expectAlignedRow([roleSelect, durationSelect], { label: `share fields error state (${label})` });
      }
      await auditControlAlignment(page, '[data-testid="share-dialog"] .fields', {
        label: `share fields after email error ${label}`,
      });

      const advanced = share.getByTestId('share-advanced');
      await advanced.scrollIntoViewIfNeeded();
      await advanced.locator('summary').click();
      const groupForm = share.locator('.governance__group-form');
      await expect(groupForm).toBeVisible();
      const groupInput = groupForm.locator('#share-group');
      const addGroup = groupForm.getByRole('button', { name: 'Add group' });
      await expectAlignedRow([groupInput, addGroup], { label: `share group form clean (${label})` });
      await auditControlAlignment(page, '.governance__group-form', { label: `share group form ${label}` });
      await addGroup.click();
      await expect(groupForm.locator('#share-group-error')).toHaveText('Enter a group name.');
      await expectAlignedRow([groupInput, addGroup], { label: `share group form error state (${label})` });
      await auditControlAlignment(page, '.governance__group-form', {
        label: `share group form after error ${label}`,
      });
      await page.keyboard.press('Escape');
      await expect(share).toBeHidden();

      // InspectDrawer: Target select + Key input share one row inside refresh-config.
      // Use the keyboard shortcut so the mobile More menu never needs scrolling to its tail.
      await page.keyboard.press('i');
      const inspect = page.getByTestId('inspect-drawer');
      await expect(inspect).toBeVisible();
      const refreshConfig = page.getByTestId('refresh-config');
      await expect(refreshConfig).toBeVisible();
      const targetSelect = page.locator('#refresh-kind');
      const keyInput = page.getByTestId('refresh-key');
      await expectAlignedRow([targetSelect, keyInput], { label: `inspect target/key row (${label})` });
      await auditControlAlignment(page, '[data-testid="refresh-config"]', { label: `inspect refresh config ${label}` });
      await page.getByRole('button', { name: 'Close inspect drawer' }).click();
      await expect(inspect).toBeHidden();

      // --- Board artifact: toolbar, New Card dialog, card drawer rows ---
      await page.goto(`/a/${board.slug}`);
      await expect(page.getByTestId('board-kanban-view')).toBeVisible();
      await page.getByTestId('board-search').fill('Audit');
      const boardToolbar = page.locator('.board-toolbar__controls');
      await expect(page.getByTestId('board-clear-filters')).toBeVisible();
      const toolbarControls = [
        page.locator('.board-toolbar .segmented'),
        page.getByTestId('board-search'),
        page.getByTestId('board-assignee-filter'),
        page.getByTestId('board-priority-filter'),
        page.getByTestId('board-type-filter'),
        page.getByTestId('board-clear-filters'),
      ];
      for (const control of toolbarControls) await expect(control).toBeVisible();
      if (isDesktop) {
        await expectAlignedRow(toolbarControls, { label: `board toolbar (${label})` });
      }
      await auditControlAlignment(page, '.board-toolbar__controls', { label: `board toolbar ${label}` });
      await page.getByTestId('board-clear-filters').click();
      await expect(boardToolbar).toBeVisible();

      // New Card dialog: Priority select vs Assignee input (same grid row on desktop).
      await page.getByTestId('board-add-card-todo').click();
      const addDialog = page.getByTestId('board-add-card-dialog');
      await expect(addDialog).toBeVisible();
      const priority = page.getByTestId('board-new-card-priority-todo');
      const assignee = page.getByTestId('board-new-card-assignee-todo');
      await expect(priority).toBeVisible();
      await expect(assignee).toBeVisible();
      if (isDesktop) {
        await expectAlignedRow([priority, assignee], { label: `board new card priority/assignee (${label})` });
      }
      await auditControlAlignment(page, '[data-testid="board-add-card-dialog"]', {
        label: `board new card dialog ${label}`,
      });
      await addDialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(addDialog).toHaveCount(0);

      // Card drawer metadata grid and the add-tag / add-child / add-link rows.
      await page.getByTestId('board-card-card-sec').click();
      const drawer = page.getByTestId('board-card-drawer');
      await expect(drawer).toBeVisible();
      await auditControlAlignment(page, '[data-testid="board-card-drawer"] .grid.grid-cols-2', {
        label: `board card metadata ${label}`,
      });
      for (const [testId, labelPart] of [
        ['board-add-tag-input', 'tag'],
        ['board-add-child-input', 'child'],
        ['board-add-link-input', 'link'],
      ] as const) {
        const input = page.getByTestId(testId);
        await input.scrollIntoViewIfNeeded();
        const form = page.locator(`[data-testid="board-card-drawer"] form:has([data-testid="${testId}"])`);
        await expect(form).toBeVisible();
        const submit = form.locator('button[type="submit"]');
        await expectAlignedRow([input, submit], { label: `board add ${labelPart} row (${label})` });
        await auditControlAlignment(page, `[data-testid="board-card-drawer"] form:has([data-testid="${testId}"])`, {
          label: `board add ${labelPart} form ${label}`,
        });
      }
      await page.getByRole('button', { name: 'Close card' }).click();
      await expect(drawer).toHaveCount(0);
      if (!isDesktop) {
        await expectNoHorizontalOverflow(page, `artifact/board workspace at ${viewport.width}px`);
      }

      // --- History page range header ---
      await page.goto(`/a/${markdown.slug}/history`);
      await expect(page.getByRole('heading', { name: 'Version history' })).toBeVisible();
      const limit = page.getByTestId('history-max-versions-button');
      const from = page.locator('#from-version');
      const to = page.locator('#to-version');
      await expect(limit).toBeVisible();
      await expect(from).toBeVisible();
      await expect(to).toBeVisible();
      if (isDesktop) {
        await expectAlignedRow([limit, from, to], { label: `history range header (${label})` });
      }
      await auditControlAlignment(page, 'main .ml-auto.flex.flex-wrap.items-center.text-sm', {
        label: `history range header ${label}`,
      });
    }
  });
});


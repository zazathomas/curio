import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Refined review + invitation surfaces.
 *
 * The proposal drawer leads with the summary and the exact comparison, keeps the supporting
 * diff separate, and pins the accept/reject decision in its own bar so it stays reachable at
 * every width. The share dialog is a spacious, responsive surface with the artifact context,
 * the email/role/duration invitation, the people list, and the advanced access controls —
 * including policy-driven restrictions. Both remain dismissible with Escape or the visible
 * close control, and no control overflows a phone viewport.
 */

const HTML = 'text/html';

const page_ = (marker: string) => `<!doctype html><html><body><h1 data-testid="${marker}">${marker}</h1></body></html>`;

const BASE = page_('base-marker');
const STAGED = page_('staged-marker');

interface ProposalBody {
  proposal: { id: string };
}

async function propose(request: APIRequestContext, slug: string, title: string, content: string, summary?: string): Promise<string> {
  const response = await request.post(`${APP_ORIGIN}/api/v1/artifacts/${slug}/proposals`, {
    data: { title, content, ...(summary ? { summary } : {}) },
    headers: { origin: APP_ORIGIN },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as ProposalBody).proposal.id;
}

async function readVersion(request: APIRequestContext, slug: string): Promise<number> {
  const response = await request.get(`${APP_ORIGIN}/api/v1/artifacts/${slug}`);
  expect(response.status(), await response.text()).toBe(200);
  return ((await response.json()) as { current_version: number }).current_version;
}

async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth, `${label} must not overflow horizontally`).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

async function sharingGrants(
  request: APIRequestContext,
  slug: string,
): Promise<{ principal: string; expires_at: number | null }[]> {
  const response = await request.get(`${APP_ORIGIN}/api/v1/artifacts/${slug}/sharing`);
  expect(response.status(), await response.text()).toBe(200);
  return ((await response.json()) as { grants: { principal: string; expires_at: number | null }[] }).grants;
}

async function setPublicLinksPolicy(context: BrowserContext, value: boolean): Promise<void> {
  const response = await context.request.put(`${APP_ORIGIN}/api/v1/admin/policies`, {
    data: { POLICY_PUBLIC_LINKS: value },
    headers: { origin: APP_ORIGIN },
  });
  expect(response.status(), await response.text()).toBe(200);
}

/** The document frame of one comparison side (RENDER_ORIGIN delivery). */
function sideBody(page: Page, side: 'base' | 'staged') {
  return page.frameLocator(`[data-testid="proposal-comparison-frame-${side}"]`).locator('body');
}

test.describe('Refined review and invitation flows', () => {
  test('desktop review leads with summary and comparison, keeps decisions separate, and the share surface carries every control', async ({
    page,
    context,
  }) => {
    // The operator account can both own the artifact and exercise a policy restriction.
    await signIn(context, 'operator@example.com');
    const artifact = await createArtifact(context.request, { title: 'Refined review page', type: HTML, content: BASE });
    const proposal = await propose(
      context.request,
      artifact.slug,
      'Refined heading',
      STAGED,
      'Updates the heading and introduces the exact comparison.',
    );

    await page.goto(`/a/${artifact.slug}?proposals=1&proposal=${proposal}`);
    const drawer = page.getByTestId('proposals-drawer');
    await expect(drawer).toBeVisible();

    // Summary first: title, author, base version, and the authored summary.
    const summary = drawer.getByTestId('proposal-summary');
    await expect(summary).toBeVisible();
    await expect(summary).toContainText('Refined heading');
    await expect(summary).toContainText('operator@example.com');
    await expect(summary).toContainText('based on v1');
    await expect(summary).toContainText('Updates the heading');

    // The actual comparison is present and readable, before any decision control.
    const comparison = drawer.getByTestId('proposal-comparison');
    await expect(comparison).toBeVisible();
    await expect(comparison.getByTestId('proposal-comparison-summary')).toContainText('base v1');
    await expect(sideBody(page, 'base').getByTestId('base-marker')).toBeVisible({ timeout: 15_000 });
    await expect(sideBody(page, 'staged').getByTestId('staged-marker')).toBeVisible({ timeout: 15_000 });
    await expect(drawer.getByTestId('proposal-comparison-frame-base')).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(drawer.getByTestId('proposal-comparison-frame-staged')).toHaveAttribute('sandbox', 'allow-scripts');

    // The supporting diff sits between the comparison and the decision bar.
    const contextSection = drawer.getByTestId('proposal-context');
    await expect(contextSection).toContainText('Supporting changes');

    // The decision bar is clearly separated and both decisions are reachable.
    const decisions = drawer.getByTestId('proposal-decisions');
    await expect(decisions).toBeVisible();
    const accept = decisions.getByTestId('proposal-accept');
    const reject = decisions.getByTestId('proposal-reject');
    await expect(accept).toBeVisible();
    await expect(reject).toBeVisible();

    const summaryBox = await summary.boundingBox();
    const comparisonBox = await comparison.boundingBox();
    expect(summaryBox).not.toBeNull();
    expect(comparisonBox).not.toBeNull();
    expect(comparisonBox!.y).toBeGreaterThan(summaryBox!.y + summaryBox!.height - 1);
    // DOM order is the durable contract: summary → comparison → supporting diff → decisions.
    expect(
      await page.evaluate(() => {
        const read = (testId: string) => document.querySelector(`[data-testid="${testId}"]`);
        const ordered = (a: Element | null, b: Element | null) =>
          a !== null && b !== null && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        return (
          ordered(read('proposal-summary'), read('proposal-comparison')) &&
          ordered(read('proposal-comparison'), read('proposal-context')) &&
          ordered(read('proposal-context'), read('proposal-decisions'))
        );
      }),
    ).toBe(true);

    // HTML proposals open the exact comparison first; the patch is one segmented-switch click away.
    await expect(contextSection).toContainText('The exact patch is in Changes.');
    await drawer.getByRole('group', { name: 'Comparison view' }).getByRole('button', { name: 'Changes' }).click();
    await expect(drawer.getByTestId('proposal-diff')).toContainText('staged-marker');

    // Keyboard dismissal: Escape closes the drawer without deciding anything.
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    expect(await readVersion(context.request, artifact.slug)).toBe(1);

    // Reopen, merge through the pinned decision bar, and keep the closed state legible.
    await page.goto(`/a/${artifact.slug}?proposals=1&proposal=${proposal}`);
    await expect(drawer).toBeVisible();
    await drawer.getByTestId('proposal-accept').click();
    await expect(drawer.getByTestId('proposal-decision-note')).toContainText('This proposal is merged');
    expect(await readVersion(context.request, artifact.slug)).toBe(2);

    // Share surface: artifact context, invitation, people, and advanced controls.
    await setPublicLinksPolicy(context, false);
    try {
      await page.goto(`/a/${artifact.slug}?share=1`);
      const dialog = page.getByTestId('share-dialog');
      await expect(dialog).toBeVisible();

      const artifactContext = dialog.getByTestId('share-artifact-context');
      await expect(artifactContext).toContainText('Private');
      await expect(artifactContext).toContainText('v2');
      await expect(dialog.getByTestId('share-artifact-title')).toHaveText('Refined review page');
      await expect(dialog.getByTestId('share-preview')).toContainText('HTML artifact · version 2');
      await expect(dialog).toContainText('Only invited people can open this artifact.');

      // Role explanation follows the selected role.
      await expect(dialog.getByTestId('share-role-hint')).toContainText('Reads the artifact');
      await dialog.getByLabel('Role').click();
      await page.getByRole('menuitem', { name: 'Contributor' }).click();
      await expect(dialog.getByTestId('share-role-hint')).toContainText('Comments, downloads');

      // Email + duration invitation is the primary action.
      const durationSelect = dialog.getByTestId('share-duration');
      await expect(durationSelect).toHaveAttribute('data-value', 'none');
      await expect(durationSelect).toContainText('Standard invite window');
      await dialog.getByLabel('Invite by email').fill('refined-invitee@example.com');
      await durationSelect.click();
      await page.getByRole('menuitem', { name: '24 hours' }).click();
      await dialog.getByRole('button', { name: 'Invite', exact: true }).click();
      const people = dialog.getByTestId('share-people');
      await expect(people).toContainText('refined-invitee@example.com');
      await expect(people.getByTestId('grant-expiry-badge')).toContainText(/EXPIRES IN (23|24)H/);

      // Unlimited access sends expires_at: null and creates a grant with no expiry badge.
      await dialog.getByLabel('Invite by email').fill('unlimited-invitee@example.com');
      await durationSelect.click();
      await page.getByRole('menuitem', { name: 'Unlimited' }).click();
      await dialog.getByRole('button', { name: 'Invite', exact: true }).click();
      await expect(dialog.getByRole('status')).toContainText('Invitation sent with unlimited access.');
      const unlimitedRow = people.locator('.person').filter({ hasText: 'unlimited-invitee@example.com' });
      await expect(unlimitedRow).toBeVisible();
      await expect(unlimitedRow.getByTestId('grant-expiry-badge')).toHaveCount(0);
      const unlimitedGrant = (await sharingGrants(context.request, artifact.slug)).find(
        (grant) => grant.principal === 'unlimited-invitee@example.com',
      );
      expect(unlimitedGrant).toBeDefined();
      expect(unlimitedGrant!.expires_at).toBeNull();

      // Re-sharing the earlier timed invitee as Unlimited updates their grant and clears the badge.
      await dialog.getByLabel('Invite by email').fill('refined-invitee@example.com');
      await dialog.getByRole('button', { name: 'Invite', exact: true }).click();
      await expect(dialog.getByRole('status')).toContainText('Invitation updated with unlimited access.');
      const refinedRow = people.locator('.person').filter({ hasText: 'refined-invitee@example.com' });
      await expect(refinedRow).toBeVisible();
      await expect(refinedRow.getByTestId('grant-expiry-badge')).toHaveCount(0);
      const refinedGrants = (await sharingGrants(context.request, artifact.slug)).filter(
        (grant) => grant.principal === 'refined-invitee@example.com',
      );
      expect(refinedGrants).toHaveLength(1);
      expect(refinedGrants[0].expires_at).toBeNull();

      // Advanced access controls stay available, and policy restrictions are explicit.
      const advanced = dialog.getByTestId('share-advanced');
      await expect(advanced).toContainText('Public access & governance');
      await advanced.locator('summary').click();
      await expect(dialog.getByLabel('Public link')).toBeDisabled();
      await expect(dialog.getByText('Disabled by operator policy (POLICY_PUBLIC_LINKS=false).')).toBeVisible();
      await expect(dialog.getByTestId('proposal-lock-toggle')).toBeVisible();
      await expect(dialog.getByTestId('artifact-expiry-select')).toBeVisible();

      await expectNoHorizontalOverflow(page, 'desktop share dialog');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    } finally {
      await setPublicLinksPolicy(context, true);
    }
  });

  test('phone review and share stay inside the viewport with stacked comparison and reachable controls', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await signIn(context, 'refined-phone@example.com');
    const artifact = await createArtifact(context.request, { title: 'Refined phone page', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, 'Phone heading', STAGED, 'Phone summary.');

    await page.goto(`/a/${artifact.slug}?proposals=1&proposal=${proposal}`);
    const drawer = page.getByTestId('proposals-drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId('proposal-summary')).toContainText('Phone heading');
    await expect(drawer.getByTestId('proposal-summary')).toContainText('Phone summary.');
    await expectNoHorizontalOverflow(page, 'phone proposals drawer');

    // The comparison starts stacked (Both), then narrows to one readable side.
    const base = drawer.getByTestId('proposal-comparison-base');
    const staged = drawer.getByTestId('proposal-comparison-staged');
    await expect(staged).toBeVisible();
    await expect(base).toBeVisible();
    const modes = drawer.getByRole('group', { name: 'Comparison view' });
    await modes.getByRole('button', { name: 'Current', exact: true }).click();
    await expect(staged).toBeHidden();
    await expect(base).toBeVisible();
    await modes.getByRole('button', { name: 'Both' }).click();
    await expect(base).toBeVisible();
    await expect(staged).toBeVisible();
    const baseBox = await base.boundingBox();
    const stagedBox = await staged.boundingBox();
    expect(baseBox).not.toBeNull();
    expect(stagedBox).not.toBeNull();
    expect(stagedBox!.y).toBeGreaterThan(baseBox!.y + baseBox!.height - 1);

    // The decision bar is pinned, not buried under the comparison: both actions are reachable.
    const decisions = drawer.getByTestId('proposal-decisions');
    await expect(decisions).toBeVisible();
    await expect(decisions.getByTestId('proposal-accept')).toBeVisible();
    await expect(decisions.getByTestId('proposal-reject')).toBeVisible();

    // Keyboard dismissal still works after scrolling the review body.
    await drawer.getByTestId('proposal-context').scrollIntoViewIfNeeded();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    expect(await readVersion(context.request, artifact.slug)).toBe(1);

    // Phone share surface: context, invitation, and advanced controls remain reachable.
    await page.goto(`/a/${artifact.slug}?share=1`);
    const dialog = page.getByTestId('share-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('share-artifact-title')).toHaveText('Refined phone page');
    await expect(dialog.getByTestId('share-artifact-context')).toContainText('v1');
    await expect(dialog.getByLabel('Invite by email')).toBeVisible();
    await expect(dialog.getByTestId('share-role-hint')).toContainText('Reads the artifact');
    await expect(dialog.getByRole('button', { name: 'Invite', exact: true })).toBeVisible();
    await expectNoHorizontalOverflow(page, 'phone share dialog');

    const advanced = dialog.getByTestId('share-advanced');
    await advanced.scrollIntoViewIfNeeded();
    await expect(advanced).toBeVisible();
    await expect(dialog.getByLabel('Public link')).toBeHidden();
    await advanced.locator('summary').click();
    await expect(dialog.getByLabel('Public link')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await context.close();
  });
});

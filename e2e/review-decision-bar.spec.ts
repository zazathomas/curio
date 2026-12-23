import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Refined review decision bar: 'Decline' and 'Accept & merge' stay in the viewport without
 * scrolling (desktop and phone), merge stays disabled until the exact comparison is ready,
 * conflicts, owner-only locks and both preview types work from the bar, and risky changes stay
 * visible while the supporting Details disclosure is closed.
 */

const ORIGIN = { origin: APP_ORIGIN };
const HTML = 'text/html';
const SLIDES = 'application/vnd.curio.slides';

const page_ = (marker: string, body = '') =>
  `<!doctype html><html><body><h1 data-testid="${marker}">${marker}</h1>${body}</body></html>`;

const BASE = page_('base-marker');
const STAGED = page_('staged-marker');
const RISKY = [
  '<!doctype html><html><body>',
  '<h1 data-testid="staged-marker">staged-marker</h1>',
  '<!-- curio.storage.get("draft"); curio.ai.complete({ messages: [] }); curio.connectors.call("github/search_issues", {}); curio.connectors.call("jira/comment_on_issue", {}); -->',
  '</body></html>',
].join('\n');
const BASE_DECK = '# One\n\nFirst slide.\n\n---\n\n# Two\n\nSecond slide.\n';
const STAGED_DECK = `${BASE_DECK}\n---\n\n# Three\n\nInserted slide.\n`;

async function propose(
  request: APIRequestContext,
  slug: string,
  input: { title?: string; summary?: string; content: string },
): Promise<string> {
  const response = await request.post(`${APP_ORIGIN}/api/v1/artifacts/${slug}/proposals`, {
    data: { title: input.title ?? 'Proposal', ...(input.summary ? { summary: input.summary } : {}), content: input.content },
    headers: ORIGIN,
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { proposal: { id: string } }).proposal.id;
}

async function publish(request: APIRequestContext, slug: string, content: string, parentVersion: number): Promise<void> {
  const response = await request.put(`${APP_ORIGIN}/api/v1/artifacts/${slug}`, {
    data: { content, parent_version: parentVersion },
    headers: ORIGIN,
  });
  expect(response.status(), await response.text()).toBe(200);
}

function decisions(page: Page) {
  return page.getByTestId('proposals-drawer').getByTestId('proposal-decisions');
}

async function expectBarInViewport(page: Page): Promise<void> {
  const drawer = page.getByTestId('proposals-drawer');
  const accept = drawer.getByTestId('proposal-accept');
  const reject = drawer.getByTestId('proposal-reject');
  await expect(accept).toBeVisible();
  await expect(reject).toBeVisible();
  const viewport = page.viewportSize()!;
  const acceptBox = await accept.boundingBox();
  const rejectBox = await reject.boundingBox();
  expect(acceptBox).not.toBeNull();
  expect(rejectBox).not.toBeNull();
  for (const box of [acceptBox!, rejectBox!]) {
    expect(box.y, 'bar is not above the viewport top').toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, 'bar is not below the viewport').toBeLessThanOrEqual(viewport.height + 1);
  }
  expect(await page.evaluate(() => window.scrollY), 'no scroll was needed to reach the bar').toBe(0);
}

test.describe('review decision bar', () => {
  test('stays in the viewport without scrolling on a long proposal at 1440x900 and 390x844', async ({ browser }) => {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      await signIn(context, `bar-${viewport.width}@example.com`);
      const artifact = await createArtifact(context.request, { title: 'Long review', type: HTML, content: BASE });
      const longBody = Array.from({ length: 18 }, (_, index) => `<p>Section ${index + 1} of the proposed page.</p>`).join('');
      const summary = 'A long reviewer summary that explains the change in detail. '.repeat(14);
      const proposal = await propose(context.request, artifact.slug, {
        title: 'A long proposal',
        summary,
        content: page_('staged-marker', longBody),
      });

      await page.goto(`/a/${artifact.slug}?proposals=1&proposal=${proposal}`);
      const drawer = page.getByTestId('proposals-drawer');
      await expect(drawer.getByTestId('proposal-summary')).toContainText('A long proposal');
      await expect(drawer.getByTestId('proposal-accept')).toBeEnabled({ timeout: 15_000 });

      await expectBarInViewport(page);
      if (viewport.width === 390) {
        const acceptBox = await drawer.getByTestId('proposal-accept').boundingBox();
        const rejectBox = await drawer.getByTestId('proposal-reject').boundingBox();
        expect(Math.abs(acceptBox!.y - rejectBox!.y)).toBeLessThan(2);
        expect(acceptBox!.x).toBeGreaterThan(rejectBox!.x);
      }

      // Scrolling the long review keeps the decision bar pinned in the viewport.
      await page.evaluate(() => window.scrollTo(0, Math.round(document.body.scrollHeight / 3)));
      await expect(drawer.getByTestId('proposal-accept')).toBeInViewport();
      await expect(drawer.getByTestId('proposal-reject')).toBeInViewport();
      await context.close();
    }
  });

  test('keeps merge disabled with a clear reason until the exact comparison is ready', async ({ page, context }) => {
    await signIn(context, 'bar-loading@example.com');
    const artifact = await createArtifact(context.request, { title: 'Loading review', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, { title: 'Wait for preview', content: STAGED });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`**/proposals/${proposal}/render*`, async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('side') === 'staged') await gate;
      await route.continue();
    });

    try {
      await page.goto(`/a/${artifact.slug}?proposals=1&proposal=${proposal}`);
      const drawer = page.getByTestId('proposals-drawer');
      await expect(drawer.getByTestId('proposal-preview-toggle')).toBeVisible();
      await expect(drawer.getByTestId('proposal-accept')).toBeDisabled();
      await expect(decisions(page).getByTestId('proposal-merge-reason')).toContainText('Comparison still loading');
      await expectBarInViewport(page);
      release();
      await expect(drawer.getByTestId('proposal-accept')).toBeEnabled({ timeout: 15_000 });
      await expect(decisions(page).getByTestId('proposal-merge-reason')).toHaveCount(0);
    } finally {
      release();
    }
  });

  test('opens on Changes with merge reachable and risk warnings still visible', async ({ page, context }) => {
    await signIn(context, 'bar-changes@example.com');
    const artifact = await createArtifact(context.request, { title: 'Changes review', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, { title: 'Direct to changes', content: RISKY });

    await page.goto(`/a/${artifact.slug}?view=review&proposal=${proposal}&compare=changes`);
    const drawer = page.getByTestId('proposals-drawer');
    await expect(drawer.getByTestId('proposal-diff')).toContainText('staged-marker');
    await expect(drawer.getByTestId('proposal-comparison-new-capabilities')).toBeVisible();
    await expect(drawer.getByTestId('proposal-comparison-sides')).toBeHidden();
    await expect(drawer.getByTestId('proposal-preview-toggle')).toHaveCount(0);
    await expect(drawer.getByTestId('proposal-accept')).toBeEnabled({ timeout: 15_000 });
  });

  test('clamps a long summary so the preview stays near the top, and expands it on request', async ({ page, context }) => {
    await signIn(context, 'bar-summary@example.com');
    const artifact = await createArtifact(context.request, { title: 'Summary review', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, {
      title: 'Wordy change',
      summary: 'A long reviewer summary that explains the change in detail. '.repeat(14),
      content: STAGED,
    });
    await page.goto(`/a/${artifact.slug}?view=review&proposal=${proposal}`);
    const summary = page.locator('.reviewIntro__summary');
    const toggle = page.getByTestId('proposal-summary-toggle');
    const clamped = (await summary.boundingBox())!.height;
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect((await summary.boundingBox())!.height).toBeGreaterThan(clamped * 1.5);
  });

  test('announces a version conflict and offers Merge anyway in the decision bar', async ({ page, context }) => {
    await signIn(context, 'bar-conflict@example.com');
    const artifact = await createArtifact(context.request, { title: 'Conflict review', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, { title: 'Racing change', content: STAGED });
    await publish(context.request, artifact.slug, page_('live-marker'), 1);

    await page.goto(`/a/${artifact.slug}?proposals=1&proposal=${proposal}`);
    const drawer = page.getByTestId('proposals-drawer');
    await expect(drawer.getByTestId('proposal-accept')).toBeEnabled({ timeout: 15_000 });
    await expect(drawer.getByTestId('proposal-stale-warning')).toBeVisible();
    await drawer.getByTestId('proposal-accept').click();

    const alert = decisions(page).locator('[role="alert"]');
    await expect(alert).toContainText('written against an older version');
    await expect(alert.getByTestId('proposal-force-merge')).toBeVisible();
    await expect(alert.getByTestId('proposal-force-merge')).toBeInViewport();
    await alert.getByTestId('proposal-force-merge').click();
    await expect(drawer).toContainText('merged v3');
  });

  test('shows the owner-only lock reason and disables merge for a non-owner reviewer', async ({ context, browser }) => {
    await signIn(context, 'bar-lock-owner@example.com');
    const artifact = await createArtifact(context.request, { title: 'Locked review', type: 'text/markdown', content: '# v1\n' });
    const proposal = await propose(context.request, artifact.slug, { title: 'Locked change', content: '# v1\n\nchanged\n' });
    const shared = await context.request.post(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/share`, {
      data: { emails: ['bar-lock-editor@example.com'], role: 'editor' },
      headers: ORIGIN,
    });
    expect(shared.ok(), await shared.text()).toBeTruthy();
    const locked = await context.request.post(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/proposal-lock`, {
      data: { agent_proposal_lock: true },
      headers: ORIGIN,
    });
    expect(locked.ok(), await locked.text()).toBeTruthy();

    const editorContext = await browser.newContext();
    const editorPage = await editorContext.newPage();
    await signIn(editorContext, 'bar-lock-editor@example.com');
    await editorPage.goto(`/a/${artifact.slug}?proposals=1&proposal=${proposal}`);
    const drawer = editorPage.getByTestId('proposals-drawer');
    await expect(drawer.getByTestId('proposal-summary')).toContainText('Locked change');
    await expect(drawer.getByTestId('proposal-accept')).toBeDisabled();
    await expect(decisions(editorPage)).toContainText('Only an owner can merge while the proposal lock is on.');
    await expect(decisions(editorPage).getByTestId('proposal-accept')).toBeInViewport();
    await editorContext.close();
  });

  test('keeps risky capability and connector changes visible while Details is closed', async ({ page, context }) => {
    await signIn(context, 'bar-risky@example.com');
    const artifact = await createArtifact(context.request, { title: 'Risky review', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, { title: 'Adds runtime calls', content: RISKY });

    await page.goto(`/a/${artifact.slug}?proposals=1&proposal=${proposal}`);
    const drawer = page.getByTestId('proposals-drawer');
    const preview = drawer.getByTestId('proposal-preview');
    await expect(preview.getByTestId('proposal-comparison-status-staged')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });

    const details = preview.getByTestId('proposal-context');
    await expect(details).not.toHaveAttribute('open', '');
    await expect(preview.getByTestId('proposal-comparison-explanation')).toBeHidden();
    await expect(preview.getByTestId('proposal-comparison-summary')).toContainText('+');
    await expect(preview.getByTestId('proposal-comparison-new-capabilities')).toBeVisible();
    await expect(preview.getByTestId('proposal-comparison-new-capabilities')).toContainText('ai.complete');
    await expect(preview.getByTestId('proposal-comparison-new-capabilities')).toContainText('not declared');
    await expect(preview.getByTestId('proposal-comparison-connector-added')).toBeVisible();
    await expect(preview.getByTestId('proposal-comparison-connector-undeclared')).toBeVisible();
    await expect(preview.getByTestId('proposal-comparison-connector-undeclared')).toContainText('jira/comment_on_issue');
  });

  test('shows the decision bar for slide and Markdown proposals', async ({ page, context }) => {
    await signIn(context, 'bar-types@example.com');
    const deck = await createArtifact(context.request, { title: 'Slide review', type: SLIDES, content: BASE_DECK });
    const slideProposal = await propose(context.request, deck.slug, { title: 'Add a slide', content: STAGED_DECK });
    await page.goto(`/a/${deck.slug}?proposals=1&proposal=${slideProposal}`);
    const slideDrawer = page.getByTestId('proposals-drawer');
    await expect(slideDrawer.getByTestId('slide-comparison')).toBeVisible();
    await expect(slideDrawer.getByTestId('proposal-slide-source-counts')).toBeVisible();
    await expect(slideDrawer.getByTestId('proposal-accept')).toBeEnabled({ timeout: 15_000 });
    await expectBarInViewport(page);
    await expect(slideDrawer.getByTestId('proposal-context')).not.toHaveAttribute('open', '');
    await expect(slideDrawer.getByTestId('proposal-source-diff')).toBeHidden();

    const doc = await createArtifact(context.request, { title: 'Markdown review', type: 'text/markdown', content: '# v1\n' });
    const longMarkdown = `# v1\n\n${Array.from({ length: 30 }, (_, index) => `Line ${index + 1} changed.`).join('\n')}\n`;
    const mdProposal = await propose(context.request, doc.slug, { title: 'Change every line', content: longMarkdown });
    await page.goto(`/a/${doc.slug}?proposals=1&proposal=${mdProposal}`);
    const mdDrawer = page.getByTestId('proposals-drawer');
    await expect(mdDrawer.getByTestId('proposal-diff')).toBeVisible();
    await expect(mdDrawer.getByTestId('proposal-accept')).toBeEnabled({ timeout: 15_000 });
    await expectBarInViewport(page);
    await expect(mdDrawer.getByTestId('proposal-context')).not.toHaveAttribute('open', '');
  });
});

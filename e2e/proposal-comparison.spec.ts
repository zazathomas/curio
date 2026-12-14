import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Proposal comparison (Phase 3.3): the review opens preview-first with both exact sides loaded
 * together and labelled, separates inferred runtime use from inherited declarations/grants and
 * live context, and never substitutes live content for a pruned or mismatched base. A proposal
 * merges content only: it cannot add or request capabilities, connector tools, or grants.
 */

const ORIGIN = { origin: APP_ORIGIN };
const HTML = 'text/html';

const page_ = (marker: string) => `<!doctype html><html><body><h1 data-testid="${marker}">${marker}</h1></body></html>`;

const BASE = [
  '<!doctype html><html><body>',
  '<h1 data-testid="base-marker">base-marker</h1>',
  '<!-- curio.storage.get("draft"); curio.connectors.call("github/search_issues", {}) -->',
  '</body></html>',
].join('\n');

const STAGED = [
  '<!doctype html><html><body>',
  '<h1 data-testid="staged-marker">staged-marker</h1>',
  '<!-- curio.storage.get("draft"); curio.ai.complete({ messages: [] }); curio.connectors.call("github/search_issues", {}); curio.connectors.call("jira/comment_on_issue", {}); curio.connectors.call(toolName, {}) -->',
  '</body></html>',
].join('\n');

const LIVE = page_('live-marker');

interface ProposalBody {
  proposal: { id: string };
}

async function propose(request: APIRequestContext, slug: string, title: string, content: string): Promise<string> {
  const response = await request.post(`${APP_ORIGIN}/api/v1/artifacts/${slug}/proposals`, {
    data: { title, content },
    headers: ORIGIN,
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json() as ProposalBody).proposal.id;
}

async function publish(request: APIRequestContext, slug: string, content: string, parentVersion: number): Promise<void> {
  const response = await request.put(`${APP_ORIGIN}/api/v1/artifacts/${slug}`, {
    data: { content, parent_version: parentVersion },
    headers: ORIGIN,
  });
  expect(response.status(), await response.text()).toBe(200);
}

async function readJson(request: APIRequestContext, path: string): Promise<Record<string, unknown>> {
  const response = await request.get(`${APP_ORIGIN}${path}`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

const drawer = (page: Page) => page.getByTestId('proposals-drawer');
const preview = (page: Page) => drawer(page).getByTestId('proposal-preview');

async function openPreview(page: Page, slug: string, proposalId: string): Promise<void> {
  await page.goto(`/a/${slug}?proposals=1&proposal=${proposalId}`);
  await expect(drawer(page)).toBeVisible();
  await expect(drawer(page).getByTestId('proposal-preview-toggle')).toBeVisible();
  try {
    await expect(preview(page)).toBeVisible({ timeout: 5_000 });
  } catch {
    await drawer(page).getByTestId('proposal-preview-toggle').click();
    await expect(preview(page)).toBeVisible();
  }
}

function sideBody(page: Page, side: 'base' | 'staged') {
  return page.frameLocator(`[data-testid="proposal-comparison-frame-${side}"]`).locator('body');
}

test.describe('proposal comparison', () => {
  test('shows both exact sides, inferred use, inherited declarations and live context before approval', async ({ page, context }) => {
    await signIn(context, 'comparison-owner@example.com');
    const artifact = await createArtifact(context.request, { title: 'Comparison page', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, 'Add a runtime call', STAGED);
    // The artifact moves on; the base side must remain the immutable v1.
    await publish(context.request, artifact.slug, LIVE, 1);

    await openPreview(page, artifact.slug, proposal);
    const baseBody = sideBody(page, 'base');
    const stagedBody = sideBody(page, 'staged');
    await expect(baseBody.getByTestId('base-marker')).toBeVisible({ timeout: 15_000 });
    await expect(stagedBody.getByTestId('staged-marker')).toBeVisible({ timeout: 15_000 });
    await expect(baseBody).not.toContainText('staged-marker');
    await expect(stagedBody).not.toContainText('base-marker');
    await expect(baseBody).not.toContainText('live-marker');
    await expect(stagedBody).not.toContainText('live-marker');

    // Both captions are labelled and carry the exact digest of their payload.
    await expect(preview(page).getByTestId('proposal-comparison-base')).toContainText('Current · v1');
    await expect(preview(page).getByTestId('proposal-comparison-staged')).toContainText('Proposed');
    await expect(preview(page).getByTestId('proposal-comparison-digest-base')).toContainText('sha256:');
    await expect(preview(page).getByTestId('proposal-comparison-digest-staged')).toContainText('sha256:');

    // Inferred use is labelled as inference and separated from inherited declarations. The
    // diagnostics stay collapsed behind one disclosure in the refined review.
    await preview(page).getByTestId('proposal-technical').locator('summary').click();
    const inferred = preview(page).getByTestId('proposal-comparison-inferred');
    await expect(inferred).toContainText('not a declaration');
    await expect(inferred).toContainText('window.curio.ai.complete');
    await expect(inferred).toContainText('window.curio.connectors.call');
    await expect(preview(page).getByTestId('proposal-comparison-inferred-new')).toContainText('ai.complete');
    await expect(preview(page).getByTestId('proposal-comparison-connector-added')).toContainText('jira/comment_on_issue');
    await expect(preview(page).getByTestId('proposal-comparison-connector-undeclared')).toContainText(
      'jira/comment_on_issue',
    );
    // A literal tool plus a dynamic call is still uncertain, never silently treated as complete.
    await expect(preview(page).getByTestId('proposal-comparison-connector-uncertain')).toBeVisible();

    // The artifact's own declarations and grants are inherited; the proposal changes neither.
    const inherited = preview(page).getByTestId('proposal-comparison-inherited');
    await expect(inherited).toContainText('unchanged by this proposal');
    await expect(preview(page).getByTestId('proposal-comparison-inherited-capabilities')).toHaveText('none declared');
    await expect(inherited).toContainText('does not request or change permissions');

    // Live context is shown separately from the exact frames.
    const live = preview(page).getByTestId('proposal-comparison-live');
    await expect(live).toContainText('Live v2');
    await expect(preview(page).getByTestId('proposal-comparison-live-refresh')).toHaveAttribute('data-state', 'no_schedule');
    await expect(live).toContainText('never rendered in either frame');

    // Source metadata is the same exact diff the drawer renders below.
    await expect(preview(page).getByTestId('proposal-comparison-source')).toContainText('base v1');
    await expect(preview(page).getByTestId('proposal-comparison-source-files')).toContainText('content');
    await expect(preview(page).getByTestId('proposal-file-totals')).toContainText('1 modified');

    // Responsive narrow layout: the two labelled sides stack instead of shrinking side by side.
    await page.setViewportSize({ width: 700, height: 900 });
    // The context pane that auto-opened on the wide reader becomes a modal below its breakpoint;
    // close it so the stacked review stays reachable (the page owns Escape, which leaves dialogs).
    const commentsDialog = page.getByRole('dialog', { name: 'Comments' });
    const commentsModalOpen = await commentsDialog.waitFor({ state: 'visible', timeout: 2_000 }).then(() => true).catch(() => false);
    if (commentsModalOpen) {
      await commentsDialog.getByRole('button', { name: 'Close Comments' }).click();
      await expect(commentsDialog).toHaveCount(0);
    }
    const baseBox = await preview(page).getByTestId('proposal-comparison-base').boundingBox();
    const stagedBox = await preview(page).getByTestId('proposal-comparison-staged').boundingBox();
    expect(baseBox).not.toBeNull();
    expect(stagedBox).not.toBeNull();
    expect(stagedBox!.y).toBeGreaterThan(baseBox!.y + baseBox!.height - 1);

    // Approval merges content only: the artifact's permissions are exactly what they were.
    // The proposal is stale (written against v1 while v2 is live), so the drawer asks to merge anyway.
    await drawer(page).getByTestId('proposal-accept').click();
    await expect(drawer(page).getByTestId('proposal-force-merge')).toBeVisible();
    await drawer(page).getByTestId('proposal-force-merge').click();
    await expect(drawer(page)).toContainText('merged v3');
    const view = await readJson(context.request, `/api/v1/artifacts/${artifact.slug}`);
    expect(view.capabilities).toEqual([]);
    expect(view.connector_tools ?? []).toEqual([]);
    expect(view.current_version).toBe(3);
  });

  test('shows a pruned base as unavailable and never substitutes the live content', async ({ page, context }) => {
    await signIn(context, 'comparison-pruned@example.com');
    const artifact = await createArtifact(context.request, { title: 'Pruned base', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, 'Change heading', STAGED);
    await publish(context.request, artifact.slug, LIVE, 1);
    await page.route(`**/proposals/${proposal}/render?side=base`, (route) =>
      route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not_found' }) }),
    );

    await openPreview(page, artifact.slug, proposal);
    await expect(preview(page).getByTestId('proposal-comparison-base-unavailable')).toBeVisible();
    await expect(preview(page).getByTestId('proposal-comparison-frame-base')).toHaveCount(0);
    await expect(sideBody(page, 'staged').getByTestId('staged-marker')).toBeVisible({ timeout: 15_000 });
    await expect(preview(page)).not.toContainText('live-marker');
    await expect(preview(page)).toContainText('never substituted');
  });

  test('discards a descriptor that describes another proposal or side', async ({ page, context }) => {
    await signIn(context, 'comparison-identity@example.com');
    const artifact = await createArtifact(context.request, { title: 'Identity check', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, 'Change heading', STAGED);
    await publish(context.request, artifact.slug, LIVE, 1);
    await page.route(`**/proposals/${proposal}/render?side=base`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'origin',
          src: 'about:blank',
          side: 'base',
          slug: artifact.slug,
          title: 'Another proposal',
          proposal_id: '00000000-0000-4000-8000-000000000000',
          base_version: 1,
          content_sha256: 'a'.repeat(64),
          type: HTML,
          capabilities: [],
          byok_allowed: false,
        }),
      }),
    );

    await openPreview(page, artifact.slug, proposal);
    await expect(preview(page).getByTestId('proposal-comparison-base-error')).toContainText(
      'does not match this proposal, side, base version, or exact comparison digest',
    );
    await expect(preview(page).getByTestId('proposal-comparison-frame-base')).toHaveCount(0);
    await expect(sideBody(page, 'staged').getByTestId('staged-marker')).toBeVisible({ timeout: 15_000 });
    await expect(preview(page)).not.toContainText('live-marker');
  });

  test('discards a descriptor whose exact digest does not match the comparison', async ({ page, context }) => {
    await signIn(context, 'comparison-digest@example.com');
    const artifact = await createArtifact(context.request, { title: 'Digest check', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, 'Change heading', STAGED);
    await page.route(`**/proposals/${proposal}/render?side=base`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'origin',
          src: 'about:blank',
          side: 'base',
          slug: artifact.slug,
          title: 'Same proposal, wrong bytes',
          proposal_id: proposal,
          base_version: 1,
          content_sha256: 'b'.repeat(64),
          type: HTML,
          capabilities: [],
          byok_allowed: false,
        }),
      }),
    );

    await openPreview(page, artifact.slug, proposal);
    await expect(preview(page).getByTestId('proposal-comparison-base-error')).toContainText(
      'exact comparison digest',
    );
    await expect(preview(page).getByTestId('proposal-comparison-frame-base')).toHaveCount(0);
    await expect(sideBody(page, 'staged').getByTestId('staged-marker')).toBeVisible({ timeout: 15_000 });
    await expect(preview(page)).not.toContainText('live-marker');
  });
});

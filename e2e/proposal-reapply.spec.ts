import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Reapplication from the drawer: a stale or superseded patch proposal's original hunks are applied
 * again onto the live version as a new, open proposal that becomes the selection; the original
 * is untouched and nothing is merged or published. A hunk that no longer matches exactly once —
 * because its text is gone, or because it now occurs more than once — fails the whole reapply
 * by position with the server's candidate lines or match lines, and nothing is written, not
 * even for the hunks before it that still matched. The composer can name the proposal a new one
 * explicitly replaces, and superseded proposals stay listed under their own tab.
 *
 * Only a superseded original counts once towards recovery (`curio_proposals_reapplied_total`);
 * a stale-but-open original and a repeated reapply of the same original never do.
 */

const ORIGIN = { origin: APP_ORIGIN };
const MARKDOWN = 'text/markdown';

interface ProposalBody {
  proposal: { id: string };
}

interface ListedProposal {
  id: string;
  title: string;
  status: string;
  stale: boolean;
  base_version: number;
  content_sha256: string;
  revises_proposal_id: string | null;
  link_kind: string | null;
  hunk_count: number | null;
  merged_version: number | null;
  reapply: { eligible: boolean; reason: string | null };
}

/** What must never change on an original: its identity, payload, hunks, lineage and outcome. */
function unchanged({ id, title, status, base_version, content_sha256, revises_proposal_id, link_kind, hunk_count, merged_version }: ListedProposal) {
  return { id, title, status, base_version, content_sha256, revises_proposal_id, link_kind, hunk_count, merged_version };
}

async function propose(request: APIRequestContext, slug: string, body: Record<string, unknown>): Promise<string> {
  const response = await request.post(`${APP_ORIGIN}/api/v1/artifacts/${slug}/proposals`, { data: body, headers: ORIGIN });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json() as ProposalBody).proposal.id;
}

async function publish(request: APIRequestContext, slug: string, content: string, parentVersion: number): Promise<void> {
  const response = await request.put(`${APP_ORIGIN}/api/v1/artifacts/${slug}`, { data: { content, parent_version: parentVersion }, headers: ORIGIN });
  expect(response.status(), await response.text()).toBe(200);
}

async function listProposals(request: APIRequestContext, slug: string, status = 'open'): Promise<ListedProposal[]> {
  const response = await request.get(`${APP_ORIGIN}/api/v1/artifacts/${slug}/proposals?status=${status}`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json() as { proposals: ListedProposal[] }).proposals;
}

async function liveArtifact(request: APIRequestContext, slug: string): Promise<{ current_version: number; content: string }> {
  const response = await request.get(`${APP_ORIGIN}/api/v1/artifacts/${slug}`);
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as { current_version: number; version: { content: string } };
  return { current_version: body.current_version, content: body.version.content };
}

/** Value of the recovery counter on the loopback-only `/metrics`; process-wide, so compare before and after. */
async function reappliedCounter(request: APIRequestContext): Promise<number> {
  const response = await request.get(`${APP_ORIGIN}/metrics`);
  expect(response.status(), await response.text()).toBe(200);
  const match = (await response.text()).match(/^curio_proposals_reapplied_total (\d+)$/m);
  return match === null ? 0 : Number(match[1]);
}

const drawer = (page: Page) => page.getByTestId('proposals-drawer');

async function openOn(page: Page, slug: string, proposalId: string): Promise<void> {
  await page.goto(`/a/${slug}?proposals=1&proposal=${proposalId}`);
  await expect(drawer(page)).toBeVisible();
  await expect(drawer(page).getByTestId('proposal-diff')).toBeVisible();
}

test.describe('proposal reapply from the drawer', () => {
  test('reapplies a stale patch onto the live version as a new selected proposal without publishing or counting recovery', async ({ page, context }) => {
    await signIn(context, 'reapply-drawer-owner@example.com');
    const artifact = await createArtifact(context.request, { title: 'Brief', type: MARKDOWN, content: '# Heading\n\nFirst paragraph.\n' });
    const original = await propose(context.request, artifact.slug, {
      title: 'Rename heading',
      patches: [{ search: '# Heading', replace: '# Title' }],
    });
    // v2 adds a paragraph and leaves the heading alone: the hunk still matches exactly once.
    const v2 = '# Heading\n\nFirst paragraph.\n\nSecond paragraph.\n';
    await publish(context.request, artifact.slug, v2, 1);
    const before = (await listProposals(context.request, artifact.slug)).find((proposal) => proposal.id === original);
    const recoveredBefore = await reappliedCounter(context.request);

    await openOn(page, artifact.slug, original);
    // One open proposal hides the chip list; the selected proposal's stale warning and the
    // reapply offer state the same fact on the review itself.
    await expect(drawer(page).getByTestId('proposal-stale-warning')).toContainText('Stale');
    const offer = drawer(page).getByTestId('proposal-reapply-offer');
    await expect(offer).toContainText('Stale: written against v1 while the artifact is at v2');
    await expect(offer).toContainText('Its 1 hunk can be applied again onto v2 as a new proposal; the original stays as it is and nothing is merged');
    await drawer(page).getByTestId('proposal-reapply').click();
    await expect(drawer(page).getByTestId('proposal-reapply-notice')).toContainText('Reapplied 1 hunk onto v2 as a new, open proposal');

    // The new proposal is the selection, open against v2 and linked to the untouched original.
    await expect(drawer(page).getByRole('heading', { name: 'Rename heading (reapplied to v2)' })).toBeVisible();
    await expect(drawer(page)).toContainText('reapplies Rename heading');
    await expect(drawer(page).getByTestId('proposal-reapply')).toHaveCount(0);
    const open = await listProposals(context.request, artifact.slug);
    expect(open).toHaveLength(2);
    const reapplied = open.find((proposal) => proposal.revises_proposal_id === original);
    expect(reapplied).toMatchObject({ status: 'open', base_version: 2, stale: false, link_kind: 'reapply', hunk_count: 1, reapply: { eligible: false, reason: 'not_stale' } });
    // The original is byte-for-byte the proposal it was: same payload, hunks, lineage and outcome.
    expect(unchanged(open.find((proposal) => proposal.id === original)!)).toEqual(unchanged(before!));
    expect(open.find((proposal) => proposal.id === original)).toMatchObject({ status: 'open', base_version: 1, stale: true, link_kind: null });

    // Nothing was published: the artifact is still v2 with its own content, and a stale-but-open
    // original is not part of the superseded recovery count.
    expect(await liveArtifact(context.request, artifact.slug)).toEqual({ current_version: 2, content: v2 });
    expect(await reappliedCounter(context.request)).toBe(recoveredBefore);
  });

  test('reports the first hunk that no longer matches and writes nothing', async ({ page, context }) => {
    await signIn(context, 'reapply-drawer-mismatch@example.com');
    const artifact = await createArtifact(context.request, { title: 'Mismatch', type: MARKDOWN, content: '# Heading\n\nBody\n' });
    const original = await propose(context.request, artifact.slug, {
      title: 'Two hunks',
      patches: [
        { search: '# Heading', replace: '# Title' },
        { search: 'Body', replace: 'Text' },
      ],
    });
    // v2 renamed the heading: the first hunk no longer matches; the second still would.
    await publish(context.request, artifact.slug, '# Renamed\n\nBody\n', 1);
    const before = (await listProposals(context.request, artifact.slug)).find((proposal) => proposal.id === original);

    await openOn(page, artifact.slug, original);
    await expect(drawer(page).getByTestId('proposal-reapply')).toHaveText('Reapply to v2');
    await drawer(page).getByTestId('proposal-reapply').click();
    const error = drawer(page).getByTestId('proposal-reapply-error');
    await expect(error).toContainText('Hunk 1 of 2 of this proposal no longer matches v2');
    await expect(error).toContainText('Nothing was reapplied; the original is unchanged.');
    const hunk = drawer(page).getByTestId('proposal-reapply-hunk');
    await expect(hunk).toContainText('#1 of 2');
    await expect(hunk).toContainText('not_found');
    await expect(hunk).toContainText('line 1: # Renamed');
    await expect(hunk).not.toContainText('Matches');

    // The original is exactly as it was and no proposal was added.
    const all = await listProposals(context.request, artifact.slug, 'all');
    expect(all).toHaveLength(1);
    expect(unchanged(all[0]!)).toEqual(unchanged(before!));
    expect(all[0]).toMatchObject({ id: original, status: 'open', stale: true, reapply: { eligible: true, reason: null } });
    expect((await liveArtifact(context.request, artifact.slug)).current_version).toBe(2);
  });

  test('refuses a hunk that now matches more than once, after an earlier hunk matched, and writes nothing partial', async ({ page, context }) => {
    await signIn(context, 'reapply-drawer-ambiguous@example.com');
    const artifact = await createArtifact(context.request, { title: 'Ambiguous', type: MARKDOWN, content: '# Heading\n\nBody\n' });
    const original = await propose(context.request, artifact.slug, {
      title: 'Two hunks',
      patches: [
        { search: '# Heading', replace: '# Title' },
        { search: 'Body', replace: 'Text' },
      ],
    });
    // v2 repeats the second hunk's text on another line: the first hunk still matches exactly
    // once, so only a refusal that writes nothing at all keeps the hunks atomic.
    const v2 = '# Heading\n\nBody\n\nBody\n';
    await publish(context.request, artifact.slug, v2, 1);
    const before = (await listProposals(context.request, artifact.slug)).find((proposal) => proposal.id === original);

    await openOn(page, artifact.slug, original);
    await drawer(page).getByTestId('proposal-reapply').click();
    const error = drawer(page).getByTestId('proposal-reapply-error');
    await expect(error).toContainText('Hunk 2 of 2 of this proposal no longer matches v2: its search text now matches more than once.');
    await expect(error).toContainText('Nothing was reapplied; the original is unchanged.');
    await expect(drawer(page).getByTestId('proposal-reapply-notice')).toHaveCount(0);
    const hunk = drawer(page).getByTestId('proposal-reapply-hunk');
    await expect(hunk).toContainText('#2 of 2');
    await expect(hunk).toContainText('ambiguous');
    await expect(hunk).toContainText('lines 3, 5 (exactly one is required)');
    // Candidate lines belong to a hunk that matched nothing; this one matched too often.
    await expect(hunk).not.toContainText('Closest lines');

    // No successor exists — not one carrying only the first hunk — and nothing else changed.
    const all = await listProposals(context.request, artifact.slug, 'all');
    expect(all).toHaveLength(1);
    expect(unchanged(all[0]!)).toEqual(unchanged(before!));
    expect(all[0]).toMatchObject({ id: original, status: 'open', stale: true, hunk_count: 2, reapply: { eligible: true, reason: null } });
    expect(await liveArtifact(context.request, artifact.slug)).toEqual({ current_version: 2, content: v2 });
  });

  test('links a replacement from the composer, surfaces the superseded original, and reapplies it once', async ({ page, context }) => {
    await signIn(context, 'reapply-drawer-revision@example.com');
    const artifact = await createArtifact(context.request, { title: 'Plan', type: MARKDOWN, content: '# Plan\n\nAlpha.\n' });
    const original = await propose(context.request, artifact.slug, {
      title: 'Tighten alpha',
      patches: [{ search: 'Alpha.', replace: 'Alpha changed.' }],
    });

    // The composer names the proposal this one replaces.
    await page.goto(`/a/${artifact.slug}?proposals=1&proposal=${original}`);
    await expect(drawer(page)).toBeVisible();
    await drawer(page).getByTestId('propose-toggle').click();
    await drawer(page).getByLabel('Title').fill('Replacement');
    await drawer(page).getByLabel('Proposed content').fill('# Plan\n\nAlpha. Beta.\n');
    const revises = drawer(page).getByTestId('proposal-revises');
    await revises.click();
    const option = page.getByRole('menuitem', { name: 'Tighten alpha · base v1' });
    await expect(option).toBeVisible();
    await option.click();
    await expect(revises).toHaveAttribute('data-value', original);
    await drawer(page).getByRole('button', { name: 'Stage proposal' }).click();
    await expect(drawer(page)).toContainText('Replacement');
    const open = await listProposals(context.request, artifact.slug);
    expect(open.find((proposal) => proposal.title === 'Replacement')).toMatchObject({
      status: 'open',
      revises_proposal_id: original,
      link_kind: 'revision',
      hunk_count: null,
    });

    // Merging the replacement supersedes the original, which stays listed under its own tab.
    await drawer(page).getByRole('button', { name: /Replacement/ }).first().click();
    await drawer(page).getByTestId('proposal-accept').click();
    await expect(drawer(page).getByRole('button', { name: /^merged$/ })).toHaveAttribute('aria-pressed', 'true');
    await drawer(page).getByRole('button', { name: /^superseded$/ }).click();
    // A single superseded proposal is selected directly (no chip list); its intro names the
    // superseded status and no stale warning is shown for a closed proposal.
    await expect(drawer(page).getByTestId('proposal-summary')).toContainText('Tighten alpha');
    await expect(drawer(page).getByTestId('proposal-summary')).toContainText('superseded');
    await expect(drawer(page).getByTestId('proposal-stale-warning')).toHaveCount(0);
    await expect(drawer(page).getByTestId('proposal-successors')).toContainText('Followed by a revision');
    const offer = drawer(page).getByTestId('proposal-reapply-offer');
    await expect(offer).toContainText('Superseded: written against v1 while the artifact is at v2');
    const recoveredBefore = await reappliedCounter(context.request);
    await drawer(page).getByTestId('proposal-reapply').click();
    await expect(drawer(page).getByRole('heading', { name: 'Tighten alpha (reapplied to v2)' })).toBeVisible();
    await expect(drawer(page).getByTestId('proposal-reapply-notice')).toContainText('onto v2 as a new, open proposal');

    // A superseded original recovered is counted once; the reapplied proposal is open against
    // v2 and unmerged, and the published content is the merged replacement alone.
    const after = await listProposals(context.request, artifact.slug);
    expect(after.filter((proposal) => proposal.link_kind === 'reapply')).toHaveLength(1);
    const reapplied = after.find((proposal) => proposal.link_kind === 'reapply');
    expect(reapplied).toMatchObject({ status: 'open', base_version: 2, revises_proposal_id: original, hunk_count: 1 });
    expect((await listProposals(context.request, artifact.slug, 'superseded')).find((proposal) => proposal.id === original)).toMatchObject({
      status: 'superseded',
      revises_proposal_id: null,
      link_kind: null,
      hunk_count: 1,
    });
    expect(await reappliedCounter(context.request)).toBe(recoveredBefore + 1);
    expect(await liveArtifact(context.request, artifact.slug)).toEqual({ current_version: 2, content: '# Plan\n\nAlpha. Beta.\n' });

    // Applying the same original again creates another linked proposal but never counts twice.
    await drawer(page).getByRole('button', { name: /^superseded$/ }).click();
    await drawer(page).getByRole('button', { name: /Tighten alpha/ }).first().click();
    await expect(drawer(page).getByTestId('proposal-reapply')).toHaveText('Reapply to v2');
    await drawer(page).getByTestId('proposal-reapply').click();
    await expect(drawer(page).getByTestId('proposal-reapply-notice')).toBeVisible();
    const again = await listProposals(context.request, artifact.slug);
    const linked = again.filter((proposal) => proposal.link_kind === 'reapply');
    expect(linked).toHaveLength(2);
    expect(linked.map((proposal) => proposal.revises_proposal_id)).toEqual([original, original]);
    expect(await reappliedCounter(context.request)).toBe(recoveredBefore + 1);
    expect(await liveArtifact(context.request, artifact.slug)).toEqual({ current_version: 2, content: '# Plan\n\nAlpha. Beta.\n' });
  });
});

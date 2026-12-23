import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Slide proposals are reviewed slide by slide in the proposals drawer: the base version's deck
 * against the staged deck, aligned around unchanged slides, with labelled before/after
 * thumbnails for every edited, added, and removed slide and runs of unchanged slides collapsed.
 * The thumbnails come from the exact proposal through the permission-checked slide-diff read —
 * never from the artifact's live content, never from another proposal, and never for a viewer
 * who may not read the proposal at all. The source diff stays one disclosure away.
 */

const ORIGIN = { origin: APP_ORIGIN };
const slide = (title: string, body: string) => `${title}\n\n${body}`;
const ONE = slide('# One', 'First slide body.');
const TWO = slide('# Two', 'Second slide body.');
const THREE = slide('# Three', 'Third slide body.');
const deck = (...slides: string[]) => `${slides.join('\n\n---\n\n')}\n`;
const BASE = deck(ONE, TWO, THREE, slide('# Four', 'Fourth slide body.'));
/**
 * Slide 2 edited, a slide inserted after it, slide 4 dropped; slides 1 and 3 are untouched. The
 * inserted slide precedes the unchanged slide 3, so the alignment pairs it with neither neighbour
 * and the review shows exactly one edited, one added, and one removed slide.
 */
const PROPOSED = deck(ONE, slide('# Two', 'Second slide, tightened.'), slide('# New slide', 'Inserted slide body.'), THREE);

interface ProposalBody {
  proposal: { id: string };
}

async function propose(request: APIRequestContext, slug: string, title: string, content: string): Promise<{ id: string }> {
  const response = await request.post(`/api/v1/artifacts/${slug}/proposals`, { data: { title, content }, headers: ORIGIN });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json() as ProposalBody).proposal;
}

const drawer = (page: Page) => page.getByTestId('proposals-drawer');
const changeRow = (page: Page, kind: string) => drawer(page).locator(`[data-testid="slide-change-row"][data-kind="${kind}"]`);
const thumbnail = (page: Page, side: 'base' | 'staged', index: number | null) =>
  drawer(page).locator(`[data-testid="slide-thumbnail"][data-side="${side}"]${index === null ? '[data-empty="true"]' : `[data-slide-index="${index}"]`}`);

test.describe('slide proposal review', () => {
  test('shows exact before/after thumbnails for edited, added and removed slides with unchanged runs collapsed', async ({ page, context }) => {
    await signIn(context, 'slide-review-owner@example.com');
    const deck = await createArtifact(context.request, { title: 'Review deck', type: 'application/vnd.curio.slides', content: BASE });
    const proposal = await propose(context.request, deck.slug, 'Tighten slide two', PROPOSED);

    // The artifact advances before the review opens: the comparison must still show v1, the proposal's base.
    const advance = await context.request.put(`/api/v1/artifacts/${deck.slug}`, {
      data: { content: `${BASE.replace('First slide body.', 'First slide body, rewritten in v2.')}`, parent_version: 1 },
      headers: ORIGIN,
    });
    expect(advance.status(), await advance.text()).toBe(200);

    await page.goto(`/a/${deck.slug}?proposals=1&proposal=${proposal.id}`);
    await expect(drawer(page)).toBeVisible();
    const comparison = drawer(page).getByTestId('slide-comparison');
    await expect(comparison).toBeVisible();
    await expect(comparison).toContainText('base v1 → proposal');
    await expect(comparison).toContainText('1 edited · 1 added · 1 removed');

    // Slide 1 is unchanged: a collapsed run that names the slide, with no thumbnails until opened.
    const run = comparison.locator('[data-testid="slide-unchanged-run"]').first();
    await expect(run).toHaveAttribute('data-count', '1');
    await expect(run).toHaveAttribute('data-open', 'false');
    await expect(run).toContainText('1 unchanged slide · slide 1');
    await expect(run.locator('[data-testid="slide-thumbnail"]')).toHaveCount(0);

    // Slide 2 edited: a before thumbnail from v1 (not the live v2 text) and an after thumbnail from the proposal.
    const edited = changeRow(page, 'changed');
    await expect(edited).toHaveCount(1);
    await expect(edited).toContainText('Slide 2 edited');
    const before = thumbnail(page, 'base', 2);
    await expect(before).toHaveAttribute('aria-label', 'Before · base v1 · slide 2');
    await expect(before).toContainText('Second slide body.');
    await expect(before).not.toContainText('rewritten in v2');
    await expect(thumbnail(page, 'staged', 2)).toHaveAttribute('aria-label', 'After · proposal · slide 2');
    await expect(thumbnail(page, 'staged', 2)).toContainText('Second slide, tightened.');

    // An inserted slide has no "before"; a removed slide has no "after". Each side keeps its own
    // numbering: the inserted slide is the proposal's slide 3, the dropped one the base's slide 4.
    const added = changeRow(page, 'added');
    await expect(added).toContainText('Slide 3 added');
    await expect(thumbnail(page, 'base', null)).toHaveCount(1);
    await expect(thumbnail(page, 'staged', 3)).toHaveAttribute('aria-label', 'After · proposal · slide 3');
    await expect(thumbnail(page, 'staged', 3)).toContainText('Inserted slide body.');
    const removed = changeRow(page, 'removed');
    await expect(removed).toContainText('Slide 4 removed');
    await expect(thumbnail(page, 'staged', null)).toHaveCount(1);
    await expect(thumbnail(page, 'base', 4)).toContainText('Fourth slide body.');

    // Thumbnails are scaled previews, not navigation: links inside them are inert.
    expect(await thumbnail(page, 'base', 2).locator('a').count()).toBe(0);

    // Unchanged slides render once their run is opened, as the proposal's identical copy: slide 1
    // shows the base text, never the live v2 rewrite, and slide 3 keeps its base text after the insert.
    await run.locator('summary').click();
    await expect(run).toHaveAttribute('data-open', 'true');
    await expect(thumbnail(page, 'staged', 1)).toContainText('First slide body.');
    await expect(comparison).not.toContainText('rewritten in v2');
    const laterRun = comparison.locator('[data-testid="slide-unchanged-run"]').nth(1);
    await expect(laterRun).toContainText('1 unchanged slide · slide 3');
    await laterRun.locator('summary').click();
    await expect(thumbnail(page, 'staged', 4)).toContainText('Third slide body.');

    // The source diff is still there, collapsed inside the supporting Details disclosure.
    await drawer(page).getByTestId('proposal-context').locator(':scope > summary').click();
    const source = drawer(page).getByTestId('proposal-source-diff');
    await expect(source).toContainText('Source diff');
    await expect(source.getByTestId('proposal-diff')).toContainText('+Second slide, tightened.');
    await source.locator('summary').click();
    await expect(source.getByTestId('proposal-diff')).toBeVisible();

    // The exact slide payload is also readable through the API, from the base version.
    const slideDiff = await context.request.get(`/api/v1/artifacts/${deck.slug}/proposals/${proposal.id}/slide-diff`);
    expect(slideDiff.status()).toBe(200);
    const payload = (await slideDiff.json()) as { status: string; from: { version: number }; base: { slides: { markdown: string }[] } };
    expect(payload.status).toBe('ok');
    expect(payload.from.version).toBe(1);
    expect(payload.base.slides[0]?.markdown).toContain('First slide body.');
    expect(payload.base.slides[0]?.markdown).not.toContain('rewritten in v2');
  });

  test('switching proposals drops the previous comparison and never shows an unreadable or foreign one', async ({ page, context, browser }) => {
    await signIn(context, 'slide-switch-owner@example.com');
    const deck = await createArtifact(context.request, { title: 'Switch deck', type: 'application/vnd.curio.slides', content: BASE });
    const first = await propose(context.request, deck.slug, 'First change', PROPOSED);
    const second = await propose(context.request, deck.slug, 'Second change', `${BASE}\n\n---\n\n# Appended\n\nAppended slide body.\n`);
    const other = await createArtifact(context.request, { title: 'Other deck', type: 'application/vnd.curio.slides', content: BASE });
    const foreign = await propose(context.request, other.slug, 'Foreign change', PROPOSED);

    // A viewer may open the artifact and its proposals list, but cannot read a proposal body.
    const share = await context.request.post(`/api/v1/artifacts/${deck.slug}/share`, { data: { emails: ['slide-viewer@example.com'], role: 'viewer' }, headers: ORIGIN });
    expect(share.ok(), await share.text()).toBeTruthy();
    const viewerContext = await browser.newContext();
    await signIn(viewerContext, 'slide-viewer@example.com');
    const viewerDiff = await viewerContext.request.get(`/api/v1/artifacts/${deck.slug}/proposals/${first.id}/slide-diff`);
    expect(viewerDiff.status()).toBe(403);
    expect(await viewerDiff.text()).not.toContain('tightened');
    const mismatch = await context.request.get(`/api/v1/artifacts/${deck.slug}/proposals/${foreign.id}/slide-diff`);
    expect(mismatch.status()).toBe(404);
    await viewerContext.close();

    await page.goto(`/a/${deck.slug}?proposals=1&proposal=${first.id}`);
    const comparison = drawer(page).getByTestId('slide-comparison');
    await expect(comparison).toContainText('1 edited · 1 added · 1 removed');
    await expect(thumbnail(page, 'staged', 2)).toContainText('Second slide, tightened.');

    // Picking the other row replaces the comparison: the first proposal's slides are gone and the
    // second proposal is the one selected (its own handoff button proves which).
    await drawer(page).getByRole('button', { name: /Second change/ }).click();
    await expect(drawer(page).locator(`[data-testid="review-item-handoff"][data-target-id="${second.id}"]`)).toBeVisible();
    await expect(comparison).toContainText('0 edited · 1 added · 0 removed');
    await expect(drawer(page)).not.toContainText('Second slide, tightened.');
    await expect(thumbnail(page, 'staged', 5)).toContainText('Appended slide body.');
    await expect(changeRow(page, 'changed')).toHaveCount(0);
    // The collapsed run covers the four untouched slides; opening it shows them.
    const run = comparison.locator('[data-testid="slide-unchanged-run"]');
    await expect(run).toHaveAttribute('data-count', '4');
    await expect(run).toContainText('4 unchanged slides · slides 1–4');
  });
});

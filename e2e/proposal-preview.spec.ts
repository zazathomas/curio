import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, RENDER_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Proposal preview in the drawer: an authorized reviewer of an HTML or React proposal sees the
 * exact base version or the exact staged output — never the live content — in an opaque
 * `sandbox="allow-scripts"` frame with no privileged bridge, on both delivery modes
 * (RENDER_ORIGIN and the single-host srcdoc fallback), at a desktop or a mobile CSS width. The
 * startup checks run on the proposed output only and are recorded on that proposal alone: no
 * published-version run, no publication, no merge, and another proposal never shows them. A
 * preview or run that lands after the reviewer switched proposals or closed the drawer is
 * discarded.
 *
 * A failed check is answered by an explicitly linked revision, checked the same way. Until a
 * reviewer merges that revision nothing published changes; the merge alone counts the original
 * once as corrected by revision (`curio_proposals_corrected_by_revision_total`).
 */

const ORIGIN = { origin: APP_ORIGIN };
const HTML = 'text/html';
const REACT = 'application/vnd.curio.react';

const page_ = (marker: string) =>
  `<!doctype html><html><body><h1 data-testid="${marker}">${marker}</h1></body></html>`;
/** A React artifact whose only text node names the marker. */
const component = (marker: string) =>
  ['export default function App() {', `  return <main className="p-4"><h1 data-testid="${marker}">${marker}</h1></main>;`, '}'].join('\n');

const BASE = page_('base-marker');
const STAGED = page_('staged-marker');
const LIVE = page_('live-marker');

const THROWS =
  '<!doctype html><html><body><h1 data-testid="staged-marker">staged-marker</h1><script>\n  throw new Error("immediate failure");\n</script></body></html>';

/** Throws only while starting at a mobile CSS width (the mobile check frame is 390px wide). */
const MOBILE_ONLY_THROWS = [
  '<!doctype html><html><body><h1 data-testid="staged-marker">staged-marker</h1>',
  '<script>',
  '  if (window.innerWidth < 500) { throw new Error("mobile-only failure"); }',
  '</script></body></html>',
].join('\n');

interface ProposalBody {
  proposal: { id: string };
}

interface ListedProposal {
  id: string;
  title: string;
  status: string;
  revises_proposal_id: string | null;
  link_kind: string | null;
}

async function propose(request: APIRequestContext, slug: string, title: string, content: string, origin = APP_ORIGIN): Promise<string> {
  const response = await request.post(`${origin}/api/v1/artifacts/${slug}/proposals`, { data: { title, content }, headers: { origin } });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json() as ProposalBody).proposal.id;
}

async function publish(request: APIRequestContext, slug: string, content: string, parentVersion: number): Promise<void> {
  const response = await request.put(`${APP_ORIGIN}/api/v1/artifacts/${slug}`, { data: { content, parent_version: parentVersion }, headers: ORIGIN });
  expect(response.status(), await response.text()).toBe(200);
}

const drawer = (page: Page) => page.getByTestId('proposals-drawer');
const preview = (page: Page) => drawer(page).getByTestId('proposal-preview');

/** The document frame of one comparison side: the shell itself (origin) or its nested srcdoc frame. */
function sideBody(page: Page, side: 'base' | 'staged', mode: 'origin' | 'srcdoc') {
  const host = page.frameLocator(`[data-testid="proposal-comparison-frame-${side}"]`);
  return mode === 'origin' ? host.locator('body') : host.frameLocator('iframe[srcdoc]').locator('body');
}

async function expectOpaqueOrigin(body: ReturnType<Page['locator']>): Promise<void> {
  expect(
    await body.evaluate(() => {
      try {
        return window.parent.document !== null;
      } catch {
        return false;
      }
    }),
  ).toBe(false);
}

/** Read an authenticated JSON route; a single-host deployment has its own origin and session. */
async function readJson(request: APIRequestContext, path: string, origin = APP_ORIGIN): Promise<Record<string, unknown>> {
  const response = await request.get(`${origin}${path}`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

async function listIds(request: APIRequestContext, slug: string): Promise<string[]> {
  const listed = await readJson(request, `/api/v1/artifacts/${slug}/proposals?status=open`);
  return (listed.proposals as { id: string }[]).map((proposal) => proposal.id);
}

async function listOpen(request: APIRequestContext, slug: string): Promise<ListedProposal[]> {
  const listed = await readJson(request, `/api/v1/artifacts/${slug}/proposals?status=open`);
  return listed.proposals as ListedProposal[];
}

async function proposalChecks(request: APIRequestContext, slug: string, proposalId: string, origin = APP_ORIGIN): Promise<Record<string, unknown>> {
  return readJson(request, `/api/v1/artifacts/${slug}/proposals/${proposalId}/checks`, origin);
}

async function liveArtifact(request: APIRequestContext, slug: string): Promise<{ current_version: number; content: string }> {
  const view = await readJson(request, `/api/v1/artifacts/${slug}`);
  return { current_version: view.current_version as number, content: (view.version as { content: string }).content };
}

async function expectNoVersionFindings(request: APIRequestContext, slug: string, versions: number[], origin = APP_ORIGIN): Promise<void> {
  for (const version of versions) {
    const view = await readJson(request, `/api/v1/artifacts/${slug}/checks?version=${version}`, origin);
    expect(view.runs, `version ${version}`).toEqual([]);
    expect(view.status, `version ${version}`).toBeNull();
  }
}

/**
 * Value of one proposal counter on `/metrics` (loopback scrape only). The counters are
 * process-wide, so callers compare the value before and after an action; a counter that has
 * never fired carries no line at all.
 */
async function proposalCounter(request: APIRequestContext, name: 'corrected_by_revision' | 'reapplied'): Promise<number> {
  const response = await request.get(`${APP_ORIGIN}/metrics`);
  expect(response.status(), await response.text()).toBe(200);
  const match = (await response.text()).match(new RegExp(`^curio_proposals_${name}_total (\\d+)$`, 'm'));
  return match === null ? 0 : Number(match[1]);
}

async function openOn(page: Page, slug: string, proposalId: string): Promise<void> {
  await page.goto(`/a/${slug}?proposals=1&proposal=${proposalId}`);
  await expect(drawer(page)).toBeVisible();
  await expect(drawer(page).getByTestId('proposal-preview-toggle')).toBeVisible();
  // Preview-first: the comparison opens once the diff names an HTML/React payload. Keep the
  // explicit toggle fallback for a slow response so the helper is not timing-dependent.
  try {
    await expect(preview(page)).toBeVisible({ timeout: 5_000 });
  } catch {
    await drawer(page).getByTestId('proposal-preview-toggle').click();
    await expect(preview(page)).toBeVisible();
  }
}

async function runChecks(page: Page): Promise<void> {
  await preview(page).getByTestId('proposal-checks-run').click();
  await expect(preview(page).getByTestId('checks-report')).toBeVisible();
  await expect(preview(page).getByTestId('proposal-checks-submit')).toBeEnabled();
}

async function record(page: Page): Promise<void> {
  await preview(page).getByTestId('proposal-checks-submit').click();
  await expect(preview(page).getByTestId('proposal-checks-submitted')).toBeVisible();
}

async function runAndRecord(page: Page): Promise<void> {
  await runChecks(page);
  await record(page);
}

async function selectReplaces(page: Page, originalId: string, label: string): Promise<void> {
  const revises = drawer(page).getByTestId('proposal-revises');
  await revises.click();
  const option = page.getByRole('menuitem', { name: label });
  await expect(option).toBeVisible();
  await option.click();
  await expect(revises).toHaveAttribute('data-value', originalId);
}

test.describe('proposal preview and startup checks', () => {
  test('shows the exact stale base and the proposed output on RENDER_ORIGIN, and records checks on the proposal only', async ({ page, context }) => {
    await signIn(context, 'preview-owner@example.com');
    const artifact = await createArtifact(context.request, { title: 'Preview page', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, 'Change heading', STAGED);
    const other = await propose(context.request, artifact.slug, 'Other change', page_('other-marker'));
    // An unchecked proposal has no history of its own.
    expect(await proposalChecks(context.request, artifact.slug, other)).toMatchObject({
      proposal_id: other,
      status: null,
      runs: [],
    });
    // The artifact moves on to v2 before the review opens: neither side may show the live content.
    await publish(context.request, artifact.slug, LIVE, 1);

    await openOn(page, artifact.slug, proposal);
    const baseFrame = preview(page).getByTestId('proposal-comparison-frame-base');
    const stagedFrame = preview(page).getByTestId('proposal-comparison-frame-staged');
    await expect(baseFrame).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(stagedFrame).toHaveAttribute('sandbox', 'allow-scripts');
    // Both exact sides load together: neither is the live v2.
    expect(await baseFrame.getAttribute('src')).toMatch(new RegExp(`^${RENDER_ORIGIN}/r/${artifact.slug}/p/${proposal}/base/`));
    expect(await stagedFrame.getAttribute('src')).toMatch(new RegExp(`^${RENDER_ORIGIN}/r/${artifact.slug}/p/${proposal}/staged/`));
    const baseBody = sideBody(page, 'base', 'origin');
    const stagedBody = sideBody(page, 'staged', 'origin');
    await expect(baseBody.getByTestId('base-marker')).toBeVisible({ timeout: 15_000 });
    await expect(stagedBody.getByTestId('staged-marker')).toBeVisible({ timeout: 15_000 });
    await expect(baseBody).not.toContainText('staged-marker');
    await expect(stagedBody).not.toContainText('base-marker');
    await expect(baseBody).not.toContainText('live-marker');
    await expect(stagedBody).not.toContainText('live-marker');
    await expectOpaqueOrigin(baseBody);
    await expectOpaqueOrigin(stagedBody);
    await expect(preview(page).getByTestId('proposal-comparison-status-base')).toHaveAttribute('data-state', 'ready');
    await expect(preview(page).getByTestId('proposal-comparison-status-staged')).toHaveAttribute('data-state', 'ready');
    // The frames keep their explicit desktop CSS viewport regardless of the drawer width.
    await expect.poll(() => stagedBody.evaluate(() => window.innerWidth)).toBe(1280);

    // Startup checks run both viewports on the proposed output only.
    await expect(preview(page)).toContainText('never the base');
    await runChecks(page);
    const runFrames = preview(page).getByTestId('proposal-checks-previews');
    await expect(runFrames.getByTestId('check-frame-desktop')).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(runFrames.getByTestId('check-frame-mobile')).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(page.frameLocator('[data-testid="check-frame-mobile"]').getByTestId('staged-marker')).toBeVisible();
    await expect(preview(page).getByTestId('checks-report')).toContainText('Both previews started without errors in this browser.');
    await expect(preview(page).getByTestId('checks-report-desktop')).toHaveAttribute('data-outcome', 'pass');
    await expect(preview(page).getByTestId('checks-report-mobile')).toHaveAttribute('data-outcome', 'pass');
    await record(page);
    await expect(preview(page).getByTestId('proposal-checks-recorded')).toContainText('Pass');

    // Findings live on this proposal: nothing was published, merged, or recorded on a version.
    const recorded = await proposalChecks(context.request, artifact.slug, proposal);
    expect(recorded).toMatchObject({ proposal_id: proposal, proposal_status: 'open', base_version: 1, current_version: 2, status: 'pass' });
    expect((recorded.runs as unknown[]).length).toBe(1);
    await expectNoVersionFindings(context.request, artifact.slug, [1, 2]);
    expect(await liveArtifact(context.request, artifact.slug)).toEqual({ current_version: 2, content: LIVE });
    const diff = await readJson(context.request, `/api/v1/artifacts/${artifact.slug}/proposals/${proposal}/diff`);
    expect((diff.proposal as { status: string }).status).toBe('open');

    // Another proposal starts with no history of its own and opens previewed.
    await drawer(page).getByRole('button', { name: /Other change/ }).click();
    await expect(drawer(page).getByRole('heading', { name: 'Other change' })).toBeVisible();
    await expect(preview(page)).toBeVisible();
    await expect(preview(page).getByTestId('proposal-checks-never-recorded')).toBeVisible();
    await expect(preview(page).getByTestId('proposal-checks-recorded')).toHaveCount(0);
    await expect(drawer(page)).not.toContainText('Recorded on this proposal');
  });

  test('previews a React proposal from its compiled bundle on both sides and records checks on the proposal only', async ({ page, context }) => {
    await signIn(context, 'preview-react-owner@example.com');
    const artifact = await createArtifact(context.request, { title: 'Preview widget', type: REACT, content: component('base-marker') });
    const proposal = await propose(context.request, artifact.slug, 'Rename label', component('staged-marker'));
    await publish(context.request, artifact.slug, component('live-marker'), 1);

    await openOn(page, artifact.slug, proposal);
    const baseFrame = preview(page).getByTestId('proposal-comparison-frame-base');
    const stagedFrame = preview(page).getByTestId('proposal-comparison-frame-staged');
    await expect(baseFrame).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(stagedFrame).toHaveAttribute('sandbox', 'allow-scripts');
    // The base side compiles the immutable v1 source; the staged side its own compiled bundle.
    expect(await baseFrame.getAttribute('src')).toMatch(new RegExp(`^${RENDER_ORIGIN}/r/${artifact.slug}/p/${proposal}/base/`));
    expect(await stagedFrame.getAttribute('src')).toMatch(new RegExp(`^${RENDER_ORIGIN}/r/${artifact.slug}/p/${proposal}/staged/`));
    const baseBody = sideBody(page, 'base', 'origin');
    const stagedBody = sideBody(page, 'staged', 'origin');
    await expect(baseBody.getByTestId('base-marker')).toBeVisible({ timeout: 15_000 });
    await expect(stagedBody.getByTestId('staged-marker')).toBeVisible({ timeout: 15_000 });
    await expect(baseBody).not.toContainText('staged-marker');
    await expect(stagedBody).not.toContainText('base-marker');
    await expect(baseBody).not.toContainText('live-marker');
    await expect(stagedBody).not.toContainText('live-marker');
    await expectOpaqueOrigin(baseBody);
    await expectOpaqueOrigin(stagedBody);
    await expect(preview(page).getByTestId('proposal-comparison-status-base')).toHaveAttribute('data-state', 'ready');
    await expect(preview(page).getByTestId('proposal-comparison-status-staged')).toHaveAttribute('data-state', 'ready');
    await expect(preview(page)).toContainText('Current · v1');

    await runAndRecord(page);
    await expect(preview(page).getByTestId('checks-report-desktop')).toHaveAttribute('data-outcome', 'pass');
    await expect(preview(page).getByTestId('checks-report-mobile')).toHaveAttribute('data-outcome', 'pass');
    expect(await proposalChecks(context.request, artifact.slug, proposal)).toMatchObject({
      proposal_id: proposal,
      proposal_status: 'open',
      status: 'pass',
      runs: [{ proposal_id: proposal, desktop: { outcome: 'pass', error: null }, mobile: { outcome: 'pass', error: null } }],
    });
    await expectNoVersionFindings(context.request, artifact.slug, [1, 2]);
    expect(await liveArtifact(context.request, artifact.slug)).toEqual({ current_version: 2, content: component('live-marker') });
  });

  for (const [label, type, base, staged] of [
    ['HTML', HTML, BASE, STAGED],
    ['React', REACT, component('base-marker'), component('staged-marker')],
  ] as const) {
    test('single-host checks: ' + label + ' srcdoc previews nest an opaque allow-scripts frame', async ({ browser }) => {
      const origin = 'http://127.0.0.1:' + (Number(new URL(APP_ORIGIN).port) + 3);
      const context = await browser.newContext({ baseURL: origin });
      try {
        await signIn(context, `preview-fallback-${label.toLowerCase()}@example.com`, origin);
        const artifact = await createArtifact(context.request, { title: `Fallback ${label}`, type, content: base }, origin);
        const proposal = await propose(context.request, artifact.slug, 'Change label', staged, origin);
        const page = await context.newPage();
        await openOn(page, artifact.slug, proposal);
        const baseHost = page.frameLocator('[data-testid="proposal-comparison-frame-base"]');
        const stagedHost = page.frameLocator('[data-testid="proposal-comparison-frame-staged"]');
        expect(await page.getByTestId('proposal-comparison-frame-base').getAttribute('src')).toBe('/sandbox/srcdoc-host');
        expect(await page.getByTestId('proposal-comparison-frame-staged').getAttribute('src')).toBe('/sandbox/srcdoc-host');
        await expect(baseHost.locator('iframe[srcdoc]')).toHaveAttribute('sandbox', 'allow-scripts');
        await expect(stagedHost.locator('iframe[srcdoc]')).toHaveAttribute('sandbox', 'allow-scripts');
        const baseBody = sideBody(page, 'base', 'srcdoc');
        const stagedBody = sideBody(page, 'staged', 'srcdoc');
        await expect(baseBody.getByTestId('base-marker')).toBeVisible({ timeout: 15_000 });
        await expect(stagedBody.getByTestId('staged-marker')).toBeVisible({ timeout: 15_000 });
        await expect(baseBody).not.toContainText('staged-marker');
        await expect(stagedBody).not.toContainText('base-marker');
        await expectOpaqueOrigin(baseBody);
        await expectOpaqueOrigin(stagedBody);
        await runAndRecord(page);
        await expect(preview(page).getByTestId('checks-report-desktop')).toHaveAttribute('data-outcome', 'pass');
        await expect(preview(page).getByTestId('checks-report-mobile')).toHaveAttribute('data-outcome', 'pass');
        const recorded = await proposalChecks(context.request, artifact.slug, proposal, origin);
        expect(recorded).toMatchObject({ proposal_id: proposal, status: 'pass' });
        await expectNoVersionFindings(context.request, artifact.slug, [1], origin);
      } finally {
        await context.close();
      }
    });
  }

  test('records an error on the proposal only and surfaces the script failure in the preview', async ({ page, context }) => {
    await signIn(context, 'preview-throw@example.com');
    const artifact = await createArtifact(context.request, { title: 'Throwing page', type: HTML, content: BASE });
    const proposal = await propose(context.request, artifact.slug, 'Break it', THROWS);

    await openOn(page, artifact.slug, proposal);
    await expect(preview(page).getByTestId('proposal-comparison-runtime-error-staged')).toHaveText(
      /Script error: (?:Uncaught )?Error: immediate failure \(line \d+, column \d+\)/,
    );
    await expect(preview(page).getByTestId('proposal-comparison-runtime-error-base')).toHaveCount(0);
    await runAndRecord(page);
    const recorded = await proposalChecks(context.request, artifact.slug, proposal);
    expect(recorded).toMatchObject({
      proposal_id: proposal,
      status: 'error',
      runs: [{ proposal_id: proposal, desktop: { outcome: 'error', error: { category: 'runtime' } } }],
    });
    expect(JSON.stringify(recorded)).not.toContain('immediate failure');
    await expectNoVersionFindings(context.request, artifact.slug, [1]);
  });

  test('answers a mobile-only startup failure with a linked, passing revision and changes nothing published until that revision is merged', async ({ page, context }) => {
    await signIn(context, 'preview-revision@example.com');
    const artifact = await createArtifact(context.request, { title: 'Mobile page', type: HTML, content: BASE });
    const original = await propose(context.request, artifact.slug, 'Break mobile', MOBILE_ONLY_THROWS);
    const FIXED = page_('fixed-marker');

    // The exact base starts while the proposed output throws at mobile width; the staged frame
    // surfaces the failure and the startup checks record it on the proposal only.
    await openOn(page, artifact.slug, original);
    const baseBody = sideBody(page, 'base', 'origin');
    const stagedBody = sideBody(page, 'staged', 'origin');
    await expect(baseBody.getByTestId('base-marker')).toBeVisible({ timeout: 15_000 });
    await expect(preview(page).getByTestId('proposal-comparison-runtime-error-base')).toHaveCount(0);
    await expect(stagedBody.getByTestId('staged-marker')).toBeVisible({ timeout: 15_000 });
    // The staged preview runs at desktop width; the mobile-only failure is measured by the checks.
    await runChecks(page);
    await expect(preview(page).getByTestId('checks-report')).toContainText('Mobile preview reported an error while starting.');
    await expect(preview(page).getByTestId('checks-report-desktop')).toHaveAttribute('data-outcome', 'pass');
    await expect(preview(page).getByTestId('checks-report-mobile')).toHaveAttribute('data-outcome', 'error');
    await expect(preview(page).getByTestId('checks-report-mobile')).toContainText(
      /Script error: (?:Uncaught )?Error: mobile-only failure \(line \d+, column \d+\)/,
    );
    await record(page);
    expect(await proposalChecks(context.request, artifact.slug, original)).toMatchObject({
      proposal_id: original,
      proposal_status: 'open',
      status: 'error',
      runs: [{ proposal_id: original, desktop: { outcome: 'pass', error: null }, mobile: { outcome: 'error', error: { category: 'runtime' } } }],
    });
    await expectNoVersionFindings(context.request, artifact.slug, [1]);

    // The fix is a new proposal that names the failed one, staged from the drawer's composer.
    const correctedBefore = await proposalCounter(context.request, 'corrected_by_revision');
    await drawer(page).getByTestId('propose-toggle').click();
    await drawer(page).getByLabel('Title').fill('Fix mobile');
    await drawer(page).getByLabel('Proposed content').fill(FIXED);
    await selectReplaces(page, original, 'Break mobile · base v1');
    await drawer(page).getByRole('button', { name: 'Stage proposal' }).click();
    const revision = (await listOpen(context.request, artifact.slug)).find((proposal) => proposal.title === 'Fix mobile');
    expect(revision).toMatchObject({ status: 'open', revises_proposal_id: original, link_kind: 'revision' });
    expect(await proposalChecks(context.request, artifact.slug, original)).toMatchObject({ proposal_status: 'open', status: 'error' });
    expect(await proposalCounter(context.request, 'corrected_by_revision')).toBe(correctedBefore);

    // The revision is checked the same way and starts cleanly at both widths.
    await drawer(page).getByRole('button', { name: /Fix mobile/ }).first().click();
    await expect(drawer(page).getByRole('heading', { name: 'Fix mobile' })).toBeVisible();
    await expect(drawer(page)).toContainText('revises Break mobile');
    await expect(preview(page)).toBeVisible();
    await expect(preview(page).getByTestId('proposal-checks-never-recorded')).toBeVisible();
    await expect(preview(page).getByTestId('proposal-checks-recorded')).toHaveCount(0);
    await runAndRecord(page);
    expect(await proposalChecks(context.request, artifact.slug, revision!.id)).toMatchObject({
      proposal_id: revision!.id,
      status: 'pass',
      runs: [{ proposal_id: revision!.id, desktop: { outcome: 'pass' }, mobile: { outcome: 'pass' } }],
    });

    // Recording on the revision changes nothing published and counts nothing yet: the original
    // still fails its latest check, v1 is still live, and no version has a finding.
    expect(await liveArtifact(context.request, artifact.slug)).toEqual({ current_version: 1, content: BASE });
    await expectNoVersionFindings(context.request, artifact.slug, [1]);
    expect(await proposalChecks(context.request, artifact.slug, original)).toMatchObject({ proposal_status: 'open', status: 'error' });
    expect(await proposalCounter(context.request, 'corrected_by_revision')).toBe(correctedBefore);

    // Only the reviewer's explicit merge publishes v2, supersedes the original, and counts it once.
    await drawer(page).getByTestId('proposal-accept').click();
    await expect(drawer(page)).toContainText('merged v2');
    expect(await liveArtifact(context.request, artifact.slug)).toEqual({ current_version: 2, content: FIXED });
    await expectNoVersionFindings(context.request, artifact.slug, [1, 2]);
    expect(await proposalChecks(context.request, artifact.slug, original)).toMatchObject({ proposal_status: 'superseded', status: 'error', current_version: 2 });
    expect(await proposalCounter(context.request, 'corrected_by_revision')).toBe(correctedBefore + 1);
  });

  test('drops a preview that lands after the reviewer switched proposals or closed the drawer', async ({ page, context }) => {
    await signIn(context, 'preview-switch@example.com');
    const artifact = await createArtifact(context.request, { title: 'Switch page', type: HTML, content: BASE });
    const slow = await propose(context.request, artifact.slug, 'Slow change', page_('slow-marker'));
    const quick = await propose(context.request, artifact.slug, 'Quick change', page_('quick-marker'));
    // Both exist before the drawer opens; the switch below happens while the slow one still loads.
    expect((await listIds(context.request, artifact.slug)).sort()).toEqual([quick, slow].sort());

    // The first proposal's descriptor arrives only after the reviewer has moved on.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/proposals/${slow}/render*`, async (route) => {
      await gate;
      await route.continue();
    });

    await openOn(page, artifact.slug, slow);
    await drawer(page).getByRole('button', { name: /Quick change/ }).click();
    await expect(drawer(page).getByRole('heading', { name: 'Quick change' })).toBeVisible();
    // Preview-first opens the quick proposal's exact comparison while the slow descriptor is still gated.
    await expect(sideBody(page, 'staged', 'origin').getByTestId('quick-marker')).toBeVisible({ timeout: 15_000 });
    release();
    await page.waitForResponse((response) => response.url().includes(`/proposals/${slow}/render`) && response.ok());
    // The late descriptors for the slow proposal never replace the quick proposal's frames.
    await expect(sideBody(page, 'staged', 'origin').getByTestId('quick-marker')).toBeVisible();
    await expect(drawer(page)).not.toContainText('slow-marker');

    // Closing the review tears the frames down; reopening starts the exact comparison again.
    await drawer(page).getByRole('button', { name: 'Back to artifact' }).click();
    await expect(drawer(page)).toHaveCount(0);
    await page.getByTestId('proposals-button').click();
    await expect(drawer(page)).toBeVisible();
    await expect(sideBody(page, 'staged', 'origin').getByTestId('quick-marker')).toBeVisible({ timeout: 15_000 });
    await expect(drawer(page)).not.toContainText('slow-marker');
  });
});

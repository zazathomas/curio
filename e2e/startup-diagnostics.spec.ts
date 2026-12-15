import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Bounded startup diagnostics: the existing desktop/mobile check frames report a blank render,
 * a missing script/stylesheet dependency, a startup script error, horizontal overflow and
 * accessibility hints as separate findings. Blank output is the only new persisted outcome
 * (`other`); accessibility hints never change an outcome, and no authored string (message,
 * selector, accessible name, URL, sampled text) is ever sent over the bridge or recorded.
 *
 * The same runner runs on a proposal's exact staged output and records there only: the
 * published version keeps its own (empty) findings.
 */

const HTML = 'text/html';

const VISIBLE = '<!doctype html><html lang="en"><body><main><h1>visible marker</h1></main></body></html>';
const BLANK = '<!doctype html><html lang="en"><body><div id="root"></div></body></html>';
const MISSING_DEPENDENCY = [
  '<!doctype html><html lang="en"><body>',
  '<h1>dependency marker</h1>',
  '<script src="./missing-module.js"></script>',
  '</body></html>',
].join('\n');
const THROWS = [
  '<!doctype html><html lang="en"><body>',
  '<h1>startup marker</h1>',
  '<script>',
  '  throw new Error("immediate diagnostics failure");',
  '</script></body></html>',
].join('\n');
const OVERFLOW = [
  '<!doctype html><html lang="en"><body>',
  '<h1>overflow marker</h1>',
  '<div style="width:2000px;height:20px">wide content</div>',
  '</body></html>',
].join('\n');
const ACCESSIBILITY = [
  '<!doctype html><html lang="en"><body><main>',
  '<h1>accessibility marker</h1>',
  '<button style="width:40px;height:40px"></button>',
  '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="10" height="10">',
  '</main></body></html>',
].join('\n');
const LATE_VISIBLE = [
  '<!doctype html><html lang="en"><body>',
  '<div id="root"></div>',
  '<script>setTimeout(function () { document.getElementById("root").textContent = "late visible"; }, 1600);</script>',
  '</body></html>',
].join('\n');

async function openChecks(page: Page, path: string): Promise<void> {
  await page.goto(path);
  // Browser checks are a grouped workspace action, behind the single More menu.
  await page.getByTestId('artifact-more-menu').click();
  await page.getByTestId('checks-button').click();
  await expect(page.getByTestId('browser-checks')).toBeVisible();
  await expect(page.getByTestId('checks-run')).toBeEnabled();
}

async function runChecks(page: Page): Promise<void> {
  await page.getByTestId('checks-run').click();
  await expect(page.getByTestId('checks-report')).toBeVisible({ timeout: 30_000 });
}

async function readRuns(request: APIRequestContext, slug: string, version: number): Promise<Record<string, unknown>[]> {
  const response = await request.get(`${APP_ORIGIN}/api/v1/artifacts/${slug}/checks?version=${version}`);
  expect(response.status(), await response.text()).toBe(200);
  return ((await response.json()) as { runs: Record<string, unknown>[] }).runs;
}

async function readProposalChecks(request: APIRequestContext, slug: string, proposalId: string): Promise<Record<string, unknown>> {
  const response = await request.get(`${APP_ORIGIN}/api/v1/artifacts/${slug}/proposals/${proposalId}/checks`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

test.describe('bounded startup diagnostics', () => {
  test('records a blank render as the existing other category without leaking what was sampled', async ({ page, context }) => {
    await signIn(context, 'diagnostics-blank@example.com');
    const artifact = await createArtifact(context.request, { title: 'Diagnostics blank', type: HTML, content: BLANK });

    await openChecks(page, `/a/${artifact.slug}`);
    await runChecks(page);
    for (const viewport of ['desktop', 'mobile'] as const) {
      await expect(page.getByTestId(`checks-report-${viewport}`)).toHaveAttribute('data-outcome', 'error');
      await expect(page.getByTestId(`checks-report-${viewport}`)).toContainText('The preview rendered no visible text or media.');
    }
    await expect(page.getByTestId('checks-report')).toContainText('Desktop and mobile previews reported errors while starting.');

    await page.getByTestId('checks-submit').click();
    await expect(page.getByTestId('toast').first()).toContainText('Findings for v1 recorded: error.');
    const runs = await readRuns(context.request, artifact.slug, 1);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      version: 1,
      status: 'error',
      desktop: { outcome: 'error', error: { category: 'other', line: null, column: null } },
      mobile: { outcome: 'error', error: { category: 'other', line: null, column: null } },
    });
    // The on-screen explanation and every sampled detail stay local.
    expect(JSON.stringify(runs)).not.toMatch(/visible text|nodes sampled|diagnostics|accessibility/i);
  });

  for (const fallback of [false, true]) {
    test('does not pass hidden-only output with ' + (fallback ? 'computed style fallback' : 'native visibility'), async ({ page, context }) => {
      await signIn(context, 'visibility-' + String(fallback) + '@example.com');
      const html = [
        '<!doctype html><html lang="en"><body>',
        fallback ? '<script>Element.prototype.checkVisibility = undefined;</script>' : '',
        '<h1 style="visibility:hidden">Invisible heading</h1>',
        '<section style="opacity:0"><p>Invisible child</p></section>',
        '<section style="content-visibility:hidden;height:40px">Hidden text<p>Hidden child</p></section>',
        '<canvas style="width:0;height:0"></canvas>',
        '</body></html>',
      ].join('');
      const artifact = await createArtifact(context.request, { title: 'Hidden only', type: HTML, content: html });
      await openChecks(page, '/a/' + artifact.slug);
      await runChecks(page);
      for (const viewport of ['desktop', 'mobile']) {
        const report = page.getByTestId('checks-report-' + viewport);
        await expect(report).toHaveAttribute('data-outcome', 'error');
        await expect(report).toContainText('no visible text or media');
      }
    });
  }

  test('distinguishes a missing dependency, a startup error and horizontal overflow', async ({ page, context }) => {
    await signIn(context, 'diagnostics-symptoms@example.com');
    const dependency = await createArtifact(context.request, { title: 'Missing dependency', type: HTML, content: MISSING_DEPENDENCY });
    await openChecks(page, `/a/${dependency.slug}`);
    await runChecks(page);
    await expect(page.getByTestId('checks-report-desktop')).toHaveAttribute('data-outcome', 'error');
    await expect(page.getByTestId('checks-report-desktop')).toContainText('A script dependency failed to load');

    const throwing = await createArtifact(context.request, { title: 'Startup error', type: HTML, content: THROWS });
    await openChecks(page, `/a/${throwing.slug}`);
    await runChecks(page);
    await expect(page.getByTestId('checks-report-desktop')).toHaveAttribute('data-outcome', 'error');
    await expect(page.getByTestId('checks-report-desktop')).toContainText('immediate diagnostics failure');
    await page.getByTestId('checks-submit').click();
    await expect(page.getByTestId('toast').first()).toContainText('Findings for v1 recorded: error.');
    expect((await readRuns(context.request, throwing.slug, 1))[0]).toMatchObject({
      status: 'error',
      desktop: { outcome: 'error', error: { category: 'runtime' } },
    });

    const overflow = await createArtifact(context.request, { title: 'Overflow', type: HTML, content: OVERFLOW });
    await openChecks(page, `/a/${overflow.slug}`);
    await runChecks(page);
    for (const viewport of ['desktop', 'mobile'] as const) {
      await expect(page.getByTestId(`checks-report-${viewport}`)).toHaveAttribute('data-outcome', 'error');
      await expect(page.getByTestId(`checks-report-${viewport}`)).toContainText('The page is wider than its viewport');
    }
    await page.getByTestId('checks-submit').click();
    await expect(page.getByTestId('toast').first()).toContainText('Findings for v1 recorded: error.');
    expect((await readRuns(context.request, overflow.slug, 1))[0]).toMatchObject({
      status: 'error',
      desktop: { outcome: 'error', error: { category: 'layout' } },
      mobile: { outcome: 'error', error: { category: 'layout' } },
    });
  });

  test('shows accessibility hints on a visible preview without turning them into a failed outcome', async ({ page, context }) => {
    await signIn(context, 'diagnostics-a11y@example.com');
    const artifact = await createArtifact(context.request, { title: 'Accessibility hints', type: HTML, content: ACCESSIBILITY });
    const visible = await createArtifact(context.request, { title: 'Visible control', type: HTML, content: VISIBLE });

    await openChecks(page, `/a/${artifact.slug}`);
    await runChecks(page);
    for (const viewport of ['desktop', 'mobile'] as const) {
      await expect(page.getByTestId(`checks-report-${viewport}`)).toHaveAttribute('data-outcome', 'pass');
      await expect(page.getByTestId(`checks-report-${viewport}`)).toContainText('Accessibility hint, not a conformance check');
      await expect(page.getByTestId(`checks-report-${viewport}`)).toContainText('without alt text');
    }
    await expect(page.getByTestId('checks-report')).not.toContainText('rendered no visible text or media');
    await page.getByTestId('checks-submit').click();
    await expect(page.getByTestId('toast').first()).toContainText('Findings for v1 recorded: pass.');
    const runs = await readRuns(context.request, artifact.slug, 1);
    expect(runs[0]).toMatchObject({
      status: 'pass',
      desktop: { outcome: 'pass', error: null },
      mobile: { outcome: 'pass', error: null },
    });
    expect(JSON.stringify(runs)).not.toMatch(/accessibility|alt|accessible|diagnostics/i);

    // A plain visible preview has neither a blank finding nor an accessibility hint from its
    // language (the document declares one).
    await openChecks(page, `/a/${visible.slug}`);
    await runChecks(page);
    await expect(page.getByTestId('checks-report-desktop')).toHaveAttribute('data-outcome', 'pass');
    await expect(page.getByTestId('checks-report-desktop')).not.toContainText('rendered no visible text or media');
  });

  test('does not call a late-painted preview blank', async ({ page, context }) => {
    await signIn(context, 'diagnostics-late@example.com');
    const artifact = await createArtifact(context.request, { title: 'Late visible', type: HTML, content: LATE_VISIBLE });

    await openChecks(page, `/a/${artifact.slug}`);
    await runChecks(page);
    for (const viewport of ['desktop', 'mobile'] as const) {
      await expect(page.getByTestId(`checks-report-${viewport}`)).toHaveAttribute('data-outcome', 'pass');
      await expect(page.getByTestId(`checks-report-${viewport}`)).not.toContainText('rendered no visible text or media');
    }
    await expect(page.frameLocator('[data-testid="check-frame-desktop"]').locator('body')).toContainText('late visible');
  });

  test('runs the same diagnostics on a proposal and never files them against the published version', async ({ page, context }) => {
    await signIn(context, 'diagnostics-proposal@example.com');
    const artifact = await createArtifact(context.request, { title: 'Proposal diagnostics', type: HTML, content: VISIBLE });
    const proposed = await context.request.post(`${APP_ORIGIN}/api/v1/artifacts/${artifact.slug}/proposals`, {
      data: { title: 'Blank proposal', content: BLANK },
      headers: { origin: APP_ORIGIN },
    });
    expect(proposed.status(), await proposed.text()).toBe(201);
    const proposalId = ((await proposed.json()) as { proposal: { id: string } }).proposal.id;

    await page.goto(`/a/${artifact.slug}?proposals=1&proposal=${proposalId}`);
    const drawer = page.getByTestId('proposals-drawer');
    await expect(drawer).toBeVisible();
    // Preview-first: the exact-side comparison opens as soon as the HTML/React type is known.
    const preview = drawer.getByTestId('proposal-preview');
    await expect(preview).toBeVisible();
    await expect(drawer.getByTestId('proposal-preview-toggle')).toHaveAttribute('aria-expanded', 'true');
    await preview.getByTestId('proposal-checks-run').click();
    await expect(preview.getByTestId('checks-report')).toBeVisible({ timeout: 30_000 });
    await expect(preview.getByTestId('checks-report-desktop')).toHaveAttribute('data-outcome', 'error');
    await expect(preview.getByTestId('checks-report-desktop')).toContainText('The preview rendered no visible text or media.');
    await preview.getByTestId('proposal-checks-submit').click();
    await expect(preview.getByTestId('proposal-checks-submitted')).toBeVisible();

    const checks = await readProposalChecks(context.request, artifact.slug, proposalId);
    expect(checks).toMatchObject({
      proposal_id: proposalId,
      status: 'error',
      runs: [
        {
          proposal_id: proposalId,
          status: 'error',
          desktop: { outcome: 'error', error: { category: 'other' } },
        },
      ],
    });
    expect(JSON.stringify(checks)).not.toMatch(/visible text|nodes sampled|diagnostics|accessibility/i);
    // The published version stays untouched: no version run, no status.
    const versionRuns = await readRuns(context.request, artifact.slug, 1);
    expect(versionRuns).toEqual([]);
  });
});

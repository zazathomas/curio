import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

/**
 * Declared source pins: an editor pins the exact version of another artifact this one was
 * checked against. Readers who can see the source learn whether it is still current or has
 * changed, and the pin's link opens exactly that comparison — even after the source moves on.
 * A pruned or malformed range is reported in place of a different diff, and a reader who
 * cannot see the source never learns that the pin exists.
 */

const REVISIONS = ['one', 'two', 'three', 'four', 'five'];

async function publish(request: APIRequestContext, slug: string, parent: number): Promise<void> {
  const response = await request.put(`/api/v1/artifacts/${slug}`, {
    data: { content: `# Spec\n\nRevision ${REVISIONS[parent]}.\n`, parent_version: parent, change_note: `rev ${parent + 1}` },
    headers: { origin: APP_ORIGIN },
  });
  expect(response.status(), await response.text()).toBe(200);
}

async function openInspect(page: Page, slug: string): Promise<void> {
  await page.goto(`/a/${slug}`);
  await page.getByRole('button', { name: 'More artifact actions' }).click();
  await page.getByRole('menuitem', { name: /Inspect artifact/ }).click();
  await expect(page.getByTestId('inspect-drawer')).toBeVisible();
}

async function share(request: APIRequestContext, slug: string, email: string, role: string): Promise<void> {
  const response = await request.post(`/api/v1/artifacts/${slug}/share`, {
    data: { emails: [email], role },
    headers: { origin: APP_ORIGIN },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
}

test.describe('declared source pins', () => {
  test('pins exact source versions, links that exact diff after the source moves on, and reports pruned or invalid ranges', async ({
    page,
    context,
  }) => {
    await signIn(context, 'deps-owner@example.com');
    const source = await createArtifact(context.request, {
      title: 'Billing spec',
      type: 'text/markdown',
      content: '# Spec\n\nRevision one.\n',
    });
    await publish(context.request, source.slug, 1);
    await publish(context.request, source.slug, 2);
    const dependent = await createArtifact(context.request, {
      title: 'Billing runbook',
      type: 'text/markdown',
      content: '# Runbook\n\nFollows the spec.\n',
    });

    // An editor declares the source at its current version.
    await openInspect(page, dependent.slug);
    const section = page.getByTestId('artifact-dependencies');
    await expect(section).toContainText('No source pins to show.');
    await page.getByTestId('dependency-source-input').fill(`curio://${source.slug}`);
    await page.getByTestId('dependency-version-input').fill('3');
    await page.getByTestId('dependency-add').click();
    const pin = section.getByTestId(`dependency-${source.slug}`);
    await expect(pin).toContainText('Billing spec');
    await expect(pin.getByTestId('dependency-status')).toHaveText('Current · v3');
    await expect(pin.getByTestId('dependency-diff-link')).toHaveCount(0);
    await expect(section).toContainText('1 of 50 pins');

    // The source publishes v4: the pin reports the change and names exactly v3 → v4.
    await publish(context.request, source.slug, 3);
    await openInspect(page, dependent.slug);
    await expect(pin.getByTestId('dependency-status')).toHaveText('Source has changed');
    const link = pin.getByTestId('dependency-diff-link');
    await expect(link).toHaveAttribute('href', `/a/${source.slug}/history?from=3&to=4`);
    await expect(link).toHaveText('Compare v3 → v4');

    // The link opens that comparison, not the latest one.
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/a/${source.slug}/history\\?from=3&to=4$`));
    await expect(page.getByTestId('history-diff-range')).toHaveText('Comparing v3 → v4');
    await expect(page.getByTestId('history-diff')).toContainText('Revision four');

    // Even after a v5 exists, the v3 → v4 link still opens the v3 → v4 diff.
    await publish(context.request, source.slug, 4);
    await page.goto(`/a/${source.slug}/history?from=3&to=4`);
    await expect(page.getByTestId('history-diff-range')).toHaveText('Comparing v3 → v4');
    await expect(page.getByTestId('history-diff')).toContainText('Revision four');
    await expect(page.getByTestId('history-diff')).not.toContainText('Revision five');

    // A malformed range is reported; no other diff is substituted for it.
    await page.goto(`/a/${source.slug}/history?from=v3&to=4`);
    await expect(page.getByTestId('history-diff-state')).toHaveAttribute('data-state', 'invalid');
    await expect(page.getByTestId('history-diff-state')).toContainText('does not name an exact version range');
    await expect(page.getByTestId('history-diff')).toHaveCount(0);

    // Re-pin to the source's current version from the drawer, then onto an older retained one.
    await openInspect(page, dependent.slug);
    await pin.getByTestId('dependency-repin').click();
    await expect(pin.getByTestId('dependency-status')).toHaveText('Current · v5');
    await page.getByTestId('dependency-source-input').fill(source.slug);
    await page.getByTestId('dependency-version-input').fill('4');
    await page.getByTestId('dependency-add').click();
    await expect(pin.getByTestId('dependency-status')).toHaveAttribute('data-status', 'changed');
    await expect(pin).toContainText('pinned v4 · now v5');
    await expect(pin.getByTestId('dependency-diff-link')).toHaveAttribute('href', `/a/${source.slug}/history?from=4&to=5`);
    await expect(section).toContainText('1 of 50 pins');

    // Lowering the source's version limit prunes v4: the old link explains the prune in place
    // of a diff, and the pin says its version is gone.
    const truncated = await context.request.put(`/api/v1/artifacts/${source.slug}/max-versions`, {
      data: { max_versions: 1, truncate: true },
      headers: { origin: APP_ORIGIN },
    });
    expect(truncated.status(), await truncated.text()).toBe(200);
    await page.goto(`/a/${source.slug}/history?from=4&to=5`);
    const state = page.getByTestId('history-diff-state');
    await expect(state).toHaveAttribute('data-state', 'pruned');
    await expect(state).toContainText('Version 4 has been removed');
    await expect(state).toContainText('no other diff is shown in its place');
    await expect(page.getByTestId('history-diff')).toHaveCount(0);
    await openInspect(page, dependent.slug);
    await expect(pin).toContainText('v4 is no longer retained');

    // Removing the pin clears the list.
    await pin.getByTestId('dependency-remove').click();
    await expect(section).toContainText('No source pins to show.');
    await expect(section).toContainText('Removed the pin');
  });

  test('shows a pin only to readers who can see the source', async ({ context, browser }) => {
    await signIn(context, 'deps-reader-owner@example.com');
    const source = await createArtifact(context.request, {
      title: 'Private pricing model',
      type: 'text/markdown',
      content: '# Pricing\n\nInternal assumptions.\n',
    });
    const dependent = await createArtifact(context.request, { title: 'Pricing FAQ', type: 'text/markdown', content: '# FAQ\n' });
    const declared = await context.request.put(`/api/v1/artifacts/${dependent.slug}/dependencies`, {
      data: { source: source.slug },
      headers: { origin: APP_ORIGIN },
    });
    expect(declared.status(), await declared.text()).toBe(200);
    await share(context.request, dependent.slug, 'deps-reader@example.com', 'viewer');

    // A viewer of the dependent alone never learns the source exists.
    const viewerContext = await browser.newContext();
    const viewerPage = await viewerContext.newPage();
    await signIn(viewerContext, 'deps-reader@example.com');
    await openInspect(viewerPage, dependent.slug);
    const section = viewerPage.getByTestId('artifact-dependencies');
    await expect(section).toContainText('No source pins to show.');
    await expect(section.getByTestId('dependency-form')).toHaveCount(0);
    expect(await viewerPage.content()).not.toContain(source.slug);
    expect(await viewerPage.content()).not.toContain('Private pricing model');

    // Granted on the source, the same reader sees the pin but cannot change it. (A fresh
    // local sign-in activates the pending invite.)
    await share(context.request, source.slug, 'deps-reader@example.com', 'viewer');
    await signIn(viewerContext, 'deps-reader@example.com');
    await openInspect(viewerPage, dependent.slug);
    const pin = section.getByTestId(`dependency-${source.slug}`);
    await expect(pin).toContainText('Private pricing model');
    await expect(pin.getByTestId('dependency-status')).toHaveText('Current · v1');
    await expect(pin.getByTestId('dependency-remove')).toHaveCount(0);
    await expect(section.getByTestId('dependency-form')).toHaveCount(0);

    // Revoked from the source, the pin disappears entirely again.
    const revoked = await context.request.post(`/api/v1/artifacts/${source.slug}/revoke`, {
      data: { emails: ['deps-reader@example.com'] },
      headers: { origin: APP_ORIGIN },
    });
    expect(revoked.ok(), await revoked.text()).toBeTruthy();
    await openInspect(viewerPage, dependent.slug);
    await expect(section).toContainText('No source pins to show.');
    expect(await viewerPage.content()).not.toContain(source.slug);
    expect(await viewerPage.content()).not.toContain('Private pricing model');
    await viewerContext.close();
  });
});

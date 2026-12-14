import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { APP_ORIGIN, closeArtifactMenu, createArtifact, expectArtifactMenuEntry, signIn } from './helpers';

/**
 * Phase 4 viewer state boundaries.
 *
 * The artifact page now splits snapshot loading, comments, live events, history, and editor
 * state into focused hooks. These specs hold the observable contracts of that split: a delayed
 * reply for a page the viewer already left can never paint, a reconnected live stream re-reads
 * authorized state exactly once (no duplicated listeners), a queued board write survives, a
 * dirty draft is not replaced, and a pinned historical version stays pinned.
 */

const HTML_ALPHA =
  '<!doctype html><html><body><h1 data-testid="viewer-marker">alpha</h1></body></html>';
const HTML_BETA =
  '<!doctype html><html><body><h1 data-testid="viewer-marker">beta</h1></body></html>';

function eventsPath(slug: string): RegExp {
  return new RegExp(`/api/artifacts/${slug}/events$`);
}

/**
 * Drop the live stream after its first successful open, then hold the browser's retry until the
 * caller releases it. This simulates a network blip deterministically: events published in the
 * gap are missed, and the retry that reconnects is the one the hook treats as a reconnection.
 */
async function dropLiveStreamOnce(
  page: Page,
  slug: string,
): Promise<{ dropped: Promise<void>; retryStarted: Promise<void>; releaseRetry: () => void }> {
  let calls = 0;
  let markDropped: () => void = () => {};
  const dropped = new Promise<void>((resolve) => {
    markDropped = resolve;
  });
  let markRetry: () => void = () => {};
  const retryStarted = new Promise<void>((resolve) => {
    markRetry = resolve;
  });
  let releaseRetry: () => void = () => {};
  const retryGate = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  await page.route(eventsPath(slug), async (route) => {
    calls += 1;
    if (calls === 1) {
      await route
        .fulfill({
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
          body: ': stream dropped\n\n',
        })
        .catch(() => undefined);
      markDropped();
      return;
    }
    if (calls === 2) {
      markRetry();
      await retryGate;
    }
    await route.continue().catch(() => undefined);
  });
  return { dropped, retryStarted, releaseRetry };
}

function commentsPath(slug: string): string {
  return `/api/v1/artifacts/${slug}/comments`;
}

async function publish(
  request: APIRequestContext,
  slug: string,
  parentVersion: number,
  content: string,
): Promise<void> {
  const response = await request.put(`${APP_ORIGIN}/api/v1/artifacts/${slug}`, {
    headers: { origin: APP_ORIGIN },
    data: { content, parent_version: parentVersion },
  });
  expect(response.status(), await response.text()).toBe(200);
}

async function addComment(request: APIRequestContext, slug: string, body: string): Promise<string> {
  const response = await request.post(`${APP_ORIGIN}${commentsPath(slug)}`, {
    headers: { origin: APP_ORIGIN },
    data: { body },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { comment: { id: string } }).comment.id;
}

/** Navigate within the mounted SPA (no full reload), as an in-app link would. */
async function navigateInApp(page: import('@playwright/test').Page, path: string): Promise<void> {
  await page.evaluate((next) => {
    window.history.pushState({}, '', next);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

test.describe('viewer state boundaries', () => {
  test('a delayed comment read from the artifact already left never reaches the new page', async ({ page, context }) => {
    await signIn(context, 'viewer-state-stale-comments@example.com');
    const first = await createArtifact(context.request, {
      title: 'First artifact',
      type: 'text/markdown',
      content: '# first body\n',
    });
    const second = await createArtifact(context.request, {
      title: 'Second artifact',
      type: 'text/markdown',
      content: '# second body\n',
    });
    await addComment(context.request, first.slug, 'comment on the first artifact');
    await addComment(context.request, second.slug, 'comment on the second artifact');

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    await page.route(new RegExp(`${commentsPath(first.slug)}$`), async (route) => {
      markStarted();
      await gate;
      await route.continue().catch(() => undefined);
    });

    await page.goto(`/a/${first.slug}`);
    await started;
    await expect(page.getByTestId('markdown-readonly-viewer')).toContainText('first body');

    await navigateInApp(page, `/a/${second.slug}`);
    await expect(page.getByTestId('markdown-readonly-viewer')).toContainText('second body');
    release();
    // Give the superseded response time to land: it must be dropped by the slug and sequence
    // guards rather than merged into the new page.
    await page.waitForTimeout(500);

    await page.getByRole('button', { name: /Comments/ }).first().click();
    await expect(page.getByTestId('comment-bubble')).toContainText('comment on the second artifact');
    await expect(page.getByText('comment on the first artifact')).toHaveCount(0);
  });

  test('a delayed history read from the artifact already left never replaces the new version list', async ({ page, context }) => {
    await signIn(context, 'viewer-state-stale-history@example.com');
    const first = await createArtifact(context.request, {
      title: 'History first',
      type: 'text/markdown',
      content: '# v1\n',
    });
    await publish(context.request, first.slug, 1, '# v2\n');
    const second = await createArtifact(context.request, {
      title: 'History second',
      type: 'text/markdown',
      content: '# only version\n',
    });

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    await page.route(new RegExp(`/api/v1/artifacts/${first.slug}/versions$`), async (route) => {
      markStarted();
      await gate;
      await route.continue().catch(() => undefined);
    });

    await page.goto(`/a/${first.slug}`);
    await started;
    await navigateInApp(page, `/a/${second.slug}`);
    await expect(page.getByTestId('markdown-readonly-viewer')).toContainText('only version');
    release();
    await page.waitForTimeout(500);

    await page.getByTestId('version-select-trigger').click();
    await expect(page.getByTestId('version-option-1')).toBeVisible();
    await expect(page.getByTestId('version-option-2')).toHaveCount(0);
    await expect(page.getByTestId('version-select-menu')).toContainText('Versions (1 /');
  });

  test('a superseded descriptor cannot repaint the artifact the viewer navigated to', async ({ page, context }) => {
    await signIn(context, 'viewer-state-stale-descriptor@example.com');
    const alpha = await createArtifact(context.request, {
      title: 'Alpha',
      type: 'text/html',
      content: HTML_ALPHA,
    });
    const beta = await createArtifact(context.request, {
      title: 'Beta',
      type: 'text/html',
      content: HTML_BETA,
    });

    await page.goto(`/a/${alpha.slug}`);
    const frame = page.frameLocator('[data-testid="artifact-frame"]');
    await expect(frame.getByTestId('viewer-marker')).toHaveText('alpha');

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    await page.route(
      new RegExp(`/api/v1/artifacts/${alpha.slug}/viewer-descriptor\\?version=1$`),
      async (route) => {
        markStarted();
        await gate;
        await route.continue().catch(() => undefined);
      },
    );
    await navigateInApp(page, `/a/${alpha.slug}/v/1`);
    await started;
    await navigateInApp(page, `/a/${beta.slug}`);
    await expect(frame.getByTestId('viewer-marker')).toHaveText('beta');

    release();
    await page.waitForTimeout(400);
    await expect(page).toHaveURL(new RegExp(`/a/${beta.slug}$`));
    await expect(frame.getByTestId('viewer-marker')).toHaveText('beta');
    expect(await page.getByTestId('artifact-frame').getAttribute('data-render-version')).toBe('1');
  });

  test('a reconnect refreshes authorized state once without duplicating listeners or losing a dirty draft', async ({ page, context }) => {
    await signIn(context, 'viewer-state-reconnect@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Reconnect drafts',
      type: 'text/markdown',
      content: '# first body\n',
    });
    const commentId = await addComment(context.request, artifact.slug, 'comment before the drop');

    // Drop the live stream after it opens, so a publish is missed entirely.
    const stream = await dropLiveStreamOnce(page, artifact.slug);
    await page.goto(`/a/${artifact.slug}`);
    await stream.dropped;
    await expect(page.getByTestId('markdown-readonly-viewer')).toContainText('first body');

    await page.getByTestId('artifact-actions-menu').click();
    await page.getByRole('menuitem', { name: /Raw source/ }).click();
    const source = page.getByLabel('Artifact source');
    await expect(source).toHaveValue('# first body\n');
    const draft = '# local draft that must survive the reconnect\n';
    await source.fill(draft);

    await publish(context.request, artifact.slug, 1, '# second body\n');
    // The retry is held, so no live frame is delivered; the reconnect is what refreshes state.
    await stream.retryStarted;
    await page.getByTestId('artifact-more-menu').click();
    await expect(page.getByTestId('live-badge')).toHaveCount(0);
    await closeArtifactMenu(page);

    // Reconnecting must re-read the descriptor: the dirty draft and its v1 parent stay, and the
    // missed version shows as a badge.
    stream.releaseRetry();
    const liveBadge = await expectArtifactMenuEntry(page, 'live-badge', 30_000);
    await expect(liveBadge).toContainText('v2');
    await closeArtifactMenu(page);
    await expect(source).toHaveValue(draft);
    await expect(page.getByTestId('version-select-trigger')).toContainText('v1');

    // Exactly one comment listener: a single comment event after the reconnect causes exactly
    // one comment-page read. A duplicated subscription would fetch twice.
    await page.waitForTimeout(750);
    let commentReads = 0;
    page.on('request', (request) => {
      if (
        request.method() === 'GET' &&
        request.url().endsWith(commentsPath(artifact.slug))
      ) {
        commentReads += 1;
      }
    });
    const refreshed = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        response.url().endsWith(commentsPath(artifact.slug)),
    );
    const reaction = await context.request.post(
      `${APP_ORIGIN}${commentsPath(artifact.slug)}/${commentId}/reactions`,
      { headers: { origin: APP_ORIGIN }, data: { emoji: '👀' } },
    );
    expect(reaction.status(), await reaction.text()).toBe(200);
    await refreshed;
    await page.waitForTimeout(750);
    expect(commentReads).toBe(1);
    await expect(source).toHaveValue(draft);
  });

  test('a reconnect keeps a pinned historical version pinned', async ({ page, context }) => {
    await signIn(context, 'viewer-state-reconnect-pin@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Pinned reconnect',
      type: 'text/html',
      content: HTML_ALPHA,
    });
    await publish(context.request, artifact.slug, 1, HTML_BETA);

    const stream = await dropLiveStreamOnce(page, artifact.slug);
    await page.goto(`/a/${artifact.slug}/v/1`);
    await stream.dropped;
    const frame = page.frameLocator('[data-testid="artifact-frame"]');
    await expect(frame.getByTestId('viewer-marker')).toHaveText('alpha');

    await stream.retryStarted;
    // The reconnect-driven refresh re-reads the pinned version instead of moving to the latest.
    const reconnected = page.waitForRequest(
      (request) =>
        request.url().includes(`/api/v1/artifacts/${artifact.slug}/viewer-descriptor`) &&
        new URL(request.url()).searchParams.get('version') === '1',
    );
    stream.releaseRetry();
    const descriptorRead = await reconnected;
    await (await descriptorRead.response())?.finished();
    await expect(page).toHaveURL(new RegExp(`/a/${artifact.slug}/v/1$`));
    await expect(frame.getByTestId('viewer-marker')).toHaveText('alpha');
    expect(await page.getByTestId('artifact-frame').getAttribute('data-render-version')).toBe('1');
    await expect(page.getByTestId('historical-version-banner')).toBeVisible();
  });
});

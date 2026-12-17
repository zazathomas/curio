import { expect, test, type Locator, type Request } from '@playwright/test';
import { APP_ORIGIN, blockExternal, closeArtifactMenu, createArtifact, expectArtifactMenuEntry, signIn } from './helpers';

/**
 * Viewer critical path: an executable artifact paints from the lightweight descriptor
 * (metadata + exact-version render document) without waiting for comments, history, or a
 * second copy of its source. Source-driven viewers keep their exact-version source, source
 * actions open on that version's text instead of a blank draft, and a response from a
 * superseded navigation or version can never repaint the frame.
 */

const HTML_ONE =
  '<!doctype html><html><body><h1 data-testid="viewer-marker">one</h1></body></html>';
const HTML_TWO =
  '<!doctype html><html><body><h1 data-testid="viewer-marker">two</h1></body></html>';

function artifactPath(request: Request): string {
  return new URL(request.url()).pathname;
}

async function publish(
  request: import('@playwright/test').APIRequestContext,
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

test.describe('viewer critical path', () => {
  test('grid and viewer show static content before the sandbox finishes loading', async ({ page, context }) => {
    await signIn(context, 'progressive-paint@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Progressive paint', type: 'text/html', content: HTML_ONE,
    });
    await blockExternal(page, []);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/vendor/tailwind-browser.js', async (route) => {
      await pending;
      await route.continue();
    });
    try {
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      const card = page.getByTestId(`artifact-card-${artifact.slug}`);
      const expectProgressivePaint = async (frame: Locator): Promise<void> => {
        await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
        const host = frame.contentFrame();
        const content = (await frame.getAttribute('src')) === '/sandbox/srcdoc-host' ? host.frameLocator('iframe') : host;
        await expect(content.getByTestId('viewer-marker')).toBeVisible();
        await expect(frame).toHaveCSS('opacity', '1');
        await expect(frame).toHaveClass(/sandbox-loading/);
      };
      await expectProgressivePaint(card.locator('iframe'));
      await card.locator('a.filecard-link').click();
      await expectProgressivePaint(page.getByTestId('artifact-frame'));
    } finally {
      release();
    }
    await expect(page.getByTestId('artifact-frame')).not.toHaveClass(/sandbox-loading/);
  });

  test('HTML paints while comments and history are blocked, from metadata plus one exact render document', async ({ page, context }) => {
    await signIn(context, 'viewer-fast-html@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Fast HTML',
      type: 'text/html',
      content: HTML_ONE,
    });

    const blocked: string[] = [];
    const requested: string[] = [];
    await page.route(
      new RegExp(`/api/v1/artifacts/${artifact.slug}/(?:comments|versions|refresh|backlinks|sharing|activity|dependencies)(?:\\?|$)`),
      async (route) => {
        blocked.push(new URL(route.request().url()).pathname);
        await route.abort();
      },
    );
    page.on('request', (request) => {
      if (request.url().startsWith(APP_ORIGIN)) requested.push(artifactPath(request));
    });

    const descriptorResponse = page.waitForResponse(
      (response) => response.url().includes(`/api/v1/artifacts/${artifact.slug}/viewer-descriptor`),
    );
    await page.goto(`/a/${artifact.slug}`);
    const descriptor = (await (await descriptorResponse).json()) as {
      artifact: { version: { version: number; content: unknown; files: unknown }; comments?: unknown };
      render_doc: { version: number } | null;
    };

    // The frame paints without any secondary request completing.
    const frame = page.frameLocator('[data-testid="artifact-frame"]');
    await expect(frame.getByTestId('viewer-marker')).toHaveText('one');
    expect(blocked).toContain(`/api/v1/artifacts/${artifact.slug}/comments`);
    expect(blocked).toContain(`/api/v1/artifacts/${artifact.slug}/versions`);

    // One descriptor carries the metadata and the exact render document; no source copy or
    // separate render-doc request is needed, and comments are never attached.
    expect(descriptor.artifact.version).toMatchObject({ version: 1, content: null, files: null });
    expect(descriptor.artifact.comments).toBeUndefined();
    expect(descriptor.render_doc?.version).toBe(1);
    expect(await page.getByTestId('artifact-frame').getAttribute('data-render-version')).toBe('1');
    expect(await page.getByTestId('artifact-frame').getAttribute('sandbox')).toBe('allow-scripts');
    expect(requested.some((path) => path.includes('/render-doc'))).toBe(false);
    expect(requested.filter((path) => path === `/api/v1/artifacts/${artifact.slug}`)).toEqual([]);
  });

  test('a historical version paints from its own descriptor, never the current body', async ({ page, context }) => {
    await signIn(context, 'viewer-exact-version@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Exact version HTML',
      type: 'text/html',
      content: HTML_ONE,
    });
    await publish(context.request, artifact.slug, 1, HTML_TWO);

    const requested: string[] = [];
    page.on('request', (request) => {
      if (request.url().startsWith(APP_ORIGIN)) requested.push(request.url());
    });
    await page.goto(`/a/${artifact.slug}/v/1`);

    const frame = page.frameLocator('[data-testid="artifact-frame"]');
    await expect(frame.getByTestId('viewer-marker')).toHaveText('one');
    expect(await page.getByTestId('artifact-frame').getAttribute('data-render-version')).toBe('1');

    // Every executable request names the version on screen; the newer body is never fetched.
    const descriptorCalls = requested.filter((url) => url.includes('/viewer-descriptor'));
    expect(descriptorCalls.length).toBeGreaterThan(0);
    expect(descriptorCalls.every((url) => new URL(url).searchParams.get('version') === '1')).toBe(true);
    expect(requested.some((url) => /\/viewer-descriptor\?version=2(?:&|$)/.test(url))).toBe(false);
    expect(requested.some((url) => url.includes('/render-doc'))).toBe(false);
  });

  test('a source-driven viewer still works and opens source actions on the exact version', async ({ page, context }) => {
    await signIn(context, 'viewer-source-version@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Source notes',
      type: 'text/markdown',
      content: '# first body\n',
    });
    await publish(context.request, artifact.slug, 1, '# second body\n');

    const requested: string[] = [];
    page.on('request', (request) => {
      if (request.url().startsWith(APP_ORIGIN)) requested.push(request.url());
    });
    await page.goto(`/a/${artifact.slug}/v/1`);
    await expect(page.getByTestId('markdown-readonly-viewer')).toContainText('first body');
    await expect(page.getByTestId('markdown-readonly-viewer')).not.toContainText('second body');

    // The descriptor already carried the exact source, so opening raw source is a no-op read
    // and the editor is never seeded with a blank draft.
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByRole('menuitem', { name: /Raw source/ }).click();
    const source = page.getByLabel('Artifact source');
    await expect(source).toBeVisible();
    await expect(source).toHaveValue('# first body\n');
    expect(requested.some((url) => url.includes('/viewer-descriptor?version=2'))).toBe(false);
  });

  test('a bundle keeps its file identity for download and pending-edit targets without sending bodies', async ({ page, context }) => {
    await signIn(context, 'viewer-bundle-manifest@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Bundle manifest',
      type: 'text/html',
      files: {
        'index.html': '<!doctype html><html><body><h1>bundled</h1></body></html>',
        'app.js': 'export const ok = true;',
      },
    });
    await page.goto(`/a/${artifact.slug}`);
    await expect(page.frameLocator('[data-testid="artifact-frame"]').locator('h1')).toHaveText('bundled');
    await page.getByTestId('artifact-actions-menu').click();
    await expect(page.getByRole('menuitem', { name: /Download \.zip/ })).toBeVisible();
  });

  test('an open raw pane rehydrates the exact source after a live version update', async ({ page, context }) => {
    await signIn(context, 'viewer-raw-rehydrate@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Raw rehydrate',
      type: 'text/markdown',
      content: '# first body\n',
    });
    await page.goto(`/a/${artifact.slug}`);
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByRole('menuitem', { name: /Raw source/ }).click();
    const source = page.getByLabel('Artifact source');
    await expect(source).toHaveValue('# first body\n');

    await publish(context.request, artifact.slug, 1, '# second body\n');
    // The pane stays open but follows the new exact version because the draft was untouched.
    await expect.poll(() => source.inputValue(), { timeout: 10_000 }).toBe('# second body\n');
    await expect(source).toBeVisible();
  });

  test('a dirty raw draft survives a descriptor reload instead of being blanked', async ({ page, context }) => {
    await signIn(context, 'viewer-raw-dirty@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Raw dirty',
      type: 'text/markdown',
      content: '# first body\n',
    });
    await page.goto(`/a/${artifact.slug}`);
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByRole('menuitem', { name: /Raw source/ }).click();
    const source = page.getByLabel('Artifact source');
    await source.fill('# local draft\n');
    let descriptorReads = 0;
    page.on('request', (req) => {
      if (artifactPath(req).endsWith('/viewer-descriptor')) descriptorReads += 1;
    });

    await publish(context.request, artifact.slug, 1, '# second body\n');
    // The late descriptor must not overwrite the local draft; the live badge offers the update.
    await expectArtifactMenuEntry(page, 'live-badge', 15_000);
    // Give a queued reload time to repeat: a visible badge alone did not rule out a fetch loop.
    await page.waitForTimeout(500);
    expect(descriptorReads).toBe(0);
    await page.getByTestId('live-badge').click();
    await page.getByTestId('unsaved-keep-editing').click();
    await expect(source).toHaveValue('# local draft\n');
    await expect(page.getByTestId('version-select-trigger')).toContainText('v1');
  });

  test('an open HTML raw pane fetches the new exact source before a live publish replaces state', async ({ page, context }) => {
    await signIn(context, 'viewer-html-raw-live@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'HTML raw live',
      type: 'text/html',
      content: HTML_ONE,
    });
    await page.goto(`/a/${artifact.slug}`);
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByRole('menuitem', { name: /Raw source/ }).click();
    const source = page.getByLabel('Artifact source');
    await expect(source).toHaveValue(HTML_ONE);

    await publish(context.request, artifact.slug, 1, HTML_TWO);
    // The pane stays open with real v2 source, never the metadata's empty body.
    await expect.poll(() => source.inputValue(), { timeout: 10_000 }).toBe(HTML_TWO);
    await expect(page.getByTestId('split-pane')).toBeVisible();
    await expect(page.frameLocator('[data-testid="artifact-frame"]').getByTestId('viewer-marker')).toHaveText('two');
  });

  test('a dirty HTML draft survives a failed live source rehydration', async ({ page, context }) => {
    await signIn(context, 'viewer-html-raw-failed@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'HTML raw failed source',
      type: 'text/html',
      content: HTML_ONE,
    });
    await page.goto(`/a/${artifact.slug}`);
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByRole('menuitem', { name: /Raw source/ }).click();
    const source = page.getByLabel('Artifact source');
    await expect(source).toHaveValue(HTML_ONE);
    await source.fill(HTML_ONE.replace('>one<', '>local draft<'));

    // The live reload finds v2 metadata but cannot fetch its exact source. The dirty draft and
    // the v1 frame/parent must survive; only the live badge may announce v2.
    await page.route(
      new RegExp(`/api/v1/artifacts/${artifact.slug}\\?version=2$`),
      (route) => route.abort(),
    );
    await publish(context.request, artifact.slug, 1, HTML_TWO);
    await expectArtifactMenuEntry(page, 'live-badge', 15_000);
    await expect(source).toHaveValue(HTML_ONE.replace('>one<', '>local draft<'));
    await expect(page.getByTestId('version-select-trigger')).toContainText('v1');
    await expect(page.frameLocator('[data-testid="artifact-frame"]').getByTestId('viewer-marker')).toHaveText('one');
  });

  test('an edit typed while a failed live source rehydration is in flight survives the failure', async ({ page, context }) => {
    await signIn(context, 'viewer-html-raw-failed-inflight@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'HTML raw failed in-flight source',
      type: 'text/html',
      content: HTML_ONE,
    });
    await page.goto(`/a/${artifact.slug}`);
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByRole('menuitem', { name: /Raw source/ }).click();
    const source = page.getByLabel('Artifact source');
    await expect(source).toHaveValue(HTML_ONE);

    // Hold the live v2 source read open so the draft can be edited while it is in flight, then
    // fail it. The pane must stay open on the typed text: dirty state is judged when the reply
    // lands, not before the await.
    let release: () => void = () => {};
    const inFlightGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    await page.route(
      new RegExp(`/api/v1/artifacts/${artifact.slug}\\?version=2$`),
      async (route) => {
        markStarted();
        await inFlightGate;
        await route.abort();
      },
    );
    await publish(context.request, artifact.slug, 1, HTML_TWO);
    await started;

    const typed = HTML_ONE.replace('>one<', '>typed while loading<');
    await source.fill(typed);
    release();

    await expectArtifactMenuEntry(page, 'live-badge', 15_000);
    await expect(source).toBeVisible();
    await expect(source).toHaveValue(typed);
    await expect(page.getByTestId('version-select-trigger')).toContainText('v1');
  });

  test('clearing a draft during failed hydration cannot adopt a competing version as the save parent', async ({ page, context }) => {
    await signIn(context, 'viewer-empty-parent@example.com');
    const { slug } = await createArtifact(context.request, { title: 'Empty draft', type: 'text/html', content: HTML_ONE });
    await page.goto('/a/' + slug);
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByRole('menuitem', { name: /Raw source/ }).click();
    const source = page.getByLabel('Artifact source');
    await expect(source).toHaveValue(HTML_ONE);
    const path = '/api/v1/artifacts/' + slug;
    const failed = page.waitForEvent('requestfailed', (req) => req.url().endsWith(path + '?version=2'));
    await page.route('**' + path + '?version=2', async (route) => {
      await source.fill('');
      await route.abort();
    });
    await publish(context.request, slug, 1, HTML_TWO);
    await failed;
    await expectArtifactMenuEntry(page, 'live-badge', 15_000);
    await closeArtifactMenu(page);
    await expect(page.getByTestId('version-select-trigger')).toContainText('v1');
    await expect(source).toHaveValue('');
    await source.fill('<p>replacement</p>');
    const write = page.waitForResponse((res) => res.request().method() === 'PUT' && res.url().endsWith(path));
    await page.getByRole('button', { name: /Save as v/ }).click();
    const res = await write;
    expect(res.request().postDataJSON().parent_version).toBe(1);
    expect(res.status()).toBe(409);
    await expect(page.getByText('Version conflict')).toBeVisible();
  });

  for (const [kind, type, initial] of [
    ['HTML', 'text/html', HTML_ONE],
    ['React', 'application/vnd.curio.react', 'export default function App(){return <h1>one</h1>}'],
    ['Markdown', 'text/markdown', '# one'],
    ['CSV', 'text/csv', 'label,value\none,1'],
  ] as const) {
    test(kind + ' preserves typing during save and advances only to its own committed parent', async ({ page, context }) => {
      await signIn(context, 'viewer-save-' + kind.toLowerCase() + '@example.com');
      const { slug } = await createArtifact(context.request, { title: kind + ' save', type, content: initial });
      await page.goto('/a/' + slug);
      await page.getByTestId('artifact-actions-menu').click();
      await page.getByRole('menuitem', { name: /Raw source/ }).click();
      const source = page.getByLabel('Artifact source');
      await expect(source).toHaveValue(initial);
      const submitted = initial.replace('one', 'two');
      const continued = initial.replace('one', 'three');
      const path = '/api/v1/artifacts/' + slug;
      const parents: number[] = [];
      await page.route('**' + path, async (route) => {
        if (route.request().method() === 'PUT') {
          parents.push(route.request().postDataJSON().parent_version);
          if (parents.length === 1) await source.fill(continued);
        }
        await route.continue();
      });
      await source.fill(submitted);
      await page.getByRole('button', { name: 'Save as v2' }).click();
      await expect(page.getByTestId('version-select-trigger')).toContainText('v2');
      await expect(source).toHaveValue(continued);
      await page.getByRole('button', { name: 'Save as v3' }).click();
      await expect(page.getByTestId('version-select-trigger')).toContainText('v3');
      expect(parents).toEqual([1, 2]);
      await expect(source).toHaveValue(continued);
      await expect(page.getByText('Version conflict')).toHaveCount(0);
    });
  }

  test('a second writer during save acknowledgement never becomes the local draft parent', async ({ page, context }) => {
    await signIn(context, 'viewer-racing-ack@example.com');
    const { slug } = await createArtifact(context.request, { title: 'Racing writers', type: 'text/html', content: HTML_ONE });
    await page.goto('/a/' + slug);
    await page.getByTestId('artifact-actions-menu').click();
    await page.getByRole('menuitem', { name: /Raw source/ }).click();
    const source = page.getByLabel('Artifact source');
    const path = '/api/v1/artifacts/' + slug;
    const continued = '<p>still editing</p>';
    await page.route('**' + path + '/viewer-descriptor?version=2', async (route) => {
      await source.fill(continued);
      await publish(context.request, slug, 2, '<p>other writer</p>');
      await route.continue();
    }, { times: 1 });
    await source.fill(HTML_TWO);
    await page.getByRole('button', { name: 'Save as v2' }).click();
    const liveBadge = await expectArtifactMenuEntry(page, 'live-badge', 15_000);
    await expect(liveBadge).toContainText('v3');
    await closeArtifactMenu(page);
    await expect(page.getByTestId('version-select-trigger')).toContainText('v2');
    await expect(source).toHaveValue(continued);
    const write = page.waitForResponse((res) => res.request().method() === 'PUT' && res.url().endsWith(path));
    await page.getByRole('button', { name: /Save as v/ }).click();
    const res = await write;
    expect(res.request().postDataJSON().parent_version).toBe(2);
    expect(res.status()).toBe(409);
    await page.getByRole('button', { name: 'Reload latest version' }).click();
    await page.getByTestId('unsaved-discard').click();
    await expect(page.getByTestId('version-select-trigger')).toContainText('v3');
    await expect(page.getByText('Version conflict')).toHaveCount(0);
  });

  test('history → latest on a board applies the latest version instead of the live-reload guard', async ({ page, context }) => {
    await signIn(context, 'viewer-board-history@example.com');
    const board = (title: string) =>
      JSON.stringify({
        version: 1,
        columns: [{ id: 'todo', title: 'To Do' }],
        cards: [{ id: 'card-one', column_id: 'todo', type: 'task', title }],
      });
    const artifact = await createArtifact(context.request, {
      title: 'Board history',
      type: 'application/vnd.curio.board+json',
      content: board('First card'),
    });
    await publish(context.request, artifact.slug, 1, board('Second card'));

    await page.goto(`/a/${artifact.slug}/v/1`);
    await expect(page.getByTestId('board-card-card-one')).toContainText('First card');
    await page.getByRole('link', { name: 'Jump to latest' }).click();
    await expect(page).toHaveURL(new RegExp(`/a/${artifact.slug}$`));
    await expect(page.getByTestId('board-card-card-one')).toContainText('Second card');
    await expect(page.getByTestId('version-select-trigger')).toContainText('v2');
  });

  test('a late descriptor from a superseded version cannot repaint the current frame', async ({ page, context }) => {
    await signIn(context, 'viewer-stale-descriptor@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Stale descriptor',
      type: 'text/html',
      content: HTML_ONE,
    });
    await publish(context.request, artifact.slug, 1, HTML_TWO);

    let releaseLatest: () => void = () => {};
    const latestGate = new Promise<void>((resolve) => {
      releaseLatest = resolve;
    });
    let markStarted: () => void = () => {};
    const latestStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    await page.route(
      new RegExp(`/api/v1/artifacts/${artifact.slug}/viewer-descriptor(?:\\?|$)`),
      async (route) => {
        if (!new URL(route.request().url()).searchParams.has('version')) {
          markStarted();
          await latestGate;
        }
        await route.continue().catch(() => undefined);
      },
    );

    await page.goto(`/a/${artifact.slug}`);
    await latestStarted;
    // Navigate within the same document to the historical version; the latest descriptor is
    // still in flight and will resolve after the version switch.
    await page.evaluate((path) => {
      window.history.pushState({}, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, `/a/${artifact.slug}/v/1`);

    const frame = page.frameLocator('[data-testid="artifact-frame"]');
    await expect(frame.getByTestId('viewer-marker')).toHaveText('one');
    expect(await page.getByTestId('artifact-frame').getAttribute('data-render-version')).toBe('1');

    const latestDone = page.waitForResponse(
      (response) =>
        response.url().includes(`/api/v1/artifacts/${artifact.slug}/viewer-descriptor`) &&
        !new URL(response.url()).searchParams.has('version'),
    );
    releaseLatest();
    await (await latestDone).finished();
    await page.waitForTimeout(100);

    // The late v2 descriptor was dropped: the URL, frame version and body all stay on v1.
    await expect(page).toHaveURL(new RegExp(`/a/${artifact.slug}/v/1$`));
    await expect(frame.getByTestId('viewer-marker')).toHaveText('one');
    expect(await page.getByTestId('artifact-frame').getAttribute('data-render-version')).toBe('1');
  });
});

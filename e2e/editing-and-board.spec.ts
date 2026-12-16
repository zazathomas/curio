import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN, clickArtifactMenuItem, createArtifact, signIn } from './helpers';

/**
 * In-place editing for Code / JSON / Plain text, the gallery-identical Share preview, searchable
 * templates, and task-board column management + the Add card popup and themed card drawer.
 */

async function enterEdit(page: Page): Promise<void> {
  await clickArtifactMenuItem(page, 'enter-edit-mode');
  await expect(page.getByTestId('source-editor')).toBeVisible();
}

async function typeInEditor(page: Page, text: string): Promise<void> {
  const input = page.getByTestId('source-editor-input');
  await input.click();
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await page.keyboard.type(text);
}

test.describe('source editing (Code, JSON, Plain text)', () => {
  test('code edits in place with indent-aware Enter and saves a new version', async ({ page, context }) => {
    await signIn(context, 'src-code@example.com');
    const { slug } = await createArtifact(context.request, {
      title: 'Edit me', type: 'application/vnd.curio.code', language: 'typescript',
      content: 'export function sum(a: number, b: number) {\n  return a + b;\n}\n',
    });
    await page.goto(`/a/${slug}`);
    await enterEdit(page);
    await expect(page.getByTestId('source-editor')).toHaveAttribute('data-kind', 'code');

    // Enter after an opener keeps the indent and adds one level.
    const input = page.getByTestId('source-editor-input');
    await input.click();
    // Caret right after the opening brace of the function body.
    await input.evaluate((el: HTMLTextAreaElement) => {
      const at = el.value.indexOf('{') + 1;
      el.setSelectionRange(at, at);
    });
    await page.keyboard.press('Enter');
    await page.keyboard.type('// added');
    await expect(input).toHaveValue(/\{\n {2}\/\/ added\n {2}return a \+ b;/);

    await page.getByTestId('save-draft').click();
    await expect.poll(async () => {
      const res = await context.request.get(`/api/v1/artifacts/${slug}`);
      return ((await res.json()) as { current_version: number }).current_version;
    }).toBe(2);
    const body = (await (await context.request.get(`/api/v1/artifacts/${slug}`)).json()) as { version: { content: string; language: string } };
    expect(body.version.content).toContain('  // added');
    expect(body.version.language).toBe('typescript');
  });

  test('invalid JSON blocks saving with line and column until it parses', async ({ page, context }) => {
    await signIn(context, 'src-json@example.com');
    const { slug } = await createArtifact(context.request, {
      title: 'Config', type: 'application/json', content: '{\n  "a": 1\n}\n',
    });
    await page.goto(`/a/${slug}`);
    await enterEdit(page);
    await expect(page.getByTestId('source-editor-json-valid')).toBeVisible();

    const input = page.getByTestId('source-editor-input');
    await input.fill('{\n  "a": 1,\n}\n');
    await expect(page.getByTestId('source-editor-json-error')).toContainText('line 3, column 1');
    await expect(page.getByTestId('save-draft')).toBeDisabled();
    await expect(page.getByTestId('save-blocked-json')).toContainText('line 3, column 1');
    // ⌘/Ctrl+S is refused too.
    await input.press('ControlOrMeta+s');
    const stillV1 = (await (await context.request.get(`/api/v1/artifacts/${slug}`)).json()) as { current_version: number };
    expect(stillV1.current_version).toBe(1);

    await input.fill('{"a":1,"b":[true,null]}');
    await expect(page.getByTestId('source-editor-json-valid')).toBeVisible();
    await page.getByTestId('source-editor-format').click();
    await expect(input).toHaveValue('{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ]\n}');
    await input.press('ControlOrMeta+s');
    await expect.poll(async () => {
      const res = await context.request.get(`/api/v1/artifacts/${slug}`);
      return ((await res.json()) as { current_version: number }).current_version;
    }).toBe(2);
  });

  test('plain text edits on the ruled notepad', async ({ page, context }) => {
    await signIn(context, 'src-text@example.com');
    const { slug } = await createArtifact(context.request, { title: 'Notes', type: 'text/plain', content: 'first line\n' });
    await page.goto(`/a/${slug}`);
    await enterEdit(page);
    await expect(page.getByTestId('source-editor')).toHaveAttribute('data-kind', 'text');
    await typeInEditor(page, 'second line');
    await page.getByTestId('save-draft').click();
    await expect.poll(async () => {
      const res = await context.request.get(`/api/v1/artifacts/${slug}`);
      return ((await res.json()) as { version: { content: string } }).version.content;
    }).toContain('second line');
  });
});

test('the Share preview matches the gallery card for the same artifact', async ({ page, context }) => {
  await signIn(context, 'share-preview@example.com');
  const { slug } = await createArtifact(context.request, {
    title: 'Quarterly sheet', type: 'text/csv', content: 'Region,Revenue\nNorth,120\nSouth,95\n',
  });
  await page.goto('/');
  const galleryArt = page.getByTestId(`artifact-card-${slug}`).getByTestId('artifact-artwork');
  await expect(galleryArt.locator('.csv-sheet__header-row')).toContainText('Region');
  const galleryText = (await galleryArt.innerText()).trim();

  await page.goto(`/a/${slug}`);
  await page.getByTestId('share-button').click();
  const shareArt = page.getByTestId('share-preview').getByTestId('artifact-artwork');
  await expect(shareArt.locator('.csv-sheet__header-row')).toContainText('Region');
  await expect(shareArt).toHaveAttribute('data-artwork-variant', 'csv');
  await expect(shareArt).toContainText('Region');
  await expect(shareArt).toContainText('North');
  expect((await shareArt.innerText()).trim()).toBe(galleryText);
});

test('templates are searchable from the New artifact modal', async ({ page, context }) => {
  await signIn(context, 'tpl-search@example.com');
  for (const title of ['Incident runbook', 'Weekly status', 'Launch checklist']) {
    const { slug } = await createArtifact(context.request, { title, type: 'text/markdown', content: `# ${title}\n` });
    const marked = await context.request.post(`/api/v1/artifacts/${slug}/template`, {
      data: { is_template: true, category: 'Ops' },
      headers: { origin: APP_ORIGIN },
    });
    expect(marked.ok()).toBe(true);
  }
  await page.goto('/');
  await page.getByRole('button', { name: 'New artifact' }).first().click();
  const starters = page.getByTestId('template-starters');
  await expect(starters.getByRole('button')).toHaveCount(3);
  await page.getByTestId('template-search').fill('runbook');
  await expect(starters.getByRole('button')).toHaveCount(1);
  await expect(starters).toContainText('Incident runbook');
  await page.getByTestId('template-search').fill('zzz-no-match');
  await expect(page.getByTestId('template-search-empty')).toBeVisible();
  // Escape clears the search before it would close the dialog.
  await page.getByTestId('template-search').press('Escape');
  await expect(page.getByTestId('template-search')).toHaveValue('');
  await expect(starters.getByRole('button')).toHaveCount(3);
});

test.describe('task board editing', () => {
  test('adds, renames and deletes columns, moving cards instead of dropping them', async ({ page, context }) => {
    await signIn(context, 'board-cols@example.com');
    const { slug } = await createArtifact(context.request, {
      title: 'Plan', type: 'application/vnd.curio.board+json', content: JSON.stringify({
        version: 1,
        columns: [{ id: 'todo', title: 'To Do' }, { id: 'doing', title: 'Doing' }, { id: 'done', title: 'Done' }],
        cards: [{ id: 'c1', title: 'Ship it', column_id: 'doing' }],
      }),
    });
    await page.goto(`/a/${slug}`);

    await page.getByTestId('board-add-column').click();
    await page.getByTestId('board-new-column-title').fill('Blocked');
    await page.getByTestId('board-new-column-submit').click();
    await expect(page.getByTestId('board-column-blocked')).toBeVisible();

    await page.getByTestId('board-column-menu-blocked').click();
    await page.getByTestId('board-column-rename-blocked').click();
    await page.getByTestId('board-column-title-input-blocked').fill('On hold');
    await page.getByTestId('board-column-title-input-blocked').press('Enter');
    await expect(page.getByTestId('board-column-blocked')).toContainText('On hold');

    await page.getByTestId('board-column-menu-doing').click();
    await page.getByTestId('board-column-delete-doing').click();
    const dialog = page.getByTestId('board-delete-column-dialog');
    await expect(dialog).toContainText('1 card is in this column');
    await page.getByTestId('board-delete-column-confirm').click();
    await expect(page.getByTestId('board-column-doing')).toHaveCount(0);
    // Default destination is the left neighbor.
    await expect(page.getByTestId('board-column-todo').getByTestId('board-card-c1')).toBeVisible();

    await expect.poll(async () => {
      const res = await context.request.get(`/api/v1/artifacts/${slug}`);
      const doc = JSON.parse(((await res.json()) as { version: { content: string } }).version.content) as {
        columns: { id: string; title: string }[];
        cards: { id: string; column_id: string }[];
      };
      return { columns: doc.columns.map((c) => c.title), card: doc.cards.find((c) => c.id === 'c1')?.column_id };
    }).toEqual({ columns: ['To Do', 'Done', 'On hold'], card: 'todo' });
  });

  test('Add card opens a themed popup with full details, and the drawer shares the board look', async ({ page, context }) => {
    await signIn(context, 'board-popup@example.com');
    const { slug } = await createArtifact(context.request, {
      title: 'Plan', type: 'application/vnd.curio.board+json', content: JSON.stringify({
        version: 1,
        columns: [{ id: 'todo', title: 'To Do' }, { id: 'done', title: 'Done' }],
        cards: [{ id: 'epic1', title: 'Launch', column_id: 'todo', type: 'epic' }],
      }),
    });
    await page.goto(`/a/${slug}`);
    await page.getByTestId('board-add-card-todo').click();
    const popup = page.getByTestId('board-add-card-dialog');
    await expect(popup).toBeVisible();
    await expect(popup).toHaveClass(/board-themed/);

    // Title is required.
    await page.getByTestId('board-new-card-submit').click();
    await expect(popup.getByRole('alert')).toContainText('title');

    await page.getByTestId('board-new-card-title-todo').fill('Write release notes');
    await page.getByTestId('board-new-card-column-todo').click();
    await page.getByRole('menuitem', { name: 'Done' }).click();
    await page.getByTestId('board-new-card-parent-todo').click();
    await page.getByRole('menuitem', { name: 'Epic · Launch' }).click();
    await page.getByTestId('board-new-card-description-todo').fill('Summarize every user-facing change.');
    await page.getByTestId('board-new-card-submit').click();
    await expect(popup).toHaveCount(0);

    const card = page.getByTestId('board-column-done').locator('[data-testid^="board-card-"]', { hasText: 'Write release notes' });
    await expect(card).toBeVisible();
    await card.click();
    const drawer = page.getByTestId('board-card-drawer');
    await expect(drawer).toHaveClass(/board-themed/);
    await expect(page.getByTestId('board-card-status-chip')).toHaveText('Done');
    await expect(drawer).toContainText('Summarize every user-facing change.');
    await expect(drawer).toContainText('Launch');
  });
});

test.describe('edit views keep the reader formatting', () => {
  for (const [label, body] of [
    ['text', { type: 'text/plain', content: `Pre-flight checklist:\n1. Verify the audit chain.\n${'A long line that wraps across the notepad when wrapping is on. '.repeat(6)}\n` }],
    ['code', { type: 'application/vnd.curio.code', language: 'typescript', content: 'export function sum(a: number, b: number) {\n  return a + b;\n}\n' }],
    ['json', { type: 'application/json', content: '{\n  "service": "curio-api",\n  "rateLimit": 120\n}\n' }],
  ] as const) {
    test(`${label}: the editor overlays the reader's lines exactly in both wrap modes`, async ({ page, context }) => {
      await signIn(context, `align-${label}@example.com`);
      const { slug } = await createArtifact(context.request, { title: `Align ${label}`, ...body });
      await page.goto(`/a/${slug}`);
      await expect(page.getByTestId('snippet-line-link-1')).toBeVisible();
      const firstGlyph = () =>
        page.evaluate(() => {
          const code = document.querySelector('[data-snippet-code], .source-row__code')!;
          const text = document.createTreeWalker(code, NodeFilter.SHOW_TEXT).nextNode()!;
          const range = document.createRange();
          range.setStart(text, 0);
          range.setEnd(text, 1);
          const box = range.getBoundingClientRect();
          const style = getComputedStyle(code);
          return { left: Math.round(box.left), fontSize: style.fontSize, lineHeight: style.lineHeight };
        });
      const read = await firstGlyph();
      await clickArtifactMenuItem(page, 'enter-edit-mode');
      await expect(page.getByTestId('source-editor-input')).toBeVisible();
      const edit = await firstGlyph();
      // Same column, font and rhythm as the reader.
      expect(edit).toEqual(read);

      for (let pass = 0; pass < 2; pass += 1) {
        const overlay = await page.evaluate(() => {
          const area = document.querySelector<HTMLTextAreaElement>('.source-area__input')!;
          const code = document.querySelector<HTMLElement>('.source-row__code')!;
          const a = area.getBoundingClientRect();
          const c = code.getBoundingClientRect();
          const as = getComputedStyle(area);
          const cs = getComputedStyle(code);
          const props = ['font-family', 'font-size', 'line-height', 'letter-spacing', 'tab-size', 'white-space'];
          return {
            dx: Math.abs(Math.round(a.left + parseFloat(as.paddingLeft) - (c.left + parseFloat(cs.paddingLeft)))),
            dy: Math.abs(Math.round(a.top + parseFloat(as.paddingTop) - c.top)),
            dw: Math.abs(Math.round(a.width - parseFloat(as.paddingLeft) - parseFloat(as.paddingRight) - (c.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)))),
            styleDiffs: props.filter((p) => as.getPropertyValue(p) !== cs.getPropertyValue(p)),
            rowsHeight: Math.round(document.querySelector('.source-area__rows')!.getBoundingClientRect().height),
            areaHeight: Math.round(a.height),
          };
        });
        expect(overlay).toMatchObject({ dx: 0, dy: 0, dw: 0, styleDiffs: [] });
        expect(overlay.areaHeight).toBe(overlay.rowsHeight);
        await page.getByRole('button', { name: /^Wrap:/ }).first().click();
      }
    });
  }
});

test('gallery cards render the real artifact, following the theme', async ({ page, context }) => {
  await signIn(context, 'live-thumbs@example.com');
  const code = await createArtifact(context.request, {
    title: 'Verifier', type: 'application/vnd.curio.code', language: 'typescript', content: 'export const ok = true;\n',
  });
  const csv = await createArtifact(context.request, { title: 'Sheet', type: 'text/csv', content: 'Region,Revenue\nNorth,120\n' });
  const html = await createArtifact(context.request, { title: 'App', type: 'text/html', content: '<h1>Live app</h1>' });
  await page.goto('/');

  const codeThumb = page.getByTestId(`artifact-card-${code.slug}`).getByTestId('live-thumbnail');
  await expect(codeThumb.locator('.gist-card__name')).toHaveText('verifier.ts');
  await expect(codeThumb.locator('.hljs-keyword').first()).toBeVisible();
  const csvThumb = page.getByTestId(`artifact-card-${csv.slug}`).getByTestId('live-thumbnail');
  await expect(csvThumb.locator('.csv-sheet__header-row')).toContainText('Region');
  await expect(csvThumb.locator('.csv-sheet__cell.is-numeric')).toHaveText('120');

  // The running app, in the viewer's opaque sandbox with no capabilities and no focus.
  const frame = page.getByTestId(`artifact-card-${html.slug}`).getByTestId('live-thumbnail').locator('iframe');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(frame).toHaveAttribute('tabindex', '-1');
  // srcdoc mode nests the app one frame deeper than RENDER_ORIGIN mode; look in every frame.
  await expect
    .poll(async () => {
      for (const f of page.frames()) {
        if (f === page.mainFrame()) continue;
        if ((await f.locator('h1', { hasText: 'Live app' }).count().catch(() => 0)) > 0) return true;
      }
      return false;
    })
    .toBe(true);

  // Thumbnails are inert decoration: the card link carries the name.
  await expect(codeThumb).toHaveAttribute('aria-hidden', 'true');
  await expect(codeThumb).toHaveAttribute('inert', '');

  // Same reader palette as the artifact in each theme.
  const sheetBg = () => csvThumb.locator('.csv-sheet').evaluate((n) => getComputedStyle(n).backgroundColor);
  const before = await sheetBg();
  await page.evaluate(() => {
    document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  });
  await expect.poll(sheetBg).not.toBe(before);
});

test('Excalidraw opens centered without visibly jumping', async ({ page, context }) => {
  await signIn(context, 'excal-reveal@example.com');
  const elements = [
    { id: 'a', type: 'rectangle', x: 4000, y: 3000, width: 220, height: 120, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2, strokeStyle: 'solid', roughness: 0, opacity: 100, seed: 1, version: 1, versionNonce: 1, isDeleted: false, groupIds: [], boundElements: null, updated: 1, link: null, locked: false, frameId: null, roundness: null },
  ];
  const { slug } = await createArtifact(context.request, {
    title: 'Far away', type: 'application/vnd.excalidraw+json', content: JSON.stringify({ type: 'excalidraw', version: 2, elements, appState: {} }),
  });
  await page.addInitScript(() => {
    (window as Window & { __reveals?: { fitting: boolean; opacity: number }[] }).__reveals = [];
    const tick = () => {
      const host = document.querySelector('[data-testid="excalidraw-readonly-viewer"]');
      const ex = host?.querySelector('.excalidraw');
      if (host && ex) {
        (window as Window & { __reveals?: { fitting: boolean; opacity: number }[] }).__reveals!.push({
          fitting: host.hasAttribute('data-fitting'),
          opacity: parseFloat(getComputedStyle(ex).opacity),
        });
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.goto(`/a/${slug}`);
  const viewer = page.getByTestId('excalidraw-readonly-viewer');
  await expect(viewer).not.toHaveAttribute('data-fitting', 'true');
  // While the fit was pending the drawing was never visible.
  const samples = await page.evaluate(() => (window as Window & { __reveals?: { fitting: boolean; opacity: number }[] }).__reveals ?? []);
  expect(samples.filter((s) => s.fitting && s.opacity > 0.01)).toEqual([]);
});

import { readFile } from 'node:fs/promises';
import { expect, test, type Download, type Page } from '@playwright/test';
import { APP_ORIGIN, blockExternal, createArtifact, signIn } from './helpers';

/**
 * Milestone 15 browser wiring: the per-artifact export dropdown and the Settings bulk export
 * both request files from the sandboxed worker through the REST API (EX-2, EX-3).
 */

test.describe('exports (EX-2, EX-3)', () => {
  test('exports the current artifact from the viewer dropdown', async ({ page, context }) => {
    await signIn(context, 'export-ui@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Export me',
      type: 'text/markdown',
      content: '# Export me\n\nBody for the document.\n',
    });

    await page.goto(`/a/${artifact.slug}`);
    await page.getByRole('button', { name: 'More artifact actions' }).click();
    await page.getByTestId('export-format').click();
    await page.getByRole('menuitem', { name: 'Word (.docx)' }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('export-run').click(),
    ]);
    expect(download.suggestedFilename()).toBe(`${artifact.slug}-v1.docx`);
    const filePath = await download.path();
    expect(filePath).toBeTruthy();
    const bytes = await readFile(filePath as string);
    expect(bytes.subarray(0, 2).toString('utf8')).toBe('PK');
    await expect(page.getByRole('status').filter({ hasText: 'Exported' })).toBeVisible();
  });

  test('downloads a bulk ZIP from Settings', async ({ page, context }) => {
    await signIn(context, 'export-bulk-ui@example.com');
    await createArtifact(context.request, { title: 'Bulk one', type: 'text/markdown', content: '# One\n' });
    await page.goto('/settings');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('bulk-export').click(),
    ]);
    expect(download.suggestedFilename()).toBe('curio-export.zip');
    const filePath = await download.path();
    const bytes = await readFile(filePath as string);
    expect(bytes.subarray(0, 2).toString('utf8')).toBe('PK');
    const audits = await context.request.get(`${APP_ORIGIN}/api/v1/me`);
    expect(audits.ok()).toBeTruthy();
  });
});

/* ------------------------- React snapshot exports ------------------------- */

const PDF_MAGIC = '%PDF';
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Chromium writes the page dictionary uncompressed, so the paper size is readable without a PDF parser. */
const MEDIA_BOX = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/;

/** Page size in points: A4 landscape is 841.89 × 595.28; the continuous page is 1280 × 800 CSS px at 0.75 pt/px. */
function mediaBoxPoints(bytes: Buffer): { width: number; height: number } | null {
  const match = MEDIA_BOX.exec(bytes.toString('latin1'));
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

/** Styled React artifact: Tailwind gradient and accent card, a badge, and an inline SVG chart. */
const REACT_SNAPSHOT_APP = `
export default function App() {
  const points = '0,96 40,70 80,82 120,44 160,58 200,30 240,46 280,22 320,36';
  return (
    <main className="min-h-screen bg-gradient-to-br from-indigo-600 via-purple-600 to-pink-500 p-10" data-testid="snapshot-root">
      <section className="mx-auto max-w-2xl rounded-2xl border border-white/40 bg-white/90 p-8 shadow-2xl" data-testid="snapshot-card">
        <span
          className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-emerald-800"
          data-testid="snapshot-badge"
        >
          Live preview
        </span>
        <h1 className="mt-4 text-3xl font-bold tracking-tight text-slate-900">Reliability snapshot</h1>
        <p className="mt-2 text-slate-600">Captured from the sandboxed preview with its Tailwind design intact.</p>
        <svg viewBox="0 0 320 120" className="mt-6 w-full" role="img" aria-label="Uptime trend" data-testid="snapshot-svg">
          <polyline points={points} fill="none" stroke="#4f46e5" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="320" cy="36" r="6" fill="#4f46e5" />
        </svg>
      </section>
    </main>
  );
}
`;

/** Reads a finished download; Playwright stages browser downloads in a temporary file. */
async function downloadBytes(download: Download): Promise<Buffer> {
  const filePath = await download.path();
  expect(filePath).toBeTruthy();
  return readFile(filePath as string);
}

/** Newest "Exported <filename>" toast; notices stack for a few seconds, so earlier ones may linger. */
async function expectExportedNotice(page: Page, filename: string): Promise<void> {
  await expect(page.getByRole('status').filter({ hasText: `Exported ${filename}` }).last()).toBeVisible();
}

/** Assert a real, non-trivial PDF and return its bytes (Chromium's PDF of a blank page is ~2 KB). */
async function expectPdf(download: Download): Promise<Buffer> {
  const bytes = await downloadBytes(download);
  expect(bytes.subarray(0, PDF_MAGIC.length).toString('latin1')).toBe(PDF_MAGIC);
  expect(bytes.byteLength).toBeGreaterThan(10_000);
  return bytes;
}

/** Open More actions and wait for the export controls to mount inside the dropdown. */
async function openExportMenu(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'More artifact actions' }).click();
  await expect(page.getByTestId('export-format')).toBeVisible();
}

/** Click Export and resolve the browser download it triggers. */
async function runExport(page: Page): Promise<Download> {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('export-run').click(),
  ]);
  return download;
}

/** Choose an option from a Curio dropdown (Radix menu items are portaled, so the item is looked up by role). */
async function selectOption(page: Page, triggerTestId: string, label: string): Promise<void> {
  await page.getByTestId(triggerTestId).click();
  await page.getByRole('menuitem', { name: label, exact: true }).click();
}

test.describe('React snapshot exports (EX-2)', () => {
  test('exports a React artifact as snapshot PDF, A4 landscape PDF, PNG, and standalone offline HTML', async ({
    page,
    context,
  }) => {
    // RD-4: every render and export below must work with the network cut off.
    const blocked: string[] = [];
    await blockExternal(page, blocked);
    await signIn(context, 'export-react-ui@example.com');
    const artifact = await createArtifact(context.request, {
      title: 'Reliability snapshot',
      type: 'application/vnd.curio.react',
      content: REACT_SNAPSHOT_APP,
    });

    await page.goto(`/a/${artifact.slug}`);
    const frame = page.frameLocator('iframe[data-testid="artifact-frame"]');
    await expect(frame.getByTestId('snapshot-card')).toBeVisible({ timeout: 20_000 });
    // The Tailwind runtime must have styled the live page before its styles can be captured.
    await expect(frame.getByTestId('snapshot-root')).toHaveCSS('background-image', /linear-gradient/);
    // The bridge transfers its port on iframe `load`, and the snapshot capturer is registered on the
    // handshake reply; wait for the load so the first export never races that handshake.
    for (const child of page.mainFrame().childFrames()) await child.waitForLoadState('load');

    /* PDF, default layout: `auto` is the full-design continuous page for a React snapshot. */
    await openExportMenu(page);
    const layout = page.getByTestId('export-pdf-layout');
    await expect(layout).toBeVisible();
    await expect(layout).toHaveAttribute('data-value', 'auto');
    await expect(layout).toHaveText('Auto (Full design)');
    const continuous = await runExport(page);
    expect(continuous.suggestedFilename()).toBe(`${artifact.slug}-v1.pdf`);
    const continuousBytes = await expectPdf(continuous);
    expect(mediaBoxPoints(continuousBytes)).toEqual({ width: 960, height: 600 });
    await expectExportedNotice(page, `${artifact.slug}-v1.pdf`);

    /* PDF, A4 landscape: the same snapshot scaled onto one landscape sheet. */
    await openExportMenu(page);
    await selectOption(page, 'export-pdf-layout', 'A4 landscape');
    await expect(layout).toHaveAttribute('data-value', 'a4-landscape');
    const landscape = await runExport(page);
    expect(landscape.suggestedFilename()).toBe(`${artifact.slug}-v1.pdf`);
    const landscapeBytes = await expectPdf(landscape);
    expect(landscapeBytes.equals(continuousBytes)).toBe(false);
    const landscapeBox = mediaBoxPoints(landscapeBytes);
    expect(landscapeBox).not.toBeNull();
    expect(Math.abs(landscapeBox!.width - 841.89)).toBeLessThan(1);
    expect(Math.abs(landscapeBox!.height - 595.28)).toBeLessThan(1);
    await expectExportedNotice(page, `${artifact.slug}-v1.pdf`);

    /* PNG: the layout picker is irrelevant outside PDF, so it disappears. */
    await openExportMenu(page);
    await selectOption(page, 'export-format', 'PNG');
    await expect(page.getByTestId('export-format')).toHaveAttribute('data-value', 'png');
    await expect(layout).toBeHidden();
    const png = await runExport(page);
    expect(png.suggestedFilename()).toBe(`${artifact.slug}-v1.png`);
    const pngBytes = await downloadBytes(png);
    expect([...pngBytes.subarray(0, PNG_MAGIC.length)]).toEqual(PNG_MAGIC);
    // IHDR width/height follow the signature: a full-page capture of the 1280 px desktop viewport.
    expect(pngBytes.readUInt32BE(16)).toBe(1280);
    expect(pngBytes.readUInt32BE(20)).toBeGreaterThanOrEqual(800);
    await expectExportedNotice(page, `${artifact.slug}-v1.png`);

    /* Standalone HTML: one offline document with the import map, React, Tailwind, and the app inlined. */
    await openExportMenu(page);
    await selectOption(page, 'export-format', 'Standalone HTML (.html)');
    await expect(page.getByTestId('export-format')).toHaveAttribute('data-value', 'html');
    const html = await runExport(page);
    expect(html.suggestedFilename()).toBe(`${artifact.slug}-v1.html`);
    const htmlText = (await downloadBytes(html)).toString('utf8');
    expect(htmlText.startsWith('<!doctype html>')).toBe(true);
    const importMap = /<script type="importmap">([\s\S]*?)<\/script>/.exec(htmlText);
    expect(importMap).not.toBeNull();
    const imports = (JSON.parse(importMap![1]!) as { imports: Record<string, string> }).imports;
    expect(Object.keys(imports)).toEqual(
      expect.arrayContaining(['react', 'react/jsx-runtime', 'react-dom/client', '@curio/standalone-app']),
    );
    // Every module resolves from the document itself: vendored libraries and the compiled app are data URLs.
    for (const target of Object.values(imports)) expect(target).toMatch(/^data:text\/javascript;base64,/);
    expect(htmlText).toContain('<div id="root"></div>');
    // Nothing loads from the network: script sources and stylesheet links are inline or data: only.
    const references = [...htmlText.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']*)["']/gi)].map(
      (match) => match[1] ?? '',
    );
    expect(references.filter((url) => !url.startsWith('data:'))).toEqual([]);
    expect(htmlText).toContain("connect-src 'none'");
    await expectExportedNotice(page, `${artifact.slug}-v1.html`);

    expect(blocked).toEqual([]);
  });
});

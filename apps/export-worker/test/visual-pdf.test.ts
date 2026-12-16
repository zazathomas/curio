/**
 * Visual-fidelity PDF and PNG rendering of React/HTML snapshots in the JS-free export worker
 * (EX-2), against real Chromium: screen-media continuous pages, paginated scaling onto
 * A4/Letter, clean-asset inlining, and the no-script, no-network isolation regressions.
 */

import sharp from 'sharp';
import { chromium, type Browser, type BrowserContextOptions, type PDFOptions } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ExportArtifactPayload, ExportAssetPayload, PdfExportOptions } from '@curio/shared';
import {
  convert,
  convertPdf,
  convertPng,
  exportHtml,
  launchExportChromium,
  setTestChromiumBrowser,
} from '../src/converters.js';

const JOB_ID = '0b1f3c2a-5d4e-4f60-8a71-9283c4d5e6f7';
const SLUG = 'viz-dash-7c1e';
const ASSET_ID = '9f1c2d3e-0000-4000-8000-00000000aa11';
/** Not a real image: forces an `error` event so a surviving `onerror` handler would run. */
const BROKEN_IMAGE = 'data:image/png;base64,bm90IGFuIGltYWdl';

type Box = [number, number, number, number];

interface RequestFailure {
  url: string;
  errorText: string;
}

/** Everything the worker asked Chromium to do, captured by wrapping the real Playwright objects. */
interface ChromiumTrace {
  launchArgs: string[];
  contextOptions: BrowserContextOptions | undefined;
  mediaCalls: ({ media?: string | null } | undefined)[];
  pdfOptions: (PDFOptions | undefined)[];
  /** Value of `data-curio-js-ran` on the document right before each print: non-null only if script ran. */
  scriptRan: (string | null)[];
  requested: string[];
  failed: RequestFailure[];
  responded: string[];
}

async function solidPng(color: string, width: number, height: number): Promise<ExportAssetPayload> {
  const data = await sharp({ create: { width, height, channels: 4, background: color } }).png().toBuffer();
  return { mime: 'image/png', data_base64: data.toString('base64') };
}

/** A static DOM snapshot in the shape the viewer's bridge capture produces. */
function snapshot(body: string, head = ''): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>Quarterly dashboard</title>',
    '<style>',
    'html, body { margin: 0; height: 100%; background: #0f172a; color: #e2e8f0; font-family: system-ui, sans-serif; }',
    '.hero { height: 120px; padding: 0 32px; display: flex; align-items: center; gap: 12px; font-size: 28px; font-weight: 700; ' +
      'background: linear-gradient(90deg, #0ea5e9, #a855f7); }',
    '.accent { color: #f472b6; }',
    '.swatch { position: absolute; left: 0; top: 160px; width: 80px; height: 80px; background: #ff0055; }',
    '.asset { position: absolute; left: 100px; top: 160px; width: 80px; height: 80px; }',
    '.chart { position: absolute; left: 200px; top: 160px; }',
    '.card { margin: 320px 32px 0; padding: 24px; border: 1px solid #38bdf8; border-radius: 12px; background: #1e293b; }',
    '.card h1 { margin: 0 0 8px; font-size: 24px; }',
    '</style>',
    head,
    '</head><body>',
    body,
    '</body></html>',
  ].join('');
}

function dashboardBody(): string {
  return [
    '<div class="hero">Revenue <span class="accent">&#9650; 42%</span></div>',
    '<div class="swatch" id="swatch"></div>',
    `<img class="asset" id="asset" src="/api/v1/artifacts/${SLUG}/assets/${ASSET_ID}" alt="Uploaded logo">`,
    '<svg class="chart" width="320" height="140" viewBox="0 0 320 140" role="img" aria-label="Bar chart">',
    '<rect x="0" y="90" width="40" height="50" fill="#38bdf8"/><rect x="60" y="50" width="40" height="90" fill="#f472b6"/>',
    '<rect x="120" y="20" width="40" height="120" fill="#34d399"/><rect x="180" y="70" width="40" height="70" fill="#fbbf24"/>',
    '<polyline points="0,100 60,60 120,30 180,80 240,40 300,70" fill="none" stroke="#f8fafc" stroke-width="4"/>',
    '</svg>',
    '<section class="card"><h1>Quarterly snapshot</h1><p>Static DOM capture of a React artifact.</p></section>',
    '<script>document.documentElement.setAttribute(\'data-curio-js-ran\', \'script\');</script>',
  ].join('');
}

function snapshotArtifact(overrides: Partial<ExportArtifactPayload> = {}): ExportArtifactPayload {
  return {
    slug: SLUG,
    title: 'Quarterly dashboard',
    type: 'application/vnd.curio.react',
    version: 3,
    language: null,
    content: 'export default function App() { return <Dashboard />; }',
    files: { 'App.tsx': 'export default function App() { return <Dashboard />; }' },
    rendered_html: snapshot(dashboardBody()),
    ...overrides,
  };
}

function markdownArtifact(): ExportArtifactPayload {
  return {
    ...snapshotArtifact(),
    type: 'text/markdown',
    rendered_html: null,
    assets: null,
    content: '# Rollout plan\n\nIntro paragraph.\n\n- one\n- two\n',
  };
}

function instrumentBrowser(browser: Browser, trace: ChromiumTrace): () => void {
  const originalNewContext = browser.newContext.bind(browser);
  browser.newContext = async (contextOptions?: BrowserContextOptions) => {
    trace.contextOptions = contextOptions;
    const context = await originalNewContext(contextOptions);
    const originalNewPage = context.newPage.bind(context);
    context.newPage = async () => {
      const page = await originalNewPage();
      page.on('request', (request) => trace.requested.push(request.url()));
      page.on('requestfailed', (request) =>
        trace.failed.push({ url: request.url(), errorText: request.failure()?.errorText ?? '' }),
      );
      page.on('response', (response) => trace.responded.push(response.url()));
      const originalEmulateMedia = page.emulateMedia.bind(page);
      page.emulateMedia = async (mediaOptions) => {
        trace.mediaCalls.push(mediaOptions);
        return originalEmulateMedia(mediaOptions);
      };
      const originalPdf = page.pdf.bind(page);
      page.pdf = async (pdfOptions?: PDFOptions) => {
        trace.pdfOptions.push(pdfOptions);
        trace.scriptRan.push(
          await page.evaluate(() => document.documentElement.getAttribute('data-curio-js-ran')),
        );
        return originalPdf(pdfOptions);
      };
      return page;
    };
    return context;
  };
  return () => {
    browser.newContext = originalNewContext;
  };
}

let sharedBrowser: Browser | null = null;

beforeAll(async () => {
  sharedBrowser = await launchExportChromium();
  setTestChromiumBrowser(sharedBrowser);
});

afterAll(async () => {
  setTestChromiumBrowser(null);
  if (sharedBrowser) await sharedBrowser.close().catch(() => undefined);
});

async function withInstrumentedChromium<T>(
  run: () => Promise<T>,
  options: { freshBrowser?: boolean } = {},
): Promise<{ result: T; trace: ChromiumTrace }> {
  const trace: ChromiumTrace = {
    launchArgs: [],
    contextOptions: undefined,
    mediaCalls: [],
    pdfOptions: [],
    scriptRan: [],
    requested: [],
    failed: [],
    responded: [],
  };
  if (sharedBrowser && !options.freshBrowser) {
    const restore = instrumentBrowser(sharedBrowser, trace);
    try {
      return { result: await run(), trace };
    } finally {
      restore();
    }
  }
  const previous = sharedBrowser;
  // Launch-option coverage goes through a direct, instrumented `chromium.launch`, not the shared browser.
  if (options.freshBrowser) setTestChromiumBrowser(null);
  const originalLaunch = chromium.launch.bind(chromium);
  const launch = vi.spyOn(chromium, 'launch').mockImplementation(async (launchOptions) => {
    trace.launchArgs = launchOptions?.args ?? [];
    const browser = await originalLaunch(launchOptions);
    instrumentBrowser(browser, trace);
    return browser;
  });
  try {
    return { result: await run(), trace };
  } finally {
    launch.mockRestore();
    if (options.freshBrowser) setTestChromiumBrowser(previous);
  }
}

/** Every `/MediaBox [x0 y0 x1 y1]` in a Chromium PDF, in points. */
function mediaBoxes(pdf: Buffer): Box[] {
  return [...pdf.toString('latin1').matchAll(/\/MediaBox\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/g)].map(
    (match) => match.slice(1, 5).map(Number) as Box,
  );
}

function pageSize(box: Box | undefined): [number, number] {
  return [(box?.[2] ?? 0) - (box?.[0] ?? 0), (box?.[3] ?? 0) - (box?.[1] ?? 0)];
}

function expectPageSize(box: Box | undefined, expected: [number, number]): void {
  const [width, height] = pageSize(box);
  expect(width).toBeCloseTo(expected[0], 1);
  expect(height).toBeCloseTo(expected[1], 1);
}

async function pixel(png: Buffer, left: number, top: number): Promise<[number, number, number]> {
  const rgb = await sharp(png).extract({ left, top, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
  return [rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0];
}

async function expectPixel(png: Buffer, left: number, top: number, expected: [number, number, number], tolerance = 0) {
  const rgb = await pixel(png, left, top);
  for (const channel of [0, 1, 2] as const) {
    expect(Math.abs(rgb[channel] - expected[channel]), `pixel (${left},${top}) channel ${channel}`).toBeLessThanOrEqual(
      tolerance,
    );
  }
}

describe('visual snapshot PDF and PNG export (JS-free worker)', () => {
  it('renders gradients, dark accents, SVG charts and inlined clean assets to PDF and PNG with javaScriptEnabled: false', async () => {
    const asset = await solidPng('#22c55e', 32, 32);
    const artifact = snapshotArtifact({ assets: { [ASSET_ID]: asset } });

    const { result: pdf, trace } = await withInstrumentedChromium(
      () => convert({ job_id: JOB_ID, format: 'pdf', artifacts: [artifact] }),
      { freshBrowser: true },
    );
    expect(pdf.mime).toBe('application/pdf');
    expect(pdf.data.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(trace.contextOptions).toMatchObject({ javaScriptEnabled: false, viewport: { width: 1280, height: 800 } });
    expect(trace.launchArgs).toEqual(
      expect.arrayContaining(['--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=127.0.0.1:9']),
    );
    // The snapshot's script was stripped before Chromium saw the HTML and nothing ran.
    expect(trace.scriptRan).toEqual([null]);
    expect(trace.mediaCalls).toEqual([{ media: 'screen' }]);
    // Continuous layout: a single desktop-width page (1280 CSS px = 960pt) as tall as the document.
    expect(mediaBoxes(pdf.data)).toEqual([[0, 0, 960, 600]]);
    expect(trace.pdfOptions).toEqual([
      {
        width: '1280px',
        height: '800px',
        printBackground: true,
        margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' },
        preferCSSPageSize: false,
      },
    ]);
    // The inlined asset reached the PDF as an embedded image.
    expect(pdf.data.toString('latin1')).toMatch(/\/Subtype\s*\/Image/);

    const { result: png, trace: pngTrace } = await withInstrumentedChromium(() => convertPng(artifact));
    expect(png.mime).toBe('image/png');
    expect(png.data.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.filename).toBe(`${SLUG}-v3.png`);
    expect(pngTrace.contextOptions?.javaScriptEnabled).toBe(false);
    expect(pngTrace.requested).toEqual([]);
    expect([png.data.readUInt32BE(16), png.data.readUInt32BE(20)]).toEqual([1280, 800]);
    await expectPixel(png.data, 40, 200, [255, 0, 85]); // design accent swatch, exactly preserved
    await expectPixel(png.data, 140, 200, [34, 197, 94]); // clean uploaded asset, inlined as a data URI
    await expectPixel(png.data, 220, 280, [56, 189, 248]); // SVG chart bar
    await expectPixel(png.data, 900, 700, [15, 23, 42]); // dark body background
    await expectPixel(png.data, 20, 60, [16, 164, 233], 6); // gradient hero
  });

  it('produces distinct page sizes for continuous, A4 portrait, A4 landscape and Letter', async () => {
    const cases: { pdf: PdfExportOptions; size: [number, number]; print: PDFOptions }[] = [
      {
        pdf: {},
        size: [960, 600],
        print: {
          width: '1280px',
          height: '800px',
          margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' },
          preferCSSPageSize: false,
        },
      },
      {
        pdf: { layout: 'paginated' },
        size: [595.92, 842.88],
        print: { format: 'A4', landscape: false, scale: 0.5828125, margin: margins8mm() },
      },
      {
        pdf: { layout: 'paginated', orientation: 'landscape' },
        size: [842.88, 595.92],
        print: { format: 'A4', landscape: true, scale: 0.83984375, margin: margins8mm() },
      },
      {
        pdf: { layout: 'paginated', page_size: 'Letter' },
        size: [612, 792],
        print: { format: 'Letter', landscape: false, scale: 0.6, margin: margins8mm() },
      },
      {
        pdf: { layout: 'paginated', page_size: 'Letter', orientation: 'landscape' },
        size: [792, 612],
        print: { format: 'Letter', landscape: true, scale: 0.7875, margin: margins8mm() },
      },
    ];
    const sizes = new Set<string>();
    for (const { pdf, size, print } of cases) {
      const { result, trace } = await withInstrumentedChromium(() => convertPdf(snapshotArtifact(), { pdf }));
      const boxes = mediaBoxes(result.data);
      expect(boxes.length).toBeGreaterThan(0);
      for (const box of boxes) expectPageSize(box, size);
      sizes.add(pageSize(boxes[0]).map((value) => value.toFixed(1)).join('x'));
      expect(trace.pdfOptions).toEqual([{ ...print, printBackground: true }]);
      expect(trace.mediaCalls).toEqual([{ media: 'screen' }]);
    }
    expect(sizes.size).toBe(cases.length);
  });

  it('sizes a continuous page to the rendered document height instead of the viewport', async () => {
    // The fidelity stylesheet overrides the snapshot's `height: 100%` / `overflow: hidden` body.
    const tall = snapshot(
      '<div style="height: 2000px; background: linear-gradient(#0f172a, #22d3ee)"></div>',
      '<style>body { overflow: hidden; }</style>',
    );
    const { result: tallPdf } = await withInstrumentedChromium(() => convertPdf(snapshotArtifact({ rendered_html: tall })));
    expect(mediaBoxes(tallPdf.data)).toEqual([[0, 0, 960, 1500]]);

    // An image without intrinsic dimensions only takes its space once decoded.
    const banner = await solidPng('#f59e0b', 1280, 1600);
    const withBanner = snapshot('<img id="banner" style="display: block" src="/assets/9f1c2d3e-banner/tok" alt="">');
    const { result: bannerPdf } = await withInstrumentedChromium(() =>
      convertPdf(snapshotArtifact({ rendered_html: withBanner, assets: { '9f1c2d3e-banner': banner } })),
    );
    expect(mediaBoxes(bannerPdf.data)).toEqual([[0, 0, 960, 1200]]);
  });

  it('keeps A4 print pagination for Markdown and other document types', async () => {
    const { result, trace } = await withInstrumentedChromium(() => convertPdf(markdownArtifact()));
    expect(trace.mediaCalls).toEqual([{ media: 'print' }]);
    expect(trace.pdfOptions).toEqual([{ format: 'A4', landscape: false, printBackground: true }]);
    expectPageSize(mediaBoxes(result.data)[0], [595.92, 842.88]);
    expect(trace.scriptRan).toEqual([null]);
  });
});

describe('snapshot isolation regressions (EX-2)', () => {
  const hostileBody = [
    '<p id="probe">Static content</p>',
    '<script>document.documentElement.setAttribute(\'data-curio-js-ran\', \'script\');</script>',
    `<img src="${BROKEN_IMAGE}" onerror="document.documentElement.setAttribute('data-curio-js-ran', 'onerror')">`,
    '<iframe srcdoc="&lt;script&gt;parent.document.documentElement.setAttribute(\'data-curio-js-ran\', \'iframe\')&lt;/script&gt;"></iframe>',
  ].join('');

  it('strips <script> from rendered_html and never executes inline JavaScript', async () => {
    const artifact = snapshotArtifact({ rendered_html: snapshot(hostileBody) });
    const html = exportHtml(artifact);
    expect(html).toContain('<p id="probe">Static content</p>');
    expect(html).not.toMatch(/<script[\s>/]/i);
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('srcdoc');

    const { result, trace } = await withInstrumentedChromium(() => convertPdf(artifact));
    expect(result.data.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(trace.contextOptions?.javaScriptEnabled).toBe(false);
    expect(trace.scriptRan).toEqual([null]);
  });

  it('does not execute script even when raw HTML reaches the renderer: javaScriptEnabled: false', async () => {
    // Raw text/html artifacts are not stripped (iframes and noscript may carry visible content),
    // so the context-level script ban is the control that keeps them inert.
    const raw: ExportArtifactPayload = {
      ...snapshotArtifact(),
      type: 'text/html',
      rendered_html: null,
      assets: null,
      files: null,
      content:
        `<!doctype html><html><head><meta charset="utf-8"></head><body onload="document.documentElement.setAttribute('data-curio-js-ran', 'load')">` +
        `${hostileBody}</body></html>`,
    };
    expect(exportHtml(raw)).toContain('<script>');
    const { result, trace } = await withInstrumentedChromium(() => convertPdf(raw));
    expect(result.data.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(trace.contextOptions?.javaScriptEnabled).toBe(false);
    expect(trace.scriptRan).toEqual([null]);
  });

  it('blocks external images and stylesheets referenced by a snapshot', async () => {
    const external = [
      'https://evil.invalid/theme.css',
      'https://evil.invalid/tracker.png',
      'http://evil.invalid/pixel.gif',
      'https://evil.invalid/wallpaper.png',
    ];
    const html = snapshot(
      [
        '<img src="https://evil.invalid/tracker.png" alt="">',
        '<img src="http://evil.invalid/pixel.gif" alt="">',
        '<div style="background: url(https://evil.invalid/wallpaper.png)">Tile</div>',
      ].join(''),
      '<link rel="stylesheet" href="https://evil.invalid/theme.css">',
    );
    const { result, trace } = await withInstrumentedChromium(() =>
      convertPdf(snapshotArtifact({ rendered_html: html })),
    );
    expect(result.data.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const requested = [...new Set(trace.requested)].sort();
    expect(requested).toEqual([...external].sort());
    expect(trace.responded).toEqual([]);
    expect(trace.failed.map((failure) => failure.url).sort()).toEqual(requested);
    for (const failure of trace.failed) expect(failure.errorText).not.toBe('');
    // The export still succeeds with the blocked resources simply missing.
    expect(trace.scriptRan).toEqual([null]);
  });
});

function margins8mm(): PDFOptions['margin'] {
  return { top: '8mm', right: '8mm', bottom: '8mm', left: '8mm' };
}

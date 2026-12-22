/**
 * Real-Chromium inspection engine tests: pixel assertions across viewports, themes,
 * interactions, scrolling, slides, comparisons, diagnostics and isolation failures.
 */

import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  hashInspectionFiles,
  INSPECT_DEFAULT_COMPARISON_THRESHOLDS,
  MIME,
  inspectRenderPackageSchema,
  inspectResultSchema,
  type InspectCapture,
  type InspectOptions,
  type InspectRenderSnapshot,
  type InspectResult,
  type InspectSuccessResult,
} from '@curio/shared';
import { buildInspectionSnapshot } from '../../server/src/services/inspectionRender.js';
import { InspectionError, executeInspection } from '../src/engine.js';
import { compareScreenshots } from '../src/browser/compare.js';

const JOB_ID = '11111111-1111-4111-8111-111111111111';
const SHA_BASE = 'a'.repeat(64);
const SHA_COMPARE = 'b'.repeat(64);

function draftSnapshot(content: string, overrides: Partial<InspectRenderSnapshot> = {}): InspectRenderSnapshot {
  return {
    provenance: { source_kind: 'draft', content_sha256: SHA_BASE },
    type: MIME.HTML,
    title: 'Fixture',
    content,
    ...overrides,
  };
}

function preparedDraft(type: string, input: string | Record<string, string>, options: { vendorDir?: string; slide?: number } = {}) {
  return buildInspectionSnapshot({
    provenance: { source_kind: 'draft', content_sha256: SHA_BASE },
    type, title: null, language: null, compiledJs: null, capabilities: [], artifactId: null,
    content: typeof input === 'string' ? input : null,
    files: typeof input === 'string' ? null : input,
  }, { policy: { CAP_STORAGE: false }, theme: 'light', assets: {}, ...options });
}

function artifactSnapshot(content: string, version: number, sha: string): InspectRenderSnapshot {
  return {
    provenance: { source_kind: 'artifact', artifact: 'quiet-harbor-4f2a', version, content_sha256: sha },
    type: MIME.HTML,
    title: 'Fixture',
    content,
  };
}

function jobFor(
  source: InspectRenderSnapshot,
  options: Partial<InspectOptions> = {},
  compareSource?: InspectRenderSnapshot,
): ReturnType<typeof inspectRenderPackageSchema.parse> {
  for (const snapshot of [source, compareSource]) {
    if (!snapshot) continue;
    if (snapshot.content != null) snapshot.provenance.content_sha256 = createHash('sha256').update('single\n' + snapshot.content).digest('hex');
    if (snapshot.files) snapshot.provenance.rendered_sha256 = hashInspectionFiles(snapshot.files);
    if (snapshot.rendered_html != null) snapshot.provenance.rendered_sha256 = createHash('sha256').update(snapshot.rendered_html).digest('hex');
    for (const asset of Object.values(snapshot.assets ?? {})) asset.sha256 = createHash('sha256').update(Buffer.from(asset.data_base64, 'base64')).digest('hex');
  }
  return inspectRenderPackageSchema.parse({
    job_id: JOB_ID,
    source,
    ...(compareSource ? { compare_source: compareSource } : {}),
    options: { deadline_ms: 15_000, ...options },
  });
}

function assertOk(result: InspectResult): InspectSuccessResult {
  expect(inspectResultSchema.safeParse(result).success).toBe(true);
  if (result.status !== 'ok') {
    throw new Error(`Expected ok inspection, got ${result.status}: ${result.error.code}`);
  }
  return result;
}

async function captureBuffer(capture: InspectCapture): Promise<Buffer> {
  return Buffer.from(capture.data_base64, 'base64');
}

async function pixel(buffer: Buffer, x: number, y: number): Promise<[number, number, number]> {
  const rgb = await sharp(buffer).extract({ left: x, top: y, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
  return [rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0];
}

async function expectPixel(buffer: Buffer, x: number, y: number, expected: [number, number, number], tolerance = 3) {
  const actual = await pixel(buffer, x, y);
  for (const channel of [0, 1, 2] as const) {
    expect(Math.abs(actual[channel] - expected[channel]), `pixel (${x},${y}) channel ${channel}: ${actual.join(',')}`).toBeLessThanOrEqual(tolerance);
  }
}

async function solidPngBase64(color: string, width = 32, height = 32): Promise<{ data_base64: string; byte_length: number; mime: string }> {
  const data = await sharp({ create: { width, height, channels: 4, background: color } }).png().toBuffer();
  return { mime: 'image/png', data_base64: data.toString('base64'), byte_length: data.byteLength };
}

const BASIC_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
  html, body { margin: 0; padding: 0; background: #ffffff; }
  #swatch { position: absolute; left: 20px; top: 20px; width: 60px; height: 60px; background: #ff0055; }
</style></head><body><div id="swatch"></div></body></html>`;

const THEME_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
  html, body { margin: 0; padding: 0; background: #ffffff; }
  @media (prefers-color-scheme: dark) { html, body { background: #0b1120; } }
</style></head><body></body></html>`;

const OVERFLOW_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
  html, body { margin: 0; padding: 0; background: #ffffff; }
  #wide { width: 700px; height: 80px; background: #0044ff; }
</style></head><body><div id="wide"></div></body></html>`;

describe('inspection engine: capture, themes, overflow and slides', () => {
  it('renders a real HTML draft to a PNG with asserted pixel colors and bounded diagnostics', async () => {
    const result = assertOk(await executeInspection(jobFor(draftSnapshot(BASIC_HTML), { viewport: 'desktop' })));
    expect(result.visual_judgment).toBe('required');
    expect(result.captures).toHaveLength(1);
    const capture = result.captures[0]!;
    expect(capture.kind).toBe('initial');
    expect(capture.mime).toBe('image/png');
    expect(capture.width).toBe(1280);
    expect(capture.height).toBe(800);
    expect(capture.geometry.viewport_width).toBe(1280);
    expect(capture.geometry.viewport_height).toBe(800);
    const png = await captureBuffer(capture);
    await expectPixel(png, 40, 40, [255, 0, 85]);
    await expectPixel(png, 500, 400, [255, 255, 255]);
    expect(result.summary.capture_count).toBe(1);
    expect(result.summary.capture_bytes).toBe(capture.byte_length);
    expect(result.diagnostics.capability_limitations).toEqual(
      expect.arrayContaining(['storage_disabled', 'external_network_blocked', 'external_navigation_blocked', 'downloads_disabled']),
    );
  });

  it('emulates light and dark themes with distinct pixels and the same capture bounds', async () => {
    const light = assertOk(await executeInspection(jobFor(draftSnapshot(THEME_HTML), { theme: 'light' })));
    const dark = assertOk(await executeInspection(jobFor(draftSnapshot(THEME_HTML), { theme: 'dark' })));
    await expectPixel(await captureBuffer(light.captures[0]!), 400, 300, [255, 255, 255]);
    await expectPixel(await captureBuffer(dark.captures[0]!), 400, 300, [11, 17, 32]);
    expect(light.captures[0]!.theme).toBe('light');
    expect(dark.captures[0]!.theme).toBe('dark');
  });

  it('measures mobile horizontal overflow and reports it separately from startup errors', async () => {
    const result = assertOk(await executeInspection(jobFor(draftSnapshot(OVERFLOW_HTML), { viewport: 'mobile' })));
    const capture = result.captures[0]!;
    expect(capture.width).toBe(390);
    expect(capture.geometry.viewport_width).toBe(390);
    expect(capture.geometry.content_width).toBeGreaterThanOrEqual(700);
    await expectPixel(await captureBuffer(capture), 20, 20, [0, 68, 255]);
    const overflow = result.diagnostics.entries.find((entry) => entry.category === 'layout' && /overflow/i.test(entry.message));
    expect(overflow).toMatchObject({ category: 'layout', severity: 'warning' });
    expect(result.diagnostics.page_error_count).toBe(0);
    expect(result.diagnostics.console_error_count).toBe(0);
  });

  it('selects and captures individual slides and fails closed on a missing slide', async () => {
    const md =
      '<div style="position:fixed;left:0;top:0;width:120px;height:120px;background:#ff00aa"></div>\n\n# Slide One\n\n---\n\n' +
      '<div style="position:fixed;left:0;top:0;width:120px;height:120px;background:#0066ff"></div>\n\n# Slide Two';
    const second = assertOk(
      await executeInspection(jobFor(draftSnapshot(md, { type: MIME.SLIDES }), { viewport: 'desktop', slide: 2 })),
    );
    expect(second.captures[0]!.slide).toBe(2);
    await expectPixel(await captureBuffer(second.captures[0]!), 40, 40, [0, 102, 255]);

    const first = assertOk(
      await executeInspection(jobFor(draftSnapshot(md, { type: MIME.SLIDES }), { viewport: 'desktop', slide: 1 })),
    );
    await expectPixel(await captureBuffer(first.captures[0]!), 40, 40, [255, 0, 170]);

    const missing = await executeInspection(
      jobFor(draftSnapshot(md, { type: MIME.SLIDES }), { viewport: 'desktop', slide: 9 }),
    );
    expect(missing.status).toBe('render_failed');
    if (missing.status !== 'ok') {
      expect(missing.error.code).toBe('render_failed');
      expect(missing.visual_judgment).toBe('not_available');
      expect(missing.summary.capture_count).toBe(0);
    }
  });

  it('fits a tall slide including its final image on desktop and mobile, and preserves the cover', async () => {
    const marker = await solidPngBase64('#00ff00', 120, 40);
    const deck = `# Cover\n\n---\n\n${'Line\n\n'.repeat(11)}![last](data:image/png;base64,${marker.data_base64})`;
    const second = await preparedDraft(MIME.SLIDES, deck, { slide: 2 });
    for (const viewport of ['desktop', 'mobile'] as const) {
      const result = assertOk(await executeInspection(jobFor(second, { viewport, slide: 2 })));
      const capture = result.captures[0]!;
      const scale = capture.width / 960;
      await expectPixel(await captureBuffer(capture), Math.round(100 * scale), Math.round(455 * scale), [0, 255, 0]);
    }
    const cover = await preparedDraft(MIME.SLIDES, deck, { slide: 1 });
    const result = assertOk(await executeInspection(jobFor(cover, { viewport: 'desktop', slide: 1 })));
    await expectPixel(await captureBuffer(result.captures[0]!), 1100, 360, [237, 114, 82]);
  });

  it('serves root-relative assets from the exact bundle while suppressing missing uploads', async () => {
    const snapshot = await preparedDraft(MIME.HTML, {
      'index.html': '<link rel="stylesheet" href="/assets/css/site.css"><div></div><img><script src="/assets/js/app.js"></script>',
      'assets/css/site.css': 'body{margin:0}div{width:100px;height:100px;background:url(/assets/images/tile.svg)}',
      'assets/js/app.js': `document.querySelector('img').src='/assets/images/tile.svg';
        const missing='/assets/dirty-upload/1700000000000.deadbeef';`,
      'assets/images/tile.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="#15ab30"/></svg>',
    });
    expect(snapshot.files?.['assets/js/app.js']).toContain("missing='data:,'");
    // Even a clean upload named like a directory cannot shadow the manifest entry.
    const result = assertOk(await executeInspection(jobFor({ ...snapshot, assets: { js: await solidPngBase64('red') } })));
    const image = await captureBuffer(result.captures[0]!);
    await expectPixel(image, 30, 30, [21, 171, 48]);
    await expectPixel(image, 30, 130, [21, 171, 48]);
  });

  it('renders HTML bundle files, SVG diagrams and Excalidraw scenes offline', async () => {
    const bundle = draftSnapshot('', {
      files: {
        'index.html':
          '<!doctype html><html lang="en"><head><link rel="stylesheet" href="styles.css"></head><body><div id="box"></div><script src="app.js"></script></body></html>',
        'styles.css': 'html, body { margin: 0; background: #ffffff; } #box { width: 100px; height: 100px; background: #112233; }',
        'app.js': "document.getElementById('box').style.background = '#22c55e';",
      },
      content: undefined,
    });
    const bundleResult = assertOk(await executeInspection(jobFor(bundle, { viewport: 'desktop' })));
    await expectPixel(await captureBuffer(bundleResult.captures[0]!), 40, 40, [34, 197, 94]);

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><rect width="120" height="120" fill="#ff8800"/></svg>`;
    const svgResult = assertOk(
      await executeInspection(jobFor(draftSnapshot(svg, { type: MIME.SVG }), { viewport: 'desktop' })),
    );
    await expectPixel(await captureBuffer(svgResult.captures[0]!), 580, 80, [255, 136, 0], 4);

    const scene = JSON.stringify({
      type: 'excalidraw',
      elements: [
        { id: 'r1', type: 'rectangle', x: 0, y: 0, width: 120, height: 120, strokeColor: '#111111', backgroundColor: '#aa22cc' },
      ],
    });
    const diagram = assertOk(
      await executeInspection(jobFor(draftSnapshot(scene, { type: MIME.EXCALIDRAW }), { viewport: 'desktop' })),
    );
    await expectPixel(await captureBuffer(diagram.captures[0]!), 80, 80, [170, 34, 204], 4);
  });

  it('keeps both ends of a 12,000-unit Excalidraw span in the prepared viewport', async () => {
    const scene = JSON.stringify({ type: 'excalidraw', elements: [
      { id: 'left', type: 'rectangle', x: 0, y: 0, width: 1000, height: 1000, backgroundColor: '#ff0000' },
      { id: 'right', type: 'rectangle', x: 12000, y: 0, width: 1000, height: 1000, backgroundColor: '#0000ff' },
    ] });
    const result = assertOk(await executeInspection(jobFor(await preparedDraft(MIME.EXCALIDRAW, scene))));
    const image = await captureBuffer(result.captures[0]!);
    await expectPixel(image, 75, 400, [255, 0, 0]);
    await expectPixel(image, 1205, 400, [0, 0, 255]);
  });

  it('reflects Excalidraw opacity, stroke width and font size in both offline projections', async () => {
    const scene = (opacity = 100, strokeWidth = 2, fontSize = 16) => JSON.stringify({ elements: [
      { id: 'box', type: 'rectangle', x: 0, y: 0, width: 120, height: 120, backgroundColor: '#ff0000', opacity, strokeWidth },
      { id: 'label', type: 'text', x: 140, y: 0, width: 160, height: 100, text: 'Hi', fontSize },
    ] });
    for (const prepared of [false, true]) {
      const capture = async (content: string) => {
        const source = prepared ? await preparedDraft(MIME.EXCALIDRAW, content) : draftSnapshot(content, { type: MIME.EXCALIDRAW });
        const result = assertOk(await executeInspection(jobFor(source)));
        return captureBuffer(result.captures[0]!);
      };
      const base = await capture(scene());
      for (const variant of [scene(0), scene(100, 12), scene(100, 2, 80)]) {
        const diff = await compareScreenshots(base, await capture(variant), INSPECT_DEFAULT_COMPARISON_THRESHOLDS);
        expect(diff.pixel_diff_count).toBeGreaterThan(100);
      }
    }
  });

  it('fits negative, far-offset and spanning Excalidraw shapes into both offline projections', async () => {
    for (const [left, right] of [[-8000, -7600], [6000, 6400], [-6000, 6000]] as const) {
      const scene = JSON.stringify({ type: 'excalidraw', elements: [
        { id: 'box', type: 'rectangle', x: left, y: left, width: 300, height: 300, backgroundColor: '#ff0000' },
        { id: 'text', type: 'text', x: right, y: left, width: 300, height: 180, fontSize: 160, strokeColor: '#0000ff', text: 'Hi' },
      ] });
      for (const source of [draftSnapshot(scene, { type: MIME.EXCALIDRAW }), await preparedDraft(MIME.EXCALIDRAW, scene)]) {
        const result = assertOk(await executeInspection(jobFor(source)));
        const rgb = await sharp(await captureBuffer(result.captures[0]!)).removeAlpha().raw().toBuffer();
        let red = 0;
        let blue = 0;
        for (let i = 0; i < rgb.length; i += 3) {
          if (rgb[i]! > rgb[i + 2]! + 20) red++;
          if (rgb[i + 2]! > rgb[i]! + 20) blue++;
        }
        expect(red).toBeGreaterThan(100);
        expect(blue).toBeGreaterThan(0);
      }
    }
  });

  it('keeps deferred scripts, sibling module imports and nested stylesheet images at their bundle URLs', async () => {
    const files = {
      'index.html': `<!doctype html><html><head><link rel="stylesheet" href="styles/app.css">
        <script defer src="scripts/deferred.js"></script><script type="module" src="scripts/main.js"></script>
        </head><body><button>Paint</button></body></html>`,
      'styles/app.css': 'body{margin:0}button{width:120px;height:120px;border:0;background:url(./tile.svg)}',
      'styles/tile.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="#112233"/></svg>',
      'scripts/deferred.js': `document.querySelector('button').dataset.loaded = document.currentScript.src;`,
      'scripts/helper.js': `export const paint = '#22c55e';`,
      'scripts/main.js': `import {paint} from './helper.js'; const b = document.querySelector('button');
        if (b.dataset.loaded?.endsWith('/scripts/deferred.js')) b.onclick = () => b.style.background = paint;`,
    };
    const snapshot = await preparedDraft(MIME.HTML, files);
    const result = assertOk(await executeInspection(jobFor(snapshot, { steps: [
      { action: 'click', locator: { role: 'button', name: 'Paint' } }, { action: 'capture', id: 'painted' },
    ] })));
    await expectPixel(await captureBuffer(result.captures[0]!), 20, 20, [17, 34, 51]);
    await expectPixel(await captureBuffer(result.captures[1]!), 20, 20, [34, 197, 94]);
  });

  it('uses transformed SRI for authored vendor scripts and import maps without rewriting SVG namespaces', async () => {
    const vendorDir = await mkdtemp(path.join(tmpdir(), 'inspection-sri-'));
    const sri = (text: string) => `sha384-${createHash('sha384').update(text).digest('base64')}`;
    const raw = `globalThis.vendorReady = true; export const color = '#123456';\n//# sourceMappingURL=fixture.js.map`;
    try {
      await writeFile(path.join(vendorDir, 'fixture.js'), raw);
      await writeFile(path.join(vendorDir, 'manifest.json'), JSON.stringify({ files: { 'fixture.js': { sri: sri(raw) } } }));
      const build = () => preparedDraft(MIME.HTML,
        `<!doctype html><html><head><script type="importmap">{"imports":{"fixture":"/vendor/fixture.js"}}</script>
          <script type="module" src="/vendor/fixture.js"></script></head><body style="margin:0">
          <script type="module">import {color} from 'fixture';
          const ns = 'http://www.w3.org/2000/svg'; const svg = document.createElementNS(ns, 'svg');
          const r = document.createElementNS(ns, 'rect'); r.setAttribute('width', '100'); r.setAttribute('height', '100');
          r.setAttribute('fill', color); svg.append(r); document.body.append(svg);</script>
          <img src="https://example.invalid/blocked"></body></html>`,
        { vendorDir });
      const snapshot = await build();
      const packaged = snapshot.files!['vendor/fixture.js']!;
      expect(packaged).not.toContain('sourceMappingURL');
      expect(snapshot.files!['index.html']).toContain(`integrity="${sri(packaged)}"`);
      expect(snapshot.files!['index.html']).toContain(`"https://artifact.inspect.invalid/vendor/fixture.js":"${sri(packaged)}"`);
      const result = assertOk(await executeInspection(jobFor(snapshot)));
      await expectPixel(await captureBuffer(result.captures[0]!), 40, 40, [18, 52, 86]);
      expect(result.diagnostics.csp_violation_count + result.diagnostics.failed_request_count).toBeGreaterThan(0);
      await writeFile(path.join(vendorDir, 'fixture.js'), 'export const color = "red";');
      await expect(build()).rejects.toMatchObject({ code: 'vendor_unavailable' });
    } finally {
      await rm(vendorDir, { recursive: true, force: true });
    }
  });

  it('fits all four marked slide corners at narrow and wide viewport widths', async () => {
    const snapshot = await preparedDraft(MIME.SLIDES, '# Cover\n---\n# Markers', { slide: 2 });
    snapshot.rendered_html = snapshot.rendered_html!.replace('</head>', `<style>.curio-slide {
      background: linear-gradient(red,red) top left,linear-gradient(lime,lime) top right,
        linear-gradient(blue,blue) bottom left,linear-gradient(yellow,yellow) bottom right;
      background-size:32px 32px;background-repeat:no-repeat }</style></head>`);
    snapshot.provenance.rendered_sha256 = createHash('sha256').update(snapshot.rendered_html).digest('hex');
    for (const width of [375, 1440]) {
      const result = assertOk(await executeInspection(jobFor(snapshot, { viewport: { width, height: 900 }, slide: 2 })));
      const png = await captureBuffer(result.captures[0]!);
      const bottom = Math.floor(width * 540 / 960) - 5;
      await expectPixel(png, 5, 5, [255, 0, 0]);
      await expectPixel(png, width - 5, 5, [0, 255, 0]);
      await expectPixel(png, 5, bottom, [0, 0, 255]);
      await expectPixel(png, width - 5, bottom, [255, 255, 0]);
    }
  });

  it('refuses malformed Excalidraw and unsupported arrow/freehand geometry instead of returning rectangles', async () => {
    const extreme = JSON.stringify({ elements: [-1e308, 1e308].map((x, id) => ({
      id: String(id), type: 'rectangle', x, y: 0, width: 100, height: 100,
    })) });
    for (const content of ['{', extreme, JSON.stringify({ elements: ['arrow', 'freedraw'].map((type) => ({
      id: type, type, x: 0, y: 0, width: 100, height: 100, points: [[0, 0], [40, 30], [100, 100]],
    })) })]) {
      await expect(preparedDraft(MIME.EXCALIDRAW, content)).rejects.toMatchObject({ code: 'unsupported' });
      const result = await executeInspection(jobFor(draftSnapshot(content, { type: MIME.EXCALIDRAW })));
      expect(result).toMatchObject({ error: { code: 'unsupported' }, visual_judgment: 'not_available' });
    }
  });

  it('refuses a source-only Mermaid snapshot without the offline renderer', async () => {
    const result = await executeInspection(jobFor(draftSnapshot('flowchart TD\nA --> B', { type: MIME.MERMAID })));
    expect(result).toMatchObject({ status: 'unavailable', error: { code: 'unsupported' }, summary: { capture_count: 0 } });
  });

  it('serves only exact in-memory assets and blocks external or missing resources', async () => {
    const asset = await solidPngBase64('#22c55e');
    const html = `<!doctype html><html lang="en"><head><style>
      html, body { margin: 0; background: #ffffff; }
      #asset { position: absolute; left: 0; top: 0; width: 40px; height: 40px; }
    </style></head><body>
      <img id="asset" src="/assets/logo-1" alt="logo">
      <img src="https://evil.invalid/tracker.png" alt="tracker">
      <img src="/missing.png" alt="missing">
    </body></html>`;
    const snapshot = draftSnapshot(html, {
      rendered_html: html,
      content: undefined,
      assets: { 'logo-1': asset },
    });
    const result = assertOk(await executeInspection(jobFor(snapshot, { viewport: 'desktop' })));
    await expectPixel(await captureBuffer(result.captures[0]!), 20, 20, [34, 197, 94]);
    expect(result.diagnostics.failed_request_count).toBeGreaterThanOrEqual(2);
    expect(result.diagnostics.entries.some((entry) => entry.category === 'resource')).toBe(true);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('evil.invalid');
    expect(serialized).not.toContain('tracker.png');
  });
});

describe('inspection engine: interactions, scrolling and comparisons', () => {
  it('routes the first key to the artifact and preserves focus on a filled control', async () => {
    const html = `<body style="background:red"><input aria-label="Name"><script>
      document.addEventListener('keydown', e => {
        if (e.key === 'ArrowRight') document.body.style.background = 'lime';
        if (e.key === 'Enter' && e.target.value === 'Ada') document.body.style.background = 'blue';
      });</script>`;
    const result = assertOk(await executeInspection(jobFor(draftSnapshot(html), {
      viewport: { width: 321, height: 241, device_scale_factor: 1.5 },
      steps: [
        { action: 'press', key: 'ArrowRight' }, { action: 'capture' },
        { action: 'fill', locator: { label: 'Name' }, value: 'Ada' },
        { action: 'press', key: 'Enter' }, { action: 'capture' },
      ],
    })));
    expect(result.captures[0]).toMatchObject({ width: 482, height: 362 });
    await expectPixel(await captureBuffer(result.captures[0]!), 100, 100, [255, 0, 0]);
    await expectPixel(await captureBuffer(result.captures[1]!), 100, 100, [0, 255, 0]);
    await expectPixel(await captureBuffer(result.captures[2]!), 100, 100, [0, 0, 255]);
  });

  it('rejects impossible viewports before launch and reserves measured full pages before stitching', async () => {
    const job = jobFor(draftSnapshot('<!doctype html><body style="margin:0;height:10000px;background:red">'), {
      viewport: { width: 3840, height: 2000 }, capture: { mode: 'full_page', format: 'png' },
      steps: [{ action: 'capture', full_page: true }],
    });
    await expect(executeInspection({ ...job, options: {
      ...job.options, viewport: { width: 3840, height: 12000, device_scale_factor: 3 },
    } })).rejects.toMatchObject({ code: 'payload_too_large', category: 'budget' });
    const result = await executeInspection(job);
    expect(result).toMatchObject({
      status: 'unavailable', error: { code: 'budget_exceeded', category: 'budget', message: expect.stringContaining('25600000 remain') },
      summary: { capture_count: 0 },
    });
    expect(result).not.toHaveProperty('captures');
    assertOk(await executeInspection(jobFor(draftSnapshot(BASIC_HTML))));
  });

  it('reports blank startup exceptions on either side even without optional diagnostics', async () => {
    const healthy = artifactSnapshot('<main>Ready</main>', 1, SHA_BASE);
    const broken = artifactSnapshot('<div id="root"></div><script>throw Error("secret")</script>', 2, SHA_COMPARE);
    for (const diagnostics of [true, false]) {
      const result = await executeInspection(jobFor(healthy, { diagnostics }, broken));
      expect(result).toMatchObject({
        status: 'render_failed', visual_judgment: 'not_available', error: { code: 'render_failed', message: expect.stringContaining('comparison') },
        summary: { capture_count: 0 },
      });
      expect(result).not.toHaveProperty('comparison');
      expect(JSON.stringify(result)).not.toContain('secret');
      if (diagnostics) expect(result.summary.diagnostics.page_error_count).toBeGreaterThan(0);
    }
    expect(await executeInspection(jobFor(broken, { diagnostics: false }, healthy))).toMatchObject({
      status: 'render_failed', error: { message: expect.stringContaining('primary') },
    });
    const nonfatal = artifactSnapshot(`${BASIC_HTML}<script>throw Error("secret")</script>`, 2, SHA_COMPARE);
    const result = assertOk(await executeInspection(jobFor(healthy, {}, nonfatal)));
    expect(result.diagnostics.entries).toContainEqual(expect.objectContaining({ source: 'comparison', category: 'page_error' }));
    expect(result.summary.diagnostics.page_error_count).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('replays an accessible click and fill scenario and captures the changed state', async () => {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
      html, body { margin: 0; background: #1d4ed8; }
      #result { position: absolute; left: 20px; top: 100px; width: 80px; height: 80px; background: #1d4ed8; }
    </style></head><body>
      <label for="name">Name</label><input id="name" type="text">
      <button id="go" type="button">Apply</button>
      <div id="result"></div>
      <script>
        document.getElementById('go').addEventListener('click', () => {
          const value = document.getElementById('name').value;
          document.body.style.background = value === 'ada' ? '#16a34a' : '#dc2626';
          document.getElementById('result').style.background = value === 'ada' ? '#16a34a' : '#dc2626';
        });
      </script>
    </body></html>`;
    const result = assertOk(
      await executeInspection(
        jobFor(draftSnapshot(html), {
          viewport: 'desktop',
          steps: [
            { action: 'fill', locator: { label: 'Name' }, value: 'ada' },
            { action: 'click', locator: { role: 'button', name: 'Apply' } },
            { action: 'capture', id: 'after-apply' },
          ],
        }),
      ),
    );
    expect(result.captures).toHaveLength(2);
    const initial = result.captures[0]!;
    const after = result.captures[1]!;
    expect(initial.kind).toBe('initial');
    expect(after.kind).toBe('step');
    expect(after.id).toBe('after-apply');
    expect(after.step_index).toBe(2);
    await expectPixel(await captureBuffer(initial), 40, 120, [29, 78, 216]);
    await expectPixel(await captureBuffer(after), 40, 120, [22, 163, 74]);
    // Interaction input never appears in diagnostics or summaries.
    expect(JSON.stringify(result)).not.toContain('"ada"');
    expect(result.diagnostics.page_error_count).toBe(0);
  });

  it('replays select, press, wait_for and captured interaction states deterministically', async () => {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
      html, body { margin: 0; min-height: 100vh; background: #dc2626; }
      #flag { position: absolute; left: 20px; top: 120px; width: 60px; height: 60px; background: #94a3b8; }
      h1 { margin: 8px; font-size: 16px; }
    </style></head><body>
      <label for="region">Region</label><select id="region"><option>EU</option><option>US</option></select>
      <input id="q" type="text" aria-label="Search">
      <h1 id="results" hidden>Results</h1>
      <div id="flag"></div>
      <script>
        const region = document.getElementById('region');
        const flag = document.getElementById('flag');
        const results = document.getElementById('results');
        region.addEventListener('change', () => {
          document.body.style.background = region.value === 'US' ? '#16a34a' : '#dc2626';
        });
        document.getElementById('q').addEventListener('keydown', (event) => {
          if (event.key === 'Enter') { flag.style.background = '#2563eb'; results.hidden = false; }
        });
      </script>
    </body></html>`;
    const result = assertOk(
      await executeInspection(
        jobFor(draftSnapshot(html), {
          viewport: 'desktop',
          steps: [
            { action: 'select', locator: { label: 'Region' }, value: 'US' },
            { action: 'fill', locator: { role: 'textbox', name: 'Search' }, value: 'query' },
            { action: 'press', key: 'Enter', locator: { role: 'textbox', name: 'Search' } },
            { action: 'wait_for', locator: { role: 'heading', name: 'Results' }, state: 'visible', timeout_ms: 1000 },
            { action: 'capture' },
          ],
        }),
      ),
    );
    const initial = result.captures[0]!;
    const after = result.captures.find((capture) => capture.kind === 'step')!;
    expect(after.step_index).toBe(4);
    await expectPixel(await captureBuffer(initial), 500, 400, [220, 38, 38]);
    await expectPixel(await captureBuffer(after), 500, 400, [22, 163, 74]);
    await expectPixel(await captureBuffer(after), 40, 150, [37, 99, 235]);
  });

  it('rejects ambiguous and missing accessible locators with typed interaction failures', async () => {
    const html = `<!doctype html><html lang="en"><body>
      <button type="button">Same</button><button type="button">Same</button>
    </body></html>`;
    const ambiguous = await executeInspection(
      jobFor(draftSnapshot(html), { steps: [{ action: 'click', locator: { role: 'button', name: 'Same' } }] }),
    );
    expect(ambiguous.status).toBe('render_failed');
    if (ambiguous.status !== 'ok') {
      expect(ambiguous.error.code).toBe('locator_ambiguous');
      expect(ambiguous.error.details?.step_index).toBe(0);
    }
    const missing = await executeInspection(
      jobFor(draftSnapshot(html), { steps: [{ action: 'click', locator: { role: 'button', name: 'Nope' } }] }),
    );
    expect(missing.status).toBe('render_failed');
    if (missing.status !== 'ok') {
      expect(missing.error.code).toBe('locator_not_found');
    }
  });

  it('distinguishes absent and ambiguous controls when waiting for hidden', async () => {
    const result = await executeInspection(jobFor(draftSnapshot('<button>Same</button><button>Same</button>'), {
      steps: [
        { action: 'wait_for', state: 'hidden', locator: { role: 'button', name: 'Missing' } },
        { action: 'wait_for', state: 'hidden', locator: { role: 'button', name: 'Same' } },
      ],
    }));
    expect(result).toMatchObject({
      status: 'render_failed', error: { code: 'locator_ambiguous', details: { step_index: 1 } }, summary: { capture_count: 0 },
    });
  });

  it('paints fixed and sticky headers once, then restores the live viewport', async () => {
    const html = '<style>body{margin:0;height:1600px;background:blue}header,nav{height:64px;top:0;background:red}header{position:fixed;width:50%}nav{position:sticky;margin-left:50%}</style><header></header><nav></nav>';
    const result = assertOk(await executeInspection(jobFor(draftSnapshot(html), {
      viewport: 'desktop', capture: { mode: 'full_page', format: 'png' }, steps: [
        { action:'scroll', direction:'down', amount:500 }, { action:'capture' },
      ],
    })));
    for (const x of [50, 800]) {
      const full = await captureBuffer(result.captures[0]!);
      await expectPixel(full, x, 20, [255,0,0]);
      await expectPixel(full, x, 820, [0,0,255]);
      await expectPixel(await captureBuffer(result.captures[1]!), x, 20, [255,0,0]);
    }
  });

  it('fails when a startup error outlives its placeholder even with diagnostics off', async () => {
    const html = '<main>Loading</main><script>setTimeout(()=>document.body.replaceChildren(),400);throw Error()</script>';
    const result = await executeInspection(jobFor(draftSnapshot(html), {
      diagnostics: false, steps: [{action:'wait_for',timeout_ms:650},{action:'capture'}],
    }));
    expect(result.status).toBe('render_failed');
  });

  it('stitches full-page slices without changing vh, height queries or scenario scroll position', async () => {
    const html = `<style>body{margin:0}section{height:100vh;background:red}section+section{background:blue}
      @media(min-height:801px){section{background:black}}footer{height:57px;background:lime}</style>
      <section></section><section></section><footer></footer>`;
    const result = assertOk(await executeInspection(jobFor(draftSnapshot(html), {
      viewport: 'desktop', steps: [
        { action: 'scroll', direction: 'down', amount: 300 },
        { action: 'capture', full_page: true },
        { action: 'capture' },
      ],
    })));
    const full = result.captures[1]!;
    expect(full.height).toBe(1657);
    const png = await captureBuffer(full);
    await expectPixel(png, 50, 799, [255, 0, 0]);
    await expectPixel(png, 50, 800, [0, 0, 255]);
    await expectPixel(png, 50, 1599, [0, 0, 255]);
    await expectPixel(png, 50, 1600, [0, 255, 0]);
    const after = result.captures[2]!;
    expect(after.geometry).toMatchObject({ viewport_height: 800, scroll_y: 300 });
    await expectPixel(await captureBuffer(after), 50, 500, [0, 0, 255]);

    const scaled = assertOk(await executeInspection(jobFor(draftSnapshot(html), {
      viewport: { width: 320, height: 400, device_scale_factor: 2 }, capture: { mode: 'full_page', format: 'jpeg' },
    })));
    expect(scaled.captures[0]).toMatchObject({ width: 640, height: 1714, mime: 'image/jpeg' });
    await expectPixel(await captureBuffer(scaled.captures[0]!), 100, 1680, [0, 255, 0], 8);
  });

  it('captures segmented scrolls and full-page tall documents with pixel assertions', async () => {
    const tall = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
      html, body { margin: 0; padding: 0; }
      .band { height: 800px; }
      #top { background: #ef4444; } #mid { background: #22c55e; } #bottom { background: #3b82f6; }
    </style></head><body><div id="top" class="band"></div><div id="mid" class="band"></div><div id="bottom" class="band"></div></body></html>`;
    const segmented = assertOk(
      await executeInspection(
        jobFor(draftSnapshot(tall), {
          viewport: 'desktop',
          capture: { mode: 'segmented', segments: 3, format: 'png' },
        }),
      ),
    );
    expect(segmented.captures).toHaveLength(3);
    expect(segmented.captures.every((capture) => capture.kind === 'segment')).toBe(true);
    expect(segmented.captures.map((capture) => capture.geometry.segment)).toEqual([
      { index: 1, count: 3 },
      { index: 2, count: 3 },
      { index: 3, count: 3 },
    ]);
    expect(segmented.captures[0]!.geometry.scroll_y).toBe(0);
    expect(segmented.captures[2]!.geometry.scroll_y).toBeGreaterThan(0);
    await expectPixel(await captureBuffer(segmented.captures[0]!), 100, 100, [239, 68, 68]);
    await expectPixel(await captureBuffer(segmented.captures[2]!), 100, 700, [59, 130, 246]);

    const full = assertOk(
      await executeInspection(
        jobFor(draftSnapshot(tall), {
          viewport: 'desktop',
          capture: { mode: 'full_page', format: 'png' },
        }),
      ),
    );
    expect(full.captures).toHaveLength(1);
    expect(full.captures[0]!.height).toBe(2400);
    expect(full.captures[0]!.geometry.content_height).toBeGreaterThanOrEqual(2400);
    await expectPixel(await captureBuffer(full.captures[0]!), 100, 100, [239, 68, 68]);
    await expectPixel(await captureBuffer(full.captures[0]!), 100, 2300, [59, 130, 246]);
  });

  it('counts blue and alpha changes and suppresses only intermediate edge noise', async () => {
    const thresholds = { pixel_threshold: 0.01, max_diff_ratio: 0.01, ignore_antialiasing: true };
    const solid = async (color: string) => Buffer.from((await solidPngBase64(color, 5, 5)).data_base64, 'base64');
    const black = await solid('#000000');
    for (const color of ['#0000ff', '#00000080']) {
      const compared = await compareScreenshots(black, await solid(color), thresholds);
      expect(compared).toMatchObject({ changed: true, pixel_diff_count: 25, diff_ratio: 1 });
    }
    const edge = (middle: number) => sharp(Buffer.from([0, middle, 255]), {
      raw: { width: 3, height: 1, channels: 1 },
    }).png().toBuffer();
    expect((await compareScreenshots(await edge(121), await edge(132), thresholds)).pixel_diff_count).toBe(0);
    expect((await compareScreenshots(await edge(0), await edge(255), thresholds)).pixel_diff_count).toBe(1);
  });

  it('compares identical segmented scroll effects and delayed click updates at equivalent replay points', async () => {
    const scroll = `<div style="height:200vh"></div>
      <script>window.addEventListener('scroll', () => { if (scrollY) document.body.style.background = 'blue'; });</script>`;
    const delayed = `<button onclick="requestAnimationFrame(() => requestAnimationFrame(() =>
      requestAnimationFrame(() => document.body.style.background='blue')))">Open</button>`;
    const scenarios: [string, Partial<InspectOptions>][] = [
      [scroll, { capture: { mode: 'segmented', segments: 2, format: 'png' } }],
      [delayed, { steps: [{ action: 'click', locator: { role: 'button', name: 'Open' } }, { action: 'capture' }] }],
    ];
    for (const [html, options] of scenarios) {
      const result = assertOk(await executeInspection(jobFor(
        artifactSnapshot(html, 2, SHA_BASE), options, artifactSnapshot(html, 1, SHA_COMPARE),
      )));
      expect(result.comparison).toMatchObject({ changed: false, pixel_diff_count: 0 });
      await expectPixel(await captureBuffer(result.captures[2]!), 100, 150, [0, 0, 255]);
    }
  });

  it('compares identical and changed versions with labels, overlay and changed pixel fraction', async () => {
    const same = assertOk(
      await executeInspection(
        jobFor(artifactSnapshot(BASIC_HTML, 2, SHA_BASE), { viewport: 'desktop' }, artifactSnapshot(BASIC_HTML, 1, SHA_COMPARE)),
      ),
    );
    expect(same.comparison).toBeDefined();
    expect(same.comparison!.changed).toBe(false);
    expect(same.comparison!.pixel_diff_count).toBe(0);
    expect(same.comparison!.diff_ratio).toBe(0);
    expect(same.captures.map((capture) => capture.kind)).toEqual(['initial', 'comparison']);
    const comparisonCapture = same.captures[1]!;
    expect(comparisonCapture.kind).toBe('comparison');
    // Composite: 3 * 1280px panels + two 6px gaps, 800px + 26px header.
    expect(comparisonCapture.width).toBe(1280 * 3 + 12);
    expect(comparisonCapture.height).toBe(826);
    const samePng = await captureBuffer(comparisonCapture);
    await expectPixel(samePng, 40, 26 + 40, [255, 0, 85]);
    await expectPixel(samePng, 1280 + 6 + 40, 26 + 40, [255, 0, 85]);
    // Diff panel unchanged pixel is dim grey, not red.
    const diffPixel = await pixel(samePng, (1280 + 6) * 2 + 40, 26 + 40);
    expect(diffPixel[0]).toBeLessThan(200);

    const changedHtml = BASIC_HTML.replace('background: #ffffff;', 'background: #00aa55;');
    const changed = assertOk(
      await executeInspection(
        jobFor(artifactSnapshot(changedHtml, 2, SHA_BASE), { viewport: 'desktop' }, artifactSnapshot(BASIC_HTML, 1, SHA_COMPARE)),
      ),
    );
    expect(changed.comparison).toBeDefined();
    expect(changed.comparison!.changed).toBe(true);
    expect(changed.comparison!.pixel_diff_count).toBeGreaterThan(0);
    expect(changed.comparison!.diff_ratio).toBeGreaterThan(0);
    expect(changed.comparison!.thresholds).toEqual(INSPECT_DEFAULT_COMPARISON_THRESHOLDS);
    const changedPng = await captureBuffer(changed.captures[1]!);
    // Source (version 2) is the green base panel; compare (version 1) is white; diff overlay red.
    await expectPixel(changedPng, 400, 26 + 400, [0, 170, 85]);
    await expectPixel(changedPng, 1280 + 6 + 400, 26 + 400, [255, 255, 255]);
    await expectPixel(changedPng, (1280 + 6) * 2 + 400, 26 + 400, [239, 68, 68], 5);
    // Unchanged swatch is identical in both panels.
    await expectPixel(changedPng, 40, 26 + 40, [255, 0, 85]);
    await expectPixel(changedPng, 1280 + 6 + 40, 26 + 40, [255, 0, 85]);
    expect(changed.summary.comparison?.changed).toBe(true);
    expect(changed.summary.compare_version).toBe(1);
  });

  it('re-runs the identical interaction scenario on both compared versions', async () => {
    const make = (color: string) => `<!doctype html><html lang="en"><head><style>
      html, body { margin: 0; background: #ffffff; }
      #panel { position: absolute; left: 20px; top: 20px; width: 80px; height: 80px; background: #94a3b8; }
    </style></head><body><button type="button" id="open">Open</button><div id="panel"></div>
    <script>document.getElementById('open').addEventListener('click', () => { document.getElementById('panel').style.background = '${color}'; });</script></body></html>`;
    const result = assertOk(
      await executeInspection(
        jobFor(
          artifactSnapshot(make('#2563eb'), 2, SHA_BASE),
          { viewport: 'desktop', steps: [{ action: 'click', locator: { role: 'button', name: 'Open' } }] },
          artifactSnapshot(make('#2563eb'), 1, SHA_COMPARE),
        ),
      ),
    );
    // Base and compare both clicked to the same blue state.
    expect(result.comparison!.changed).toBe(false);
    await expectPixel(await captureBuffer(result.captures[1]!), 40, 46, [37, 99, 235]);
  });
});

describe('inspection engine: diagnostics, isolation and fail-closed behavior', () => {
  it('rejects changed content or asset bytes before launching Chromium', async () => {
    const job = jobFor(draftSnapshot('first', {assets: {icon: await solidPngBase64('blue')}}));
    job.source.content = 'other';
    await expect(executeInspection(job)).rejects.toThrow(/digest mismatch/);
    job.source.content = 'first';
    job.source.assets!.icon!.sha256 = SHA_BASE;
    await expect(executeInspection(job)).rejects.toThrow(/digest mismatch/);
  });
  it('enforces CSP before the first script regardless of missing or misleading head markup', async () => {
    const first = `<script>let blocked = false;
      try { new Function('return 1')(); } catch (e) { blocked = e.name === 'EvalError'; }
      document.documentElement.style.background = blocked ? 'lime' : 'red';</script>`;
    for (const markup of [first, `<header>${first}</header>`, `<!-- <head> -->${first}`, `${first}<head></head>`]) {
      const result = assertOk(await executeInspection(jobFor(draftSnapshot(`<!doctype html><html>${markup}</html>`))));
      await expectPixel(await captureBuffer(result.captures[0]!), 100, 100, [0, 255, 0]);
    }
  });

  it('rejects startup and click navigations away from the pinned entry, but allows fragments', async () => {
    const click: InspectOptions['steps'] = [
      { action: 'click', locator: { role: 'button', name: 'Next' } }, { action: 'capture' },
    ];
    for (const target of ['about:blank', 'other.html', 'data:text/html,replacement']) {
      for (const startup of [true, false]) {
        const action = `location.href='${target}'`;
        const entry = startup ? `<script>${action}</script>` : `<button onclick="${action}">Next</button>`;
        const result = await executeInspection(jobFor(draftSnapshot('', {
          content: undefined, files: { 'index.html': entry, 'other.html': '<p>Replacement</p>' },
        }), { steps: startup ? [] : click }));
        expect(result, `${target} startup=${startup}`).toMatchObject({
          status: 'render_failed', visual_judgment: 'not_available', summary: { capture_count: 0 },
        });
      }
    }
    const hash = `<button onclick="location.hash='next';document.body.style.background='blue'">Next</button>`;
    const allowed = assertOk(await executeInspection(jobFor(draftSnapshot(hash), { steps: click })));
    await expectPixel(await captureBuffer(allowed.captures[1]!), 100, 100, [0, 0, 255]);
  });

  it('reports runtime errors, accessibility hints and untrusted text without echoing raw messages', async () => {
    const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>
      <button type="button" id="unnamed" style="width:12px;height:12px"></button>
      <img src="/missing-alt.png">
      <script>
        console.error('SECRET_CONSOLE_VALUE');
        throw new Error('SECRET_RUNTIME_VALUE');
      </script>
    </body></html>`;
    const result = assertOk(await executeInspection(jobFor(draftSnapshot(html), { viewport: 'desktop' })));
    expect(result.diagnostics.console_error_count).toBeGreaterThanOrEqual(1);
    expect(result.diagnostics.page_error_count).toBeGreaterThanOrEqual(1);
    expect(result.diagnostics.entries.map((entry) => entry.category)).toEqual(
      expect.arrayContaining(['console', 'page_error', 'resource']),
    );
    const kinds = result.diagnostics.accessibility_hints.map((hint) => hint.kind);
    expect(kinds).toEqual(expect.arrayContaining(['unnamed_control', 'missing_alt', 'lang_missing']));
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('SECRET_CONSOLE_VALUE');
    expect(serialized).not.toContain('SECRET_RUNTIME_VALUE');
    expect(serialized).not.toContain('missing-alt.png');
  });

  it('keeps external requests, session state, popups and parent access blocked inside the opaque frame', async () => {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
      html, body { margin: 0; min-height: 100vh; background: #ff0000; }
    </style></head><body>
      <img src="https://evil.invalid/pixel.png" alt="external">
      <script>
        let ok = true;
        try { localStorage.setItem('leak', '1'); ok = false; } catch (e) {}
        try { if (document.cookie) ok = false; document.cookie = 'leak=1'; if (document.cookie) ok = false; } catch (e) {}
        try { if (window.parent.document) ok = false; } catch (e) {}
        try { if (window.top !== window && window.top.document) ok = false; } catch (e) {}
        try { const popup = window.open('https://evil.invalid'); if (popup) ok = false; } catch (e) {}
        document.body.style.background = ok ? '#00ff00' : '#ff00ff';
        fetch('https://evil.invalid/data').then(() => { document.body.style.background = '#ff0000'; }).catch(() => {});
      </script>
    </body></html>`;
    const result = assertOk(
      await executeInspection(
        jobFor(draftSnapshot(html), {
          viewport: 'desktop',
          steps: [
            { action: 'wait_for', timeout_ms: 150 },
            { action: 'capture', id: 'after-network' },
          ],
        }),
      ),
    );
    await expectPixel(await captureBuffer(result.captures[0]!), 300, 300, [0, 255, 0], 5);
    await expectPixel(await captureBuffer(result.captures[1]!), 300, 300, [0, 255, 0], 5);
    expect(result.diagnostics.failed_request_count).toBeGreaterThanOrEqual(1);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('evil.invalid');
    expect(serialized).not.toContain('leak');
  });

  it('fails closed on malformed jobs and unavailable Chromium launches without sandbox fallback', async () => {
    await expect(
      executeInspection({ job_id: 'not-a-uuid', source: {}, options: {} } as any),
    ).rejects.toBeInstanceOf(InspectionError);

    const previousInspect = process.env.INSPECT_CHROMIUM_PATH;
    const previousChromium = process.env.CHROMIUM_PATH;
    process.env.INSPECT_CHROMIUM_PATH = '/definitely/not/a/chromium-binary';
    delete process.env.CHROMIUM_PATH;
    try {
      const result = await executeInspection(jobFor(draftSnapshot(BASIC_HTML)));
      expect(result.status).toBe('unavailable');
      if (result.status !== 'ok') {
        expect(['inspector_unavailable', 'isolation_unavailable']).toContain(result.error.code);
        expect(result.error.category).toBe('unavailable');
        expect(result.visual_judgment).toBe('not_available');
        expect(result.summary.capture_count).toBe(0);
      }
    } finally {
      if (previousInspect === undefined) delete process.env.INSPECT_CHROMIUM_PATH;
      else process.env.INSPECT_CHROMIUM_PATH = previousInspect;
      if (previousChromium === undefined) delete process.env.CHROMIUM_PATH;
      else process.env.CHROMIUM_PATH = previousChromium;
    }
  });

  it('honors the job deadline and bounds reported elapsed time', async () => {
    const start = Date.now();
    const result = await executeInspection(jobFor(draftSnapshot(BASIC_HTML), { deadline_ms: 50 }));
    expect(Date.now() - start).toBeLessThan(5_000);
    expect(result.status).not.toBe('ok');
    if (result.status !== 'ok') {
      expect(result.error.code).toBe('render_timeout');
      expect(result.error.category).toBe('budget');
      expect(result.elapsed_ms).toBeLessThanOrEqual(50);
    }
  });
});

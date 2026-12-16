/**
 * Export worker conversions (EX-2): document correctness, formula neutralization, fixed
 * archive paths, PNG rendering, and the Section 8.1 latency targets.
 */

import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import { chromium, type Browser, type Page } from 'playwright-core';
import {
  neutralizeSpreadsheetValue,
  parseCsvRows,
  safeExportPath,
  type ExportArtifactPayload,
} from '@curio/shared';
import {
  ExportTimeoutError,
  RendererCrashedError,
  RendererFailedError,
  UnsupportedExportError,
  classifyRenderError,
  convert,
  convertDocx,
  convertPdf,
  convertPng,
  convertPptx,
  convertXlsx,
  convertZip,
  describeError,
  excalidrawToSvg,
  exportHtml,
  inlineExportAssets,
  isRendererCrash,
  isRendererFailure,
  launchExportChromium,
  pdfFidelityCss,
  resolvePdfLayout,
  sanitizeSvgForExport,
  setTestChromiumBrowser,
  stripExecutableMarkup,
  toExportFailure,
} from '../src/converters.js';

let workDir = '';
let sharedBrowser: Browser | null = null;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), 'curio-export-'));
  process.env.TMPDIR = workDir;
  sharedBrowser = await launchExportChromium();
  setTestChromiumBrowser(sharedBrowser);
});

afterAll(async () => {
  setTestChromiumBrowser(null);
  if (sharedBrowser) await sharedBrowser.close().catch(() => undefined);
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function artifact(overrides: Partial<ExportArtifactPayload> = {}): ExportArtifactPayload {
  return {
    slug: 'quiet-harbor-4f2a',
    title: 'Rollout plan',
    type: 'text/markdown',
    version: 2,
    language: null,
    content: '# Rollout plan\n\nIntro paragraph.\n\n- one\n- two\n\n```ts\nconst x = 1;\n```\n',
    files: null,
    ...overrides,
  };
}

async function zipEntries(data: Buffer): Promise<Record<string, Buffer>> {
  const zip = await JSZip.loadAsync(data);
  const entries: Record<string, Buffer> = {};
  for (const [name, file] of Object.entries(zip.files)) {
    if (file.dir) continue;
    entries[name] = Buffer.from(await file.async('nodebuffer'));
  }
  return entries;
}

function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? 0;
}

describe('shared export helpers', () => {
  it('neutralizes every spreadsheet formula prefix', () => {
    expect(neutralizeSpreadsheetValue('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeSpreadsheetValue('+1')).toBe("'+1");
    expect(neutralizeSpreadsheetValue('-2')).toBe("'-2");
    expect(neutralizeSpreadsheetValue('@cmd')).toBe("'@cmd");
    expect(neutralizeSpreadsheetValue('\tx')).toBe("'\tx");
    expect(neutralizeSpreadsheetValue('\rx')).toBe("'\rx");
    expect(neutralizeSpreadsheetValue('\n=1+1')).toBe("'\n=1+1");
    expect(neutralizeSpreadsheetValue('plain')).toBe('plain');
  });

  it('parses RFC 4180 CSV with quotes and newlines', () => {
    const rows = parseCsvRows('a,b\n"one, two","line\nbreak"\n"quote ""inside"""\n');
    expect(rows).toEqual([
      ['a', 'b'],
      ['one, two', 'line\nbreak'],
      ['quote "inside"'],
    ]);
  });

  it('builds fixed safe archive paths', () => {
    expect(safeExportPath(['../evil', '/abs', 'file.txt'])).toBe('evil/abs/file.txt');
    expect(safeExportPath(['slug', 'v1', 'files', 'nested/app.js'])).toBe('slug/v1/files/nested/app.js');
    expect(safeExportPath([''])).toBe('artifact');
  });
});

describe('DOCX / PPTX / XLSX / ZIP', () => {
  it('writes a DOCX with the document body and headings', async () => {
    const output = await convertDocx(artifact());
    expect(output.filename).toBe('quiet-harbor-4f2a-v2.docx');
    const entries = await zipEntries(output.data);
    expect(Object.keys(entries)).toContain('word/document.xml');
    const document = entries['word/document.xml']?.toString('utf8') ?? '';
    expect(document).toContain('Rollout plan');
    expect(document).toContain('Intro paragraph.');
    expect(document).toContain('const x = 1;');
  });

  it('splits slides and preserves speaker notes in PPTX', async () => {
    const output = await convertPptx(
      artifact({
        type: 'application/vnd.curio.slides',
        content: '# One\n\nFirst body.\n\n<!-- notes: say hello -->\n\n---\n\n# Two\n\nSecond body.\n',
      }),
    );
    const entries = await zipEntries(output.data);
    const slides = Object.keys(entries).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    expect(slides).toHaveLength(2);
    const notes = Object.keys(entries).filter((name) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name));
    expect(notes.length).toBeGreaterThanOrEqual(1);
    const notesXml = entries[notes[0] as string]?.toString('utf8') ?? '';
    expect(notesXml).toContain('say hello');
  });

  it('neutralizes formula cells in XLSX output', async () => {
    const csv =
      'name,value\nsum,=SUM(A1:A2)\nplus,+1\nminus,-2\nat,@cmd\ntab,\tx\nsafe,text\n';
    const output = await convertXlsx(artifact({ type: 'text/csv', content: csv }));
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(output.data as unknown as never);
    const sheet = workbook.worksheets[0];
    expect(sheet).toBeDefined();
    const values = (sheet as ExcelJS.Worksheet).getColumn(2).values.slice(1);
    expect(values).toEqual(['value', "'=SUM(A1:A2)", "'+1", "'-2", "'@cmd", "'\tx", 'text']);
  });

  it('zips single artifacts and bulk exports with safe relative paths', async () => {
    const single = await convertZip({
      job_id: 'j1',
      format: 'zip',
      artifacts: [artifact({ files: { 'app.js': 'x', '../escape.txt': 'nope' } })],
    });
    const singleEntries = await zipEntries(single.data);
    expect(Object.keys(singleEntries)).toEqual([
      'quiet-harbor-4f2a/v2/content.md',
      'quiet-harbor-4f2a/v2/files/app.js',
      'quiet-harbor-4f2a/v2/files/escape.txt',
    ]);

    const bulk = await convertZip({
      job_id: 'j2',
      format: 'zip',
      artifacts: [artifact(), artifact({ slug: 'other-artifact', version: 1 })],
      options: { bulk: true },
    });
    const bulkEntries = await zipEntries(bulk.data);
    expect(Object.keys(bulkEntries)).toContain('curio-export/quiet-harbor-4f2a/v2/content.md');
    expect(Object.keys(bulkEntries)).toContain('curio-export/other-artifact/v1/content.md');
  });

  it('deduplicates colliding sanitized file paths in ZIP archives', async () => {
    const output = await convertZip({
      job_id: 'j3',
      format: 'zip',
      artifacts: [artifact({ files: { '.env': 'first', env: 'second' } })],
    });
    const entries = await zipEntries(output.data);
    const paths = Object.keys(entries);
    expect(paths).toContain('quiet-harbor-4f2a/v2/files/env');
    expect(paths).toContain('quiet-harbor-4f2a/v2/files/env-2');
    expect(entries['quiet-harbor-4f2a/v2/files/env']?.toString('utf8')).toBe('first');
    expect(entries['quiet-harbor-4f2a/v2/files/env-2']?.toString('utf8')).toBe('second');
  });
});

describe('PNG conversion', () => {
  it('rasterizes a sanitized SVG', async () => {
    const output = await convertPng(
      artifact({
        type: 'image/svg+xml',
        content: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#3a5cf5"/></svg>',
      }),
    );
    expect(output.data.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  });

  it('strips active content and caps oversized SVG dimensions before sharp', async () => {
    const dirty =
      '<svg xmlns="http://www.w3.org/2000/svg" width="16000" height="8000" onload="alert(1)">' +
      '<script>alert(1)</script><foreignObject><div>x</div></foreignObject>' +
      '<image href="https://evil.example/a.png" width="10" height="10"/>' +
      '<rect width="100" height="100" fill="#3a5cf5" onclick="evil()"/></svg>';
    const cleaned = sanitizeSvgForExport(dirty);
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('<foreignObject');
    expect(cleaned).not.toContain('onload');
    expect(cleaned).not.toContain('onclick');
    expect(cleaned).not.toContain('https://evil.example');
    expect(cleaned).toContain('width="4096"');
    expect(cleaned).toContain('height="2048"');

    const output = await convertPng(artifact({ type: 'image/svg+xml', content: dirty }));
    expect(output.data.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  });

  it('validates finite numeric attributes and caps dimensions in excalidrawToSvg', () => {
    const malicious = JSON.stringify({
      elements: [
        {
          type: 'rectangle',
          x: '10" onload="alert(1)' as unknown as number,
          y: Infinity,
          width: 99999,
          height: 50,
          strokeWidth: '2" /><script/>' as unknown as number,
          opacity: NaN,
        },
        {
          type: 'line',
          x: 10,
          y: 10,
          points: [
            [0, 0],
            ['50" onmouseover="alert(1)' as unknown as number, 20],
          ],
        },
      ],
    });
    const svg = excalidrawToSvg(malicious, 'Evil </title><script>alert(1)</script>');
    expect(svg).not.toContain('onload=');
    expect(svg).not.toContain('onmouseover=');
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('width="4096"');
  });

  it('renders Excalidraw elements to PNG', async () => {
    const scene = JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [
        { id: 'a', type: 'rectangle', x: 20, y: 20, width: 120, height: 60, strokeColor: '#111111' },
        { id: 'b', type: 'ellipse', x: 180, y: 30, width: 80, height: 40, strokeColor: '#ff0000' },
        { id: 'c', type: 'text', x: 30, y: 120, width: 100, height: 20, text: 'hello', fontSize: 20 },
      ],
    });
    expect(excalidrawToSvg(scene, 'Board')).toContain('<rect');
    const output = await convertPng(artifact({ type: 'application/vnd.excalidraw+json', content: scene }));
    expect(output.data.subarray(0, 4).toString('hex')).toBe('89504e47');
  });

  it('handles empty and zero-size SVGs without throwing Input Buffer is empty', async () => {
    for (const content of [
      '',
      '   ',
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" viewBox="0 0 0 0"></svg>',
    ]) {
      const output = await convertPng(artifact({ type: 'image/svg+xml', content }));
      expect(output.data.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect(output.data.byteLength).toBeGreaterThan(100);
    }
  });

  it('builds clean HTML for full HTML documents, bundles with CSS, and React artifacts', () => {
    const fullDoc = '<!doctype html><html><head><title>Doc</title></head><body><div>Hi</div></body></html>';
    const renderedFull = exportHtml(artifact({ type: 'text/html', content: fullDoc }));
    expect(renderedFull.match(/<!doctype html>/gi)).toHaveLength(1);
    expect(renderedFull).toContain('<meta charset="utf-8">');

    const bundledHtml = exportHtml(
      artifact({
        type: 'text/html',
        content: null,
        files: {
          'index.html': '<!doctype html><html><head><link rel="stylesheet" href="./app.css"></head><body>OK</body></html>',
          'app.css': 'body { color: #111; }',
        },
      }),
    );
    expect(bundledHtml).toContain('<style>body { color: #111; }</style>');

    const reactSingle = exportHtml(
      artifact({
        type: 'application/vnd.curio.react',
        content: 'export default function App() { return <p>One</p>; }',
        files: {},
      }),
    );
    expect(reactSingle).toContain('export default function App()');

    const reactBundle = exportHtml(
      artifact({
        type: 'application/vnd.curio.react',
        content: null,
        files: { 'App.tsx': 'export default function App() {}', 'util.ts': 'export const x = 1;' },
      }),
    );
    expect(reactBundle).toContain('<h2>App.tsx</h2>');
    expect(reactBundle).toContain('<h2>util.ts</h2>');
  });
});

describe('PDF conversion and Section 8.1 latency', () => {
  it('renders Markdown to a PDF without network access', async () => {
    const output = await convertPdf(
      artifact({
        content:
          '# Title\n\nSome **bold** text.\n\n![remote](https://example.com/tracker.png)\n\n<script>fetch("https://example.com")</script>\n',
      }),
    );
    expect(output.data.subarray(0, 4).toString('utf8')).toBe('%PDF');
    expect(output.data.byteLength).toBeGreaterThan(500);
  });

  it('converts a 20-page Markdown document to PDF under 5 s p95 (Section 8.1)', async () => {
    const section = (index: number): string =>
      `# Section ${index}\n\n${'Paragraph text for the export benchmark. '.repeat(40)}\n\n- item\n- item\n\n`;
    const content = Array.from({ length: 20 }, (_, index) => section(index + 1)).join('\n');
    const samples: number[] = [];
    for (let run = 0; run < 3; run += 1) {
      const started = Date.now();
      const output = await convertPdf(artifact({ content }));
      samples.push(Date.now() - started);
      expect(output.data.byteLength).toBeGreaterThan(1000);
    }
    const p95 = percentile(samples, 95);
    expect(p95, `PDF p95 ${p95}ms`).toBeLessThan(5000);
  }, 30_000);

  it('converts a 5,000-row CSV to XLSX under 4 s (Section 8.1)', async () => {
    const rows = ['id,name,value'];
    for (let index = 0; index < 5000; index += 1) rows.push(`${index},item ${index},${index * 2}`);
    const started = Date.now();
    const output = await convertXlsx(artifact({ type: 'text/csv', content: rows.join('\n') }));
    const elapsed = Date.now() - started;
    expect(elapsed, `XLSX ${elapsed}ms`).toBeLessThan(4000);
    expect(output.data.byteLength).toBeGreaterThan(1000);
    await readFile; // keep the import used for future fixture loading
  }, 30_000);
});

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface FakePage extends Page {
  screenshotCalls: unknown[];
  pdfCalls: unknown[];
  mediaCalls: unknown[];
  setContentCalls: string[];
}

/** Minimal Page stand-in: records screenshots and lets each test script Chromium's behaviour. */
function fakePage(behaviour: Partial<Page> = {}): FakePage {
  const page = new EventEmitter() as unknown as FakePage;
  page.screenshotCalls = [];
  page.pdfCalls = [];
  page.mediaCalls = [];
  page.setContentCalls = [];
  Object.assign(
    page,
    {
      setDefaultTimeout: () => undefined,
      setContent: async (html: string) => {
        page.setContentCalls.push(html);
      },
      evaluate: async () => undefined,
      emulateMedia: async (options: unknown) => {
        page.mediaCalls.push(options);
      },
      isClosed: () => false,
      screenshot: async (options: unknown) => {
        page.screenshotCalls.push(options);
        return PNG_MAGIC;
      },
      pdf: async (options: unknown) => {
        page.pdfCalls.push(options);
        return Buffer.from('%PDF-1.4');
      },
    },
    behaviour,
  );
  return page;
}

interface FakeRoute {
  request: () => { url: () => string };
  abort: ReturnType<typeof vi.fn>;
  continue: ReturnType<typeof vi.fn>;
}

function fakeRoute(url: string): FakeRoute {
  return { request: () => ({ url: () => url }), abort: vi.fn(), continue: vi.fn() };
}

interface FakeBrowser {
  launchOptions: { args?: string[] } | undefined;
  contextOptions: Record<string, unknown> | undefined;
  routeHandler: ((route: FakeRoute) => Promise<void>) | undefined;
}

/** Swap Chromium for a fake browser serving `page`, tracking browser closes and the isolation settings. */
async function withFakeBrowser<T>(
  page: Page,
  run: () => Promise<T>,
): Promise<{ result: T; browserClosed: boolean } & FakeBrowser> {
  let browserClosed = false;
  const fake: FakeBrowser = { launchOptions: undefined, contextOptions: undefined, routeHandler: undefined };
  const browser = {
    newContext: async (options: Record<string, unknown>) => {
      fake.contextOptions = options;
      return {
        route: async (_pattern: string, handler: (route: FakeRoute) => Promise<void>) => {
          fake.routeHandler = handler;
        },
        newPage: async () => page,
      };
    },
    close: async () => {
      browserClosed = true;
    },
  };
  const previous = sharedBrowser;
  setTestChromiumBrowser(null);
  const launch = vi.spyOn(chromium, 'launch').mockImplementation(async (options) => {
    fake.launchOptions = options;
    return browser as never;
  });
  try {
    return { result: await run(), browserClosed, ...fake };
  } finally {
    launch.mockRestore();
    setTestChromiumBrowser(previous);
  }
}

describe('snapshot sanitization and clean-asset inlining (EX-2)', () => {
  const png = { mime: 'image/png', data_base64: 'iVBORw0KGgo=' };
  const dataUri = 'data:image/png;base64,iVBORw0KGgo=';

  it('strips executable markup from rendered snapshots while preserving the rest byte for byte', () => {
    const dirty = [
      '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">',
      '<title>Dashboard</title><meta http-equiv="refresh" content="0;url=https://evil.invalid/">',
      '<script type="module">window.__ran = true;</script>',
      '<link rel="stylesheet" href="https://evil.invalid/x.css"></head>',
      '<body onload="boot()" class="page">',
      '<img src="x.png" onerror="alert(1)" alt="keep" />',
      '<svg onload="run()"><rect width="4" height="4" onclick="x()" fill="#000"/></svg>',
      '<iframe srcdoc="<script>alert(1)</script>">fallback</iframe>',
      '<object data="a.swf"><param name="x" value="y"></object>',
      '<embed src="a.swf" type="application/x-shockwave-flash">',
      '<div data-on-click="keep" onmouseover="drop()" ONCLICK="drop()">text</div>',
      '<!-- <script>in a comment</script> -->',
      '<pre>onclick="looks like a handler"</pre>',
      '<textarea rows="2">&lt;script&gt;escaped&lt;/script&gt;</textarea>',
      '<script>var a = "<div>";</script><p>after script</p>',
      '</script><p>after orphan</p>',
      '</body></html>',
    ].join('');
    const clean = stripExecutableMarkup(dirty);
    // Scripts, frames, plugins, meta refresh and every on* handler are gone; all other bytes survive.
    expect(clean).toBe(
      '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
        '<title>Dashboard</title><link rel="stylesheet" href="https://evil.invalid/x.css"></head>' +
        '<body class="page"><img src="x.png" alt="keep" /><svg><rect width="4" height="4" fill="#000" /></svg>' +
        '<div data-on-click="keep">text</div><!-- <script>in a comment</script> -->' +
        '<pre>onclick="looks like a handler"</pre><textarea rows="2">&lt;script&gt;escaped&lt;/script&gt;</textarea>' +
        '<p>after script</p><p>after orphan</p></body></html>',
    );
    expect(clean).not.toMatch(/<iframe|<object|<embed|srcdoc|fallback|param/i);
    expect(clean).not.toContain('http-equiv');
    expect(clean).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it('inlines only this artifact\'s clean assets in src, href, and CSS url() references', () => {
    const assets = {
      'asset-1': png,
      'style-9': { mime: 'text/css', data_base64: 'Ym9keXt9' },
      'bad-mime': { mime: 'text/css" onload="alert(1)', data_base64: 'Yg==' },
      'bad-data': { mime: 'image/png', data_base64: 'not base64!' },
    };
    const html = [
      '<img src="/api/v1/artifacts/quiet-harbor-4f2a/assets/asset-1">',
      '<img src="https://curio.example/api/v1/artifacts/quiet-harbor-4f2a/assets/asset-1?v=2">',
      '<img src="/api/v1/artifacts/other-slug/assets/asset-1">',
      '<img src="/assets/asset-1/t0ken">',
      '<link rel="stylesheet" href="/assets/style-9/tok">',
      '<div style="background: url(&quot;/assets/asset-1/tok&quot;); color: red">',
      '<style>.hero { background-image: url(/assets/asset-1/tok); } .b { background: url(\'https://curio.example/assets/asset-1/tok#x\') }</style>',
      '<img src=/assets/asset-1/tok>',
      '<img src="/assets/unknown/tok">',
      '<img src="/assets/bad-mime/tok"><img src="/assets/bad-data/tok">',
      '<p>See /api/v1/artifacts/quiet-harbor-4f2a/assets/asset-1 in text</p>',
    ].join('');
    const inlined = inlineExportAssets(html, assets, 'quiet-harbor-4f2a');
    // REST route (relative or origin-prefixed), signed render route, and a bare unquoted value (quoted for `=`).
    expect(inlined.match(/<img src="data:image\/png;base64,iVBORw0KGgo=">/g)).toHaveLength(4);
    expect(inlined).toContain(`background: url(&quot;${dataUri}&quot;)`);
    expect(inlined).toContain(`background-image: url(${dataUri})`);
    expect(inlined).toContain(`background: url('${dataUri}')`);
    expect(inlined).toContain('<link rel="stylesheet" href="data:text/css;base64,Ym9keXt9">');
    // Other slugs, unknown ids, and assets with unsafe payloads are left for the renderer to block.
    expect(inlined).toContain('<img src="/api/v1/artifacts/other-slug/assets/asset-1">');
    expect(inlined).toContain('<img src="/assets/unknown/tok">');
    expect(inlined).toContain('<img src="/assets/bad-mime/tok"><img src="/assets/bad-data/tok">');
    // Bare URLs in text content are not touched.
    expect(inlined).toContain('See /api/v1/artifacts/quiet-harbor-4f2a/assets/asset-1 in text');
    expect(inlined.match(/data:image\/png/g)).toHaveLength(7);
    expect(inlineExportAssets(html, null, 'quiet-harbor-4f2a')).toBe(html);
    // The REST route is slug-scoped; the signed render route is not.
    const otherSlug = inlineExportAssets(html, assets, 'another-slug');
    expect(otherSlug).toContain('<img src="/api/v1/artifacts/quiet-harbor-4f2a/assets/asset-1">');
    expect(otherSlug).toContain(`<img src="${dataUri}">`);
    expect(otherSlug.match(/data:image\/png/g)).toHaveLength(5);
  });

  it('inlines owned images in portable Markdown, slide and CSS print output after a slug change', () => {
    const id = '12345678-aaaa-4444-bbbb-123456789abc';
    const src = '/api/v1/artifacts/original-slug/assets/' + id;
    const assets = { [id]: png };
    for (const type of ['text/markdown', 'application/vnd.curio.slides']) {
      const content = '![Chart](' + src + ')';
      expect(exportHtml(artifact({ type, content, assets }))).toContain('src="' + dataUri + '"');
      expect(exportHtml(artifact({ type, content, assets: {} }))).not.toContain(dataUri);
    }
    const content = '<style>.hero{background:url(' + src + ')}</style><p>' + src + '</p>';
    const html = exportHtml(artifact({ type: 'text/html', content, assets }));
    expect(html).toContain('url(' + dataUri + ')');
    expect(html).toContain('<p>' + src + '</p>');
  });

  it('exportHtml renders a sanitized snapshot with inlined assets, or the source document when there is none', () => {
    const snapshot =
      '<html><head><title>App</title><style>body{background:#0f172a}</style></head><body><img src="/assets/asset-1/tok" onerror="x()"><script>boot()</script><iframe src="/x"></iframe></body></html>';
    const html = exportHtml(
      artifact({
        type: 'application/vnd.curio.react',
        content: 'export default function App() {}',
        rendered_html: snapshot,
        assets: { 'asset-1': png },
      }),
    );
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('export default function App');
    expect(html).toContain(`src="${dataUri}"`);
    expect(html).toContain('body{background:#0f172a}');

    // A whitespace-only snapshot is ignored and the source fallback is used.
    const fallback = exportHtml(
      artifact({
        type: 'application/vnd.curio.react',
        content: 'export default function App() {}',
        rendered_html: ' \n ',
        assets: { 'asset-1': png },
      }),
    );
    expect(fallback).toContain('export default function App');
    expect(fallback).not.toContain(dataUri);

    // Markdown keeps its print stylesheet, but uploaded clean images still render offline.
    const markdown = exportHtml(
      artifact({ content: '![logo](/api/v1/artifacts/quiet-harbor-4f2a/assets/asset-1)', assets: { 'asset-1': png } }),
    );
    expect(markdown).toContain('@page { size: A4; margin: 18mm 16mm; }');
    expect(markdown).toContain(`src="${dataUri}"`);
  });
});

describe('PDF layout resolution', () => {
  it('defaults visual artifacts to screen media on a continuous page and documents to A4 print', () => {
    const snapshot = artifact({
      type: 'application/vnd.curio.react',
      rendered_html: '<html><body><p>App</p></body></html>',
    });
    expect(resolvePdfLayout(snapshot)).toEqual({
      isVisual: true,
      media: 'screen',
      layout: 'continuous',
      pageSize: 'A4',
      landscape: false,
    });
    expect(resolvePdfLayout(artifact({ type: 'text/html', content: '<p>x</p>' }))).toMatchObject({
      isVisual: true,
      media: 'screen',
      layout: 'continuous',
    });
    expect(resolvePdfLayout(artifact({ type: 'application/vnd.curio.react' }))).toMatchObject({
      isVisual: true,
      layout: 'continuous',
    });
    expect(resolvePdfLayout(artifact())).toEqual({
      isVisual: false,
      media: 'print',
      layout: 'paginated',
      pageSize: 'A4',
      landscape: false,
    });
    expect(resolvePdfLayout(artifact({ type: 'application/vnd.curio.slides' }))).toMatchObject({
      isVisual: false,
      media: 'print',
      layout: 'paginated',
    });

    expect(
      resolvePdfLayout(snapshot, { layout: 'paginated', page_size: 'Letter', orientation: 'landscape', media: 'print' }),
    ).toEqual({ isVisual: true, media: 'print', layout: 'paginated', pageSize: 'Letter', landscape: true });
    expect(resolvePdfLayout(artifact(), { layout: 'continuous', page_size: 'Letter' })).toMatchObject({
      media: 'print',
      layout: 'continuous',
      pageSize: 'Letter',
    });
    expect(resolvePdfLayout(snapshot, { layout: 'auto', media: 'auto' })).toMatchObject({
      media: 'screen',
      layout: 'continuous',
    });
  });

  it('builds the fidelity stylesheet for each layout', () => {
    const colors =
      '*, *::before, *::after { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; ' +
      'animation-duration: 0s !important; animation-delay: 0s !important; transition-duration: 0s !important; }';
    const continuous =
      '@page { margin: 0; }\nhtml, body { height: auto !important; min-height: 0 !important; overflow: visible !important; }';
    expect(
      pdfFidelityCss({ isVisual: true, media: 'screen', layout: 'continuous', pageSize: 'A4', landscape: false }),
    ).toBe(`${colors}\n${continuous}`);
    expect(pdfFidelityCss({ isVisual: true, media: 'screen', layout: 'paginated', pageSize: 'Letter', landscape: true })).toBe(
      [
        colors,
        '@page { size: Letter landscape; margin: 8mm; }',
        'figure, table, pre, blockquote { break-inside: avoid; }',
        'h1, h2, h3, h4 { break-after: avoid; }',
      ].join('\n'),
    );
    // Documents on A4 print media get no fidelity overrides beyond their own stylesheet.
    expect(pdfFidelityCss({ isVisual: false, media: 'print', layout: 'paginated', pageSize: 'A4', landscape: false })).toBe('');
    // A document forced onto a continuous page or screen media still gets those rules.
    expect(pdfFidelityCss({ isVisual: false, media: 'screen', layout: 'paginated', pageSize: 'A4', landscape: false })).toBe(colors);
    expect(pdfFidelityCss({ isVisual: false, media: 'print', layout: 'continuous', pageSize: 'A4', landscape: false })).toBe(continuous);
  });

  it('keeps javaScriptEnabled: false, the no-network launch flags, and the route allow-list', async () => {
    const { contextOptions, launchOptions, routeHandler } = await withFakeBrowser(fakePage(), () => convertPdf(artifact()));
    expect(contextOptions).toMatchObject({ javaScriptEnabled: false, viewport: { width: 1280, height: 800 } });
    expect(launchOptions?.args).toEqual(
      expect.arrayContaining(['--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=127.0.0.1:9']),
    );
    expect(routeHandler).toBeDefined();
    for (const url of ['data:image/png;base64,iVBORw0KGgo=', 'about:blank', 'blob:https://curio.example/1234']) {
      const route = fakeRoute(url);
      await routeHandler?.(route);
      expect(route.continue).toHaveBeenCalledTimes(1);
      expect(route.abort).not.toHaveBeenCalled();
    }
    for (const url of [
      'https://evil.invalid/x.css',
      'http://127.0.0.1:3000/api/v1/artifacts/x',
      'file:///etc/passwd',
      'https://curio.example/assets/a/b',
    ]) {
      const route = fakeRoute(url);
      await routeHandler?.(route);
      expect(route.abort).toHaveBeenCalledTimes(1);
      expect(route.continue).not.toHaveBeenCalled();
    }
  });

  it('prints a visual snapshot with screen media on a continuous desktop-width page', async () => {
    const page = fakePage();
    const { result } = await withFakeBrowser(page, () => convertPdf(snapshotArtifact()));
    expect(result.data.toString()).toBe('%PDF-1.4');
    expect(page.mediaCalls).toEqual([{ media: 'screen' }]);
    expect(page.pdfCalls).toEqual([
      {
        width: '1280px',
        height: '800px',
        printBackground: true,
        margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' },
        preferCSSPageSize: false,
      },
    ]);
    const html = page.setContentCalls[0] ?? '';
    // The fidelity block closes <head> so its @page rules win over any document stylesheet.
    expect(html).toMatch(/<style data-curio-pdf-fidelity>[^<]*<\/style><\/head>/);
    expect(html.indexOf('<meta charset="utf-8">')).toBeLessThan(html.indexOf('data-curio-pdf-fidelity'));
    expect(html).toContain('print-color-adjust: exact !important');
    expect(html).toContain('@page { margin: 0; }');
    expect(html).toContain(
      'html, body { height: auto !important; min-height: 0 !important; overflow: visible !important; }',
    );
    expect(html).not.toContain('@page { size:');
    expect(html).not.toContain('<script');
  });

  it('scales a paginated visual snapshot onto the requested paper size with 8mm margins', async () => {
    const cases = [
      [{ layout: 'continuous' as const }, { width: '1280px', height: '800px' }],
      [{ layout: 'paginated' as const }, { format: 'A4', landscape: false, scale: 0.5828125 }],
      [{ layout: 'paginated' as const, orientation: 'landscape' as const }, { format: 'A4', landscape: true, scale: 0.83984375 }],
      [{ layout: 'paginated' as const, page_size: 'Letter' as const }, { format: 'Letter', landscape: false, scale: 0.6 }],
      [
        { layout: 'paginated' as const, page_size: 'Letter' as const, orientation: 'landscape' as const },
        { format: 'Letter', landscape: true, scale: 0.7875 },
      ],
    ];
    for (const [pdf, expected] of cases) {
      const page = fakePage();
      await withFakeBrowser(page, () => convertPdf(snapshotArtifact(), { pdf }));
      expect(page.mediaCalls).toEqual([{ media: 'screen' }]);
      if ('width' in expected) {
        expect(page.pdfCalls).toEqual([
          {
            ...expected,
            printBackground: true,
            margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' },
            preferCSSPageSize: false,
          },
        ]);
      } else {
        expect(page.pdfCalls).toEqual([
          { ...expected, printBackground: true, margin: { top: '8mm', right: '8mm', bottom: '8mm', left: '8mm' } },
        ]);
        expect(page.setContentCalls[0]).toContain(
          `@page { size: ${expected.format} ${expected.landscape ? 'landscape' : 'portrait'}; margin: 8mm; }`,
        );
      }
    }
  });

  it('keeps A4 print pagination for documents and honours explicit page size and orientation', async () => {
    const page = fakePage();
    const { result } = await withFakeBrowser(page, () =>
      convertPdf(artifact(), { pdf: { media: 'auto', layout: 'auto', page_size: 'Letter', orientation: 'landscape' } }),
    );
    expect(result.data.toString()).toBe('%PDF-1.4');
    expect(page.mediaCalls).toEqual([{ media: 'print' }]);
    expect(page.pdfCalls).toEqual([{ format: 'Letter', landscape: true, printBackground: true }]);
    // Documents get an empty fidelity block: their own PRINT_CSS keeps the A4 margins.
    expect(page.setContentCalls[0]).toContain('<style data-curio-pdf-fidelity></style>');

    const throughJob = fakePage();
    await withFakeBrowser(throughJob, () =>
      convert({
        job_id: '00000000-0000-4000-8000-00000000000a',
        format: 'pdf',
        artifacts: [artifact()],
        options: { pdf: { page_size: 'A4', orientation: 'portrait' } },
      }),
    );
    expect(throughJob.pdfCalls).toEqual([{ format: 'A4', landscape: false, printBackground: true }]);
  });
});

function snapshotArtifact(overrides: Partial<ExportArtifactPayload> = {}): ExportArtifactPayload {
  return artifact({
    type: 'application/vnd.curio.react',
    content: 'export default function App() { return <p>source</p>; }',
    rendered_html:
      '<!doctype html><html><head><meta charset="utf-8"><style>body{background:linear-gradient(#0ea5e9,#a855f7)}</style></head><body><h1 class="accent">Snapshot</h1><script>run()</script></body></html>',
    ...overrides,
  });
}

describe('export worker error classification (PERF-1, PERF-2, REST-1)', () => {
  it('recognises Chromium crash messages and ignores ordinary Playwright failures', () => {
    expect(isRendererCrash(new Error('Protocol error (Page.printToPDF): Target crashed.'))).toBe(true);
    expect(isRendererCrash(new Error('Page crashed\nCall log:\n  - waiting for fonts to load'))).toBe(true);
    expect(isRendererCrash(new Error('Target page, context or browser has been closed'))).toBe(true);
    expect(isRendererCrash('Target closed')).toBe(true);
    expect(isRendererCrash(new Error('page.pdf: Timeout 30000ms exceeded.'))).toBe(false);
    expect(isRendererCrash(new Error('browserType.launch: Executable does not exist'))).toBe(false);
    expect(isRendererCrash(undefined)).toBe(false);
  });

  it('classifies a renderer crash by crash event even when the thrown message is unrelated', async () => {
    vi.stubEnv('EXPORT_WORKER_MAX_MEMORY_MB', '512');
    const page = fakePage({
      pdf: async () => {
        page.emit('crash');
        throw new Error('page.pdf: Something else went wrong\nCall log:\n  - printing');
      },
    });
    const { result } = await withFakeBrowser(page, () =>
        convertPdf(artifact()).catch((error: unknown) => error),
      );
    expect(result).toBeInstanceOf(RendererCrashedError);
    const crash = result as RendererCrashedError;
    expect(crash.format).toBe('pdf');
    expect(crash.memoryLimitMb).toBe(512);
    expect(crash.message).toContain('512 MB');
    expect(crash.message).toContain('EXPORT_WORKER_MAX_MEMORY_MB');
    expect(crash.message).not.toContain('Call log');
    expect(crash.message).not.toContain('Something else');
  });

  it('classifies a protocol screenshot crash without a configured memory limit', () => {
    const error = classifyRenderError(
      new Error('Protocol error (Page.captureScreenshot): Target crashed.'),
      undefined,
      'png',
    );
    expect(error).toBeInstanceOf(RendererCrashedError);
    expect((error as RendererCrashedError).memoryLimitMb).toBeUndefined();
    expect((error as RendererCrashedError).message).not.toContain('512');

    const ordinary = new Error('page.pdf: Timeout 30000ms exceeded.');
    expect(classifyRenderError(ordinary, undefined, 'pdf')).toBe(ordinary);
    const timeout = new ExportTimeoutError(1000, 1004);
    expect(classifyRenderError(timeout, undefined, 'pdf')).toBe(timeout);
  });

  it('recognises Chromium print/render failures and leaves crashes and ordinary errors alone', () => {
    expect(isRendererFailure(new Error('Printing failed'))).toBe(true);
    expect(isRendererFailure(new Error('page.pdf: Protocol error (Page.printToPDF): Invalid parameters.'))).toBe(true);
    expect(isRendererFailure(new Error('page.screenshot: Unable to capture screenshot'))).toBe(true);
    expect(isRendererFailure(new Error('Cannot take screenshot'))).toBe(true);
    expect(isRendererFailure('Protocol error (Page.captureScreenshot): no data')).toBe(true);
    expect(isRendererFailure(new Error('page.pdf: Timeout 30000ms exceeded.'))).toBe(false);
    expect(isRendererFailure(new RendererCrashedError('pdf'))).toBe(false);
    expect(isRendererFailure(new ExportTimeoutError(1000, 1004))).toBe(false);
    expect(isRendererFailure(undefined)).toBe(false);
    // A crash message can also carry a printToPDF protocol prefix; classifyRenderError decides.
    expect(isRendererFailure(new Error('Protocol error (Page.printToPDF): Target crashed.'))).toBe(true);
  });

  it('classifies Chromium print/render failures as RendererFailedError without Playwright call logs', () => {
    for (const message of ['Printing failed', 'Protocol error (Page.printToPDF): Invalid parameters.']) {
      const failure = classifyRenderError(
        new Error(`${message}\nCall log:\n  - waiting for fonts to load`),
        undefined,
        'pdf',
      );
      expect(failure).toBeInstanceOf(RendererFailedError);
      const render = failure as RendererFailedError;
      expect(render.code).toBe('renderer_failed');
      expect(render.format).toBe('pdf');
      expect(render.message).toContain('could not print the PDF');
      expect(render.message).toContain('different format');
      expect(render.message).not.toContain('Call log');
      expect(render.message).not.toContain('Protocol error');
    }

    const screenshot = classifyRenderError(
      new Error('Protocol error (Page.captureScreenshot): Unable to capture screenshot'),
      undefined,
      'png',
    );
    expect(screenshot).toBeInstanceOf(RendererFailedError);
    expect((screenshot as RendererFailedError).format).toBe('png');
    expect((screenshot as RendererFailedError).message).toContain('render the PNG');

    // Already-typed failures pass through unchanged, exactly like crashes and timeouts.
    const typed = new RendererFailedError('pdf');
    expect(classifyRenderError(typed, undefined, 'pdf')).toBe(typed);
  });

  it('keeps RendererCrashedError precedence when the message matches both crash and print failure patterns', () => {
    const both = new Error('Protocol error (Page.printToPDF): Target crashed.');
    expect(isRendererCrash(both)).toBe(true);
    expect(isRendererFailure(both)).toBe(true);
    const failure = classifyRenderError(both, undefined, 'pdf');
    expect(failure).toBeInstanceOf(RendererCrashedError);
    expect(failure).not.toBeInstanceOf(RendererFailedError);
    expect((failure as RendererCrashedError).message).toContain('EXPORT_WORKER_MAX_MEMORY_MB');
  });

  it('reports RendererFailedError and closes Chromium when page.pdf fails with "Printing failed"', async () => {
    const page = fakePage({
      pdf: async () => {
        throw new Error('Printing failed\nCall log:\n  - waiting for fonts to load');
      },
    });
    const { result, browserClosed } = await withFakeBrowser(page, () =>
        convertPdf(artifact()).catch((error: unknown) => error),
      );
    expect(result).toBeInstanceOf(RendererFailedError);
    expect(result).not.toBeInstanceOf(RendererCrashedError);
    expect((result as RendererFailedError).format).toBe('pdf');
    expect((result as RendererFailedError).message).not.toContain('Call log');
    expect(browserClosed).toBe(true);
  });

  it('prefers the crash event over a later "Printing failed" on the same page', async () => {
    const page = fakePage({
      pdf: async () => {
        page.emit('crash');
        throw new Error('Printing failed');
      },
    });
    const { result } = await withFakeBrowser(page, () =>
        convertPdf(artifact()).catch((error: unknown) => error),
      );
    expect(result).toBeInstanceOf(RendererCrashedError);
    expect(result).not.toBeInstanceOf(RendererFailedError);
  });

  it('surfaces a screenshot protocol error as RendererFailedError instead of retrying the page', async () => {
    const page = fakePage({
      screenshot: async () => {
        page.screenshotCalls.push('failed');
        throw new Error('Protocol error (Page.captureScreenshot): Unable to capture screenshot');
      },
    });
    const { result } = await withFakeBrowser(page, () =>
        convertPng(artifact({ type: 'text/html', content: '<p>hello</p>' })).catch((error: unknown) => error),
      );
    expect(result).toBeInstanceOf(RendererFailedError);
    expect((result as RendererFailedError).format).toBe('png');
    expect(page.screenshotCalls).toEqual(['failed']);
  });

  it('throws a typed timeout with the limit and observed duration when Chromium hangs', async () => {
    const page = fakePage({ pdf: () => new Promise<Buffer>(() => undefined) });
    const { result, browserClosed } = await withFakeBrowser(page, () =>
        convertPdf(artifact(), { timeoutMs: 1_000 }).catch((error: unknown) => error),
      );
    expect(result).toBeInstanceOf(ExportTimeoutError);
    const timeout = result as ExportTimeoutError;
    expect(timeout.limitMs).toBe(1_000);
    expect(timeout.observedMs).toBeGreaterThanOrEqual(1_000);
    expect(timeout.message).toContain('EXPORT_WORKER_TIMEOUT_MS');
    expect(browserClosed).toBe(true);
  }, 10_000);

  it('never retries a screenshot on a crashed page and reports the typed crash', async () => {
    const page = fakePage({
      screenshot: async () => {
        page.screenshotCalls.push('crashed');
        throw new Error('Page crashed\nCall log:\n  - capturing screenshot');
      },
    });
    const { result } = await withFakeBrowser(page, () =>
        convertPng(artifact({ type: 'text/html', content: '<p>hello</p>' })).catch((error: unknown) => error),
      );
    expect(result).toBeInstanceOf(RendererCrashedError);
    expect((result as RendererCrashedError).format).toBe('png');
    expect(page.screenshotCalls).toEqual(['crashed']);
  });

  it('never retries a screenshot on a closed page', async () => {
    const closed = new Error('page.screenshot: Timeout 1000ms exceeded.');
    const page = fakePage({
      isClosed: () => true,
      screenshot: async () => {
        page.screenshotCalls.push('closed');
        throw closed;
      },
    });
    const { result } = await withFakeBrowser(page, () =>
        convertPng(artifact({ type: 'text/html', content: '<p>hello</p>' })).catch((error: unknown) => error),
      );
    expect(result).toBe(closed);
    expect(page.screenshotCalls).toEqual(['closed']);
  });

  it('still falls back to a viewport screenshot for degenerate layouts', async () => {
    const page = fakePage({
      screenshot: async (options: { fullPage?: boolean }) => {
        page.screenshotCalls.push(options);
        if (options.fullPage) throw new Error('page.screenshot: Unable to capture full page');
        return PNG_MAGIC;
      },
    });
    const output = await withFakeBrowser(page, () =>
        convertPng(artifact({ type: 'text/html', content: '<p>hello</p>' })),
      );
    expect(output.result.data.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(page.screenshotCalls).toEqual([{ type: 'png', fullPage: true }, { type: 'png', fullPage: false }]);
  });

  it('maps typed errors to wire failures with structured details', () => {
    expect(toExportFailure(new UnsupportedExportError('Unsupported: nope'))).toEqual({
      error: 'unsupported',
      message: 'Unsupported: nope',
    });
    expect(toExportFailure(new ExportTimeoutError(30_000, 30_012))).toEqual({
      error: 'export_timeout',
      message: expect.stringContaining('30012ms'),
      details: { limit_ms: 30_000, observed_ms: 30_012 },
    });
    expect(toExportFailure(new RendererCrashedError('pdf', 512))).toEqual({
      error: 'renderer_crashed',
      message: expect.stringContaining('EXPORT_WORKER_MAX_MEMORY_MB'),
      details: { reason: 'renderer_crashed', memory_limit_mb: 512 },
    });
    expect(toExportFailure(new RendererCrashedError('png'))).toEqual({
      error: 'renderer_crashed',
      message: expect.any(String),
      details: { reason: 'renderer_crashed' },
    });
    expect(toExportFailure(new RendererFailedError('pdf'))).toEqual({
      error: 'renderer_failed',
      message: expect.stringContaining('could not print the PDF'),
      details: { reason: 'renderer_failed' },
    });
    expect(toExportFailure(new RendererFailedError('png'))).toEqual({
      error: 'renderer_failed',
      message: expect.stringContaining('render the PNG'),
      details: { reason: 'renderer_failed' },
    });
    expect(toExportFailure(new Error('boom'))).toEqual({ error: 'export_failed', message: 'boom' });
    expect(toExportFailure('plain string')).toEqual({ error: 'export_failed', message: 'plain string' });
  });

  it('strips Playwright call logs, stack frames, and quoted JSON input from logged messages', () => {
    expect(describeError(new Error('page.pdf: Target crashed.\nCall log:\n  - waiting for fonts\n    at Page.pdf'))).toBe(
      'page.pdf: Target crashed.',
    );
    expect(describeError(new Error('x'.repeat(1_000))).length).toBe(300);
    const syntax = new SyntaxError('Unexpected token \'h\', "# Rollout plan\\n\\nBody text" is not valid JSON');
    expect(describeError(syntax)).toBe('Unexpected token \'h\', "…" is not valid JSON');
    expect(describeError(syntax)).not.toContain('Rollout');
  });
});

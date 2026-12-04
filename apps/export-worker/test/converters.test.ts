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
import { chromium, type Page } from 'playwright-core';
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
  convertDocx,
  convertPdf,
  convertPng,
  convertPptx,
  convertXlsx,
  convertZip,
  describeError,
  excalidrawToSvg,
  exportHtml,
  isRendererCrash,
  isRendererFailure,
  sanitizeSvgForExport,
  toExportFailure,
} from '../src/converters.js';

let workDir = '';

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), 'curio-export-'));
  process.env.TMPDIR = workDir;
});

afterAll(async () => {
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
}

/** Minimal Page stand-in: records screenshots and lets each test script Chromium's behaviour. */
function fakePage(behaviour: Partial<Page> = {}): FakePage {
  const page = new EventEmitter() as unknown as FakePage;
  page.screenshotCalls = [];
  Object.assign(page, {
    setDefaultTimeout: () => undefined,
    setContent: async () => undefined,
    evaluate: async () => undefined,
    emulateMedia: async () => undefined,
    isClosed: () => false,
    screenshot: async (options: unknown) => {
      page.screenshotCalls.push(options);
      return PNG_MAGIC;
    },
    pdf: async () => Buffer.from('%PDF-1.4'),
  }, behaviour);
  return page;
}

/** Swap Chromium for a fake browser serving `page`, tracking browser closes. */
async function withFakeBrowser<T>(page: Page, run: () => Promise<T>): Promise<{ result: T; browserClosed: boolean }> {
  let browserClosed = false;
  const browser = {
    newContext: async () => ({ route: async () => undefined, newPage: async () => page }),
    close: async () => {
      browserClosed = true;
    },
  };
  const launch = vi.spyOn(chromium, 'launch').mockResolvedValue(browser as never);
  try {
    return { result: await run(), browserClosed };
  } finally {
    launch.mockRestore();
  }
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

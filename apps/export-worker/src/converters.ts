/**
 * Export converters (EX-2). Every conversion is deterministic and offline: the PDF path
 * renders in headless Chromium with all non-local requests aborted, and no converter
 * performs network I/O.
 */

import { marked } from 'marked';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import {
  AlignmentType,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  TextRun,
} from 'docx';
import PptxGenJS from 'pptxgenjs';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import sharp from 'sharp';
import {
  EXPORT_MIME_TYPES,
  neutralizeSpreadsheetValue,
  parseCsvRows,
  safeExportPath,
  splitSlides,
  type ExportArtifactPayload,
  type ExportAssetPayload,
  type ExportJob,
  type ExportResultMessage,
  type PdfExportOptions,
  type PdfLayout,
  type PdfMediaMode,
  type PdfPageSize,
} from '@curio/shared';

export interface ConversionOutput {
  filename: string;
  mime: string;
  data: Buffer;
}

export class UnsupportedExportError extends Error {
  readonly status = 400;
  readonly code = 'unsupported';

  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedExportError';
  }
}

/** The worker's wall-clock limit fired before the conversion finished (PERF-1). */
export class ExportTimeoutError extends Error {
  readonly code = 'export_timeout';

  constructor(
    readonly limitMs: number,
    readonly observedMs: number,
  ) {
    super(`Export timed out after ${observedMs}ms (limit ${limitMs}ms, EXPORT_WORKER_TIMEOUT_MS).`);
    this.name = 'ExportTimeoutError';
  }
}

/** Chromium's renderer (or browser) process died mid-render, almost always an out-of-memory kill (PERF-2). */
export class RendererCrashedError extends Error {
  readonly code = 'renderer_crashed';

  constructor(
    readonly format: 'pdf' | 'png',
    readonly memoryLimitMb?: number,
  ) {
    const limit = memoryLimitMb ? `${memoryLimitMb} MB, EXPORT_WORKER_MAX_MEMORY_MB` : 'EXPORT_WORKER_MAX_MEMORY_MB';
    super(
      `Chromium's renderer crashed while rendering the ${format.toUpperCase()}, most likely because the artifact ` +
        `exceeded the worker's memory limit (${limit}). Export a smaller artifact or raise the limit.`,
    );
    this.name = 'RendererCrashedError';
  }
}

/**
 * Chromium stayed alive but could not print or screenshot the document ("Printing failed",
 * `Page.printToPDF` / `Page.captureScreenshot` protocol errors), usually because it is too large
 * or complex to lay out. Kept distinct from `RendererCrashedError` so clients can tell a heavy
 * document from an out-of-memory kill.
 */
export class RendererFailedError extends Error {
  readonly code = 'renderer_failed';

  constructor(
    readonly format: 'pdf' | 'png',
  ) {
    const action = format === 'pdf' ? 'print the PDF' : 'render the PNG';
    super(
      `Chromium could not ${action}; the document may be too large or complex to lay out. ` +
        'Simplify the document or export a different format.',
    );
    this.name = 'RendererFailedError';
  }
}

/** The `EXPORT_WORKER_MAX_MEMORY_MB` the server passed down, when it did. */
export function configuredMemoryLimitMb(): number | undefined {
  const parsed = Number(process.env.EXPORT_WORKER_MAX_MEMORY_MB);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Pages whose renderer crashed. A crashed page is never reused for fallback rendering. */
const crashedPages = new WeakSet<Page>();

/** Original `chromium.launch` captured at module load, so tests can tell when it has been mocked. */
const originalChromiumLaunch = chromium.launch;

let testChromiumBrowser: Browser | null = null;

/**
 * Opt-in test seam: register one already-launched browser to reuse across renders in a test file.
 * Production workers never call this, and a mocked/spied `chromium.launch` always wins over it.
 */
export function setTestChromiumBrowser(browser: Browser | null): void {
  testChromiumBrowser = browser;
}

/** Launch Chromium with the worker's hardened no-network, no-sandbox flags (EX-2). */
export async function launchExportChromium(): Promise<Browser> {
  const executablePath = process.env.CHROMIUM_PATH?.trim() || undefined;
  return chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--proxy-server=127.0.0.1:9',
    ],
  });
}

// Playwright reports renderer deaths as a `crash` event plus one of these messages; the
// browser-wide variant appears when Chromium itself (not just a tab) is torn down.
const RENDERER_CRASH_PATTERNS = [
  /\bTarget crashed\b/i,
  /\bPage crashed\b/i,
  /\bTarget closed\b/i,
  /\bTarget page, context or browser has been closed\b/i,
  /\bRenderer (?:process )?crashed\b/i,
];

/** True when a Playwright error means the renderer or browser process died rather than the page misbehaving. */
export function isRendererCrash(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return RENDERER_CRASH_PATTERNS.some((pattern) => pattern.test(message));
}

// Chromium reports a page it can keep alive but cannot print or screenshot with these messages.
// They point at a document too large or complex to lay out rather than a dead renderer.
export const RENDERER_FAILURE_PATTERNS = [
  /\bPrinting failed\b/i,
  /Protocol error \(Page\.printToPDF\)/i,
  /Protocol error \(Page\.captureScreenshot\)/i,
  /\bUnable to capture screenshot\b/i,
  /\bCannot take screenshot\b/i,
];

/** True when a Playwright error means Chromium failed to print or screenshot a page whose renderer is still alive. */
export function isRendererFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return RENDERER_FAILURE_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Normalize an error raised while rendering. A crashed page (crash event or Chromium crash
 * message) becomes a `RendererCrashedError` whose message names the memory limit; a print or
 * screenshot failure on a live page becomes a `RendererFailedError`. Both drop Playwright's call
 * log, and typed export errors and ordinary failures pass through unchanged.
 */
export function classifyRenderError(
  error: unknown,
  page: Page | undefined,
  format: 'pdf' | 'png',
): unknown {
  if (
    error instanceof RendererCrashedError ||
    error instanceof ExportTimeoutError ||
    error instanceof RendererFailedError
  ) {
    return error;
  }
  // A crash always wins: "Protocol error (Page.printToPDF): Target crashed." matches both pattern sets.
  if ((page !== undefined && crashedPages.has(page)) || isRendererCrash(error)) {
    return new RendererCrashedError(format, configuredMemoryLimitMb());
  }
  if (isRendererFailure(error)) return new RendererFailedError(format);
  return error;
}

/** First line of an error message, capped. Drops Playwright call logs, stack frames, and quoted JSON input. */
export function describeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = (raw.split('\n', 1)[0] ?? '').trim();
  // JSON SyntaxErrors quote the offending input, which can be artifact content.
  const safe = error instanceof SyntaxError ? firstLine.replace(/"[^"]*"/g, '"…"') : firstLine;
  return safe.slice(0, 300);
}

/** Wire shape for a failed conversion: typed codes for known failures, `export_failed` otherwise (REST-1). */
export type ExportFailure = Omit<Extract<ExportResultMessage, { ok: false }>, 'job_id' | 'ok'>;

export function toExportFailure(error: unknown): ExportFailure {
  if (error instanceof UnsupportedExportError) return { error: 'unsupported', message: error.message };
  if (error instanceof ExportTimeoutError) {
    return {
      error: 'export_timeout',
      message: error.message,
      details: { limit_ms: error.limitMs, observed_ms: error.observedMs },
    };
  }
  if (error instanceof RendererCrashedError) {
    return {
      error: 'renderer_crashed',
      message: error.message,
      details: {
        reason: 'renderer_crashed',
        ...(error.memoryLimitMb !== undefined ? { memory_limit_mb: error.memoryLimitMb } : {}),
      },
    };
  }
  if (error instanceof RendererFailedError) {
    return { error: 'renderer_failed', message: error.message, details: { reason: 'renderer_failed' } };
  }
  return { error: 'export_failed', message: describeError(error) };
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

function extensionFor(artifact: ExportArtifactPayload): string {
  switch (artifact.type) {
    case 'text/markdown':
      return 'md';
    case 'text/html':
      return 'html';
    case 'text/csv':
      return 'csv';
    case 'application/json':
      return 'json';
    case 'image/svg+xml':
      return 'svg';
    case 'application/vnd.curio.slides':
      return 'md';
    case 'application/vnd.excalidraw+json':
      return 'excalidraw';
    default:
      return 'txt';
  }
}

function markdownHtml(markdown: string): string {
  const rendered = marked.parse(markdown, { gfm: true, async: false }) as string;
  return rendered;
}

const PRINT_CSS = `
  @page { size: A4; margin: 18mm 16mm; }
  body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 11pt; line-height: 1.55; color: #111827; }
  h1, h2, h3 { line-height: 1.25; margin: 1.4em 0 0.5em; }
  h1 { font-size: 20pt; } h2 { font-size: 16pt; } h3 { font-size: 13pt; }
  code, pre { font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; font-size: 9.5pt; }
  pre { background: #f3f4f6; padding: 10px 12px; border-radius: 6px; white-space: pre-wrap; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid #d1d5db; padding: 4px 6px; text-align: left; font-size: 10pt; }
  blockquote { margin: 0.8em 0; padding-left: 12px; border-left: 3px solid #d1d5db; color: #4b5563; }
  img { max-width: 100%; }
  hr { border: none; border-top: 1px solid #d1d5db; margin: 1.2em 0; }
  .page-break { page-break-before: always; }
`;

function emptySvgFallback(title: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200"><rect width="100%" height="100%" fill="#ffffff"/><title>${escapeHtml(title || 'SVG')}</title></svg>`;
}

function pickHtmlEntry(artifact: ExportArtifactPayload): string {
  if (artifact.files && Object.keys(artifact.files).length > 0) {
    if (typeof artifact.files['index.html'] === 'string') return artifact.files['index.html'];
    if (typeof artifact.files['./index.html'] === 'string') return artifact.files['./index.html'];
    const htmlKey = Object.keys(artifact.files).find((key) => /\.html?$/i.test(key));
    if (htmlKey) return artifact.files[htmlKey] ?? '';
  }
  return artifact.content ?? '';
}

function inlineBundleCss(html: string, files: Record<string, string> | null): string {
  if (!files) return html;
  return html.replace(
    /<link\b([^>]*?)\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')([^>]*)>/gi,
    (full, before: string, dblHref: string | undefined, sglHref: string | undefined, after: string) => {
      const attrs = `${before} ${after}`;
      if (!/\brel\s*=\s*(?:"[^"]*stylesheet[^"]*"|'[^']*stylesheet[^']*'|stylesheet)/i.test(attrs)) {
        return full;
      }
      const href = (dblHref ?? sglHref ?? '').trim().replace(/^\.\//, '').split(/[?#]/)[0] ?? '';
      const css = files[href] ?? files[`./${href}`];
      if (typeof css !== 'string') return full;
      const safeCss = css.replace(/<\/style/gi, '<\\/style');
      return `<style>${safeCss}</style>`;
    },
  );
}

function renderHtmlArtifact(artifact: ExportArtifactPayload): string {
  const raw = inlineBundleCss(pickHtmlEntry(artifact), artifact.files);
  if (/^\s*(?:<!doctype\s+html|<html[\s>])/i.test(raw) || /<html[\s>]/i.test(raw)) {
    return ensureCharsetMeta(raw);
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(artifact.title)}</title><style>${PRINT_CSS}</style></head><body>${raw}</body></html>`;
}

/** Put head-only markup (a `<meta>` or `<style>`) inside `<head>`, creating one when missing. */
function insertInHead(html: string, snippet: string, position: 'start' | 'end' = 'start'): string {
  if (position === 'end' && /<\/head\s*>/i.test(html)) return html.replace(/<\/head\s*>/i, `${snippet}</head>`);
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (tag) => `${tag}${snippet}`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (tag) => `${tag}<head>${snippet}</head>`);
  return `${snippet}${html}`;
}

/** Chromium must decode the document as UTF-8 even when the snapshot carries no charset declaration. */
function ensureCharsetMeta(html: string): string {
  return /<meta[^>]+charset/i.test(html) ? html : insertInHead(html, '<meta charset="utf-8">');
}

/** Elements dropped with their children: each can execute script or load a nested document. */
const EXECUTABLE_ELEMENTS = new Set(['script', 'iframe', 'object']);

/**
 * Defense in depth for `javaScriptEnabled: false`: remove `<script>`, `<iframe>`, `<object>`,
 * `<embed>`, `<meta http-equiv="refresh">` and inline `on*` handlers from a rendered snapshot.
 * Comments, doctypes and text pass through untouched, and so does any tag without an `on*`
 * attribute (its original bytes are preserved).
 */
export function stripExecutableMarkup(html: string): string {
  const output: string[] = [];
  let index = 0;
  let skipDepth = 0;
  let skipName: string | null = null;
  while (index < html.length) {
    const open = html.indexOf('<', index);
    if (open === -1) {
      if (skipDepth === 0) output.push(html.slice(index));
      break;
    }
    if (open > index && skipDepth === 0) output.push(html.slice(index, open));
    // A script body is raw text, so `<!--` inside one hides nothing; elsewhere a comment may
    // legitimately contain markup-looking text that must not be treated as tags.
    const commentsAreMarkup = skipDepth === 0 || skipName !== 'script';
    if (commentsAreMarkup && html.startsWith('<!--', open)) {
      const close = html.indexOf('-->', open + 4);
      if (skipDepth === 0) output.push(html.slice(open, close === -1 ? html.length : close + 3));
      index = close === -1 ? html.length : close + 3;
      continue;
    }
    if (commentsAreMarkup && (html[open + 1] === '!' || html[open + 1] === '?')) {
      const close = html.indexOf('>', open);
      if (skipDepth === 0) output.push(html.slice(open, close === -1 ? html.length : close + 1));
      index = close === -1 ? html.length : close + 1;
      continue;
    }
    const close = findTagEnd(html, open);
    if (close === -1) {
      if (skipDepth === 0) output.push(html.slice(open));
      break;
    }
    const rawTag = html.slice(open, close + 1);
    index = close + 1;
    const match = rawTag.match(TAG_BODY_RE);
    if (!match) {
      if (skipDepth === 0) output.push(rawTag);
      continue;
    }
    const closing = Boolean(match[1]);
    const name = (match[2] ?? '').toLowerCase();
    const attributes = parseAttributes(match[3] ?? '');
    const selfClosing = Boolean(match[4]);

    if (skipDepth > 0) {
      if (name === skipName) {
        if (closing) skipDepth -= 1;
        else if (!selfClosing) skipDepth += 1;
        if (skipDepth === 0) skipName = null;
      }
      continue;
    }
    if (EXECUTABLE_ELEMENTS.has(name)) {
      if (!closing && !selfClosing) {
        skipDepth = 1;
        skipName = name;
      }
      continue;
    }
    if (name === 'embed') continue;
    if (
      name === 'meta' &&
      attributes.some((attribute) => attribute.name === 'http-equiv' && attribute.value.trim().toLowerCase() === 'refresh')
    ) {
      continue;
    }
    const kept = attributes.filter((attribute) => !attribute.name.startsWith('on'));
    if (kept.length === attributes.length) {
      output.push(rawTag);
    } else {
      output.push(
        `<${closing ? '/' : ''}${name}${kept.map((attribute) => ` ${attribute.raw}`).join('')}${selfClosing ? ' /' : ''}>`,
      );
    }
  }
  return output.join('');
}

const ASSET_MIME_RE = /^[\w.+-]+\/[\w.+-]+$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replace this artifact's clean uploaded assets with data URIs so exports render offline: the
 * REST asset route (`/api/v1/artifacts/<slug>/assets/<id>`) and the signed render route
 * (`/assets/<id>/<token>`), each with or without an origin, inside `src`/`href` attributes and
 * CSS `url(...)`. References missing from `assets` (pending or infected uploads, other
 * artifacts) are left alone and the no-network renderer blocks them.
 */
export function inlineExportAssets(
  html: string,
  assets: Record<string, ExportAssetPayload> | null | undefined,
  slug: string,
): string {
  if (!assets) return html;
  const assetUrl =
    String.raw`(?:https?:\/\/[^/\s"'<>()#?]+)?(?:\/api\/v1\/artifacts\/${escapeRegExp(slug)}\/assets\/([^/\s"'<>&;()#?]+)|\/assets\/([^/\s"'<>&;()#?]+)\/([^/\s"'<>&;()#?]+))(?:[?#][^\s"'<>()]*)?`;
  // Serialized DOM escapes quotes inside attributes as `&quot;`/`&#39;`, so accept those too.
  const reference = new RegExp(
    String.raw`(\b(?:src|href)\s*=\s*|\burl\(\s*)(["']|&(?:quot|#0?34|#0?39);)?(?:${assetUrl})`,
    'gi',
  );
  return html.replace(reference, (full, lead: string, quote: string | undefined, restId: string, renderId: string) => {
    const asset = assets[(restId ?? renderId ?? '').trim()];
    if (!asset || !ASSET_MIME_RE.test(asset.mime) || !BASE64_RE.test(asset.data_base64)) return full;
    const dataUri = `data:${asset.mime.toLowerCase()};base64,${asset.data_base64}`;
    const quoteToken = quote ?? '';
    if (/\(\s*$/.test(lead)) return `${lead}${quoteToken}${dataUri}`;
    // An unquoted attribute value cannot carry the `=` of base64 padding, so quote the data URI.
    return quoteToken ? `${lead}${quoteToken}${dataUri}` : `${lead}"${dataUri}"`;
  });
}

/** Build the HTML document Chromium prints for `format: "pdf"` and screenshots for `format: "png"`. */
export function exportHtml(artifact: ExportArtifactPayload): string {
  const rendered = artifact.rendered_html;
  const html = rendered?.trim() ? ensureCharsetMeta(stripExecutableMarkup(rendered)) : buildArtifactHtml(artifact);
  // Imported source retains the original slug. For source-derived visuals only, bind
  // relative image and CSS references to an owned, clean UUID before ordinary inlining.
  // Never retarget external URLs, bare text, or links into another artifact.
  const assets = artifact.assets;
  if (!assets || rendered?.trim()) return inlineExportAssets(html, assets, artifact.slug);
  const local = html.replace(
    /(\b(?:src\s*=\s*|url\(\s*)["']?)\/api\/v1\/artifacts\/[a-z0-9-]+\/assets\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?=["'\s)>])/gi,
    (full, lead: string, id: string) => Object.hasOwn(assets, id)
      ? lead + '/api/v1/artifacts/' + artifact.slug + '/assets/' + id
      : full,
  );
  return inlineExportAssets(local, assets, artifact.slug);
}

/** Source-derived HTML for artifacts without a rendered snapshot (Markdown, slides, HTML bundles, code). */
function buildArtifactHtml(artifact: ExportArtifactPayload): string {
  if (artifact.type === 'text/html') return renderHtmlArtifact(artifact);
  if (artifact.type === 'text/markdown' || artifact.type === 'application/vnd.curio.slides') {
    const body =
      artifact.type === 'application/vnd.curio.slides'
        ? splitSlides(artifact.content ?? '')
            .map((slide) => `<section class="page-break">${markdownHtml(slide.markdown)}</section>`)
            .join('\n')
        : markdownHtml(artifact.content ?? '');
    return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(artifact.title)}</title><style>${PRINT_CSS}</style></head><body>${body}</body></html>`;
  }
  const files = artifact.files && Object.keys(artifact.files).length > 0 ? artifact.files : null;
  const body = files
    ? Object.entries(files)
        .map(
          ([filename, source]) =>
            `<section><h2>${escapeHtml(filename)}</h2><pre>${escapeHtml(source)}</pre></section>`,
        )
        .join('\n')
    : `<pre>${escapeHtml(artifact.content ?? '')}</pre>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(artifact.title)}</title><style>${PRINT_CSS}</style></head><body><h1>${escapeHtml(artifact.title)}</h1>${body}</body></html>`;
}

/**
 * Give inlined images time to decode before the page is measured or captured: an `<img>` without
 * intrinsic dimensions only takes its space once decoded, which would otherwise truncate a
 * continuous PDF or a full-page PNG.
 */
async function settleImages(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const pending = Array.from(document.images)
      .filter((image) => !image.complete)
      .map((image) => image.decode().catch(() => undefined));
    await Promise.race([Promise.all(pending), new Promise((resolve) => setTimeout(resolve, 5_000))]);
  });
}

async function renderWithChromium<T>(
  artifact: ExportArtifactPayload,
  options: { timeoutMs?: number; signal?: AbortSignal; label: 'PDF' | 'PNG'; headHtml?: string },
  renderPage: (page: Page) => Promise<T>,
): Promise<T> {
  const rawTimeout = options.timeoutMs ?? Number(process.env.EXPORT_WORKER_TIMEOUT_MS ?? 30_000);
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(1_000, rawTimeout) : 30_000;
  if (options.signal?.aborted) {
    throw new Error('Export aborted before launch.');
  }
  const startedAt = Date.now();
  const format = options.label === 'PDF' ? 'pdf' : 'png';
  const sharedBrowser = chromium.launch === originalChromiumLaunch ? testChromiumBrowser : null;
  const usesSharedBrowser = sharedBrowser !== null;
  const browser = sharedBrowser ?? (await launchExportChromium());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  /** Close/retire the browser so a hung or crashed browser is never reused. */
  const closeBrowser = (): void => {
    if (usesSharedBrowser && testChromiumBrowser === browser) {
      testChromiumBrowser = null;
    }
    void browser.close().catch(() => undefined);
  };
  const abortAndClose = closeBrowser;
  options.signal?.addEventListener('abort', abortAndClose, { once: true });
  try {
    const work = (async (): Promise<T> => {
      context = await browser.newContext({
        javaScriptEnabled: false,
        viewport: { width: 1280, height: 800 },
      });
      // No-network: only inline/data documents are allowed to load.
      await context.route('**/*', (route) => {
        const url = route.request().url();
        if (/^(data:|about:|blob:)/.test(url)) return route.continue();
        return route.abort();
      });
      page = await context.newPage();
      // Chromium reports renderer crashes (typically OOM kills) here first; the page is unusable afterwards.
      page.on('crash', () => {
        if (page) crashedPages.add(page);
        // A shared browser that crashed is retired rather than handed to the next render.
        if (usesSharedBrowser) closeBrowser();
      });
      page.setDefaultTimeout(timeoutMs);
      const html = exportHtml(artifact);
      await page.setContent(options.headHtml ? insertInHead(html, options.headHtml, 'end') : html, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(timeoutMs, 10_000),
      });
      await settleImages(page);
      return await renderPage(page);
    })().catch((error: unknown): never => {
      const classified = classifyRenderError(error, page, format);
      if (usesSharedBrowser && classified instanceof RendererCrashedError) closeBrowser();
      throw classified;
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Reject before closing Chromium so the race settles on the typed timeout, not on the
        // "Target closed" error the close provokes.
        reject(new ExportTimeoutError(timeoutMs, Date.now() - startedAt));
        abortAndClose();
      }, timeoutMs);
      timer.unref?.();
    });

    const abortPromise = options.signal
      ? new Promise<never>((_, reject) => {
          options.signal!.addEventListener(
            'abort',
            () => {
              reject(new Error(`${options.label} export was aborted.`));
              abortAndClose();
            },
            { once: true },
          );
        })
      : null;

    return await Promise.race(abortPromise ? [work, timeoutPromise, abortPromise] : [work, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort', abortAndClose);
    if (context && typeof context.close === 'function') {
      await context.close().catch(() => undefined);
    }
    if (!usesSharedBrowser) await browser.close().catch(() => undefined);
  }
}

/** Desktop viewport width the worker renders at; visual pages are scaled down from it. */
const DESKTOP_WIDTH_PX = 1280;

/** Continuous page bounds in CSS pixels: the viewport size up to the PDF 200-inch height cap. */
const CONTINUOUS_MIN = { width: 1280, height: 800 } as const;
const CONTINUOUS_MAX = { width: 1920, height: 14_400 } as const;

/** Page width in CSS pixels for each paper size and orientation. */
const PAGE_WIDTH_PX: Record<PdfPageSize, { portrait: number; landscape: number }> = {
  A4: { portrait: 794, landscape: 1123 },
  Letter: { portrait: 816, landscape: 1056 },
};

export interface PdfLayoutPlan {
  /** React/HTML output (a rendered snapshot, or the HTML/React source fallback) that keeps its screen design. */
  isVisual: boolean;
  media: Exclude<PdfMediaMode, 'auto'>;
  layout: Exclude<PdfLayout, 'auto'>;
  pageSize: PdfPageSize;
  landscape: boolean;
}

/**
 * Resolve the effective layout. Explicit options win; otherwise visual artifacts get screen media
 * on a continuous desktop-width page and documents (Markdown, slides, code) get A4 print pagination.
 */
export function resolvePdfLayout(artifact: ExportArtifactPayload, pdf?: PdfExportOptions): PdfLayoutPlan {
  const isVisual =
    Boolean(artifact.rendered_html?.trim()) ||
    artifact.type === 'text/html' ||
    artifact.type === 'application/vnd.curio.react';
  return {
    isVisual,
    media: pdf?.media && pdf.media !== 'auto' ? pdf.media : isVisual ? 'screen' : 'print',
    layout: pdf?.layout && pdf.layout !== 'auto' ? pdf.layout : isVisual ? 'continuous' : 'paginated',
    pageSize: pdf?.page_size ?? 'A4',
    landscape: pdf?.orientation === 'landscape',
  };
}

/** CSS injected before printing: exact colours for visual output, then either one tall page or gentle page breaks. */
export function pdfFidelityCss(plan: PdfLayoutPlan): string {
  const rules: string[] = [];
  if (plan.media === 'screen' || plan.isVisual) {
    rules.push(
      '*, *::before, *::after { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; ' +
        'animation-duration: 0s !important; animation-delay: 0s !important; transition-duration: 0s !important; }',
    );
  }
  if (plan.layout === 'continuous') {
    rules.push('@page { margin: 0; }');
    rules.push('html, body { height: auto !important; min-height: 0 !important; overflow: visible !important; }');
  } else if (plan.isVisual) {
    rules.push(`@page { size: ${plan.pageSize} ${plan.landscape ? 'landscape' : 'portrait'}; margin: 8mm; }`);
    rules.push('figure, table, pre, blockquote { break-inside: avoid; }');
    rules.push('h1, h2, h3, h4 { break-after: avoid; }');
  }
  return rules.join('\n');
}

/** Laid-out document size in CSS pixels, clamped to the continuous page bounds. */
async function measureDocument(page: Page): Promise<{ width: number; height: number }> {
  // A mocked page may answer `evaluate` with nothing; the viewport size is then the best guess.
  const measured = (await page.evaluate(() => {
    const root = document.documentElement;
    const body = document.body;
    return {
      width: Math.max(root?.scrollWidth ?? 0, root?.clientWidth ?? 0, body?.scrollWidth ?? 0),
      height: Math.max(root?.scrollHeight ?? 0, root?.offsetHeight ?? 0, body?.scrollHeight ?? 0),
    };
  })) as { width: number; height: number } | undefined;
  const rawWidth = measured?.width;
  const rawHeight = measured?.height;
  const width = typeof rawWidth === 'number' && Number.isFinite(rawWidth) ? Math.ceil(rawWidth) : CONTINUOUS_MIN.width;
  const height = typeof rawHeight === 'number' && Number.isFinite(rawHeight) ? Math.ceil(rawHeight) : CONTINUOUS_MIN.height;
  return {
    width: Math.min(CONTINUOUS_MAX.width, Math.max(CONTINUOUS_MIN.width, width)),
    height: Math.min(CONTINUOUS_MAX.height, Math.max(CONTINUOUS_MIN.height, height)),
  };
}

/**
 * Markdown, HTML or a rendered snapshot → PDF in headless Chromium with external requests
 * aborted (EX-2). Visual output defaults to screen media on a continuous desktop-width page;
 * `layout: "paginated"` scales it onto A4/Letter instead.
 */
export async function convertPdf(
  artifact: ExportArtifactPayload,
  options: { timeoutMs?: number; signal?: AbortSignal; pdf?: PdfExportOptions } = {},
): Promise<ConversionOutput> {
  const plan = resolvePdfLayout(artifact, options.pdf);
  const buffer = await renderWithChromium(
    artifact,
    { ...options, label: 'PDF', headHtml: `<style data-curio-pdf-fidelity>${pdfFidelityCss(plan)}</style>` },
    async (page) => {
      await page.emulateMedia({ media: plan.media });
      if (plan.layout === 'continuous') {
        const size = await measureDocument(page);
        return await page.pdf({
          width: `${size.width}px`,
          height: `${size.height}px`,
          printBackground: true,
          margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' },
          preferCSSPageSize: false,
        });
      }
      if (plan.isVisual) {
        const pageWidth = PAGE_WIDTH_PX[plan.pageSize][plan.landscape ? 'landscape' : 'portrait'];
        const scale = Math.min(1, Math.max(0.1, (pageWidth - 48) / DESKTOP_WIDTH_PX));
        return await page.pdf({
          format: plan.pageSize,
          landscape: plan.landscape,
          scale,
          printBackground: true,
          margin: { top: '8mm', right: '8mm', bottom: '8mm', left: '8mm' },
        });
      }
      return await page.pdf({ format: plan.pageSize, landscape: plan.landscape, printBackground: true });
    },
  );
  return {
    filename: `${artifact.slug}-v${artifact.version}.pdf`,
    mime: EXPORT_MIME_TYPES.pdf,
    data: Buffer.from(buffer),
  };
}

interface Block {
  kind: 'heading' | 'paragraph' | 'code' | 'bullet' | 'ordered' | 'quote' | 'rule';
  level?: number;
  text: string;
}

/** Small block parser shared by the DOCX converter (no HTML round-trip). */
export function parseMarkdownBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let code: string[] | null = null;
  const flush = (): void => {
    if (paragraph.length > 0) {
      blocks.push({ kind: 'paragraph', text: paragraph.join(' ').trim() });
      paragraph = [];
    }
  };
  for (const line of lines) {
    if (code) {
      if (/^```/.test(line)) {
        blocks.push({ kind: 'code', text: code.join('\n') });
        code = null;
      } else {
        code.push(line);
      }
      continue;
    }
    if (/^```/.test(line)) {
      flush();
      code = [];
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flush();
      blocks.push({ kind: 'heading', level: (heading[1] ?? '#').length, text: (heading[2] ?? '').trim() });
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      flush();
      blocks.push({ kind: 'rule', text: '' });
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    if (bullet) {
      flush();
      blocks.push({ kind: 'bullet', text: (bullet[1] ?? '').trim() });
      continue;
    }
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ordered) {
      flush();
      blocks.push({ kind: 'ordered', text: (ordered[1] ?? '').trim() });
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flush();
      blocks.push({ kind: 'quote', text: line.replace(/^\s*>\s?/, '').trim() });
      continue;
    }
    if (line.trim().length === 0) {
      flush();
      continue;
    }
    paragraph.push(line.trim());
  }
  if (code) blocks.push({ kind: 'code', text: code.join('\n') });
  flush();
  return blocks;
}

/** Markdown → DOCX (docx). */
export async function convertDocx(artifact: ExportArtifactPayload): Promise<ConversionOutput> {
  const blocks = parseMarkdownBlocks(artifact.content ?? '');
  const children: Paragraph[] = [];
  for (const block of blocks) {
    if (block.kind === 'heading') {
      const heading =
        block.level === 1
          ? HeadingLevel.HEADING_1
          : block.level === 2
            ? HeadingLevel.HEADING_2
            : block.level === 3
              ? HeadingLevel.HEADING_3
              : HeadingLevel.HEADING_4;
      children.push(new Paragraph({ text: block.text, heading }));
    } else if (block.kind === 'code') {
      for (const line of block.text.split('\n')) {
        children.push(
          new Paragraph({
            children: [new TextRun({ text: line || ' ', font: 'Courier New', size: 18 })],
            spacing: { after: 0 },
          }),
        );
      }
    } else if (block.kind === 'bullet' || block.kind === 'ordered') {
      children.push(
        new Paragraph({
          text: block.text,
          ...(block.kind === 'bullet' ? { bullet: { level: 0 } } : {}),
          ...(block.kind === 'ordered' ? { numbering: { reference: 'ordered', level: 0 } } : {}),
        }),
      );
    } else if (block.kind === 'quote') {
      children.push(new Paragraph({ text: block.text, indent: { left: 480 }, style: 'Quote' }));
    } else if (block.kind === 'rule') {
      children.push(new Paragraph({ text: '—' , alignment: AlignmentType.CENTER }));
    } else {
      children.push(new Paragraph({ text: block.text }));
    }
  }
  if (children.length === 0) children.push(new Paragraph({ text: artifact.title }));
  const document = new Document({
    numbering: {
      config: [
        {
          reference: 'ordered',
          levels: [{ level: 0, format: 'decimal', text: '%1.', alignment: AlignmentType.START }],
        },
      ],
    },
    sections: [{ children }],
  });
  const buffer = await Packer.toBuffer(document);
  return {
    filename: `${artifact.slug}-v${artifact.version}.docx`,
    mime: EXPORT_MIME_TYPES.docx,
    data: Buffer.from(buffer),
  };
}

interface PptxSlideSpec {
  title: string;
  bodyMarkdown: string;
  notes: string | null;
}

function stripMarkdownInline(text: string): string {
  const codeSpans: string[] = [];
  let out = text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(`+)([\s\S]*?)\1/g, (_match, _ticks: string, inner: string) => {
      const idx = codeSpans.length;
      codeSpans.push(inner);
      return `\uE000CODE${idx}\uE001`;
    })
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');

  for (let pass = 0; pass < 3; pass += 1) {
    const next = out
      .replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1')
      .replace(/___([^_\n]+)___/g, '$1')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/__([^_\n]+)__/g, '$1')
      .replace(/\*([^*\n]+)\*/g, '$1')
      .replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, '$1$2')
      .replace(/~~([^~\n]+)~~/g, '$1');
    if (next === out) break;
    out = next;
  }

  out = out
    .replace(/\\([\\`*_{}[\]()#+\-.!>~])/g, '$1')
    .replace(/\uE000CODE(\d+)\uE001/g, (_match, rawIdx: string) => codeSpans[Number(rawIdx)] ?? '');
  return out.trim();
}

function toggleFence(line: string, currentFence: string | null): string | null {
  const match = line.match(/^\s*(```+|~~~+)/);
  if (!match) return currentFence;
  const marker = match[1]![0]!;
  if (!currentFence) return marker;
  return currentFence === marker ? null : currentFence;
}

function splitMarkdownSlides(markdown: string, fallbackTitle: string): PptxSlideSpec[] {
  const defaultTitle = stripMarkdownInline(fallbackTitle) || 'Slide';
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const slides: PptxSlideSpec[] = [];
  let currentTitle: string | null = null;
  let buffer: string[] = [];
  let fence: string | null = null;

  const flushCurrent = (): void => {
    const body = buffer.join('\n').trim();
    if (currentTitle !== null || body.length > 0) {
      slides.push({ title: currentTitle || defaultTitle, bodyMarkdown: body, notes: null });
    }
    buffer = [];
  };

  for (const line of lines) {
    const nextFence = toggleFence(line, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      buffer.push(line);
      continue;
    }
    const heading = !fence ? line.match(/^#{1,2}\s+(.*)$/) : null;
    if (heading) {
      flushCurrent();
      currentTitle = stripMarkdownInline((heading[1] ?? '').replace(/\s+#+\s*$/, '').trim());
      continue;
    }
    buffer.push(line);
  }
  flushCurrent();

  return slides.length > 0 ? slides : [{ title: defaultTitle, bodyMarkdown: '', notes: null }];
}

function blockToPptxRuns(block: Block): PptxGenJS.TextProps[] {
  switch (block.kind) {
    case 'rule':
      return [];
    case 'code':
      return block.text.split('\n').map((codeLine) => ({
        text: codeLine || ' ',
        options: { fontFace: 'Courier New', fontSize: 14, breakLine: true },
      }));
    case 'heading': {
      const text = stripMarkdownInline(block.text.replace(/\s+#+\s*$/, ''));
      return text ? [{ text, options: { bold: true, fontSize: 20, breakLine: true } }] : [];
    }
    case 'bullet': {
      const text = stripMarkdownInline(block.text);
      return text ? [{ text, options: { bullet: true, breakLine: true } }] : [];
    }
    case 'ordered': {
      const text = stripMarkdownInline(block.text);
      return text ? [{ text, options: { bullet: { type: 'number' }, breakLine: true } }] : [];
    }
    case 'quote': {
      const text = stripMarkdownInline(block.text);
      return text ? [{ text, options: { italic: true, breakLine: true } }] : [];
    }
    default: {
      const text = stripMarkdownInline(block.text);
      return text ? [{ text, options: { breakLine: true } }] : [];
    }
  }
}

function blocksToPptxRuns(bodyMarkdown: string): PptxGenJS.TextProps[] {
  return parseMarkdownBlocks(bodyMarkdown).flatMap(blockToPptxRuns);
}

/** Markdown or Markdown slides → PPTX with heading/slide splits and speaker notes (EX-2). */
export async function convertPptx(artifact: ExportArtifactPayload): Promise<ConversionOutput> {
  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  const slideSpecs: PptxSlideSpec[] =
    artifact.type === 'text/markdown'
      ? splitMarkdownSlides(artifact.content ?? '', artifact.title)
      : splitSlides(artifact.content ?? '').map((slide) => {
          const lines = slide.markdown.split('\n');
          const titleLine = lines.find((line) => /^#{1,3}\s+/.test(line));
          const title = titleLine
            ? stripMarkdownInline(titleLine.replace(/^#{1,3}\s+/, '').replace(/\s+#+\s*$/, ''))
            : stripMarkdownInline(artifact.title);
          const bodyMarkdown = lines
            .filter((line) => line !== titleLine)
            .join('\n')
            .trim();
          return { title: title || artifact.title, bodyMarkdown, notes: slide.notes };
        });

  for (const slide of slideSpecs) {
    const presentation = deck.addSlide();
    presentation.addText(slide.title, { x: 0.6, y: 0.5, w: 12, h: 1, fontSize: 30, bold: true });
    const runs = blocksToPptxRuns(slide.bodyMarkdown);
    if (runs.length > 0) {
      presentation.addText(runs, { x: 0.6, y: 1.6, w: 12, h: 4.6, fontSize: 18, valign: 'top' });
    }
    if (slide.notes) presentation.addNotes(slide.notes);
  }
  const data = (await deck.write({ outputType: 'nodebuffer' })) as Buffer;
  return {
    filename: `${artifact.slug}-v${artifact.version}.pptx`,
    mime: EXPORT_MIME_TYPES.pptx,
    data: Buffer.from(data),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonScalar(value: unknown): value is string | number | boolean | null | undefined {
  return (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function parseTabularJsonRows(content: string): { headers: string[]; rows: (string | number | boolean)[][] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new UnsupportedExportError(
      'Unsupported: XLSX export for JSON requires a non-empty array of flat objects (invalid JSON).',
    );
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new UnsupportedExportError(
      'Unsupported: XLSX export for JSON requires a non-empty array of flat objects.',
    );
  }

  const headers: string[] = [];
  const seen = new Set<string>();
  for (const element of parsed) {
    if (!isPlainObject(element)) {
      throw new UnsupportedExportError(
        'Unsupported: XLSX export for JSON requires a non-empty array of flat objects.',
      );
    }
    for (const [key, value] of Object.entries(element)) {
      if (!isJsonScalar(value)) {
        throw new UnsupportedExportError(
          'Unsupported: XLSX export for JSON requires a non-empty array of flat objects (nested objects and arrays are not supported).',
        );
      }
      if (!seen.has(key)) {
        seen.add(key);
        headers.push(key);
      }
    }
  }

  if (headers.length === 0) {
    throw new UnsupportedExportError(
      'Unsupported: XLSX export for JSON requires a non-empty array of flat objects with at least one key.',
    );
  }

  const rows: (string | number | boolean)[][] = parsed.map((element) => {
    const record = element as Record<string, string | number | boolean | null | undefined>;
    return headers.map((header) => {
      const value = record[header];
      if (value === null || value === undefined) return '';
      if (typeof value === 'string') return neutralizeSpreadsheetValue(value);
      return value;
    });
  });

  return { headers, rows };
}

/** CSV or tabular JSON array → XLSX with formula-injection neutralization on every cell (EX-2). */
export async function convertXlsx(artifact: ExportArtifactPayload): Promise<ConversionOutput> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Data');
  if (artifact.type === 'application/json') {
    const { headers, rows } = parseTabularJsonRows(artifact.content ?? '');
    sheet.addRow(headers.map((header) => neutralizeSpreadsheetValue(header)));
    for (const row of rows) {
      sheet.addRow(row);
    }
    for (let col = 1; col <= headers.length; col += 1) {
      sheet.getColumn(col).width = col === 1 ? 28 : 20;
    }
  } else {
    for (const row of parseCsvRows(artifact.content ?? '')) {
      sheet.addRow(row.map((cell) => neutralizeSpreadsheetValue(cell)));
    }
    sheet.getColumn(1).width = 28;
  }
  const buffer = await workbook.xlsx.writeBuffer();
  return {
    filename: `${artifact.slug}-v${artifact.version}.xlsx`,
    mime: EXPORT_MIME_TYPES.xlsx,
    data: Buffer.from(buffer),
  };
}

interface ExcalidrawElement {
  id?: string;
  type?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  strokeColor?: string;
  backgroundColor?: string;
  strokeWidth?: number;
  opacity?: number;
  text?: string;
  fontSize?: number;
  points?: [number, number][];
  angle?: number;
  isDeleted?: boolean;
}

const MAX_SVG_DIMENSION = 4096;

function finiteNumber(value: unknown, fallback: number, min = -100_000, max = 100_000): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

const SVG_DROPPED_ELEMENTS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'base',
  'link',
  'meta',
  'handler',
  'listener',
  'annotation-xml',
  'set',
  'animate',
]);

const SVG_URL_ATTRIBUTES = new Set([
  'href',
  'xlink:href',
  'src',
  'srcset',
  'xlink:show',
  'action',
  'formaction',
  'poster',
  'background',
  'data',
  'codebase',
]);

function isDangerousSvgAttr(name: string, value: string): boolean {
  if (name.startsWith('on')) return true;
  if (/url\s*\(\s*['"]?\s*(javascript|vbscript|data)\s*:/i.test(value)) return true;
  if (/url\s*\(\s*['"]?\s*(?:https?:|\/\/)/i.test(value)) return true;
  if (name === 'style') return false;
  if (SVG_URL_ATTRIBUTES.has(name)) {
    if (/^\s*(javascript|vbscript|data)\s*:/i.test(value)) return true;
    return !value.trim().startsWith('#');
  }
  if (name === 'target') return value === '_top' || value === '_parent';
  return false;
}

function parseSvgDimensionAttr(raw: string): number | null {
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function isZeroSvgDimension(raw: string): boolean {
  return /^0+(?:\.0+)?(?:px|%)?$/i.test(raw.trim());
}

function safeSvgDimension(candidate: number | null | undefined, fallback: number): number {
  return candidate && candidate > 0 ? Math.min(MAX_SVG_DIMENSION, Math.round(candidate)) : fallback;
}

function normalizeSvgRootAttrs(attrs: HtmlAttribute[]): void {
  const widthIdx = attrs.findIndex((a) => a.name === 'width');
  const heightIdx = attrs.findIndex((a) => a.name === 'height');
  const viewBoxIdx = attrs.findIndex((a) => a.name === 'viewbox');
  const vb = viewBoxIdx >= 0 ? parseSvgViewBox(attrs[viewBoxIdx]!.value) : null;
  let w = widthIdx >= 0 ? parseSvgDimensionAttr(attrs[widthIdx]!.value) : null;
  let h = heightIdx >= 0 ? parseSvgDimensionAttr(attrs[heightIdx]!.value) : null;

  if (widthIdx >= 0 && isZeroSvgDimension(attrs[widthIdx]!.value)) {
    w = safeSvgDimension(vb?.width, 320);
    attrs[widthIdx] = { name: 'width', value: String(w), raw: `width="${w}"` };
  }
  if (heightIdx >= 0 && isZeroSvgDimension(attrs[heightIdx]!.value)) {
    h = safeSvgDimension(vb?.height, 200);
    attrs[heightIdx] = { name: 'height', value: String(h), raw: `height="${h}"` };
  }
  if (viewBoxIdx >= 0 && vb && (vb.width <= 0 || vb.height <= 0)) {
    const safeW = safeSvgDimension(w, 320);
    const safeH = safeSvgDimension(h, 200);
    attrs[viewBoxIdx] = {
      name: 'viewbox',
      value: `0 0 ${safeW} ${safeH}`,
      raw: `viewBox="0 0 ${safeW} ${safeH}"`,
    };
  }
  if ((w !== null && w > MAX_SVG_DIMENSION) || (h !== null && h > MAX_SVG_DIMENSION)) {
    const scale = MAX_SVG_DIMENSION / Math.max(w ?? 0, h ?? 0);
    if (widthIdx >= 0 && w !== null) {
      const cappedW = Math.max(1, Math.round(w * scale));
      attrs[widthIdx] = { name: 'width', value: String(cappedW), raw: `width="${cappedW}"` };
    }
    if (heightIdx >= 0 && h !== null) {
      const cappedH = Math.max(1, Math.round(h * scale));
      attrs[heightIdx] = { name: 'height', value: String(cappedH), raw: `height="${cappedH}"` };
    }
  }
}

function parseSvgViewBox(raw: string): { width: number; height: number } | null {
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return { width: parts[2]!, height: parts[3]! };
}

/** One attribute of a start tag: lowercased name, decoded value, and the exact source text. */
interface HtmlAttribute {
  name: string;
  value: string;
  raw: string;
}

const TAG_BODY_RE = /^<\s*(\/)?\s*([A-Za-z][A-Za-z0-9:._-]*)([\s\S]*?)(\/)?>$/;
const ATTRIBUTE_RE = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

/** Find the `>` that closes the tag opened at `start`, ignoring `>` inside quoted attribute values. */
function findTagEnd(source: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>') return i;
  }
  return -1;
}

/** Split a start tag's attribute text into name/value pairs (double-quoted, single-quoted, or bare). */
function parseAttributes(raw: string): HtmlAttribute[] {
  const attributes: HtmlAttribute[] = [];
  let match = ATTRIBUTE_RE.exec(raw);
  while (match) {
    attributes.push({
      name: (match[1] ?? '').toLowerCase(),
      value: match[2] ?? match[3] ?? match[4] ?? '',
      raw: match[0],
    });
    match = ATTRIBUTE_RE.exec(raw);
  }
  return attributes;
}

/** Sanitize SVG input and cap root dimensions before handing to sharp/librsvg (EX-2). */
export function sanitizeSvgForExport(input: string): string {
  const output: string[] = [];
  const lower = input.toLowerCase();
  let i = 0;
  let skipDepth = 0;
  let skipName: string | null = null;

  while (i < input.length) {
    const lt = input.indexOf('<', i);
    if (lt === -1) {
      if (skipDepth === 0) output.push(input.slice(i));
      break;
    }
    if (lt > i && skipDepth === 0) output.push(input.slice(i, lt));
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      i = end === -1 ? input.length : end + 3;
      continue;
    }
    if (lower.startsWith('<![cdata[', lt)) {
      const end = lower.indexOf(']]>', lt + 9);
      if (skipDepth === 0) output.push(input.slice(lt + 9, end === -1 ? input.length : end));
      i = end === -1 ? input.length : end + 3;
      continue;
    }
    if (lower.startsWith('<!', lt) || lower.startsWith('<?', lt)) {
      const end = input.indexOf('>', lt);
      i = end === -1 ? input.length : end + 1;
      continue;
    }
    const end = findTagEnd(input, lt);
    if (end === -1) {
      if (skipDepth === 0) output.push(input.slice(lt));
      break;
    }
    const rawTag = input.slice(lt, end + 1);
    i = end + 1;
    const match = rawTag.match(TAG_BODY_RE);
    if (!match) continue;
    const closing = Boolean(match[1]);
    const name = (match[2] ?? '').toLowerCase();
    const attrsRaw = match[3] ?? '';
    const selfClosing = Boolean(match[4]);

    if (skipDepth > 0) {
      if (name === skipName && !closing && !selfClosing) skipDepth += 1;
      if (name === skipName && closing) skipDepth -= 1;
      if (skipDepth === 0) skipName = null;
      continue;
    }
    if (SVG_DROPPED_ELEMENTS.has(name)) {
      if (!closing && !selfClosing) {
        skipDepth = 1;
        skipName = name;
      }
      continue;
    }
    if (closing) {
      output.push(`</${name}>`);
      continue;
    }

    const attrs: HtmlAttribute[] = [];
    for (const attribute of parseAttributes(attrsRaw)) {
      if (!isDangerousSvgAttr(attribute.name, attribute.value)) {
        attrs.push(attribute);
      }
    }

    if (name === 'svg') {
      normalizeSvgRootAttrs(attrs);
    }

    const attrText = attrs.length > 0 ? ` ${attrs.map((a) => a.raw).join(' ')}` : '';
    output.push(`<${name}${attrText}${selfClosing ? ' /' : ''}>`);
  }

  let svg = output.join('').replace(/<\s*script[\s\S]*?<\s*\/\s*script\s*>/gi, '');
  svg = svg.replace(/<\s*script[^>]*>/gi, '');
  if (!/<svg[\s>]/i.test(svg)) {
    throw new Error('SVG export input has no <svg> root element.');
  }
  return svg;
}

/** Render a subset of Excalidraw elements to SVG for PNG export (EX-2). */
export function excalidrawToSvg(content: string, title: string): string {
  let elements: ExcalidrawElement[] = [];
  try {
    const parsed = JSON.parse(content) as { elements?: ExcalidrawElement[] };
    elements = Array.isArray(parsed.elements) ? parsed.elements.filter((element) => element.isDeleted !== true) : [];
  } catch {
    elements = [];
  }
  const padding = 24;
  const rawWidth = Math.max(
    320,
    ...elements.map(
      (element) => finiteNumber(element.x, 0, 0) + finiteNumber(element.width, 0, 0) + padding * 2,
    ),
  );
  const rawHeight = Math.max(
    200,
    ...elements.map(
      (element) => finiteNumber(element.y, 0, 0) + finiteNumber(element.height, 0, 0) + padding * 2,
    ),
  );
  const width = Math.min(MAX_SVG_DIMENSION, Math.max(320, Math.round(rawWidth)));
  const height = Math.min(MAX_SVG_DIMENSION, Math.max(200, Math.round(rawHeight)));

  const shapes = elements.map((element) => {
    const x = finiteNumber(element.x, 0);
    const y = finiteNumber(element.y, 0);
    const w = finiteNumber(element.width, 0, 0, MAX_SVG_DIMENSION);
    const h = finiteNumber(element.height, 0, 0, MAX_SVG_DIMENSION);
    const stroke = typeof element.strokeColor === 'string' ? element.strokeColor : '#1e1e1e';
    const fill =
      typeof element.backgroundColor === 'string' && element.backgroundColor !== 'transparent'
        ? element.backgroundColor
        : 'none';
    const strokeWidth = finiteNumber(element.strokeWidth, 2, 0, 100);
    const opacity = finiteNumber(element.opacity, 100, 0, 100) / 100;
    const fontSize = finiteNumber(element.fontSize, 20, 1, 512);
    const common = `stroke="${escapeHtml(stroke)}" stroke-width="${strokeWidth}" fill="${escapeHtml(fill)}" opacity="${opacity}"`;
    switch (element.type) {
      case 'rectangle':
        return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" ${common}/>`;
      case 'ellipse':
        return `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" ${common}/>`;
      case 'diamond':
        return `<polygon points="${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}" ${common}/>`;
      case 'line':
      case 'arrow': {
        const rawPoints = Array.isArray(element.points)
          ? element.points
          : [
              [0, 0],
              [w, h],
            ];
        const points = rawPoints
          .filter((pair): pair is [number, number] => Array.isArray(pair) && pair.length >= 2)
          .map(([px, py]) => `${x + finiteNumber(px, 0)},${y + finiteNumber(py, 0)}`)
          .join(' ');
        if (!points) return '';
        return `<polyline points="${points}" fill="none" ${common}/>`;
      }
      case 'text':
        return `<text x="${x}" y="${y + fontSize}" font-family="ui-sans-serif, system-ui, sans-serif" font-size="${fontSize}" fill="${escapeHtml(stroke)}" opacity="${opacity}">${escapeHtml(typeof element.text === 'string' ? element.text : '')}</text>`;
      default:
        return '';
    }
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" fill="#ffffff"/>
  <title>${escapeHtml(title)}</title>
  ${shapes.join('\n  ')}
</svg>`;
}

const PNG_SHARP_TYPES = new Set(['image/svg+xml', 'application/vnd.excalidraw+json']);

function assertPngMagic(buffer: Buffer): void {
  if (
    buffer.byteLength < 8 ||
    buffer[0] !== 0x89 ||
    buffer[1] !== 0x50 ||
    buffer[2] !== 0x4e ||
    buffer[3] !== 0x47
  ) {
    throw new Error('PNG export did not produce a valid PNG image.');
  }
}

async function rasterizeSvgToPng(svg: string, title: string): Promise<Buffer> {
  try {
    const data = Buffer.from(
      await sharp(Buffer.from(svg), {
        limitInputPixels: MAX_SVG_DIMENSION * MAX_SVG_DIMENSION,
      })
        .resize({ width: 1600, withoutEnlargement: true })
        .png()
        .toBuffer(),
    );
    assertPngMagic(data);
    return data;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/input buffer is empty|bad dimensions|unsupported image format/i.test(message)) {
      const fallback = Buffer.from(
        await sharp(Buffer.from(emptySvgFallback(title)), {
          limitInputPixels: MAX_SVG_DIMENSION * MAX_SVG_DIMENSION,
        })
          .resize({ width: 1600, withoutEnlargement: true })
          .png()
          .toBuffer(),
      );
      assertPngMagic(fallback);
      return fallback;
    }
    throw error;
  }
}

/**
 * Excalidraw scene / sanitized SVG → PNG via sharp; all HTML-renderable types → PNG via
 * headless Chromium screenshot with the same no-network isolation as PDF export (EX-2).
 */
export async function convertPng(
  artifact: ExportArtifactPayload,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ConversionOutput> {
  if (PNG_SHARP_TYPES.has(artifact.type)) {
    const rawSvg =
      artifact.type === 'application/vnd.excalidraw+json'
        ? excalidrawToSvg(artifact.content ?? '', artifact.title)
        : (artifact.content?.trim() ? artifact.content : artifact.files?.['index.svg']) ?? '';
    const svg = sanitizeSvgForExport(rawSvg.trim().length > 0 ? rawSvg : emptySvgFallback(artifact.title));
    const data = await rasterizeSvgToPng(svg, artifact.title);
    return {
      filename: `${artifact.slug}-v${artifact.version}.png`,
      mime: EXPORT_MIME_TYPES.png,
      data,
    };
  }

  const screenshot = await renderWithChromium(artifact, { ...options, label: 'PNG' }, async (page) => {
    await page.evaluate(() => {
      if (document.documentElement && document.documentElement.scrollHeight === 0) {
        document.documentElement.style.minHeight = '1px';
      }
      if (document.body) {
        if (getComputedStyle(document.body).maxHeight === '0px') {
          document.body.style.maxHeight = 'none';
        }
        if (document.body.scrollHeight === 0) {
          document.body.style.minHeight = '1px';
        }
      }
    });
    try {
      const full = Buffer.from(await page.screenshot({ type: 'png', fullPage: true }));
      if (full.byteLength > 0) return full;
    } catch (error) {
      // Never screenshot a crashed, closed, or un-renderable page again (PERF-2): surface the typed failure.
      const failure = classifyRenderError(error, page, 'png');
      if (failure !== error || page.isClosed()) throw failure;
      // Fall back to a viewport screenshot when fullPage fails on a zero-height or degenerate layout.
    }
    return Buffer.from(await page.screenshot({ type: 'png', fullPage: false }));
  });
  const data = Buffer.from(screenshot);
  assertPngMagic(data);
  return {
    filename: `${artifact.slug}-v${artifact.version}.png`,
    mime: EXPORT_MIME_TYPES.png,
    data,
  };
}

/** Fixed safe relative paths inside export archives (EX-2). */
export function exportEntryPath(artifact: ExportArtifactPayload, prefix = ''): string {
  return safeExportPath([
    ...(prefix ? [prefix] : []),
    artifact.slug,
    `v${artifact.version}`,
    `content.${extensionFor(artifact)}`,
  ]);
}

export function artifactFiles(artifact: ExportArtifactPayload): { path: string; data: string }[] {
  if (!artifact.files) return [];
  return Object.entries(artifact.files).map(([file, value]) => ({
    path: safeExportPath([artifact.slug, `v${artifact.version}`, 'files', file]),
    data: value,
  }));
}

function uniqueZipPath(candidate: string, used: Set<string>): string {
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  const slash = candidate.lastIndexOf('/');
  const dir = slash >= 0 ? candidate.slice(0, slash + 1) : '';
  const base = slash >= 0 ? candidate.slice(slash + 1) : candidate;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  let counter = 2;
  while (true) {
    const next = `${dir}${stem}-${counter}${ext}`;
    if (!used.has(next)) {
      used.add(next);
      return next;
    }
    counter += 1;
  }
}

/** ZIP archive for one artifact or a bulk export (fixed paths, no traversal). */
export async function convertZip(job: ExportJob): Promise<ConversionOutput> {
  const zip = new JSZip();
  const bulk = job.options?.bulk === true || job.artifacts.length > 1;
  const root = bulk ? safeExportPath(['curio-export']) : '';
  const usedPaths = new Set<string>();
  for (const artifact of job.artifacts) {
    zip.file(uniqueZipPath(exportEntryPath(artifact, root), usedPaths), artifact.content ?? '');
    for (const file of artifactFiles(artifact)) {
      zip.file(uniqueZipPath(safeExportPath([root, file.path]), usedPaths), file.data);
    }
  }
  const data = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return {
    filename: bulk ? 'curio-export.zip' : `${job.artifacts[0]?.slug ?? 'artifact'}-v${job.artifacts[0]?.version ?? 1}.zip`,
    mime: EXPORT_MIME_TYPES.zip,
    data: Buffer.from(data),
  };
}

/** Dispatch one job to its converter. */
export async function convert(
  job: ExportJob,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ConversionOutput> {
  const artifact = job.artifacts[0];
  switch (job.format) {
    case 'pdf':
      if (!artifact) throw new Error('pdf export needs an artifact');
      return convertPdf(artifact, { ...options, pdf: job.options?.pdf });
    case 'docx':
      if (!artifact) throw new Error('docx export needs an artifact');
      return convertDocx(artifact);
    case 'pptx':
      if (!artifact) throw new Error('pptx export needs an artifact');
      return convertPptx(artifact);
    case 'xlsx':
      if (!artifact) throw new Error('xlsx export needs an artifact');
      return convertXlsx(artifact);
    case 'png':
      if (!artifact) throw new Error('png export needs an artifact');
      return convertPng(artifact, options);
    case 'zip':
      return convertZip(job);
    default:
      throw new Error(`Unsupported export format "${String(job.format)}"`);
  }
}

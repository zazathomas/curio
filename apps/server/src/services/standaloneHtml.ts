/**
 * Standalone offline HTML export (EX-2, RD-2).
 *
 * The server assembles one self-contained document per artifact without executing any
 * artifact code: React apps ship as an import map of `data:` module URLs plus the compiled
 * bundle, HTML bundles get their stylesheet and script files inlined, and every other type
 * becomes a styled static page. Only `clean` uploaded assets are inlined and every document
 * carries a strict offline CSP so nothing is loaded from the network.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import markdownit from 'markdown-it';
import { MIME, VENDOR_IMPORT_MAP, splitSlides, type ExportAssetPayload } from '@curio/shared';
import type { ArtifactVersion } from '../db/types.js';
import { ServiceError } from './errors.js';
import { sanitizeSvg } from './sanitize.js';

/** Strict offline policy for every standalone export: inline and `data:` sources only. */
export const STANDALONE_HTML_CSP =
  "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none';";

/** Import-map specifier that resolves to the artifact's compiled module. */
export const STANDALONE_APP_SPECIFIER = '@curio/standalone-app';

/** React specifiers every standalone React document needs, whatever the bundle imports. */
const REACT_CORE_SPECIFIERS = ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'] as const;

const VENDOR_PREFIX = '/vendor/';
const TAILWIND_FILE = 'tailwind-browser.js';
const KATEX_CSS_FILE = 'katex.min.css';
const XYFLOW_CSS_FILE = 'xyflow.css';

const markdown = markdownit('default', { html: false });

/* ----------------------------- helpers ----------------------------- */

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtmlAttribute(value: string): string {
  return escapeHtmlText(value).replace(/"/g, '&quot;');
}

function decodeNumericEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

/** Inline `<script>` bodies cannot contain a literal close tag; `<\/script` is equivalent JS. */
function inlineScript(source: string): string {
  return source.replace(/<\/script/gi, '<\\/script');
}

function inlineStyle(source: string): string {
  return source.replace(/<\/style/gi, '<\\/style');
}

function dataUri(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

function scriptDataUri(source: string): string {
  return `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
}

/**
 * Bundle-relative path under `VENDOR_DIR`, or `null` when the reference could escape it.
 * Every segment must be a plain file name, so `..`, separators and URL schemes never pass.
 */
function vendorRelativePath(reference: string): string | null {
  const relative = reference.startsWith(VENDOR_PREFIX) ? reference.slice(VENDOR_PREFIX.length) : reference;
  if (relative.length === 0) return null;
  const segments = relative.split('/');
  if (!segments.every((segment) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment))) return null;
  return segments.join('/');
}

/** Reads files from the vendor bundle with strict path containment and per-export caching. */
class VendorReader {
  private readonly cache = new Map<string, Buffer | null>();

  constructor(private readonly root: string) {}

  async read(vendorPath: string): Promise<Buffer | null> {
    const relative = vendorRelativePath(vendorPath);
    if (!relative) return null;
    const cached = this.cache.get(relative);
    if (cached !== undefined) return cached;
    const root = path.resolve(this.root);
    const target = path.resolve(root, relative);
    let bytes: Buffer | null = null;
    if (target.startsWith(root + path.sep)) {
      try {
        bytes = await readFile(target);
      } catch {
        bytes = null;
      }
    }
    this.cache.set(relative, bytes);
    return bytes;
  }

  /** A file the export cannot work without: name it and the fix instead of shipping a broken page. */
  async require(vendorPath: string): Promise<Buffer> {
    const bytes = await this.read(vendorPath);
    if (!bytes) {
      const file = vendorRelativePath(vendorPath) ?? vendorPath;
      throw new ServiceError(
        503,
        'vendor_unavailable',
        `Standalone HTML export needs the vendored file "${file}", which is missing from the server's vendor bundle (VENDOR_DIR). Run pnpm build:vendor and retry.`,
        { file },
      );
    }
    return bytes;
  }
}

/**
 * Bare specifiers a compiled module imports at runtime: static, re-export, side-effect and
 * dynamic forms. Over-matching text inside literals only adds an unused import-map entry.
 */
export function scanImportedSpecifiers(js: string): string[] {
  const found = new Set<string>();
  const patterns = [/\bfrom\s*["']([^"'\n]+)["']/g, /\bimport\s*["']([^"'\n]+)["']/g, /\bimport\s*\(\s*["']([^"'\n]+)["']/g];
  for (const pattern of patterns) {
    for (const match of js.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier) found.add(specifier);
    }
  }
  return [...found];
}

/**
 * Asset URLs as the web editor writes them (`/api/v1/artifacts/<slug>/assets/<id>`) and as
 * the sandbox receives them signed (`/assets/<id>/<token>` on RENDER_ORIGIN,
 * `/api/v1/render/assets/<id>/<token>` on BASE_URL). Each form may carry an origin.
 */
const ASSET_URL =
  /(?:https?:\/\/[A-Za-z0-9.-]+(?::\d+)?)?\/api\/v1\/artifacts\/[^/"'\s)\\]+\/assets\/([A-Za-z0-9_-]+)(?:\/[^"'\s)\\]*)?|(?:https?:\/\/[A-Za-z0-9.-]+(?::\d+)?)?\/(?:api\/v1\/render\/)?assets\/([A-Za-z0-9_-]+)\/[A-Za-z0-9_.-]+(?:\/[^"'\s)\\]*)?/g;

/** Replace clean asset URLs (HTML attributes and CSS `url()`) with `data:` URIs; unknown ids are left untouched. */
export function inlineAssetUrls(html: string, assets: Record<string, ExportAssetPayload> | null | undefined): string {
  if (!assets || Object.keys(assets).length === 0) return html;
  return html.replace(ASSET_URL, (match, restId: string | undefined, signedId: string | undefined) => {
    const id = restId ?? signedId;
    const asset = id && Object.hasOwn(assets, id) ? assets[id] : undefined;
    return asset ? dataUri(asset.mime, Buffer.from(asset.data_base64, 'base64')) : match;
  });
}

/* ------------------- rendered snapshot sanitization ------------------- */

const STRIPPED_ELEMENTS = new Set(['script', 'iframe', 'object', 'embed']);
/** Stripped elements that are void: they never have a closing tag, so only the tag itself goes. */
const VOID_ELEMENTS = new Set(['embed']);
const RAW_TEXT_ELEMENTS = new Set(['style', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'noscript']);
const URL_ATTRIBUTES = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'poster', 'background', 'data']);
const SCRIPT_URL = /^\s*(?:javascript|vbscript)\s*:/i;
const ATTRIBUTE_PATTERN = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

interface TagToken {
  name: string;
  attributes: string;
  raw: string;
  closing: boolean;
  selfClosing: boolean;
  /** Index just past the closing `>`. */
  end: number;
}

/** Read one tag starting at `<`; quotes inside attribute values never terminate it. */
function readTag(html: string, start: number): TagToken | null {
  let quote: string | null = null;
  let end = -1;
  for (let i = start + 1; i < html.length; i += 1) {
    const character = html[i];
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '>') {
      end = i;
      break;
    }
  }
  if (end === -1) return null;
  const raw = html.slice(start, end + 1);
  const match = raw.match(/^<\s*(\/)?\s*([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*?)(\/)?>$/);
  if (!match) return null;
  return {
    name: (match[2] ?? '').toLowerCase(),
    attributes: match[3] ?? '',
    raw,
    closing: Boolean(match[1]),
    selfClosing: Boolean(match[4]),
    end: end + 1,
  };
}

function closingTag(name: string): RegExp {
  return new RegExp(`</\\s*${name}\\s*>`, 'i');
}

function isStylesheetLink(link: string): boolean {
  return /\brel\s*=\s*(?:"[^"]*stylesheet[^"]*"|'[^']*stylesheet[^']*'|stylesheet)/i.test(link) && /^<link\b/i.test(link);
}

/** Drop `meta http-equiv="refresh"` and inline event handlers; neutralize script URLs. Returns `null` to drop the tag. */
function sanitizeTag(tag: TagToken): string | null {
  if (tag.name === 'meta') {
    const httpEquiv = /\bhttp-equiv\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag.attributes);
    const value = httpEquiv ? (httpEquiv[1] ?? httpEquiv[2] ?? httpEquiv[3] ?? '') : '';
    if (/^refresh$/i.test(decodeNumericEntities(value).trim())) return null;
  }
  const kept: string[] = [];
  let changed = false;
  ATTRIBUTE_PATTERN.lastIndex = 0;
  let match = ATTRIBUTE_PATTERN.exec(tag.attributes);
  while (match) {
    const name = (match[1] ?? '').toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    const unsafe = name.startsWith('on') || (URL_ATTRIBUTES.has(name) && SCRIPT_URL.test(decodeNumericEntities(value)));
    if (unsafe) changed = true;
    else kept.push(match[0]);
    match = ATTRIBUTE_PATTERN.exec(tag.attributes);
  }
  if (!changed) return tag.raw;
  const attributes = kept.length > 0 ? ` ${kept.join(' ')}` : '';
  return `<${tag.name}${attributes}${tag.selfClosing ? ' /' : ''}>`;
}

/**
 * Defensive server-side cleanup of a rendered DOM snapshot before it reaches the worker:
 * removes executable elements (with their content), `meta http-equiv="refresh"` and inline
 * event handlers, and neutralizes script URLs. Raw-text elements (`<style>`, `<textarea>`)
 * keep their content verbatim so CSS and form text survive intact.
 */
export function sanitizeRenderedHtmlSnapshot(html: string): string {
  const output: string[] = [];
  const lower = html.toLowerCase();
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      output.push(html.slice(i));
      break;
    }
    if (lt > i) output.push(html.slice(i, lt));
    if (lower.startsWith('<!--', lt)) {
      // Comments are dropped: a static snapshot has no use for them and they can hide markup.
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (lower.startsWith('<!', lt) || lower.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt);
      const stop = end === -1 ? html.length : end + 1;
      output.push(html.slice(lt, stop));
      i = stop;
      continue;
    }
    const tag = readTag(html, lt);
    if (!tag) break;
    i = tag.end;
    if (STRIPPED_ELEMENTS.has(tag.name)) {
      // An unclosed <script>/<iframe>/<object> would swallow the rest of the document in a browser too.
      if (tag.closing || tag.selfClosing || VOID_ELEMENTS.has(tag.name)) continue;
      const close = closingTag(tag.name).exec(html.slice(i));
      i = close ? i + close.index + close[0].length : html.length;
      continue;
    }
    if (tag.closing) {
      output.push(`</${tag.name}>`);
      continue;
    }
    const sanitized = sanitizeTag(tag);
    if (sanitized === null) continue;
    output.push(sanitized);
    if (RAW_TEXT_ELEMENTS.has(tag.name) && !tag.selfClosing) {
      const close = closingTag(tag.name).exec(html.slice(i));
      const contentEnd = close ? i + close.index : html.length;
      output.push(html.slice(i, contentEnd));
      if (close) {
        output.push(close[0]);
        i += close.index + close[0].length;
      } else {
        i = contentEnd;
      }
    }
  }
  return output.join('');
}

/* ------------------------- document assembly ------------------------- */

function generatorComment(slug: string, version: ArtifactVersion): string {
  return `<!-- Curio standalone export: ${slug} v${version.version} -->`;
}

/** Order matters: the CSP meta must precede any script or stylesheet in the document. */
function baseHead(): string {
  return [
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(STANDALONE_HTML_CSP)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
  ].join('\n');
}

const DOCUMENT_CSS = `<style>
  html { background: #ffffff; }
  body { margin: 0 auto; padding: 40px 24px 64px; max-width: 860px; color: #111827; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 16px; line-height: 1.6; }
  h1, h2, h3, h4 { line-height: 1.25; margin: 1.4em 0 0.5em; }
  h1 { font-size: 2em; } h2 { font-size: 1.5em; } h3 { font-size: 1.17em; }
  code, pre { font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; font-size: 0.9em; }
  pre { background: #f3f4f6; padding: 12px 14px; border-radius: 6px; white-space: pre-wrap; word-break: break-word; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid #d1d5db; padding: 6px 10px; text-align: left; }
  blockquote { margin: 0.8em 0; padding-left: 14px; border-left: 3px solid #d1d5db; color: #4b5563; }
  img { max-width: 100%; }
  hr { border: none; border-top: 1px solid #d1d5db; margin: 1.2em 0; }
  .curio-slide { page-break-after: always; break-after: page; min-height: 60vh; }
  .curio-svg-frame { display: flex; justify-content: center; padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; }
  .curio-file { margin-bottom: 1.5em; }
</style>`;

/** Insert `head` markup right after the document's `<head>` (or `<html>`), wrapping bare fragments. */
function injectIntoHead(html: string, head: string): string {
  const lower = html.toLowerCase();
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    if (lower.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (lower.startsWith('<!', lt) || lower.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt);
      i = end === -1 ? html.length : end + 1;
      continue;
    }
    const tag = readTag(html, lt);
    if (!tag) break;
    if (!tag.closing && RAW_TEXT_ELEMENTS.has(tag.name)) {
      const close = closingTag(tag.name).exec(html.slice(tag.end));
      i = close ? tag.end + close.index + close[0].length : html.length;
      continue;
    }
    if (!tag.closing && tag.name === 'head') {
      return `${html.slice(0, tag.end)}\n${head}\n${html.slice(tag.end)}`;
    }
    if (!tag.closing && tag.name === 'html') {
      return `${html.slice(0, tag.end)}<head>\n${head}\n</head>${html.slice(tag.end)}`;
    }
    i = tag.end;
  }
  return `<!doctype html>\n<html lang="en">\n<head>\n${head}\n</head>\n<body>\n${html}\n</body>\n</html>`;
}

/** Inert `window.curio` mirroring the sandbox API shape: every call explains that no bridge exists offline. */
function offlineCurioStub(capabilities: readonly string[]): string {
  const call = (name: string): string =>
    `function () { return Promise.reject(new Error(${JSON.stringify(`window.curio.${name} is not available in a standalone offline export.`)})); }`;
  const lines: string[] = ['  var api = {};'];
  if (capabilities.includes('downloads')) lines.push(`  api.download = ${call('download')};`);
  if (capabilities.includes('storage')) {
    lines.push(
      '  api.storage = {',
      `    get: ${call('storage.get')},`,
      `    set: ${call('storage.set')},`,
      `    delete: ${call('storage.delete')},`,
      `    list: ${call('storage.list')},`,
      `    clear: ${call('storage.clear')},`,
      '    onChange: function () { return function () {}; }',
      '  };',
    );
  }
  if (capabilities.includes('ai.complete')) lines.push(`  api.ai = { complete: ${call('ai.complete')} };`);
  if (capabilities.includes('connectors')) lines.push(`  api.connectors = { call: ${call('connectors.call')} };`);
  return `<script>
(function () {
  "use strict";
${lines.join('\n')}
  Object.freeze(api);
  Object.defineProperty(window, "curio", { value: api, writable: false, configurable: false, enumerable: true });
})();
</script>`;
}

/**
 * Embed the woff2 fonts a stylesheet references (`url(fonts/X.woff2) format("woff2"), ...`).
 * Other formats are dropped: every browser that runs ES modules also takes woff2.
 */
async function inlineFontSources(css: string, vendor: VendorReader): Promise<string> {
  const FONT_SOURCE = /url\(\s*(['"]?)([^'")]+)\1\s*\)(\s*format\(\s*(['"])([^'"]+)\4\s*\))?/gi;
  let out = '';
  let last = 0;
  for (const match of css.matchAll(FONT_SOURCE)) {
    const index = match.index ?? 0;
    out += css.slice(last, index);
    const reference = (match[2] ?? '').trim();
    const bytes = reference.startsWith('fonts/') && reference.endsWith('.woff2') ? await vendor.read(`${VENDOR_PREFIX}${reference}`) : null;
    if (bytes) out += `url("${dataUri('font/woff2', bytes)}")${match[3] ?? ''}`;
    last = index + match[0].length;
  }
  out += css.slice(last);
  return out
    .replace(/src:\s*,/g, 'src: ')
    .replace(/,\s*;/g, ';')
    .replace(/,\s*,/g, ',');
}

async function vendorStylesheet(vendor: VendorReader, file: string): Promise<string> {
  const css = (await vendor.require(`${VENDOR_PREFIX}${file}`)).toString('utf8');
  return `<style data-curio-vendor="${file}">${inlineStyle(await inlineFontSources(css, vendor))}</style>`;
}

async function tailwindScript(vendor: VendorReader): Promise<string | null> {
  const bytes = await vendor.read(`${VENDOR_PREFIX}${TAILWIND_FILE}`);
  return bytes ? `<script>${inlineScript(bytes.toString('utf8'))}</script>` : null;
}

async function buildReactStandalone(
  version: ArtifactVersion,
  slug: string,
  assets: Record<string, ExportAssetPayload>,
  vendor: VendorReader,
): Promise<string> {
  const compiledJs = version.compiledJs ?? '';
  const needed = new Set<string>(REACT_CORE_SPECIFIERS);
  for (const specifier of scanImportedSpecifiers(compiledJs)) {
    if (Object.hasOwn(VENDOR_IMPORT_MAP, specifier)) needed.add(specifier);
  }
  // One data URL per vendored file, so every React specifier still shares a single module instance.
  const imports: Record<string, string> = {};
  for (const specifier of [...needed].sort()) {
    imports[specifier] = dataUri('text/javascript', await vendor.require(VENDOR_IMPORT_MAP[specifier] ?? ''));
  }
  // Asset URLs in the compiled module (e.g. an <img src> constant) resolve offline too.
  imports[STANDALONE_APP_SPECIFIER] = scriptDataUri(inlineAssetUrls(compiledJs, assets));

  const stylesheets: string[] = [];
  if (needed.has('@xyflow/react') || needed.has('reactflow')) stylesheets.push(await vendorStylesheet(vendor, XYFLOW_CSS_FILE));
  if (needed.has('katex')) stylesheets.push(await vendorStylesheet(vendor, KATEX_CSS_FILE));
  const tailwind = (await vendor.require(`${VENDOR_PREFIX}${TAILWIND_FILE}`)).toString('utf8');

  return `<!doctype html>
${generatorComment(slug, version)}
<html lang="en">
<head>
${baseHead()}
<title>${escapeHtmlText(version.title || slug)}</title>
<script type="importmap">${JSON.stringify({ imports })}</script>
<script>${inlineScript(tailwind)}</script>
${stylesheets.length > 0 ? `${stylesheets.join('\n')}\n` : ''}<style>
  html, body { height: 100%; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  #root { min-height: 100%; }
</style>
</head>
<body>
<div id="root"></div>
<script type="module">
  import * as __reactNs from 'react';
  import * as __reactDomNs from 'react-dom';
  import * as __reactDomClientNs from 'react-dom/client';
  import * as __reactJsxNs from 'react/jsx-runtime';
  globalThis.__curioReact = __reactNs;
  globalThis.__curioReactDOM = __reactDomNs;
  globalThis.__curioReactDOMClient = __reactDomClientNs;
  globalThis.__curioReactJsx = __reactJsxNs;
</script>
${offlineCurioStub(version.capabilities)}
<script type="module">
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import App from ${JSON.stringify(STANDALONE_APP_SPECIFIER)};
  const container = document.getElementById('root');
  const element = typeof App === 'function' || (App && typeof App === 'object') ? React.createElement(App) : null;
  createRoot(container).render(
    element ?? React.createElement('pre', null, 'This React artifact does not export a default component.')
  );
</script>
</body>
</html>`;
}

/* --------------------------- HTML artifacts --------------------------- */

function pickHtmlEntry(version: ArtifactVersion): string {
  const files = version.files;
  if (files && Object.keys(files).length > 0) {
    const entry = files['index.html'] ?? files['./index.html'];
    if (typeof entry === 'string') return entry;
    const htmlKey = Object.keys(files).find((key) => /\.html?$/i.test(key));
    if (htmlKey) return files[htmlKey] ?? '';
  }
  return version.content ?? '';
}

/** Resolve a bundle-relative reference (`./app.js`, `styles.css`) to a file; absolute and URL forms stay as written. */
function resolveBundleFile(files: Record<string, string> | null, reference: string): string | undefined {
  if (!files) return undefined;
  const clean = reference.trim().replace(/^\.\//, '').split(/[?#]/)[0] ?? '';
  if (clean.length === 0 || /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(clean)) return undefined;
  return files[clean] ?? files[`./${clean}`];
}

/** `<link rel="stylesheet" href="./x.css">` becomes an inline `<style>` holding the bundle file. */
function inlineBundleStylesheets(html: string, files: Record<string, string> | null): string {
  if (!files) return html;
  return html.replace(/<link\b[^>]*>/gi, (link) => {
    if (!isStylesheetLink(link)) return link;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(link);
    const css = href ? resolveBundleFile(files, href[1] ?? href[2] ?? '') : undefined;
    return typeof css === 'string' ? `<style>${inlineStyle(css)}</style>` : link;
  });
}

/** `<script src="./app.js">` keeps its attributes but loads the bundle file from a `data:` URL. */
function inlineBundleScripts(html: string, files: Record<string, string> | null): string {
  if (!files) return html;
  return html.replace(/<script\b[^>]*>/gi, (tag) => {
    const src = /\bsrc\s*=\s*(["'])([^"']*)\1/i.exec(tag);
    const code = src ? resolveBundleFile(files, src[2] ?? '') : undefined;
    if (typeof code !== 'string') return tag;
    return tag.replace(src![0], () => `src="${scriptDataUri(code)}"`);
  });
}

/** Embed every `/vendor/*` target of an import map so it resolves without a server. */
async function embedImportMap(attributes: string, body: string, original: string, vendor: VendorReader): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.trim());
  } catch {
    return original;
  }
  if (!parsed || typeof parsed !== 'object') return original;
  const map = parsed as { imports?: Record<string, string>; scopes?: Record<string, Record<string, string>> };
  let changed = false;
  const embed = async (entries: Record<string, string> | undefined): Promise<void> => {
    if (!entries) return;
    for (const [specifier, target] of Object.entries(entries)) {
      if (typeof target !== 'string' || !target.startsWith(VENDOR_PREFIX)) continue;
      entries[specifier] = dataUri('text/javascript', await vendor.require(target));
      changed = true;
    }
  };
  await embed(map.imports);
  for (const scope of Object.values(map.scopes ?? {})) await embed(scope);
  return changed ? `<script${attributes}>${JSON.stringify(map)}</script>` : original;
}

/** Rewrite `/vendor/*` references (import maps, script sources, stylesheets) to embedded `data:` sources. */
async function inlineVendorReferences(html: string, vendor: VendorReader): Promise<string> {
  let result = html;
  const importMapPattern = /<script\b([^>]*\btype\s*=\s*(?:"importmap"|'importmap'|importmap)[^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (const match of [...result.matchAll(importMapPattern)]) {
    const replacement = await embedImportMap(match[1] ?? '', match[2] ?? '', match[0], vendor);
    if (replacement !== match[0]) result = result.replace(match[0], () => replacement);
  }
  for (const match of [...result.matchAll(/<script\b[^>]*>/gi)]) {
    const tag = match[0];
    const src = /\bsrc\s*=\s*(["'])(\/vendor\/[^"']+)\1/i.exec(tag);
    if (!src) continue;
    const bytes = await vendor.require(src[2] ?? '');
    result = result.replace(tag, () => tag.replace(src![0], `src="${dataUri('text/javascript', bytes)}"`));
  }
  for (const match of [...result.matchAll(/<link\b[^>]*>/gi)]) {
    const link = match[0];
    if (!isStylesheetLink(link)) continue;
    const href = /\bhref\s*=\s*(["'])(\/vendor\/[^"']+)\1/i.exec(link);
    const file = href ? (href[2] ?? '').slice(VENDOR_PREFIX.length) : '';
    if (!file || file === TAILWIND_FILE) continue;
    const stylesheet = await vendorStylesheet(vendor, file);
    result = result.replace(link, () => stylesheet);
  }
  return result;
}

async function buildHtmlStandalone(
  version: ArtifactVersion,
  slug: string,
  assets: Record<string, ExportAssetPayload>,
  vendor: VendorReader,
): Promise<string> {
  const files = version.files && Object.keys(version.files).length > 0 ? version.files : null;
  let html = files ? inlineBundleScripts(inlineBundleStylesheets(pickHtmlEntry(version), files), files) : pickHtmlEntry(version);
  html = await inlineVendorReferences(html, vendor);
  html = inlineAssetUrls(html, assets);
  // Tailwind is best effort for HTML bundles: the page is complete without it, unlike a React app.
  const head = [baseHead(), (await tailwindScript(vendor)) ?? ''].filter(Boolean).join('\n');
  html = injectIntoHead(html, head);
  // Doctype first (before any comment) so browsers never enter quirks mode.
  const doctype = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype\s+html[^>]*>/i.exec(html);
  const comment = generatorComment(slug, version);
  if (doctype) return html.replace(doctype[0], (match) => `${match}\n${comment}`);
  return `<!doctype html>\n${comment}\n${html.trimStart()}`;
}

/* ----------------------------- documents ----------------------------- */

function buildDocumentStandalone(
  version: ArtifactVersion,
  slug: string,
  assets: Record<string, ExportAssetPayload>,
): string {
  const title = version.title || 'Curio export';
  const content = version.content ?? '';
  let body: string;
  if (version.type === MIME.MARKDOWN) {
    body = markdown.render(content);
  } else if (version.type === MIME.SLIDES) {
    body = splitSlides(content)
      .map((slide) => `<section class="curio-slide">${markdown.render(slide.markdown)}</section>`)
      .join('\n');
  } else if (version.type === MIME.SVG) {
    const svg = sanitizeSvg(content).svg;
    const image = svg
      ? `<img src="${dataUri('image/svg+xml', Buffer.from(svg, 'utf8'))}" alt="${escapeHtmlAttribute(title)}">`
      : '<p>This SVG artifact has no renderable content.</p>';
    body = `<h1>${escapeHtmlText(title)}</h1><div class="curio-svg-frame">${image}</div>`;
  } else if (version.files && Object.keys(version.files).length > 0) {
    body = Object.entries(version.files)
      .map(([name, source]) => `<section class="curio-file"><h2>${escapeHtmlText(name)}</h2><pre>${escapeHtmlText(source)}</pre></section>`)
      .join('\n');
  } else {
    body = `<h1>${escapeHtmlText(title)}</h1><pre>${escapeHtmlText(content)}</pre>`;
  }
  return `<!doctype html>
${generatorComment(slug, version)}
<html lang="en">
<head>
${baseHead()}
<title>${escapeHtmlText(title)}</title>
${DOCUMENT_CSS}
</head>
<body>
${inlineAssetUrls(body, assets)}
</body>
</html>`;
}

/** Deterministic, self-contained offline HTML for one artifact version; runs no artifact code on the server. */
export async function buildStandaloneHtml(
  version: ArtifactVersion,
  slug: string,
  options: { vendorDir: string; assets: Record<string, ExportAssetPayload> },
): Promise<Uint8Array> {
  const vendor = new VendorReader(options.vendorDir);
  let html: string;
  if (version.type === MIME.REACT) html = await buildReactStandalone(version, slug, options.assets, vendor);
  else if (version.type === MIME.HTML) html = await buildHtmlStandalone(version, slug, options.assets, vendor);
  else html = buildDocumentStandalone(version, slug, options.assets);
  return Buffer.from(html, 'utf8');
}

/**
 * Offline inspection document rendering.
 *
 * Turns one resolved inspection source into a self-contained, no-network HTML snapshot for
 * the isolated Chromium worker. HTML/React artifacts are compiled the same way as the
 * workspace renderer (transpiled server-side, vendored modules resolved offline, clean assets
 * inlined), slides use the shared slide splitter and exclude speaker notes, and Mermaid/SVG
 * diagrams render through the same safe helpers as the web viewer. No server URL, render token,
 * session credential, signed asset URL or real artifact capability ever appears in the output.
 */

import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import markdownit from 'markdown-it';
import {
  MIME,
  VENDOR_IMPORT_MAP,
  MAX_INSPECT_ASSET_BYTES,
  MAX_INSPECT_FILES,
  MAX_INSPECT_RENDER_HTML_BYTES,
  MAX_INSPECT_SOURCE_BYTES,
  inspectRenderPackageSchema,
  inspectRenderSnapshotSchema,
  splitSlides,
  utf8ByteSize,
  validateBundlePath,
  type InspectAsset,
  type InspectOptions,
  type InspectRenderPackage,
  type InspectRenderSnapshot,
  type InspectTheme,
} from '@curio/shared';
import type { ResolvedInspectionSnapshot, ResolvedInspectionSource } from './inspectionSources.js';
import type { PolicyValues } from './policy.js';
import { ServiceError, invalidRequest, payloadTooLarge, unprocessable } from './errors.js';
import { loadVendorManifest, type VendorManifest } from './render.js';
import { sanitizeSvg } from './sanitize.js';
import { scanImportedSpecifiers } from './standaloneHtml.js';

/** Exact origin the worker maps to in-memory resources; no live host participates. */
export const INSPECTION_ARTIFACT_ORIGIN = 'https://artifact.inspect.invalid';

/** Synthetic origin reserved for blocked external references; never reachable by the worker. */
export const INSPECTION_OFFLINE_ORIGIN = 'https://offline.curio.invalid';

/**
 * Strict open-network-free CSP shared with the merged worker's STRICT_CSP. Scripts and styles
 * load only inline or from the artifact's in-memory origin resources (never `data:`), so both
 * policies agree without loosening either one.
 */
export const INSPECTION_HTML_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://artifact.inspect.invalid",
  "style-src 'unsafe-inline' https://artifact.inspect.invalid",
  "img-src data: blob: https://artifact.inspect.invalid",
  "font-src data: https://artifact.inspect.invalid",
  "media-src data: blob: https://artifact.inspect.invalid",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const MAX_VENDOR_FILE_BYTES = 16 * 1024 * 1024;
const REACT_CORE_SPECIFIERS = ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'] as const;
const MERMAID_DIRECTIVE_RE =
  /^(graph|flowchart|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie|journey|mindmap|timeline|quadrantChart)\b/;
const XYFLOW_USAGE_RE = /(?:@xyflow\/react|reactflow|xyflow)/i;
const REACT_USAGE_RE = new RegExp("(?:['\"`](?:react|react-dom|react-dom/client|react/jsx-runtime|lucide-react|recharts|@curio/ui|@tanstack/react-table|@xyflow/react|reactflow|motion(?:/react)?|framer-motion)['\"`]|__curioReact)");

const markdown = markdownit('default', { html: false });

/* ------------------------------ escaping ------------------------------ */

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtmlAttribute(value: string): string {
  return escapeHtmlText(value).replace(/"/g, '&quot;');
}

function escapeScriptBody(source: string): string {
  return source.replace(/<\/script/gi, '<\\/script');
}

function escapeStyleBody(source: string): string {
  return source.replace(/<\/style/gi, '<\\/style');
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function sha384(bytes: Uint8Array): string {
  return `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
}

/* --------------------------- vendor loading --------------------------- */

function defaultVendorDir(): string {
  return process.env.VENDOR_DIR ?? fileURLToPath(new URL('../../vendor', import.meta.url));
}

/** Resolve a `/vendor/...` reference under the vendor root, rejecting traversal and symlink escape. */
function vendorRelativePath(reference: string): string | null {
  const relative = reference.startsWith('/vendor/') ? reference.slice('/vendor/'.length) : reference;
  if (relative.length === 0 || relative.includes('\\') || relative.includes('\0')) return null;
  if (!validateBundlePath(relative).ok) return null;
  return relative;
}

class InspectionVendorReader {
  private readonly cache = new Map<string, Promise<Buffer | null>>();
  private rootReal: Promise<string | null> | null = null;

  constructor(private readonly root: string) {}

  private async resolvedRoot(): Promise<string | null> {
    if (!this.rootReal) {
      this.rootReal = realpath(path.resolve(this.root)).catch(() => null);
    }
    return this.rootReal;
  }

  async read(reference: string): Promise<Buffer | null> {
    const relative = vendorRelativePath(reference);
    if (!relative) return null;
    const cached = this.cache.get(relative);
    if (cached) return cached;
    const pending = (async (): Promise<Buffer | null> => {
      const root = await this.resolvedRoot();
      if (!root) return null;
      try {
        const target = await realpath(path.resolve(root, relative));
        if (target !== root && !target.startsWith(root + path.sep)) return null;
        const info = await stat(target);
        if (!info.isFile() || info.size > MAX_VENDOR_FILE_BYTES) return null;
        return await readFile(target);
      } catch {
        return null;
      }
    })();
    this.cache.set(relative, pending);
    return pending;
  }

  async require(reference: string): Promise<Buffer> {
    const bytes = await this.read(reference);
    if (!bytes) {
      const file = vendorRelativePath(reference) ?? reference;
      throw new ServiceError(
        503,
        'vendor_unavailable',
        `Inspection rendering needs the vendored file "${file}", which is missing from the server's vendor bundle (VENDOR_DIR). Run pnpm build:vendor and retry.`,
        { file },
      );
    }
    return bytes;
  }
}

function stripSourceMapComments(text: string): string {
  return text
    .replace(/\/\/[#@]\s*sourceMappingURL=\S*/g, '')
    .replace(/\/\*[#@]\s*sourceMappingURL=[\s\S]*?\*\//g, '');
}

function sriFor(manifest: VendorManifest | null, vendorPath: string, bytes: Uint8Array, originalBytes?: Uint8Array): string {
  const relative = vendorPath.replace(/^\/vendor\//, '');
  const manifestSri = manifest?.files?.[relative]?.sri;
  if (manifestSri && originalBytes && sha384(originalBytes) === manifestSri) return manifestSri;
  return sha384(bytes);
}

function dataUri(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

function scriptDataUri(source: string): string {
  return `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
}

function mimeOfPath(filePath: string): string {
  if (/\.png$/i.test(filePath)) return 'image/png';
  if (/\.jpe?g$/i.test(filePath)) return 'image/jpeg';
  if (/\.gif$/i.test(filePath)) return 'image/gif';
  if (/\.webp$/i.test(filePath)) return 'image/webp';
  if (/\.svg$/i.test(filePath)) return 'image/svg+xml';
  if (/\.css$/i.test(filePath)) return 'text/css';
  if (/\.html?$/i.test(filePath)) return 'text/html';
  if (/\.js$|\.mjs$/i.test(filePath)) return 'text/javascript';
  if (/\.woff2$/i.test(filePath)) return 'font/woff2';
  if (/\.woff$/i.test(filePath)) return 'font/woff';
  if (/\.ttf$/i.test(filePath)) return 'font/ttf';
  if (/\.json$/i.test(filePath)) return 'application/json';
  return 'application/octet-stream';
}

function assetDataUri(asset: InspectAsset): string {
  return `data:${asset.mime};base64,${asset.data_base64}`;
}

/* ------------------------- URL / asset rewriting ------------------------- */

/**
 * Uploaded artifact asset URLs as authored or previously signed. Any reference that is not
 * one of this artifact's clean assets is replaced with an inert data URL so a dirty or
 * missing asset is never fetched (and its id never leaks into the offline document).
 */
const ARTIFACT_ASSET_URL =
  /(?:https?:\/\/[A-Za-z0-9.-]+(?::\d+)?)?\/api\/v1\/artifacts\/[^/"'\s)\\]+\/assets\/([A-Za-z0-9_-]+)(?:\/[^"'\s)\\]*)?|(?:https?:\/\/[A-Za-z0-9.-]+(?::\d+)?)?\/(?:api\/v1\/render\/)?assets\/([A-Za-z0-9_-]+)\/[A-Za-z0-9_.-]+(?:\/[^"'\s)\\]*)?/g;

function inlineUploadedAssets(text: string, assets: Record<string, InspectAsset>): string {
  return text.replace(ARTIFACT_ASSET_URL, (_match, rawId: string | undefined, signedId: string | undefined) => {
    const id = rawId ?? signedId;
    const asset = id && Object.hasOwn(assets, id) ? assets[id] : undefined;
    return asset ? assetDataUri(asset) : 'data:,';
  });
}

function rewriteUrlLiteral(value: string): string {
  const trimmed = value.trim();
  if (/^(?:https?:)?\/\//i.test(trimmed)) return `${INSPECTION_OFFLINE_ORIGIN}/blocked`;
  return value;
}

/** Rewrite external resource attributes/CSS URLs to the synthetic offline origin. */
function rewriteExternalReferences(text: string): string {
  let out = text.replace(
    /(\b(?:src|href|poster|action|formaction|data|xlink:href)\s*=\s*)(["'])([^"']*)\2/gi,
    (match, prefix: string, quote: string, value: string) => {
      const rewritten = rewriteUrlLiteral(value);
      return rewritten === value ? match : `${prefix}${quote}${rewritten}${quote}`;
    },
  );
  out = out.replace(
    /(\b(?:src|href|poster|action|formaction|data|xlink:href)\s*=\s*)([^\s"'`=<>]+)/gi,
    (match, prefix: string, value: string) => {
      const rewritten = rewriteUrlLiteral(value);
      return rewritten === value ? match : `${prefix}${rewritten}`;
    },
  );
  out = out.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, quote: string, value: string) => {
    const rewritten = rewriteUrlLiteral(value);
    if (rewritten === value) return match;
    return `url(${quote}${rewritten}${quote})`;
  });
  return out;
}

/** Neutralize live external URL literals in compiled JavaScript (network is already CSP-blocked). */
function rewriteExternalScriptLiterals(source: string): string {
  return source.replace(/\bhttps?:\/\/[^\s"'`<>)]+/gi, `${INSPECTION_OFFLINE_ORIGIN}/blocked`);
}

function processDocumentText(text: string, assets: Record<string, InspectAsset>): string {
  const withAssets = inlineUploadedAssets(text, assets);
  const rewritten = rewriteExternalReferences(withAssets);
  // Inline classic scripts are part of the document: neutralize live URL literals there too.
  const scriptsNeutralized = rewritten.replace(/(<script\b([^>]*)>)([\s\S]*?)(<\/script\s*>)/gi, (match, open: string, attrs: string, body: string, close: string) => {
    if (/\bsrc\s*=/i.test(attrs)) return match;
    return `${open}${rewriteExternalScriptLiterals(body)}${close}`;
  });
  return stripSourceMapComments(scriptsNeutralized);
}

function processScriptText(text: string, assets: Record<string, InspectAsset>): string {
  return stripSourceMapComments(rewriteExternalScriptLiterals(inlineUploadedAssets(text, assets)));
}

/* ---------------------------- shared shell ---------------------------- */

type CapabilityLimitation =
  | 'storage_disabled'
  | 'ai_disabled'
  | 'connectors_disabled'
  | 'downloads_disabled'
  | 'external_network_blocked'
  | 'external_navigation_blocked'
  | 'popups_blocked'
  | 'clipboard_disabled'
  | 'file_upload_disabled'
  | 'native_dialogs_blocked';

export function inspectionCapabilityLimitations(offerEphemeralStorage: boolean): CapabilityLimitation[] {
  return [
    ...(offerEphemeralStorage ? [] : (['storage_disabled'] as const)),
    'ai_disabled',
    'connectors_disabled',
    'downloads_disabled',
    'external_network_blocked',
    'external_navigation_blocked',
    'popups_blocked',
    'clipboard_disabled',
    'file_upload_disabled',
    'native_dialogs_blocked',
  ];
}

function offlineCurioBootstrap(offerEphemeralStorage: boolean): string {
  const storage = offerEphemeralStorage
    ? `
  var store = new Map();
  var listeners = new Set();
  function notify(key) {
    var detail = { key: key, updated_at: Date.now() };
    listeners.forEach(function (listener) {
      try { listener(detail); } catch (err) { /* listener threw */ }
    });
    try { window.dispatchEvent(new CustomEvent("curio:storage:updated", { detail: detail })); } catch (err) { /* unavailable */ }
  }
  api.storage = {
    get: function (key) { var k = String(key); return Promise.resolve(store.has(k) ? store.get(k) : undefined); },
    set: function (key, value) { var k = String(key); store.set(k, value); notify(k); return Promise.resolve({ ok: true }); },
    delete: function (key) { var k = String(key); var existed = store.delete(k); if (existed) notify(k); return Promise.resolve({ deleted: existed }); },
    list: function (prefix) {
      var p = prefix ? String(prefix) : "";
      var entries = {};
      store.forEach(function (value, key) { if (key.indexOf(p) === 0) entries[key] = value; });
      return Promise.resolve({ entries: entries });
    },
    clear: function () { store.clear(); return Promise.resolve({ ok: true }); },
    onChange: function (cb) {
      if (typeof cb !== "function") return function () {};
      listeners.add(cb);
      return function () { listeners.delete(cb); };
    }
  };`
    : '';
  const limitations = JSON.stringify(inspectionCapabilityLimitations(offerEphemeralStorage));
  return `<script>
(function () {
  "use strict";
  var api = {};
  api.fragment = Object.freeze({
    subscribe: function () { return function () {}; },
    set: function () {}
  });${storage}
  Object.freeze(api);
  Object.defineProperty(window, "curio", { value: api, writable: false, configurable: false, enumerable: true });
  try {
    Object.defineProperty(window, "__curioInspection", {
      value: Object.freeze({
        ephemeral_storage: ${offerEphemeralStorage ? 'true' : 'false'},
        capability_limitations: Object.freeze(${limitations})
      }),
      writable: false,
      configurable: false,
      enumerable: true
    });
  } catch (err) { /* older runtime */ }
})();
</script>`;
}

function baseHead(title: string | null, offerEphemeralStorage: boolean, extraHead: string[] = []): string {
  const limitations = inspectionCapabilityLimitations(offerEphemeralStorage).join(',');
  return [
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(INSPECTION_HTML_CSP)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<meta name="curio-capability-limitations" content="${escapeHtmlAttribute(limitations)}">`,
    `<title>${escapeHtmlText(title || 'Curio inspection')}</title>`,
    ...extraHead,
  ]
    .filter(Boolean)
    .join('\n');
}

function documentShell(options: {
  title: string | null;
  theme: InspectTheme;
  offerEphemeralStorage: boolean;
  body: string;
  head?: string[];
  bodyClass?: string;
}): string {
  return `<!doctype html>
<html lang="en" data-theme="${escapeHtmlAttribute(options.theme)}">
<head>
${baseHead(options.title, options.offerEphemeralStorage, options.head)}
<style>
  :root { color-scheme: light; --curio-bg: #ffffff; --curio-ink: #111827; --curio-weak: #f3f4f6; --curio-line: #d1d5db; }
  html[data-theme="dark"] { color-scheme: dark; --curio-bg: #0f172a; --curio-ink: #e5e7eb; --curio-weak: #1e293b; --curio-line: #334155; }
  html { background: var(--curio-bg); color: var(--curio-ink); }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 16px; line-height: 1.6; background: var(--curio-bg); color: var(--curio-ink); }
  pre { font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; white-space: pre-wrap; word-break: break-word; }
</style>
</head>
<body${options.bodyClass ? ` class="${escapeHtmlAttribute(options.bodyClass)}"` : ''}>
${options.body}
</body>
</html>`;
}

/* ------------------------------ vendor resources ------------------------------ */

interface RenderContext {
  theme: InspectTheme;
  offerEphemeralStorage: boolean;
  vendorDir: string;
  vendor: InspectionVendorReader;
  manifest: VendorManifest | null;
  /** Files the worker serves from https://artifact.inspect.invalid/<key> (bundle snapshots). */
  files: Record<string, string>;
  /** Extra resources carried through snapshot.assets (Mermaid vendor for non-bundle documents). */
  extraAssets: Record<string, InspectAsset>;
}

function ensureMermaidDefaultExport(text: string): string {
  // `export * from 'mermaid'` in the vendored bundle omits the package's default export.
  // Re-attach it from the live (minified) API object so the worker can call mermaid.render().
  if (/export\s*(?:\{[^}]*\bas\s+default\b|default\b)/.test(text)) return text;
  const api = /(?:^|[,;])\s*([A-Za-z_$][\w$]*)\s*=\s*\{\s*startOnLoad\s*:/.exec(text);
  return api?.[1] ? `${text}\nexport default ${api[1]};\n` : text;
}

async function vendorJsFile(ctx: RenderContext, vendorPath: string): Promise<{ url: string; sri: string }> {
  const relative = vendorRelativePath(vendorPath);
  if (!relative) {
    throw new ServiceError(503, 'vendor_unavailable', 'Inspection rendering needs a valid vendored module path.', {
      file: vendorPath,
    });
  }
  const raw = await ctx.vendor.require(vendorPath);
  const rawText = stripSourceMapComments(raw.toString('utf8'));
  const text = relative === 'mermaid.js' ? ensureMermaidDefaultExport(rawText) : rawText;
  const bytes = Buffer.from(text, 'utf8');
  const key = `vendor/${relative}`;
  ctx.files[key] = text;
  const sri = sriFor(ctx.manifest, vendorPath, bytes, text === rawText ? raw : undefined);
  return { url: `${INSPECTION_ARTIFACT_ORIGIN}/vendor/${relative}`, sri };
}

async function inlineFontSources(css: string, vendor: InspectionVendorReader): Promise<string> {
  const FONT_SOURCE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  let out = '';
  let last = 0;
  for (const match of css.matchAll(FONT_SOURCE)) {
    const index = match.index ?? 0;
    out += css.slice(last, index);
    const reference = (match[2] ?? '').trim();
    const bytes = /^fonts\/[^/]+\.woff2$/i.test(reference) ? await vendor.read(`/vendor/${reference}`) : null;
    if (bytes) out += `url("${dataUri('font/woff2', bytes)}")`;
    else out += match[0];
    last = index + match[0].length;
  }
  out += css.slice(last);
  return out;
}

async function buildImportMap(specifiers: Iterable<string>, ctx: RenderContext): Promise<string> {
  const imports: Record<string, string> = {};
  const integrity: Record<string, string> = {};
  const vendorPaths = new Map<string, string>();
  for (const specifier of [...new Set(specifiers)].sort()) {
    const vendorPath = Object.hasOwn(VENDOR_IMPORT_MAP, specifier) ? VENDOR_IMPORT_MAP[specifier] : undefined;
    if (!vendorPath) continue;
    vendorPaths.set(specifier, vendorPath);
  }
  const byPath = new Map<string, { url: string; sri: string }>();
  for (const vendorPath of new Set(vendorPaths.values())) {
    byPath.set(vendorPath, await vendorJsFile(ctx, vendorPath));
  }
  for (const [specifier, vendorPath] of vendorPaths) {
    const entry = byPath.get(vendorPath)!;
    imports[specifier] = entry.url;
    integrity[entry.url] = entry.sri;
  }
  if (Object.keys(imports).length === 0) return '';
  return `<script type="importmap">${escapeScriptBody(JSON.stringify({ imports, integrity }))}</script>`;
}

async function buildReactHtml(
  snapshot: ResolvedInspectionSnapshot,
  assets: Record<string, InspectAsset>,
  ctx: RenderContext,
): Promise<string> {
  const compiledJs = processScriptText(snapshot.compiledJs ?? '', assets);
  ctx.files['App.js'] = compiledJs;
  const needed = new Set<string>(REACT_CORE_SPECIFIERS);
  for (const specifier of scanImportedSpecifiers(compiledJs)) {
    if (Object.hasOwn(VENDOR_IMPORT_MAP, specifier)) needed.add(specifier);
  }
  const importMap = await buildImportMap(needed, ctx);
  const tailwindRaw = await ctx.vendor.require('/vendor/tailwind-browser.js');
  const tailwindText = stripSourceMapComments(tailwindRaw.toString('utf8'));
  ctx.files['vendor/tailwind-browser.js'] = tailwindText;
  const tailwindSri = sriFor(ctx.manifest, '/vendor/tailwind-browser.js', Buffer.from(tailwindText, 'utf8'), tailwindRaw);
  const stylesheets: string[] = [];
  if (needed.has('@xyflow/react') || needed.has('reactflow')) {
    const css = await ctx.vendor.require('/vendor/xyflow.css');
    const processed = await inlineFontSources(processDocumentText(stripSourceMapComments(css.toString('utf8')), assets), ctx.vendor);
    stylesheets.push(
      `<style data-curio-vendor="xyflow.css" data-curio-sri="${escapeHtmlAttribute(sriFor(ctx.manifest, '/vendor/xyflow.css', css))}">${escapeStyleBody(processed)}</style>`,
    );
  }
  if (needed.has('katex')) {
    const css = await ctx.vendor.require('/vendor/katex.min.css');
    const processed = await inlineFontSources(processDocumentText(stripSourceMapComments(css.toString('utf8')), assets), ctx.vendor);
    stylesheets.push(
      `<style data-curio-vendor="katex.min.css" data-curio-sri="${escapeHtmlAttribute(sriFor(ctx.manifest, '/vendor/katex.min.css', css))}">${escapeStyleBody(processed)}</style>`,
    );
  }
  const appUrl = `${INSPECTION_ARTIFACT_ORIGIN}/App.js`;
  const head = [
    importMap,
    `<script src="${INSPECTION_ARTIFACT_ORIGIN}/vendor/tailwind-browser.js" integrity="${escapeHtmlAttribute(tailwindSri)}" crossorigin="anonymous" data-curio-vendor="tailwind-browser.js" data-curio-sri="${escapeHtmlAttribute(tailwindSri)}"></script>`,
    ...stylesheets,
    offlineCurioBootstrap(ctx.offerEphemeralStorage),
    `<style>
      html, body { height: 100%; }
      #root { min-height: 100%; }
      #root:empty { background: linear-gradient(#dce2ea 0 0) 5vw 6vh / 34% 1.5rem no-repeat, linear-gradient(#e6ebf1 0 0) 5vw 16vh / 78% 0.8rem no-repeat, var(--curio-weak); }
    </style>`,
  ].filter(Boolean);

  const body = `<div id="root"></div>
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
<script type="module">
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import App from ${JSON.stringify(appUrl)};
  const container = document.getElementById('root');
  const element = typeof App === 'function' || (App && typeof App === 'object') ? React.createElement(App) : null;
  createRoot(container).render(
    element ?? React.createElement('pre', null, 'This React artifact does not export a default component.')
  );
</script>`;
  return documentShell({
    title: snapshot.title,
    theme: ctx.theme,
    offerEphemeralStorage: ctx.offerEphemeralStorage,
    body,
    head,
  });
}

/* ------------------------------- HTML ------------------------------- */

function resolveBundleFile(files: Record<string, string> | null, reference: string): string | undefined {
  if (!files) return undefined;
  const clean = reference.trim().replace(/^\.\//, '').split(/[?#]/)[0] ?? '';
  if (clean.length === 0 || /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(clean)) return undefined;
  if (!validateBundlePath(clean).ok) return undefined;
  return files[clean] ?? files[`./${clean}`];
}

function pickHtmlEntry(files: Record<string, string> | null, content: string | null): string {
  if (files && Object.keys(files).length > 0) {
    const entry = files['index.html'] ?? files['./index.html'];
    if (typeof entry === 'string') return entry;
    const htmlKey = Object.keys(files).find((key) => /\.html?$/i.test(key));
    if (htmlKey) return files[htmlKey] ?? '';
  }
  return content ?? '';
}

function isStylesheetLink(link: string): boolean {
  return /\brel\s*=\s*(?:"[^"]*stylesheet[^"]*"|'[^']*stylesheet[^']*'|stylesheet)/i.test(link) && /^<link\b/i.test(link);
}

function attrValue(tag: string, attribute: string): string | undefined {
  const match = new RegExp(`\\b${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : undefined;
}

async function transformHtmlBundle(
  entry: string,
  files: Record<string, string> | null,
  assets: Record<string, InspectAsset>,
  ctx: RenderContext,
  collectedSpecifiers: Set<string>,
): Promise<string> {
  let html = entry;

  // Inline relative bundle stylesheets.
  html = html.replace(/<link\b[^>]*>/gi, (link) => {
    if (!isStylesheetLink(link)) return link;
    const href = attrValue(link, 'href');
    if (!href) return link;
    const css = resolveBundleFile(files, href);
    if (typeof css === 'string') {
      const processed = processDocumentText(css, assets);
      return `<style>${escapeStyleBody(processed)}</style>`;
    }
    return link;
  });

  // Inline relative bundle scripts (preserving module semantics) as whole elements.
  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (match, attrs: string) => {
    if (!/\bsrc\s*=/i.test(attrs)) return match;
    const src = attrValue(attrs, 'src');
    const code = src ? resolveBundleFile(files, src) : undefined;
    if (typeof code !== 'string') return match;
    const processed = processScriptText(code, assets);
    for (const spec of scanImportedSpecifiers(processed)) {
      if (Object.hasOwn(VENDOR_IMPORT_MAP, spec)) collectedSpecifiers.add(spec);
    }
    const isModule = /\btype\s*=\s*(?:"module"|'module'|module)/i.test(attrs);
    return `<script${isModule ? ' type="module"' : ''}>${escapeScriptBody(processed)}</script>`;
  });

  // Inline relative non-code bundle assets in src/href/poster attributes.
  html = html.replace(
    /\b(src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
    (match, attribute: string, dq: string | undefined, sq: string | undefined) => {
      const value = (dq ?? sq ?? '').trim();
      const file = resolveBundleFile(files, value);
      if (typeof file !== 'string') return match;
      if (/\.css$/i.test(value) || /\.html?$/i.test(value)) return match;
      if (/\.m?js$/i.test(value)) {
        return `${attribute}="data:,"`;
      }
      return `${attribute}="${escapeHtmlAttribute(dataUri(mimeOfPath(value), Buffer.from(processDocumentText(file, assets), 'utf8')))}"`;
    },
  );

  // Inline relative CSS url(...) references in inline styles.
  html = html.replace(/<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi, (_match, attrs: string, css: string) => {
    let processed = processDocumentText(css, assets);
    processed = processed.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (urlMatch, _quote: string, reference: string) => {
      const file = resolveBundleFile(files, reference);
      if (typeof file !== 'string') return urlMatch;
      return `url("${dataUri(mimeOfPath(reference), Buffer.from(processDocumentText(file, assets), 'utf8'))}")`;
    });
    return `<style${attrs}>${escapeStyleBody(processed)}</style>`;
  });

  // Inline `/vendor/*` references: import maps, classic/module scripts, stylesheets.
  const importMapPattern = /<script\b([^>]*\btype\s*=\s*(?:"importmap"|'importmap'|importmap)[^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (const match of [...html.matchAll(importMapPattern)]) {
    const body = match[2] ?? '';
    type ImportMapShape = {
      imports?: Record<string, string>;
      scopes?: Record<string, Record<string, string>>;
      integrity?: Record<string, string>;
    };
    let parsed: ImportMapShape | null = null;
    try {
      parsed = JSON.parse(body.trim()) as ImportMapShape;
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const map = parsed;
    let changed = false;
    const replaceEntries = async (entries: Record<string, string> | undefined): Promise<void> => {
      if (!entries) return;
      for (const [specifier, target] of Object.entries(entries)) {
        if (typeof target !== 'string' || !target.startsWith('/vendor/')) continue;
        const entry = await vendorJsFile(ctx, target);
        entries[specifier] = entry.url;
        map.integrity = { ...(map.integrity ?? {}), [entry.url]: entry.sri };
        changed = true;
      }
    };
    await replaceEntries(map.imports);
    for (const scope of Object.values(map.scopes ?? {})) {
      if (scope && typeof scope === 'object') await replaceEntries(scope);
    }
    if (changed) html = html.replace(match[0], () => `<script${match[1] ?? ''}>${escapeScriptBody(JSON.stringify(map))}</script>`);
  }

  for (const match of [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]) {
    const tag = match[0];
    const attrs = match[1] ?? '';
    const src = attrValue(attrs, 'src');
    if (!src || !src.startsWith('/vendor/')) continue;
    const entry = await vendorJsFile(ctx, src);
    const raw = await ctx.vendor.require(src);
    const text = stripSourceMapComments(raw.toString('utf8'));
    const isModule = /\btype\s*=\s*(?:"module"|'module'|module)/i.test(attrs);
    for (const spec of scanImportedSpecifiers(text)) {
      if (Object.hasOwn(VENDOR_IMPORT_MAP, spec)) collectedSpecifiers.add(spec);
    }
    const replacement = `<script${isModule ? ' type="module"' : ''} src="${escapeHtmlAttribute(entry.url)}" integrity="${escapeHtmlAttribute(entry.sri)}" crossorigin="anonymous" data-curio-vendor="${escapeHtmlAttribute(src.slice('/vendor/'.length))}" data-curio-sri="${escapeHtmlAttribute(entry.sri)}"></script>`;
    html = html.replace(tag, () => replacement);
  }
  for (const match of [...html.matchAll(/<link\b[^>]*>/gi)]) {
    const link = match[0];
    if (!isStylesheetLink(link)) continue;
    const href = attrValue(link, 'href');
    if (!href || !href.startsWith('/vendor/') || href === '/vendor/tailwind-browser.js') continue;
    const raw = await ctx.vendor.require(href);
    const processed = await inlineFontSources(processDocumentText(stripSourceMapComments(raw.toString('utf8')), assets), ctx.vendor);
    const sri = sriFor(ctx.manifest, href, raw);
    const replacement = `<style data-curio-vendor="${escapeHtmlAttribute(href.slice('/vendor/'.length))}" data-curio-sri="${escapeHtmlAttribute(sri)}">${escapeStyleBody(processed)}</style>`;
    html = html.replace(link, () => replacement);
  }

  // Collect bare imports from inline module scripts so the offline import map can resolve them.
  for (const script of [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]) {
    const attrs = script[1] ?? '';
    if (!/\btype\s*=\s*(?:"module"|'module'|module)/i.test(attrs)) continue;
    if (/\bsrc\s*=/i.test(attrs)) continue;
    for (const spec of scanImportedSpecifiers(script[2] ?? '')) {
      if (Object.hasOwn(VENDOR_IMPORT_MAP, spec)) collectedSpecifiers.add(spec);
    }
  }
  for (const css of [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)]) {
    void css;
  }

  // Uploaded assets + external URL neutralization on the final markup.
  html = processDocumentText(html, assets);
  return html;
}

async function buildHtmlHtml(
  snapshot: ResolvedInspectionSnapshot,
  assets: Record<string, InspectAsset>,
  ctx: RenderContext,
): Promise<string> {
  const files = snapshot.files && Object.keys(snapshot.files).length > 0 ? snapshot.files : null;
  const collectedSpecifiers = new Set<string>();
  const entry = pickHtmlEntry(files, snapshot.content);
  let html = await transformHtmlBundle(entry, files, assets, ctx, collectedSpecifiers);
  const sourceText = [entry, ...Object.values(files ?? {}), snapshot.compiledJs ?? ''].join('\n');
  if (REACT_USAGE_RE.test(sourceText)) {
    for (const spec of REACT_CORE_SPECIFIERS) collectedSpecifiers.add(spec);
  }
  if (XYFLOW_USAGE_RE.test(sourceText)) collectedSpecifiers.add('@xyflow/react');
  if (/\bkatex\b|data-math|\\\(/i.test(sourceText)) collectedSpecifiers.add('katex');

  const hasAuthoredImportMap = /<script\b[^>]*\btype\s*=\s*(?:"importmap"|'importmap'|importmap)\b/i.test(html);
  const importMap = hasAuthoredImportMap ? '' : await buildImportMap(collectedSpecifiers, ctx);
  const tailwindRaw = await ctx.vendor.read('/vendor/tailwind-browser.js');
  let tailwindHead = '';
  if (tailwindRaw) {
    const tailwindText = stripSourceMapComments(tailwindRaw.toString('utf8'));
    ctx.files['vendor/tailwind-browser.js'] = tailwindText;
    const tailwindSri = sriFor(ctx.manifest, '/vendor/tailwind-browser.js', Buffer.from(tailwindText, 'utf8'), tailwindRaw);
    tailwindHead = `<script src="${INSPECTION_ARTIFACT_ORIGIN}/vendor/tailwind-browser.js" integrity="${escapeHtmlAttribute(tailwindSri)}" crossorigin="anonymous" data-curio-vendor="tailwind-browser.js" data-curio-sri="${escapeHtmlAttribute(tailwindSri)}"></script>`;
  }
  const reactShim = collectedSpecifiers.has('react')
    ? `<script type="module">
  import * as __reactNs from 'react';
  import * as __reactDomNs from 'react-dom';
  import * as __reactDomClientNs from 'react-dom/client';
  import * as __reactJsxNs from 'react/jsx-runtime';
  globalThis.__curioReact = __reactNs;
  globalThis.__curioReactDOM = __reactDomNs;
  globalThis.__curioReactDOMClient = __reactDomClientNs;
  globalThis.__curioReactJsx = __reactJsxNs;
</script>`
    : '';
  const head = [
    importMap,
    reactShim,
    tailwindHead,
    offlineCurioBootstrap(ctx.offerEphemeralStorage),
  ].filter(Boolean).join('\n');
  html = injectIntoHead(html, head);
  // Remove any authored CSP meta so our strict offline policy is the single authoritative one.
  html = html.replace(/<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>/gi, '');
  // Rebuild with our strict CSP/theme shell metadata while preserving the authored markup.
  if (/<html\b/i.test(html)) {
    html = html.replace(/<html\b([^>]*)>/i, (_match, attrs: string) => {
      const cleaned = attrs.replace(/\bdata-theme\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '').trimEnd();
      return `<html${cleaned} data-theme="${escapeHtmlAttribute(ctx.theme)}">`;
    });
  }
  const meta = [
    `<meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(INSPECTION_HTML_CSP)}">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<meta name="referrer" content="no-referrer">`,
    `<meta name="curio-capability-limitations" content="${escapeHtmlAttribute(inspectionCapabilityLimitations(ctx.offerEphemeralStorage).join(','))}">`,
  ].join('\n');
  if (/<head\b/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (tag) => `${tag}\n${meta}`);
  } else {
    html = `<!doctype html><html lang="en" data-theme="${escapeHtmlAttribute(ctx.theme)}"><head>${meta}</head><body>${html}</body></html>`;
  }
  if (!/<title\b/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (tag) => `${tag}\n<title>${escapeHtmlText(snapshot.title || 'Curio inspection')}</title>`);
  }
  const doctype = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype\s+html[^>]*>/i.exec(html);
  if (!doctype) html = `<!doctype html>\n${html.trimStart()}`;
  return html;
}

function findRealOpenTag(html: string, target: 'head' | 'html'): { start: number; end: number } | null {
  const lower = html.toLowerCase();
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) return null;
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (lower.startsWith('<!', lt) || lower.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt);
      i = end === -1 ? html.length : end + 1;
      continue;
    }
    let quote: string | null = null;
    let end = -1;
    for (let j = lt + 1; j < html.length; j += 1) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '>') {
        end = j;
        break;
      }
    }
    if (end === -1) return null;
    const raw = html.slice(lt, end + 1);
    const match = raw.match(/^<\s*(\/)?\s*([a-zA-Z][a-zA-Z0-9:-]*)/);
    if (!match) {
      i = end + 1;
      continue;
    }
    const closing = Boolean(match[1]);
    const name = (match[2] ?? '').toLowerCase();
    if (!closing && ['script', 'style', 'textarea', 'title', 'template', 'noscript'].includes(name)) {
      const closeRe = new RegExp(`</\\s*${name}\\s*>`, 'i');
      const closeMatch = closeRe.exec(html.slice(end + 1));
      i = closeMatch ? end + 1 + closeMatch.index + closeMatch[0].length : html.length;
      continue;
    }
    if (!closing && name === target) return { start: lt, end: end + 1 };
    i = end + 1;
  }
  return null;
}

function injectIntoHead(html: string, head: string): string {
  const headTag = findRealOpenTag(html, 'head');
  if (headTag) return `${html.slice(0, headTag.end)}\n${head}\n${html.slice(headTag.end)}`;
  const htmlTag = findRealOpenTag(html, 'html');
  if (htmlTag) return `${html.slice(0, htmlTag.end)}<head>\n${head}\n</head>${html.slice(htmlTag.end)}`;
  return `<!doctype html>\n<html lang="en">\n<head>\n${head}\n</head>\n<body>\n${html}\n</body>\n</html>`;
}


/** Remove HTML comments (speaker notes / hidden markup) outside fenced code blocks. */
function stripHtmlComments(markdownText: string): string {
  const lines = markdownText.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceMarker = '';
  let chunk: string[] = [];
  const flush = (): void => {
    if (chunk.length === 0) return;
    out.push(chunk.join('\n').replace(/<!--[\s\S]*?-->/g, ''));
    chunk = [];
  };
  for (const line of lines) {
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      const marker = fence[1]![0]!;
      if (!inFence) {
        flush();
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        out.push(line);
        inFence = false;
        fenceMarker = '';
        continue;
      }
      out.push(line);
      continue;
    }
    if (inFence) out.push(line);
    else chunk.push(line);
  }
  flush();
  return out.join('\n');
}

/* ------------------------------ markdown ------------------------------ */

function buildMarkdownRenderer(onMermaid: () => void) {
  const md = markdownit('default', { html: false });
  const defaultFence = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    if (!token) return defaultFence ? defaultFence(tokens, idx, options, env, self) : '';
    const source = token.content ?? '';
    const firstLine = source.trimStart().split('\n')[0]?.trim() ?? '';
    if (MERMAID_DIRECTIVE_RE.test(firstLine)) {
      onMermaid();
      return `<div class="curio-mermaid-source" data-mermaid-source="true"><pre>${escapeHtmlText(source)}</pre></div>`;
    }
    return defaultFence ? defaultFence(tokens, idx, options, env, self) : '';
  };
  return md;
}

const DOCUMENT_CSS = `<style>
  body { margin: 0 auto; padding: 40px 24px 64px; max-width: 860px; }
  h1, h2, h3, h4 { line-height: 1.25; margin: 1.4em 0 0.5em; }
  h1 { font-size: 2em; } h2 { font-size: 1.5em; } h3 { font-size: 1.17em; }
  code, pre { font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; font-size: 0.9em; }
  pre { background: var(--curio-weak); padding: 12px 14px; border-radius: 6px; overflow: auto; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid var(--curio-line); padding: 6px 10px; text-align: left; }
  blockquote { margin: 0.8em 0; padding-left: 14px; border-left: 3px solid var(--curio-line); color: #6b7280; }
  img { max-width: 100%; }
  hr { border: none; border-top: 1px solid var(--curio-line); margin: 1.2em 0; }
  .curio-mermaid-source { display: none; }
  .curio-mermaid-figure { display: flex; justify-content: center; align-items: center; padding: 24px; }
  .curio-mermaid-figure svg { max-width: 100%; height: auto; }
</style>`;

async function mermaidScript(context: RenderContext): Promise<{ head: string[]; render: string } | null> {
  const raw = await context.vendor.read('/vendor/mermaid.js');
  if (!raw) return null;
  let source = stripSourceMapComments(raw.toString('utf8'));
  // The inline module does not need its trailing export list; keep the live API object in scope.
  source = source.replace(/export\s*\{[^}]*\};?\s*$/,'');
  const api = /(?:^|[,;])\s*([A-Za-z_$][\w$]*)\s*=\s*\{\s*startOnLoad\s*:/.exec(source);
  if (!api?.[1]) {
    throw new ServiceError(503, 'vendor_unavailable', 'The vendored Mermaid bundle has an unexpected shape.', {
      file: 'mermaid.js',
    });
  }
  const apiName = api[1];
  const scriptBody = `${escapeScriptBody(source)}
;(async function () {
  try {
    var mermaid = ${apiName};
    var theme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'neutral';
    mermaid.initialize({ startOnLoad: false, theme: theme, securityLevel: 'strict', htmlLabels: false, flowchart: { htmlLabels: false } });
    var blocks = Array.from(document.querySelectorAll('[data-mermaid-source]'));
    for (var i = 0; i < blocks.length; i += 1) {
      var block = blocks[i];
      var diagramSource = (block.querySelector('pre') || block).textContent || '';
      try {
        var rendered = await mermaid.render('curio-inspection-mermaid-' + (i + 1), diagramSource);
        var wrapper = document.createElement('div');
        wrapper.className = 'curio-mermaid-figure';
        wrapper.setAttribute('data-testid', 'mermaid-figure');
        wrapper.innerHTML = rendered.svg;
        block.replaceWith(wrapper);
      } catch (err) { /* keep the source block as fallback */ }
    }
  } catch (err) { /* keep source blocks */ }
})();`;
  return { head: [], render: `<script type="module">${escapeScriptBody(scriptBody)}</script>` };
}

async function buildMarkdownHtml(
  snapshot: ResolvedInspectionSnapshot,
  assets: Record<string, InspectAsset>,
  context: RenderContext,
): Promise<string> {
  let usedMermaid = false;
  const renderer = buildMarkdownRenderer(() => {
    usedMermaid = true;
  });
  const rendered = renderer.render(stripHtmlComments(snapshot.content ?? '')) as string;
  const content = processDocumentText(rendered, assets);
  let mermaidHead: string[] = [];
  let mermaidRender = '';
  if (usedMermaid) {
    const mermaid = await mermaidScript(context);
    if (!mermaid) {
      throw new ServiceError(503, 'vendor_unavailable', 'Markdown Mermaid rendering needs the vendored mermaid bundle.', {
        file: 'mermaid.js',
      });
    }
    mermaidHead = mermaid.head;
    mermaidRender = mermaid.render;
  }
  return documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    head: [...mermaidHead],
    body: `${DOCUMENT_CSS}<main class="curio-markdown">${content}</main>${mermaidRender}`,
  });
}

/* ------------------------------- slides ------------------------------- */

function slideCss(): string {
  return `<style>
  html, body { width: 100%; height: 100%; overflow-x: hidden; }
  body { margin: 0; background: #0d1b2a; color: #f8fafc; }
  .curio-slide-host { width: 100%; display: flex; justify-content: center; align-items: flex-start; padding: 0; }
  .curio-slide { position: relative; width: 960px; height: 540px; box-sizing: border-box; overflow: hidden; background: #10243a; color: #f8fafc; transform-origin: top left; flex: none; }
  .curio-slide.is-cover { background: linear-gradient(135deg, #0d1b2a 0%, #16324f 100%); }
  .curio-slide__frame { position: absolute; inset: 0; padding: 56px 64px; box-sizing: border-box; overflow: hidden; }
  .curio-slide__content { font-size: 26px; line-height: 1.35; width: 100%; transform-origin: top left; }
  .curio-slide__content h1 { font-size: 56px; line-height: 1.1; margin: 0 0 24px; font-weight: 700; }
  .curio-slide__content h2 { font-size: 42px; line-height: 1.15; margin: 0 0 20px; font-weight: 650; }
  .curio-slide__content h3 { font-size: 32px; margin: 0 0 16px; }
  .curio-slide__content p, .curio-slide__content ul, .curio-slide__content ol { margin: 0 0 16px; }
  .curio-slide__content ul, .curio-slide__content ol { padding-left: 1.2em; }
  .curio-slide__content pre { background: rgba(255,255,255,0.08); padding: 14px 16px; border-radius: 8px; font-size: 18px; overflow: hidden; }
  .curio-slide__content table { border-collapse: collapse; width: 100%; font-size: 18px; }
  .curio-slide__content th, .curio-slide__content td { border: 1px solid rgba(255,255,255,0.22); padding: 6px 10px; }
  .curio-slide__content img { max-width: 100%; max-height: 360px; }
  .curio-slide__num { position: absolute; right: 24px; bottom: 16px; font-size: 16px; opacity: 0.7; }
  .curio-slide[hidden] { display: none; }
</style>`;
}

function slideFitScript(): string {
  return `<script>
(function () {
  function fit() {
    var hosts = Array.from(document.querySelectorAll('.curio-slide-host'));
    for (var i = 0; i < hosts.length; i += 1) {
      var host = hosts[i];
      var slide = host.querySelector('.curio-slide');
      if (!slide) continue;
      var width = host.clientWidth || window.innerWidth || 960;
      var height = window.innerHeight || 540;
      var scale = Math.min(width / 960, height / 540);
      if (!isFinite(scale) || scale <= 0) scale = 1;
      slide.style.transform = 'scale(' + scale + ')';
      host.style.height = Math.round(540 * scale) + 'px';
    }
  }
  window.addEventListener('resize', fit);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fit); else fit();
  setTimeout(fit, 0);
})();
</script>`;
}

function buildSlidesHtml(
  snapshot: ResolvedInspectionSnapshot,
  assets: Record<string, InspectAsset>,
  context: { theme: InspectTheme; offerEphemeralStorage: boolean; slide?: number | undefined },
): string {
  const slides = splitSlides(snapshot.content ?? '');
  const selected = context.slide;
  if (selected !== undefined && (selected < 1 || selected > slides.length)) {
    throw unprocessable(
      'slide_out_of_range',
      `Slide ${selected} does not exist; this deck has ${slides.length} slide(s).`,
      { limit: slides.length, observed: selected, slide: selected },
    );
  }
  const renderer = markdownit('default', { html: false });
  const sections = slides
    .filter((slide) => selected === undefined || slide.index === selected)
    .map((slide) => {
      // `slide.markdown` is the body with speaker notes removed by shared `splitSlides`.
      const inner = processDocumentText(renderer.render(stripHtmlComments(slide.markdown)) as string, assets);
      return `<div class="curio-slide-host" data-slide-host="${slide.index}">
  <section class="curio-slide${slide.index === 1 ? ' is-cover' : ''}" id="slide-${slide.index}" data-slide-index="${slide.index}" aria-label="Slide ${slide.index}">
    <div class="curio-slide__frame"><div class="curio-slide__content">${inner}</div></div>
    <span class="curio-slide__num" aria-hidden="true">${slide.index}</span>
  </section>
</div>`;
    })
    .join('\n');
  return documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    head: [slideCss()],
    body: `${sections}\n${slideFitScript()}`,
  });
}

/* ----------------------------- Mermaid / SVG ----------------------------- */

async function buildMermaidHtml(
  snapshot: ResolvedInspectionSnapshot,
  context: RenderContext,
): Promise<string> {
  const mermaid = await mermaidScript(context);
  if (!mermaid) {
    throw new ServiceError(503, 'vendor_unavailable', 'Mermaid inspection needs the vendored mermaid bundle.', {
      file: 'mermaid.js',
    });
  }
  const source = snapshot.content ?? '';
  const escapedSource = escapeHtmlText(source);
  return documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    head: mermaid.head,
    body: `<style>
      body { margin: 0; padding: 24px; display: flex; align-items: center; justify-content: center; min-height: 100vh; box-sizing: border-box; }
      .curio-mermaid-figure { max-width: 100%; }
      .curio-mermaid-figure svg { max-width: 100%; height: auto; }
    </style>
    <div class="curio-mermaid-source" data-mermaid-source="true" data-testid="mermaid-figure"><pre>${escapedSource}</pre></div>
    ${mermaid.render}`,
  });
}

function buildSvgHtml(
  snapshot: ResolvedInspectionSnapshot,
  context: { theme: InspectTheme; offerEphemeralStorage: boolean },
): string {
  const sanitized = sanitizeSvg(snapshot.content ?? '').svg;
  if (!/<svg[\s>]/i.test(sanitized)) {
    throw unprocessable('svg_invalid', 'The SVG has no renderable root element.');
  }
  const dataUrl = `data:image/svg+xml;utf8,${encodeURIComponent(sanitized)}`;
  return documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    body: `<style>
      body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; background: #ffffff; }
      html[data-theme="dark"] body { background: #0f172a; }
      img { max-width: 100%; height: auto; display: block; }
    </style>
    <div class="diagram-canvas diagram-canvas--svg" data-testid="svg-viewer"><img src="${escapeHtmlAttribute(dataUrl)}" alt="SVG artifact"></div>`,
  });
}

/* --------------------------- other formats --------------------------- */

function parseCsvRows(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function buildCsvHtml(
  snapshot: ResolvedInspectionSnapshot,
  context: { theme: InspectTheme; offerEphemeralStorage: boolean },
): string {
  const rows = parseCsvRows(snapshot.content ?? '');
  const header = rows[0] ?? [];
  const bodyRows = rows.slice(1);
  const table = `<table class="curio-csv"><thead><tr>${header.map((cell) => `<th>${escapeHtmlText(cell)}</th>`).join('')}</tr></thead><tbody>${bodyRows
    .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtmlText(cell)}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
  return documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    body: `${DOCUMENT_CSS}<main>${table}</main>`,
  });
}

function buildExcalidrawHtml(
  snapshot: ResolvedInspectionSnapshot,
  context: { theme: InspectTheme; offerEphemeralStorage: boolean },
): string {
  let parsed: { elements?: Array<Record<string, unknown>>; appState?: Record<string, unknown> } = {};
  try {
    parsed = JSON.parse(snapshot.content ?? '{}') as typeof parsed;
  } catch {
    parsed = {};
  }
  const elements = Array.isArray(parsed.elements) ? parsed.elements.slice(0, 5000) : [];
  const nums = elements.flatMap((element) => [element.x, element.y, element.width, element.height]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const minX = nums.length > 0 ? Math.min(...elements.map((e) => Number(e.x) || 0)) : 0;
  const minY = nums.length > 0 ? Math.min(...elements.map((e) => Number(e.y) || 0)) : 0;
  const maxX = Math.max(minX + 640, ...elements.map((e) => (Number(e.x) || 0) + (Number(e.width) || 0)));
  const maxY = Math.max(minY + 480, ...elements.map((e) => (Number(e.y) || 0) + (Number(e.height) || 0)));
  const width = Math.max(1, Math.min(maxX - minX, 10000));
  const height = Math.max(1, Math.min(maxY - minY, 10000));
  const shapes = elements.map((element) => {
    const type = String(element.type ?? '');
    const x = (Number(element.x) || 0) - minX;
    const y = (Number(element.y) || 0) - minY;
    const w = Math.max(0, Number(element.width) || 0);
    const h = Math.max(0, Number(element.height) || 0);
    const stroke = escapeHtmlAttribute(String(element.strokeColor ?? '#1e293b'));
    const fill = escapeHtmlAttribute(String(element.backgroundColor ?? 'transparent'));
    if (type === 'rectangle' || type === 'diamond') {
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" stroke="${stroke}" stroke-width="2"${type === 'diamond' ? ` transform="rotate(45 ${x + w / 2} ${y + h / 2})"` : ''}/>`;
    }
    if (type === 'ellipse') {
      return `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" fill="${fill}" stroke="${stroke}" stroke-width="2"/>`;
    }
    if (type === 'line' || type === 'arrow' || type === 'freedraw') {
      return `<rect x="${Math.min(x, x + w)}" y="${Math.min(y, y + h)}" width="${Math.max(1, Math.abs(w))}" height="${Math.max(1, Math.abs(h))}" fill="none" stroke="${stroke}" stroke-width="2"/>`;
    }
    if (type === 'text') {
      return `<text x="${x}" y="${y + 16}" fill="${stroke}" font-size="16">${escapeHtmlText(String(element.text ?? '').slice(0, 2000))}</text>`;
    }
    return '';
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Excalidraw diagram">${shapes}</svg>`;
  return documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    body: `<style>body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; } svg { max-width: 100%; height: auto; }</style><main>${svg}</main>`,
  });
}

function buildCodeHtml(
  snapshot: ResolvedInspectionSnapshot,
  context: { theme: InspectTheme; offerEphemeralStorage: boolean },
): string {
  const content = snapshot.content ?? '';
  return documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    body: `${DOCUMENT_CSS}<main><pre class="curio-code"><code data-language="${escapeHtmlAttribute(snapshot.language ?? 'text')}">${escapeHtmlText(content)}</code></pre></main>`,
  });
}

function buildJsonHtml(
  snapshot: ResolvedInspectionSnapshot,
  context: { theme: InspectTheme; offerEphemeralStorage: boolean },
): string {
  let pretty = snapshot.content ?? '';
  try {
    pretty = JSON.stringify(JSON.parse(pretty), null, 2);
  } catch {
    // Publishing validation already rejected invalid JSON; keep raw text if it ever slips through.
  }
  return documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    body: `${DOCUMENT_CSS}<main><pre class="curio-json"><code>${escapeHtmlText(pretty)}</code></pre></main>`,
  });
}

/* --------------------------- render snapshots --------------------------- */

export interface BuildInspectSnapshotOptions {
  policy: Pick<PolicyValues, 'CAP_STORAGE'>;
  assets: Record<string, InspectAsset>;
  vendorDir?: string | undefined;
  theme: InspectTheme;
  slide?: number | undefined;
}

interface RenderedInspectionDocument {
  mode: 'html' | 'files';
  html?: string;
  files?: Record<string, string>;
  extraAssets: Record<string, InspectAsset>;
}

async function renderForSnapshot(
  snapshot: ResolvedInspectionSnapshot,
  options: BuildInspectSnapshotOptions,
): Promise<RenderedInspectionDocument> {
  const vendorDir = options.vendorDir ?? defaultVendorDir();
  const context: RenderContext = {
    theme: options.theme,
    vendorDir,
    offerEphemeralStorage: snapshot.capabilities.includes('storage') && options.policy.CAP_STORAGE,
    vendor: new InspectionVendorReader(vendorDir),
    manifest: loadVendorManifest(vendorDir),
    files: {},
    extraAssets: {},
  };
  if (![
    MIME.HTML,
    MIME.REACT,
    MIME.MARKDOWN,
    MIME.SLIDES,
    MIME.SVG,
    MIME.MERMAID,
    MIME.EXCALIDRAW,
    MIME.CSV,
    MIME.JSON,
    MIME.PLAIN,
    MIME.CODE,
    MIME.BOARD,
  ].includes(snapshot.type as never)) {
    throw new ServiceError(
      422,
      'unsupported',
      `Artifact type "${snapshot.type}" cannot be rendered for inspection.`,
    );
  }
  const bundle = snapshot.type === MIME.HTML || snapshot.type === MIME.REACT;
  let html: string;
  switch (snapshot.type) {
    case MIME.HTML:
      html = await buildHtmlHtml(snapshot, options.assets, context);
      break;
    case MIME.REACT:
      html = await buildReactHtml(snapshot, options.assets, context);
      break;
    case MIME.MARKDOWN:
      html = await buildMarkdownHtml(snapshot, options.assets, context);
      break;
    case MIME.SLIDES:
      html = buildSlidesHtml(snapshot, options.assets, { ...context, slide: options.slide });
      break;
    case MIME.MERMAID:
      html = await buildMermaidHtml(snapshot, context);
      break;
    case MIME.SVG:
      html = buildSvgHtml(snapshot, context);
      break;
    case MIME.EXCALIDRAW:
      html = buildExcalidrawHtml(snapshot, context);
      break;
    case MIME.CSV:
      html = buildCsvHtml(snapshot, context);
      break;
    case MIME.JSON:
      html = buildJsonHtml(snapshot, context);
      break;
    case MIME.CODE:
    case MIME.PLAIN:
    case MIME.BOARD:
      html = buildCodeHtml(snapshot, context);
      break;
    default:
      throw new ServiceError(422, 'unsupported', `Artifact type "${snapshot.type}" cannot be rendered for inspection.`);
  }
  if (bundle) {
    context.files['index.html'] = html;
    return { mode: 'files', files: context.files, extraAssets: context.extraAssets };
  }
  return { mode: 'html', html, extraAssets: context.extraAssets };
}

function finiteHtmlCheck(html: string, label: string): void {
  if (html.trim().length === 0) {
    throw new ServiceError(422, 'render_failed', `${label} produced an empty inspection document.`, { reason: 'invalid_payload' });
  }
  const bytes = utf8ByteSize(html);
  if (bytes > MAX_INSPECT_RENDER_HTML_BYTES) {
    throw payloadTooLarge(
      `${label} is ${bytes} bytes, exceeding the inspection HTML limit of ${MAX_INSPECT_RENDER_HTML_BYTES} bytes.`,
      { limit: MAX_INSPECT_RENDER_HTML_BYTES, observed: bytes },
    );
  }
}

function hashInspectionFiles(files: Record<string, string>): string {
  const hash = createHash('sha256');
  hash.update('inspection-files\n');
  for (const key of Object.keys(files).sort()) {
    hash.update(`${key}\n${files[key] ?? ''}\n`);
  }
  return hash.digest('hex');
}

function checkInspectionFiles(files: Record<string, string>): void {
  const keys = Object.keys(files);
  if (keys.length > MAX_INSPECT_FILES) {
    throw payloadTooLarge(
      `Inspection snapshot has ${keys.length} files, exceeding the limit of ${MAX_INSPECT_FILES} files.`,
      { limit: MAX_INSPECT_FILES, observed: keys.length },
    );
  }
  let total = 0;
  for (const key of keys) {
    const value = files[key] ?? '';
    total += utf8ByteSize(value);
  }
  if (total > MAX_INSPECT_SOURCE_BYTES) {
    throw payloadTooLarge(
      `Inspection snapshot files total ${total} bytes, exceeding the limit of ${MAX_INSPECT_SOURCE_BYTES} bytes.`,
      { limit: MAX_INSPECT_SOURCE_BYTES, observed: total },
    );
  }
}

function checkInspectionAssets(assets: Record<string, InspectAsset>): void {
  const keys = Object.keys(assets);
  if (keys.length > MAX_INSPECT_FILES) {
    throw payloadTooLarge(
      `Inspection snapshot has ${keys.length} assets, exceeding the limit of ${MAX_INSPECT_FILES} assets.`,
      { limit: MAX_INSPECT_FILES, observed: keys.length },
    );
  }
  let total = 0;
  for (const key of keys) {
    const pathResult = validateBundlePath(key);
    if (!pathResult.ok) {
      throw unprocessable('asset_invalid', `Invalid inspection asset path "${key}": ${pathResult.message}`, { path: key });
    }
    const asset = assets[key];
    if (asset) total += asset.byte_length;
  }
  if (total > MAX_INSPECT_ASSET_BYTES) {
    throw payloadTooLarge(
      `Inspection snapshot assets total ${total} bytes, exceeding the limit of ${MAX_INSPECT_ASSET_BYTES} bytes.`,
      { limit: MAX_INSPECT_ASSET_BYTES, observed: total },
    );
  }
}

/** Build one validated offline snapshot for a resolved source snapshot. */
export async function buildInspectionSnapshot(
  snapshot: ResolvedInspectionSnapshot,
  options: BuildInspectSnapshotOptions,
): Promise<InspectRenderSnapshot> {
  const rendered = await renderForSnapshot(snapshot, options);
  const mergedAssets: Record<string, InspectAsset> = { ...options.assets, ...rendered.extraAssets };
  if (Object.keys(mergedAssets).length > 0) checkInspectionAssets(mergedAssets);
  const assets = Object.keys(mergedAssets).length > 0 ? mergedAssets : undefined;
  let provenance: ResolvedInspectionSnapshot['provenance'] & { rendered_sha256: string };
  let representation: { files: Record<string, string> } | { rendered_html: string };
  if (rendered.mode === 'files') {
    const files = rendered.files ?? {};
    checkInspectionFiles(files);
    if (!files['index.html'] || files['index.html'].trim().length === 0) {
      throw new ServiceError(422, 'render_failed', 'Inspection bundle produced an empty entry document.', { reason: 'invalid_payload' });
    }
    provenance = { ...snapshot.provenance, rendered_sha256: hashInspectionFiles(files) };
    representation = { files };
  } else {
    const html = rendered.html ?? '';
    finiteHtmlCheck(html, 'Inspection document');
    provenance = { ...snapshot.provenance, rendered_sha256: sha256(html) };
    representation = { rendered_html: html };
  }
  return inspectRenderSnapshotSchema.parse({
    provenance,
    type: snapshot.type,
    title: snapshot.title,
    language: snapshot.language,
    ...representation,
    ...(assets ? { assets } : {}),
  });
}

export interface BuildInspectRenderPackageInput {
  jobId: string;
  resolved: ResolvedInspectionSource;
  /** Bounded clean assets loaded for the resolved artifact (`loadInspectionAssets`). */
  assets: Record<string, InspectAsset>;
  policy: Pick<PolicyValues, 'CAP_STORAGE'>;
  options: InspectOptions;
  vendorDir?: string | undefined;
}

/** Build the complete offline job package for one single-viewport worker job. */
export async function buildInspectRenderPackage(
  input: BuildInspectRenderPackageInput,
): Promise<InspectRenderPackage> {
  if (input.options.slide !== undefined && input.resolved.primary.type !== MIME.SLIDES) {
    throw invalidRequest('slide selection is only valid for slide deck sources.');
  }
  if (input.options.comparison !== undefined && !input.resolved.compare) {
    throw invalidRequest('Comparison thresholds require a compared published version.');
  }
  const snapshotOptions: BuildInspectSnapshotOptions = {
    policy: input.policy,
    assets: input.assets,
    vendorDir: input.vendorDir,
    theme: input.options.theme,
    slide: input.options.slide,
  };
  const source = await buildInspectionSnapshot(input.resolved.primary, snapshotOptions);
  let compareSource: InspectRenderSnapshot | undefined;
  if (input.resolved.compare) {
    if (input.resolved.compare.type !== input.resolved.primary.type) {
      throw invalidRequest('Compared snapshots must have the same artifact type.');
    }
    compareSource = await buildInspectionSnapshot(input.resolved.compare, snapshotOptions);
  }
  const pkg = {
    job_id: input.jobId,
    source,
    ...(compareSource ? { compare_source: compareSource } : {}),
    options: input.options,
  };
  return inspectRenderPackageSchema.parse(pkg);
}

export const buildInspectSnapshot = buildInspectionSnapshot;
export const buildInspectionRenderPackage = buildInspectRenderPackage;

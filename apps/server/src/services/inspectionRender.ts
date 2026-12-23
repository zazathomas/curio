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
  hashInspectionFiles,
  inspectRenderPackageSchema,
  inspectRenderSnapshotSchema,
  inspectionSceneBounds,
  inspectionSceneElements,
  inspectionSceneStyle,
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

/** Charge expansions before copying bytes, across the entire snapshot (including all slides). */
class RenderBudget {
  private used = 0;

  constructor(private readonly limit: number) {}

  check(bytes: number): void {
    const observed = this.used + bytes;
    if (observed > this.limit) {
      throw payloadTooLarge(
        `Inspection resources require ${observed} bytes, exceeding the limit of ${this.limit} bytes.`,
        { limit: this.limit, observed },
      );
    }
  }

  charge(bytes: number): void {
    this.check(bytes);
    this.used += bytes;
  }
}

class InspectionVendorReader {
  private readonly cache = new Map<string, Promise<Buffer | null>>();
  private rootReal: Promise<string | null> | null = null;

  private readonly manifest: VendorManifest | null;

  constructor(private readonly root: string, readonly budget: RenderBudget) {
    this.manifest = loadVendorManifest(root);
  }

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
        this.budget.charge(info.size);
        const raw = await readFile(target);
        const expected = this.manifest?.files?.[relative]?.sri ??
          (relative === 'tailwind-browser.js' ? this.manifest?.tailwind?.sri : undefined);
        if (expected && sha384(raw) !== expected) {
          throw new ServiceError(503, 'vendor_unavailable', 'Inspection vendor integrity check failed.');
        }
        return raw;
      } catch (error) {
        if (error instanceof ServiceError) throw error;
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

// Advance monotonically even when thousands of openers have no terminator.
function stripDelimited(text: string, opener: RegExp, end: string): string {
  const parts: string[] = [];
  let cursor = 0;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const close = text.indexOf(end, opener.lastIndex);
    if (close === -1) break;
    parts.push(text.slice(cursor, match.index));
    cursor = opener.lastIndex = close + end.length;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

function stripSourceMapComments(text: string): string {
  return stripDelimited(text.replace(/\/\/[#@]\s*sourceMappingURL=\S*/g, ''), /\/\*[#@]\s*sourceMappingURL=/g, '*/');
}

function dataUri(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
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
  /(?:https?:\/\/[A-Za-z0-9.-]+(?::\d+)?)?\/api\/v1\/artifacts\/[^/"'\s)\\]+\/assets\/([A-Za-z0-9_-]+)(?:\/[^"'\s)\\]*)?|(?<![\w./-])(?:(?:https?:)?\/\/(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:.]+\])(?::\d+)?)?\/(?:api\/v1\/render\/)?assets\/([A-Za-z0-9_-]+)\/[A-Za-z0-9_.@+~-]+(?:\/[A-Za-z0-9_.@+~/-]*)?/g;

type BundleFiles = Record<string, string> | null;

function inlineUploadedAssets(text: string, assets: Record<string, InspectAsset>, budget: RenderBudget, files?: BundleFiles): string {
  return text.replace(ARTIFACT_ASSET_URL, (match, rawId: string | undefined, signedId: string | undefined) => {
    // Only the root-relative render route overlaps bundle paths. Reserve real expiry.MAC tokens.
    if (files && match.startsWith('/assets/') && Object.hasOwn(files, match.slice(1)) &&
        !/^\/assets\/[^/]+\/\d+\.[\w-]{43}(?:\/|$)/.test(match)) return match;
    const id = rawId ?? signedId;
    const asset = id && Object.hasOwn(assets, id) ? assets[id] : undefined;
    if (!asset) return 'data:,';
    budget.charge(asset.data_base64.length + asset.mime.length + 13);
    return assetDataUri(asset);
  });
}

function rewriteUrlLiteral(value: string, budget: RenderBudget): string {
  const trimmed = value.trim();
  if (trimmed.startsWith(`${INSPECTION_ARTIFACT_ORIGIN}/`) || !/^(?:https?:)?\/\//i.test(trimmed)) return value;
  const blocked = `${INSPECTION_OFFLINE_ORIGIN}/blocked`;
  budget.charge(Math.max(0, blocked.length - value.length));
  return blocked;
}

/** Stop at either parenthesis, even on malformed input. Never rescan a nested url( prefix. */
const CSS_URL = /url\(([^()]*)\)/gi;

function cssUrlArgument(raw: string): string {
  const value = raw.trim();
  const quote = value[0];
  return (quote === '"' || quote === "'") && value.endsWith(quote) ? value.slice(1, -1).trim() : value;
}

/** Rewrite external resource attributes/CSS URLs to the synthetic offline origin. */
function rewriteExternalReferences(text: string, budget: RenderBudget): string {
  let out = text.replace(
    /(\b(?:src|href|poster|action|formaction|data|xlink:href)\s*=\s*)(["'])([^"']*)\2/gi,
    (match, prefix: string, quote: string, value: string) => {
      const rewritten = rewriteUrlLiteral(value, budget);
      return rewritten === value ? match : `${prefix}${quote}${rewritten}${quote}`;
    },
  );
  out = out.replace(
    /(\b(?:src|href|poster|action|formaction|data|xlink:href)\s*=\s*)([^\s"'`=<>]+)/gi,
    (match, prefix: string, value: string) => {
      const rewritten = rewriteUrlLiteral(value, budget);
      return rewritten === value ? match : `${prefix}${rewritten}`;
    },
  );
  out = out.replace(CSS_URL, (match, raw: string) => {
    const value = cssUrlArgument(raw);
    const rewritten = rewriteUrlLiteral(value, budget);
    return rewritten === value ? match : `url(${rewritten})`;
  });
  return out;
}

function processDocumentText(text: string, assets: Record<string, InspectAsset>, budget: RenderBudget, files?: BundleFiles): string {
  return stripSourceMapComments(rewriteExternalReferences(inlineUploadedAssets(text, assets, budget, files), budget));
}

function processScriptText(text: string, assets: Record<string, InspectAsset>, budget: RenderBudget, files?: BundleFiles): string {
  // Redact direct fetch targets, not arbitrary string constants (e.g. SVG namespaces).
  // The response CSP and the worker's in-memory route allowlist enforce isolation.
  return stripSourceMapComments(inlineUploadedAssets(text, assets, budget, files)).replace(
    /(\bfetch\s*\(\s*)(["'])(https?:\/\/[^"'\s]*)\2/g,
    (_match, prefix: string, quote: string, url: string) => `${prefix}${quote}${rewriteUrlLiteral(url, budget)}${quote}`,
  );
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
  budget: RenderBudget;
  vendor: InspectionVendorReader;
  vendorScripts: Map<string, { url: string; sri: string }>;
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
  const cached = ctx.vendorScripts.get(relative);
  if (cached) return cached;
  if (Object.hasOwn(ctx.files, `vendor/${relative}`)) {
    throw unprocessable('unsupported', 'A bundle file conflicts with an offline vendor resource.');
  }
  const raw = await ctx.vendor.require(vendorPath);
  const rawText = stripSourceMapComments(raw.toString('utf8'));
  const text = relative === 'mermaid.js' ? ensureMermaidDefaultExport(rawText) : rawText;
  const bytes = Buffer.from(text, 'utf8');
  const key = `vendor/${relative}`;
  ctx.files[key] = text;
  const entry = { url: `${INSPECTION_ARTIFACT_ORIGIN}/vendor/${relative}`, sri: sha384(bytes) };
  ctx.vendorScripts.set(relative, entry);
  return entry;
}

async function inlineFontSources(css: string, vendor: InspectionVendorReader): Promise<string> {
  let out = '';
  let last = 0;
  for (const match of css.matchAll(CSS_URL)) {
    const index = match.index ?? 0;
    out += css.slice(last, index);
    const reference = cssUrlArgument(match[1]!);
    const bytes = /^fonts\/[^/]+\.woff2$/i.test(reference) ? await vendor.read(`/vendor/${reference}`) : null;
    if (bytes) {
      vendor.budget.charge(4 * Math.ceil(bytes.length / 3) + 32);
      out += `url("${dataUri('font/woff2', bytes)}")`;
    } else out += match[0];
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
  ctx.budget.charge(Buffer.byteLength(snapshot.compiledJs ?? ''));
  const files = snapshot.files;
  for (const [key, source] of Object.entries(files ?? {})) {
    if (!validateBundlePath(key).ok) throw invalidRequest('Invalid inspection bundle path.');
    // Keep runtime resources separate from generated entry points and vendor modules.
    if (key === 'index.html' || key === 'App.js' || key.startsWith('vendor/') || /\.[jt]sx?$/i.test(key)) continue;
    ctx.budget.charge(Buffer.byteLength(source));
    ctx.files[key] = processDocumentText(source, assets, ctx.budget, files);
  }
  const compiledJs = processScriptText(snapshot.compiledJs ?? '', assets, ctx.budget, files);
  ctx.files['App.js'] = compiledJs;
  const needed = new Set<string>(REACT_CORE_SPECIFIERS);
  for (const specifier of scanImportedSpecifiers(compiledJs)) {
    if (Object.hasOwn(VENDOR_IMPORT_MAP, specifier)) needed.add(specifier);
  }
  const importMap = await buildImportMap(needed, ctx);
  const { sri: tailwindSri } = await vendorJsFile(ctx, '/vendor/tailwind-browser.js');
  const stylesheets: string[] = [];
  if (needed.has('@xyflow/react') || needed.has('reactflow')) {
    const css = await ctx.vendor.require('/vendor/xyflow.css');
    const processed = await inlineFontSources(stripSourceMapComments(css.toString('utf8')), ctx.vendor);
    stylesheets.push(
      `<style data-curio-vendor="xyflow.css" data-curio-sri="${sha384(Buffer.from(processed))}">${escapeStyleBody(processed)}</style>`,
    );
  }
  if (needed.has('katex')) {
    const css = await ctx.vendor.require('/vendor/katex.min.css');
    const processed = await inlineFontSources(stripSourceMapComments(css.toString('utf8')), ctx.vendor);
    stylesheets.push(
      `<style data-curio-vendor="katex.min.css" data-curio-sri="${sha384(Buffer.from(processed))}">${escapeStyleBody(processed)}</style>`,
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

function collectImports(source: string, specifiers: Set<string>): void {
  for (const spec of scanImportedSpecifiers(source)) {
    if (Object.hasOwn(VENDOR_IMPORT_MAP, spec)) specifiers.add(spec);
  }
}

function isStylesheetLink(link: string): boolean {
  return /\brel\s*=\s*(?:"[^"]*stylesheet[^"]*"|'[^']*stylesheet[^']*'|stylesheet)/i.test(link) && /^<link\b/i.test(link);
}

function attrValue(tag: string, attribute: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : undefined;
}

async function transformHtmlBundle(
  entry: string,
  files: Record<string, string> | null,
  assets: Record<string, InspectAsset>,
  ctx: RenderContext,
  collectedSpecifiers: Set<string>,
): Promise<{ html: string; hasAuthoredImportMap: boolean }> {
  let hasAuthoredImportMap = false;
  // Preserve each file at its original URL. Chromium resolves module imports, stylesheet
  // URLs and execution attributes; no reference copies an entire resource into the entry.
  const sizes = new Map<string, number>();
  const referenced = new Set<string>();
  ctx.budget.charge(Buffer.byteLength(entry));
  for (const key of Object.keys(files ?? {})) {
    if (!validateBundlePath(key).ok) throw invalidRequest('Invalid inspection bundle path.');
  }
  for (const [key, source] of Object.entries(files ?? {})) {
    if (key === 'index.html') continue;
    ctx.budget.charge(Buffer.byteLength(source));
    const script = /\.m?js$/i.test(key);
    if (script) collectImports(source, collectedSpecifiers);
    const text = script ? processScriptText(source, assets, ctx.budget, files) : processDocumentText(source, assets, ctx.budget, files);
    ctx.files[key] = text;
    sizes.set(key, Buffer.byteLength(text));
  }

  // Bound aggregate browser resource work too, even when the package deduplicates files.
  function chargeReference(reference: string | undefined): void {
    if (!reference) return;
    const key = reference.trim().replace(/^\.?\//, '').split(/[?#]/, 1)[0]!;
    const size = sizes.get(key);
    if (size === undefined) return;
    if (referenced.has(key)) ctx.budget.charge(size);
    else referenced.add(key);
  }

  async function importMap(body: string): Promise<string> {
    type ImportMapShape = {
      imports?: Record<string, string>;
      scopes?: Record<string, Record<string, string>>;
      integrity?: Record<string, string>;
    };
    let parsed: ImportMapShape | null;
    try {
      parsed = JSON.parse(body.trim()) as ImportMapShape;
    } catch {
      parsed = null;
    }
    // Import maps can contain URLs in keys as well as values. Never turn signed
    // assets into module sources, even if the corresponding image is clean.
    if (!parsed || typeof parsed !== 'object') return inlineUploadedAssets(body, {}, ctx.budget, files);
    const map = parsed;
    if (map.integrity != null && (typeof map.integrity !== 'object' || Array.isArray(map.integrity))) {
      throw invalidRequest('Invalid import map integrity entries.');
    }
    const replaceEntries = async (entries: Record<string, string> | undefined): Promise<void> => {
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return;
      for (const [specifier, target] of Object.entries(entries)) {
        if (typeof target !== 'string' || !target.startsWith('/vendor/')) continue;
        const entry = await vendorJsFile(ctx, target);
        ctx.budget.charge(entry.url.length * 2 + entry.sri.length + 16);
        entries[specifier] = entry.url;
        map.integrity ??= {};
        map.integrity[entry.url] = entry.sri;
      }
    };
    await replaceEntries(map.imports);
    for (const scope of Object.values(map.scopes ?? {})) {
      if (scope && typeof scope === 'object') await replaceEntries(scope);
    }
    // Serialize first so JSON escapes (including escaped slashes) cannot hide a token.
    return escapeScriptBody(inlineUploadedAssets(JSON.stringify(map), {}, ctx.budget, files));
  }

  // Consume script bodies separately so markup/URL rewriting never touches JavaScript or
  // generated import maps. Append once in source order rather than rescanning expanded HTML.
  const tags = /<!--[\s\S]*?(?:-->|$)|<(script|link|img|source|video|audio)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  const scriptEnd = /<\/script\s*>/gi;
  let html = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = tags.exec(entry))) {
    html += processDocumentText(entry.slice(cursor, match.index), assets, ctx.budget, files);
    cursor = tags.lastIndex;
    const name = match[1]?.toLowerCase();
    let tag = match[0];
    const src = attrValue(tag, 'src');
    const href = isStylesheetLink(tag) ? attrValue(tag, 'href') : undefined;
    if (name === 'script' && src?.startsWith('/vendor/')) {
      const vendor = await vendorJsFile(ctx, src);
      const key = src.slice(1);
      if (!sizes.has(key)) {
        collectImports(ctx.files[key]!, collectedSpecifiers);
        sizes.set(key, Buffer.byteLength(ctx.files[key]!));
      }
      ctx.budget.charge(vendor.url.length + vendor.sri.length + 48);
      tag = tag.replace(/\s+(?:src|integrity|crossorigin)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=\s|>)/gi, '')
        .replace(/>$/, ` src="${vendor.url}" integrity="${vendor.sri}" crossorigin="anonymous">`);
    } else if (href?.startsWith('/vendor/') && !sizes.has(href.slice(1))) {
      const raw = await ctx.vendor.require(href);
      const css = await inlineFontSources(stripSourceMapComments(raw.toString('utf8')), ctx.vendor);
      ctx.files[href.slice(1)] = css;
      sizes.set(href.slice(1), Buffer.byteLength(css));
    }
    chargeReference(src ?? href ?? attrValue(tag, 'poster'));
    html += processDocumentText(tag, assets, ctx.budget, files);
    if (name !== 'script') continue;
    scriptEnd.lastIndex = cursor;
    const end = scriptEnd.exec(entry);
    const body = entry.slice(cursor, end?.index ?? entry.length);
    const type = attrValue(tag, 'type')?.toLowerCase();
    if (type === 'importmap') hasAuthoredImportMap = true;
    if (type === 'module' && !src) collectImports(body, collectedSpecifiers);
    html += type === 'importmap' ? await importMap(body) : processScriptText(body, assets, ctx.budget, files);
    html += end?.[0] ?? '';
    cursor = tags.lastIndex = end ? scriptEnd.lastIndex : entry.length;
  }
  return { html: html + processDocumentText(entry.slice(cursor), assets, ctx.budget, files), hasAuthoredImportMap };
}

async function buildHtmlHtml(
  snapshot: ResolvedInspectionSnapshot,
  assets: Record<string, InspectAsset>,
  ctx: RenderContext,
): Promise<string> {
  const files = snapshot.files && Object.keys(snapshot.files).length > 0 ? snapshot.files : null;
  const collectedSpecifiers = new Set<string>();
  const entry = files?.['index.html'] ?? snapshot.content ?? '';
  const transformed = await transformHtmlBundle(entry, files, assets, ctx, collectedSpecifiers);
  let html = transformed.html;
  const sourceText = [entry, ...Object.values(files ?? {}), snapshot.compiledJs ?? ''].join('\n');
  if (REACT_USAGE_RE.test(sourceText)) {
    for (const spec of REACT_CORE_SPECIFIERS) collectedSpecifiers.add(spec);
  }
  if (XYFLOW_USAGE_RE.test(sourceText)) collectedSpecifiers.add('@xyflow/react');
  if (/\bkatex\b|data-math|\\\(/i.test(sourceText)) collectedSpecifiers.add('katex');

  const { hasAuthoredImportMap } = transformed;
  const importMap = hasAuthoredImportMap ? '' : await buildImportMap(collectedSpecifiers, ctx);
  const tailwindRaw = await ctx.vendor.read('/vendor/tailwind-browser.js');
  let tailwindHead = '';
  if (tailwindRaw) {
    const { sri: tailwindSri } = await vendorJsFile(ctx, '/vendor/tailwind-browser.js');
    tailwindHead = `<script src="${INSPECTION_ARTIFACT_ORIGIN}/vendor/tailwind-browser.js" integrity="${escapeHtmlAttribute(tailwindSri)}" crossorigin="anonymous" data-curio-vendor="tailwind-browser.js" data-curio-sri="${escapeHtmlAttribute(tailwindSri)}"></script>`;
  }
  const reactShim = !hasAuthoredImportMap && collectedSpecifiers.has('react')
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
  const root = findRealOpenTag(html, 'html');
  if (root) {
    const tag = html.slice(root.start, root.end - 1).replace(/\s+data-theme\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    html = html.slice(0, root.start) + tag + ' data-theme="' + escapeHtmlAttribute(ctx.theme) + '">' + html.slice(root.end);
  }
  const meta = [
    `<meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(INSPECTION_HTML_CSP)}">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<meta name="referrer" content="no-referrer">`,
    `<meta name="curio-capability-limitations" content="${escapeHtmlAttribute(inspectionCapabilityLimitations(ctx.offerEphemeralStorage).join(','))}">`,
  ].join('\n');
  html = injectIntoHead(html, meta);
  if (!findRealOpenTag(html, 'title')) {
    html = injectIntoHead(html, '<title>' + escapeHtmlText(snapshot.title || 'Curio inspection') + '</title>');
  }
  if (!hasLeadingDoctype(html)) html = `<!doctype html>\n${html.trimStart()}`;
  return html;
}

function hasLeadingDoctype(html: string): boolean {
  let cursor = 0;
  for (;;) {
    while (cursor < html.length && /\s/.test(html[cursor]!)) cursor++;
    if (!html.startsWith('<!--', cursor)) break;
    const end = html.indexOf('-->', cursor + 4);
    if (end < 0) return false;
    cursor = end + 3;
  }
  return /^<!doctype\s+html[^>]*>/i.test(html.slice(cursor));
}

function findRealOpenTag(html: string, target: 'head' | 'html' | 'title'): { start: number; end: number } | null {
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
    if (!closing && name === target) return { start: lt, end: end + 1 };
    if (!closing && ['script', 'style', 'textarea', 'title', 'template', 'noscript'].includes(name)) {
      const closeRe = new RegExp(`</\\s*${name}\\s*>`, 'i');
      const closeMatch = closeRe.exec(html.slice(end + 1));
      i = closeMatch ? end + 1 + closeMatch.index + closeMatch[0].length : html.length;
      continue;
    }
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
  // markdown-it allocates its block and line tables before inline tokenization.
  const maxLines = 50_000;
  const lines = markdownText.split(/\r\n?|\n/, maxLines + 1);
  if (lines.length > maxLines) {
    throw payloadTooLarge(`Inspection Markdown has at least ${lines.length} lines, exceeding the limit of ${maxLines}.`,
      { limit: maxLines, observed: lines.length });
  }
  const out: string[] = [];
  let inFence = false;
  let fenceMarker = '';
  let chunk: string[] = [];
  const flush = (): void => {
    if (chunk.length === 0) return;
    out.push(stripDelimited(chunk.join('\n'), /<!--/g, '-->'));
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

function buildMarkdownRenderer(onMermaid?: () => void) {
  const md = markdownit('default', { html: false });
  // Bound the intermediate token tree too, before the first renderer rule runs.
  const maxTokens = 80_000;
  let inlineTokens = 0;
  md.inline.ruler.before('text', 'inspection-limit', (state) => {
    const observed = inlineTokens + state.tokens.length;
    if (observed > maxTokens) {
      throw payloadTooLarge(`Inspection Markdown has ${observed} inline tokens, exceeding the limit of ${maxTokens}.`,
        { limit: maxTokens, observed });
    }
    return false;
  });
  md.inline.ruler2.push('inspection-count', (state) => { inlineTokens += state.tokens.length; });
  if (!onMermaid) return md;
  const defaultFence = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    if (!token) return defaultFence ? defaultFence(tokens, idx, options, env, self) : '';
    const source = token.content ?? '';
    const firstLine = source.trimStart().split('\n', 1)[0]?.trim() ?? '';
    if (/^mermaid\b/i.test(token.info.trim()) || MERMAID_DIRECTIVE_RE.test(firstLine)) {
      onMermaid();
      return `<div class="curio-mermaid-source" data-mermaid-source="true"><pre>${escapeHtmlText(source)}</pre></div>`;
    }
    return defaultFence ? defaultFence(tokens, idx, options, env, self) : '';
  };
  return md;
}

/** Use markdown-it's normal rules, but account for each emitted token before
 * concatenation. A single inline block may expand a reference thousands of times. */
function renderBoundedMarkdown(md: ReturnType<typeof markdownit>, source: string, budget: RenderBudget): string {
  const env = {};
  const { renderer, options } = md;
  let html = '';
  function append(tokens: ReturnType<typeof md.parse>): void {
    for (const [index, token] of tokens.entries()) {
      if (token.type === 'inline') {
        append(token.children ?? []);
        continue;
      }
      // An individual title, destination or code block can itself exceed the
      // budget after HTML escaping. Check large fields before markdown-it copies them.
      let escapedBytes = 0;
      for (const field of [token.content, token.info, ...(token.attrs ?? []).map(([, value]) => String(value))]) {
        if (field.length < 64 * 1024) continue;
        escapedBytes += Buffer.byteLength(field);
        for (let i = 0; i < field.length; i++) {
          const c = field[i];
          escapedBytes += c === '"' ? 5 : c === '&' ? 4 : c === '<' || c === '>' ? 3 : 0;
        }
      }
      budget.check(escapedBytes);
      const rule = renderer.rules[token.type];
      const fragment = rule ? rule(tokens, index, options, env, renderer) : renderer.renderToken(tokens, index, options);
      budget.charge(Buffer.byteLength(fragment));
      html += fragment;
    }
  }
  append(md.parse(stripHtmlComments(source), env));
  return html;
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
  // The inline module does not need its trailing export list; keep the default export in scope.
  const exportList = /export\s*\{([^}]*)\};?\s*$/.exec(source);
  const api = /(?:^|,)\s*([A-Za-z_$][\w$]*)\s+as\s+default\s*(?:,|$)/.exec(exportList?.[1] ?? '');
  if (exportList) source = source.slice(0, exportList.index);
  if (!api?.[1]) {
    throw new ServiceError(503, 'vendor_unavailable', 'The vendored Mermaid bundle has an unexpected shape.', {
      file: 'mermaid.js',
    });
  }
  const apiName = api[1];
  const scriptBody = `${escapeScriptBody(source)}
;(async function () {
  var state = document.querySelector('meta[name="curio-mermaid"]');
  try {
    var mermaid = ${apiName};
    var theme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'neutral';
    mermaid.initialize({ startOnLoad: false, theme: theme, securityLevel: 'strict' });
    var blocks = Array.from(document.querySelectorAll('[data-mermaid-source]'));
    for (var i = 0; i < blocks.length; i += 1) {
      var block = blocks[i];
      var diagramSource = (block.querySelector('pre') || block).textContent || '';
      var rendered = await mermaid.render('curio-inspection-mermaid-' + (i + 1), diagramSource);
      var wrapper = document.createElement('div');
      wrapper.className = 'curio-mermaid-figure';
      wrapper.setAttribute('data-testid', 'mermaid-figure');
      wrapper.innerHTML = rendered.svg;
      block.replaceWith(wrapper);
      var svg = wrapper.querySelector(':scope > svg');
      if (!svg || !svg.getBoundingClientRect().width || !svg.getBoundingClientRect().height) throw new Error();
    }
    state.content = blocks.length ? 'ready' : 'failed';
  } catch (err) { state.content = 'failed'; }
})();`;
  const render = `<script type="module">${escapeScriptBody(scriptBody)}</script>`;
  // The vendor reader already charged the raw bundle.
  context.budget.charge(Math.max(0, Buffer.byteLength(render) - raw.length));
  return { head: ['<meta name="curio-mermaid" content="pending">'], render };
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
  const rendered = renderBoundedMarkdown(renderer, snapshot.content ?? '', context.budget);
  const content = processDocumentText(rendered, assets, context.budget);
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
  const shell = documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    head: mermaidHead,
    body: `${DOCUMENT_CSS}<main class="curio-markdown"></main>`,
  });
  context.budget.charge(Buffer.byteLength(shell));
  return shell.replace('</main>', () => `${content}</main>${mermaidRender}`);
}

/* ------------------------------- slides ------------------------------- */

function slideCss(): string {
  return `<style>
  html, body { width: 100%; height: 100%; overflow-x: hidden; }
  body { margin: 0; background: #0d1b2a; color: #f8fafc; }
  .curio-slide-host { margin: 0 auto; overflow: hidden; padding: 0; }
  .curio-slide { position: relative; width: 960px; height: 540px; overflow: hidden; background: #10243a; color: #cfd2f5; transform-origin: top left; }
  .curio-slide.is-cover { background: linear-gradient(130deg, #1d224c, #141734); }
  .curio-slide__orb, .curio-slide__ring { position: absolute; top: 50%; border-radius: 50%; transform: translateY(-50%); }
  .curio-slide__orb { right: -56px; width: 360px; height: 360px; background: #ff7953; opacity: .92; }
  .curio-slide__ring { right: -130px; width: 540px; height: 208px; transform: translateY(-50%) rotate(-24deg); border: 1.5px solid rgba(241,219,255,.5); }
  .curio-slide__frame { position: absolute; inset: 0; padding: 56px 72px; display: flex; flex-direction: column; }
  .is-cover .curio-slide__frame { justify-content: center; padding-right: 340px; }
  .curio-slide__content { flex: none; font-size: 24px; line-height: 1.5; width: 100%; transform-origin: top left; }
  .curio-slide__content :is(h1,h2,h3,h4) { margin: 0 0 18px; color: #f2f3ff; font-family: Georgia, 'Iowan Old Style', serif; font-weight: 600; letter-spacing: -.02em; line-height: 1.08; }
  .curio-slide__content h1 { font-size: 60px; }
  .curio-slide__content h2 { font-size: 44px; }
  .curio-slide__content h3 { font-size: 32px; }
  .curio-slide__content h4 { font-size: 26px; }
  .is-cover .curio-slide__content h1 { font-size: 72px; }
  .curio-slide:not(.is-cover) :is(h1,h2):first-child::after { content: ''; display: block; width: 56px; height: 4px; margin-top: 16px; border-radius: 2px; background: #ff7953; }
  .curio-slide__content li { margin: 6px 0; }
  .curio-slide__content a, .curio-slide__content li::marker { color: #ff7953; }
  .curio-slide__content strong { color: #f2f3ff; }
  .curio-slide__content p, .curio-slide__content ul, .curio-slide__content ol { margin: 0 0 16px; }
  .curio-slide__content ul, .curio-slide__content ol { padding-left: 1.2em; }
  .curio-slide__content pre { background: rgba(255,255,255,0.08); padding: 14px 16px; border-radius: 8px; font-size: 18px; overflow: hidden; }
  .curio-slide__content table { border-collapse: collapse; width: 100%; font-size: 18px; }
  .curio-slide__content th, .curio-slide__content td { border: 1px solid rgba(255,255,255,0.22); padding: 6px 10px; }
  .curio-slide__content img { max-width: 100%; max-height: 360px; }
  .curio-slide__num { position: absolute; right: 22px; bottom: 16px; font: 13px monospace; opacity: .6; }
  .is-cover .curio-slide__num { color: #1d0f0a; }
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
      var width = host.parentElement.clientWidth || window.innerWidth || 960;
      var height = window.innerHeight || 540;
      var scale = Math.min(width / 960, height / 540);
      if (!isFinite(scale) || scale <= 0) scale = 1;
      // SlideDeck's 540px canvas minus 56px top and bottom padding. Measure at
      // natural width every time so width compensation cannot oscillate on reflow.
      var content = slide.querySelector('.curio-slide__content');
      content.style.width = '100%';
      var inner = Math.max(.35, Math.min(1, 428 / content.offsetHeight));
      content.style.width = (100 / inner) + '%';
      content.style.transform = 'scale(' + inner + ')';
      content.style.marginBottom = (content.offsetHeight * (inner - 1)) + 'px';
      slide.style.transform = 'scale(' + scale + ')';
      host.style.width = (960 * scale) + 'px';
      host.style.height = (540 * scale) + 'px';
    }
  }
  window.addEventListener('resize', fit);
  window.addEventListener('load', fit);
  document.fonts.ready.then(fit);
  var observer = new ResizeObserver(function () { requestAnimationFrame(fit); });
  document.querySelectorAll('.curio-slide__content').forEach(function (node) { observer.observe(node); });
  fit();
})();
</script>`;
}

function buildSlidesHtml(
  snapshot: ResolvedInspectionSnapshot,
  assets: Record<string, InspectAsset>,
  context: { theme: InspectTheme; offerEphemeralStorage: boolean; budget: RenderBudget; slide?: number | undefined },
): string {
  const source = snapshot.content ?? '';
  // Bound splitter allocations even for decks consisting only of empty separators.
  const maxSeparators = 100_000;
  let separators = 0;
  for (const _match of source.matchAll(/^---[^\S\n]*$/gm)) {
    if (++separators > maxSeparators) {
      throw payloadTooLarge(`Inspection deck has ${separators} separators, exceeding the limit of ${maxSeparators}.`,
        { limit: maxSeparators, observed: separators });
    }
  }
  const slides = splitSlides(source);
  const selected = context.slide;
  if (selected !== undefined && (selected < 1 || selected > slides.length)) {
    throw unprocessable(
      'slide_out_of_range',
      `Slide ${selected} does not exist; this deck has ${slides.length} slide(s).`,
      { limit: slides.length, observed: selected, slide: selected },
    );
  }
  const shell = documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    head: [slideCss()],
    body: slideFitScript(),
  });
  context.budget.charge(Buffer.byteLength(shell));
  const renderer = buildMarkdownRenderer();
  const sections: string[] = [];
  for (const slide of slides) {
    if (selected !== undefined && slide.index !== selected) continue;
    const start = `<div class="curio-slide-host" data-slide-host="${slide.index}">
  <section class="curio-slide${slide.index === 1 ? ' is-cover' : ''}" id="slide-${slide.index}" data-slide-index="${slide.index}" aria-label="Slide ${slide.index}">
    ${slide.index === 1 ? '<span class="curio-slide__orb" aria-hidden="true"></span><span class="curio-slide__ring" aria-hidden="true"></span>' : ''}
    <div class="curio-slide__frame"><div class="curio-slide__content">`;
    const end = `</div></div>
    <span class="curio-slide__num" aria-hidden="true">${slide.index}</span>
  </section>
</div>\n`;
    context.budget.charge(Buffer.byteLength(start) + Buffer.byteLength(end));
    const rendered = renderBoundedMarkdown(renderer, slide.markdown, context.budget);
    sections.push(start, processDocumentText(rendered, assets, context.budget), end);
  }
  return shell.replace('<body>\n', () => `<body>\n${sections.join('')}`);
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
    <div hidden class="curio-mermaid-source" data-mermaid-source="true"><pre>${escapedSource}</pre></div>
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

// Bound the DOM independently of UTF-8 size, especially for sparse tables.
const MAX_INSPECTION_CSV_ROWS = 100_000;
const MAX_INSPECTION_CSV_CELLS = 200_000;

function buildCsvHtml(snapshot: ResolvedInspectionSnapshot, context: RenderContext): string {
  const shell = documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    body: `${DOCUMENT_CSS}<main></main>`,
  });
  context.budget.charge(Buffer.byteLength(shell));
  const input = Buffer.from(snapshot.content ?? '');
  // CSV delimiters and HTML escapes are ASCII. Count exact UTF-8 bytes first, then write
  // directly into one bounded buffer. Even empty rows/cells pay for their tags up front.
  function render(output?: Buffer): number {
    let size = 0;
    let rows = 0;
    let cells = 0;
    let rowOpen = false;
    let quoted = false;
    function markup(text: string): void {
      if (output) output.write(text, size, 'ascii');
      else context.budget.charge(text.length);
      size += text.length;
    }
    function startCell(): void {
      if (!rowOpen) {
        if (++rows > MAX_INSPECTION_CSV_ROWS) {
          throw payloadTooLarge(`Inspection CSV has ${rows} rows, exceeding the limit of ${MAX_INSPECTION_CSV_ROWS}.`,
            { limit: MAX_INSPECTION_CSV_ROWS, observed: rows });
        }
        markup('<tr>');
        rowOpen = true;
      } else markup(rows === 1 ? '</th>' : '</td>');
      if (++cells > MAX_INSPECTION_CSV_CELLS) {
        throw payloadTooLarge(`Inspection CSV has ${cells} cells, exceeding the limit of ${MAX_INSPECTION_CSV_CELLS}.`,
          { limit: MAX_INSPECTION_CSV_CELLS, observed: cells });
      }
      markup(rows === 1 ? '<th>' : '<td>');
    }
    function endRow(): void {
      markup(rows === 1 ? '</th></tr></thead><tbody>' : '</td></tr>');
      rowOpen = false;
    }
    markup('<table class="curio-csv"><thead>');
    for (let i = 0; i < input.length; i++) {
      const byte = input[i]!;
      if (!quoted && byte === 13) continue;
      if (!rowOpen) startCell();
      if (byte === 34) {
        if (!quoted || input[i + 1] !== 34) {
          quoted = !quoted;
          continue;
        }
        i++;
      }
      if (!quoted && byte === 44) startCell();
      else if (!quoted && byte === 10) endRow();
      else if (byte === 38) markup('&amp;');
      else if (byte === 60) markup('&lt;');
      else if (byte === 62) markup('&gt;');
      else {
        if (output) output[size] = byte;
        else context.budget.charge(1);
        size++;
      }
    }
    if (rowOpen) endRow();
    if (rows === 0) markup('<tr></tr></thead><tbody>');
    markup('</tbody></table>');
    return size;
  }
  const table = Buffer.alloc(render());
  render(table);
  return shell.replace('</main>', () => `${table.toString('utf8')}</main>`);
}

function buildExcalidrawHtml(
  snapshot: ResolvedInspectionSnapshot,
  context: { theme: InspectTheme; offerEphemeralStorage: boolean },
): string {
  const elements = inspectionSceneElements(snapshot.content ?? '');
  if (!elements) throw unprocessable('unsupported', 'Invalid or unsupported offline Excalidraw scene.');
  const bounds = inspectionSceneBounds(elements, 640, 480);
  if (!bounds) throw unprocessable('unsupported', 'The offline scene exceeds the supported coordinate range.');
  const { minX, minY, width, height, viewBox } = bounds;
  const shapes = elements.map((element) => {
    const type = String(element.type ?? '');
    const x = (Number(element.x) || 0) - minX;
    const y = (Number(element.y) || 0) - minY;
    const w = Math.max(0, Number(element.width) || 0);
    const h = Math.max(0, Number(element.height) || 0);
    const stroke = escapeHtmlAttribute(String(element.strokeColor ?? '#1e293b'));
    const fill = escapeHtmlAttribute(String(element.backgroundColor ?? 'transparent'));
    const { opacity, strokeWidth, fontSize } = inspectionSceneStyle(element);
    const style = `fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" opacity="${opacity}"`;
    if (type === 'rectangle') {
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" ${style}/>`;
    }
    if (type === 'diamond') {
      return `<polygon points="${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}" ${style}/>`;
    }
    if (type === 'ellipse') {
      return `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" ${style}/>`;
    }
    if (type === 'text') {
      const lines = String(element.text ?? '').slice(0, 2000).split(/\r\n?|\n/);
      const spacing = h > 0 ? h / lines.length : fontSize * 1.25;
      return lines.map((line, i) => `<text x="${x}" y="${y + fontSize + i * spacing}" fill="${stroke}" font-family="sans-serif" font-size="${fontSize}" opacity="${opacity}">${escapeHtmlText(line)}</text>`).join('');
    }
    return '';
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewBox}" role="img" aria-label="Excalidraw diagram">${shapes}</svg>`;
  return documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    body: `<style>body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; } main { max-width: 100%; } svg { max-width: 100%; max-height: calc(100vh - 48px); height: auto; }</style><main>${svg}</main>`,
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

function buildJsonHtml(snapshot: ResolvedInspectionSnapshot, context: RenderContext): string {
  const shell = documentShell({
    title: snapshot.title,
    theme: context.theme,
    offerEphemeralStorage: context.offerEphemeralStorage,
    body: `${DOCUMENT_CSS}<main><pre class="curio-json"><code></code></pre></main>`,
  });
  context.budget.charge(Buffer.byteLength(shell));
  // JSON was validated at publication. Format its original tokens without building
  // an object tree or allocating indentation until the entire escaped output fits.
  const input = Buffer.from(snapshot.content ?? '');
  function format(output?: Buffer): number {
    let size = 0, depth = 0, previous = 0;
    let quoted = false, escaped = false;
    function emit(byte: number): void {
      if (output) output[size] = byte;
      else context.budget.charge(1);
      size++;
    }
    for (const byte of input) {
      if (!quoted) {
        if (byte <= 32) continue;
        const closing = byte === 93 || byte === 125; // ] or }
        const opened = previous === 91 || previous === 123; // [ or {
        if (closing) depth = Math.max(0, depth - 1);
        // Break after commas and around non-empty containers, but keep [] and {} compact.
        if (previous === 44 || closing !== opened) {
          emit(10);
          if (output) output.fill(32, size, size + depth * 2);
          else context.budget.charge(depth * 2);
          size += depth * 2;
        } else if (previous === 58) emit(32);
        if (byte === 91 || byte === 123) depth++;
        previous = byte;
      }
      if (byte === 34 && !escaped) quoted = !quoted;
      escaped = quoted && !escaped && byte === 92;
      const entity = byte === 38 ? '&amp;' : byte === 60 ? '&lt;' : byte === 62 ? '&gt;' : null;
      if (entity) {
        if (output) output.write(entity, size, 'ascii');
        else context.budget.charge(entity.length);
        size += entity.length;
      } else emit(byte);
    }
    return size;
  }
  const pretty = Buffer.alloc(format());
  format(pretty);
  return shell.replace('</code>', () => `${pretty.toString('utf8')}</code>`);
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
  const bundle = snapshot.type === MIME.HTML || snapshot.type === MIME.REACT;
  const budget = new RenderBudget(bundle ? MAX_INSPECT_SOURCE_BYTES : MAX_INSPECT_RENDER_HTML_BYTES);
  const context: RenderContext = {
    theme: options.theme,
    budget,
    offerEphemeralStorage: snapshot.capabilities.includes('storage') && options.policy.CAP_STORAGE,
    vendor: new InspectionVendorReader(vendorDir, budget),
    vendorScripts: new Map(),
    files: Object.create(null),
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

/**
 * Render documents for the sandbox (RD-1..RD-6).
 *
 * Two delivery modes:
 *  - `render-origin`: RENDER_ORIGIN serves `/r/:slug/v/:n/` so relative bundle URLs resolve
 *    naturally inside a `sandbox="allow-scripts"` iframe.
 *  - `srcdoc`: single-hostname fallback. The API returns the assembled document, and any
 *    bundle asset is addressed through a short-lived HMAC-signed path
 *    (`/api/v1/render/:slug/v/:n/:token/<file>`), so relative imports keep working while
 *    nothing executable is ever navigable on BASE_URL.
 *
 * Uploaded images (CM-7) are rewritten to signed, cookie-less URLs in both modes
 * (`/assets/:id/:token` on RENDER_ORIGIN, `/api/v1/render/assets/:id/:token` on BASE_URL)
 * because an opaque-origin frame cannot use the session-authenticated asset route.
 *
 * Proposal previews (`proposalRender.ts`) reuse the same shell with `resourceBase` pointing at
 * a proposal-scoped path and a token of their own purpose (`proposal-render:`), so neither a
 * version token nor a proposal token can ever be replayed on the other's route.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../config.js';
import type { Repo } from '../db/repo.js';
import type { ArtifactVersion } from '../db/types.js';
import type { Capability } from '@curio/shared';
import { MAX_BRIDGE_LINK_URL_LENGTH, MIME, VENDOR_IMPORT_MAP } from '@curio/shared';
import type { PolicyValues } from './policy.js';
import { cdnSources } from '../middleware/security.js';
import { THUMBNAIL_CAPTURE_SCRIPT } from './thumbnailCapture.js';

// Single source of truth (packages/shared): the standalone HTML export embeds the same map.
export { VENDOR_IMPORT_MAP };

export const RENDER_TOKEN_TTL_MS = 10 * 60 * 1000;
/**
 * Bucket token expiries onto 2-minute boundaries inside `RENDER_TOKEN_TTL_MS` (remaining TTL
 * stays strictly within 8–10 minutes) so immutable version assets (`app.js`, bundle files,
 * uploaded images) hit the browser's `private, max-age=300` HTTP cache across gallery-to-
 * viewer transitions and refreshes without ever extending token lifetime.
 */
export const RENDER_TOKEN_BUCKET_MS = 2 * 60 * 1000;

function bucketedRenderExpiry(now: number): number {
  const raw = now + RENDER_TOKEN_TTL_MS;
  return Math.floor(raw / RENDER_TOKEN_BUCKET_MS) * RENDER_TOKEN_BUCKET_MS;
}

/* ------------------------- vendored library SRI (RD-4) ------------------------- */

export interface VendorManifestFile {
  path: string;
  sri: string;
  bytes: number;
}

/** Shape written by `scripts/build-vendor.ts`. */
export interface VendorManifest {
  importmap?: { imports: Record<string, string> };
  tailwind?: { path: string; sri?: string };
  katexCss?: { path: string; sri?: string };
  libraries?: { spec: string; path: string; sri?: string }[];
  files?: Record<string, VendorManifestFile>;
}

/** Directory the vendor bundle is served from (`VENDOR_DIR`, mirroring index.ts). */
function vendorManifestDir(): string {
  return process.env.VENDOR_DIR ?? fileURLToPath(new URL('../../vendor', import.meta.url));
}

const vendorManifestCache = new Map<string, VendorManifest | null>();

/**
 * Read `vendor/manifest.json` once per directory. The bundle is optional (unit tests and
 * source checkouts without `pnpm build:vendor`), so a missing or unparseable manifest just
 * means no `integrity` attributes rather than a failed render.
 */
export function loadVendorManifest(dir: string = vendorManifestDir()): VendorManifest | null {
  const cached = vendorManifestCache.get(dir);
  if (cached !== undefined) return cached;
  let manifest: VendorManifest | null = null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    if (parsed && typeof parsed === 'object') manifest = parsed as VendorManifest;
  } catch {
    manifest = null;
  }
  vendorManifestCache.set(dir, manifest);
  return manifest;
}

/** Test seam: forget cached manifests after changing `VENDOR_DIR` in-process. */
export function resetVendorManifestCache(): void {
  vendorManifestCache.clear();
}

const VENDOR_VERSION_PATH_RE = /^\/vendor\/([0-9a-f]{16})\/(.+)$/;

/**
 * Content-addressed URL path of a vendored file: `/vendor/<hash>/<file>`. Browsers keep these files
 * for a year and the page pins their exact hash, so a URL that outlived an upgrade would make
 * every returning visitor's cached copy fail the integrity check. New bytes must mean a new URL.
 */
export function versionedVendorPath(vendorPath: string, manifest: VendorManifest | null): string {
  const file = vendorPath.replace(/^\/vendor\//, '');
  const sri = manifest?.files?.[file]?.sri;
  if (!sri) return vendorPath;
  const hash = Buffer.from(sri.replace(/^sha384-/, ''), 'base64').toString('hex').slice(0, 16);
  return hash.length === 16 ? `/vendor/${hash}/${file}` : vendorPath;
}

/** Split a `/vendor/*` request into its file and whether its hash names the bytes on disk. */
export function parseVendorRequest(
  requestPath: string,
  manifest: VendorManifest | null,
): { path: string; version: 'none' | 'current' | 'other' } {
  const match = VENDOR_VERSION_PATH_RE.exec(requestPath);
  if (!match) return { path: requestPath, version: 'none' };
  const path = `/vendor/${match[2]}`;
  return { path, version: versionedVendorPath(path, manifest) === requestPath ? 'current' : 'other' };
}

function hmac(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url').slice(0, 43);
}

export function signRenderToken(
  secret: string,
  input: { slug: string; version: number; expiresAt: number },
): string {
  return hmac(secret, `render:${input.slug}:${input.version}:${input.expiresAt}`);
}

export function verifyRenderToken(
  secret: string,
  input: { slug: string; version: number; token: string; now?: number },
): boolean {
  const now = input.now ?? Date.now();
  const parts = input.token.split('.');
  if (parts.length !== 2) return false;
  const [expiresRaw, mac] = parts as [string, string];
  const expiresAt = Number(expiresRaw);
  if (!Number.isInteger(expiresAt) || expiresAt <= now) return false;
  const expected = hmac(secret, `render:${input.slug}:${input.version}:${expiresAt}`);
  const a = Buffer.from(mac, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Signed asset path for RENDER_ORIGIN (short-lived; no cookies on the render host). */
export function issueAssetToken(secret: string, assetId: string, now = Date.now()): string {
  const expiresAt = bucketedRenderExpiry(now);
  return `${expiresAt}.${hmac(secret, `asset:${assetId}:${expiresAt}`)}`;
}

export function verifyAssetToken(
  secret: string,
  input: { assetId: string; token: string; now?: number },
): boolean {
  const now = input.now ?? Date.now();
  const parts = input.token.split('.');
  if (parts.length !== 2) return false;
  const [expiresRaw, mac] = parts as [string, string];
  const expiresAt = Number(expiresRaw);
  if (!Number.isInteger(expiresAt) || expiresAt <= now) return false;
  const expected = hmac(secret, `asset:${input.assetId}:${expiresAt}`);
  const a = Buffer.from(mac, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function issueRenderToken(
  secret: string,
  input: { slug: string; version: number; now?: number; bucketed?: boolean },
): string {
  const now = input.now ?? Date.now();
  const expiresAt = input.bucketed ? bucketedRenderExpiry(now) : now + RENDER_TOKEN_TTL_MS;
  return `${expiresAt}.${signRenderToken(secret, { ...input, expiresAt })}`;
}

/* ------------------------- proposal preview tokens ------------------------- */

/** Which exact payload of a proposal a preview serves: its immutable base version or its staged payload. */
export type ProposalRenderSide = 'base' | 'staged';

export const PROPOSAL_RENDER_SIDES: readonly ProposalRenderSide[] = ['base', 'staged'];

export function isProposalRenderSide(value: string): value is ProposalRenderSide {
  return (PROPOSAL_RENDER_SIDES as readonly string[]).includes(value);
}

/**
 * Everything a proposal preview token is bound to. `contentSha256` is the hash of the exact
 * payload served on that side, so the token stops verifying the moment the bytes behind the
 * URL would differ from what the authorized caller asked to preview.
 */
export interface ProposalRenderBinding {
  slug: string;
  proposalId: string;
  side: ProposalRenderSide;
  baseVersion: number;
  contentSha256: string;
}

/**
 * HMAC purpose of proposal preview tokens. The purpose is the first field of the signed
 * message, so a proposal token never verifies as a version render token (`render:`) or an
 * asset token (`asset:`), and neither of those verifies on a proposal route.
 */
export const PROPOSAL_RENDER_TOKEN_PURPOSE = 'proposal-render';

function proposalRenderMac(secret: string, binding: ProposalRenderBinding, expiresAt: number): string {
  // Every field is colon-free (slug, UUID, enum, integer, hex), so the message is unambiguous.
  return hmac(
    secret,
    `${PROPOSAL_RENDER_TOKEN_PURPOSE}:${binding.slug}:${binding.proposalId}:${binding.side}:${binding.baseVersion}:${binding.contentSha256}:${expiresAt}`,
  );
}

export function issueProposalRenderToken(secret: string, binding: ProposalRenderBinding, now = Date.now()): string {
  const expiresAt = now + RENDER_TOKEN_TTL_MS;
  return `${expiresAt}.${proposalRenderMac(secret, binding, expiresAt)}`;
}

export function verifyProposalRenderToken(
  secret: string,
  input: ProposalRenderBinding & { token: string; now?: number },
): boolean {
  const { token } = input;
  const now = input.now ?? Date.now();
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [expiresRaw, mac] = parts as [string, string];
  const expiresAt = Number(expiresRaw);
  if (!Number.isInteger(expiresAt) || expiresAt <= now) return false;
  const expected = proposalRenderMac(secret, input, expiresAt);
  const a = Buffer.from(mac, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/* --------------------------- uploaded assets (CM-7) --------------------------- */

/** Signed asset path on RENDER_ORIGIN: one of the three prefixes that host may serve. */
export const RENDER_ASSET_PREFIX = '/assets';
/** Signed asset path on BASE_URL for the srcdoc fallback (sibling of the bundle route). */
export const SIGNED_ASSET_PREFIX = '/api/v1/render/assets';

/**
 * Asset URL exactly as the upload API and web editor write it
 * (`/api/v1/artifacts/<slug>/assets/<id>`), optionally followed by a sub-path.
 */
const ASSET_URL = /\/api\/v1\/artifacts\/[^/"'\s)\\]+\/assets\/([A-Za-z0-9_-]+)(\/[^"'\s)\\]*)?/g;

export interface SignedAssetUrls {
  /** Absolute origin the signed path is rooted at (RENDER_ORIGIN, or BASE_URL in srcdoc mode). */
  base: string;
  /** `RENDER_ASSET_PREFIX` on RENDER_ORIGIN, `SIGNED_ASSET_PREFIX` on BASE_URL. */
  prefix: string;
}

/** Ids of an artifact's `clean` assets: the only ones a render document may sign. */
export async function cleanAssetIds(repo: Pick<Repo, 'listAssets'>, artifactId: string): Promise<ReadonlySet<string>> {
  const assets = await repo.listAssets(artifactId);
  return new Set(assets.filter((asset) => asset.scanState === 'clean').map((asset) => asset.id));
}

/** Signed-URL target for the srcdoc fallback: absolute BASE_URL origin (allowed by `img-src`). */
export function signedAssetTarget(config: AppConfig): SignedAssetUrls {
  return { base: new URL(config.baseUrl).origin, prefix: SIGNED_ASSET_PREFIX };
}

/** Signed-URL target for RENDER_ORIGIN (`'self'` under the render CSP). */
export function renderAssetTarget(renderOrigin: string): SignedAssetUrls {
  return { base: renderOrigin, prefix: RENDER_ASSET_PREFIX };
}

/**
 * Replace this artifact's uploaded-asset URLs with short-lived signed URLs that the
 * sandboxed frame can fetch without cookies. Only ids in `assetIds` (the artifact's own
 * clean assets, resolved by artifact id) are rewritten, so no artifact can mint a URL for
 * another artifact's asset; everything else is left exactly as written.
 */
export function rewriteAssetUrls(
  text: string,
  assetIds: ReadonlySet<string>,
  secret: string,
  target: SignedAssetUrls,
  now = Date.now(),
): string {
  if (assetIds.size === 0) return text;
  return text.replace(ASSET_URL, (match, assetId: string) =>
    assetIds.has(assetId) ? `${target.base}${target.prefix}/${assetId}/${issueAssetToken(secret, assetId, now)}` : match,
  );
}

/**
 * Capabilities that need a signed-in viewer: `storage` and `connectors` are per-viewer state,
 * and `ai.complete` spends the account's daily token budget (RT-4, RT-6).
 */
const SIGNED_IN_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>(['storage', 'ai.complete', 'connectors']);

/**
 * Capabilities active under the current operator policy (AD-2 reconciliation, RT-1).
 * Disabling a capability must stop already-published artifacts from using it, so the
 * filter runs at render time rather than only at publish time.
 */
export function effectiveCapabilities(
  capabilities: readonly Capability[],
  policy: Pick<
    PolicyValues,
    'CAP_DOWNLOADS' | 'CAP_STORAGE' | 'CAP_AI_COMPLETE' | 'CAP_CONNECTORS' | 'AI_COMPLETE_AVAILABLE'
  >,
  options: { anonymousViewer?: boolean } = {},
): Capability[] {
  const enabled: Record<Capability, boolean> = {
    downloads: policy.CAP_DOWNLOADS,
    storage: policy.CAP_STORAGE,
    'ai.complete': policy.CAP_AI_COMPLETE && policy.AI_COMPLETE_AVAILABLE,
    connectors: policy.CAP_CONNECTORS,
  };
  return capabilities.filter(
    (capability) =>
      enabled[capability] !== false && !(options.anonymousViewer === true && SIGNED_IN_CAPABILITIES.has(capability)),
  );
}

/**
 * CSP for `srcdoc` documents. An opaque origin cannot use `'self'`, so vendor and compiled
 * assets are allowed by explicit origin instead (RD-2 fallback).
 */
export function buildSrcdocCsp(config: AppConfig, policy: Pick<PolicyValues, 'CDN_ALLOWLIST'>): string {
  const base = new URL(config.baseUrl).origin;
  const cdn = cdnSources(policy.CDN_ALLOWLIST);
  const extra = cdn.length > 0 ? ` ${cdn.join(' ')}` : '';
  return [
    `default-src 'none'`,
    `script-src 'unsafe-inline' ${base}${extra}`,
    `style-src 'unsafe-inline' ${base}${extra}`,
    `img-src data: blob: ${base}${extra}`,
    `font-src data: ${base}${extra}`,
    `connect-src 'none'`,
    `base-uri 'none'`,
    `form-action 'none'`,
  ].join('; ');
}

/** The in-sandbox `window.curio` runtime plus error/CSP forwarding (RD-6). */
export function buildCurioBootstrap(capabilities: Capability[]): string {
  // Phase 2: `window.curio.storage` only exists when the version declares `storage`
  // (ST-3). The sandbox never receives an artifact id; the parent resolves it from the URL.
  const storageApi = capabilities.includes('storage')
    ? `  function storageCall(op, extra) {
    return new Promise(function (resolve, reject) {
      if (!port) { reject(new Error("Curio bridge is not connected yet")); return; }
      seq += 1;
      var request_id = "st-" + seq + "-" + Date.now();
      pending.set(request_id, { resolve: resolve, reject: reject });
      var message = { type: "curio:storage", request_id: request_id, op: op };
      for (var key in extra) { if (Object.prototype.hasOwnProperty.call(extra, key)) message[key] = extra[key]; }
      port.postMessage(message);
    });
  }
  api.storage = {
    get: function (key) { return storageCall("get", { key: String(key) }); },
    set: function (key, value) { return storageCall("set", { key: String(key), value: value }); },
    delete: function (key) { return storageCall("delete", { key: String(key) }); },
    list: function (prefix) { return storageCall("list", prefix ? { prefix: String(prefix) } : {}); },
    clear: function () { return storageCall("clear", {}); },
    onChange: function (cb) {
      if (typeof cb !== "function") return function () {};
      storageListeners.add(cb);
      return function () { storageListeners.delete(cb); };
    }
  };`
    : '';
  // Phase 3: `window.curio.ai.complete(request, onChunk)` (RT-6). Chunks arrive over the
  // same MessageChannel port; the parent performs the authorized server call.
  const aiApi = capabilities.includes('ai.complete')
    ? `  api.ai = {
    complete: function (request, onChunk) {
      return new Promise(function (resolve, reject) {
        if (!port) { reject(new Error("Curio bridge is not connected yet")); return; }
        if (!request || !Array.isArray(request.messages) || request.messages.length === 0) {
          reject(new Error("ai.complete requires a non-empty messages array")); return;
        }
        seq += 1;
        var request_id = "ai-" + seq + "-" + Date.now();
        pending.set(request_id, { resolve: resolve, reject: reject, onChunk: typeof onChunk === "function" ? onChunk : null });
        var message = { type: "curio:ai", request_id: request_id, messages: request.messages };
        if (typeof request.system === "string") message.system = request.system;
        if (typeof request.temperature === "number") message.temperature = request.temperature;
        if (typeof request.max_tokens === "number") message.max_tokens = request.max_tokens;
        port.postMessage(message);
      });
    }
  };`
    : '';
  // Phase 3: `window.curio.connectors.call(tool, args)` (RT-7). The parent always asks the
  // viewer for per-action consent before the server executes anything.
  const connectorsApi = capabilities.includes('connectors')
    ? `  api.connectors = {
    call: function (tool, args) {
      return new Promise(function (resolve, reject) {
        if (!port) { reject(new Error("Curio bridge is not connected yet")); return; }
        if (typeof tool !== "string" || tool.length === 0) { reject(new Error("connectors.call requires a tool name")); return; }
        seq += 1;
        var request_id = "cn-" + seq + "-" + Date.now();
        pending.set(request_id, { resolve: resolve, reject: reject });
        port.postMessage({ type: "curio:connector", request_id: request_id, tool: tool, args: args || {} });
      });
    }
  };`
    : '';
  const caps = JSON.stringify(capabilities);
  // EX-2: static DOM snapshot for the JS-free export worker. The parent asks over the port;
  // the frame answers with its script-stripped markup, active styles and measured size.
  const snapshotApi = `  function snapshotStyles() {
    var css = [];
    var sheets = document.styleSheets;
    for (var i = 0; i < sheets.length; i += 1) {
      var sheet = sheets[i];
      var owner = sheet && sheet.ownerNode;
      var isInlineStyle = owner && owner.tagName === "STYLE";
      var rules = null;
      try { rules = sheet.cssRules; } catch (err) { rules = null; }
      if (rules && rules.length > 0) {
        for (var j = 0; j < rules.length; j += 1) {
          try { css.push(rules[j].cssText); } catch (err) { /* unreadable rule */ }
        }
        continue;
      }
      // Cross-origin or empty sheets: fall back to the literal text of inline <style> elements.
      if (isInlineStyle && owner.textContent) css.push(owner.textContent);
    }
    return css.join("\\n");
  }
  function copyAttributes(source, target, skip) {
    for (var i = 0; i < source.attributes.length; i += 1) {
      var attribute = source.attributes[i];
      if (skip.test(attribute.name)) continue;
      target.setAttribute(attribute.name, attribute.value);
    }
  }
  function snapshotClone() {
    var live = document.documentElement;
    var clone = live.cloneNode(true);
    // Canvases hold pixels, not markup: freeze each one as a PNG of the same size and class.
    var liveCanvases = live.querySelectorAll("canvas");
    var cloneCanvases = clone.querySelectorAll("canvas");
    for (var i = 0; i < cloneCanvases.length; i += 1) {
      var liveCanvas = liveCanvases[i];
      var cloneCanvas = cloneCanvases[i];
      if (!liveCanvas || !cloneCanvas || !cloneCanvas.parentNode) continue;
      var image = document.createElement("img");
      var width = liveCanvas.width || 0;
      var height = liveCanvas.height || 0;
      try {
        if (width > 0 && height > 0) image.setAttribute("src", liveCanvas.toDataURL("image/png"));
      } catch (err) { /* tainted canvas: keep a sized placeholder */ }
      image.setAttribute("width", String(width));
      image.setAttribute("height", String(height));
      copyAttributes(liveCanvas, image, /^(width|height)$/i);
      cloneCanvas.parentNode.replaceChild(image, cloneCanvas);
    }
    // Form state lives in properties, not attributes: mirror the live values onto the clone.
    var liveFields = live.querySelectorAll("input, textarea, select");
    var cloneFields = clone.querySelectorAll("input, textarea, select");
    for (var f = 0; f < cloneFields.length; f += 1) {
      var liveField = liveFields[f];
      var cloneField = cloneFields[f];
      if (!liveField || !cloneField) continue;
      var tag = liveField.tagName.toLowerCase();
      if (tag === "input") {
        var type = (liveField.getAttribute("type") || "text").toLowerCase();
        if (type === "checkbox" || type === "radio") {
          if (liveField.checked) cloneField.setAttribute("checked", "");
          else cloneField.removeAttribute("checked");
        } else if (type !== "file") {
          cloneField.setAttribute("value", liveField.value);
        }
      } else if (tag === "textarea") {
        cloneField.textContent = liveField.value;
      } else if (cloneField.options) {
        for (var o = 0; o < cloneField.options.length && o < liveField.options.length; o += 1) {
          if (liveField.options[o].selected) cloneField.options[o].setAttribute("selected", "");
          else cloneField.options[o].removeAttribute("selected");
        }
      }
    }
    // Nothing executable or network-bound survives into a static snapshot.
    var removable = clone.querySelectorAll("script, noscript, iframe, object, embed");
    for (var r = removable.length - 1; r >= 0; r -= 1) {
      if (removable[r].parentNode) removable[r].parentNode.removeChild(removable[r]);
    }
    var links = clone.querySelectorAll("link");
    for (var l = links.length - 1; l >= 0; l -= 1) {
      var rel = (links[l].getAttribute("rel") || "").toLowerCase();
      if (rel === "modulepreload" || rel === "stylesheet") {
        if (links[l].parentNode) links[l].parentNode.removeChild(links[l]);
      }
    }
    var all = [clone].concat(Array.prototype.slice.call(clone.querySelectorAll("*")));
    for (var a = 0; a < all.length; a += 1) {
      var attributes = all[a].attributes;
      for (var n = attributes.length - 1; n >= 0; n -= 1) {
        if (/^on/i.test(attributes[n].name)) all[a].removeAttribute(attributes[n].name);
      }
    }
    return clone;
  }
  function buildSnapshot() {
    var clone = snapshotClone();
    var head = clone.querySelector("head");
    if (!head) {
      head = document.createElement("head");
      clone.insertBefore(head, clone.firstChild);
    }
    var style = document.createElement("style");
    style.setAttribute("data-curio-snapshot-styles", "");
    style.textContent = snapshotStyles();
    head.appendChild(style);
    var body = document.body;
    return {
      html: "<!doctype html>" + clone.outerHTML,
      width: Math.max(document.documentElement.scrollWidth, window.innerWidth),
      height: Math.max(document.documentElement.scrollHeight, body ? body.scrollHeight : 0, window.innerHeight)
    };
  }
  function captureSnapshot(requestId) {
    var reply = function (result) {
      try { port.postMessage(result); } catch (err) { /* bridge unavailable */ }
    };
    var fontsReady = document.fonts && document.fonts.ready ? document.fonts.ready : null;
    var timeout = new Promise(function (resolve) { setTimeout(resolve, 500); });
    var settled = fontsReady ? Promise.race([fontsReady, timeout]) : timeout;
    settled.then(function () {
      try {
        var snapshot = buildSnapshot();
        reply({ type: "curio:snapshot-result", request_id: requestId, ok: true, html: snapshot.html, width: snapshot.width, height: snapshot.height });
      } catch (err) {
        reply({ type: "curio:snapshot-result", request_id: requestId, ok: false, error: String(err && err.message ? err.message : err) });
      }
    }, function () {
      reply({ type: "curio:snapshot-result", request_id: requestId, ok: false, error: "Snapshot capture failed." });
    });
  }`;
  // Only grant what policy allows: no `downloads` capability, no `window.curio.download`
  // in the document at all (the parent bridge enforces the same list independently).
  const downloadApi = capabilities.includes('downloads')
    ? `  api.download = function (filename, data, mime) {
    return new Promise(function (resolve, reject) {
      if (!port) { reject(new Error("Curio bridge is not connected yet")); return; }
      seq += 1;
      var request_id = "dl-" + seq + "-" + Date.now();
      pending.set(request_id, { resolve: resolve, reject: reject });
      var encoding = typeof data === "string" ? "utf8" : "base64";
      port.postMessage({
        type: "curio:download",
        request_id: request_id,
        filename: String(filename || "download.txt"),
        mime: mime ? String(mime) : undefined,
        encoding: encoding,
        data: typeof data === "string" ? data : data
      });
    });
  };`
    : '';
  return `<script>
(function () {
  "use strict";
  var CAPS = ${caps};
  var port = null;
  var pending = new Map();
  var storageListeners = new Set();
  var fragmentListeners = new Set();
  var outbox = [];
  var seq = 0;
  // Early startup failures (a script that throws while parsing, a blocked or missing resource)
  // fire before the parent transfers the port, so they are buffered and flushed once the channel
  // is connected. The buffer is capped and every field is clipped to a short string or a
  // non-negative integer, so a runaway artifact cannot flood the parent and nothing unbounded
  // (and nothing the parent's schema would reject) ever leaves the frame.
  var OUTBOX_MAX = 50;
  function clip(value, max) {
    var text = String(value);
    return text.length > max ? text.slice(0, max) : text;
  }
  function position(value) {
    return typeof value === "number" && isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
  }
  // Browser checks: a bounded, best-effort look at what actually rendered. Only counts leave the
  // frame — never text, a tag, a selector, a URL or an accessible name — and the walk stops at
  // CHECK_SAMPLE_MAX nodes (or CHECK_TEXT_MAX characters), so a huge document cannot turn a
  // startup check into an unbounded scan or a flood of messages.
  var CHECK_SAMPLE_MAX = 500;
  var CHECK_TEXT_MAX = 1000000;
  var CHECK_NAME_TEXT_MAX = 200;
  var CHECK_NAME_REFS_MAX = 8;
  function checkCount(value) {
    return typeof value === "number" && isFinite(value) && value >= 0 ? Math.min(Math.floor(value), 1000000) : 0;
  }
  // A layout box alone does not mean its contents are painted. Keep the fallback bounded
  // in browsers without checkVisibility, and never send styles or geometry to the host.
  function isRendered(element, diagnostics) {
    if (!element || typeof element.getClientRects !== "function") return false;
    try {
      if (typeof element.checkVisibility === "function") {
        if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
        // checkVisibility can report the element's own box while its contents are skipped.
        if (window.getComputedStyle(element).contentVisibility === "hidden") return false;
      } else if (typeof window.getComputedStyle === "function") {
        var ancestor = element;
        for (var depth = 0; ancestor && depth < 64; depth++, ancestor = ancestor.parentElement) {
          var style = window.getComputedStyle(ancestor);
          if (style.display === "none" || style.opacity === "0" || style.contentVisibility === "hidden") return false;
          if (depth === 0 && (style.visibility === "hidden" || style.visibility === "collapse")) return false;
        }
        if (ancestor) { diagnostics.truncated = true; return false; }
      }
      var rects = element.getClientRects();
      for (var i = 0; i < rects.length && i < 16; i++) {
        if (rects[i].width > 0 && rects[i].height > 0) return true;
      }
      if (rects.length > 16) diagnostics.truncated = true;
    } catch (err) { diagnostics.truncated = true; }
    return false;
  }
  function hasBoundedText(value) {
    if (!value) return false;
    return String(value).slice(0, CHECK_NAME_TEXT_MAX).trim().length > 0;
  }
  // Accessible-name heuristics may only inspect a few direct children: never a subtree
  // textContent, a querySelector walk, an unbounded label list or a long aria-labelledby list.
  function directText(element) {
    if (!element || !element.childNodes) return "";
    var text = "";
    var kids = element.childNodes;
    var limit = kids.length < 20 ? kids.length : 20;
    for (var i = 0; i < limit; i += 1) {
      var child = kids[i];
      if (!child) continue;
      if (child.nodeType === 3) {
        var childText = String(child.nodeValue || "");
        text += childText.length > CHECK_NAME_TEXT_MAX ? childText.slice(0, CHECK_NAME_TEXT_MAX) : childText;
      } else if (child.nodeType === 1 && child.childNodes) {
        var grand = child.childNodes;
        var grandLimit = grand.length < 10 ? grand.length : 10;
        for (var j = 0; j < grandLimit; j += 1) {
          if (grand[j] && grand[j].nodeType === 3) {
            var grandText = String(grand[j].nodeValue || "");
            text += grandText.length > CHECK_NAME_TEXT_MAX ? grandText.slice(0, CHECK_NAME_TEXT_MAX) : grandText;
          }
        }
        // A link whose only content is an image takes the image's alt text as its name.
        if (String(child.tagName || "").toLowerCase() === "img" && typeof child.getAttribute === "function") {
          var alt = child.getAttribute("alt");
          if (hasBoundedText(alt)) text += " " + String(alt).slice(0, CHECK_NAME_TEXT_MAX);
        }
      }
      if (text.length >= CHECK_NAME_TEXT_MAX) break;
    }
    return text.length > CHECK_NAME_TEXT_MAX ? text.slice(0, CHECK_NAME_TEXT_MAX) : text;
  }
  function hasAccessibleName(element, tag) {
    if (!element || typeof element.getAttribute !== "function") return true;
    if (hasBoundedText(element.getAttribute("aria-label"))) return true;
    var labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy && typeof document.getElementById === "function") {
      var ids = String(labelledBy).slice(0, CHECK_NAME_TEXT_MAX).split(" ");
      var refs = ids.length < CHECK_NAME_REFS_MAX ? ids.length : CHECK_NAME_REFS_MAX;
      for (var i = 0; i < refs; i += 1) {
        var referenced = ids[i] ? document.getElementById(ids[i]) : null;
        if (hasBoundedText(directText(referenced))) return true;
      }
    }
    if (hasBoundedText(element.getAttribute("title"))) return true;
    if (tag === "input") {
      var type = String(element.getAttribute("type") || "text").toLowerCase();
      if (type === "hidden") return true;
      var value = element.getAttribute("value");
      if ((type === "button" || type === "submit" || type === "reset") && hasBoundedText(value)) return true;
      if (type === "image" && hasBoundedText(element.getAttribute("alt"))) return true;
      if (hasBoundedText(element.getAttribute("placeholder"))) return true;
    }
    if (tag === "select" || tag === "textarea") {
      if (hasBoundedText(element.getAttribute("placeholder"))) return true;
    }
    var labels = element.labels;
    if (labels) {
      var labelCount = labels.length < 4 ? labels.length : 4;
      for (var l = 0; l < labelCount; l += 1) {
        if (hasBoundedText(directText(labels[l]))) return true;
      }
    }
    return hasBoundedText(directText(element));
  }
  function collectCheckDiagnostics() {
    var diagnostics = {
      visible_text_chars: 0,
      visible_media: 0,
      sampled_nodes: 0,
      truncated: false,
      interactive_total: 0,
      interactive_unnamed: 0,
      images_total: 0,
      images_without_alt: 0,
      lang_missing: false
    };
    var root = document.documentElement;
    diagnostics.lang_missing = !root || typeof root.getAttribute !== "function" || String(root.getAttribute("lang") || "").trim().length === 0;
    var body = document.body;
    if (!body || typeof document.createTreeWalker !== "function" || typeof NodeFilter === "undefined") return diagnostics;
    var interactive = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[tabindex]';
    var media = { img: true, svg: true, canvas: true, video: true, audio: true, picture: true, iframe: true, object: true, embed: true };
    var sampled = 0;
    var textChars = 0;
    var inspectedChars = 0;
    var walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null);
    var node = walker.nextNode();
    while (node) {
      // Every node the walker yields counts toward the cap, including hidden elements,
      // whitespace text, script/style contents and nodes with no visible content.
      if (sampled >= CHECK_SAMPLE_MAX) { diagnostics.truncated = true; break; }
      sampled += 1;
      if (node.nodeType === 3) {
        var parent = node.parentElement;
        var parentTag = parent && parent.tagName ? String(parent.tagName).toLowerCase() : "";
        if (parentTag === "script" || parentTag === "style" || parentTag === "template" || parentTag === "noscript") {
          node = walker.nextNode();
          continue;
        }
        var raw = String(node.nodeValue || "");
        var remaining = CHECK_TEXT_MAX - inspectedChars;
        if (remaining <= 0) { diagnostics.truncated = true; break; }
        // Hidden and whitespace text also consume the sample budget, not the visible count.
        var sample = raw.slice(0, remaining);
        inspectedChars += sample.length;
        if (sample.trim().length > 0 && isRendered(parent, diagnostics)) textChars += sample.length;
        if (raw.length > remaining) { diagnostics.truncated = true; break; }
        node = walker.nextNode();
        continue;
      }
      if (node.nodeType !== 1) { node = walker.nextNode(); continue; }
      var element = node;
      var tag = element.tagName ? String(element.tagName).toLowerCase() : "";
      if (tag === "script" || tag === "style" || tag === "template" || tag === "noscript") {
        node = walker.nextNode();
        continue;
      }
      if (isRendered(element, diagnostics)) {
        if (media[tag]) diagnostics.visible_media += 1;
        // aria-hidden content is not exposed to assistive technology, so it is neither an
        // unnamed control nor an image that needs alt text.
        var ariaHidden = element.getAttribute("aria-hidden") === "true";
        if (!ariaHidden && typeof element.matches === "function" && element.matches(interactive)) {
          diagnostics.interactive_total += 1;
          if (!hasAccessibleName(element, tag)) diagnostics.interactive_unnamed += 1;
        }
        if (!ariaHidden && tag === "img") {
          diagnostics.images_total += 1;
          if (element.getAttribute("alt") === null) diagnostics.images_without_alt += 1;
        }
      }
      node = walker.nextNode();
    }
    diagnostics.sampled_nodes = checkCount(sampled);
    diagnostics.visible_text_chars = checkCount(textChars);
    diagnostics.visible_media = checkCount(diagnostics.visible_media);
    diagnostics.interactive_total = checkCount(diagnostics.interactive_total);
    diagnostics.interactive_unnamed = checkCount(diagnostics.interactive_unnamed);
    diagnostics.images_total = checkCount(diagnostics.images_total);
    diagnostics.images_without_alt = checkCount(diagnostics.images_without_alt);
    return diagnostics;
  }
  function send(message) {
    if (!port) { if (outbox.length < OUTBOX_MAX) outbox.push(message); return; }
    try { port.postMessage(message); } catch (err) { /* bridge unavailable */ }
  }
  function flush() {
    while (outbox.length > 0) {
      var queued = outbox.shift();
      try { port.postMessage(queued); } catch (err) { /* bridge unavailable */ }
    }
  }
  function handleInit(event) {
    var data = event && event.data;
    if (!data || data.type !== "curio:init") return;
    var transferred = event.ports && event.ports[0];
    if (!transferred) return;
    port = transferred;
    port.onmessage = function (msg) {
      var payload = msg && msg.data;
      if (!payload) return;
      if (payload.type === "curio:fragment" && typeof payload.fragment === "string") {
        fragmentListeners.forEach(function (listener) {
          try { listener(payload.fragment); } catch (err) { /* listener threw */ }
        });
        return;
      }
      if (payload.type === "curio:jump" && typeof payload.quote === "string" && payload.quote.length > 0) {
        jumpToQuote(payload.quote);
        return;
      }
      if (payload.type === "curio:storage:updated" && typeof payload.key === "string") {
        var detail = {
          key: payload.key,
          updated_at: typeof payload.updated_at === "number" ? payload.updated_at : Date.now()
        };
        storageListeners.forEach(function (listener) {
          try { listener(detail); } catch (err) { /* listener threw */ }
        });
        window.dispatchEvent(new CustomEvent("curio:storage:updated", { detail: detail }));
        return;
      }
      if (payload.type === "curio:capture-snapshot" && typeof payload.request_id === "string") {
        captureSnapshot(payload.request_id);
        return;
      }
      if (payload.type === "curio:resolve-region" && typeof payload.request_id === "string" && payload.rect) {
        resolveRegion(payload.request_id, payload.rect);
        return;
      }
      if (payload.type === "curio:track-regions" && Array.isArray(payload.regions)) {
        trackRegions(payload.regions);
        return;
      }
      if (payload.type === "curio:jump-region" && payload.region) {
        jumpToRegion(payload.region);
        return;
      }
      // Browser checks: one bounded layout measure (content extent against the viewport) so the
      // parent can report a page that is wider than the mobile preview. Nothing else is read.
      if (payload.type === "curio:check-layout" && typeof payload.request_id === "string") {
        var extent = function (value) { return typeof value === "number" && isFinite(value) && value >= 0 ? Math.min(Math.floor(value), 1000000) : 0; };
        var root = document.documentElement;
        var body = document.body;
        var diagnostics = null;
        try { diagnostics = collectCheckDiagnostics(); } catch (err) { diagnostics = null; }
        try {
          var result = {
            type: "curio:check-layout-result",
            request_id: payload.request_id,
            ok: true,
            inner_width: extent(window.innerWidth),
            inner_height: extent(window.innerHeight),
            scroll_width: extent(Math.max(root ? root.scrollWidth : 0, body ? body.scrollWidth : 0)),
            scroll_height: extent(Math.max(root ? root.scrollHeight : 0, body ? body.scrollHeight : 0))
          };
          if (diagnostics) result.diagnostics = diagnostics;
          port.postMessage(result);
        } catch (err) { /* bridge unavailable */ }
        return;
      }
      if (!payload.request_id) return;
      if (payload.type === "curio:ai:chunk") {
        var live = pending.get(payload.request_id);
        if (live && live.onChunk) {
          try { live.onChunk(String(payload.delta || "")); } catch (err) { /* stream consumer threw */ }
        }
        return;
      }
      var entry = pending.get(payload.request_id);
      if (!entry) return;
      pending.delete(payload.request_id);
      if (payload.ok) {
        entry.resolve(payload.result !== undefined ? payload.result : { ok: true, bytes: payload.bytes || 0 });
      } else {
        entry.reject(new Error(payload.error || "Request failed"));
      }
    };
    if (port.start) port.start();
    flush();
    // Tell the parent the channel is live so its status badge stops saying "connecting".
    try { port.postMessage({ type: "curio:ready" }); } catch (err) { /* bridge unavailable */ }
    window.dispatchEvent(new CustomEvent("curio:ready"));
    watchAppearance();
  }
  // Report the opaque colour at the page edges (presentational only) so the host can add an
  // adaptive contrast edge when an edge-to-edge app blends into its chrome. Sampled at the
  // edges, because apps often paint a full-size root element over a transparent body.
  var lastAppearance = "";
  function edgeBackground() {
    var w = window.innerWidth || 0;
    var h = window.innerHeight || 0;
    if (!w || !h || !document.elementFromPoint) return "";
    var points = [[2, 2], [w - 3, 2], [2, h - 3], [w - 3, h - 3], [Math.floor(w / 2), 2]];
    var counts = {};
    var best = "";
    for (var i = 0; i < points.length; i++) {
      var el = document.elementFromPoint(points[i][0], points[i][1]);
      var color = "";
      while (el && el.nodeType === 1) {
        var bg = getComputedStyle(el).backgroundColor;
        if (bg && bg !== "transparent" && !/rgba\\([^)]*,\\s*0(?:\\.0+)?\\s*\\)$/.test(bg)) { color = bg; break; }
        el = el.parentElement;
      }
      if (!color) {
        var rootBg = getComputedStyle(document.documentElement).backgroundColor;
        color = rootBg && rootBg !== "rgba(0, 0, 0, 0)" ? rootBg : "transparent";
      }
      counts[color] = (counts[color] || 0) + 1;
      if (!best || counts[color] > counts[best]) best = color;
    }
    return best;
  }
  function reportAppearance() {
    try {
      var bg = edgeBackground();
      if (!bg || bg === lastAppearance || bg.length > 64) return;
      lastAppearance = bg;
      if (port) port.postMessage({ type: "curio:appearance", background: bg });
    } catch (err) { /* presentational only */ }
  }
  function watchAppearance() {
    reportAppearance();
    window.addEventListener("load", reportAppearance);
    window.addEventListener("resize", reportAppearance);
    setTimeout(reportAppearance, 400);
    setTimeout(reportAppearance, 1500);
  }
  function jumpToQuote(quote) {
    if (!document.body) return;
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    var segs = [];
    var full = "";
    var cur = walker.nextNode();
    while (cur) {
      var txt = cur.textContent || "";
      if (txt.length > 0) {
        segs.push({ node: cur, start: full.length, end: full.length + txt.length });
        full += txt;
      }
      cur = walker.nextNode();
    }
    var idx = full.indexOf(quote);
    var endIdx = idx >= 0 ? idx + quote.length : -1;
    if (idx < 0) {
      var normQ = quote.replace(/\\s+/g, " ").trim();
      var normT = "";
      var map = [];
      var inSp = false;
      for (var i = 0; i < full.length; i += 1) {
        if (/\\s/.test(full[i])) {
          if (!inSp && normT.length > 0) { normT += " "; map.push(i); inSp = true; }
        } else { normT += full[i]; map.push(i); inSp = false; }
      }
      var ni = normT.indexOf(normQ);
      if (ni >= 0) { idx = map[ni]; endIdx = map[ni + normQ.length - 1] + 1; }
    }
    if (idx < 0 || endIdx <= idx) return;
    var sSeg = null, eSeg = null;
    for (var j = 0; j < segs.length; j += 1) {
      if (!sSeg && idx >= segs[j].start && idx < segs[j].end) sSeg = segs[j];
      if (!eSeg && endIdx > segs[j].start && endIdx <= segs[j].end) eSeg = segs[j];
    }
    if (!sSeg || !eSeg) return;
    try {
      var range = document.createRange();
      range.setStart(sSeg.node, idx - sSeg.start);
      range.setEnd(eSeg.node, endIdx - eSeg.start);
      var sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(range); }
      var el = sSeg.node.parentElement;
      if (el) {
        el.scrollIntoView({ block: "center", behavior: "smooth" });
        var prevOutline = el.style.outline;
        el.style.outline = "2px solid #CEEB13";
        setTimeout(function () { el.style.outline = prevOutline; }, 1600);
      }
    } catch (err) { /* selection range failed */ }
  }
${snapshotApi}
${buildRegionBridgeScript()}
  var selTimer = null;
  var lastQuote = "";
  document.addEventListener("selectionchange", function () {
    if (selTimer) clearTimeout(selTimer);
    selTimer = setTimeout(function () {
      var sel = window.getSelection();
      var quote = sel && !sel.isCollapsed ? sel.toString().trim().slice(0, 2000) : "";
      if (quote === lastQuote) return;
      lastQuote = quote;
      send({ type: "curio:selection", quote: quote });
    }, 100);
  });
  // Forward unhandled Curio chrome shortcuts (Esc, f, c, i, ?, Cmd/Ctrl+K) to the host
  // when focus is inside the sandboxed artifact. Artifact listeners run first, so calling
  // preventDefault() or typing in a form control inside the artifact always wins.
  function isEditableTarget(target) {
    if (!target || target.nodeType !== 1) return false;
    if (target.isContentEditable) return true;
    var tag = target.tagName ? target.tagName.toLowerCase() : "";
    return tag === "input" || tag === "textarea" || tag === "select";
  }
  window.addEventListener("keydown", function (event) {
    if (!event || !event.isTrusted || event.defaultPrevented || event.isComposing || event.altKey) return;
    var key = event.key;
    if ((event.metaKey || event.ctrlKey) && typeof key === "string" && key.toLowerCase() === "k") {
      event.preventDefault();
      send({ type: "curio:shortcut", key: "k", meta: Boolean(event.metaKey), ctrl: Boolean(event.ctrlKey) });
      return;
    }
    if (event.metaKey || event.ctrlKey) return;
    if (isEditableTarget(event.target)) return;
    if (key !== "Escape" && key !== "f" && key !== "c" && key !== "i" && key !== "?" && key !== "a") return;
    // Defer to a macrotask so every artifact keydown listener (including ones registered
    // later on window) finishes before we check event.defaultPrevented; a microtask drains
    // between individual native listeners on the same target.
    setTimeout(function () {
      if (event.defaultPrevented) return;
      send({ type: "curio:shortcut", key: key, meta: false, ctrl: false });
    }, 0);
  });
  // RD-6: host-mediated external links. A sandbox="allow-scripts" frame cannot open a
  // new tab, and a plain link would otherwise navigate the frame itself to another site, so
  // a trusted click on an explicit http(s) link is forwarded to the host, which shows the
  // destination for the viewer's confirmation before opening it in a new tab. No capability
  // or policy gates this: the artifact never gains anything, it only stops losing its links.
  function isLinkWithHref(node) {
    if (!node || node.nodeType !== 1 || typeof node.getAttribute !== "function") return false;
    if (String(node.tagName || "").toLowerCase() !== "a") return false;
    return typeof node.getAttribute("href") === "string";
  }
  // The nearest enclosing <a href> (HTML or SVG) of the event's target, through open shadow
  // roots when the browser exposes the full composed path.
  function enclosingLink(event) {
    if (typeof event.composedPath === "function") {
      var path = event.composedPath();
      for (var i = 0; i < path.length; i += 1) {
        if (isLinkWithHref(path[i])) return path[i];
      }
      return null;
    }
    var node = event.target;
    while (node && node !== document && node !== window) {
      if (isLinkWithHref(node)) return node;
      node = node.parentNode || node.parentElement;
    }
    return null;
  }
  window.addEventListener("click", function (event) {
    // Synthetic clicks (element.click(), dispatchEvent) are not viewer intent, and a click the
    // artifact already cancelled is the artifact's to handle. Only the primary button opens a
    // link; Cmd/Ctrl/Shift+click and Enter on a focused link all arrive as button 0.
    if (!event || !event.isTrusted || event.defaultPrevented) return;
    if (typeof event.button === "number" && event.button !== 0) return;
    var link = enclosingLink(event);
    if (!link || link.hasAttribute("download")) return;
    // Read the attribute itself, never the element's resolved href property: that is anchored to the
    // frame's own base (about:srcdoc or the render origin) and would absolutize every link.
    var raw = String(link.getAttribute("href")).trim();
    // Only an explicit http:// or https:// URL is host-mediated. Fragments, relative and
    // protocol-relative paths, mailto:, javascript:, data: and blob: targets stay with the frame.
    if (!/^(?:https?:\\/\\/)/i.test(raw)) return;
    // Past this point the click never navigates the frame, whether or not the host accepts the
    // link: the sandbox would otherwise load the destination in place of the artifact.
    event.preventDefault();
    var parsed = null;
    try { parsed = new URL(raw); } catch (err) { return; }
    if (!parsed) return;
    var safe = (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0 && !parsed.username && !parsed.password &&
      parsed.href.length <= ${MAX_BRIDGE_LINK_URL_LENGTH} &&
      !/[\\u0000-\\u001f\\u007f]/.test(parsed.href);
    if (!safe) return;
    send({ type: "curio:open-link", url: parsed.href });
  });
  window.addEventListener("message", handleInit);
  // Capture phase: resource load failures (a broken image, a blocked stylesheet, a missing bundle
  // file) are dispatched on the element and only reach window while capturing. They are reported
  // by lowercase tag name alone, never by URL.
  window.addEventListener("error", function (event) {
    var target = event && event.target;
    if (target && target !== window && target.tagName) {
      send({ type: "curio:resource-error", tag: clip(String(target.tagName).toLowerCase(), 32) });
      return;
    }
    send({
      type: "curio:error",
      message: clip(event.message || "Unknown error", 2000),
      stack: event.error && event.error.stack ? clip(event.error.stack, 8000) : undefined,
      source: event.filename ? clip(event.filename, 1000) : undefined,
      line: position(event.lineno),
      column: position(event.colno)
    });
  }, true);
  window.addEventListener("unhandledrejection", function (event) {
    var reason = event.reason;
    send({
      type: "curio:error",
      message: clip(reason && reason.message ? reason.message : String(reason || "Unhandled rejection"), 2000),
      stack: reason && reason.stack ? clip(reason.stack, 8000) : undefined
    });
  });
  document.addEventListener("securitypolicyviolation", function (event) {
    send({
      type: "curio:csp-violation",
      blocked_uri: String(event.blockedURI || ""),
      directive: String(event.violatedDirective || ""),
      disposition: String(event.disposition || "")
    });
  });
  var api = {};
  api.fragment = Object.freeze({
    subscribe: function (listener) {
      if (typeof listener !== "function") throw new TypeError("Expected a fragment listener");
      fragmentListeners.add(listener);
      send({ type: "curio:fragment:subscribe" });
      return function () { fragmentListeners.delete(listener); };
    },
    set: function (fragment) {
      if (typeof fragment === "string") send({ type: "curio:fragment:set", fragment: fragment });
    }
  });
${downloadApi}
${storageApi}
${aiApi}
${connectorsApi}
  Object.freeze(api);
  Object.defineProperty(window, "curio", { value: api, writable: false, configurable: false, enumerable: true });
})();
</script>`;
}

/**
 * Minimal in-sandbox runtime for read-only gallery thumbnails (`capabilities: []`).
 * Preserves `curio:ready`, `curio:appearance` (adaptive edge), and the frozen `window.curio`
 * stub while omitting viewer-only snapshot, check-diagnostic, selection, shortcut, and link
 * machinery (~1.4 KB instead of ~34 KB per card).
 */
function buildRegionBridgeScript(): string {
  return `  function clampRegionUnit(n) {
    if (typeof n !== "number" || !isFinite(n)) return 0;
    return n < 0 ? 0 : n > 1 ? 1 : n;
  }
  function roundRegionUnit(n) {
    return Math.round(n * 10000) / 10000;
  }
  function regionDocMetrics() {
    var root = document.documentElement;
    var body = document.body;
    var vw = Math.max(1, window.innerWidth || 0);
    var vh = Math.max(1, window.innerHeight || 0);
    var docW = Math.max(vw, root ? root.scrollWidth : 0, body ? body.scrollWidth : 0);
    var docH = Math.max(vh, root ? root.scrollHeight : 0, body ? body.scrollHeight : 0);
    var scrollX = window.scrollX || window.pageXOffset || 0;
    var scrollY = window.scrollY || window.pageYOffset || 0;
    return { vw: vw, vh: vh, docW: docW, docH: docH, scrollX: scrollX, scrollY: scrollY };
  }
  function cssEscapeIdent(value) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, function (ch) { return "\\\\" + ch; });
  }
  function regionUniqueSelector(el) {
    if (!el || el.nodeType !== 1 || el === document.body || el === document.documentElement) return null;
    try {
      var id = el.getAttribute("id");
      if (id && id.length <= 120) {
        var idSel = "#" + cssEscapeIdent(id);
        if (document.querySelectorAll(idSel).length === 1) return idSel;
      }
      var testId = el.getAttribute("data-testid");
      if (testId && testId.length <= 120 && testId.indexOf("\\"") === -1 && testId.indexOf("\\\\") === -1) {
        var tidSel = "[data-testid=\\"" + testId + "\\"]";
        if (document.querySelectorAll(tidSel).length === 1) return tidSel;
      }
      var parts = [];
      var cursor = el;
      var depth = 0;
      while (cursor && cursor.nodeType === 1 && cursor !== document.body && cursor !== document.documentElement && depth < 12) {
        var cid = cursor.getAttribute("id");
        if (cid && cid.length <= 120) {
          var anchorSel = "#" + cssEscapeIdent(cid);
          if (document.querySelectorAll(anchorSel).length === 1) {
            parts.unshift(anchorSel);
            break;
          }
        }
        var tag = cursor.tagName ? cursor.tagName.toLowerCase() : "";
        if (!tag || /[^a-z0-9-]/.test(tag)) break;
        var nth = 1;
        var sib = cursor.previousElementSibling;
        while (sib) {
          if (sib.tagName && sib.tagName.toLowerCase() === tag) nth += 1;
          sib = sib.previousElementSibling;
        }
        parts.unshift(tag + ":nth-of-type(" + nth + ")");
        cursor = cursor.parentElement;
        depth += 1;
      }
      if (parts.length === 0) return null;
      var sel = parts.join(" > ");
      if (sel.length > 500) return null;
      return document.querySelector(sel) === el ? sel : null;
    } catch (err) {
      return null;
    }
  }
  function rectOverlapArea(ax, ay, aw, ah, bx, by, bw, bh) {
    var ix = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
    var iy = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
    return ix * iy;
  }
  function findRegionTarget(rx, ry, rw, rh) {
    var boxArea = rw * rh;
    if (boxArea <= 0 || !document.elementsFromPoint) return null;
    var points = [
      [rx + rw * 0.5, ry + rh * 0.5],
      [rx + rw * 0.25, ry + rh * 0.25],
      [rx + rw * 0.75, ry + rh * 0.25],
      [rx + rw * 0.25, ry + rh * 0.75],
      [rx + rw * 0.75, ry + rh * 0.75]
    ];
    var seen = [];
    for (var i = 0; i < points.length; i += 1) {
      var stack = document.elementsFromPoint(points[i][0], points[i][1]) || [];
      for (var j = 0; j < stack.length; j += 1) {
        var el = stack[j];
        if (!el || el === document.body || el === document.documentElement) continue;
        if (seen.indexOf(el) === -1) seen.push(el);
      }
    }
    var best = null;
    var bestArea = Infinity;
    for (var k = 0; k < seen.length; k += 1) {
      var cand = seen[k];
      var cr = cand.getBoundingClientRect();
      if (cr.width < 4 || cr.height < 4) continue;
      var overlap = rectOverlapArea(rx, ry, rw, rh, cr.left, cr.top, cr.width, cr.height);
      if (overlap / boxArea < 0.85) continue;
      var area = cr.width * cr.height;
      if (area < bestArea) {
        var sel = regionUniqueSelector(cand);
        if (sel) {
          bestArea = area;
          best = { el: cand, rect: cr, selector: sel };
        }
      }
    }
    if (!best) return null;
    var er = best.rect;
    var ox = clampRegionUnit((rx - er.left) / er.width);
    var oy = clampRegionUnit((ry - er.top) / er.height);
    var ow = Math.max(0.0001, Math.min(1 - ox, clampRegionUnit(rw / er.width)));
    var oh = Math.max(0.0001, Math.min(1 - oy, clampRegionUnit(rh / er.height)));
    var tag = best.el.tagName ? best.el.tagName.toLowerCase().slice(0, 32) : "";
    return {
      selector: best.selector,
      tag: tag || undefined,
      offsetX: roundRegionUnit(ox),
      offsetY: roundRegionUnit(oy),
      offsetW: roundRegionUnit(ow),
      offsetH: roundRegionUnit(oh)
    };
  }
  function extractRegionContext(rx, ry, rw, rh) {
    var root = document.body;
    if (!root) return { excerpt: undefined, label: undefined, tag: undefined };
    var mediaLabel = "";
    var mediaTag = "";
    var mediaOverlap = 0;
    var boxArea = Math.max(1, rw * rh);
    var els = root.querySelectorAll("img, svg, canvas, video, table, figure, pre, blockquote, button, h1, h2, h3, h4, h5, h6");
    var limit = Math.min(els.length, 400);
    for (var i = 0; i < limit; i += 1) {
      var el = els[i];
      var er = el.getBoundingClientRect();
      if (er.width < 2 || er.height < 2) continue;
      var ov = rectOverlapArea(rx, ry, rw, rh, er.left, er.top, er.width, er.height);
      if (ov <= 0) continue;
      var t = el.tagName ? el.tagName.toLowerCase() : "";
      if ((t === "img" || t === "svg" || t === "canvas" || t === "video" || t === "table") && ov > mediaOverlap) {
        mediaOverlap = ov;
        mediaTag = t;
        var alt = (el.getAttribute("alt") || el.getAttribute("aria-label") || "").trim();
        if (!alt && t === "svg") {
          var titleEl = el.querySelector("title");
          if (titleEl && titleEl.textContent) alt = titleEl.textContent.trim();
        }
        var kindName = t === "img" ? "Image" : t === "svg" ? "Diagram" : t === "canvas" ? "Chart" : t === "video" ? "Video" : "Table";
        mediaLabel = alt ? (kindName + ": " + alt) : kindName;
      }
    }
    var texts = [];
    var textLen = 0;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    var node = walker.nextNode();
    var visited = 0;
    while (node && visited < 500 && textLen < 520) {
      visited += 1;
      var raw = (node.textContent || "").replace(/\\s+/g, " ").trim();
      if (raw.length > 0 && node.parentElement) {
        var pr = node.parentElement.getBoundingClientRect();
        if (pr.width > 0 && pr.height > 0 && rectOverlapArea(rx, ry, rw, rh, pr.left, pr.top, pr.width, pr.height) > 0) {
          try {
            var rng = document.createRange();
            rng.selectNodeContents(node);
            var rr = rng.getBoundingClientRect();
            if (rr.width > 0 && rr.height > 0 && rectOverlapArea(rx, ry, rw, rh, rr.left, rr.top, rr.width, rr.height) > 0) {
              texts.push(raw);
              textLen += raw.length + 1;
            }
          } catch (err) { /* ignore detached text node */ }
        }
      }
      node = walker.nextNode();
    }
    var excerpt = texts.join(" ").replace(/\\s+/g, " ").trim().slice(0, 500);
    var label = "";
    if (mediaLabel && (mediaOverlap / boxArea >= 0.25 || !excerpt)) {
      label = mediaLabel.slice(0, 200);
    } else if (excerpt) {
      label = excerpt.slice(0, 80);
    } else if (mediaLabel) {
      label = mediaLabel.slice(0, 200);
    }
    return {
      excerpt: excerpt || (mediaLabel ? mediaLabel.slice(0, 500) : undefined),
      label: label || undefined,
      tag: mediaTag || undefined
    };
  }
  function resolveRegion(requestId, rect) {
    try {
      var m = regionDocMetrics();
      var rx = typeof rect.x === "number" && isFinite(rect.x) ? rect.x : 0;
      var ry = typeof rect.y === "number" && isFinite(rect.y) ? rect.y : 0;
      var rw = typeof rect.width === "number" && isFinite(rect.width) ? Math.max(1, rect.width) : 1;
      var rh = typeof rect.height === "number" && isFinite(rect.height) ? Math.max(1, rect.height) : 1;
      var nx = clampRegionUnit((rx + m.scrollX) / m.docW);
      var ny = clampRegionUnit((ry + m.scrollY) / m.docH);
      var nw = Math.max(0.0001, Math.min(1 - nx, clampRegionUnit(rw / m.docW)));
      var nh = Math.max(0.0001, Math.min(1 - ny, clampRegionUnit(rh / m.docH)));
      var target = findRegionTarget(rx, ry, rw, rh);
      var ctx = extractRegionContext(rx, ry, rw, rh);
      if (target && !target.tag && ctx.tag) target.tag = ctx.tag;
      var region = {
        kind: "region",
        x: roundRegionUnit(nx),
        y: roundRegionUnit(ny),
        width: roundRegionUnit(nw),
        height: roundRegionUnit(nh),
        viewportWidth: Math.min(20000, Math.max(1, Math.round(m.vw))),
        viewportHeight: Math.min(20000, Math.max(1, Math.round(m.vh)))
      };
      if (target) region.target = target;
      if (ctx.excerpt) region.excerpt = ctx.excerpt;
      if (ctx.label) region.label = ctx.label;
      send({ type: "curio:region-resolved", request_id: requestId, ok: true, region: region });
    } catch (err) {
      send({ type: "curio:region-resolved", request_id: requestId, ok: false, error: "Could not resolve region." });
    }
  }
  var trackedRegions = [];
  var trackActive = false;
  var trackRaf = 0;
  var trackResizeObserver = null;
  var trackMutationObserver = null;
  var trackMutationTimer = null;
  var lastRegionSignature = "";
  function projectTrackedRegion(item, m) {
    var px = item.x * m.docW - m.scrollX;
    var py = item.y * m.docH - m.scrollY;
    var pw = item.width * m.docW;
    var ph = item.height * m.docH;
    if (item.target && typeof item.target.selector === "string") {
      try {
        var el = document.querySelector(item.target.selector);
        if (el) {
          var er = el.getBoundingClientRect();
          if (er.width > 0 && er.height > 0) {
            px = er.left + item.target.offsetX * er.width;
            py = er.top + item.target.offsetY * er.height;
            pw = item.target.offsetW * er.width;
            ph = item.target.offsetH * er.height;
          }
        }
      } catch (err) { /* invalid selector fallback */ }
    }
    var visible = pw > 0 && ph > 0 && px + pw > 0 && py + ph > 0 && px < m.vw && py < m.vh;
    return {
      id: item.id,
      x: Math.round(px * 10) / 10,
      y: Math.round(py * 10) / 10,
      width: Math.max(0, Math.round(pw * 10) / 10),
      height: Math.max(0, Math.round(ph * 10) / 10),
      visible: visible
    };
  }
  function emitTrackedRegions(force) {
    trackRaf = 0;
    if (!trackActive || trackedRegions.length === 0) return;
    var m = regionDocMetrics();
    var rects = [];
    var sigParts = [];
    for (var i = 0; i < trackedRegions.length; i += 1) {
      var projected = projectTrackedRegion(trackedRegions[i], m);
      rects.push(projected);
      sigParts.push(projected.id + ":" + projected.x + "," + projected.y + "," + projected.width + "," + projected.height + "," + (projected.visible ? 1 : 0));
    }
    var sig = sigParts.join("|");
    if (!force && sig === lastRegionSignature) return;
    lastRegionSignature = sig;
    send({ type: "curio:region-rects", rects: rects });
  }
  function scheduleTrackedRegions() {
    if (!trackActive || trackRaf) return;
    trackRaf = requestAnimationFrame(function () { emitTrackedRegions(false); });
  }
  function onTrackMutation() {
    if (trackMutationTimer) clearTimeout(trackMutationTimer);
    trackMutationTimer = setTimeout(scheduleTrackedRegions, 80);
  }
  function setTrackListeners(enabled) {
    if (enabled === trackActive) return;
    trackActive = enabled;
    if (enabled) {
      window.addEventListener("scroll", scheduleTrackedRegions, true);
      window.addEventListener("resize", scheduleTrackedRegions, { passive: true });
      if (typeof ResizeObserver === "function" && document.documentElement) {
        trackResizeObserver = new ResizeObserver(scheduleTrackedRegions);
        trackResizeObserver.observe(document.documentElement);
      }
      if (typeof MutationObserver === "function" && document.body) {
        trackMutationObserver = new MutationObserver(onTrackMutation);
        trackMutationObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "open", "hidden"] });
      }
    } else {
      window.removeEventListener("scroll", scheduleTrackedRegions, true);
      window.removeEventListener("resize", scheduleTrackedRegions);
      if (trackResizeObserver) { trackResizeObserver.disconnect(); trackResizeObserver = null; }
      if (trackMutationObserver) { trackMutationObserver.disconnect(); trackMutationObserver = null; }
      if (trackMutationTimer) { clearTimeout(trackMutationTimer); trackMutationTimer = null; }
      if (trackRaf) { cancelAnimationFrame(trackRaf); trackRaf = 0; }
      lastRegionSignature = "";
    }
  }
  function trackRegions(regions) {
    var cleaned = [];
    var count = Math.min(regions.length, 200);
    for (var i = 0; i < count; i += 1) {
      var r = regions[i];
      if (!r || typeof r.id !== "string" || typeof r.x !== "number" || typeof r.y !== "number" || typeof r.width !== "number" || typeof r.height !== "number") continue;
      cleaned.push({ id: r.id.slice(0, 128), x: r.x, y: r.y, width: r.width, height: r.height, target: r.target || null });
    }
    trackedRegions = cleaned;
    if (cleaned.length === 0) {
      setTrackListeners(false);
      return;
    }
    setTrackListeners(true);
    emitTrackedRegions(true);
  }
  function jumpToRegion(region) {
    try {
      var scrolled = false;
      if (region.target && typeof region.target.selector === "string") {
        var el = document.querySelector(region.target.selector);
        if (el && typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
          scrolled = true;
        }
      }
      if (!scrolled && typeof region.x === "number" && typeof region.y === "number") {
        var m = regionDocMetrics();
        var tx = Math.max(0, region.x * m.docW - m.vw * 0.25);
        var ty = Math.max(0, region.y * m.docH - m.vh * 0.25);
        window.scrollTo({ left: tx, top: ty, behavior: "smooth" });
      }
      emitTrackedRegions(true);
      setTimeout(function () { emitTrackedRegions(true); }, 350);
    } catch (err) { /* ignore jump failure */ }
  }`;
}

export function buildThumbnailBootstrap(): string {
  return `<script>
(function () {
  "use strict";${THUMBNAIL_CAPTURE_SCRIPT}  var port = null;
  var lastAppearance = "";
  function edgeBackground() {
    var w = window.innerWidth || 0;
    var h = window.innerHeight || 0;
    if (!w || !h || !document.elementFromPoint) return "";
    var points = [[2, 2], [w - 3, 2], [2, h - 3], [w - 3, h - 3], [Math.floor(w / 2), 2]];
    var counts = {};
    var best = "";
    for (var i = 0; i < points.length; i++) {
      var el = document.elementFromPoint(points[i][0], points[i][1]);
      var color = "";
      while (el && el.nodeType === 1) {
        var bg = getComputedStyle(el).backgroundColor;
        if (bg && bg !== "transparent" && !/rgba\\([^)]*,\\s*0(?:\\.0+)?\\s*\\)$/.test(bg)) { color = bg; break; }
        el = el.parentElement;
      }
      if (!color) {
        var rootBg = getComputedStyle(document.documentElement).backgroundColor;
        color = rootBg && rootBg !== "rgba(0, 0, 0, 0)" ? rootBg : "transparent";
      }
      counts[color] = (counts[color] || 0) + 1;
      if (!best || counts[color] > counts[best]) best = color;
    }
    return best;
  }
  function reportAppearance() {
    try {
      var bg = edgeBackground();
      if (!bg || bg === lastAppearance || bg.length > 64) return;
      lastAppearance = bg;
      if (port) port.postMessage({ type: "curio:appearance", background: bg });
    } catch (err) { /* presentational only */ }
  }
  window.addEventListener("message", function (event) {
    var data = event && event.data;
    if (!data || data.type !== "curio:init") return;
    var transferred = event.ports && event.ports[0];
    if (!transferred) return;
    port = transferred;
    if (port.start) port.start();
    try { port.postMessage({ type: "curio:ready" }); } catch (err) { /* bridge unavailable */ }
    window.dispatchEvent(new CustomEvent("curio:ready"));
    reportAppearance();
    window.addEventListener("load", reportAppearance);
    setTimeout(reportAppearance, 400);
    watchForPicture(function (image) { port.postMessage({ type: "curio:thumbnail", image: image }); });
  });
  var api = { fragment: Object.freeze({ subscribe: function () { return function () {}; }, set: function () {} }) };
  Object.freeze(api);
  Object.defineProperty(window, "curio", { value: api, writable: false, configurable: false, enumerable: true });
})();
</script>`;
}

function escapeHtmlAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export interface ShellOptions {
  title: string;
  capabilities: Capability[];
  /** Base URL prepended to /vendor/* (render origin, or BASE_URL in srcdoc mode). */
  assetBase: string;
  /** Absolute URL of the compiled React module. */
  appUrl: string;
  /** Include a meta CSP (srcdoc documents only; render origin uses the response header). */
  cspMeta?: string | undefined;
  cdnAllowlist: string[];
  /** Emit the shared React global shim module; omitted for plain HTML docs that never use React. */
  includeReactShim?: boolean | undefined;
  /** Emit `/vendor/xyflow.css` only when the artifact uses `@xyflow/react` / `reactflow`. */
  includeXyflowCss?: boolean | undefined;
  /** Emit `<link rel="modulepreload">` for React and `appUrl` so React artifacts fetch in parallel. */
  preloadReactApp?: boolean | undefined;
  /** Additional vendored module paths imported by the compiled bundle to modulepreload in parallel. */
  preloadVendorPaths?: readonly string[] | undefined;
  /** Let static HTML and React shells parse while the Tailwind runtime downloads. */
  deferTailwind?: boolean | undefined;
  /** Use the minimal read-only thumbnail bootstrap (ready + appearance only). */
  thumbnail?: boolean | undefined;
}

const XYFLOW_USAGE_RE = /(?:@xyflow\/react|reactflow|xyflow)/i;
const REACT_USAGE_RE =
  /(?:['"`](?:react|react-dom|react-dom\/client|react\/jsx-runtime|lucide-react|recharts|@curio\/ui|@tanstack\/react-table|@xyflow\/react|reactflow|motion(?:\/react)?|framer-motion)['"`]|__curioReact)/;
const VENDOR_IMPORT_SPEC_RE = /(?:from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;
const MAX_VENDOR_PRELOADS = 6;

function preloadVendorPathsFor(sourceText: string): string[] {
  const reactPath = VENDOR_IMPORT_MAP.react;
  const paths = new Set<string>();
  for (const match of sourceText.matchAll(VENDOR_IMPORT_SPEC_RE)) {
    const specifier = match[1];
    if (!specifier) continue;
    const vendorPath = VENDOR_IMPORT_MAP[specifier];
    if (!vendorPath || vendorPath === reactPath || vendorPath === '/vendor/noop-css.js') continue;
    paths.add(vendorPath);
    if (paths.size >= MAX_VENDOR_PRELOADS) break;
  }
  return [...paths];
}

function bundleTextForHint(version: ArtifactVersion): string {
  if (version.compiledJs) return version.compiledJs;
  if (version.files) return Object.values(version.files).join('\n');
  return version.content ?? '';
}

function modulePreloadLink(href: string, sri?: string): string {
  const integrity = sri ? ` integrity="${sri}"` : '';
  return `<link rel="modulepreload" href="${escapeHtmlAttribute(href)}"${integrity} crossorigin="anonymous">`;
}

function buildModulePreloads(
  options: ShellOptions,
  integrityFor: (vendorPath: string) => string | undefined,
  urlFor: (vendorPath: string) => string,
): string[] {
  if (!options.preloadReactApp) return [];
  const links: string[] = [];
  const reactStackPath = VENDOR_IMPORT_MAP.react;
  if (reactStackPath) {
    links.push(modulePreloadLink(urlFor(reactStackPath), integrityFor(reactStackPath)));
  }
  if (options.appUrl) {
    links.push(modulePreloadLink(options.appUrl));
  }
  for (const vendorPath of options.preloadVendorPaths ?? []) {
    links.push(modulePreloadLink(urlFor(vendorPath), integrityFor(vendorPath)));
  }
  return links;
}

function headCommon(options: ShellOptions): string {
  // RD-4: emit subresource-integrity hashes from the vendor manifest (when built) for both
  // the Tailwind runtime script and the import map's integrity dictionary, so a tampered
  // vendored bundle is rejected by the browser instead of executing.
  const manifest = loadVendorManifest();
  const urlFor = (vendorPath: string): string => `${options.assetBase}${versionedVendorPath(vendorPath, manifest)}`;
  const imports = Object.fromEntries(
    Object.entries(VENDOR_IMPORT_MAP).map(([spec, vendorPath]) => [spec, urlFor(vendorPath)]),
  );
  // Pages may import `/vendor/<file>` directly; send them to the same module so React stays single.
  for (const vendorPath of new Set(Object.values(VENDOR_IMPORT_MAP))) {
    const plain = `${options.assetBase}${vendorPath}`;
    if (urlFor(vendorPath) !== plain) imports[plain] = urlFor(vendorPath);
  }
  const integrityFor = (vendorPath: string): string | undefined => {
    const file = manifest?.files?.[vendorPath.replace(/^\/vendor\//, '')];
    return file?.sri;
  };
  const importIntegrity: Record<string, string> = {};
  for (const vendorPath of new Set(Object.values(VENDOR_IMPORT_MAP))) {
    const sri = integrityFor(vendorPath);
    if (sri) importIntegrity[urlFor(vendorPath)] = sri;
  }
  const importMap = JSON.stringify({
    imports,
    ...(Object.keys(importIntegrity).length > 0 ? { integrity: importIntegrity } : {}),
  });
  const tailwindPath = '/vendor/tailwind-browser.js';
  const tailwindSri = integrityFor(tailwindPath);
  const tailwindAttributes = tailwindSri ? ` integrity="${tailwindSri}" crossorigin="anonymous"` : '';
  const xyflowCssPath = '/vendor/xyflow.css';
  const xyflowCssSri = options.includeXyflowCss ? integrityFor(xyflowCssPath) : undefined;
  const xyflowCssLink = xyflowCssSri
    ? `<link rel="stylesheet" href="${escapeHtmlAttribute(urlFor(xyflowCssPath))}" integrity="${xyflowCssSri}" crossorigin="anonymous">`
    : '';
  const includeReactShim = options.includeReactShim !== false;
  const preloadLinks = buildModulePreloads(options, integrityFor, urlFor);
  const reactShimScript = includeReactShim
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
  const tailwindDefer = options.deferTailwind ? ' defer' : '';
  return [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    options.cspMeta ? `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(options.cspMeta)}">` : '',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtmlText(options.title)}</title>`,
    `<script type="importmap">${importMap}</script>`,
    ...preloadLinks,
    // Single React instance shared by the artifact and every vendored library (RD-4).
    reactShimScript,
    xyflowCssLink,
    `<script${tailwindDefer} src="${escapeHtmlAttribute(urlFor(tailwindPath))}"${tailwindAttributes}></script>`,
    options.cdnAllowlist.length > 0
      ? `<!-- CDN_ALLOWLIST: ${escapeHtmlText(options.cdnAllowlist.join(', '))} -->`
      : '<!-- offline: vendored libraries only (no external CDN requests) -->',
    options.thumbnail ? buildThumbnailBootstrap() : buildCurioBootstrap(options.capabilities),
  ]
    .filter(Boolean)
    .join('\n');
}

/** Wrap compiled React output in a minimal HTML shell (RD-1). */
export function buildReactDocument(options: ShellOptions): string {
  const reactOptions: ShellOptions = {
    ...options,
    includeReactShim: true,
    preloadReactApp: options.preloadReactApp ?? true,
    deferTailwind: options.deferTailwind ?? true,
  };
  return `<!doctype html>
<html lang="en">
<head>
${headCommon(reactOptions)}
<style>
  html, body { height: 100%; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  #root { min-height: 100%; }
</style>
<style id="curio-app-loading">
  /* Keep the root empty for startup checks while the module graph downloads. */
  #root:empty {
    background: linear-gradient(#dce2ea 0 0) 5vw 6vh / 34% 1.5rem no-repeat,
      linear-gradient(#e6ebf1 0 0) 5vw 16vh / 78% 0.8rem no-repeat, #f5f7fa;
  }
</style>
</head>
<body>
<div id="root"></div>
<script type="module">
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import App from ${JSON.stringify(options.appUrl)};
  document.getElementById('curio-app-loading')?.remove();
  const container = document.getElementById('root');
  const element = typeof App === 'function' || (App && typeof App === 'object') ? React.createElement(App) : null;
  createRoot(container).render(
    element ?? React.createElement('pre', null, 'This React artifact does not export a default component.')
  );
</script>
</body>
</html>`;
}

const RAW_HTML_CONTAINERS = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'template',
  'noscript',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
]);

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
    for (let j = lt + 1; j < html.length; j++) {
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
    if (!closing && RAW_HTML_CONTAINERS.has(name)) {
      const closeRe = new RegExp(`</\\s*${name}\\s*>`, 'i');
      const closeMatch = closeRe.exec(html.slice(end + 1));
      i = closeMatch ? end + 1 + closeMatch.index + closeMatch[0].length : html.length;
      continue;
    }
    if (!closing && name === target) {
      return { start: lt, end: end + 1 };
    }
    i = end + 1;
  }
  return null;
}

function hasOnlyPrologueBefore(prefix: string): boolean {
  const stripped = prefix
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!doctype[^>]*>/gi, '')
    .replace(/<html\b[^>]*>/gi, '')
    .trim();
  return stripped.length === 0;
}

/**
 * Inject the import map, Tailwind runtime and bridge bootstrap into user HTML while
 * preserving their markup, CSS and scripts.
 */
export function buildHtmlDocument(options: ShellOptions, userHtml: string): string {
  // Static pages can paint while the Tailwind runtime downloads. Preserve parser order
  // for authored scripts that may measure Tailwind styles during initialisation.
  const head = headCommon({ ...options, deferTailwind: options.deferTailwind ?? !/<script\b/i.test(userHtml) });
  const html = userHtml.slice();
  const headTag = findRealOpenTag(html, 'head');
  if (headTag && hasOnlyPrologueBefore(html.slice(0, headTag.start))) {
    return `${html.slice(0, headTag.end)}\n${head}\n${html.slice(headTag.end)}`;
  }
  const htmlTag = findRealOpenTag(html, 'html');
  if (htmlTag && hasOnlyPrologueBefore(html.slice(0, htmlTag.start))) {
    return `${html.slice(0, htmlTag.end)}\n<head>\n${head}\n</head>\n${html.slice(htmlTag.end)}`;
  }
  return `<!doctype html>\n<html lang="en">\n<head>\n${head}\n</head>\n<body>\n${html}\n</body>\n</html>`;
}

/** Rewrite relative references in a bundle entry document to signed absolute URLs. */
export function rewriteBundleHtmlUrls(
  html: string,
  files: Record<string, string>,
  assetUrlFor: (path: string) => string,
): string {
  return html.replace(/\b(src|href)\s*=\s*("([^"]*)"|'([^']*)')/gi, (match, attribute: string, _raw, dq?: string, sq?: string) => {
    const value = (dq ?? sq ?? '').trim();
    if (value.length === 0) return match;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(value)) return match;
    const normalized = value.replace(/^\.\//, '');
    const resolved = Object.hasOwn(files, normalized) ? normalized : undefined;
    if (!resolved) return match;
    return `${attribute}="${escapeHtmlAttribute(assetUrlFor(resolved))}"`;
  });
}

/** Neutral placeholder SVG for prototypes (RD-5). */
export function placeholderSvg(width: number, height: number): string {
  const label = `${width}×${height}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Placeholder ${label}">
<rect width="100%" height="100%" fill="#eef0f3"/>
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" fill="none" stroke="#c9cdd4"/>
<text x="50%" y="50%" fill="#6b7280" font-family="ui-sans-serif, system-ui, sans-serif" font-size="${Math.max(
    10,
    Math.min(width, height) / 6,
  )}" text-anchor="middle" dominant-baseline="middle">${label}</text>
</svg>`;
}

export interface RenderDocumentInput {
  config: AppConfig;
  policy: PolicyValues;
  artifact: { slug: string; title: string; type: string };
  version: ArtifactVersion;
  /**
   * Path token authorizing bundle fetches. Minted here for version renders when absent;
   * proposal previews always supply their own purpose-bound token.
   */
  token?: string;
  /** The artifact's clean asset ids (`cleanAssetIds`); only these get signed URLs. */
  assetIds?: ReadonlySet<string>;
  /**
   * Absolute URL prefix for `app.js` and bundle files. Defaults to the version-scoped
   * `/r/:slug/v/:n/:token` (origin) or `/api/v1/render/:slug/v/:n/:token` (srcdoc) path;
   * proposal previews pass their own `/r/:slug/p/:id/:side/:token` prefix instead.
   */
  resourceBase?: string | undefined;
  /**
   * True for a public-link visitor with no actor. They never get `storage`, `ai.complete`,
   * or `connectors`: those spend an account's budget or read per-viewer state (CO-3, RT-4).
   */
  anonymousViewer?: boolean;
  /** True for read-only gallery thumbnails (omits viewer-only snapshot/check/shortcut bootstrap). */
  thumbnail?: boolean;
}

export interface RenderDocumentResult {
  mode: 'origin' | 'srcdoc';
  src?: string;
  html?: string;
  version: number;
  capabilities: Capability[];
  type: string;
  /** RT-6: the viewer may supply their own model key for `ai.complete`. */
  byok_allowed: boolean;
}

function absoluteAssetBase(config: AppConfig): string {
  return new URL(config.baseUrl).origin;
}

/** Build the render document for an artifact version in whichever mode is configured. */
export function buildRenderDocument(input: RenderDocumentInput): RenderDocumentResult {
  const { config, policy, artifact, version } = input;
  const capabilities = effectiveCapabilities(version.capabilities, policy, {
    anonymousViewer: input.anonymousViewer === true,
  });
  const cdnAllowlist = cdnSources(policy.CDN_ALLOWLIST);

  if (config.renderOrigin) {
    // RD-5 hardening: `/r/*` is reachable by anyone who learns a slug, so the document is
    // only addressable through a short-lived HMAC token issued by the authenticated
    // `render-doc` endpoint. The token sits in the path so relative bundle requests inherit
    // it without cookies on the render origin.
    const token = issueRenderToken(config.sessionSecret, { slug: artifact.slug, version: version.version });
    return {
      mode: 'origin',
      src: `${config.renderOrigin}/r/${artifact.slug}/v/${version.version}/${token}/`,
      version: version.version,
      capabilities,
      type: version.type,
      byok_allowed: config.ALLOW_VIEWER_BYOK && capabilities.includes('ai.complete'),
    };
  }

  const assetBase = absoluteAssetBase(config);
  const token =
    input.token ??
    issueRenderToken(config.sessionSecret, { slug: artifact.slug, version: version.version, bucketed: true });
  const resourceBase =
    input.resourceBase ?? `${assetBase}/api/v1/render/${artifact.slug}/v/${version.version}/${token}`;
  const assetUrlFor = (file: string): string => `${resourceBase}/${file}`;

  const cspMeta = buildSrcdocCsp(config, policy);
  const sourceText = bundleTextForHint(version);
  const options: ShellOptions = {
    title: version.title || artifact.title,
    capabilities,
    assetBase,
    appUrl: assetUrlFor('app.js'),
    cspMeta,
    cdnAllowlist,
    includeXyflowCss: XYFLOW_USAGE_RE.test(sourceText),
    includeReactShim: version.type === MIME.REACT || REACT_USAGE_RE.test(sourceText),
    preloadVendorPaths: version.type === MIME.REACT ? preloadVendorPathsFor(sourceText) : undefined,
    thumbnail: input.thumbnail,
  };

  if (version.type === MIME.REACT) {
    return {
      mode: 'srcdoc',
      html: buildReactDocument(options),
      version: version.version,
      capabilities,
      type: version.type,
      byok_allowed: config.ALLOW_VIEWER_BYOK && capabilities.includes('ai.complete'),
    };
  }

  const assetIds = input.assetIds ?? new Set<string>();
  const entry = version.files?.['index.html'] ?? version.content ?? '';
  const html = version.files ? rewriteBundleHtmlUrls(entry, version.files, assetUrlFor) : entry;
  return {
    mode: 'srcdoc',
    html: buildHtmlDocument(options, rewriteAssetUrls(html, assetIds, config.sessionSecret, signedAssetTarget(config))),
    version: version.version,
    capabilities,
    type: version.type,
    byok_allowed: config.ALLOW_VIEWER_BYOK && capabilities.includes('ai.complete'),
  };
}

/** Shell document served from RENDER_ORIGIN (`/r/:slug/v/:n/:token/`). */
export function buildOriginDocument(input: RenderDocumentInput): string {
  const { config, policy, artifact, version } = input;
  const renderOrigin = config.renderOrigin;
  if (!renderOrigin) throw new Error('RENDER_ORIGIN is not configured.');
  const token =
    input.token ?? issueRenderToken(config.sessionSecret, { slug: artifact.slug, version: version.version });
  const base =
    input.resourceBase ?? `${renderOrigin}/r/${artifact.slug}/v/${version.version}/${token}`;
  const sourceText = bundleTextForHint(version);
  const options: ShellOptions = {
    title: version.title || artifact.title,
    capabilities: effectiveCapabilities(version.capabilities, policy, {
      anonymousViewer: input.anonymousViewer === true,
    }),
    assetBase: renderOrigin,
    appUrl: `${base}/app.js`,
    cspMeta: undefined,
    cdnAllowlist: cdnSources(policy.CDN_ALLOWLIST),
    includeXyflowCss: XYFLOW_USAGE_RE.test(sourceText),
    includeReactShim: version.type === MIME.REACT || REACT_USAGE_RE.test(sourceText),
    preloadVendorPaths: version.type === MIME.REACT ? preloadVendorPathsFor(sourceText) : undefined,
    thumbnail: input.thumbnail,
  };
  if (version.type === MIME.REACT) return buildReactDocument(options);
  const entry = version.files?.['index.html'] ?? version.content ?? '';
  return buildHtmlDocument(
    options,
    rewriteAssetUrls(entry, input.assetIds ?? new Set<string>(), config.sessionSecret, renderAssetTarget(renderOrigin)),
  );
}

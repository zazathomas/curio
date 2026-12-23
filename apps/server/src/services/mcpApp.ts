/**
 * MCP Apps static preview (Phase 3, item 3.1).
 *
 * The server offers a single *trusted*, read-only `ui://` resource to hosts that
 * negotiated the `io.modelcontextprotocol/ui` extension. It never executes artifact
 * code: the resource is a fixed HTML document whose only dynamic input is the
 * `_meta["curio/preview"]` payload attached to an authorized `curio_get` result.
 * The payload is an inert, bounded text excerpt of the exact immutable version,
 * the title, the version number and the canonical pinned browser URL.
 *
 * Security properties enforced here:
 *  - the app document carries a restrictive CSP and loads nothing remotely;
 *  - the app accepts messages only from its direct parent, with a valid JSON-RPC
 *    envelope, a matching resource URI and an exact integer version;
 *  - user-initiated `ui/open-link` navigation is limited to the configured Curio
 *    origin and the `/a/{slug}/v/{version}` path built from that exact payload;
 *  - preview text is bounded and stripped of bidi/control characters, and is only
 *    rendered with `textContent` (never as markup);
 *  - no artifact capability, token, cookie or host tool is exposed.
 *
 * Text-only hosts keep receiving the unchanged `curio_get` content/structured
 * result because `_meta` is added only after the client advertises the extension.
 */

import type { Actor } from '../context.js';
import { CURIO_VERSION } from '../version.js';
import type { ArtifactService, ArtifactView } from './artifacts.js';
import { notFound } from './errors.js';

/** Extension identifier negotiated through MCP `initialize` capabilities (SEP-1865). */
export const MCP_APP_EXTENSION = 'io.modelcontextprotocol/ui';
/** The only content type this preview offers. */
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
/** Fixed, trusted app resource referenced by `_meta.ui.resourceUri` on `curio_get`. */
export const MCP_APP_RESOURCE_URI = 'ui://curio/preview.html';
/** Stable MCP Apps protocol version the app speaks with its host. */
export const MCP_APP_PROTOCOL_VERSION = '2026-01-26';

/** Hard bound on the inert preview excerpt (code points). */
export const MAX_PREVIEW_CHARS = 4_000;
/** Hard bound on lines rendered by the preview app. */
export const MAX_PREVIEW_LINES = 80;

/**
 * Types whose source is safe to show verbatim as inert text. Executable/markup formats
 * (`text/html`, React, SVG) and bundles deliberately have no source preview: the app
 * links to the separately isolated renderer instead.
 */
const TEXT_PREVIEW_TYPES: ReadonlySet<string> = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/vnd.curio.code',
  'application/vnd.curio.mermaid',
  'application/vnd.curio.slides',
  'application/vnd.excalidraw+json',
  'application/vnd.curio.board+json',
]);

/**
 * True only when the client advertised `io.modelcontextprotocol/ui` with this app's
 * `text/html;profile=mcp-app` content type. Hosts without it receive the legacy
 * text/structured tool result, untouched.
 */
export function supportsMcpApps(capabilities: unknown): boolean {
  if (typeof capabilities !== 'object' || capabilities === null) return false;
  const extensions = (capabilities as { extensions?: unknown }).extensions;
  if (typeof extensions !== 'object' || extensions === null) return false;
  const ui = (extensions as Record<string, unknown>)[MCP_APP_EXTENSION];
  if (typeof ui !== 'object' || ui === null) return false;
  const mimeTypes = (ui as { mimeTypes?: unknown }).mimeTypes;
  return Array.isArray(mimeTypes) && mimeTypes.includes(MCP_APP_MIME_TYPE);
}

/** Strip control and bidi characters that could spoof the trusted preview chrome. */
function neutralize(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += char;
      continue;
    }
    if (code < 0x20 || code === 0x7f) {
      out += '\uFFFD';
      continue;
    }
    // Bidirectional formatting controls can reorder the trusted chrome around user text.
    if (
      (code >= 0x200e && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      continue;
    }
    out += char;
  }
  return out;
}

function boundText(value: string, maxChars: number, maxLines: number | null): {
  text: string;
  truncated: boolean;
  chars: number;
  lines: number;
} {
  // Avoid iterating an unbounded artifact string just to throw it away.
  const scanned = value.length > maxChars * 4 ? value.slice(0, maxChars * 4) : value;
  let truncated = value.length > scanned.length;
  let text = '';
  let chars = 0;
  let lines = 1;
  for (const char of scanned) {
    if (chars >= maxChars) {
      truncated = true;
      break;
    }
    if (maxLines !== null && char === '\n' && lines >= maxLines) {
      truncated = true;
      break;
    }
    if (char === '\n') lines += 1;
    text += char;
    chars += 1;
  }
  return { text, truncated, chars, lines };
}

function previewTitle(value: string): string {
  const flattened = neutralize(value).replace(/[\r\n\t]+/g, ' ').trim();
  return boundText(flattened, 200, 1).text;
}

/**
 * A bounded inert excerpt of the exact version's source, or null when the format has
 * no safe static preview (executable markup, SVG, or a multi-file bundle).
 */
export function previewExcerpt(view: ArtifactView): {
  text: string;
  truncated: boolean;
  chars: number;
  lines: number;
} | null {
  const version = view.version;
  if (!version) return null;
  if (version.files && Object.keys(version.files).length > 0) return null;
  if (!TEXT_PREVIEW_TYPES.has(version.type)) return null;
  if (typeof version.content !== 'string' || version.content.length === 0) return null;
  // Only the prefix that can reach the bounded excerpt needs sanitizing and scanning.
  const prefix = version.content.slice(0, MAX_PREVIEW_CHARS * 4);
  const excerpt = boundText(neutralize(prefix.replace(/\r\n?/g, '\n')), MAX_PREVIEW_CHARS, MAX_PREVIEW_LINES);
  if (version.content.length > prefix.length) excerpt.truncated = true;
  return excerpt;
}

/**
 * The trusted payload the preview app validates and renders. It is placed in the
 * tool result `_meta` (never model context) and is pinned to the immutable version
 * that `curio_get` actually authorized and returned.
 */
export function buildAppPreviewMeta(
  view: ArtifactView,
  baseUrl: string,
  options: { includeText: boolean },
): Record<string, unknown> | null {
  const version = view.version;
  if (!version) return null;
  const base = new URL(baseUrl);
  base.pathname = base.pathname.replace(/\/+$/, '') + '/';
  const url = new URL(`a/${view.slug}/v/${version.version}`, base).toString();
  const excerpt = options.includeText ? previewExcerpt(view) : null;
  return {
    schema: 1,
    kind: 'curio.preview',
    slug: view.slug,
    title: previewTitle(version.title || view.title),
    type: version.type,
    version: version.version,
    content_sha256: version.content_sha256,
    url,
    preview: excerpt
      ? {
          available: true,
          text: excerpt.text,
          truncated: excerpt.truncated,
          chars: excerpt.chars,
          lines: excerpt.lines,
        }
      : { available: false, text: null, truncated: false, chars: 0, lines: 0 },
  };
}

/** Only these fields may enter a display-only result: a host can forward the entire tool
 * response to its iframe. Do not spread an ArtifactView into either representation. */
export async function loadPreviewOnly(
  artifacts: Pick<ArtifactService, 'get'>,
  actor: Actor,
  slug: string,
  baseUrl: string,
  options: { version?: number | undefined; includeText: boolean },
) {
  const metadata = await artifacts.get(actor, slug, { version: options.version, includeContent: false });
  if (!metadata.version) throw notFound('Artifact version not found.');
  const includeText = options.includeText && TEXT_PREVIEW_TYPES.has(metadata.version.type);
  const view = includeText
    ? await artifacts.get(actor, slug, { version: metadata.version.version, includeContent: true })
    : metadata;
  const preview = buildAppPreviewMeta(view, baseUrl, { includeText });
  if (!preview) throw notFound('Artifact version not found.');
  const { title, type, version, content_sha256, url } = preview;
  return {
    summary: { slug: view.slug, title, type, version, content_sha256, url },
    meta: { ui: { resourceUri: MCP_APP_RESOURCE_URI }, 'curio/preview': preview },
  };
}

interface PreviewToolResult {
  content: { type: 'text'; text: string }[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/**
 * The complete `_meta` envelope for a successful read: the spec-defined resource reference
 * plus the trusted preview payload. Null when the view has no resolved version.
 */
export function appResultMeta(
  view: ArtifactView,
  baseUrl: string,
  options: { includeText: boolean },
): Record<string, unknown> | null {
  const preview = buildAppPreviewMeta(view, baseUrl, options);
  if (!preview) return null;
  return { ui: { resourceUri: MCP_APP_RESOURCE_URI }, 'curio/preview': preview };
}

/**
 * Add the MCP Apps metadata to a successful `curio_get` result. Everything the legacy
 * host reads (`content`, `structuredContent`, `isError`) is left byte-for-byte intact.
 */
export function attachAppPreview<T extends PreviewToolResult>(
  result: T,
  view: ArtifactView,
  baseUrl: string,
  options: { includeText: boolean },
): T {
  if (result.isError) return result;
  const meta = appResultMeta(view, baseUrl, options);
  if (!meta) return result;
  return { ...result, _meta: { ...(result._meta ?? {}), ...meta } };
}

/**
 * The fixed trusted app document. It is intentionally dependency-free: no scripts,
 * styles, images, fonts or frames from another origin, and no artifact code. The only
 * interpolation is the configured Curio base URL, JSON-escaped and cannot terminate
 * the inline script tag.
 */
const PREVIEW_APP_TEMPLATE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<title>Curio preview</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { box-sizing: border-box; padding: 12px 14px; }
  header { display: flex; align-items: baseline; gap: 8px; margin: 0 0 6px; }
  h1 { font-size: 16px; line-height: 1.3; margin: 0; overflow-wrap: anywhere; }
  #version { font-size: 12px; font-weight: 600; padding: 1px 6px; border: 1px solid currentColor; border-radius: 999px; }
  #status { margin: 0 0 8px; font-size: 12px; opacity: 0.8; }
  #preview { margin: 0 0 10px; padding: 10px; max-height: 320px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; border: 1px solid rgba(127,127,127,0.35); border-radius: 6px; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
  #open { display: inline-block; font-size: 13px; font-weight: 600; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main id="app" data-state="connecting" aria-busy="true">
  <header>
    <h1 id="title">Curio preview</h1>
    <span id="version" hidden></span>
  </header>
  <p id="status" role="status" aria-live="polite">Connecting to host\u2026</p>
  <pre id="preview" tabindex="0" hidden></pre>
  <a id="open" href="#" rel="noopener noreferrer" target="_blank" hidden>Open exact version in Curio</a>
</main>
<script>
(function () {
  'use strict';
  var BASE_URL = __CURIO_BASE_URL__;
  var RESOURCE_URI = 'ui://curio/preview.html';
  var MAX_CHARS = ${MAX_PREVIEW_CHARS};
  var MAX_LINES = ${MAX_PREVIEW_LINES};
  var PROTOCOL_VERSION = '${MCP_APP_PROTOCOL_VERSION}';
  var INIT_TIMEOUT_MS = 10000;

  var parentWindow = window.parent;
  var nextId = 1;
  var pending = Object.create(null);
  var initialized = false;
  var connecting = false;
  var hostCapabilities = {};
  var current = null;
  var revision = 0;

  var appEl = document.getElementById('app');
  var titleEl = document.getElementById('title');
  var versionEl = document.getElementById('version');
  var statusEl = document.getElementById('status');
  var previewEl = document.getElementById('preview');
  var openEl = document.getElementById('open');

  function post(message) {
    try {
      parentWindow.postMessage(message, '*');
    } catch (error) {
      /* A destroyed host frame is a closed preview; nothing to do. */
    }
  }

  function request(method, params) {
    var id = nextId++;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        delete pending[id];
        reject(new Error('timeout'));
      }, INIT_TIMEOUT_MS);
      pending[id] = {
        resolve: function (value) { clearTimeout(timer); resolve(value); },
        reject: function (error) { clearTimeout(timer); reject(error); }
      };
      post({ jsonrpc: '2.0', id: id, method: method, params: params });
    });
  }

  function setState(state, message) {
    appEl.setAttribute('data-state', state);
    appEl.setAttribute('aria-busy', state === 'connecting' || state === 'waiting' ? 'true' : 'false');
    statusEl.textContent = message;
  }

  function clearPreview() {
    revision += 1;
    current = null;
    titleEl.textContent = 'Curio preview';
    versionEl.textContent = '';
    versionEl.hidden = true;
    previewEl.textContent = '';
    previewEl.hidden = true;
    openEl.removeAttribute('href');
    openEl.removeAttribute('aria-label');
    openEl.hidden = true;
    appEl.removeAttribute('data-version');
    appEl.removeAttribute('data-slug');
  }

  function fail(message) {
    clearPreview();
    setState('error', message);
  }

  function clean(value) {
    return value
      .replace(/\\r\\n?/g, '\\n')
      .replace(/[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]/g, '\\uFFFD')
      .replace(/[\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]/g, '');
  }

  function bound(value, maxChars, maxLines) {
    var windowText = value.length > maxChars * 4 ? value.slice(0, maxChars * 4) : value;
    var truncated = value.length > windowText.length;
    var chars = Array.from(windowText);
    var text = '';
    var count = 0;
    var lines = 1;
    for (var index = 0; index < chars.length; index += 1) {
      var ch = chars[index];
      if (count >= maxChars) { truncated = true; break; }
      if (maxLines !== null && ch === '\\n' && lines >= maxLines) { truncated = true; break; }
      if (ch === '\\n') lines += 1;
      text += ch;
      count += 1;
    }
    return { text: text, truncated: truncated };
  }

  function safeUrl(raw, slug, version) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null;
    var parsed;
    var base;
    try {
      parsed = new URL(raw);
      base = new URL(BASE_URL);
    } catch (error) {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.origin !== base.origin) return null;
    var prefix = base.pathname.replace(/\\/+$/, '');
    if (parsed.pathname !== prefix + '/a/' + slug + '/v/' + version) return null;
    if (parsed.search !== '' || parsed.hash !== '') return null;
    return parsed.toString();
  }

  function normalize(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.schema !== 1 || raw.kind !== 'curio.preview') return null;
    if (typeof raw.slug !== 'string' || raw.slug.length > 128 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(raw.slug)) return null;
    if (typeof raw.title !== 'string') return null;
    var rawTitle = raw.title.length > 800 ? raw.title.slice(0, 800) : raw.title;
    var title = bound(clean(rawTitle).replace(/[\\r\\n\\t]+/g, ' ').trim(), 200, 1).text;
    if (title.length === 0) return null;
    if (typeof raw.type !== 'string' || raw.type.length === 0 || raw.type.length > 100) return null;
    if (typeof raw.version !== 'number' || !isFinite(raw.version) || Math.floor(raw.version) !== raw.version || raw.version < 1) return null;
    if (typeof raw.content_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.content_sha256)) return null;
    var url = safeUrl(raw.url, raw.slug, raw.version);
    if (!url) return null;
    var payload = raw.preview && typeof raw.preview === 'object' ? raw.preview : null;
    var text = null;
    var truncated = false;
    var available = false;
    if (payload && payload.available === true) {
      if (typeof payload.text !== 'string') return null;
      var rawText = payload.text.length > MAX_CHARS * 4 ? payload.text.slice(0, MAX_CHARS * 4) : payload.text;
      var excerpt = bound(clean(rawText), MAX_CHARS, MAX_LINES);
      text = excerpt.text;
      truncated = excerpt.truncated || payload.truncated === true;
      available = true;
    }
    return {
      slug: raw.slug,
      title: title,
      type: raw.type,
      version: raw.version,
      url: url,
      text: text,
      available: available,
      truncated: truncated
    };
  }

  function notifySize() {
    var width = Math.max(1, Math.min(4000, Math.ceil(document.documentElement.scrollWidth || 360)));
    var body = document.body;
    var height = Math.max(1, Math.min(4000, Math.ceil((body && body.scrollHeight) || 240)));
    post({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width: width, height: height } });
  }

  function render(preview) {
    clearPreview();
    current = preview;
    titleEl.textContent = preview.title;
    versionEl.textContent = 'v' + preview.version;
    versionEl.hidden = false;
    appEl.setAttribute('data-version', String(preview.version));
    appEl.setAttribute('data-slug', preview.slug);
    openEl.href = preview.url;
    openEl.setAttribute('aria-label', 'Open ' + preview.title + ' in Curio');
    openEl.hidden = false;
    if (preview.available && preview.text) {
      previewEl.textContent = preview.text;
      previewEl.hidden = false;
    }
    var message = preview.type + ' \\u00b7 pinned to version ' + preview.version;
    if (!preview.available || !preview.text) {
      message += ' \\u00b7 static preview unavailable for this format; open the exact version in Curio.';
    } else if (preview.truncated) {
      message += ' \\u00b7 preview truncated to ' + MAX_CHARS + ' characters / ' + MAX_LINES + ' lines.';
    }
    setState('ready', message);
    notifySize();
  }

  function applyResult(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      fail('The host sent an invalid preview result.');
      return;
    }
    if (params.isError === true) {
      fail('Preview unavailable. The artifact may be missing, or you may not have access.');
      return;
    }
    var meta = params._meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      fail('This result does not carry the trusted Curio preview.');
      return;
    }
    var ui = meta.ui;
    if (!ui || typeof ui !== 'object' || ui.resourceUri !== RESOURCE_URI) {
      fail('This result does not carry the trusted Curio preview.');
      return;
    }
    var preview = normalize(meta['curio/preview']);
    if (!preview) {
      fail('The host sent a preview that did not match this artifact.');
      return;
    }
    render(preview);
  }

  function handleNotification(method, params) {
    if (method === 'ui/notifications/tool-input') {
      if (!initialized) return;
      clearPreview();
      setState('waiting', 'Loading the artifact preview\\u2026');
      return;
    }
    if (method === 'ui/notifications/tool-result') {
      if (!initialized) return;
      applyResult(params);
      return;
    }
    if (method === 'ui/notifications/tool-cancelled') {
      fail('The tool call was cancelled.');
    }
  }

  window.addEventListener('message', function (event) {
    if (event.source !== parentWindow) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.jsonrpc !== '2.0') return;
    if (typeof data.method === 'string') {
      handleNotification(data.method, data.params);
      return;
    }
    if (data.id === undefined || data.id === null) return;
    var entry = pending[data.id];
    if (!entry) return;
    delete pending[data.id];
    if (data.error) entry.reject(new Error('host_error'));
    else entry.resolve(data.result);
  });

  openEl.addEventListener('click', function (event) {
    event.preventDefault();
    // Only a genuine user activation may ask the host to navigate. A programmatic
    // click() from script (isTrusted === false) is ignored.
    if (event.isTrusted !== true) return;
    if (!current) return;
    var selected = current;
    var selectedRevision = revision;
    var stillCurrent = function () {
      return current === selected && revision === selectedRevision;
    };
    var fallback = selected.type + ' \\u00b7 this host did not open the link. The exact URL is ' + selected.url;
    if (hostCapabilities && hostCapabilities.openLinks) {
      setState('ready', selected.type + ' \\u00b7 opening the exact version in Curio\\u2026');
      request('ui/open-link', { url: selected.url }).then(function (result) {
        // A delayed reply must not overwrite a newer preview, an error state or a
        // replacement result that arrived while the host was deciding.
        if (!stillCurrent()) return;
        if (result && typeof result === 'object' && result.isError === true) {
          setState('ready', fallback);
          return;
        }
        setState('ready', selected.type + ' \\u00b7 opened the exact version in your browser.');
      }).catch(function () {
        if (!stillCurrent()) return;
        setState('ready', fallback);
      });
      return;
    }
    setState('ready', selected.type + ' \\u00b7 this host cannot open links. The exact URL is ' + selected.url);
  });

  function connect() {
    if (connecting || initialized) return;
    connecting = true;
    request('ui/initialize', {
      appInfo: { name: 'curio-preview', version: ${JSON.stringify(CURIO_VERSION)} },
      appCapabilities: { availableDisplayModes: ['inline'] },
      protocolVersion: '${MCP_APP_PROTOCOL_VERSION}'
    }).then(function (result) {
      connecting = false;
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        fail('The host returned an invalid MCP Apps handshake.');
        return;
      }
      // Fail closed when the host negotiates anything but the stable MCP Apps protocol
      // this trusted document was written against.
      if (result.protocolVersion !== PROTOCOL_VERSION) {
        fail('The host negotiated an incompatible MCP Apps protocol version.');
        return;
      }
      var capabilities = result.hostCapabilities;
      hostCapabilities = capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities) ? capabilities : {};
      initialized = true;
      post({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
      setState('waiting', 'Waiting for the artifact preview\\u2026');
    }).catch(function () {
      connecting = false;
      fail('The host did not complete the MCP Apps handshake.');
    });
  }

  setState('connecting', 'Connecting to host\\u2026');
  connect();
})();
</script>
</body>
</html>
`;

/** Render the fixed trusted app for a deployment, pinned to its configured base URL. */
export function previewResourceHtml(baseUrl: string): string {
  const encoded = JSON.stringify(baseUrl).replace(/</g, '\\u003c');
  return PREVIEW_APP_TEMPLATE.replace('__CURIO_BASE_URL__', () => encoded);
}

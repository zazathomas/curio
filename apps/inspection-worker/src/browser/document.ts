/**
 * Deterministic, fully in-memory document construction for the offline inspection browser.
 * Every byte the browser may load lives in `resources`; nothing references the host or network.
 */

import { marked } from 'marked';
import {
  MIME,
  parseCsvRows,
  splitSlides,
  type InspectOptions,
  type InspectRenderSnapshot,
} from '@curio/shared';

export const ARTIFACT_ORIGIN = 'https://artifact.inspect.invalid';
export const INSPECTOR_ORIGIN = 'https://inspector.curio.invalid';
export const INSPECTOR_URL = `${INSPECTOR_ORIGIN}/`;
export const ARTIFACT_ENTRY_PATH = '/index.html';

export interface MemoryResource {
  mime: string;
  body: Buffer;
  /** Identifies the in-memory allowlist entry (never a URL supplied by the page). */
  source: string;
}

export interface BuiltDocument {
  html: string;
  resources: Map<string, MemoryResource>;
  slide?: number | undefined;
}

export class DocumentBuildError extends Error {
  constructor(
    readonly code: 'render_failed' | 'unsupported' | 'payload_too_large',
    message: string,
  ) {
    super(message);
    this.name = 'DocumentBuildError';
  }
}

export const STRICT_CSP = [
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

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

function mimeForPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'text/javascript; charset=utf-8';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  if (lower.endsWith('.woff')) return 'font/woff';
  if (lower.endsWith('.ttf')) return 'font/ttf';
  if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

/** Insert a `<meta charset>` and the strict CSP before any artifact resource can load. */
export function injectSecurityHead(html: string): string {
  const headBits = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeHtml(STRICT_CSP)}">`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (tag) => `${tag}${headBits}`);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html[^>]*>/i, (tag) => `${tag}<head>${headBits}</head>`);
  }
  return `<!doctype html><html><head>${headBits}</head><body>${html}</body></html>`;
}

function baseStyle(theme: 'light' | 'dark'): string {
  const dark = theme === 'dark';
  const bg = dark ? '#0f172a' : '#ffffff';
  const fg = dark ? '#e2e8f0' : '#111827';
  return `
    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; min-height: 100%; background: ${bg}; color: ${fg};
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; line-height: 1.5; }
    .curio-doc { padding: 24px; max-width: 100%; overflow-wrap: anywhere; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; background: ${dark ? '#1e293b' : '#f3f4f6'}; padding: 12px; border-radius: 6px; }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid ${dark ? '#334155' : '#d1d5db'}; padding: 6px 8px; text-align: left; }
    img, svg { max-width: 100%; height: auto; }
  `;
}

function page(title: string | null | undefined, body: string, theme: 'light' | 'dark', extraStyle = ''): string {
  return `<!doctype html><html lang="en"><head><title>${escapeHtml(title ?? 'Artifact')}</title><style>${baseStyle(
    theme,
  )}${extraStyle}</style></head><body>${body}</body></html>`;
}

function sanitizeSvg(input: string): string {
  return input
    .replace(/<\s*script[\s\S]*?<\s*\/\s*script\s*>/gi, '')
    .replace(/<\s*script[^>]*>/gi, '')
    .replace(/<\s*foreignObject[\s\S]*?<\s*\/\s*foreignObject\s*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\b(?:href|xlink:href)\s*=\s*(?:"\s*(?:javascript|data):[^"]*"|'\s*(?:javascript|data):[^']*')/gi, '');
}

function parseJsonObject(content: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(content);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function renderExcalidraw(content: string, title: string | null | undefined): string {
  const scene = parseJsonObject(content);
  const elements = Array.isArray(scene?.elements)
    ? (scene!.elements as Array<Record<string, unknown>>).filter((el) => el && el.isDeleted !== true).slice(0, 2000)
    : [];
  const finite = (value: unknown, fallback = 0): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const maxX = Math.max(320, ...elements.map((el) => finite(el.x) + finite(el.width) + 24));
  const maxY = Math.max(200, ...elements.map((el) => finite(el.y) + finite(el.height) + 24));
  const width = Math.min(4000, Math.round(maxX));
  const height = Math.min(4000, Math.round(maxY));
  const shapes = elements
    .map((el) => {
      const x = finite(el.x);
      const y = finite(el.y);
      const w = Math.max(0, finite(el.width));
      const h = Math.max(0, finite(el.height));
      const stroke = typeof el.strokeColor === 'string' ? el.strokeColor : '#1e293b';
      const fill = typeof el.backgroundColor === 'string' && el.backgroundColor !== 'transparent' ? el.backgroundColor : 'none';
      const common = `stroke="${escapeHtml(stroke)}" stroke-width="2" fill="${escapeHtml(fill)}"`;
      if (el.type === 'rectangle') return `<rect x="${x}" y="${y}" width="${w}" height="${h}" ${common}/>`;
      if (el.type === 'ellipse') return `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" ${common}/>`;
      if (el.type === 'diamond') {
        return `<polygon points="${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}" ${common}/>`;
      }
      if (el.type === 'line' || el.type === 'arrow') {
        const points = Array.isArray(el.points)
          ? (el.points as Array<[number, number]>)
              .slice(0, 200)
              .map((point) => `${x + finite(point?.[0])},${y + finite(point?.[1])}`)
              .join(' ')
          : `${x},${y} ${x + w},${y + h}`;
        return `<polyline points="${points}" fill="none" ${common}/>`;
      }
      if (el.type === 'text' && typeof el.text === 'string') {
        const size = Math.min(512, Math.max(1, finite(el.fontSize, 20)));
        return `<text x="${x}" y="${y + size}" font-family="sans-serif" font-size="${size}" fill="${escapeHtml(stroke)}">${escapeHtml(
          el.text.slice(0, 500),
        )}</text>`;
      }
      return '';
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(
    title ?? 'Excalidraw diagram',
  )}"><rect width="100%" height="100%" fill="#ffffff"/>${shapes}</svg>`;
}

function rewriteAssetReferences(
  html: string,
  snapshot: InspectRenderSnapshot,
  resources: Map<string, MemoryResource>,
): string {
  const assets = snapshot.assets ?? null;
  if (!assets) return html;
  const keys = Object.keys(assets);
  if (keys.length === 0) return html;
  const slug = snapshot.provenance.artifact;
  let out = html;
  // Signed render URLs carry an extra token segment; canonicalize them to the exact allowlist path.
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(
      new RegExp(`((?:https?:)?\\/\\/[^/\\s"'<>]+)?\\/assets\\/${escaped}\\/[A-Za-z0-9._~-]+(?:[?#][^\\s"'<>]*)?`, 'gi'),
      `/assets/${key}`,
    );
    if (slug) {
      const escapedSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(
        new RegExp(
          `(?:https?:)?\\/\\/[^/\\s"'<>]+\\/api\\/v1\\/artifacts\\/${escapedSlug}\\/assets\\/${escaped}(?:[?#][^\\s"'<>]*)?`,
          'gi',
        ),
        `/api/v1/artifacts/${slug}/assets/${key}`,
      );
    }
    const asset = assets[key];
    if (!asset) continue;
    const body = Buffer.from(asset.data_base64, 'base64');
    const entry: MemoryResource = { mime: asset.mime, body, source: `asset:${key}` };
    resources.set(`/assets/${key}`, entry);
    if (slug) resources.set(`/api/v1/artifacts/${slug}/assets/${key}`, entry);
  }
  return out;
}

function chooseEntryFile(snapshot: InspectRenderSnapshot): { name: string; source: string } | null {
  const files = snapshot.files ?? null;
  if (!files) return null;
  const keys = Object.keys(files);
  for (const preferred of ['index.html', 'index.htm']) {
    if (typeof files[preferred] === 'string') return { name: preferred, source: files[preferred] };
  }
  const htmlKey = keys.find((key) => /\.html?$/i.test(key));
  if (htmlKey) return { name: htmlKey, source: files[htmlKey] ?? '' };
  return null;
}

function buildFromFiles(snapshot: InspectRenderSnapshot): string {
  const entry = chooseEntryFile(snapshot);
  if (!entry) {
    throw new DocumentBuildError(
      'unsupported',
      'A multi-file bundle must include an HTML entrypoint to inspect without a server-rendered snapshot.',
    );
  }
  let html = entry.source;
  if (!/<html[\s>]/i.test(html) && !/<!doctype\s+html/i.test(html)) {
    html = `<!doctype html><html><head><title>${escapeHtml(snapshot.title ?? 'Artifact')}</title></head><body>${html}</body></html>`;
  }
  // Relative resources are served from the exact in-memory file allowlist.
  return injectSecurityHead(html.replace(/<base\b[^>]*>/gi, ''));
}

function renderMarkdownDocument(snapshot: InspectRenderSnapshot, options: InspectOptions): string {
  const body = marked.parse(snapshot.content ?? '', { gfm: true, async: false }) as string;
  return page(snapshot.title, `<main class="curio-doc">${body}</main>`, options.theme);
}

function renderSlidesDocument(
  snapshot: InspectRenderSnapshot,
  options: InspectOptions,
): { html: string; slide: number } {
  const slides = splitSlides(snapshot.content ?? '');
  const requested = options.slide ?? 1;
  if (!Number.isInteger(requested) || requested < 1 || requested > slides.length) {
    throw new DocumentBuildError(
      'render_failed',
      `Slide ${requested} does not exist; the deck has ${slides.length} slide${slides.length === 1 ? '' : 's'}.`,
    );
  }
  const active = slides[requested - 1]!;
  const dark = options.theme === 'dark';
  const slideHtml = `<!doctype html><html lang="en"><head><title>${escapeHtml(snapshot.title ?? 'Slides')}</title><style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; height: 100%; background: ${dark ? '#0b1120' : '#f8fafc'}; color: ${dark ? '#f8fafc' : '#0f172a'};
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
    .slide { min-height: 100vh; display: flex; flex-direction: column; justify-content: center; padding: 48px 56px; gap: 12px; }
    .slide h1 { font-size: 2.25em; line-height: 1.15; margin: 0 0 0.25em; }
    .slide h2 { font-size: 1.6em; margin: 0 0 0.25em; }
    .slide p, .slide li { font-size: 1.15em; }
    pre { white-space: pre-wrap; background: ${dark ? '#1e293b' : '#e2e8f0'}; padding: 12px; border-radius: 6px; }
    img, svg { max-width: 100%; height: auto; }
  </style></head><body><section class="slide" data-slide="${requested}">${marked.parse(active.markdown, {
    gfm: true,
    async: false,
  })}</section></body></html>`;
  return { html: slideHtml, slide: requested };
}

function renderUnknownDocument(snapshot: InspectRenderSnapshot, options: InspectOptions): string {
  const content = snapshot.content ?? '';
  const title = snapshot.title ?? 'Artifact';
  switch (snapshot.type) {
    case MIME.MARKDOWN:
    case MIME.PLAIN:
      if (snapshot.type === MIME.PLAIN) {
        return page(title, `<main class="curio-doc"><pre>${escapeHtml(content)}</pre></main>`, options.theme);
      }
      return renderMarkdownDocument(snapshot, options);
    case MIME.SVG:
      return page(
        title,
        `<main class="curio-doc">${sanitizeSvg(content)}</main>`,
        options.theme,
        'body { background: #ffffff; } main { display: flex; justify-content: center; align-items: flex-start; }',
      );
    case MIME.MERMAID:
      return page(
        title,
        `<main class="curio-doc"><figure class="diagram"><pre>${escapeHtml(content)}</pre></figure></main>`,
        options.theme,
      );
    case MIME.EXCALIDRAW:
      return page(title, `<main class="curio-doc">${renderExcalidraw(content, snapshot.title)}</main>`, options.theme);
    case MIME.CSV: {
      const rows = parseCsvRows(content).slice(0, 2000);
      const table = rows
        .map(
          (row, index) =>
            `<tr>${row
              .slice(0, 100)
              .map((cell) => (index === 0 ? `<th>${escapeHtml(cell)}</th>` : `<td>${escapeHtml(cell)}</td>`))
              .join('')}</tr>`,
        )
        .join('');
      return page(title, `<main class="curio-doc"><table>${table}</table></main>`, options.theme);
    }
    case MIME.JSON:
      return page(
        title,
        `<main class="curio-doc"><pre>${escapeHtml(content.slice(0, 500_000))}</pre></main>`,
        options.theme,
      );
    case MIME.CODE:
      return page(
        title,
        `<main class="curio-doc"><pre><code>${escapeHtml(content.slice(0, 500_000))}</code></pre></main>`,
        options.theme,
      );
    case MIME.BOARD: {
      const board = parseJsonObject(content);
      const columns = Array.isArray(board?.columns)
        ? (board!.columns as Array<Record<string, unknown>>).slice(0, 50)
        : [];
      const cards = Array.isArray(board?.cards) ? (board!.cards as Array<Record<string, unknown>>) : [];
      const cols = columns
        .map((column) => {
          const id = typeof column.id === 'string' ? column.id : '';
          const titleText = typeof column.title === 'string' ? column.title : 'Column';
          const items = cards
            .filter((card) => typeof card.column_id === 'string' && card.column_id === id && typeof card.title === 'string')
            .slice(0, 50)
            .map((card) => `<li>${escapeHtml(String(card.title))}</li>`)
            .join('');
          return `<section><h2>${escapeHtml(titleText)}</h2><ul>${items}</ul></section>`;
        })
        .join('');
      return page(
        title,
        `<main class="curio-doc"><div style="display:flex;gap:16px;align-items:flex-start;flex-wrap:wrap">${cols}</div></main>`,
        options.theme,
      );
    }
    default:
      return page(title, `<main class="curio-doc"><pre>${escapeHtml(content.slice(0, 500_000))}</pre></main>`, options.theme);
  }
}

/**
 * Build the exact in-memory document and resource allowlist for one snapshot. No caller
 * supplied URL, origin or filesystem path participates in loading.
 */
export function buildDocument(snapshot: InspectRenderSnapshot, options: InspectOptions): BuiltDocument {
  const resources = new Map<string, MemoryResource>();

  // Every provided file is an in-memory resource at its validated relative path.
  if (snapshot.files) {
    for (const [key, source] of Object.entries(snapshot.files)) {
      resources.set(`/${key}`, {
        mime: mimeForPath(key),
        body: Buffer.from(source, 'utf8'),
        source: `file:${key}`,
      });
    }
  }

  let html: string;
  let slide: number | undefined;
  const rendered = typeof snapshot.rendered_html === 'string' ? snapshot.rendered_html : null;
  if (rendered !== null && rendered.length > 0) {
    html = rendered;
    if (!/^\s*(?:<!doctype\s+html|<html[\s>])/i.test(html) && !/<html[\s>]/i.test(html)) {
      html = `<!doctype html><html><head><title>${escapeHtml(snapshot.title ?? 'Artifact')}</title></head><body>${html}</body></html>`;
    }
    // Server-pre-rendered slide snapshots only carry the selected slide's document; keep
    // the requested slide identity on the result so captures bind back to the request.
    if (snapshot.type === MIME.SLIDES && options.slide !== undefined) slide = options.slide;
  } else if (snapshot.files) {
    html = buildFromFiles(snapshot);
  } else if (snapshot.content !== null && snapshot.content !== undefined) {
    if (snapshot.type === MIME.SLIDES) {
      const built = renderSlidesDocument(snapshot, options);
      html = built.html;
      slide = built.slide;
    } else if (snapshot.type === MIME.HTML) {
      html = snapshot.content;
      if (!/^\s*(?:<!doctype\s+html|<html[\s>])/i.test(html) && !/<html[\s>]/i.test(html)) {
        html = `<!doctype html><html><head><title>${escapeHtml(snapshot.title ?? 'Artifact')}</title></head><body>${html}</body></html>`;
      }
    } else if (snapshot.type === MIME.REACT) {
      throw new DocumentBuildError(
        'unsupported',
        'A React snapshot must be compiled to rendered_html by the server before offline inspection.',
      );
    } else {
      html = renderUnknownDocument(snapshot, options);
    }
  } else {
    throw new DocumentBuildError('unsupported', 'The snapshot has no renderable representation.');
  }

  html = rewriteAssetReferences(html, snapshot, resources);
  html = injectSecurityHead(html);

  resources.set(ARTIFACT_ENTRY_PATH, {
    mime: 'text/html; charset=utf-8',
    body: Buffer.from(html, 'utf8'),
    source: 'document',
  });

  return { html, resources, ...(slide !== undefined ? { slide } : {}) };
}

/** Controller page": a single opaque, script-only sandboxed iframe and no script of its own. */
export function controllerPageHtml(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; width: 100%; background: #ffffff; }
    #artifact { display: block; border: 0; width: 100vw; height: 100vh; background: #ffffff; }
  </style></head><body><iframe id="artifact" title="Inspected artifact" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${ARTIFACT_ORIGIN}${ARTIFACT_ENTRY_PATH}"></iframe></body></html>`;
}


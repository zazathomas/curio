/**
 * Safe, bounded, inert summary previews for gallery card thumbnails.
 *
 * Pure function of `(type, title, content, filesJson)` run server-side over authorized
 * artifacts so gallery cards show real miniature previews of each artifact's content
 * without ever fetching per-card bodies, executing untrusted HTML/JS, or downloading
 * heavy editor bundles on the gallery route.
 */

export interface DocumentPreview {
  kind: 'document';
  heading: string;
  callout?: string;
  lines: string[];
}

export interface SlidesPreview {
  kind: 'slides';
  slideCount: number;
  heading: string;
  lines: string[];
}

export interface CsvPreview {
  kind: 'csv';
  headers: string[];
  rows: string[][];
  rowCount: number;
}

export interface BoardPreviewColumn {
  title: string;
  count: number;
  cards: string[];
}

export interface BoardPreview {
  kind: 'board';
  columns: BoardPreviewColumn[];
  totalCards: number;
}

export interface MermaidPreview {
  kind: 'mermaid';
  /** Sanitized, bounded Mermaid source (no click/href directives) for strict SVG rendering. */
  source: string;
  /** Lightweight extracted node labels used as an instant fallback while Mermaid renders. */
  nodes: string[];
}

export interface ExcalidrawShape {
  kind: 'rect' | 'ellipse' | 'diamond' | 'line' | 'text';
  x: number;
  y: number;
  w: number;
  h: number;
  x2?: number;
  y2?: number;
  stroke?: string;
  fill?: string;
  text?: string;
}

export interface ExcalidrawPreview {
  kind: 'excalidraw';
  shapes: ExcalidrawShape[];
}

export interface WebAppPreview {
  kind: 'webapp';
  eyebrow?: string;
  heading?: string;
  metrics: { label: string; value: string }[];
  lines: string[];
  fileNames?: string[];
}

export interface JsonPreviewEntry {
  key: string;
  value: string;
  valueKind: 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array';
}

export interface JsonPreview {
  kind: 'json';
  entries: JsonPreviewEntry[];
}

export interface CodePreview {
  kind: 'code';
  lines: string[];
}

export interface SvgPreview {
  kind: 'svg';
  shapeCount: number;
  labels: string[];
  palette: string[];
}

export type ArtifactPreview =
  | DocumentPreview
  | SlidesPreview
  | CsvPreview
  | BoardPreview
  | MermaidPreview
  | ExcalidrawPreview
  | WebAppPreview
  | JsonPreview
  | CodePreview
  | SvgPreview;

const SAFE_HEX_COLOR_RE = /^#[0-9a-f]{3,8}$/i;

function clip(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function stripMarkdownSyntax(line: string): string {
  return line
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s*>\s*(?:\[![A-Z]+\]\s*)?/, '')
    .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/^\s*\d+\.\s+/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]+/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&middot;|&#183;/g, '·');
}

function extractDocumentPreview(title: string, content: string): DocumentPreview {
  const rawLines = content.split(/\r?\n/);
  let heading = '';
  let callout = '';
  const lines: string[] = [];
  let inFence = false;

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed || /^---+$/.test(trimmed)) continue;

    if (!heading && /^#{1,3}\s+/.test(trimmed)) {
      heading = clip(stripMarkdownSyntax(trimmed), 42);
      continue;
    }
    if (!callout && /^>\s*/.test(trimmed)) {
      if (/^>\s*\[![A-Z]+\]\s*$/i.test(trimmed)) continue;
      const cleaned = stripMarkdownSyntax(trimmed);
      if (cleaned) {
        callout = clip(cleaned, 72);
        continue;
      }
    }
    const cleaned = stripMarkdownSyntax(trimmed);
    if (cleaned) {
      lines.push(clip(cleaned, 76));
      if (lines.length >= 4) break;
    }
  }

  return {
    kind: 'document',
    heading: heading || clip(title, 42),
    ...(callout ? { callout } : {}),
    lines,
  };
}

function extractSlidesPreview(title: string, content: string): SlidesPreview {
  // Strip optional YAML frontmatter before splitting slides.
  const withoutFrontmatter = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const slides = withoutFrontmatter.split(/\r?\n---\r?\n/);
  const firstSlide = slides[0] ?? '';
  let heading = '';
  const lines: string[] = [];

  for (const raw of firstSlide.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('<!--')) continue;
    if (!heading && /^#{1,3}\s+/.test(trimmed)) {
      heading = clip(stripMarkdownSyntax(trimmed), 42);
      continue;
    }
    const cleaned = stripMarkdownSyntax(trimmed);
    if (cleaned) {
      if (!heading) {
        heading = clip(cleaned, 42);
      } else {
        lines.push(clip(cleaned, 68));
        if (lines.length >= 3) break;
      }
    }
  }

  return {
    kind: 'slides',
    slideCount: Math.max(1, slides.length),
    heading: heading || clip(title, 42),
    lines,
  };
}

function parseCsvRow(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(clip(current, 22));
      current = '';
      if (cells.length >= 4) return cells;
    } else {
      current += ch;
    }
  }
  cells.push(clip(current, 22));
  return cells.slice(0, 4);
}

function extractCsvPreview(content: string): CsvPreview | null {
  const nonEmpty = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmpty.length === 0) return null;
  const headers = parseCsvRow(nonEmpty[0]!);
  const rows = nonEmpty.slice(1, 4).map((line) => parseCsvRow(line));
  return {
    kind: 'csv',
    headers,
    rows,
    rowCount: Math.max(0, nonEmpty.length - 1),
  };
}

function extractBoardPreview(content: string): BoardPreview | null {
  try {
    const parsed = JSON.parse(content) as {
      columns?: Array<{ id?: unknown; title?: unknown }>;
      cards?: Array<{ column_id?: unknown; title?: unknown }>;
    };
    if (!Array.isArray(parsed.columns) || parsed.columns.length === 0) return null;
    const cards = Array.isArray(parsed.cards) ? parsed.cards : [];
    const columns: BoardPreviewColumn[] = parsed.columns.slice(0, 3).map((col) => {
      const id = typeof col.id === 'string' ? col.id : '';
      const colCards = cards.filter((card) => card.column_id === id && typeof card.title === 'string');
      return {
        title: clip(typeof col.title === 'string' ? col.title : 'Column', 16),
        count: colCards.length,
        cards: colCards.slice(0, 2).map((card) => clip(String(card.title), 28)),
      };
    });
    return {
      kind: 'board',
      columns,
      totalCards: cards.length,
    };
  } catch {
    return null;
  }
}

function extractMermaidPreview(content: string): MermaidPreview | null {
  const cleanLines = content
    .split(/\r?\n/)
    .filter((line) => !/^\s*(click|href|linkStyle)\b/i.test(line))
    .slice(0, 28);
  const source = cleanLines.join('\n').trim().slice(0, 1200);
  if (!source) return null;

  const nodes: string[] = [];
  const seen = new Set<string>();
  const labelRe = /[[{("]([^\]})"|\n]{2,24})[\]})"]/g;
  for (const match of source.matchAll(labelRe)) {
    const label = clip(match[1] ?? '', 18);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    nodes.push(label);
    if (nodes.length >= 4) break;
  }
  return { kind: 'mermaid', source, nodes };
}

function safeHex(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_HEX_COLOR_RE.test(trimmed) ? trimmed : undefined;
}

function extractExcalidrawPreview(content: string): ExcalidrawPreview | null {
  try {
    const parsed = JSON.parse(content) as {
      elements?: Array<Record<string, unknown>>;
    };
    if (!Array.isArray(parsed.elements)) return null;
    const live = parsed.elements
      .filter((el) => el && el.isDeleted !== true && typeof el.x === 'number' && typeof el.y === 'number')
      .slice(0, 32);
    if (live.length === 0) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const el of live) {
      const x = el.x as number;
      const y = el.y as number;
      const w = typeof el.width === 'number' ? el.width : 0;
      const h = typeof el.height === 'number' ? el.height : 0;
      minX = Math.min(minX, x, x + w);
      minY = Math.min(minY, y, y + h);
      maxX = Math.max(maxX, x, x + w);
      maxY = Math.max(maxY, y, y + h);
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;

    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const pad = 10;
    const targetW = 200 - pad * 2;
    const targetH = 92 - pad * 2;
    const scale = Math.min(targetW / spanX, targetH / spanY);
    const offsetX = pad + (targetW - spanX * scale) / 2;
    const offsetY = pad + (targetH - spanY * scale) / 2;
    const nx = (v: number) => Math.round((offsetX + (v - minX) * scale) * 10) / 10;
    const ny = (v: number) => Math.round((offsetY + (v - minY) * scale) * 10) / 10;

    const byId = new Map<string, Record<string, unknown>>();
    for (const el of live) {
      if (typeof el.id === 'string') byId.set(el.id, el);
    }

    const shapes: ExcalidrawShape[] = [];
    const textShapes: ExcalidrawShape[] = [];
    for (const el of live) {
      const type = String(el.type ?? '');
      const x = el.x as number;
      const y = el.y as number;
      const w = typeof el.width === 'number' ? el.width : 0;
      const h = typeof el.height === 'number' ? el.height : 0;
      const stroke = safeHex(el.strokeColor);
      const fill = safeHex(el.backgroundColor);

      if (type === 'rectangle' || type === 'ellipse' || type === 'diamond') {
        shapes.push({
          kind: type === 'rectangle' ? 'rect' : type,
          x: nx(Math.min(x, x + w)),
          y: ny(Math.min(y, y + h)),
          w: Math.max(4, Math.round(Math.abs(w) * scale * 10) / 10),
          h: Math.max(4, Math.round(Math.abs(h) * scale * 10) / 10),
          ...(stroke ? { stroke } : {}),
          ...(fill ? { fill } : {}),
        });
      } else if (type === 'line' || type === 'arrow') {
        const pts = Array.isArray(el.points) ? (el.points as Array<[number, number]>) : null;
        const last = pts && pts.length > 1 ? pts[pts.length - 1] : null;
        const dx = last && typeof last[0] === 'number' ? last[0] : w;
        const dy = last && typeof last[1] === 'number' ? last[1] : h;
        shapes.push({
          kind: 'line',
          x: nx(x),
          y: ny(y),
          w: 0,
          h: 0,
          x2: nx(x + dx),
          y2: ny(y + dy),
          ...(stroke ? { stroke } : {}),
        });
      } else if (type === 'text' && typeof el.text === 'string' && el.text.trim()) {
        const container = typeof el.containerId === 'string' ? byId.get(el.containerId) : undefined;
        let cx: number;
        let cy: number;
        let boxW: number;
        let boxH: number;
        if (
          container &&
          typeof container.x === 'number' &&
          typeof container.y === 'number' &&
          typeof container.width === 'number' &&
          typeof container.height === 'number'
        ) {
          cx = container.x + container.width / 2;
          cy = container.y + container.height / 2;
          boxW = Math.abs(container.width) * 0.86;
          boxH = Math.abs(container.height) * 0.6;
        } else {
          const estH = Math.abs(h) > 0 ? Math.abs(h) : typeof el.fontSize === 'number' ? el.fontSize * 1.25 : 20;
          const estW = Math.abs(w) > 0 ? Math.abs(w) : Math.max(24, el.text.trim().length * estH * 0.52);
          cx = x + estW / 2;
          cy = y + estH / 2;
          boxW = estW;
          boxH = estH;
        }
        textShapes.push({
          kind: 'text',
          x: nx(cx),
          y: ny(cy),
          w: Math.max(10, Math.round(boxW * scale * 10) / 10),
          h: Math.max(6, Math.round(boxH * scale * 10) / 10),
          ...(stroke ? { stroke } : {}),
          text: clip(el.text, 22),
        });
      }
      if (shapes.length + textShapes.length >= 24) break;
    }

    const ordered = [...shapes, ...textShapes];
    return ordered.length > 0 ? { kind: 'excalidraw', shapes: ordered } : null;
  } catch {
    return null;
  }
}

function extractWebAppPreview(title: string, content: string | null, filesJson: string | null): WebAppPreview {
  let fileNames: string[] | undefined;
  if (filesJson) {
    try {
      const parsed = JSON.parse(filesJson) as Record<string, unknown>;
      const names = Object.keys(parsed).slice(0, 3);
      if (names.length > 0) fileNames = names;
    } catch {
      const keyMatches = [...filesJson.matchAll(/"([^"\\]{1,40}\.(?:tsx|ts|jsx|js|css|json))"\s*:/g)];
      const names = keyMatches.map((m) => m[1]!).slice(0, 3);
      if (names.length > 0) fileNames = names;
    }
  }

  const raw = content ?? '';
  // Remove script/style/svg blocks before scanning for inert visible text.
  const stripped = raw
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ');

  const h1Match = /<h[12][^>]*>([\s\S]*?)<\/h[12]>/i.exec(stripped);
  const heading = h1Match ? clip(decodeHtmlEntities(h1Match[1]!.replace(/<[^>]+>/g, ' ')), 36) : undefined;

  const eyebrowMatch = /class=["'][^"']*eyebrow[^"']*["'][^>]*>([\s\S]*?)<\/[a-z]+>/i.exec(stripped);
  const eyebrow = eyebrowMatch ? clip(decodeHtmlEntities(eyebrowMatch[1]!.replace(/<[^>]+>/g, ' ')), 32) : undefined;

  // Look for label + numeric KPI pairs like `<small>Overall</small><b>36%</b>` or `<span>Signups</span><strong>1,200</strong>`.
  const metrics: { label: string; value: string }[] = [];
  const kpiPairRe =
    /<(?:small|span|dt|label|p)[^>]*>([^<]{2,22})<\/(?:small|span|dt|label|p)>\s*<(?:b|strong|dd|h[2-4]|div|span)[^>]*>([+\-$€£]?[\d,.]+(?:%|k|M|ms|s|x)?)<\/(?:b|strong|dd|h[2-4]|div|span)>/gi;
  for (const match of stripped.matchAll(kpiPairRe)) {
    const label = clip(decodeHtmlEntities(match[1] ?? ''), 16);
    const value = clip(decodeHtmlEntities(match[2] ?? ''), 12);
    if (label && value) {
      metrics.push({ label, value });
      if (metrics.length >= 3) break;
    }
  }

  const lines: string[] = [];
  const textChunkRe = /<(?:p|li|figcaption)[^>]*>([\s\S]*?)<\/(?:p|li|figcaption)>/gi;
  for (const match of stripped.matchAll(textChunkRe)) {
    const text = clip(decodeHtmlEntities((match[1] ?? '').replace(/<[^>]+>/g, ' ')), 64);
    if (text && text !== heading && text !== eyebrow && !text.includes('{')) {
      lines.push(text);
      if (lines.length >= 2) break;
    }
  }

  return {
    kind: 'webapp',
    ...(eyebrow ? { eyebrow } : {}),
    heading: heading || clip(title, 36),
    metrics,
    lines,
    ...(fileNames ? { fileNames } : {}),
  };
}

function extractJsonPreview(content: string): JsonPreview | null {
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed === null || typeof parsed !== 'object') return null;
    const entries: JsonPreviewEntry[] = [];
    if (Array.isArray(parsed)) {
      entries.push({ key: 'items', value: `[${parsed.length} items]`, valueKind: 'array' });
      const first = parsed[0];
      if (first && typeof first === 'object' && !Array.isArray(first)) {
        for (const [k, v] of Object.entries(first as Record<string, unknown>).slice(0, 3)) {
          entries.push(formatJsonEntry(k, v));
        }
      }
    } else {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>).slice(0, 4)) {
        entries.push(formatJsonEntry(k, v));
      }
    }
    return entries.length > 0 ? { kind: 'json', entries } : null;
  } catch {
    return null;
  }
}

function formatJsonEntry(key: string, value: unknown): JsonPreviewEntry {
  const safeKey = clip(key, 18);
  if (value === null) return { key: safeKey, value: 'null', valueKind: 'null' };
  if (typeof value === 'string') return { key: safeKey, value: `"${clip(value, 24)}"`, valueKind: 'string' };
  if (typeof value === 'number') return { key: safeKey, value: String(value), valueKind: 'number' };
  if (typeof value === 'boolean') return { key: safeKey, value: String(value), valueKind: 'boolean' };
  if (Array.isArray(value)) return { key: safeKey, value: `[${value.length}]`, valueKind: 'array' };
  return { key: safeKey, value: `{${Object.keys(value as Record<string, unknown>).length}}`, valueKind: 'object' };
}

function extractCodePreview(content: string): CodePreview | null {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.replace(/\t/g, '  ').trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(0, 5)
    .map((line) => (line.length > 52 ? `${line.slice(0, 51)}…` : line));
  return lines.length > 0 ? { kind: 'code', lines } : null;
}

function extractSvgPreview(content: string): SvgPreview | null {
  const shapes = content.match(/<(?:rect|circle|ellipse|path|polygon|polyline|line)\b/gi);
  const labels: string[] = [];
  for (const match of content.matchAll(/<(?:title|text)[^>]*>([^<]{1,28})<\/(?:title|text)>/gi)) {
    const label = clip(decodeHtmlEntities(match[1] ?? ''), 22);
    if (label && !labels.includes(label)) {
      labels.push(label);
      if (labels.length >= 3) break;
    }
  }
  const palette: string[] = [];
  for (const match of content.matchAll(/(?:fill|stroke)=["'](#[0-9a-f]{3,6})["']/gi)) {
    const color = match[1]!.toLowerCase();
    if (!palette.includes(color) && color !== '#fff' && color !== '#ffffff' && color !== '#000' && color !== '#000000') {
      palette.push(color);
      if (palette.length >= 4) break;
    }
  }
  return {
    kind: 'svg',
    shapeCount: shapes?.length ?? 0,
    labels,
    palette,
  };
}

/** Extract a bounded, inert structured preview for one artifact summary row. */
export function extractArtifactPreview(
  type: string,
  title: string,
  content: string | null | undefined,
  filesJson?: string | null | undefined,
): ArtifactPreview | null {
  const text = typeof content === 'string' ? content : '';
  switch (type) {
    case 'text/markdown':
    case 'text/plain':
      return text.trim() ? extractDocumentPreview(title, text) : null;
    case 'application/vnd.curio.slides':
      return text.trim() ? extractSlidesPreview(title, text) : null;
    case 'text/csv':
      return text.trim() ? extractCsvPreview(text) : null;
    case 'application/vnd.curio.board+json':
      return text.trim() ? extractBoardPreview(text) : null;
    case 'application/vnd.curio.mermaid':
      return text.trim() ? extractMermaidPreview(text) : null;
    case 'application/vnd.excalidraw+json':
      return text.trim() ? extractExcalidrawPreview(text) : null;
    case 'text/html':
    case 'application/vnd.curio.react':
      return text.trim() || filesJson ? extractWebAppPreview(title, text || null, filesJson ?? null) : null;
    case 'application/json':
      return text.trim() ? extractJsonPreview(text) : null;
    case 'application/vnd.curio.code':
      return text.trim() ? extractCodePreview(text) : null;
    case 'image/svg+xml':
      return text.trim() ? extractSvgPreview(text) : null;
    default:
      return text.trim() ? extractDocumentPreview(title, text) : null;
  }
}

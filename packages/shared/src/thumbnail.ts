/**
 * Gallery live-thumbnail sources (web gallery + Share preview only).
 *
 * The gallery renders the real viewer for each card, scaled down and cropped to "the top of the
 * artifact as when opened". This trims an artifact's current content to just what that crop
 * needs, so a page of cards stays small: the first lines of documents/code/sheets, slide 1, a
 * slimmed board, the drawing's elements without embedded image files. HTML/React have no source
 * here; their cards load the sandboxed render document instead.
 *
 * `null` means "no live thumbnail" (unsupported type, empty, unparseable or too large), and the
 * card falls back to the extracted preview artwork.
 */

import { MIME } from './mime.js';
import { splitSlides } from './slides.js';

/** Characters of text kept for line-based types (far more than the visible crop needs). */
const TEXT_LIMIT = 6_000;
/** Upper bound for structured sources (Mermaid, SVG, Excalidraw, board) after slimming. */
const STRUCTURED_LIMIT = 48_000;
const BOARD_CARDS_PER_COLUMN = 6;
const BOARD_MAX_COLUMNS = 8;
const EXCALIDRAW_MAX_ELEMENTS = 600;

/** Cut at a line boundary so the last visible line is never half a token. */
function headLines(text: string, limit = TEXT_LIMIT): string {
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized.length <= limit) return normalized;
  const cut = normalized.lastIndexOf('\n', limit);
  return normalized.slice(0, cut > 0 ? cut : limit);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown, max: number): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

function slimBoard(raw: string): string | null {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(doc) || !Array.isArray(doc.columns)) return null;
  const columns = doc.columns
    .filter(isRecord)
    .slice(0, BOARD_MAX_COLUMNS)
    .map((col) => ({ id: str(col.id, 64) ?? '', title: str(col.title, 80) ?? '' }))
    .filter((col) => col.id);
  const cards = Array.isArray(doc.cards) ? doc.cards.filter(isRecord) : [];
  const perColumn = new Map<string, number>();
  const slimCards: Record<string, unknown>[] = [];
  for (const card of cards) {
    const columnId = str(card.column_id, 64);
    if (!columnId) continue;
    const seen = perColumn.get(columnId) ?? 0;
    perColumn.set(columnId, seen + 1);
    if (seen >= BOARD_CARDS_PER_COLUMN) continue;
    slimCards.push({
      id: str(card.id, 64),
      column_id: columnId,
      title: str(card.title, 120),
      ...(card.type ? { type: str(card.type, 16) } : {}),
      ...(card.priority ? { priority: str(card.priority, 16) } : {}),
      ...(card.assignee ? { assignee: str(card.assignee, 60) } : {}),
      ...(Array.isArray(card.tags) ? { tags: card.tags.filter((t): t is string => typeof t === 'string').slice(0, 3).map((t) => t.slice(0, 24)) } : {}),
    });
  }
  const counts = Object.fromEntries(perColumn);
  return JSON.stringify({ version: 1, columns, cards: slimCards, counts, total: cards.length });
}

function slimExcalidraw(raw: string): string | null {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(doc) || !Array.isArray(doc.elements)) return null;
  const elements = doc.elements
    .filter((el) => isRecord(el) && el.isDeleted !== true)
    // Embedded images live in `files`, which is dropped; image elements render as placeholders.
    .slice(0, EXCALIDRAW_MAX_ELEMENTS);
  if (elements.length === 0) return null;
  const appState = isRecord(doc.appState) && typeof doc.appState.viewBackgroundColor === 'string'
    ? { viewBackgroundColor: doc.appState.viewBackgroundColor }
    : {};
  return JSON.stringify({ type: 'excalidraw', version: 2, elements, appState });
}

export function extractThumbnailSource(type: string, content: string | null | undefined): string | null {
  const text = typeof content === 'string' ? content : '';
  if (!text.trim()) return null;
  let source: string | null;
  switch (type) {
    case MIME.PLAIN:
    case MIME.CODE:
    case MIME.MARKDOWN:
    case MIME.CSV:
      source = headLines(text);
      break;
    case MIME.JSON: {
      // Pretty-print when the (possibly truncated) document still parses, like the reader.
      try {
        source = headLines(JSON.stringify(JSON.parse(text), null, 2));
      } catch {
        source = headLines(text);
      }
      break;
    }
    case MIME.SLIDES:
      source = headLines(splitSlides(text)[0]?.markdown ?? '');
      break;
    case MIME.MERMAID:
    case MIME.SVG:
      source = text;
      break;
    case MIME.EXCALIDRAW:
      source = slimExcalidraw(text);
      break;
    case MIME.BOARD:
      source = slimBoard(text);
      break;
    default:
      return null;
  }
  if (!source || !source.trim() || source.length > STRUCTURED_LIMIT) return null;
  return source;
}

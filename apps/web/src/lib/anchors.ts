/**
 * Comment/edit-request anchors in the browser (CO-2, ED-4).
 *
 * `deriveAnchor` turns the viewer's current selection into a structured anchor and
 * `jumpToAnchor` re-locates it: Markdown quotes are selected and scrolled into view, CSV
 * cells flash, code ranges scroll, slides navigate, and Excalidraw elements are selected
 * through an editor event.
 */

import type { RegionAnchor } from '@curio/shared/schemas';
import type { CommentAnchorView } from './api';

export type Anchor = CommentAnchorView;

/** Type guard for validated `region` anchors. */
export function isRegionAnchor(anchor: Anchor | null | undefined): anchor is RegionAnchor & CommentAnchorView {
  return Boolean(
    anchor &&
      anchor.kind === 'region' &&
      typeof anchor.x === 'number' &&
      typeof anchor.y === 'number' &&
      typeof anchor.width === 'number' &&
      typeof anchor.height === 'number',
  );
}

declare global {
  interface Window {
    /** Current slide in the slides editor, read when anchoring a comment (CO-2). */
    __curioSlideIndex?: number;
  }
}

export const ANCHOR_EVENTS = {
  gotoSlide: 'curio:goto-slide',
  selectElement: 'curio:select-excalidraw-element',
  openBoardCard: 'curio:open-board-card',
} as const;

function headingFor(node: Node | null, container: HTMLElement): string | undefined {
  let cursor: Node | null = node;
  while (cursor && cursor !== container) {
    if (cursor.nodeType === Node.ELEMENT_NODE) {
      const element = cursor as HTMLElement;
      const heading = element.tagName.match(/^H[1-6]$/) ? element.textContent?.trim() : undefined;
      if (heading) return heading;
    }
    // Walk backwards to the previous heading in document order.
    cursor = cursor.parentElement;
  }
  const headings = Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6'));
  const selection = window.getSelection();
  const focus = selection?.focusNode;
  if (!focus) return undefined;
  let best: string | undefined;
  for (const heading of headings) {
    if (heading.compareDocumentPosition(focus) & Node.DOCUMENT_POSITION_FOLLOWING) {
      best = heading.textContent?.trim() ?? best;
    }
  }
  return best;
}

function offsetWithin(container: HTMLElement, node: Node, offset: number): number | undefined {
  const range = document.createRange();
  range.selectNodeContents(container);
  try {
    range.setEnd(node, offset);
  } catch {
    return undefined;
  }
  return range.toString().length;
}

/** Turn the current selection into an anchor appropriate to the artifact type. */
export function deriveAnchor(
  container: HTMLElement | null,
  options: { type: string; slideIndex?: number | undefined; selectedElementIds?: string[] | undefined },
): Anchor | null {
  const { type } = options;
  if (type === 'application/vnd.curio.slides') {
    return options.slideIndex && options.slideIndex > 0 ? { kind: 'slide', index: options.slideIndex } : null;
  }
  if (type === 'application/vnd.excalidraw+json') {
    const elementId = options.selectedElementIds?.[0];
    return elementId ? { kind: 'excalidraw_element', elementId } : null;
  }

  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const quote = selection.toString().trim().slice(0, 2000);
  if (quote.length === 0) return null;

  if (type === 'text/csv') {
    const node = selection.anchorNode;
    const cell = node instanceof Element ? node.closest('td,th') : node?.parentElement?.closest('td,th');
    if (cell instanceof HTMLElement) {
      const row = Number(cell.dataset.row ?? '0');
      const col = Number(cell.dataset.col ?? '0');
      if (Number.isInteger(row) && Number.isInteger(col)) return { kind: 'csv_cell', row, col };
    }
  }

  if (type === 'application/vnd.curio.code' && container) {
    const code = container.querySelector('code') ?? container;
    const start = offsetWithin(code, selection.anchorNode ?? code, selection.anchorOffset);
    const end = offsetWithin(code, selection.focusNode ?? code, selection.focusOffset);
    if (start !== undefined && end !== undefined) {
      const before = (code.textContent ?? '').slice(0, Math.min(start, end));
      const startLine = before.split('\n').length;
      const endLine = startLine + quote.split('\n').length - 1;
      return { kind: 'code_line', startLine, endLine };
    }
  }

  if (!container) return null;
  // `start`/`end` are 1-based Markdown source line numbers on the server; a DOM character
  // offset would be rejected as out of range, so location relies on `heading` and `quote`.
  const heading = headingFor(selection.anchorNode, container);
  return {
    kind: 'markdown_range',
    ...(heading ? { heading } : {}),
    quote,
  };
}

function describeRegionAnchor(anchor: Anchor): string {
  const slidePrefix =
    typeof anchor.slideIndex === 'number' && Number.isInteger(anchor.slideIndex)
      ? `slide ${anchor.slideIndex} · `
      : '';
  const rawLabel = typeof anchor.label === 'string' ? anchor.label.replace(/\s+/g, ' ').trim() : '';
  if (rawLabel) {
    return `${slidePrefix}${rawLabel.slice(0, 42)}${rawLabel.length > 42 ? '…' : ''}`;
  }
  const rawExcerpt = typeof anchor.excerpt === 'string' ? anchor.excerpt.replace(/\s+/g, ' ').trim() : '';
  if (rawExcerpt) {
    return `${slidePrefix}“${rawExcerpt.slice(0, 40)}${rawExcerpt.length > 40 ? '…' : ''}”`;
  }
  const xPct = typeof anchor.x === 'number' ? Math.round(anchor.x * 100) : 0;
  const yPct = typeof anchor.y === 'number' ? Math.round(anchor.y * 100) : 0;
  return `${slidePrefix}area (${xPct}%, ${yPct}%)`;
}

/** Human-readable chip text for an anchor. */
export function describeAnchor(anchor: Anchor | null | undefined): string {
  if (!anchor) return '';
  switch (anchor.kind) {
    case 'markdown_range': {
      const quote = typeof anchor.quote === 'string' ? anchor.quote.replace(/\s+/g, ' ').slice(0, 40) : '';
      const heading = typeof anchor.heading === 'string' ? anchor.heading : '';
      return quote ? `“${quote}${quote.length >= 40 ? '…' : ''}”` : heading ? `§ ${heading}` : 'document';
    }
    case 'code_line': {
      const file = typeof anchor.file === 'string' ? `${anchor.file}:` : '';
      const start = Number(anchor.startLine ?? 1);
      const end = anchor.endLine === undefined ? start : Number(anchor.endLine);
      return end > start ? `${file}lines ${start}–${end}` : `${file}line ${start}`;
    }
    case 'csv_cell':
      return `cell R${Number(anchor.row) + 1}C${Number(anchor.col) + 1}`;
    case 'slide':
      return `slide ${Number(anchor.index)}`;
    case 'excalidraw_element':
      return `element ${String(anchor.elementId).slice(0, 12)}`;
    case 'board_card': {
      const title = typeof anchor.cardTitle === 'string' && anchor.cardTitle.trim() ? anchor.cardTitle.trim() : '';
      return title ? `card: ${title.slice(0, 32)}` : `card ${String(anchor.cardId).slice(0, 12)}`;
    }
    case 'region':
      return describeRegionAnchor(anchor);
    default:
      return anchor.kind;
  }
}

function selectText(container: HTMLElement, quote: string): boolean {
  // Collect all visible content text nodes (skipping outline/sidebar chrome).
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest('[data-print-hide], [data-testid="document-outline"], [data-testid="markdown-formatting-sidebar"]')) {
        return NodeFilter.FILTER_REJECT;
      }
      return (node.textContent?.length ?? 0) > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });

  const segments: { node: Text; start: number; end: number }[] = [];
  let fullText = '';
  let current = walker.nextNode();
  while (current) {
    const text = current.textContent ?? '';
    const start = fullText.length;
    fullText += text;
    segments.push({ node: current as Text, start, end: fullText.length });
    current = walker.nextNode();
  }
  if (segments.length === 0) return false;

  // 1. Try exact cross-node match.
  let matchStart = fullText.indexOf(quote);
  let matchEnd = matchStart >= 0 ? matchStart + quote.length : -1;

  // 2. Fallback: whitespace-normalized cross-node match (handles selections spanning
  //    multiple paragraphs, list items, or inline formatted spans).
  if (matchStart < 0) {
    const normQuote = quote.replace(/\s+/g, ' ').trim();
    if (normQuote.length === 0) return false;
    let normText = '';
    const normToRaw: number[] = [];
    let inSpace = false;
    for (let i = 0; i < fullText.length; i += 1) {
      const ch = fullText[i]!;
      if (/\s/.test(ch)) {
        if (!inSpace && normText.length > 0) {
          normText += ' ';
          normToRaw.push(i);
          inSpace = true;
        }
      } else {
        normText += ch;
        normToRaw.push(i);
        inSpace = false;
      }
    }
    const normIdx = normText.indexOf(normQuote);
    if (normIdx >= 0) {
      matchStart = normToRaw[normIdx] ?? -1;
      const lastNormIdx = normIdx + normQuote.length - 1;
      matchEnd = (normToRaw[lastNormIdx] ?? -1) + 1;
    }
  }

  // 3. Fallback: strip spaces entirely for cross-block selections where block boundaries
  //    had no whitespace between adjacent text nodes in the DOM.
  if (matchStart < 0) {
    const compactQuote = quote.replace(/\s+/g, '');
    if (compactQuote.length > 0) {
      let compactText = '';
      const compactToRaw: number[] = [];
      for (let i = 0; i < fullText.length; i += 1) {
        const ch = fullText[i]!;
        if (!/\s/.test(ch)) {
          compactText += ch;
          compactToRaw.push(i);
        }
      }
      const cIdx = compactText.indexOf(compactQuote);
      if (cIdx >= 0) {
        matchStart = compactToRaw[cIdx] ?? -1;
        matchEnd = (compactToRaw[cIdx + compactQuote.length - 1] ?? -1) + 1;
      }
    }
  }

  if (matchStart < 0 || matchEnd <= matchStart) return false;

  const startSeg = segments.find((seg) => matchStart >= seg.start && matchStart < seg.end);
  const endSeg = segments.find((seg) => matchEnd > seg.start && matchEnd <= seg.end);
  if (!startSeg || !endSeg) return false;

  const range = document.createRange();
  range.setStart(startSeg.node, matchStart - startSeg.start);
  range.setEnd(endSeg.node, matchEnd - endSeg.start);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  const target = startSeg.node.parentElement ?? container;
  flash(target);
  return true;
}

function jumpToHeading(container: HTMLElement, heading: string): boolean {
  const normalized = heading.trim().toLowerCase();
  if (!normalized) return false;
  const match = Array.from(container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')).find(
    (el) => (el.textContent?.trim().toLowerCase() ?? '') === normalized,
  );
  if (!match) return false;
  flash(match);
  return true;
}

/** True when the visitor asked the OS/browser to reduce non-essential motion. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** Pending class-removal timer per highlighted element, so a re-jump never leaves a stale timer. */
const flashTimers = new WeakMap<HTMLElement, number>();

function flash(element: HTMLElement): void {
  const previous = flashTimers.get(element);
  if (previous !== undefined) window.clearTimeout(previous);
  element.classList.add('curio-anchor-flash');
  element.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  const timer = window.setTimeout(() => {
    element.classList.remove('curio-anchor-flash');
    flashTimers.delete(element);
  }, 1600);
  flashTimers.set(element, timer);
}

/** Scroll to and highlight an anchored target; returns true when it was located. */
export function jumpToAnchor(container: HTMLElement | null, anchor: Anchor): boolean {
  if (anchor.kind === 'slide') {
    window.dispatchEvent(new CustomEvent(ANCHOR_EVENTS.gotoSlide, { detail: { index: Number(anchor.index) } }));
    window.location.hash = `#slide-${Number(anchor.index)}`;
    return true;
  }
  if (anchor.kind === 'excalidraw_element') {
    window.dispatchEvent(
      new CustomEvent(ANCHOR_EVENTS.selectElement, { detail: { elementId: String(anchor.elementId) } }),
    );
    return true;
  }
  if (anchor.kind === 'board_card') {
    const cardId = typeof anchor.cardId === 'string' ? anchor.cardId : '';
    if (!cardId) return false;
    const hasBoard = Boolean(
      container?.matches?.('[data-testid="board-viewer"]') ||
        container?.querySelector('[data-testid="board-viewer"]') ||
        document.querySelector('[data-testid="board-viewer"]'),
    );
    if (!hasBoard) return false;
    window.dispatchEvent(
      new CustomEvent(ANCHOR_EVENTS.openBoardCard, { detail: { cardId } }),
    );
    return true;
  }
  if (!container) return false;
  if (anchor.kind === 'csv_cell') {
    const cell = container.querySelector<HTMLElement>(
      `[data-row="${Number(anchor.row)}"][data-col="${Number(anchor.col)}"]`,
    );
    if (cell) {
      flash(cell);
      return true;
    }
    return false;
  }
  if (anchor.kind === 'code_line') {
    const code = container.querySelector<HTMLElement>('code');
    if (!code) return false;
    const lineHeight = 20;
    const scroller = code.parentElement;
    if (scroller) scroller.scrollTop = Math.max(0, (Number(anchor.startLine ?? 1) - 3) * lineHeight);
    flash(code);
    return true;
  }
  if (anchor.kind === 'markdown_range') {
    if (typeof anchor.quote === 'string' && anchor.quote.length > 0 && selectText(container, anchor.quote)) {
      return true;
    }
    if (typeof anchor.heading === 'string' && anchor.heading.length > 0) {
      return jumpToHeading(container, anchor.heading);
    }
  }
  return false;
}

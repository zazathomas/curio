/**
 * Deep links: one place that names every shareable UI state and how it appears in the URL.
 *
 * The address bar follows the reader as they move (history is *replaced*, so Back still leaves
 * the artifact), and opening a link restores the same state. Only non-default values are
 * written, unrelated keys are preserved, and every value read from a URL is validated, so a
 * malformed or hostile link degrades to the default view, never to an error or another item.
 *
 * Artifact page (`/a/:slug`):
 *   ?view=review|share|checks|activity   in-page views / drawers
 *   ?pane=comments|history               the right context pane
 *   ?focus=1  ?source=1                  Focus mode, raw source + preview
 *   review:   ?tab=<status>&compare=<both|current|proposed|changes>&proposal=<id>
 *   activity: ?filter=<version|proposal|comment|access>
 *   JSON:     ?json=table|tree           board: ?board=list (plus the existing ?card=<id>)
 *   hashes:   #L12 / #L12-L20 (code, text), #B4 / #row-5 / #col-C / #B2:D6 (CSV),
 *             #slide-3 (slides), #<heading> (Markdown)
 * Gallery (`/`): ?q=&type=&tag= (plus scope/folder/starred/page) and ?guide=1&step=<step>.
 */

import type { SetURLSearchParams } from 'react-router-dom';
import { PROPOSAL_TABS, type ProposalTab } from './reviewTargets';

export const ARTIFACT_VIEWS = ['review', 'share', 'checks', 'activity'] as const;
export type ArtifactLinkView = (typeof ARTIFACT_VIEWS)[number];
export const PANE_TABS = ['comments', 'history'] as const;
export type PaneLinkTab = (typeof PANE_TABS)[number];
export const REVIEW_COMPARE_MODES = ['both', 'current', 'proposed', 'changes'] as const;
export type ReviewCompareMode = (typeof REVIEW_COMPARE_MODES)[number];
export const ACTIVITY_FILTERS = ['all', 'version', 'proposal', 'comment', 'access'] as const;
export type ActivityLinkFilter = (typeof ACTIVITY_FILTERS)[number];
export const JSON_MODES = ['raw', 'table', 'tree'] as const;
export type JsonLinkMode = (typeof JSON_MODES)[number];

/** Keys owned by the artifact page's own state (not a viewer's). */
export const VIEW_SCOPED_KEYS = ['tab', 'compare', 'filter'] as const;

function oneOf<T extends string>(values: readonly T[], raw: string | null): T | null {
  return raw !== null && (values as readonly string[]).includes(raw) ? (raw as T) : null;
}

export interface ArtifactLinkState {
  view: ArtifactLinkView | null;
  pane: PaneLinkTab | null;
  focus: boolean;
  source: boolean;
}

export const EMPTY_ARTIFACT_LINK: ArtifactLinkState = { view: null, pane: null, focus: false, source: false };

/** The artifact-page state a URL names (legacy `?share=1` / `?proposals=1` still work). */
export function readArtifactLink(search: URLSearchParams): ArtifactLinkState {
  let view = oneOf(ARTIFACT_VIEWS, search.get('view'));
  if (!view && search.get('proposals') === '1') view = 'review';
  if (!view && search.get('share') === '1') view = 'share';
  return {
    view,
    pane: oneOf(PANE_TABS, search.get('pane')),
    focus: search.get('focus') === '1',
    source: search.get('source') === '1',
  };
}

/**
 * Apply the artifact-page state to a copy of `search`: only non-defaults are written, legacy
 * flags are dropped, and keys that belong to a closed view (review tab/compare, activity filter)
 * are removed with it. Everything else (`?card=`, `?comment=`, `?json=`, …) is preserved.
 */
export function writeArtifactLink(search: URLSearchParams, state: ArtifactLinkState): URLSearchParams {
  const next = new URLSearchParams(search);
  next.delete('share');
  next.delete('proposals');
  setOrDelete(next, 'view', state.view);
  setOrDelete(next, 'pane', state.pane);
  setOrDelete(next, 'focus', state.focus ? '1' : null);
  setOrDelete(next, 'source', state.source ? '1' : null);
  if (state.view !== 'review') {
    next.delete('tab');
    next.delete('compare');
    // A proposal link without the review view is consumed once the view closes.
    if (search.get('view') === 'review' || search.get('proposals') === '1') next.delete('proposal');
  }
  if (state.view !== 'activity') next.delete('filter');
  return next;
}

export interface ReviewLinkState {
  tab: ProposalTab | null;
  compare: ReviewCompareMode | null;
}

export function readReviewLink(search: URLSearchParams): ReviewLinkState {
  return { tab: oneOf(PROPOSAL_TABS, search.get('tab')), compare: oneOf(REVIEW_COMPARE_MODES, search.get('compare')) };
}

export function writeReviewLink(
  search: URLSearchParams,
  state: { tab: ProposalTab; compare: ReviewCompareMode; proposal: string | null },
): URLSearchParams {
  const next = new URLSearchParams(search);
  setOrDelete(next, 'tab', state.tab === 'open' ? null : state.tab);
  setOrDelete(next, 'compare', state.compare === 'both' ? null : state.compare);
  setOrDelete(next, 'proposal', state.proposal);
  return next;
}

export function readActivityFilter(search: URLSearchParams): ActivityLinkFilter {
  return oneOf(ACTIVITY_FILTERS, search.get('filter')) ?? 'all';
}

export function readJsonMode(search: URLSearchParams): JsonLinkMode {
  return oneOf(JSON_MODES, search.get('json')) ?? 'raw';
}

/** Generic single-key writer that removes the key at its default. */
export function withParam(search: URLSearchParams, key: string, value: string | null, defaultValue?: string): URLSearchParams {
  const next = new URLSearchParams(search);
  setOrDelete(next, key, value === defaultValue ? null : value);
  return next;
}

function setOrDelete(params: URLSearchParams, key: string, value: string | null): void {
  if (value === null || value === '') params.delete(key);
  else params.set(key, value);
}

/**
 * Replace the URL's search params from the live address bar, and only when they actually change.
 * React Router's setter always navigates (and re-renders) even for an identical result, so every
 * deep-link writer goes through this: following state must never cause navigation churn.
 */
export function replaceSearchParams(set: SetURLSearchParams, update: (prev: URLSearchParams) => URLSearchParams): void {
  const prev = new URLSearchParams(window.location.search);
  const next = update(prev);
  if (!sameParams(prev, next)) set(next, { replace: true });
}

export function sameParams(a: URLSearchParams, b: URLSearchParams): boolean {
  const left = [...a.entries()].sort(([x], [y]) => x.localeCompare(y));
  const right = [...b.entries()].sort(([x], [y]) => x.localeCompare(y));
  return left.length === right.length && left.every(([k, v], i) => right[i]?.[0] === k && right[i]?.[1] === v);
}

/* -------------------------------------------------------------------------- */
/* Hash references                                                            */
/* -------------------------------------------------------------------------- */

/** `#L12` or `#L12-L20` (also `#L12-20`): an inclusive line range, 1-based. */
export function parseLineRange(hash: string): { start: number; end: number } | null {
  const match = /^#L(\d{1,7})(?:-L?(\d{1,7}))?$/i.exec(hash);
  if (!match) return null;
  const a = Number(match[1]);
  const b = match[2] ? Number(match[2]) : a;
  if (a < 1 || b < 1) return null;
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

export function formatLineRange(start: number, end: number = start): string {
  return start === end ? `#L${start}` : `#L${Math.min(start, end)}-L${Math.max(start, end)}`;
}

/** Spreadsheet column letters ↔ 0-based index (A=0, Z=25, AA=26 …). */
export function columnIndexFromLetters(letters: string): number | null {
  if (!/^[A-Z]{1,3}$/i.test(letters)) return null;
  let value = 0;
  for (const ch of letters.toUpperCase()) value = value * 26 + (ch.charCodeAt(0) - 64);
  return value - 1;
}

export function columnLetters(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** A CSV selection in sheet coordinates (0-based row/col; row 0 is the header row "1"). */
export type SheetRef =
  | { kind: 'cell'; row: number; col: number }
  | { kind: 'row'; row: number }
  | { kind: 'col'; col: number }
  | { kind: 'range'; row: number; col: number; row2: number; col2: number };

const MAX_SHEET_ROW = 1_000_000;

function parseCell(token: string): { row: number; col: number } | null {
  const match = /^([A-Z]{1,3})(\d{1,7})$/i.exec(token);
  if (!match) return null;
  const col = columnIndexFromLetters(match[1] ?? '');
  const row = Number(match[2]) - 1;
  if (col === null || row < 0 || row >= MAX_SHEET_ROW) return null;
  return { row, col };
}

/** `#B4`, `#row-5`, `#col-C`, `#B2:D6` → a sheet reference, or null. */
export function parseSheetRef(hash: string): SheetRef | null {
  let raw: string;
  try {
    raw = decodeURIComponent(hash.replace(/^#/, '')).trim();
  } catch {
    // A malformed escape (`#%E0`) is not a reference.
    return null;
  }
  if (!raw || raw.length > 24) return null;
  const row = /^row-(\d{1,7})$/i.exec(raw);
  if (row) {
    const index = Number(row[1]) - 1;
    return index >= 0 && index < MAX_SHEET_ROW ? { kind: 'row', row: index } : null;
  }
  const col = /^col-([A-Z]{1,3})$/i.exec(raw);
  if (col) {
    const index = columnIndexFromLetters(col[1] ?? '');
    return index === null ? null : { kind: 'col', col: index };
  }
  const [first, second, extra] = raw.split(':');
  if (extra !== undefined) return null;
  const a = parseCell(first ?? '');
  if (!a) return null;
  if (second === undefined) return { kind: 'cell', ...a };
  const b = parseCell(second);
  if (!b) return null;
  return {
    kind: 'range',
    row: Math.min(a.row, b.row),
    col: Math.min(a.col, b.col),
    row2: Math.max(a.row, b.row),
    col2: Math.max(a.col, b.col),
  };
}

export function formatSheetRef(ref: SheetRef): string {
  switch (ref.kind) {
    case 'cell':
      return `#${columnLetters(ref.col)}${ref.row + 1}`;
    case 'row':
      return `#row-${ref.row + 1}`;
    case 'col':
      return `#col-${columnLetters(ref.col)}`;
    case 'range':
      return `#${columnLetters(ref.col)}${ref.row + 1}:${columnLetters(ref.col2)}${ref.row2 + 1}`;
  }
}

/** Whether sheet cell (row, col) is inside a reference. */
export function sheetRefContains(ref: SheetRef | null, row: number, col: number): boolean {
  if (!ref) return false;
  switch (ref.kind) {
    case 'cell':
      return ref.row === row && ref.col === col;
    case 'row':
      return ref.row === row;
    case 'col':
      return ref.col === col;
    case 'range':
      return row >= ref.row && row <= ref.row2 && col >= ref.col && col <= ref.col2;
  }
}

/** Absolute link to the current page with a different hash (for Copy link). */
export function linkWithHash(hash: string): string {
  const url = new URL(window.location.href);
  url.hash = hash.startsWith('#') ? hash.slice(1) : hash;
  return url.toString();
}

/** Replace the hash without a navigation or history entry (keeps the router's search). */
export function replaceHash(hash: string): void {
  const url = new URL(window.location.href);
  url.hash = hash.startsWith('#') ? hash.slice(1) : hash;
  if (url.toString() === window.location.href) return;
  window.history.replaceState(window.history.state, '', url.toString());
}

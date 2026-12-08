/**
 * Slide-level comparison for a slides proposal (M24 review drawer).
 *
 * The server hands over the proposal's base deck and its staged deck, split into bounded slides
 * (`GET /api/v1/artifacts/:slug/proposals/:id/slide-diff`), read from the exact immutable
 * versions — never from the artifact's live content. Everything here is pure: the two decks are
 * aligned around their unchanged slides so an inserted or removed slide never shifts the rest of
 * the deck, the alignment becomes rows a reviewer reads top to bottom (a change with before/after
 * thumbnails, or a run of unchanged slides that starts collapsed), and the rows are planned
 * against a thumbnail budget so the DOM work stays bounded however long the deck is.
 */

export const SLIDES_MIME = 'application/vnd.curio.slides';

/** Thumbnails rendered before the reviewer asks for more; each "Show more" adds as many again. */
export const SLIDE_THUMBNAIL_PAGE = 16;

export interface SlideDiffSlide {
  /** 1-based slide number within its own deck. */
  index: number;
  markdown: string;
  notes: string | null;
  /** Server hash of the full Markdown and notes; equality stays exact when either is cut. */
  key: string;
  truncated: boolean;
  notes_truncated: boolean;
}

export interface SlideDiffSide {
  count: number;
  truncated: boolean;
  slides: SlideDiffSlide[];
}

export type SlideComparison =
  | {
      status: 'ok';
      from: { version: number; content_sha256: string };
      to: { version: number; content_sha256: string };
      base: SlideDiffSide;
      staged: SlideDiffSide;
    }
  | { status: 'unavailable'; reason: string; message: string };

/** One aligned pair of slides, in reading order. */
export type SlideChange =
  | { kind: 'unchanged'; base: SlideDiffSlide; staged: SlideDiffSlide }
  | { kind: 'changed'; base: SlideDiffSlide; staged: SlideDiffSlide }
  | { kind: 'added'; base: null; staged: SlideDiffSlide }
  | { kind: 'removed'; base: SlideDiffSlide; staged: null };

export type SlideComparisonRow =
  | { kind: 'change'; change: SlideChange }
  /** Consecutive unchanged slides; rendered collapsed until the reviewer opens the run. */
  | { kind: 'unchanged-run'; slides: { base: SlideDiffSlide; staged: SlideDiffSlide }[] };

function slideKey(slide: SlideDiffSlide): string {
  const key = slide.key.trim();
  if (key.length > 0) return key;
  // The same unambiguous JSON pair as the server, over normalized text: Markdown "a\nb" with
  // no notes never compares equal to "a" with notes "b".
  return JSON.stringify([
    slide.markdown.replace(/\r\n/g, '\n').trim(),
    (slide.notes ?? '').replace(/\r\n/g, '\n').trim(),
  ]);
}

/**
 * Longest-common-subsequence alignment of two slide lists that compares equal slides as
 * unchanged and pairs the slides between two unchanged ones positionally: the first removed
 * base slide with the first added staged slide is one `changed` pair, and so on, until one side
 * runs out; the rest are plain removals or additions. Complexity is O(n·m) over the lists the
 * server already caps.
 */
function alignMiddle(base: readonly SlideDiffSlide[], staged: readonly SlideDiffSlide[]): SlideChange[] {
  const rows = base.length;
  const cols = staged.length;
  // `common[i][j]` is the length of the longest common subsequence of `base[i..]` and `staged[j..]`.
  const common: number[][] = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0));
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      common[i]![j]! =
        slideKey(base[i]!) === slideKey(staged[j]!)
          ? common[i + 1]![j + 1]! + 1
          : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const out: SlideChange[] = [];
  let removed: SlideDiffSlide[] = [];
  let added: SlideDiffSlide[] = [];
  const flush = (): void => {
    const pairs = Math.min(removed.length, added.length);
    for (let k = 0; k < pairs; k += 1) {
      out.push({ kind: 'changed', base: removed[k]!, staged: added[k]! });
    }
    for (let k = pairs; k < removed.length; k += 1) out.push({ kind: 'removed', base: removed[k]!, staged: null });
    for (let k = pairs; k < added.length; k += 1) out.push({ kind: 'added', base: null, staged: added[k]! });
    removed = [];
    added = [];
  };
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (slideKey(base[i]!) === slideKey(staged[j]!)) {
      flush();
      out.push({ kind: 'unchanged', base: base[i]!, staged: staged[j]! });
      i += 1;
      j += 1;
    } else if (common[i + 1]![j]! >= common[i]![j + 1]!) {
      removed.push(base[i]!);
      i += 1;
    } else {
      added.push(staged[j]!);
      j += 1;
    }
  }
  for (; i < rows; i += 1) removed.push(base[i]!);
  for (; j < cols; j += 1) added.push(staged[j]!);
  flush();
  return out;
}

/**
 * Align the base deck with the staged deck. Identical slides at the start and the end are taken
 * as unchanged runs first (a deck that only grew or shrank in the middle never needs the
 * quadratic pass), and the divergent middle is aligned by LCS.
 */
export function alignSlides(
  base: readonly SlideDiffSlide[],
  staged: readonly SlideDiffSlide[],
): SlideChange[] {
  const limit = Math.min(base.length, staged.length);
  let prefix = 0;
  while (prefix < limit && slideKey(base[prefix]!) === slideKey(staged[prefix]!)) prefix += 1;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    slideKey(base[base.length - 1 - suffix]!) === slideKey(staged[staged.length - 1 - suffix]!)
  ) {
    suffix += 1;
  }
  const out: SlideChange[] = [];
  for (let k = 0; k < prefix; k += 1) {
    out.push({ kind: 'unchanged', base: base[k]!, staged: staged[k]! });
  }
  out.push(
    ...alignMiddle(
      base.slice(prefix, base.length - suffix),
      staged.slice(prefix, staged.length - suffix),
    ),
  );
  for (let k = suffix - 1; k >= 0; k -= 1) {
    out.push({
      kind: 'unchanged',
      base: base[base.length - 1 - k]!,
      staged: staged[staged.length - 1 - k]!,
    });
  }
  return out;
}

/** Merge consecutive unchanged slides into one run each; every other change is its own row. */
export function groupSlideChanges(changes: readonly SlideChange[]): SlideComparisonRow[] {
  const rows: SlideComparisonRow[] = [];
  for (const change of changes) {
    if (change.kind !== 'unchanged') {
      rows.push({ kind: 'change', change });
      continue;
    }
    const last = rows[rows.length - 1];
    if (last?.kind === 'unchanged-run') {
      last.slides.push({ base: change.base, staged: change.staged });
    } else {
      rows.push({ kind: 'unchanged-run', slides: [{ base: change.base, staged: change.staged }] });
    }
  }
  return rows;
}

/** Human label for one change row ("Slide 3 edited", "Slide 4 added", "Slide 2 removed"). */
export function slideChangeLabel(change: SlideChange): string {
  switch (change.kind) {
    case 'unchanged':
      return `Slide ${change.staged.index} unchanged`;
    case 'changed':
      return `Slide ${change.base.index} edited`;
    case 'added':
      return `Slide ${change.staged.index} added`;
    case 'removed':
      return `Slide ${change.base.index} removed`;
  }
}

/** Label over one thumbnail: which deck it comes from and, when known, the slide number. */
export function slideThumbnailLabel(side: 'base' | 'staged', slide: SlideDiffSlide | null, baseVersion: number): string {
  const deck = side === 'base' ? `Before · base v${baseVersion}` : 'After · proposal';
  return slide ? `${deck} · slide ${slide.index}` : `${deck} · no slide`;
}

/** Thumbnails one row needs: two for an edited slide, one for an addition or removal, none collapsed. */
function rowThumbnails(row: SlideComparisonRow, expanded: boolean): number {
  if (row.kind === 'change') {
    return row.change.kind === 'changed' ? 2 : 1;
  }
  return expanded ? row.slides.length : 0;
}

export interface PlannedSlideRow {
  row: SlideComparisonRow;
  /** Thumbnails this row may render now; an unchanged run shows only this many of its slides. */
  thumbnails: number;
}

export interface SlideRowPlan {
  rows: PlannedSlideRow[];
  /** Thumbnails not rendered until the reviewer asks for more. */
  deferred: number;
}

/**
 * Take rows in reading order until `budget` thumbnails are spent; the rest are counted in
 * `deferred` for the "Show more" control. A collapsed unchanged run is always listed (it costs
 * nothing) and an expanded one shows as many of its slides as the budget allows.
 */
export function planSlideRows(
  rows: readonly SlideComparisonRow[],
  budget: number,
  expandedRuns: ReadonlySet<number> = new Set(),
): SlideRowPlan {
  const plan: PlannedSlideRow[] = [];
  let used = 0;
  let deferred = 0;
  let exhausted = false;
  rows.forEach((row, index) => {
    if (exhausted) {
      deferred += rowThumbnails(row, false);
      return;
    }
    const wanted = rowThumbnails(row, expandedRuns.has(index));
    const allowed = Math.max(0, Math.min(wanted, budget - used));
    // A change is shown whole or not at all: a half-rendered before/after pair would mislead.
    if (row.kind === 'change' && wanted > allowed) {
      deferred += wanted;
      exhausted = true;
      return;
    }
    used += allowed;
    deferred += wanted - allowed;
    plan.push({ row, thumbnails: allowed });
  });
  return { rows: plan, deferred };
}

function isSlideDiffSlide(value: unknown): value is SlideDiffSlide {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    Number.isInteger(record.index) &&
    (record.index as number) > 0 &&
    typeof record.markdown === 'string' &&
    (record.notes === null || typeof record.notes === 'string') &&
    typeof record.key === 'string'
  );
}

function parseSide(value: unknown): SlideDiffSide {
  const record = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const list = Array.isArray(record.slides) ? record.slides : [];
  const slides = list.filter(isSlideDiffSlide).map((slide) => ({
    ...slide,
    truncated: slide.truncated === true,
    notes_truncated: slide.notes_truncated === true,
  }));
  const count = Number.isInteger(record.count) ? Math.max((record.count as number), slides.length) : slides.length;
  return { count, truncated: record.truncated === true || count > slides.length, slides };
}

function parseTarget(value: unknown): { version: number; content_sha256: string } | null {
  const record = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  if (!record || !Number.isInteger(record.version) || typeof record.content_sha256 !== 'string') return null;
  return { version: record.version as number, content_sha256: record.content_sha256 };
}

/**
 * Defensive read of the slide-diff payload. Anything that is not shaped like a comparison is
 * refused as `null` (the surface reports that it could not be loaded) rather than rendered.
 */
export function parseSlideComparison(payload: unknown): SlideComparison | null {
  const record = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : null;
  if (!record || typeof record.status !== 'string') return null;
  if (record.status === 'unavailable') {
    if (typeof record.reason !== 'string') return null;
    return {
      status: 'unavailable',
      reason: record.reason,
      message: typeof record.message === 'string' ? record.message : 'Slides could not be compared.',
    };
  }
  if (record.status !== 'ok') return null;
  const from = parseTarget(record.from);
  const to = parseTarget(record.to);
  if (!from || !to) return null;
  return {
    status: 'ok',
    from,
    to,
    base: parseSide(record.base),
    staged: parseSide(record.staged),
  };
}

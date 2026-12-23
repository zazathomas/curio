import { LocalAssetContext, localImageResolver } from '../../lib/localAssets';
import { lazy, memo, Suspense, useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { marked } from 'marked';
import { lazyWithPreload } from '../../lib/lazyWithPreload';
import { useSwipe } from '../../lib/touch';
import { slideAnchor, splitSlides } from '@curio/shared/slides';
import type { ExcalidrawImperativeAPI, ExcalidrawProps } from '@excalidraw/excalidraw/types';
import { api, type AgentRunLiveView, type ArtifactView, type CommentView, type VersionView, type RenderDoc } from '../../lib/api';
import { ANCHOR_EVENTS } from '../../lib/anchors';
import { renderSanitizedInto, sanitizedSvgNode } from '../../lib/safeDom';
import { SandboxFrame, type SandboxRegionBridge } from '../SandboxFrame';
import type { SandboxSnapshot } from '../../lib/bridge';

/** Handle to coordinate region annotations with the read-only Excalidraw scene. */
export interface ExcalidrawRegionBridge {
  getContainer: () => HTMLElement | null;
  getViewportState: () => { scrollX: number; scrollY: number; zoom: number; width: number; height: number } | null;
  getElements: () => readonly {
    id: string;
    type?: string;
    x: number;
    y: number;
    width: number;
    height: number;
    text?: string;
  }[];
  scrollToSceneRect: (rect: { x: number; y: number; width: number; height: number }) => void;
  subscribeScroll: (listener: () => void) => () => void;
}
import { DocumentOutline } from '../DocumentOutline';
import { excelColumnLabel, filterCsvRows, isNumericCell, parseCsv, sortCsvRows, type CsvSortDirection } from '../../lib/csv';
import { useTheme } from '../../lib/theme';
import { AnchorNotice, assignHeadingIds, slugifyHeading, useAnchorJump } from '../../lib/headingAnchors';
import { calloutClass, detectCallout } from '../../lib/callouts';
import { renderDocMatches } from '../../lib/viewerLoad';
import { CodeViewer, JsonViewer, PlainViewer } from './DocViewers';
import { EXCALIDRAW_REVEAL_TIMEOUT_MS, fitExcalidrawScene, naturalSizeMermaidSvg } from '../../lib/diagramFit';
import { SlideCanvas, SlideFilmstrip, usePresentKeys, useSlidePresenter } from './SlideDeck';
import { useCsvFillerRows } from './useCsvFillerRows';
import { GUTTER_COL_WIDTH, useCsvColumnWidths } from './useCsvColumnWidths';
import { Check, Link2 } from 'lucide-react';
import { formatSheetRef, linkWithHash, parseSheetRef, replaceHash, sheetRefContains, type SheetRef } from '../../lib/deepLinks';
import { copyToClipboard } from '../../lib/handoff';
import './media-viewers.css';
import './doc-viewers.css';

const boardViewerRoute = lazyWithPreload(() => import('./BoardViewer'), (module) => module.BoardViewer);
const LazyBoardViewer = boardViewerRoute.Component;
export const preloadBoardViewer = (): void => {
  void boardViewerRoute.preload();
};
const LazySourceEditor = lazy(() =>
  import('../editors/SourceEditor').then((module) => ({ default: module.SourceEditor })),
);
const LazyCsvGridEditor = lazy(() =>
  import('../editors/CsvGridEditor').then((module) => ({ default: module.CsvGridEditor })),
);

const MERMAID_DIRECTIVE_RE =
  /^(graph|flowchart|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie|journey|mindmap|timeline|quadrantChart)\b/;

let nextMermaidRenderId = 0;
let mermaidInitialized = false;

function nextMermaidId(prefix: string): string {
  nextMermaidRenderId += 1;
  return `${prefix}-${nextMermaidRenderId}`;
}

export { slugifyHeading };
export { CodeViewer, JsonViewer, PlainViewer };

function useRenderDoc(
  slug: string,
  version: number | null,
  initialDoc?: RenderDoc | null,
): { doc: RenderDoc | null; error: string | null } {
  const seed = renderDocMatches(initialDoc, slug, version) ? initialDoc ?? null : null;
  const [doc, setDoc] = useState<RenderDoc | null>(seed);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // The viewer descriptor already carries the exact-version document, so the iframe can mount
    // on the first render instead of waiting for a second request and a React commit.
    if (renderDocMatches(initialDoc, slug, version)) {
      setDoc(initialDoc ?? null);
      setError(null);
      return;
    }
    let cancelled = false;
    setDoc((current) => (renderDocMatches(current, slug, version) ? current : null));
    setError(null);
    api
      .renderDoc(slug, version ?? undefined)
      .then((next) => {
        // Drop a document that belongs to another artifact or version: a stale navigation must
        // never repaint the current frame with bytes it did not ask for.
        if (!cancelled && renderDocMatches(next, slug, version)) setDoc(next);
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [slug, version, initialDoc]);
  return { doc: renderDocMatches(doc, slug, version) ? doc : null, error };
}

export interface MarkdownViewerProps {
  content: string;
  /** A slide owns its URL fragment and height, unlike a standalone document. */
  slide?: boolean;
}

type MarkedApi = typeof marked;
const markedApiCache: MarkedApi = marked;

function parseMarkdownHtml(markedApi: MarkedApi, content: string): string {
  return markedApi.parse(content, { gfm: true, async: false, breaks: false }) as string;
}

/** Sanitized GFM with syntax highlighting, KaTeX math and Mermaid diagrams (RD-1). */
export function MarkdownViewer({ content, slide = false }: MarkdownViewerProps) {
  const html = useMemo(() => parseMarkdownHtml(markedApiCache, content), [content]);

  return (
    <div className={`print-surface ${slide ? '' : 'min-h-[calc(100dvh-3rem)]'} bg-[var(--color-surface)] px-6 py-8 sm:px-10`}>
      <MarkdownBody html={html} slide={slide} />
    </div>
  );
}

function MarkdownBody({ html, slide }: { html: string; slide: boolean }) {
  const resolveImage = useContext(LocalAssetContext);
  const ref = useRef<HTMLDivElement | null>(null);

  // Paint sanitized Markdown synchronously before first paint (eliminates blank-white flash).
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    renderSanitizedInto(node, html, resolveImage);
    // Links open in a new tab unless they target a heading anchor in the same document.
    for (const anchor of Array.from(node.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
      const href = anchor.getAttribute('href')?.trim() ?? '';
      if (href.startsWith('#')) {
        anchor.removeAttribute('target');
        anchor.removeAttribute('rel');
      } else {
        anchor.setAttribute('target', '_blank');
        anchor.setAttribute('rel', 'noopener noreferrer');
      }
    }
    // M26: GFM alerts become sharp callouts with a 2px semantic bar, and authored
    // <details> blocks get the shared toggle chrome. Both are DOM-only, never new markup
    // from untrusted input.
    decorateCallouts(node);
    decorateDetails(node);
    if (!slide) {
      decorateCodeLanguages(node);
    }
    // CM-6: headings get stable, slugified ids so `/a/:slug#heading` works on Markdown.
    assignHeadingIds(node);
  }, [html, resolveImage, slide]);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    let cancelled = false;
    const run = async (): Promise<void> => {
      // M26: detect Mermaid blocks BEFORE syntax highlighting so Mermaid fences are never
      // passed through highlight.js (and Mermaid-only docs skip loading highlight.js entirely).
      for (const code of Array.from(node.querySelectorAll<HTMLElement>('pre > code'))) {
        const first = (code.textContent ?? '').trimStart().split('\n')[0]?.trim() ?? '';
        if (MERMAID_DIRECTIVE_RE.test(first)) {
          code.setAttribute('data-mermaid', 'true');
        }
      }
      const mermaidBlocks = Array.from(node.querySelectorAll<HTMLElement>('code[data-mermaid]'));
      const codeBlocks = Array.from(node.querySelectorAll<HTMLElement>('pre > code:not([data-mermaid])')).slice(0, 100);
      const mathNodes = Array.from(node.querySelectorAll<HTMLElement>('[data-math]'));

      // Fetch needed enhancer bundles in parallel instead of serially.
      await Promise.all([
        codeBlocks.length > 0
          ? import('highlight.js/lib/common').then(({ default: hljs }) => {
              if (cancelled) return;
              for (const block of codeBlocks) hljs.highlightElement(block);
            })
          : Promise.resolve(),
        mathNodes.length > 0
          ? Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([katexModule]) => {
              if (cancelled) return;
              const katex = katexModule.default;
              for (const mathNode of mathNodes) {
                try {
                  katex.render(mathNode.textContent ?? '', mathNode, {
                    throwOnError: false,
                    displayMode: mathNode.dataset.math === 'block',
                  });
                } catch {
                  /* leave the raw text */
                }
              }
            })
          : Promise.resolve(),
        mermaidBlocks.length > 0
          ? import('mermaid').then(async ({ default: mermaid }) => {
              if (cancelled) return;
              if (!mermaidInitialized) {
                mermaid.initialize({
                  startOnLoad: false,
                  theme: 'neutral',
                  securityLevel: 'strict',
                });
                mermaidInitialized = true;
              }
              for (const block of mermaidBlocks) {
                if (cancelled) return;
                try {
                  const { svg } = await mermaid.render(nextMermaidId('curio-mermaid'), block.textContent ?? '');
                  const rendered = sanitizedSvgNode(svg);
                  if (!rendered) continue;
                  const wrapper = document.createElement('div');
                  wrapper.className = 'mermaid-figure';
                  wrapper.replaceChildren(rendered);
                  block.replaceWith(wrapper);
                } catch {
                  /* keep the code block on render failure */
                }
              }
            })
          : Promise.resolve(),
      ]);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [html, resolveImage]);

  // CM-6: jump to `window.location.hash` on mount and on every hash change.
  const missingAnchor = useAnchorJump(() => ref.current, { deps: [html, slide], attempts: 2, slide });

  return (
    <>
      {missingAnchor ? <AnchorNotice anchor={missingAnchor} /> : null}
      {/* UI-1/SEC-8: `marked` output is raw HTML; it went straight to `safeDom.ts`, the single
          sanitizer that strips styles, utility classes and form controls (no second, weaker
          pass). Stacking isolation plus layout/style containment keeps authored content inside
          this box and below app chrome, even if a redressing style ever slipped past
          sanitization (layout containment is the containing block for fixed descendants). */}
      <div
        ref={ref}
        className="prose prose-slate relative z-0 isolate max-w-none [contain:layout_style] [&_pre]:overflow-auto  [&_pre]:bg-[var(--color-code-bg)] [&_pre]:p-4 [&_pre]:text-sm [&_pre]:text-[var(--color-code-ink)] [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:border-[var(--color-line)] [&_td]:p-2 [&_th]:border [&_th]:border-[var(--color-line)] [&_th]:bg-[var(--color-surface-weak)] [&_th]:p-2 [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:mt-6 [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:mt-4 [&_h3]:text-lg [&_h3]:font-semibold [&_a]:text-[var(--color-accent)] [&_a]:underline"
      />
    </>
  );
}

/** Convert `> [!NOTE]` blockquotes into callout blocks (M26). */
export function decorateCallouts(container: HTMLElement): void {
  for (const quote of Array.from(container.querySelectorAll('blockquote'))) {
    const first = quote.querySelector('p');
    const kind = detectCallout(first?.textContent ?? '');
    if (!kind) continue;
    quote.setAttribute('data-callout', kind);
    for (const className of calloutClass(kind).split(' ')) quote.classList.add(className);
    // Drop the raw marker from the visible text so the label is the only thing that names it.
    if (first) {
      first.textContent = (first.textContent ?? '').replace(/^\s*\\?\[![A-Za-z]+\]\s*/, '');
    }
  }
}

/** Give authored <details>/<summary> blocks the shared `0px` toggle chrome (M26). */
export function decorateDetails(container: HTMLElement): void {
  for (const details of Array.from(container.querySelectorAll('details'))) {
    details.classList.add('curio-toggle');
    details.setAttribute('data-testid', 'markdown-details');
  }
  for (const summary of Array.from(container.querySelectorAll('details > summary'))) {
    summary.classList.add('curio-toggle-summary');
  }
}

/** Extract a safe display language label from sanitized `language-*` class tokens. */
export function extractCodeBlockLanguage(classList: Iterable<string>): string {
  for (const token of classList) {
    if (token.startsWith('language-') && token.length > 'language-'.length) {
      return token.slice('language-'.length);
    }
  }
  return 'code';
}

/**
 * Tag non-Mermaid fenced code blocks with `data-lang` so Cool Atelier renders a pinned CSS
 * language header without adding DOM wrappers, classes, or controls inside `.prose` (SEC-8).
 */
function decorateCodeLanguages(container: HTMLElement): void {
  for (const pre of container.querySelectorAll('pre')) {
    const code = pre.querySelector<HTMLElement>(':scope > code');
    if (!code) continue;
    const firstLine = (code.textContent ?? '').trimStart().split('\n')[0]?.trim() ?? '';
    if (code.hasAttribute('data-mermaid') || MERMAID_DIRECTIVE_RE.test(firstLine)) continue;
    pre.setAttribute('data-lang', extractCodeBlockLanguage(code.classList));
  }
}

const MAX_MATH_PLACEHOLDER_CACHE = 100;
const mathPlaceholderCache = new Map<string, string>();

/** Render math placeholders for `$...$` / `$$...$$` blocks into the sanitized markdown HTML. */
export function withMathPlaceholders(content: string): string {
  const cached = mathPlaceholderCache.get(content);
  if (cached !== undefined) return cached;
  const rendered = content
    .replace(/\$\$([^$]+)\$\$/g, (_match, expr: string) => `<span data-math="block">${expr.trim()}</span>`)
    .replace(/\$([^$\n]+)\$/g, (_match, expr: string) => `<span data-math="inline">${expr.trim()}</span>`);
  if (mathPlaceholderCache.size >= MAX_MATH_PLACEHOLDER_CACHE) {
    const oldest = mathPlaceholderCache.keys().next().value;
    if (oldest !== undefined) mathPlaceholderCache.delete(oldest);
  }
  mathPlaceholderCache.set(content, rendered);
  return rendered;
}

/** Anchor cell of a reference (the cell the formula bar shows). */
function sheetAnchor(ref: SheetRef): { row: number; col: number } {
  switch (ref.kind) {
    case 'cell':
    case 'range':
      return { row: ref.row, col: ref.col };
    case 'row':
      return { row: ref.row, col: 0 };
    case 'col':
      return { row: 0, col: ref.col };
  }
}

function sheetRefLabel(ref: SheetRef): string {
  return formatSheetRef(ref).slice(1);
}

/**
 * Excel-style read-only sheet with shareable references: click a cell, column letter or row
 * number to select it (Shift+click extends to a range); the URL hash follows (`#B4`, `#col-C`,
 * `#row-5`, `#B2:D6`), a link scrolls to and highlights its reference, and right-click or the
 * link button copies a link to it.
 */
interface CsvViewerRowProps {
  row: string[];
  rowIndex: number;
  sheetRow: number;
  colCount: number;
  numeric: readonly boolean[] | undefined;
  inRefRow: boolean;
  isRefRow: boolean;
  cellRefFrom: number;
  cellRefTo: number;
  anchorCol: number;
  onSelect: (target: SheetRef) => void;
  onSelectCell: (row: number, col: number, extend: boolean) => void;
  onContext: (event: React.MouseEvent, target: SheetRef) => void;
}

const CsvViewerRow = memo(function CsvViewerRow({
  row,
  rowIndex,
  sheetRow,
  colCount,
  numeric,
  inRefRow,
  isRefRow,
  cellRefFrom,
  cellRefTo,
  anchorCol,
  onSelect,
  onSelectCell,
  onContext,
}: CsvViewerRowProps) {
  return (
    <tr className={isRefRow ? 'is-ref-row' : undefined}>
      <th
        className={`csv-sheet__gutter${inRefRow ? ' is-ref-head' : ''}`}
        scope="row"
        data-print-hide
        onClick={() => onSelect({ kind: 'row', row: sheetRow })}
        onContextMenu={(event) => onContext(event, { kind: 'row', row: sheetRow })}
        data-testid={`csv-row-${sheetRow + 1}`}
      >
        {sheetRow + 1}
      </th>
      {Array.from({ length: colCount }, (_, cellIndex) => {
        const cell = row[cellIndex] ?? '';
        const inRef = cellRefFrom <= cellIndex && cellIndex <= cellRefTo;
        const isAnchor = cellIndex === anchorCol;
        return (
          <td
            key={cellIndex}
            data-row={rowIndex}
            data-col={cellIndex}
            data-ref={`${excelColumnLabel(cellIndex)}${sheetRow + 1}`}
            onClick={(event) => onSelectCell(sheetRow, cellIndex, event.shiftKey)}
            onContextMenu={(event) => onContext(event, { kind: 'cell', row: sheetRow, col: cellIndex })}
            className={`csv-sheet__cell${numeric?.[cellIndex] ? ' is-numeric' : ''}${inRef ? ' is-in-ref' : ''}${
              isAnchor ? ' is-selected is-ref-anchor' : ''
            }`}
          >
            {cell}
          </td>
        );
      })}
    </tr>
  );
});

export function CsvViewer({ content }: { content: string }) {
  const rows = useMemo(() => parseCsv(content), [content]);
  const header = rows[0];
  const body = useMemo(() => (rows.length > 0 ? rows.slice(1) : rows), [rows]);
  const colCount = useMemo(
    () => rows.reduce((max, row) => Math.max(max, row.length), 0),
    [rows],
  );
  // Numeric styling is a property of each parsed cell, computed once per parse instead of
  // running the regex for every rendered cell on selection/sort/filter updates.
  const numericFlags = useMemo(() => {
    const flags = new WeakMap<string[], boolean[]>();
    for (const row of rows) flags.set(row, row.map((cell) => isNumericCell(cell)));
    return flags;
  }, [rows]);
  const [ref, setRef] = useState<SheetRef>(() => parseSheetRef(window.location.hash) ?? { kind: 'cell', row: 0, col: 0 });
  const refRef = useRef(ref);
  refRef.current = ref;
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const [sort, setSort] = useState<{ column: number; direction: CsvSortDirection } | null>(null);
  const [filter, setFilter] = useState('');
  const deferredFilter = useDeferredValue(filter);
  /* Sorting and filtering are display-only: the sheet is read-only and never re-serializes, so
     the visible grid is the one every reference, row number and cell address points at. */
  const displayBody = useMemo(() => {
    const matched = filterCsvRows(body, deferredFilter);
    return sort ? sortCsvRows(matched, sort.column, sort.direction) : matched;
  }, [body, deferredFilter, sort]);
  const sheetRows = useMemo(() => (header ? [header, ...displayBody] : displayBody), [header, displayBody]);
  const anchor = sheetAnchor(ref);
  const activeValue = ref.kind === 'cell' || ref.kind === 'range' ? sheetRows[anchor.row]?.[anchor.col] ?? '' : '';
  const { scrollRef, tableRef, fillerRows } = useCsvFillerRows([sheetRows]);
  const columnWidths = useCsvColumnWidths({ columns: colCount, tableRef });

  useEffect(() => {
    const onHash = (): void => {
      const next = parseSheetRef(window.location.hash);
      if (next) setRef(next);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  // Bring a linked reference into view once the table is on screen.
  const linkedOnLoad = useRef(parseSheetRef(window.location.hash) !== null);
  useEffect(() => {
    if (!linkedOnLoad.current) return;
    linkedOnLoad.current = false;
    const target = tableRef.current?.querySelector<HTMLElement>('.is-ref-anchor, .is-in-ref, .is-ref-head');
    target?.scrollIntoView({ block: 'center', inline: 'center' });
  }, [rows, tableRef]);

  const select = useCallback((next: SheetRef): void => {
    setRef(next);
    replaceHash(formatSheetRef(next));
  }, []);
  const selectCell = useCallback(
    (row: number, col: number, extend: boolean): void => {
      const current = refRef.current;
      if (extend && (current.kind === 'cell' || current.kind === 'range')) {
        const from = sheetAnchor(current);
        if (from.row !== row || from.col !== col) {
          select({
            kind: 'range',
            row: Math.min(from.row, row),
            col: Math.min(from.col, col),
            row2: Math.max(from.row, row),
            col2: Math.max(from.col, col),
          });
          return;
        }
      }
      select({ kind: 'cell', row, col });
    },
    [select],
  );
  const copyLink = useCallback((target?: SheetRef): void => {
    const next = target ?? refRef.current;
    void copyToClipboard(linkWithHash(formatSheetRef(next))).then((ok) => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      setCopied(ok);
      if (ok) {
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1600);
      }
    });
  }, []);
  const onContext = useCallback(
    (event: React.MouseEvent, target: SheetRef): void => {
      event.preventDefault();
      select(target);
      copyLink(target);
    },
    [select, copyLink],
  );
  const cellClass = (row: number, col: number): string => {
    const inRef = ref.kind !== 'cell' && sheetRefContains(ref, row, col);
    const isAnchor = (ref.kind === 'cell' || ref.kind === 'range') && anchor.row === row && anchor.col === col;
    return `${inRef ? ' is-in-ref' : ''}${isAnchor ? ' is-selected is-ref-anchor' : ''}`;
  };
  const colInRef = (col: number): boolean => (ref.kind === 'col' && ref.col === col) || (ref.kind === 'range' && col >= ref.col && col <= ref.col2) || (ref.kind === 'cell' && ref.col === col);
  const rowInRef = (row: number): boolean => (ref.kind === 'row' && ref.row === row) || (ref.kind === 'range' && row >= ref.row && row <= ref.row2) || (ref.kind === 'cell' && ref.row === row);

  /** Header sort cycles ascending → descending → unsorted, and never clears the row filter. */
  const cycleSort = (column: number): void => {
    setSort((current) => {
      if (current?.column !== column) return { column, direction: 'asc' };
      return current.direction === 'asc' ? { column, direction: 'desc' } : null;
    });
  };
  const sortLabel = (column: number): string => {
    if (sort?.column !== column) return `\u2195 ${excelColumnLabel(column)}`;
    return sort.direction === 'asc' ? `\u2191 ${excelColumnLabel(column)}` : `\u2193 ${excelColumnLabel(column)}`;
  };

  return (
    <div className="csv-sheet csv-reader print-surface" data-testid="csv-sheet-viewer">
      <div className="csv-sheet__bar" data-print-hide>
        <span className="csv-sheet__lead">
          <span className="csv-sheet__badge">CSV</span>
          <span className="csv-sheet__meta">
            {displayBody.length} {displayBody.length === 1 ? 'row' : 'rows'}
            {displayBody.length === body.length ? '' : ` of ${body.length}`} · {colCount}{' '}
            {colCount === 1 ? 'column' : 'columns'}
          </span>
          <input
            type="search"
            aria-label="Filter rows"
            placeholder="Filter rows…"
            data-testid="csv-filter"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className="min-w-0 max-w-44 rounded border border-[var(--csv-border)] bg-[var(--csv-cell-bg)] px-2.5 py-1 font-sans text-[11.5px] text-[var(--color-ink)] outline-none focus:border-[var(--csv-active-ring)]"
          />
        </span>
        <span className="csv-sheet__hint">Shift+click for range · right-click to copy link · click header arrow to sort</span>
      </div>
      <div className="csv-sheet__formula" data-print-hide>
        <span className="csv-sheet__cellref" data-testid="csv-cell-ref">{sheetRefLabel(ref)}</span>
        <span className="csv-sheet__fx" aria-hidden="true">fx</span>
        <span className="csv-sheet__formula-val" title={activeValue}>
          {activeValue || '—'}
        </span>
        <button
          type="button"
          className={`csv-sheet__link${copied ? ' is-copied' : ''}`}
          onClick={() => copyLink()}
          aria-label={copied ? 'Link copied' : `Copy link to ${sheetRefLabel(ref)}`}
          title={copied ? 'Link copied' : `Copy link to ${sheetRefLabel(ref)}`}
          data-testid="csv-copy-link"
        >
          {copied ? <Check aria-hidden="true" /> : <Link2 aria-hidden="true" />}
        </button>
        <span className="sr-only" role="status" aria-live="polite">
          {copied ? `Link to ${sheetRefLabel(ref)} copied` : ''}
        </span>
      </div>
      <div ref={scrollRef} className="csv-sheet__scroll curio-scrollbar" role="region" aria-label="Data table" tabIndex={0}>
        <table
          ref={tableRef}
          className={`csv-sheet__table${columnWidths.resized ? ' is-resized' : ''}`}
          style={columnWidths.tableStyle}
        >
          {columnWidths.resized ? (
            <colgroup>
              <col style={{ width: `${GUTTER_COL_WIDTH}px` }} />
              {Array.from({ length: colCount }, (_, index) => (
                <col key={index} style={{ width: `${columnWidths.widthFor(index)}px` }} />
              ))}
            </colgroup>
          ) : null}
          <thead>
            {colCount > 0 ? (
              <tr className="csv-sheet__letters" data-print-hide>
                <th className="csv-sheet__corner" aria-hidden="true" />
                {Array.from({ length: colCount }, (_, index) => (
                  <th
                    key={index}
                    scope="col"
                    data-col-index={index}
                    className={`${colInRef(index) ? 'is-ref-head' : ''}`}
                    onClick={() => select({ kind: 'col', col: index })}
                    onContextMenu={(event) => onContext(event, { kind: 'col', col: index })}
                    data-testid={`csv-col-${excelColumnLabel(index)}`}
                  >
                    {excelColumnLabel(index)}
                    <span className="csv-sheet__resize" {...columnWidths.handleProps(index)} />
                  </th>
                ))}
              </tr>
            ) : null}
            {header ? (
              <tr className="csv-sheet__header-row">
                <th
                  className={`csv-sheet__gutter${rowInRef(0) ? ' is-ref-head' : ''}`}
                  scope="row"
                  data-print-hide
                  onClick={() => select({ kind: 'row', row: 0 })}
                  onContextMenu={(event) => onContext(event, { kind: 'row', row: 0 })}
                  data-testid="csv-row-1"
                >
                  1
                </th>
                {Array.from({ length: colCount }, (_, index) => (
                  <th
                    key={index}
                    scope="col"
                    onClick={(event) => selectCell(0, index, event.shiftKey)}
                    onContextMenu={(event) => onContext(event, { kind: 'cell', row: 0, col: index })}
                    className={cellClass(0, index).trim() || undefined}
                  >
                    <span className="flex items-center justify-between gap-1">
                      <span className="min-w-0 truncate">{header[index] ?? ''}</span>
                      {/* Its own target: a click on the header label still selects the cell. */}
                      <button
                        type="button"
                        aria-label={`Sort by ${excelColumnLabel(index)}`}
                        aria-pressed={sort?.column === index}
                        title={`Sort by ${excelColumnLabel(index)}: ascending, descending, unsorted`}
                        data-testid={`csv-sort-${excelColumnLabel(index)}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          cycleSort(index);
                        }}
                        className="shrink-0 border-0 bg-transparent px-0.5 font-mono text-[10px] text-[var(--color-muted)] hover:text-[var(--color-ink)]"
                      >
                        {sortLabel(index)}
                      </button>
                    </span>
                  </th>
                ))}
              </tr>
            ) : null}
          </thead>
          <tbody className="csv-sheet__body">
            {displayBody.map((row, rowIndex) => {
              const sheetRow = rowIndex + 1;
              let cellRefFrom = -1;
              let cellRefTo = -1;
              if (ref.kind === 'row' && ref.row === sheetRow) {
                cellRefFrom = 0;
                cellRefTo = colCount - 1;
              } else if (ref.kind === 'col') {
                cellRefFrom = ref.col;
                cellRefTo = ref.col;
              } else if (ref.kind === 'range' && sheetRow >= ref.row && sheetRow <= ref.row2) {
                cellRefFrom = ref.col;
                cellRefTo = ref.col2;
              }
              const anchorCol =
                (ref.kind === 'cell' || ref.kind === 'range') && anchor.row === sheetRow ? anchor.col : -1;
              return (
                <CsvViewerRow
                  key={rowIndex}
                  row={row}
                  rowIndex={rowIndex}
                  sheetRow={sheetRow}
                  colCount={colCount}
                  numeric={numericFlags.get(row)}
                  inRefRow={rowInRef(sheetRow)}
                  isRefRow={ref.kind === 'row' && ref.row === sheetRow}
                  cellRefFrom={cellRefFrom}
                  cellRefTo={cellRefTo}
                  anchorCol={anchorCol}
                  onSelect={select}
                  onSelectCell={selectCell}
                  onContext={onContext}
                />
              );
            })}
            {Array.from({ length: fillerRows }, (_, index) => (
              <tr key={`filler-${index}`} className="csv-sheet__filler" aria-hidden="true" data-print-hide>
                <th className="csv-sheet__gutter" scope="row">
                  {displayBody.length + index + 2}
                </th>
                {Array.from({ length: colCount }, (_, cellIndex) => (
                  <td key={cellIndex} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

let lastMermaidTheme: 'dark' | 'neutral' | null = null;

export function MermaidViewer({ content }: { content: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { resolved } = useTheme();
  const mermaidTheme = resolved === 'dark' ? 'dark' : 'neutral';

  useEffect(() => {
    const container = ref.current;
    if (!container) return;
    let cancelled = false;
    setError(null);
    void (async () => {
      try {
        const mermaid = (await import('mermaid')).default;
        if (!mermaidInitialized || lastMermaidTheme !== mermaidTheme) {
          mermaid.initialize({
            startOnLoad: false,
            theme: mermaidTheme,
            securityLevel: 'strict',
          });
          mermaidInitialized = true;
          lastMermaidTheme = mermaidTheme;
        }
        const rendered = await mermaid.render(nextMermaidId('curio-diagram'), content);
        const node = sanitizedSvgNode(rendered.svg);
        if (!cancelled && node) {
          naturalSizeMermaidSvg(node);
          container.replaceChildren(node);
        }
      } catch (err) {
        if (!cancelled) setError((err as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [content, mermaidTheme]);
  if (error) return <CodeViewer content={content} language={null} />;
  return (
    <div
      ref={ref}
      data-testid="mermaid-figure"
      className="diagram-canvas diagram-canvas--mermaid print-surface"
    />
  );
}

export function SvgViewer({ content }: { content: string }) {
  // Server-side sanitized on publish and again on render (RD-1).
  const dataUrl = `data:image/svg+xml;utf8,${encodeURIComponent(content)}`;
  return (
    <div data-testid="svg-viewer" className="diagram-canvas diagram-canvas--svg print-surface">
      <img src={dataUrl} alt="SVG artifact" />
    </div>
  );
}

export interface CollabSurfaceProps {
  editable: boolean;
  user: { name: string; color: string };
  onReadOnly?: () => void;
  onAccessRevoked?: () => void;
  onSelectionChange?: (elementIds: string[]) => void;
  onCommentPosted?: () => void;
  onSave?: () => void;
  saving?: boolean;
  onDone?: () => void;
}

export interface ViewerSwitchProps {
  artifact: ArtifactView;
  version: VersionView;
  url: string;
  maxDownloadBytes: number;
  /** When set, renders the editable variant for the current user. */
  editing?: boolean;
  onEditContent?: (content: string) => void;
  /** Live co-editing surface for Markdown, slides, and Excalidraw (ED-2). */
  collab?: CollabSurfaceProps | undefined;
  /** Reveal the passive sandbox status bar above HTML/React iframes. */
  showSandboxStatus?: boolean | undefined;
  /** Called when text is selected inside an HTML/React sandboxed iframe. */
  onSandboxSelection?: ((quote: string) => void) | undefined;
  /** Unsaved draft content while editing non-Yjs editable types (CSV / Board). */
  draftContent?: string | undefined;
  comments?: CommentView[] | undefined;
  canComment?: boolean | undefined;
  onCommentPosted?: (() => void) | undefined;
  /** Live save indicator state for instant-save viewers (Task Board). */
  saveState?: 'idle' | 'saving' | 'saved' | undefined;
  /** Live SSE agent runs (latest steps + elapsed time) for card thread indicators (Task Board). */
  agentProgress?: AgentRunLiveView[] | undefined;
  /** Reactions are disabled on public artifacts (CO-3); forwarded to the board drawer. */
  canReact?: boolean | undefined;
  /** Owners/editors may cancel any run with 🚫; otherwise only the comment's author may. */
  canCancelAnyRun?: boolean | undefined;
  /** Signed-in user's email, used to tell the viewer's own comments apart in the board drawer. */
  currentUserEmail?: string | null | undefined;
  /** EX-2: receives the sandboxed frame's snapshot capturer while an HTML/React preview is connected. */
  onRegisterSnapshot?: ((capture: (() => Promise<SandboxSnapshot>) | null) => void) | undefined;
  /** Receives the sandboxed frame's region-annotation bridge handle while an HTML/React preview is mounted. */
  onRegisterRegionBridge?: ((bridge: SandboxRegionBridge | null) => void) | undefined;
  /** Receives the read-only Excalidraw viewport bridge while an Excalidraw viewer is mounted. */
  onRegisterExcalidrawBridge?: ((bridge: ExcalidrawRegionBridge | null) => void) | undefined;
  /** Exact-version render document carried by the viewer descriptor (avoids a second request). */
  renderDoc?: RenderDoc | null | undefined;
  /** ⌘/Ctrl+S inside an inline source editor (Code, JSON, Plain text). */
  onSaveShortcut?: (() => void) | undefined;
  /** HTML/React: the app's reported edge colour, for the adaptive contrast edge. */
  onAppearance?: ((background: string) => void) | undefined;
}

const loadMarkdownCollab = () =>
  import('../editors/MarkdownCollabEditor').then((module) => module.MarkdownCollabEditor);
const loadSlidesCollab = () =>
  import('../editors/SlidesCollabEditor').then((module) => module.SlidesCollabEditor);
const loadExcalidrawCollab = () =>
  import('../editors/ExcalidrawCollabEditor').then((module) => module.ExcalidrawCollabEditor);

/** Lazy wrapper so TipTap/Yjs/Excalidraw stay out of the initial bundle. */
function useCollabComponent<T>(loader: () => Promise<T>): T | null {
  const [component, setComponent] = useState<T | null>(null);
  useEffect(() => {
    let cancelled = false;
    void loader().then((loaded) => {
      if (!cancelled) setComponent(() => loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [loader]);
  return component;
}

function MarkdownCollabSurface({ slug, ...rest }: CollabSurfaceProps & { slug: string }) {
  const Component = useCollabComponent(loadMarkdownCollab);
  if (!Component) {
    return <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-6 text-sm text-[var(--color-muted)]">Connecting editor…</div>;
  }
  return <Component slug={slug} {...rest} />;
}

function SlidesCollabSurface({ slug, ...rest }: CollabSurfaceProps & { slug: string }) {
  const Component = useCollabComponent(loadSlidesCollab);
  if (!Component) {
    return <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-6 text-sm text-[var(--color-muted)]">Loading slides…</div>;
  }
  return <Component slug={slug} {...rest} />;
}

function ExcalidrawCollabSurface({ slug, ...rest }: CollabSurfaceProps & { slug: string }) {
  const Component = useCollabComponent(loadExcalidrawCollab);
  if (!Component) {
    return <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-6 text-sm text-[var(--color-muted)]">Loading whiteboard…</div>;
  }
  return <Component slug={slug} {...rest} />;
}

/** Reading time + word count for the paper outline rail (Markdown syntax stripped roughly). */
export function readingStats(content: string): { words: number; minutes: number } {
  const text = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~|-]+/g, ' ');
  const words = text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
  return { words, minutes: Math.max(1, Math.round(words / 220)) };
}

function ReadingMeta({ content }: { content: string }) {
  const { words, minutes } = useMemo(() => readingStats(content), [content]);
  return (
    <div className="md-paper__meta" data-testid="markdown-reading-meta" data-print-hide>
      <span>{minutes} min read</span>
      <span className="md-paper__meta-dot" aria-hidden="true">
        ·
      </span>
      <span>
        {words.toLocaleString()} {words === 1 ? 'word' : 'words'}
      </span>
    </div>
  );
}

function MarkdownReadOnlySurface({ content }: { content: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const getContainer = useCallback(() => containerRef.current, []);
  return (
    <div data-testid="markdown-readonly-viewer" className="md-paper">
      <article ref={containerRef} className="md-paper__page">
        <ReadingMeta content={content} />
        <MarkdownViewer content={withMathPlaceholders(content)} />
      </article>
      <aside className="md-paper__aside" data-print-hide>
        <DocumentOutline getContainer={getContainer} deps={[content]} />
      </aside>
    </div>
  );
}

/**
 * True while the nearest artifact reader is viewport-filled. The slide stage then scales with
 * `contain`, so the deck's gradient reaches the viewport bottom without pushing the controls,
 * filmstrip or notes off the page.
 */
function useReaderViewportFill(ref: { readonly current: HTMLElement | null }): boolean {
  const [filled, setFilled] = useState(false);
  useEffect(() => {
    const reader = ref.current?.closest<HTMLElement>('.workspace-reader[data-reader-fill]');
    if (!reader) return;
    const sync = (): void => setFilled(reader.dataset.readerFill === 'viewport');
    sync();
    if (typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(sync);
    observer.observe(reader, { attributeFilter: ['data-reader-fill'] });
    return () => observer.disconnect();
  }, [ref]);
  return filled;
}

function SlidesReadOnlyViewer({ content }: { content: string }) {
  const slides = useMemo(() => splitSlides(content), [content]);
  const [index, setIndex] = useState(1);
  const { targetRef, presenting, start, stop } = useSlidePresenter();
  const viewportFill = useReaderViewportFill(targetRef);

  const clampedIndex = Math.min(Math.max(index, 1), slides.length);
  const current = slides[clampedIndex - 1] ?? slides[0] ?? { index: 1, markdown: '', notes: '' };

  const go = useCallback(
    (next: number) => {
      const target = Math.min(Math.max(next, 1), slides.length);
      setIndex(target);
      window.history.replaceState(window.history.state, '', slideAnchor(target));
    },
    [slides.length],
  );

  const swipe = useSwipe((direction) => go(current.index + direction));

  useEffect(() => {
    const fromHash = (): void => {
      const match = window.location.hash.match(/^#slide-(\d+)$/);
      if (match) setIndex(Math.max(1, Number(match[1])));
    };
    const onGoto = (event: Event): void => {
      const detail = (event as CustomEvent<{ index?: number }>).detail;
      if (typeof detail?.index === 'number') setIndex(Math.max(1, detail.index));
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    window.addEventListener(ANCHOR_EVENTS.gotoSlide, onGoto);
    return () => {
      window.removeEventListener('hashchange', fromHash);
      window.removeEventListener(ANCHOR_EVENTS.gotoSlide, onGoto);
    };
  }, []);

  useEffect(() => {
    window.__curioSlideIndex = current.index;
    window.dispatchEvent(new CustomEvent('curio:slide-changed', { detail: { index: current.index } }));
  }, [current.index]);

  useEffect(() => {
    return () => {
      delete window.__curioSlideIndex;
    };
  }, []);

  usePresentKeys(presenting, current.index, go, stop);

  return (
    <div
      ref={targetRef}
      data-testid="slides-readonly-viewer"
      className={`slides-deck ${presenting ? 'slides-present is-presenting' : ''}`}
      {...(presenting ? { role: 'dialog', 'aria-modal': true, 'aria-label': 'Presentation' } : {})}
    >
      <div {...swipe} className="touch-swipe slides-reader-page slides-deck__stage">
        <SlideCanvas
          index={current.index}
          contentKey={current.markdown}
          fit={presenting || viewportFill ? 'contain' : 'width'}
        >
          <MarkdownViewer slide content={withMathPlaceholders(current.markdown)} />
        </SlideCanvas>
      </div>
      <div className="slides-deck__controls" data-print-hide>
        <button
          type="button"
          className="slides-deck__round"
          aria-label="Previous slide"
          onClick={() => go(current.index - 1)}
          disabled={current.index <= 1}
        >
          ‹
        </button>
        <span data-testid="slides-reader-counter">
          {current.index} / {slides.length}
        </span>
        <button
          type="button"
          className="slides-deck__round"
          aria-label="Next slide"
          onClick={() => go(current.index + 1)}
          disabled={current.index >= slides.length}
        >
          ›
        </button>
        {presenting ? null : (
          <a href={slideAnchor(current.index)} className="slides-deck__anchor">
            {slideAnchor(current.index)}
          </a>
        )}
        <button type="button" className="slides-deck__present" onClick={presenting ? stop : start}>
          {presenting ? (
            'Exit present'
          ) : (
            <>
              <span aria-hidden="true">▶</span>Present
            </>
          )}
        </button>
      </div>
      {presenting ? null : <SlideFilmstrip slides={slides} current={current.index} onSelect={go} />}
      {current.notes && !presenting ? (
        <div className="slides-deck__notes">
          <span className="slides-deck__notes-label">Speaker notes</span>
          <p className="m-0 whitespace-pre-wrap">{current.notes}</p>
        </div>
      ) : null}
    </div>
  );
}

function ExcalidrawReadOnlyViewer({
  content,
  onRegisterExcalidrawBridge,
}: {
  content: string;
  onRegisterExcalidrawBridge?: ((bridge: ExcalidrawRegionBridge | null) => void) | undefined;
}) {
  const [library, setLibrary] = useState<typeof import('@excalidraw/excalidraw') | null>(null);
  const [canvas, setCanvas] = useState<ExcalidrawImperativeAPI | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const Excalidraw = library?.Excalidraw;
  const [visibleCount, setVisibleCount] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const { resolved } = useTheme();
  const excalidrawTheme = resolved === 'dark' ? 'dark' : 'light';

  useEffect(() => {
    let cancelled = false;
    (window as Window & { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH = '/vendor/excalidraw/';
    void Promise.all([import('@excalidraw/excalidraw'), import('@excalidraw/excalidraw/index.css')])
      .then(([mod]) => {
        if (!cancelled) setLibrary(mod);
      })
      .catch((err: Error) => {
        if (!cancelled) setLoadError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const initialData = useMemo(() => {
    try {
      const parsed = JSON.parse(content) as { elements?: unknown[]; appState?: Record<string, unknown> };
      const rawElements = Array.isArray(parsed.elements) ? parsed.elements : [];
      // Excalidraw's `restoreElements` reads `el.points.length` on linear elements without
      // guarding for missing `points`; normalize minimal agent-authored elements defensively.
      const elements = rawElements.map((entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        const el = entry as Record<string, unknown>;
        if ((el.type === 'arrow' || el.type === 'line' || el.type === 'freedraw') && !Array.isArray(el.points)) {
          const w = typeof el.width === 'number' ? el.width : 1;
          const h = typeof el.height === 'number' ? el.height : 0;
          return { ...el, points: [[0, 0], [w, h]] };
        }
        return el;
      });
      return {
        elements,
        appState: { ...(parsed.appState ?? {}), viewModeEnabled: true },
      };
    } catch {
      return { elements: [], appState: { viewModeEnabled: true } };
    }
  }, [content]);

  // Excalidraw consumes initialData once. Update the mounted scene in place so
  // remote changes (including deletions) do not reset the reader's pan or zoom.
  const fittedRef = useRef(false);
  // Hidden until the first fit has painted, so the drawing opens centered instead of jumping there.
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    if (revealed) return;
    const timer = window.setTimeout(() => setRevealed(true), EXCALIDRAW_REVEAL_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [revealed]);
  useEffect(() => {
    if (!library || !canvas) return;
    const elements = library.restoreElements(initialData.elements as Parameters<typeof library.restoreElements>[0], null);
    canvas.updateScene({ elements });
    setVisibleCount(canvas.getSceneElements().length);
    // Open centered and fitted once; later live updates keep the reader's own pan and zoom.
    if (!fittedRef.current) {
      fittedRef.current = true;
      fitExcalidrawScene(canvas, () => setRevealed(true));
    }
  }, [library, canvas, initialData]);

  useEffect(() => {
    if (!canvas || !onRegisterExcalidrawBridge) return;
    const bridge: ExcalidrawRegionBridge = {
      getContainer: () => containerRef.current,
      getViewportState: () => {
        const state = canvas.getAppState();
        const zoom = typeof state.zoom?.value === 'number' && state.zoom.value > 0 ? state.zoom.value : 1;
        return {
          scrollX: typeof state.scrollX === 'number' ? state.scrollX : 0,
          scrollY: typeof state.scrollY === 'number' ? state.scrollY : 0,
          zoom,
          width: typeof state.width === 'number' && state.width > 0 ? state.width : containerRef.current?.clientWidth ?? 1,
          height: typeof state.height === 'number' && state.height > 0 ? state.height : containerRef.current?.clientHeight ?? 1,
        };
      },
      getElements: () =>
        canvas.getSceneElements().map((el) => ({
          id: el.id,
          type: el.type,
          x: el.x,
          y: el.y,
          width: el.width,
          height: el.height,
          ...('text' in el && typeof (el as { text?: unknown }).text === 'string'
            ? { text: (el as { text: string }).text }
            : {}),
        })),
      scrollToSceneRect: (rect) => {
        const state = canvas.getAppState();
        const zoom = typeof state.zoom?.value === 'number' && state.zoom.value > 0 ? state.zoom.value : 1;
        const w = typeof state.width === 'number' && state.width > 0 ? state.width : containerRef.current?.clientWidth ?? 800;
        const h = typeof state.height === 'number' && state.height > 0 ? state.height : containerRef.current?.clientHeight ?? 600;
        const centerX = rect.x + rect.width / 2;
        const centerY = rect.y + rect.height / 2;
        canvas.updateScene({
          appState: {
            scrollX: w / (2 * zoom) - centerX,
            scrollY: h / (2 * zoom) - centerY,
          },
        });
      },
      subscribeScroll: (listener) => canvas.onScrollChange(() => listener()),
    };
    onRegisterExcalidrawBridge(bridge);
    return () => {
      onRegisterExcalidrawBridge(null);
    };
  }, [canvas, onRegisterExcalidrawBridge]);

  if (loadError) {
    return (
      <div className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-4 text-sm text-[var(--color-danger)]">
        Could not load Excalidraw viewer: {loadError}
      </div>
    );
  }
  if (!Excalidraw) {
    return (
      <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-6 text-sm text-[var(--color-muted)]">
        Loading whiteboard…
      </div>
    );
  }
  return (
    <div
      ref={containerRef}
      data-testid="excalidraw-readonly-viewer"
      role="region"
      aria-label={`Whiteboard: ${visibleCount} visible ${visibleCount === 1 ? 'element' : 'elements'}`}
      className="diagram-canvas diagram-canvas--excalidraw h-[calc(100dvh-3rem)]"
      data-fitting={revealed ? undefined : 'true'}
    >
      <Excalidraw
        excalidrawAPI={setCanvas}
        theme={excalidrawTheme}
        viewModeEnabled
        initialData={initialData as ExcalidrawProps['initialData']}
      />
      <div className="diagram-dots-overlay" aria-hidden="true" data-print-hide />
    </div>
  );
}

function SandboxViewerSurface({
  slug,
  version,
  url,
  maxDownloadBytes,
  storageMode,
  showSandboxStatus,
  onSandboxSelection,
  onRegisterSnapshot,
  onRegisterRegionBridge,
  renderDoc,
  onAppearance,
}: {
  slug: string;
  version: number;
  url: string;
  maxDownloadBytes: number;
  storageMode: 'shared' | 'personal' | null;
  showSandboxStatus: boolean;
  onSandboxSelection?: ((quote: string) => void) | undefined;
  onRegisterSnapshot?: ((capture: (() => Promise<SandboxSnapshot>) | null) => void) | undefined;
  onRegisterRegionBridge?: ((bridge: SandboxRegionBridge | null) => void) | undefined;
  renderDoc?: RenderDoc | null | undefined;
  onAppearance?: ((background: string) => void) | undefined;
}) {
  const { doc, error } = useRenderDoc(slug, version, renderDoc);
  if (error) return <div className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-4 text-sm text-[var(--color-danger)]">{error}</div>;
  if (!doc) return <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-6 text-sm text-[var(--color-muted)]">Loading sandbox…</div>;
  return (
    <SandboxFrame
      doc={doc}
      url={url}
      maxDownloadBytes={maxDownloadBytes}
      storageMode={storageMode}
      showStatusBar={showSandboxStatus}
      onSelectionQuote={onSandboxSelection}
      onRegisterSnapshot={onRegisterSnapshot}
      onRegisterRegionBridge={onRegisterRegionBridge}
      onAppearance={onAppearance}
    />
  );
}

export function ViewerSwitch(props: ViewerSwitchProps) {
  const { slug } = props.artifact;
  const ids = props.version.local_asset_ids;
  const resolve = useMemo(() => localImageResolver(slug, ids), [slug, ids]);
  return (
    <LocalAssetContext.Provider value={resolve}>
      <ViewerContent {...props} />
    </LocalAssetContext.Provider>
  );
}

function ViewerContent({
  artifact,
  version,
  url,
  maxDownloadBytes,
  editing,
  onEditContent,
  collab,
  showSandboxStatus = false,
  onSandboxSelection,
  draftContent,
  comments,
  canComment,
  onCommentPosted,
  saveState,
  agentProgress,
  canReact = false,
  canCancelAnyRun = false,
  currentUserEmail,
  onRegisterSnapshot,
  onRegisterRegionBridge,
  onRegisterExcalidrawBridge,
  renderDoc,
  onSaveShortcut,
  onAppearance,
}: ViewerSwitchProps) {
  if (collab && version.type === 'text/markdown') {
    return <MarkdownCollabSurface slug={artifact.slug} {...collab} />;
  }
  if (collab && version.type === 'application/vnd.curio.slides') {
    return (
      <SlidesCollabSurface
        slug={artifact.slug}
        editable={collab.editable}
        user={collab.user}
        {...(collab.onReadOnly ? { onReadOnly: collab.onReadOnly } : {})}
        {...(collab.onAccessRevoked ? { onAccessRevoked: collab.onAccessRevoked } : {})}
        {...(collab.onSelectionChange ? { onSelectionChange: collab.onSelectionChange } : {})}
      />
    );
  }
  if (collab && version.type === 'application/vnd.excalidraw+json') {
    return (
      <ExcalidrawCollabSurface
        slug={artifact.slug}
        editable={collab.editable}
        user={collab.user}
        {...(collab.onReadOnly ? { onReadOnly: collab.onReadOnly } : {})}
        {...(collab.onAccessRevoked ? { onAccessRevoked: collab.onAccessRevoked } : {})}
        {...(collab.onSelectionChange ? { onSelectionChange: collab.onSelectionChange } : {})}
      />
    );
  }
  const content = version.content ?? '';
  const type = version.type;

  if (type === 'application/vnd.curio.slides') {
    return <SlidesReadOnlyViewer content={content} />;
  }
  if (type === 'application/vnd.excalidraw+json') {
    return (
      <ExcalidrawReadOnlyViewer
        key={artifact.slug}
        content={content}
        onRegisterExcalidrawBridge={onRegisterExcalidrawBridge}
      />
    );
  }
  if (type === 'text/html' || type === 'application/vnd.curio.react') {
    return (
      <SandboxViewerSurface
        slug={artifact.slug}
        version={version.version}
        url={url}
        maxDownloadBytes={maxDownloadBytes}
        storageMode={artifact.storage_mode}
        showSandboxStatus={showSandboxStatus}
        onSandboxSelection={onSandboxSelection}
        onRegisterSnapshot={onRegisterSnapshot}
        onRegisterRegionBridge={onRegisterRegionBridge}
        renderDoc={renderDoc}
        onAppearance={onAppearance}
      />
    );
  }
  if (type === 'text/markdown') {
    if (editing && onEditContent) {
      return <MarkdownEditorSurface content={draftContent !== undefined ? draftContent : content} onChange={onEditContent} />;
    }
    return <MarkdownReadOnlySurface content={content} />;
  }
  if (type === 'application/vnd.curio.board+json') {
    return (
      <Suspense
        fallback={
          <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-6 text-sm text-[var(--color-muted)]">
            Loading board…
          </div>
        }
      >
        <LazyBoardViewer
          slug={artifact.slug}
          content={editing && draftContent !== undefined ? draftContent : content}
          editable={Boolean(editing && onEditContent)}
          {...(onEditContent ? { onChange: onEditContent } : {})}
          comments={comments ?? []}
          canComment={Boolean(canComment)}
          canReact={Boolean(canReact)}
          canCancelAnyRun={Boolean(canCancelAnyRun)}
          {...(currentUserEmail !== undefined ? { currentUserEmail } : {})}
          {...(onCommentPosted ? { onCommentPosted } : {})}
          {...(saveState ? { saveState } : {})}
          {...(agentProgress ? { agentProgress } : {})}
        />
      </Suspense>
    );
  }
  if (type === 'text/csv') {
    if (editing && onEditContent) {
      return (
        <Suspense
          fallback={
            <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-6 text-sm text-[var(--color-muted)]">
              Loading table editor…
            </div>
          }
        >
          <LazyCsvGridEditor
            content={draftContent !== undefined ? draftContent : content}
            readOnly={false}
            onChange={onEditContent}
          />
        </Suspense>
      );
    }
    return <CsvViewer content={content} />;
  }
  const sourceKind =
    type === 'application/vnd.curio.code' ? 'code' : type === 'application/json' ? 'json' : type === 'text/plain' ? 'text' : null;
  if (sourceKind && editing && onEditContent) {
    return (
      <Suspense
        fallback={
          <div className="border border-[var(--color-line)] bg-[var(--color-surface)] p-6 text-sm text-[var(--color-muted)]">
            Loading editor…
          </div>
        }
      >
        <LazySourceEditor
          kind={sourceKind}
          content={draftContent !== undefined ? draftContent : content}
          onChange={onEditContent}
          language={version.language}
          title={artifact.title}
          {...(onSaveShortcut ? { onSave: onSaveShortcut } : {})}
        />
      </Suspense>
    );
  }
  if (type === 'image/svg+xml') return <SvgViewer content={content} />;
  if (type === 'application/vnd.curio.mermaid') return <MermaidViewer key={`${artifact.slug}:${version.version}`} content={content} />;
  if (type === 'application/json') return <JsonViewer content={content} title={artifact.title} />;
  if (type === 'application/vnd.curio.code') return <CodeViewer content={content} language={version.language} title={artifact.title} />;
  return <PlainViewer content={content} title={artifact.title} />;
}

/** Lazy import wrapper so the TipTap bundle stays out of the initial payload. */
function MarkdownEditorSurface({ content, onChange }: { content: string; onChange: (next: string) => void }) {
  const [Editor, setEditor] = useState<null | ((props: { content: string; onChange: (next: string) => void }) => ReactElement)>(null);
  useEffect(() => {
    let cancelled = false;
    void import('../editors/TipTapMarkdownEditor').then((mod) => {
      if (!cancelled) setEditor(() => mod.TipTapMarkdownEditor);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  if (!Editor) return <MarkdownViewer content={withMathPlaceholders(content)} />;
  return <Editor content={content} onChange={onChange} />;
}

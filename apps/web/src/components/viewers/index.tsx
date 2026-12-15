import { LocalAssetContext, localImageResolver } from '../../lib/localAssets';
import { lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useSwipe } from '../../lib/touch';
import { slideAnchor, splitSlides } from '@curio/shared/slides';
import type { ExcalidrawImperativeAPI, ExcalidrawProps } from '@excalidraw/excalidraw/types';
import { api, type AgentRunLiveView, type ArtifactView, type CommentView, type VersionView, type RenderDoc } from '../../lib/api';
import { ANCHOR_EVENTS } from '../../lib/anchors';
import { renderSanitizedInto, sanitizedSvgNode } from '../../lib/safeDom';
import { SandboxFrame } from '../SandboxFrame';
import type { SandboxSnapshot } from '../../lib/bridge';
import { DocumentOutline } from '../DocumentOutline';
import { excelColumnLabel, isNumericCell, parseCsv } from '../../lib/csv';
import { useTheme } from '../../lib/theme';
import { AnchorNotice, assignHeadingIds, slugifyHeading, useAnchorJump } from '../../lib/headingAnchors';
import { calloutClass, detectCallout } from '../../lib/callouts';
import { renderDocMatches } from '../../lib/viewerLoad';
import './media-viewers.css';

const LazyBoardViewer = lazy(() =>
  import('./BoardViewer').then((module) => ({ default: module.BoardViewer })),
);
const LazyCsvGridEditor = lazy(() =>
  import('../editors/CsvGridEditor').then((module) => ({ default: module.CsvGridEditor })),
);

/** Yield to the main thread during heavy highlighting so user interactions stay snappy (INP). */
async function yieldToMain(): Promise<void> {
  const sched = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof sched?.yield === 'function') {
    await sched.yield();
    return;
  }
  await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
}

const MERMAID_DIRECTIVE_RE =
  /^(graph|flowchart|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie|journey|mindmap|timeline|quadrantChart)\b/;

let nextMermaidRenderId = 0;
let mermaidInitialized = false;

function nextMermaidId(prefix: string): string {
  nextMermaidRenderId += 1;
  return `${prefix}-${nextMermaidRenderId}`;
}

export { slugifyHeading };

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

/** Sanitized GFM with syntax highlighting, KaTeX math and Mermaid diagrams (RD-1). */
export function MarkdownViewer({ content, slide = false }: MarkdownViewerProps) {
  // `marked` is fetched on demand like highlight.js, KaTeX and Mermaid below, so its cost is
  // only paid by Markdown views. The body mounts once the HTML exists, which keeps the
  // heading-id and anchor-jump effects running against rendered content exactly as before.
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void import('marked').then(({ marked }) => {
      if (!cancelled) setHtml(marked.parse(content, { gfm: true, async: false, breaks: false }) as string);
    });
    return () => {
      cancelled = true;
    };
  }, [content]);

  return (
    <div className={`print-surface ${slide ? '' : 'min-h-[calc(100dvh-3rem)]'} bg-[var(--color-surface)] px-6 py-8 sm:px-10`}>
      {html === null ? null : <MarkdownBody html={html} slide={slide} />}
    </div>
  );
}

function MarkdownBody({ html, slide }: { html: string; slide: boolean }) {
  const resolveImage = useContext(LocalAssetContext);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    let cancelled = false;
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
                  htmlLabels: false,
                  flowchart: { htmlLabels: false },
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

  // CM-6: headings get stable, slugified ids so `/a/:slug#heading` works on Markdown.
  useEffect(() => {
    if (ref.current) assignHeadingIds(ref.current);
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

/** Render math placeholders for `$...$` / `$$...$$` blocks into the sanitized markdown HTML. */
export function withMathPlaceholders(content: string): string {
  return content
    .replace(/\$\$([^$]+)\$\$/g, (_match, expr: string) => `<span data-math="block">${expr.trim()}</span>`)
    .replace(/\$([^$\n]+)\$/g, (_match, expr: string) => `<span data-math="inline">${expr.trim()}</span>`);
}

export function CsvViewer({ content }: { content: string }) {
  const rows = useMemo(() => parseCsv(content), [content]);
  const [header, ...body] = rows;
  const colCount = useMemo(
    () => rows.reduce((max, row) => Math.max(max, row.length), 0),
    [rows],
  );
  const [selected, setSelected] = useState<{ row: number; col: number }>({ row: 0, col: 0 });
  const activeValue = rows[selected.row]?.[selected.col] ?? '';
  const activeRef = `${excelColumnLabel(selected.col)}${selected.row + 1}`;

  return (
    <div className="csv-sheet csv-reader print-surface" data-testid="csv-sheet-viewer">
      <div className="csv-sheet__bar" data-print-hide>
        <span className="csv-sheet__lead">
          <span className="csv-sheet__badge">CSV</span>
          <span className="csv-sheet__meta">
            {body.length} {body.length === 1 ? 'row' : 'rows'} · {colCount} {colCount === 1 ? 'column' : 'columns'}
          </span>
        </span>
      </div>
      <div className="csv-sheet__formula" data-print-hide>
        <span className="csv-sheet__cellref" data-testid="csv-cell-ref">{activeRef}</span>
        <span className="csv-sheet__fx" aria-hidden="true">fx</span>
        <span className="csv-sheet__formula-val" title={activeValue}>
          {activeValue || '—'}
        </span>
      </div>
      <div className="csv-sheet__scroll curio-scrollbar" role="region" aria-label="Data table" tabIndex={0}>
        <table className="csv-sheet__table">
          <thead>
            {colCount > 0 ? (
              <tr className="csv-sheet__letters" data-print-hide>
                <th className="csv-sheet__corner" aria-hidden="true" />
                {Array.from({ length: colCount }, (_, index) => (
                  <th key={index} scope="col">
                    {excelColumnLabel(index)}
                  </th>
                ))}
              </tr>
            ) : null}
            {header ? (
              <tr className="csv-sheet__header-row">
                <th className="csv-sheet__gutter" scope="row" data-print-hide>1</th>
                {Array.from({ length: colCount }, (_, index) => {
                  const cell = header[index] ?? '';
                  const isSelected = selected.row === 0 && selected.col === index;
                  return (
                    <th
                      key={index}
                      scope="col"
                      onClick={() => setSelected({ row: 0, col: index })}
                      className={isSelected ? 'is-selected' : undefined}
                    >
                      {cell}
                    </th>
                  );
                })}
              </tr>
            ) : null}
          </thead>
          <tbody className="csv-sheet__body">
            {body.map((row, rowIndex) => (
              <tr key={rowIndex}>
                <th className="csv-sheet__gutter" scope="row" data-print-hide>
                  {rowIndex + 2}
                </th>
                {Array.from({ length: colCount }, (_, cellIndex) => {
                  const cell = row[cellIndex] ?? '';
                  const isSelected = selected.row === rowIndex + 1 && selected.col === cellIndex;
                  return (
                    <td
                      key={cellIndex}
                      data-row={rowIndex}
                      data-col={cellIndex}
                      onClick={() => setSelected({ row: rowIndex + 1, col: cellIndex })}
                      className={`csv-sheet__cell${isNumericCell(cell) ? ' is-numeric' : ''}${isSelected ? ' is-selected' : ''}`}
                    >
                      {cell}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parseLineHash(): number | null {
  const match = /^#L(\d+)$/i.exec(window.location.hash);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isInteger(num) && num >= 1 ? num : null;
}

/**
 * Shared pastebin/snippet viewer for `application/vnd.curio.code` and `text/plain`:
 * toolbar (language pill, line count, byte size, Wrap toggle, Copy), clickable `#L<n>`
 * line-number gutter, active-line highlight, and optional highlight.js syntax coloring.
 */
function SnippetSurface({
  content,
  language,
  highlight,
}: {
  content: string;
  language: string | null;
  highlight: boolean;
}) {
  const [wrap, setWrap] = useState(!highlight);
  const [copied, setCopied] = useState(false);
  const [activeLine, setActiveLine] = useState<number | null>(() => parseLineHash());
  const codeRef = useRef<HTMLDivElement | null>(null);
  const lines = useMemo(() => content.replace(/\r\n/g, '\n').split('\n'), [content]);
  const byteSize = useMemo(() => new TextEncoder().encode(content).byteLength, [content]);

  useEffect(() => {
    const onHash = () => setActiveLine(parseLineHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    if (!activeLine) return;
    const row = document.getElementById(`L${activeLine}`);
    row?.scrollIntoView({ block: 'center' });
  }, [activeLine]);

  useEffect(() => {
    const container = codeRef.current;
    if (!container || !highlight) return;
    let cancelled = false;
    void (async () => {
      const hljs = (await import('highlight.js/lib/common')).default;
      if (cancelled || !codeRef.current) return;
      const lineNodes = codeRef.current.querySelectorAll<HTMLElement>('[data-snippet-code]');
      const lang = language && hljs.getLanguage(language) ? language : null;
      const CHUNK_SIZE = 60;
      for (let idx = 0; idx < lineNodes.length; idx += 1) {
        if (cancelled) return;
        const node = lineNodes[idx];
        if (!node) continue;
        const lineText = lines[idx] ?? '';
        if (!lineText) {
          node.textContent = '';
          continue;
        }
        node.removeAttribute('data-highlighted');
        node.className = lang ? `language-${lang}` : '';
        node.textContent = lineText;
        hljs.highlightElement(node);
        if ((idx + 1) % CHUNK_SIZE === 0 && idx + 1 < lineNodes.length) {
          await yieldToMain();
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [lines, language, highlight]);

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API unavailable in restricted contexts.
    }
  };

  const selectLine = (lineNum: number) => {
    setActiveLine(lineNum);
    window.history.replaceState(null, '', `#L${lineNum}`);
  };

  return (
    <div
      className="print-surface flex min-h-full flex-col bg-[var(--color-code-bg)] text-[var(--color-code-ink)]"
      data-testid="snippet-viewer"
    >
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-line)] bg-[var(--color-surface-weak)] px-4 py-2 text-xs text-[var(--color-ink)]"
        data-testid="snippet-toolbar"
        data-print-hide
      >
        <div className="flex items-center gap-2 font-mono">
          <span
            className="border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-0.5 text-[11px] uppercase tracking-wide"
            data-testid="snippet-language-badge"
          >
            {language ? language : 'plain text'}
          </span>
          <span className="text-[var(--color-muted)]">
            {lines.length} {lines.length === 1 ? 'line' : 'lines'} · {formatBytesShort(byteSize)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-pressed={wrap}
            onClick={() => setWrap((w) => !w)}
            data-testid="snippet-wrap-toggle"
            className={`border px-2.5 py-1 font-mono text-[11px] ${
              wrap
                ? 'border-[var(--color-ink)] bg-[var(--color-ink)] text-[var(--color-ink-inverted)]'
                : 'border-[var(--color-line-strong)] bg-[var(--color-surface)] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]'
            }`}
          >
            {wrap ? 'Wrap: on' : 'Wrap: off'}
          </button>
          <button
            type="button"
            onClick={() => void copyAll()}
            data-testid="snippet-copy-button"
            className="border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>

      <div ref={codeRef} className="flex-1 overflow-auto py-3 font-mono text-sm leading-6">
        <table className="w-full border-collapse">
          <tbody>
            {lines.map((lineText, idx) => {
              const lineNum = idx + 1;
              const isSelected = activeLine === lineNum;
              return (
                <tr
                  key={lineNum}
                  id={`L${lineNum}`}
                  data-line={lineNum}
                  data-selected={isSelected ? 'true' : undefined}
                  className={isSelected ? 'bg-white/15' : undefined}
                >
                  <td className="w-12 select-none border-r border-white/15 pr-3 pl-3 text-right align-top text-xs text-neutral-400">
                    <a
                      href={`#L${lineNum}`}
                      onClick={(event) => {
                        event.preventDefault();
                        selectLine(lineNum);
                      }}
                      data-testid={`snippet-line-link-${lineNum}`}
                      className="block hover:text-[var(--color-code-ink)] hover:underline"
                    >
                      {lineNum}
                    </a>
                  </td>
                  <td
                    className={`px-4 align-top ${wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}`}
                  >
                    <code data-snippet-code>{lineText || '\u00A0'}</code>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function CodeViewer({ content, language }: { content: string; language: string | null }) {
  return <SnippetSurface content={content} language={language} highlight={true} />;
}

export function JsonViewer({ content }: { content: string }) {
  const formatted = useMemo(() => {
    try {
      return JSON.stringify(JSON.parse(content), null, 2);
    } catch {
      return content;
    }
  }, [content]);
  return <CodeViewer content={formatted} language="json" />;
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
            htmlLabels: false,
            flowchart: { htmlLabels: false },
          });
          mermaidInitialized = true;
          lastMermaidTheme = mermaidTheme;
        }
        const rendered = await mermaid.render(nextMermaidId('curio-diagram'), content);
        const node = sanitizedSvgNode(rendered.svg);
        if (!cancelled && node) container.replaceChildren(node);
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

export function PlainViewer({ content }: { content: string }) {
  return <SnippetSurface content={content} language={null} highlight={false} />;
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
  /** Exact-version render document carried by the viewer descriptor (avoids a second request). */
  renderDoc?: RenderDoc | null | undefined;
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

function MarkdownReadOnlySurface({ content }: { content: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const getContainer = useCallback(() => containerRef.current, []);
  return (
    <div
      data-testid="markdown-readonly-viewer"
      className="min-h-[calc(100dvh-3rem)] bg-[var(--color-surface)] xl:grid xl:grid-cols-[minmax(0,1fr)_15rem] xl:gap-4"
    >
      <div ref={containerRef} className="min-w-0">
        <MarkdownViewer content={withMathPlaceholders(content)} />
      </div>
      <div className="px-4 pb-6 xl:py-6 xl:pr-4 xl:pl-0">
        <DocumentOutline getContainer={getContainer} deps={[content]} />
      </div>
    </div>
  );
}

function SlidesReadOnlyViewer({ content }: { content: string }) {
  const slides = useMemo(() => splitSlides(content), [content]);
  const [index, setIndex] = useState(1);
  const [presenting, setPresenting] = useState(false);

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
  }, [current.index]);

  useEffect(() => {
    return () => {
      delete window.__curioSlideIndex;
    };
  }, []);

  useEffect(() => {
    if (!presenting) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'ArrowRight' || event.key === ' ') {
        event.preventDefault();
        go(index + 1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        go(index - 1);
      } else if (event.key === 'Escape') {
        setPresenting(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [presenting, index, go]);

  return (
    <div
      data-testid="slides-readonly-viewer"
      className={`border border-[var(--color-line)] bg-[var(--color-surface)] ${presenting ? 'slides-present fixed inset-0 z-50 flex flex-col p-8' : ''}`}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] p-2 text-xs" data-print-hide>
        <button
          type="button"
          onClick={() => go(current.index - 1)}
          disabled={current.index <= 1}
          className="border border-[var(--color-line)] px-2 py-1 disabled:opacity-40"
        >
          Prev
        </button>
        <span className="font-mono text-[var(--color-muted)]">
          Slide {current.index} / {slides.length}
        </span>
        <button
          type="button"
          onClick={() => go(current.index + 1)}
          disabled={current.index >= slides.length}
          className="border border-[var(--color-line)] px-2 py-1 disabled:opacity-40"
        >
          Next
        </button>
        <a
          href={slideAnchor(current.index)}
          className="font-mono text-[var(--color-muted)] underline"
        >
          {slideAnchor(current.index)}
        </a>
        <button
          type="button"
          onClick={() => setPresenting((p) => !p)}
          className="ml-auto border border-[var(--color-line)] px-2 py-1 hover:bg-[var(--color-surface-hover)]"
        >
          {presenting ? 'Exit present' : 'Present'}
        </button>
      </div>
      <div {...swipe} className={`touch-swipe slides-reader-page ${presenting ? 'mx-auto my-auto w-full max-w-4xl' : 'p-4'}`}>
        <MarkdownViewer slide content={withMathPlaceholders(current.markdown)} />
      </div>
      {current.notes && !presenting ? (
        <div className="border-t border-[var(--color-line)] bg-[var(--color-surface-weak)] px-4 py-3 text-xs text-[var(--color-muted)]">
          <p className="font-mono uppercase tracking-[0.12em]">Speaker notes</p>
          <p className="mt-1 whitespace-pre-wrap text-[var(--color-ink-soft)]">{current.notes}</p>
        </div>
      ) : null}
    </div>
  );
}

function ExcalidrawReadOnlyViewer({ content }: { content: string }) {
  const [library, setLibrary] = useState<typeof import('@excalidraw/excalidraw') | null>(null);
  const [canvas, setCanvas] = useState<ExcalidrawImperativeAPI | null>(null);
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
  useEffect(() => {
    if (!library || !canvas) return;
    const elements = library.restoreElements(initialData.elements as Parameters<typeof library.restoreElements>[0], null);
    canvas.updateScene({ elements });
    setVisibleCount(canvas.getSceneElements().length);
  }, [library, canvas, initialData]);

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
      data-testid="excalidraw-readonly-viewer"
      role="region"
      aria-label={`Whiteboard: ${visibleCount} visible ${visibleCount === 1 ? 'element' : 'elements'}`}
      className="diagram-canvas diagram-canvas--excalidraw h-[calc(100dvh-3rem)]"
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
  renderDoc,
}: {
  slug: string;
  version: number;
  url: string;
  maxDownloadBytes: number;
  storageMode: 'shared' | 'personal' | null;
  showSandboxStatus: boolean;
  onSandboxSelection?: ((quote: string) => void) | undefined;
  onRegisterSnapshot?: ((capture: (() => Promise<SandboxSnapshot>) | null) => void) | undefined;
  renderDoc?: RenderDoc | null | undefined;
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
  renderDoc,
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
    return <ExcalidrawReadOnlyViewer key={artifact.slug} content={content} />;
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
        renderDoc={renderDoc}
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
  if (type === 'image/svg+xml') return <SvgViewer content={content} />;
  if (type === 'application/vnd.curio.mermaid') return <MermaidViewer key={`${artifact.slug}:${version.version}`} content={content} />;
  if (type === 'application/json') return <JsonViewer content={content} />;
  if (type === 'application/vnd.curio.code') return <CodeViewer content={content} language={version.language} />;
  return <PlainViewer content={content} />;
}

/** Lazy import wrapper so the TipTap bundle stays out of the initial payload. */
function MarkdownEditorSurface({ content, onChange }: { content: string; onChange: (next: string) => void }) {
  const [Editor, setEditor] = useState<null | ((props: { content: string; onChange: (next: string) => void }) => ReactElement)>(null);
  useEffect(() => {
    void import('../editors/TipTapMarkdownEditor').then((mod) => {
      setEditor(() => mod.TipTapMarkdownEditor);
    });
  }, []);
  if (!Editor) return <MarkdownViewer content={withMathPlaceholders(content)} />;
  return <Editor content={content} onChange={onChange} />;
}

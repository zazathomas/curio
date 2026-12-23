import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { api, type RenderDoc } from '../../lib/api';
import { connectBridge } from '../../lib/bridge';
import { excelColumnLabel, isNumericCell, parseCsv } from '../../lib/csv';
import { sanitizedSvgNode } from '../../lib/safeDom';
import { SRCDOC_HOST_PATH } from '../../lib/sandboxMount';
import { useTheme } from '../../lib/theme';
import { naturalSizeMermaidSvg } from '../../lib/diagramFit';
import {
  PICTURE_FRESH_MS,
  appPictureKey,
  diagramPictureKey,
  loadThumbnailPictures,
  saveThumbnailPicture,
  thumbnailPicture,
} from '../../lib/thumbnailPictures';
import { LiteSlideBody, SlideCanvas } from '../viewers/SlideDeck';
import { COLUMN_ACCENTS } from '../viewers/boardPalette';
import { EXT_BY_LANGUAGE, ICON_BY_LANGUAGE, snippetFileName } from '../viewers/DocViewers';
import '../viewers/doc-viewers.css';
import '../viewers/media-viewers.css';
import '../viewers/board.css';
import './live-thumbnail.css';

/**
 * Live gallery thumbnails: the artifact's real reader (same CSS classes and structure as the
 * viewer), rendered from a trimmed current-version source, scaled down and cropped to the top
 * of the artifact "as when opened". It follows the app's light/dark theme like the reader does.
 *
 * Everything is inert and hidden from assistive tech (the card link carries the name), carries
 * no element ids or URL listeners (many cards share a page), and only mounts once the card is
 * near the viewport. HTML/React cards load the exact render document into the same
 * `sandbox="allow-scripts"` frame the viewer uses, with no capabilities at all.
 */

export interface LiveThumbnailArtifact {
  slug: string;
  type: string;
  title: string;
  current_version: number;
  thumbnail_source?: string | null | undefined;
  thumbnail_language?: string | null | undefined;
  thumbnail_render_doc?: RenderDoc | null | undefined;
}

/** Virtual page width the document readers lay out at before scaling into the card. */
const PAGE_WIDTH = 1120;
/** HTML/React frames render at a desktop viewport, then scale. */
const APP_WIDTH = 1280;
const APP_HEIGHT = 800;
const MAX_LINES = 32;
const MAX_CSV_ROWS = 22;

const SANDBOX_TYPES = new Set(['text/html', 'application/vnd.curio.react']);

/** True when the card can show a live render instead of the extracted preview artwork. */
export function hasLiveThumbnail(artifact: Pick<LiveThumbnailArtifact, 'type' | 'thumbnail_source'>): boolean {
  return SANDBOX_TYPES.has(artifact.type) || Boolean(artifact.thumbnail_source);
}

/** How long an app may take to draw itself before it replaces an outdated picture anyway. */
const SETTLE_LIMIT_MS = 2500;
const DIAGRAM_TYPES = new Set(['application/vnd.curio.mermaid', 'application/vnd.excalidraw+json']);

function pictureKeys(artifact: Pick<LiveThumbnailArtifact, 'slug' | 'type' | 'current_version' | 'thumbnail_source'>): string[] {
  if (SANDBOX_TYPES.has(artifact.type)) return [appPictureKey(artifact.slug)];
  if (!DIAGRAM_TYPES.has(artifact.type) || !artifact.thumbnail_source) return [];
  const source = artifact.thumbnail_source;
  return ['dark', 'light'].map((theme) => diagramPictureKey(artifact.type, source, theme));
}

/**
 * Get ready to paint these cards in their first frame: read their saved pictures, and start
 * downloading only the renderers that cards without a picture are about to need.
 */
export async function prepareThumbnails(
  artifacts: readonly Pick<LiveThumbnailArtifact, 'slug' | 'type' | 'current_version' | 'thumbnail_source'>[],
): Promise<void> {
  await loadThumbnailPictures(artifacts.flatMap(pictureKeys));
  const missing = (type: string): boolean =>
    artifacts.some((artifact) => artifact.type === type && pictureKeys(artifact).every((key) => !thumbnailPicture(key)));
  if (missing('application/vnd.curio.mermaid')) void import('mermaid').catch(() => undefined);
  if (missing('application/vnd.excalidraw+json')) void import('@excalidraw/excalidraw').catch(() => undefined);
  if (artifacts.some((artifact) => artifact.type === 'application/vnd.curio.code' || artifact.type === 'application/json')) {
    void import('highlight.js/lib/common').catch(() => undefined);
  }
}

function useNearViewport<T extends Element>(eager = false): [React.RefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null);
  const [near, setNear] = useState(eager);
  useEffect(() => {
    if (eager) {
      setNear(true);
      return;
    }
    const node = ref.current;
    if (!node || near) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: '240px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [eager, near]);
  return [ref, near];
}

/** Lay children out at `width` CSS px, then scale them to the card's width (top-left crop). */
function ScaledPage({ width, children, className = '' }: { width: number; children: ReactNode; className?: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = (): void => {
      if (host.clientWidth > 0) setScale(host.clientWidth / width);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [width]);
  return (
    <div ref={hostRef} className={`live-thumb__viewport ${className}`}>
      <div
        className="live-thumb__page"
        style={{ width, transform: `scale(${scale || 0.0001})`, visibility: scale > 0 ? 'visible' : 'hidden' }}
      >
        {children}
      </div>
    </div>
  );
}

type Hljs = typeof import('highlight.js/lib/common').default;

function useHljs(enabled: boolean): Hljs | null {
  const [hljs, setHljs] = useState<Hljs | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void import('highlight.js/lib/common').then(({ default: lib }) => {
      if (!cancelled) setHljs(() => lib);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return hljs;
}

/** One highlighted line, exactly like the reader (`highlightElement` on the line's text). */
function CodeLine({ text, language, hljs }: { text: string; language: string | null; hljs: Hljs | null }) {
  const ref = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const code = ref.current;
    if (!code) return;
    code.removeAttribute('data-highlighted');
    code.className = '';
    code.textContent = text || '\u00A0';
    if (!text || !hljs || !language || !hljs.getLanguage(language)) return;
    code.className = `language-${language}`;
    hljs.highlightElement(code);
  }, [text, language, hljs]);
  return <code ref={ref} />;
}

function Lines({ source, language, wrap }: { source: string; language: string | null; wrap: boolean }) {
  const lines = useMemo(() => source.replace(/\r\n/g, '\n').split('\n').slice(0, MAX_LINES), [source]);
  const hljs = useHljs(Boolean(language));
  return (
    <table className={`snippet-lines ${wrap ? 'is-wrapped' : ''}`}>
      <tbody>
        {lines.map((line, index) => (
          <tr key={index}>
            <td className="snippet-lines__num">{index + 1}</td>
            <td className="snippet-lines__code">
              <CodeLine text={line} language={language} hljs={hljs} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}


function GistThumb({ title, source, json }: { title: string; source: string; json: boolean }) {
  const lineCount = source.split('\n').length;
  return (
    <div className="gist-stage">
      <section className={`gist-card ${json ? 'json-inspector' : ''}`}>
        <header className="gist-card__head">
          <span className="gist-card__icon">{json ? '{ }' : '</>'}</span>
          <div className="gist-card__title">
            <div className="gist-card__name">{snippetFileName(title, json ? 'json' : 'txt')}</div>
            <div className="gist-card__sub">
              <span className="gist-card__lang">{json ? 'json' : 'code'}</span>
              <span>
                {lineCount} {lineCount === 1 ? 'line' : 'lines'}
              </span>
            </div>
          </div>
          <div className="gist-card__actions">
            {json ? (
              <div className="json-modes">
                <button type="button" aria-pressed="true" tabIndex={-1}>
                  Raw
                </button>
                <button type="button" tabIndex={-1}>
                  Table
                </button>
                <button type="button" tabIndex={-1}>
                  Tree
                </button>
              </div>
            ) : null}
            <span className="snippet-btn">Copy</span>
          </div>
        </header>
        <div className="gist-card__body">
          <Lines source={source} language={json ? 'json' : null} wrap={false} />
        </div>
      </section>
    </div>
  );
}

/** The reader's Gist card for code: the artifact's own language drives colours, icon and name. */
function CodeThumb({ title, source, language }: { title: string; source: string; language: string | null }) {
  const lineCount = source.split('\n').length;
  const lang = language ?? 'text';
  const ext = EXT_BY_LANGUAGE[lang] ?? 'txt';
  return (
    <div className="gist-stage">
      <section className="gist-card">
        <header className="gist-card__head">
          <span className="gist-card__icon">{ICON_BY_LANGUAGE[lang] ?? ext.slice(0, 3)}</span>
          <div className="gist-card__title">
            <div className="gist-card__name">{snippetFileName(title, ext)}</div>
            <div className="gist-card__sub">
              <span className="gist-card__lang">{language ?? 'plain text'}</span>
              <span>
                {lineCount} {lineCount === 1 ? 'line' : 'lines'}
              </span>
            </div>
          </div>
          <div className="gist-card__actions">
            <span className="snippet-btn">Wrap: off</span>
            <span className="snippet-btn">Copy</span>
            <span className="snippet-btn">Download</span>
          </div>
        </header>
        <div className="gist-card__body">
          <Lines source={source} language={language} wrap={false} />
        </div>
      </section>
    </div>
  );
}

function NotepadThumb({ title, source }: { title: string; source: string }) {
  const lineCount = source.split('\n').length;
  return (
    <div className="notepad-stage">
      <div className="notepad">
        <div className="notepad__head">
          <span className="notepad__name">{snippetFileName(title, 'txt')}</span>
          <span className="notepad__badge">plain text</span>
          <span>
            {lineCount} {lineCount === 1 ? 'line' : 'lines'}
          </span>
        </div>
        <div className="notepad__sheet">
          <Lines source={source} language={null} wrap />
        </div>
      </div>
    </div>
  );
}

const MarkdownThumb = memo(function MarkdownThumb({ source }: { source: string }) {
  return (
    <div className="md-paper md-paper--single">
      <article className="md-paper__page">
        <div className="print-surface">
          <LiteSlideBody markdown={source} />
        </div>
      </article>
    </div>
  );
});

function CsvThumb({ source }: { source: string }) {
  const rows = useMemo(() => parseCsv(source).slice(0, MAX_CSV_ROWS + 1), [source]);
  const [header, ...body] = rows;
  const cols = rows.reduce((max, row) => Math.max(max, row.length), 0);
  return (
    <div className="csv-sheet csv-reader">
      <div className="csv-sheet__bar">
        <span className="csv-sheet__lead">
          <span className="csv-sheet__badge">CSV</span>
          <span className="csv-sheet__meta">
            {body.length} rows · {cols} columns
          </span>
        </span>
      </div>
      <div className="csv-sheet__formula">
        <span className="csv-sheet__cellref">A1</span>
        <span className="csv-sheet__fx">fx</span>
        <span className="csv-sheet__formula-val">{header?.[0] ?? ''}</span>
      </div>
      <div className="csv-sheet__scroll">
        <table className="csv-sheet__table">
          <thead>
            <tr className="csv-sheet__letters">
              <th className="csv-sheet__corner" />
              {Array.from({ length: cols }, (_, index) => (
                <th key={index}>{excelColumnLabel(index)}</th>
              ))}
            </tr>
            {header ? (
              <tr className="csv-sheet__header-row">
                <th className="csv-sheet__gutter">1</th>
                {Array.from({ length: cols }, (_, index) => (
                  <th key={index}>{header[index] ?? ''}</th>
                ))}
              </tr>
            ) : null}
          </thead>
          <tbody className="csv-sheet__body">
            {body.map((row, rowIndex) => (
              <tr key={rowIndex}>
                <th className="csv-sheet__gutter">{rowIndex + 2}</th>
                {Array.from({ length: cols }, (_, cellIndex) => {
                  const cell = row[cellIndex] ?? '';
                  return (
                    <td key={cellIndex} className={`csv-sheet__cell${isNumericCell(cell) ? ' is-numeric' : ''}`}>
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

interface SlimBoard {
  columns: { id: string; title: string }[];
  cards: { id?: string; column_id: string; title?: string; type?: string; priority?: string; assignee?: string; tags?: string[] }[];
  counts?: Record<string, number>;
  total?: number;
}

const BoardThumb = memo(function BoardThumb({ source }: { source: string }) {
  const parsed = useMemo((): { board: SlimBoard; byColumn: Map<string, SlimBoard['cards']> } | null => {
    try {
      const board = JSON.parse(source) as SlimBoard;
      const byColumn = new Map<string, SlimBoard['cards']>();
      for (const card of board.cards ?? []) {
        const columnCards = byColumn.get(card.column_id);
        if (columnCards) columnCards.push(card);
        else byColumn.set(card.column_id, [card]);
      }
      return { board, byColumn };
    } catch {
      return null;
    }
  }, [source]);
  if (!parsed) return null;
  const { board, byColumn } = parsed;
  const total = board.total ?? (board.cards?.length ?? 0);
  return (
    <div className="board-shell">
      <div className="board-toolbar">
        <div className="board-toolbar__controls">
          <div className="segmented">
            <button type="button" aria-pressed="true" tabIndex={-1}>
              Kanban
            </button>
            <button type="button" tabIndex={-1}>
              List
            </button>
          </div>
          <span className="board-search">Filter cards…</span>
        </div>
        <span className="board-count-pill">
          {total} / {total} cards
        </span>
      </div>
      <div className="board-stage">
        {(board.columns ?? []).map((col, index) => {
          const cards = byColumn.get(col.id) ?? [];
          return (
            <section
              key={col.id}
              className="board-col"
              style={{ '--board-col-accent': COLUMN_ACCENTS[index % COLUMN_ACCENTS.length] } as CSSProperties}
            >
              <header className="board-col__head">
                <span className="board-col__title-wrap">
                  <span className="board-col__dot" />
                  <span className="truncate">{col.title}</span>
                </span>
                <span className="board-col__count">{board.counts?.[col.id] ?? cards.length}</span>
              </header>
              <div className="board-col__cards">
                {cards.map((card, cardIndex) => (
                  <article key={card.id ?? cardIndex} className="board-card">
                    <div className="board-card__top text-[10px]">
                      <span className="board-card__accent" />
                      {card.type && card.type !== 'task' ? (
                        <span className="live-thumb__type">{card.type.toUpperCase()}</span>
                      ) : null}
                    </div>
                    <p className="board-card__title">{card.title}</p>
                    <div className="board-card__meta">
                      {card.assignee ? (
                        <span className={`board-card__assignee${card.assignee.startsWith('@') ? ' is-agent' : ''}`}>
                          <span className="truncate">{card.assignee}</span>
                        </span>
                      ) : null}
                      {card.priority ? <span className="live-thumb__priority">{card.priority}</span> : null}
                      {(card.tags ?? []).map((tag) => (
                        <span key={tag} className="board-card__tag">
                          #{tag}
                        </span>
                      ))}
                    </div>
                  </article>
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
});

const SlidesThumb = memo(function SlidesThumb({ source }: { source: string }) {
  return (
    <div className="slides-deck live-thumb__deck">
      <div className="slides-deck__stage">
        <SlideCanvas index={1} contentKey={source}>
          <LiteSlideBody markdown={source} />
        </SlideCanvas>
      </div>
    </div>
  );
});

export type MermaidTheme = 'dark' | 'neutral';

/** Run async tasks strictly one at a time, continuing after a rejection. */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

const enqueueMermaidRender = createSerialQueue();
let mermaidThemeReady: MermaidTheme | null = null;
let mermaidThumbId = 0;

/**
 * Render a Mermaid diagram with the shared theme state and a serialized render queue.
 * Mermaid's global configuration cannot be mutated while another render is running, so
 * concurrent cards and theme switches must share one queue and one initialized theme.
 */
export function renderThumbnailMermaid(
  source: string,
  theme: MermaidTheme,
  idPrefix = 'curio-live-thumb',
): Promise<Element | null> {
  return enqueueMermaidRender(async () => {
    const mermaid = (await import('mermaid')).default;
    if (mermaidThemeReady !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        theme,
        securityLevel: 'strict',
      });
      mermaidThemeReady = theme;
    }
    mermaidThumbId += 1;
    const { svg } = await mermaid.render(`${idPrefix}-${mermaidThumbId}`, source);
    return sanitizedSvgNode(svg);
  });
}

/** A rendered diagram (Mermaid or Excalidraw SVG), centered and shrunk to the card. */
function DiagramFrame({
  variant,
  type,
  source,
  render,
}: {
  variant: 'mermaid' | 'excalidraw';
  type: string;
  source: string;
  render: (dark: boolean) => Promise<Element | null>;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const { resolved } = useTheme();
  const dark = resolved === 'dark';
  const pictureKey = useMemo(() => diagramPictureKey(type, source, dark ? 'dark' : 'light'), [type, source, dark]);
  const [ready, setReady] = useState(() => thumbnailPicture(pictureKey) !== null);
  useLayoutEffect(() => {
    let cancelled = false;
    const picture = thumbnailPicture(pictureKey);
    const saved = picture?.kind === 'svg' ? sanitizedSvgNode(picture.data) : null;
    setReady(saved !== null);
    if (saved) ref.current?.replaceChildren(saved);
    if (saved && picture && Date.now() - picture.savedAt < PICTURE_FRESH_MS) return;
    void render(dark)
      .then((node) => {
        if (node) saveThumbnailPicture(pictureKey, { kind: 'svg', data: new XMLSerializer().serializeToString(node) });
        if (!cancelled && node && ref.current) {
          ref.current.replaceChildren(node);
          setReady(true);
        }
      })
      .catch(() => {
        /* Leave the empty canvas: the drawing could not be rendered. */
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [render, dark, pictureKey]);
  return (
    <div className={`diagram-canvas live-thumb__diagram live-thumb__diagram--${variant}`}>
      {!ready ? <div className="live-thumb__app-placeholder skeleton" /> : null}
      <div ref={ref} className="live-thumb__figure" />
    </div>
  );
}

const MermaidThumb = memo(function MermaidThumb({ source }: { source: string }) {
  const render = useMemo(
    () => async (dark: boolean) => {
      const node = await renderThumbnailMermaid(source, dark ? 'dark' : 'neutral');
      if (node) naturalSizeMermaidSvg(node);
      return node;
    },
    [source],
  );
  return <DiagramFrame variant="mermaid" type="application/vnd.curio.mermaid" source={source} render={render} />;
});

function ExcalidrawThumb({ source }: { source: string }) {
  const render = useMemo(
    () => async (dark: boolean) => {
      (window as Window & { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH = '/vendor/excalidraw/';
      const scene = JSON.parse(source) as { elements: unknown[]; appState?: Record<string, unknown> };
      const { exportToSvg, restoreElements } = await import('@excalidraw/excalidraw');
      const elements = restoreElements(scene.elements as Parameters<typeof restoreElements>[0], null);
      const svg = await exportToSvg({
        elements,
        appState: { exportBackground: false, exportWithDarkMode: dark, exportPadding: 16 },
        files: null,
      });
      const node = sanitizedSvgNode(svg.outerHTML);
      if (node) naturalSizeMermaidSvg(node);
      return node;
    },
    [source],
  );
  return <DiagramFrame variant="excalidraw" type="application/vnd.excalidraw+json" source={source} render={render} />;
}

const SvgThumb = memo(function SvgThumb({ source }: { source: string }) {
  // Sanitized on publish (RD-1); an <img> of a data URL never runs script.
  const src = useMemo(() => `data:image/svg+xml;utf8,${encodeURIComponent(source)}`, [source]);
  return (
    <div className="diagram-canvas diagram-canvas--svg live-thumb__diagram">
      <img src={src} alt="" />
    </div>
  );
});

/** Short-lived dedupe for card render-doc fetches (concurrent cards never repeat a request). */
export const THUMBNAIL_RENDER_DOC_TTL_MS = 5_000;
interface RenderDocCacheEntry {
  doc: RenderDoc;
  expiresAt: number;
}
const thumbnailRenderDocs = new Map<string, RenderDocCacheEntry>();
const thumbnailRenderRequests = new Map<string, Promise<RenderDoc>>();

/** Fetch a render doc once per slug/version for concurrent cards and a short TTL. */
export function fetchThumbnailRenderDoc(
  slug: string,
  version: number,
  loader: (slug: string, version: number) => Promise<RenderDoc> = api.renderDoc,
): Promise<RenderDoc> {
  const key = `${slug}@${version}`;
  const now = Date.now();
  const cached = thumbnailRenderDocs.get(key);
  if (cached) {
    if (cached.expiresAt > now) return Promise.resolve(cached.doc);
    thumbnailRenderDocs.delete(key);
  }
  const pending = thumbnailRenderRequests.get(key);
  if (pending) return pending;
  if (thumbnailRenderDocs.size >= 64) {
    for (const [entryKey, entry] of thumbnailRenderDocs) {
      if (entry.expiresAt <= now) thumbnailRenderDocs.delete(entryKey);
    }
    if (thumbnailRenderDocs.size >= 64) {
      const oldest = thumbnailRenderDocs.keys().next().value;
      if (oldest !== undefined) thumbnailRenderDocs.delete(oldest);
    }
  }
  const request = loader(slug, version)
    .then((doc) => {
      thumbnailRenderDocs.set(key, { doc, expiresAt: Date.now() + THUMBNAIL_RENDER_DOC_TTL_MS });
      return doc;
    })
    .finally(() => {
      thumbnailRenderRequests.delete(key);
    });
  thumbnailRenderRequests.set(key, request);
  return request;
}

/**
 * The running app, scaled: the same opaque `sandbox="allow-scripts"` frame and opaque-origin
 * MessageChannel transport as the viewer, with zero capabilities, so storage, AI and connectors
 * are refused without prompting. Never `allow-same-origin`; never focusable; pointer events off.
 */
const LiveApp = memo(function LiveApp({
  slug,
  version,
  initialDoc,
  onAppearance,
  onSettled,
}: {
  slug: string;
  version: number;
  initialDoc?: RenderDoc | null | undefined;
  onAppearance?: ((bg: string) => void) | undefined;
  /** The app has drawn itself (its picture is saved), or has had long enough to. */
  onSettled?: (() => void) | undefined;
}) {
  const pictureKey = appPictureKey(slug);
  const backgroundRef = useRef<string | undefined>(undefined);
  const callbacks = useRef({ onAppearance, onSettled });
  callbacks.current = { onAppearance, onSettled };
  const matchedInitial =
    initialDoc && initialDoc.slug === slug && initialDoc.version === version ? initialDoc : null;
  // Refetching the list issues new tokens for the same version; that must not restart the app.
  const initialRef = useRef(matchedInitial);
  if (matchedInitial) initialRef.current = matchedInitial;
  const [doc, setDoc] = useState<RenderDoc | null>(matchedInitial);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  useEffect(() => {
    const initial = initialRef.current;
    if (initial && initial.slug === slug && initial.version === version) {
      setDoc(initial);
      setFailed(false);
      return;
    }
    let cancelled = false;
    setDoc(null);
    setFailed(false);
    fetchThumbnailRenderDoc(slug, version)
      .then((next) => {
        if (!cancelled) setDoc(next);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [slug, version]);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame || !doc) return;
    setReady(false);
    let settle: number | undefined;
    const handle = connectBridge(frame, {
      srcdoc: doc.mode === 'srcdoc' ? doc.html : undefined,
      capabilities: [],
      maxDownloadBytes: 0,
      slug: doc.slug,
      version: doc.version,
      onReady: () => {
        setReady(true);
        window.clearTimeout(settle);
        settle = window.setTimeout(() => callbacks.current.onSettled?.(), SETTLE_LIMIT_MS);
      },
      onOpenLink: () => undefined,
      onAppearance: (background) => {
        backgroundRef.current = background;
        callbacks.current.onAppearance?.(background);
      },
      onThumbnail: (image) => {
        saveThumbnailPicture(pictureKey, { kind: 'image', data: image, background: backgroundRef.current, version });
        callbacks.current.onSettled?.();
      },
    });
    return () => {
      window.clearTimeout(settle);
      handle.dispose();
    };
  }, [doc, pictureKey, version]);
  if (failed || !doc) return <div className={`live-thumb__app-placeholder${failed ? '' : ' skeleton'}`} />;
  return (
    <ScaledPage width={APP_WIDTH} className="live-thumb__viewport--app">
      <iframe
        ref={frameRef}
        title=""
        aria-hidden="true"
        tabIndex={-1}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        src={doc.mode === 'origin' ? doc.src : SRCDOC_HOST_PATH}
        className={`live-thumb__frame${ready ? '' : ' sandbox-loading'}`}
        style={{ width: APP_WIDTH, height: APP_HEIGHT }}
      />
    </ScaledPage>
  );
});

/**
 * An app card: its saved picture when this browser has one (nothing runs), otherwise the live app.
 * An older version's picture, or one from over a day ago, still paints first; the live app
 * starts behind it and takes its place once it has drawn itself.
 */
const SandboxThumb = memo(function SandboxThumb(props: {
  slug: string;
  version: number;
  initialDoc?: RenderDoc | null | undefined;
  onAppearance?: ((bg: string) => void) | undefined;
}) {
  const { slug, version, onAppearance } = props;
  const picture = useMemo(() => {
    const saved = thumbnailPicture(appPictureKey(slug));
    return saved?.kind === 'image' ? saved : null;
  }, [slug, version]);
  const [settledVersion, setSettledVersion] = useState<number | null>(null);
  const background = picture?.background;
  useLayoutEffect(() => {
    if (background) onAppearance?.(background);
  }, [background, onAppearance]);
  const [mountedAt] = useState(() => Date.now());
  const current = picture !== null && picture.version === version && mountedAt - picture.savedAt < PICTURE_FRESH_MS;
  return (
    <>
      {current ? null : <LiveApp {...props} onSettled={() => setSettledVersion(version)} />}
      {picture && (current || settledVersion !== version) ? (
        <img className="live-thumb__picture" data-testid="thumbnail-picture" src={picture.data} alt="" decoding="sync" draggable={false} />
      ) : null}
    </>
  );
});

function ThumbBody({ artifact, onAppearance }: { artifact: LiveThumbnailArtifact; onAppearance?: ((bg: string) => void) | undefined }) {
  const source = artifact.thumbnail_source ?? '';
  switch (artifact.type) {
    case 'text/html':
    case 'application/vnd.curio.react':
      return (
        <SandboxThumb
          slug={artifact.slug}
          version={artifact.current_version}
          initialDoc={artifact.thumbnail_render_doc}
          onAppearance={onAppearance}
        />
      );
    case 'text/plain':
      return (
        <ScaledPage width={PAGE_WIDTH}>
          <NotepadThumb title={artifact.title} source={source} />
        </ScaledPage>
      );
    case 'application/vnd.curio.code':
      return (
        <ScaledPage width={PAGE_WIDTH}>
          <CodeThumb title={artifact.title} source={source} language={artifact.thumbnail_language ?? null} />
        </ScaledPage>
      );
    case 'application/json':
      return (
        <ScaledPage width={PAGE_WIDTH}>
          <GistThumb title={artifact.title} source={source} json />
        </ScaledPage>
      );
    case 'text/markdown':
      return (
        <ScaledPage width={PAGE_WIDTH}>
          <MarkdownThumb source={source} />
        </ScaledPage>
      );
    case 'text/csv':
      return (
        <ScaledPage width={PAGE_WIDTH}>
          <CsvThumb source={source} />
        </ScaledPage>
      );
    case 'application/vnd.curio.board+json':
      return (
        <ScaledPage width={PAGE_WIDTH}>
          <BoardThumb source={source} />
        </ScaledPage>
      );
    case 'application/vnd.curio.slides':
      return <SlidesThumb source={source} />;
    case 'application/vnd.curio.mermaid':
      return <MermaidThumb source={source} />;
    case 'application/vnd.excalidraw+json':
      return <ExcalidrawThumb source={source} />;
    case 'image/svg+xml':
      return <SvgThumb source={source} />;
    default:
      return null;
  }
}

export const LiveThumbnail = memo(function LiveThumbnail({
  artifact,
  eager = false,
  onAppearance,
}: {
  artifact: LiveThumbnailArtifact;
  /** Skip the initial IntersectionObserver tick for above-the-fold cards. */
  eager?: boolean | undefined;
  /** HTML/React: the running app's reported edge colour (adaptive contrast edge). */
  onAppearance?: ((background: string) => void) | undefined;
}) {
  const [ref, near] = useNearViewport<HTMLDivElement>(Boolean(eager));
  return (
    <div
      ref={ref}
      className="live-thumb"
      data-testid="live-thumbnail"
      data-thumb-type={artifact.type}
      aria-hidden="true"
      inert
    >
      {near ? <ThumbBody artifact={artifact} onAppearance={onAppearance} /> : null}
    </div>
  );
});

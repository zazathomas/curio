import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ArtifactPreview } from '@curio/shared/preview';
import type { ArtifactSummary } from '../lib/api';
import { LiveThumbnail, hasLiveThumbnail, renderThumbnailMermaid } from './thumbnails/LiveThumbnail';
import { useAdaptiveEdge } from '../lib/useAdaptiveEdge';

/**
 * Dynamic, type-specific HTML thumbnail artwork for the Refined library.
 *
 * Each card paints a miniature preview of the artifact's actual first page/content using
 * only the safe, bounded, inert `preview` summary already returned by the authorized
 * gallery list — zero per-card content fetches, zero executable HTML/JS on `BASE_URL`,
 * and zero heavy editor bundles loaded on the gallery route.
 */

export type ArtworkVariant =
  | 'markdown'
  | 'html'
  | 'react'
  | 'svg'
  | 'mermaid'
  | 'code'
  | 'csv'
  | 'json'
  | 'slides'
  | 'sketch'
  | 'board'
  | 'document';

/** The painted scene family; kept coarser than the MIME-level variant for theme styling. */
export type ArtworkScene = 'dashboard' | 'slides' | 'document' | 'whiteboard' | 'board' | 'other';

export interface ArtworkSpec {
  variant: ArtworkVariant;
  /** Human type label shown inside the thumbnail. */
  label: string;
  /** Short monogram derived from the title (never the body). */
  monogram: string;
}

const TYPE_ARTWORK: Record<string, { variant: ArtworkVariant; label: string }> = {
  'text/markdown': { variant: 'markdown', label: 'Markdown' },
  'text/html': { variant: 'html', label: 'HTML' },
  'application/vnd.curio.react': { variant: 'react', label: 'React' },
  'image/svg+xml': { variant: 'svg', label: 'SVG' },
  'application/vnd.curio.mermaid': { variant: 'mermaid', label: 'Mermaid' },
  'application/vnd.curio.code': { variant: 'code', label: 'Code' },
  'text/csv': { variant: 'csv', label: 'CSV' },
  'application/json': { variant: 'json', label: 'JSON' },
  'application/vnd.curio.slides': { variant: 'slides', label: 'Slides' },
  'application/vnd.excalidraw+json': { variant: 'sketch', label: 'Excalidraw' },
  'application/vnd.curio.board+json': { variant: 'board', label: 'Board' },
  'text/plain': { variant: 'document', label: 'Text' },
};

const SCENE_BY_VARIANT: Record<ArtworkVariant, ArtworkScene> = {
  markdown: 'document',
  document: 'document',
  html: 'dashboard',
  react: 'dashboard',
  slides: 'slides',
  mermaid: 'whiteboard',
  sketch: 'whiteboard',
  board: 'board',
  csv: 'other',
  json: 'other',
  code: 'other',
  svg: 'other',
};

/** First letters of up to two title words; summary data only, whitespace-safe. */
export function monogramFor(title: string): string {
  const words = title
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return '·';
  const letters = words.slice(0, 2).map((word) => [...word][0] ?? '');
  return letters.join('').toUpperCase() || '·';
}

/** Derive the decorative artwork spec from summary fields only. */
export function artworkFor(
  artifact: Pick<ArtifactSummary, 'type' | 'title'>,
): ArtworkSpec {
  const known = TYPE_ARTWORK[artifact.type];
  return {
    variant: known?.variant ?? 'document',
    label: known?.label ?? artifact.type,
    monogram: monogramFor(artifact.title),
  };
}

/** Clean display title capped for miniature thumbnail headers. */
function thumbTitle(title: string, max = 32): string {
  const clean = title.trim().replace(/\s+/g, ' ');
  if (!clean) return 'Untitled';
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** Slug-like filename derived from the title for code/JSON/CSV tabs. */
function thumbFileSlug(title: string, ext: string): string {
  const base = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 16);
  return `${base || 'artifact'}.${ext}`;
}

/** Lazy-loaded, sanitized mini Mermaid diagram capped cleanly inside the card bounds. */
const MiniMermaid = memo(function MiniMermaid({ source, nodes }: { source: string; nodes: string[] }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const rawId = useId();
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const host = hostRef.current;
    if (!host || !source.trim()) return;
    void (async () => {
      try {
        const safeId = `curio-thumb-mmd-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
        const node = await renderThumbnailMermaid(source, 'neutral', safeId);
        if (!cancelled && node && hostRef.current) {
          hostRef.current.replaceChildren(node);
          setRendered(true);
        }
      } catch {
        /* Keep the clean parsed-node fallback if syntax is partial or unsupported. */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, rawId]);

  return (
    <div className="thumb-mermaid-body">
      <div ref={hostRef} className={`thumb-mermaid-svg${rendered ? ' is-ready' : ''}`} />
      {!rendered ? (
        <div className="thumb-flow-row">
          {(nodes.length >= 2 ? nodes.slice(0, 3) : ['Start', 'Flow', 'End']).map((label, idx) => (
            <span key={`${label}-${idx}`} className="thumb-flow-step">
              {idx > 0 ? <span className="thumb-flow-edge" /> : null}
              <span className={`thumb-flow-node${idx === 1 ? ' is-mint' : ''}`}>{label}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
});

const BOARD_ACCENTS = ['#fba37e', '#8c80da', '#62bca0'] as const;

const HtmlThumbnail = memo(function HtmlThumbnail({
  variant,
  title,
  preview,
}: {
  variant: ArtworkVariant;
  title: string;
  preview: ArtifactPreview | null | undefined;
}) {
  const display = thumbTitle(title);

  switch (variant) {
    case 'html': {
      const web = preview?.kind === 'webapp' ? preview : null;
      const metrics = web?.metrics && web.metrics.length > 0 ? web.metrics : null;
      return (
        <div className="thumb-stage thumb-html">
          <div className="thumb-chrome">
            <span className="thumb-dots">
              <i />
              <i />
              <i />
            </span>
            <span className="thumb-chrome-title">{web?.heading || display}</span>
          </div>
          {metrics ? (
            <div className="thumb-html-kpis">
              {metrics.map((metric) => (
                <span key={`${metric.label}:${metric.value}`} className="thumb-kpi">
                  <span className="thumb-kpi-label">{metric.label}</span>
                  <b className="thumb-kpi-val">{metric.value}</b>
                </span>
              ))}
            </div>
          ) : web?.lines && web.lines.length > 0 ? (
            <div className="thumb-html-excerpt">
              {web.lines.map((line, i) => (
                <span key={i}>{line}</span>
              ))}
            </div>
          ) : (
            <div className="thumb-html-kpis">
              <span className="thumb-kpi">
                <span className="thumb-kpi-label">Preview</span>
                <b className="thumb-kpi-val">HTML</b>
              </span>
              <span className="thumb-kpi">
                <em className="thumb-kpi-bar" />
                <em className="thumb-kpi-bar is-short" />
              </span>
              <span className="thumb-kpi">
                <em className="thumb-kpi-bar" />
                <em className="thumb-kpi-bar is-short" />
              </span>
            </div>
          )}
          <svg className="thumb-spark" viewBox="0 0 260 44" preserveAspectRatio="none">
            <path d="M2 38 L48 30 L98 33 L152 18 L204 15 L256 5 V44 H2 Z" fill="#9ef0c2" opacity=".18" />
            <path
              d="M2 38 L48 30 L98 33 L152 18 L204 15 L256 5"
              fill="none"
              stroke="#9ef0c2"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <circle cx="256" cy="5" r="3.5" fill="#9ef0c2" />
          </svg>
        </div>
      );
    }

    case 'react': {
      const web = preview?.kind === 'webapp' ? preview : null;
      const files = web?.fileNames ?? [];
      return (
        <div className="thumb-stage thumb-react">
          <div className="thumb-chrome">
            <span className="thumb-pill-badge">TSX</span>
            <span className="thumb-chrome-title">{web?.heading || display}</span>
          </div>
          {files.length > 0 ? (
            <div className="thumb-react-files">
              {files.map((name) => (
                <span key={name}>{name}</span>
              ))}
            </div>
          ) : (
            <div className="thumb-react-chips">
              <span className="is-on" />
              <span />
              <span />
            </div>
          )}
          <div className="thumb-react-grid">
            <div className="thumb-react-panel">
              {web?.metrics && web.metrics.length > 0 ? (
                <div className="thumb-react-metrics">
                  {web.metrics.slice(0, 2).map((metric) => (
                    <span key={metric.label}>
                      <b>{metric.value}</b>
                      <em>{metric.label}</em>
                    </span>
                  ))}
                </div>
              ) : (
                <span className="thumb-bar-row">
                  <i style={{ height: '42%' }} />
                  <i style={{ height: '68%' }} />
                  <i style={{ height: '54%' }} />
                  <i style={{ height: '86%' }} />
                  <i style={{ height: '94%' }} />
                </span>
              )}
            </div>
            <div className="thumb-react-side">
              {web?.lines && web.lines.length > 0 ? (
                web.lines.slice(0, 2).map((line, i) => (
                  <p key={i} className="thumb-react-copy">
                    {line}
                  </p>
                ))
              ) : (
                <>
                  <span />
                  <span />
                  <span />
                </>
              )}
            </div>
          </div>
        </div>
      );
    }

    case 'slides': {
      const deck = preview?.kind === 'slides' ? preview : null;
      const slideCount = deck?.slideCount ?? 1;
      const pipCount = Math.min(Math.max(slideCount, 1), 5);
      return (
        <div className="thumb-stage thumb-slides">
          <span className="thumb-slides-orb" />
          <span className="thumb-slides-ring" />
          <span className="thumb-slides-eyebrow">
            SLIDES · 01 / {String(slideCount).padStart(2, '0')}
          </span>
          <span className="thumb-slides-title">{deck?.heading || thumbTitle(title, 28)}</span>
          {deck?.lines && deck.lines.length > 0 ? (
            <div className="thumb-slides-lines">
              {deck.lines.slice(0, 2).map((line, i) => (
                <span key={i}>{line}</span>
              ))}
            </div>
          ) : null}
          <span className="thumb-slides-foot">
            {Array.from({ length: pipCount }, (_, idx) => (
              <i key={idx} />
            ))}
          </span>
        </div>
      );
    }

    case 'markdown': {
      const doc = preview?.kind === 'document' ? preview : null;
      const lines = doc?.lines ?? [];
      return (
        <div className="thumb-stage thumb-markdown">
          <div className="thumb-doc-page">
            <span className="thumb-doc-title">{doc?.heading || thumbTitle(title, 26)}</span>
            {doc?.callout ? (
              <span className="thumb-doc-callout-text">{doc.callout}</span>
            ) : (
              <span className="thumb-doc-callout" />
            )}
            {lines.length > 0 ? (
              <div className="thumb-doc-excerpt">
                {lines.slice(0, 3).map((line, i) => (
                  <span key={i}>{line}</span>
                ))}
              </div>
            ) : (
              <>
                <span className="thumb-doc-line w-full" />
                <span className="thumb-doc-line w-5/6" />
                <span className="thumb-doc-line w-3/4" />
              </>
            )}
          </div>
          <span className="thumb-doc-quote">“</span>
        </div>
      );
    }

    case 'document': {
      const doc = preview?.kind === 'document' ? preview : null;
      const lines = doc?.lines ?? [];
      return (
        <div className="thumb-stage thumb-text">
          <div className="thumb-note-sheet">
            <span className="thumb-note-title">{doc?.heading || thumbTitle(title, 26)}</span>
            <span className="thumb-note-rule" />
            {lines.length > 0 ? (
              <div className="thumb-note-excerpt">
                {lines.slice(0, 4).map((line, i) => (
                  <span key={i}>{line}</span>
                ))}
              </div>
            ) : (
              <>
                <span className="thumb-note-line w-full" />
                <span className="thumb-note-line w-11/12" />
                <span className="thumb-note-line w-4/5" />
              </>
            )}
          </div>
        </div>
      );
    }

    case 'mermaid': {
      const diagram = preview?.kind === 'mermaid' ? preview : null;
      return (
        <div className="thumb-stage thumb-mermaid">
          <span className="thumb-diagram-pill">{thumbTitle(title, 26)}</span>
          {diagram ? (
            <MiniMermaid source={diagram.source} nodes={diagram.nodes} />
          ) : (
            <div className="thumb-flow-row">
              <span className="thumb-flow-node">Start</span>
              <span className="thumb-flow-edge" />
              <span className="thumb-flow-diamond">
                <i>?</i>
              </span>
              <span className="thumb-flow-edge" />
              <span className="thumb-flow-branch">
                <span className="thumb-flow-node is-mint">Yes</span>
                <span className="thumb-flow-node">Next</span>
              </span>
            </div>
          )}
        </div>
      );
    }

    case 'sketch': {
      const drawing = preview?.kind === 'excalidraw' ? preview : null;
      return (
        <div className="thumb-stage thumb-sketch">
          <span className="thumb-diagram-pill">{thumbTitle(title, 26)}</span>
          {drawing && drawing.shapes.length > 0 ? (
            <svg className="thumb-excalidraw-svg" viewBox="0 0 200 92" preserveAspectRatio="xMidYMid meet">
              {drawing.shapes.map((shape, index) => {
                const stroke = shape.stroke ?? '#1e3756';
                const fill = shape.fill && shape.fill !== 'transparent' ? shape.fill : '#ffffffcc';
                if (shape.kind === 'rect') {
                  return (
                    <rect
                      key={index}
                      x={shape.x}
                      y={shape.y}
                      width={shape.w}
                      height={shape.h}
                      rx="3"
                      fill={fill}
                      stroke={stroke}
                      strokeWidth="1.6"
                    />
                  );
                }
                if (shape.kind === 'ellipse') {
                  return (
                    <ellipse
                      key={index}
                      cx={shape.x + shape.w / 2}
                      cy={shape.y + shape.h / 2}
                      rx={shape.w / 2}
                      ry={shape.h / 2}
                      fill={fill}
                      stroke={stroke}
                      strokeWidth="1.6"
                    />
                  );
                }
                if (shape.kind === 'diamond') {
                  const mx = shape.x + shape.w / 2;
                  const my = shape.y + shape.h / 2;
                  return (
                    <polygon
                      key={index}
                      points={`${mx},${shape.y} ${shape.x + shape.w},${my} ${mx},${shape.y + shape.h} ${shape.x},${my}`}
                      fill={fill}
                      stroke={stroke}
                      strokeWidth="1.6"
                    />
                  );
                }
                if (shape.kind === 'line') {
                  return (
                    <line
                      key={index}
                      x1={shape.x}
                      y1={shape.y}
                      x2={shape.x2 ?? shape.x}
                      y2={shape.y2 ?? shape.y}
                      stroke={stroke}
                      strokeWidth="1.6"
                      strokeLinecap="round"
                    />
                  );
                }
                const textLen = Math.max(1, shape.text?.length ?? 1);
                const fontSize = Math.max(
                  5.2,
                  Math.min(8.5, shape.h * 0.82, (shape.w * 1.15) / (textLen * 0.58)),
                );
                return (
                  <text
                    key={index}
                    x={shape.x}
                    y={shape.y}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fontSize={fontSize}
                    fontWeight="550"
                    fill={stroke}
                    fontFamily="Inter,sans-serif"
                  >
                    {shape.text}
                  </text>
                );
              })}
            </svg>
          ) : (
            <div className="thumb-sketch-canvas">
              <span className="thumb-sticky" />
              <span className="thumb-sketch-circle" />
              <span className="thumb-sketch-box" />
            </div>
          )}
        </div>
      );
    }

    case 'board': {
      const board = preview?.kind === 'board' ? preview : null;
      const cols =
        board && board.columns.length > 0
          ? board.columns
          : [
              { title: 'To do', count: 2, cards: [] },
              { title: 'Doing', count: 2, cards: [] },
              { title: 'Done', count: 1, cards: [] },
            ];
      return (
        <div className="thumb-stage thumb-board">
          <div className="thumb-board-head">
            <span className="thumb-board-title">{display}</span>
          </div>
          <div
            className="thumb-board-cols"
            style={{ gridTemplateColumns: `repeat(${Math.min(cols.length, 3)}, minmax(0, 1fr))` }}
          >
            {cols.slice(0, 3).map((col, colIdx) => {
              const accent = BOARD_ACCENTS[colIdx % BOARD_ACCENTS.length]!;
              return (
                <div key={`${col.title}-${colIdx}`} className="thumb-board-col">
                  <span className="thumb-board-col-head">
                    <span className="thumb-board-col-name">{col.title}</span>
                    <span className="thumb-board-col-count">{col.count}</span>
                  </span>
                  {col.cards.length > 0 ? (
                    col.cards.slice(0, 2).map((cardTitle, idx) => (
                      <span key={idx} className="thumb-board-card">
                        <i style={{ background: accent }} />
                        <span className="thumb-board-card-text">{cardTitle}</span>
                      </span>
                    ))
                  ) : (
                    <span className="thumb-board-card">
                      <i style={{ background: accent }} />
                      <em />
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      );
    }

    case 'csv': {
      const csv = preview?.kind === 'csv' ? preview : null;
      const headers = csv && csv.headers.length > 0 ? csv.headers.slice(0, 3) : ['A', 'B', 'C'];
      const rows = csv && csv.rows.length > 0 ? csv.rows.slice(0, 3) : null;
      const colCount = Math.max(1, headers.length);
      return (
        <div className="thumb-stage thumb-csv">
          <div className="thumb-csv-window">
            <div className="thumb-csv-bar">
              <span className="thumb-csv-tab">{thumbFileSlug(title, 'csv')}</span>
              <span className="thumb-csv-title">{thumbTitle(title, 18)}</span>
            </div>
            <div
              className="thumb-csv-grid"
              style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}
            >
              {headers.map((head, idx) => (
                <span key={`h-${idx}`} className="is-head">
                  {head}
                </span>
              ))}
              {rows
                ? rows.flatMap((row, rIdx) =>
                    headers.map((_, cIdx) => (
                      <span key={`r-${rIdx}-${cIdx}`} className="is-cell">
                        {row[cIdx] ?? ''}
                      </span>
                    )),
                  )
                : Array.from({ length: colCount * 3 }, (_, idx) => (
                    <span key={`f-${idx}`} className={idx % colCount === 1 ? 'is-num' : ''} />
                  ))}
            </div>
          </div>
        </div>
      );
    }

    case 'json': {
      const json = preview?.kind === 'json' ? preview : null;
      const entries = json?.entries ?? [];
      return (
        <div className="thumb-stage thumb-json">
          <div className="thumb-code-head">
            <span className="thumb-dots">
              <i />
              <i />
              <i />
            </span>
            <span className="thumb-code-tab">{thumbFileSlug(title, 'json')}</span>
          </div>
          <div className="thumb-json-body">
            <span>
              <i className="tok-brace">{'{'}</i>
            </span>
            {entries.length > 0 ? (
              entries.slice(0, 3).map((entry) => (
                <span key={entry.key} className="pl-3">
                  <i className="tok-key">&quot;{entry.key}&quot;</i>:{' '}
                  <i className={entry.valueKind === 'string' ? 'tok-str' : entry.valueKind === 'number' || entry.valueKind === 'boolean' ? 'tok-num' : 'tok-brace'}>
                    {entry.value}
                  </i>
                </span>
              ))
            ) : (
              <span className="pl-3">
                <i className="tok-key">&quot;title&quot;</i>: <i className="tok-str">&quot;{thumbTitle(title, 18)}&quot;</i>
              </span>
            )}
            <span>
              <i className="tok-brace">{'}'}</i>
            </span>
          </div>
        </div>
      );
    }

    case 'code': {
      const code = preview?.kind === 'code' ? preview : null;
      const lines = code?.lines ?? [];
      return (
        <div className="thumb-stage thumb-code">
          <div className="thumb-code-head">
            <span className="thumb-dots">
              <i />
              <i />
              <i />
            </span>
            <span className="thumb-code-tab">{display}</span>
          </div>
          {lines.length > 0 ? (
            <div className="thumb-code-real">
              {lines.slice(0, 4).map((line, i) => (
                <span key={i}>
                  <b>{i + 1}</b>
                  <code>{line}</code>
                </span>
              ))}
            </div>
          ) : (
            <div className="thumb-code-lines">
              <span>
                <b>1</b>
                <i className="tok-kw" style={{ width: '24%' }} />
                <i className="tok-fn" style={{ width: '44%' }} />
              </span>
              <span>
                <b>2</b>
                <i className="tok-str" style={{ width: '58%', marginLeft: '10%' }} />
              </span>
              <span>
                <b>3</b>
                <i className="tok-key" style={{ width: '32%', marginLeft: '10%' }} />
                <i className="tok-num" style={{ width: '22%' }} />
              </span>
            </div>
          )}
        </div>
      );
    }

    case 'svg': {
      const svg = preview?.kind === 'svg' ? preview : null;
      const c1 = svg?.palette[0] ?? '#d9623b';
      const c2 = svg?.palette[1] ?? '#2f5fb8';
      return (
        <div className="thumb-stage thumb-svg">
          <span className="thumb-svg-chip">{svg?.labels[0] || thumbTitle(title, 24)}</span>
          <div className="thumb-svg-artboard">
            <span className="thumb-svg-circle" style={{ background: c1 }} />
            <span className="thumb-svg-rect" style={{ background: c2 }}>
              <i className="tl" />
              <i className="tr" />
              <i className="bl" />
              <i className="br" />
            </span>
          </div>
        </div>
      );
    }
  }
});

/** What a live thumbnail visibly paints: the reader's stage (or the diagram canvas). */
function thumbnailPaint(host: HTMLElement): Element | null {
  return host.querySelector('.live-thumb__page > *, .live-thumb > :not(.live-thumb__viewport)');
}

export const ArtifactArtwork = memo(function ArtifactArtwork({
  artifact,
  eager = false,
}: {
  artifact: Pick<ArtifactSummary, 'type' | 'title' | 'preview'> &
    Partial<Pick<ArtifactSummary, 'slug' | 'current_version' | 'thumbnail_source' | 'thumbnail_language' | 'thumbnail_render_doc'>>;
  /** Mount live thumbnails immediately without waiting for IntersectionObserver on above-the-fold cards. */
  eager?: boolean | undefined;
}) {
  const spec = useMemo(() => artworkFor(artifact), [artifact.type, artifact.title]);
  const scene = SCENE_BY_VARIANT[spec.variant];
  const artworkRef = useRef<HTMLDivElement | null>(null);
  const [appBackground, setAppBackground] = useState<string | null>(null);
  // The real reader, scaled down, whenever there is something to render; the stylized
  // per-type artwork only remains as the fallback (unsupported, empty or oversized sources).
  const live = useMemo(
    () =>
      artifact.slug !== undefined && artifact.current_version !== undefined && hasLiveThumbnail(artifact)
        ? {
            slug: artifact.slug,
            type: artifact.type,
            title: artifact.title,
            current_version: artifact.current_version,
            thumbnail_source: artifact.thumbnail_source ?? null,
            thumbnail_language: artifact.thumbnail_language ?? null,
            thumbnail_render_doc: artifact.thumbnail_render_doc ?? null,
          }
        : null,
    [
      artifact.slug,
      artifact.type,
      artifact.title,
      artifact.current_version,
      artifact.thumbnail_source,
      artifact.thumbnail_language,
      artifact.thumbnail_render_doc,
    ],
  );
  const sandboxed = artifact.type === 'text/html' || artifact.type === 'application/vnd.curio.react';
  useAdaptiveEdge(artworkRef, {
    artifact: thumbnailPaint,
    reported: live && sandboxed ? appBackground ?? 'transparent' : null,
    enabled: Boolean(live),
    key: `${artifact.type}:${artifact.current_version ?? ''}`,
    // In a card, a thumbnail the exact colour of the card is the white-on-white case itself.
    seamlessIsIntentional: false,
  });
  return (
    <div
      ref={artworkRef}
      className="library-artwork"
      data-testid="artifact-artwork"
      data-artwork-variant={spec.variant}
      data-artwork-scene={scene}
      data-artwork-live={live ? 'true' : undefined}
      aria-hidden="true"
    >
      {live ? <LiveThumbnail artifact={live} eager={eager} onAppearance={setAppBackground} /> : <HtmlThumbnail variant={spec.variant} title={artifact.title} preview={artifact.preview} />}
    </div>
  );
});

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { renderSanitizedInto } from '../../lib/safeDom';
import './slide-deck.css';

/**
 * Navy "Stage + filmstrip" slide deck shared by the read-only viewer and the collab editor.
 *
 * Every slide is laid out on a fixed 960×540 canvas and scaled to its container, so typography
 * is identical in the stage, the filmstrip and fullscreen presentation. Content taller than the
 * canvas is shrunk to fit instead of clipped. Slide 1 carries the coral cover decoration.
 */

export const SLIDE_WIDTH = 960;
export const SLIDE_HEIGHT = 540;
/** Inner canvas padding (px, unscaled) used when measuring how much content fits. */
const SLIDE_PAD_Y = 56;

/** Scale a fixed 960×540 canvas to its host: by width, or to fit both axes (`contain`). */
function useCanvasScale(fit: 'width' | 'contain') {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = (): void => {
      const width = host.clientWidth;
      const height = host.clientHeight;
      if (width <= 0) return;
      const byWidth = width / SLIDE_WIDTH;
      setScale(fit === 'contain' && height > 0 ? Math.min(byWidth, height / SLIDE_HEIGHT) : byWidth);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [fit]);
  return { hostRef, scale };
}

/** Shrink slide content that overflows the 540px canvas so nothing is clipped. */
function useContentFit(deps: readonly unknown[]) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [fitScale, setFitScale] = useState(1);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const measure = (): void => {
      // Measure at natural size: offsetHeight ignores the transform applied below.
      const natural = content.offsetHeight;
      const available = SLIDE_HEIGHT - SLIDE_PAD_Y * 2;
      setFitScale(natural > available ? Math.max(0.35, available / natural) : 1);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
    // Callers pass the slide markdown so a new slide re-measures.
  }, deps);
  return { contentRef, fitScale };
}

export interface SlideCanvasProps {
  /** 1-based slide index; slide 1 is the cover. */
  index: number;
  children: ReactNode;
  fit?: 'width' | 'contain';
  /** Re-measure content fit when this changes (normally the slide markdown). */
  contentKey: string;
  className?: string;
}

/** One navy 16:9 slide scaled to its host. */
export function SlideCanvas({ index, children, fit = 'width', contentKey, className = '' }: SlideCanvasProps) {
  const { hostRef, scale } = useCanvasScale(fit);
  const { contentRef, fitScale } = useContentFit([contentKey, scale]);
  const cover = index === 1;
  const sized = scale > 0;
  return (
    <div
      ref={hostRef}
      className={`curio-slide-host ${fit === 'contain' ? 'is-contain' : ''} ${className}`}
      style={fit === 'width' && sized ? { height: Math.round(SLIDE_HEIGHT * scale) } : undefined}
    >
      <div
        className="curio-slide-sizer"
        style={sized ? { width: Math.round(SLIDE_WIDTH * scale), height: Math.round(SLIDE_HEIGHT * scale) } : undefined}
      >
      <div
        className={`curio-slide ${cover ? 'is-cover' : ''}`}
        data-slide-index={index}
        style={{
          width: SLIDE_WIDTH,
          height: SLIDE_HEIGHT,
          transform: `scale(${scale || 0.0001})`,
          visibility: scale > 0 ? 'visible' : 'hidden',
        }}
      >
        {cover ? (
          <>
            <span className="curio-slide__orb" aria-hidden="true" />
            <span className="curio-slide__ring" aria-hidden="true" />
          </>
        ) : null}
        <div className="curio-slide__frame">
          <div
            ref={contentRef}
            className="curio-slide__content"
            style={
              fitScale < 1
                ? { transform: `scale(${fitScale})`, width: `${100 / fitScale}%` }
                : undefined
            }
          >
            {children}
          </div>
        </div>
        <span className="curio-slide__num" aria-hidden="true">
          {index}
        </span>
      </div>
      </div>
    </div>
  );
}

type MarkedApi = typeof import('marked').marked;
let liteMarked: MarkedApi | null = null;
let liteMarkedPromise: Promise<MarkedApi> | null = null;
const LITE_HTML_CACHE_LIMIT = 100;
const liteHtmlCache = new Map<string, string>();

function loadLiteMarked(): Promise<MarkedApi> {
  if (liteMarked) return Promise.resolve(liteMarked);
  if (!liteMarkedPromise) {
    liteMarkedPromise = import('marked').then(({ marked }) => {
      liteMarked = marked;
      return marked;
    });
  }
  return liteMarkedPromise;
}

function parseLiteHtml(marked: MarkedApi, markdown: string): string {
  const cached = liteHtmlCache.get(markdown);
  if (cached !== undefined) return cached;
  const html = marked.parse(markdown, { gfm: true, async: false, breaks: false }) as string;
  if (liteHtmlCache.size >= LITE_HTML_CACHE_LIMIT) {
    const oldest = liteHtmlCache.keys().next().value;
    if (oldest !== undefined) liteHtmlCache.delete(oldest);
  }
  liteHtmlCache.set(markdown, html);
  return html;
}

/** Lightweight sanitized Markdown for thumbnails (no Mermaid/KaTeX/highlight passes). */
export function LiteSlideBody({ markdown }: { markdown: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [html, setHtml] = useState<string | null>(() => liteHtmlCache.get(markdown) ?? null);
  useEffect(() => {
    let cancelled = false;
    const cached = liteHtmlCache.get(markdown);
    if (cached !== undefined) {
      setHtml(cached);
      return;
    }
    if (liteMarked) {
      setHtml(parseLiteHtml(liteMarked, markdown));
      return;
    }
    void loadLiteMarked().then((marked) => {
      if (!cancelled) setHtml(parseLiteHtml(marked, markdown));
    });
    return () => {
      cancelled = true;
    };
  }, [markdown]);
  useEffect(() => {
    const node = ref.current;
    if (!node || html === null) return;
    renderSanitizedInto(node, html);
  }, [html]);
  return <div ref={ref} className="prose max-w-none" />;
}

export interface FilmstripSlide {
  index: number;
  markdown: string;
}

const FilmstripSlideItem = memo(function FilmstripSlideItem({
  slide,
  active,
  onSelect,
  buttonRef,
}: {
  slide: FilmstripSlide;
  active: boolean;
  onSelect: (index: number) => void;
  buttonRef: RefObject<HTMLButtonElement | null> | null;
}) {
  return (
    <button
      ref={buttonRef ?? undefined}
      type="button"
      className={`curio-filmstrip__item ${active ? 'is-active' : ''}`}
      aria-label={`Go to slide ${slide.index}`}
      aria-current={active ? 'true' : undefined}
      onClick={() => onSelect(slide.index)}
    >
      <span className="curio-filmstrip__face" aria-hidden="true" inert>
        <SlideCanvas index={slide.index} contentKey={slide.markdown}>
          <LiteSlideBody markdown={slide.markdown} />
        </SlideCanvas>
      </span>
    </button>
  );
});

/** Clickable row of slide thumbnails; faces are inert and hidden from the accessibility tree. */
export function SlideFilmstrip({
  slides,
  current,
  onSelect,
}: {
  slides: readonly FilmstripSlide[];
  current: number;
  onSelect: (index: number) => void;
}) {
  const activeRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [current]);
  if (slides.length <= 1) return null;
  return (
    <div className="curio-filmstrip curio-scrollbar" data-testid="slide-filmstrip" data-print-hide>
      {slides.map((slide) => (
        <FilmstripSlideItem
          key={slide.index}
          slide={slide}
          active={slide.index === current}
          onSelect={onSelect}
          buttonRef={slide.index === current ? activeRef : null}
        />
      ))}
    </div>
  );
}

/**
 * Fullscreen presentation for a deck element. Uses the Fullscreen API when available and
 * always renders a fixed full-window overlay as well, so a blocked request still presents.
 */
export function useSlidePresenter() {
  const targetRef = useRef<HTMLDivElement | null>(null);
  const [presenting, setPresenting] = useState(false);
  // The intended state: a fullscreen request can resolve after the viewer already stopped.
  const wantRef = useRef(false);

  const exitOwnFullscreen = useCallback(() => {
    const target = targetRef.current;
    if (target && document.fullscreenElement === target && typeof document.exitFullscreen === 'function') {
      document.exitFullscreen().catch(() => undefined);
    }
  }, []);

  const start = useCallback(() => {
    wantRef.current = true;
    setPresenting(true);
    const target = targetRef.current;
    if (target && typeof target.requestFullscreen === 'function' && !document.fullscreenElement) {
      target
        .requestFullscreen({ navigationUI: 'hide' })
        .then(() => {
          if (!wantRef.current) exitOwnFullscreen();
        })
        .catch(() => {
          /* Fullscreen denied (iframe policy, iOS); the fixed overlay still presents. */
        });
    }
  }, [exitOwnFullscreen]);

  const stop = useCallback(() => {
    wantRef.current = false;
    setPresenting(false);
    exitOwnFullscreen();
  }, [exitOwnFullscreen]);

  // Leaving fullscreen via the browser (Esc, F11, gesture) ends the presentation too, and a
  // late-arriving fullscreen after the viewer already stopped is undone.
  useEffect(() => {
    const onChange = (): void => {
      if (!document.fullscreenElement) {
        wantRef.current = false;
        setPresenting(false);
      } else if (!wantRef.current) {
        exitOwnFullscreen();
      }
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, [exitOwnFullscreen]);

  // Never leave the document stuck in fullscreen after the deck unmounts.
  useEffect(
    () => () => {
      wantRef.current = false;
      if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
        document.exitFullscreen().catch(() => undefined);
      }
    },
    [],
  );

  return { targetRef, presenting, start, stop };
}

/** Arrow/Space/PageUp/PageDown navigation and Esc to exit while presenting. */
export function usePresentKeys(
  presenting: boolean,
  index: number,
  go: (next: number) => void,
  stop: () => void,
): void {
  useEffect(() => {
    if (!presenting) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'ArrowRight' || event.key === ' ' || event.key === 'PageDown') {
        event.preventDefault();
        go(index + 1);
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        go(index - 1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        go(1);
      } else if (event.key === 'Escape') {
        stop();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [presenting, index, go, stop]);
}

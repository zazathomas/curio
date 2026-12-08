import { useEffect, useRef, useState } from 'react';
import { renderSanitizedInto } from '../../lib/safeDom';

/** Layout width of the unscaled slide stage (a 16:9 deck at 960×540); the stage is scaled to its column. */
export const SLIDE_THUMBNAIL_WIDTH = 960;
const STAGE_MIN_HEIGHT = 540;

/**
 * Scaled preview of one slide for the proposal review drawer.
 *
 * `html` is Markdown already parsed with `marked`; it reaches the DOM only through
 * `renderSanitizedInto`, the same single sanitizer every Markdown viewer uses, so a staged slide
 * can never run script or restyle the app. The stage lays out at `SLIDE_THUMBNAIL_WIDTH` and is
 * transformed down to the width of its column, so typography matches the read-only slide viewer.
 * The stage is `inert`: links in a thumbnail are preview, not navigation.
 */
export function SlideThumbnail({
  html,
  label,
  side,
  slideIndex = null,
  empty = false,
}: {
  html: string | null;
  /** Accessible name: which deck and slide this preview shows. */
  label: string;
  side: 'base' | 'staged';
  slideIndex?: number | null;
  /** True when this side of the comparison has no slide (an addition or a removal). */
  empty?: boolean;
}) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  const [stageHeight, setStageHeight] = useState(STAGE_MIN_HEIGHT);

  // Fit the stage to the frame: the frame's width sets the scale, the stage's unscaled height
  // sets the frame's height, so no content is clipped and no scrollbar appears.
  useEffect(() => {
    const frame = frameRef.current;
    const stage = stageRef.current;
    if (!frame || !stage) return;
    const fit = (): void => {
      const width = frame.clientWidth;
      if (width > 0) setScale(width / SLIDE_THUMBNAIL_WIDTH);
      setStageHeight(stage.offsetHeight);
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body || html === null) return;
    renderSanitizedInto(body, html);
  }, [html]);

  if (empty) {
    return (
      <div
        role="img"
        aria-label={label}
        data-testid="slide-thumbnail"
        data-side={side}
        data-slide-index={slideIndex ?? undefined}
        data-empty="true"
        className="grid aspect-video w-full place-items-center border border-dashed border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] p-3 text-center font-mono text-xs text-[var(--color-muted)]"
      >
        No slide on this side
      </div>
    );
  }

  return (
    <div
      ref={frameRef}
      role="img"
      aria-label={label}
      data-testid="slide-thumbnail"
      data-side={side}
      data-slide-index={slideIndex ?? undefined}
      className="relative w-full overflow-hidden border border-[var(--color-line)] bg-[var(--color-surface)]"
      style={{ height: Math.round(stageHeight * scale) }}
    >
      <div
        ref={stageRef}
        inert
        aria-hidden="true"
        className="absolute left-0 top-0 origin-top-left px-6 py-5 text-sm text-[var(--color-ink)] [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-[var(--color-line-strong)] [&_blockquote]:pl-3 [&_code]:font-mono [&_h1]:text-3xl [&_h1]:font-semibold [&_h2]:text-2xl [&_h2]:font-semibold [&_h3]:text-xl [&_h3]:font-semibold [&_li]:ml-5 [&_ol]:list-decimal [&_p]:my-2 [&_pre]:bg-[var(--color-code-bg)] [&_pre]:p-3 [&_pre]:text-xs [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:border-[var(--color-line)] [&_td]:p-1 [&_th]:border [&_th]:border-[var(--color-line)] [&_th]:p-1 [&_ul]:list-disc"
        style={{ width: SLIDE_THUMBNAIL_WIDTH, minHeight: STAGE_MIN_HEIGHT, transform: `scale(${scale})` }}
      >
        <div ref={bodyRef} />
      </div>
    </div>
  );
}

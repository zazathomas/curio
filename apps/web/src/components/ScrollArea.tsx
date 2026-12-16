import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export interface HorizontalScrollContainerProps {
  children: ReactNode;
  /** Applied to the outer wrapper (width, margins, borders), not the scrollport. */
  className?: string;
  /** Placed on the scrollport so tests can assert on the element that actually scrolls. */
  'data-testid'?: string;
  /**
   * Names the scrollport and, while it actually overflows, makes it a keyboard-focusable
   * region so arrow keys can scroll it. Omit it when the content is reachable by Tab.
   */
  'aria-label'?: string;
}

/** Sub-pixel leftovers are not worth a cue; only real overflow is. */
const OVERFLOW_EPSILON = 1;

/**
 * Horizontal scroll affordances for wide tables (Gallery table view, operator audit log).
 *
 * The scrollport always shows the thin `curio-scrollbar`; whenever columns are clipped on
 * either side, a surface-coloured edge fade and a small "Scroll" chevron tab appear on that
 * side. Overlays are `pointer-events: none`, so every cell underneath stays clickable.
 */
export function HorizontalScrollContainer({
  children,
  className = '',
  'data-testid': testId,
  'aria-label': ariaLabel,
}: HorizontalScrollContainerProps) {
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const frameRef = useRef<number | null>(null);

  const measure = useCallback(() => {
    const element = scrollElement;
    if (!element) return;
    const maxScrollLeft = element.scrollWidth - element.clientWidth;
    const left = element.scrollLeft > OVERFLOW_EPSILON;
    const right = element.scrollLeft < maxScrollLeft - OVERFLOW_EPSILON;
    setCanScrollLeft((prev) => (prev === left ? prev : left));
    setCanScrollRight((prev) => (prev === right ? prev : right));
  }, [scrollElement]);

  const scheduleMeasure = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      measure();
    });
  }, [measure]);

  // Viewport resizes, sidebar toggles, content updates and scrolling all coalesce into one
  // rAF measurement per frame instead of reading layout on every render event.
  useEffect(() => {
    if (!scrollElement) return;
    scheduleMeasure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleMeasure);
    observer?.observe(scrollElement);
    const content = scrollElement.firstElementChild;
    if (content) observer?.observe(content);
    const mutations =
      typeof MutationObserver === 'undefined' ? null : new MutationObserver(scheduleMeasure);
    mutations?.observe(scrollElement, { childList: true, subtree: true });
    scrollElement.addEventListener('scroll', scheduleMeasure, { passive: true });
    return () => {
      observer?.disconnect();
      mutations?.disconnect();
      scrollElement.removeEventListener('scroll', scheduleMeasure);
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [scrollElement, scheduleMeasure]);

  const overflows = canScrollLeft || canScrollRight;
  // The tab sits on the side that still has content; when both do, the right wins.
  const hintSide = canScrollRight ? 'right' : canScrollLeft ? 'left' : null;

  return (
    <div className={`relative ${className}`.trim()}>
      <div
        ref={setScrollElement}
        data-testid={testId}
        data-can-scroll-left={canScrollLeft ? 'true' : 'false'}
        data-can-scroll-right={canScrollRight ? 'true' : 'false'}
        role={ariaLabel ? 'region' : undefined}
        aria-label={ariaLabel}
        tabIndex={ariaLabel && overflows ? 0 : undefined}
        className="curio-scrollbar overflow-x-auto"
      >
        {children}
      </div>
      {canScrollLeft ? (
        <div
          aria-hidden="true"
          data-testid="scroll-fade-left"
          className="curio-scroll-fade-left absolute inset-y-0 left-0 w-8"
        />
      ) : null}
      {canScrollRight ? (
        <div
          aria-hidden="true"
          data-testid="scroll-fade-right"
          className="curio-scroll-fade-right absolute inset-y-0 right-0 w-8"
        />
      ) : null}
      {hintSide ? (
        <span
          aria-hidden="true"
          data-testid="scroll-hint"
          className={`pointer-events-none absolute top-0 flex items-center gap-1 border-b border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-1 font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-muted)] ${
            hintSide === 'right' ? 'right-0 border-l' : 'left-0 border-r'
          }`}
        >
          {hintSide === 'left' ? <ChevronLeft className="h-3 w-3" /> : null}
          Scroll
          {hintSide === 'right' ? <ChevronRight className="h-3 w-3" /> : null}
        </span>
      ) : null}
    </div>
  );
}

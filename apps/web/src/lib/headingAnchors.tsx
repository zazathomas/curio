/**
 * Deep-linkable Markdown section anchors (CM-6).
 *
 * Heading ids are deterministic and slugified, so `/a/<slug>#usage` lands on the "Usage"
 * section. Static (sanitized HTML) views get ids by walking the rendered DOM; the
 * collaborative TipTap editor gets them as ProseMirror node decorations, which never
 * mutate the shared Yjs document. Unknown anchors fall back to the top of the document
 * with a non-blocking notice.
 */

import { useEffect, useRef, useState } from 'react';

/** Lowercase, punctuation dropped, whitespace collapsed to single dashes. */
export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Assign deduplicated slug ids to every heading inside a rendered container. */
export function assignHeadingIds(container: HTMLElement): void {
  const seen = new Map<string, number>();
  for (const heading of Array.from(container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))) {
    const base = slugifyHeading(heading.textContent ?? '') || 'section';
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    heading.id = count === 0 ? base : `${base}-${count + 1}`;
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export interface AnchorJumpOptions {
  /** The deck handles #slide-N; it is not a missing heading in the current slide. */
  slide?: boolean;
  /** How many times to look for the target before declaring it missing. */
  attempts?: number;
  /** Delay between attempts (content can arrive after mount, e.g. over the collab socket). */
  retryDelayMs?: number;
  /** Re-run the jump whenever these values change (rendered HTML, editor instance, …). */
  deps: readonly unknown[];
}

/**
 * How far (px) a heading may drift from the top of the viewport before the jump re-scrolls it.
 * Async Mermaid/KaTeX layout above the target grows the document after `scrollIntoView()`, which
 * pushes the heading off the anchor it just landed on.
 */
export const ANCHOR_REALIGN_TOLERANCE_PX = 4;

/** How long late layout may keep re-aligning the target before the reader is assumed settled. */
export const ANCHOR_REALIGN_WINDOW_MS = 1500;

/** True when late layout moved the target away from the place the jump put it. */
export function anchorNeedsRealign(
  targetTop: number,
  landedTop: number,
  tolerance = ANCHOR_REALIGN_TOLERANCE_PX,
): boolean {
  return Math.abs(targetTop - landedTop) > tolerance;
}

/** Reader gestures that mean "I am scrolling now": the post-jump watch stops immediately. */
const INTERACTION_EVENT_TYPES = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;

/**
 * Scroll to `window.location.hash` inside `getContainer()` on mount and on `hashchange`.
 * Returns the anchor that could not be found (rendered as a non-blocking notice).
 */
export function useAnchorJump(
  getContainer: () => HTMLElement | null,
  options: AnchorJumpOptions,
): string | null {
  const { deps, attempts = 1, retryDelayMs = 250 } = options;
  const [missing, setMissing] = useState<string | null>(null);
  const containerGetter = useRef(getContainer);
  containerGetter.current = getContainer;

  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    let attemptsUsed = 0;
    /** Teardown for the post-jump layout watch, if a jump landed on a real target. */
    let stopSettling: (() => void) | null = null;

    const locate = (anchor: string): HTMLElement | null => {
      const container = containerGetter.current();
      if (!container) return null;
      return (
        Array.from(container.querySelectorAll<HTMLElement>('[id]')).find(
          (element) => element.id === anchor,
        ) ?? null
      );
    };

    /**
     * Keep the heading under the reader after late layout growth. Bounded to a short window and
     * cancelled the moment the reader scrolls, touches or types, so it never fights them.
     */
    const settle = (target: HTMLElement): void => {
      stopSettling?.();
      stopSettling = null;
      if (typeof ResizeObserver !== 'function') return;
      const container = containerGetter.current();
      const landedTop = target.getBoundingClientRect().top;
      let frame = 0;
      const realign = (): void => {
        frame = 0;
        if (cancelled) return;
        if (anchorNeedsRealign(target.getBoundingClientRect().top, landedTop)) {
          target.scrollIntoView({ block: 'start' });
        }
      };
      const schedule = (): void => {
        if (frame !== 0) return;
        frame = window.requestAnimationFrame(realign);
      };
      const observer = new ResizeObserver(schedule);
      if (container) observer.observe(container);
      observer.observe(target);
      const windowTimer = window.setTimeout(() => stop(), ANCHOR_REALIGN_WINDOW_MS);
      const stop = (): void => {
        if (stopSettling === null) return;
        stopSettling = null;
        window.clearTimeout(windowTimer);
        if (frame !== 0) window.cancelAnimationFrame(frame);
        observer.disconnect();
        for (const type of INTERACTION_EVENT_TYPES) {
          window.removeEventListener(type, stop, true);
        }
      };
      stopSettling = stop;
      for (const type of INTERACTION_EVENT_TYPES) {
        window.addEventListener(type, stop, true);
      }
    };

    const run = (): void => {
      if (cancelled) return;
      const raw = window.location.hash.replace(/^#/, '');
      if (raw.length === 0 || (options.slide && /^slide-\d+$/.test(raw))) {
        setMissing(null);
        return;
      }
      const anchor = safeDecode(raw);
      const target = locate(anchor);
      if (target) {
        setMissing(null);
        target.scrollIntoView({ block: 'start' });
        settle(target);
        return;
      }
      attemptsUsed += 1;
      if (attemptsUsed < attempts) {
        timer = window.setTimeout(run, retryDelayMs);
        return;
      }
      // CM-6: unknown anchor falls back to the top with a non-blocking notice.
      setMissing(anchor);
      containerGetter.current()?.scrollIntoView({ block: 'start' });
    };

    const onHashChange = (): void => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      attemptsUsed = 0;
      stopSettling?.();
      run();
    };

    run();
    window.addEventListener('hashchange', onHashChange);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      stopSettling?.();
      window.removeEventListener('hashchange', onHashChange);
    };
    // Callers pass the exact value deps the jump should react to.
  }, deps);

  return missing;
}

/** Non-blocking notice for a deep link that does not exist in this version (CM-6). */
export function AnchorNotice({ anchor }: { anchor: string }) {
  return (
    <p
      role="status"
      data-testid="anchor-notice"
      className="mb-4 border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-sm text-[var(--color-warning)]"
    >
      Anchor <code>#{anchor}</code> was not found in this version.
    </p>
  );
}

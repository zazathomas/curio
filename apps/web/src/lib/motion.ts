import { useEffect, useState, useSyncExternalStore, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';

/** True when the visitor requests reduced motion via OS/browser media settings. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Reliable probe for real discrete `display` transitions (guards Firefox bug 1882408 where
 * `CSS.supports('transition-behavior', 'allow-discrete')` returns true without transitioning
 * `display: none`).
 */
let cachedDisplayTransition: boolean | undefined;
export function canTransitionDisplay(): boolean {
  if (cachedDisplayTransition !== undefined) return cachedDisplayTransition;
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    !window.CSS?.supports?.('transition-behavior', 'allow-discrete') ||
    !document.body
  ) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText =
    'transition: display 1s allow-discrete !important; display: block; position: fixed; visibility: hidden; pointer-events: none;';
  document.body.appendChild(probe);
  void getComputedStyle(probe).display;
  probe.style.display = 'none';
  cachedDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return cachedDisplayTransition;
}

/**
 * Feature-detect CSS Scroll-Driven Animations including `animation-range` so browsers with
 * only partial support cleanly run the passive scroll-listener fallback.
 */
export function supportsScrollDriven(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.CSS?.supports?.('(animation-timeline: scroll()) and (animation-range: 0% 100%)'))
  );
}

/**
 * Feature-detect native CSS `sibling-index()` using a literal time unit (never `var()`, which
 * parses as valid in every browser and would false-positive).
 */
export function supportsNativeSiblingIndex(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.CSS?.supports?.('animation-delay: calc(sibling-index() * 0.1s)'))
  );
}

/**
 * Same-document View Transitions are safe on top-level documents when reduced motion is off.
 * Guarding `window.self === window.top && window.origin !== 'null'` prevents crashes inside
 * nested opaque-origin sandbox iframes.
 */
export function canUseViewTransitions(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    window.self === window.top &&
    window.origin !== 'null' &&
    'startViewTransition' in document &&
    !prefersReducedMotion()
  );
}

/* -------------------------------------------------------------------------- */
/* Shared-element hero slug store (guarantees unique view-transition-names)   */
/* -------------------------------------------------------------------------- */

let heroSlug: string | null = null;
const heroListeners = new Set<() => void>();

export function getHeroTransitionSlug(): string | null {
  return heroSlug;
}

export function setHeroTransitionSlug(slug: string | null): void {
  if (heroSlug === slug) return;
  heroSlug = slug;
  for (const listener of heroListeners) listener();
}

function subscribeHeroSlug(listener: () => void): () => void {
  heroListeners.add(listener);
  return () => heroListeners.delete(listener);
}

/** Subscribe to the currently transitioning artifact slug so only one card claims the hero name. */
export function useHeroTransitionSlug(): string | null {
  return useSyncExternalStore(subscribeHeroSlug, getHeroTransitionSlug, () => null);
}

/**
 * Wrap a synchronous DOM/route transition in `document.startViewTransition` when supported,
 * falling back cleanly without blocking when unsupported or under reduced motion.
 */
export function startAppViewTransition(
  update: () => void,
  options?: { heroSlug?: string | null; onFinished?: () => void },
): void {
  const nextHero = options?.heroSlug;
  if (!canUseViewTransitions()) {
    update();
    options?.onFinished?.();
    return;
  }

  if (nextHero !== undefined) {
    flushSync(() => setHeroTransitionSlug(nextHero));
  }

  const doc = document as Document & {
    startViewTransition?: (callback: () => void) => { finished: Promise<void> };
  };
  if (typeof doc.startViewTransition !== 'function') {
    if (nextHero !== undefined) setHeroTransitionSlug(null);
    update();
    options?.onFinished?.();
    return;
  }

  try {
    const transition = doc.startViewTransition(() => {
      flushSync(update);
    });
    void transition.finished
      .catch(() => {
        /* Aborted or skipped view transitions resolve harmlessly. */
      })
      .finally(() => {
        if (nextHero !== undefined) setHeroTransitionSlug(null);
        options?.onFinished?.();
      });
  } catch {
    if (nextHero !== undefined) setHeroTransitionSlug(null);
    update();
    options?.onFinished?.();
  }
}

/**
 * Update pointer-tracked hairline spotlight CSS custom properties (`--curio-mx`, `--curio-my`)
 * directly on the card element with zero React re-renders.
 */
export function updateSpotlightCoords(event: PointerEvent<HTMLElement>): void {
  if (event.pointerType === 'touch' || prefersReducedMotion()) return;
  const rect = event.currentTarget.getBoundingClientRect();
  event.currentTarget.style.setProperty('--curio-mx', `${Math.round(event.clientX - rect.left)}px`);
  event.currentTarget.style.setProperty('--curio-my', `${Math.round(event.clientY - rect.top)}px`);
}

/**
 * Keep a conditionally rendered element mounted briefly while its exit transition plays
 * (`data-closing="true"`), then unmount cleanly. Under reduced motion it unmounts immediately.
 */
export function useDiscretePresence(open: boolean, exitMs = 170): { mounted: boolean; closing: boolean } {
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
      return;
    }
    if (!mounted) return;
    if (prefersReducedMotion()) {
      setClosing(false);
      setMounted(false);
      return;
    }
    setClosing(true);
    const timer = window.setTimeout(() => {
      setClosing(false);
      setMounted(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, mounted, exitMs]);

  return { mounted, closing };
}

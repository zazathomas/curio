import { useEffect, type RefObject } from 'react';
import { adaptiveEdge, paintedBackground, surroundingBackground } from './contrastEdge';

type ThemeListener = () => void;

const themeListeners = new Set<ThemeListener>();
let sharedThemeObserver: MutationObserver | null = null;
let observedThemeTarget: Element | null = null;

/**
 * One shared `document.documentElement` mutation observer for every adaptive-edge card and
 * viewer. Each card subscribes a lightweight callback and unsubscribes on cleanup; the single
 * observer disconnects once the last subscriber leaves so no per-card observers linger.
 */
export function subscribeThemeChanges(listener: ThemeListener): () => void {
  themeListeners.add(listener);
  const target = document.documentElement;
  const ObserverCtor = globalThis.MutationObserver;
  if (ObserverCtor) {
    if (!sharedThemeObserver) {
      sharedThemeObserver = new ObserverCtor(() => {
        for (const current of [...themeListeners]) current();
      });
      observedThemeTarget = target;
      sharedThemeObserver.observe(target, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    } else if (observedThemeTarget !== target) {
      sharedThemeObserver.disconnect();
      observedThemeTarget = target;
      sharedThemeObserver.observe(target, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    }
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    themeListeners.delete(listener);
    if (themeListeners.size === 0) {
      sharedThemeObserver?.disconnect();
      sharedThemeObserver = null;
      observedThemeTarget = null;
    }
  };
}

/**
 * Keep `data-edge="on-light" | "on-dark"` on `ref` while the artifact inside it blends into its
 * surroundings (lib/contrastEdge), and remove it otherwise. CSS draws the edge from the attribute.
 *
 * `artifact` picks the element whose paint is the artifact's edge colour; `reported` overrides
 * it with a colour the sandboxed app reported over the bridge (its document is opaque to us).
 * Re-measured on theme changes, on resize (viewers mount lazily), and when `reported` or `key`
 * change. The high-contrast theme already draws hard black edges, so it never gets one.
 */
export function useAdaptiveEdge(
  ref: RefObject<HTMLElement | null>,
  options: {
    artifact: (host: HTMLElement) => Element | null;
    reported?: string | null | undefined;
    enabled?: boolean;
    key?: unknown;
    /** Treat an exact colour match as a designed, seamless surface (no edge). */
    seamlessIsIntentional?: boolean;
  },
): void {
  const { artifact, reported = null, enabled = true, key, seamlessIsIntentional = true } = options;
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    if (!enabled) {
      host.removeAttribute('data-edge');
      return;
    }
    let active = true;
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      if (!active) return;
      const theme = document.documentElement.dataset.theme;
      const target = artifact(host);
      const edge =
        theme === 'high-contrast'
          ? null
          : // A transparent app shows the frame behind it, so measure what is actually painted.
            adaptiveEdge(reported && reported !== 'transparent' ? reported : paintedBackground(target), surroundingBackground(host), {
              seamlessIsIntentional,
            });
      if (edge) host.setAttribute('data-edge', edge);
      else host.removeAttribute('data-edge');
    };
    const schedule = (): void => {
      if (!active) return;
      if (frame === 0) frame = window.requestAnimationFrame(measure);
    };
    schedule();
    // Lazy viewers paint a moment after mount; check again once they have settled.
    const late = [window.setTimeout(schedule, 350), window.setTimeout(schedule, 1200)];
    const unsubscribe = subscribeThemeChanges(schedule);
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    resize?.observe(host);
    return () => {
      active = false;
      if (frame !== 0) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      }
      for (const timer of late) window.clearTimeout(timer);
      unsubscribe();
      resize?.disconnect();
    };
  }, [ref, artifact, reported, enabled, key, seamlessIsIntentional]);
}

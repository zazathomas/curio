import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';

/**
 * Open diagrams centered and fitted to the visible canvas (never enlarged past 100%).
 */

/**
 * Give a rendered Mermaid SVG its natural pixel size from the viewBox and drop Mermaid's inline
 * `max-width`, so CSS can center it and shrink it to the stage (`max-width/max-height: 100%`)
 * without ever scaling it up.
 */
export function naturalSizeMermaidSvg(node: Element): void {
  if (!(node instanceof SVGSVGElement)) return;
  const box = node.viewBox?.baseVal;
  if (box && box.width > 0 && box.height > 0) {
    node.setAttribute('width', String(Math.ceil(box.width)));
    node.setAttribute('height', String(Math.ceil(box.height)));
  }
  node.style.removeProperty('max-width');
  node.style.removeProperty('width');
  node.style.removeProperty('height');
}

/** Viewport options: fit with a little breathing room, capped at 100% zoom. */
export const EXCALIDRAW_FIT_OPTIONS = {
  fitToViewport: true,
  viewportZoomFactor: 0.9,
  maxZoom: 1,
  animate: false,
} as const;

/**
 * Center the scene and fit it to the canvas once layout has settled (two frames, so Excalidraw
 * has measured its container), then call `onDone` one frame later, after the fitted viewport has
 * painted. Callers keep the canvas hidden until then, so the drawing never visibly jumps from
 * its saved scroll position to the center. Returns false when there is nothing to fit.
 */
export function fitExcalidrawScene(api: ExcalidrawImperativeAPI, onDone?: () => void): boolean {
  if (api.getSceneElements().length === 0) {
    onDone?.();
    return false;
  }
  const raf = typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame.bind(window) : (cb: () => void) => window.setTimeout(cb, 0);
  raf(() =>
    raf(() => {
      try {
        api.scrollToContent(undefined, EXCALIDRAW_FIT_OPTIONS);
      } catch {
        /* The canvas unmounted before layout settled. */
      }
      raf(() => onDone?.());
    }),
  );
  return true;
}

/** Longest the canvas stays hidden waiting for the fit (slow devices still see the drawing). */
export const EXCALIDRAW_REVEAL_TIMEOUT_MS = 800;

import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';

/** Pointer type, not the user agent: a tablet may also have a trackpad. */
export const TOUCH_QUERY = '(any-pointer: coarse), (pointer: coarse)';

/** Safari and Android can resize the visual viewport without changing the layout
 * viewport when a keyboard opens. Never counteract the user's pinch zoom. */
export function useTouchViewport(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const media = window.matchMedia(TOUCH_QUERY);
    const root = document.documentElement;
    let frame = 0;
    const clear = () => {
      root.style.removeProperty('--visible-height');
      root.style.removeProperty('--visible-top');
    };
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!media.matches || viewport.scale !== 1) return clear();
        root.style.setProperty('--visible-height', `${viewport.height}px`);
        root.style.setProperty('--visible-top', `${viewport.offsetTop}px`);
      });
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    media.addEventListener('change', update);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      media.removeEventListener('change', update);
      clear();
    };
  }, []);
}

type Point = { id: number; x: number; y: number; time: number };

/** Touch only. Leave vertical scrolling, pinch zoom, controls and selectable text to the browser. */
export function useSwipe(change: (direction: -1 | 1) => void) {
  const start = useRef<Point | null>(null);
  return {
    onPointerDown(event: ReactPointerEvent<HTMLElement>) {
      start.current = null;
      if (!event.isPrimary || event.pointerType !== 'touch' || event.target instanceof Element &&
        event.target.closest('a, button, input, textarea, select, [contenteditable], pre, table, summary')) return;
      start.current = { id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp };
    },
    onPointerCancel() { start.current = null; },
    onPointerUp(event: ReactPointerEvent<HTMLElement>) {
      const first = start.current;
      start.current = null;
      if (!first || first.id !== event.pointerId || event.timeStamp - first.time > 700 || window.getSelection()?.isCollapsed === false) return;
      const dx = event.clientX - first.x;
      const dy = event.clientY - first.y;
      if (Math.abs(dx) >= 48 && Math.abs(dx) > 1.6 * Math.abs(dy)) change(dx < 0 ? 1 : -1);
    },
  };
}

/** Keep a normal cover tap as a link. A stationary long press opens the same
 * actions as the visible menu button and must not activate the underlying link. */
export function useCoverPress(open: () => void) {
  const timer = useRef<number | undefined>(undefined);
  const start = useRef<Point | null>(null);
  const consumed = useRef(false);
  const cancel = () => {
    window.clearTimeout(timer.current);
    start.current = null;
  };
  useEffect(() => cancel, []);
  return {
    onPointerDown(event: ReactPointerEvent<HTMLAnchorElement>) {
      cancel();
      consumed.current = false;
      if (event.pointerType !== 'touch' || !event.isPrimary) return;
      start.current = { id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp };
      timer.current = window.setTimeout(() => {
        consumed.current = true;
        cancel();
        open();
      }, 520);
    },
    onPointerMove(event: ReactPointerEvent<HTMLAnchorElement>) {
      const first = start.current;
      if (first && (first.id !== event.pointerId || Math.hypot(event.clientX - first.x, event.clientY - first.y) > 10)) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onLostPointerCapture: cancel,
    onContextMenu(event: React.MouseEvent<HTMLAnchorElement>) {
      if (start.current || consumed.current) event.preventDefault();
    },
    onClick(event: React.MouseEvent<HTMLAnchorElement>) {
      if (consumed.current && event.detail !== 0) event.preventDefault();
      consumed.current = false;
    },
  };
}

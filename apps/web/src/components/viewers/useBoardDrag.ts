import { useCallback, useEffect, useRef, type PointerEvent } from 'react';

export interface CardTarget {
  columnId: string;
  cardId: string;
  position: 'before' | 'after';
}

interface Options {
  editable: boolean;
  start: (id: string) => void;
  highlight: (column: string | null, target: CardTarget | null) => void;
  move: (id: string, column: string, anchor: string | null, position: 'before' | 'after') => void;
  clear: () => void;
}

/** Native HTML drag/drop still handles the mouse. Only the dedicated grip owns
 * a touch or pen drag; the rest of the board stays scrollable in both axes. */
export function useBoardDrag(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), [options.editable]);

  return useCallback((event: PointerEvent<HTMLButtonElement>, id: string) => {
    const grip: HTMLButtonElement = event.currentTarget;
    delete grip.dataset.dragged;
    if (!latest.current.editable || event.pointerType === 'mouse' || !event.isPrimary || event.button !== 0) return;
    const board = grip.closest<HTMLElement>('[data-kanban]');
    if (!board) return;
    cancel.current?.();
    const { pointerId, clientX: startX, clientY: startY } = event;
    let x = startX;
    let y = startY;
    let dragging = false;
    let frame = 0;
    const listeners = new AbortController();
    const { signal } = listeners;
    grip.setPointerCapture(pointerId);

    function destination() {
      const node = document.elementFromPoint(x, y);
      const column = node?.closest<HTMLElement>('[data-drop-column]');
      const columnId = column?.dataset.dropColumn;
      if (!column || !columnId || !board?.contains(column)) return null;
      const card = node?.closest<HTMLElement>('[data-drop-card]');
      if (card?.dataset.dropCard === id) return null;
      const box = card?.getBoundingClientRect();
      const anchor: CardTarget | null = card?.dataset.dropCard && box ? {
        columnId,
        cardId: card.dataset.dropCard,
        position: y < box.top + box.height / 2 ? 'before' : 'after',
      } : null;
      return { columnId, anchor };
    }

    function paint() {
      frame = 0;
      if (!board || !grip.isConnected || !latest.current.editable) return finish();
      const rect = board.getBoundingClientRect();
      const edge = 42;
      const left = Math.max(0, rect.left);
      const right = Math.min(window.innerWidth, rect.right);
      if (x >= left && x <= right && y >= rect.top && y <= rect.bottom) {
        const dx = x < left + edge ? -10 : x > right - edge ? 10 : 0;
        const oldLeft = board.scrollLeft;
        board.scrollLeft += dx;
        if (oldLeft !== board.scrollLeft) frame = requestAnimationFrame(paint);
      }
      const target = destination();
      latest.current.highlight(target?.columnId ?? null, target?.anchor ?? null);
    }

    function finish() {
      listeners.abort();
      cancelAnimationFrame(frame);
      cancel.current = null;
      if (grip.hasPointerCapture(pointerId)) grip.releasePointerCapture(pointerId);
      if (dragging) latest.current.clear();
    }
    cancel.current = finish;
    grip.addEventListener('pointermove', (e) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      if (!dragging) {
        if (Math.hypot(x - startX, y - startY) < 8) return;
        dragging = true;
        latest.current.start(id);
        // A native click may follow pointerup on the captured handle. It must not open the card.
        grip.dataset.dragged = 'true';
      }
      if (!frame) frame = requestAnimationFrame(paint);
    }, { signal });
    grip.addEventListener('pointerup', (e) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      const target = dragging && latest.current.editable && destination();
      finish();
      if (target) latest.current.move(id, target.columnId, target.anchor?.cardId ?? null, target.anchor?.position ?? 'after');
    }, { signal });
    const abort = (e: globalThis.PointerEvent) => { if (e.pointerId === pointerId) finish(); };
    grip.addEventListener('pointercancel', abort, { signal });
    grip.addEventListener('lostpointercapture', abort, { signal });
    window.addEventListener('blur', finish, { signal });
    document.addEventListener('pointerdown', (e) => { if (e.pointerId !== pointerId) finish(); }, { signal, capture: true });
  }, []);
}

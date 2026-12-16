import { useEffect, useRef, useState } from 'react';

const MAX_FILLER_ROWS = 200;

/**
 * Empty spreadsheet rows that continue the grid down to the bottom of the canvas, like Excel.
 *
 * Two fills need different measurements:
 * - `viewport` (viewer and editor): the scroll box has a fixed height, so the target is its own
 *   `clientHeight` and the trailing rows make the grid end at the bottom edge without scrolling.
 * - `page`: the sheet grows with its content, so the target is the distance from the sheet's top
 *   to the bottom of the first screen (the filler itself inflates the sheet height, which is why
 *   the current filler height is subtracted from the measured content).
 *
 * In both modes the count is recomputed on content changes, viewport resizes and Focus mode
 * toggles. Outside a reader canvas there is no filler.
 */
export function useCsvFillerRows(deps: readonly unknown[]) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const [fillerRows, setFillerRows] = useState(0);
  const fillerRef = useRef(0);

  useEffect(() => {
    const scroll = scrollRef.current;
    const table = tableRef.current;
    const reader = scroll?.closest<HTMLElement>('.workspace-reader[data-reader-fill]');
    if (!scroll || !table || !reader) {
      fillerRef.current = 0;
      setFillerRows(0);
      return;
    }
    const viewportFill = reader.dataset.readerFill === 'viewport';
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      const filler = table.querySelector<HTMLElement>('tbody tr.csv-sheet__filler');
      const sample = filler ?? table.querySelector<HTMLElement>('tbody tr') ?? table.querySelector<HTMLElement>('thead tr:last-child');
      const rowHeight = sample?.getBoundingClientRect().height ?? 0;
      if (rowHeight <= 0) return;
      // Real content height: the table minus the empty rows this hook currently contributes.
      const contentHeight = Math.max(0, table.getBoundingClientRect().height - fillerRef.current * rowHeight);
      let target: number;
      if (viewportFill) {
        // The scroll box is the fixed-height viewport; fill whatever space is left in it.
        target = scroll.clientHeight;
      } else {
        const sheet = scroll.closest<HTMLElement>('.csv-sheet');
        const readerPad = parseFloat(getComputedStyle(reader).paddingBottom) || 0;
        const sheetBorder = sheet ? parseFloat(getComputedStyle(sheet).borderBottomWidth) || 0 : 0;
        // Page coordinates: the canvas ends at the bottom of the first screen (document y = innerHeight).
        const scrollTop = scroll.getBoundingClientRect().top + window.scrollY;
        target = window.innerHeight - scrollTop - readerPad - sheetBorder;
      }
      const next = Math.min(MAX_FILLER_ROWS, Math.max(0, Math.floor((target - contentHeight) / rowHeight)));
      if (next !== fillerRef.current) {
        fillerRef.current = next;
        setFillerRows(next);
      }
    };
    const schedule = (): void => {
      if (frame === 0) frame = window.requestAnimationFrame(measure);
    };
    schedule();
    window.addEventListener('resize', schedule);
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    resize?.observe(table);
    // The viewport fill is sized by its scroll box, not by the window or the page scroll offset.
    if (viewportFill) resize?.observe(scroll);
    const header = document.querySelector('[data-app-header]');
    if (header) resize?.observe(header);
    // Focus mode toggles a class on <html>, which moves the sheet to the top of the viewport.
    const classes = new MutationObserver(schedule);
    classes.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule);
      resize?.disconnect();
      classes.disconnect();
    };
    // Callers pass the parsed rows so new content re-measures.
  }, deps);

  return { scrollRef, tableRef, fillerRows };
}

import { useEffect, useRef, useState } from 'react';

const MAX_FILLER_ROWS = 200;

/**
 * Empty spreadsheet rows that continue the grid down to the bottom of the page, like Excel,
 * when a short sheet sits in the full-height artifact canvas. The target is measured from the
 * viewport (not the sheet's own height, which the filler itself inflates), and recomputed on
 * resize, content changes and Focus mode toggles. Outside the page-fill canvas there is none.
 */
export function useCsvFillerRows(deps: readonly unknown[]) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const [fillerRows, setFillerRows] = useState(0);
  const fillerRef = useRef(0);

  useEffect(() => {
    const scroll = scrollRef.current;
    const table = tableRef.current;
    const reader = scroll?.closest<HTMLElement>('.workspace-reader[data-reader-fill="page"]');
    if (!scroll || !table || !reader) {
      setFillerRows(0);
      return;
    }
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      const filler = table.querySelector<HTMLElement>('tbody tr.csv-sheet__filler');
      const sample = filler ?? table.querySelector<HTMLElement>('tbody tr') ?? table.querySelector<HTMLElement>('thead tr:last-child');
      const rowHeight = sample?.getBoundingClientRect().height ?? 0;
      if (rowHeight <= 0) return;
      const sheet = scroll.closest<HTMLElement>('.csv-sheet');
      const readerPad = parseFloat(getComputedStyle(reader).paddingBottom) || 0;
      const sheetBorder = sheet ? parseFloat(getComputedStyle(sheet).borderBottomWidth) || 0 : 0;
      // Page coordinates: the canvas ends at the bottom of the first screen (document y = innerHeight).
      const scrollTop = scroll.getBoundingClientRect().top + window.scrollY;
      const target = window.innerHeight - scrollTop - readerPad - sheetBorder;
      const base = table.getBoundingClientRect().height - fillerRef.current * rowHeight;
      const next = Math.min(MAX_FILLER_ROWS, Math.max(0, Math.floor((target - base) / rowHeight)));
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

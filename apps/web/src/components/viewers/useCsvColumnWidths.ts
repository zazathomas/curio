import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import { excelColumnLabel } from '../../lib/csv';

/**
 * Interactive CSV column widths, shared by the read-only sheet (`CsvViewer`) and the grid
 * editor (`CsvGridEditor`).
 *
 * Untouched sheets keep their content-driven `table-layout: auto` sizing. The first resize
 * snapshots every visible column so the table can switch to `table-layout: fixed`: from then on
 * the dragged column changes alone instead of every column re-flowing around it.
 */

/** Narrowest and widest a resized column may become, in CSS pixels. */
export const MIN_COL_WIDTH = 56;
export const MAX_COL_WIDTH = 960;
/** Fixed leading row-number column and the editor's trailing per-row remove control. */
export const GUTTER_COL_WIDTH = 40;
export const EDITOR_ACTION_COL_WIDTH = 32;

const KEYBOARD_RESIZE_STEP = 16;

export type CsvColumnWidths = Record<number, number>;

export function clampColumnWidth(width: number): number {
  if (!Number.isFinite(width)) return MIN_COL_WIDTH;
  return Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, Math.round(width)));
}

/**
 * Stored widths after removing one column: later columns slide down a slot, the removed column
 * is dropped, and an untouched map is returned as-is so React can skip the render.
 */
export function remapColumnWidths(widths: CsvColumnWidths, removedIndex: number): CsvColumnWidths {
  const next: CsvColumnWidths = {};
  let changed = false;
  for (const [key, width] of Object.entries(widths)) {
    const index = Number(key);
    if (index === removedIndex) {
      changed = true;
      continue;
    }
    const target = index > removedIndex ? index - 1 : index;
    if (target !== index) changed = true;
    next[target] = width;
  }
  return changed ? next : widths;
}

/** Drop widths for columns that no longer exist (a column removed from the end). */
export function pruneColumnWidths(widths: CsvColumnWidths, columnCount: number): CsvColumnWidths {
  let changed = false;
  const next: CsvColumnWidths = {};
  for (const [key, width] of Object.entries(widths)) {
    const index = Number(key);
    if (index >= columnCount) {
      changed = true;
      continue;
    }
    next[index] = width;
  }
  return changed ? next : widths;
}

/**
 * Align a fixed-width map with the live column count: columns added to a resized sheet inherit
 * their predecessor's width, widths for columns that disappeared are dropped. An empty map (no
 * manual widths yet) is left alone so the sheet keeps auto sizing.
 */
export function syncColumnWidths(widths: CsvColumnWidths, columnCount: number): CsvColumnWidths {
  const keys = Object.keys(widths);
  if (keys.length === 0) return widths;
  let changed = false;
  const next: CsvColumnWidths = {};
  for (let index = 0; index < columnCount; index += 1) {
    const width = widths[index] ?? next[index - 1] ?? MIN_COL_WIDTH;
    if (widths[index] === undefined) changed = true;
    next[index] = width;
  }
  for (const key of keys) {
    if (Number(key) >= columnCount) changed = true;
  }
  return changed ? next : widths;
}

export interface CsvResizeHandleProps {
  role: 'separator';
  tabIndex: number;
  'aria-orientation': 'vertical';
  'aria-label': string;
  'aria-valuemin': number;
  'aria-valuemax': number;
  'aria-valuenow'?: number;
  title: string;
  'data-testid': string;
  'data-column': number;
  onClick: (event: MouseEvent<HTMLElement>) => void;
  onDoubleClick: (event: MouseEvent<HTMLElement>) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
  onLostPointerCapture: (event: PointerEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

export interface UseCsvColumnWidthsOptions {
  columns: number;
  tableRef: { readonly current: HTMLTableElement | null };
  /** The grid editor also renders a trailing per-row remove column. */
  actionColumn?: boolean;
}

export interface CsvColumnWidthsApi {
  widths: CsvColumnWidths;
  /** True once the sheet is pinned to explicit pixel widths (`table-layout: fixed`). */
  resized: boolean;
  /** Inline table width while resized, so the sheet scrolls horizontally instead of squeezing. */
  tableStyle: { width: string } | undefined;
  widthFor: (index: number) => number;
  handleProps: (index: number) => CsvResizeHandleProps;
  /** Restore one column to the auto-fit width captured before the first resize. */
  resetColumn: (index: number) => void;
  /** Forget one column's width after it is removed, sliding later widths down. */
  dropColumn: (index: number) => void;
}

export function useCsvColumnWidths({
  columns,
  tableRef,
  actionColumn = false,
}: UseCsvColumnWidthsOptions): CsvColumnWidthsApi {
  const [widths, setWidths] = useState<CsvColumnWidths>({});
  const widthsRef = useRef(widths);
  widthsRef.current = widths;

  /** Content-driven widths measured the first time a resize starts; doubles as auto-fit. */
  const naturalRef = useRef<CsvColumnWidths | null>(null);
  const dragRef = useRef<{ column: number; pointerId: number; startX: number; startWidth: number } | null>(null);
  const dragBaseRef = useRef<CsvColumnWidths | null>(null);
  const dragFrameRef = useRef<number | null>(null);
  const pendingClientXRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (dragFrameRef.current !== null) window.cancelAnimationFrame(dragFrameRef.current);
      dragFrameRef.current = null;
    },
    [],
  );

  const resized = Object.keys(widths).length > 0;

  /** Every column's current pixel width, measured from the column-letter headers. */
  const measure = useCallback((): CsvColumnWidths => {
    const measured: CsvColumnWidths = {};
    const table = tableRef.current;
    if (table) {
      for (const header of Array.from(table.querySelectorAll<HTMLElement>('th[data-col-index]'))) {
        const index = Number(header.dataset.colIndex);
        if (!Number.isInteger(index)) continue;
        const width = header.getBoundingClientRect().width;
        if (width > 0) measured[index] = clampColumnWidth(width);
      }
    }
    for (let index = 0; index < columns; index += 1) {
      measured[index] ??= clampColumnWidth(widthsRef.current[index] ?? MIN_COL_WIDTH);
    }
    return measured;
  }, [columns, tableRef]);

  /** Snapshot the auto-sized grid, remembering it as the auto-fit target for resets. */
  const capture = useCallback((): CsvColumnWidths => {
    const measured = measure();
    naturalRef.current ??= measured;
    return measured;
  }, [measure]);

  // Follow the live column count: a new column inherits a width, a vanished one is dropped.
  useEffect(() => {
    setWidths((current) => syncColumnWidths(current, columns));
    naturalRef.current = naturalRef.current ? syncColumnWidths(naturalRef.current, columns) : null;
  }, [columns]);

  const resetColumn = useCallback((column: number): void => {
    setWidths((current) => {
      if (current[column] === undefined) return current;
      const natural = naturalRef.current;
      const next = { ...current };
      if (natural?.[column] !== undefined) next[column] = natural[column]!;
      else delete next[column];
      // Every column back at its measured width: return to the auto layout entirely.
      const settled = natural !== null && Object.keys(next).every((key) => next[Number(key)] === natural[Number(key)]);
      return settled ? {} : next;
    });
  }, []);

  const dropColumn = useCallback((column: number): void => {
    setWidths((current) => remapColumnWidths(current, column));
    if (naturalRef.current) naturalRef.current = remapColumnWidths(naturalRef.current, column);
  }, []);

  const applyWidth = useCallback((column: number, delta: number): void => {
    const current = widthsRef.current;
    const base = Object.keys(current).length === 0 ? capture() : current;
    const width = clampColumnWidth((base[column] ?? MIN_COL_WIDTH) + delta);
    if (base[column] === width) {
      if (base !== current) setWidths(base);
      return;
    }
    setWidths({ ...base, [column]: width });
  }, [capture]);

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>): void => {
      const column = Number(event.currentTarget.dataset.column);
      if (event.button !== 0 || !Number.isInteger(column)) return;
      // Never let a resize drag select or sort the column it starts on.
      event.preventDefault();
      event.stopPropagation();
      const base = capture();
      dragBaseRef.current = base;
      setWidths(base);
      dragRef.current = {
        column,
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: base[column] ?? MIN_COL_WIDTH,
      };
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointers (tests) have no live pointer to capture.
      }
    },
    [capture],
  );

  const onPointerMove = useCallback((event: PointerEvent<HTMLElement>): void => {
    const drag = dragRef.current;
    const base = dragBaseRef.current;
    if (!drag || !base || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    pendingClientXRef.current = event.clientX;
    if (dragFrameRef.current !== null) return;
    dragFrameRef.current = window.requestAnimationFrame(() => {
      dragFrameRef.current = null;
      const currentDrag = dragRef.current;
      const currentBase = dragBaseRef.current;
      const clientX = pendingClientXRef.current;
      pendingClientXRef.current = null;
      if (!currentDrag || !currentBase || clientX === null) return;
      const width = clampColumnWidth(currentDrag.startWidth + (clientX - currentDrag.startX));
      if (currentBase[currentDrag.column] === width) return;
      currentBase[currentDrag.column] = width;
      setWidths({ ...currentBase });
    });
  }, []);

  // `lostpointercapture` can arrive without a pointerup; clear dragRef in either case so a
  // subsequent hover can never keep resizing the column.
  const endDrag = useCallback((event: PointerEvent<HTMLElement>): void => {
    const drag = dragRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (dragFrameRef.current !== null) {
      window.cancelAnimationFrame(dragFrameRef.current);
      dragFrameRef.current = null;
    }
    const pendingX = pendingClientXRef.current;
    pendingClientXRef.current = null;
    const base = dragBaseRef.current;
    if (pendingX !== null && base) {
      const width = clampColumnWidth(drag.startWidth + (pendingX - drag.startX));
      if (base[drag.column] !== width) {
        base[drag.column] = width;
        setWidths({ ...base });
      }
    }
    try {
      event.currentTarget.releasePointerCapture(drag.pointerId);
    } catch {
      // Already released (or never captured).
    }
    dragRef.current = null;
    dragBaseRef.current = null;
  }, []);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>): void => {
      const column = Number(event.currentTarget.dataset.column);
      if (!Number.isInteger(column)) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        applyWidth(column, event.key === 'ArrowRight' ? KEYBOARD_RESIZE_STEP : -KEYBOARD_RESIZE_STEP);
      } else if (event.key === 'Home') {
        event.preventDefault();
        event.stopPropagation();
        resetColumn(column);
      }
    },
    [applyWidth, resetColumn],
  );

  const handleProps = useCallback(
    (column: number): CsvResizeHandleProps => {
      const label = excelColumnLabel(column);
      const width = widths[column];
      return {
        role: 'separator',
        tabIndex: 0,
        'aria-orientation': 'vertical',
        'aria-label': `Resize column ${label}`,
        'aria-valuemin': MIN_COL_WIDTH,
        'aria-valuemax': MAX_COL_WIDTH,
        ...(width === undefined ? {} : { 'aria-valuenow': width }),
        title: `Drag to resize column ${label} · double-click or Home to auto-fit`,
        'data-testid': `csv-resize-col-${label}`,
        'data-column': column,
        onClick: (event) => {
          event.preventDefault();
          event.stopPropagation();
        },
        onDoubleClick: (event) => {
          event.preventDefault();
          event.stopPropagation();
          resetColumn(column);
        },
        onContextMenu: (event) => {
          event.stopPropagation();
        },
        onPointerDown,
        onPointerMove,
        onPointerUp: endDrag,
        onPointerCancel: endDrag,
        onLostPointerCapture: endDrag,
        onKeyDown,
      };
    },
    [widths, onPointerDown, onPointerMove, endDrag, onKeyDown, resetColumn],
  );

  const widthFor = useCallback(
    (index: number): number => clampColumnWidth(widths[index] ?? MIN_COL_WIDTH),
    [widths],
  );

  const tableStyle = useMemo(() => {
    if (!resized) return undefined;
    let total = GUTTER_COL_WIDTH + (actionColumn ? EDITOR_ACTION_COL_WIDTH : 0);
    for (let index = 0; index < columns; index += 1) total += widths[index] ?? MIN_COL_WIDTH;
    return { width: `${total}px` };
  }, [resized, widths, columns, actionColumn]);

  return { widths, resized, tableStyle, widthFor, handleProps, resetColumn, dropColumn };
}

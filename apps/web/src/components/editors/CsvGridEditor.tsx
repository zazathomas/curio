import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { excelColumnLabel, isNumericCell, parseCsv, serializeCsv } from '../../lib/csv.ts';
import { useCsvFillerRows } from '../viewers/useCsvFillerRows';
import {
  EDITOR_ACTION_COL_WIDTH,
  GUTTER_COL_WIDTH,
  useCsvColumnWidths,
} from '../viewers/useCsvColumnWidths';
import '../viewers/media-viewers.css';

export interface CsvGridEditorProps {
  content: string;
  readOnly: boolean;
  onChange: (next: string) => void;
}

/**
 * Data rows in a parsed CSV grid. Row 0 is the header, so it is not counted and an
 * empty (or header-only) grid reports 0 rather than going negative.
 */
export function countCsvDataRows(rows: string[][]): number {
  return Math.max(0, rows.length - 1);
}

/**
 * Append empty rows through `targetRow` (0-based, inclusive) so clicking or keyboard-moving into
 * an empty grid row materializes it. Appended rows are padded to the widest row, the clicked
 * column and at least one cell, so the new row can hold the clicked column without going ragged.
 * A target that is already a real row returns the same array, so React can skip the update.
 */
export function appendRowsThrough(rows: string[][], targetRow: number, targetCol: number): string[][] {
  if (targetRow < rows.length || targetRow < 0) return rows;
  const width = Math.max(
    rows.reduce((max, row) => Math.max(max, row.length), 0),
    targetCol + 1,
    1,
  );
  const appended = Array.from({ length: targetRow - rows.length + 1 }, () => new Array<string>(width).fill(''));
  return [...rows, ...appended];
}

/** Debounce window for propagating cell edits to the parent draft. */
export const CSV_SERIALIZE_DEBOUNCE_MS = 150;

interface CsvRowProps {
  row: string[];
  rowIndex: number;
  readOnly: boolean;
  /** The header row is kept whenever other rows exist, so its remove control is inert. */
  headerLocked: boolean;
  onCellChange: (rowIndex: number, cellIndex: number, value: string) => void;
  onFocusCell: (rowIndex: number, cellIndex: number) => void;
  onBlurCell: () => void;
  /** ArrowDown / Enter: move down one row, materializing it when the cell is the last real row. */
  onTraverseDown: (rowIndex: number, cellIndex: number) => void;
  onRemoveRow: (rowIndex: number) => void;
}

const CsvRow = memo(function CsvRow({
  row,
  rowIndex,
  readOnly,
  headerLocked,
  onCellChange,
  onFocusCell,
  onBlurCell,
  onTraverseDown,
  onRemoveRow,
}: CsvRowProps) {
  return (
    <tr className={rowIndex === 0 ? 'csv-sheet__edit-header' : undefined}>
      <th className="csv-sheet__gutter" scope="row" data-print-hide>
        {rowIndex + 1}
      </th>
      {row.map((cell, cellIndex) => {
        const cellLabel =
          rowIndex === 0 ? `Header column ${cellIndex + 1}` : `Row ${rowIndex} column ${cellIndex + 1}`;
        // A cell that contains a newline edits as a textarea: an <input> strips the line breaks
        // from its value, which would silently flatten the field on the first keystroke.
        const multiline = cell.includes('\n');
        return (
          <td
            key={cellIndex}
            className={`csv-sheet__edit-cell${rowIndex > 0 && isNumericCell(cell) ? ' is-numeric' : ''}`}
          >
            {/* Invisible copy of the value: the table sizes columns from it exactly like the
                read-only sheet, and the input is laid over it with the same padding and font. */}
            <span className="csv-sheet__edit-sizer" aria-hidden="true">
              {cell || '\u00a0'}
            </span>
            {multiline ? (
              <textarea
                aria-label={cellLabel}
                className="csv-sheet__edit-input resize-none overflow-hidden"
                data-cell-row={rowIndex}
                data-cell-col={cellIndex}
                value={cell}
                rows={cell.split('\n').length}
                readOnly={readOnly}
                onFocus={() => onFocusCell(rowIndex, cellIndex)}
                onBlur={onBlurCell}
                onChange={(event) => onCellChange(rowIndex, cellIndex, event.target.value)}
              />
            ) : (
              <input
                aria-label={cellLabel}
                className="csv-sheet__edit-input"
                data-cell-row={rowIndex}
                data-cell-col={cellIndex}
                value={cell}
                readOnly={readOnly}
                onFocus={() => onFocusCell(rowIndex, cellIndex)}
                onBlur={onBlurCell}
                onChange={(event) => onCellChange(rowIndex, cellIndex, event.target.value)}
                onKeyDown={(event) => {
                  // Enter/ArrowDown continue the column downwards, creating the next row when the
                  // caret is already on the last real one (Excel's behaviour).
                  if (event.key !== 'ArrowDown' && event.key !== 'Enter') return;
                  event.preventDefault();
                  onTraverseDown(rowIndex, cellIndex);
                }}
              />
            )}
          </td>
        );
      })}
      <td className="csv-sheet__remove" data-print-hide>
        <button
          type="button"
          aria-label={`Remove row ${rowIndex + 1}`}
          title={
            headerLocked ? 'The header row is kept while the table has data rows.' : `Remove row ${rowIndex + 1}`
          }
          data-testid={`csv-remove-row-${rowIndex + 1}`}
          disabled={readOnly || headerLocked}
          onClick={() => onRemoveRow(rowIndex)}
          className="px-1 text-xs text-[var(--color-muted)] hover:text-[var(--color-danger)] disabled:opacity-40"
        >
          ×
        </button>
      </td>
    </tr>
  );
});

/** Editable CSV grid that serializes back to RFC 4180 (ED-1). */
export function CsvGridEditor({ content, readOnly, onChange }: CsvGridEditorProps) {
  const [rows, setRows] = useState<string[][]>(() => parseCsv(content));
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const lastSerializedRef = useRef<string>(content);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const pendingTimerRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);

  const flushNow = useCallback((): void => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    const serialized = serializeCsv(rowsRef.current);
    lastSerializedRef.current = serialized;
    onChangeRef.current(serialized);
  }, []);

  const scheduleFlush = useCallback((): void => {
    if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current);
    pendingTimerRef.current = window.setTimeout(() => {
      pendingTimerRef.current = null;
      flushNow();
    }, CSV_SERIALIZE_DEBOUNCE_MS);
  }, [flushNow]);

  useEffect(() => {
    if (content === lastSerializedRef.current) return;
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
    dirtyRef.current = false;
    lastSerializedRef.current = content;
    const parsed = parseCsv(content);
    rowsRef.current = parsed;
    setRows(parsed);
  }, [content]);

  // Flush any pending cell edit if the editor unmounts (e.g. leaving edit mode).
  useEffect(() => () => flushNow(), [flushNow]);

  const commit = useCallback(
    (updater: (prev: string[][]) => string[][], immediate = false): void => {
      const prev = rowsRef.current;
      const next = updater(prev);
      if (next === prev) return;
      rowsRef.current = next;
      setRows(next);
      dirtyRef.current = true;
      if (immediate) flushNow();
      else scheduleFlush();
    },
    [flushNow, scheduleFlush],
  );

  const setCell = useCallback(
    (rowIndex: number, cellIndex: number, value: string): void => {
      commit((prev) => {
        const target = prev[rowIndex];
        if (!target || target[cellIndex] === value) return prev;
        const nextRow = [...target];
        nextRow[cellIndex] = value;
        const next = [...prev];
        next[rowIndex] = nextRow;
        return next;
      });
    },
    [commit],
  );

  const cols = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const { scrollRef, tableRef, fillerRows } = useCsvFillerRows([rows]);
  const columnWidths = useCsvColumnWidths({ columns: cols, tableRef, actionColumn: true });
  const { dropColumn } = columnWidths;

  const addRow = useCallback((): void => {
    commit((prev) => {
      // Pad to the widest row, not the header: a ragged CSV would otherwise add a row that cannot
      // hold the values every other row already has.
      const width = Math.max(...prev.map((row) => row.length), 1);
      return [...prev, new Array<string>(width).fill('')];
    }, true);
  }, [commit]);

  const addColumn = useCallback((): void => {
    commit((prev) => prev.map((row) => [...row, '']), true);
  }, [commit]);

  const removeColumn = useCallback((): void => {
    commit((prev) => prev.map((row) => row.slice(0, Math.max(0, row.length - 1))), true);
    if (cols > 0) dropColumn(cols - 1);
  }, [commit, cols, dropColumn]);

  const removeColumnAt = useCallback(
    (cellIndex: number): void => {
      commit((prev) => prev.map((row) => row.filter((_cell, index) => index !== cellIndex)), true);
      dropColumn(cellIndex);
    },
    [commit, dropColumn],
  );

  const removeRow = useCallback(
    (rowIndex: number): void => {
      // Row 0 is the header: keep it while the table still has data rows.
      commit((prev) => (rowIndex === 0 && prev.length > 1 ? prev : prev.filter((_row, index) => index !== rowIndex)), true);
    },
    [commit],
  );

  const [activeCell, setActiveCell] = useState<{ row: number; col: number }>({ row: 0, col: 0 });
  const focusCell = useCallback((rowIndex: number, cellIndex: number) => {
    setActiveCell({ row: rowIndex, col: cellIndex });
  }, []);

  /**
   * Keyboard and empty-row activation focus a cell that may only mount on the next render. The
   * request is parked in a ref and redeemed by the effect below, so focus always lands on the
   * cell the user picked instead of whichever input React happened to reuse.
   */
  const pendingFocusRef = useRef<{ row: number; col: number } | null>(null);
  const [focusNonce, setFocusNonce] = useState(0);

  const requestFocus = useCallback((row: number, col: number): void => {
    pendingFocusRef.current = { row, col };
    setActiveCell({ row, col });
    setFocusNonce((nonce) => nonce + 1);
  }, []);

  /** Materialize every empty row down to `targetRow`, then edit `targetCol` in it. */
  const createRowsThrough = useCallback(
    (targetRow: number, targetCol: number): void => {
      commit((prev) => appendRowsThrough(prev, targetRow, targetCol), true);
      requestFocus(targetRow, targetCol);
    },
    [commit, requestFocus],
  );

  const traverseDown = useCallback(
    (rowIndex: number, cellIndex: number): void => {
      const targetRow = rowIndex + 1;
      if (targetRow >= rows.length) {
        createRowsThrough(targetRow, cellIndex);
        return;
      }
      requestFocus(targetRow, Math.min(cellIndex, Math.max(cols - 1, 0)));
    },
    [rows.length, cols, createRowsThrough, requestFocus],
  );

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    pendingFocusRef.current = null;
    // A pending row that is not rendered yet (still inside the same commit) is dropped rather
    // than focusing a cell from a different row.
    if (!rows[pending.row]) return;
    const input = tableRef.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      `.csv-sheet__edit-input[data-cell-row="${pending.row}"][data-cell-col="${pending.col}"]`,
    );
    if (!input) return;
    input.focus();
    if (input instanceof HTMLInputElement) input.select();
  }, [focusNonce, rows, tableRef]);

  const dataRows = countCsvDataRows(rows);
  const activeValue = rows[activeCell.row]?.[activeCell.col] ?? '';
  const activeRef = `${excelColumnLabel(activeCell.col)}${activeCell.row + 1}`;

  return (
    <div
      className="csv-editor csv-sheet min-w-0"
      onKeyDownCapture={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') flushNow();
      }}
    >
      <div className="csv-sheet__bar" data-print-hide>
        <div className="flex flex-wrap items-center gap-2">
          <span className="csv-sheet__badge">CSV</span>
          <button type="button" disabled={readOnly} onClick={addRow} className="btn btn-soft !min-h-0 px-2.5 py-1 text-xs">
            Add row
          </button>
          <button type="button" disabled={readOnly} onClick={addColumn} className="btn btn-soft !min-h-0 px-2.5 py-1 text-xs">
            Add column
          </button>
          <button type="button" disabled={readOnly} onClick={removeColumn} className="btn btn-soft !min-h-0 px-2.5 py-1 text-xs">
            Remove column
          </button>
        </div>
        <span className="csv-sheet__meta" data-testid="csv-row-count">
          {dataRows} {dataRows === 1 ? 'data row' : 'data rows'} · {cols} {cols === 1 ? 'column' : 'columns'}
        </span>
      </div>
      <div className="csv-sheet__formula" data-print-hide>
        <span className="csv-sheet__cellref">{activeRef}</span>
        <span className="csv-sheet__fx" aria-hidden="true">fx</span>
        <input
          type="text"
          aria-label={`Formula bar for ${activeRef}`}
          className="csv-sheet__formula-input"
          value={activeValue}
          readOnly={readOnly}
          onBlur={flushNow}
          onChange={(event) => setCell(activeCell.row, activeCell.col, event.target.value)}
        />
      </div>
      <div ref={scrollRef} className="csv-scroll csv-sheet__scroll curio-scrollbar" role="region" aria-label="Editable table" tabIndex={0}>
        <table
          ref={tableRef}
          className={`csv-sheet__table${columnWidths.resized ? ' is-resized' : ''}`}
          style={columnWidths.tableStyle}
        >
          {columnWidths.resized ? (
            <colgroup>
              <col style={{ width: `${GUTTER_COL_WIDTH}px` }} />
              {Array.from({ length: cols }, (_, index) => (
                <col key={index} style={{ width: `${columnWidths.widthFor(index)}px` }} />
              ))}
              <col style={{ width: `${EDITOR_ACTION_COL_WIDTH}px` }} />
            </colgroup>
          ) : null}
          {cols > 0 ? (
            <thead>
              <tr className="csv-sheet__letters" data-print-hide>
                <th className="csv-sheet__corner" aria-hidden="true" />
                {Array.from({ length: cols }, (_, index) => (
                  <th key={index} scope="col" data-col-index={index}>
                    <span className="inline-flex items-center gap-1">
                      {excelColumnLabel(index)}
                      <button
                        type="button"
                        aria-label={`Remove column ${excelColumnLabel(index)}`}
                        title={`Remove column ${excelColumnLabel(index)}`}
                        data-testid={`csv-remove-col-${excelColumnLabel(index)}`}
                        disabled={readOnly}
                        onClick={() => removeColumnAt(index)}
                        className="px-0.5 text-[var(--color-muted)] hover:text-[var(--color-danger)] disabled:opacity-40"
                      >
                        ×
                      </button>
                    </span>
                    <span className="csv-sheet__resize" {...columnWidths.handleProps(index)} />
                  </th>
                ))}
                <th className="csv-sheet__remove" aria-hidden="true" />
              </tr>
            </thead>
          ) : null}
          <tbody className="csv-sheet__body">
            {rows.map((row, rowIndex) => (
              <CsvRow
                key={rowIndex}
                row={row}
                rowIndex={rowIndex}
                readOnly={readOnly}
                headerLocked={rowIndex === 0 && rows.length > 1}
                onCellChange={setCell}
                onFocusCell={focusCell}
                onBlurCell={flushNow}
                onTraverseDown={traverseDown}
                onRemoveRow={removeRow}
              />
            ))}
            {readOnly
              ? Array.from({ length: fillerRows }, (_, index) => (
                  <tr key={`filler-${index}`} className="csv-sheet__filler" aria-hidden="true" data-print-hide>
                    <th className="csv-sheet__gutter" scope="row">
                      {rows.length + index + 1}
                    </th>
                    {Array.from({ length: Math.max(cols, 1) + 1 }, (_, cellIndex) => (
                      <td key={cellIndex} />
                    ))}
                  </tr>
                ))
              : // Edit mode always keeps at least one empty row, even when the grid already
                // overflows the viewport: it is the sheet's "click here to add a row" affordance.
                Array.from({ length: Math.max(fillerRows, 1) }, (_, index) => {
                  const rowIndex = rows.length + index;
                  return (
                    <tr key={`filler-${index}`} className="csv-sheet__filler csv-sheet__filler--interactive" data-print-hide>
                      <th className="csv-sheet__gutter" scope="row">
                        <button
                          type="button"
                          className="csv-sheet__filler-hit"
                          aria-label={`Add and edit row ${rowIndex + 1}`}
                          data-testid={`csv-empty-row-${rowIndex + 1}`}
                          onClick={() => createRowsThrough(rowIndex, 0)}
                        >
                          {rowIndex + 1}
                        </button>
                      </th>
                      {Array.from({ length: Math.max(cols, 1) }, (_, cellIndex) => (
                        <td key={cellIndex} className="csv-sheet__filler-cell">
                          <button
                            type="button"
                            className="csv-sheet__filler-hit"
                            aria-label={`Add and edit row ${rowIndex + 1} column ${excelColumnLabel(cellIndex)}`}
                            data-testid={`csv-empty-cell-${rowIndex + 1}-${excelColumnLabel(cellIndex)}`}
                            onClick={() => createRowsThrough(rowIndex, cellIndex)}
                          />
                        </td>
                      ))}
                      <td className="csv-sheet__remove" />
                    </tr>
                  );
                })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

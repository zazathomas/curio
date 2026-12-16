import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { excelColumnLabel, isNumericCell, parseCsv, serializeCsv } from '../../lib/csv.ts';
import { useCsvFillerRows } from '../viewers/useCsvFillerRows';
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

interface CsvRowProps {
  row: string[];
  rowIndex: number;
  readOnly: boolean;
  /** The header row is kept whenever other rows exist, so its remove control is inert. */
  headerLocked: boolean;
  onCellChange: (rowIndex: number, cellIndex: number, value: string) => void;
  onFocusCell: (rowIndex: number, cellIndex: number) => void;
  onRemoveRow: (rowIndex: number) => void;
}

const CsvRow = memo(function CsvRow({
  row,
  rowIndex,
  readOnly,
  headerLocked,
  onCellChange,
  onFocusCell,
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
                value={cell}
                rows={cell.split('\n').length}
                readOnly={readOnly}
                onFocus={() => onFocusCell(rowIndex, cellIndex)}
                onChange={(event) => onCellChange(rowIndex, cellIndex, event.target.value)}
              />
            ) : (
              <input
                aria-label={cellLabel}
                className="csv-sheet__edit-input"
                value={cell}
                readOnly={readOnly}
                onFocus={() => onFocusCell(rowIndex, cellIndex)}
                onChange={(event) => onCellChange(rowIndex, cellIndex, event.target.value)}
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
  const lastSerializedRef = useRef<string>(content);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (content === lastSerializedRef.current) return;
    lastSerializedRef.current = content;
    setRows(parseCsv(content));
  }, [content]);

  const commit = useCallback((updater: (prev: string[][]) => string[][]): void => {
    setRows((prev) => {
      const next = updater(prev);
      if (next === prev) return prev;
      const serialized = serializeCsv(next);
      lastSerializedRef.current = serialized;
      onChangeRef.current(serialized);
      return next;
    });
  }, []);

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

  const addRow = useCallback((): void => {
    commit((prev) => {
      // Pad to the widest row, not the header: a ragged CSV would otherwise add a row that cannot
      // hold the values every other row already has.
      const width = Math.max(...prev.map((row) => row.length), 1);
      return [...prev, new Array<string>(width).fill('')];
    });
  }, [commit]);

  const addColumn = useCallback((): void => {
    commit((prev) => prev.map((row) => [...row, '']));
  }, [commit]);

  const removeColumn = useCallback((): void => {
    commit((prev) => prev.map((row) => row.slice(0, Math.max(0, row.length - 1))));
  }, [commit]);

  const removeColumnAt = useCallback(
    (cellIndex: number): void => {
      commit((prev) => prev.map((row) => row.filter((_cell, index) => index !== cellIndex)));
    },
    [commit],
  );

  const removeRow = useCallback(
    (rowIndex: number): void => {
      // Row 0 is the header: keep it while the table still has data rows.
      commit((prev) => (rowIndex === 0 && prev.length > 1 ? prev : prev.filter((_row, index) => index !== rowIndex)));
    },
    [commit],
  );

  const [activeCell, setActiveCell] = useState<{ row: number; col: number }>({ row: 0, col: 0 });
  const focusCell = useCallback((rowIndex: number, cellIndex: number) => {
    setActiveCell({ row: rowIndex, col: cellIndex });
  }, []);

  const dataRows = countCsvDataRows(rows);
  const cols = rows[0]?.length ?? 0;
  const activeValue = rows[activeCell.row]?.[activeCell.col] ?? '';
  const activeRef = `${excelColumnLabel(activeCell.col)}${activeCell.row + 1}`;
  const { scrollRef, tableRef, fillerRows } = useCsvFillerRows([rows]);

  return (
    <div className="csv-editor csv-sheet min-w-0">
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
          onChange={(event) => setCell(activeCell.row, activeCell.col, event.target.value)}
        />
      </div>
      <div ref={scrollRef} className="csv-scroll csv-sheet__scroll curio-scrollbar" role="region" aria-label="Editable table" tabIndex={0}>
        <table ref={tableRef} className="csv-sheet__table">
          {cols > 0 ? (
            <thead>
              <tr className="csv-sheet__letters" data-print-hide>
                <th className="csv-sheet__corner" aria-hidden="true" />
                {Array.from({ length: cols }, (_, index) => (
                  <th key={index} scope="col">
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
                onRemoveRow={removeRow}
              />
            ))}
            {Array.from({ length: fillerRows }, (_, index) => (
              <tr key={`filler-${index}`} className="csv-sheet__filler" aria-hidden="true" data-print-hide>
                <th className="csv-sheet__gutter" scope="row">
                  {rows.length + index + 1}
                </th>
                {Array.from({ length: Math.max(cols, 1) + 1 }, (_, cellIndex) => (
                  <td key={cellIndex} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

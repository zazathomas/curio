import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { parseCsv, serializeCsv } from '../../lib/csv.ts';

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
  onCellChange: (rowIndex: number, cellIndex: number, value: string) => void;
  onRemoveRow: (rowIndex: number) => void;
}

const CsvRow = memo(function CsvRow({ row, rowIndex, readOnly, onCellChange, onRemoveRow }: CsvRowProps) {
  return (
    <tr className={rowIndex === 0 ? 'bg-[var(--color-surface-weak)] font-medium' : undefined}>
      {row.map((cell, cellIndex) => (
        <td key={cellIndex} className="border border-[var(--color-line)] p-0">
          <input
            aria-label={
              rowIndex === 0 ? `Header column ${cellIndex + 1}` : `Row ${rowIndex} column ${cellIndex + 1}`
            }
            className="w-full bg-transparent p-2 outline-none focus:bg-[var(--color-info-soft)]"
            value={cell}
            readOnly={readOnly}
            onChange={(event) => onCellChange(rowIndex, cellIndex, event.target.value)}
          />
        </td>
      ))}
      <td className="p-1" data-print-hide>
        <button
          type="button"
          aria-label={`Remove row ${rowIndex + 1}`}
          disabled={readOnly}
          onClick={() => onRemoveRow(rowIndex)}
          className="px-1 text-xs text-[var(--color-muted)] disabled:opacity-40"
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
      const width = prev[0]?.length ?? 1;
      return [...prev, new Array<string>(width).fill('')];
    });
  }, [commit]);

  const addColumn = useCallback((): void => {
    commit((prev) => prev.map((row) => [...row, '']));
  }, [commit]);

  const removeColumn = useCallback((): void => {
    commit((prev) => prev.map((row) => row.slice(0, Math.max(0, row.length - 1))));
  }, [commit]);

  const removeRow = useCallback(
    (rowIndex: number): void => {
      commit((prev) => prev.filter((_row, index) => index !== rowIndex));
    },
    [commit],
  );

  const dataRows = countCsvDataRows(rows);
  const cols = rows[0]?.length ?? 0;

  return (
    <div className="csv-editor min-w-0 border border-[var(--color-line)] bg-[var(--color-surface)]">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] p-2 text-sm" data-print-hide>
        <button type="button" disabled={readOnly} onClick={addRow} className="border px-2 py-1 disabled:opacity-50">
          Add row
        </button>
        <button type="button" disabled={readOnly} onClick={addColumn} className="border px-2 py-1 disabled:opacity-50">
          Add column
        </button>
        <button type="button" disabled={readOnly} onClick={removeColumn} className="border px-2 py-1 disabled:opacity-50">
          Remove column
        </button>
        <span className="ml-auto text-xs text-[var(--color-muted)]" data-testid="csv-row-count">
          {dataRows} {dataRows === 1 ? 'data row' : 'data rows'} · {cols} {cols === 1 ? 'column' : 'columns'}
        </span>
      </div>
      <div className="csv-scroll overflow-auto" role="region" aria-label="Editable table" tabIndex={0}>
        <table className="w-full border-collapse text-sm">
          <tbody>
            {rows.map((row, rowIndex) => (
              <CsvRow
                key={rowIndex}
                row={row}
                rowIndex={rowIndex}
                readOnly={readOnly}
                onCellChange={setCell}
                onRemoveRow={removeRow}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

import { useEffect, useState } from 'react';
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

/** Editable CSV grid that serializes back to RFC 4180 (ED-1). */
export function CsvGridEditor({ content, readOnly, onChange }: CsvGridEditorProps) {
  const [rows, setRows] = useState<string[][]>(() => parseCsv(content));

  useEffect(() => {
    setRows(parseCsv(content));
  }, [content]);

  const update = (next: string[][]): void => {
    setRows(next);
    onChange(serializeCsv(next));
  };

  const setCell = (rowIndex: number, cellIndex: number, value: string): void => {
    const next = rows.map((row) => [...row]);
    const target = next[rowIndex];
    if (!target) return;
    target[cellIndex] = value;
    update(next);
  };

  const addRow = (): void => {
    const width = rows[0]?.length ?? 1;
    update([...rows, new Array<string>(width).fill('')]);
  };

  const addColumn = (): void => {
    update(rows.map((row) => [...row, '']));
  };

  const removeColumn = (): void => {
    update(rows.map((row) => row.slice(0, Math.max(0, row.length - 1))));
  };

  const removeRow = (rowIndex: number): void => {
    update(rows.filter((_row, index) => index !== rowIndex));
  };

  const dataRows = countCsvDataRows(rows);
  const cols = rows[0]?.length ?? 0;

  return (
    <div className="border border-[var(--color-line)] bg-[var(--color-surface)]">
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
      <div className="overflow-auto">
        <table className="w-full border-collapse text-sm">
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={rowIndex} className={rowIndex === 0 ? 'bg-[var(--color-surface-weak)] font-medium' : undefined}>
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex} className="border border-[var(--color-line)] p-0">
                    <input
                      aria-label={
                        rowIndex === 0 ? `Header column ${cellIndex + 1}` : `Row ${rowIndex} column ${cellIndex + 1}`
                      }
                      className="w-full bg-transparent p-2 outline-none focus:bg-[var(--color-info-soft)]"
                      value={cell}
                      readOnly={readOnly}
                      onChange={(event) => setCell(rowIndex, cellIndex, event.target.value)}
                    />
                  </td>
                ))}
                <td className="p-1" data-print-hide>
                  <button
                    type="button"
                    aria-label={`Remove row ${rowIndex + 1}`}
                    disabled={readOnly}
                    onClick={() => removeRow(rowIndex)}
                    className="px-1 text-xs text-[var(--color-muted)] disabled:opacity-40"
                  >
                    ×
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** RFC 4180 CSV parse/serialize used by the viewer, grid editor, and round-trip tests. */

/**
 * RFC 4180 quote handling only starts a quoted field at its first character, so a quote that
 * appears mid-field (`he said "hi",x`) stays a literal character instead of swallowing the rest
 * of the row.
 */
export function parseCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < input.length; i++) {
    const char = input[i] ?? '';
    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field.length === 0) {
      inQuotes = true;
      continue;
    }
    if (char === ',') {
      row.push(field);
      field = '';
      continue;
    }
    if (char === '\r') continue;
    if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }
    field += char;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function serializeCsv(rows: string[][]): string {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const needsQuotes = /[",\n\r]/.test(cell);
          const escaped = cell.replace(/"/g, '""');
          return needsQuotes ? `"${escaped}"` : escaped;
        })
        .join(','),
    )
    .join('\n');
}

/** Excel-style column letter for a 0-based index: 0 → A, 25 → Z, 26 → AA. */
export function excelColumnLabel(index: number): string {
  let n = index + 1;
  let label = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label || 'A';
}

const NUMERIC_CELL_RE = /^[+-]?(?:\$)?\d[\d,]*(?:\.\d+)?%?$/;

export function isNumericCell(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && NUMERIC_CELL_RE.test(trimmed);
}

/** Display value of a numeric-formatted cell (currency signs, thousands separators, percent). */
function numericCellValue(value: string): number {
  return Number.parseFloat(value.replace(/[\s$,%]/g, ''));
}

/** Numeric-aware cell comparison: numbers by value, everything else case-insensitive text. */
export function compareCsvCells(left: string, right: string): number {
  if (isNumericCell(left) && isNumericCell(right)) {
    return numericCellValue(left) - numericCellValue(right);
  }
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
}

export type CsvSortDirection = 'asc' | 'desc';

/**
 * Sort rows by one column. Array#sort is stable, so rows with an equal key keep sheet order; the
 * caller only re-renders the sorted view and never re-serializes it.
 */
export function sortCsvRows(rows: string[][], column: number, direction: CsvSortDirection): string[][] {
  const factor = direction === 'desc' ? -1 : 1;
  return [...rows].sort(
    (left, right) => factor * compareCsvCells(left[column] ?? '', right[column] ?? ''),
  );
}

/** Case-insensitive substring filter across every cell of a row (blank query keeps all rows). */
export function filterCsvRows(rows: string[][], query: string): string[][] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return rows;
  return rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(needle)));
}

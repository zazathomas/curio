import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { appendRowsThrough, countCsvDataRows } from '../src/components/editors/CsvGridEditor';
import {
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  clampColumnWidth,
  pruneColumnWidths,
  remapColumnWidths,
  syncColumnWidths,
} from '../src/components/viewers/useCsvColumnWidths';
import { readerFillMode } from '../src/pages/artifact/reader';
import { parseCsv } from '../src/lib/csv';

/**
 * Behaviour of the CSV editor/viewer upgrades: empty-row materialization, column-width math and
 * the CSS/hook wiring that pins the spreadsheet chrome during bi-directional scrolling. The pure
 * helpers are exercised directly; the DOM wiring is pinned as source-level invariants (the same
 * style as `ui-bugs-regression.test.ts`) because each assertion names the line that would bring
 * the original bug back.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

/** Declaration block of the first rule matching `selector` (whitespace normalised). */
function rule(source: string, selector: string): string {
  const flat = source.replace(/\s+/g, ' ');
  const start = flat.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`Rule not found: ${selector}`);
  const open = flat.indexOf('{', start);
  const close = flat.indexOf('}', open);
  return flat.slice(open + 1, close).trim();
}

/* ------------------------------------------------------------------ */
/* Edit-mode empty rows                                                */
/* ------------------------------------------------------------------ */

describe('CSV empty-row materialization', () => {
  it('appends blank rows through the clicked row, padded to the clicked column', () => {
    const rows = [
      ['name', 'owner'],
      ['widget', 'alice'],
    ];
    expect(appendRowsThrough(rows, 2, 0)).toEqual([...rows, ['', '']]);
    const throughFour = appendRowsThrough(rows, 4, 1);
    expect(throughFour).toHaveLength(5);
    expect(throughFour.slice(2)).toEqual([
      ['', ''],
      ['', ''],
      ['', ''],
    ]);
    // Wide clicks grow the appended rows, never the existing ones.
    expect(appendRowsThrough(rows, 2, 3)[2]).toEqual(['', '', '', '']);
    expect(appendRowsThrough(rows, 2, 3)[0]).toBe(rows[0]);
  });

  it('returns the same rows when the target already exists', () => {
    const rows = [['a', 'b']];
    expect(appendRowsThrough(rows, 0, 0)).toBe(rows);
    expect(appendRowsThrough(rows, 0, 5)).toBe(rows);
    expect(appendRowsThrough(rows, -1, 0)).toBe(rows);
  });

  it('materializes a first row for an empty sheet and pads ragged sheets to their widest row', () => {
    expect(appendRowsThrough([], 0, 0)).toEqual([['']]);
    const ragged = [['a'], ['b', 'c', 'd']];
    expect(appendRowsThrough(ragged, 2, 0).slice(2)).toEqual([['', '', '']]);
    expect(appendRowsThrough(ragged, 3, 0).slice(2)).toEqual([
      ['', '', ''],
      ['', '', ''],
    ]);
    // The grid width follows the widest row, so a new row never renders wider than the header.
    expect(parseCsv('a\nb,c,d')[1]).toHaveLength(3);
    expect(countCsvDataRows(appendRowsThrough(ragged, 2, 0))).toBe(2);
    expect(countCsvDataRows(appendRowsThrough(ragged, 4, 0))).toBe(4);
  });
});

describe('CSV grid editor empty-row wiring', () => {
  const editor = read('src/components/editors/CsvGridEditor.tsx');

  it('always keeps at least one trailing editable row', () => {
    expect(editor).toContain('Array.from({ length: Math.max(fillerRows, 1) }');
    // The read-only variant may render none: there is nothing to create there.
    expect(editor).toMatch(/\{readOnly\s*\?/);
    expect(editor).toContain('Array.from({ length: fillerRows }');
  });

  it('makes each empty row a real, labelled activation target', () => {
    expect(editor).toContain('className="csv-sheet__filler csv-sheet__filler--interactive"');
    expect(editor).toContain('data-testid={`csv-empty-row-${rowIndex + 1}`}');
    expect(editor).toContain('data-testid={`csv-empty-cell-${rowIndex + 1}-${excelColumnLabel(cellIndex)}`}');
    expect(editor).toContain('onClick={() => createRowsThrough(rowIndex, cellIndex)}');
    expect(editor).toContain('onClick={() => createRowsThrough(rowIndex, 0)}');
  });

  it('focuses the newly mounted cell through a pending-focus ref + effect', () => {
    expect(editor).toContain('const pendingFocusRef = useRef<{ row: number; col: number } | null>(null);');
    expect(editor).toContain('pendingFocusRef.current = { row, col };');
    expect(editor).toContain(
      '`.csv-sheet__edit-input[data-cell-row="${pending.row}"][data-cell-col="${pending.col}"]`',
    );
    expect(editor).toContain('input.focus();');
    // The row is addressed by data attributes so focus follows the created row, not a reused input.
    expect(editor).toContain('data-cell-row={rowIndex}');
    expect(editor).toContain('data-cell-col={cellIndex}');
    expect(editor).toContain('}, [focusNonce, rows, tableRef]);');
  });

  it('moves down with ArrowDown/Enter, creating the next row from the last real one', () => {
    expect(editor).toContain("if (event.key !== 'ArrowDown' && event.key !== 'Enter') return;");
    expect(editor).toContain('onTraverseDown(rowIndex, cellIndex);');
    expect(editor).toContain('if (targetRow >= rows.length) {');
    expect(editor).toContain('createRowsThrough(targetRow, cellIndex);');
  });
});

/* ------------------------------------------------------------------ */
/* Column widths                                                       */
/* ------------------------------------------------------------------ */

describe('CSV column width clamping', () => {
  it('clamps to the sensible minimum and maximum', () => {
    expect(clampColumnWidth(0)).toBe(MIN_COL_WIDTH);
    expect(clampColumnWidth(-40)).toBe(MIN_COL_WIDTH);
    expect(clampColumnWidth(120.4)).toBe(120);
    expect(clampColumnWidth(MAX_COL_WIDTH + 1)).toBe(MAX_COL_WIDTH);
    expect(clampColumnWidth(Number.NaN)).toBe(MIN_COL_WIDTH);
    expect(MIN_COL_WIDTH).toBe(56);
    expect(MAX_COL_WIDTH).toBe(960);
  });
});

describe('CSV column width remapping', () => {
  const widths = { 0: 100, 1: 140, 2: 180, 3: 220 };

  it('slides later widths down when a middle column is removed', () => {
    expect(remapColumnWidths(widths, 1)).toEqual({ 0: 100, 1: 180, 2: 220 });
    expect(Object.keys(remapColumnWidths(widths, 1))).toEqual(['0', '1', '2']);
  });

  it('handles the first and last column, and leaves unmatched maps alone', () => {
    expect(remapColumnWidths(widths, 0)).toEqual({ 0: 140, 1: 180, 2: 220 });
    expect(remapColumnWidths(widths, 3)).toEqual({ 0: 100, 1: 140, 2: 180 });
    expect(remapColumnWidths(widths, 9)).toBe(widths);
    expect(remapColumnWidths({}, 0)).toEqual({});
  });

  it('prunes columns removed from the end and grows widths for added columns', () => {
    expect(pruneColumnWidths({ 0: 100, 1: 140, 2: 180 }, 2)).toEqual({ 0: 100, 1: 140 });
    expect(pruneColumnWidths({ 0: 100 }, 2)).toEqual({ 0: 100 });
    expect(syncColumnWidths({ 0: 100 }, 3)).toEqual({ 0: 100, 1: 100, 2: 100 });
    expect(syncColumnWidths({ 0: 100, 1: 140, 2: 180 }, 2)).toEqual({ 0: 100, 1: 140 });
    // A sheet that never resized keeps auto sizing.
    expect(syncColumnWidths({}, 4)).toEqual({});
  });
});

describe('CSV resize handle contract', () => {
  const hook = read('src/components/viewers/useCsvColumnWidths.ts');
  const viewer = read('src/components/viewers/index.tsx');
  const editor = read('src/components/editors/CsvGridEditor.tsx');

  it('is an accessible, keyboard-resizable vertical separator', () => {
    expect(hook).toContain("role: 'separator'");
    expect(hook).toContain('tabIndex: 0');
    expect(hook).toContain("'aria-orientation': 'vertical'");
    expect(hook).toContain('`Resize column ${label}`');
    expect(hook).toContain('`csv-resize-col-${label}`');
    expect(hook).toContain("event.key === 'ArrowLeft' || event.key === 'ArrowRight'");
    expect(hook).toContain("} else if (event.key === 'Home') {");
    expect(hook).toContain('setPointerCapture');
  });

  it('is wired into both the viewer and the editor column letters', () => {
    for (const source of [viewer, editor]) {
      expect(source).toContain('data-col-index={index}');
      expect(source).toContain('{...columnWidths.handleProps(index)}');
    }
    // The viewer's handle must not also select (or sort) the column it resizes.
    expect(hook).toContain('event.stopPropagation();');
    expect(hook).toContain('event.preventDefault();');
  });

  it('pins the snapshot to fixed layout and prunes widths with the live columns', () => {
    expect(hook).toContain('const resized = Object.keys(widths).length > 0;');
    expect(hook).toContain('table-layout');
    const css = read('src/components/viewers/media-viewers.css');
    expect(rule(css, '.csv-sheet__table.is-resized')).toContain('table-layout: fixed');
    expect(rule(css, '.csv-sheet__resize')).toContain('cursor: col-resize');
    for (const source of [viewer, editor]) {
      expect(source).toContain('columnWidths.resized ? (');
      expect(source).toContain('<colgroup>');
    }
  });
});

/* ------------------------------------------------------------------ */
/* Bi-directional scrolling                                            */
/* ------------------------------------------------------------------ */

describe('CSV sheet viewport scrolling', () => {
  it('fills the viewport for CSV in view and edit mode, page-less', () => {
    expect(readerFillMode('text/csv')).toBe('viewport');
    expect(readerFillMode('text/csv', { editing: true })).toBe('viewport');
    expect(readerFillMode('text/csv', { rawOpen: true })).toBeUndefined();
    expect(readerFillMode('text/csv', { checksOpen: true })).toBeUndefined();
  });

  it('constrains the sheet and lets only the scroll box move in both directions', () => {
    const css = read('src/components/viewers/media-viewers.css');
    const sheet = rule(css, ".workspace-reader[data-reader-fill='viewport'] .csv-sheet");
    expect(sheet).toContain('flex: 1 1 auto');
    expect(sheet).toContain('min-width: 0');
    expect(sheet).toContain('min-height: 0');
    expect(sheet).toContain('width: 100%');
    expect(sheet).toContain('max-width: 100%');

    const scroll = rule(css, ".workspace-reader[data-reader-fill='viewport'] .csv-sheet__scroll");
    expect(scroll).toContain('flex: 1 1 auto');
    expect(scroll).toContain('min-width: 0');
    expect(scroll).toContain('min-height: 0');
    expect(scroll).toContain('max-height: none');
    expect(scroll).toContain('overflow: auto');

    // Outside the viewport fill the sheet keeps its 70vh scroll box with horizontal overflow.
    const baseScroll = rule(css, '.csv-sheet__scroll');
    expect(baseScroll).toContain('overflow: auto');
    expect(baseScroll).toContain('max-height: 70vh');
    expect(baseScroll).toContain('min-width: 0');
  });

  it('sizes the table from its content so wide sheets scroll under sticky chrome', () => {
    const css = read('src/components/viewers/media-viewers.css');
    const table = rule(css, '.csv-sheet__table');
    expect(table).toContain('width: max-content');
    expect(table).toContain('min-width: 100%');
    expect(rule(css, '.csv-sheet__letters th')).toContain('position: sticky');
    expect(rule(css, '.csv-sheet__letters th')).toContain('top: 0');
    expect(rule(css, '.csv-sheet__gutter')).toContain('left: 0');
    const corner = rule(css, '.csv-sheet__corner');
    expect(corner).toContain('top: 0');
    expect(corner).toContain('left: 0');
  });

  it('measures the fixed-height scroll box in viewport fill and the page in page fill', () => {
    const filler = read('src/components/viewers/useCsvFillerRows.ts');
    expect(filler).toContain("reader.dataset.readerFill === 'viewport'");
    expect(filler).toContain('target = scroll.clientHeight;');
    expect(filler).toContain('window.innerHeight - scrollTop - readerPad - sheetBorder');
    expect(filler).toContain('resize?.observe(scroll);');
    expect(filler).toContain('resize?.observe(table);');
    expect(filler).toContain("scroll?.closest<HTMLElement>('.workspace-reader[data-reader-fill]')");
  });

  it('keeps read-only filler rows inert and hides them when printing', () => {
    const css = read('src/components/viewers/media-viewers.css');
    expect(rule(css, '.csv-sheet__filler th, .csv-sheet__filler td')).toContain('pointer-events: none');
    expect(
      rule(css, '.csv-sheet__filler--interactive th, .csv-sheet__filler--interactive td'),
    ).toContain('pointer-events: auto');
    expect(css).toMatch(/@media print \{[\s\S]*?\.csv-sheet__filler \{\s*display: none;/);
  });
});

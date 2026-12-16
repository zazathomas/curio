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
 * the reader fill mode. The spreadsheet chrome and scrolling wiring are covered by the browser
 * suite (`e2e/csv-editor.spec.ts`).
 */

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

describe('CSV reader fill mode', () => {
  it('fills the viewport for CSV in view and edit mode, page-less', () => {
    expect(readerFillMode('text/csv')).toBe('viewport');
    expect(readerFillMode('text/csv', { editing: true })).toBe('viewport');
    expect(readerFillMode('text/csv', { rawOpen: true })).toBeUndefined();
    expect(readerFillMode('text/csv', { checksOpen: true })).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import {
  MAX_COLUMNS,
  addColumn,
  columnIdFor,
  defaultReassignTarget,
  deleteColumn,
  renameColumn,
} from '../src/components/viewers/boardColumns';
import { indentLines, newlineWithIndent } from '../src/components/editors/SourceEditor';
import { jsonDraftError } from '../src/components/viewers/DocViewers';

const board = () => ({
  version: 1 as const,
  columns: [
    { id: 'todo', title: 'To Do' },
    { id: 'doing', title: 'Doing' },
    { id: 'done', title: 'Done' },
  ],
  cards: [
    { id: 'a', column_id: 'doing', title: 'A' },
    { id: 'b', column_id: 'todo', title: 'B' },
    { id: 'c', column_id: 'doing', title: 'C' },
  ],
});

describe('board column operations', () => {
  it('derives readable, unique ids from titles', () => {
    expect(columnIdFor('In Review', new Set())).toBe('in_review');
    expect(columnIdFor('Done', new Set(['done']))).toBe('done_2');
    expect(columnIdFor('🚀', new Set())).toBe('column');
  });

  it('adds a column at the end (or after a given one) and enforces the 20-column limit', () => {
    const added = addColumn(board(), '  On   hold ');
    expect(added.ok && added.board.columns.map((c) => c.title)).toEqual(['To Do', 'Doing', 'Done', 'On hold']);
    const after = addColumn(board(), 'QA', 'doing');
    expect(after.ok && after.board.columns.map((c) => c.id)).toEqual(['todo', 'doing', 'qa', 'done']);
    expect(addColumn(board(), '   ')).toEqual({ ok: false, error: 'Column name cannot be empty.' });
    const full = { ...board(), columns: Array.from({ length: MAX_COLUMNS }, (_, i) => ({ id: `c${i}`, title: `C${i}` })) };
    const refused = addColumn(full, 'One more');
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error).toContain(`${MAX_COLUMNS}`);
  });

  it('renames without touching cards and rejects blank names', () => {
    const renamed = renameColumn(board(), 'doing', 'In progress');
    expect(renamed.ok && renamed.board.columns[1]).toEqual({ id: 'doing', title: 'In progress' });
    expect(renamed.ok && renamed.board.cards).toEqual(board().cards);
    expect(renameColumn(board(), 'doing', ' ').ok).toBe(false);
  });

  it('moves cards to the chosen column on delete and never drops them', () => {
    expect(defaultReassignTarget(board().columns, 'doing')).toBe('todo');
    expect(defaultReassignTarget(board().columns, 'todo')).toBe('doing');
    const result = deleteColumn(board(), 'doing', 'done');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.board.columns.map((c) => c.id)).toEqual(['todo', 'done']);
    expect(result.board.cards).toHaveLength(3);
    expect(result.board.cards.filter((c) => c.column_id === 'done').map((c) => c.id)).toEqual(['a', 'c']);
    // A non-empty column needs a valid destination; the last column can't be deleted.
    expect(deleteColumn(board(), 'doing', null).ok).toBe(false);
    expect(deleteColumn(board(), 'doing', 'doing').ok).toBe(false);
    expect(deleteColumn(board(), 'done', null).ok).toBe(true);
    expect(deleteColumn({ ...board(), columns: [{ id: 'todo', title: 'To Do' }] }, 'todo', null).ok).toBe(false);
  });
});

describe('source editor keyboard helpers', () => {
  it('indents and outdents every selected line, keeping the selection on the block', () => {
    const value = 'a\nb\nc';
    expect(indentLines(value, 0, 3, false)).toEqual({ start: 0, end: 3, text: '  a\n  b', selStart: 2, selEnd: 7 });
    expect(indentLines('  a\n  b', 0, 7, true)).toEqual({ start: 0, end: 7, text: 'a\nb', selStart: 0, selEnd: 3 });
    // Nothing to outdent → no change.
    expect(indentLines('a\nb', 0, 3, true)).toBeNull();
  });

  it('keeps indentation on Enter and adds a level after an opener', () => {
    expect(newlineWithIndent('  return x;', 11)).toBe('\n  ');
    expect(newlineWithIndent('function f() {', 14)).toBe('\n  ');
    expect(newlineWithIndent('  items: [', 10)).toBe('\n    ');
    expect(newlineWithIndent('def f():', 8)).toBe('\n  ');
  });

  it('reports JSON draft errors with line, column and a short reason', () => {
    expect(jsonDraftError('{"ok": true}')).toBeNull();
    const error = jsonDraftError('{\n  "a": 1,\n}\n');
    expect(error).toMatchObject({ line: 3, column: 1 });
    expect(error?.message).not.toContain('"a"');
  });
});

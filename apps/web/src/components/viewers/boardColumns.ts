/**
 * Pure column operations for the task board (add / rename / delete with card reassignment).
 *
 * Limits mirror `boardDocumentSchema` in `@curio/shared` (1–20 columns, 80-char titles,
 * 64-char ids), so the UI never produces a document the server would reject.
 */

export const MAX_COLUMNS = 20;
export const MAX_COLUMN_TITLE_LENGTH = 80;
const MAX_COLUMN_ID_LENGTH = 64;

export interface ColumnLike {
  id: string;
  title: string;
}

export interface CardColumnRef {
  column_id: string;
}

export interface BoardLike<C extends ColumnLike, K extends CardColumnRef> {
  columns: C[];
  cards: K[];
}

export type ColumnResult<B> = { ok: true; board: B; columnId: string } | { ok: false; error: string };

/** Stable, readable column id from the title (`In Review` → `in_review`), unique on the board. */
export function columnIdFor(title: string, existing: ReadonlySet<string>): string {
  const base =
    title
      .trim()
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, MAX_COLUMN_ID_LENGTH - 4) || 'column';
  if (!existing.has(base)) return base;
  for (let n = 2; n < 10_000; n += 1) {
    const candidate = `${base}_${n}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${base}_${Date.now().toString(36)}`.slice(0, MAX_COLUMN_ID_LENGTH);
}

function cleanTitle(title: string): string | null {
  const trimmed = title.trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_COLUMN_TITLE_LENGTH);
}

/** Append a column (or insert it after `afterId`). */
export function addColumn<C extends ColumnLike, K extends CardColumnRef, B extends BoardLike<C, K>>(
  board: B,
  title: string,
  afterId?: string | null,
): ColumnResult<B> {
  if (board.columns.length >= MAX_COLUMNS) {
    return { ok: false, error: `A board can have at most ${MAX_COLUMNS} columns (it has ${board.columns.length}).` };
  }
  const clean = cleanTitle(title);
  if (!clean) return { ok: false, error: 'Column name cannot be empty.' };
  const id = columnIdFor(clean, new Set(board.columns.map((column) => column.id)));
  const column = { id, title: clean } as C;
  const columns = [...board.columns];
  const afterIndex = afterId ? columns.findIndex((col) => col.id === afterId) : -1;
  columns.splice(afterIndex === -1 ? columns.length : afterIndex + 1, 0, column);
  return { ok: true, board: { ...board, columns }, columnId: id };
}

export function renameColumn<C extends ColumnLike, K extends CardColumnRef, B extends BoardLike<C, K>>(
  board: B,
  columnId: string,
  title: string,
): ColumnResult<B> {
  const clean = cleanTitle(title);
  if (!clean) return { ok: false, error: 'Column name cannot be empty.' };
  if (!board.columns.some((col) => col.id === columnId)) return { ok: false, error: 'That column no longer exists.' };
  return {
    ok: true,
    columnId,
    board: { ...board, columns: board.columns.map((col) => (col.id === columnId ? { ...col, title: clean } : col)) },
  };
}

/** Default destination for a deleted column's cards: the left neighbor, else the right one. */
export function defaultReassignTarget(columns: readonly ColumnLike[], columnId: string): string | null {
  const index = columns.findIndex((col) => col.id === columnId);
  if (index === -1) return null;
  return columns[index - 1]?.id ?? columns[index + 1]?.id ?? null;
}

/**
 * Remove a column. Cards in it move to `moveToId` (appended in their existing order), so a
 * delete never silently drops work. The last remaining column can't be deleted.
 */
export function deleteColumn<C extends ColumnLike, K extends CardColumnRef, B extends BoardLike<C, K>>(
  board: B,
  columnId: string,
  moveToId: string | null,
): ColumnResult<B> {
  if (board.columns.length <= 1) return { ok: false, error: 'A board needs at least one column.' };
  if (!board.columns.some((col) => col.id === columnId)) return { ok: false, error: 'That column no longer exists.' };
  const moving = board.cards.filter((card) => card.column_id === columnId);
  if (moving.length > 0) {
    if (!moveToId || moveToId === columnId || !board.columns.some((col) => col.id === moveToId)) {
      return { ok: false, error: 'Choose a column to move its cards to.' };
    }
  }
  const kept = board.cards.filter((card) => card.column_id !== columnId);
  const moved = moving.map((card) => ({ ...card, column_id: moveToId as string }));
  return {
    ok: true,
    columnId,
    board: {
      ...board,
      columns: board.columns.filter((col) => col.id !== columnId),
      cards: [...kept, ...moved],
    },
  };
}

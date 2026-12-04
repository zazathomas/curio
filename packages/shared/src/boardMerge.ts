/**
 * Deterministic 3-way card-level merge for `application/vnd.curio.board+json`.
 *
 * Allows concurrent human + agent (or multi-human) edits on disjoint cards or columns
 * to merge cleanly without a whole-blob `409 version_conflict`, while still rejecting
 * true conflicts when two writers modify the exact same card differently.
 */

import { boardDocumentSchema, type BoardCard, type BoardColumn, type BoardDocument } from './schemas.js';

export type BoardMergeResult =
  | { ok: true; merged: BoardDocument }
  | { ok: false; conflictingCardIds: string[]; conflictingColumnIds: string[]; reason?: string };

function cardKey(card: BoardCard | undefined): string {
  if (!card) return '';
  return JSON.stringify({
    id: card.id,
    column_id: card.column_id,
    title: card.title,
    type: card.type ?? 'task',
    parent_id: card.parent_id ?? null,
    description: card.description ?? '',
    assignee: card.assignee ?? null,
    priority: card.priority ?? null,
    tags: card.tags ?? [],
    links: card.links ?? [],
  });
}

function columnKey(col: BoardColumn | undefined): string {
  if (!col) return '';
  return JSON.stringify({ id: col.id, title: col.title });
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function didReorderRelativeToBase(
  baseIds: readonly string[],
  baseSet: ReadonlySet<string>,
  otherIds: readonly string[],
  otherSet: ReadonlySet<string>,
): boolean {
  const baseShared = baseIds.filter((id) => otherSet.has(id));
  const otherShared = otherIds.filter((id) => baseSet.has(id));
  return !sameOrder(baseShared, otherShared);
}

/**
 * Merge ordered ID lists in O(N) using Sets.
 * Preserves incoming reordering whenever `current` did not change relative order vs. `base`
 * on shared IDs while `incoming` did reorder them.
 */
function mergeIdOrder(
  baseIds: readonly string[],
  currentIds: readonly string[],
  incomingIds: readonly string[],
): string[] {
  const baseSet = new Set(baseIds);
  const currentSet = new Set(currentIds);
  const incomingSet = new Set(incomingIds);

  const currentReordered = didReorderRelativeToBase(baseIds, baseSet, currentIds, currentSet);
  const incomingReordered = didReorderRelativeToBase(baseIds, baseSet, incomingIds, incomingSet);

  const primary = !currentReordered && incomingReordered ? incomingIds : currentIds;
  const secondary = !currentReordered && incomingReordered ? currentIds : incomingIds;

  const seen = new Set<string>();
  const order: string[] = [];
  for (const list of [primary, secondary]) {
    for (const id of list) {
      if (!seen.has(id)) {
        seen.add(id);
        order.push(id);
      }
    }
  }
  return order;
}

export function mergeBoardDocuments(
  base: BoardDocument,
  current: BoardDocument,
  incoming: BoardDocument,
): BoardMergeResult {
  const conflictingColumnIds: string[] = [];
  const conflictingCardIds: string[] = [];

  // 1. 3-way merge columns by id.
  const baseCols = new Map(base.columns.map((c) => [c.id, c]));
  const currentCols = new Map(current.columns.map((c) => [c.id, c]));
  const incomingCols = new Map(incoming.columns.map((c) => [c.id, c]));
  const colOrder = mergeIdOrder(
    base.columns.map((c) => c.id),
    current.columns.map((c) => c.id),
    incoming.columns.map((c) => c.id),
  );

  const mergedColumns: BoardColumn[] = [];
  for (const id of colOrder) {
    const b = baseCols.get(id);
    const cur = currentCols.get(id);
    const inc = incomingCols.get(id);
    const bKey = columnKey(b);
    const curKey = columnKey(cur);
    const incKey = columnKey(inc);

    if (curKey === incKey) {
      if (cur) mergedColumns.push(cur);
    } else if (curKey === bKey) {
      // Only incoming changed/added/deleted this column.
      if (inc) mergedColumns.push(inc);
    } else if (incKey === bKey) {
      // Only current changed/added/deleted this column.
      if (cur) mergedColumns.push(cur);
    } else {
      conflictingColumnIds.push(id);
    }
  }

  // 2. 3-way merge cards by id.
  const baseCards = new Map(base.cards.map((c) => [c.id, c]));
  const currentCards = new Map(current.cards.map((c) => [c.id, c]));
  const incomingCards = new Map(incoming.cards.map((c) => [c.id, c]));
  const cardOrder = mergeIdOrder(
    base.cards.map((c) => c.id),
    current.cards.map((c) => c.id),
    incoming.cards.map((c) => c.id),
  );

  const mergedCards: BoardCard[] = [];
  for (const id of cardOrder) {
    const b = baseCards.get(id);
    const cur = currentCards.get(id);
    const inc = incomingCards.get(id);
    const bKey = cardKey(b);
    const curKey = cardKey(cur);
    const incKey = cardKey(inc);

    if (curKey === incKey) {
      if (cur) mergedCards.push(cur);
    } else if (curKey === bKey) {
      // Only incoming changed/added/deleted this card.
      if (inc) mergedCards.push(inc);
    } else if (incKey === bKey) {
      // Only current changed/added/deleted this card.
      if (cur) mergedCards.push(cur);
    } else {
      conflictingCardIds.push(id);
    }
  }

  if (conflictingColumnIds.length > 0 || conflictingCardIds.length > 0 || mergedColumns.length === 0) {
    return {
      ok: false,
      conflictingCardIds,
      conflictingColumnIds,
      reason:
        mergedColumns.length === 0
          ? 'Merged board has no remaining columns.'
          : 'Concurrent edits modified the same card or column.',
    };
  }

  const candidate: BoardDocument = {
    version: 1,
    columns: mergedColumns,
    cards: mergedCards,
  };
  const validated = boardDocumentSchema.safeParse(candidate);
  if (!validated.success) {
    const first = validated.error.issues[0];
    const pathStr = first?.path?.length ? ` (${first.path.join('.')})` : '';
    return {
      ok: false,
      conflictingCardIds,
      conflictingColumnIds,
      reason: `Merged board failed validation${pathStr}: ${first?.message ?? 'invalid board state'}`,
    };
  }

  return {
    ok: true,
    merged: validated.data,
  };
}

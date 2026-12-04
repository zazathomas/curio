import { describe, expect, it } from 'vitest';
import {
  boardDocumentSchema,
  boardLinkSchema,
  mergeBoardDocuments,
  type BoardDocument,
} from '../src/index.js';

const BASE: BoardDocument = {
  version: 1,
  columns: [
    { id: 'todo', title: 'To Do' },
    { id: 'in_review', title: 'In Review' },
    { id: 'done', title: 'Done' },
  ],
  cards: [
    { id: 'c1', column_id: 'todo', title: 'Task 1', assignee: '@pi-sec' },
    { id: 'c2', column_id: 'todo', title: 'Task 2', assignee: 'alice@example.com' },
  ],
};

describe('boardLinkSchema & boardDocumentSchema validation', () => {
  it('accepts canonical curio://, /a/, and credential-free http(s):// links', () => {
    for (const valid of [
      'curio://quiet-harbor-4f2a',
      '/a/quiet-harbor-4f2a',
      'https://example.com/docs?tab=1#top',
      'http://localhost:8080/status',
    ]) {
      expect(boardLinkSchema.safeParse(valid).success, valid).toBe(true);
    }
  });

  it('rejects unsafe schemes, embedded credentials, and non-canonical curio slugs', () => {
    for (const invalid of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'https://trusted.com@evil.com/phish',
      'https://user:secret@example.com/',
      'https://',
      'curio://UPPER-SLUG',
      'curio://---',
      'curio://foo/bar',
      '/a/UPPER',
      '/a/foo/bar',
    ]) {
      expect(boardLinkSchema.safeParse(invalid).success, invalid).toBe(false);
    }
  });

  it('rejects duplicate column/card IDs, unknown column_id, dangling parent_id, self-parent, and parent_id cycles', () => {
    // Duplicate column id
    expect(
      boardDocumentSchema.safeParse({
        ...BASE,
        columns: [
          { id: 'todo', title: 'To Do' },
          { id: 'todo', title: 'Duplicate' },
        ],
        cards: [],
      }).success,
    ).toBe(false);

    // Duplicate card id
    expect(
      boardDocumentSchema.safeParse({
        ...BASE,
        cards: [
          { id: 'c1', column_id: 'todo', title: 'First' },
          { id: 'c1', column_id: 'done', title: 'Second' },
        ],
      }).success,
    ).toBe(false);

    // Unknown column_id
    expect(
      boardDocumentSchema.safeParse({
        ...BASE,
        cards: [{ id: 'c1', column_id: 'ghost_col', title: 'Orphan' }],
      }).success,
    ).toBe(false);

    // Self-parent
    expect(
      boardDocumentSchema.safeParse({
        ...BASE,
        cards: [{ id: 'c1', column_id: 'todo', title: 'Self', parent_id: 'c1' }],
      }).success,
    ).toBe(false);

    // Dangling parent_id
    expect(
      boardDocumentSchema.safeParse({
        ...BASE,
        cards: [{ id: 'c1', column_id: 'todo', title: 'Dangling', parent_id: 'missing-epic' }],
      }).success,
    ).toBe(false);

    // 2-node cycle A <-> B
    expect(
      boardDocumentSchema.safeParse({
        ...BASE,
        cards: [
          { id: 'a', column_id: 'todo', title: 'A', parent_id: 'b' },
          { id: 'b', column_id: 'todo', title: 'B', parent_id: 'a' },
        ],
      }).success,
    ).toBe(false);

    // 3-node cycle A -> B -> C -> A
    expect(
      boardDocumentSchema.safeParse({
        ...BASE,
        cards: [
          { id: 'a', column_id: 'todo', title: 'A', parent_id: 'b' },
          { id: 'b', column_id: 'todo', title: 'B', parent_id: 'c' },
          { id: 'c', column_id: 'todo', title: 'C', parent_id: 'a' },
        ],
      }).success,
    ).toBe(false);

    // Valid epic -> task -> subtask hierarchy
    expect(
      boardDocumentSchema.safeParse({
        ...BASE,
        cards: [
          { id: 'e1', column_id: 'todo', type: 'epic', title: 'Epic' },
          { id: 't1', column_id: 'todo', type: 'task', parent_id: 'e1', title: 'Task' },
          { id: 's1', column_id: 'todo', type: 'subtask', parent_id: 't1', title: 'Subtask' },
        ],
      }).success,
    ).toBe(true);
  });
});

describe('mergeBoardDocuments (3-way card-level merge)', () => {
  it('merges disjoint card moves and additions cleanly', () => {
    // Agent moved c1 -> in_review and linked deliverable
    const current: BoardDocument = {
      ...BASE,
      cards: [
        { id: 'c1', column_id: 'in_review', title: 'Task 1', assignee: '@pi-sec', links: ['curio://report-1'] },
        BASE.cards[1]!,
      ],
    };
    // Human moved c2 -> done and added c3
    const incoming: BoardDocument = {
      ...BASE,
      cards: [
        BASE.cards[0]!,
        { id: 'c2', column_id: 'done', title: 'Task 2', assignee: 'alice@example.com' },
        { id: 'c3', column_id: 'todo', title: 'Task 3' },
      ],
    };

    const result = mergeBoardDocuments(BASE, current, incoming);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.merged.cards.find((c) => c.id === 'c1')?.column_id).toBe('in_review');
    expect(result.merged.cards.find((c) => c.id === 'c1')?.links).toEqual(['curio://report-1']);
    expect(result.merged.cards.find((c) => c.id === 'c2')?.column_id).toBe('done');
    expect(result.merged.cards.find((c) => c.id === 'c3')?.title).toBe('Task 3');
  });

  it('rejects true conflicts when both writers modify the same card differently', () => {
    const current: BoardDocument = {
      ...BASE,
      cards: [{ ...BASE.cards[0]!, column_id: 'in_review' }, BASE.cards[1]!],
    };
    const incoming: BoardDocument = {
      ...BASE,
      cards: [{ ...BASE.cards[0]!, column_id: 'done' }, BASE.cards[1]!],
    };
    const result = mergeBoardDocuments(BASE, current, incoming);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.conflictingCardIds).toEqual(['c1']);
  });

  it('preserves incoming type and parent_id edits and detects concurrent hierarchy conflicts', () => {
    const baseWithEpic: BoardDocument = {
      ...BASE,
      cards: [
        { id: 'e1', column_id: 'todo', type: 'epic', title: 'Epic 1' },
        { id: 'e2', column_id: 'todo', type: 'epic', title: 'Epic 2' },
        ...BASE.cards,
      ],
    };
    // Current moves c2; incoming promotes c1 to subtask under e1.
    const current: BoardDocument = {
      ...baseWithEpic,
      cards: baseWithEpic.cards.map((c) => (c.id === 'c2' ? { ...c, column_id: 'done' } : c)),
    };
    const incoming: BoardDocument = {
      ...baseWithEpic,
      cards: baseWithEpic.cards.map((c) =>
        c.id === 'c1' ? { ...c, type: 'subtask' as const, parent_id: 'e1' } : c,
      ),
    };
    const merged = mergeBoardDocuments(baseWithEpic, current, incoming);
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    const c1 = merged.merged.cards.find((c) => c.id === 'c1');
    expect(c1?.type).toBe('subtask');
    expect(c1?.parent_id).toBe('e1');
    expect(merged.merged.cards.find((c) => c.id === 'c2')?.column_id).toBe('done');

    // Conflicting parent_id edits on c1 must fail merge.
    const currentParent: BoardDocument = {
      ...baseWithEpic,
      cards: baseWithEpic.cards.map((c) => (c.id === 'c1' ? { ...c, parent_id: 'e1' } : c)),
    };
    const incomingParent: BoardDocument = {
      ...baseWithEpic,
      cards: baseWithEpic.cards.map((c) => (c.id === 'c1' ? { ...c, parent_id: 'e2' } : c)),
    };
    const conflict = mergeBoardDocuments(baseWithEpic, currentParent, incomingParent);
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.conflictingCardIds).toEqual(['c1']);
  });

  it('preserves incoming card and column reordering when current kept base relative order', () => {
    const base3: BoardDocument = {
      ...BASE,
      cards: [
        BASE.cards[0]!,
        BASE.cards[1]!,
        { id: 'c3', column_id: 'todo', title: 'Task 3' },
      ],
    };
    // Current edits c1 and appends c4 without changing [c1, c2, c3] order.
    const current: BoardDocument = {
      ...base3,
      cards: [
        { ...base3.cards[0]!, title: 'Task 1 (edited)' },
        base3.cards[1]!,
        base3.cards[2]!,
        { id: 'c4', column_id: 'todo', title: 'Task 4' },
      ],
    };
    // Incoming reorders cards to [c3, c1, c2] and columns to [done, todo, in_review].
    const incoming: BoardDocument = {
      ...base3,
      columns: [base3.columns[2]!, base3.columns[0]!, base3.columns[1]!],
      cards: [base3.cards[2]!, base3.cards[0]!, base3.cards[1]!],
    };
    const merged = mergeBoardDocuments(base3, current, incoming);
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.merged.columns.map((c) => c.id)).toEqual(['done', 'todo', 'in_review']);
    expect(merged.merged.cards.map((c) => c.id)).toEqual(['c3', 'c1', 'c2', 'c4']);
    expect(merged.merged.cards.find((c) => c.id === 'c1')?.title).toBe('Task 1 (edited)');
  });

  it('rejects post-merge invariant violations (deleted column, dangling parent, cross-writer cycle, >500 cards)', () => {
    // 1. Current deletes column `in_review`, incoming moves c2 into `in_review`.
    const currentDelCol: BoardDocument = {
      ...BASE,
      columns: BASE.columns.filter((c) => c.id !== 'in_review'),
    };
    const incomingMoveCol: BoardDocument = {
      ...BASE,
      cards: [BASE.cards[0]!, { ...BASE.cards[1]!, column_id: 'in_review' }],
    };
    const delColResult = mergeBoardDocuments(BASE, currentDelCol, incomingMoveCol);
    expect(delColResult.ok).toBe(false);
    if (!delColResult.ok) expect(delColResult.reason).toMatch(/column_id/);

    // 2. Current deletes c1, incoming sets c2.parent_id = c1.
    const currentDelParent: BoardDocument = {
      ...BASE,
      cards: [BASE.cards[1]!],
    };
    const incomingSetParent: BoardDocument = {
      ...BASE,
      cards: [BASE.cards[0]!, { ...BASE.cards[1]!, parent_id: 'c1' }],
    };
    const danglingResult = mergeBoardDocuments(BASE, currentDelParent, incomingSetParent);
    expect(danglingResult.ok).toBe(false);
    if (!danglingResult.ok) expect(danglingResult.reason).toMatch(/parent_id/);

    // 3. Cross-writer cycle: current sets c1.parent_id = c2, incoming sets c2.parent_id = c1.
    const currentCycle: BoardDocument = {
      ...BASE,
      cards: [{ ...BASE.cards[0]!, parent_id: 'c2' }, BASE.cards[1]!],
    };
    const incomingCycle: BoardDocument = {
      ...BASE,
      cards: [BASE.cards[0]!, { ...BASE.cards[1]!, parent_id: 'c1' }],
    };
    const cycleResult = mergeBoardDocuments(BASE, currentCycle, incomingCycle);
    expect(cycleResult.ok).toBe(false);
    if (!cycleResult.ok) expect(cycleResult.reason).toMatch(/circular/);

    // 4. Combined disjoint additions exceed 500 cards.
    const makeCards = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `${prefix}-${idx}`,
        column_id: 'todo',
        title: `${prefix} ${idx}`,
      }));
    const currentMany: BoardDocument = { ...BASE, cards: [...BASE.cards, ...makeCards('cur', 300)] };
    const incomingMany: BoardDocument = { ...BASE, cards: [...BASE.cards, ...makeCards('inc', 250)] };
    const capResult = mergeBoardDocuments(BASE, currentMany, incomingMany);
    expect(capResult.ok).toBe(false);
    if (!capResult.ok) expect(capResult.reason).toBeTruthy();
  });
});

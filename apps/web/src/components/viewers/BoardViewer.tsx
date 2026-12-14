import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useBoardDrag } from './useBoardDrag';
import { CurioSelect } from '../CurioSelect';
import { Link, useSearchParams } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bot,
  Columns3,
  CornerDownRight,
  ExternalLink,
  GripVertical,
  Link2,
  List,
  MessageSquare,
  Plus,
  Reply,
  Send,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { z } from 'zod';
import {
  api,
  ApiError,
  type AgentRunLiveView,
  type CommentView,
  type ConnectedAgentView,
} from '../../lib/api';
import { ANCHOR_EVENTS } from '../../lib/anchors';
import { useAnnounce } from '../LiveAnnouncer';
import {
  AgentRunSummaries,
  AgentStepFeed,
  CANCEL_RUN_EMOJI,
  canCancelRun,
  isCommentAuthor,
  isCancelRequested,
  offlineAgentNotice,
  useAgentRunNow,
} from '../CommentRail';

export interface BoardColumn {
  id: string;
  title: string;
}

export type BoardPriority = 'urgent' | 'high' | 'medium' | 'low';
export type BoardCardType = 'epic' | 'task' | 'subtask';

export interface BoardCard {
  id: string;
  column_id: string;
  title: string;
  type?: BoardCardType;
  parent_id?: string | null;
  description?: string;
  assignee?: string | null;
  priority?: BoardPriority | null;
  tags?: string[];
  links?: string[];
}

export interface BoardDocument {
  version: 1;
  columns: BoardColumn[];
  cards: BoardCard[];
}

export interface BoardViewerProps {
  slug?: string;
  content: string;
  editable?: boolean;
  onChange?: (nextContent: string) => void;
  comments?: CommentView[];
  onCommentPosted?: () => void;
  canComment?: boolean;
  saveState?: 'idle' | 'saving' | 'saved';
  /** Live SSE agent runs (latest steps + elapsed time) for the card drawer's comment threads. */
  agentProgress?: AgentRunLiveView[];
  /** Reactions are disabled on public artifacts (CO-3). */
  canReact?: boolean;
  /** Artifact owners/editors may cancel any agent run; otherwise only a comment's author may. */
  canCancelAnyRun?: boolean;
  /** Signed-in user's email, used to tell the viewer's own comments apart. */
  currentUserEmail?: string | null | undefined;
}

const DEFAULT_BOARD: BoardDocument = {
  version: 1,
  columns: [
    { id: 'backlog', title: 'Backlog' },
    { id: 'todo', title: 'To Do' },
    { id: 'in_progress', title: 'In Progress' },
    { id: 'in_review', title: 'In Review' },
    { id: 'done', title: 'Done' },
  ],
  cards: [],
};

const MAX_CARDS = 500;
/** Query-string key holding the open card id (`/a/<slug>?card=<id>`); exported for tests. */
export const BOARD_CARD_PARAM = 'card';
const MAX_LINKS = 20;
const MAX_TAGS = 12;
const MAX_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 10_000;
const MAX_ASSIGNEE_LENGTH = 120;
const MAX_LINK_LENGTH = 300;
const MAX_TAG_LENGTH = 32;
const MAX_COMMENT_LENGTH = 10_000;
const EMPTY_CARDS: BoardCard[] = [];
const EMPTY_COMMENTS: CommentView[] = [];
const EMPTY_PROGRESS: AgentRunLiveView[] = [];
const EMPTY_AGENTS: ConnectedAgentView[] = [];

const CANONICAL_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const boardColumnShape = z.object({
  id: z.string().trim().min(1),
  title: z.string().trim().min(1),
});

const boardCardShape = z.object({
  id: z.string().trim().min(1),
  column_id: z.string().trim().min(1),
  title: z.string().trim().min(1),
  type: z.enum(['epic', 'task', 'subtask']).optional(),
  parent_id: z.string().trim().min(1).nullable().optional(),
  description: z.string().optional(),
  assignee: z.string().nullable().optional(),
  priority: z.enum(['urgent', 'high', 'medium', 'low']).nullable().optional(),
  tags: z.array(z.string()).optional(),
  links: z.array(z.string()).optional(),
});

const boardDocumentShape = z.object({
  version: z.literal(1).optional(),
  columns: z.array(boardColumnShape).min(1).optional(),
  cards: z.array(boardCardShape).optional(),
});

const PRIORITY_STYLES: Record<BoardPriority, string> = {
  urgent: 'border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]',
  high: 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]',
  medium: 'border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] text-[var(--color-ink-soft)]',
  low: 'border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-muted)]',
};

const TYPE_STYLES: Record<BoardCardType, { label: string; className: string }> = {
  epic: {
    label: 'EPIC',
    className: 'border-[var(--color-ink)] bg-[var(--color-ink)] text-[var(--color-ink-inverted)]',
  },
  task: {
    label: 'TASK',
    className: 'border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] text-[var(--color-ink-soft)]',
  },
  subtask: {
    label: 'SUBTASK',
    className: 'border-dashed border-[var(--color-line-strong)] bg-[var(--color-surface)] text-[var(--color-muted)]',
  },
};

function cardTypeOf(card: BoardCard): BoardCardType {
  return card.type === 'epic' || card.type === 'subtask' ? card.type : 'task';
}

function parseBoard(raw: string): { board: BoardDocument; error: string | null } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    return { board: DEFAULT_BOARD, error: (err as Error).message };
  }
  const validated = boardDocumentShape.safeParse(json);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const path = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    return {
      board: DEFAULT_BOARD,
      error: `${path}${issue?.message ?? 'Invalid board document shape.'}`,
    };
  }
  const columns =
    validated.data.columns && validated.data.columns.length > 0
      ? validated.data.columns
      : DEFAULT_BOARD.columns;
  const cards: BoardCard[] = (validated.data.cards ?? []).map((card) => ({
    id: card.id,
    column_id: card.column_id,
    title: card.title,
    ...(card.type !== undefined ? { type: card.type } : {}),
    ...(card.parent_id !== undefined ? { parent_id: card.parent_id } : {}),
    ...(card.description !== undefined ? { description: card.description } : {}),
    ...(card.assignee !== undefined ? { assignee: card.assignee } : {}),
    ...(card.priority !== undefined ? { priority: card.priority } : {}),
    ...(card.tags !== undefined ? { tags: card.tags } : {}),
    ...(card.links !== undefined ? { links: card.links } : {}),
  }));
  return { board: { version: 1, columns, cards }, error: null };
}

/** True when the assignee field holds an `@handle` (an agent) rather than an email or nothing. */
function isAgentAssignee(assignee: string | null | undefined): assignee is string {
  return typeof assignee === 'string' && assignee.trim().startsWith('@');
}

/**
 * The `@handle` a "Send card to agent" dispatch is addressed to: the assignee when it is an
 * agent handle, otherwise the generic `@agent` trigger that catch-all agents answer.
 */
function dispatchHandleFor(assignee: string | null | undefined): string {
  return isAgentAssignee(assignee) ? assignee.trim() : '@agent';
}

function validateBoardLink(
  raw: string,
): { ok: true; normalized: string; slug?: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a link to add.' };
  }
  if (trimmed.length > MAX_LINK_LENGTH) {
    return { ok: false, error: `Links must be at most ${MAX_LINK_LENGTH} characters.` };
  }
  if (trimmed.startsWith('curio://')) {
    const slugPart = trimmed.slice('curio://'.length);
    if (CANONICAL_SLUG_RE.test(slugPart)) {
      return { ok: true, normalized: `curio://${slugPart}`, slug: slugPart };
    }
    return { ok: false, error: 'Curio links must use a lowercase slug (e.g. curio://my-artifact).' };
  }
  if (trimmed.startsWith('/a/')) {
    const slugPart = trimmed.slice('/a/'.length);
    if (CANONICAL_SLUG_RE.test(slugPart)) {
      return { ok: true, normalized: `/a/${slugPart}`, slug: slugPart };
    }
    return { ok: false, error: 'Artifact paths must use a lowercase slug (e.g. /a/my-artifact).' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Only curio://<slug>, /a/<slug>, or http(s):// links are allowed.' };
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return { ok: false, error: 'Links with embedded credentials are not allowed.' };
    }
    if (!parsed.hostname) {
      return { ok: false, error: 'Enter a valid http(s):// URL.' };
    }
    return { ok: true, normalized: trimmed };
  } catch {
    return { ok: false, error: 'Use curio://<slug>, /a/<slug>, or a valid http(s):// URL.' };
  }
}

function resolveArtifactLink(raw: string): { label: string; to: string | null; href: string | null } {
  const trimmed = raw.trim();
  if (trimmed.startsWith('curio://')) {
    const slugPart = trimmed.slice('curio://'.length);
    if (CANONICAL_SLUG_RE.test(slugPart)) {
      return { label: trimmed, to: `/a/${slugPart}`, href: null };
    }
    return { label: trimmed, to: null, href: null };
  }
  if (trimmed.startsWith('/a/')) {
    const slugPart = trimmed.slice('/a/'.length);
    if (CANONICAL_SLUG_RE.test(slugPart)) {
      return { label: `curio://${slugPart}`, to: trimmed, href: null };
    }
    return { label: trimmed, to: null, href: null };
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.hostname.length > 0
    ) {
      return { label: trimmed, to: null, href: parsed.toString() };
    }
  } catch {
    /* non-URL fallback renders as plain text */
  }
  return { label: trimmed, to: null, href: null };
}

function newId(prefix: string, existingIds: Set<string>): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const suffix =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
    const candidate = `${prefix}-${suffix}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now().toString(36)}`;
}

export function BoardViewer({
  slug,
  content,
  editable = false,
  onChange,
  comments = EMPTY_COMMENTS,
  onCommentPosted,
  canComment = false,
  saveState = 'idle',
  agentProgress = EMPTY_PROGRESS,
  canReact = false,
  canCancelAnyRun = false,
  currentUserEmail,
}: BoardViewerProps) {
  const announce = useAnnounce();
  const lastEmittedRef = useRef<string | null>(null);
  const [parsedState, setParsedState] = useState<{ board: BoardDocument; error: string | null }>(() =>
    parseBoard(content),
  );

  useEffect(() => {
    if (lastEmittedRef.current === content) {
      return;
    }
    lastEmittedRef.current = null;
    setParsedState(parseBoard(content));
  }, [content]);

  const { board, error } = parsedState;
  /* `error` is only set when `parseBoard` fell back to the empty default, so a board that parsed
     cleanly (even an empty one) is safe to reconcile `?card=` against. */
  const boardValid = error === null;
  const boardRef = useRef(board);
  boardRef.current = board;

  const [view, setView] = useState<'kanban' | 'list'>('kanban');
  const [query, setQuery] = useState('');
  const [assigneeFilter, setAssigneeFilter] = useState<'all' | 'agents' | 'people' | string>('all');
  const [priorityFilter, setPriorityFilter] = useState<'all' | BoardPriority>('all');
  const [typeFilter, setTypeFilter] = useState<'all' | BoardCardType>('all');
  /* Deep-linkable cards: `?card=<id>` is the single source of truth for "which card is open",
     so the drawer survives reloads, follows Back/Forward, and every card has a clickable URL.
     Selection writes go through `setSelectedCardId` below (push on open, replace on close). */
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedCardId = searchParams.get(BOARD_CARD_PARAM);
  const setSelectedCardId = useCallback(
    (update: string | null | ((current: string | null) => string | null)) => {
      const nextId = typeof update === 'function' ? update(selectedCardId) : update;
      // `setSearchParams` always navigates, even to the URL it was given: re-selecting the card that
      // is already open must bail out here or it pushes a duplicate history entry.
      if (nextId === selectedCardId) return;
      const closing = nextId === null;
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          if (nextId) params.set(BOARD_CARD_PARAM, nextId);
          else params.delete(BOARD_CARD_PARAM);
          return params;
        },
        // Closing replaces history so Back from a closed drawer leaves the artifact, not the card.
        { replace: closing },
      );
    },
    [selectedCardId, setSearchParams],
  );
  const [addingColumnId, setAddingColumnId] = useState<string | null>(null);
  const [newCardTitle, setNewCardTitle] = useState('');
  const [newCardAssignee, setNewCardAssignee] = useState('');
  const [newCardType, setNewCardType] = useState<BoardCardType>('task');
  const [newCardPriority, setNewCardPriority] = useState<'' | BoardPriority>('');
  const [newCardTags, setNewCardTags] = useState('');
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null);
  const [dragOverColumnId, setDragOverColumnId] = useState<string | null>(null);
  const [cardDropTarget, setCardDropTarget] = useState<{
    columnId: string;
    cardId: string;
    position: 'before' | 'after';
  } | null>(null);
  const draggingCardIdRef = useRef<string | null>(null);
  const cardDropTargetRef = useRef<{
    columnId: string;
    cardId: string;
    position: 'before' | 'after';
  } | null>(null);
  draggingCardIdRef.current = draggingCardId;
  cardDropTargetRef.current = cardDropTarget;
  const [draggingColumnId, setDraggingColumnId] = useState<string | null>(null);
  const [columnDropTarget, setColumnDropTarget] = useState<{
    columnId: string;
    position: 'before' | 'after';
  } | null>(null);
  // `undefined` until the list has loaded, so the composer never guesses whether an agent is online.
  const [connectedAgents, setConnectedAgents] = useState<ConnectedAgentView[] | undefined>(undefined);

  // Fetch connected agents once per board, only when editable (SEC-3).
  useEffect(() => {
    if (!editable) {
      setConnectedAgents(undefined);
      return;
    }
    let cancelled = false;
    api
      .agents()
      .then((res) => {
        if (!cancelled) setConnectedAgents(res.agents);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [editable]);

  // Listen for `curio:open-board-card` anchor jump events from CommentRail (UX-3).
  useEffect(() => {
    const onOpenBoardCard = (event: Event): void => {
      const detail = (event as CustomEvent<{ cardId?: string }>).detail;
      const cardId = detail?.cardId;
      if (!cardId) return;
      if (boardRef.current.cards.some((c) => c.id === cardId)) {
        setSelectedCardId(cardId);
        window.requestAnimationFrame(() => {
          const el = document.querySelector<HTMLElement>(`[data-testid="board-card-${cardId}"]`);
          el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        });
      }
    };
    window.addEventListener(ANCHOR_EVENTS.openBoardCard, onOpenBoardCard);
    return () => window.removeEventListener(ANCHOR_EVENTS.openBoardCard, onOpenBoardCard);
  }, []);

  // A stale link (deleted card, unknown id) is cleaned up instead of leaving a dead ?card= behind.
  // Only a board that parsed cleanly may do this: an unparsable payload falls back to the empty
  // default, which must not strip a valid deep link while the document is being repaired.
  useEffect(() => {
    if (!boardValid) return;
    const id = searchParams.get(BOARD_CARD_PARAM);
    if (id === null) return;
    if (board.cards.some((c) => c.id === id)) return;
    const next = new URLSearchParams(searchParams);
    next.delete(BOARD_CARD_PARAM);
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, board.cards, boardValid]);

  const clearDragState = useCallback(() => {
    draggingCardIdRef.current = null;
    cardDropTargetRef.current = null;
    setDraggingCardId(null);
    setDragOverColumnId(null);
    setCardDropTarget(null);
    setDraggingColumnId(null);
    setColumnDropTarget(null);
  }, []);

  const commit = useCallback(
    (next: BoardDocument) => {
      const serialized = JSON.stringify(next, null, 2);
      if (serialized === lastEmittedRef.current) return;
      lastEmittedRef.current = serialized;
      // Published synchronously: handlers that chain two edits (save text drafts, then add a
      // subtask) must read the first edit from `boardRef` before React re-renders, or the second
      // commit would be built from the stale board and silently drop the first.
      boardRef.current = next;
      setParsedState({ board: next, error: null });
      onChange?.(serialized);
    },
    [onChange],
  );

  const uniqueAssignees = useMemo(() => {
    const set = new Set<string>();
    for (const card of board.cards) {
      if (card.assignee?.trim()) set.add(card.assignee.trim());
    }
    return [...set].sort();
  }, [board.cards]);

  const commentsByCard = useMemo(() => {
    const byId = new Map<string, CommentView>();
    for (const c of comments) byId.set(c.id, c);
    const resolveCardId = (c: CommentView): string | null => {
      let cur: CommentView | undefined = c;
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        const anchor = cur.anchor as { kind?: string; cardId?: string } | null;
        if (anchor?.kind === 'board_card' && typeof anchor.cardId === 'string') {
          return anchor.cardId;
        }
        cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
      }
      return null;
    };
    const map = new Map<string, CommentView[]>();
    for (const c of comments) {
      const cardId = resolveCardId(c);
      if (cardId) {
        const list = map.get(cardId) ?? [];
        list.push(c);
        map.set(cardId, list);
      }
    }
    return map;
  }, [comments]);

  const columnById = useMemo(() => {
    const map = new Map<string, BoardColumn>();
    for (const col of board.columns) map.set(col.id, col);
    return map;
  }, [board.columns]);

  const cardById = useMemo(() => {
    const map = new Map<string, BoardCard>();
    for (const c of board.cards) map.set(c.id, c);
    return map;
  }, [board.cards]);

  const childrenByParent = useMemo(() => {
    const map = new Map<string, BoardCard[]>();
    for (const c of board.cards) {
      if (c.parent_id) {
        const list = map.get(c.parent_id) ?? [];
        list.push(c);
        map.set(c.parent_id, list);
      }
    }
    return map;
  }, [board.cards]);

  const hasActiveFilters = Boolean(
    query.trim() || assigneeFilter !== 'all' || priorityFilter !== 'all' || typeFilter !== 'all',
  );

  const clearFilters = useCallback(() => {
    setQuery('');
    setAssigneeFilter('all');
    setPriorityFilter('all');
    setTypeFilter('all');
  }, []);

  const filteredCards = useMemo(() => {
    const q = query.trim().toLowerCase();
    return board.cards.filter((card) => {
      if (q) {
        const hay = `${card.title} ${card.description ?? ''} ${card.assignee ?? ''} ${(card.tags ?? []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (assigneeFilter === 'agents' && !isAgentAssignee(card.assignee)) return false;
      if (assigneeFilter === 'people' && (!card.assignee || isAgentAssignee(card.assignee))) return false;
      if (
        assigneeFilter !== 'all' &&
        assigneeFilter !== 'agents' &&
        assigneeFilter !== 'people' &&
        (card.assignee ?? '').trim() !== assigneeFilter
      ) {
        return false;
      }
      if (priorityFilter !== 'all' && card.priority !== priorityFilter) return false;
      if (typeFilter !== 'all' && cardTypeOf(card) !== typeFilter) return false;
      return true;
    });
  }, [board.cards, query, assigneeFilter, priorityFilter, typeFilter]);

  // Single O(N) pass to bucket cards by column and catch orphaned column_id cards (PERF-4, FUNC-6).
  const { cardsByColumn, unassignedCards } = useMemo(() => {
    const map = new Map<string, BoardCard[]>();
    const unassigned: BoardCard[] = [];
    for (const col of board.columns) map.set(col.id, []);
    for (const card of filteredCards) {
      const bucket = map.get(card.column_id);
      if (bucket) {
        bucket.push(card);
      } else {
        unassigned.push(card);
      }
    }
    return { cardsByColumn: map, unassignedCards: unassigned };
  }, [board.columns, filteredCards]);

  const selectedCard = useMemo(
    () => (selectedCardId ? cardById.get(selectedCardId) ?? null : null),
    [cardById, selectedCardId],
  );

  const moveCard = useCallback(
    (
      cardId: string,
      targetColumnId: string,
      anchorCardId: string | null = null,
      position: 'before' | 'after' = 'after',
    ) => {
      if (!editable) return;
      const currentBoard = boardRef.current;
      const currentIdx = currentBoard.cards.findIndex((c) => c.id === cardId);
      if (currentIdx === -1) return;
      const moving = currentBoard.cards[currentIdx]!;
      const updated: BoardCard = { ...moving, column_id: targetColumnId };
      const without = currentBoard.cards.filter((c) => c.id !== cardId);
      if (anchorCardId && anchorCardId !== cardId) {
        const idx = without.findIndex((c) => c.id === anchorCardId);
        if (idx !== -1) {
          const insertAt = position === 'before' ? idx : idx + 1;
          without.splice(insertAt, 0, updated);
          if (
            moving.column_id === targetColumnId &&
            without.every((c, i) => c.id === currentBoard.cards[i]?.id)
          ) {
            return;
          }
          commit({ ...currentBoard, cards: without });
          return;
        }
      }
      // Append at the end of the target column's cards.
      let lastInCol = -1;
      for (let i = 0; i < without.length; i += 1) {
        if (without[i]!.column_id === targetColumnId) lastInCol = i;
      }
      if (lastInCol === -1) {
        without.push(updated);
      } else {
        without.splice(lastInCol + 1, 0, updated);
      }
      if (
        moving.column_id === targetColumnId &&
        without.every((c, i) => c.id === currentBoard.cards[i]?.id)
      ) {
        return;
      }
      commit({ ...currentBoard, cards: without });
    },
    [editable, commit],
  );

  const reorderColumn = useCallback(
    (sourceColId: string, targetColId: string, position: 'before' | 'after') => {
      if (!editable || sourceColId === targetColId) return;
      const currentBoard = boardRef.current;
      const moving = currentBoard.columns.find((c) => c.id === sourceColId);
      if (!moving) return;
      const without = currentBoard.columns.filter((c) => c.id !== sourceColId);
      const idx = without.findIndex((c) => c.id === targetColId);
      if (idx === -1) return;
      without.splice(position === 'before' ? idx : idx + 1, 0, moving);
      if (without.every((c, i) => c.id === currentBoard.columns[i]?.id)) return;
      commit({ ...currentBoard, columns: without });
    },
    [editable, commit],
  );

  const handleCardKeyMove = useCallback(
    (e: React.KeyboardEvent, card: BoardCard) => {
      if (!e.shiftKey && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        setSelectedCardId(card.id);
        return;
      }
      if (!editable || !e.shiftKey) return;
      const currentBoard = boardRef.current;
      const focusAfterMove = (message: string) => {
        announce(message);
        window.requestAnimationFrame(() => {
          document.querySelector<HTMLElement>(`[data-testid="board-card-${card.id}"]`)?.focus();
        });
      };
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const colIdx = currentBoard.columns.findIndex((c) => c.id === card.column_id);
        if (colIdx === -1) return;
        const nextIdx = e.key === 'ArrowLeft' ? colIdx - 1 : colIdx + 1;
        if (nextIdx >= 0 && nextIdx < currentBoard.columns.length) {
          e.preventDefault();
          const targetCol = currentBoard.columns[nextIdx]!;
          moveCard(card.id, targetCol.id);
          focusAfterMove(`Moved "${card.title}" to ${targetCol.title}`);
        }
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        const colCards = cardsByColumn.get(card.column_id) ?? EMPTY_CARDS;
        const idx = colCards.findIndex((c) => c.id === card.id);
        const targetIdx = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
        if (idx !== -1 && targetIdx >= 0 && targetIdx < colCards.length) {
          e.preventDefault();
          moveCard(card.id, card.column_id, colCards[targetIdx]!.id, e.key === 'ArrowUp' ? 'before' : 'after');
          focusAfterMove(
            e.key === 'ArrowUp' ? `Moved "${card.title}" up` : `Moved "${card.title}" down`,
          );
        }
      }
    },
    [editable, cardsByColumn, moveCard, announce],
  );

  const startAddingInColumn = useCallback((columnId: string) => {
    setAddingColumnId(columnId);
    setNewCardTitle('');
    setNewCardAssignee('');
    setNewCardType('task');
    setNewCardPriority('');
    setNewCardTags('');
  }, []);

  const cancelAddingCard = useCallback(() => {
    setAddingColumnId(null);
    setNewCardTitle('');
    setNewCardAssignee('');
    setNewCardType('task');
    setNewCardPriority('');
    setNewCardTags('');
  }, []);

  const atCardLimit = board.cards.length >= MAX_CARDS;

  const addCard = (columnId: string) => {
    if (atCardLimit) return;
    const title = newCardTitle.trim().slice(0, MAX_TITLE_LENGTH);
    if (!title) return;
    const existingIds = new Set(board.cards.map((c) => c.id));
    const assignee = newCardAssignee.trim().slice(0, MAX_ASSIGNEE_LENGTH);
    const parsedTags = [
      ...new Set(
        newCardTags
          .split(',')
          .map((t) => t.trim().replace(/^#+/, '').toLowerCase())
          .filter((t) => t.length > 0 && t.length <= MAX_TAG_LENGTH),
      ),
    ].slice(0, MAX_TAGS);
    const card: BoardCard = {
      id: newId('card', existingIds),
      column_id: columnId,
      title,
      type: newCardType,
      ...(assignee ? { assignee } : {}),
      ...(newCardPriority ? { priority: newCardPriority } : {}),
      ...(parsedTags.length > 0 ? { tags: parsedTags } : {}),
    };
    commit({ ...board, cards: [...board.cards, card] });
    cancelAddingCard();
  };

  const addChildCard = useCallback(
    (parent: BoardCard, title: string, assignee?: string) => {
      const currentBoard = boardRef.current;
      if (currentBoard.cards.length >= MAX_CARDS) return;
      const trimmed = title.trim().slice(0, MAX_TITLE_LENGTH);
      if (!trimmed) return;
      const existingIds = new Set(currentBoard.cards.map((c) => c.id));
      const childType: BoardCardType = cardTypeOf(parent) === 'epic' ? 'task' : 'subtask';
      const trimmedAssignee = assignee?.trim().slice(0, MAX_ASSIGNEE_LENGTH);
      const child: BoardCard = {
        id: newId('card', existingIds),
        column_id: parent.column_id,
        title: trimmed,
        type: childType,
        parent_id: parent.id,
        ...(trimmedAssignee ? { assignee: trimmedAssignee } : {}),
      };
      commit({ ...currentBoard, cards: [...currentBoard.cards, child] });
    },
    [commit],
  );

  const updateCard = useCallback(
    (updated: BoardCard) => {
      const currentBoard = boardRef.current;
      commit({
        ...currentBoard,
        cards: currentBoard.cards.map((c) => (c.id === updated.id ? updated : c)),
      });
    },
    [commit],
  );

  const deleteCard = useCallback(
    (cardId: string) => {
      const currentBoard = boardRef.current;
      commit({
        ...currentBoard,
        cards: currentBoard.cards
          .filter((c) => c.id !== cardId)
          .map((c) => (c.parent_id === cardId ? { ...c, parent_id: null } : c)),
      });
      setSelectedCardId((current) => (current === cardId ? null : current));
    },
    [commit],
  );

  const handleCardDragStart = useCallback(
    (cardId: string, e: React.DragEvent) => {
      if (!editable) return;
      e.stopPropagation();
      draggingCardIdRef.current = cardId;
      setDraggingCardId(cardId);
      e.dataTransfer.setData('text/curio-card', cardId);
      e.dataTransfer.effectAllowed = 'move';
    },
    [editable],
  );

  const handleCardDragOver = useCallback(
    (colId: string, cardId: string, e: React.DragEvent<HTMLElement>) => {
      const currentDragging = draggingCardIdRef.current;
      if (!editable || !currentDragging || currentDragging === cardId) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      const rect = e.currentTarget.getBoundingClientRect();
      const position: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
      setDragOverColumnId((prev) => (prev === colId ? prev : colId));
      const prevTarget = cardDropTargetRef.current;
      if (
        !prevTarget ||
        prevTarget.columnId !== colId ||
        prevTarget.cardId !== cardId ||
        prevTarget.position !== position
      ) {
        const nextTarget = { columnId: colId, cardId, position };
        cardDropTargetRef.current = nextTarget;
        setCardDropTarget(nextTarget);
      }
    },
    [editable],
  );

  const handleCardDrop = useCallback(
    (colId: string, cardId: string, e: React.DragEvent) => {
      if (!editable) return;
      const sourceCardId = e.dataTransfer.getData('text/curio-card') || draggingCardIdRef.current;
      if (!sourceCardId) return;
      e.preventDefault();
      e.stopPropagation();
      const currentTarget = cardDropTargetRef.current;
      const pos = currentTarget?.cardId === cardId ? currentTarget.position : 'after';
      moveCard(sourceCardId, colId, cardId, pos);
      clearDragState();
    },
    [editable, moveCard, clearDragState],
  );

  const dragGrip = useBoardDrag({
    editable: editable && view === 'kanban' && !error,
    start: setDraggingCardId,
    highlight: (columnId, target) => {
      setDragOverColumnId(columnId);
      setCardDropTarget((prev) => prev?.columnId === target?.columnId && prev?.cardId === target?.cardId &&
        prev?.position === target?.position ? prev : target);
    },
    move: (id, columnId, anchor, position) => {
      const destination = boardRef.current.columns.find((column) => column.id === columnId);
      if (!destination) return;
      moveCard(id, columnId, anchor, position);
      announce(`Card moved to ${destination.title}`);
    },
    clear: clearDragState,
  });

  if (error) {
    return (
      <div className="p-6 text-sm text-[var(--color-danger)]" role="alert">
        Could not parse board JSON: {error}
      </div>
    );
  }

  return (
    <div className="flex min-h-full flex-col bg-[var(--color-surface)] text-[var(--color-ink)]" data-testid="board-viewer">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-line)] bg-[var(--color-surface-weak)] px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex border border-[var(--color-line-strong)] bg-[var(--color-surface)]">
            <button
              type="button"
              onClick={() => setView('kanban')}
              aria-pressed={view === 'kanban'}
              data-testid="board-view-kanban"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 font-mono text-[11px] ${
                view === 'kanban'
                  ? 'bg-[var(--color-ink)] text-[var(--color-ink-inverted)]'
                  : 'text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]'
              }`}
            >
              <Columns3 className="h-3.5 w-3.5" aria-hidden="true" />
              Kanban
            </button>
            <button
              type="button"
              onClick={() => setView('list')}
              aria-pressed={view === 'list'}
              data-testid="board-view-list"
              className={`inline-flex items-center gap-1.5 border-l border-[var(--color-line-strong)] px-2.5 py-1 font-mono text-[11px] ${
                view === 'list'
                  ? 'bg-[var(--color-ink)] text-[var(--color-ink-inverted)]'
                  : 'text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]'
              }`}
            >
              <List className="h-3.5 w-3.5" aria-hidden="true" />
              List
            </button>
          </div>

          <input
            type="search"
            aria-label="Filter cards"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter cards…"
            data-testid="board-search"
            className="w-44 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-1 text-xs text-[var(--color-ink)] outline-none focus:border-[var(--color-ink)]"
          />

          <CurioSelect
            aria-label="Filter by assignee"
            value={assigneeFilter}
            onChange={(val) => setAssigneeFilter(val)}
            data-testid="board-assignee-filter"
            options={[
              { value: 'all', label: 'All assignees' },
              { value: 'agents', label: 'Agents (@)' },
              { value: 'people', label: 'People' },
              ...uniqueAssignees.map((a) => ({ value: a, label: a })),
            ]}
          />

          <CurioSelect
            aria-label="Filter by priority"
            value={priorityFilter}
            onChange={(val) => setPriorityFilter(val as 'all' | BoardPriority)}
            data-testid="board-priority-filter"
            options={[
              { value: 'all', label: 'All priorities' },
              { value: 'urgent', label: 'Urgent' },
              { value: 'high', label: 'High' },
              { value: 'medium', label: 'Medium' },
              { value: 'low', label: 'Low' },
            ]}
          />

          <CurioSelect
            aria-label="Filter by type"
            value={typeFilter}
            onChange={(val) => setTypeFilter(val as 'all' | BoardCardType)}
            data-testid="board-type-filter"
            options={[
              { value: 'all', label: 'All types' },
              { value: 'epic', label: 'Epic' },
              { value: 'task', label: 'Task' },
              { value: 'subtask', label: 'Subtask' },
            ]}
          />

          {hasActiveFilters ? (
            <button
              type="button"
              onClick={clearFilters}
              data-testid="board-clear-filters"
              className="border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1 font-mono text-[11px] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
            >
              Clear filters
            </button>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {editable && saveState !== 'idle' ? (
            <span
              role="status"
              aria-live="polite"
              data-testid="board-save-status"
              className="border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-muted)]"
            >
              {saveState === 'saving' ? 'Saving…' : 'Saved'}
            </span>
          ) : null}
          <span className="font-mono text-[11px] text-[var(--color-muted)]">
            {filteredCards.length} / {board.cards.length} cards
          </span>
        </div>
      </div>

      {/* Empty filter state banner for Kanban */}
      {view === 'kanban' && hasActiveFilters && filteredCards.length === 0 && board.cards.length > 0 ? (
        <div
          data-testid="board-empty-filter-state"
          className="flex items-center justify-between gap-2 border-b border-[var(--color-line)] bg-[var(--color-surface-weak)] px-4 py-2 text-xs text-[var(--color-muted)]"
        >
          <span>No cards match the current filters.</span>
          <button
            type="button"
            onClick={clearFilters}
            className="border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
          >
            Clear filters
          </button>
        </div>
      ) : null}

      {/* Kanban View */}
      {view === 'kanban' ? (
        <div className="flex flex-1 gap-3 overflow-x-auto p-4" data-testid="board-kanban-view" data-kanban
          data-touch-dragging={draggingCardId || undefined}>
          {board.columns.map((col, colIndex) => {
            const colCards = cardsByColumn.get(col.id) ?? EMPTY_CARDS;
            const isCardDropCol = dragOverColumnId === col.id && Boolean(draggingCardId);
            const isColBefore = columnDropTarget?.columnId === col.id && columnDropTarget.position === 'before';
            const isColAfter = columnDropTarget?.columnId === col.id && columnDropTarget.position === 'after';
            return (
              <section
                key={col.id}
                data-testid={`board-column-${col.id}`}
                data-drop-column={col.id}
                onDragOver={(e) => {
                  if (!editable) return;
                  if (draggingColumnId && draggingColumnId !== col.id) {
                    e.preventDefault();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const pos: 'before' | 'after' = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                    setColumnDropTarget((prev) =>
                      prev && prev.columnId === col.id && prev.position === pos
                        ? prev
                        : { columnId: col.id, position: pos },
                    );
                    return;
                  }
                  if (draggingCardId) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    setDragOverColumnId((prev) => (prev === col.id ? prev : col.id));
                    // Hovering empty column space clears stale cardDropTarget so drop appends at end (FUNC-15).
                    setCardDropTarget((prev) => (prev === null ? prev : null));
                  }
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setDragOverColumnId((prev) => (prev === col.id ? null : prev));
                    setCardDropTarget((prev) => (prev?.columnId === col.id ? null : prev));
                    setColumnDropTarget((prev) => (prev?.columnId === col.id ? null : prev));
                  }
                }}
                onDrop={(e) => {
                  if (!editable) return;
                  e.preventDefault();
                  const colSource = e.dataTransfer.getData('text/curio-column') || draggingColumnId;
                  if (colSource && colSource !== col.id) {
                    reorderColumn(colSource, col.id, columnDropTarget?.position ?? 'after');
                    clearDragState();
                    return;
                  }
                  const cardId = e.dataTransfer.getData('text/curio-card') || draggingCardId;
                  if (cardId) {
                    const target = cardDropTarget?.columnId === col.id ? cardDropTarget : null;
                    moveCard(cardId, col.id, target?.cardId ?? null, target?.position ?? 'after');
                  }
                  clearDragState();
                }}
                className={`curio-board-column relative flex w-72 shrink-0 flex-col border transition-colors ${
                  draggingColumnId === col.id
                    ? 'border-dashed border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] opacity-50'
                    : isCardDropCol
                      ? 'border-[var(--color-ink)] bg-[var(--color-surface-hover)]'
                      : 'border-[var(--color-line)] bg-[var(--color-surface-weak)]'
                }`}
              >
                {isColBefore ? (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute -left-2 bottom-0 top-0 z-10 w-0.5 bg-[var(--color-ink)]"
                  />
                ) : null}
                {isColAfter ? (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute -right-2 bottom-0 top-0 z-10 w-0.5 bg-[var(--color-ink)]"
                  />
                ) : null}

                <header
                  draggable={editable}
                  onDragStart={(e) => {
                    if (!editable) return;
                    setDraggingColumnId(col.id);
                    e.dataTransfer.setData('text/curio-column', col.id);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragEnd={clearDragState}
                  className={`flex items-center justify-between gap-1 border-b border-[var(--color-line)] px-3 py-2 ${
                    editable ? 'cursor-grab active:cursor-grabbing' : ''
                  }`}
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-xs font-semibold uppercase tracking-wide">
                    {editable ? (
                      <GripVertical className="h-3.5 w-3.5 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
                    ) : null}
                    <span className="truncate">{col.title}</span>
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {editable && board.columns.length > 1 ? (
                      <>
                        <button
                          type="button"
                          aria-label={`Move column ${col.title} left`}
                          disabled={colIndex === 0}
                          onClick={(e) => {
                            e.stopPropagation();
                            const prevCol = board.columns[colIndex - 1];
                            if (prevCol) reorderColumn(col.id, prevCol.id, 'before');
                          }}
                          className="grid h-5 w-5 place-items-center border border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-muted)] hover:text-[var(--color-ink)] disabled:opacity-30"
                        >
                          <ArrowLeft className="h-3 w-3" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Move column ${col.title} right`}
                          disabled={colIndex === board.columns.length - 1}
                          onClick={(e) => {
                            e.stopPropagation();
                            const nextCol = board.columns[colIndex + 1];
                            if (nextCol) reorderColumn(col.id, nextCol.id, 'after');
                          }}
                          className="grid h-5 w-5 place-items-center border border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-muted)] hover:text-[var(--color-ink)] disabled:opacity-30"
                        >
                          <ArrowRight className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </>
                    ) : null}
                    <span className="border border-[var(--color-line)] bg-[var(--color-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-muted)]">
                      {colCards.length}
                    </span>
                  </div>
                </header>

                <div className="flex flex-1 flex-col gap-2 p-2">
                  {colCards.map((card) => {
                    const cardComments = commentsByCard.get(card.id) ?? EMPTY_COMMENTS;
                    const parentCard = card.parent_id ? cardById.get(card.parent_id) : undefined;
                    const childCount = (childrenByParent.get(card.id) ?? EMPTY_CARDS).length;
                    const isDragging = draggingCardId === card.id;
                    const dropPosition =
                      !isDragging &&
                      cardDropTarget?.columnId === col.id &&
                      cardDropTarget.cardId === card.id
                        ? cardDropTarget.position
                        : null;
                    return (
                      <KanbanCardItem
                        key={card.id}
                        colId={col.id}
                        card={card}
                        editable={editable}
                        parentTitle={parentCard?.title}
                        childCount={childCount}
                        commentCount={cardComments.length}
                        isDragging={isDragging}
                        dropPosition={dropPosition}
                        onSelect={setSelectedCardId}
                        onKeyMove={handleCardKeyMove}
                        onGripDown={dragGrip}
                        onDragStart={handleCardDragStart}
                        onDragOver={handleCardDragOver}
                        onDrop={handleCardDrop}
                        onDragEnd={clearDragState}
                      />
                    );
                  })}

                  {isCardDropCol && colCards.length === 0 ? (
                    <div
                      data-testid={`board-drop-empty-${col.id}`}
                      className="border border-dashed border-[var(--color-ink)] bg-[var(--color-surface)] px-3 py-4 text-center font-mono text-[11px] text-[var(--color-muted)]"
                    >
                      Drop card here
                    </div>
                  ) : null}

                  {editable ? (
                    addingColumnId === col.id ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          addCard(col.id);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            e.stopPropagation();
                            cancelAddingCard();
                          }
                        }}
                        className="space-y-1.5 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-2"
                      >
                        <input
                          type="text"
                          aria-label="New card title"
                          maxLength={MAX_TITLE_LENGTH}
                          value={newCardTitle}
                          onChange={(e) => setNewCardTitle(e.target.value)}
                          placeholder="Card title…"
                          autoFocus
                          data-testid={`board-new-card-title-${col.id}`}
                          className="w-full border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-1 text-xs outline-none focus:border-[var(--color-ink)]"
                        />
                        <div className="flex gap-1.5">
                          <CurioSelect
                            aria-label="Card type"
                            value={newCardType}
                            onChange={(val) => setNewCardType(val as BoardCardType)}
                            data-testid={`board-new-card-type-${col.id}`}
                            options={[
                              { value: 'task', label: 'Task' },
                              { value: 'epic', label: 'Epic' },
                              { value: 'subtask', label: 'Subtask' },
                            ]}
                            className="font-mono"
                          />
                          <input
                            type="text"
                            aria-label="New card assignee"
                            maxLength={MAX_ASSIGNEE_LENGTH}
                            value={newCardAssignee}
                            onChange={(e) => setNewCardAssignee(e.target.value)}
                            placeholder="Assignee (@pi-sec or email)"
                            data-testid={`board-new-card-assignee-${col.id}`}
                            className="min-w-0 flex-1 border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-1 font-mono text-xs outline-none focus:border-[var(--color-ink)]"
                          />
                        </div>
                        <div className="flex gap-1.5">
                          <CurioSelect
                            aria-label="New card priority"
                            value={newCardPriority}
                            onChange={(val) => setNewCardPriority(val as '' | BoardPriority)}
                            data-testid={`board-new-card-priority-${col.id}`}
                            options={[
                              { value: '', label: 'None' },
                              { value: 'urgent', label: 'Urgent' },
                              { value: 'high', label: 'High' },
                              { value: 'medium', label: 'Medium' },
                              { value: 'low', label: 'Low' },
                            ]}
                            className="shrink-0 font-mono"
                          />
                          <input
                            type="text"
                            aria-label="New card tags"
                            value={newCardTags}
                            onChange={(e) => setNewCardTags(e.target.value)}
                            placeholder="Tags (e.g. security, docs)"
                            data-testid={`board-new-card-tags-${col.id}`}
                            className="min-w-0 flex-1 border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-1 font-mono text-xs outline-none focus:border-[var(--color-ink)]"
                          />
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="submit"
                            disabled={atCardLimit || !newCardTitle.trim()}
                            className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 py-1 text-xs text-[var(--color-ink-inverted)] disabled:opacity-50"
                          >
                            Add
                          </button>
                          <button
                            type="button"
                            onClick={cancelAddingCard}
                            className="border border-[var(--color-line)] px-2 py-1 text-xs"
                          >
                            Cancel
                          </button>
                        </div>
                      </form>
                    ) : (
                      <button
                        type="button"
                        disabled={atCardLimit}
                        title={atCardLimit ? `Board card limit (${MAX_CARDS}) reached` : undefined}
                        onClick={() => startAddingInColumn(col.id)}
                        data-testid={`board-add-card-${col.id}`}
                        className="mt-1 inline-flex items-center gap-1 border border-dashed border-[var(--color-line-strong)] px-2.5 py-1.5 text-xs text-[var(--color-muted)] hover:border-[var(--color-ink)] hover:text-[var(--color-ink)] disabled:opacity-40"
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        {atCardLimit ? `Card limit (${MAX_CARDS})` : 'Add card'}
                      </button>
                    )
                  ) : null}
                </div>
              </section>
            );
          })}

          {unassignedCards.length > 0 ? (
            <section
              data-testid="board-column-__unassigned__"
              className="flex w-72 shrink-0 flex-col border border-dashed border-[var(--color-warning)] bg-[var(--color-surface-weak)]"
            >
              <header className="flex items-center justify-between border-b border-[var(--color-line)] px-3 py-2">
                <span className="font-mono text-xs font-semibold uppercase tracking-wide text-[var(--color-warning)]">
                  Unassigned column
                </span>
                <span className="border border-[var(--color-line)] bg-[var(--color-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-muted)]">
                  {unassignedCards.length}
                </span>
              </header>
              <div className="flex flex-1 flex-col gap-2 p-2">
                {unassignedCards.map((card) => {
                  const cardComments = commentsByCard.get(card.id) ?? EMPTY_COMMENTS;
                  const parentCard = card.parent_id ? cardById.get(card.parent_id) : undefined;
                  const childCount = (childrenByParent.get(card.id) ?? EMPTY_CARDS).length;
                  return (
                    <KanbanCardItem
                      key={card.id}
                      colId={card.column_id}
                      card={card}
                      editable={editable}
                      parentTitle={parentCard?.title}
                      childCount={childCount}
                      commentCount={cardComments.length}
                      isDragging={draggingCardId === card.id}
                      dropPosition={null}
                      onSelect={setSelectedCardId}
                      onKeyMove={handleCardKeyMove}
                      onGripDown={dragGrip}
                      onDragStart={handleCardDragStart}
                      onDragOver={handleCardDragOver}
                      onDrop={handleCardDrop}
                      onDragEnd={clearDragState}
                    />
                  );
                })}
              </div>
            </section>
          ) : null}
        </div>
      ) : (
        /* List View */
        <div className="flex-1 overflow-auto p-4" data-testid="board-list-view">
          <table className="w-full border-collapse border border-[var(--color-line)] text-left text-xs">
            <thead className="border-b border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] font-mono uppercase tracking-wide text-[var(--color-muted)]">
              <tr>
                <th className="px-3 py-2">Type</th>
                <th className="px-3 py-2">Card</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Assignee</th>
                <th className="px-3 py-2">Priority</th>
                <th className="px-3 py-2">Tags</th>
                <th className="px-3 py-2">Comments</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-line)]">
              {filteredCards.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-6 text-center text-[var(--color-muted)]">
                    <span>No matching cards.</span>
                    {hasActiveFilters ? (
                      <button
                        type="button"
                        onClick={clearFilters}
                        className="ml-2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
                      >
                        Clear filters
                      </button>
                    ) : null}
                  </td>
                </tr>
              ) : (
                filteredCards.map((card) => {
                  const colTitle = columnById.get(card.column_id)?.title ?? `Unassigned (${card.column_id})`;
                  const agent = isAgentAssignee(card.assignee);
                  const count = (commentsByCard.get(card.id) ?? EMPTY_COMMENTS).length;
                  const typeMeta = TYPE_STYLES[cardTypeOf(card)];
                  const parentCard = card.parent_id ? cardById.get(card.parent_id) : undefined;
                  return (
                    <tr
                      key={card.id}
                      onClick={() => setSelectedCardId(card.id)}
                      data-testid={`board-list-row-${card.id}`}
                      className="cursor-pointer hover:bg-[var(--color-surface-hover)]"
                    >
                      <td className="px-3 py-2">
                        <span className={`border px-1 py-0.5 font-mono text-[10px] uppercase ${typeMeta.className}`}>
                          {typeMeta.label}
                        </span>
                      </td>
                      <td className="px-3 py-2 font-medium text-[var(--color-ink)]">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedCardId(card.id);
                          }}
                          className="text-left font-medium text-[var(--color-ink)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]"
                        >
                          {card.title}
                        </button>
                        {parentCard ? (
                          <span className="ml-2 font-mono text-[11px] font-normal text-[var(--color-muted)]">
                            ↳ {parentCard.title}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3 py-2 font-mono">{colTitle}</td>
                      <td className="px-3 py-2">
                        {card.assignee ? (
                          <span
                            className={`inline-flex items-center gap-1 border px-1.5 py-0.5 font-mono ${
                              agent
                                ? 'border-[var(--color-info)] bg-[var(--color-info-soft)] text-[var(--color-info)]'
                                : 'border-[var(--color-line)] bg-[var(--color-surface-weak)] text-[var(--color-ink-soft)]'
                            }`}
                          >
                            {agent ? <Bot className="h-3 w-3" aria-hidden="true" /> : <User className="h-3 w-3" aria-hidden="true" />}
                            {card.assignee}
                          </span>
                        ) : (
                          <span className="text-[var(--color-muted)]">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {card.priority ? (
                          <span className={`border px-1.5 py-0.5 font-mono uppercase ${PRIORITY_STYLES[card.priority]}`}>
                            {card.priority}
                          </span>
                        ) : (
                          <span className="text-[var(--color-muted)]">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 font-mono text-[var(--color-muted)]">
                        {(card.tags ?? []).map((t) => `#${t}`).join(' ') || '—'}
                      </td>
                      <td className="px-3 py-2 font-mono text-[var(--color-muted)]">{count}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Card Detail Drawer — keyed by selectedCard.id so all local state resets cleanly on card switch (FUNC-5) */}
      {selectedCard ? (
        <CardDetailDrawer
          key={selectedCard.id}
          slug={slug}
          card={selectedCard}
          allCards={board.cards}
          cardById={cardById}
          childrenByParent={childrenByParent}
          childCards={childrenByParent.get(selectedCard.id) ?? EMPTY_CARDS}
          columns={board.columns}
          columnById={columnById}
          connectedAgents={connectedAgents}
          agentProgress={agentProgress}
          atCardLimit={atCardLimit}
          editable={editable}
          canComment={canComment}
          canReact={canReact}
          canCancelAnyRun={canCancelAnyRun}
          currentUserEmail={currentUserEmail}
          cardComments={commentsByCard.get(selectedCard.id) ?? EMPTY_COMMENTS}
          onSelectCard={(id) => setSelectedCardId(id)}
          onAddChild={(title, assignee) => addChildCard(selectedCard, title, assignee)}
          onClose={() => setSelectedCardId(null)}
          onUpdate={updateCard}
          onDelete={() => deleteCard(selectedCard.id)}
          onCommentPosted={onCommentPosted}
        />
      ) : null}
    </div>
  );
}

interface KanbanCardItemProps {
  colId: string;
  card: BoardCard;
  editable: boolean;
  parentTitle: string | undefined;
  childCount: number;
  commentCount: number;
  isDragging: boolean;
  dropPosition: 'before' | 'after' | null;
  onSelect: (cardId: string) => void;
  onKeyMove: (e: React.KeyboardEvent, card: BoardCard) => void;
  onGripDown: ReturnType<typeof useBoardDrag>;
  onDragStart: (cardId: string, e: React.DragEvent) => void;
  onDragOver: (colId: string, cardId: string, e: React.DragEvent<HTMLElement>) => void;
  onDrop: (colId: string, cardId: string, e: React.DragEvent) => void;
  onDragEnd: () => void;
}

const KanbanCardItem = memo(function KanbanCardItem({
  colId,
  card,
  editable,
  parentTitle,
  childCount,
  commentCount,
  isDragging,
  dropPosition,
  onSelect,
  onKeyMove,
  onGripDown,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: KanbanCardItemProps) {
  const agent = isAgentAssignee(card.assignee);
  const cType = cardTypeOf(card);
  const typeMeta = TYPE_STYLES[cType];

  return (
    <div className="relative" style={{ contentVisibility: 'auto' }}>
      {dropPosition === 'before' ? <DropInsertionLine /> : null}
      <article
        draggable={editable}
        tabIndex={0}
        onKeyDown={(e) => onKeyMove(e, card)}
        onDragStart={(e) => onDragStart(card.id, e)}
        onDragOver={(e) => onDragOver(colId, card.id, e)}
        onDrop={(e) => onDrop(colId, card.id, e)}
        onDragEnd={onDragEnd}
        onClick={() => onSelect(card.id)}
        data-testid={`board-card-${card.id}`}
        data-drop-card={card.id}
        className={`group border p-3 text-sm transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] ${
          editable ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'
        } ${
          isDragging
            ? 'border-dashed border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] opacity-40'
            : 'border-[var(--color-line)] bg-[var(--color-surface)] hover:border-[var(--color-line-strong)]'
        }`}
      >
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[10px]">
          {editable ? (
            <>
              <GripVertical className="mouse-grip h-3 w-3 shrink-0 text-[var(--color-muted)] opacity-40 transition-opacity group-hover:opacity-100" aria-hidden="true" />
              <button
                type="button"
                className="touch-drag-grip"
                aria-label={`Move ${card.title}: drag or tap to change status`}
                onPointerDown={(event) => onGripDown(event, card.id)}
                onContextMenu={(event) => event.preventDefault()}
                onClick={(event) => {
                  if (event.detail && event.currentTarget.dataset.dragged) event.stopPropagation();
                }}
              >
                <GripVertical className="h-5 w-5" aria-hidden="true" />
              </button>
            </>
          ) : null}
          <span className={`border px-1 py-0.5 font-mono uppercase ${typeMeta.className}`}>
            {typeMeta.label}
          </span>
          {parentTitle ? (
            <span className="inline-flex max-w-[10rem] items-center gap-0.5 truncate font-mono text-[var(--color-muted)]">
              <CornerDownRight className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              {parentTitle}
            </span>
          ) : null}
          {childCount > 0 ? (
            <span className="ml-auto font-mono text-[var(--color-muted)]">
              {childCount}{' '}
              {cType === 'epic'
                ? childCount === 1
                  ? 'task'
                  : 'tasks'
                : childCount === 1
                  ? 'subtask'
                  : 'subtasks'}
            </span>
          ) : null}
        </div>
        <p className="font-medium leading-snug text-[var(--color-ink)]">{card.title}</p>
        {card.description ? (
          <p className="mt-1 line-clamp-2 text-xs text-[var(--color-muted)]">{card.description}</p>
        ) : null}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
          {card.assignee ? (
            <span
              className={`inline-flex items-center gap-1 border px-1.5 py-0.5 font-mono ${
                agent
                  ? 'border-[var(--color-info)] bg-[var(--color-info-soft)] text-[var(--color-info)]'
                  : 'border-[var(--color-line)] bg-[var(--color-surface-weak)] text-[var(--color-ink-soft)]'
              }`}
            >
              {agent ? <Bot className="h-3 w-3" aria-hidden="true" /> : <User className="h-3 w-3" aria-hidden="true" />}
              {card.assignee}
            </span>
          ) : null}
          {card.priority ? (
            <span className={`border px-1.5 py-0.5 font-mono uppercase ${PRIORITY_STYLES[card.priority]}`}>
              {card.priority}
            </span>
          ) : null}
          {(card.tags ?? []).slice(0, 3).map((tag) => (
            <span
              key={tag}
              className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-1.5 py-0.5 font-mono text-[var(--color-muted)]"
            >
              #{tag}
            </span>
          ))}
          {commentCount > 0 ? (
            <span className="ml-auto inline-flex items-center gap-1 font-mono text-[var(--color-muted)]">
              <MessageSquare className="h-3 w-3" aria-hidden="true" />
              {commentCount}
            </span>
          ) : null}
        </div>
      </article>
      {dropPosition === 'after' ? <DropInsertionLine /> : null}
    </div>
  );
});

function CardDetailDrawer({
  slug,
  card,
  allCards,
  cardById,
  childrenByParent,
  childCards,
  columns,
  columnById,
  connectedAgents,
  agentProgress,
  atCardLimit,
  editable,
  canComment,
  canReact,
  canCancelAnyRun,
  currentUserEmail,
  cardComments,
  onSelectCard,
  onAddChild,
  onClose,
  onUpdate,
  onDelete,
  onCommentPosted,
}: {
  slug?: string;
  card: BoardCard;
  allCards: BoardCard[];
  cardById: Map<string, BoardCard>;
  childrenByParent: Map<string, BoardCard[]>;
  childCards: BoardCard[];
  columns: BoardColumn[];
  columnById: Map<string, BoardColumn>;
  connectedAgents: ConnectedAgentView[] | undefined;
  agentProgress: AgentRunLiveView[];
  atCardLimit: boolean;
  editable: boolean;
  canComment: boolean;
  canReact: boolean;
  canCancelAnyRun: boolean;
  currentUserEmail?: string | null | undefined;
  cardComments: CommentView[];
  onSelectCard: (cardId: string) => void;
  onAddChild: (title: string, assignee?: string) => void;
  onClose: () => void;
  onUpdate: (next: BoardCard) => void;
  onDelete: () => void;
  onCommentPosted?: () => void;
}) {
  // Local buffered text fields prevent per-keystroke full-board serialization (PERF-1, FUNC-12).
  const [titleDraft, setTitleDraft] = useState(card.title);
  const [linkCopied, setLinkCopied] = useState(false);
  const linkCopiedTimerRef = useRef<number | null>(null);

  // Every card has a stable URL (`?card=<id>`); copy it so the card can be linked from elsewhere.
  const copyCardLink = async (): Promise<void> => {
    const url = new URL(window.location.href);
    url.searchParams.set(BOARD_CARD_PARAM, card.id);
    try {
      await navigator.clipboard.writeText(url.toString());
      // A re-click restarts the "Copied" window; the previous timer is cleared so it cannot
      // hide the newer confirmation early.
      if (linkCopiedTimerRef.current !== null) window.clearTimeout(linkCopiedTimerRef.current);
      setLinkCopied(true);
      linkCopiedTimerRef.current = window.setTimeout(() => {
        linkCopiedTimerRef.current = null;
        setLinkCopied(false);
      }, 1500);
    } catch {
      /* Clipboard unavailable (permissions): the address bar already shows the link. */
    }
  };
  useEffect(
    () => () => {
      if (linkCopiedTimerRef.current !== null) window.clearTimeout(linkCopiedTimerRef.current);
    },
    [],
  );
  const [descriptionDraft, setDescriptionDraft] = useState(card.description ?? '');
  const [assigneeDraft, setAssigneeDraft] = useState(card.assignee ?? '');
  const [titleError, setTitleError] = useState<string | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [replyingToId, setReplyingToId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState('');
  const [posting, setPosting] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [newLink, setNewLink] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  const [validatingLink, setValidatingLink] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [newTag, setNewTag] = useState('');
  const [tagError, setTagError] = useState<string | null>(null);
  const [newChildTitle, setNewChildTitle] = useState('');

  const cardRef = useRef(card);
  cardRef.current = card;
  const draftsRef = useRef({ title: titleDraft, description: descriptionDraft, assignee: assigneeDraft });
  draftsRef.current = { title: titleDraft, description: descriptionDraft, assignee: assigneeDraft };
  const [editing, setEditing] = useState(false);
  // True while the title/assignee/description drafts differ from the saved card. Derived from
  // the drafts rather than set on every keystroke, so reverting a field clears it and a metadata
  // edit that carries the drafts along (type, status, tags…) settles it on the next render.
  const dirty = useMemo(
    () =>
      titleDraft.trim() !== card.title ||
      descriptionDraft !== (card.description ?? '') ||
      assigneeDraft.trim() !== (card.assignee ?? ''),
    [titleDraft, descriptionDraft, assigneeDraft, card.title, card.description, card.assignee],
  );
  // Mirrored for the event handlers and the prop-sync effect below, which run between renders.
  const dirtyTextRef = useRef(dirty);
  dirtyTextRef.current = dirty;
  const deletedRef = useRef(false);

  // Sync external prop updates into buffered inputs only when the user isn't actively editing.
  useEffect(() => {
    if (dirtyTextRef.current) return;
    setTitleDraft(card.title);
    setDescriptionDraft(card.description ?? '');
    setAssigneeDraft(card.assignee ?? '');
    setTitleError(null);
  }, [card.title, card.description, card.assignee]);

  // Text edits (title, assignee, description) are explicit: they live in drafts while the
  // card is in Edit mode and are committed by Save (one artifact version), never per keystroke.
  // Returns false only when a pending draft fails validation (empty title). Nothing pending is
  // "nothing to save" and returns true, so closing, switching cards, or pressing Enter in an
  // unchanged title all go through.
  const saveTextDrafts = useCallback((): boolean => {
    if (!editable || deletedRef.current || !dirtyTextRef.current) return true;
    const current = cardRef.current;
    const drafts = draftsRef.current;
    const trimmedTitle = drafts.title.trim();
    const nextDescription = drafts.description;
    const nextAssignee = drafts.assignee.trim() || null;

    if (!trimmedTitle) {
      setTitleError('Title cannot be empty.');
      return false;
    }
    setTitleError(null);

    const changed =
      trimmedTitle !== current.title ||
      nextDescription !== (current.description ?? '') ||
      nextAssignee !== (current.assignee ?? null);

    dirtyTextRef.current = false;
    if (changed) {
      onUpdate({
        ...current,
        title: trimmedTitle,
        description: nextDescription,
        assignee: nextAssignee,
      });
    }
    return true;
  }, [editable, onUpdate]);

  const beginEdit = useCallback(() => {
    if (!editable) return;
    const current = cardRef.current;
    setTitleDraft(current.title);
    setDescriptionDraft(current.description ?? '');
    setAssigneeDraft(current.assignee ?? '');
    setTitleError(null);
    setEditing(true);
  }, [editable]);

  const cancelEdit = useCallback(() => {
    const current = cardRef.current;
    setTitleDraft(current.title);
    setDescriptionDraft(current.description ?? '');
    setAssigneeDraft(current.assignee ?? '');
    setTitleError(null);
    dirtyTextRef.current = false;
    setEditing(false);
  }, []);

  // Merge any pending local text drafts before committing non-text metadata edits.
  const commitWithDrafts = useCallback(
    (patch: Partial<BoardCard>) => {
      const current = cardRef.current;
      const drafts = draftsRef.current;
      const trimmedTitle = drafts.title.trim();
      const merged: BoardCard = {
        ...current,
        title: trimmedTitle || current.title,
        description: drafts.description,
        assignee: drafts.assignee.trim() || null,
        ...patch,
      };
      if (patch.assignee !== undefined) {
        setAssigneeDraft(patch.assignee ?? '');
      }
      // Metadata edits commit immediately and carry any in-progress text drafts along in the
      // same version, so nothing typed so far is lost.
      onUpdate(merged);
    },
    [onUpdate],
  );

  // Closing or switching cards with unsaved text commits it once rather than dropping it. A
  // draft that fails validation (empty title) keeps the drawer open on this card with the inline
  // error instead of silently discarding the edit.
  const handleClose = useCallback(() => {
    if (!saveTextDrafts()) return;
    onClose();
  }, [saveTextDrafts, onClose]);

  const handleSelectCard = useCallback(
    (cardId: string) => {
      if (!saveTextDrafts()) return;
      onSelectCard(cardId);
    },
    [saveTextDrafts, onSelectCard],
  );

  const handleDelete = useCallback(() => {
    deletedRef.current = true;
    onDelete();
  }, [onDelete]);

  // Cancelling an agent run is the 🚫 reaction (HL-2), allowed for the artifact's owners/editors
  // or the author of the comment that started it. It is add-only with a per-comment in-flight
  // guard: a double click can neither toggle the reaction back off nor send a second request.
  const [cancellingComments, setCancellingComments] = useState<ReadonlySet<string>>(() => new Set());
  const canCancelComment = useCallback(
    (comment: CommentView): boolean =>
      canCancelRun({
        canReact,
        canCancelAnyRun,
        isOwnComment: isCommentAuthor(comment, currentUserEmail),
      }),
    [canReact, canCancelAnyRun, currentUserEmail],
  );
  const cancelRun = async (comment: CommentView): Promise<void> => {
    if (!slug || cancellingComments.has(comment.id)) return;
    setCancellingComments((current) => new Set(current).add(comment.id));
    setCommentError(null);
    try {
      await api.react(slug, comment.id, CANCEL_RUN_EMOJI);
      onCommentPosted?.();
    } catch (err) {
      setCommentError(err instanceof ApiError ? err.message : 'Could not cancel the run.');
    } finally {
      setCancellingComments((current) => {
        const next = new Set(current);
        next.delete(comment.id);
        return next;
      });
    }
  };
  // Asking for a failed or cancelled run again has the same permission as cancelling one, and is
  // guarded per comment the same way so a double click never queues the run twice.
  const [retryingComments, setRetryingComments] = useState<ReadonlySet<string>>(() => new Set());
  const retryRun = async (comment: CommentView): Promise<void> => {
    if (!slug || retryingComments.has(comment.id)) return;
    setRetryingComments((current) => new Set(current).add(comment.id));
    setCommentError(null);
    try {
      await api.retryCommentAgentRun(slug, comment.id);
      onCommentPosted?.();
    } catch (err) {
      setCommentError(err instanceof ApiError ? err.message : 'Could not retry the run.');
    } finally {
      setRetryingComments((current) => {
        const next = new Set(current);
        next.delete(comment.id);
        return next;
      });
    }
  };

  const cType = cardTypeOf(card);
  const parentCard = card.parent_id ? cardById.get(card.parent_id) : undefined;

  // Exclude all descendants of this card from eligible parents to prevent hierarchy cycles (FUNC-6).
  const descendantIds = useMemo(() => {
    const visited = new Set<string>();
    const stack = [...(childrenByParent.get(card.id) ?? EMPTY_CARDS)];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (visited.has(next.id)) continue;
      visited.add(next.id);
      const kids = childrenByParent.get(next.id);
      if (kids) stack.push(...kids);
    }
    return visited;
  }, [childrenByParent, card.id]);

  const eligibleParents = useMemo(() => {
    if (cType === 'epic') return EMPTY_CARDS;
    return allCards.filter((other) => {
      if (other.id === card.id || descendantIds.has(other.id)) return false;
      const otherType = cardTypeOf(other);
      if (cType === 'task') return otherType === 'epic';
      return otherType === 'task' || otherType === 'epic';
    });
  }, [allCards, card.id, cType, descendantIds]);

  const progressByCommentId = useMemo(() => {
    const map = new Map<string, AgentRunLiveView[]>();
    for (const entry of agentProgress) {
      const list = map.get(entry.comment_id) ?? [];
      list.push(entry);
      map.set(entry.comment_id, list);
    }
    return map;
  }, [agentProgress]);

  // Only runs attached to this card's comments drive the elapsed tick, so the drawer's 1s
  // interval is active while any card comment has live progress and idle otherwise.
  const cardProgress = useMemo(
    () => agentProgress.filter((entry) => cardComments.some((comment) => comment.id === entry.comment_id)),
    [agentProgress, cardComments],
  );
  const nowFor = useAgentRunNow(cardProgress);

  // Group card comments into root threads + nested replies for true back-and-forth with agents.
  const commentThreads = useMemo(() => {
    const byId = new Map<string, CommentView>();
    for (const c of cardComments) byId.set(c.id, c);
    const rootOf = (c: CommentView): string => {
      let cur = c;
      const seen = new Set<string>();
      while (cur.parent_id && byId.has(cur.parent_id) && !seen.has(cur.id)) {
        seen.add(cur.id);
        cur = byId.get(cur.parent_id)!;
      }
      return cur.id;
    };
    const roots: CommentView[] = [];
    const replies = new Map<string, CommentView[]>();
    for (const c of cardComments) {
      if (!c.parent_id || !byId.has(c.parent_id)) {
        roots.push(c);
      } else {
        const rid = rootOf(c);
        const list = replies.get(rid) ?? [];
        list.push(c);
        replies.set(rid, list);
      }
    }
    return { roots, replies };
  }, [cardComments]);

  const postCardComment = async (body: string, sendToAgent: boolean, parentId?: string) => {
    if (!slug || !body.trim()) return;
    setPosting(true);
    setCommentError(null);
    const activeTitle = draftsRef.current.title.trim() || card.title;
    try {
      await api.addComment(slug, body.trim().slice(0, MAX_COMMENT_LENGTH), parentId, {
        // Always include board_card anchor on both root comments and threaded replies (FUNC-10).
        anchor: { kind: 'board_card', cardId: card.id, cardTitle: activeTitle },
        ...(sendToAgent ? { send_to_agent: true } : {}),
      });
      if (parentId) {
        setReplyBody('');
        setReplyingToId(null);
      } else {
        setCommentBody('');
      }
      onCommentPosted?.();
    } catch (err) {
      setCommentError(err instanceof ApiError ? err.message : 'Could not post comment.');
    } finally {
      setPosting(false);
    }
  };

  const sendCardToAgent = () => {
    saveTextDrafts();
    const handle = dispatchHandleFor(draftsRef.current.assignee.trim() || card.assignee);
    const activeTitle = draftsRef.current.title.trim() || card.title;
    const rawDesc = draftsRef.current.description.trim();
    // Truncate long descriptions so the composed comment never exceeds the 10,000-char API limit (FUNC-12).
    const maxDescChars = 8000;
    const desc = rawDesc.length > maxDescChars ? `${rawDesc.slice(0, maxDescChars)}…` : rawDesc;
    const prompt = `${handle} Please work on card "${activeTitle}"${desc ? ` — ${desc}` : ''}. When done, link any artifact you create, move the card to In Review, and reply here.`;
    void postCardComment(prompt.slice(0, MAX_COMMENT_LENGTH), true);
  };

  const handleAddTag = () => {
    const normalized = newTag.trim().replace(/^#+/, '').toLowerCase();
    if (!normalized) return;
    if (normalized.length > MAX_TAG_LENGTH) {
      setTagError(`Tags must be at most ${MAX_TAG_LENGTH} characters.`);
      return;
    }
    const existing = card.tags ?? [];
    if (existing.length >= MAX_TAGS) {
      setTagError(`At most ${MAX_TAGS} tags per card.`);
      return;
    }
    if (existing.includes(normalized)) {
      setTagError('Tag already added.');
      return;
    }
    setTagError(null);
    commitWithDrafts({ tags: [...existing, normalized] });
    setNewTag('');
  };

  const handleAddLink = async () => {
    if (validatingLink) return;
    const existing = card.links ?? [];
    if (existing.length >= MAX_LINKS) {
      setLinkError(`At most ${MAX_LINKS} links per card.`);
      return;
    }
    const validated = validateBoardLink(newLink);
    if (!validated.ok) {
      setLinkError(validated.error);
      return;
    }
    if (existing.includes(validated.normalized)) {
      setLinkError('That link is already attached to this card.');
      return;
    }
    if (validated.slug) {
      setValidatingLink(true);
      setLinkError(null);
      try {
        await api.getArtifact(validated.slug);
      } catch {
        if (!mountedRef.current) return;
        setLinkError('Artifact not found or you do not have access to it.');
        setValidatingLink(false);
        return;
      }
      if (!mountedRef.current) return;
      setValidatingLink(false);
    }
    setLinkError(null);
    const latestExisting = cardRef.current.links ?? [];
    if (latestExisting.includes(validated.normalized)) {
      setLinkError('That link is already attached to this card.');
      return;
    }
    commitWithDrafts({ links: [...latestExisting, validated.normalized] });
    setNewLink('');
  };

  const handleTypeChange = (nextType: BoardCardType) => {
    let nextParentId: string | null = card.parent_id ?? null;
    if (nextType === 'epic') {
      nextParentId = null;
    } else if (nextParentId) {
      const parent = cardById.get(nextParentId);
      if (!parent || descendantIds.has(parent.id)) {
        nextParentId = null;
      } else if (nextType === 'task' && cardTypeOf(parent) !== 'epic') {
        nextParentId = null;
      } else if (nextType === 'subtask' && cardTypeOf(parent) === 'subtask') {
        nextParentId = null;
      }
    }
    commitWithDrafts({ type: nextType, parent_id: nextParentId });
  };

  const drawerContentRef = useRef<HTMLDivElement | null>(null);
  const activeAssignee = assigneeDraft.trim() || card.assignee;
  const dispatchHandle = dispatchHandleFor(activeAssignee);
  // Advisory only, never a reason to disable posting: an offline `@mention` in a composer, or an
  // assignee that is offline, or nothing online to answer a generic "Send to agent".
  const dispatchNotice = offlineAgentNotice(dispatchHandle, connectedAgents);
  const commentNotice = offlineAgentNotice(commentBody, connectedAgents);
  const replyNotice = offlineAgentNotice(replyBody, connectedAgents);

  return (
    <Dialog.Root
      open={true}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/35" />
        <Dialog.Content
          ref={drawerContentRef}
          tabIndex={-1}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            drawerContentRef.current?.focus();
          }}
          onEscapeKeyDown={(e) => {
            // Escape while editing discards the drafts; it must never save them or close the
            // drawer. Radix only dismisses when the event is left un-prevented.
            if (editing) {
              e.preventDefault();
              cancelEdit();
            }
          }}
          data-testid="board-card-drawer"
          className="curio-overlay-shadow fixed right-0 top-0 z-50 flex h-full w-[min(32rem,100vw)] flex-col border-l border-[var(--color-line-strong)] bg-[var(--color-surface)] text-sm text-[var(--color-ink)] outline-none"
        >
          <div className="flex items-start justify-between gap-3 border-b border-[var(--color-line)] p-4">
            <div className="min-w-0 flex-1">
              {editable && editing ? (
                <>
                  <Dialog.Title className="sr-only">{titleDraft.trim() || card.title || 'Card details'}</Dialog.Title>
                  <input
                    type="text"
                    aria-label="Card title"
                    autoFocus
                    maxLength={MAX_TITLE_LENGTH}
                    value={titleDraft}
                    onChange={(e) => {
                      const next = e.target.value;
                      setTitleDraft(next);
                      if (next.trim().length === 0) {
                        setTitleError('Title cannot be empty.');
                      } else {
                        setTitleError(null);
                      }
                    }}
                    onKeyDown={(e) => {
                      // Enter saves and leaves Edit mode; an unchanged title simply leaves it too.
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        if (saveTextDrafts()) setEditing(false);
                      }
                    }}
                    data-testid="board-card-title-input"
                    className="w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1 text-base font-semibold"
                  />
                  {titleError ? (
                    <p className="mt-1 text-xs text-[var(--color-danger)]" role="alert">
                      {titleError}
                    </p>
                  ) : null}
                </>
              ) : editable ? (
                <Dialog.Title asChild>
                  <button
                    type="button"
                    onClick={beginEdit}
                    title="Edit this card (title, assignee, description)"
                    data-testid="board-card-title-button"
                    className="block w-full truncate border border-transparent px-1 py-0.5 text-left text-base font-semibold text-[var(--color-ink)] hover:border-[var(--color-line-strong)] hover:bg-[var(--color-surface-weak)]"
                  >
                    {titleDraft.trim() || card.title}
                  </button>
                </Dialog.Title>
              ) : (
                <Dialog.Title className="text-base font-semibold">{card.title}</Dialog.Title>
              )}
              <Dialog.Description className="mt-0.5 font-mono text-[11px] text-[var(--color-muted)]">
                {card.id}
              </Dialog.Description>
            </div>
            {editable ? (
              editing ? (
                <div className="flex items-center gap-1" data-testid="board-card-edit-actions">
                  {dirty ? (
                    <span className="font-mono text-[11px] text-[var(--color-warning)]" data-testid="board-card-unsaved">
                      Unsaved changes
                    </span>
                  ) : null}
                  <button
                    type="button"
                    onClick={cancelEdit}
                    data-testid="board-card-cancel"
                    className="h-8 border border-[var(--color-line)] px-2 font-mono text-[11px] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (saveTextDrafts()) setEditing(false);
                    }}
                    disabled={!dirty || titleDraft.trim().length === 0}
                    data-testid="board-card-save"
                    className="h-8 border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 font-mono text-[11px] text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:cursor-default disabled:border-[var(--color-line)] disabled:bg-[var(--color-surface-weak)] disabled:text-[var(--color-muted)]"
                  >
                    Save
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={beginEdit}
                  data-testid="board-card-edit"
                  className="grid h-8 place-items-center border border-[var(--color-line)] px-2 font-mono text-[11px] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
                >
                  Edit
                </button>
              )
            ) : null}
            <button
              type="button"
              onClick={() => void copyCardLink()}
              data-testid="board-card-copy-link"
              aria-label={linkCopied ? 'Link copied' : 'Copy link to this card'}
              title="Copy link to this card"
              className="grid h-8 min-w-8 place-items-center gap-1 border border-[var(--color-line)] px-2 font-mono text-[11px] text-[var(--color-muted)] hover:text-[var(--color-ink)]"
            >
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
              {linkCopied ? <span aria-hidden="true">Copied</span> : null}
            </button>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close card"
                className="grid h-8 w-8 place-items-center border border-[var(--color-line)] text-[var(--color-muted)] hover:text-[var(--color-ink)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto p-4">
            {/* Clickable jump link to parent card (UX-6) */}
            {parentCard ? (
              <div className="flex items-center justify-between gap-2 border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-2.5 py-1.5 text-xs">
                <span className="truncate text-[var(--color-muted)]">
                  Parent:{' '}
                  <span className="font-medium text-[var(--color-ink)]">{parentCard.title}</span>
                </span>
                <button
                  type="button"
                  onClick={() => handleSelectCard(parentCard.id)}
                  data-testid="board-parent-jump"
                  className="inline-flex shrink-0 items-center gap-1 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
                >
                  Open parent
                  <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            ) : null}

            {/* Metadata fields */}
            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="block">
                <span className="block font-medium text-[var(--color-muted)]">Type</span>
                <CurioSelect
                  disabled={!editable}
                  aria-label="Card type"
                  value={cType}
                  data-testid="board-card-type-select"
                  onChange={(val) => handleTypeChange(val as BoardCardType)}
                  options={[
                    { value: 'epic', label: 'Epic' },
                    { value: 'task', label: 'Task' },
                    { value: 'subtask', label: 'Subtask' },
                  ]}
                  className="mt-1 w-full"
                />
              </div>

              <div className="block">
                <span className="block font-medium text-[var(--color-muted)]">Status</span>
                <CurioSelect
                  disabled={!editable}
                  aria-label="Card status"
                  value={card.column_id}
                  onChange={(val) => commitWithDrafts({ column_id: val })}
                  options={[
                    ...(!columnById.has(card.column_id)
                      ? [{ value: card.column_id, label: `Unassigned (${card.column_id})` }]
                      : []),
                    ...columns.map((col) => ({ value: col.id, label: col.title })),
                  ]}
                  className="mt-1 w-full"
                />
              </div>

              <div className="block">
                <span className="block font-medium text-[var(--color-muted)]">Priority</span>
                <CurioSelect
                  disabled={!editable}
                  aria-label="Card priority"
                  value={card.priority ?? ''}
                  onChange={(val) =>
                    commitWithDrafts({ priority: (val || null) as BoardPriority | null })
                  }
                  options={[
                    { value: '', label: 'None' },
                    { value: 'urgent', label: 'Urgent' },
                    { value: 'high', label: 'High' },
                    { value: 'medium', label: 'Medium' },
                    { value: 'low', label: 'Low' },
                  ]}
                  className="mt-1 w-full"
                />
              </div>

              {cType !== 'epic' ? (
                <div className="block">
                  <span className="block font-medium text-[var(--color-muted)]">
                    Parent {cType === 'task' ? '(Epic)' : '(Task / Epic)'}
                  </span>
                  <CurioSelect
                    disabled={!editable}
                    aria-label={`Parent ${cType === 'task' ? '(Epic)' : '(Task / Epic)'}`}
                    value={card.parent_id ?? ''}
                    data-testid="board-card-parent-select"
                    onChange={(val) => commitWithDrafts({ parent_id: val || null })}
                    options={[
                      { value: '', label: 'None' },
                      ...eligibleParents.map((p) => ({
                        value: p.id,
                        label: `[${TYPE_STYLES[cardTypeOf(p)].label}] ${p.title}`,
                      })),
                    ]}
                    className="mt-1 w-full"
                  />
                </div>
              ) : null}

              <label className="col-span-2 block">
                <span className="font-medium text-[var(--color-muted)]">Assignee (@agent handle or email)</span>
                <input
                  type="text"
                  list="curio-connected-agents"
                  maxLength={MAX_ASSIGNEE_LENGTH}
                  disabled={!editable || !editing}
                  value={assigneeDraft}
                  onChange={(e) => {
                    setAssigneeDraft(e.target.value);
                  }}
                  placeholder="@pi-sec or teammate@company.com"
                  className="mt-1 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1.5 font-mono text-xs disabled:opacity-70"
                />
                <datalist id="curio-connected-agents">
                  {(connectedAgents ?? EMPTY_AGENTS).map((a) => (
                    <option key={a.handle} value={`@${a.handle}`}>
                      {a.runner} ({a.online ? 'online' : 'offline'})
                    </option>
                  ))}
                </datalist>
                {editable && (connectedAgents ?? EMPTY_AGENTS).length > 0 ? (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {(connectedAgents ?? EMPTY_AGENTS).map((a) => (
                      <button
                        key={a.handle}
                        type="button"
                        onClick={() => commitWithDrafts({ assignee: `@${a.handle}` })}
                        className="inline-flex items-center gap-1 border border-[var(--color-info)] bg-[var(--color-info-soft)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-info)] hover:opacity-80"
                      >
                        <Bot className="h-3 w-3" aria-hidden="true" />@{a.handle}
                        {a.online ? ' · online' : ''}
                      </button>
                    ))}
                  </div>
                ) : null}
              </label>
            </div>

            {/* Description */}
            <div>
              {editable && editing ? (
                <label htmlFor="board-card-description" className="block text-xs font-medium text-[var(--color-muted)]">
                  Description
                </label>
              ) : (
                // In view mode the text is a <p>, which cannot be a label's target.
                <span className="block text-xs font-medium text-[var(--color-muted)]">Description</span>
              )}
              {editable && editing ? (
                <textarea
                  id="board-card-description"
                  data-testid="board-card-description"
                  maxLength={MAX_DESCRIPTION_LENGTH}
                  value={descriptionDraft}
                  onChange={(e) => {
                    setDescriptionDraft(e.target.value);
                  }}
                  rows={4}
                  placeholder="Describe the task, acceptance criteria, or links…"
                  className="mt-1 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-2 text-xs"
                />
              ) : (
                <p
                  data-testid="board-card-description"
                  className="mt-1 whitespace-pre-wrap border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-3 text-xs text-[var(--color-ink-soft)]"
                >
                  {card.description || 'No description.'}
                </p>
              )}
            </div>

            {/* Tags editor (UX-5) */}
            <div>
              <span className="block text-xs font-medium text-[var(--color-muted)]">Tags</span>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {(card.tags ?? []).map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center gap-1 border border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] px-2 py-0.5 font-mono text-xs text-[var(--color-ink-soft)]"
                  >
                    #{tag}
                    {editable ? (
                      <button
                        type="button"
                        aria-label={`Remove tag ${tag}`}
                        onClick={() =>
                          commitWithDrafts({ tags: (card.tags ?? []).filter((t) => t !== tag) })
                        }
                        className="ml-0.5 text-[var(--color-muted)] hover:text-[var(--color-danger)]"
                      >
                        ×
                      </button>
                    ) : null}
                  </span>
                ))}
                {(card.tags ?? []).length === 0 ? (
                  <span className="text-xs text-[var(--color-muted)]">No tags.</span>
                ) : null}
              </div>
              {editable ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAddTag();
                  }}
                  className="mt-2 flex gap-1.5"
                >
                  <input
                    type="text"
                    aria-label="Add tag"
                    maxLength={MAX_TAG_LENGTH}
                    value={newTag}
                    onChange={(e) => {
                      setNewTag(e.target.value);
                      if (tagError) setTagError(null);
                    }}
                    placeholder="Add tag (e.g. security)…"
                    data-testid="board-add-tag-input"
                    className="flex-1 border border-[var(--color-line)] px-2 py-1 font-mono text-xs"
                  />
                  <button
                    type="submit"
                    data-testid="board-add-tag-submit"
                    className="border border-[var(--color-line-strong)] px-2.5 py-1 text-xs"
                  >
                    Add
                  </button>
                </form>
              ) : null}
              {tagError ? (
                <p className="mt-1 text-xs text-[var(--color-danger)]" role="alert">
                  {tagError}
                </p>
              ) : null}
            </div>

            {/* Child tasks / subtasks (shown for Epics and Tasks) */}
            {cType !== 'subtask' ? (
              <div>
                <span className="block text-xs font-medium text-[var(--color-muted)]">
                  {cType === 'epic' ? 'Tasks in this epic' : 'Subtasks'} ({childCards.length})
                </span>
                <div className="mt-1.5 space-y-1">
                  {childCards.map((child) => {
                    const colTitle = columnById.get(child.column_id)?.title ?? child.column_id;
                    return (
                      <button
                        key={child.id}
                        type="button"
                        onClick={() => handleSelectCard(child.id)}
                        data-testid={`board-child-item-${child.id}`}
                        className="flex w-full items-center justify-between gap-2 border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-2.5 py-1.5 text-left text-xs hover:border-[var(--color-line-strong)]"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className={`shrink-0 border px-1 py-0.5 font-mono text-[10px] uppercase ${TYPE_STYLES[cardTypeOf(child)].className}`}>
                            {TYPE_STYLES[cardTypeOf(child)].label}
                          </span>
                          <span className="truncate font-medium text-[var(--color-ink)]">{child.title}</span>
                        </span>
                        <span className="shrink-0 font-mono text-[11px] text-[var(--color-muted)]">
                          {child.assignee ? `${child.assignee} · ` : ''}{colTitle}
                        </span>
                      </button>
                    );
                  })}
                  {childCards.length === 0 ? (
                    <span className="text-xs text-[var(--color-muted)]">
                      No {cType === 'epic' ? 'tasks' : 'subtasks'} yet.
                    </span>
                  ) : null}
                </div>
                {editable ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (atCardLimit || !newChildTitle.trim()) return;
                      // Text drafts go first so the subtask is added on top of them, never instead
                      // of them; an invalid draft (empty title) keeps the form from submitting.
                      if (!saveTextDrafts()) return;
                      onAddChild(newChildTitle, activeAssignee ?? undefined);
                      setNewChildTitle('');
                    }}
                    className="mt-2 flex gap-1.5"
                  >
                    <input
                      type="text"
                      aria-label={cType === 'epic' ? 'Add task to epic' : 'Add subtask'}
                      maxLength={MAX_TITLE_LENGTH}
                      disabled={atCardLimit}
                      value={newChildTitle}
                      onChange={(e) => setNewChildTitle(e.target.value)}
                      placeholder={cType === 'epic' ? 'Add task to epic…' : 'Add subtask…'}
                      data-testid="board-add-child-input"
                      className="flex-1 border border-[var(--color-line)] px-2 py-1 text-xs disabled:opacity-50"
                    />
                    <button
                      type="submit"
                      disabled={atCardLimit || !newChildTitle.trim()}
                      data-testid="board-add-child-submit"
                      className="border border-[var(--color-line-strong)] px-2.5 py-1 text-xs disabled:opacity-50"
                    >
                      Add
                    </button>
                  </form>
                ) : null}
              </div>
            ) : null}

            {/* Linked artifacts */}
            <div>
              <span className="block text-xs font-medium text-[var(--color-muted)]">Linked artifacts</span>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {(card.links ?? []).map((raw, idx) => {
                  const link = resolveArtifactLink(raw);
                  return (
                    <span
                      key={`${raw}:${idx}`}
                      className="inline-flex items-center gap-1 border border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] px-2 py-0.5 font-mono text-xs"
                    >
                      {link.to ? (
                        <Link to={link.to} onClick={saveTextDrafts} className="inline-flex items-center gap-1 underline">
                          {link.label}
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </Link>
                      ) : link.href ? (
                        <a href={link.href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline">
                          {link.label}
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                      ) : (
                        <span>{link.label}</span>
                      )}
                      {editable ? (
                        <button
                          type="button"
                          aria-label={`Remove ${raw}`}
                          onClick={() =>
                            commitWithDrafts({ links: (card.links ?? []).filter((_, i) => i !== idx) })
                          }
                          className="ml-1 text-[var(--color-muted)] hover:text-[var(--color-danger)]"
                        >
                          ×
                        </button>
                      ) : null}
                    </span>
                  );
                })}
                {(card.links ?? []).length === 0 ? (
                  <span className="text-xs text-[var(--color-muted)]">None linked yet.</span>
                ) : null}
              </div>
              {editable ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleAddLink();
                  }}
                  className="mt-2 flex gap-1.5"
                >
                  <input
                    type="text"
                    aria-label="Add artifact or web link"
                    maxLength={MAX_LINK_LENGTH}
                    disabled={validatingLink}
                    value={newLink}
                    onChange={(e) => {
                      setNewLink(e.target.value);
                      if (linkError) setLinkError(null);
                    }}
                    placeholder="curio://artifact-slug"
                    data-testid="board-add-link-input"
                    className="flex-1 border border-[var(--color-line)] px-2 py-1 font-mono text-xs disabled:opacity-60"
                  />
                  <button
                    type="submit"
                    disabled={validatingLink}
                    data-testid="board-add-link-submit"
                    className="border border-[var(--color-line-strong)] px-2.5 py-1 text-xs disabled:opacity-60"
                  >
                    {validatingLink ? 'Checking…' : 'Link'}
                  </button>
                </form>
              ) : null}
              {linkError ? (
                <p className="mt-1 text-xs text-[var(--color-danger)]" role="alert">
                  {linkError}
                </p>
              ) : null}
            </div>

            {/* Explicit agent trigger */}
            {slug && canComment ? (
              <div className="flex items-center justify-between gap-2 border border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] p-3">
                <div className="text-xs">
                  <p className="font-medium text-[var(--color-ink)]">Dispatch to agent</p>
                  <p className="text-[var(--color-muted)]">Notifies {dispatchHandle} to work on this card.</p>
                  {dispatchNotice ? (
                    <p
                      className="mt-1 border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-1 text-[var(--color-muted)]"
                      data-testid="board-offline-agent-notice"
                    >
                      {dispatchNotice}
                    </p>
                  ) : null}
                </div>
                <button
                  type="button"
                  disabled={posting}
                  onClick={sendCardToAgent}
                  data-testid="board-send-card-to-agent"
                  className="inline-flex shrink-0 items-center gap-1.5 border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" aria-hidden="true" />
                  Send card to agent
                </button>
              </div>
            ) : null}

            {/* Card comments (threaded for back-and-forth with agents) */}
            <div className="border-t border-[var(--color-line)] pt-3">
              <p className="text-xs font-medium text-[var(--color-muted)]">
                Card comments ({cardComments.length})
              </p>
              <div className="mt-2 space-y-2.5">
                {commentThreads.roots.map((root) => {
                  const threadReplies = commentThreads.replies.get(root.id) ?? EMPTY_COMMENTS;
                  const isReplying = replyingToId === root.id;
                  const rootProgress = progressByCommentId.get(root.id) ?? EMPTY_PROGRESS;
                  return (
                    <div
                      key={root.id}
                      data-testid={`board-comment-thread-${root.id}`}
                      className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-2.5 text-xs"
                    >
                      <CommentEntry
                        comment={root}
                        progress={rootProgress}
                        now={nowFor}
                        canCancel={canCancelComment(root)}
                        cancelRequested={isCancelRequested(root, cancellingComments.has(root.id))}
                        onCancel={(target) => void cancelRun(target)}
                        canRetry={canCancelComment(root)}
                        retrying={retryingComments.has(root.id)}
                        onRetry={(target) => void retryRun(target)}
                      />

                      {threadReplies.length > 0 ? (
                        <div className="mt-2 space-y-2 border-l-2 border-[var(--color-line-strong)] pl-2.5">
                          {threadReplies.map((reply) => (
                            <div key={reply.id} data-testid={`board-comment-reply-${reply.id}`}>
                              <CommentEntry
                                comment={reply}
                                progress={progressByCommentId.get(reply.id) ?? EMPTY_PROGRESS}
                                now={nowFor}
                                canCancel={canCancelComment(reply)}
                                cancelRequested={isCancelRequested(reply, cancellingComments.has(reply.id))}
                                onCancel={(target) => void cancelRun(target)}
                                canRetry={canCancelComment(reply)}
                                retrying={retryingComments.has(reply.id)}
                                onRetry={(target) => void retryRun(target)}
                              />
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {slug && canComment ? (
                        isReplying ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              void postCardComment(replyBody, false, root.id);
                            }}
                            className="mt-2 space-y-1.5 border-t border-[var(--color-line)] pt-2"
                          >
                            <textarea
                              aria-label="Reply in thread"
                              maxLength={MAX_COMMENT_LENGTH}
                              value={replyBody}
                              onChange={(e) => setReplyBody(e.target.value)}
                              rows={2}
                              autoFocus
                              placeholder="Reply in this thread…"
                              data-testid={`board-reply-input-${root.id}`}
                              className="w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1 text-xs"
                            />
                            {replyNotice ? (
                              <p className="text-[var(--color-muted)]" data-testid="board-offline-agent-notice">
                                {replyNotice}
                              </p>
                            ) : null}
                            <div className="flex items-center gap-1.5">
                              <button
                                type="submit"
                                disabled={posting || !replyBody.trim()}
                                data-testid={`board-reply-submit-${root.id}`}
                                className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 py-0.5 text-xs text-[var(--color-ink-inverted)] disabled:opacity-50"
                              >
                                Reply
                              </button>
                              <button
                                type="button"
                                disabled={posting || !replyBody.trim()}
                                data-testid={`board-reply-send-agent-${root.id}`}
                                onClick={() => void postCardComment(replyBody, true, root.id)}
                                className="border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-0.5 text-xs hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                              >
                                Send to agent
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setReplyingToId(null);
                                  setReplyBody('');
                                }}
                                className="px-1.5 py-0.5 text-xs text-[var(--color-muted)] hover:text-[var(--color-ink)]"
                              >
                                Cancel
                              </button>
                            </div>
                          </form>
                        ) : (
                          <div className="mt-2 flex items-center gap-2 border-t border-[var(--color-line)] pt-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setReplyingToId(root.id);
                                setReplyBody('');
                              }}
                              data-testid={`board-reply-trigger-${root.id}`}
                              className="inline-flex items-center gap-1 text-[11px] text-[var(--color-muted)] hover:text-[var(--color-ink)]"
                            >
                              <Reply className="h-3 w-3" aria-hidden="true" />
                              Reply
                            </button>
                          </div>
                        )
                      ) : null}
                    </div>
                  );
                })}
              </div>

              {slug && canComment ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void postCardComment(commentBody, false);
                  }}
                  className="mt-3 space-y-2"
                >
                  <textarea
                    aria-label="Comment on card"
                    maxLength={MAX_COMMENT_LENGTH}
                    value={commentBody}
                    onChange={(e) => setCommentBody(e.target.value)}
                    rows={2}
                    placeholder="Comment on this card or @mention an agent…"
                    data-testid="board-card-comment-input"
                    className="w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-1.5 text-xs"
                  />
                  {commentNotice ? (
                    <p className="text-[var(--color-muted)]" data-testid="board-offline-agent-notice">
                      {commentNotice}
                    </p>
                  ) : null}
                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={posting || !commentBody.trim()}
                      className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-2.5 py-1 text-xs text-[var(--color-ink-inverted)] disabled:opacity-50"
                    >
                      Post comment
                    </button>
                    <button
                      type="button"
                      disabled={posting || !commentBody.trim()}
                      onClick={() => void postCardComment(commentBody, true)}
                      className="border border-[var(--color-line-strong)] px-2.5 py-1 text-xs hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                    >
                      Send to agent
                    </button>
                  </div>
                </form>
              ) : null}
              {/* Comment, reaction and cancel failures show for everyone who can act here, not
                  only for people who may comment on the card. */}
              {commentError ? (
                <p className="mt-2 text-xs text-[var(--color-danger)]" role="alert" data-testid="board-card-comment-error">
                  {commentError}
                </p>
              ) : null}
            </div>
          </div>

          {editable ? (
            <div className="flex items-center justify-between border-t border-[var(--color-line)] p-3 text-xs">
              {confirmDelete ? (
                <div className="flex items-center gap-2" data-testid="board-confirm-delete">
                  <span className="text-[var(--color-danger)]">Delete this card?</span>
                  <button
                    type="button"
                    onClick={handleDelete}
                    className="border border-[var(--color-danger)] bg-[var(--color-danger)] px-2.5 py-1 text-[var(--color-danger-ink)]"
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="border border-[var(--color-line)] px-2 py-1"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  data-testid="board-delete-card-trigger"
                  className="inline-flex items-center gap-1 text-[var(--color-danger)] hover:underline"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Delete card
                </button>
              )}
              <button
                type="button"
                onClick={handleClose}
                className="border border-[var(--color-line-strong)] px-3 py-1"
              >
                Close
              </button>
            </div>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function DropInsertionLine() {
  return (
    <div
      aria-hidden="true"
      data-testid="board-drop-indicator"
      className="pointer-events-none my-1 flex items-center"
    >
      <span className="h-1.5 w-1.5 shrink-0 bg-[var(--color-ink)]" />
      <span className="h-0.5 w-full flex-1 bg-[var(--color-ink)]" />
      <span className="h-1.5 w-1.5 shrink-0 bg-[var(--color-ink)]" />
    </div>
  );
}

const MENTION_TOKEN_RE = /(^|[\s(])(@[A-Za-z0-9._%+-]*[A-Za-z0-9_-])/g;

function renderCommentBodyWithMentions(body: string): (string | ReactElement)[] {
  const parts: (string | ReactElement)[] = [];
  let lastIndex = 0;
  for (const match of body.matchAll(MENTION_TOKEN_RE)) {
    const fullMatch = match[0];
    const prefix = match[1] ?? '';
    const token = match[2] ?? '';
    const matchIndex = match.index ?? 0;
    const tokenStart = matchIndex + prefix.length;
    if (tokenStart > lastIndex) {
      parts.push(body.slice(lastIndex, tokenStart));
    }
    parts.push(
      <span
        key={`mention-${tokenStart}`}
        data-testid="board-mention-chip"
        className="inline-block border border-[var(--color-info)] bg-[var(--color-info-soft)] px-1 py-0.5 font-mono text-[11px] text-[var(--color-info)]"
      >
        {token}
      </span>,
    );
    lastIndex = matchIndex + fullMatch.length;
  }
  if (lastIndex < body.length) {
    parts.push(body.slice(lastIndex));
  }
  return parts;
}

function CommentEntry({
  comment,
  progress,
  now,
  canCancel,
  cancelRequested,
  onCancel,
  canRetry,
  retrying,
  onRetry,
}: {
  comment: CommentView;
  progress: AgentRunLiveView[];
  /** Server-clock time for a live run's elapsed label (see `useAgentRunNow`). */
  now: (entry: AgentRunLiveView) => number;
  /** Whether the viewer may cancel runs on this comment (owner/editor or its author). */
  canCancel: boolean;
  cancelRequested: boolean;
  onCancel: (comment: CommentView) => void;
  /** Whether the viewer may ask for a failed or cancelled run again: the same permission as cancelling. */
  canRetry: boolean;
  /** A retry for this comment is in flight; its Retry buttons stay disabled until the request settles. */
  retrying: boolean;
  onRetry: (comment: CommentView) => void;
}): ReactElement {
  return (
    <div>
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
        <span className="font-semibold text-[var(--color-ink)]">
          {comment.agent_name ? `@${comment.agent_name}` : (comment.author_label ?? comment.author_email ?? comment.author_via)}
        </span>
        {comment.author_via === 'agent' ? (
          <span className="border border-[var(--color-info)] bg-[var(--color-info-soft)] px-1 py-0.5 font-mono text-[10px] uppercase text-[var(--color-info)]">
            agent
          </span>
        ) : null}
        {comment.sent_to_agent ? (
          <span className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-1 py-0.5 font-mono text-[10px] uppercase text-[var(--color-warning)]">
            sent to agent
          </span>
        ) : null}
        {comment.resolved_at !== null ? (
          <span className="border border-[var(--color-line)] bg-[var(--color-surface)] px-1 py-0.5 font-mono text-[10px] uppercase text-[var(--color-muted)]">
            resolved
          </span>
        ) : null}
        {comment.created_at ? (
          <time
            dateTime={new Date(comment.created_at).toISOString()}
            className="ml-auto font-mono text-[10px] text-[var(--color-muted)]"
          >
            {new Date(comment.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </time>
        ) : null}
      </div>
      <p className="mt-1 whitespace-pre-wrap break-words text-[var(--color-ink)]">
        {renderCommentBodyWithMentions(comment.body)}
      </p>
      {comment.mentions && comment.mentions.length > 0 ? (
        <p className="mt-1 flex flex-wrap gap-1 text-[11px] text-[var(--color-muted)]">
          {comment.mentions.map((entry) => (
            <span
              key={`${entry.principal_kind}:${entry.principal}`}
              className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-1.5 py-0.5 font-mono"
            >
              {entry.principal_kind === 'group' ? `group:${entry.principal}` : `@${entry.principal}`}
            </span>
          ))}
        </p>
      ) : null}
      {comment.reactions && comment.reactions.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {comment.reactions.map((r) => (
            <span
              key={r.emoji}
              className="border border-[var(--color-line)] bg-[var(--color-surface)] px-1.5 py-0.5 text-[11px]"
            >
              {r.emoji} {r.count}
            </span>
          ))}
        </div>
      ) : null}
      {/* Persisted run outcomes sit next to the reactions; error text is agent output, text only. */}
      <AgentRunSummaries
        runs={comment.agent_runs}
        canRetry={canRetry}
        retrying={retrying}
        onRetry={() => onRetry(comment)}
      />
      {progress.length > 0 ? (
        <div className="mt-1.5 space-y-1" role="status" aria-live="polite" data-testid="board-agent-progress">
          {progress.map((entry) => (
            <AgentStepFeed
              key={`${entry.comment_id}:${entry.handle}`}
              entry={entry}
              now={now(entry)}
              cancelRequested={cancelRequested}
              onCancel={canCancel ? () => onCancel(comment) : undefined}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Pure reader-chrome rules for the artifact workspace (viewer task).
 *
 * `readerFillMode` decides how the canvas fills the page per type, and
 * `hasUnansweredCommentActivity` drives the blue notification dot on the toolbar Comments button.
 */

import type { CommentView } from '../../lib/api';

/**
 * How the reader canvas fills the page for an artifact type.
 *
 * - `viewport`: the canvas is exactly the space below the toolbar (no page scroll). Running
 *   apps (HTML/React) render edge to edge; Mermaid, SVG artboards, read-only Excalidraw, slide
 *   decks and spreadsheet grids fit their content into it, centered, and scroll inside it when
 *   it overflows.
 * - `page`: document-like viewers paint their background at least to the bottom of the page
 *   and grow with their content, so the page scrolls as one continuous surface.
 * - `undefined`: the viewer keeps its own layout (edit surfaces and split source).
 */
export type ReaderFill = 'viewport' | 'page';

const PAGE_FILL_TYPES = new Set([
  'text/plain',
  'text/markdown',
  'application/json',
  'application/vnd.curio.code',
  'application/vnd.curio.board+json',
]);

export function readerFillMode(
  type: string | null | undefined,
  options: { editing?: boolean; rawOpen?: boolean; checksOpen?: boolean } = {},
): ReaderFill | undefined {
  if (!type || options.checksOpen) return undefined;
  if (type === 'text/html' || type === 'application/vnd.curio.react') return options.rawOpen ? undefined : 'viewport';
  if (options.rawOpen) return undefined;
  // Sheets fill the viewport so the grid itself scrolls both ways under pinned column letters
  // and row numbers, instead of growing the page and scrolling the sticky chrome away.
  if (type === 'text/csv') return 'viewport';
  if (type === 'application/vnd.curio.mermaid') return 'viewport';
  // SVG artboards and slide decks fill the viewport too, so their own background reaches the
  // bottom of the page; their edit surfaces and split source keep the viewer layout.
  if (type === 'image/svg+xml' || type === 'application/vnd.curio.slides') {
    return options.editing ? undefined : 'viewport';
  }
  if (type === 'application/vnd.excalidraw+json') return options.editing ? undefined : 'viewport';
  return PAGE_FILL_TYPES.has(type) ? 'page' : undefined;
}

function hasMentionToken(body: string, token: string, allowAtAfter: boolean): boolean {
  const lower = body.toLowerCase();
  const target = `@${token}`;
  let idx = lower.indexOf(target);
  while (idx !== -1) {
    const before = idx === 0 ? '' : lower[idx - 1]!;
    const after = lower[idx + target.length] ?? '';
    const validBefore = idx === 0 || /\s|\(/.test(before);
    const validAfter =
      after === '' ||
      (allowAtAfter ? /[\s),.!?:;]/.test(after) : !/[a-z0-9._@-]/.test(after));
    if (validBefore && validAfter) return true;
    idx = lower.indexOf(target, idx + 1);
  }
  return false;
}

function mentionsUser(comment: CommentView, email: string, handle: string): boolean {
  if (
    (comment.mentions ?? []).some(
      (mention) => mention.principal_kind === 'email' && mention.principal.trim().toLowerCase() === email,
    )
  ) {
    return true;
  }
  const body = comment.body ?? '';
  if (!body.includes('@')) return false;
  if (hasMentionToken(body, email, true)) return true;
  if (handle.length >= 2 && hasMentionToken(body, handle, false)) return true;
  return false;
}

/**
 * True when any unresolved thread contains a reply to the current user's comment or an
 * `@mention` addressed to the current user that they have not replied to yet. Clears as
 * soon as the user posts a newer reply in that thread or the thread is resolved.
 */
export function hasUnansweredCommentActivity(
  comments: readonly CommentView[],
  userEmail: string | null | undefined,
): boolean {
  const me = userEmail?.trim().toLowerCase();
  if (!me || comments.length === 0) return false;
  const handle = me.split('@')[0] ?? '';

  const byId = new Map<string, CommentView>();
  for (const comment of comments) byId.set(comment.id, comment);

  const rootOf = (comment: CommentView): CommentView => {
    let cursor = comment;
    const seen = new Set<string>([cursor.id]);
    while (cursor.parent_id) {
      const parent = byId.get(cursor.parent_id);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      cursor = parent;
    }
    return cursor;
  };

  const threads = new Map<string, { root: CommentView; entries: CommentView[] }>();
  for (const comment of comments) {
    const root = rootOf(comment);
    const group = threads.get(root.id) ?? { root, entries: [] };
    group.entries.push(comment);
    threads.set(root.id, group);
  }

  for (const { root, entries } of threads.values()) {
    if (root.resolved_at !== null) continue;
    const isMine = (entry: CommentView): boolean =>
      entry.author_via !== 'agent' && (entry.author_email?.trim().toLowerCase() ?? '') === me;

    let myLastAt = -Infinity;
    for (const entry of entries) {
      if (isMine(entry) && entry.created_at > myLastAt) myLastAt = entry.created_at;
    }

    const rootMine = isMine(root);
    for (const entry of entries) {
      if (isMine(entry)) continue;
      if (entry.created_at <= myLastAt) continue;
      const parent = entry.parent_id ? byId.get(entry.parent_id) : undefined;
      const repliedToMe = Boolean(entry.parent_id && (rootMine || (parent && isMine(parent))));
      if (repliedToMe || mentionsUser(entry, me, handle)) return true;
    }
  }
  return false;
}

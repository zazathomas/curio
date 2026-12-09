/**
 * Exact review links on the artifact page: `?comment=<id>` and `?proposal=<id>`.
 *
 * The comments rail and the proposals drawer both open on their first item by default, and both
 * backing lists are paged (comments: the oldest 500 rows; proposals: the newest 100 per status),
 * so a link from the review inbox can name an item that the page the artifact loads does not
 * contain. These helpers resolve the exact target — fetching the one missing comment thread on
 * demand — and never fall back to a different item when the linked one is gone.
 */

import { ApiError, type CommentView, type EditProposalSummary } from './api';
import { SANDBOXED_MIME_TYPES } from '@curio/shared/mime';

export type ReviewTarget =
  | { kind: 'comment'; id: string }
  | { kind: 'proposal'; id: string };

/** Longest id accepted from a link; anything longer is treated as a malformed link, not a target. */
export const MAX_REVIEW_TARGET_ID_LENGTH = 128;

function readTargetId(search: URLSearchParams, key: 'comment' | 'proposal'): string | null {
  const raw = search.get(key)?.trim() ?? '';
  if (raw.length === 0 || raw.length > MAX_REVIEW_TARGET_ID_LENGTH) return null;
  return raw;
}

/**
 * The exact review target named by the URL, or null for a plain artifact visit. `comment` wins when
 * a link carries both keys. `?proposals=1` is not a target: it stays the unqualified drawer entry
 * point that opens the drawer on its default selection.
 */
export function parseReviewTarget(search: URLSearchParams): ReviewTarget | null {
  const commentId = readTargetId(search, 'comment');
  if (commentId) return { kind: 'comment', id: commentId };
  const proposalId = readTargetId(search, 'proposal');
  if (proposalId) return { kind: 'proposal', id: proposalId };
  return null;
}

/**
 * Root of the thread a loaded comment belongs to, following `parent_id` through the loaded set.
 * A comment whose parent is not loaded is a thread root in its own right (the rail renders it that
 * way). Null when the comment itself is not loaded.
 */
export function commentThreadRoot(comments: readonly CommentView[], commentId: string): CommentView | null {
  const byId = new Map(comments.map((comment) => [comment.id, comment] as const));
  let cursor = byId.get(commentId);
  if (!cursor) return null;
  const seen = new Set<string>([commentId]);
  while (cursor.parent_id !== null) {
    const parent = byId.get(cursor.parent_id);
    if (!parent || seen.has(parent.id)) return cursor;
    seen.add(parent.id);
    cursor = parent;
  }
  return cursor;
}

/**
 * The loaded comment page plus a thread fetched for a link. Page rows win over the chain's copies
 * of the same comment (a later refresh is at least as fresh), chain-only rows are appended in chain
 * order, and no id appears twice.
 */
export function mergeCommentThread(
  loaded: readonly CommentView[],
  chain: readonly CommentView[],
): CommentView[] {
  const known = new Set(loaded.map((comment) => comment.id));
  const extra: CommentView[] = [];
  for (const comment of chain) {
    if (known.has(comment.id)) continue;
    known.add(comment.id);
    extra.push(comment);
  }
  return extra.length === 0 ? [...loaded] : [...loaded, ...extra];
}

/**
 * Selection after a proposals page loads. A pinned link target stays selected whether or not the
 * page contains it (the drawer fetches its diff by id, and a stale target must never hand its
 * place to another proposal's actions). Without a pin the current selection is kept while it is
 * still listed and otherwise falls back to the first item, as the toolbar and `?proposals=1`
 * entry points always have.
 */
export function selectProposalOnLoad(
  current: string | null,
  proposals: readonly { id: string }[],
  pinnedId: string | null,
): string | null {
  if (pinnedId) return pinnedId;
  if (current && proposals.some((proposal) => proposal.id === current)) return current;
  return proposals[0]?.id ?? null;
}

/** A proposals page plus the pinned proposal, appended when the page stopped short of it. */
export function mergePinnedProposal(
  proposals: readonly EditProposalSummary[],
  pinned: EditProposalSummary | null,
): EditProposalSummary[] {
  if (!pinned || proposals.some((proposal) => proposal.id === pinned.id)) return [...proposals];
  return [...proposals, pinned];
}

/** Drawer tab that lists a proposal of the given status; `superseded` has no tab of its own. */
export function proposalTabFor(
  status: EditProposalSummary['status'],
): 'open' | 'merged' | 'rejected' | 'all' {
  return status === 'superseded' ? 'all' : status;
}

/** Proposal tabs in drawer order; `superseded` collects proposals overtaken by a merged sibling. */
export const PROPOSAL_TABS = ['open', 'merged', 'rejected', 'superseded', 'all'] as const;
export type ProposalTab = (typeof PROPOSAL_TABS)[number];

/** Only HTML and React proposals render in the sandbox preview (RD-1); other types show their diff alone. */
export function proposalIsPreviewable(artifactType: string | null | undefined): boolean {
  return typeof artifactType === 'string' && (SANDBOXED_MIME_TYPES as readonly string[]).includes(artifactType);
}

/**
 * The live version an eligible proposal's original hunks would be reapplied onto, or null when
 * the server reports the proposal ineligible (or predates the `reapply` field).
 */
export function reapplyTargetVersion(proposal: EditProposalSummary): number | null {
  if (proposal.reapply?.eligible !== true) return null;
  return typeof proposal.current_version === 'number' && proposal.current_version >= 1 ? proposal.current_version : null;
}

export function reapplyButtonLabel(targetVersion: number): string {
  return `Reapply to v${targetVersion}`;
}

/** Why a proposal cannot be reapplied, for the reviewer reading the drawer. */
export function reapplyBlockedLabel(reason: NonNullable<EditProposalSummary['reapply']>['reason']): string {
  switch (reason) {
    case 'no_patches':
      return 'Staged from whole content, so there are no hunks to apply again.';
    case 'not_stale':
      return 'Still current: it can be merged as it is.';
    case 'merged':
      return 'Already merged.';
    case 'rejected':
      return 'Rejected proposals cannot be reapplied.';
    default:
      return 'Not eligible for reapplication.';
  }
}

/**
 * Proposals a new proposal may name as the one it replaces: everything still open (including
 * stale) or superseded. Resolved proposals keep their outcome; they are not replaced.
 */
export function revisableProposals(proposals: readonly EditProposalSummary[]): EditProposalSummary[] {
  return proposals.filter((proposal) => proposal.status === 'open' || proposal.status === 'superseded');
}

export interface ReapplyFailure {
  /** Why the reapply was refused, in one sentence. */
  headline: string;
  /** Hunk diagnostics when a hunk no longer matched; null otherwise. */
  hunks: { index: number; total: number | null; file: string | null; reason: string; candidates: { line: number; text: string }[]; matchLines: number[] } | null;
  /** True when the artifact moved on since the list was loaded and a reload would help. */
  reload: boolean;
}

const HUNK_REASON_LABEL: Record<string, string> = {
  not_found: 'its search text is no longer present',
  ambiguous: 'its search text now matches more than once',
  file_not_found: 'its file no longer exists',
  empty_search: 'its search text is empty',
  bundle_requires_file: 'the artifact is a bundle and the hunk names no file',
};

/**
 * A refused reapplication as the reviewer should read it: the first hunk that failed, by
 * 1-based position among the proposal's hunks, with the server's candidate lines. Anything the
 * server did not send a reason for is described without inventing one.
 */
export function describeReapplyFailure(
  err: unknown,
  proposal: Pick<EditProposalSummary, 'hunk_count'>,
): ReapplyFailure {
  if (!(err instanceof ApiError)) {
    return { headline: 'Could not reapply this proposal. Nothing was changed.', hunks: null, reload: false };
  }
  const payload = err.payload as Record<string, unknown>;
  const currentVersion = typeof payload.current_version === 'number' ? payload.current_version : null;
  if (err.code === 'patch_failed') {
    const index = typeof payload.index === 'number' && payload.index >= 0 ? payload.index : null;
    const candidates = Array.isArray(payload.candidates)
      ? payload.candidates
          .flatMap((candidate) => {
            const row = candidate as { line?: unknown; text?: unknown } | null;
            return typeof row?.line === 'number' && typeof row.text === 'string' ? [{ line: row.line, text: row.text }] : [];
          })
          .slice(0, 8)
      : [];
    const matchLines = Array.isArray(payload.match_lines)
      ? payload.match_lines.filter((line): line is number => typeof line === 'number')
      : [];
    const reason = typeof payload.reason === 'string' ? payload.reason : '';
    const file = typeof payload.file === 'string' ? payload.file : null;
    const hunks = {
      index: index === null ? null : index + 1,
      total: typeof proposal.hunk_count === 'number' ? proposal.hunk_count : null,
      file,
      reason,
      candidates,
      matchLines,
    };
    const position = hunks.index === null ? 'A hunk' : hunks.total === null ? `Hunk ${hunks.index}` : `Hunk ${hunks.index} of ${hunks.total}`;
    const where = currentVersion === null ? 'the current version' : `v${currentVersion}`;
    const why = HUNK_REASON_LABEL[reason] ?? 'it no longer matches exactly once';
    return {
      headline: `${position} of this proposal no longer matches ${where}: ${why}.${file ? ` File: ${file}.` : ''} Nothing was reapplied; the original is unchanged.`,
      hunks: { ...hunks, index: hunks.index ?? 0 },
      reload: false,
    };
  }
  if (err.code === 'version_conflict') {
    return {
      headline: `The artifact moved to ${currentVersion === null ? 'a newer version' : `v${currentVersion}`} since this list was loaded. Reload, then reapply against the version you see.`,
      hunks: null,
      reload: true,
    };
  }
  return { headline: err.message, hunks: null, reload: false };
}

/**
 * Whether comments may be shown at all: never on an artifact with a public link (CO-3) and never
 * once the viewer's access was revoked. Gates every comment list handed to a renderer, including
 * thread rows a link fetched earlier, so they vanish the moment either flips.
 */
export function commentsReadable(artifact: { public: boolean } | null, revoked: boolean): boolean {
  return artifact !== null && !artifact.public && !revoked;
}

function isCommentView(value: unknown): value is CommentView {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string' && (row.parent_id === null || typeof row.parent_id === 'string');
}

async function problem(response: Response): Promise<ApiError> {
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const code = typeof payload.error === 'string' ? payload.error : 'request_failed';
  const message =
    typeof payload.message === 'string' ? payload.message : `Request failed (${response.status}).`;
  return new ApiError(response.status, code, message, { ...payload, error: code });
}

/**
 * `GET /api/v1/artifacts/:slug/comments/:id/thread` — the whole chain (root, the linked comment,
 * its siblings and replies) for a comment that is not on the loaded page. Rows the server sends
 * that are not comment-shaped are dropped rather than rendered.
 */
export async function fetchCommentThread(slug: string, commentId: string): Promise<CommentView[]> {
  const response = await fetch(
    `/api/v1/artifacts/${encodeURIComponent(slug)}/comments/${encodeURIComponent(commentId)}/thread`,
    { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } },
  );
  if (!response.ok) throw await problem(response);
  const payload = (await response.json().catch(() => null)) as { comments?: unknown } | null;
  const rows = Array.isArray(payload?.comments) ? payload.comments : [];
  return rows.filter(isCommentView);
}

export type CommentTargetResolution =
  /** The linked comment is already on the loaded page. */
  | { status: 'loaded' }
  /** The linked comment was beyond the page; `added` holds the chain rows the page lacked. */
  | { status: 'merged'; comments: CommentView[]; added: CommentView[] }
  /** The thread is gone, or the viewer cannot read it. Nothing else may be opened in its place. */
  | { status: 'unavailable'; reason: 'not_found' | 'request_failed'; message: string };

/**
 * Resolve `?comment=<id>` against the loaded comments, fetching the thread only when the page
 * lacks the comment. The merged list keeps the page's rows first and appends the chain's.
 */
export async function resolveCommentTarget(input: {
  slug: string;
  commentId: string;
  loaded: readonly CommentView[];
}): Promise<CommentTargetResolution> {
  if (input.loaded.some((comment) => comment.id === input.commentId)) return { status: 'loaded' };
  let chain: CommentView[];
  try {
    chain = await fetchCommentThread(input.slug, input.commentId);
  } catch (err) {
    return {
      status: 'unavailable',
      reason: err instanceof ApiError && err.status === 404 ? 'not_found' : 'request_failed',
      message: err instanceof ApiError ? err.message : 'Could not load this comment.',
    };
  }
  if (!chain.some((comment) => comment.id === input.commentId)) {
    return { status: 'unavailable', reason: 'not_found', message: 'This comment is no longer available.' };
  }
  const merged = mergeCommentThread(input.loaded, chain);
  return { status: 'merged', comments: merged, added: merged.slice(input.loaded.length) };
}

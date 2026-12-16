/**
 * Exact review links (`?comment=<id>`, `?proposal=<id>`) on the artifact page.
 *
 * The pure helpers in `src/lib/reviewTargets.ts` are exercised directly, including the one
 * request a missing paged comment needs (`GET /api/v1/artifacts/:slug/comments/:id/thread`,
 * stubbed at the `fetch` boundary). The component wiring — a stale link never opens another
 * item's actions, and the unqualified entry points still open the drawer on its default
 * selection — is covered by the browser suite (`e2e/review-loop.spec.ts`).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type CommentView, type EditProposalSummary } from '../src/lib/api';
import {
  MAX_REVIEW_TARGET_ID_LENGTH,
  commentThreadRoot,
  commentsReadable,
  fetchCommentThread,
  mergeCommentThread,
  mergePinnedProposal,
  parseReviewTarget,
  proposalTabFor,
  resolveCommentTarget,
  selectProposalOnLoad,
} from '../src/lib/reviewTargets';

function comment(id: string, parentId: string | null, extra: Partial<CommentView> = {}): CommentView {
  return {
    id,
    parent_id: parentId,
    author_email: 'dana@example.com',
    author_via: 'web',
    body: `body of ${id}`,
    version: 1,
    created_at: 1_000,
    resolved_at: null,
    ...extra,
  };
}

function proposal(id: string, status: EditProposalSummary['status'] = 'open'): EditProposalSummary {
  return {
    id,
    base_version: 1,
    title: `Proposal ${id}`,
    summary: null,
    status,
    author_email: 'dana@example.com',
    author_via: 'web',
    created_at: 1_000,
    resolved_at: null,
    rejection_reason: null,
    merged_version: null,
    byte_size: 10,
    content_sha256: 'sha',
    stale: false,
  };
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------------ */
/* URL parsing                                                         */
/* ------------------------------------------------------------------ */

describe('parseReviewTarget', () => {
  it('names a non-first comment (a nested reply) as the exact target', () => {
    expect(parseReviewTarget(new URLSearchParams('comment=reply-7'))).toEqual({
      kind: 'comment',
      id: 'reply-7',
    });
  });

  it('names a proposal that is not the first row of its list', () => {
    expect(parseReviewTarget(new URLSearchParams('proposal=p-42'))).toEqual({
      kind: 'proposal',
      id: 'p-42',
    });
  });

  it('trims the id and ignores blank, oversized, or absent values', () => {
    expect(parseReviewTarget(new URLSearchParams('comment=%20c-1%20'))).toEqual({ kind: 'comment', id: 'c-1' });
    expect(parseReviewTarget(new URLSearchParams('comment='))).toBeNull();
    expect(parseReviewTarget(new URLSearchParams('comment=%20%20'))).toBeNull();
    expect(parseReviewTarget(new URLSearchParams(`proposal=${'x'.repeat(MAX_REVIEW_TARGET_ID_LENGTH + 1)}`))).toBeNull();
    expect(parseReviewTarget(new URLSearchParams(''))).toBeNull();
  });

  it('prefers the comment when a link carries both keys', () => {
    expect(parseReviewTarget(new URLSearchParams('comment=c-1&proposal=p-1'))).toEqual({
      kind: 'comment',
      id: 'c-1',
    });
    // An unusable comment id still lets the proposal target through.
    expect(parseReviewTarget(new URLSearchParams('comment=&proposal=p-1'))).toEqual({
      kind: 'proposal',
      id: 'p-1',
    });
  });

  it('leaves the unqualified `?proposals=1` drawer entry point alone', () => {
    expect(parseReviewTarget(new URLSearchParams('proposals=1'))).toBeNull();
    expect(parseReviewTarget(new URLSearchParams('share=1'))).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Comment threads                                                     */
/* ------------------------------------------------------------------ */

describe('commentThreadRoot', () => {
  const root = comment('root', null);
  const reply = comment('reply', 'root');
  const nested = comment('nested', 'reply');

  it('walks a nested reply up to its thread root', () => {
    expect(commentThreadRoot([root, reply, nested], 'nested')?.id).toBe('root');
    expect(commentThreadRoot([nested, root, reply], 'reply')?.id).toBe('root');
    expect(commentThreadRoot([root], 'root')?.id).toBe('root');
  });

  it('treats a comment whose parent is not loaded as a root, and an unloaded comment as unknown', () => {
    expect(commentThreadRoot([reply, nested], 'nested')?.id).toBe('reply');
    expect(commentThreadRoot([root], 'missing')).toBeNull();
  });

  it('terminates on a parent loop, returning a member of the loop', () => {
    const a = comment('a', 'b');
    const b = comment('b', 'a');
    const rootFromA = commentThreadRoot([a, b], 'a');
    const rootFromB = commentThreadRoot([a, b], 'b');
    expect(['a', 'b']).toContain(rootFromA?.id);
    expect(['a', 'b']).toContain(rootFromB?.id);
    // Each walk stops one step before revisiting its start.
    expect(rootFromA?.id).toBe('b');
    expect(rootFromB?.id).toBe('a');
  });
});

describe('mergeCommentThread', () => {
  it('appends the chain rows the page lacks and keeps the page order first', () => {
    const page = [comment('p1', null), comment('p2', null)];
    const chain = [comment('c-root', null), comment('c-reply', 'c-root')];
    const merged = mergeCommentThread(page, chain);
    expect(merged.map((entry) => entry.id)).toEqual(['p1', 'p2', 'c-root', 'c-reply']);
  });

  it('lets the loaded page win for a comment both sides carry and never duplicates an id', () => {
    const page = [comment('shared', null, { body: 'fresh' })];
    const chain = [comment('shared', null, { body: 'stale' }), comment('shared', null), comment('extra', 'shared')];
    const merged = mergeCommentThread(page, chain);
    expect(merged.map((entry) => entry.id)).toEqual(['shared', 'extra']);
    expect(merged[0]?.body).toBe('fresh');
  });

  it('returns a copy of the page when the chain adds nothing', () => {
    const page = [comment('p1', null)];
    const merged = mergeCommentThread(page, [comment('p1', null)]);
    expect(merged).toEqual(page);
    expect(merged).not.toBe(page);
  });
});

describe('resolveCommentTarget', () => {
  const page = [comment('p1', null)];

  it('does not request anything when the linked comment is on the loaded page', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(resolveCommentTarget({ slug: 'doc', commentId: 'p1', loaded: page })).resolves.toEqual({
      status: 'loaded',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fetches the thread of a comment beyond the page and merges the missing chain', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { comments: [comment('old-root', null), comment('old-reply', 'old-root')] }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const result = await resolveCommentTarget({ slug: 'my doc', commentId: 'old-reply', loaded: page });
    expect(result).toEqual({
      status: 'merged',
      comments: [page[0], comment('old-root', null), comment('old-reply', 'old-root')],
      added: [comment('old-root', null), comment('old-reply', 'old-root')],
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/artifacts/my%20doc/comments/old-reply/thread');
    expect(init).toMatchObject({ method: 'GET', credentials: 'same-origin' });
  });

  it('only adds the rows the page lacks when part of the thread is already loaded', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { comments: [comment('p1', null), comment('r', 'p1')] })),
    );
    const result = await resolveCommentTarget({ slug: 'doc', commentId: 'r', loaded: page });
    expect(result.status).toBe('merged');
    if (result.status !== 'merged') return;
    expect(result.added.map((entry) => entry.id)).toEqual(['r']);
    expect(result.comments.map((entry) => entry.id)).toEqual(['p1', 'r']);
  });

  it('reports a stale link (404) as unavailable and never substitutes another comment', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'not_found', message: 'Comment not found.' }));
    vi.stubGlobal('fetch', fetchSpy);
    const result = await resolveCommentTarget({ slug: 'doc', commentId: 'gone', loaded: page });
    expect(result).toEqual({ status: 'unavailable', reason: 'not_found', message: 'Comment not found.' });
  });

  it('reports lost access and failed requests with the server message or a fallback', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(403, { error: 'access_denied', message: 'Access denied.' })),
    );
    await expect(resolveCommentTarget({ slug: 'doc', commentId: 'c', loaded: page })).resolves.toEqual({
      status: 'unavailable',
      reason: 'request_failed',
      message: 'Access denied.',
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('Bad Gateway', { status: 502 })));
    await expect(resolveCommentTarget({ slug: 'doc', commentId: 'c', loaded: page })).resolves.toEqual({
      status: 'unavailable',
      reason: 'request_failed',
      message: 'Request failed (502).',
    });

    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))));
    await expect(resolveCommentTarget({ slug: 'doc', commentId: 'c', loaded: page })).resolves.toEqual({
      status: 'unavailable',
      reason: 'request_failed',
      message: 'Could not load this comment.',
    });
  });

  it('treats a response that does not contain the linked comment as unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { comments: [comment('other', null)] })));
    await expect(resolveCommentTarget({ slug: 'doc', commentId: 'c', loaded: page })).resolves.toEqual({
      status: 'unavailable',
      reason: 'not_found',
      message: 'This comment is no longer available.',
    });
  });
});

describe('fetchCommentThread', () => {
  it('drops rows that are not comment-shaped and survives a body without a list', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(200, {
          comments: [
            comment('ok', null),
            { id: 7, parent_id: null },
            { body: 'no id' },
            null,
            'text',
          ],
        }),
      ),
    );
    await expect(fetchCommentThread('doc', 'ok')).resolves.toEqual([comment('ok', null)]);

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, {})));
    await expect(fetchCommentThread('doc', 'ok')).resolves.toEqual([]);
  });

  it('raises the shared ApiError for a failed request', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(404, { error: 'not_found', message: 'Nope.' })));
    const error = await fetchCommentThread('doc', 'x').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, code: 'not_found', message: 'Nope.' });
  });
});

/* ------------------------------------------------------------------ */
/* Proposals                                                           */
/* ------------------------------------------------------------------ */

describe('selectProposalOnLoad', () => {
  const page = [proposal('p1'), proposal('p2')];

  it('keeps a pinned link target selected even when the page does not list it', () => {
    expect(selectProposalOnLoad(null, page, 'p-old')).toBe('p-old');
    expect(selectProposalOnLoad('p1', page, 'p-old')).toBe('p-old');
    expect(selectProposalOnLoad(null, [], 'p-old')).toBe('p-old');
  });

  it('never lets a stale pinned target fall back to the first proposal', () => {
    // A 404 on the target leaves `unavailableId` set; the selection must stay on the target
    // so the drawer renders the notice instead of another proposal's Accept/Reject buttons.
    expect(selectProposalOnLoad('p-old', page, 'p-old')).not.toBe('p1');
    expect(selectProposalOnLoad('p-old', page, 'p-old')).toBe('p-old');
  });

  it('keeps the default behaviour for the unqualified `?proposals=1` and toolbar entry points', () => {
    expect(selectProposalOnLoad(null, page, null)).toBe('p1');
    expect(selectProposalOnLoad('p2', page, null)).toBe('p2');
    expect(selectProposalOnLoad('p-gone', page, null)).toBe('p1');
    expect(selectProposalOnLoad('p1', [], null)).toBeNull();
  });
});

describe('mergePinnedProposal', () => {
  it('lists a pinned proposal that sits beyond the page, exactly once', () => {
    const page = [proposal('p1'), proposal('p2')];
    const pinned = proposal('p-old');
    expect(mergePinnedProposal(page, pinned).map((entry) => entry.id)).toEqual(['p1', 'p2', 'p-old']);
    expect(mergePinnedProposal([...page, pinned], pinned).map((entry) => entry.id)).toEqual(['p1', 'p2', 'p-old']);
  });

  it('returns the page untouched (as a copy) without a pin', () => {
    const page = [proposal('p1')];
    expect(mergePinnedProposal(page, null)).toEqual(page);
    expect(mergePinnedProposal(page, null)).not.toBe(page);
  });
});

describe('proposalTabFor', () => {
  it('shows a linked proposal under its own status tab', () => {
    expect(proposalTabFor('open')).toBe('open');
    expect(proposalTabFor('merged')).toBe('merged');
    expect(proposalTabFor('rejected')).toBe('rejected');
    expect(proposalTabFor('superseded')).toBe('all');
  });
});

describe('commentsReadable', () => {
  it('allows comments only on a private artifact the viewer still has access to', () => {
    expect(commentsReadable({ public: false }, false)).toBe(true);
    // CO-3: enabling a public link hides comments immediately, before any reload confirms it.
    expect(commentsReadable({ public: true }, false)).toBe(false);
    // Revoked access (collab `onAccessRevoked`) hides them too.
    expect(commentsReadable({ public: false }, true)).toBe(false);
    expect(commentsReadable(null, false)).toBe(false);
  });
});

/**
 * Exact review links (`?comment=<id>`, `?proposal=<id>`) on the artifact page.
 *
 * The pure helpers in `src/lib/reviewTargets.ts` are exercised directly, including the one
 * request a missing paged comment needs (`GET /api/v1/artifacts/:slug/comments/:id/thread`,
 * stubbed at the `fetch` boundary). The component wiring is pinned as source-level invariants,
 * in the style of `ui-bugs-regression.test.ts`: a stale link must never open another item's
 * actions, and the unqualified entry points (`?proposals=1`, the toolbar buttons, "Propose
 * edit") must keep opening the drawer on its default selection.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

/** Source from one unique marker up to (not including) the next marker after it. */
function between(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`Marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end < 0) throw new Error(`Marker not found after "${startMarker}": ${endMarker}`);
  return source.slice(start, end);
}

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

/* ------------------------------------------------------------------ */
/* Wiring: artifact page, comments rail, proposals drawer              */
/* ------------------------------------------------------------------ */

describe('artifact page exact review links', () => {
  const page = read('src/pages/ArtifactPage.tsx');
  const comments = read('src/pages/artifact/useArtifactComments.ts');

  it('parses the target from the URL and hands each kind to its surface', () => {
    expect(page).toContain("import { parseReviewTarget } from '../lib/reviewTargets';");
    expect(comments).toContain(
      "import {\n  commentsReadable,\n  mergeCommentThread,\n  resolveCommentTarget,\n  type ReviewTarget,\n} from '../../lib/reviewTargets';",
    );
    expect(page).toContain('const reviewTarget = useMemo(() => parseReviewTarget(searchParams), [searchParams]);');
    expect(page).toContain("openComments: () => sideRail?.open('Comments', 'artifact:comments'),");
    expect(comments).toContain('openComments();');
    expect(page).toContain('<CommentRail');
    expect(page).toMatch(/<CommentRail[\s\S]{0,900}focusCommentId=\{focusCommentId\}/);
    expect(page).toMatch(/<ProposalsDrawer[\s\S]{0,200}targetProposalId=\{proposalTargetId\}/);
  });

  it('opens the proposals drawer on a `?proposal=` target without stripping it', () => {
    const branch = between(comments, "if (reviewTarget.kind === 'proposal') {", 'setProposalTargetId(null);');
    expect(branch).toContain('setFocusCommentId(null);');
    expect(branch).toContain('setProposalTargetId(reviewTarget.id);');
    expect(branch).toContain('openProposals();');
    expect(page).toContain('openProposals: () => setProposalsOpen(true),');
    // The link stays in the URL so a reload or a reopened drawer lands on the same proposal.
    expect(page).not.toMatch(/next\.delete\('proposal'\)/);
    expect(page).not.toMatch(/next\.delete\('comment'\)/);
  });

  it('only reveals a comment after it is loaded or its thread was merged — never on a stale link', () => {
    const resolution = between(
      comments,
      'void resolveCommentTarget({',
      '  }, [reviewTarget, artifact, openComments, openProposals, activeSlugRef, toast]);',
    );
    expect(resolution).toContain('loaded: commentsRef.current');
    expect(resolution).toContain("if (result.status === 'unavailable') {");
    expect(resolution).toMatch(/if \(result\.status === 'unavailable'\) \{\s*toast\(\{ title: result\.message, tone: 'warning' \}\);\s*return;/);
    expect(resolution).toContain('setLinkedThread((current) => mergeCommentThread(current, result.added));');
    expect(resolution.indexOf("result.status === 'unavailable'")).toBeLessThan(resolution.indexOf('setFocusCommentId(reviewTarget.id);'));
    expect(resolution.match(/setFocusCommentId\(/g)).toHaveLength(1);
    // A comment link on a public artifact (comments disabled, CO-3) is reported, not opened, and
    // never keeps a proposal pin from the previous target alive.
    const publicBranch = between(comments, 'setProposalTargetId(null);\n    if (artifact.public) {', 'openComments();');
    expect(publicBranch).toContain(
      "toast({ title: 'Comments are disabled while this artifact has a public link.', tone: 'warning' });",
    );
  });

  it('supersedes in-flight resolutions when the target changes, and never lets a stale one land', () => {
    const effect = between(comments, '/* Exact review links open the named item', '// Closing the comments rail consumes the link');
    // Every handling is numbered; a response applies only while it is still the newest one for
    // this artifact, so `?comment=A` → `?comment=B` (same slug) cannot focus A after B was asked for.
    expect(effect).toContain('const seq = ++reviewTargetSeqRef.current;');
    expect(effect).toContain(
      'if (activeSlugRef.current !== targetSlug || seq !== reviewTargetSeqRef.current) return;',
    );
    expect(effect.indexOf('const seq = ++reviewTargetSeqRef.current;')).toBeLessThan(
      effect.indexOf('void resolveCommentTarget({'),
    );
    // Switching kinds drops the other surface's target so an old focus or pin never survives.
    expect(effect).toMatch(/if \(reviewTarget\.kind === 'proposal'\) \{\s*setFocusCommentId\(null\);/);
    expect(effect).toMatch(/\}\s*setProposalTargetId\(null\);\s*if \(artifact\.public\) \{/);
    // A new artifact drops the sequence along with the target, so the old read is ignored when it lands.
    const reset = between(comments, 'setLinkedThread([]);\n    handledTargetRef.current = null;', 'setFocusCommentId(null);');
    expect(reset).toContain('reviewTargetSeqRef.current += 1;');
  });

  it('derives the merged list on every render, so the linked thread survives each comments refresh', () => {
    // The raw page stays in `comments`; every original `setComments(...)` refresh is unchanged and
    // the linked rows are merged in a memo instead of being written into the page state.
    expect(comments).toContain(
      'const allComments = useMemo(\n    () => (commentsAvailable ? mergeCommentThread(comments, linkedThread) : []),\n    [comments, linkedThread, commentsAvailable],\n  );',
    );
    expect(comments).not.toMatch(/setComments\(mergeCommentThread\(/);
    expect(comments).toContain('setComments(result.comments);');
    // Every surface that renders comments (viewers, context pane, Review discussion) reads the merged list.
    expect(page.match(/comments=\{allComments\}/g)?.length).toBe(4);
    expect(page).not.toMatch(/comments=\{comments\}/);
    expect(page).toContain(
      'const openCommentsCount = allComments.filter((comment) => comment.resolved_at === null).length;',
    );
    // A new artifact drops the linked thread along with the target.
    expect(comments).toContain('setLinkedThread([]);');
    expect(comments).toContain('handledTargetRef.current = null;');
    expect(comments).toContain('setFocusCommentId(null);');
    expect(comments).toContain('setProposalTargetId(null);');
    // One handling per slug + target: a later refresh or param change must not re-run it.
    expect(comments).toContain('if (handledTargetRef.current === key) return;');
  });

  it('consumes the link when the comments rail or the proposals drawer closes', () => {
    // Rail closed: the focused comment is forgotten and a thread read still in flight is dropped,
    // so it never reopens on a later rail open. Only a true → false transition acts (the rail is
    // still closed in the commit where the link opens it, and that must not cancel the read).
    const rail = between(comments, '// Closing the comments rail consumes the link', '// Enabling the public link');
    expect(rail).toContain('const railWasOpenRef = useRef(false);');
    expect(rail).toContain('if (commentsOpen || !wasOpen) return;');
    expect(rail).toMatch(/if \(commentsOpen \|\| !wasOpen\) return;\s*reviewTargetSeqRef\.current \+= 1;\s*setFocusCommentId\(null\);/);
    expect(rail).toContain('}, [commentsOpen]);');
    // Drawer closed: the pin is released so a stale target cannot pin the next open.
    expect(page).toMatch(
      /if \(!next\) \{\s*setProposeIntent\(false\);\s*\/\/ Closing the drawer consumes the link; a stale target must not pin the next open\.\s*setProposalTargetId\(null\);\s*\}/,
    );
  });

  it('drops linked thread rows and pending reads when a public link is enabled or access is revoked', () => {
    // The gate is the server rule (CO-3): comments only on a private artifact the viewer can still read.
    expect(comments).toContain('const commentsAvailable = commentsReadable(artifact, revoked);');
    // Every renderer (viewers, context pane, Review discussion, unread count) reads the gated list: nothing is handed down while
    // comments are disabled, even before the reload that confirms the public link has emptied the page.
    expect(page.match(/comments=\{allComments\}/g)?.length).toBe(4);
    expect(page).toContain(
      'const openCommentsCount = allComments.filter((comment) => comment.resolved_at === null).length;',
    );
    // True → false (public link enabled, `onAccessRevoked`): drop the fetched rows, forget the focus,
    // and let no thread read still in flight land afterwards.
    const access = between(comments, '// Enabling the public link (CO-3) or losing access hides comments', '  return {');
    expect(access).toContain('const commentsWereAvailableRef = useRef(false);');
    expect(access).toContain('if (commentsAvailable || !wasAvailable) return;');
    expect(access).toMatch(
      /if \(commentsAvailable \|\| !wasAvailable\) return;\s*reviewTargetSeqRef\.current \+= 1;\s*setLinkedThread\(\[\]\);\s*setFocusCommentId\(null\);/,
    );
    expect(access).toContain('}, [commentsAvailable]);');
    expect(page).toContain('onAccessRevoked: () => setRevoked(true)');
  });

  it('preserves the existing unqualified drawer entry points', () => {
    // `?proposals=1` from agent tool results still opens the drawer on its default selection.
    // (now read with every other view by readArtifactLink and rewritten to ?view=review).
    const links = read('src/lib/deepLinks.ts');
    expect(links).toContain("if (!view && search.get('proposals') === '1') view = 'review';");
    expect(page).toMatch(/const link = readArtifactLink\(new URLSearchParams\(window\.location\.search\)\);\s*if \(link\.view === 'review'\) setProposalsOpen\(true\);/);
    // Toolbar "Proposals", "Propose edit" (desktop and the mobile menu), and the activity drawer.
    const proposalsButton = between(page, 'testId="proposals-button"', '/>');
    expect(proposalsButton).toContain('disabled={artifact.public}');
    expect(proposalsButton).toContain('onClick={() => setProposalsOpen(true)}');
    expect((page.match(/setProposeIntent\(true\);\s+setProposalsOpen\(true\);/g) ?? []).length).toBe(2);
    expect(page).toContain('startInComposer={proposeIntent}');
    expect(page).toContain('<ActivityDrawer slug={artifact.slug} open={activityOpen} onOpenChange={setActivityOpen} />');
  });
});

describe('comments rail linked comment reveal', () => {
  const rail = read('src/components/CommentRail.tsx');

  it('reveals and focuses the exact comment once per id, after showing a resolved thread', () => {
    const effect = between(rail, 'useEffect(() => {\n    if (!focusCommentId ||', 'const insertMention');
    expect(effect).toContain('if (!focusCommentId || revealedRef.current === `${slug}:${focusCommentId}`) return;');
    expect(effect).toContain('if (!focusRoot) return;');
    expect(effect).toContain('if (focusThreadResolved && !showResolved) {\n      setShowResolved(true);\n      return;\n    }');
    expect(effect).toContain('sectionRef.current?.querySelector<HTMLElement>(');
    expect(effect).toContain('`[data-comment-id="${CSS.escape(focusCommentId)}"]`');
    expect(effect).toContain("revealedRef.current = `${slug}:${focusCommentId}`;");
    expect(effect).toContain('element.scrollIntoView({ block: \'center\', behavior: \'smooth\' });');
    expect(effect).toContain('element.focus({ preventScroll: true });');
    expect(rail).toContain("const focusRoot = focusCommentId ? commentThreadRoot(comments, focusCommentId) : null;");
    expect(rail).toContain("const focusThreadResolved = focusRoot !== null && focusRoot.resolved_at !== null;");
  });

  it('marks the linked comment as a programmatic focus target without adding a tab stop', () => {
    const bubble = between(rail, 'const isFocusTarget = comment.id === focusCommentId;', '{comment.body}');
    expect(bubble).toContain('data-comment-id={comment.id}');
    expect(bubble).toContain("data-review-target={isFocusTarget ? 'true' : undefined}");
    expect(bubble).toContain('tabIndex={isFocusTarget ? -1 : undefined}');
    expect(bubble).toContain("'outline-none ring-2 ring-inset ring-[var(--color-accent)]'");
    expect(bubble).toContain("style={isFocusTarget ? { backgroundColor: 'var(--color-accent-soft)' } : undefined}");
    expect(rail).toContain('focusCommentId = null,');
    expect(rail).toMatch(/<section\s+ref=\{sectionRef\}\s+aria-label="Comments"/);
  });
});

describe('proposals drawer linked proposal', () => {
  const drawer = read('src/components/ProposalsDrawer.tsx');

  it('pins the link target for the visit and loads its diff by id when the page lacks it', () => {
    expect(drawer).toContain("import { mergePinnedProposal, proposalTabFor, selectProposalOnLoad } from '../lib/reviewTargets';");
    expect(drawer).toContain('setProposals(mergePinnedProposal(result.proposals, pinnedRef.current));');
    expect(drawer).toContain('setSelected((current) => selectProposalOnLoad(current, result.proposals, pinnedIdRef.current));');
    expect(drawer).not.toMatch(/result\.proposals\[0\]\?\.id \?\? null/);
    expect(drawer).toContain('if (targetProposalId) setSelected(targetProposalId);');
    // The same request that renders the diff also supplies the target's metadata and tab.
    expect(drawer).toContain('if (selected === pinnedIdRef.current) pinResolved(result.proposal);');
    // A linked proposal lands under its own status tab, unless the All tab (which lists it) is open.
    expect(drawer).toContain("const tab = status === 'all' ? 'all' : proposalTabFor(proposal.status);");
    expect(drawer).toContain('setStatus((current) => (current === tab ? current : tab));');
  });

  it('keeps a stale target selected, explains it, and shows no other proposal or action in its place', () => {
    expect(drawer).toContain('if (selected === pinnedIdRef.current) setUnavailableId(selected);');
    expect(drawer).toContain('const targetUnavailable = selected !== null && unavailableId === selected;');
    expect(drawer).toContain('data-testid="proposal-target-unavailable"');
    expect(drawer).toContain('The proposal this link points to is no longer available.');
    expect(drawer).toContain('{diffError && !targetUnavailable ? (');
    // Only a proposal that is listed or resolved by id renders the detail (and its actions).
    expect(drawer).toContain('const active = proposals.find((proposal) => proposal.id === selected) ?? pinned ?? null;');
    expect(drawer).toContain("{active.status === 'open' && canReview ? (");
  });

  it('lets the reviewer leave the linked proposal by picking a row', () => {
    const select = between(drawer, 'const selectProposal = (proposalId: string): void => {', '  useEffect(() => {\n    if (open && startInComposer)');
    expect(select).toContain('pinnedIdRef.current = null;');
    expect(select).toContain('setPinned(null);');
    expect(select).toContain('setUnavailableId(null);');
    expect(select).toContain('setSelected(proposalId);');
    expect(drawer).toContain('onClick={() => selectProposal(proposal.id)}');
    expect(drawer).not.toContain('onClick={() => setSelected(proposal.id)}');
  });

  it('starts every open on the current target and leaves the unqualified entry points as they were', () => {
    const reset = between(drawer, '// Every time the drawer opens', '/** A linked proposal');
    expect(reset).toContain('if (!open) return;');
    expect(reset).toContain('pinnedIdRef.current = targetProposalId;');
    expect(reset).toContain('setUnavailableId(null);');
    expect(reset).toContain('}, [open, slug, targetProposalId]);');
    expect(drawer).toContain('targetProposalId = null,');
    expect(drawer).toContain('startInComposer = false,');
    expect(drawer).toContain('if (open && startInComposer) setComposerOpen(true);');
    expect(drawer).toContain("if (targetProposalId) setSelected(targetProposalId);");
  });
});

describe('in-page proposals review', () => {
  const view = read('src/components/ProposalsDrawer.tsx');
  const css = read('src/components/review.css');
  const comparison = read('src/components/ProposalComparison.tsx');

  it('renders inline in the workspace view: no dialog, portal or overlay', () => {
    expect(view).not.toMatch(/Dialog\.(?:Root|Portal|Overlay|Content|Close|Title)/);
    expect(view).not.toContain('@radix-ui/react-dialog');
    expect(view).toContain('data-testid="proposals-drawer"');
    expect(view).not.toMatch(/curio-drawer-in-right|curio-overlay-in/);
  });

  it('keeps the back control, compact selector and composer toggle', () => {
    expect(view).toContain('Back to artifact');
    expect(view).toContain('onClick={() => onOpenChange(false)}');
    expect(view).toContain('data-testid="proposals-count"');
    expect(view).toContain('data-testid="propose-toggle"');
    expect(view).toContain('className="review-proposal-list"');
  });

  it('renders the intro, the Both/Current/Proposed/Changes switch, the patch and the decision bar', () => {
    expect(view).toContain('className="reviewIntro"');
    expect(view).toContain('label="Comparison view"');
    expect(view).toContain("{ value: 'both', label: 'Both' }");
    expect(view).toContain("{ value: 'changes', label: 'Changes' }");
    expect(view).toContain("const currentLabel = decided ? 'Original' : 'Current';");
    expect(view).toContain('data-testid="proposal-diff"');
    expect(view).toContain('variant="patch"');
    expect(view).toContain('className="decision"');
    expect(view).toContain('Your decision');
    expect(view).toContain('Accept &amp; merge');
    expect(view).toContain('data-testid="proposal-discussion"');
    // Metadata stays behind one collapsed technical-details disclosure.
    expect(comparison).toContain('data-testid="proposal-technical"');
    expect(comparison).not.toContain('aria-label="Comparison view"');
  });

  it('draws the exact patch and the responsive comparison from the review stylesheet', () => {
    for (const tint of ['#ddf4e4', '#135532', '#fce4df', '#80250e']) {
      expect(css).toContain(tint);
    }
    expect(css).toContain(":root[data-theme='dark'] .review-patch");
    expect(css).toContain(":root[data-theme='high-contrast'] .review-patch");
    expect(css).toMatch(/\.review-compare\[data-mode='both'\]\s*\{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
    expect(css).toMatch(/@media \(max-width: 720px\)[\s\S]{0,200}\.review-compare\[data-mode='both'\]/);
    expect(css).toMatch(/\.review-compare\[data-mode='base'\][\s\S]{0,200}max-width: 760px/);
  });
});

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { api, type ArtifactView, type CommentView } from '../../lib/api';
import {
  commentsReadable,
  mergeCommentThread,
  resolveCommentTarget,
  type ReviewTarget,
} from '../../lib/reviewTargets';
import type { ToastOptions } from '../../components/ToastProvider';

export interface ArtifactCommentsInput {
  artifact: ArtifactView | null;
  /** True once access was revoked: every comment surface closes immediately. */
  revoked: boolean;
  /** Exact review target named by `?comment=` / `?proposal=`. */
  reviewTarget: ReviewTarget | null;
  commentsOpen: boolean;
  openComments: () => void;
  openProposals: () => void;
  activeSlugRef: RefObject<string>;
  toast: (options: ToastOptions) => void;
}

export interface ArtifactCommentsState {
  comments: CommentView[];
  /** Mark a proposal the review view selected itself, so its `?proposal=` mirror is not a new link. */
  acknowledgeProposalLink: (slug: string, proposalId: string | null) => void;
  setComments: Dispatch<SetStateAction<CommentView[]>>;
  linkedThread: CommentView[];
  /** The loaded page merged with the thread a link fetched, gated by `commentsAvailable`. */
  allComments: CommentView[];
  commentsAvailable: boolean;
  focusCommentId: string | null;
  setFocusCommentId: Dispatch<SetStateAction<string | null>>;
  proposalTargetId: string | null;
  setProposalTargetId: Dispatch<SetStateAction<string | null>>;
  /** Refresh just the comment page (reactions, replies, runs) without reloading the viewer. */
  refreshCommentsOnly: (targetSlug: string) => Promise<void>;
  /** A descriptor load supersedes any comment refresh that is still in flight. */
  beginLoad: () => void;
  /** Forget every thread row and review target for the previous artifact. */
  resetForNavigation: () => void;
}

/**
 * The paged comment list plus exact review-link resolution.
 *
 * Rows fetched for a `?comment=` link beyond the loaded page are kept separately and merged on
 * every render, so a later `comment_activity` refetch never drops the chain. Every async reply is
 * bound to the artifact it was requested for and to the newest link resolution: a thread that was
 * navigated away from, closed, or lost to a public link can never land late and reopen.
 */
export function useArtifactComments(input: ArtifactCommentsInput): ArtifactCommentsState {
  const { artifact, revoked, reviewTarget, commentsOpen, openComments, openProposals, activeSlugRef, toast } = input;
  const [comments, setComments] = useState<CommentView[]>([]);
  // Thread rows fetched for a linked comment beyond the loaded page.
  const [linkedThread, setLinkedThread] = useState<CommentView[]>([]);
  const [focusCommentId, setFocusCommentId] = useState<string | null>(null);
  const [proposalTargetId, setProposalTargetId] = useState<string | null>(null);
  const commentsRef = useRef<CommentView[]>([]);
  commentsRef.current = comments;
  const handledTargetRef = useRef<string | null>(null);
  // Sequence of link resolutions: a thread read applies only while it is still the newest
  // request for this artifact, so a target that was navigated away from, closed, or lost to a
  // public link can never land late and reopen.
  const reviewTargetSeqRef = useRef(0);
  /* Monotonic sequence for comment fetches: responses apply only if they are still the newest
     request for this slug, so an older in-flight `api.comments` result can never clobber fresher
     reactions, replies, or run summaries. */
  const commentsRequestSeqRef = useRef(0);

  /* Comments are readable only while the artifact is private and the viewer still has access
   * (CO-3). Rows a link fetched are dropped from every renderer the moment that stops holding,
   * before any reload confirms it. */
  const commentsAvailable = commentsReadable(artifact, revoked);
  const allComments = useMemo(
    () => (commentsAvailable ? mergeCommentThread(comments, linkedThread) : []),
    [comments, linkedThread, commentsAvailable],
  );

  const refreshCommentsOnly = useCallback(async (targetSlug: string): Promise<void> => {
    if (!targetSlug) return;
    const seq = ++commentsRequestSeqRef.current;
    try {
      const result = await api.comments(targetSlug);
      if (activeSlugRef.current !== targetSlug || seq !== commentsRequestSeqRef.current) return;
      setComments(result.comments);
    } catch {
      /* ignore transient comment refresh errors */
    }
  }, [activeSlugRef]);

  const beginLoad = useCallback((): void => {
    commentsRequestSeqRef.current += 1;
  }, []);

  const resetForNavigation = useCallback((): void => {
    setComments([]);
    setLinkedThread([]);
    handledTargetRef.current = null;
    reviewTargetSeqRef.current += 1;
    setFocusCommentId(null);
    setProposalTargetId(null);
  }, []);

  /* Exact review links open the named item — never the first comment or proposal — once the
   * artifact (and so its role and comments) is on screen. A comment beyond the loaded page has
   * its thread fetched; a target that is gone is reported and nothing is opened in its place.
   * Each handling supersedes whatever the previous target still had in flight, and clears the
   * other surface's target so an old focus or pin never survives navigation. */
  useEffect(() => {
    if (!reviewTarget || !artifact) return;
    const key = `${artifact.slug}:${reviewTarget.kind}:${reviewTarget.id}`;
    if (handledTargetRef.current === key) return;
    handledTargetRef.current = key;
    const seq = ++reviewTargetSeqRef.current;
    if (reviewTarget.kind === 'proposal') {
      setFocusCommentId(null);
      setProposalTargetId(reviewTarget.id);
      openProposals();
      return;
    }
    setProposalTargetId(null);
    if (artifact.public) {
      toast({ title: 'Comments are disabled while this artifact has a public link.', tone: 'warning' });
      return;
    }
    openComments();
    const targetSlug = artifact.slug;
    void resolveCommentTarget({
      slug: targetSlug,
      commentId: reviewTarget.id,
      loaded: commentsRef.current,
    }).then((result) => {
      if (activeSlugRef.current !== targetSlug || seq !== reviewTargetSeqRef.current) return;
      if (result.status === 'unavailable') {
        toast({ title: result.message, tone: 'warning' });
        return;
      }
      if (result.status === 'merged') {
        setLinkedThread((current) => mergeCommentThread(current, result.added));
      }
      setFocusCommentId(reviewTarget.id);
    });
  }, [reviewTarget, artifact, openComments, openProposals, activeSlugRef, toast]);

  // Closing the comments rail consumes the link: the focused comment is forgotten and a thread
  // read still in flight for it is dropped, so it never reopens on a later rail open.
  const railWasOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = railWasOpenRef.current;
    railWasOpenRef.current = commentsOpen;
    if (commentsOpen || !wasOpen) return;
    reviewTargetSeqRef.current += 1;
    setFocusCommentId(null);
  }, [commentsOpen]);

  // Enabling the public link (CO-3) or losing access hides comments: every thread row a link
  // fetched is dropped, together with any read still in flight for one.
  const commentsWereAvailableRef = useRef(false);
  useEffect(() => {
    const wasAvailable = commentsWereAvailableRef.current;
    commentsWereAvailableRef.current = commentsAvailable;
    if (commentsAvailable || !wasAvailable) return;
    reviewTargetSeqRef.current += 1;
    setLinkedThread([]);
    setFocusCommentId(null);
  }, [commentsAvailable]);

  /** The review view selected this proposal itself: its `?proposal=` mirror is not a new link. */
  const acknowledgeProposalLink = useCallback((slug: string, proposalId: string | null): void => {
    if (proposalId) handledTargetRef.current = `${slug}:proposal:${proposalId}`;
  }, []);

  return {
    comments,
    acknowledgeProposalLink,
    setComments,
    linkedThread,
    allComments,
    commentsAvailable,
    focusCommentId,
    setFocusCommentId,
    proposalTargetId,
    setProposalTargetId,
    refreshCommentsOnly,
    beginLoad,
    resetForNavigation,
  };
}

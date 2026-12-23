import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { readReviewLink, replaceSearchParams, writeReviewLink } from '../lib/deepLinks';
import { CopyLinkButton } from './ui/CopyLinkButton';
import { ArrowLeft, Check, Share2, SquareCode } from 'lucide-react';
import { api, ApiError, type EditProposalSummary } from '../lib/api';
import { reviewItemPath } from '../lib/handoff';
// The exact-target helpers stay on this one line: `apps/web/test/review-targets.test.ts` pins it.
import { mergePinnedProposal, proposalTabFor, selectProposalOnLoad } from '../lib/reviewTargets';
import {
  PROPOSAL_TABS,
  describeReapplyFailure,
  proposalIsPreviewable,
  reapplyBlockedLabel,
  reapplyButtonLabel,
  reapplyTargetVersion,
  revisableProposals,
  type ProposalTab,
  type ReapplyFailure,
} from '../lib/reviewTargets';
import { CurioSelect } from './CurioSelect';
import { DiffView } from './DiffView';
import { ProposalPreview } from './ProposalPreview';
import { ReviewItemHandoff } from './ReviewItemHandoff';
import { SlideProposalDiff } from './SlideProposalDiff';
import { SLIDES_MIME } from '../lib/slideComparison';
import { readProposalComparison, type ProposalComparison } from '../lib/proposalComparison';
import { SegmentedSwitch } from './ui/SegmentedSwitch';
import type { ProposalViewMode } from './ProposalComparison';
import './review.css';

const SUMMARY_CLAMP_CHARS = 240;

/** A long proposal summary starts clamped so the preview stays near the top of the review. */
function ProposalSummary({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > SUMMARY_CLAMP_CHARS || text.split('\n').length > 3;
  return (
    <>
      <p className="reviewIntro__summary" data-clamped={long && !expanded ? 'true' : undefined}>{text}</p>
      {long ? (
        <button
          type="button"
          className="review-link"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          data-testid="proposal-summary-toggle"
          data-touch-target
        >
          {expanded ? 'Show less' : 'Show full summary'}
        </button>
      ) : null}
    </>
  );
}

/**
 * In-page proposals review.
 *
 * A full-width workspace view (not a dialog): it lists open / merged / rejected proposals as a
 * compact selector, renders the exact current-vs-proposed comparison inline, and lets an editor
 * or owner accept-and-merge (with an explicit force when the base version moved on) or decline.
 * Contributors see a composer for staging their own proposal. "Back to artifact" returns to the
 * reader; the page owns Escape.
 *
 * A link may name the exact proposal to show (`?proposal=<id>`). That target stays selected for
 * the whole visit even when it sits beyond the loaded page (its diff is fetched by id) and even
 * when it no longer exists (nothing is selected in its place), until the reviewer picks a row.
 * The selected proposal offers "Copy for agent": an exact, freshly fetched handoff (see
 * `ReviewItemHandoff`), never a copy of whatever diff was last rendered. A proposal on a slide
 * deck also shows before/after slide thumbnails (`SlideProposalDiff`) above its source diff.
 *
 * HTML and React proposals open a sandbox preview of the exact current version or the exact
 * staged output (`ProposalPreview`), with startup checks recorded on the proposal alone. A stale
 * or superseded patch proposal offers "Reapply to vN": its original hunks are applied again onto
 * the live version as a new, open proposal that becomes the selection; a hunk that no longer
 * matches is reported by position and nothing is written. The composer can name the proposal a
 * new one explicitly replaces, and superseded proposals stay listed under their own tab.
 */
export function ProposalsDrawer({
  slug,
  open,
  onOpenChange,
  onChanged,
  startInComposer = false,
  targetProposalId = null,
  commentCount = 0,
  discussion,
  onShare,
  onOpenComments,
  onProposalLink,
}: {
  slug: string;
  open: boolean;
  /** Called with `false` by "Back to artifact"; the artifact page owns Escape. */
  onOpenChange: (open: boolean) => void;
  /** Called after a merge/reject so the artifact page can reload the version. */
  onChanged: () => void;
  /** Contributors who click "Propose edit" land straight in the composer. */
  startInComposer?: boolean;
  /** Exact proposal to show (`?proposal=<id>`), even when it is beyond the loaded page. */
  targetProposalId?: string | null | undefined;
  /** Open comment count shown on the Discussion disclosure summary. */
  commentCount?: number | undefined;
  /** Called before the URL mirrors a proposal this view selected itself (not a new link). */
  onProposalLink?: ((proposalId: string | null) => void) | undefined;
  /** Inline discussion component rendered inside the Discussion disclosure when opened. */
  discussion?: ReactNode | undefined;
  /** Opens the in-page Share view from a decided proposal bar. */
  onShare?: (() => void) | undefined;
  /** Opens the artifact's Comments pane from the review's discussion section. */
  onOpenComments?: () => void;
}) {
  const listRequest = useRef(0);
  const diffRequest = useRef(0);
  const [ownerMergeOnly, setOwnerMergeOnly] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [retry, setRetry] = useState(0);
  const [availability, setAvailability] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [proposals, setProposals] = useState<EditProposalSummary[]>([]);
  const [status, setStatus] = useState<ProposalTab>('open');
  // Mirror the active tab so async handlers never read a stale render closure.
  const statusRef = useRef<ProposalTab>('open');
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  // Keep the URL-sync effect from re-running whenever the parent passes a fresh callback.
  const onProposalLinkRef = useRef(onProposalLink);
  useEffect(() => {
    onProposalLinkRef.current = onProposalLink;
  }, [onProposalLink]);
  const [selected, setSelected] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ProposalViewMode>('both');
  const [diff, setDiff] = useState<{
    unified: string;
    additions: number;
    deletions: number;
    artifactType: string | null;
    comparison: ProposalComparison | null;
  } | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  /* The selected proposal as its single read returned it (lineage, reapply eligibility, successors). */
  const [detail, setDetail] = useState<EditProposalSummary | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [reapplyBusy, setReapplyBusy] = useState(false);
  /* Outcome of the last reapply, shown on the proposal it concerns (the new one, or the refused source). */
  const [reapplyOutcome, setReapplyOutcome] = useState<{ targetId: string; message: string } | { targetId: string; failure: ReapplyFailure } | null>(null);
  const [revisionId, setRevisionId] = useState('');
  const openRef = useRef(open);
  openRef.current = open;
  /* Linked target that could not be loaded; its id stays selected so no other row takes its place. */
  const [unavailableId, setUnavailableId] = useState<string | null>(null);
  /* Metadata for a linked target that the loaded page does not list (read with its diff by id). */
  const [pinned, setPinned] = useState<EditProposalSummary | null>(null);
  // The link target, cleared as soon as the reviewer picks a row themselves. Refs mirror the two
  // states above so `load` can read them without re-creating the callback (and refetching).
  const pinnedIdRef = useRef<string | null>(null);
  const pinnedRef = useRef<EditProposalSummary | null>(null);
  const [canReview, setCanReview] = useState(false);
  const [canPropose, setCanPropose] = useState(false);
  const [conflict, setConflict] = useState<{ message: string; unified: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [discussionOpen, setDiscussionOpen] = useState(false);
  const [draft, setDraft] = useState({ title: '', summary: '', content: '' });

  /** Load one status tab (the selected one unless a handler says otherwise) and keep the selection while it is still listed. */
  const load = useCallback(async (target: ProposalTab = status): Promise<void> => {
    const request = ++listRequest.current;
    setLoadingList(true);
    setError(null);
    try {
      const result = await api.proposals(slug, target);
      if (request !== listRequest.current) return;
      setCanReview(result.can_review);
      setOwnerMergeOnly(result.agent_proposal_lock && result.role !== 'owner' && result.role !== 'co_owner');
      setCanPropose(result.can_propose);
      setProposals(mergePinnedProposal(result.proposals, pinnedRef.current));
      setSelected((current) => selectProposalOnLoad(current, result.proposals, pinnedIdRef.current));
    } catch (err) {
      if (request !== listRequest.current) return;
      setCanReview(false);
      setError(err instanceof ApiError ? err.message : 'Could not load proposals.');
    } finally {
      if (request === listRequest.current) setLoadingList(false);
    }
  }, [slug, status]);

  useEffect(() => {
    if (!open) return;
    void load();
    return () => { listRequest.current += 1; };
  }, [open, load]);

  // Every time the drawer opens (or the link target changes while it is open) the visit starts
  // over on exactly that proposal. Without a target the previous selection is left alone, as before.
  useEffect(() => {
    if (!open) return;
    pinnedIdRef.current = targetProposalId;
    pinnedRef.current = null;
    setPinned(null);
    setUnavailableId(null);
    if (targetProposalId) setSelected(targetProposalId);
  }, [open, slug, targetProposalId]);

  /** A linked proposal's metadata arrived with its diff: list it and show it under its own tab. */
  const pinResolved = (proposal: EditProposalSummary): void => {
    pinnedRef.current = proposal;
    setPinned(proposal);
    setUnavailableId(null);
    // The All tab lists every status, so a linked proposal can stay under it.
    const currentStatus = statusRef.current;
    const tab = currentStatus === 'all' ? 'all' : proposalTabFor(proposal.status);
    if (tab !== currentStatus) listRequest.current += 1;
    setProposals((current) => tab !== currentStatus ? [proposal] : mergePinnedProposal(
      current.map((row) => row.id === proposal.id ? proposal : row), proposal,
    ));
    if (tab !== currentStatus) {
      statusRef.current = tab;
      setStatus(tab);
    }
  };

  /** Explicit tab changes cancel delayed responses and release a deep-link pin. */
  const switchTab = (next: ProposalTab): void => {
    if (next === statusRef.current) return;
    listRequest.current += 1;
    pinnedIdRef.current = null;
    pinnedRef.current = null;
    setPinned(null);
    setSelected(null);
    setDiffError(null);
    setUnavailableId(null);
    setProposals([]);
    setLoadingList(true);
    statusRef.current = next;
    setStatus(next);
  };

  const selectProposal = (proposalId: string): void => {
    pinnedIdRef.current = null;
    pinnedRef.current = null;
    setPinned(null);
    setUnavailableId(null);
    setSelected(proposalId);
  };

  useEffect(() => {
    if (open && startInComposer) setComposerOpen(true);
  }, [open, startInComposer]);

  /* Deep links: `?tab=` and `?compare=` restore the status tab and comparison view when the
     review opens (`?proposal=` is the existing exact-target link), and the URL follows the
     reviewer's tab, comparison and selection afterwards. */
  const [searchParams, setSearchParams] = useSearchParams();
  const pendingCompareRef = useRef<ProposalViewMode | null>(null);
  const linkAppliedRef = useRef(false);
  useEffect(() => {
    if (!open) {
      linkAppliedRef.current = false;
      return;
    }
    if (linkAppliedRef.current) return;
    linkAppliedRef.current = true;
    const link = readReviewLink(searchParams);
    pendingCompareRef.current = link.compare;
    if (link.tab && link.tab !== status) {
      // A linked proposal stays pinned: only the tab changes (switchTab would release the pin).
      if (targetProposalId) {
        statusRef.current = link.tab;
        setStatus(link.tab);
      } else switchTab(link.tab);
    }
    // Applied once per opening; later URL changes come from this view itself.
  }, [open]);
  // Only a comparison the reviewer chose is linked: the type's own default (rendered comparison
  // for HTML/React, the exact patch otherwise) leaves no key.
  const defaultCompare: ProposalViewMode = proposalIsPreviewable(diff?.artifactType) ? 'both' : 'changes';
  const linkedCompare = viewMode === defaultCompare ? 'both' : viewMode;
  useEffect(() => {
    if (!open || !linkAppliedRef.current) return;
    onProposalLinkRef.current?.(selected);
    replaceSearchParams(setSearchParams, (prev) => {
        const next = writeReviewLink(prev, { tab: status, compare: linkedCompare, proposal: selected });
      return next;
    });
  }, [open, status, linkedCompare, selected, setSearchParams]);

  useEffect(() => {
    // Right after opening on a link target the selection is about to snap to it; the previous
    // selection's diff would only be cancelled a render later.
    if (!open || !selected || (pinnedIdRef.current !== null && selected !== pinnedIdRef.current)) {
      setDiff(null);
      return;
    }
    const request = ++diffRequest.current;
    setDiff(null);
    setDiffError(null);
    setUnavailableId(null);
    setAvailability('loading');
    setDetail(null);
    setConflict(null);
    setPreviewOpen(false);
    setViewMode('both');
    // Feedback about another proposal never follows the reviewer to this one.
    setReapplyOutcome((current) => (current && current.targetId === selected ? current : null));
    api
      .proposalDiff(slug, selected)
      .then((result) => {
        if (request !== diffRequest.current) return;
        if (result.proposal.id !== selected || typeof result.unified !== 'string') {
          throw new Error('The comparison did not match this proposal.');
        }
        setDiff({
          unified: result.unified,
          additions: result.additions,
          deletions: result.deletions,
          artifactType: result.artifact_type ?? null,
          comparison: readProposalComparison(result),
        });
        // Preview-first: an HTML/React proposal opens its exact-side comparison as soon as the
        // type is known. The reviewer can still hide it; a later selection starts previewed again.
        if (proposalIsPreviewable(result.artifact_type ?? null)) {
          setPreviewOpen(true);
        } else {
          // There is no rendered comparison to switch between: start on the exact patch.
          setViewMode('changes');
        }
        // A linked comparison view wins once, for the first proposal this review shows.
        if (pendingCompareRef.current) {
          setViewMode(pendingCompareRef.current);
          pendingCompareRef.current = null;
        }
        setDetail(result.proposal);
        if (selected === pinnedIdRef.current) pinResolved(result.proposal);
      })
      .catch((err: Error) => {
        if (request !== diffRequest.current) return;
        setDiffError(err.message);
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
          if (selected === pinnedIdRef.current) setUnavailableId(selected);
        }
      });
    return () => {
      diffRequest.current += 1;
    };
  }, [open, slug, selected, retry]);

  // Replace any pinned open copy immediately, even if the subsequent list read fails.
  const resolved = (proposal: EditProposalSummary) => {
    listRequest.current += 1;
    diffRequest.current += 1;
    pinnedIdRef.current = proposal.id;
    setDetail(proposal);
    setConflict(null);
    pinResolved(proposal);
    if (statusRef.current === proposalTabFor(proposal.status)) void load();
    onChanged();
  };

  const merge = async (proposalId: string, force = false): Promise<void> => {
    if (!canMerge || !viewed || viewed.id !== proposalId) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.mergeProposal(slug, proposalId, force);
      resolved({ ...viewed, status: 'merged', merged_version: result.version, current_version: result.version });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'version_conflict') {
        const payload = err.payload as { current_version?: number; diff?: string };
        setConflict({
          message: `This proposal was written against an older version; the artifact is now v${payload.current_version ?? '?'}. Merge anyway to apply it on top of the current content.`,
          unified: payload.diff ?? '',
        });
      } else {
        setError(err instanceof ApiError ? err.message : 'Could not merge this proposal.');
      }
    } finally {
      setBusy(false);
    }
  };

  const reject = async (proposalId: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.rejectProposal(slug, proposalId);
      resolved(result.proposal);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reject this proposal.');
    } finally {
      setBusy(false);
    }
  };

  /**
   * Apply the proposal's original hunks onto the live version the reviewer last saw. The new
   * proposal becomes the selection; a refused hunk is reported by position and nothing is written.
   */
  const reapply = async (proposal: EditProposalSummary, targetVersion: number): Promise<void> => {
    setReapplyBusy(true);
    setReapplyOutcome(null);
    try {
      const result = await api.reapplyProposal(slug, proposal.id, targetVersion);
      if (!openRef.current) return;
      setReapplyOutcome({
        targetId: result.proposal.id,
        message: `Reapplied ${result.applied_hunks} hunk${result.applied_hunks === 1 ? '' : 's'} onto v${result.version} as a new, open proposal. The original is unchanged and nothing was merged.`,
      });
      // The new proposal is open: list it under that tab and select it exactly. The open tab is
      // reloaded explicitly only when it was already active — switching tabs triggers the load
      // through the load callback, and doing both would fetch the list twice.
      const wasOpenTab = statusRef.current === 'open';
      switchTab('open');
      selectProposal(result.proposal.id);
      if (wasOpenTab) await load('open');
      onChanged();
    } catch (err) {
      if (!openRef.current) return;
      setReapplyOutcome({ targetId: proposal.id, failure: describeReapplyFailure(err, proposal) });
    } finally {
      setReapplyBusy(false);
    }
  };

  const stage = async (): Promise<void> => {
    if (draft.content.trim().length === 0) {
      setError('Write the proposed content first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.createProposal(slug, {
        ...(draft.title.trim() ? { title: draft.title.trim() } : {}),
        ...(draft.summary.trim() ? { summary: draft.summary.trim() } : {}),
        content: draft.content,
        ...(revisionId ? { revises_proposal_id: revisionId } : {}),
      });
      setDraft({ title: '', summary: '', content: '' });
      setRevisionId('');
      setComposerOpen(false);
      const wasOpenTab = statusRef.current === 'open';
      switchTab('open');
      selectProposal(result.proposal.id);
      if (wasOpenTab) await load('open');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not stage the proposal.');
    } finally {
      setBusy(false);
    }
  };

  const active = proposals.find((proposal) => proposal.id === selected) ?? pinned ?? null;
  /* The same proposal as its single read returned it, when that read has landed: lineage and reapply eligibility. */
  const viewed = detail && detail.id === selected ? detail : null;
  const targetUnavailable = selected !== null && unavailableId === selected;
  const comparisonAvailable = proposalIsPreviewable(diff?.artifactType);
  const needsPreview = comparisonAvailable || diff?.artifactType === SLIDES_MIME;
  const canMerge = Boolean(!ownerMergeOnly && !busy && !reapplyBusy && !loadingList && canReview && active?.status === 'open' &&
    viewed?.status === 'open' && viewed.id === active.id && viewed.content_sha256 === active.content_sha256 &&
    diff && !diffError && !targetUnavailable && (!needsPreview || availability === 'ready'));
  const retryComparison = () => {
    setDiff(null);
    setAvailability('loading');
    setRetry((current) => current + 1);
  };
  const reapplyVersion = active && canPropose ? reapplyTargetVersion(viewed ?? active) : null;
  const revisionCandidates = revisableProposals(proposals);
  const reapplyFeedback = reapplyOutcome && active && reapplyOutcome.targetId === active.id ? reapplyOutcome : null;
  const successorLinks = (viewed ?? active)?.status === 'superseded' ? (viewed ?? active)?.successors ?? null : null;
  const decided = active !== null && active.status !== 'open';
  const currentLabel = decided ? 'Original' : 'Current';
  const proposedLabel = active?.status === 'merged'
    ? `Merged${active.merged_version ? ` · v${active.merged_version}` : ''}`
    : 'Proposed';
  const currentVersion = active?.current_version ?? active?.merged_version ?? active?.base_version ?? 1;
  const statusLabel = status === 'all' ? 'All proposals' : `${status.charAt(0).toUpperCase()}${status.slice(1)} proposals`;
  const showProposalChips = proposals.length > 1;
  const openOnly = status === 'open' && proposals.every((proposal) => proposal.status === 'open');
  const comparisonUnavailable = active?.status === 'open' && canReview && !targetUnavailable &&
    (diffError !== null || (needsPreview && availability === 'failed'));
  const showOwnerLock = active?.status === 'open' && ownerMergeOnly && canReview;
  const staleView = Boolean(viewed && active && (viewed.id !== active.id || viewed.content_sha256 !== active.content_sha256 || viewed.status !== active.status));
  const pendingReason = !canMerge && !showOwnerLock && !comparisonUnavailable && active?.status === 'open' && canReview
    ? loadingList
      ? 'Loading proposals…'
      : busy || reapplyBusy
        ? 'Working…'
        : targetUnavailable
          ? 'This proposal is no longer available.'
          : !viewed
            ? 'Comparison still loading; merge unlocks when it is ready.'
            : staleView
              ? 'This proposal changed; reload proposals before merging.'
              : !diff || (needsPreview && availability === 'loading')
                ? 'Comparison still loading; merge unlocks when it is ready.'
                : needsPreview && availability !== 'ready'
                  ? 'Comparison still loading; merge unlocks when it is ready.'
                  : 'Merge is unavailable right now.'
    : null;
  const supportingChanges = active && diff ? (
    <div className="rs-section" data-testid="proposal-supporting-changes">
      <div className="rs-section-head">
        <h4 className="rs-section-title">Supporting changes</h4>
        <span className="rs-section-note">Exact staged diff, separate from the decision below.</span>
      </div>
      {diff.artifactType === SLIDES_MIME ? (
        <details className="curio-toggle my-0" data-testid="proposal-source-diff">
          <summary className="curio-toggle-summary">
            Source diff · +{diff.additions} −{diff.deletions}
          </summary>
          <div data-testid="proposal-diff" className="py-2">
            <DiffView unified={diff.unified} />
          </div>
        </details>
      ) : comparisonAvailable && viewMode !== 'changes' ? (
        <p className="rs-section-note">The exact patch is in Changes.</p>
      ) : (
        <p className="rs-section-note">The exact patch is shown above.</p>
      )}
    </div>
  ) : null;

  const exactPatch = diff ? (
    <div className="review-patch" data-testid="proposal-diff">
      <div className="review-patch__head">
        <SquareCode aria-hidden="true" />
        <span className="review-patch__path">{diff.artifactType ?? 'text/plain'} / content</span>
        <span className="review-patch__counts">+{diff.additions} −{diff.deletions}</span>
      </div>
      <DiffView unified={diff.unified} variant="patch" />
    </div>
  ) : null;

  return (
    <div className="review-view" data-testid="proposals-drawer">
      <div className="review-view__head">
        <button
          type="button"
          onClick={() => onOpenChange(false)}
          className="review-back"
          data-touch-target
        >
          <ArrowLeft aria-hidden="true" />
          <span>Back to artifact</span>
        </button>
        <div className="review-view__title">
          <p className="rs-eyebrow">Review</p>
          <h1 id="proposals-heading">Edit proposals</h1>
        </div>
        <CopyLinkButton className="review-view__link" testId="review-copy-link" />
      </div>

      <div className={`review-selector${openOnly ? ' review-selector--compact' : ''}`}>
        <fieldset className="rs-tabs border-0 p-0">
          <legend className="sr-only">Proposal status</legend>
          {PROPOSAL_TABS.map((option) => (
            <button
              key={option}
              type="button"
              disabled={busy || reapplyBusy}
              onClick={() => switchTab(option)}
              aria-pressed={status === option}
              aria-label={option}
              data-touch-target
              className="rs-tab"
            >
              {option}
              {status === option ? (
                <span className="rs-tab-count" aria-hidden="true">
                  {proposals.length}
                </span>
              ) : null}
            </button>
          ))}
        </fieldset>
        {openOnly ? null : (
          <p className="review-selector__count" data-testid="proposals-count">
            {statusLabel} · {proposals.length}
          </p>
        )}
        {canPropose ? (
          <button
            type="button"
            onClick={() => setComposerOpen((current) => !current)}
            aria-expanded={composerOpen}
            className="rs-secondary review-selector__action text-xs"
            data-testid="propose-toggle"
            data-touch-target
          >
            {composerOpen ? 'Cancel' : 'Propose edit'}
          </button>
        ) : null}
      </div>

      {error ? (
        <p className="rs-panel rs-panel-error text-sm" role="alert">
          {error}
        </p>
      ) : null}

      {composerOpen ? (
        <section className="review-card space-y-2" aria-labelledby="propose-heading">
          <h2 id="propose-heading" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
            Stage a proposal
          </h2>
          <label className="block text-xs" htmlFor="proposal-title">
            Title
          </label>
          <input
            id="proposal-title"
            value={draft.title}
            onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))}
            placeholder="What does this change do?"
            className="w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1.5 text-sm text-[var(--color-ink)]"
          />
          <label className="block text-xs" htmlFor="proposal-summary">
            Summary
          </label>
          <input
            id="proposal-summary"
            value={draft.summary}
            onChange={(event) => setDraft((current) => ({ ...current, summary: event.target.value }))}
            className="w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1.5 text-sm text-[var(--color-ink)]"
          />
          {revisionCandidates.length > 0 ? (
            <>
              <label className="block text-xs" htmlFor="proposal-revises">
                Replaces proposal (optional)
              </label>
              <CurioSelect
                id="proposal-revises"
                aria-label="Replaces proposal (optional)"
                value={revisionId}
                onChange={(value) => setRevisionId(value)}
                options={[
                  { value: '', label: 'No — an independent proposal' },
                  ...revisionCandidates.map((candidate) => ({
                    value: candidate.id,
                    label: `${candidate.title} · base v${candidate.base_version}${
                      candidate.status === 'superseded' ? ' · superseded' : candidate.stale ? ' · stale' : ''
                    }`,
                  })),
                ]}
                data-testid="proposal-revises"
                className="w-full text-sm"
              />
              <p className="text-[11px] text-[var(--color-muted)]">
                Names the proposal this change replaces. The original stays as it is and is marked
                superseded once this replacement is merged; the content must differ from it.
              </p>
            </>
          ) : null}
          <label className="block text-xs" htmlFor="proposal-content">
            Proposed content
          </label>
          <textarea
            id="proposal-content"
            value={draft.content}
            onChange={(event) => setDraft((current) => ({ ...current, content: event.target.value }))}
            rows={8}
            className="w-full border border-[var(--color-line-strong)] bg-[var(--color-code-bg)] px-2 py-1.5 font-mono text-xs text-[var(--color-code-ink)]"
          />
          <button type="button" onClick={() => void stage()} disabled={busy} className="rs-primary">
            Stage proposal
          </button>
        </section>
      ) : null}

      {loadingList && proposals.length === 0 ? <p role="status">Loading proposals…</p> : proposals.length === 0 ? (
        <p className="text-sm text-[var(--color-muted)]" data-testid="proposals-empty">
          No {status === 'all' ? '' : status} proposals for this artifact.
        </p>
      ) : showProposalChips ? (
        <ul className="review-proposal-list" aria-label="Proposals">
          {proposals.map((proposal) => (
            <li key={proposal.id}>
              <button
                type="button"
                disabled={busy || reapplyBusy}
                onClick={() => selectProposal(proposal.id)}
                aria-current={proposal.id === selected}
                className="review-proposal-chip"
              >
                <span className="review-proposal-chip__title">{proposal.title}</span>
                <span className="rs-chip">v{proposal.base_version}</span>
                <span className="review-proposal-chip__status" data-status={proposal.status}>
                  {proposal.status}
                </span>
                {proposal.stale && proposal.status === 'open' ? (
                  <span className="review-proposal-chip__stale">stale</span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {targetUnavailable ? (
        <p
          role="status"
          data-testid="proposal-target-unavailable"
          className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-sm text-[var(--color-warning)]"
        >
          The proposal this link points to is no longer available.
        </p>
      ) : null}

      {!active && diffError && !targetUnavailable ? (
        <p role="alert">{diffError} <button type="button" className="underline" onClick={retryComparison}>Retry comparison</button></p>
      ) : null}

      {active ? (
        <section className="review-detail" aria-labelledby="proposal-detail">
          <header className="reviewIntro" data-testid="proposal-summary">
            <div className="reviewIntro__text">
              <p className="eyebrow" data-testid="proposal-intro-meta">
                {active.author_email ?? active.author_via} · based on v{active.base_version}
                {active.merged_version ? ` · merged v${active.merged_version}` : active.status === 'superseded' ? ' · superseded' : ''}
              </p>
              <h2 id="proposal-detail">{active.title}</h2>
              {active.summary ? <ProposalSummary key={active.id} text={active.summary} /> : null}
              {active.revises_proposal_id ? (
                <p className="rs-meta">
                  {` · ${active.link_kind === 'reapply' ? 'reapplies' : 'revises'} ${proposals.find((proposal) => proposal.id === active.revises_proposal_id)?.title ?? 'an earlier proposal'}`}
                </p>
              ) : null}
              {active.rejection_reason ? (
                <p className="rs-section-note" data-testid="proposal-rejection-reason">
                  Rejected: {active.rejection_reason}
                </p>
              ) : null}
              {successorLinks && successorLinks.length > 0 ? (
                <p className="rs-section-note" data-testid="proposal-successors">
                  Followed by{' '}
                  {successorLinks.map((successor, index) => (
                    <span key={successor.id}>
                      {index > 0 ? ', ' : ''}
                      <button
                        type="button"
                        onClick={() => selectProposal(successor.id)}
                        className="underline"
                        data-testid="proposal-successor"
                      >
                        {successor.link_kind === 'reapply' ? 'a reapplication' : 'a revision'}
                        {proposals.find((proposal) => proposal.id === successor.id) ? ` (${proposals.find((proposal) => proposal.id === successor.id)?.title})` : ''}
                      </button>
                    </span>
                  ))}
                </p>
              ) : null}
            </div>
            <div className="reviewIntro__aside">
              <SegmentedSwitch
                label="Comparison view"
                value={viewMode}
                onChange={setViewMode}
                options={[
                  { value: 'both', label: 'Both' },
                  { value: 'current', label: currentLabel },
                  { value: 'proposed', label: 'Proposed' },
                  { value: 'changes', label: 'Changes' },
                ]}
              />
              <ReviewItemHandoff
                key={active.id}
                slug={slug}
                target={{ kind: 'proposal', id: active.id }}
                url={reviewItemPath(slug, { kind: 'proposal', id: active.id })}
                label={active.title}
              />
            </div>
          </header>

          <div className="review-compare-area">
            {diffError && !targetUnavailable ? (
              <p className="text-sm text-[var(--color-danger)]">
                {diffError}{' '}
                <button type="button" className="underline" onClick={retryComparison}>Retry comparison</button>
              </p>
            ) : diff ? (
              <>
                {/* Keyed per proposal: an in-flight slide comparison for a row the reviewer left is
                    discarded with the instance instead of landing on the next proposal. */}
                {diff.artifactType === SLIDES_MIME ? (
                  <SlideProposalDiff
                    key={active.id}
                    slug={slug}
                    proposalId={active.id}
                    onAvailability={setAvailability}
                    additions={diff.additions}
                    deletions={diff.deletions}
                  />
                ) : null}
                {comparisonAvailable && viewed ? (
                  // Keyed per proposal: a preview or run for a row the reviewer left is torn down with its instance.
                  <ProposalPreview
                    onAvailability={setAvailability}
                    key={active.id}
                    slug={slug}
                    proposalId={active.id}
                    baseVersion={active.base_version}
                    canRun={canReview}
                    comparison={diff.comparison}
                    mode={viewMode}
                    onModeChange={setViewMode}
                    currentLabel={currentLabel}
                    proposedLabel={proposedLabel}
                    previewOpen={previewOpen}
                    onPreviewOpenChange={setPreviewOpen}
                    supporting={supportingChanges}
                    patch={exactPatch}
                  />
                ) : null}
                {diff.artifactType !== SLIDES_MIME && !comparisonAvailable ? exactPatch : null}
              </>
            ) : (
              <p className="text-sm text-[var(--color-muted)]">Loading diff…</p>
            )}
          </div>

          {/* A stale link is already explained above; its 404 text would only repeat it. */}
          {/* Reapplication: an eligible stale or superseded patch proposal, with the live version the reviewer saw. */}
          {reapplyVersion !== null && active ? (
            <div
              className="rs-panel rs-panel-weak flex flex-wrap items-center gap-2 text-xs"
              data-testid="proposal-reapply-offer"
            >
              <span className="min-w-0 flex-1 text-[var(--color-ink-soft)]">
                {active.status === 'superseded' ? 'Superseded' : 'Stale'}: written against v{active.base_version} while the artifact is
                at v{reapplyVersion}. Its {active.hunk_count === null ? 'original' : `${active.hunk_count} hunk${active.hunk_count === 1 ? '' : 's'}`} can be
                applied again onto v{reapplyVersion} as a new proposal; the original stays as it is and nothing is merged.
              </span>
              <button
                type="button"
                onClick={() => void reapply(viewed ?? active, reapplyVersion)}
                disabled={reapplyBusy}
                className="rs-secondary text-xs"
                data-testid="proposal-reapply"
                data-touch-target
              >
                {reapplyBusy ? 'Reapplying…' : reapplyButtonLabel(reapplyVersion)}
              </button>
            </div>
          ) : viewed && viewed.reapply && !viewed.reapply.eligible && (viewed.status === 'superseded' || (viewed.status === 'open' && viewed.stale)) ? (
            <p className="text-xs text-[var(--color-muted)]" data-testid="proposal-reapply-blocked">
              Cannot be reapplied: {viewed.reapply.reason ? reapplyBlockedLabel(viewed.reapply.reason) : 'not eligible.'}
            </p>
          ) : null}
          {reapplyFeedback ? (
            'failure' in reapplyFeedback ? (
              <div
                role="alert"
                className="space-y-1 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-2 text-xs text-[var(--color-danger)]"
                data-testid="proposal-reapply-error"
              >
                <p>{reapplyFeedback.failure.headline}</p>
                {reapplyFeedback.failure.hunks ? (
                  <dl className="grid gap-x-3 gap-y-0.5 font-mono sm:grid-cols-[auto_minmax(0,1fr)]" data-testid="proposal-reapply-hunk">
                    <dt className="text-[var(--color-muted)]">Hunk</dt>
                    <dd>
                      #{reapplyFeedback.failure.hunks.index}
                      {reapplyFeedback.failure.hunks.total === null ? '' : ` of ${reapplyFeedback.failure.hunks.total}`}
                      {reapplyFeedback.failure.hunks.file ? ` · file ${reapplyFeedback.failure.hunks.file}` : ''}
                    </dd>
                    <dt className="text-[var(--color-muted)]">Reason</dt>
                    <dd>{reapplyFeedback.failure.hunks.reason}</dd>
                    {reapplyFeedback.failure.hunks.candidates.length > 0 ? (
                      <>
                        <dt className="text-[var(--color-muted)]">Closest lines</dt>
                        <dd className="space-y-0.5">
                          {reapplyFeedback.failure.hunks.candidates.map((candidate) => (
                            <div key={candidate.line} className="break-words">
                              line {candidate.line}: {candidate.text}
                            </div>
                          ))}
                        </dd>
                      </>
                    ) : null}
                    {reapplyFeedback.failure.hunks.matchLines.length > 0 ? (
                      <>
                        <dt className="text-[var(--color-muted)]">Matches</dt>
                        <dd>lines {reapplyFeedback.failure.hunks.matchLines.join(', ')} (exactly one is required)</dd>
                      </>
                    ) : null}
                  </dl>
                ) : null}
                {reapplyFeedback.failure.reload ? (
                  <button
                    type="button"
                    onClick={() => void load()}
                    className="mt-1 border border-[var(--color-danger)] px-2 py-1 font-mono text-[11px] uppercase tracking-[0.08em]"
                    data-testid="proposal-reapply-reload"
                  >
                    Reload proposals
                  </button>
                ) : null}
              </div>
            ) : (
              <p
                role="status"
                className="border border-[var(--color-success)] bg-[var(--color-success-soft)] p-2 text-xs text-[var(--color-success)]"
                data-testid="proposal-reapply-notice"
              >
                {reapplyFeedback.message}
              </p>
            )
          ) : null}

          {!comparisonAvailable && diff ? (
            <div data-testid="proposal-technical">
              <details className="review-technical" data-testid="proposal-context" id="proposal-source" tabIndex={-1}>
                <summary data-touch-target>Details</summary>
                <div className="review-technical__body">
                  {supportingChanges}
                </div>
              </details>
            </div>
          ) : null}

          <details
            className="thread"
            data-testid="proposal-discussion"
            onToggle={(event) => setDiscussionOpen(event.currentTarget.open)}
          >
            <summary>Discussion ({commentCount})</summary>
            {discussionOpen && discussion ? (
              <div className="thread__body">{discussion}</div>
            ) : !discussion ? (
              <>
                <p className="rs-section-note">
                  Comments on this change live in the Comments pane. Nothing here is posted to an agent.
                </p>
                {onOpenComments ? (
                  <button type="button" className="review-link" onClick={onOpenComments}>
                    Open comments
                  </button>
                ) : null}
              </>
            ) : null}
          </details>

          <footer className="decision" data-testid="proposal-decisions">
            <div className="decision__text">
              {active.status === 'open' && canReview ? (
                <p className="decision__hint">Creates v{currentVersion + 1} at the same link.</p>
              ) : null}
              {showOwnerLock ? (
                <p className="decision__note">Only an owner can merge while the proposal lock is on.</p>
              ) : null}
              {comparisonUnavailable ? (
                <p role="alert" className="decision__error">
                  Comparison unavailable. Merge is disabled.{' '}
                  <button type="button" className="underline" onClick={retryComparison}>Retry comparison</button>
                </p>
              ) : null}
              {pendingReason ? (
                <p className="decision__reason" data-testid="proposal-merge-reason">{pendingReason}</p>
              ) : null}
              {active.stale && active.status === 'open' && active.current_version !== undefined && active.current_version > active.base_version ? (
                <p className="decision__warning" data-testid="proposal-stale-warning">
                  Stale: written against v{active.base_version} while the artifact is at v{active.current_version}.
                </p>
              ) : null}
            </div>
            <div className="decision__actions">
              {active.status === 'open' && canReview ? (
                <>
                  <button
                    type="button"
                    onClick={() => void reject(active.id)}
                    disabled={busy || reapplyBusy || loadingList || targetUnavailable}
                    className="btn btn-soft decision__decline"
                    data-testid="proposal-reject"
                    data-touch-target
                  >
                    Decline
                  </button>
                  <button
                    type="button"
                    onClick={() => void merge(active.id)}
                    disabled={!canMerge}
                    className="btn btn-primary decision__accept"
                    data-testid="proposal-accept"
                    data-touch-target
                  >
                    <Check aria-hidden="true" />
                    Accept &amp; merge
                  </button>
                </>
              ) : (
                <div className="decision__result">
                  {active.status === 'merged' ? (
                    <p className="decision__outcome" data-testid="proposal-decision-result">
                      Merged as v{active.merged_version ?? currentVersion + 1}
                    </p>
                  ) : active.status === 'rejected' ? (
                    <p className="decision__outcome" data-testid="proposal-decision-result">
                      Declined · v{currentVersion} unchanged
                    </p>
                  ) : null}
                  <p className="rs-decision-note" data-testid="proposal-decision-note">
                    {active.status === 'open'
                      ? 'You need review rights (editor or above) to accept or decline this proposal.'
                      : `This proposal is ${active.status}; review decisions are closed.`}
                  </p>
                  {decided && onShare ? (
                    <button
                      type="button"
                      onClick={onShare}
                      className="btn btn-primary decision__share"
                      data-testid="proposal-share-version"
                      data-touch-target
                    >
                      <Share2 aria-hidden="true" />
                      Share v{active.status === 'merged' ? (active.merged_version ?? currentVersion) : currentVersion}
                    </button>
                  ) : null}
                </div>
              )}
            </div>
            {conflict && viewed?.id === active.id && active.status === 'open' ? (
              <div className="review-conflict" role="alert">
                <p>{conflict.message}</p>
                <button
                  type="button"
                  disabled={!canMerge}
                  onClick={() => void merge(active.id, true)}
                  className="rs-secondary mt-2 text-xs"
                  data-testid="proposal-force-merge"
                  data-touch-target
                >
                  Merge anyway
                </button>
              </div>
            ) : null}
          </footer>
        </section>
      ) : null}
    </div>
  );
}

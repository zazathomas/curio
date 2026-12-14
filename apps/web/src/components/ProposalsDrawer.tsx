import { useCallback, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { api, ApiError, type EditProposalSummary } from '../lib/api';
import { useWorkspaceFocus } from '../lib/workspaceFocus';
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
import './review-share.css';

/**
 * Proposals review drawer (M24).
 *
 * A sharp OpenCode slide-over that lists open / merged / rejected proposals, renders the
 * staged diff inline (unified or side-by-side), and lets an editor or owner accept-and-merge
 * (with an explicit force when the base version moved on) or reject. Contributors see a
 * composer for staging their own proposal. `0px` corners, `1px` hairlines, monospace chrome.
 *
 * A link may name the exact proposal to show (`?proposal=<id>`). That target stays selected for
 * the whole visit even when it sits beyond the loaded page (its diff is fetched by id) and even
 * when it no longer exists (nothing is selected in its place), until the reviewer picks a row.
 * The selected proposal offers "Copy for agent": an exact, freshly fetched handoff (see
 * `ReviewItemHandoff`), never a copy of whatever diff was last rendered. A proposal on a slide
 * deck also shows before/after slide thumbnails (`SlideProposalDiff`) above its source diff.
 *
 * HTML and React proposals open a sandbox preview of the exact base version or the exact staged
 * output (`ProposalPreview`), with startup checks recorded on the proposal alone. A stale or
 * superseded patch proposal offers "Reapply to vN": its original hunks are applied again onto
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
}: {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after a merge/reject so the artifact page can reload the version. */
  onChanged: () => void;
  /** Contributors who click "Propose edit" land straight in the composer. */
  startInComposer?: boolean;
  /** Exact proposal to show (`?proposal=<id>`), even when it is beyond the loaded page. */
  targetProposalId?: string | null | undefined;
}) {
  const focus = useWorkspaceFocus('proposals-button');
  const listRequest = useRef(0);
  const diffRequest = useRef(0);
  const [ownerMergeOnly, setOwnerMergeOnly] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [retry, setRetry] = useState(0);
  const [availability, setAvailability] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [proposals, setProposals] = useState<EditProposalSummary[]>([]);
  const [status, setStatus] = useState<ProposalTab>('open');
  const [selected, setSelected] = useState<string | null>(null);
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
    const tab = proposalTabFor(proposal.status);
    if (tab !== status) listRequest.current += 1;
    setProposals((current) => tab !== status ? [proposal] : mergePinnedProposal(
      current.map((row) => row.id === proposal.id ? proposal : row), proposal,
    ));
    setStatus((current) => (current === tab ? current : tab));
  };

  /** Explicit tab changes cancel delayed responses and release a deep-link pin. */
  const switchTab = (next: ProposalTab): void => {
    if (next === status) return;
    listRequest.current += 1;
    pinnedIdRef.current = null;
    pinnedRef.current = null;
    setPinned(null);
    setSelected(null);
    setDiffError(null);
    setUnavailableId(null);
    setProposals([]);
    setLoadingList(true);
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
        if (proposalIsPreviewable(result.artifact_type ?? null)) setPreviewOpen(true);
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
    if (status === proposalTabFor(proposal.status)) void load();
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
      // reloaded explicitly — a reload of whichever tab the reviewer was reading (superseded,
      // say) would hand the selection back to that tab's first row before the open tab arrived.
      switchTab('open');
      selectProposal(result.proposal.id);
      if (status === 'open') await load('open');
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
      switchTab('open');
      selectProposal(result.proposal.id);
      if (status === 'open') await load('open');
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
  const needsPreview = proposalIsPreviewable(diff?.artifactType) || diff?.artifactType === SLIDES_MIME;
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

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          className="curio-drawer-in-right safe-top safe-bottom curio-overlay-shadow rs-drawer fixed inset-y-0 right-0 z-50 focus:outline-none"
          aria-describedby={undefined}
          {...focus}
          data-testid="proposals-drawer"
        >
          <header className="rs-drawer-head">
            <div className="rs-drawer-head-text">
              <p className="rs-eyebrow">Review</p>
              <Dialog.Title className="rs-drawer-title">Edit proposals</Dialog.Title>
              <p className="rs-drawer-sub" data-testid="proposals-count">
                {status === 'all' ? 'All proposals' : `${status.charAt(0).toUpperCase()}${status.slice(1)} proposals`}
                {' · '}
                {proposals.length}
              </p>
            </div>
            <Dialog.Close className="rs-close" aria-label="Close proposals drawer" data-touch-target>
              <span aria-hidden="true">✕</span>
            </Dialog.Close>
          </header>
          <div className="rs-toolbar">
            <fieldset className="rs-tabs border-0 p-0">
              <legend className="sr-only">Proposal status</legend>
              {PROPOSAL_TABS.map((option) => (
                <button
                  key={option}
                  type="button"
                  disabled={busy || reapplyBusy}
                  onClick={() => switchTab(option)}
                  aria-pressed={status === option}
                  data-touch-target
                  className="rs-tab"
                >
                  {option}
                </button>
              ))}
            </fieldset>
            {canPropose ? (
              <button
                type="button"
                onClick={() => setComposerOpen((current) => !current)}
                aria-expanded={composerOpen}
                className="rs-secondary ml-auto text-xs"
                data-testid="propose-toggle"
                data-touch-target
              >
                {composerOpen ? 'Cancel' : 'Propose edit'}
              </button>
            ) : null}
          </div>

          <div className="rs-body curio-scrollbar">
            {error ? (
              <p className="rs-panel rs-panel-error text-sm" role="alert">
                {error}
              </p>
            ) : null}

            {composerOpen ? (
              <section className="rs-panel space-y-2" aria-labelledby="propose-heading">
                <h3 id="propose-heading" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                  Stage a proposal
                </h3>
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
                <button
                  type="button"
                  onClick={() => void stage()}
                  disabled={busy}
                  className="rs-primary"
                >
                  Stage proposal
                </button>
              </section>
            ) : null}

            {loadingList && proposals.length === 0 ? <p role="status">Loading proposals…</p> : proposals.length === 0 ? (
              <p className="text-sm text-[var(--color-muted)]" data-testid="proposals-empty">
                No {status === 'all' ? '' : status} proposals for this artifact.
              </p>
            ) : (
              <ul className="rs-list">
                {proposals.map((proposal) => (
                  <li key={proposal.id}>
                    <button
                      type="button"
                      disabled={busy || reapplyBusy}
                      onClick={() => selectProposal(proposal.id)}
                      aria-current={proposal.id === selected}
                      className="rs-row"
                    >
                      <span className="rs-row-title">{proposal.title}</span>
                      <span className="rs-chip">v{proposal.base_version}</span>
                      <span
                        className={`border px-2 py-0.5 font-mono text-[11px] ${
                          proposal.status === 'merged'
                            ? 'border-[var(--color-success)] bg-[var(--color-success-soft)] text-[var(--color-success)]'
                            : proposal.status === 'rejected'
                              ? 'border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
                              : proposal.status === 'superseded'
                                ? 'border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] text-[var(--color-ink-soft)]'
                                : 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]'
                        }`}
                        data-status={proposal.status}
                      >
                        {proposal.status}
                      </span>
                      {proposal.stale && proposal.status === 'open' ? (
                        <span className="border border-[var(--color-warning)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-warning)]">
                          stale
                        </span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            )}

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
              <section className="space-y-3" aria-labelledby="proposal-detail">
                <div className="rs-summary" data-testid="proposal-summary">
                  <div className="rs-summary-top">
                    <div className="min-w-0 flex-1">
                      <h3 id="proposal-detail" className="rs-summary-title">
                        {active.title}
                      </h3>
                      <p className="rs-meta">
                        {active.author_email ?? active.author_via} · base v{active.base_version}
                        {active.merged_version ? ` → merged v${active.merged_version}` : active.status === 'superseded' ? ' → superseded' : ''}
                        {active.revises_proposal_id
                          ? ` · ${active.link_kind === 'reapply' ? 'reapplies' : 'revises'} ${proposals.find((proposal) => proposal.id === active.revises_proposal_id)?.title ?? 'an earlier proposal'}`
                          : ''}
                      </p>
                    </div>
                    <span
                      className={`border px-2 py-0.5 font-mono text-[11px] ${
                        active.status === 'merged'
                          ? 'border-[var(--color-success)] bg-[var(--color-success-soft)] text-[var(--color-success)]'
                          : active.status === 'rejected'
                            ? 'border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
                            : active.status === 'superseded'
                              ? 'border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] text-[var(--color-ink-soft)]'
                              : 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]'
                      }`}
                      data-status={active.status}
                    >
                      {active.status}
                    </span>
                  </div>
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
                {active.summary ? <p className="rs-summary-text">{active.summary}</p> : null}
                {active.rejection_reason ? (
                  <p className="rs-section-note" data-testid="proposal-rejection-reason">
                    Rejected: {active.rejection_reason}
                  </p>
                ) : null}
                </div>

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

                {/* Sandbox preview with startup checks, for the HTML/React types that render in the sandbox. */}
                {proposalIsPreviewable(diff?.artifactType) && active ? (
                  <button
                    type="button"
                    onClick={() => setPreviewOpen((current) => !current)}
                    aria-expanded={previewOpen}
                    className="rs-secondary text-xs"
                    data-testid="proposal-preview-toggle"
                    data-touch-target
                  >
                    {previewOpen ? 'Hide preview' : 'Preview proposed change'}
                  </button>
                ) : null}
                {/* Keyed per proposal: a preview or run for a row the reviewer left is torn down with its instance. */}
                {viewed && proposalIsPreviewable(diff?.artifactType) ? (
                  <div hidden={!previewOpen}>
                    <ProposalPreview
                      onAvailability={setAvailability}
                      key={active.id}
                      slug={slug}
                      proposalId={active.id}
                      baseVersion={active.base_version}
                      canRun={canReview}
                      comparison={diff?.comparison ?? null}
                    />
                  </div>
                ) : null}

                {/* A stale link is already explained above; its 404 text would only repeat it. */}
                <div className="rs-section" data-testid="proposal-context" id="proposal-source" tabIndex={-1}>
                  <div className="rs-section-head">
                    <h4 className="rs-section-title">Supporting changes</h4>
                    <span className="rs-section-note">Exact staged diff, separate from the decision below.</span>
                  </div>
                {diffError && !targetUnavailable ? (
                  <p className="text-sm text-[var(--color-danger)]">{diffError}</p>
                ) : diff ? (
                  <>
                    {/* Keyed per proposal: an in-flight slide comparison for a row the reviewer left is
                        discarded with the instance instead of landing on the next proposal. */}
                    {diff.artifactType === SLIDES_MIME ? (
                      <SlideProposalDiff key={active.id} slug={slug} proposalId={active.id} onAvailability={setAvailability} />
                    ) : null}
                    {diff.artifactType === SLIDES_MIME ? (
                      <details className="curio-toggle my-0" data-testid="proposal-source-diff">
                        <summary className="curio-toggle-summary">
                          Source diff · +{diff.additions} −{diff.deletions}
                        </summary>
                        <div data-testid="proposal-diff" className="py-2">
                          <DiffView unified={diff.unified} />
                        </div>
                      </details>
                    ) : (
                      <>
                        <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                          +{diff.additions} −{diff.deletions}
                        </p>
                        <div data-testid="proposal-diff">
                          <DiffView unified={diff.unified} />
                        </div>
                      </>
                    )}
                  </>
                ) : (
                  <p className="text-sm text-[var(--color-muted)]">Loading diff…</p>
                )}
                </div>
              </section>
            ) : null}
          </div>

          {active ? (
            <footer className="rs-decisions" data-testid="proposal-decisions">
              {active.status === 'open' && ownerMergeOnly && canReview && (
                <p className="rs-decision-note">Only an owner can merge while the proposal lock is on.</p>
              )}
              {active.status === 'open' && canReview && !targetUnavailable && (diffError || (needsPreview && availability === 'failed')) ? (
                <div role="alert" className="text-sm">
                  Comparison unavailable. Merge is disabled.{' '}
                  <button type="button" className="underline" onClick={retryComparison}>Retry comparison</button>
                </div>
              ) : null}
              {conflict && viewed?.id === active.id && active.status === 'open' ? (
                <div className="rs-panel rs-panel-weak border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-xs text-[var(--color-warning)]" role="alert">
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
              <div className="rs-decision-row">
                {active.status === 'open' && canReview ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void merge(active.id)}
                      disabled={!canMerge}
                      className="rs-primary"
                      data-testid="proposal-accept"
                      data-touch-target
                    >
                      Accept &amp; merge
                    </button>
                    <button
                      type="button"
                      onClick={() => void reject(active.id)}
                      disabled={busy || reapplyBusy || loadingList || targetUnavailable}
                      className="rs-danger"
                      data-testid="proposal-reject"
                      data-touch-target
                    >
                      Reject
                    </button>
                  </>
                ) : (
                  <p className="rs-decision-note" data-testid="proposal-decision-note">
                    {active.status === 'open'
                      ? 'You need review rights (editor or above) to accept or reject this proposal.'
                      : `This proposal is ${active.status}; review decisions are closed.`}
                  </p>
                )}
                {/* Keyed per proposal so an in-flight copy for a row the reviewer left never
                    lands on the next one's button or clipboard. */}
                <div className="ml-auto">
                  <ReviewItemHandoff
                    key={active.id}
                    slug={slug}
                    target={{ kind: 'proposal', id: active.id }}
                    url={reviewItemPath(slug, { kind: 'proposal', id: active.id })}
                    label={active.title}
                  />
                </div>
              </div>
            </footer>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

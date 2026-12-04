import { useCallback, useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { api, ApiError, type EditProposalSummary } from '../lib/api';
import { DiffView } from './DiffView';

/**
 * Proposals review drawer (M24).
 *
 * A sharp OpenCode slide-over that lists open / merged / rejected proposals, renders the
 * staged diff inline (unified or side-by-side), and lets an editor or owner accept-and-merge
 * (with an explicit force when the base version moved on) or reject. Contributors see a
 * composer for staging their own proposal. `0px` corners, `1px` hairlines, monospace chrome.
 */
export function ProposalsDrawer({
  slug,
  open,
  onOpenChange,
  onChanged,
  startInComposer = false,
}: {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after a merge/reject so the artifact page can reload the version. */
  onChanged: () => void;
  /** Contributors who click "Propose edit" land straight in the composer. */
  startInComposer?: boolean;
}) {
  const [proposals, setProposals] = useState<EditProposalSummary[]>([]);
  const [status, setStatus] = useState<'open' | 'merged' | 'rejected' | 'all'>('open');
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ unified: string; additions: number; deletions: number } | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [canReview, setCanReview] = useState(false);
  const [canPropose, setCanPropose] = useState(false);
  const [conflict, setConflict] = useState<{ message: string; unified: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [draft, setDraft] = useState({ title: '', summary: '', content: '' });

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const result = await api.proposals(slug, status);
      setProposals(result.proposals);
      setCanReview(result.can_review);
      setCanPropose(result.can_propose);
      setSelected((current) =>
        current && result.proposals.some((proposal) => proposal.id === current)
          ? current
          : (result.proposals[0]?.id ?? null),
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load proposals.');
    }
  }, [slug, status]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load]);

  useEffect(() => {
    if (open && startInComposer) setComposerOpen(true);
  }, [open, startInComposer]);

  useEffect(() => {
    if (!open || !selected) {
      setDiff(null);
      return;
    }
    let cancelled = false;
    setDiff(null);
    setDiffError(null);
    setConflict(null);
    api
      .proposalDiff(slug, selected)
      .then((result) => {
        if (!cancelled) setDiff({ unified: result.unified, additions: result.additions, deletions: result.deletions });
      })
      .catch((err: Error) => {
        if (!cancelled) setDiffError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [open, slug, selected]);

  const merge = async (proposalId: string, force = false): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.mergeProposal(slug, proposalId, force);
      setConflict(null);
      await load();
      onChanged();
      setStatus('merged');
      void result;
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
      await api.rejectProposal(slug, proposalId);
      await load();
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reject this proposal.');
    } finally {
      setBusy(false);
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
      await api.createProposal(slug, {
        ...(draft.title.trim() ? { title: draft.title.trim() } : {}),
        ...(draft.summary.trim() ? { summary: draft.summary.trim() } : {}),
        content: draft.content,
      });
      setDraft({ title: '', summary: '', content: '' });
      setComposerOpen(false);
      setStatus('open');
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not stage the proposal.');
    } finally {
      setBusy(false);
    }
  };

  const active = proposals.find((proposal) => proposal.id === selected) ?? null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          className="curio-drawer-in-right safe-top safe-bottom curio-overlay-shadow fixed inset-y-0 right-0 z-50 flex w-[min(46rem,96vw)] flex-col border-l border-[var(--color-line-strong)] bg-[var(--color-surface)] focus:outline-none"
          aria-describedby={undefined}
          data-testid="proposals-drawer"
        >
          <Dialog.Title className="border-b border-[var(--color-line)] px-4 py-3 font-mono text-sm text-[var(--color-ink)]">
            Edit proposals
          </Dialog.Title>
          <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] px-4 py-2 text-xs">
            <fieldset className="flex gap-1 border-0 p-0">
              <legend className="sr-only">Proposal status</legend>
              {(['open', 'merged', 'rejected', 'all'] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setStatus(option)}
                  aria-pressed={status === option}
                  data-touch-target
                  className={`px-2 py-1 font-mono text-[11px] uppercase tracking-[0.08em] ${
                    status === option
                      ? 'border border-[var(--color-ink)] bg-[var(--color-ink)] text-[var(--color-ink-inverted)]'
                      : 'border border-[var(--color-line)] hover:bg-[var(--color-surface-hover)]'
                  }`}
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
                className="ml-auto border border-[var(--color-line)] px-2 py-1 font-mono text-[11px] uppercase tracking-[0.08em] hover:bg-[var(--color-surface-hover)]"
                data-testid="propose-toggle"
                data-touch-target
              >
                {composerOpen ? 'Cancel' : 'Propose edit'}
              </button>
            ) : null}
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
            {error ? (
              <p className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]" role="alert">
                {error}
              </p>
            ) : null}

            {composerOpen ? (
              <section className="space-y-2 border border-[var(--color-line)] p-3" aria-labelledby="propose-heading">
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
                  className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-60"
                >
                  Stage proposal
                </button>
              </section>
            ) : null}

            {proposals.length === 0 ? (
              <p className="text-sm text-[var(--color-muted)]" data-testid="proposals-empty">
                No {status === 'all' ? '' : status} proposals for this artifact.
              </p>
            ) : (
              <ul className="divide-y divide-[var(--color-line)] border border-[var(--color-line)]">
                {proposals.map((proposal) => (
                  <li key={proposal.id}>
                    <button
                      type="button"
                      onClick={() => setSelected(proposal.id)}
                      aria-current={proposal.id === selected}
                      className={`flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left text-sm ${
                        proposal.id === selected ? 'bg-[var(--color-surface-hover)]' : ''
                      }`}
                    >
                      <span className="min-w-0 flex-1 truncate">{proposal.title}</span>
                      <span className="border border-[var(--color-line)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-ink-soft)]">
                        v{proposal.base_version}
                      </span>
                      <span
                        className={`border px-2 py-0.5 font-mono text-[11px] ${
                          proposal.status === 'merged'
                            ? 'border-[var(--color-success)] bg-[var(--color-success-soft)] text-[var(--color-success)]'
                            : proposal.status === 'rejected'
                              ? 'border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
                              : 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]'
                        }`}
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

            {active ? (
              <section className="space-y-2" aria-labelledby="proposal-detail">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 id="proposal-detail" className="font-mono text-sm text-[var(--color-ink)]">
                    {active.title}
                  </h3>
                  <span className="text-xs text-[var(--color-muted)]">
                    {active.author_email ?? active.author_via} · base v{active.base_version}
                    {active.merged_version ? ` → merged v${active.merged_version}` : ''}
                  </span>
                </div>
                {active.summary ? <p className="text-sm text-[var(--color-ink-soft)]">{active.summary}</p> : null}
                {active.rejection_reason ? (
                  <p className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-2 py-1 text-xs text-[var(--color-muted)]">
                    Rejected: {active.rejection_reason}
                  </p>
                ) : null}

                {conflict ? (
                  <div className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-2 text-xs text-[var(--color-warning)]" role="alert">
                    <p>{conflict.message}</p>
                    <button
                      type="button"
                      onClick={() => void merge(active.id, true)}
                      className="mt-2 border border-[var(--color-warning)] px-2 py-1 font-mono text-[11px] uppercase tracking-[0.08em]"
                      data-testid="proposal-force-merge"
                      data-touch-target
                    >
                      Merge anyway
                    </button>
                  </div>
                ) : null}

                {active.status === 'open' && canReview ? (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void merge(active.id)}
                      disabled={busy}
                      className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-60"
                      data-testid="proposal-accept"
                      data-touch-target
                    >
                      Accept &amp; merge
                    </button>
                    <button
                      type="button"
                      onClick={() => void reject(active.id)}
                      disabled={busy}
                      className="border border-[var(--color-danger)] px-3 py-1.5 text-sm text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)] disabled:opacity-60"
                      data-testid="proposal-reject"
                      data-touch-target
                    >
                      Reject
                    </button>
                  </div>
                ) : null}

                {diffError ? (
                  <p className="text-sm text-[var(--color-danger)]">{diffError}</p>
                ) : diff ? (
                  <>
                    <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                      +{diff.additions} −{diff.deletions}
                    </p>
                    <div data-testid="proposal-diff">
                      <DiffView unified={diff.unified} />
                    </div>
                  </>
                ) : (
                  <p className="text-sm text-[var(--color-muted)]">Loading diff…</p>
                )}
              </section>
            ) : null}
          </div>

          <Dialog.Close
            className="absolute right-3 top-2.5 grid h-9 w-9 place-items-center text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)]"
            aria-label="Close proposals drawer"
          >
            <span aria-hidden="true">✕</span>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

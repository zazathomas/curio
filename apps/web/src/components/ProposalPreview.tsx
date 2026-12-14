import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiError, api, type ProposalChecksView, type ProposalRenderDoc } from '../lib/api';
import {
  CHECK_VIEWPORT_ORDER,
  buildProposalSubmitInput,
  checkStatusLabel,
  checkStatusTone,
  proposalFrameSource,
  runCheckFrame,
  type BrowserCheckViewport,
  type CheckFrameHandle,
  type CheckFrameResult,
  type CheckFrameSource,
} from '../lib/browserChecks';
import { CHECK_PRIMARY, CHECK_SECONDARY, CheckPreview, CheckReport, RecordedRunRow } from './BrowserChecks';
import { useToast } from './ToastProvider';
import { useAnnounce } from './LiveAnnouncer';
import { ProposalComparison, type ProposalViewMode } from './ProposalComparison';
import type { ProposalComparison as ProposalComparisonData } from '../lib/proposalComparison';

/**
 * Preview of one proposal for an authorized HTML/React reviewer.
 *
 * The top of the panel is preview-first: the exact base version and the exact staged output are
 * loaded together, labelled with their versions/digests and rendered side by side, each in an
 * opaque `sandbox="allow-scripts"` frame with no privileged bridge (every capability call is
 * refused). Beside them, bounded metadata separates inferred runtime use from the declarations
 * and grants the artifact already has. The startup checks run the same two viewports as the
 * artifact's own checks, always on the *proposed* output, and are recorded on this proposal
 * alone: they never publish, merge, or change a share outcome, and a pass says only that both
 * previews started without errors.
 *
 * Every descriptor and run is numbered: a response that lands after the reviewer switched
 * proposals (the drawer mounts one instance per proposal) or closed the drawer is discarded.
 */

interface StartupRun {
  id: number;
  phase: 'running' | 'done' | 'cancelled';
  source: CheckFrameSource;
  contentSha256: string;
  desktop: CheckFrameResult | null;
  mobile: CheckFrameResult | null;
}

export function ProposalPreview({
  slug,
  proposalId,
  baseVersion,
  canRun,
  comparison,
  onAvailability,
  mode = 'both',
  onModeChange,
  currentLabel = 'Current',
  proposedLabel = 'Proposed',
}: {
  slug: string;
  proposalId: string;
  /** The proposal's base version, labelled on the current side so the reviewer sees which exact version it is. */
  baseVersion: number;
  /** Reviewers (editor or above) may run and record; the server enforces the same rule. */
  canRun: boolean;
  /** Bounded comparison metadata from the same diff read (null when an older server omitted it). */
  comparison: ProposalComparisonData | null;
  onAvailability: (value: 'loading' | 'ready' | 'failed') => void;
  /** The intro switch's rendered-comparison mode, shared with the review view. */
  mode?: ProposalViewMode;
  onModeChange?: (mode: ProposalViewMode) => void;
  currentLabel?: string;
  proposedLabel?: string;
}) {
  const toast = useToast();
  const announce = useAnnounce();

  const [checks, setChecks] = useState<ProposalChecksView | null>(null);
  const [checksError, setChecksError] = useState<string | null>(null);

  const [preparing, setPreparing] = useState(false);
  const [runDocError, setRunDocError] = useState<string | null>(null);
  const [run, setRun] = useState<StartupRun | null>(null);
  const runSeqRef = useRef(0);
  const runRef = useRef<StartupRun | null>(null);
  runRef.current = run;
  const [submitState, setSubmitState] = useState<'idle' | 'submitting' | 'submitted'>('idle');
  const [notice, setNotice] = useState<string | null>(null);
  const desktopRef = useRef<HTMLIFrameElement | null>(null);
  const mobileRef = useRef<HTMLIFrameElement | null>(null);
  const handlesRef = useRef<CheckFrameHandle[]>([]);

  const loadSeqRef = useRef(0);
  /** Recorded runs of this proposal; numbered so a late response for a proposal the reviewer left never lands. */
  const loadChecks = useCallback(async (): Promise<void> => {
    const request = ++loadSeqRef.current;
    setChecks(null);
    setChecksError(null);
    try {
      const view = await api.proposalChecks(slug, proposalId);
      if (request !== loadSeqRef.current) return;
      setChecks(view.proposal_id === proposalId ? view : null);
    } catch (err) {
      if (request !== loadSeqRef.current) return;
      // Fail closed: unknown availability never offers a run.
      setChecksError(err instanceof ApiError ? err.message : 'Could not load the recorded checks.');
    }
  }, [slug, proposalId]);

  useEffect(() => {
    void loadChecks();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadChecks]);

  // Ignore late render documents after the proposal changed or the drawer closed.
  useLayoutEffect(
    () => () => {
      runSeqRef.current += 1;
    },
    [slug, proposalId],
  );

  const source = run?.source;
  const checksLive = run !== null && run.phase !== 'cancelled' && canRun;
  const runId = run?.id;
  useLayoutEffect(() => {
    if (runId === undefined || !checksLive || !source) return;
    const id = runId;
    const start = (target: BrowserCheckViewport): CheckFrameHandle | null => {
      const element = target === 'desktop' ? desktopRef.current : mobileRef.current;
      return element
        ? runCheckFrame(element, target, { srcdoc: source.kind === 'srcdoc' ? source.srcDoc : undefined })
        : null;
    };
    const handles = CHECK_VIEWPORT_ORDER.map(start);
    handlesRef.current = handles.filter((handle): handle is CheckFrameHandle => handle !== null);
    void Promise.all(handles.map((handle) => (handle ? handle.result : Promise.resolve(null)))).then((results) => {
      if (runRef.current?.id !== id) return;
      const [desktop, mobile] = results;
      if (!desktop || !mobile || desktop.status === 'cancelled' || mobile.status === 'cancelled') {
        setRun((current) => (current && current.id === id ? { ...current, phase: 'cancelled' } : current));
        return;
      }
      setRun((current) => (current && current.id === id ? { ...current, phase: 'done', desktop, mobile } : current));
    });
    return () => {
      for (const handle of handles) handle?.cancel();
      handlesRef.current = [];
    };
    // Keyed on the run id and whether the frames are live: a completed run keeps its previews.
  }, [runId, checksLive, source]);

  const checksAvailable = checks?.enabled === true && checks.applicable && checks.proposal_id === proposalId;
  const canRunChecks = checksAvailable && checks.proposal_status === 'open' && canRun;
  const running = run?.phase === 'running';

  /** Mint a fresh descriptor per click (render URLs expire) and run both viewports on the proposed output. */
  const startRun = async (): Promise<void> => {
    if (preparing || !canRunChecks) return;
    const id = ++runSeqRef.current;
    setRun(null);
    setPreparing(true);
    setRunDocError(null);
    setNotice(null);
    setSubmitState('idle');
    try {
      const descriptor: ProposalRenderDoc = await api.proposalRenderDoc(slug, proposalId, 'staged');
      if (id !== runSeqRef.current) return;
      const next = proposalFrameSource(descriptor, proposalId, 'staged');
      if (!next) throw new Error('No render document for the proposed output.');
      setRun({ id, phase: 'running', source: next.source, contentSha256: next.contentSha256, desktop: null, mobile: null });
    } catch (err) {
      if (id === runSeqRef.current) setRunDocError(err instanceof ApiError ? err.message : 'Could not load the proposed output.');
    } finally {
      if (id === runSeqRef.current) setPreparing(false);
    }
  };

  const cancelRun = (): void => {
    for (const handle of handlesRef.current) handle.cancel();
    handlesRef.current = [];
    setRun((current) => (current ? { ...current, phase: 'cancelled' } : current));
    setNotice('Run cancelled. Nothing was recorded.');
  };

  // Only a completed run of the proposed output can be recorded, and only on an open proposal.
  const input = run?.phase === 'done' ? buildProposalSubmitInput(run.contentSha256, run.desktop, run.mobile) : null;
  const submittable = input !== null && canRunChecks;

  const submit = async (): Promise<void> => {
    if (!input || !submittable || submitState === 'submitting') return;
    setSubmitState('submitting');
    try {
      const recorded = await api.submitProposalChecks(slug, proposalId, input);
      setSubmitState('submitted');
      const tone = checkStatusTone(recorded.status);
      const title = `Findings recorded on this proposal: ${checkStatusLabel(recorded.status).toLowerCase()}.`;
      toast({ title, tone: tone === 'neutral' ? 'info' : tone });
      announce(title);
      await loadChecks();
    } catch (err) {
      setSubmitState('idle');
      const message =
        err instanceof ApiError && err.code === 'proposal_output_mismatch'
          ? 'The proposed output changed since these previews were loaded. Run the checks again, then record.'
          : err instanceof ApiError
            ? err.message
            : 'Could not record the findings.';
      toast({ title: message, tone: 'danger' });
    }
  };

  return (
    <section
      className="rs-preview space-y-3 text-sm text-[var(--color-ink)]"
      aria-labelledby="proposal-preview-heading"
      data-testid="proposal-preview"
    >
      <div className="space-y-1">
        <h4 id="proposal-preview-heading" className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
          Preview proposed change
        </h4>
      </div>

      <ProposalComparison
        slug={slug}
        proposalId={proposalId}
        baseVersion={baseVersion}
        comparison={comparison}
        onAvailability={onAvailability}
        mode={mode}
        onModeChange={onModeChange}
        currentLabel={currentLabel}
        proposedLabel={proposedLabel}
      />

      <div className="space-y-2 border-t border-[var(--color-line)] pt-3" data-testid="proposal-checks">
        <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">Startup checks · proposed output</p>
        <p className="text-xs text-[var(--color-muted)]">
          Runs the proposed output — never the base — at desktop and mobile widths in your browser and records what was
          observed while it started, on this proposal only.
        </p>

        {checksError ? (
          <p role="alert" className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-2 text-xs text-[var(--color-danger)]">
            Recorded checks could not be loaded: {checksError}
          </p>
        ) : null}
        {checks && !checks.enabled ? (
          <p role="status" data-testid="proposal-checks-disabled" className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-2 text-xs text-[var(--color-ink-soft)]">
            Browser checks are turned off on this deployment (ARTIFACT_CHECKS_ENABLED=false). Previews cannot be run or recorded here.
          </p>
        ) : null}
        {checks && !checks.applicable ? (
          <p role="status" data-testid="proposal-checks-not-applicable" className="text-xs text-[var(--color-muted)]">
            Browser checks run on HTML and React artifacts only.
          </p>
        ) : null}
        {checks && checks.proposal_status !== 'open' ? (
          <p role="status" data-testid="proposal-checks-closed" className="text-xs text-[var(--color-muted)]">
            This proposal is {checks.proposal_status}; startup checks can only be recorded while it is open.
          </p>
        ) : null}
        {!canRun ? (
          <p role="status" data-testid="proposal-checks-read-only" className="text-xs text-[var(--color-muted)]">
            You need review rights to run checks on this proposal. Recorded findings are shown below.
          </p>
        ) : null}

        {runDocError ? (
          <p role="alert" className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-2 text-xs text-[var(--color-danger)]">
            The proposed output could not be loaded: {runDocError}
          </p>
        ) : null}
        {notice ? (
          <p role="status" data-testid="proposal-checks-notice" className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-2 text-xs text-[var(--color-warning)]">
            {notice}
          </p>
        ) : null}

        {run && run.phase !== 'cancelled' && canRun ? (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" data-testid="proposal-checks-previews">
            {CHECK_VIEWPORT_ORDER.map((target) => (
              <CheckPreview
                key={`${run.id}-${target}`}
                viewport={target}
                source={run.source}
                frameRef={target === 'desktop' ? desktopRef : mobileRef}
              />
            ))}
          </div>
        ) : null}

        {run?.phase === 'done' && run.desktop && run.mobile ? (
          <CheckReport desktop={run.desktop} mobile={run.mobile} />
        ) : null}
        {submitState === 'submitted' ? (
          <p role="status" data-testid="proposal-checks-submitted" className="text-xs text-[var(--color-success)]">
            Findings recorded on this proposal. They stay with the proposal: no version, merge, or share is affected.
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {running ? (
            <button type="button" onClick={cancelRun} className={CHECK_SECONDARY} data-testid="proposal-checks-cancel">
              Cancel run
            </button>
          ) : canRunChecks ? (
            <button type="button" onClick={() => void startRun()} disabled={preparing} className={CHECK_PRIMARY} data-testid="proposal-checks-run">
              {preparing ? 'Loading previews…' : run?.phase === 'done' ? 'Run checks again' : 'Run startup checks'}
            </button>
          ) : null}
          {run?.phase === 'done' && input ? (
            <button
              type="button"
              onClick={() => void submit()}
              disabled={!submittable || submitState === 'submitting'}
              className={CHECK_PRIMARY}
              data-testid="proposal-checks-submit"
            >
              {submitState === 'submitting' ? 'Recording…' : 'Record findings for this proposal'}
            </button>
          ) : null}
        </div>

        {checks && checks.runs.length > 0 ? (
          <div className="text-xs text-[var(--color-ink-soft)]" data-testid="proposal-checks-recorded">
            <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">Recorded on this proposal</p>
            <ul className="mt-1 space-y-1">
              {checks.runs.map((recorded) => (
                <RecordedRunRow key={recorded.id} run={recorded} />
              ))}
            </ul>
          </div>
        ) : checks && canRunChecks ? (
          <p className="text-xs text-[var(--color-muted)]" data-testid="proposal-checks-never-recorded">
            Not checked yet. Run the proposed output, read what was observed, then record the findings on this proposal.
          </p>
        ) : null}

        <p className="text-xs text-[var(--color-muted)]" data-testid="proposal-checks-scope">
          Checks observe startup only, in this browser, on the proposed output. They do not exercise interactions, never
          publish, merge, or change sharing, and a pass is not a guarantee for other browsers or that the output looks right.
        </p>
      </div>
    </section>
  );
}

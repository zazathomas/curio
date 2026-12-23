import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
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
import { ProposalComparison, ProposalComparisonDetails, type ProposalViewMode } from './ProposalComparison';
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
  previewOpen = true,
  onPreviewOpenChange,
  supporting,
  patch,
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
  /** Exact patch, shown in place of the rendered sides in Changes mode. The sides stay mounted
      (hidden) so readiness, running checks and risk warnings survive the switch. */
  patch?: ReactNode;
  /** Rendered comparison visibility, shared with the review view's toggle. */
  previewOpen?: boolean;
  onPreviewOpenChange?: ((open: boolean) => void) | undefined;
  /** Exact staged diff / supporting changes rendered inside the closed Details disclosure. */
  supporting?: ReactNode | undefined;
}) {
  const toast = useToast();
  const announce = useAnnounce();

  const [checks, setChecks] = useState<ProposalChecksView | null>(null);
  const [checksError, setChecksError] = useState<string | null>(null);
  const [digests, setDigests] = useState<{ base: string | null; staged: string | null }>({ base: null, staged: null });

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

  const latestRecorded = checks && checks.runs.length > 0 ? checks.runs[checks.runs.length - 1] : null;

  return (
    <section
      className="rs-preview space-y-3 text-sm text-[var(--color-ink)]"
      aria-label="Proposal preview"
      data-testid="proposal-preview"
    >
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
        previewOpen={previewOpen}
        onPreviewToggle={onPreviewOpenChange && mode !== 'changes' ? () => onPreviewOpenChange(!previewOpen) : undefined}
        onDigestsChange={setDigests}
      />

      {mode === 'changes' ? patch : null}

      <div className="proposal-checks-bar" data-testid="proposal-checks">
        <div className="proposal-checks-bar__summary">
          <span className="proposal-checks-bar__label">Startup checks</span>
          {checksError ? (
            <p role="alert" className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-2 text-xs text-[var(--color-danger)]">
              Recorded checks could not be loaded: {checksError}
            </p>
          ) : null}
          {checks && !checks.enabled ? (
            <p role="status" data-testid="proposal-checks-disabled" className="text-xs text-[var(--color-ink-soft)]">
              Browser checks are turned off on this deployment (ARTIFACT_CHECKS_ENABLED=false).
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
          {latestRecorded ? (
            <span
              className="proposal-checks-bar__result"
              data-testid="proposal-checks-recorded"
              data-status={latestRecorded.status}
            >
              Latest recorded: {checkStatusLabel(latestRecorded.status)} · desktop{' '}
              {checkStatusLabel(latestRecorded.desktop.outcome).toLowerCase()} · mobile{' '}
              {checkStatusLabel(latestRecorded.mobile.outcome).toLowerCase()}
            </span>
          ) : checks && canRunChecks ? (
            <span className="text-xs text-[var(--color-muted)]" data-testid="proposal-checks-never-recorded">
              Not checked yet.
            </span>
          ) : null}
        </div>
        <div className="proposal-checks-bar__actions">
          {running ? (
            <button
              type="button"
              onClick={cancelRun}
              className={CHECK_SECONDARY}
              data-testid="proposal-checks-cancel"
              data-touch-target
            >
              Cancel run
            </button>
          ) : canRunChecks ? (
            <button
              type="button"
              onClick={() => void startRun()}
              disabled={preparing}
              className={CHECK_PRIMARY}
              data-testid="proposal-checks-run"
              data-touch-target
            >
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
              data-touch-target
            >
              {submitState === 'submitting' ? 'Recording…' : 'Record findings for this proposal'}
            </button>
          ) : null}
        </div>
      </div>

      {submitState === 'submitted' ? (
        <p role="status" data-testid="proposal-checks-submitted" className="text-xs text-[var(--color-success)]">
          Findings recorded on this proposal. They stay with the proposal: no version, merge, or share is affected.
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

      <div data-testid="proposal-technical">
        <details className="review-technical" data-testid="proposal-context" id="proposal-source" tabIndex={-1}>
          <summary data-touch-target>Details</summary>
          <div className="review-technical__body">
            <ProposalComparisonDetails comparison={comparison} digests={digests} />
            <div className="proposal-checks-details" data-testid="proposal-checks-details">
              <p className="text-xs text-[var(--color-muted)]">
                Runs the proposed output — never the base — at desktop and mobile widths in your browser and records what
                was observed while it started, on this proposal only.
              </p>
              {checks && checks.runs.length > 0 ? (
                <div className="text-xs text-[var(--color-ink-soft)]" data-testid="proposal-checks-history">
                  <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                    Recorded on this proposal
                  </p>
                  <ul className="mt-1 space-y-1">
                    {checks.runs.map((recorded) => (
                      <RecordedRunRow key={recorded.id} run={recorded} />
                    ))}
                  </ul>
                </div>
              ) : null}
              <p className="text-xs text-[var(--color-muted)]" data-testid="proposal-checks-scope">
                Checks observe startup only, in this browser, on the proposed output. They do not exercise interactions,
                never publish, merge, or change sharing, and a pass is not a guarantee for other browsers or that the
                output looks right.
              </p>
            </div>
            {supporting}
          </div>
        </details>
      </div>
    </section>
  );
}

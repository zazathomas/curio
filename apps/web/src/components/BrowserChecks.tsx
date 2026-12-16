import { SRCDOC_HOST_PATH } from '../lib/sandboxMount';
import { CopyLinkButton } from './ui/CopyLinkButton';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ApiError, api } from '../lib/api';
import {
  CHECK_VIEWPORTS,
  CHECK_VIEWPORT_ORDER,
  buildSubmitInput,
  checkFrameSource,
  checkStatusLabel,
  checkStatusTone,
  describeFrame,
  describeRun,
  fetchBrowserChecks,
  runCheckFrame,
  submitBrowserChecks,
  type BrowserCheckOutcome,
  type BrowserCheckRunView,
  type BrowserCheckViewport,
  type BrowserChecksView,
  type CheckFrameHandle,
  type CheckFrameResult,
  type CheckFrameSource,
} from '../lib/browserChecks';
import { useToast } from './ToastProvider';
import { useAnnounce } from './LiveAnnouncer';

/**
 * Browser checks (reviewer's browser): the exact version's render document runs in a desktop
 * and a mobile preview, each an opaque-origin `sandbox="allow-scripts"` frame on its own
 * MessageChannel. Findings describe what was observed at startup only; a run is recorded
 * solely when both previews completed and the version on screen is still the one checked.
 */

export interface BrowserChecksViewSource {
  view: BrowserChecksView | null;
  error: string | null;
  reload: () => Promise<void>;
}

/** Effective availability and the exact-version findings, for people with a role on the artifact. */
export function useBrowserChecksView(slug: string, version: number | null, allowed: boolean): BrowserChecksViewSource {
  const [view, setView] = useState<BrowserChecksView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const load = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current;
    if (!allowed || !slug || version === null) {
      setView(null);
      setError(null);
      return;
    }
    try {
      const next = await fetchBrowserChecks(slug, version);
      if (seq !== seqRef.current) return;
      setView(next.version === version ? next : null);
      setError(null);
    } catch (err) {
      if (seq !== seqRef.current) return;
      // Fail closed: unknown availability never offers a run.
      setView(null);
      setError(err instanceof ApiError ? err.message : 'Could not load browser checks.');
    }
  }, [allowed, slug, version]);
  useEffect(() => {
    void load();
  }, [load]);
  return { view, error, reload: load };
}

export interface BrowserChecksProps {
  slug: string;
  /** The exact version on screen; runs and records are pinned to it. */
  version: number;
  latestVersion: number;
  /** Editor or above: only they may run and record (the server enforces the same). */
  canRun: boolean;
  /** Owners may share from here; findings never gate sharing. */
  canShare: boolean;
  view: BrowserChecksView | null;
  viewError: string | null;
  onReloadView: () => Promise<void>;
  onShare: () => void;
  onClose: () => void;
}

interface CheckRun {
  source: CheckFrameSource;
  id: number;
  version: number;
  phase: 'running' | 'done' | 'cancelled';
  desktop: CheckFrameResult | null;
  mobile: CheckFrameResult | null;
}

const TONE_TEXT: Record<'success' | 'danger' | 'warning' | 'neutral', string> = {
  success: 'text-[var(--color-success)]',
  danger: 'text-[var(--color-danger)]',
  warning: 'text-[var(--color-warning)]',
  neutral: 'text-[var(--color-muted)]',
};
const TONE_DOT: Record<'success' | 'danger' | 'warning' | 'neutral', string> = {
  success: 'bg-[var(--color-success)]',
  danger: 'bg-[var(--color-danger)]',
  warning: 'bg-[var(--color-warning)]',
  neutral: 'bg-[var(--color-line-strong)]',
};

export const CHECK_BUTTON =
  'inline-flex items-center gap-1.5 border px-3 py-1.5 text-xs font-medium disabled:opacity-50';
export const CHECK_PRIMARY = `${CHECK_BUTTON} border-[var(--color-ink)] bg-[var(--color-ink)] text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]`;
export const CHECK_SECONDARY = `${CHECK_BUTTON} border-[var(--color-line-strong)] bg-[var(--color-surface)] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]`;

export function BrowserChecks({
  slug,
  version,
  latestVersion,
  canRun,
  canShare,
  view,
  viewError,
  onReloadView,
  onShare,
  onClose,
}: BrowserChecksProps) {
  const toast = useToast();
  const announce = useAnnounce();
  const [preparing, setPreparing] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);
  const [run, setRun] = useState<CheckRun | null>(null);
  const runSeqRef = useRef(0);
  const runRef = useRef<CheckRun | null>(null);
  runRef.current = run;
  const [submitState, setSubmitState] = useState<'idle' | 'submitting' | 'submitted'>('idle');
  const [notice, setNotice] = useState<string | null>(null);
  const desktopRef = useRef<HTMLIFrameElement | null>(null);
  const mobileRef = useRef<HTMLIFrameElement | null>(null);
  const handlesRef = useRef<CheckFrameHandle[]>([]);

  // Ignore late render documents after navigation, permission changes, or unmount.
  useLayoutEffect(() => {
    setPreparing(false);
    setDocError(null);
    return () => { runSeqRef.current += 1; };
  }, [slug, version, canRun, view?.enabled]);

  // A version switch discards whatever run was on screen: its findings describe another version.
  useEffect(() => {
    const previous = runRef.current;
    setRun(null);
    setSubmitState('idle');
    if (previous && previous.phase === 'running') {
      setNotice(`The run for v${previous.version} was discarded when you switched to v${version}. Nothing was recorded.`);
    }
  }, [slug, version]);

  const source = run?.source;
  const framesLive = run !== null && run.version === version && run.phase !== 'cancelled' && canRun && view?.enabled === true;
  const runId = run?.id;
  useLayoutEffect(() => {
    if (runId === undefined || !framesLive || !source) return;
    const id = runId;
    const start = (viewport: BrowserCheckViewport): CheckFrameHandle | null => {
      const element = viewport === 'desktop' ? desktopRef.current : mobileRef.current;
      return element ? runCheckFrame(element, viewport, { srcdoc: source.kind === 'srcdoc' ? source.srcDoc : undefined }) : null;
    };
    const handles = CHECK_VIEWPORT_ORDER.map(start);
    handlesRef.current = handles.filter((handle): handle is CheckFrameHandle => handle !== null);
    void Promise.all(handles.map((handle) => (handle ? handle.result : Promise.resolve(null)))).then((results) => {
      // A newer run (or a version switch) supersedes this one; its results are dropped.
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
  }, [runId, framesLive, source]);

  const enabled = view?.enabled === true && view.applicable && view.slug === slug && view.version === version;

  const startRun = async (): Promise<void> => {
    if (preparing || !enabled || !canRun) return;
    const id = ++runSeqRef.current;
    setRun(null);
    setPreparing(true);
    setDocError(null);
    setNotice(null);
    setSubmitState('idle');
    try {
      // Render URLs (including assets inside srcdoc) expire. Mint once per click,
      // not per panel visit; both viewport frames use this same version's document.
      const doc = await api.renderDoc(slug, version);
      if (id !== runSeqRef.current) return;
      const next = checkFrameSource(doc, version);
      if (!next) throw new Error('No render document for the selected version.');
      setRun({ id, source: next, version, phase: 'running', desktop: null, mobile: null });
    } catch (err) {
      if (id === runSeqRef.current) setDocError(err instanceof Error ? err.message : 'Could not load preview.');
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

  // Only a completed run for the version still on screen can be recorded.
  const input = run?.phase === 'done' ? buildSubmitInput(run.version, run.desktop, run.mobile) : null;
  const submittable = input !== null && run?.version === version && canRun && enabled;

  const submit = async (): Promise<void> => {
    if (!input || !submittable || submitState === 'submitting') return;
    setSubmitState('submitting');
    try {
      const recorded = await submitBrowserChecks(slug, input);
      setSubmitState('submitted');
      const statusTone = checkStatusTone(recorded.status);
      const title = `Findings for v${recorded.version} recorded: ${checkStatusLabel(recorded.status).toLowerCase()}.`;
      toast({ title, tone: statusTone === 'neutral' ? 'info' : statusTone });
      announce(title);
      await onReloadView();
    } catch (err) {
      setSubmitState('idle');
      toast({ title: err instanceof ApiError ? err.message : 'Could not record the findings.', tone: 'danger' });
    }
  };

  const status = view?.status ?? null;
  const tone = checkStatusTone(status);
  const isLatest = version === latestVersion;

  return (
    <section
      className="flex flex-col gap-4 border border-[var(--color-line)] bg-[var(--color-surface)] p-4 text-sm text-[var(--color-ink)]"
      data-testid="browser-checks"
      aria-labelledby="browser-checks-heading"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 id="browser-checks-heading" className="font-mono text-base font-medium">
            Browser checks · v{version}
          </h2>
          <p className="mt-1 max-w-3xl text-xs text-[var(--color-muted)]">
            Runs this exact version in desktop and mobile previews in your browser and records what
            was observed while it started. Storage, AI, connector and download requests are denied
            during a check, and nothing is shared or granted.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 border border-[var(--color-line)] px-2 py-1 font-mono text-[11px] ${TONE_TEXT[tone]}`}
            data-testid="checks-status"
          >
            <span aria-hidden="true" className={`h-1.5 w-1.5 ${TONE_DOT[tone]}`} />
            {view ? (view.enabled ? `Latest: ${checkStatusLabel(status).toLowerCase()}` : 'Disabled') : 'Unavailable'}
          </span>
          <CopyLinkButton testId="checks-copy-link" />
          <button type="button" onClick={onClose} className={CHECK_SECONDARY} data-testid="checks-close">
            Back to preview
          </button>
        </div>
      </header>

      {viewError ? (
        <p className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-3 text-xs text-[var(--color-danger)]" role="alert">
          Browser checks could not be loaded: {viewError}{' '}
          <button type="button" onClick={() => void onReloadView()} className="underline">
            Retry
          </button>
        </p>
      ) : null}

      {view && !view.enabled ? (
        <p
          className="border border-[var(--color-line)] bg-[var(--color-surface-weak)] p-3 text-xs text-[var(--color-ink-soft)]"
          role="status"
          data-testid="checks-disabled"
        >
          Browser checks are turned off on this deployment (ARTIFACT_CHECKS_ENABLED=false). Previews
          cannot be run or recorded here.
        </p>
      ) : null}

      {view && !view.applicable ? (
        <p className="text-xs text-[var(--color-muted)]" role="status" data-testid="checks-not-applicable">
          Browser checks run on HTML and React artifacts only.
        </p>
      ) : null}

      {enabled && !canRun ? (
        <p className="text-xs text-[var(--color-muted)]" role="status" data-testid="checks-read-only">
          You need edit rights to run checks for this artifact. The latest recorded findings are shown below.
        </p>
      ) : null}

      {docError ? (
        <p className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-3 text-xs text-[var(--color-danger)]" role="alert">
          The preview for v{version} could not be loaded: {docError}
        </p>
      ) : null}

      {notice ? (
        <p className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-3 text-xs text-[var(--color-warning)]" role="status" data-testid="checks-notice">
          {notice}
        </p>
      ) : null}

      {run?.phase === 'done' && run.desktop && run.mobile ? (
        <>
          <CheckReport desktop={run.desktop} mobile={run.mobile} />
          {!isLatest ? (
            <p className="text-xs text-[var(--color-muted)]" data-testid="checks-historical-note">
              These findings are for v{version}; the latest version is v{latestVersion}.
            </p>
          ) : null}
        </>
      ) : null}

      {submitState === 'submitted' ? (
        <p className="text-xs text-[var(--color-success)]" role="status" data-testid="checks-submitted">
          Findings recorded for v{run?.version ?? version}. Agents can read them with{' '}
          <code className="font-mono">curio_get include_checks=true</code>.
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2" data-print-hide>
        {run?.phase === 'running' ? (
          <button type="button" onClick={cancelRun} className={CHECK_SECONDARY} data-testid="checks-cancel">
            Cancel run
          </button>
        ) : enabled && canRun ? (
          <button type="button" onClick={() => void startRun()} disabled={preparing} className={CHECK_PRIMARY} data-testid="checks-run">
            {preparing ? 'Loading previews…' : run ? 'Run again' : 'Run checks'}
          </button>
        ) : null}
        {run?.phase === 'done' && input ? (
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!submittable || submitState === 'submitting'}
            className={CHECK_PRIMARY}
            data-testid="checks-submit"
          >
            {submitState === 'submitting' ? 'Recording…' : `Record findings for v${run.version}`}
          </button>
        ) : null}
        {canShare && run?.phase === 'done' ? (
          <button type="button" onClick={onShare} className={CHECK_SECONDARY} data-testid="checks-share">
            Share…
          </button>
        ) : null}
      </div>

      {run && framesLive && source ? (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" data-testid="checks-previews">
          {CHECK_VIEWPORT_ORDER.map((viewport) => (
            <CheckPreview
              key={`${run.id}-${viewport}`}
              viewport={viewport}
              source={source}
              frameRef={viewport === 'desktop' ? desktopRef : mobileRef}
            />
          ))}
        </div>
      ) : null}

      {view && view.runs.length > 0 ? (
        <div className="text-xs text-[var(--color-ink-soft)]" data-testid="checks-recorded">
          <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">Recorded for v{view.version}</p>
          <ul className="mt-1 space-y-1">
            {view.runs.map((recorded) => (
              <RecordedRunRow key={recorded.id} run={recorded} />
            ))}
          </ul>
        </div>
      ) : view && enabled ? (
        <p className="text-xs text-[var(--color-muted)]" data-testid="checks-never-recorded">
          Not checked yet. Run the previews, read what was observed, then record the findings before sharing.
        </p>
      ) : null}

      <p className="text-xs text-[var(--color-muted)]" data-testid="checks-scope-note">
        Checks observe startup only, in this browser. They do not exercise interactions, and a pass is
        not a guarantee for other browsers or devices. Blank and accessibility hints are bounded
        heuristics from the sampled DOM, never a visual or WCAG conformance judgment.
      </p>
    </section>
  );
}

/** One preview at an explicit CSS viewport, scaled to fit the panel. */
export function CheckPreview({
  viewport,
  source,
  frameRef,
  frameTestId,
}: {
  viewport: BrowserCheckViewport;
  source: CheckFrameSource;
  frameRef: RefObject<HTMLIFrameElement | null>;
  /** Test id of the iframe; defaults to `check-frame-<viewport>`. */
  frameTestId?: string | undefined;
}) {
  const { width, height, label } = CHECK_VIEWPORTS[viewport];
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const element = wrapperRef.current;
    if (!element) return;
    const update = (): void => {
      const available = element.clientWidth;
      setScale(available > 0 ? Math.min(1, available / width) : 1);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [width]);
  return (
    <div className="min-w-0">
      <p className="mb-1 font-mono text-xs text-[var(--color-muted)]">{label}</p>
      <div
        ref={wrapperRef}
        className="overflow-hidden border border-[var(--color-line)] bg-[var(--color-surface-weak)]"
        style={{ height: Math.round(height * scale) }}
        data-testid={`checks-preview-${viewport}`}
      >
        {/* Never add allow-same-origin / allow-top-navigation / allow-popups-to-escape-sandbox. */}
        <iframe
          ref={frameRef}
          title={`Check preview: ${label}`}
          data-testid={frameTestId ?? `check-frame-${viewport}`}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          width={width}
          height={height}
          style={{
            width,
            height,
            border: 0,
            display: 'block',
            background: '#fff',
            transform: `scale(${scale})`,
            transformOrigin: 'top left',
          }}
          src={source.kind === 'origin' ? source.src : SRCDOC_HOST_PATH}
        />
      </div>
    </div>
  );
}

const OUTCOME_TEXT: Record<BrowserCheckOutcome | 'cancelled', string> = {
  pass: 'passed',
  error: 'error',
  inconclusive: 'inconclusive',
  cancelled: 'cancelled',
};

/** What the two previews showed while starting — nothing more. */
export function CheckReport({ desktop, mobile }: { desktop: CheckFrameResult; mobile: CheckFrameResult }) {
  const frames: [BrowserCheckViewport, CheckFrameResult][] = [
    ['desktop', desktop],
    ['mobile', mobile],
  ];
  const summary = describeRun(desktop, mobile);
  return (
    <div
      className={`border p-3 ${summary.tone === 'danger' ? 'border-[var(--color-danger)] bg-[var(--color-danger-soft)]' : summary.tone === 'warning' ? 'border-[var(--color-warning)] bg-[var(--color-warning-soft)]' : 'border-[var(--color-success)] bg-[var(--color-success-soft)]'}`}
      role="status"
      data-testid="checks-report"
    >
      <p className={`font-medium ${TONE_TEXT[summary.tone]}`} data-testid="checks-report-headline">
        {summary.headline}
      </p>
      <dl className="mt-2 grid gap-3 sm:grid-cols-2">
        {frames.map(([viewport, frame]) => {
          const described = describeFrame(frame);
          return (
            <div key={viewport} className="min-w-0" data-testid={`checks-report-${viewport}`} data-outcome={described.outcome}>
              <dt className="font-mono text-xs text-[var(--color-ink-soft)]">
                {CHECK_VIEWPORTS[viewport].label} ·{' '}
                <span className={TONE_TEXT[described.outcome === 'pass' ? 'success' : described.outcome === 'error' ? 'danger' : 'warning']}>
                  {OUTCOME_TEXT[described.outcome]}
                </span>
              </dt>
              <dd className="mt-0.5 text-xs text-[var(--color-ink)]">{described.headline}</dd>
              {described.lines.length > 0 ? (
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-[var(--color-ink-soft)]">
                  {described.lines.map((line, index) => (
                    <li key={index} className="break-words">
                      {line}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          );
        })}
      </dl>
    </div>
  );
}

export function RecordedRunRow({ run }: { run: Pick<BrowserCheckRunView, 'status' | 'desktop' | 'mobile' | 'recorded_at'> }) {
  const tone = checkStatusTone(run.status);
  return (
    <li className="flex flex-wrap items-center gap-2">
      <span aria-hidden="true" className={`h-1.5 w-1.5 ${TONE_DOT[tone]}`} />
      <span className={TONE_TEXT[tone]}>{checkStatusLabel(run.status)}</span>
      <span className="text-[var(--color-muted)]">
        desktop {checkStatusLabel(run.desktop.outcome).toLowerCase()} · mobile {checkStatusLabel(run.mobile.outcome).toLowerCase()} ·{' '}
        <time dateTime={new Date(run.recorded_at).toISOString()}>{new Date(run.recorded_at).toLocaleString()}</time>
      </span>
    </li>
  );
}

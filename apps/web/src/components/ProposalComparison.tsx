import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useSwipe } from '../lib/touch';
import { ApiError, api, type ProposalRenderDoc } from '../lib/api';
import {
  CHECK_VIEWPORTS,
  proposalFrameSource,
  watchPreviewFrame,
  type CheckFrameSource,
} from '../lib/browserChecks';
import { SRCDOC_HOST_PATH } from '../lib/sandboxMount';
import {
  refreshStateLabel,
  runtimeApiLabel,
  shortDigest,
  sourceFileLabel,
  type InferredRuntimeUse,
  type ProposalComparison as ProposalComparisonData,
} from '../lib/proposalComparison';

/**
 * Side-by-side comparison of a proposal's exact base version and exact staged output.
 *
 * Both descriptors load together and are validated against this proposal and side before a
 * single frame is mounted; a late response for a proposal the reviewer already left, or a
 * descriptor for another proposal/side, is discarded. A pruned base shows an explicit
 * unavailable panel — the live version is never substituted. Every frame stays an opaque
 * `sandbox="allow-scripts"` document with every capability call refused.
 *
 * The metadata below the frames separates what was inferred from authored source, what the
 * artifact already declares and grants (inherited, never changed by a proposal), and the live
 * artifact as context only. Connectors are never invoked to produce any of it.
 */

type Side = 'base' | 'staged';

/** How the review shows a proposal: both rendered sides, one side, or the textual changes. */
export type ProposalViewMode = 'both' | 'current' | 'proposed' | 'changes';

type SideState =
  | { phase: 'loading' }
  | { phase: 'ready'; source: CheckFrameSource; contentSha256: string }
  | { phase: 'unavailable'; message: string }
  | { phase: 'error'; message: string };

interface FrameError {
  message: string;
  line: number | null;
  column: number | null;
}

const DENIED_CAPABILITIES_NOTE =
  'Storage, AI, connector and download requests are refused in both frames. Nothing is published or shared.';

function position(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** One labelled frame, scaled to the drawer width without ever changing its CSS viewport. */
function ComparisonFrame({
  side,
  label,
  tone = 'muted',
  state,
  frameStatus,
  frameError,
  cspDirective,
  frameRef,
}: {
  side: Side;
  label: string;
  /** `accent` marks the proposed/merged side; the current side stays quiet. */
  tone?: 'muted' | 'accent';
  state: SideState;
  frameStatus: 'starting' | 'ready';
  frameError: FrameError | null;
  cspDirective: string | null;
  frameRef: RefObject<HTMLIFrameElement | null>;
}) {
  const { width, height } = CHECK_VIEWPORTS.desktop;
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  const source = state.phase === 'ready' ? state.source : null;
  useLayoutEffect(() => {
    const element = wrapperRef.current;
    if (!element) return;
    const update = (): void => {
      const available = element.clientWidth;
      if (available > 0) setScale(Math.min(1, available / width));
    };
    update();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [width, source]);
  return (
    <figure
      className="review-frame min-w-0 space-y-1"
      aria-labelledby={`proposal-comparison-${side}-heading`}
      data-testid={`proposal-comparison-${side}`}
      data-side={side}
      data-state={state.phase}
    >
      <figcaption
        id={`proposal-comparison-${side}-heading`}
        className="review-figcaption flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5"
        data-tone={tone}
      >
        <span className="review-figcaption__label">{label}</span>
      </figcaption>

      {state.phase === 'loading' ? (
        <p className="text-xs text-[var(--color-muted)]" data-testid={`proposal-comparison-loading-${side}`}>
          Loading the exact {side === 'base' ? 'base version' : 'proposed output'}…
        </p>
      ) : null}

      {state.phase === 'unavailable' ? (
        <p
          role="status"
          data-testid={`proposal-comparison-${side}-unavailable`}
          className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-2 text-xs text-[var(--color-warning)]"
        >
          {state.message}
        </p>
      ) : null}

      {state.phase === 'error' ? (
        <p
          role="alert"
          data-testid={`proposal-comparison-${side}-error`}
          className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-2 text-xs text-[var(--color-danger)]"
        >
          {state.message}
        </p>
      ) : null}

      {source ? (
        <div
          ref={wrapperRef}
          className="overflow-hidden border border-[var(--color-line)] bg-[var(--color-surface-weak)]"
          style={{ height: Math.ceil(height * scale) + 2 }}
        >
          {/* Never add allow-same-origin / allow-top-navigation / allow-popups-to-escape-sandbox. */}
          <iframe
            ref={frameRef}
            title={`${label} proposal preview`}
            data-testid={`proposal-comparison-frame-${side}`}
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
      ) : null}

      {source ? (
        <p
          className="font-mono text-[11px] text-[var(--color-muted)]"
          data-testid={`proposal-comparison-status-${side}`}
          data-state={frameStatus}
        >
          {frameStatus === 'ready' ? 'started' : 'starting…'}
        </p>
      ) : null}

      {frameError ? (
        <p
          role="alert"
          data-testid={`proposal-comparison-runtime-error-${side}`}
          className="border border-[var(--color-danger)] bg-[var(--color-danger-soft)] p-2 text-xs text-[var(--color-danger)]"
        >
          Script error: {frameError.message}
          {frameError.line === null
            ? ''
            : frameError.column === null
              ? ` (line ${frameError.line})`
              : ` (line ${frameError.line}, column ${frameError.column})`}
        </p>
      ) : null}

      {cspDirective ? (
        <p
          role="status"
          data-testid={`proposal-comparison-csp-${side}`}
          className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] p-2 text-xs text-[var(--color-warning)]"
        >
          A request was blocked by the sandbox policy ({cspDirective}).
        </p>
      ) : null}
    </figure>
  );
}

function RuntimeUseList({
  items,
  inheritedCapabilities,
  testId,
}: {
  items: InferredRuntimeUse[];
  inheritedCapabilities: readonly string[];
  testId: string;
}) {
  if (items.length === 0) return null;
  return (
    <ul className="mt-1 space-y-1" data-testid={testId}>
      {items.map((use) => {
        const declared = inheritedCapabilities.includes(use.capability);
        return (
          <li key={use.api} className="break-words text-xs text-[var(--color-ink-soft)]">
            <code className="text-[var(--color-ink)]">{runtimeApiLabel(use.api)}</code>
            {' · requires '}
            <code>{use.capability}</code>
            {' · '}
            {declared ? 'declared on the artifact' : 'not declared on the artifact — a merge cannot add it'}
            {use.files_truncated ? <span> · showing {use.files.length} of {use.total_files} matching files</span> : null}
            {use.files.length > 0 ? <span className="text-[var(--color-muted)]"> · {use.files.join(', ')}</span> : null}
          </li>
        );
      })}
    </ul>
  );
}

export function ProposalComparison({
  slug,
  proposalId,
  baseVersion,
  comparison,
  onAvailability,
  mode = 'both',
  onModeChange,
  currentLabel = 'Current',
  proposedLabel = 'Proposed',
  previewOpen = true,
  onPreviewToggle,
  onDigestsChange,
}: {
  slug: string;
  proposalId: string;
  baseVersion: number;
  comparison: ProposalComparisonData | null;
  onAvailability: (value: 'loading' | 'ready' | 'failed') => void;
  /** Controlled by the review intro's Both / Current / Proposed / Changes switch. */
  mode?: ProposalViewMode;
  onModeChange?: (mode: ProposalViewMode) => void;
  /** `Original` once the proposal is decided; the base version is immutable then. */
  currentLabel?: string;
  /** `Merged · vN` on a merged proposal. */
  proposedLabel?: string;
  /** Rendered preview visibility; the toggle stays available in the summary row. */
  previewOpen?: boolean;
  onPreviewToggle?: (() => void) | undefined;
  /** Exact descriptor digests for the supporting Details disclosure. */
  onDigestsChange?: ((digests: { base: string | null; staged: string | null }) => void) | undefined;
}) {
  const resolvedMode: 'both' | 'base' | 'staged' | 'changes' =
    mode === 'current' ? 'base' : mode === 'proposed' ? 'staged' : mode;
  const swipe = useSwipe((direction) => onModeChange?.(direction > 0 ? 'proposed' : 'current'));
  const [base, setBase] = useState<SideState>({ phase: 'loading' });
  const [staged, setStaged] = useState<SideState>({ phase: 'loading' });
  const seqRef = useRef(0);
  const baseFrameRef = useRef<HTMLIFrameElement | null>(null);
  const stagedFrameRef = useRef<HTMLIFrameElement | null>(null);
  const [baseStatus, setBaseStatus] = useState<'starting' | 'ready'>('starting');
  const [stagedStatus, setStagedStatus] = useState<'starting' | 'ready'>('starting');
  const [baseError, setBaseError] = useState<FrameError | null>(null);
  const [stagedError, setStagedError] = useState<FrameError | null>(null);
  const [baseCsp, setBaseCsp] = useState<string | null>(null);
  const [stagedCsp, setStagedCsp] = useState<string | null>(null);

  // Startup diagnostics remain advisory. A missing descriptor or a frame that never
  // completes its handshake, however, cannot serve as an exact preview.
  useEffect(() => {
    if (base.phase === 'error' || base.phase === 'unavailable' || staged.phase === 'error' || staged.phase === 'unavailable') {
      onAvailability('failed');
    } else if (base.phase === 'ready' && staged.phase === 'ready' && baseStatus === 'ready' && stagedStatus === 'ready') {
      onAvailability('ready');
    } else {
      onAvailability('loading');
      const timer = window.setTimeout(() => onAvailability('failed'), 15_000);
      return () => window.clearTimeout(timer);
    }
  }, [base.phase, staged.phase, baseStatus, stagedStatus, onAvailability]);

  // Both exact descriptors load together; identity, proposal and side are validated before use.
  useEffect(() => {
    const request = ++seqRef.current;
    setBase({ phase: 'loading' });
    setStaged({ phase: 'loading' });
    setBaseError(null);
    setStagedError(null);
    setBaseCsp(null);
    setStagedCsp(null);
    const load = (side: Side, apply: (state: SideState) => void): void => {
      api
        .proposalRenderDoc(slug, proposalId, side)
        .then((descriptor: ProposalRenderDoc) => {
          if (request !== seqRef.current) return;
          const next = proposalFrameSource(descriptor, proposalId, side);
          const expectedHash = comparison?.source[side].content_sha256 ?? null;
          const exact =
            next !== null &&
            descriptor.slug === slug &&
            descriptor.base_version === baseVersion &&
            (expectedHash === null || next.contentSha256 === expectedHash);
          if (!next || !exact) {
            // A descriptor for another proposal, side, base version, artifact or digest is never
            // mounted; this is not a pruned base.
            apply({
              phase: 'error',
              message: 'The preview descriptor does not match this proposal, side, base version, or exact comparison digest.',
            });
            return;
          }
          apply({ phase: 'ready', source: next.source, contentSha256: next.contentSha256 });
        })
        .catch((err: unknown) => {
          if (request !== seqRef.current) return;
          const message = err instanceof ApiError ? err.message : 'Could not load this preview.';
          // A pruned base is unavailable, never silently replaced by the live content.
          apply({ phase: side === 'base' ? 'unavailable' : 'error', message });
        });
    };
    load('base', setBase);
    load('staged', setStaged);
    return () => {
      seqRef.current += 1;
    };
  }, [slug, proposalId, baseVersion, comparison]);

  useLayoutEffect(() => {
    if (base.phase !== 'ready') return;
    const frame = baseFrameRef.current;
    if (!frame) return;
    setBaseStatus('starting');
    setBaseError(null);
    setBaseCsp(null);
    const handle = watchPreviewFrame(frame, {
      srcdoc: base.source.kind === 'srcdoc' ? base.source.srcDoc : undefined,
      onReady: () => setBaseStatus('ready'),
      onError: (info) =>
        setBaseError({ message: info.message, line: position(info.line ?? undefined), column: position(info.column ?? undefined) }),
      onCspViolation: (directive) => setBaseCsp(directive),
    });
    return () => handle.dispose();
  }, [base]);

  useLayoutEffect(() => {
    if (staged.phase !== 'ready') return;
    const frame = stagedFrameRef.current;
    if (!frame) return;
    setStagedStatus('starting');
    setStagedError(null);
    setStagedCsp(null);
    const handle = watchPreviewFrame(frame, {
      srcdoc: staged.source.kind === 'srcdoc' ? staged.source.srcDoc : undefined,
      onReady: () => setStagedStatus('ready'),
      onError: (info) =>
        setStagedError({ message: info.message, line: position(info.line ?? undefined), column: position(info.column ?? undefined) }),
      onCspViolation: (directive) => setStagedCsp(directive),
    });
    return () => handle.dispose();
  }, [staged]);

  const inheritedCapabilities = comparison?.inherited.capabilities ?? [];
  const connectorTools = comparison?.inferred.connector_tools;
  const newUses = comparison?.inferred.staged_only ?? [];
  const digestBase = base.phase === 'ready' ? base.contentSha256 : null;
  const digestStaged = staged.phase === 'ready' ? staged.contentSha256 : null;
  useLayoutEffect(() => {
    onDigestsChange?.({ base: digestBase, staged: digestStaged });
  }, [digestBase, digestStaged, onDigestsChange]);

  return (
    <section className="space-y-3" aria-label="Proposal comparison" data-testid="proposal-comparison">
      <div className="rs-compare-summary" data-testid="proposal-comparison-summary">
        {comparison ? (
          <>
            <span className="rs-compare-counts">
              +{comparison.source.additions} −{comparison.source.deletions}
            </span>
            <span>
              {comparison.source.changed
                ? `${comparison.source.files.length} changed file${comparison.source.files.length === 1 ? '' : 's'}`
                : 'No textual change between these exact snapshots'}
            </span>
            <span>· base v{comparison.source.base.version} → proposed</span>
          </>
        ) : (
          <span>Read the exact snapshots below; comparison details are unavailable on this server.</span>
        )}
        {onPreviewToggle ? (
          <button
            type="button"
            onClick={onPreviewToggle}
            aria-expanded={previewOpen}
            className="rs-secondary review-preview-toggle text-xs"
            data-testid="proposal-preview-toggle"
            data-touch-target
          >
            {previewOpen ? 'Hide preview' : 'Show preview'}
          </button>
        ) : null}
      </div>

      {comparison ? (
        <div
          className={`rs-risks${newUses.length > 0 || (connectorTools && (connectorTools.added.length > 0 || connectorTools.undeclared_added.length > 0 || connectorTools.uncertain)) ? ' rs-risks--active' : ''}`}
          data-testid="proposal-comparison-risks"
        >
          {newUses.length > 0 ? (
            <ul className="space-y-1" data-testid="proposal-comparison-new-capabilities">
              {newUses.map((use) => {
                const declared = inheritedCapabilities.includes(use.capability);
                return (
                  <li key={use.api} className="break-words text-xs" data-declared={declared ? 'true' : 'false'}>
                    New runtime use: <code>{runtimeApiLabel(use.api)}</code> requires <code>{use.capability}</code>
                    {declared ? ' (declared on the artifact).' : ' — not declared on the artifact; a merge cannot add it.'}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {connectorTools && connectorTools.added.length > 0 ? (
            <p className="break-words text-xs" data-testid="proposal-comparison-connector-added">
              Added in the proposal: {connectorTools.added.join(', ')}
            </p>
          ) : null}
          {connectorTools && connectorTools.undeclared_added.length > 0 ? (
            <p className="break-words text-xs" data-testid="proposal-comparison-connector-undeclared">
              Not declared on the artifact: {connectorTools.undeclared_added.join(', ')}. A merge inherits the existing
              declarations and cannot add these.
            </p>
          ) : null}
          {connectorTools?.uncertain ? (
            <p className="text-xs" data-testid="proposal-comparison-connector-uncertain">
              Uncertain: at least one connector call has no literal tool name, or the scan reached its bound.
            </p>
          ) : null}
          {newUses.length === 0 && (!connectorTools || connectorTools.added.length === 0) ? (
            <p className="rs-section-note" data-testid="proposal-comparison-risks-none">
              No new capabilities or connector tool references were inferred.
            </p>
          ) : null}
        </div>
      ) : null}

      <div hidden={!previewOpen || resolvedMode === 'changes'}>
        {resolvedMode !== 'changes' ? (
          <div {...swipe} className="touch-only compare-swipe touch-swipe" data-testid="comparison-swipe">
            <span aria-hidden="true">←</span> Swipe here to compare current and proposed <span aria-hidden="true">→</span>
          </div>
        ) : null}
        <div className="review-compare" data-testid="proposal-comparison-sides" data-mode={resolvedMode}>
          <ComparisonFrame
            side="base"
            label={`${currentLabel} · v${baseVersion}`}
            tone="muted"
            state={base}
            frameStatus={baseStatus}
            frameError={baseError}
            cspDirective={baseCsp}
            frameRef={baseFrameRef}
          />
          <ComparisonFrame
            side="staged"
            label={proposedLabel}
            tone="accent"
            state={staged}
            frameStatus={stagedStatus}
            frameError={stagedError}
            cspDirective={stagedCsp}
            frameRef={stagedFrameRef}
          />
        </div>
      </div>
    </section>
  );
}

/** Supporting details for a comparison: explanations, exact digests and bounded metadata. */
export function ProposalComparisonDetails({
  comparison,
  digests,
}: {
  comparison: ProposalComparisonData | null;
  digests: { base: string | null; staged: string | null };
}) {
  const inheritedCapabilities = comparison?.inherited.capabilities ?? [];
  const connectorTools = comparison?.inferred.connector_tools;
  const live = comparison?.live;
  return (
    <>
      <p className="text-xs text-[var(--color-muted)]" data-testid="proposal-comparison-explanation">
        Both sides are the exact stored snapshots, rendered together in separate sandboxes. The live version is never
        substituted for the current version. {DENIED_CAPABILITIES_NOTE}
      </p>
      <div className="rs-digests" data-testid="proposal-comparison-digests">
        <span>
          Current sha256:{' '}
          <code data-testid="proposal-comparison-digest-base">
            {digests.base ? `sha256:${shortDigest(digests.base)}` : '—'}
          </code>
        </span>
        <span>
          Proposed sha256:{' '}
          <code data-testid="proposal-comparison-digest-staged">
            {digests.staged ? `sha256:${shortDigest(digests.staged)}` : '—'}
          </code>
        </span>
      </div>
      <div className="grid gap-3 lg:grid-cols-2" data-testid="proposal-comparison-metadata">
        <section
          className="rs-panel min-w-0"
          aria-labelledby="proposal-comparison-inferred-heading"
          data-testid="proposal-comparison-inferred"
        >
          <h5
            id="proposal-comparison-inferred-heading"
            className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]"
          >
            Inferred runtime use · not a declaration
          </h5>
          {!comparison ? (
            <p className="mt-1 text-xs text-[var(--color-muted)]" data-testid="proposal-comparison-metadata-unavailable">
              This server did not return comparison details. The frames and source diff above still describe the exact
              snapshots.
            </p>
          ) : (
            <>
              <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
                New in the proposed output
              </p>
              <RuntimeUseList
                items={comparison.inferred.staged_only}
                inheritedCapabilities={inheritedCapabilities}
                testId="proposal-comparison-inferred-new"
              />
              {comparison.inferred.staged_only.length === 0 ? (
                <p className="text-xs text-[var(--color-muted)]" data-testid="proposal-comparison-inferred-new-none">
                  No new literal runtime references were inferred.
                </p>
              ) : null}
              <RuntimeUseList
                items={comparison.inferred.base_only}
                inheritedCapabilities={inheritedCapabilities}
                testId="proposal-comparison-inferred-removed"
              />
              {comparison.inferred.base_only.length > 0 ? (
                <p className="text-xs text-[var(--color-muted)]">Removed from the proposed output.</p>
              ) : null}
              <RuntimeUseList
                items={comparison.inferred.unchanged}
                inheritedCapabilities={inheritedCapabilities}
                testId="proposal-comparison-inferred-unchanged"
              />

              {connectorTools && connectorTools.removed.length > 0 ? (
                <p className="mt-2 break-words text-xs text-[var(--color-ink-soft)]" data-testid="proposal-comparison-connector-removed">
                  Removed connector tool references: {connectorTools.removed.join(', ')}
                </p>
              ) : null}

              <p className="mt-2 text-[11px] text-[var(--color-muted)]" data-testid="proposal-comparison-inference-note">
                {comparison.inferred.note}
                {comparison.inferred.truncated ? ' The scan reached its bound, so this list is partial.' : ''}
              </p>
            </>
          )}
        </section>

        <div className="min-w-0 space-y-3">
          <section
            className="rs-panel"
            aria-labelledby="proposal-comparison-inherited-heading"
            data-testid="proposal-comparison-inherited"
          >
            <h5
              id="proposal-comparison-inherited-heading"
              className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]"
            >
              Inherited access · unchanged by this proposal
            </h5>
            {comparison ? (
              <>
                <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
                  <dt className="text-[var(--color-muted)]">Capabilities</dt>
                  <dd data-testid="proposal-comparison-inherited-capabilities">
                    {comparison.inherited.capabilities.length > 0
                      ? comparison.inherited.capabilities.join(', ')
                      : 'none declared'}
                  </dd>
                  <dt className="text-[var(--color-muted)]">Connector tools</dt>
                  <dd className="break-words" data-testid="proposal-comparison-inherited-connector-tools">
                    {comparison.inherited.connector_tools.length > 0
                      ? comparison.inherited.connector_tools.join(', ')
                      : 'none declared'}
                  </dd>
                  <dt className="text-[var(--color-muted)]">Grants</dt>
                  <dd data-testid="proposal-comparison-inherited-grants">
                    inherited unchanged · public link {comparison.inherited.public_link ? 'on' : 'off'}
                  </dd>
                </dl>
                <p className="mt-1 text-[11px] text-[var(--color-muted)]">
                  Approving merges content only: the artifact keeps these declarations and grants. This proposal does
                  not request or change permissions.
                </p>
              </>
            ) : (
              <p className="mt-1 text-xs text-[var(--color-muted)]">Inherited declarations and grants are unavailable.</p>
            )}
          </section>

          <section
            className="rs-panel"
            aria-labelledby="proposal-comparison-live-heading"
            data-testid="proposal-comparison-live"
          >
            <h5
              id="proposal-comparison-live-heading"
              className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]"
            >
              Live artifact · context only
            </h5>
            {live ? (
              <>
                <p className="mt-1 text-xs text-[var(--color-ink-soft)]" data-testid="proposal-comparison-live-version">
                  Live v{live.version}
                  {live.base_is_live ? ' · the base is currently live' : ' · the artifact has moved past the base'}
                </p>
                <p
                  className="mt-1 text-xs text-[var(--color-ink-soft)]"
                  data-testid="proposal-comparison-live-refresh"
                  data-state={live.refresh.state}
                >
                  {refreshStateLabel(live.refresh.state)}
                </p>
                <p className="mt-1 text-[11px] text-[var(--color-muted)]">
                  Safe refresh status only: no fetched values, connector names, arguments, identities or errors are shown.
                  Live data is never rendered in either frame in place of an exact snapshot, and no connector is invoked
                  to produce this context.
                </p>
              </>
            ) : (
              <p className="mt-1 text-xs text-[var(--color-muted)]">Live context is unavailable.</p>
            )}
          </section>
        </div>
      </div>

      {comparison ? (
        <section
          className="rs-panel text-xs"
          aria-labelledby="proposal-comparison-source-heading"
          data-testid="proposal-comparison-source"
        >
          <h5
            id="proposal-comparison-source-heading"
            className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]"
          >
            Source changes · exact snapshots
          </h5>
          <p className="mt-1 font-mono text-[11px] text-[var(--color-muted)]">
            +{comparison.source.additions} −{comparison.source.deletions} · base v{comparison.source.base.version} →
            proposed
          </p>
          {comparison.source.file_totals ? (
            <p className="mt-1" data-testid="proposal-file-totals">
              {comparison.source.file_totals.modified} modified · {comparison.source.file_totals.added} added ·{' '}
              {comparison.source.file_totals.removed} removed · {comparison.source.file_totals.unchanged} unchanged
            </p>
          ) : null}
          {comparison.source.files.length > 0 ? (
            <ul className="mt-1 space-y-0.5 text-[var(--color-ink-soft)]" data-testid="proposal-comparison-source-files">
              {comparison.source.files.map((file) => (
                <li key={file.file}>
                  <span className="font-mono">{file.file}</span> · {sourceFileLabel(file)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-[var(--color-muted)]">No textual changes.</p>
          )}
          {comparison.source.files_truncated ? (
            <p className="mt-1 text-[var(--color-muted)]">Showing {comparison.source.files.length} files, with changes first.</p>
          ) : null}
        </section>
      ) : null}
    </>
  );
}

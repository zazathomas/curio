/**
 * Browser-native artifact checks: the exact version's render document is loaded twice in the
 * reviewer's own browser — a desktop and a mobile CSS viewport — each in a `sandbox="allow-scripts"`
 * iframe with its own MessageChannel. The parent only ever listens to bounded startup telemetry
 * (readiness, runtime errors, CSP violations, resource failures, one layout measure) and denies
 * every capability call, so a check never reads or writes storage, calls a model, runs a
 * connector, downloads a file, or consults a viewer's saved consent. No slug, version, token or
 * other artifact identifier ever crosses into a frame.
 *
 * Fail closed: a frame that never signals readiness, a cancelled run, or a run that belongs to
 * another version can never be recorded as a pass.
 */

import { initSandboxFrame } from './sandboxMount';
import {
  BROWSER_CHECK_MAX_POSITION,
  bridgeMessageSchema,
  browserCheckTelemetrySchema,
  browserCheckSubmitSchema,
  proposalCheckSubmitSchema,
  type BridgeMessage,
  type BrowserCheckErrorCategory,
  type BrowserCheckOutcome,
  type BrowserCheckSubmitInput,
  type BrowserCheckTelemetry,
  type BrowserCheckViewport,
  type BrowserCheckViewportResult,
  type ProposalCheckSubmitInput,
} from '@curio/shared/schemas';
import { ApiError, type ProposalCheckRunView, type ProposalChecksView, type ProposalRenderDoc, type RenderDoc } from './api';

/* ------------------------------------------------------------------ */
/* Contract (mirrors the server's sanitized view; never a message)     */
/* ------------------------------------------------------------------ */

export type BrowserCheckStatus = BrowserCheckOutcome;

export interface BrowserCheckRunView {
  id: string;
  version: number;
  status: BrowserCheckStatus;
  recorded_at: number;
  recorded_by: string;
  desktop: BrowserCheckViewportResult;
  mobile: BrowserCheckViewportResult;
}

export interface BrowserChecksView {
  slug: string;
  /** `ARTIFACT_CHECKS_ENABLED` on this deployment; the UI fails closed when false or unknown. */
  enabled: boolean;
  applicable: boolean;
  version: number;
  status: BrowserCheckStatus | null;
  runs: BrowserCheckRunView[];
}

export interface CheckErrorView {
  category: BrowserCheckErrorCategory;
  line: number | null;
  column: number | null;
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const response = await fetch(path, { ...init, headers, credentials: 'same-origin', cache: 'no-store' });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const code = typeof payload.error === 'string' ? payload.error : 'request_failed';
    const message = typeof payload.message === 'string' ? payload.message : `Request failed (${response.status}).`;
    throw new ApiError(response.status, code, message, { ...payload, error: code });
  }
  return payload as T;
}

export type { BrowserCheckOutcome, BrowserCheckViewport };

/** Effective availability plus the exact-version findings (authenticated readers). */
export function fetchBrowserChecks(slug: string, version: number | null): Promise<BrowserChecksView> {
  const suffix = version === null ? '' : `?version=${encodeURIComponent(String(version))}`;
  return requestJson(`/api/v1/artifacts/${encodeURIComponent(slug)}/checks${suffix}`);
}

/** Record one completed desktop + mobile run (web session, editor or above). */
export async function submitBrowserChecks(slug: string, input: BrowserCheckSubmitInput): Promise<BrowserCheckRunView> {
  return requestJson(`/api/v1/artifacts/${encodeURIComponent(slug)}/checks`, {
    method: 'POST',
    body: JSON.stringify(browserCheckSubmitSchema.parse(input)),
  });
}

export type { ProposalCheckRunView, ProposalChecksView };

/* ------------------------------------------------------------------ */
/* Viewports and timing                                                */
/* ------------------------------------------------------------------ */

/** The two explicit CSS viewports every check runs in. */
export const CHECK_VIEWPORTS: Record<BrowserCheckViewport, { width: number; height: number; label: string }> = {
  desktop: { width: 1280, height: 800, label: 'Desktop · 1280 × 800' },
  mobile: { width: 390, height: 844, label: 'Mobile · 390 × 844' },
};
export const CHECK_VIEWPORT_ORDER: readonly BrowserCheckViewport[] = ['desktop', 'mobile'];

/** A frame that has not signalled readiness by then is inconclusive (or an error), never a pass. */
export const CHECK_READY_TIMEOUT_MS = 8_000;
/** Errors and blocked requests are observed for this long once the frame is ready. */
export const CHECK_OBSERVE_MS = 1_500;
/** The layout measure is optional: a frame that does not answer simply contributes no layout symptom. */
export const CHECK_LAYOUT_TIMEOUT_MS = 1_500;
/** A blank-looking sample is re-measured once after this delay, so late-painted content is not called blank. */
export const CHECK_BLANK_CONFIRM_MS = 250;
/** Symptoms kept per frame; anything beyond is only counted. */
export const CHECK_MAX_SYMPTOMS = 12;

export function checkStatusLabel(status: BrowserCheckStatus | null): string {
  switch (status) {
    case 'pass':
      return 'Pass';
    case 'error':
      return 'Error';
    case 'inconclusive':
      return 'Inconclusive';
    default:
      return 'Not checked';
  }
}

export function checkStatusTone(status: BrowserCheckStatus | null): 'success' | 'danger' | 'warning' | 'neutral' {
  switch (status) {
    case 'pass':
      return 'success';
    case 'error':
      return 'danger';
    case 'inconclusive':
      return 'warning';
    default:
      return 'neutral';
  }
}

/* ------------------------------------------------------------------ */
/* Frame source: exact-version render document, origin or srcdoc      */
/* ------------------------------------------------------------------ */

export type CheckFrameSource = { kind: 'origin'; src: string } | { kind: 'srcdoc'; srcDoc: string };

/**
 * The `src` (RENDER_ORIGIN) or `srcdoc` (single-hostname fallback) for one exact version, or
 * `null` when the document does not belong to that version or carries neither.
 */
export function checkFrameSource(doc: RenderDoc | null | undefined, version: number): CheckFrameSource | null {
  if (!doc || doc.version !== version) return null;
  if (doc.mode === 'origin') return typeof doc.src === 'string' && doc.src.length > 0 ? { kind: 'origin', src: doc.src } : null;
  return typeof doc.html === 'string' ? { kind: 'srcdoc', srcDoc: doc.html } : null;
}

/**
 * The frame source for one side of a proposal preview, or null when the descriptor describes
 * another proposal or side, grants any capability, or carries neither a `src` nor an `html`.
 * The descriptor's digest travels with the source: a startup run is bound to the exact bytes
 * the reviewer's browser rendered.
 */
export function proposalFrameSource(
  doc: ProposalRenderDoc | null | undefined,
  proposalId: string,
  side: 'base' | 'staged',
): { source: CheckFrameSource; contentSha256: string } | null {
  if (!doc || doc.proposal_id !== proposalId || doc.side !== side) return null;
  if (doc.capabilities.length > 0 || doc.byok_allowed !== false) return null;
  const source = checkFrameSource({ mode: doc.mode, src: doc.src, html: doc.html, version: doc.base_version } as RenderDoc, doc.base_version);
  return source && /^[0-9a-f]{64}$/.test(doc.content_sha256) ? { source, contentSha256: doc.content_sha256 } : null;
}

/* ------------------------------------------------------------------ */
/* Per-frame telemetry                                                 */
/* ------------------------------------------------------------------ */

/**
 * Everything a check frame may send: the shared bridge messages plus the two check-only types
 * (`curio:resource-error`, `curio:check-layout-result`). The schemas live in `@curio/shared` so
 * the bounded diagnostics shape has one definition for the injected bootstrap and the parent.
 */
export const checkTelemetrySchema = browserCheckTelemetrySchema;
export type CheckTelemetry = BrowserCheckTelemetry;

export type CheckSymptomKind = 'runtime' | 'rejection' | 'csp' | 'resource' | 'dependency' | 'layout' | 'blank' | 'accessibility';

export interface CheckSymptom {
  kind: CheckSymptomKind;
  category: BrowserCheckErrorCategory;
  /** Shown to the reviewer on screen only; never recorded (AC-8). */
  detail: string;
  line: number | null;
  column: number | null;
  /** A hint that informs review but never turns a run into an error (accessibility). */
  advisory?: boolean;
}

export type CheckFrameResult =
  | {
      status: 'completed';
      viewport: BrowserCheckViewport;
      outcome: BrowserCheckOutcome;
      error: CheckErrorView | null;
      symptoms: CheckSymptom[];
      /** Symptoms beyond `CHECK_MAX_SYMPTOMS` (counted, not kept). */
      dropped: number;
      /** Capability calls (storage, AI, connectors, downloads) that were denied. */
      capabilityCalls: number;
      readyAfterMs: number | null;
    }
  | { status: 'cancelled'; viewport: BrowserCheckViewport; symptoms: CheckSymptom[] };

export interface PreviewFrameEvents {
  onReady: () => void;
  onError: (info: { message: string; line: number | null; column: number | null }) => void;
  onCspViolation: (directive: string) => void;
}

export interface PreviewFrameHandle {
  /** Close the port and stop listening; nothing the frame sends afterwards reaches the page. */
  dispose: () => void;
}

const PREVIEW_DENIED = 'Previews run with storage, AI, connector and download requests denied.';

/**
 * Mount one proposal side in an opaque `sandbox="allow-scripts"` frame with no privileged
 * bridge: a MessageChannel is transferred on `load`, the frame's startup telemetry (ready,
 * script errors, CSP violations) is validated and surfaced, and every capability call — storage,
 * AI, connectors, downloads — is refused. Nothing is ever granted and no artifact identifier
 * crosses into the frame.
 */
export function watchPreviewFrame(
  iframe: HTMLIFrameElement,
  options: { srcdoc?: string | undefined } & PreviewFrameEvents,
): PreviewFrameHandle {
  let channel: MessageChannel | null = null;
  let disposed = false;
  const reply = (message: Record<string, unknown>): void => {
    try {
      channel?.port1.postMessage(message);
    } catch {
      /* port closed */
    }
  };
  const onMessage = (event: MessageEvent): void => {
    const parsed = checkTelemetrySchema.safeParse(event.data);
    if (!parsed.success) return;
    const message = parsed.data;
    switch (message.type) {
      case 'curio:ready':
        options.onReady();
        return;
      case 'curio:error':
        options.onError({
          message: clip(message.message),
          line: position(message.line),
          column: position(message.column),
        });
        return;
      case 'curio:csp-violation':
        options.onCspViolation(clip(message.directive, 60));
        return;
      case 'curio:storage':
      case 'curio:download':
        reply({
          type: message.type === 'curio:storage' ? 'curio:storage:result' : 'curio:download:result',
          request_id: message.request_id,
          ok: false,
          error: PREVIEW_DENIED,
        });
        return;
      case 'curio:ai':
      case 'curio:connector':
        reply({ type: 'curio:result', request_id: message.request_id, ok: false, error: PREVIEW_DENIED });
        return;
      default:
        // Fragment, selection, snapshot and layout messages have no side effect to refuse.
        return;
    }
  };
  const onLoad = (): void => {
    if (disposed) return;
    channel?.port1.close();
    channel = new MessageChannel();
    channel.port1.onmessage = onMessage;
    channel.port1.start();
    initSandboxFrame(iframe, channel.port2, options.srcdoc);
  };
  iframe.addEventListener('load', onLoad);
  return {
    dispose: () => {
      disposed = true;
      iframe.removeEventListener('load', onLoad);
      channel?.port1.close();
      channel = null;
    },
  };
}

export interface CheckFrameOptions {
  srcdoc?: string | undefined;
  readyTimeoutMs?: number | undefined;
  observeMs?: number | undefined;
  layoutTimeoutMs?: number | undefined;
  blankConfirmMs?: number | undefined;
}

export interface CheckFrameHandle {
  result: Promise<CheckFrameResult>;
  /** Discard the run: nothing it observed can be recorded afterwards. */
  cancel: () => void;
}

/** Which finding wins when a frame reported several: the most actionable startup failure first. */
const ERROR_PRIORITY: readonly BrowserCheckErrorCategory[] = ['runtime', 'resource', 'csp', 'layout', 'console', 'other'];

/**
 * Bounded findings derived from the layout probe. Blank output and accessibility hints are
 * heuristics, not visual or conformance judgments: they stay local to the reviewer and only the
 * blank case (no visible text or media at all) contributes to the persisted outcome.
 */
function diagnosticSymptoms(message: Extract<CheckTelemetry, { type: 'curio:check-layout-result' }>): CheckSymptom[] {
  const diagnostics = message.diagnostics;
  if (!message.ok || !diagnostics) return [];
  const sampled = `${diagnostics.sampled_nodes}${diagnostics.truncated ? '+' : ''} node${diagnostics.sampled_nodes === 1 && !diagnostics.truncated ? '' : 's'} sampled`;
  const symptoms: CheckSymptom[] = [];
  if (diagnostics.visible_text_chars === 0 && diagnostics.visible_media === 0 && !diagnostics.truncated) {
    symptoms.push({
      kind: 'blank',
      category: 'other',
      detail: `No visible text or media was rendered (${sampled}).`,
      line: null,
      column: null,
    });
  }
  const hints: string[] = [];
  if (diagnostics.interactive_unnamed > 0) {
    hints.push(
      `${diagnostics.interactive_unnamed} of ${diagnostics.interactive_total} interactive control${diagnostics.interactive_total === 1 ? '' : 's'} without an accessible name`,
    );
  }
  if (diagnostics.images_without_alt > 0) {
    hints.push(
      `${diagnostics.images_without_alt} of ${diagnostics.images_total} image${diagnostics.images_total === 1 ? '' : 's'} without alt text`,
    );
  }
  if (diagnostics.lang_missing) hints.push('no document language');
  if (hints.length > 0) {
    symptoms.push({ kind: 'accessibility', category: 'other', detail: clip(hints.join(', ')), line: null, column: null, advisory: true });
  }
  return symptoms;
}

const DENIED = 'Browser checks run with storage, AI, connector and download requests denied.';
const DETAIL_MAX = 200;

function clip(value: string, max = DETAIL_MAX): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function position(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= BROWSER_CHECK_MAX_POSITION
    ? value
    : null;
}

/**
 * Watch one sandboxed check frame. The port is created on `load` and every inbound message is
 * validated with Zod before it is counted; capability calls are answered with a denial and
 * otherwise ignored. The result resolves exactly once: `error`, `pass` (ready, then a quiet
 * observation window and layout measure), or `inconclusive` (no readiness before the timeout).
 */
export function runCheckFrame(
  iframe: HTMLIFrameElement,
  viewport: BrowserCheckViewport,
  options: CheckFrameOptions = {},
): CheckFrameHandle {
  const readyTimeoutMs = options.readyTimeoutMs ?? CHECK_READY_TIMEOUT_MS;
  const observeMs = options.observeMs ?? CHECK_OBSERVE_MS;
  const layoutTimeoutMs = options.layoutTimeoutMs ?? CHECK_LAYOUT_TIMEOUT_MS;
  const blankConfirmMs = options.blankConfirmMs ?? CHECK_BLANK_CONFIRM_MS;
  const startedAt = performance.now();
  const symptoms: CheckSymptom[] = [];
  let dropped = 0;
  let capabilityCalls = 0;
  let channel: MessageChannel | null = null;
  let readyAt: number | null = null;
  let layoutRequestId: string | null = null;
  let blankProbeIssued = false;
  let settled = false;
  let observeTimer: ReturnType<typeof setTimeout> | undefined;
  let layoutTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveResult: (result: CheckFrameResult) => void = () => undefined;
  const result = new Promise<CheckFrameResult>((resolve) => {
    resolveResult = resolve;
  });

  const record = (symptom: CheckSymptom): void => {
    if (symptoms.length < CHECK_MAX_SYMPTOMS) symptoms.push(symptom);
    else dropped += 1;
  };
  const clearTimers = (): void => {
    clearTimeout(readyTimer);
    clearTimeout(observeTimer);
    clearTimeout(layoutTimer);
  };
  const reply = (message: Record<string, unknown>): void => {
    try {
      channel?.port1.postMessage(message);
    } catch {
      /* port closed */
    }
  };
  const deny = (requestId: string, type: 'curio:result' | 'curio:storage:result' | 'curio:download:result'): void =>
    reply({ type, request_id: requestId, ok: false, error: DENIED });
  /** No capability is ever granted during a check, before or after the run completed. */
  const denyCapability = (message: BridgeMessage): void => {
    switch (message.type) {
      case 'curio:storage':
        capabilityCalls += 1;
        deny(message.request_id, 'curio:storage:result');
        return;
      case 'curio:download':
        capabilityCalls += 1;
        deny(message.request_id, 'curio:download:result');
        return;
      case 'curio:ai':
      case 'curio:connector':
        capabilityCalls += 1;
        deny(message.request_id, 'curio:result');
        return;
      default:
        // Fragment, selection and snapshot messages have no side effect to refuse.
        return;
    }
  };
  /** The single finding a frame contributes to the record, by priority. */
  const errorView = (): CheckErrorView | null => {
    for (const category of ERROR_PRIORITY) {
      const symptom = symptoms.find((candidate) => candidate.category === category && candidate.advisory !== true);
      if (symptom) return { category: symptom.category, line: symptom.line, column: symptom.column };
    }
    return null;
  };
  const finish = (outcome: BrowserCheckOutcome, error: CheckErrorView | null): void => {
    if (settled) return;
    settled = true;
    clearTimers();
    iframe.removeEventListener('load', onLoad);
    // The port stays open so the preview remains a preview; capability calls keep being denied.
    resolveResult({
      status: 'completed',
      viewport,
      outcome,
      error,
      symptoms,
      dropped,
      capabilityCalls,
      readyAfterMs: readyAt === null ? null : Math.round(readyAt - startedAt),
    });
  };
  const completeFromSymptoms = (): void => {
    if (settled) return;
    const error = errorView();
    finish(error ? 'error' : 'pass', error);
  };
  const requestLayout = (): void => {
    if (settled) return;
    if (!channel || readyAt === null) {
      completeFromSymptoms();
      return;
    }
    layoutRequestId = `layout-${Math.random().toString(36).slice(2)}`;
    layoutTimer = setTimeout(completeFromSymptoms, layoutTimeoutMs);
    reply({ type: 'curio:check-layout', request_id: layoutRequestId });
  };
  const onReady = (): void => {
    if (settled || readyAt !== null) return;
    readyAt = performance.now();
    clearTimeout(readyTimer);
    observeTimer = setTimeout(requestLayout, observeMs);
  };
  const onLayout = (message: Extract<CheckTelemetry, { type: 'curio:check-layout-result' }>): void => {
    if (message.request_id !== layoutRequestId) return;
    clearTimeout(layoutTimer);
    layoutRequestId = null;
    const diagnostics = message.diagnostics;
    // A truncated sample may have stopped before visible content, and an async viewer may paint
    // just after the observation window. Either way a single blank-looking result is not enough
    // to record a blank error: measure once more, bounded to one confirmation.
    const blankLooking =
      message.ok &&
      diagnostics !== undefined &&
      !diagnostics.truncated &&
      diagnostics.visible_text_chars === 0 &&
      diagnostics.visible_media === 0;
    if (blankLooking && !blankProbeIssued && errorView() === null) {
      blankProbeIssued = true;
      layoutTimer = setTimeout(requestLayout, blankConfirmMs);
      return;
    }
    if (message.ok && message.inner_width !== undefined && message.scroll_width !== undefined && message.scroll_width > message.inner_width) {
      record({
        kind: 'layout',
        category: 'layout',
        detail: `${message.scroll_width}px of content in a ${message.inner_width}px viewport`,
        line: null,
        column: null,
      });
    }
    for (const symptom of diagnosticSymptoms(message)) record(symptom);
    if (diagnostics?.truncated && !diagnostics.visible_text_chars && !diagnostics.visible_media && !errorView()) {
      // A stopped scan without a visible element is evidence of neither success nor failure.
      finish('inconclusive', null);
      return;
    }
    completeFromSymptoms();
  };
  const onMessage = (event: MessageEvent): void => {
    if (settled) {
      const late = bridgeMessageSchema.safeParse(event.data);
      if (late.success) denyCapability(late.data);
      return;
    }
    const parsed = checkTelemetrySchema.safeParse(event.data);
    if (!parsed.success) return;
    const message = parsed.data;
    switch (message.type) {
      case 'curio:ready':
        onReady();
        return;
      case 'curio:error':
        record({
          // `source` is set for script errors; an unhandled rejection carries only a stack.
          kind: message.source !== undefined ? 'runtime' : 'rejection',
          category: 'runtime',
          detail: clip(message.message),
          line: position(message.line),
          column: position(message.column),
        });
        return;
      case 'curio:csp-violation':
        record({ kind: 'csp', category: 'csp', detail: clip(message.directive, 60), line: null, column: null });
        return;
      case 'curio:resource-error':
        record({
          // A script or stylesheet that cannot load is usually a missing dependency (a vendored
          // module or bundle file); anything else is a plain resource failure. Only the tag's
          // name is kept, never its URL.
          kind: message.tag === 'script' || message.tag === 'link' ? 'dependency' : 'resource',
          category: 'resource',
          detail: clip(message.tag, 32),
          line: null,
          column: null,
        });
        return;
      case 'curio:check-layout-result':
        onLayout(message);
        return;
      default:
        denyCapability(message);
    }
  };
  const onLoad = (): void => {
    if (settled) return;
    channel?.port1.close();
    channel = new MessageChannel();
    channel.port1.onmessage = onMessage;
    channel.port1.start();
    initSandboxFrame(iframe, channel.port2, options.srcdoc);
  };

  iframe.addEventListener('load', onLoad, { once: options.srcdoc !== undefined });
  const readyTimer = setTimeout(() => {
    // Errors seen before the timeout are still findings; only a silent frame is inconclusive.
    const error = errorView();
    finish(error ? 'error' : 'inconclusive', error ?? { category: 'timeout', line: null, column: null });
  }, readyTimeoutMs);

  return {
    result,
    cancel: () => {
      if (settled) return;
      settled = true;
      clearTimers();
      iframe.removeEventListener('load', onLoad);
      channel?.port1.close();
      channel = null;
      resolveResult({ status: 'cancelled', viewport, symptoms });
    },
  };
}

/* ------------------------------------------------------------------ */
/* Recording and wording                                               */
/* ------------------------------------------------------------------ */

/** The submit body for one completed run, or `null` unless both viewports completed. */
export function buildSubmitInput(
  version: number,
  desktop: CheckFrameResult | null,
  mobile: CheckFrameResult | null,
): BrowserCheckSubmitInput | null {
  if (
    !desktop ||
    !mobile ||
    desktop.status !== 'completed' ||
    mobile.status !== 'completed' ||
    desktop.viewport !== 'desktop' ||
    mobile.viewport !== 'mobile'
  ) {
    return null;
  }
  const viewportResult = (frame: Extract<CheckFrameResult, { status: 'completed' }>): BrowserCheckViewportResult => ({
    outcome: frame.outcome,
    error: frame.error ? { category: frame.error.category, line: frame.error.line, column: frame.error.column } : null,
  });
  const input: BrowserCheckSubmitInput = { version, desktop: viewportResult(desktop), mobile: viewportResult(mobile) };
  return browserCheckSubmitSchema.safeParse(input).success ? input : null;
}

/** The submit body for one completed run on a proposal's exact staged payload, or null unless both viewports completed. */
export function buildProposalSubmitInput(
  contentSha256: string,
  desktop: CheckFrameResult | null,
  mobile: CheckFrameResult | null,
): ProposalCheckSubmitInput | null {
  const run = buildSubmitInput(1, desktop, mobile);
  if (!run) return null;
  const input: ProposalCheckSubmitInput = { content_sha256: contentSha256, desktop: run.desktop, mobile: run.mobile };
  return proposalCheckSubmitSchema.safeParse(input).success ? input : null;
}

const CATEGORY_LABEL: Record<BrowserCheckErrorCategory, string> = {
  runtime: 'a script error',
  console: 'a console error',
  resource: 'a resource that failed to load',
  layout: 'a layout problem',
  timeout: 'a startup timeout',
  csp: 'a request blocked by the sandbox policy',
  other: 'an error',
};

function positionText(line: number | null, column: number | null): string {
  if (line === null) return '';
  return column === null ? ` (line ${line})` : ` (line ${line}, column ${column})`;
}

/** One readable symptom, limited to what was observed. */
export function describeSymptom(symptom: CheckSymptom): string {
  switch (symptom.kind) {
    case 'runtime':
      return `Script error: ${symptom.detail}${positionText(symptom.line, symptom.column)}`;
    case 'rejection':
      return `Unhandled promise rejection: ${symptom.detail}`;
    case 'csp':
      return `A request was blocked by the sandbox policy (${symptom.detail}).`;
    case 'resource':
      return `A <${symptom.detail}> element failed to load.`;
    case 'dependency':
      return symptom.detail === 'script'
        ? 'A script dependency failed to load; a vendored module or bundle file may be missing.'
        : 'A stylesheet dependency failed to load; a vendored stylesheet may be missing.';
    case 'layout':
      return `The page is wider than its viewport (${symptom.detail}).`;
    case 'blank':
      return `The preview rendered no visible text or media. ${symptom.detail}`;
    case 'accessibility':
      return `Accessibility hint, not a conformance check: ${symptom.detail}.`;
    default:
      return symptom.detail;
  }
}

export interface FrameDescription {
  outcome: BrowserCheckOutcome | 'cancelled';
  headline: string;
  lines: string[];
}

export function describeFrame(frame: CheckFrameResult): FrameDescription {
  if (frame.status === 'cancelled') return { outcome: 'cancelled', headline: 'Run cancelled. Nothing was recorded.', lines: [] };
  const observed = frame.readyAfterMs === null ? '' : ` Observed for ${Math.round(CHECK_OBSERVE_MS / 100) / 10} s after it started.`;
  const lines = frame.symptoms.map(describeSymptom);
  const advisories = frame.symptoms.filter((symptom) => symptom.advisory === true).length;
  const advisoryNote = advisories > 0 ? ' Accessibility hints are shown below and do not affect the outcome.' : '';
  if (frame.dropped > 0) lines.push(`${frame.dropped} more symptom${frame.dropped === 1 ? '' : 's'} not shown.`);
  if (frame.capabilityCalls > 0) {
    lines.push(
      `${frame.capabilityCalls} request${frame.capabilityCalls === 1 ? '' : 's'} for storage, AI, connectors or downloads ${frame.capabilityCalls === 1 ? 'was' : 'were'} denied.`,
    );
  }
  switch (frame.outcome) {
    case 'pass':
      return { outcome: 'pass', headline: `Started without errors.${observed}${advisoryNote}`, lines };
    case 'error':
      return { outcome: 'error', headline: `Started with ${CATEGORY_LABEL[frame.error?.category ?? 'other']}.${observed}`, lines };
    default:
      return {
        outcome: 'inconclusive',
        headline: frame.readyAfterMs === null
          ? 'Did not finish starting: the preview never signalled that it was ready.'
          : 'The visibility check reached its sampling limit before confirming visible output.',
        lines,
      };
  }
}

export interface RunDescription {
  tone: 'success' | 'danger' | 'warning';
  headline: string;
}

/** Wording for the whole run: both previews, and only what was observed at startup. */
export function describeRun(desktop: CheckFrameResult, mobile: CheckFrameResult): RunDescription {
  const frames: [BrowserCheckViewport, CheckFrameResult][] = [
    ['desktop', desktop],
    ['mobile', mobile],
  ];
  const failed = frames.filter(([, frame]) => frame.status === 'completed' && frame.outcome === 'error');
  if (failed.length > 0) {
    const names = failed.map(([viewport], index) => {
      const name = CHECK_VIEWPORTS[viewport].label.split(' · ')[0] ?? viewport;
      return index === 0 ? name : name.toLowerCase();
    });
    return {
      tone: 'danger',
      headline: `${names.join(' and ')} preview${failed.length === 1 ? '' : 's'} reported ${failed.length === 1 ? 'an error' : 'errors'} while starting.`,
    };
  }
  if (frames.every(([, frame]) => frame.status === 'completed' && frame.outcome === 'pass')) {
    return { tone: 'success', headline: 'Both previews started without errors in this browser.' };
  }
  return { tone: 'warning', headline: 'At least one preview could not be checked to completion.' };
}

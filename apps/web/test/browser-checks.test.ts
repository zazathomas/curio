/**
 * Browser checks in the reviewer's browser (checks-view): the per-frame MessageChannel that
 * only counts bounded startup telemetry and denies every capability call; fail-closed outcomes
 * (no readiness, cancellation, another version); the sanitized submit body; wording limited to
 * what was observed; the bootstrap's bounded early-failure capture; and the ArtifactPage wiring
 * that keeps the surface discoverable before sharing and obedient to the server switch.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserCheckDiagnostics } from '@curio/shared/schemas';
import { buildCurioBootstrap } from '../../server/src/services/render.js';
import { ApiError, type RenderDoc } from '../src/lib/api';
import {
  CHECK_MAX_SYMPTOMS,
  CHECK_OBSERVE_MS,
  CHECK_READY_TIMEOUT_MS,
  CHECK_VIEWPORTS,
  buildSubmitInput,
  checkFrameSource,
  checkStatusLabel,
  checkTelemetrySchema,
  describeFrame,
  describeRun,
  describeSymptom,
  fetchBrowserChecks,
  runCheckFrame,
  submitBrowserChecks,
  watchPreviewFrame,
  type BrowserChecksView,
  type CheckFrameResult,
} from '../src/lib/browserChecks';
import { BrowserChecks, CheckPreview, CheckReport } from '../src/components/BrowserChecks';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

const VIEW: BrowserChecksView = {
  slug: 'widget',
  enabled: true,
  applicable: true,
  version: 3,
  status: null,
  runs: [],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------------ */
/* Fake frame                                                          */
/* ------------------------------------------------------------------ */

interface FakeFrame {
  element: HTMLIFrameElement;
  /** Fires the iframe `load` event. */
  load: () => void;
  /** The port the parent transferred on `curio:init` (the frame's side). */
  port: () => MessagePort;
  listenerCount: () => number;
  initMessages: unknown[];
}

function fakeFrame(): FakeFrame {
  const listeners = new Map<string, () => void>();
  const ports: MessagePort[] = [];
  const initMessages: unknown[] = [];
  const element = {
    addEventListener: (type: string, handler: () => void) => {
      listeners.set(type, handler);
    },
    removeEventListener: (type: string) => {
      listeners.delete(type);
    },
    contentWindow: {
      postMessage: (message: unknown, _target: string, transfer: MessagePort[]) => {
        initMessages.push(message);
        ports.push(...transfer);
      },
    },
  } as unknown as HTMLIFrameElement;
  return {
    element,
    load: () => listeners.get('load')?.(),
    port: () => {
      const port = ports.at(-1);
      if (!port) throw new Error('no port transferred');
      return port;
    },
    listenerCount: () => listeners.size,
    initMessages,
  };
}

/** Answer the parent's layout measure automatically with the given extents and diagnostics. */
function answerLayout(
  port: MessagePort,
  measure: { inner?: number; scroll?: number } = { inner: 1280, scroll: 1280 },
  diagnostics?: BrowserCheckDiagnostics,
): void {
  port.onmessage = (event) => {
    const data = event.data as { type?: string; request_id?: string };
    if (data.type === 'curio:check-layout' && data.request_id) {
      port.postMessage({
        type: 'curio:check-layout-result',
        request_id: data.request_id,
        ok: true,
        inner_width: measure.inner,
        scroll_width: measure.scroll,
        inner_height: 800,
        scroll_height: 600,
        ...(diagnostics ? { diagnostics } : {}),
      });
    }
  };
  port.start();
}

function diagnostics(overrides: Partial<BrowserCheckDiagnostics> = {}): BrowserCheckDiagnostics {
  return {
    visible_text_chars: 24,
    visible_media: 0,
    sampled_nodes: 8,
    truncated: false,
    interactive_total: 0,
    interactive_unnamed: 0,
    images_total: 0,
    images_without_alt: 0,
    lang_missing: false,
    ...overrides,
  };
}

async function frameWithReady(options: { ready?: boolean; observeMs?: number } = {}): Promise<{
  frame: FakeFrame;
  handle: ReturnType<typeof runCheckFrame>;
}> {
  const frame = fakeFrame();
  const handle = runCheckFrame(frame.element, 'desktop', { readyTimeoutMs: 60, observeMs: options.observeMs ?? 10, layoutTimeoutMs: 30 });
  frame.load();
  const port = frame.port();
  answerLayout(port);
  if (options.ready !== false) port.postMessage({ type: 'curio:ready' });
  return { frame, handle };
}

/* ------------------------------------------------------------------ */
/* Proposal preview                                                     */
/* ------------------------------------------------------------------ */

describe('watchPreviewFrame', () => {
  it('keeps proposal previews inert: a curio:open-link is ignored with no reply and no error', async () => {
    const frame = fakeFrame();
    const onReady = vi.fn();
    const onError = vi.fn();
    const onCspViolation = vi.fn();
    const handle = watchPreviewFrame(frame.element, { onReady, onError, onCspViolation });
    frame.load();
    expect(frame.initMessages).toEqual([{ type: 'curio:init' }]);
    const port = frame.port();
    const replies: unknown[] = [];
    port.addEventListener('message', (event) => {
      replies.push((event as MessageEvent).data);
    });
    port.start();
    // A valid link and an unsafe one alike: neither is answered, reported, or counted.
    port.postMessage({ type: 'curio:open-link', url: 'https://example.com/docs' });
    port.postMessage({ type: 'curio:open-link', url: 'javascript:alert(1)' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(replies).toEqual([]);
    expect(onReady).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onCspViolation).not.toHaveBeenCalled();
    // The channel is live: a capability call is still answered with a denial.
    port.postMessage({ type: 'curio:storage', request_id: 'st-1', op: 'get', key: 'k' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(replies).toEqual([
      { type: 'curio:storage:result', request_id: 'st-1', ok: false, error: expect.stringContaining('denied') },
    ]);
    handle.dispose();
  });
});

/* ------------------------------------------------------------------ */
/* API client                                                          */
/* ------------------------------------------------------------------ */

describe('browser checks API client', () => {
  it('reads the exact version with the session cookie only and sends no-store', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, VIEW));
    vi.stubGlobal('fetch', fetchSpy);
    await expect(fetchBrowserChecks('widget', 3)).resolves.toEqual(VIEW);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/artifacts/widget/checks?version=3');
    expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store' });
    expect(new Headers(init.headers).has('authorization')).toBe(false);
    // Without a version the server defaults to the current one.
    await fetchBrowserChecks('widget', null);
    expect((vi.mocked(fetch).mock.calls[1] as [string])[0]).toBe('/api/v1/artifacts/widget/checks');
  });

  it('posts the validated run and surfaces a refusal as the shared ApiError', async () => {
    const run = { id: 'r1', version: 3, status: 'pass', recorded_at: 1, recorded_by: 'u', desktop: { outcome: 'pass', error: null }, mobile: { outcome: 'pass', error: null } };
    const fetchSpy = vi.fn(async () => jsonResponse(201, run));
    vi.stubGlobal('fetch', fetchSpy);
    await expect(
      submitBrowserChecks('widget', { version: 3, desktop: { outcome: 'pass', error: null }, mobile: { outcome: 'pass', error: null } }),
    ).resolves.toEqual(run);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/artifacts/widget/checks');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    // Only enums, positions and the version travel: nothing else from the frame.
    expect(JSON.parse(String(init.body))).toEqual({ version: 3, desktop: { outcome: 'pass', error: null }, mobile: { outcome: 'pass', error: null } });

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(422, { error: 'checks_disabled', message: 'Browser checks are disabled on this deployment (ARTIFACT_CHECKS_ENABLED=false).' })));
    const error = await submitBrowserChecks('widget', { version: 3, desktop: { outcome: 'pass', error: null }, mobile: { outcome: 'pass', error: null } }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 422, code: 'checks_disabled' });
  });
});

/* ------------------------------------------------------------------ */
/* Frame source and submit body                                        */
/* ------------------------------------------------------------------ */

describe('check frame source and submit body', () => {
  const doc = (overrides: Partial<RenderDoc>): RenderDoc => ({
    mode: 'srcdoc',
    html: '<!doctype html><p>ok</p>',
    version: 3,
    capabilities: [],
    type: 'text/html',
    slug: 'widget',
    title: 'Widget',
    ...overrides,
  });

  it('pins the frame to the exact version in both delivery modes and refuses any other version', () => {
    expect(checkFrameSource(doc({ mode: 'origin', src: 'http://localhost:3210/r/widget/v/3/tok/' }), 3)).toEqual({
      kind: 'origin',
      src: 'http://localhost:3210/r/widget/v/3/tok/',
    });
    expect(checkFrameSource(doc({}), 3)).toEqual({ kind: 'srcdoc', srcDoc: '<!doctype html><p>ok</p>' });
    // A document for another version, or without its delivery payload, is never loaded.
    expect(checkFrameSource(doc({}), 4)).toBeNull();
    expect(checkFrameSource(doc({ mode: 'origin' }), 3)).toBeNull();
    expect(checkFrameSource(null, 3)).toBeNull();
  });

  it('builds a schema-valid body only from two completed viewports of the run', () => {
    const pass = (viewport: 'desktop' | 'mobile'): CheckFrameResult => ({
      status: 'completed',
      viewport,
      outcome: 'pass',
      error: null,
      symptoms: [],
      dropped: 0,
      capabilityCalls: 0,
      readyAfterMs: 120,
    });
    const thrown: CheckFrameResult = {
      status: 'completed',
      viewport: 'mobile',
      outcome: 'error',
      error: { category: 'runtime', line: 12, column: 3 },
      symptoms: [{ kind: 'runtime', category: 'runtime', detail: 'boom', line: 12, column: 3 }],
      dropped: 0,
      capabilityCalls: 0,
      readyAfterMs: null,
    };
    expect(buildSubmitInput(3, pass('desktop'), pass('mobile'))).toEqual({
      version: 3,
      desktop: { outcome: 'pass', error: null },
      mobile: { outcome: 'pass', error: null },
    });
    expect(buildSubmitInput(3, pass('desktop'), thrown)).toEqual({
      version: 3,
      desktop: { outcome: 'pass', error: null },
      mobile: { outcome: 'error', error: { category: 'runtime', line: 12, column: 3 } },
    });
    // Cancelled, missing, or wrongly assigned viewports never produce a body.
    expect(buildSubmitInput(3, pass('desktop'), { status: 'cancelled', viewport: 'mobile', symptoms: [] })).toBeNull();
    expect(buildSubmitInput(3, pass('desktop'), null)).toBeNull();
    expect(buildSubmitInput(3, pass('mobile'), pass('desktop'))).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Per-frame channel                                                   */
/* ------------------------------------------------------------------ */

describe('runCheckFrame', () => {
  it('passes only after readiness and a quiet observation window, with one bounded layout measure', async () => {
    const { frame, handle } = await frameWithReady();
    // The frame receives nothing but the transferred port: no slug, version or token.
    expect(frame.initMessages).toEqual([{ type: 'curio:init' }]);
    const result = await handle.result;
    expect(result).toMatchObject({ status: 'completed', outcome: 'pass', error: null, symptoms: [], capabilityCalls: 0 });
    expect((result as { readyAfterMs: number }).readyAfterMs).toBeGreaterThanOrEqual(0);
  });

  it('records an immediate script error with its position and never passes', async () => {
    const { frame, handle } = await frameWithReady();
    frame.port().postMessage({ type: 'curio:error', message: 'boom', source: 'http://localhost/r/x/', line: 12, column: 3 });
    const result = await handle.result;
    expect(result).toMatchObject({
      status: 'completed',
      outcome: 'error',
      error: { category: 'runtime', line: 12, column: 3 },
      symptoms: [{ kind: 'runtime', category: 'runtime', detail: 'boom', line: 12, column: 3 }],
    });
  });

  it('is inconclusive with the timeout category when the frame never signals readiness', async () => {
    const { handle } = await frameWithReady({ ready: false });
    expect(await handle.result).toMatchObject({
      status: 'completed',
      outcome: 'inconclusive',
      error: { category: 'timeout', line: null, column: null },
      readyAfterMs: null,
    });
  });

  it('still reports errors seen before the readiness timeout instead of a plain timeout', async () => {
    const { frame, handle } = await frameWithReady({ ready: false });
    frame.port().postMessage({ type: 'curio:csp-violation', blocked_uri: 'https://cdn.example.com/x.js', directive: 'script-src' });
    expect(await handle.result).toMatchObject({ outcome: 'error', error: { category: 'csp', line: null, column: null } });
  });

  it('reports a page wider than the mobile viewport as a layout finding, and nothing when the measure fits', async () => {
    const overflowing = fakeFrame();
    const handle = runCheckFrame(overflowing.element, 'mobile', { readyTimeoutMs: 60, observeMs: 5, layoutTimeoutMs: 30 });
    overflowing.load();
    const port = overflowing.port();
    answerLayout(port, { inner: 390, scroll: 1420 });
    port.postMessage({ type: 'curio:ready' });
    expect(await handle.result).toMatchObject({
      outcome: 'error',
      error: { category: 'layout', line: null, column: null },
      symptoms: [{ kind: 'layout', category: 'layout', detail: '1420px of content in a 390px viewport' }],
    });
    const fitting = await frameWithReady({ observeMs: 5 });
    expect((await fitting.handle.result).outcome).toBe('pass');
  });

  it('reports a blank render as an error without claiming why, and keeps accessibility hints advisory', async () => {
    const blankFrame = fakeFrame();
    const blankHandle = runCheckFrame(blankFrame.element, 'desktop', { readyTimeoutMs: 60, observeMs: 5, layoutTimeoutMs: 30, blankConfirmMs: 5 });
    blankFrame.load();
    const blankPort = blankFrame.port();
    answerLayout(blankPort, { inner: 1280, scroll: 1280 }, diagnostics({ visible_text_chars: 0, visible_media: 0, sampled_nodes: 4 }));
    blankPort.postMessage({ type: 'curio:ready' });
    const blank = await blankHandle.result;
    expect(blank).toMatchObject({ status: 'completed', outcome: 'error', error: { category: 'other', line: null, column: null } });
    if (blank.status !== 'completed') return;
    expect(blank.symptoms).toEqual([
      {
        kind: 'blank',
        category: 'other',
        detail: 'No visible text or media was rendered (4 nodes sampled).',
        line: null,
        column: null,
      },
    ]);
    expect(describeFrame(blank).lines).toEqual(['The preview rendered no visible text or media. No visible text or media was rendered (4 nodes sampled).']);
    expect(buildSubmitInput(3, blank, { ...blank, viewport: 'mobile' })).toMatchObject({
      desktop: { outcome: 'error', error: { category: 'other' } },
    });

    // A rendered artifact with accessible-name hints is still a pass: the heuristic never
    // decides the outcome, and only counts (never names, text or selectors) left the frame.
    const hintFrame = fakeFrame();
    const hintHandle = runCheckFrame(hintFrame.element, 'mobile', { readyTimeoutMs: 60, observeMs: 5, layoutTimeoutMs: 30 });
    hintFrame.load();
    const hintPort = hintFrame.port();
    answerLayout(
      hintPort,
      { inner: 390, scroll: 390 },
      diagnostics({ interactive_total: 2, interactive_unnamed: 1, images_total: 1, images_without_alt: 1, lang_missing: true }),
    );
    hintPort.postMessage({ type: 'curio:ready' });
    const hinted = await hintHandle.result;
    expect(hinted).toMatchObject({ status: 'completed', outcome: 'pass', error: null });
    if (hinted.status !== 'completed') return;
    expect(hinted.symptoms).toEqual([
      {
        kind: 'accessibility',
        category: 'other',
        detail: '1 of 2 interactive controls without an accessible name, 1 of 1 image without alt text, no document language',
        line: null,
        column: null,
        advisory: true,
      },
    ]);
    expect(describeFrame(hinted).headline).toBe(
      `Started without errors. Observed for ${CHECK_OBSERVE_MS / 1000} s after it started. Accessibility hints are shown below and do not affect the outcome.`,
    );
    expect(describeFrame(hinted).lines).toEqual([
      'Accessibility hint, not a conformance check: 1 of 2 interactive controls without an accessible name, 1 of 1 image without alt text, no document language.',
    ]);
    expect(buildSubmitInput(3, { ...hinted, viewport: 'desktop' } as CheckFrameResult, hinted)).toMatchObject({
      desktop: { outcome: 'pass', error: null },
      mobile: { outcome: 'pass', error: null },
    });
  });

  it('never calls a truncated sample or a late-visible preview blank', async () => {
    // A capped sample can stop before visible content: zero counts plus truncation is not a blank run.
    const truncatedFrame = fakeFrame();
    const truncatedHandle = runCheckFrame(truncatedFrame.element, 'desktop', { readyTimeoutMs: 60, observeMs: 5, layoutTimeoutMs: 30, blankConfirmMs: 5 });
    truncatedFrame.load();
    const truncatedPort = truncatedFrame.port();
    let truncatedProbes = 0;
    truncatedPort.onmessage = (event) => {
      const data = event.data as { type?: string; request_id?: string };
      if (data.type !== 'curio:check-layout' || !data.request_id) return;
      truncatedProbes += 1;
      truncatedPort.postMessage({
        type: 'curio:check-layout-result',
        request_id: data.request_id,
        ok: true,
        inner_width: 1280,
        scroll_width: 1280,
        diagnostics: diagnostics({ visible_text_chars: 0, visible_media: 0, sampled_nodes: 500, truncated: true }),
      });
    };
    truncatedPort.start();
    truncatedPort.postMessage({ type: 'curio:ready' });
    const truncated = await truncatedHandle.result;
    expect(truncated).toMatchObject({ status: 'completed', outcome: 'inconclusive', error: null, symptoms: [] });
    expect(describeFrame(truncated).headline).toContain('sampling limit');
    expect(buildSubmitInput(1, truncated, { ...truncated, viewport: 'mobile' })?.desktop.outcome).toBe('inconclusive');
    // No confirmation probe is issued for a truncated sample: the first answer is already inconclusive.
    expect(truncatedProbes).toBe(1);

    // Content painted just after the observation window is visible to the one confirmation probe,
    // so the first blank-looking answer is never recorded as an error.
    const lateFrame = fakeFrame();
    const lateHandle = runCheckFrame(lateFrame.element, 'desktop', { readyTimeoutMs: 60, observeMs: 5, layoutTimeoutMs: 30, blankConfirmMs: 5 });
    lateFrame.load();
    const latePort = lateFrame.port();
    let lateProbes = 0;
    latePort.onmessage = (event) => {
      const data = event.data as { type?: string; request_id?: string };
      if (data.type !== 'curio:check-layout' || !data.request_id) return;
      lateProbes += 1;
      latePort.postMessage({
        type: 'curio:check-layout-result',
        request_id: data.request_id,
        ok: true,
        inner_width: 1280,
        scroll_width: 1280,
        diagnostics:
          lateProbes === 1
            ? diagnostics({ visible_text_chars: 0, visible_media: 0, sampled_nodes: 3 })
            : diagnostics({ visible_text_chars: 12, sampled_nodes: 3 }),
      });
    };
    latePort.start();
    latePort.postMessage({ type: 'curio:ready' });
    const late = await lateHandle.result;
    expect(late).toMatchObject({ status: 'completed', outcome: 'pass', error: null, symptoms: [] });
    expect(lateProbes).toBe(2);
  });

  it('distinguishes a missing script or stylesheet dependency from a plain resource failure', async () => {
    const { frame, handle } = await frameWithReady({ observeMs: 30 });
    frame.port().postMessage({ type: 'curio:resource-error', tag: 'script' });
    const result = await handle.result;
    expect(result).toMatchObject({ status: 'completed', outcome: 'error', error: { category: 'resource' } });
    if (result.status !== 'completed') return;
    expect(result.symptoms[0]).toMatchObject({ kind: 'dependency', category: 'resource', detail: 'script' });
    expect(result.symptoms.map(describeSymptom)).toEqual([
      'A script dependency failed to load; a vendored module or bundle file may be missing.',
    ]);
    const stylesheet = await frameWithReady({ observeMs: 30 });
    stylesheet.frame.port().postMessage({ type: 'curio:resource-error', tag: 'link' });
    const css = await stylesheet.handle.result;
    if (css.status !== 'completed') return;
    expect(css.symptoms.map(describeSymptom)).toEqual([
      'A stylesheet dependency failed to load; a vendored stylesheet may be missing.',
    ]);
  });

  it('denies every capability call without touching the network, and keeps denying after completion', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { frame, handle } = await frameWithReady({ observeMs: 40 });
    const port = frame.port();
    const replies: unknown[] = [];
    port.addEventListener('message', (event) => {
      const data = (event as MessageEvent).data as Record<string, unknown>;
      if (typeof data.request_id === 'string' && data.type !== 'curio:check-layout') replies.push(data);
    });
    port.start();
    port.postMessage({ type: 'curio:storage', request_id: 'st-1', op: 'get', key: 'k' });
    port.postMessage({ type: 'curio:download', request_id: 'dl-1', filename: 'a.txt', data: 'a' });
    port.postMessage({ type: 'curio:ai', request_id: 'ai-1', messages: [{ role: 'user', content: 'hi' }] });
    port.postMessage({ type: 'curio:connector', request_id: 'cn-1', tool: 'x/y' });
    const result = await handle.result;
    expect(result).toMatchObject({ outcome: 'pass', capabilityCalls: 4 });
    expect(replies).toEqual([
      { type: 'curio:storage:result', request_id: 'st-1', ok: false, error: expect.stringContaining('denied') },
      { type: 'curio:download:result', request_id: 'dl-1', ok: false, error: expect.stringContaining('denied') },
      { type: 'curio:result', request_id: 'ai-1', ok: false, error: expect.stringContaining('denied') },
      { type: 'curio:result', request_id: 'cn-1', ok: false, error: expect.stringContaining('denied') },
    ]);
    // After completion the port stays open as a preview, but nothing is granted either.
    port.postMessage({ type: 'curio:storage', request_id: 'st-2', op: 'list' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(replies.at(-1)).toMatchObject({ type: 'curio:storage:result', request_id: 'st-2', ok: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('ignores malformed or oversized telemetry and caps what it keeps', async () => {
    const { frame, handle } = await frameWithReady({ observeMs: 30 });
    const port = frame.port();
    port.postMessage({ type: 'curio:error', message: 'x'.repeat(9000), source: 'a.js', line: 1, column: 1 });
    port.postMessage({ type: 'curio:error', message: 'y'.repeat(10), stack: 's', line: 1.5, column: -3 });
    port.postMessage({ type: 'curio:nonsense' });
    port.postMessage({ type: 'curio:resource-error', tag: 'IMG' });
    port.postMessage({ type: 'curio:resource-error', tag: 'x'.repeat(40) });
    for (let index = 0; index < CHECK_MAX_SYMPTOMS + 2; index += 1) {
      port.postMessage({ type: 'curio:csp-violation', blocked_uri: '', directive: 'img-src' });
    }
    const result = await handle.result;
    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    // Oversized messages fail validation; a non-integer or negative position becomes null.
    expect(result.symptoms[0]).toMatchObject({ kind: 'rejection', category: 'runtime', line: null, column: null, detail: 'yyyyyyyyyy' });
    expect(result.symptoms[1]).toMatchObject({ kind: 'resource', category: 'resource', detail: 'IMG' });
    // Two valid early symptoms plus fourteen CSP violations: twelve kept, four only counted.
    expect(result.symptoms).toHaveLength(CHECK_MAX_SYMPTOMS);
    expect(result.dropped).toBe(4);
    // A runtime error outranks resource and CSP findings in the record.
    expect(result.error?.category).toBe('runtime');
  });

  it('discards a cancelled run: no outcome, no listeners, no port', async () => {
    const { frame, handle } = await frameWithReady({ observeMs: 5 });
    handle.cancel();
    expect(await handle.result).toMatchObject({ status: 'cancelled', viewport: 'desktop' });
    expect(frame.listenerCount()).toBe(0);
    // A second cancel or a late message changes nothing.
    handle.cancel();
    expect(() => frame.port().postMessage({ type: 'curio:error', message: 'late', source: 'a' })).not.toThrow();
    expect(await handle.result).toMatchObject({ status: 'cancelled' });
    expect(buildSubmitInput(3, await handle.result, await handle.result)).toBeNull();
  });

  it('validates telemetry with the shared bridge schemas plus the two check-only types', () => {
    expect(checkTelemetrySchema.safeParse({ type: 'curio:ready' }).success).toBe(true);
    expect(checkTelemetrySchema.safeParse({ type: 'curio:resource-error', tag: 'img' }).success).toBe(true);
    expect(checkTelemetrySchema.safeParse({ type: 'curio:check-layout-result', request_id: 'l', ok: true, inner_width: 390 }).success).toBe(true);
    expect(checkTelemetrySchema.safeParse({ type: 'curio:check-layout-result', request_id: 'l', ok: true, inner_width: -1 }).success).toBe(false);
    expect(checkTelemetrySchema.safeParse({ type: 'curio:resource-error', tag: 'img', url: 'https://evil' }).success).toBe(false);
    const bounded = diagnostics({ visible_text_chars: 12 });
    expect(
      checkTelemetrySchema.safeParse({ type: 'curio:check-layout-result', request_id: 'l', ok: true, diagnostics: bounded }).success,
    ).toBe(true);
    expect(
      checkTelemetrySchema.safeParse({
        type: 'curio:check-layout-result',
        request_id: 'l',
        ok: true,
        diagnostics: diagnostics({ sampled_nodes: 500, visible_media: 500, interactive_total: 500, images_total: 500, visible_text_chars: 0 }),
      }).success,
    ).toBe(true);
    // Diagnostics are counts and booleans only: one authored string or extra field rejects the message.
    for (const smuggled of [
      { ...bounded, text: 'artifact text' },
      { ...bounded, visible_text_chars: -1 },
      { ...bounded, interactive_unnamed: 1.5 },
      { ...bounded, truncated: 'yes' },
      { ...bounded, lang_missing: 'en' },
      // Sample counts are capped at the 500-node walk and must stay internally consistent.
      { ...bounded, sampled_nodes: 501 },
      { ...bounded, visible_media: 501, sampled_nodes: 500 },
      { ...bounded, interactive_total: 9 },
      { ...bounded, interactive_unnamed: 2, interactive_total: 1 },
      { ...bounded, images_total: 9 },
      { ...bounded, images_without_alt: 2, images_total: 1 },
      { ...bounded, visible_text_chars: 1, sampled_nodes: 0, visible_media: 0, interactive_total: 0, images_total: 0 },
    ]) {
      expect(
        checkTelemetrySchema.safeParse({ type: 'curio:check-layout-result', request_id: 'l', ok: true, diagnostics: smuggled }).success,
      ).toBe(false);
    }
  });

});

/* ------------------------------------------------------------------ */
/* Wording                                                             */
/* ------------------------------------------------------------------ */

describe('check wording', () => {
  const frame = (viewport: 'desktop' | 'mobile', partial: Partial<Extract<CheckFrameResult, { status: 'completed' }>>): CheckFrameResult => ({
    status: 'completed',
    viewport,
    outcome: 'pass',
    error: null,
    symptoms: [],
    dropped: 0,
    capabilityCalls: 0,
    readyAfterMs: 80,
    ...partial,
  });

  it('describes only what was observed at startup in each preview', () => {
    const pass = describeFrame(frame('desktop', {}));
    expect(pass.outcome).toBe('pass');
    expect(pass.headline).toBe(`Started without errors. Observed for ${CHECK_OBSERVE_MS / 1000} s after it started.`);
    expect(pass.lines).toEqual([]);

    const failing = describeFrame(
      frame('mobile', {
        outcome: 'error',
        error: { category: 'runtime', line: 12, column: 3 },
        symptoms: [
          { kind: 'runtime', category: 'runtime', detail: 'boom', line: 12, column: 3 },
          { kind: 'csp', category: 'csp', detail: 'img-src', line: null, column: null },
        ],
        dropped: 1,
        capabilityCalls: 2,
      }),
    );
    expect(failing.outcome).toBe('error');
    expect(failing.headline).toBe(`Started with a script error. Observed for ${CHECK_OBSERVE_MS / 1000} s after it started.`);
    expect(failing.lines).toEqual([
      'Script error: boom (line 12, column 3)',
      'A request was blocked by the sandbox policy (img-src).',
      '1 more symptom not shown.',
      '2 requests for storage, AI, connectors or downloads were denied.',
    ]);

    const late = describeFrame(frame('desktop', { outcome: 'error', error: { category: 'csp', line: null, column: null }, readyAfterMs: null }));
    expect(late.headline).toBe('Started with a request blocked by the sandbox policy.');

    const unready = describeFrame(frame('mobile', { outcome: 'inconclusive', error: { category: 'timeout', line: null, column: null }, readyAfterMs: null }));
    expect(unready.outcome).toBe('inconclusive');
    expect(unready.headline).toBe('Did not finish starting: the preview never signalled that it was ready.');

    const cancelled = describeFrame({ status: 'cancelled', viewport: 'desktop', symptoms: [] });
    expect(cancelled).toEqual({ outcome: 'cancelled', headline: 'Run cancelled. Nothing was recorded.', lines: [] });
  });

  it('summarises the run over both previews and never claims more than a startup check', () => {
    expect(describeRun(frame('desktop', {}), frame('mobile', {}))).toEqual({
      tone: 'success',
      headline: 'Both previews started without errors in this browser.',
    });
    const error = frame('mobile', { outcome: 'error', error: { category: 'layout', line: null, column: null } });
    expect(describeRun(frame('desktop', {}), error)).toEqual({ tone: 'danger', headline: 'Mobile preview reported an error while starting.' });
    const desktopError = frame('desktop', { outcome: 'error', error: { category: 'runtime', line: 12, column: 3 } });
    expect(describeRun(desktopError, error)).toEqual({ tone: 'danger', headline: 'Desktop and mobile previews reported errors while starting.' });
    const unready = frame('desktop', { outcome: 'inconclusive', error: { category: 'timeout', line: null, column: null } });
    expect(describeRun(unready, frame('mobile', {}))).toEqual({ tone: 'warning', headline: 'At least one preview could not be checked to completion.' });
    for (const view of ['desktop', 'mobile'] as const) expect(CHECK_VIEWPORTS[view].label).toMatch(/· \d+ × \d+$/);
  });

  it('labels the recorded status for chips and the menu', () => {
    expect(checkStatusLabel(null)).toBe('Not checked');
    expect(checkStatusLabel('pass')).toBe('Pass');
    expect(checkStatusLabel('error')).toBe('Error');
    expect(checkStatusLabel('inconclusive')).toBe('Inconclusive');
    expect(CHECK_READY_TIMEOUT_MS).toBeGreaterThanOrEqual(5000);
  });
});

/* ------------------------------------------------------------------ */
/* Bootstrap: bounded early-failure capture (apps/server render.ts)    */
/* ------------------------------------------------------------------ */

interface BootedBootstrap {
  fire: (type: string, event: unknown) => void;
  posted: unknown[];
  port: { onmessage: ((event: { data: unknown }) => void) | null };
  errorCapture: boolean | undefined;
}

function bootBootstrap(capabilities: string[], documentOverrides: Record<string, unknown> = {}): BootedBootstrap {
  const listeners: Record<string, { handler: (event: unknown) => void; capture?: boolean }[]> = {};
  const posted: unknown[] = [];
  const port: {
    onmessage: ((event: { data: unknown }) => void) | null;
    start: () => void;
    postMessage: (message: unknown) => void;
  } = {
    onmessage: null,
    start() {},
    postMessage(message) {
      posted.push(message);
    },
  };
  const window = {
    innerWidth: 390,
    innerHeight: 844,
    addEventListener(type: string, handler: (event: unknown) => void, capture?: boolean) {
      (listeners[type] ??= []).push({ handler, capture });
    },
    dispatchEvent: () => true,
    location: { hash: '' },
  };
  const document = {
    addEventListener() {},
    documentElement: { scrollWidth: 1420, scrollHeight: 900 },
    body: { scrollWidth: 1400, scrollHeight: 880 },
    ...documentOverrides,
  };
  const context = createContext({
    window,
    document,
    CustomEvent: class {
      constructor(public type: string, public init?: unknown) {}
    },
    Map, Set, Object, Array, String, Number, Math, JSON, Date, Promise, TypeError, Error, isFinite, setTimeout, clearTimeout, console, NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
  });
  const script = buildCurioBootstrap(capabilities).replace(/^<script>\n/, '').replace(/<\/script>$/, '');
  runInContext(script, context);
  return {
    fire: (type, event) => {
      for (const entry of listeners[type] ?? []) entry.handler(event);
    },
    posted,
    port,
    errorCapture: listeners.error?.[0]?.capture,
  };
}

describe('bootstrap early-startup capture', () => {
  it('buffers early failures until the channel is connected, capped and clipped to bounded fields', () => {
    const boot = bootBootstrap(['storage']);
    expect(boot.errorCapture).toBe(true);
    // A resource failure arrives from the element; script errors from the window.
    boot.fire('error', { target: { tagName: 'IMG' } });
    for (let index = 0; index < 60; index += 1) {
      boot.fire('error', {
        message: 'x'.repeat(3000),
        error: { stack: 's'.repeat(9000) },
        filename: 'http://localhost/r/w/app.js',
        lineno: 12.9,
        colno: 3.2,
      });
    }
    boot.fire('unhandledrejection', { reason: new TypeError('later') });
    expect(boot.posted).toEqual([]);
    boot.fire('message', { data: { type: 'curio:init' }, ports: [boot.port] });
    // 50 buffered entries at most, then readiness; everything the parent validates is bounded.
    expect(boot.posted).toHaveLength(51);
    expect(boot.posted[0]).toEqual({ type: 'curio:resource-error', tag: 'img' });
    expect(boot.posted[1]).toMatchObject({
      type: 'curio:error',
      message: 'x'.repeat(2000),
      stack: 's'.repeat(8000),
      source: 'http://localhost/r/w/app.js',
      line: 12,
      column: 3,
    });
    expect(boot.posted.at(-1)).toEqual({ type: 'curio:ready' });
    // Already connected: later failures flow one by one, clipped the same way.
    boot.fire('unhandledrejection', { reason: { message: 'y'.repeat(2500) } });
    expect(boot.posted.at(-1)).toMatchObject({ type: 'curio:error', message: 'y'.repeat(2000) });
  });

  it('answers the layout measure with integers only and never a URL', () => {
    const boot = bootBootstrap([]);
    boot.fire('message', { data: { type: 'curio:init' }, ports: [boot.port] });
    if (!boot.port.onmessage) throw new Error('port handler missing');
    boot.port.onmessage({ data: { type: 'curio:check-layout', request_id: 'layout-1' } });
    expect(boot.posted.at(-1)).toEqual({
      type: 'curio:check-layout-result',
      request_id: 'layout-1',
      ok: true,
      inner_width: 390,
      inner_height: 844,
      scroll_width: 1420,
      scroll_height: 900,
      diagnostics: {
        visible_text_chars: 0,
        visible_media: 0,
        sampled_nodes: 0,
        truncated: false,
        interactive_total: 0,
        interactive_unnamed: 0,
        images_total: 0,
        images_without_alt: 0,
        lang_missing: true,
      },
    });
    // Unknown and unrelated requests still do nothing.
    boot.port.onmessage({ data: { type: 'curio:check-layout' } });
    boot.port.onmessage({ data: { type: 'curio:capture-snapshot' } });
    expect(boot.posted).toHaveLength(2);
  });

  it('caps the DOM sample and reports truncation without sending a sampled string', () => {
    // 600 visited nodes, all hidden elements or whitespace text: every node counts toward the
    // cap, so an adversarial DOM cannot hide an unbounded scan behind invisible content.
    const hidden = () => ({
      nodeType: 1,
      tagName: 'DIV',
      getClientRects: () => [],
      getAttribute: () => null,
      matches: () => false,
      childNodes: [],
    });
    const nodes = Array.from({ length: 600 }, (_, index) =>
      index % 2 === 0
        ? hidden()
        : { nodeType: 3, nodeValue: '   ', parentElement: { tagName: 'P', getClientRects: () => [] } },
    );
    let next = 0;
    const boot = bootBootstrap([], {
      documentElement: { scrollWidth: 1280, scrollHeight: 800, getAttribute: () => 'en' },
      createTreeWalker: () => ({ nextNode: () => nodes[next++] ?? null }),
    });
    boot.fire('message', { data: { type: 'curio:init' }, ports: [boot.port] });
    if (!boot.port.onmessage) throw new Error('port handler missing');
    boot.port.onmessage({ data: { type: 'curio:check-layout', request_id: 'layout-cap' } });
    expect(boot.posted.at(-1)).toMatchObject({
      type: 'curio:check-layout-result',
      request_id: 'layout-cap',
      diagnostics: {
        visible_text_chars: 0,
        visible_media: 0,
        sampled_nodes: 500,
        truncated: true,
        interactive_total: 0,
        interactive_unnamed: 0,
        images_total: 0,
        images_without_alt: 0,
        lang_missing: false,
      },
    });
    expect(JSON.stringify(boot.posted.at(-1))).not.toMatch(/artifact|accessible name|selector|https?:/i);
  });

  it('bounds oversized text before trimming and caps accessible-name lookups', () => {
    const parent = { tagName: 'P', getClientRects: () => [{ width: 10, height: 10 }] };
    const nodes = [{ nodeType: 3, nodeValue: 'x'.repeat(1_000_001), parentElement: parent }];
    let next = 0;
    const boot = bootBootstrap([], {
      documentElement: { scrollWidth: 1280, scrollHeight: 800, getAttribute: () => 'en' },
      createTreeWalker: () => ({ nextNode: () => nodes[next++] ?? null }),
    });
    boot.fire('message', { data: { type: 'curio:init' }, ports: [boot.port] });
    if (!boot.port.onmessage) throw new Error('port handler missing');
    boot.port.onmessage({ data: { type: 'curio:check-layout', request_id: 'layout-text' } });
    expect(boot.posted.at(-1)).toMatchObject({
      diagnostics: { sampled_nodes: 1, visible_text_chars: 1_000_000, truncated: true },
    });

    // A control with thousands of child nodes and thousands of aria-labelledby ids: the name
    // heuristic reads only a bounded prefix and a bounded number of references.
    let refCalls = 0;
    const childNodes = new Proxy(
      Array.from({ length: 1000 }, (_, index) => ({ nodeType: 3, nodeValue: index === 0 ? 'Save' : 'x' })),
      {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property) && Number(property) >= 20) {
            throw new Error('unbounded child traversal');
          }
          return Reflect.get(target, property, receiver);
        },
      },
    );
    const button = {
      nodeType: 1,
      tagName: 'BUTTON',
      childNodes,
      labels: undefined,
      getClientRects: () => [{ width: 10, height: 10 }],
      getAttribute: (name: string) => (name === 'aria-labelledby' ? 'ref '.repeat(10_000) : null),
      matches: () => true,
    };
    let buttonNext = 0;
    const buttonBoot = bootBootstrap([], {
      documentElement: { scrollWidth: 1280, scrollHeight: 800, getAttribute: () => 'en' },
      getElementById: () => {
        refCalls += 1;
        return null;
      },
      createTreeWalker: () => ({ nextNode: () => (buttonNext++ === 0 ? button : null) }),
    });
    buttonBoot.fire('message', { data: { type: 'curio:init' }, ports: [buttonBoot.port] });
    if (!buttonBoot.port.onmessage) throw new Error('port handler missing');
    buttonBoot.port.onmessage({ data: { type: 'curio:check-layout', request_id: 'layout-name' } });
    expect(refCalls).toBeLessThanOrEqual(8);
    expect(buttonBoot.posted.at(-1)).toMatchObject({
      diagnostics: { sampled_nodes: 1, interactive_total: 1, interactive_unnamed: 0 },
    });
  });

  it('declares the bounds in source so the parent schema can never reject a startup failure', () => {
    const render = readFileSync(fileURLToPath(new URL('../../server/src/services/render.ts', import.meta.url)), 'utf8');
    expect(render).toContain('var OUTBOX_MAX = 50;');
    // Diagnostics are bounded inside the frame: a sample cap, a text cap and counts only.
    expect(render).toContain('var CHECK_SAMPLE_MAX = 500;');
    expect(render).toContain('var CHECK_TEXT_MAX = 1000000;');
    expect(render).toContain('function collectCheckDiagnostics()');
    expect(render).toContain('result.diagnostics = diagnostics');
    expect(render).toContain('window.addEventListener("error", function (event) {');
    expect(render).toMatch(/send\(\{ type: "curio:resource-error", tag: clip\(String\(target\.tagName\)\.toLowerCase\(\), 32\) \}\);/);
    expect(render).toContain('message: clip(event.message || "Unknown error", 2000)');
  });
});

/* ------------------------------------------------------------------ */
/* Component (static markup)                                           */
/* ------------------------------------------------------------------ */

const DOC: RenderDoc = { mode: 'origin', src: 'http://localhost:3210/r/widget/v/3/tok/', version: 3, capabilities: ['storage'], type: 'text/html', slug: 'widget', title: 'Widget' };

function renderPanel(overrides: Partial<React.ComponentProps<typeof BrowserChecks>> = {}): string {
  return renderToStaticMarkup(
    createElement(BrowserChecks, {
      slug: 'widget',
      version: 3,
      latestVersion: 3,
      canRun: true,
      canShare: true,
      view: VIEW,
      viewError: null,
      onReloadView: async () => undefined,
      onShare: () => undefined,
      onClose: () => undefined,
      ...overrides,
    }),
  );
}

describe('BrowserChecks component', () => {
  it('offers a run only when the server switch allows it and the type applies', () => {
    const enabled = renderPanel();
    expect(enabled).toContain('data-testid="checks-run"');
    expect(enabled).toContain('Latest: not checked');
    expect(enabled).toContain('Checks observe startup only, in this browser');
    expect(enabled).not.toContain('allow-same-origin');

    // Disabled by the instance: the surface obeys and offers nothing.
    const disabled = renderPanel({ view: { ...VIEW, enabled: false, status: 'error' } });
    expect(disabled).toContain('data-testid="checks-disabled"');
    expect(disabled).toContain('ARTIFACT_CHECKS_ENABLED=false');
    expect(disabled).not.toContain('data-testid="checks-run"');
    expect(disabled).toContain('Disabled');

    // Unknown availability (failed load) or an unsupported type never offers a run either.
    const unavailable = renderPanel({ view: null, viewError: 'You do not have access to this artifact.' });
    expect(unavailable).toContain('role="alert"');
    expect(unavailable).not.toContain('data-testid="checks-run"');
    expect(renderPanel({ view: { ...VIEW, applicable: false } })).not.toContain('data-testid="checks-run"');
    // Viewers may read findings but not run them.
    expect(renderPanel({ canRun: false })).toContain('data-testid="checks-read-only"');
    expect(renderPanel({ canRun: false })).not.toContain('data-testid="checks-run"');
  });

  it('loads the exact version in two sandboxed frames, from the render origin or srcdoc', () => {
    const origin = renderToStaticMarkup(
      createElement(CheckPreview, { viewport: 'desktop', source: { kind: 'origin', src: DOC.src! }, frameRef: { current: null } }),
    );
    expect(origin).toContain('sandbox="allow-scripts"');
    expect(origin).toContain(`src="${DOC.src}"`);
    expect(origin).not.toContain('srcdoc');
    expect(origin).not.toContain('allow-same-origin');
    expect(origin).not.toContain('allow-top-navigation');
    expect(origin).toContain('width="1280"');
    expect(origin).toContain('height="800"');
    expect(origin).toContain('Desktop · 1280 × 800');

    const srcdoc = renderToStaticMarkup(
      createElement(CheckPreview, { viewport: 'mobile', source: { kind: 'srcdoc', srcDoc: '<p>hi</p>' }, frameRef: { current: null } }),
    );
    expect(srcdoc).toContain('src="/sandbox/srcdoc-host"');
    expect(srcdoc).not.toContain('&lt;p&gt;hi');
    expect(srcdoc).toContain('width="390"');
    expect(srcdoc).toContain('height="844"');
    expect(srcdoc).toContain('Mobile · 390 × 844');
    expect(srcdoc).toContain('sandbox="allow-scripts"');
  });

  it('reports both previews with readable symptoms and the recorded outcome per preview', () => {
    const desktop: CheckFrameResult = { status: 'completed', viewport: 'desktop', outcome: 'pass', error: null, symptoms: [], dropped: 0, capabilityCalls: 1, readyAfterMs: 90 };
    const mobile: CheckFrameResult = {
      status: 'completed',
      viewport: 'mobile',
      outcome: 'error',
      error: { category: 'runtime', line: 12, column: 3 },
      symptoms: [{ kind: 'runtime', category: 'runtime', detail: 'boom', line: 12, column: 3 }],
      dropped: 0,
      capabilityCalls: 0,
      readyAfterMs: 90,
    };
    const html = renderToStaticMarkup(createElement(CheckReport, { desktop, mobile }));
    expect(html).toContain('Mobile preview reported an error while starting.');
    expect(html).toContain('data-testid="checks-report-desktop" data-outcome="pass"');
    expect(html).toContain('data-testid="checks-report-mobile" data-outcome="error"');
    expect(html).toContain('Script error: boom (line 12, column 3)');
    expect(html).toContain('1 request for storage, AI, connectors or downloads was denied.');
    expect(html).toContain('Desktop · 1280 × 800');
    expect(html).toContain('Mobile · 390 × 844');
    // Nothing claims the artifact "works": only that startup was observed.
    expect(html).not.toMatch(/works|compatible|responsive/i);
  });

  it('shows recorded findings and a historical note only for the version on screen', () => {
    const recorded = renderPanel({
      latestVersion: 4,
      view: {
        ...VIEW,
        status: 'error',
        runs: [
          {
            id: 'r1',
            version: 3,
            status: 'error',
            recorded_at: Date.UTC(2026, 11, 8, 10, 15, 0),
            recorded_by: 'u1',
            desktop: { outcome: 'pass', error: null },
            mobile: { outcome: 'error', error: { category: 'runtime', line: 12, column: 3 } },
          },
        ],
      },
    });
    expect(recorded).toContain('data-testid="checks-recorded"');
    expect(recorded).toContain('Recorded for v3');
    expect(recorded).toContain('desktop pass · mobile error');
    expect(recorded).toContain('Latest: error');
    expect(recorded).toContain('Browser checks · v3');
  });
});

/* ------------------------------------------------------------------ */
/* ArtifactPage wiring                                                 */
/* ------------------------------------------------------------------ */

describe('artifact page wiring', () => {
  const page = read('src/pages/ArtifactPage.tsx');

  it('is discoverable before sharing: the menu item sits directly above Share and the toolbar has a button', () => {
    const share = page.indexOf("<DropdownMenu.Item\n                  onSelect={() => setShareOpen(true)}");
    const checks = page.indexOf('data-testid="browser-checks-menu-item"');
    expect(share).toBeGreaterThan(0);
    expect(checks).toBeGreaterThan(0);
    expect(checks).toBeLessThan(share);
    // The refined toolbar exposes the same hook through `ToolbarButton.testId` (and the
    // narrow-width overflow menu uses the object form of the same prop).
    expect(page).toContain('testId="checks-button"');
    expect(page).toContain("testId: 'checks-button'");
    expect(page).toContain("label: 'Run browser checks'");
    expect(read('src/components/BrowserChecks.tsx')).toContain(
      'Run the previews, read what was observed, then record the findings before sharing.',
    );
  });

  it('replaces the preview with the checks panel for the same exact version and only for sandboxed types', () => {
    expect(page).toContain('const checksPanel = checksOpen ? (\n    <BrowserChecks');
    expect(page).toContain('version={version.version}');
    expect(page).toContain('latestVersion={artifact.current_version}');
    expect(page).toContain('canRun={canEdit}');
    // Both viewer usages stay in place beside the panel, one per layout branch.
    expect(page.match(/\{checksPanel \?\? \(/g)?.length).toBe(2);
    expect(page.match(/<ViewerSwitch\n/g)?.length).toBe(2);
    expect(page).not.toContain('rounded-');
    expect(page).toContain('const checksAvailable = Boolean(artifact && version && checksType && artifact.role !== null);');
    expect(page).toContain('SNAPSHOT_EXPORT_TYPES.has(version.type)');
    // The run is offered only to editors and recording is bound to the version on screen.
    const component = read('src/components/BrowserChecks.tsx');
    expect(component).toContain('const submittable = input !== null && run?.version === version && canRun && enabled;');
    expect(component).toContain('if (previous && previous.phase === \'running\') {');
    expect(component).toContain('setNotice(\'Run cancelled. Nothing was recorded.\');');
    // Anonymous public-link visitors never fetch findings.
    expect(component).toContain('if (!allowed || !slug || version === null) {');
  });

  it('closes the panel when the artifact changes', () => {
    // The slug-change reset effect clears the checks panel together with every other
    // artifact-scoped surface; the dependency list keeps it tied to the current viewer.
    expect(page).toContain("    iframeSelectionRef.current = '';\n    setChecksOpen(false);\n  }, [slug]);");
  });
});

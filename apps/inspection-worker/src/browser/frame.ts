/**
 * Sandboxed Chromium session for one inspection snapshot.
 *
 * Each job launches a fresh browser process with Chromium's sandbox explicitly enabled. The
 * artifact is rendered inside an opaque `sandbox="allow-scripts"` iframe served entirely from
 * an in-memory resource allowlist; every other request, socket, popup, dialog, download and
 * navigation is refused. Captures, interaction steps, bounded diagnostics and pixel sampling
 * run without ever copying raw page messages, URLs, DOM dumps or interaction inputs.
 */

import { chromium, type Browser, type BrowserContext, type Frame, type Locator, type Page } from 'playwright-core';
import sharp from 'sharp';
import {
  MAX_INSPECT_IMAGE_BYTES,
  resolveInspectViewport,
  type InspectCapture,
  type InspectDiagnosticEntry,
  type InspectDiagnostics,
  type InspectGeometry,
  type InspectLocator,
  type InspectOptions,
  type InspectRenderSnapshot,
  type InspectStep,
} from '@curio/shared';
import {
  ARTIFACT_ORIGIN,
  INSPECTOR_URL,
  buildDocument,
  controllerPageHtml,
  DocumentBuildError,
  type MemoryResource,
} from './document.js';
import { InspectionError } from './errors.js';

export const CAPABILITY_LIMITATIONS = [
  'storage_disabled',
  'ai_disabled',
  'connectors_disabled',
  'downloads_disabled',
  'external_network_blocked',
  'external_navigation_blocked',
  'popups_blocked',
  'clipboard_disabled',
  'file_upload_disabled',
  'native_dialogs_blocked',
] as const;

const MAX_FRAME_SAMPLE_NODES = 5_000;
const MAX_FRAME_TEXT_CHARS = 100_000;
const MAX_CAPTURE_DIMENSION = 16_000;
const MAX_FULL_PAGE_HEIGHT = 16_000;

export interface RawCounts {
  console_error_count: number;
  page_error_count: number;
  failed_request_count: number;
  csp_violation_count: number;
}

export interface RawMeasurement {
  viewportWidth: number;
  viewportHeight: number;
  contentWidth: number;
  contentHeight: number;
  scrollX: number;
  scrollY: number;
  dpr: number;
  visible_text_chars: number;
  visible_media: number;
  sampled_nodes: number;
  truncated: boolean;
  interactive_total: number;
  interactive_unnamed: number;
  images_total: number;
  images_without_alt: number;
  lang_missing: boolean;
  clippingCount: number;
  overlapCount: number;
  brokenImages: number;
  positiveTabindex: number;
  smallTargets: number;
  formLabelMissing: number;
  headingOrderIssues: number;
  fingerprint: number;
}

export interface SnapshotRenderResult {
  captures: InspectCapture[];
  diagnostics: InspectDiagnostics;
  geometry: InspectGeometry;
  /** Viewport screenshot at the end of the scenario (used only for version comparison). */
  finalViewportScreenshot: Buffer;
  slide?: number | undefined;
}

export interface SnapshotRenderRequest {
  snapshot: InspectRenderSnapshot;
  options: InspectOptions;
  deadlineAt: number;
  /** Emit initial/step captures (primary snapshot) or only run the scenario (comparison snapshot). */
  emitCaptures: boolean;
  /** Skip DOM diagnostics for the comparison-side replay. */
  measureDiagnostics: boolean;
}

function now(): number {
  return Date.now();
}

function remaining(deadlineAt: number): number {
  return deadlineAt - now();
}

function requireBudget(deadlineAt: number): number {
  const left = remaining(deadlineAt);
  if (left <= 0) {
    throw new InspectionError('render_timeout', 'budget', 'Inspection exceeded its deadline.', {
      details: { reason: 'budget' },
    });
  }
  return left;
}

function clampInt(value: unknown, min: number, max: number, fallback = min): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function clampNumber(value: unknown, min: number, max: number, fallback = min): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function emptyMeasurement(options: InspectOptions): RawMeasurement {
  const vp = resolveInspectViewport(options.viewport);
  return {
    viewportWidth: vp.width,
    viewportHeight: vp.height,
    contentWidth: vp.width,
    contentHeight: vp.height,
    scrollX: 0,
    scrollY: 0,
    dpr: vp.device_scale_factor,
    visible_text_chars: 0,
    visible_media: 0,
    sampled_nodes: 0,
    truncated: false,
    interactive_total: 0,
    interactive_unnamed: 0,
    images_total: 0,
    images_without_alt: 0,
    lang_missing: false,
    clippingCount: 0,
    overlapCount: 0,
    brokenImages: 0,
    positiveTabindex: 0,
    smallTargets: 0,
    formLabelMissing: 0,
    headingOrderIssues: 0,
    fingerprint: 0,
  };
}

export function emptyDiagnostics(options?: { diagnostics?: boolean }): InspectDiagnostics {
  return {
    entries: [],
    console_error_count: 0,
    page_error_count: 0,
    failed_request_count: 0,
    csp_violation_count: 0,
    visible_text_chars: 0,
    visible_media: 0,
    sampled_nodes: 0,
    truncated: false,
    interactive_total: 0,
    interactive_unnamed: 0,
    images_total: 0,
    images_without_alt: 0,
    lang_missing: false,
    accessibility_hints: [],
    capability_limitations: options?.diagnostics === false ? ['storage_disabled', 'ai_disabled', 'connectors_disabled'] : [...CAPABILITY_LIMITATIONS],
  };
}

function sanitizeMeasurement(raw: unknown, options: InspectOptions): RawMeasurement {
  const fallback = emptyMeasurement(options);
  if (!raw || typeof raw !== 'object') return fallback;
  const rec = raw as Record<string, unknown>;
  const measurement: RawMeasurement = {
    viewportWidth: clampInt(rec.viewportWidth, 1, 16_384, fallback.viewportWidth),
    viewportHeight: clampInt(rec.viewportHeight, 1, 16_384, fallback.viewportHeight),
    contentWidth: clampInt(rec.contentWidth, 0, 1_000_000, 0),
    contentHeight: clampInt(rec.contentHeight, 0, 1_000_000, 0),
    scrollX: clampInt(rec.scrollX, 0, 1_000_000, 0),
    scrollY: clampInt(rec.scrollY, 0, 1_000_000, 0),
    dpr: clampNumber(rec.dpr, 0.1, 4, fallback.dpr),
    visible_text_chars: clampInt(rec.visible_text_chars, 0, 1_000_000, 0),
    visible_media: clampInt(rec.visible_media, 0, 50_000, 0),
    sampled_nodes: clampInt(rec.sampled_nodes, 0, 50_000, 0),
    truncated: rec.truncated === true,
    interactive_total: clampInt(rec.interactive_total, 0, 50_000, 0),
    interactive_unnamed: clampInt(rec.interactive_unnamed, 0, 50_000, 0),
    images_total: clampInt(rec.images_total, 0, 50_000, 0),
    images_without_alt: clampInt(rec.images_without_alt, 0, 50_000, 0),
    lang_missing: rec.lang_missing === true,
    clippingCount: clampInt(rec.clippingCount, 0, 50_000, 0),
    overlapCount: clampInt(rec.overlapCount, 0, 50_000, 0),
    brokenImages: clampInt(rec.brokenImages, 0, 50_000, 0),
    positiveTabindex: clampInt(rec.positiveTabindex, 0, 50_000, 0),
    smallTargets: clampInt(rec.smallTargets, 0, 50_000, 0),
    formLabelMissing: clampInt(rec.formLabelMissing, 0, 50_000, 0),
    headingOrderIssues: clampInt(rec.headingOrderIssues, 0, 50_000, 0),
    fingerprint: clampNumber(rec.fingerprint, 0, 1e15, 0),
  };
  // Preserve the contract invariants even if a hostile page returned impossible numbers.
  measurement.visible_media = Math.min(measurement.visible_media, measurement.sampled_nodes);
  measurement.interactive_total = Math.min(measurement.interactive_total, measurement.sampled_nodes);
  measurement.images_total = Math.min(measurement.images_total, measurement.sampled_nodes);
  measurement.interactive_unnamed = Math.min(measurement.interactive_unnamed, measurement.interactive_total);
  measurement.images_without_alt = Math.min(measurement.images_without_alt, measurement.images_total);
  if (measurement.sampled_nodes === 0) measurement.visible_text_chars = 0;
  return measurement;
}

export function buildDiagnostics(input: {
  options: InspectOptions;
  counts: RawCounts;
  measurement: RawMeasurement;
  unstable: boolean;
}): InspectDiagnostics {
  const { options, counts, measurement, unstable } = input;
  if (!options.diagnostics) {
    return {
      ...emptyDiagnostics({ diagnostics: false }),
      capability_limitations: [...CAPABILITY_LIMITATIONS],
    };
  }
  const entries: InspectDiagnosticEntry[] = [];
  const push = (entry: InspectDiagnosticEntry): void => {
    if (entries.length < 100) entries.push(entry);
  };

  if (counts.console_error_count > 0) {
    push({
      category: 'console',
      severity: 'error',
      message: 'Console error output was emitted.',
      count: Math.min(10_000, counts.console_error_count),
    });
  }
  if (counts.page_error_count > 0) {
    push({
      category: 'page_error',
      severity: 'error',
      message: 'A script error occurred on the page.',
      count: Math.min(10_000, counts.page_error_count),
    });
  }
  if (counts.csp_violation_count > 0) {
    push({
      category: 'csp',
      severity: 'error',
      message: 'A request was blocked by the content security policy.',
      count: Math.min(10_000, counts.csp_violation_count),
    });
  }
  if (counts.failed_request_count > 0) {
    push({
      category: 'resource',
      severity: 'warning',
      message: 'One or more resource requests failed or were blocked.',
      count: Math.min(10_000, counts.failed_request_count),
    });
  }
  if (measurement.brokenImages > 0) {
    push({
      category: 'resource',
      severity: 'warning',
      message: 'One or more image elements failed to load.',
      count: Math.min(10_000, measurement.brokenImages),
    });
  }
  if (
    measurement.visible_text_chars === 0 &&
    measurement.visible_media === 0 &&
    !measurement.truncated
  ) {
    push({
      category: 'render',
      severity: 'warning',
      message: 'The page rendered no visible text or media.',
    });
  }
  if (measurement.contentWidth > measurement.viewportWidth) {
    push({
      category: 'layout',
      severity: 'warning',
      message: `Horizontal overflow measured: content width ${measurement.contentWidth}px exceeds viewport width ${measurement.viewportWidth}px.`,
    });
  }
  if (measurement.clippingCount > 0) {
    push({
      category: 'layout',
      severity: 'warning',
      message: 'One or more elements clip overflowing content.',
      count: Math.min(10_000, measurement.clippingCount),
    });
  }
  if (measurement.overlapCount > 0) {
    push({
      category: 'layout',
      severity: 'warning',
      message: 'Overlapping visible elements were detected.',
      count: Math.min(10_000, measurement.overlapCount),
    });
  }
  if (unstable) {
    push({
      category: 'layout',
      severity: 'warning',
      message: 'Layout geometry changed during observation.',
    });
  }

  const accessibility_hints: InspectDiagnostics['accessibility_hints'] = [];
  const addHint = (hint: InspectDiagnostics['accessibility_hints'][number]): void => {
    if (accessibility_hints.length < 50) accessibility_hints.push(hint);
  };
  if (measurement.interactive_unnamed > 0) {
    addHint({
      kind: 'unnamed_control',
      severity: 'warning',
      count: Math.min(10_000, measurement.interactive_unnamed),
      detail: 'An interactive control has no accessible name.',
    });
  }
  if (measurement.images_without_alt > 0) {
    addHint({
      kind: 'missing_alt',
      severity: 'warning',
      count: Math.min(10_000, measurement.images_without_alt),
      detail: 'An image has no alt attribute.',
    });
  }
  if (measurement.lang_missing) {
    addHint({
      kind: 'lang_missing',
      severity: 'warning',
      count: 1,
      detail: 'The document has no language declaration.',
    });
  }
  if (measurement.headingOrderIssues > 0) {
    addHint({
      kind: 'heading_order',
      severity: 'info',
      count: Math.min(10_000, measurement.headingOrderIssues),
      detail: 'Heading levels skip a level in document order.',
    });
  }
  if (measurement.positiveTabindex > 0) {
    addHint({
      kind: 'focus_order',
      severity: 'info',
      count: Math.min(10_000, measurement.positiveTabindex),
      detail: 'Positive tabindex values alter the natural focus order.',
    });
  }
  if (measurement.smallTargets > 0) {
    addHint({
      kind: 'small_target',
      severity: 'info',
      count: Math.min(10_000, measurement.smallTargets),
      detail: 'A visible interactive target is smaller than 24 by 24 CSS pixels.',
    });
  }
  if (measurement.formLabelMissing > 0) {
    addHint({
      kind: 'form_label_missing',
      severity: 'warning',
      count: Math.min(10_000, measurement.formLabelMissing),
      detail: 'A form control has no associated label.',
    });
  }

  return {
    entries,
    console_error_count: Math.min(1_000_000, counts.console_error_count),
    page_error_count: Math.min(1_000_000, counts.page_error_count),
    failed_request_count: Math.min(1_000_000, counts.failed_request_count),
    csp_violation_count: Math.min(1_000_000, counts.csp_violation_count),
    visible_text_chars: measurement.visible_text_chars,
    visible_media: measurement.visible_media,
    sampled_nodes: measurement.sampled_nodes,
    truncated: measurement.truncated,
    interactive_total: measurement.interactive_total,
    interactive_unnamed: measurement.interactive_unnamed,
    images_total: measurement.images_total,
    images_without_alt: measurement.images_without_alt,
    lang_missing: measurement.lang_missing,
    accessibility_hints,
    capability_limitations: [...CAPABILITY_LIMITATIONS],
  };
}

/** Launch a fresh sandboxed Chromium. Never retries without the Chromium sandbox. */
export async function launchInspectionChromium(): Promise<Browser> {
  const executablePath =
    process.env.INSPECT_CHROMIUM_PATH?.trim() || process.env.CHROMIUM_PATH?.trim() || undefined;
  return chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    chromiumSandbox: true,
    args: [
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--proxy-server=127.0.0.1:9',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-domain-reliability',
      '--disable-sync',
      '--disable-extensions',
      '--disable-default-apps',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-breakpad',
      '--disable-pings',
      '--no-pings',
      '--mute-audio',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--force-webrtc-ip-handling-policy',
      '--disable-features=Translate,OptimizationHints,MediaRouter,InterestFeedContentSuggestions',
    ],
  });
}

function bounded<T>(promise: Promise<T>, ms: number, onTimeout: () => InspectionError): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(onTimeout());
    }, Math.max(1, ms));
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function timeoutError(_deadlineAt: number): InspectionError {
  return new InspectionError('render_timeout', 'budget', 'Inspection exceeded its deadline.', {
    details: { reason: 'budget' },
  });
}

async function frameEvaluate<T>(
  frame: Frame,
  pageFunction: (arg?: any) => T | Promise<T>,
  deadlineAt: number,
  capMs = 3_000,
  arg?: unknown,
): Promise<T> {
  const left = requireBudget(deadlineAt);
  const ms = Math.min(left, capMs);
  return bounded<T>(
    Promise.resolve(frame.evaluate(pageFunction as any, arg as any)) as Promise<T>,
    ms,
    () => timeoutError(deadlineAt),
  );
}

async function measureFrame(frame: Frame, options: InspectOptions, deadlineAt: number): Promise<RawMeasurement> {
  const raw = await frameEvaluate(
    frame,
    ((args: { maxNodes: number; maxText: number }) => {
      const win = window as any;
      const root = document.documentElement;
      const body = document.body;
      const diagnostics = {
        visible_text_chars: 0,
        visible_media: 0,
        sampled_nodes: 0,
        truncated: false,
        interactive_total: 0,
        interactive_unnamed: 0,
        images_total: 0,
        images_without_alt: 0,
        lang_missing: true,
      };
      let clippingCount = 0;
      let overlapCount = 0;
      let brokenImages = 0;
      let positiveTabindex = 0;
      let smallTargets = 0;
      let formLabelMissing = 0;
      let headingOrderIssues = 0;
      let fingerprint = 0;
      const rects: Array<{ el: Element; left: number; top: number; width: number; height: number; area: number }> = [];

      diagnostics.lang_missing =
        !root || typeof root.getAttribute !== 'function' || String(root.getAttribute('lang') || '').trim().length === 0;

      const isRendered = (element: Element | null): boolean => {
        if (!element || typeof element.getBoundingClientRect !== 'function') return false;
        try {
          const style = win.getComputedStyle(element);
          if (!style || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
            return false;
          }
          if (Number(style.opacity) === 0) return false;
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        } catch {
          return false;
        }
      };

      const boundedText = (value: unknown, max = 200): boolean =>
        typeof value === 'string' && value.slice(0, max).trim().length > 0;

      const directText = (element: Element | null): string => {
        if (!element || !element.childNodes) return '';
        let text = '';
        const kids = element.childNodes;
        const limit = Math.min(kids.length, 20);
        for (let i = 0; i < limit; i += 1) {
          const child = kids[i];
          if (!child) continue;
          if (child.nodeType === 3) {
            const chunk = String(child.nodeValue || '');
            text += chunk.length > 200 ? chunk.slice(0, 200) : chunk;
          } else if (child.nodeType === 1 && child.childNodes) {
            const grand = child.childNodes;
            const grandLimit = Math.min(grand.length, 10);
            for (let j = 0; j < grandLimit; j += 1) {
              const grandNode = grand[j];
              if (grandNode && grandNode.nodeType === 3) {
                const chunk = String(grandNode.nodeValue || '');
                text += chunk.length > 200 ? chunk.slice(0, 200) : chunk;
              }
            }
            const grandEl = child as Element;
            if (String(grandEl.tagName || '').toLowerCase() === 'img') {
              const alt = grandEl.getAttribute('alt');
              if (boundedText(alt)) text += ` ${String(alt).slice(0, 200)}`;
            }
          }
          if (text.length >= 200) break;
        }
        return text.slice(0, 200);
      };

      const hasAccessibleName = (element: Element, tag: string): boolean => {
        if (!element || typeof element.getAttribute !== 'function') return true;
        if (boundedText(element.getAttribute('aria-label'))) return true;
        const labelledBy = element.getAttribute('aria-labelledby');
        if (labelledBy && typeof document.getElementById === 'function') {
          const ids = String(labelledBy).slice(0, 200).split(' ');
          const refs = Math.min(ids.length, 8);
          for (let i = 0; i < refs; i += 1) {
            const referenced = ids[i] ? document.getElementById(ids[i]!) : null;
            if (referenced && boundedText(directText(referenced))) return true;
          }
        }
        if (boundedText(element.getAttribute('title'))) return true;
        if (tag === 'input') {
          const type = String(element.getAttribute('type') || 'text').toLowerCase();
          if (type === 'hidden') return true;
          const value = element.getAttribute('value');
          if ((type === 'button' || type === 'submit' || type === 'reset') && boundedText(value)) return true;
          if (type === 'image' && boundedText(element.getAttribute('alt'))) return true;
          if (boundedText(element.getAttribute('placeholder'))) return true;
        }
        if (tag === 'select' || tag === 'textarea') {
          if (boundedText(element.getAttribute('placeholder'))) return true;
        }
        const labels = (element as HTMLInputElement).labels;
        if (labels) {
          const labelCount = Math.min(labels.length, 4);
          for (let l = 0; l < labelCount; l += 1) {
            if (boundedText(directText(labels[l]!))) return true;
          }
        }
        return boundedText(directText(element));
      };

      const interactiveSelector =
        'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="textbox"],[role="combobox"],[role="slider"],[role="spinbutton"],[tabindex]';
      const mediaSelector = 'img,svg,canvas,video,audio,picture,iframe,object,embed';
      const clippingSelector = '*';

      try {
        if (root) {
          const all = root.querySelectorAll(clippingSelector);
          const clipLimit = Math.min(all.length, 400);
          for (let i = 0; i < clipLimit; i += 1) {
            const el = all[i]!;
            const tag = String(el.tagName || '').toLowerCase();
            if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript') continue;
            if (!isRendered(el)) continue;
            const style = win.getComputedStyle(el);
            if (
              (style.overflowX === 'hidden' || style.overflowX === 'clip' || style.overflowY === 'hidden' || style.overflowY === 'clip') &&
              ((el.scrollWidth || 0) > (el.clientWidth || 0) + 1 || (el.scrollHeight || 0) > (el.clientHeight || 0) + 1)
            ) {
              clippingCount += 1;
              if (clippingCount >= 10_000) break;
            }
          }
        }

        const headingEls = root ? root.querySelectorAll('h1,h2,h3,h4,h5,h6') : [];
        let previousHeading = 0;
        const headingLimit = Math.min(headingEls.length, 200);
        for (let i = 0; i < headingLimit; i += 1) {
          const el = headingEls[i]!;
          if (!isRendered(el)) continue;
          const level = Number(String(el.tagName || '').slice(1));
          if (!Number.isFinite(level) || level < 1 || level > 6) continue;
          if (previousHeading > 0 && level > previousHeading + 1) headingOrderIssues += 1;
          previousHeading = level;
        }

        if (body && typeof document.createTreeWalker === 'function' && typeof NodeFilter !== 'undefined') {
          const walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null);
          let node = walker.nextNode();
          while (node) {
            if (diagnostics.sampled_nodes >= args.maxNodes) {
              diagnostics.truncated = true;
              break;
            }
            diagnostics.sampled_nodes += 1;
            if (node.nodeType === 3) {
              const parent = node.parentElement;
              const parentTag = parent && parent.tagName ? String(parent.tagName).toLowerCase() : '';
              if (parentTag === 'script' || parentTag === 'style' || parentTag === 'template' || parentTag === 'noscript') {
                node = walker.nextNode();
                continue;
              }
              const rawText = String(node.nodeValue || '');
              const remainingText = args.maxText - diagnostics.visible_text_chars;
              if (remainingText <= 0) {
                diagnostics.truncated = true;
                break;
              }
              const sample = rawText.slice(0, remainingText);
              if (sample.trim().length > 0 && isRendered(parent)) {
                diagnostics.visible_text_chars += sample.length;
              }
              if (rawText.length > remainingText) {
                diagnostics.truncated = true;
                break;
              }
              node = walker.nextNode();
              continue;
            }
            if (node.nodeType !== 1) {
              node = walker.nextNode();
              continue;
            }
            const element = node as Element;
            const tag = element.tagName ? String(element.tagName).toLowerCase() : '';
            if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript') {
              node = walker.nextNode();
              continue;
            }
            if (isRendered(element)) {
              const rect = element.getBoundingClientRect();
              if (
                rects.length < 160 &&
                tag !== 'html' &&
                tag !== 'body' &&
                /^(?:block|flex|grid|table|list-item|inline-block|inline-flex|inline-grid|absolute|fixed|relative|sticky)$/.test(
                  win.getComputedStyle(element).display || '',
                )
              ) {
                rects.push({
                  el: element,
                  left: rect.left + win.scrollX,
                  top: rect.top + win.scrollY,
                  width: rect.width,
                  height: rect.height,
                  area: rect.width * rect.height,
                });
              }
              if (rects.length <= 160) {
                fingerprint =
                  (fingerprint +
                    Math.round(rect.left * 4) * 3 +
                    Math.round(rect.top * 4) * 5 +
                    Math.round(rect.width * 4) * 7 +
                    Math.round(rect.height * 4) * 11) %
                  1e12;
              }
              if (typeof element.matches === 'function' && element.matches(mediaSelector)) {
                diagnostics.visible_media += 1;
              }
              if (tag === 'img') {
                const img = element as HTMLImageElement;
                if (img.complete && img.naturalWidth === 0) brokenImages += 1;
              }
              const ariaHidden = element.getAttribute('aria-hidden') === 'true';
              if (!ariaHidden && typeof element.matches === 'function' && element.matches(interactiveSelector)) {
                diagnostics.interactive_total += 1;
                if (!hasAccessibleName(element, tag)) diagnostics.interactive_unnamed += 1;
                if (rect.width < 24 || rect.height < 24) smallTargets += 1;
                if (tag === 'input' || tag === 'select' || tag === 'textarea') {
                  const type = String(element.getAttribute('type') || 'text').toLowerCase();
                  if (type !== 'hidden' && !hasAccessibleName(element, tag)) formLabelMissing += 1;
                }
              }
              if (!ariaHidden && tag === 'img') {
                diagnostics.images_total += 1;
                if (element.getAttribute('alt') === null) diagnostics.images_without_alt += 1;
              }
              const tabindex = element.getAttribute('tabindex');
              if (tabindex !== null && Number(tabindex) > 0) positiveTabindex += 1;
            }
            node = walker.nextNode();
          }
        }

        // Conservative sibling/positioned overlap check (ancestor/descendant pairs are never overlaps).
        for (let i = 0; i < rects.length; i += 1) {
          for (let j = i + 1; j < rects.length; j += 1) {
            const a = rects[i]!;
            const b = rects[j]!;
            if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
            const left = Math.max(a.left, b.left);
            const right = Math.min(a.left + a.width, b.left + b.width);
            const top = Math.max(a.top, b.top);
            const bottom = Math.min(a.top + a.height, b.top + b.height);
            if (right <= left || bottom <= top) continue;
            const intersection = (right - left) * (bottom - top);
            const smaller = Math.min(a.area, b.area);
            if (smaller > 0 && intersection > 100 && intersection / smaller > 0.5) {
              overlapCount += 1;
              if (overlapCount >= 10_000) break;
            }
          }
          if (overlapCount >= 10_000) break;
        }
      } catch {
        diagnostics.truncated = true;
      }

      const cap = (value: unknown, max: number): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(Math.floor(value), max) : 0);
      return {
        viewportWidth: cap(win.innerWidth, 16_384),
        viewportHeight: cap(win.innerHeight, 16_384),
        contentWidth: cap(Math.max(root ? root.scrollWidth : 0, body ? body.scrollWidth : 0), 1_000_000),
        contentHeight: cap(Math.max(root ? root.scrollHeight : 0, body ? body.scrollHeight : 0), 1_000_000),
        scrollX: cap(win.scrollX, 1_000_000),
        scrollY: cap(win.scrollY, 1_000_000),
        dpr: typeof win.devicePixelRatio === 'number' && Number.isFinite(win.devicePixelRatio) ? Math.min(4, Math.max(0.1, win.devicePixelRatio)) : 1,
        visible_text_chars: cap(diagnostics.visible_text_chars, 1_000_000),
        visible_media: cap(diagnostics.visible_media, 50_000),
        sampled_nodes: cap(diagnostics.sampled_nodes, 50_000),
        truncated: diagnostics.truncated === true,
        interactive_total: cap(diagnostics.interactive_total, 50_000),
        interactive_unnamed: cap(diagnostics.interactive_unnamed, 50_000),
        images_total: cap(diagnostics.images_total, 50_000),
        images_without_alt: cap(diagnostics.images_without_alt, 50_000),
        lang_missing: diagnostics.lang_missing === true,
        clippingCount: cap(clippingCount, 50_000),
        overlapCount: cap(overlapCount, 50_000),
        brokenImages: cap(brokenImages, 50_000),
        positiveTabindex: cap(positiveTabindex, 50_000),
        smallTargets: cap(smallTargets, 50_000),
        formLabelMissing: cap(formLabelMissing, 50_000),
        headingOrderIssues: cap(headingOrderIssues, 50_000),
        fingerprint: cap(fingerprint, 1e15),
      };
    }) as any,
    deadlineAt,
    2_500,
    { maxNodes: MAX_FRAME_SAMPLE_NODES, maxText: MAX_FRAME_TEXT_CHARS },
  );
  return sanitizeMeasurement(raw, options);
}

async function readGeometry(frame: Frame, options: InspectOptions, deadlineAt: number): Promise<RawMeasurement> {
  const raw = await measureFrame(frame, options, deadlineAt);
  return raw;
}

async function settleFrame(frame: Frame, deadlineAt: number): Promise<void> {
  const left = requireBudget(deadlineAt);
  const ms = Math.min(left, 900);
  await frameEvaluate(
    frame,
    ((args: { ms: number }) => {
      const win = window as any;
      const timeout = (limit: number) => new Promise<void>((resolve) => setTimeout(resolve, limit));
      const work = (async () => {
        const fonts = win.document && win.document.fonts && win.document.fonts.ready;
        if (fonts) await Promise.race([fonts.catch(() => undefined), timeout(args.ms)]);
        const images = Array.from(win.document ? win.document.images || [] : []).slice(0, 200) as HTMLImageElement[];
        const pending = images.map((img) => {
          if (img.complete) return Promise.resolve();
          if (typeof img.decode === 'function') return img.decode().catch(() => undefined);
          return new Promise<void>((resolve) => {
            const done = () => resolve();
            img.addEventListener('load', done, { once: true });
            img.addEventListener('error', done, { once: true });
            setTimeout(done, args.ms);
          });
        });
        await Promise.race([Promise.all(pending), timeout(args.ms)]);
        await Promise.race([
          new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
          timeout(args.ms),
        ]);
      })();
      return work;
    }) as any,
    deadlineAt,
    ms + 250,
    { ms },
  );
}

async function injectDeterminism(frame: Frame, theme: 'light' | 'dark', deadlineAt: number): Promise<void> {
  await frameEvaluate(
    frame,
    ((value: { theme: string }) => {
      const doc = document;
      const style = doc.createElement('style');
      style.setAttribute('data-curio-inspect', '');
      style.textContent =
        '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;transition-delay:0s!important;scroll-behavior:auto!important;}html{color-scheme:' +
        value.theme +
        ';}';
      (doc.head || doc.documentElement).appendChild(style);
      if (doc.documentElement) doc.documentElement.setAttribute('data-theme', value.theme);
    }) as any,
    deadlineAt,
    2_000,
    { theme },
  ).catch((error) => {
    if (error instanceof InspectionError && error.code === 'render_timeout') throw error;
    // A hostile page that removed the document head is reported via diagnostics, not fatal.
  });
}

async function raf(frame: Frame, deadlineAt: number): Promise<void> {
  await frameEvaluate(
    frame,
    (() =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      )) as () => Promise<void>,
    deadlineAt,
    500,
  );
}

async function locate(
  frame: Frame,
  locator: InspectLocator,
  stepIndex: number,
  includeHidden = false,
): Promise<Locator> {
  let target: Locator;
  if (locator.role && locator.name) {
    target = frame.getByRole(locator.role as Parameters<Frame['getByRole']>[0], {
      name: locator.name,
      exact: true,
      ...(includeHidden ? { includeHidden: true } : {}),
    });
  } else if (locator.label) {
    target = frame.getByLabel(locator.label, { exact: true });
  } else {
    throw new InspectionError('locator_not_found', 'interaction', 'The locator did not match any control.', {
      details: { step_index: stepIndex, reason: 'locator' },
    });
  }
  const count = await target.count();
  if (count === 0) {
    throw new InspectionError('locator_not_found', 'interaction', 'The locator did not match any control.', {
      details: { step_index: stepIndex, reason: 'locator' },
    });
  }
  if (count > 1) {
    throw new InspectionError('locator_ambiguous', 'interaction', 'The locator matched more than one control.', {
      details: { step_index: stepIndex, reason: 'locator' },
    });
  }
  return target;
}

async function runSteps(
  frame: Frame,
  page: Page,
  options: InspectOptions,
  deadlineAt: number,
  context: {
    snapshot: InspectRenderSnapshot;
    slide?: number | undefined;
    emitCaptures: boolean;
    captureBuffer: (kind: 'step', id: string | undefined, stepIndex: number, fullPage: boolean) => Promise<void>;
  },
): Promise<void> {
  for (let index = 0; index < options.steps.length; index += 1) {
    const step: InspectStep = options.steps[index]!;
    const left = requireBudget(deadlineAt);
    const stepTimeout = Math.min(left, 3_000);
    try {
      switch (step.action) {
        case 'click': {
          const target = await locate(frame, step.locator, index);
          await target.click({ timeout: stepTimeout });
          break;
        }
        case 'fill': {
          const target = await locate(frame, step.locator, index);
          await target.fill(step.value, { timeout: stepTimeout });
          break;
        }
        case 'select': {
          const target = await locate(frame, step.locator, index);
          await target.selectOption(step.value, { timeout: stepTimeout });
          break;
        }
        case 'press': {
          if (step.locator) {
            const target = await locate(frame, step.locator, index);
            await target.press(step.key, { timeout: stepTimeout });
          } else {
            await page.keyboard.press(step.key);
          }
          break;
        }
        case 'scroll': {
          const dx = step.direction === 'left' ? -step.amount : step.direction === 'right' ? step.amount : 0;
          const dy = step.direction === 'up' ? -step.amount : step.direction === 'down' ? step.amount : 0;
          if (step.locator) {
            const target = await locate(frame, step.locator, index);
            await target.evaluate(
              ((el: Element, delta: [number, number]) => {
                if (el && typeof (el as HTMLElement).scrollBy === 'function') {
                  (el as HTMLElement).scrollBy(delta[0], delta[1]);
                }
              }) as any,
              [dx, dy],
            );
          } else {
            await frameEvaluate(
              frame,
              ((delta: [number, number]) => {
                window.scrollBy(delta[0], delta[1]);
              }) as any,
              deadlineAt,
              1_000,
              [dx, dy],
            );
          }
          break;
        }
        case 'wait_for': {
          if (!step.locator) {
            const waitMs = Math.min(step.timeout_ms ?? 0, Math.max(0, remaining(deadlineAt)));
            if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
            break;
          }
          const waitTimeout = Math.min(step.timeout_ms ?? stepTimeout, Math.max(1, left));
          const state = step.state ?? 'visible';
          const started = now();
          let matched = false;
          while (now() - started <= waitTimeout) {
            const target = await locate(frame, step.locator, index, true).catch(() => null);
            if (state === 'hidden') {
              if (!target) {
                matched = true;
                break;
              }
              if (!(await target.isVisible().catch(() => true))) {
                matched = true;
                break;
              }
            } else if (target) {
              if (state === 'attached') {
                matched = true;
                break;
              }
              if (state === 'visible' && (await target.isVisible().catch(() => false))) {
                matched = true;
                break;
              }
              if (state === 'enabled' && (await target.isEnabled().catch(() => false))) {
                matched = true;
                break;
              }
            }
            if (remaining(deadlineAt) <= 0) throw timeoutError(deadlineAt);
            await new Promise((resolve) => setTimeout(resolve, 40));
          }
          if (!matched) {
            throw new InspectionError('interaction_failed', 'interaction', 'The wait_for step timed out.', {
              details: { step_index: index, reason: 'locator' },
            });
          }
          break;
        }
        case 'capture': {
          if (context.emitCaptures) {
            await settleFrame(frame, deadlineAt);
            await context.captureBuffer('step', step.id, index, step.full_page === true);
          }
          break;
        }
        default:
          break;
      }
    } catch (error) {
      if (error instanceof InspectionError) throw error;
      const message = error instanceof Error ? error.message : '';
      if (/crash/i.test(message)) {
        throw new InspectionError('renderer_crashed', 'render', 'The isolated renderer crashed.');
      }
      if (/timeout/i.test(message)) {
        throw new InspectionError('interaction_failed', 'interaction', 'The interaction step timed out.', {
          details: { step_index: index, reason: 'locator' },
        });
      }
      throw new InspectionError('interaction_failed', 'interaction', 'The interaction step could not be completed.', {
        details: { step_index: index, reason: 'locator' },
      });
    }
  }
}

async function metadataForImage(buffer: Buffer): Promise<{ width: number; height: number }> {
  const meta = await sharp(buffer).metadata();
  if (!meta.width || !meta.height) throw new InspectionError('render_failed', 'render', 'A capture could not be decoded.');
  return { width: meta.width, height: meta.height };
}

function buildGeometry(measurement: RawMeasurement, segment?: { index: number; count: number }): InspectGeometry {
  return {
    viewport_width: measurement.viewportWidth,
    viewport_height: measurement.viewportHeight,
    content_width: measurement.contentWidth,
    content_height: measurement.contentHeight,
    scroll_x: measurement.scrollX,
    scroll_y: measurement.scrollY,
    device_scale_factor: measurement.dpr,
    ...(segment ? { segment } : {}),
  };
}

export async function renderSnapshot(
  browser: Browser,
  request: SnapshotRenderRequest,
): Promise<SnapshotRenderResult> {
  const { snapshot, options, deadlineAt } = request;
  const viewport = resolveInspectViewport(options.viewport);
  let built;
  try {
    built = buildDocument(snapshot, options);
  } catch (error) {
    if (error instanceof DocumentBuildError) {
      const code = error.code === 'payload_too_large' ? 'payload_too_large' : error.code === 'unsupported' ? 'unsupported' : 'render_failed';
      throw new InspectionError(
        code,
        code === 'payload_too_large' ? 'budget' : code === 'unsupported' ? 'validation' : 'render',
        error.message,
      );
    }
    throw new InspectionError('render_failed', 'render', 'The artifact document could not be prepared.');
  }

  const counts: RawCounts = {
    console_error_count: 0,
    page_error_count: 0,
    failed_request_count: 0,
    csp_violation_count: 0,
  };

  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let crashed = false;
  try {
    context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: viewport.device_scale_factor,
      colorScheme: options.theme,
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
      acceptDownloads: false,
      javaScriptEnabled: true,
      locale: 'en-US',
      timezoneId: 'UTC',
      permissions: [],
    });
    const allowlist: Map<string, MemoryResource> = built.resources;
    await context.route('**/*', async (route) => {
      const req = route.request();
      const url = req.url();
      if (url === INSPECTOR_URL) {
        return route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: controllerPageHtml(),
          headers: { 'cache-control': 'no-store' },
        });
      }
      if (/^(?:data:|blob:|about:blank)/.test(url)) return route.continue();
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return route.abort();
      }
      if (parsed.origin !== ARTIFACT_ORIGIN) return route.abort();
      const resource = allowlist.get(parsed.pathname);
      if (!resource) return route.abort();
      return route.fulfill({
        status: 200,
        contentType: resource.mime,
        body: resource.body,
        headers: { 'cache-control': 'no-store', 'access-control-allow-origin': 'null' },
      });
    });
    await context.routeWebSocket('**/*', (ws) => {
      void Promise.resolve(ws.close({ code: 1008, reason: 'blocked' })).catch(() => undefined);
    });

    page = await context.newPage();
    page.on('dialog', (dialog) => {
      void dialog.dismiss().catch(() => undefined);
    });
    page.on('popup', (popup) => {
      void popup.close().catch(() => undefined);
    });
    page.on('filechooser', (chooser) => {
      void chooser.setFiles([]).catch(() => undefined);
    });
    page.on('download', (download) => {
      void download.cancel().catch(() => undefined);
    });
    page.on('crash', () => {
      crashed = true;
    });
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      const raw = message.text();
      if (/content security policy|refused to (?:load|execute|connect|frame|apply)/i.test(raw)) {
        counts.csp_violation_count += 1;
      } else {
        counts.console_error_count += 1;
      }
    });
    page.on('pageerror', () => {
      counts.page_error_count += 1;
    });
    page.on('requestfailed', () => {
      counts.failed_request_count += 1;
    });

    await page.emulateMedia({ colorScheme: options.theme, reducedMotion: 'reduce' });
    const gotoTimeout = Math.min(requireBudget(deadlineAt), 5_000);
    try {
      await bounded(
        page.goto(INSPECTOR_URL, { waitUntil: 'load', timeout: gotoTimeout }),
        gotoTimeout + 250,
        () =>
          remaining(deadlineAt) <= 0
            ? timeoutError(deadlineAt)
            : new InspectionError('render_failed', 'render', 'The artifact did not finish loading.'),
      );
    } catch (error) {
      if (error instanceof InspectionError) throw error;
      if (remaining(deadlineAt) <= 0) throw timeoutError(deadlineAt);
      throw new InspectionError('render_failed', 'render', 'The artifact did not finish loading.');
    }
    let frame = page.frames().find((candidate) => candidate.url().startsWith(ARTIFACT_ORIGIN));
    if (!frame) {
      await bounded(
        page.waitForSelector('#artifact', { timeout: Math.min(requireBudget(deadlineAt), 2_000) }),
        Math.min(requireBudget(deadlineAt), 2_000) + 250,
        () => timeoutError(deadlineAt),
      );
      const handle = await page.$('#artifact');
      frame = (await handle?.contentFrame()) ?? undefined;
      if (!frame) throw new InspectionError('render_failed', 'render', 'The isolated artifact frame did not load.');
    }
    if (remaining(deadlineAt) > 0) {
      await bounded(
        frame.waitForLoadState('load', { timeout: Math.min(remaining(deadlineAt), 3_000) }).catch(() => undefined),
        Math.min(requireBudget(deadlineAt), 3_000) + 250,
        () => timeoutError(deadlineAt),
      );
    }
    await injectDeterminism(frame, options.theme, deadlineAt);
    await settleFrame(frame, deadlineAt);

    let measurement = request.measureDiagnostics
      ? await measureFrame(frame, options, deadlineAt)
      : emptyMeasurement(options);
    let unstable = false;
    if (request.measureDiagnostics && remaining(deadlineAt) > 200) {
      const before = measurement;
      await new Promise((resolve) => setTimeout(resolve, 120));
      const after = await measureFrame(frame, options, deadlineAt);
      if (
        after.contentWidth !== before.contentWidth ||
        after.contentHeight !== before.contentHeight ||
        after.fingerprint !== before.fingerprint
      ) {
        unstable = true;
      }
      measurement = after;
    }

    const captures: InspectCapture[] = [];
    const usedCaptureIds = new Set<string>();
    for (const step of options.steps) {
      if (step.action === 'capture' && step.id !== undefined) usedCaptureIds.add(step.id);
    }
    const allocateCaptureId = (preferred: string): string => {
      let candidate = preferred;
      let suffix = 1;
      while (usedCaptureIds.has(candidate)) {
        candidate = `${preferred}-${suffix}`;
        suffix += 1;
      }
      usedCaptureIds.add(candidate);
      return candidate;
    };
    let captureBytes = 0;
    const screenshotType = options.capture.format === 'jpeg' ? 'jpeg' : 'png';
    const screenshotMime = screenshotType === 'jpeg' ? 'image/jpeg' : 'image/png';

    const captureBuffer = async (
      kind: InspectCapture['kind'],
      id: string,
      fullPage: boolean,
      stepIndex?: number,
      segment?: { index: number; count: number },
      geometryOverride?: RawMeasurement,
    ): Promise<void> => {
      let buffer: Buffer;
      let geometry: InspectGeometry;
      if (fullPage) {
        const current = geometryOverride ?? (await readGeometry(frame!, options, deadlineAt));
        if (current.contentHeight > MAX_FULL_PAGE_HEIGHT) {
          throw new InspectionError('payload_too_large', 'budget', 'The page is too tall to capture within the image bounds.', {
            details: { reason: 'oversized', limit_bytes: MAX_INSPECT_IMAGE_BYTES },
          });
        }
        const height = Math.max(current.viewportHeight, current.contentHeight);
        const iframe = await page!.$('#artifact');
        if (!iframe) throw new InspectionError('render_failed', 'render', 'The isolated artifact frame disappeared.');
        await iframe.evaluate(
          ((el: Element, h: number) => {
            (el as HTMLElement).style.height = `${h}px`;
          }) as any,
          height,
        );
        await raf(frame!, deadlineAt);
        try {
          buffer = await bounded(
            page!.screenshot({
              type: screenshotType,
              fullPage: true,
              animations: 'disabled',
              caret: 'hide',
              ...(screenshotType === 'jpeg' ? { quality: 82 } : {}),
            }),
            Math.min(requireBudget(deadlineAt), 5_000),
            () => timeoutError(deadlineAt),
          );
        } finally {
          await iframe
            .evaluate(((el: Element) => {
              (el as HTMLElement).style.height = '100vh';
            }) as any)
            .catch(() => undefined);
          await raf(frame!, deadlineAt).catch(() => undefined);
        }
        geometry = buildGeometry(current, segment);
      } else {
        const current = geometryOverride ?? (await readGeometry(frame!, options, deadlineAt));
        geometry = buildGeometry(current, segment);
        buffer = await bounded(
          page!.screenshot({
            type: screenshotType,
            animations: 'disabled',
            caret: 'hide',
            ...(screenshotType === 'jpeg' ? { quality: 82 } : {}),
          }),
          Math.min(requireBudget(deadlineAt), 5_000),
          () => timeoutError(deadlineAt),
        );
      }
      if (buffer.byteLength > MAX_INSPECT_IMAGE_BYTES) {
        throw new InspectionError('payload_too_large', 'budget', 'A capture exceeded the image byte limit.', {
          details: { reason: 'oversized', limit_bytes: MAX_INSPECT_IMAGE_BYTES, observed_bytes: buffer.byteLength },
        });
      }
      captureBytes += buffer.byteLength;
      if (captureBytes > MAX_INSPECT_IMAGE_BYTES) {
        throw new InspectionError('payload_too_large', 'budget', 'Capture images exceeded the total image byte limit.', {
          details: { reason: 'oversized', limit_bytes: MAX_INSPECT_IMAGE_BYTES, observed_bytes: captureBytes },
        });
      }
      const dims = await metadataForImage(buffer);
      if (dims.width > MAX_CAPTURE_DIMENSION || dims.height > MAX_CAPTURE_DIMENSION) {
        throw new InspectionError('payload_too_large', 'budget', 'A capture exceeded the image dimension bound.');
      }
      const capture: InspectCapture = {
        id,
        kind,
        mime: screenshotMime,
        data_base64: buffer.toString('base64'),
        byte_length: buffer.byteLength,
        width: dims.width,
        height: dims.height,
        geometry,
        viewport: options.viewport,
        theme: options.theme,
        ...(built.slide !== undefined ? { slide: built.slide } : {}),
        ...(stepIndex !== undefined ? { step_index: stepIndex } : {}),
      };
      captures.push(capture);
    };

    // Initial capture(s) for the primary snapshot.
    if (request.emitCaptures) {
      if (options.capture.mode === 'segmented') {
        const count = options.capture.segments ?? 2;
        const initial = await readGeometry(frame, options, deadlineAt);
        const maxScroll = Math.max(0, initial.contentHeight - initial.viewportHeight);
        const offsets: number[] = [];
        for (let i = 0; i < count; i += 1) {
          offsets.push(count <= 1 ? 0 : Math.round((maxScroll * i) / (count - 1)));
        }
        for (let i = 0; i < count; i += 1) {
          await frame.evaluate(
            ((offset: number) => {
              window.scrollTo(0, offset);
            }) as any,
            offsets[i]!,
          );
          await raf(frame, deadlineAt);
          const geom = await readGeometry(frame, options, deadlineAt);
          await captureBuffer('segment', allocateCaptureId(`initial-segment-${i + 1}`), false, undefined, {
            index: i + 1,
            count,
          }, geom);
        }
        await frame
          .evaluate((() => window.scrollTo(0, 0)) as () => void)
          .catch(() => undefined);
        await raf(frame, deadlineAt);
      } else {
        const fullPage = options.capture.mode === 'full_page';
        await captureBuffer('initial', allocateCaptureId('initial'), fullPage);
      }
    }

    // The comparison side runs the identical scenario without emitting duplicate captures.
    await runSteps(frame, page, options, deadlineAt, {
      snapshot,
      slide: built.slide,
      emitCaptures: request.emitCaptures,
      captureBuffer: async (_kind, id, stepIndex, fullPage) => {
        const captureId = id ?? allocateCaptureId(`step-${stepIndex}`);
        if (id !== undefined) usedCaptureIds.add(id);
        await captureBuffer('step', captureId, fullPage, stepIndex);
      },
    });

    // Refresh diagnostics after interactions if the scenario changed the document.
    if (request.measureDiagnostics) {
      await settleFrame(frame, deadlineAt);
      measurement = await measureFrame(frame, options, deadlineAt);
    }

    const finalViewportScreenshot = await bounded(
      page.screenshot({
        type: screenshotType,
        animations: 'disabled',
        caret: 'hide',
        ...(screenshotType === 'jpeg' ? { quality: 82 } : {}),
      }),
      Math.min(requireBudget(deadlineAt), 5_000),
      () => timeoutError(deadlineAt),
    );
    const finalGeometry = buildGeometry(await readGeometry(frame, options, deadlineAt));

    if (crashed) {
      throw new InspectionError('renderer_crashed', 'render', 'The isolated renderer crashed.');
    }

    const diagnostics = request.measureDiagnostics
      ? buildDiagnostics({ options, counts, measurement, unstable })
      : emptyDiagnostics();

    return {
      captures,
      diagnostics,
      geometry: finalGeometry,
      finalViewportScreenshot,
      ...(built.slide !== undefined ? { slide: built.slide } : {}),
    };
  } finally {
    if (context) await context.close().catch(() => undefined);
  }
}

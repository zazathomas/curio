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
  MAX_INSPECT_CAPTURE_DIMENSION,
  MAX_INSPECT_IMAGE_BYTES,
  MIME,
  inspectPhysicalSize,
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
  ARTIFACT_ENTRY_PATH,
  ARTIFACT_ORIGIN,
  INSPECTOR_URL,
  STRICT_CSP,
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
const ARTIFACT_URL = ARTIFACT_ORIGIN + ARTIFACT_ENTRY_PATH;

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
  paintedElement: boolean;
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
  /** Both sides perform all captures; only the primary retains intermediate images. */
  emitCaptures: boolean;
  capturePixelBudget: number;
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
    paintedElement: false,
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
    paintedElement: rec.paintedElement === true,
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
      let paintedElement = false;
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
              // CSS-only artwork can be visible without text, media or controls. The
              // prepared React document paints a placeholder on its empty mount point.
              if (!paintedElement && !(element.id === 'root' && !element.hasChildNodes())) {
                const style = win.getComputedStyle(element);
                paintedElement = style.backgroundImage !== 'none' || style.backgroundColor !== 'rgba(0, 0, 0, 0)';
              }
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
        paintedElement,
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
  captureStep: (id: string | undefined, stepIndex: number, fullPage: boolean) => Promise<void>,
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
            // Focus the browsing context only when needed: refocusing can blur a filled input.
            const focused = await frameEvaluate(page.mainFrame(), () => {
              const artifact = document.getElementById('artifact');
              if (!(artifact instanceof HTMLIFrameElement)) return false;
              if (document.activeElement !== artifact) artifact.focus();
              return document.activeElement === artifact;
            }, deadlineAt, stepTimeout);
            if (!focused) {
              throw new InspectionError('interaction_failed', 'interaction', 'The artifact could not receive keyboard focus.', {
                details: { step_index: index, reason: 'locator' },
              });
            }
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
            const target = await locate(frame, step.locator, index, true).catch((error: unknown) => {
              if (error instanceof InspectionError && error.code === 'locator_not_found') return null;
              throw error;
            });
            if (state === 'hidden') {
              if (!target || !(await target.isVisible())) {
                matched = true;
                break;
              }
            } else if (target) {
              if (state === 'attached') {
                matched = true;
                break;
              }
              if (state === 'visible' && (await target.isVisible())) {
                matched = true;
                break;
              }
              if (state === 'enabled' && (await target.isEnabled({ timeout: Math.max(1, waitTimeout - (now() - started)) }))) {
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
          await settleFrame(frame, deadlineAt);
          await captureStep(step.id, index, step.full_page === true);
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

async function scrollFrame(frame: Frame, left: number, top: number, deadlineAt: number): Promise<void> {
  await frameEvaluate(frame, (position: ScrollToOptions) => window.scrollTo(position), deadlineAt, 1_000, {
    left, top, behavior: 'instant',
  });
  await raf(frame, deadlineAt);
}

// Scroll within the original layout viewport. The last screen may overlap the preceding
// one, so take only its bottom rows. Never resize the iframe (vh units and media queries).
async function captureFullPage(
  frame: Frame,
  current: RawMeasurement,
  options: InspectOptions,
  deadlineAt: number,
  screenshot: (format: 'png' | 'jpeg') => Promise<Buffer>,
): Promise<Buffer> {
  const viewport = resolveInspectViewport(options.viewport);
  const height = Math.max(viewport.height, current.contentHeight);
  const { width: pixelWidth, height: pixelHeight } = inspectPhysicalSize(options.viewport, height);
  const slices: Array<{ input: Buffer; left: number; top: number }> = [];
  // Sticky elements belong at their natural document positions. Fixed overlays
  // are painted once, then hidden without reflow for subsequent tiles. Keep
  // restoration state inside the page, not in serialized artifact output.
  const restore = height > viewport.height ? await frame.evaluateHandle(() => {
    const changes: Array<() => void> = [];
    const fixed: HTMLElement[] = [];
    function change(node: HTMLElement, property: string, value: string) {
      const before = node.style.getPropertyValue(property);
      const priority = node.style.getPropertyPriority(property);
      changes.push(() => node.style.setProperty(property, before, priority));
      node.style.setProperty(property, value, 'important');
    }
    const elements = document.getElementsByTagName('*');
    if (elements.length > 50000) throw new Error('Full-page layout exceeds inspection limits');
    const sticky: HTMLElement[] = [];
    for (const el of Array.from(elements)) {
      if (!(el instanceof HTMLElement)) continue;
      const position = getComputedStyle(el).position;
      if (position === 'sticky') sticky.push(el);
      if (position === 'fixed') fixed.push(el);
    }
    for (const el of sticky) {
      change(el, 'position', 'relative');
      for (const side of ['top', 'right', 'bottom', 'left']) change(el, side, 'auto');
    }
    return (done: boolean) => {
      if (done) { for (const undo of changes.reverse()) undo(); }
      else { for (const el of fixed) change(el, 'opacity', '0'); }
    };
  }) : undefined;
  try {
    for (let y = 0; y < height; y += viewport.height) {
      const top = Math.round(y * viewport.device_scale_factor);
      const rows = Math.round(Math.min(y + viewport.height, height) * viewport.device_scale_factor) - top;
      if (rows === 0) break;
      if (y === viewport.height && restore) await restore.evaluate(apply => apply(false));
      const offset = Math.min(y, height - viewport.height);
      await scrollFrame(frame, 0, offset, deadlineAt);
      const actual = await frameEvaluate(frame, () => window.scrollY, deadlineAt);
      if (typeof actual !== 'number' || !Number.isFinite(actual) || Math.abs(actual - offset) > 1) {
        throw new InspectionError('render_failed', 'render', 'The page could not be scrolled to the requested slice.');
      }
      let input = await screenshot('png');
      const dims = await metadataForImage(input);
      if (dims.height !== rows || dims.width !== pixelWidth) {
        const image = sharp(input);
        if (dims.height > rows) image.extract({ left: 0, top: dims.height - rows, width: dims.width, height: rows });
        // Fractional device scales can round individual viewport heights by one pixel.
        if (dims.width !== pixelWidth || dims.height < rows) image.resize(pixelWidth, rows, { fit: 'fill' });
        input = await image.png().toBuffer();
      }
      slices.push({ input, top, left: 0 });
    }
  } finally {
    if (restore) {
      try { await restore.evaluate(apply => apply(true)); } finally { await restore.dispose(); }
    }
    await scrollFrame(frame, current.scrollX, current.scrollY, deadlineAt);
  }
  requireBudget(deadlineAt);
  const stitched = sharp({ create: { width: pixelWidth, height: pixelHeight, channels: 3, background: 'white' } }).composite(slices);
  return options.capture.format === 'jpeg' ? stitched.jpeg({ quality: 82 }).toBuffer() : stitched.png().toBuffer();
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
    const loads: { controller?: Frame; artifact?: Frame; rejected: boolean } = { rejected: false };
    await context.route('**/*', async (route) => {
      const req = route.request();
      const url = req.url();
      if (req.isNavigationRequest()) {
        const target = req.frame();
        if (!loads.controller && target === page.mainFrame() && url === INSPECTOR_URL) {
          loads.controller = target;
          return route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: controllerPageHtml(),
            headers: {
              'cache-control': 'no-store',
              'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; frame-src ${ARTIFACT_URL}`,
            },
          });
        }
        if (!loads.controller || loads.artifact || target.parentFrame() !== loads.controller || url !== ARTIFACT_URL) {
          loads.rejected = true;
          return route.abort();
        }
        loads.artifact = target;
      }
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
        headers: { 'cache-control': 'no-store', 'access-control-allow-origin': 'null', 'content-security-policy': STRICT_CSP },
      });
    });
    await context.routeWebSocket('**/*', (ws) => {
      void Promise.resolve(ws.close({ code: 1008, reason: 'blocked' })).catch(() => undefined);
    });

    const page = await context.newPage();
    // Local schemes such as about:blank can commit without ever visiting the route handler.
    // Latch departures even if the frame subsequently goes back. Hash changes stay in-document.
    page.on('framenavigated', (target) => {
      if (target === loads.artifact && target.url().split('#', 1)[0] !== ARTIFACT_URL) loads.rejected = true;
      if (target === loads.controller && target.url() !== INSPECTOR_URL) loads.rejected = true;
    });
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
    const frame = loads.artifact;
    if (!frame) throw new InspectionError('render_failed', 'render', 'The isolated artifact frame did not load.');
    const assertPinned = (): void => {
      if (loads.rejected || frame.isDetached() || frame.parentFrame() !== page.mainFrame() ||
          page.url() !== INSPECTOR_URL || frame.url().split('#', 1)[0] !== ARTIFACT_URL) {
        throw new InspectionError('render_failed', 'render', 'The isolated frame left the pinned artifact document.');
      }
    };
    assertPinned();
    if (snapshot.type === MIME.MERMAID || (snapshot.type === MIME.MARKDOWN && built.html.includes('<meta name="curio-mermaid"'))) {
      // One successful SVG does not mean all diagrams in a Markdown document rendered.
      try {
        const state = await frame.locator('meta[name="curio-mermaid"]:not([content="pending"])')
          .getAttribute('content', { timeout: Math.min(requireBudget(deadlineAt), 3_000) });
        if (state !== 'ready') throw new Error('Diagram rendering failed');
        await frame.locator('.curio-mermaid-figure > svg').first().waitFor({ state: 'visible', timeout: Math.min(requireBudget(deadlineAt), 3_000) });
      } catch {
        requireBudget(deadlineAt);
        throw new InspectionError('render_failed', 'render', 'The offline Mermaid diagram could not be rendered.');
      }
    }
    await injectDeterminism(frame, options.theme, deadlineAt);
    await settleFrame(frame, deadlineAt);

    const before = await measureFrame(frame, options, deadlineAt);
    await new Promise((resolve) => setTimeout(resolve, Math.min(120, requireBudget(deadlineAt))));
    const after = await measureFrame(frame, options, deadlineAt);
    const checkRender = (measurement: RawMeasurement): void => {
      // A script exception alone can be nonfatal. An uncaught exception with no mounted
      // content is a render failure even when diagnostic reporting is turned off.
      if (counts.page_error_count && !measurement.truncated && !measurement.paintedElement && !measurement.visible_text_chars &&
          !measurement.visible_media && !measurement.interactive_total) {
        const side = request.emitCaptures ? 'primary' : 'comparison';
        throw new InspectionError('render_failed', 'render', `The ${side} snapshot raised a script error and rendered no content.`, {
          diagnostics: buildDiagnostics({ options, counts, measurement, unstable: false }),
        });
      }
    };
    checkRender(after);
    const unstable = after.contentWidth !== before.contentWidth || after.contentHeight !== before.contentHeight ||
      after.fingerprint !== before.fingerprint;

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
    let remainingPixels = request.capturePixelBudget;
    const screenshotType = options.capture.format === 'jpeg' ? 'jpeg' : 'png';
    const screenshotMime = screenshotType === 'jpeg' ? 'image/jpeg' : 'image/png';

    const screenshot = async (type: 'png' | 'jpeg'): Promise<Buffer> => {
      assertPinned();
      const buffer = await bounded(
        page.screenshot({ type, animations: 'disabled', caret: 'hide', ...(type === 'jpeg' ? { quality: 82 } : {}) }),
        Math.min(requireBudget(deadlineAt), 5_000),
        () => timeoutError(deadlineAt),
      );
      assertPinned();
      return buffer;
    };

    const captureBuffer = async (
      kind: InspectCapture['kind'],
      id: string,
      fullPage: boolean,
      stepIndex?: number,
      segment?: { index: number; count: number },
    ): Promise<void> => {
      const current = await readGeometry(frame, options, deadlineAt);
      const geometry = buildGeometry(current, segment);
      const contentHeight = fullPage ? current.contentHeight : 0;
      const expected = inspectPhysicalSize(options.viewport, contentHeight);
      if (Math.max(contentHeight, expected.width, expected.height) > MAX_INSPECT_CAPTURE_DIMENSION) {
        throw new InspectionError('payload_too_large', 'budget', 'The page exceeds the image dimension bound.');
      }
      // Reserve before screenshotting or allocating any slices, regardless of compression.
      const pixels = expected.width * expected.height;
      if (pixels > remainingPixels) {
        throw new InspectionError('budget_exceeded', 'budget', `Capture needs ${pixels} pixels; ${remainingPixels} remain.`);
      }
      remainingPixels -= pixels;
      const buffer = fullPage
        ? await captureFullPage(frame, current, options, deadlineAt, screenshot)
        : await screenshot(screenshotType);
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
      if (dims.width !== expected.width || dims.height !== expected.height) {
        throw new InspectionError('render_failed', 'render', 'The browser returned unexpected capture dimensions.');
      }
      if (!request.emitCaptures) return;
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

    // Capturing can trigger scroll handlers, animation completion and asynchronous work.
    // Exercise the same browser operations on both sides, even for discarded images.
    if (options.capture.mode === 'segmented') {
      const count = options.capture.segments ?? 2;
      const initial = await readGeometry(frame, options, deadlineAt);
      const maxScroll = Math.max(0, initial.contentHeight - initial.viewportHeight);
      for (let i = 0; i < count; i += 1) {
        await scrollFrame(frame, 0, Math.round((maxScroll * i) / (count - 1)), deadlineAt);
        await captureBuffer('segment', allocateCaptureId(`initial-segment-${i + 1}`), false, undefined, {
          index: i + 1,
          count,
        });
      }
      await scrollFrame(frame, initial.scrollX, initial.scrollY, deadlineAt);
    } else {
      await captureBuffer('initial', allocateCaptureId('initial'), options.capture.mode === 'full_page');
    }

    await runSteps(frame, page, options, deadlineAt, async (id, stepIndex, fullPage) => {
      await captureBuffer('step', id ?? allocateCaptureId(`step-${stepIndex}`), fullPage, stepIndex);
    });

    await settleFrame(frame, deadlineAt);
    const measurement = await measureFrame(frame, options, deadlineAt);
    const finalViewportScreenshot = await screenshot(screenshotType);
    const finalGeometry = buildGeometry(await readGeometry(frame, options, deadlineAt));

    if (crashed) {
      throw new InspectionError('renderer_crashed', 'render', 'The isolated renderer crashed.');
    }

    assertPinned();
    checkRender(measurement);
    const diagnostics = buildDiagnostics({ options, counts, measurement, unstable });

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

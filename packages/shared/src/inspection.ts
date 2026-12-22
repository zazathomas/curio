/**
 * Visual inspection contracts for `curio_inspect` and the offline inspection worker.
 *
 * Inspection is an opt-in, read-only pipeline for three pinned sources:
 *  - a published artifact version (optionally paired with another retained version),
 *  - one side (`staged` or `base`) of a staged edit proposal,
 *  - an ephemeral standalone draft.
 *
 * Drafts create no versions. Nothing in an inspection request can run arbitrary JavaScript,
 * navigate off-origin, use artifact capabilities or submit credentials. All inputs are strict,
 * bounded before execution, and paths are validated with the shared bundle path rules.
 *
 * Results carry bounded screenshots and untrusted diagnostics for an agent to reason about.
 * Stored summaries are deliberately content-free: only enums, bounded numbers, identifiers and
 * SHA-256 digests are allowed, never raw artifact text, diagnostics messages or image bytes.
 */

import { z } from 'zod';
import { CODE_LANGUAGES, isBundleCapable, MIME } from './mime.js';
import { slugSchema } from './schemas.js';
import { validateExcalidraw, type ExcalidrawElementLike } from './slides.js';
import { validateBundle, validateBundlePath, utf8ByteSize } from './validation.js';

/** Hard request limits. Every rejection names both the limit and the observed value. */
export const MAX_INSPECT_STEPS = 10;
export const MAX_INSPECT_CAPTURES = 4;
export const MAX_INSPECT_IMAGE_BYTES = 4 * 1024 * 1024;
/** Same decoded-pixel ceiling as the full-page stitcher, independent of compression. */
export const MAX_INSPECT_IMAGE_PIXELS = 64_000_000;
export const MAX_INSPECT_CAPTURE_DIMENSION = 16_000;
export const MAX_INSPECT_COMPOSITE_DIMENSION = 16_384;
export const MAX_INSPECT_DEADLINE_MS = 20_000;
export const MAX_INSPECT_FILES = 50;
export const MAX_INSPECT_SOURCE_BYTES = 10 * 1024 * 1024;
export const MAX_INSPECT_RENDER_HTML_BYTES = 16 * 1024 * 1024;
export const MAX_INSPECT_ASSET_BYTES = 16 * 1024 * 1024;
export const MAX_INSPECT_DIAGNOSTIC_ENTRIES = 100;
export const MAX_INSPECT_ACCESSIBILITY_HINTS = 50;
export const MAX_INSPECT_STEP_TEXT_BYTES = 64 * 1024;
export const MAX_INSPECT_FILL_CHARS = 4_000;
/** Minimum budget one fanned-out single-viewport job may receive. */
export const MIN_INSPECT_JOB_DEADLINE_MS = 50;

/** Named viewports shared with the human browser checks (desktop 1280 x 800, mobile 390 x 844). */
export const INSPECT_VIEWPORTS = ['desktop', 'mobile'] as const;
export type InspectViewportName = (typeof INSPECT_VIEWPORTS)[number];

export const INSPECT_VIEWPORT_PRESETS: Record<InspectViewportName, { width: number; height: number }> = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
};

/** Default `curio_inspect` viewports: both desktop and mobile are inspected unless narrowed. */
export const INSPECT_DEFAULT_VIEWPORTS: readonly InspectViewportName[] = ['desktop', 'mobile'];

/**
 * Artifact formats the inspection pipeline can render. Kept as an explicit allowlist so a new
 * artifact type is never accepted for drafts until the offline worker can inspect it.
 */
export const INSPECTABLE_MIME_TYPES = [
  MIME.HTML,
  MIME.REACT,
  MIME.MARKDOWN,
  MIME.SLIDES,
  MIME.SVG,
  MIME.MERMAID,
  MIME.EXCALIDRAW,
  MIME.CSV,
  MIME.JSON,
  MIME.PLAIN,
  MIME.CODE,
  MIME.BOARD,
] as const;

export const INSPECT_THEMES = ['light', 'dark'] as const;

/** Both offline projections must refuse scenes they cannot depict, never omit a stroke. */
export function inspectionSceneElements(content: string): ExcalidrawElementLike[] | null {
  const parsed = validateExcalidraw(content);
  if (!parsed.ok) return null;
  const elements = parsed.scene.elements.filter((el) => el.isDeleted !== true);
  for (const el of elements) {
    if (!['rectangle', 'ellipse', 'diamond', 'text'].includes(el.type) ||
        ![el.x, el.y, el.width, el.height].every(Number.isFinite) ||
        Number(el.width) < 0 || Number(el.height) < 0 || (el.angle !== undefined && el.angle !== 0) ||
        (el.opacity !== undefined && !inRange(el.opacity, 0, 100)) ||
        (el.strokeWidth !== undefined && !inRange(el.strokeWidth, 0, 48)) ||
        (el.type === 'text' && (typeof el.text !== 'string' || el.text.length > 2000 ||
          (el.fontSize !== undefined && !inRange(el.fontSize, 1, 512))))) return null;
  }
  return elements;
}

function inRange(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && value >= min && value <= max;
}

/** SVG units for the validated subset shared by the server and raw worker projection. */
export function inspectionSceneStyle(el: ExcalidrawElementLike) {
  return { opacity: Number(el.opacity ?? 100) / 100, strokeWidth: Number(el.strokeWidth ?? 2), fontSize: Number(el.fontSize ?? 16) };
}

/** Normalize coordinates before SVG rendering; scale the display, never crop the viewBox. */
export function inspectionSceneBounds(elements: ExcalidrawElementLike[], minWidth: number, minHeight: number) {
  const minX = elements.length ? Math.min(...elements.map((el) => Number(el.x))) : 0;
  const minY = elements.length ? Math.min(...elements.map((el) => Number(el.y))) : 0;
  const width = 48 + Math.max(minWidth, ...elements.map((el) => Number(el.x) - minX + Number(el.width)));
  const height = 48 + Math.max(minHeight, ...elements.map((el) => Number(el.y) - minY + Number(el.height)));
  // Extreme spans lose precision in SVG and can reduce whole elements to subpixels.
  if (Math.max(width, height) > 1_000_000) return null;
  const scale = Math.min(1, 4000 / Math.max(width, height));
  return { minX, minY, viewBox: `-24 -24 ${width} ${height}`, width: width * scale, height: height * scale };
}
export type InspectTheme = (typeof INSPECT_THEMES)[number];

export const INSPECT_CAPTURE_MODES = ['viewport', 'full_page', 'segmented'] as const;
export type InspectCaptureMode = (typeof INSPECT_CAPTURE_MODES)[number];

export const INSPECT_IMAGE_FORMATS = ['png', 'jpeg'] as const;
export type InspectImageFormat = (typeof INSPECT_IMAGE_FORMATS)[number];

export const INSPECT_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg'] as const;
export type InspectImageMime = (typeof INSPECT_IMAGE_MIME_TYPES)[number];

export const INSPECT_PROPOSAL_SIDES = ['base', 'staged'] as const;
export type InspectProposalSide = (typeof INSPECT_PROPOSAL_SIDES)[number];

export const INSPECT_JOB_STATUSES = ['ok', 'render_failed', 'unavailable'] as const;
export type InspectJobStatus = (typeof INSPECT_JOB_STATUSES)[number];

export const INSPECT_VISUAL_JUDGMENTS = ['required', 'not_available'] as const;
export type InspectVisualJudgment = (typeof INSPECT_VISUAL_JUDGMENTS)[number];

export const INSPECT_CAPTURE_KINDS = ['initial', 'step', 'segment', 'comparison'] as const;
export type InspectCaptureKind = (typeof INSPECT_CAPTURE_KINDS)[number];

export const INSPECT_CAPABILITY_LIMITATIONS = [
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
export type InspectCapabilityLimitation = (typeof INSPECT_CAPABILITY_LIMITATIONS)[number];

/** Coarse, stable diagnostic categories suitable for both detailed results and sanitized summaries. */
export const INSPECT_DIAGNOSTIC_CATEGORIES = [
  'console',
  'page_error',
  'resource',
  'csp',
  'render',
  'interaction',
  'layout',
  'accessibility',
] as const;
export type InspectDiagnosticCategory = (typeof INSPECT_DIAGNOSTIC_CATEGORIES)[number];

/** Bounded, fixed vocabulary for accessibility hints (never free-form audit output). */
export const INSPECT_ACCESSIBILITY_HINT_KINDS = [
  'unnamed_control',
  'missing_alt',
  'lang_missing',
  'heading_order',
  'focus_order',
  'small_target',
  'contrast',
  'form_label_missing',
] as const;
export type InspectAccessibilityHintKind = (typeof INSPECT_ACCESSIBILITY_HINT_KINDS)[number];

export const INSPECT_ERROR_CODES = [
  'invalid_request',
  'invalid_job',
  'unsupported',
  'payload_too_large',
  'budget_exceeded',
  'inspector_unavailable',
  'isolation_unavailable',
  'worker_unavailable',
  'source_pruned',
  'permission_denied',
  'render_timeout',
  'renderer_crashed',
  'render_failed',
  'interaction_failed',
  'locator_not_found',
  'locator_ambiguous',
  'comparison_failed',
] as const;
export type InspectErrorCode = (typeof INSPECT_ERROR_CODES)[number];

const renderFailureCodes: ReadonlySet<InspectErrorCode> = new Set([
  'render_timeout', 'renderer_crashed', 'render_failed', 'interaction_failed',
  'locator_not_found', 'locator_ambiguous', 'comparison_failed',
]);

export function inspectFailureStatus(code: InspectErrorCode): 'render_failed' | 'unavailable' {
  return renderFailureCodes.has(code) ? 'render_failed' : 'unavailable';
}

export const INSPECT_ERROR_CATEGORIES = [
  'validation',
  'render',
  'unavailable',
  'interaction',
  'permission',
  'budget',
] as const;
export type InspectErrorCategory = (typeof INSPECT_ERROR_CATEGORIES)[number];

/* ------------------------------------------------------------------ */
/* Helpers shared by schemas and the server/worker                     */
/* ------------------------------------------------------------------ */

const SHA256_RE = /^[0-9a-f]{64}$/;
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SAFE_MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/;

const sha256Schema = z.string().regex(SHA256_RE, 'Expected a lowercase hex SHA-256 digest.');
const identifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(IDENTIFIER_RE, 'Identifiers are letters, digits, ".", "_", ":" or "-".');

/** Encoded length of `bytes` in standard base64 with padding. */
function maxBase64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/** Decoded byte size of a canonical base64 string, or null when malformed. */
export function base64DecodedBytes(value: string): number | null {
  if (value.length === 0 || value.length % 4 !== 0) return null;
  if (!BASE64_RE.test(value)) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function boundedCount(max = 1_000_000) {
  return z.number().int().min(0).max(max);
}

const MAX_IMAGE_BASE64_CHARS = maxBase64Length(MAX_INSPECT_IMAGE_BYTES);
const MAX_SOURCE_BASE64_CHARS = maxBase64Length(MAX_INSPECT_ASSET_BYTES);

function issue(ctx: z.RefinementCtx, path: (string | number)[], message: string): void {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
}

/** True when any Unicode code point is a C0 control (U+0000-U+001F) or DEL (U+007F). */
function hasControlChars(value: string): boolean {
  for (const char of value) {
    const codePoint = char.codePointAt(0)!;
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

function controlFreeText(label: string, max: number) {
  return z
    .string()
    .trim()
    .min(1, `${label} is required.`)
    .max(max, `${label} must be at most ${max} characters.`)
    .refine((value) => !hasControlChars(value), `${label} must not contain control characters.`);
}

const positiveInt = z.number().int().positive();

/* ------------------------------------------------------------------ */
/* Viewport, capture, comparison thresholds                            */
/* ------------------------------------------------------------------ */

/** Zod 3's max alone still parses every element. Abort before allocating child errors. */
function boundedArray<T extends z.ZodTypeAny>(element: T, max: number, min = 0) {
  return z.preprocess((value, ctx) => {
    if (Array.isArray(value) && value.length > max) {
      ctx.addIssue({ code: 'custom', fatal: true, message: `Received ${value.length} items, exceeding the limit of ${max}.` });
      return z.NEVER;
    }
    return value;
  }, z.array(element).min(min).max(max));
}

function boundedFiles<T extends z.ZodTypeAny>(element: T) {
  return z.preprocess((value, ctx) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (Object.hasOwn(value, '__proto__')) {
        ctx.addIssue({ code: 'custom', fatal: true, message: 'Reserved inspection file path.' });
        return z.NEVER;
      }
      const count = Object.keys(value).length;
      if (count > MAX_INSPECT_FILES) {
        ctx.addIssue({ code: 'custom', fatal: true, message: `Received ${count} files, exceeding the limit of ${MAX_INSPECT_FILES}.` });
        return z.NEVER;
      }
    }
    return value;
  }, z.record(z.string().min(1).max(512), element));
}

export const inspectViewportNameSchema = z.enum(INSPECT_VIEWPORTS);

export const inspectCustomViewportSchema = z
  .object({
    width: z.number().int().min(240).max(3840),
    height: z.number().int().min(240).max(12_000),
    device_scale_factor: z.number().finite().min(0.5).max(3).optional(),
  })
  .strict();

export const inspectViewportSchema = z.union([inspectViewportNameSchema, inspectCustomViewportSchema]);
export type InspectViewport = z.infer<typeof inspectViewportSchema>;

/** Resolve a named or custom viewport to concrete CSS pixels. */
export function resolveInspectViewport(viewport: InspectViewport): {
  width: number;
  height: number;
  device_scale_factor: number;
  kind: 'desktop' | 'mobile' | 'custom';
} {
  if (typeof viewport === 'string') {
    const preset = INSPECT_VIEWPORT_PRESETS[viewport];
    return { ...preset, device_scale_factor: 1, kind: viewport };
  }
  return {
    width: viewport.width,
    height: viewport.height,
    device_scale_factor: viewport.device_scale_factor ?? 1,
    kind: 'custom',
  };
}

/** The stitcher keeps the layout viewport width even for horizontally overflowing pages. */
export function inspectPhysicalSize(viewport: InspectViewport, contentHeight = 0) {
  const { width, height, device_scale_factor: scale } = resolveInspectViewport(viewport);
  return { width: Math.round(width * scale), height: Math.round(Math.max(height, contentHeight) * scale) };
}

export function inspectCompositeSize(panel: { width: number; height: number }) {
  const gap = 6;
  const headerHeight = 26;
  return { width: 3 * panel.width + 2 * gap, height: panel.height + headerHeight, gap, headerHeight };
}

function viewportKey(width: number, height: number, scale: number): string {
  return `${width}x${height}@${scale}`;
}

export const inspectCaptureOptionsSchema = z
  .object({
    /** `viewport` captures the visible viewport, `full_page` one tall screenshot, `segmented` tiles. */
    mode: z.enum(INSPECT_CAPTURE_MODES).default('viewport'),
    /** Required only for `segmented`; each segment is one capture output. */
    segments: z.number().int().min(2).max(MAX_INSPECT_CAPTURES).optional(),
    format: z.enum(INSPECT_IMAGE_FORMATS).default('png'),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.mode === 'segmented' && value.segments === undefined) {
      issue(ctx, ['segments'], 'Segmented capture requires `segments` between 2 and 4.');
    }
    if (value.mode !== 'segmented' && value.segments !== undefined) {
      issue(ctx, ['segments'], '`segments` is only valid when capture.mode is "segmented".');
    }
  });
export type InspectCaptureOptions = z.infer<typeof inspectCaptureOptionsSchema>;

export interface InspectComparisonThresholds {
  /** Per-channel colour tolerance in [0, 1]; differences below this are treated as noise. */
  pixel_threshold: number;
  /** Fraction of differing pixels above which a pair is reported as changed. */
  max_diff_ratio: number;
  /** Ignore differences caused by sub-pixel antialiasing. */
  ignore_antialiasing: boolean;
}

export const INSPECT_DEFAULT_COMPARISON_THRESHOLDS: InspectComparisonThresholds = {
  pixel_threshold: 0.1,
  max_diff_ratio: 0.01,
  ignore_antialiasing: true,
};

export const inspectComparisonThresholdsSchema = z
  .object({
    pixel_threshold: z.number().finite().min(0).max(1).default(0.1),
    max_diff_ratio: z.number().finite().min(0).max(1).default(0.01),
    ignore_antialiasing: z.boolean().default(true),
  })
  .strict();

/* ------------------------------------------------------------------ */
/* Replayable inline interaction steps                                 */
/* ------------------------------------------------------------------ */

/** Supported ARIA roles for accessible locators. */
export const INSPECT_LOCATOR_ROLES = [
  'alert',
  'alertdialog',
  'article',
  'banner',
  'button',
  'cell',
  'checkbox',
  'columnheader',
  'combobox',
  'complementary',
  'contentinfo',
  'dialog',
  'document',
  'feed',
  'figure',
  'form',
  'grid',
  'gridcell',
  'group',
  'heading',
  'img',
  'link',
  'list',
  'listbox',
  'listitem',
  'log',
  'main',
  'marquee',
  'math',
  'menu',
  'menubar',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'navigation',
  'none',
  'note',
  'option',
  'presentation',
  'progressbar',
  'radio',
  'radiogroup',
  'region',
  'row',
  'rowgroup',
  'rowheader',
  'scrollbar',
  'search',
  'searchbox',
  'separator',
  'slider',
  'spinbutton',
  'status',
  'switch',
  'tab',
  'table',
  'tablist',
  'tabpanel',
  'term',
  'textbox',
  'timer',
  'toolbar',
  'tooltip',
  'tree',
  'treegrid',
  'treeitem',
] as const;
export type InspectLocatorRole = (typeof INSPECT_LOCATOR_ROLES)[number];

/**
 * Accessible locator: exactly one unambiguous mode — `role` + `name` together, or `label`.
 * Selectors, XPaths, text snippets and arbitrary script are intentionally absent.
 */
export const inspectLocatorSchema = z
  .object({
    role: z.enum(INSPECT_LOCATOR_ROLES).optional(),
    name: controlFreeText('Locator name', 200).optional(),
    label: controlFreeText('Locator label', 200).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasRole = value.role !== undefined;
    const hasName = value.name !== undefined;
    const hasLabel = value.label !== undefined;
    if (hasLabel && (hasRole || hasName)) {
      issue(ctx, ['label'], 'Use either role + name or label for a locator, not both.');
      return;
    }
    if (hasLabel) return;
    if (!hasRole || !hasName) {
      issue(ctx, ['role'], 'Locator requires both `role` and `name`, or a single `label`.');
    }
  });
export type InspectLocator = z.infer<typeof inspectLocatorSchema>;

export const INSPECT_PRESS_KEYS = [
  'Enter',
  'Escape',
  'Tab',
  'Shift+Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Space',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Backspace',
  'Delete',
] as const;
export type InspectPressKey = (typeof INSPECT_PRESS_KEYS)[number];

const scrollStepSchema = z
  .object({
    action: z.literal('scroll'),
    locator: inspectLocatorSchema.optional(),
    direction: z.enum(['up', 'down', 'left', 'right']),
    amount: z.number().int().min(1).max(20_000).default(600),
  })
  .strict();

const pressStepSchema = z
  .object({
    action: z.literal('press'),
    key: z.enum(INSPECT_PRESS_KEYS),
    locator: inspectLocatorSchema.optional(),
  })
  .strict();

const waitForStepSchema = z
  .object({
    action: z.literal('wait_for'),
    locator: inspectLocatorSchema.optional(),
    state: z.enum(['visible', 'hidden', 'attached', 'enabled']).optional(),
    timeout_ms: z.number().int().min(1).max(MAX_INSPECT_DEADLINE_MS).optional(),
  })
  .strict();

const selectValueSchema = z.union([
  controlFreeText('Selected option', 200),
  boundedArray(controlFreeText('Selected option', 200), 10, 1),
]);

export const inspectStepSchema = z
  .discriminatedUnion('action', [
    z.object({ action: z.literal('click'), locator: inspectLocatorSchema }).strict(),
    z
      .object({
        action: z.literal('fill'),
        locator: inspectLocatorSchema,
        value: z
          .string()
          .max(MAX_INSPECT_FILL_CHARS, `fill value must be at most ${MAX_INSPECT_FILL_CHARS} characters.`)
          .refine((value) => !value.includes('\0'), 'fill value must not contain NUL bytes.'),
      })
      .strict(),
    z.object({ action: z.literal('select'), locator: inspectLocatorSchema, value: selectValueSchema }).strict(),
    scrollStepSchema,
    pressStepSchema,
    waitForStepSchema,
    z
      .object({
        action: z.literal('capture'),
        id: identifierSchema.optional(),
        full_page: z.boolean().optional(),
      })
      .strict(),
  ]);
export type InspectStep = z.infer<typeof inspectStepSchema>;

/* ------------------------------------------------------------------ */
/* Options shared by requests and offline render packages              */
/* ------------------------------------------------------------------ */

const inspectCommonOptionsShape = {
  theme: z.enum(INSPECT_THEMES).default('light'),
  capture: inspectCaptureOptionsSchema.default({ mode: 'viewport', format: 'png' }),
  /** 1-based slide selection for slide decks. */
  slide: z.number().int().min(1).max(10_000).optional(),
  /** Collect bounded console/page/resource/accessibility diagnostics. Defaults to on. */
  diagnostics: z.boolean().default(true),
  steps: boundedArray(inspectStepSchema, MAX_INSPECT_STEPS).default([]),
  deadline_ms: z.number().int().min(MIN_INSPECT_JOB_DEADLINE_MS).max(MAX_INSPECT_DEADLINE_MS).default(MAX_INSPECT_DEADLINE_MS),
  /** Comparison noise thresholds; only valid with a published version pair. */
  comparison: inspectComparisonThresholdsSchema.optional(),
};

const inspectOptionsShape = {
  viewport: inspectViewportSchema.default('desktop'),
  ...inspectCommonOptionsShape,
};

export interface InspectCommonOptionShape {
  theme: InspectTheme;
  capture: InspectCaptureOptions;
  slide?: number | undefined;
  diagnostics: boolean;
  steps: InspectStep[];
  deadline_ms: number;
  comparison?: InspectComparisonThresholds | undefined;
}

export interface InspectOptionShape extends InspectCommonOptionShape {
  viewport: InspectViewport;
}

/**
 * Number of emitted images: initial capture(s), explicit capture steps and a comparison composite,
 * multiplied by the number of viewports fanned out as single-viewport jobs.
 */
export function countInspectCaptureOutputs(input: {
  capture: Pick<InspectCaptureOptions, 'mode' | 'segments'>;
  steps: readonly Pick<InspectStep, 'action'>[];
  compare?: boolean;
  viewportCount?: number;
}): number {
  const initial = input.capture.mode === 'segmented' ? (input.capture.segments ?? MAX_INSPECT_CAPTURES) : 1;
  const stepCaptures = input.steps.filter((step) => step.action === 'capture').length;
  const perJob = initial + stepCaptures + (input.compare ? 1 : 0);
  return perJob * Math.max(1, input.viewportCount ?? 1);
}

/** Per-job budget when a request fans out to one single-viewport job per requested viewport. */
export function inspectJobDeadlineMs(input: {
  deadline_ms: number;
  viewports: readonly InspectViewport[];
}): number {
  return Math.floor(input.deadline_ms / Math.max(1, input.viewports.length));
}

function validateInspectOptions(
  value: InspectCommonOptionShape,
  ctx: z.RefinementCtx,
  options: { compare: boolean; viewports: InspectViewport[] },
): void {
  const viewportCount = Math.max(1, options.viewports.length);
  const ordinary = countInspectCaptureOutputs(value);
  for (const viewport of options.viewports) {
    const panel = inspectPhysicalSize(viewport);
    const composite = options.compare ? inspectCompositeSize(panel) : undefined;
    const pixels = ordinary * panel.width * panel.height + (composite ? composite.width * composite.height : 0);
    if (Math.max(panel.width, panel.height) > MAX_INSPECT_CAPTURE_DIMENSION) {
      issue(ctx, ['capture'], `Physical viewport ${panel.width}x${panel.height} exceeds the dimension limit of ${MAX_INSPECT_CAPTURE_DIMENSION}.`);
    }
    if (composite && Math.max(composite.width, composite.height) > MAX_INSPECT_COMPOSITE_DIMENSION) {
      issue(ctx, ['capture'], `Comparison ${composite.width}x${composite.height} exceeds the dimension limit of ${MAX_INSPECT_COMPOSITE_DIMENSION}.`);
    }
    if (pixels > MAX_INSPECT_IMAGE_PIXELS) {
      issue(ctx, ['capture'], `Captures require at least ${pixels} pixels, exceeding the job limit of ${MAX_INSPECT_IMAGE_PIXELS}.`);
    }
  }
  const captureCount = (ordinary + (options.compare ? 1 : 0)) * viewportCount;
  if (captureCount > MAX_INSPECT_CAPTURES) {
    issue(
      ctx,
      ['steps'],
      `This request would emit ${captureCount} captures across ${viewportCount} viewport(s), exceeding the limit of ${MAX_INSPECT_CAPTURES} (including comparison composites).`,
    );
  }

  const captureIds = new Set<string>();
  let stepBytes = 0;
  let totalWaitMs = 0;
  for (let index = 0; index < value.steps.length; index += 1) {
    const step = value.steps[index]!;
    stepBytes += utf8ByteSize(JSON.stringify(step));
    if (step.action === 'capture' && step.id !== undefined) {
      if (captureIds.has(step.id)) {
        issue(ctx, ['steps', index, 'id'], `Duplicate capture step id "${step.id}".`);
      } else {
        captureIds.add(step.id);
      }
    }
    if (step.action === 'wait_for') {
      if (step.locator === undefined && step.timeout_ms === undefined) {
        issue(ctx, ['steps', index, 'timeout_ms'], 'wait_for requires a locator or a bounded timeout_ms delay.');
      }
      if (step.locator === undefined && step.state !== undefined) {
        issue(ctx, ['steps', index, 'state'], 'wait_for state requires a locator.');
      }
      if (step.timeout_ms !== undefined) totalWaitMs += step.timeout_ms;
    }
  }
  if (stepBytes > MAX_INSPECT_STEP_TEXT_BYTES) {
    issue(
      ctx,
      ['steps'],
      `Interaction steps total ${stepBytes} bytes, exceeding the limit of ${MAX_INSPECT_STEP_TEXT_BYTES} bytes.`,
    );
  }
  const aggregateWaitMs = totalWaitMs * viewportCount * (options.compare ? 2 : 1);
  if (aggregateWaitMs > value.deadline_ms) {
    issue(
      ctx,
      ['steps'],
      `wait_for timeouts total ${aggregateWaitMs}ms across ${viewportCount} viewport(s), exceeding the ${value.deadline_ms}ms deadline.`,
    );
  }
}

export const inspectOptionsSchema = z
  .object(inspectOptionsShape)
  .strict()
  .superRefine((value, ctx) => validateInspectOptions(value, ctx, { compare: false, viewports: [value.viewport] }));
export type InspectOptions = z.infer<typeof inspectOptionsSchema>;

/** Derive the single-viewport job options for one member of a request fan-out. */
export function inspectJobOptionsForViewport(
  request: Pick<
    InspectRequest,
    'viewports' | 'theme' | 'capture' | 'slide' | 'diagnostics' | 'steps' | 'deadline_ms' | 'comparison'
  >,
  viewport: InspectViewport,
): InspectOptions {
  return inspectOptionsSchema.parse({
    viewport,
    theme: request.theme,
    capture: request.capture,
    ...(request.slide !== undefined ? { slide: request.slide } : {}),
    diagnostics: request.diagnostics,
    steps: request.steps,
    deadline_ms: inspectJobDeadlineMs(request),
    ...(request.comparison !== undefined ? { comparison: request.comparison } : {}),
  });
}

/* ------------------------------------------------------------------ */
/* Request sources and `curio_inspect` input                           */
/* ------------------------------------------------------------------ */

const inspectArtifactSourceSchema = z
  .object({
    kind: z.literal('artifact'),
    artifact: slugSchema,
    /** Omit to inspect the current published version; the server pins the resolved version. */
    version: positiveInt.optional(),
  })
  .strict();

const inspectProposalSourceSchema = z
  .object({
    kind: z.literal('proposal'),
    artifact: slugSchema,
    proposal_id: identifierSchema,
    side: z.enum(INSPECT_PROPOSAL_SIDES).default('staged'),
  })
  .strict();

const safeFilesRecordSchema = boundedFiles(z.string().max(MAX_INSPECT_SOURCE_BYTES));
const inspectDraftFilesSchema = safeFilesRecordSchema
  .refine((files) => Object.keys(files).length > 0, 'files must not be empty.');

const inspectDraftSourceSchema = z
  .object({
    kind: z.literal('draft'),
    // SAFETY: INSPECTABLE_MIME_TYPES is a non-empty readonly tuple of string literals.
    type: z.enum(INSPECTABLE_MIME_TYPES as unknown as [string, ...string[]]),
    content: z.string().max(MAX_INSPECT_SOURCE_BYTES).optional(),
    files: inspectDraftFilesSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasContentField = value.content !== undefined;
    const hasContent = typeof value.content === 'string' && value.content.length > 0;
    const hasFiles = value.files !== undefined;
    if (hasContentField && hasFiles) {
      issue(ctx, ['files'], 'Provide either `content` or `files` for a draft, not both.');
      return;
    }
    if (!hasContent && !hasFiles) {
      issue(ctx, ['content'], 'Provide `content` or `files` for a draft.');
      return;
    }
    if (value.content !== undefined) {
      const bytes = utf8ByteSize(value.content);
      if (bytes > MAX_INSPECT_SOURCE_BYTES) {
        issue(
          ctx,
          ['content'],
          `Draft content is ${bytes} bytes, exceeding the limit of ${MAX_INSPECT_SOURCE_BYTES} bytes.`,
        );
      }
    }
    if (value.files !== undefined) {
      const keys = Object.keys(value.files);
      for (const key of keys) {
        const pathResult = validateBundlePath(key);
        if (!pathResult.ok) issue(ctx, ['files', key], pathResult.message);
      }
      const total = keys.reduce((sum, key) => sum + utf8ByteSize(value.files![key] ?? ''), 0);
      if (total > MAX_INSPECT_SOURCE_BYTES) {
        issue(
          ctx,
          ['files'],
          `Draft bundle is ${total} bytes, exceeding the limit of ${MAX_INSPECT_SOURCE_BYTES} bytes.`,
        );
      }
      if (!isBundleCapable(value.type)) {
        issue(ctx, ['files'], `Draft type "${value.type}" does not support multi-file bundles; use content instead.`);
      } else if (keys.every((key) => validateBundlePath(key).ok)) {
        const bundleResult = validateBundle(value.type, value.files, { maxFiles: MAX_INSPECT_FILES });
        if (!bundleResult.ok) issue(ctx, ['files'], bundleResult.message);
      }
    }
  });

export const inspectSourceSchema = z.union([
  inspectArtifactSourceSchema,
  inspectProposalSourceSchema,
  inspectDraftSourceSchema,
]);
export type InspectSource = z.infer<typeof inspectSourceSchema>;

/**
 * `curio_inspect` request. Exactly one source is selected by discriminator; unknown fields
 * (including selectors, scripts, credentials, arbitrary URLs and extra sources) are rejected.
 * `compare_version` is only accepted for a published artifact source and never for a proposal
 * or draft.
 */
export const inspectRequestSchema = z
  .object({
    source: inspectSourceSchema,
    /** Playable viewports fanned out to one single-viewport job each. Defaults to desktop + mobile. */
    viewports: boundedArray(inspectViewportSchema, MAX_INSPECT_CAPTURES, 1).default([...INSPECT_DEFAULT_VIEWPORTS]),
    ...inspectCommonOptionsShape,
    /** Compare a published artifact version (or current version) with another retained version. */
    compare_version: positiveInt.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const compare = value.compare_version !== undefined;
    if (compare && value.source.kind !== 'artifact') {
      issue(ctx, ['compare_version'], 'compare_version is only valid for published artifact sources.');
    }
    if (
      value.source.kind === 'artifact' &&
      value.source.version !== undefined &&
      value.compare_version !== undefined &&
      value.source.version === value.compare_version
    ) {
      issue(ctx, ['compare_version'], 'compare_version must name a different version than source.version.');
    }
    if (!compare && value.comparison !== undefined) {
      issue(ctx, ['comparison'], 'Comparison thresholds require compare_version.');
    }
    if (
      value.source.kind === 'draft' &&
      value.source.type !== MIME.SLIDES &&
      value.slide !== undefined
    ) {
      issue(ctx, ['slide'], 'slide selection is only valid for slide deck sources.');
    }

    const seenViewports = new Set<string>();
    for (let index = 0; index < value.viewports.length; index += 1) {
      const resolved = resolveInspectViewport(value.viewports[index]!);
      const key = viewportKey(resolved.width, resolved.height, resolved.device_scale_factor);
      if (seenViewports.has(key)) {
        issue(ctx, ['viewports', index], `Duplicate viewport ${key}; each fanned-out job must target a distinct viewport.`);
      } else {
        seenViewports.add(key);
      }
    }
    if (inspectJobDeadlineMs({ deadline_ms: value.deadline_ms, viewports: value.viewports }) < MIN_INSPECT_JOB_DEADLINE_MS) {
      issue(
        ctx,
        ['deadline_ms'],
        `deadline_ms=${value.deadline_ms} cannot fund ${value.viewports.length} viewport jobs with at least ${MIN_INSPECT_JOB_DEADLINE_MS}ms each.`,
      );
    }
    validateInspectOptions(value, ctx, { compare, viewports: value.viewports });
  });
export type InspectRequest = z.infer<typeof inspectRequestSchema>;

/** MCP tool input alias; the MCP handler validates with the same strict request schema. */
export const curioInspectSchema = inspectRequestSchema;
export type CurioInspectInput = InspectRequest;

/* ------------------------------------------------------------------ */
/* Exact provenance                                                    */
/* ------------------------------------------------------------------ */

/** Provenance for one pinned snapshot. Every source resolves to an exact content digest. */
export const inspectSourceProvenanceSchema = z
  .object({
    source_kind: z.enum(['artifact', 'proposal', 'draft']),
    artifact: slugSchema.optional(),
    /** Exact published version (required once resolved; `curio_inspect` may omit it). */
    version: positiveInt.optional(),
    proposal_id: identifierSchema.optional(),
    proposal_side: z.enum(INSPECT_PROPOSAL_SIDES).optional(),
    /** Exact base version a proposal side is bound to. */
    base_version: positiveInt.optional(),
    content_sha256: sha256Schema,
    rendered_sha256: sha256Schema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.source_kind === 'artifact') {
      if (value.artifact === undefined) issue(ctx, ['artifact'], 'Published provenance requires `artifact`.');
      if (value.version === undefined) issue(ctx, ['version'], 'Published provenance must pin an exact `version`.');
      if (value.proposal_id !== undefined) issue(ctx, ['proposal_id'], 'Published provenance cannot carry proposal_id.');
      if (value.proposal_side !== undefined) issue(ctx, ['proposal_side'], 'Published provenance cannot carry proposal_side.');
      if (value.base_version !== undefined) issue(ctx, ['base_version'], 'Published provenance cannot carry base_version.');
    } else if (value.source_kind === 'proposal') {
      if (value.artifact === undefined) issue(ctx, ['artifact'], 'Proposal provenance requires `artifact`.');
      if (value.proposal_id === undefined) issue(ctx, ['proposal_id'], 'Proposal provenance requires `proposal_id`.');
      if (value.proposal_side === undefined) issue(ctx, ['proposal_side'], 'Proposal provenance requires `proposal_side`.');
      if (value.base_version === undefined) issue(ctx, ['base_version'], 'Proposal provenance requires `base_version`.');
      if (value.version !== undefined) issue(ctx, ['version'], 'Proposal provenance uses base_version, not version.');
    } else {
      if (value.artifact !== undefined) issue(ctx, ['artifact'], 'Draft provenance is standalone; omit `artifact`.');
      if (value.version !== undefined) issue(ctx, ['version'], 'Draft provenance is standalone; omit `version`.');
      if (value.proposal_id !== undefined) issue(ctx, ['proposal_id'], 'Draft provenance cannot carry proposal_id.');
      if (value.proposal_side !== undefined) issue(ctx, ['proposal_side'], 'Draft provenance cannot carry proposal_side.');
      if (value.base_version !== undefined) issue(ctx, ['base_version'], 'Draft provenance cannot carry base_version.');
    }
  });
export type InspectSourceProvenance = z.infer<typeof inspectSourceProvenanceSchema>;

/** Provenance reported with an inspection result, including the compared version when present. */
const provenanceObject = z
  .object({
    source_kind: z.enum(['artifact', 'proposal', 'draft']),
    artifact: slugSchema.optional(),
    version: positiveInt.optional(),
    proposal_id: identifierSchema.optional(),
    proposal_side: z.enum(INSPECT_PROPOSAL_SIDES).optional(),
    base_version: positiveInt.optional(),
    content_sha256: sha256Schema,
    rendered_sha256: sha256Schema.optional(),
    compare_version: positiveInt.optional(),
    compare_content_sha256: sha256Schema.optional(),
    compare_rendered_sha256: sha256Schema.optional(),
  })
  .strict();

const provenanceFields = provenanceObject.keyof().options;

export function sameInspectProvenance(a: InspectProvenance, b: InspectProvenance): boolean {
  return provenanceFields.every((key) => a[key] === b[key]);
}

function validateProvenance(value: z.infer<typeof provenanceObject>, ctx: z.RefinementCtx): void {
  const base = inspectSourceProvenanceSchema.safeParse({
    source_kind: value.source_kind,
    artifact: value.artifact,
    version: value.version,
    proposal_id: value.proposal_id,
    proposal_side: value.proposal_side,
    base_version: value.base_version,
    content_sha256: value.content_sha256,
    rendered_sha256: value.rendered_sha256,
  });
  if (!base.success) {
    for (const error of base.error.issues) issue(ctx, error.path, error.message);
  }
  const hasCompareVersion = value.compare_version !== undefined;
  if (hasCompareVersion !== (value.compare_content_sha256 !== undefined)) {
    issue(ctx, ['compare_version'], 'compare_version and compare_content_sha256 must be provided together.');
  }
  if (value.compare_rendered_sha256 !== undefined && !hasCompareVersion) {
    issue(ctx, ['compare_rendered_sha256'], 'compare_rendered_sha256 requires compare_version.');
  }
  if (hasCompareVersion && value.source_kind !== 'artifact') {
    issue(ctx, ['compare_version'], 'compare_version is only valid for published artifact provenance.');
  }
  if (hasCompareVersion && value.compare_version === value.version) {
    issue(ctx, ['compare_version'], 'compare_version must differ from the inspected version.');
  }
}

export const inspectProvenanceSchema = provenanceObject.superRefine(validateProvenance);
export type InspectProvenance = z.infer<typeof inspectProvenanceSchema>;

/* ------------------------------------------------------------------ */
/* Offline render package (server -> inspection worker)               */
/* ------------------------------------------------------------------ */

export const inspectAssetSchema = z
  .object({
    mime: z.string().min(3).max(100).regex(SAFE_MIME_RE, 'Asset MIME types look like "image/png".'),
    data_base64: z.string().min(1).max(MAX_SOURCE_BASE64_CHARS),
    byte_length: z.number().int().positive().max(MAX_INSPECT_ASSET_BYTES),
    sha256: sha256Schema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const bytes = base64DecodedBytes(value.data_base64);
    if (bytes === null) {
      issue(ctx, ['data_base64'], 'Asset data must be valid base64.');
      return;
    }
    if (bytes !== value.byte_length) {
      issue(
        ctx,
        ['byte_length'],
        `Asset byte_length is ${value.byte_length}, but the base64 payload decodes to ${bytes} bytes.`,
      );
    }
  });
export type InspectAsset = z.infer<typeof inspectAssetSchema>;

/** One exact snapshot handed to the offline worker. */
export const inspectRenderSnapshotSchema = z
  .object({
    provenance: inspectSourceProvenanceSchema,
    // SAFETY: INSPECTABLE_MIME_TYPES is a non-empty readonly tuple of string literals.
    type: z.enum(INSPECTABLE_MIME_TYPES as unknown as [string, ...string[]]),
    title: z.string().max(200).optional().nullable(),
    // SAFETY: CODE_LANGUAGES is a non-empty readonly tuple of string literals.
    language: z.enum(CODE_LANGUAGES as unknown as [string, ...string[]]).optional().nullable(),
    content: z.string().max(MAX_INSPECT_SOURCE_BYTES).optional().nullable(),
    files: safeFilesRecordSchema.optional().nullable(),
    /** Server-compiled standalone HTML for HTML/React (and any pre-rendered format). */
    rendered_html: z.string().max(MAX_INSPECT_RENDER_HTML_BYTES).optional().nullable(),
    assets: boundedFiles(inspectAssetSchema).optional().nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasHtml = typeof value.rendered_html === 'string';
    const hasContent = typeof value.content === 'string';
    const hasFiles = value.files !== undefined && value.files !== null;
    const representations = Number(hasHtml) + Number(hasContent) + Number(hasFiles);
    if (representations === 0) {
      issue(ctx, ['rendered_html'], 'Snapshot requires rendered_html, content or files.');
    }
    if (representations > 1) {
      issue(ctx, ['rendered_html'], 'Provide exactly one of rendered_html, content or files for a snapshot.');
    }
    if (hasHtml) {
      const bytes = utf8ByteSize(value.rendered_html!);
      if (bytes === 0) issue(ctx, ['rendered_html'], 'rendered_html must not be empty.');
      if (bytes > MAX_INSPECT_RENDER_HTML_BYTES) {
        issue(ctx, ['rendered_html'], `Rendered HTML is ${bytes} bytes, exceeding the limit of ${MAX_INSPECT_RENDER_HTML_BYTES} bytes.`);
      }
    }
    if (hasContent) {
      if (value.content!.length === 0) {
        issue(ctx, ['content'], 'content must not be empty.');
      }
      const bytes = utf8ByteSize(value.content!);
      if (bytes > MAX_INSPECT_SOURCE_BYTES) {
        issue(
          ctx,
          ['content'],
          `Snapshot content is ${bytes} bytes, exceeding the limit of ${MAX_INSPECT_SOURCE_BYTES} bytes.`,
        );
      }
    }
    if (hasFiles) {
      const files = value.files!;
      const keys = Object.keys(files);
      if (keys.length === 0) {
        issue(ctx, ['files'], 'files must not be empty.');
      }
      let pathsOk = true;
      for (const key of keys) {
        const pathResult = validateBundlePath(key);
        if (!pathResult.ok) {
          pathsOk = false;
          issue(ctx, ['files', key], pathResult.message);
        }
      }
      const total = keys.reduce((sum, key) => sum + utf8ByteSize(files[key] ?? ''), 0);
      if (total > MAX_INSPECT_SOURCE_BYTES) {
        issue(
          ctx,
          ['files'],
          `Snapshot bundle is ${total} bytes, exceeding the limit of ${MAX_INSPECT_SOURCE_BYTES} bytes.`,
        );
      }
      if (!isBundleCapable(value.type)) {
        issue(ctx, ['files'], `Snapshot type "${value.type}" does not support multi-file bundles.`);
      } else if (pathsOk) {
        const bundleResult = validateBundle(value.type, files, { maxFiles: MAX_INSPECT_FILES });
        if (!bundleResult.ok) issue(ctx, ['files'], bundleResult.message);
      }
    }
    if (value.assets !== undefined && value.assets !== null) {
      const keys = Object.keys(value.assets);
      let totalBytes = 0;
      for (const key of keys) {
        const pathResult = validateBundlePath(key);
        if (!pathResult.ok) issue(ctx, ['assets', key], pathResult.message);
        const asset = value.assets[key];
        if (asset) totalBytes += asset.byte_length;
      }
      if (totalBytes > MAX_INSPECT_ASSET_BYTES) {
        issue(
          ctx,
          ['assets'],
          `Snapshot assets total ${totalBytes} bytes, exceeding the limit of ${MAX_INSPECT_ASSET_BYTES} bytes.`,
        );
      }
    }
  });
export type InspectRenderSnapshot = z.infer<typeof inspectRenderSnapshotSchema>;

/** Job identifier shared by queue files, worker results and logs (UUID like export jobs). */
export const inspectJobIdSchema = z.string().uuid();
export type InspectJobId = z.infer<typeof inspectJobIdSchema>;

/**
 * Offline job package. Contains every byte the no-network worker may render, both exact
 * snapshots for a published comparison, all bounded options and the pinned provenance.
 */
export const inspectRenderPackageSchema = z
  .object({
    job_id: inspectJobIdSchema,
    source: inspectRenderSnapshotSchema,
    /** Present exactly when inspecting a published version pair. */
    compare_source: inspectRenderSnapshotSchema.optional(),
    options: inspectOptionsSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasCompare = value.compare_source !== undefined;
    if (hasCompare) {
      const primary = value.source.provenance;
      const compare = value.compare_source!.provenance;
      if (primary.source_kind !== 'artifact' || compare.source_kind !== 'artifact') {
        issue(ctx, ['compare_source'], 'Comparison packages require two published artifact snapshots.');
      }
      if (primary.artifact !== compare.artifact) {
        issue(ctx, ['compare_source', 'provenance', 'artifact'], 'Compared snapshots must belong to the same artifact.');
      }
      if (primary.version !== undefined && primary.version === compare.version) {
        issue(ctx, ['compare_source', 'provenance', 'version'], 'Compared snapshots must be different versions.');
      }
      if (value.source.type !== value.compare_source!.type) {
        issue(ctx, ['compare_source', 'type'], 'Compared snapshots must have the same artifact type.');
      }
    } else if (value.options.comparison !== undefined) {
      issue(ctx, ['options', 'comparison'], 'Comparison thresholds require a compare_source snapshot.');
    }

    const slideSelected = value.options.slide !== undefined;
    if (slideSelected && value.source.type !== MIME.SLIDES) {
      issue(ctx, ['options', 'slide'], 'slide selection is only valid for slide deck sources.');
    }
    if (hasCompare && value.compare_source!.type !== MIME.SLIDES && value.options.slide !== undefined) {
      issue(ctx, ['options', 'slide'], 'Compared snapshots must both be slide decks to select a slide.');
    }

    validateInspectOptions(value.options, ctx, { compare: hasCompare, viewports: [value.options.viewport] });
  });
export type InspectRenderPackage = z.infer<typeof inspectRenderPackageSchema>;

/* ------------------------------------------------------------------ */
/* Worker results                                                      */
/* ------------------------------------------------------------------ */

export const inspectSegmentSpanSchema = z
  .object({
    index: z.number().int().min(1).max(MAX_INSPECT_CAPTURES),
    count: z.number().int().min(2).max(MAX_INSPECT_CAPTURES),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.index > value.count) {
      issue(ctx, ['index'], `Segment index ${value.index} exceeds segment count ${value.count}.`);
    }
  });
export type InspectSegmentSpan = z.infer<typeof inspectSegmentSpanSchema>;

/** CSS-pixel geometry of one captured image and the page it came from. */
export const inspectGeometrySchema = z
  .object({
    viewport_width: z.number().int().min(1).max(16_384),
    viewport_height: z.number().int().min(1).max(16_384),
    content_width: z.number().int().min(0).max(1_000_000),
    content_height: z.number().int().min(0).max(1_000_000),
    scroll_x: z.number().int().min(0).max(1_000_000),
    scroll_y: z.number().int().min(0).max(1_000_000),
    device_scale_factor: z.number().finite().min(0.1).max(4),
    segment: inspectSegmentSpanSchema.optional(),
  })
  .strict();
export type InspectGeometry = z.infer<typeof inspectGeometrySchema>;

/** Portable envelope check. Both queue receivers additionally decode the pixels with sharp. */
function matchesImageEnvelope(data: string, mime: InspectImageMime, width: number, height: number): boolean {
  const bytes = atob(data);
  const u16 = (offset: number) => bytes.charCodeAt(offset) * 256 + bytes.charCodeAt(offset + 1);
  if (mime === 'image/png') {
    const u32 = (offset: number) => u16(offset) * 65536 + u16(offset + 2);
    if (!bytes.startsWith('\x89PNG\r\n\x1a\n\0\0\0\rIHDR') || u32(16) !== width || u32(20) !== height) return false;
    let hasData = false;
    for (let offset = 33; offset + 12 <= bytes.length;) {
      const size = u32(offset);
      const type = bytes.slice(offset + 4, offset + 8);
      if (type === 'IDAT' && size > 0) hasData = true;
      if (type === 'IEND') return hasData && size === 0 && offset + 12 === bytes.length;
      offset += 12 + size;
    }
    return false;
  }
  if (!bytes.startsWith('\xff\xd8') || !bytes.endsWith('\xff\xd9')) return false;
  // Skip length-prefixed JPEG segments, checking the frame before the first scan.
  let hasFrame = false;
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes.charCodeAt(offset) !== 0xff) return false;
    while (bytes.charCodeAt(offset) === 0xff) offset++;
    const marker = bytes.charCodeAt(offset++);
    const size = u16(offset);
    if (size < 2 || offset + size >= bytes.length - 2) return false;
    if (marker === 0xda) return hasFrame && size >= 8;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (size < 11 || u16(offset + 3) !== height || u16(offset + 5) !== width) return false;
      hasFrame = true;
    }
    offset += size;
  }
  return false;
}

/** Only the job knows whether an initial or step capture requested a full page. */
export function matchesInspectCaptureSize(capture: {
  viewport: InspectViewport; kind: InspectCaptureKind; geometry: InspectGeometry; width: number; height: number;
}, fullPage: boolean): boolean {
  const contentHeight = fullPage ? capture.geometry.content_height : 0;
  const panel = inspectPhysicalSize(capture.viewport, contentHeight);
  const expected = capture.kind === 'comparison' ? inspectCompositeSize(panel) : panel;
  return contentHeight <= MAX_INSPECT_CAPTURE_DIMENSION &&
    Math.max(panel.width, panel.height) <= MAX_INSPECT_CAPTURE_DIMENSION &&
    capture.width === expected.width && capture.height === expected.height;
}

export const inspectCaptureSchema = z
  .object({
    id: identifierSchema,
    kind: z.enum(INSPECT_CAPTURE_KINDS),
    mime: z.enum(INSPECT_IMAGE_MIME_TYPES),
    data_base64: z.string().min(1).max(MAX_IMAGE_BASE64_CHARS),
    byte_length: z.number().int().positive().max(MAX_INSPECT_IMAGE_BYTES),
    width: z.number().int().min(1).max(MAX_INSPECT_COMPOSITE_DIMENSION),
    height: z.number().int().min(1).max(MAX_INSPECT_COMPOSITE_DIMENSION),
    geometry: inspectGeometrySchema,
    viewport: inspectViewportSchema,
    theme: z.enum(INSPECT_THEMES),
    slide: z.number().int().min(1).max(10_000).optional(),
    step_index: z.number().int().min(0).max(MAX_INSPECT_STEPS - 1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.data_base64.length > MAX_IMAGE_BASE64_CHARS) return;
    const bytes = base64DecodedBytes(value.data_base64);
    if (bytes === null) {
      issue(ctx, ['data_base64'], 'Screenshot data must be valid base64.');
      return;
    }
    if (bytes !== value.byte_length) {
      issue(
        ctx,
        ['byte_length'],
        `Screenshot byte_length is ${value.byte_length}, but the base64 payload decodes to ${bytes} bytes.`,
      );
    } else if (!matchesImageEnvelope(value.data_base64, value.mime, value.width, value.height)) {
      issue(ctx, ['data_base64'], 'Screenshot must match the declared image format and dimensions.');
    }
    const viewport = resolveInspectViewport(value.viewport);
    const geometry = value.geometry;
    const mayBeFullPage = value.kind === 'initial' || value.kind === 'step';
    if (!matchesInspectCaptureSize(value, false) && !(mayBeFullPage && matchesInspectCaptureSize(value, true))) {
      issue(ctx, ['width'], 'Screenshot dimensions must match the physical viewport, page or comparison composite.');
    }
    if (geometry.viewport_width !== viewport.width || geometry.viewport_height !== viewport.height ||
        Math.abs(geometry.device_scale_factor - viewport.device_scale_factor) > 1e-6) {
      issue(ctx, ['geometry'], 'Capture geometry must match its resolved viewport.');
    }
  });
export type InspectCapture = z.infer<typeof inspectCaptureSchema>;

export const inspectDiagnosticEntrySchema = z
  .object({
    source: z.enum(['primary', 'comparison']).optional(),
    category: z.enum(INSPECT_DIAGNOSTIC_CATEGORIES),
    severity: z.enum(['error', 'warning', 'info']),
    /** Bounded untrusted diagnostic text; callers must fence it before showing it to agents. */
    message: z.string().min(1).max(1_000),
    count: z.number().int().min(1).max(10_000).optional(),
  })
  .strict();
export type InspectDiagnosticEntry = z.infer<typeof inspectDiagnosticEntrySchema>;

export const inspectAccessibilityHintSchema = z
  .object({
    source: z.enum(['primary', 'comparison']).optional(),
    kind: z.enum(INSPECT_ACCESSIBILITY_HINT_KINDS),
    severity: z.enum(['error', 'warning', 'info']),
    count: z.number().int().min(1).max(10_000),
    /** Optional bounded target hint (role/name or label); untrusted text. */
    target: z.string().max(200).optional(),
    /** Optional bounded guidance; untrusted text. */
    detail: z.string().max(300).optional(),
  })
  .strict();
export type InspectAccessibilityHint = z.infer<typeof inspectAccessibilityHintSchema>;

const inspectVisibleCount = boundedCount(1_000_000);
const inspectSampleCount = boundedCount(50_000);

function validateSample(value: {
  visible_media: number; sampled_nodes: number; interactive_total: number; interactive_unnamed: number;
  images_total: number; images_without_alt: number; visible_text_chars: number;
}, ctx: z.RefinementCtx) {
  if (value.visible_media > value.sampled_nodes) {
    issue(ctx, ['visible_media'], 'visible_media cannot exceed sampled_nodes.');
  }
  if (value.interactive_total > value.sampled_nodes) {
    issue(ctx, ['interactive_total'], 'interactive_total cannot exceed sampled_nodes.');
  }
  if (value.images_total > value.sampled_nodes) {
    issue(ctx, ['images_total'], 'images_total cannot exceed sampled_nodes.');
  }
  if (value.interactive_unnamed > value.interactive_total) {
    issue(ctx, ['interactive_unnamed'], 'interactive_unnamed cannot exceed interactive_total.');
  }
  if (value.images_without_alt > value.images_total) {
    issue(ctx, ['images_without_alt'], 'images_without_alt cannot exceed images_total.');
  }
  if (value.visible_text_chars > 0 && value.sampled_nodes === 0) {
    issue(ctx, ['visible_text_chars'], 'Text cannot be observed in an empty DOM sample.');
  }
}

/** Bounded runtime diagnostics and accessibility hints. */
export const inspectDiagnosticsSchema = z
  .object({
    entries: boundedArray(inspectDiagnosticEntrySchema, MAX_INSPECT_DIAGNOSTIC_ENTRIES).default([]),
    console_error_count: inspectVisibleCount,
    page_error_count: inspectVisibleCount,
    failed_request_count: inspectVisibleCount,
    csp_violation_count: inspectVisibleCount,
    visible_text_chars: inspectVisibleCount,
    visible_media: inspectSampleCount,
    sampled_nodes: inspectSampleCount,
    truncated: z.boolean(),
    interactive_total: inspectSampleCount,
    interactive_unnamed: inspectSampleCount,
    images_total: inspectSampleCount,
    images_without_alt: inspectSampleCount,
    lang_missing: z.boolean(),
    accessibility_hints: boundedArray(inspectAccessibilityHintSchema, MAX_INSPECT_ACCESSIBILITY_HINTS).default([]),
    capability_limitations: boundedArray(z.enum(INSPECT_CAPABILITY_LIMITATIONS), 20).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    validateSample(value, ctx);
    const hintCount = value.accessibility_hints.reduce((sum, hint) => sum + hint.count, 0);
    if (hintCount > 1_000_000) {
      issue(ctx, ['accessibility_hints'], 'Accessibility hint counts are not bounded.');
    }
  });
export type InspectDiagnostics = z.infer<typeof inspectDiagnosticsSchema>;

const pixelMetrics = {
  pixel_diff_count: z.number().int().min(0).max(1_000_000_000_000),
  total_pixels: z.number().int().min(1).max(1_000_000_000_000),
  diff_ratio: z.number().finite().min(0).max(1),
  changed: z.boolean(),
};

const comparisonSummary = z.object({
  ...pixelMetrics,
  pixel_threshold: z.number().finite().min(0).max(1),
  max_diff_ratio: z.number().finite().min(0).max(1),
  ignore_antialiasing: z.boolean(),
}).strict();
const comparisonFields = comparisonSummary.keyof().options;

function validateMetrics(value: z.infer<typeof comparisonSummary>, ctx: z.RefinementCtx): void {
  if (value.pixel_diff_count > value.total_pixels) {
    issue(ctx, ['pixel_diff_count'], 'pixel_diff_count cannot exceed total_pixels.');
  }
  // Allow rounding to six decimal places, but not across the configured change threshold.
  const ratio = value.pixel_diff_count / value.total_pixels;
  if (Math.abs(value.diff_ratio - ratio) > 0.0000005) {
    issue(ctx, ['diff_ratio'], 'diff_ratio must match pixel_diff_count / total_pixels.');
  }
  if (value.changed !== (ratio > value.max_diff_ratio) || value.changed !== (value.diff_ratio > value.max_diff_ratio)) {
    issue(ctx, ['changed'], 'changed must reflect whether the measured ratio exceeds max_diff_ratio.');
  }
}

/** Deterministic pixel comparison of a published version pair. */
export const inspectComparisonResultSchema = z
  .object({
    base_version: positiveInt,
    compare_version: positiveInt,
    base_content_sha256: sha256Schema,
    compare_content_sha256: sha256Schema,
    ...pixelMetrics,
    thresholds: inspectComparisonThresholdsSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    validateMetrics(summarizeComparison(value), ctx);
    if (value.base_version === value.compare_version) {
      issue(ctx, ['compare_version'], 'Comparison requires two distinct versions.');
    }
  });
export type InspectComparisonResult = z.infer<typeof inspectComparisonResultSchema>;

/** Strict, content-free stored summary: only enums, bounded numbers, identifiers and hashes. */
export const inspectSummarySchema = z
  .object({
    job_id: inspectJobIdSchema,
    ...provenanceObject.shape,
    status: z.enum(INSPECT_JOB_STATUSES),
    error_code: z.enum(INSPECT_ERROR_CODES).optional(),
    visual_judgment: z.enum(INSPECT_VISUAL_JUDGMENTS),
    viewport_kind: z.enum(['desktop', 'mobile', 'custom']),
    viewport_width: z.number().int().min(1).max(16_384),
    viewport_height: z.number().int().min(1).max(16_384),
    device_scale_factor: z.number().finite().min(0.5).max(3).default(1),
    theme: z.enum(INSPECT_THEMES),
    slide: z.number().int().min(1).max(10_000).optional(),
    capture_count: z.number().int().min(0).max(MAX_INSPECT_CAPTURES),
    capture_bytes: z.number().int().min(0).max(MAX_INSPECT_IMAGE_BYTES),
    step_count: z.number().int().min(0).max(MAX_INSPECT_STEPS),
    elapsed_ms: z.number().int().min(0).max(MAX_INSPECT_DEADLINE_MS),
    diagnostics: z
      .object({
        entry_count: z.number().int().min(0).max(MAX_INSPECT_DIAGNOSTIC_ENTRIES),
        console_error_count: inspectVisibleCount,
        page_error_count: inspectVisibleCount,
        failed_request_count: inspectVisibleCount,
        csp_violation_count: inspectVisibleCount,
        visible_text_chars: inspectVisibleCount,
        visible_media: inspectSampleCount,
        sampled_nodes: inspectSampleCount,
        truncated: z.boolean(),
        interactive_total: inspectSampleCount,
        interactive_unnamed: inspectSampleCount,
        images_total: inspectSampleCount,
        images_without_alt: inspectSampleCount,
        lang_missing: z.boolean(),
        accessibility_hint_count: z.number().int().min(0).max(MAX_INSPECT_ACCESSIBILITY_HINTS),
        accessibility_hint_kinds: boundedArray(z.enum(INSPECT_ACCESSIBILITY_HINT_KINDS), MAX_INSPECT_ACCESSIBILITY_HINTS),
        capability_limitations: boundedArray(z.enum(INSPECT_CAPABILITY_LIMITATIONS), 20),
      })
      .strict().superRefine(validateSample),
    comparison: comparisonSummary.superRefine(validateMetrics).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    validateProvenance(value, ctx);
    if (value.viewport_kind !== 'custom') {
      const preset = resolveInspectViewport(value.viewport_kind);
      if (value.viewport_width !== preset.width || value.viewport_height !== preset.height || value.device_scale_factor !== 1) {
        issue(ctx, ['viewport_kind'], 'Named viewport must match the preset dimensions and density.');
      }
    }
    if (value.status === 'ok' && value.error_code !== undefined) {
      issue(ctx, ['error_code'], 'A successful inspection summary cannot carry an error_code.');
    }
    if (value.status !== 'ok' && value.error_code === undefined) {
      issue(ctx, ['error_code'], 'A failed or unavailable summary must name its error_code.');
    }
    if (value.error_code !== undefined && value.status !== inspectFailureStatus(value.error_code)) {
      issue(ctx, ['status'], 'Summary status must match the error code classification.');
    }
    if (value.status === 'ok' && value.visual_judgment !== 'required') {
      issue(ctx, ['visual_judgment'], 'A successful capture requires visual review, not automated judgment.');
    }
    if (value.status !== 'ok' && value.visual_judgment !== 'not_available') {
      issue(ctx, ['visual_judgment'], 'Failed or unavailable inspections cannot offer visual judgment.');
    }
    if (value.comparison !== undefined) {
      if (value.compare_version === undefined || value.status !== 'ok') {
        issue(ctx, ['comparison'], 'Summary comparison requires a successful comparison job.');
      }
      const panel = inspectPhysicalSize({
        width: value.viewport_width, height: value.viewport_height, device_scale_factor: value.device_scale_factor,
      });
      if (value.comparison.total_pixels !== panel.width * panel.height) {
        issue(ctx, ['comparison', 'total_pixels'], 'Comparison must measure exactly one physical viewport.');
      }
    }
  });
export type InspectSummary = z.infer<typeof inspectSummarySchema>;

function summarizeComparison(metrics: InspectComparisonResult): z.infer<typeof comparisonSummary> {
  return {
    changed: metrics.changed,
    pixel_diff_count: metrics.pixel_diff_count,
    total_pixels: metrics.total_pixels,
    diff_ratio: metrics.diff_ratio,
    pixel_threshold: metrics.thresholds.pixel_threshold,
    max_diff_ratio: metrics.thresholds.max_diff_ratio,
    ignore_antialiasing: metrics.thresholds.ignore_antialiasing,
  };
}

/** Structured, bounded error details (only numbers and fixed enums; never raw payload text). */
export const inspectErrorDetailsSchema = z
  .object({
    reason: z
      .enum([
        'timeout',
        'worker_crashed',
        'spawn_failed',
        'unreadable_result',
        'invalid_payload',
        'oversized',
        'budget',
        'pruned',
        'isolation',
        'locator',
        'comparison',
      ])
      .optional(),
    limit_ms: z.number().int().min(0).max(MAX_INSPECT_DEADLINE_MS).optional(),
    observed_ms: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    limit_bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    observed_bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    limit_steps: z.number().int().min(0).max(MAX_INSPECT_STEPS).optional(),
    observed_steps: z.number().int().min(0).max(1_000_000).optional(),
    limit_captures: z.number().int().min(0).max(MAX_INSPECT_CAPTURES).optional(),
    observed_captures: z.number().int().min(0).max(1_000_000).optional(),
    step_index: z.number().int().min(0).max(MAX_INSPECT_STEPS - 1).optional(),
    capture_index: z.number().int().min(0).max(MAX_INSPECT_CAPTURES - 1).optional(),
    retry_after_seconds: z.number().int().min(1).max(3_600).optional(),
  })
  .strict();
export type InspectErrorDetails = z.infer<typeof inspectErrorDetailsSchema>;

export const inspectErrorSchema = z
  .object({
    code: z.enum(INSPECT_ERROR_CODES),
    category: z.enum(INSPECT_ERROR_CATEGORIES),
    /** Bounded, content-free wording. Never include raw payloads, tokens or stack traces. */
    message: z.string().trim().min(1).max(500),
    retryable: z.boolean().optional(),
    details: inspectErrorDetailsSchema.optional(),
  })
  .strict();
export type InspectError = z.infer<typeof inspectErrorSchema>;

const inspectResultCommonShape = {
  job_id: inspectJobIdSchema,
  elapsed_ms: z.number().int().min(0).max(MAX_INSPECT_DEADLINE_MS),
};

export const inspectSuccessResultSchema = z
  .object({
    status: z.literal('ok'),
    ...inspectResultCommonShape,
    provenance: inspectProvenanceSchema,
    captures: boundedArray(inspectCaptureSchema, MAX_INSPECT_CAPTURES, 1),
    diagnostics: inspectDiagnosticsSchema,
    comparison: inspectComparisonResultSchema.optional(),
    /** Successful captures never claim pass/fail; an agent or human must judge them visually. */
    visual_judgment: z.literal('required'),
    summary: inspectSummarySchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = new Set<string>();
    let totalBytes = 0;
    let totalPixels = 0;
    for (let index = 0; index < value.captures.length; index += 1) {
      const capture = value.captures[index]!;
      if (ids.has(capture.id)) {
        issue(ctx, ['captures', index, 'id'], `Duplicate capture id "${capture.id}".`);
      } else {
        ids.add(capture.id);
      }
      totalBytes += capture.byte_length;
      totalPixels += capture.width * capture.height;
    }
    if (totalPixels > MAX_INSPECT_IMAGE_PIXELS) {
      issue(ctx, ['captures'], `Captures total ${totalPixels} pixels, exceeding the job limit of ${MAX_INSPECT_IMAGE_PIXELS}.`);
    }
    if (totalBytes > MAX_INSPECT_IMAGE_BYTES) {
      issue(
        ctx,
        ['captures'],
        `Capture images total ${totalBytes} bytes, exceeding the limit of ${MAX_INSPECT_IMAGE_BYTES} bytes.`,
      );
    }

    const provenance = value.provenance;
    if (provenance.compare_version !== undefined) {
      if (value.comparison === undefined) {
        issue(ctx, ['comparison'], 'A comparison inspection must include comparison metrics.');
      } else {
        if (value.comparison.base_version !== provenance.version) {
          issue(ctx, ['comparison', 'base_version'], 'Comparison base_version must match the inspected version.');
        }
        if (value.comparison.compare_version !== provenance.compare_version) {
          issue(ctx, ['comparison', 'compare_version'], 'Comparison compare_version must match provenance.');
        }
        if (value.comparison.base_content_sha256 !== provenance.content_sha256) {
          issue(ctx, ['comparison', 'base_content_sha256'], 'Comparison base digest must match provenance.');
        }
        if (value.comparison.compare_content_sha256 !== provenance.compare_content_sha256) {
          issue(ctx, ['comparison', 'compare_content_sha256'], 'Comparison compare digest must match provenance.');
        }
      }
    } else if (value.comparison !== undefined) {
      issue(ctx, ['comparison'], 'Comparison metrics require a compared version in provenance.');
    }

    const summary = value.summary;
    if (summary.job_id !== value.job_id) {
      issue(ctx, ['summary', 'job_id'], 'Summary job_id must match the result job_id.');
    }
    if (summary.status !== 'ok') {
      issue(ctx, ['summary', 'status'], 'Successful result summary must have status "ok".');
    }
    if (!sameInspectProvenance(summary, provenance)) {
      issue(ctx, ['summary'], 'Summary must match the pinned provenance.');
    }
    for (const [index, capture] of value.captures.entries()) {
      const viewport = resolveInspectViewport(capture.viewport);
      if (viewport.kind !== summary.viewport_kind || viewport.width !== summary.viewport_width ||
          viewport.height !== summary.viewport_height || viewport.device_scale_factor !== summary.device_scale_factor ||
          capture.theme !== summary.theme || capture.slide !== summary.slide) {
        issue(ctx, ['captures', index], 'Capture viewport, theme and slide must match the summary.');
      }
    }
    const measured = value.comparison && summarizeComparison(value.comparison);
    if (comparisonFields.some((field) => measured?.[field] !== summary.comparison?.[field])) {
      issue(ctx, ['summary', 'comparison'], 'Summary comparison must match the measured metrics.');
    }
    if (summary.capture_count !== value.captures.length) {
      issue(ctx, ['summary', 'capture_count'], 'Summary capture_count must match captures.length.');
    }
    if (summary.capture_bytes !== totalBytes) {
      issue(ctx, ['summary', 'capture_bytes'], 'Summary capture_bytes must match the total image bytes.');
    }
    if (summary.elapsed_ms !== value.elapsed_ms) {
      issue(ctx, ['summary', 'elapsed_ms'], 'Summary elapsed_ms must match result elapsed_ms.');
    }
  });
export type InspectSuccessResult = z.infer<typeof inspectSuccessResultSchema>;

export const inspectFailureResultSchema = z
  .object({
    status: z.enum(['render_failed', 'unavailable']),
    ...inspectResultCommonShape,
    provenance: inspectProvenanceSchema.optional(),
    error: inspectErrorSchema,
    /** Failures never return images or claim a visual judgment. */
    visual_judgment: z.literal('not_available'),
    summary: inspectSummarySchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    const summary = value.summary;
    if (summary.job_id !== value.job_id) {
      issue(ctx, ['summary', 'job_id'], 'Summary job_id must match the result job_id.');
    }
    if (value.provenance && !sameInspectProvenance(summary, value.provenance)) {
      issue(ctx, ['summary'], 'Summary must match the pinned provenance.');
    }
    if (value.status !== inspectFailureStatus(value.error.code)) {
      issue(ctx, ['status'], 'Failure status must match the error code classification.');
    }
    if (summary.status !== value.status) {
      issue(ctx, ['summary', 'status'], 'Summary status must match the result status.');
    }
    if (summary.error_code !== value.error.code) {
      issue(ctx, ['summary', 'error_code'], 'Summary error_code must match error.code.');
    }
    if (summary.elapsed_ms !== value.elapsed_ms) {
      issue(ctx, ['summary', 'elapsed_ms'], 'Summary elapsed_ms must match result elapsed_ms.');
    }
    if (summary.capture_count !== 0 || summary.capture_bytes !== 0) {
      issue(ctx, ['summary', 'capture_count'], 'A failed or unavailable inspection retains no images.');
    }
  });
export type InspectFailureResult = z.infer<typeof inspectFailureResultSchema>;

/** Wire result returned by the offline worker or the server's inspect service. */
export const inspectResultSchema = z.union([
  inspectSuccessResultSchema,
  inspectFailureResultSchema,
]);
export type InspectResult = z.infer<typeof inspectResultSchema>;

/** Alias used by worker/job transport code. */
export const inspectResultMessageSchema = inspectResultSchema;
export type InspectResultMessage = InspectResult;

/**
 * Typed result for a request fanned out into one single-viewport job per viewport. Enforces the
 * aggregate budgets (captures, image bytes and summed per-job elapsed time) across every child.
 */
export const inspectCombinedResultSchema = z
  .object({
    status: z.enum(INSPECT_JOB_STATUSES),
    /** Wall-clock elapsed time for the whole fan-out. */
    elapsed_ms: z.number().int().min(0).max(MAX_INSPECT_DEADLINE_MS),
    /** Aggregate deadline budget shared by the child jobs. */
    deadline_ms: z.number().int().min(MIN_INSPECT_JOB_DEADLINE_MS).max(MAX_INSPECT_DEADLINE_MS),
    results: boundedArray(inspectResultSchema, MAX_INSPECT_CAPTURES, 1),
    capture_count: z.number().int().min(0).max(MAX_INSPECT_CAPTURES),
    capture_bytes: z.number().int().min(0).max(MAX_INSPECT_IMAGE_BYTES),
    visual_judgment: z.enum(INSPECT_VISUAL_JUDGMENTS),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.elapsed_ms > value.deadline_ms) {
      issue(
        ctx,
        ['elapsed_ms'],
        `Combined elapsed_ms=${value.elapsed_ms} exceeds deadline_ms=${value.deadline_ms}.`,
      );
    }
    const jobIds = new Set<string>();
    const viewportKeys = new Set<string>();
    let totalCaptures = 0;
    let totalBytes = 0;
    let totalWorkerElapsed = 0;
    let maxChildElapsed = 0;
    for (let index = 0; index < value.results.length; index += 1) {
      const result = value.results[index]!;
      if (jobIds.has(result.job_id)) {
        issue(ctx, ['results', index, 'job_id'], `Duplicate child job_id "${result.job_id}".`);
      } else {
        jobIds.add(result.job_id);
      }
      const summary = result.summary;
      const first = value.results[0]!.summary;
      if (!sameInspectProvenance(summary, first) || summary.theme !== first.theme ||
          summary.slide !== first.slide || summary.step_count !== first.step_count) {
        issue(ctx, ['results', index], 'Child jobs must share pinned sources, theme, slide and step count.');
      }
      const key = viewportKey(summary.viewport_width, summary.viewport_height, summary.device_scale_factor);
      if (viewportKeys.has(key)) {
        issue(ctx, ['results', index, 'summary', 'viewport_kind'], `Duplicate child viewport ${key}.`);
      } else {
        viewportKeys.add(key);
      }
      totalCaptures += summary.capture_count;
      totalBytes += summary.capture_bytes;
      totalWorkerElapsed += result.elapsed_ms;
      maxChildElapsed = Math.max(maxChildElapsed, result.elapsed_ms);
    }
    if (totalCaptures !== value.capture_count) {
      issue(ctx, ['capture_count'], `Combined capture_count=${value.capture_count} does not match child total ${totalCaptures}.`);
    }
    if (totalCaptures > MAX_INSPECT_CAPTURES) {
      issue(
        ctx,
        ['capture_count'],
        `Combined fan-out emits ${totalCaptures} captures, exceeding the limit of ${MAX_INSPECT_CAPTURES}.`,
      );
    }
    if (totalBytes !== value.capture_bytes) {
      issue(ctx, ['capture_bytes'], `Combined capture_bytes=${value.capture_bytes} does not match child total ${totalBytes}.`);
    }
    if (totalBytes > MAX_INSPECT_IMAGE_BYTES) {
      issue(
        ctx,
        ['capture_bytes'],
        `Combined images total ${totalBytes} bytes, exceeding the limit of ${MAX_INSPECT_IMAGE_BYTES} bytes.`,
      );
    }
    if (totalWorkerElapsed > value.deadline_ms) {
      issue(
        ctx,
        ['deadline_ms'],
        `Child jobs used ${totalWorkerElapsed}ms, exceeding the aggregate deadline of ${value.deadline_ms}ms.`,
      );
    }
    if (value.elapsed_ms < maxChildElapsed) {
      issue(ctx, ['elapsed_ms'], 'Combined elapsed_ms cannot be less than the slowest child job.');
    }

    const expectedStatus: InspectJobStatus = value.results.every((result) => result.status === 'ok')
      ? 'ok'
      : value.results.some((result) => result.status === 'render_failed')
        ? 'render_failed'
        : 'unavailable';
    if (value.status !== expectedStatus) {
      issue(ctx, ['status'], `Combined status must be "${expectedStatus}" for these child results.`);
    }
    const expectedJudgment = expectedStatus === 'ok' ? 'required' : 'not_available';
    if (value.visual_judgment !== expectedJudgment) {
      issue(ctx, ['visual_judgment'], `Combined visual_judgment must be "${expectedJudgment}".`);
    }
  });
export type InspectCombinedResult = z.infer<typeof inspectCombinedResultSchema>;

/** Alias emphasizing the single-viewport fan-out wire shape. */
export const inspectFanoutResultSchema = inspectCombinedResultSchema;
export type InspectFanoutResult = InspectCombinedResult;

/** Build the sanitized summary fields shared by success and failure results. */
export function buildInspectSummary(input: {
  job_id: string;
  provenance: InspectProvenance;
  status: InspectJobStatus;
  error_code?: InspectErrorCode;
  viewport: InspectViewport;
  theme: InspectTheme;
  slide?: number;
  capture_count: number;
  capture_bytes: number;
  step_count: number;
  elapsed_ms: number;
  diagnostics: InspectDiagnostics;
  comparison?: InspectComparisonResult;
}): InspectSummary {
  const viewport = resolveInspectViewport(input.viewport);
  const hints = input.diagnostics.accessibility_hints;
  return inspectSummarySchema.parse({
    job_id: input.job_id,
    ...inspectProvenanceSchema.parse(input.provenance),
    status: input.status,
    ...(input.error_code !== undefined ? { error_code: input.error_code } : {}),
    visual_judgment: input.status === 'ok' ? 'required' : 'not_available',
    viewport_kind: viewport.kind,
    viewport_width: viewport.width,
    viewport_height: viewport.height,
    device_scale_factor: viewport.device_scale_factor,
    theme: input.theme,
    ...(input.slide !== undefined ? { slide: input.slide } : {}),
    capture_count: input.status === 'ok' ? input.capture_count : 0,
    capture_bytes: input.status === 'ok' ? input.capture_bytes : 0,
    step_count: input.step_count,
    elapsed_ms: input.elapsed_ms,
    diagnostics: {
      entry_count: input.diagnostics.entries.length,
      console_error_count: input.diagnostics.console_error_count,
      page_error_count: input.diagnostics.page_error_count,
      failed_request_count: input.diagnostics.failed_request_count,
      csp_violation_count: input.diagnostics.csp_violation_count,
      visible_text_chars: input.diagnostics.visible_text_chars,
      visible_media: input.diagnostics.visible_media,
      sampled_nodes: input.diagnostics.sampled_nodes,
      truncated: input.diagnostics.truncated,
      interactive_total: input.diagnostics.interactive_total,
      interactive_unnamed: input.diagnostics.interactive_unnamed,
      images_total: input.diagnostics.images_total,
      images_without_alt: input.diagnostics.images_without_alt,
      lang_missing: input.diagnostics.lang_missing,
      accessibility_hint_count: hints.length,
      accessibility_hint_kinds: hints.map((hint) => hint.kind),
      capability_limitations: input.diagnostics.capability_limitations,
    },
    ...(input.comparison !== undefined && input.status === 'ok'
      ? { comparison: summarizeComparison(input.comparison) }
      : {}),
  });
}

/** Queue reply limits: base64 images + diagnostics, then compact JWE expansion, header, IV and tag. */
export const MAX_INSPECTION_RESULT_BYTES = Math.ceil(MAX_INSPECT_IMAGE_BYTES / 3) * 4 + 2 * 1024 * 1024;
export const MAX_INSPECTION_SEALED_RESULT_BYTES = Math.ceil(MAX_INSPECTION_RESULT_BYTES / 3) * 4 + 1024;

/** Node-only digest of the exact offline bundle, distinct from the original source bundle. */
export function hashInspectionFiles(files: Record<string, string>): string {
  const hash = process.getBuiltinModule('crypto').createHash('sha256');
  hash.update('inspection-files\n');
  for (const key of Object.keys(files).sort()) {
    hash.update(JSON.stringify([key, files[key]]));
  }
  return hash.digest('hex');
}

/** Only completed queue entries and our atomic writer's temporary files are sweepable. */
export const INSPECTION_QUEUE_ENTRY = /^(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.(?:job|result)\.json|\.[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.(?:job|result)\.json(?:\.\d+\.[\da-f]{12})?\.tmp)$/i;

/**
 * Node-only queue boundary shared by the two peers. Resolve one component at a time
 * relative to an open directory, never through a replaceable pathname. Linux procfs
 * and Darwin's volume/inode namespace pin the same object while its handle is held.
 * No pathname fallback on platforms/filesystems without stable directory references.
 */
export async function openInspectionQueueDirs(input: string) {
  const { constants, promises: fs } = process.getBuiltinModule('fs');
  const path = process.getBuiltinModule('path');
  if (process.platform !== 'linux' && process.platform !== 'darwin') throw new Error('Unsupported queue filesystem.');
  let absolute = path.resolve(input);
  // macOS system aliases are symlinks; start at their fixed physical locations.
  if (process.platform === 'darwin') absolute = absolute.replace(/^\/(tmp|var)(?=\/)/, '/private/$1');
  if (absolute === '/') throw new Error('Invalid inspection queue root.');
  const handles: import('node:fs/promises').FileHandle[] = [];
  const identities: { name: string; dev: bigint; ino: bigint }[] = [];
  const close = async () => {
    await Promise.all(handles.splice(0).map((handle) => handle.close().catch(() => undefined)));
  };
  const check = async () => {
    for (const { name, dev, ino } of identities) {
      const current = await fs.lstat(name, { bigint: true });
      if (!current.isDirectory() || current.dev !== dev || current.ino !== ino || (current.mode & 0o777n) !== 0o700n) {
        throw new Error('Inspection queue directory changed.');
      }
    }
  };
  const directory = async (name: string, kind: 'ancestor' | 'root' | 'queue') => {
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    let handle;
    try {
      handle = await fs.open(name, flags);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try {
        await fs.mkdir(name, { mode: 0o700 });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
      }
      handle = await fs.open(name, flags);
    }
    handles.push(handle);
    const { dev, ino, uid, mode } = await handle.stat({ bigint: true });
    const anchor = process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : `/.vol/${dev}/${ino}`;
    const pinned = await fs.stat(anchor, { bigint: true });
    if (pinned.dev !== dev || pinned.ino !== ino) throw new Error('Cannot pin inspection queue directory.');
    if (kind !== 'ancestor') {
      if (Number(uid) !== process.geteuid?.() || (kind === 'queue' && (mode & 0o777n) !== 0o700n)) {
        throw new Error('Unsafe inspection queue owner or permissions.');
      }
      if ((mode & 0o777n) !== 0o700n) await handle.chmod(0o700);
      identities.push({ name, dev, ino });
    }
    return anchor;
  };
  try {
    let root = '/';
    const components = absolute.slice(1).split('/');
    for (const [index, part] of components.entries()) {
      root = await directory(path.join(root, part), index === components.length - 1 ? 'root' : 'ancestor');
    }
    const inbox = await directory(`${root}/inbox`, 'queue');
    const processing = await directory(`${root}/processing`, 'queue');
    const outbox = await directory(`${root}/outbox`, 'queue');
    await check();
    return { root, inbox, processing, outbox, check, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Never let a growing queue file turn a successful size check into an unbounded read. */
export async function readInspectionFile(handle: import('node:fs/promises').FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  for (let offset = 0; offset < size;) {
    const read = await handle.read(bytes, offset, size - offset, offset);
    if (!read.bytesRead) throw new Error('Inspection file truncated.');
    offset += read.bytesRead;
  }
  if ((await handle.stat()).size !== size) throw new Error('Inspection file size changed.');
  return bytes;
}

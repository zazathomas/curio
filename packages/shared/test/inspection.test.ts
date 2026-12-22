import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  INSPECTABLE_MIME_TYPES,
  MAX_INSPECT_CAPTURES,
  MAX_INSPECT_DEADLINE_MS,
  MAX_INSPECT_IMAGE_BYTES,
  MAX_INSPECT_RENDER_HTML_BYTES,
  MAX_INSPECT_STEPS,
  MIN_INSPECT_JOB_DEADLINE_MS,
  buildInspectSummary,
  countInspectCaptureOutputs,
  inspectCaptureSchema,
  inspectCombinedResultSchema,
  inspectComparisonResultSchema,
  inspectJobDeadlineMs,
  inspectJobIdSchema,
  inspectJobOptionsForViewport,
  inspectRenderPackageSchema,
  inspectRequestSchema,
  inspectResultSchema,
  hashInspectionFiles,
  inspectSummarySchema,
  inspectErrorSchema,
  resolveInspectViewport,
  type InspectCombinedResult,
  type InspectDiagnostics,
  type InspectRenderPackage,
  type InspectRequest,
  type InspectViewport,
} from '../src/index.js';

const JOB_ID = '11111111-1111-4111-8111-111111111111';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function emptyDiagnostics(overrides: Partial<InspectDiagnostics> = {}): InspectDiagnostics {
  return {
    entries: [],
    console_error_count: 0,
    page_error_count: 0,
    failed_request_count: 0,
    csp_violation_count: 0,
    visible_text_chars: 12,
    visible_media: 0,
    sampled_nodes: 4,
    truncated: false,
    interactive_total: 0,
    interactive_unnamed: 0,
    images_total: 0,
    images_without_alt: 0,
    lang_missing: false,
    accessibility_hints: [],
    capability_limitations: ['storage_disabled', 'ai_disabled', 'connectors_disabled'],
    ...overrides,
  };
}

function captureBytes(label: string): { data_base64: string; byte_length: number } {
  const bytes = Buffer.from(label, 'utf8');
  return { data_base64: bytes.toString('base64'), byte_length: bytes.length };
}

/** A real RGB PNG; uncompressed scanlines exercise the aggregate image budget. */
function png(width: number, height: number, level = 1): Buffer {
  function chunk(type: string, body: Buffer): Buffer {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length);
    out.write(type, 4);
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width * 3 + 1) * height), { level })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG = png(120, 120);
const JPEG = Buffer.from(
  '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAB4AHgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//9k=',
  'base64',
);

function makeCapture(
  id: string,
  kind: 'initial' | 'step' | 'segment' | 'comparison' = 'initial',
  viewport: InspectViewport = 'desktop',
) {
  const size = resolveInspectViewport(viewport);
  const panelWidth = Math.round(size.width * size.device_scale_factor);
  const panelHeight = Math.round(size.height * size.device_scale_factor);
  const width = kind === 'comparison' ? panelWidth * 3 + 12 : panelWidth;
  const height = kind === 'comparison' ? panelHeight + 26 : panelHeight;
  const image = png(width, height);
  return {
    id,
    kind,
    mime: 'image/png',
    data_base64: image.toString('base64'),
    byte_length: image.length,
    width,
    height,
    geometry: {
      viewport_width: size.width,
      viewport_height: size.height,
      content_width: size.width,
      content_height: size.height * 2,
      scroll_x: 0,
      scroll_y: 0,
      device_scale_factor: size.device_scale_factor,
    },
    viewport,
    theme: 'light' as const,
  };
}

function makeSummary(
  request: InspectRequest,
  overrides: Partial<Parameters<typeof buildInspectSummary>[0]> = {},
) {
  return buildInspectSummary({
    job_id: JOB_ID,
    provenance: {
      source_kind: request.source.kind,
      ...(request.source.kind === 'artifact'
        ? { artifact: request.source.artifact, version: request.source.version ?? 3 }
        : {}),
      ...(request.source.kind === 'proposal'
        ? {
            artifact: request.source.artifact,
            proposal_id: request.source.proposal_id,
            proposal_side: request.source.side,
            base_version: 2,
          }
        : {}),
      content_sha256: SHA_A,
      ...(request.compare_version !== undefined
        ? { compare_version: request.compare_version, compare_content_sha256: SHA_B }
        : {}),
    },
    status: 'ok',
    viewport: request.viewports[0] ?? 'desktop',
    theme: request.theme,
    ...(request.slide !== undefined ? { slide: request.slide } : {}),
    capture_count: 1,
    capture_bytes: 16,
    step_count: request.steps.length,
    elapsed_ms: 250,
    diagnostics: emptyDiagnostics(),
    ...overrides,
  });
}

describe('inspect source selection', () => {
  it('accepts a published artifact version, a proposal side, and a standalone draft', () => {
    const version = inspectRequestSchema.parse({
      source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a', version: 3 },
      viewports: ['mobile'],
      theme: 'dark',
      capture: { mode: 'viewport' },
      slide: 2,
      steps: [
        {
          action: 'click',
          locator: { role: 'button', name: 'Play' },
        },
        {
          action: 'fill',
          locator: { label: 'Search' },
          value: 'quarterly',
        },
        { action: 'select', locator: { label: 'Region' }, value: ['EU', 'US'] },
        { action: 'scroll', direction: 'down', amount: 400 },
        { action: 'press', key: 'Enter' },
        { action: 'wait_for', locator: { role: 'heading', name: 'Results' }, state: 'visible', timeout_ms: 1000 },
        { action: 'capture', id: 'after-search' },
      ],
    });
    expect(version.source).toEqual({ kind: 'artifact', artifact: 'quiet-harbor-4f2a', version: 3 });
    expect(version.deadline_ms).toBe(MAX_INSPECT_DEADLINE_MS);
    expect(version.viewports).toEqual(['mobile']);

    const proposal = inspectRequestSchema.parse({
      source: { kind: 'proposal', artifact: 'quiet-harbor-4f2a', proposal_id: 'proposal-7', side: 'base' },
    });
    expect(proposal.source).toMatchObject({ kind: 'proposal', side: 'base' });
    expect(proposal.viewports).toEqual(['desktop', 'mobile']);

    const draft = inspectRequestSchema.parse({
      source: { kind: 'draft', type: 'application/vnd.curio.slides', content: '# One\n\n---\n\n# Two' },
      slide: 2,
    });
    expect(draft.source).toMatchObject({ kind: 'draft' });

    const bundle = inspectRequestSchema.parse({
      source: {
        kind: 'draft',
        type: 'text/html',
        files: { 'index.html': '<!doctype html><h1>Hi</h1>', 'styles.css': 'h1 { color: red; }' },
      },
    });
    expect(bundle.source.kind).toBe('draft');
  });

  it('rejects ambiguous or malformed sources before execution', () => {
    // Both content and files, including an empty-string content field alongside files.
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'draft', type: 'text/html', content: '<h1>x</h1>', files: { 'index.html': '<h1>x</h1>' } },
      }).success,
    ).toBe(false);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'draft', type: 'text/html', content: '', files: { 'index.html': '<h1>x</h1>' } },
      }).success,
    ).toBe(false);
    // Draft types are restricted to the explicit inspection allowlist.
    expect(INSPECTABLE_MIME_TYPES).toContain('text/html');
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'draft', type: 'application/pdf', content: '%PDF' },
      }).success,
    ).toBe(false);
    // Neither content nor files.
    expect(
      inspectRequestSchema.safeParse({ source: { kind: 'draft', type: 'text/markdown' } }).success,
    ).toBe(false);
    // Empty content is not a source.
    expect(
      inspectRequestSchema.safeParse({ source: { kind: 'draft', type: 'text/markdown', content: '' } }).success,
    ).toBe(false);
    // Multi-file drafts are bundle-capable types only and need their entrypoint.
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'draft', type: 'text/markdown', files: { 'index.html': 'x' } },
      }).success,
    ).toBe(false);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'draft', type: 'text/html', files: { 'styles.css': 'body{}' } },
      }).success,
    ).toBe(false);
    // Unsafe bundle paths fail closed.
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'draft', type: 'text/html', files: { 'index.html': 'x', '../escape.js': 'bad' } },
      }).success,
    ).toBe(false);
    // Mixing source fields is rejected by the strict discriminated union.
    expect(
      inspectRequestSchema.safeParse({
        source: {
          kind: 'artifact',
          artifact: 'quiet-harbor-4f2a',
          proposal_id: 'proposal-7',
          content: '<h1>x</h1>',
        },
      }).success,
    ).toBe(false);
    // A source cannot be omitted, and legacy single-viewport requests are not ambiguous inputs.
    expect(inspectRequestSchema.safeParse({ viewports: ['desktop'] }).success).toBe(false);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        viewport: 'desktop',
      }).success,
    ).toBe(false);
  });

  it('only allows compare_version for published artifact pairs', () => {
    const pair = inspectRequestSchema.parse({
      source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a', version: 4 },
      compare_version: 2,
      comparison: { pixel_threshold: 0.05, max_diff_ratio: 0.02, ignore_antialiasing: false },
    });
    expect(pair.compare_version).toBe(2);
    expect(pair.comparison?.pixel_threshold).toBe(0.05);

    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'proposal', artifact: 'quiet-harbor-4f2a', proposal_id: 'p1', side: 'staged' },
        compare_version: 2,
      }).success,
    ).toBe(false);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'draft', type: 'text/markdown', content: '# Draft' },
        compare_version: 2,
      }).success,
    ).toBe(false);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a', version: 3 },
        compare_version: 3,
      }).success,
    ).toBe(false);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        comparison: { max_diff_ratio: 0.5 },
      }).success,
    ).toBe(false);
  });

  it('rejects slide selection on non-slide drafts', () => {
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'draft', type: 'text/markdown', content: '# Not slides' },
        slide: 1,
      }).success,
    ).toBe(false);
  });
});

describe('inspect limits and locator safety', () => {
  it('bounds steps, captures (including comparison composites), deadlines and payloads', () => {
    const click = { action: 'click', locator: { role: 'button', name: 'Go' } };
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        steps: Array.from({ length: MAX_INSPECT_STEPS + 1 }, () => click),
      }).success,
    ).toBe(false);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        steps: Array.from({ length: MAX_INSPECT_STEPS }, () => click),
      }).success,
    ).toBe(true);

    // One initial capture + three explicit captures = 4 (allowed for one viewport).
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        viewports: ['desktop'],
        steps: [
          { action: 'capture', id: 'c1' },
          { action: 'capture', id: 'c2' },
          { action: 'capture', id: 'c3' },
        ],
      }).success,
    ).toBe(true);
    // Default desktop + mobile fans out: 2 initial + 2*2 explicit = 6 (rejected).
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        steps: [
          { action: 'capture', id: 'c1' },
          { action: 'capture', id: 'c2' },
        ],
      }).success,
    ).toBe(false);
    // One explicit capture across desktop + mobile = 2 initial + 2 = 4 (allowed).
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        steps: [{ action: 'capture', id: 'both' }],
      }).success,
    ).toBe(true);
    // One initial + four explicit = 5 (rejected).
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        viewports: ['desktop'],
        steps: [
          { action: 'capture', id: 'c1' },
          { action: 'capture', id: 'c2' },
          { action: 'capture', id: 'c3' },
          { action: 'capture', id: 'c4' },
        ],
      }).success,
    ).toBe(false);
    // Comparison composite counts too: initial + composite + 3 explicit = 5.
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        viewports: ['desktop'],
        compare_version: 2,
        steps: [
          { action: 'capture', id: 'c1' },
          { action: 'capture', id: 'c2' },
          { action: 'capture', id: 'c3' },
        ],
      }).success,
    ).toBe(false);
    // Default pair + comparison uses 2 initial + 2 composites = 4 (no extra capture steps).
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        compare_version: 2,
      }).success,
    ).toBe(true);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        compare_version: 2,
        steps: [{ action: 'capture' }],
      }).success,
    ).toBe(false);
    // Segmented base capture emits one capture per segment and fans out per viewport.
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        viewports: ['desktop'],
        capture: { mode: 'segmented', segments: 4 },
        steps: [{ action: 'capture' }],
      }).success,
    ).toBe(false);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        viewports: ['desktop'],
        capture: { mode: 'segmented', segments: 3 },
      }).success,
    ).toBe(true);
    // 2 segments x 2 default viewports = 4 captures (allowed).
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        capture: { mode: 'segmented', segments: 2 },
      }).success,
    ).toBe(true);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        viewports: ['desktop'],
        capture: { mode: 'viewport', segments: 2 },
      }).success,
    ).toBe(false);
    // Duplicate viewports would double-count work and are ambiguous.
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        viewports: ['desktop', 'desktop'],
      }).success,
    ).toBe(false);

    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        deadline_ms: MAX_INSPECT_DEADLINE_MS + 1,
      }).success,
    ).toBe(false);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        deadline_ms: 1000,
        steps: [
          { action: 'wait_for', timeout_ms: 600 },
          { action: 'wait_for', timeout_ms: 600 },
        ],
      }).success,
    ).toBe(false);
    // Aggregate wait budgets across the default desktop + mobile fan-out: 600ms x 2 > 1000ms.
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        deadline_ms: 1000,
        steps: [{ action: 'wait_for', timeout_ms: 600 }],
      }).success,
    ).toBe(false);
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        viewports: ['desktop'],
        deadline_ms: 1000,
        steps: [{ action: 'wait_for', timeout_ms: 600 }],
      }).success,
    ).toBe(true);
    // Too little deadline to fund one minimum-budget job per viewport.
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        viewports: ['desktop', 'mobile'],
        deadline_ms: MIN_INSPECT_JOB_DEADLINE_MS * 2 - 1,
      }).success,
    ).toBe(false);
    // Duplicate explicit capture ids.
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        viewports: ['desktop'],
        steps: [
          { action: 'capture', id: 'same' },
          { action: 'capture', id: 'same' },
        ],
      }).success,
    ).toBe(false);
    // Oversized fill value.
    expect(
      inspectRequestSchema.safeParse({
        source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
        steps: [{ action: 'fill', locator: { label: 'Notes' }, value: 'x'.repeat(4001) }],
      }).success,
    ).toBe(false);
    expect(MAX_INSPECT_CAPTURES).toBe(4);
  });

  it('rejects unsafe locators, unsupported actions and arbitrary fields', () => {
    const base = { kind: 'artifact', artifact: 'quiet-harbor-4f2a' } as const;
    const badSteps = [
      // CSS/XPath/script selectors are not part of the locator contract.
      { action: 'click', locator: { selector: '#submit' } },
      { action: 'click', locator: { role: 'button', name: 'Go', selector: '#go' } },
      // Role without name or name without role.
      { action: 'click', locator: { role: 'button' } },
      { action: 'click', locator: { name: 'Go' } },
      // Both locator modes at once is ambiguous.
      { action: 'click', locator: { role: 'button', name: 'Go', label: 'Go' } },
      { action: 'click', locator: { label: 'Go', css: 'button' } },
      // Arbitrary script evaluation or navigation.
      { action: 'evaluate', script: 'document.body.innerHTML' },
      { action: 'click', locator: { label: 'Go' }, script: 'alert(1)' },
      { action: 'press', key: 'Meta+Shift+Esc' },
      { action: 'wait_for', locator: { label: 'Done' }, state: 'visible', timeout_ms: 1000, script: 'x' },
      { action: 'capture', url: 'https://evil.example/' },
      { action: 'fill', locator: { label: 'Notes' }, value: 'hello\u0000world' },
      { action: 'scroll', direction: 'down', amount: 0 },
      { action: 'scroll', direction: 'diagonal' },
    ];
    for (const step of badSteps) {
      expect(
        inspectRequestSchema.safeParse({ source: base, steps: [step] }).success,
        JSON.stringify(step),
      ).toBe(false);
    }

    // Viewport and theme are bounded enums/custom sizes only.
    expect(
      inspectRequestSchema.safeParse({ source: base, viewports: ['tablet'] }).success,
    ).toBe(false);
    expect(
      inspectRequestSchema.safeParse({ source: base, viewports: [{ width: 100, height: 800 }] }).success,
    ).toBe(false);
    expect(
      inspectRequestSchema.safeParse({ source: base, theme: 'auto' }).success,
    ).toBe(false);
  });

  it('resolves named viewport defaults and counts outputs consistently', () => {
    expect(resolveInspectViewport('desktop')).toEqual({
      width: 1280,
      height: 800,
      device_scale_factor: 1,
      kind: 'desktop',
    });
    expect(resolveInspectViewport('mobile')).toEqual({
      width: 390,
      height: 844,
      device_scale_factor: 1,
      kind: 'mobile',
    });
    expect(countInspectCaptureOutputs({ capture: { mode: 'viewport' }, steps: [] })).toBe(1);
    expect(
      countInspectCaptureOutputs({
        capture: { mode: 'segmented', segments: 2 },
        steps: [{ action: 'capture' }],
        compare: true,
      }),
    ).toBe(4);
    expect(
      countInspectCaptureOutputs({
        capture: { mode: 'viewport' },
        steps: [],
        viewportCount: 2,
      }),
    ).toBe(2);
    expect(inspectJobDeadlineMs({ deadline_ms: 20_000, viewports: ['desktop', 'mobile'] })).toBe(10_000);

    // Fan-out keeps the existing single-viewport job/package contract per viewport.
    const fannedRequest = inspectRequestSchema.parse({
      source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a' },
      deadline_ms: 20_000,
    });
    const desktop = inspectJobOptionsForViewport(fannedRequest, 'desktop');
    const mobile = inspectJobOptionsForViewport(fannedRequest, 'mobile');
    expect(desktop.viewport).toBe('desktop');
    expect(mobile.viewport).toBe('mobile');
    expect(desktop.deadline_ms).toBe(10_000);
    expect(mobile.deadline_ms).toBe(10_000);
  });
});

describe('offline render packages and results', () => {
  const request = inspectRequestSchema.parse({
    source: { kind: 'artifact', artifact: 'quiet-harbor-4f2a', version: 4 },
    compare_version: 2,
  });

  it('aborts oversized request and worker collections before reading any members', () => {
    const invalid = Array(100_000).fill(null);
    let reads = 0;
    Object.defineProperty(invalid, 0, { get() { reads++; return null; } });
    const snapshot = { type: 'text/html', content: '<p>hello</p>', provenance: { source_kind: 'draft', content_sha256: SHA_A } };
    for (const result of [
      inspectRequestSchema.safeParse({ source: request.source, viewports: invalid }),
      inspectRequestSchema.safeParse({ source: request.source, steps: invalid }),
      inspectRenderPackageSchema.safeParse({ job_id: JOB_ID, source: snapshot, options: { steps: invalid } }),
    ]) {
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues).toHaveLength(1);
    }
    expect(reads).toBe(0);
  });

  it('bounds both rendered snapshots by UTF-8 bytes, including the exact boundary', () => {
    const html = '界'.repeat(Math.floor(MAX_INSPECT_RENDER_HTML_BYTES / 3)) + 'x'.repeat(MAX_INSPECT_RENDER_HTML_BYTES % 3);
    expect(Buffer.byteLength(html)).toBe(MAX_INSPECT_RENDER_HTML_BYTES);
    const snapshot = (version: number, rendered_html: string) => ({
      provenance: { source_kind: 'artifact', artifact: 'quiet-harbor-4f2a', version, content_sha256: SHA_A },
      type: 'text/html', rendered_html,
    });
    const pkg = { job_id: JOB_ID, options: {}, source: snapshot(4, html), compare_source: snapshot(2, html) };
    expect(inspectRenderPackageSchema.safeParse(pkg).success).toBe(true);
    for (const side of ['source', 'compare_source'] as const) {
      const result = inspectRenderPackageSchema.safeParse({ ...pkg, [side]: { ...pkg[side], rendered_html: html + 'x' } });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0]?.path).toEqual([side, 'rendered_html']);
    }
  });

  it('preflights physical dimensions, pixel totals and replay delays on requests and worker packages', () => {
    const artifact = 'quiet-harbor-4f2a';
    const source = { kind: 'artifact', artifact, version: 4 };
    const snapshot = (version: number) => ({
      provenance: { source_kind: 'artifact', artifact, version, content_sha256: SHA_A },
      type: 'text/html', content: '<p>Ready</p>',
    });
    function check(expected: boolean, viewport: InspectViewport, options: object, compare = false) {
      expect(inspectRequestSchema.safeParse({
        source, viewports: [viewport], ...options, ...(compare ? { compare_version: 2 } : {}),
      }).success).toBe(expected);
      expect(inspectRenderPackageSchema.safeParse({
        job_id: JOB_ID, source: snapshot(4), options: { viewport, ...options },
        ...(compare ? { compare_source: snapshot(2) } : {}),
      }).success).toBe(expected);
    }
    const extra = { steps: [{ action: 'capture' }] };
    check(false, { width: 3840, height: 12000, device_scale_factor: 3 }, {});
    check(false, { width: 240, height: 8100, device_scale_factor: 2 }, {});
    check(false, { width: 3840, height: 12000 }, extra);
    check(true, { width: 3200, height: 9999 }, extra);
    check(false, { width: 3200, height: 10001 }, { capture: { mode: 'segmented', segments: 2 } });
    check(false, { width: 3000, height: 300, device_scale_factor: 2 }, {}, true);
    check(false, { width: 3200, height: 5000 }, {}, true); // composite labels and gaps exceed 64 MP
    const wait = (timeout_ms: number) => ({ deadline_ms: 10000, steps: [{ action: 'wait_for', timeout_ms }] });
    check(true, 'desktop', wait(6000));
    check(false, 'desktop', wait(6000), true);
    check(true, 'desktop', wait(3000), true);
    expect(inspectRequestSchema.safeParse({ source, compare_version: 2, ...wait(3000) }).success).toBe(false);
    expect(inspectRequestSchema.safeParse({ source, compare_version: 2, ...wait(2000) }).success).toBe(true);
  });

  it('accepts a pinned render package with one exact snapshot per side', () => {
    const pkg: InspectRenderPackage = inspectRenderPackageSchema.parse({
      job_id: JOB_ID,
      source: {
        provenance: {
          source_kind: 'artifact',
          artifact: 'quiet-harbor-4f2a',
          version: 4,
          content_sha256: SHA_A,
        },
        type: 'text/html',
        title: 'Quarterly report',
        rendered_html: '<!doctype html><h1>Quarterly report</h1>',
        assets: {
          'logo.png': {
            mime: 'image/png',
            ...captureBytes('asset'),
          },
        },
      },
      compare_source: {
        provenance: {
          source_kind: 'artifact',
          artifact: 'quiet-harbor-4f2a',
          version: 2,
          content_sha256: SHA_B,
        },
        type: 'text/html',
        rendered_html: '<!doctype html><h1>Previous</h1>',
      },
      options: {
        viewport: { width: 1024, height: 768, device_scale_factor: 2 },
        theme: 'dark',
        capture: { mode: 'viewport', format: 'png' },
        diagnostics: true,
        steps: [{ action: 'click', locator: { role: 'link', name: 'Details' } }],
        deadline_ms: 10_000,
        comparison: { pixel_threshold: 0.1, max_diff_ratio: 0.01, ignore_antialiasing: true },
      },
    });
    expect(pkg.compare_source?.provenance.version).toBe(2);
    expect(pkg.source.provenance.content_sha256).toBe(SHA_A);

    const proposalSnapshot = inspectRenderPackageSchema.parse({
      job_id: JOB_ID,
      source: {
        provenance: {
          source_kind: 'proposal',
          artifact: 'quiet-harbor-4f2a',
          proposal_id: 'proposal-7',
          proposal_side: 'staged',
          base_version: 4,
          content_sha256: SHA_A,
        },
        type: 'text/markdown',
        content: '# Staged proposal',
      },
      options: {
        viewport: 'desktop',
        theme: 'light',
        capture: { mode: 'viewport', format: 'png' },
        diagnostics: true,
        steps: [],
        deadline_ms: MAX_INSPECT_DEADLINE_MS,
      },
    });
    expect(proposalSnapshot.source.provenance.source_kind).toBe('proposal');

    const draftPackage = inspectRenderPackageSchema.parse({
      job_id: JOB_ID,
      source: {
        provenance: {
          source_kind: 'draft',
          content_sha256: SHA_A,
        },
        type: 'text/html',
        files: { 'index.html': '<h1>draft</h1>' },
      },
      options: {
        viewport: 'mobile',
        theme: 'light',
        capture: { mode: 'full_page', format: 'jpeg' },
        diagnostics: false,
        steps: [],
        deadline_ms: 5_000,
      },
    });
    expect(draftPackage.source.files).toEqual({ 'index.html': '<h1>draft</h1>' });
  });

  it('rejects ambiguous snapshots, path traversal, bad job ids and oversized/unsafe packages', () => {
    const snapshot = {
      provenance: { source_kind: 'artifact', artifact: 'quiet-harbor-4f2a', version: 4, content_sha256: SHA_A },
      type: 'text/html',
      rendered_html: '<h1>ok</h1>',
    };
    const options = {
      viewport: 'desktop',
      theme: 'light',
      capture: { mode: 'viewport', format: 'png' },
      diagnostics: true,
      steps: [],
      deadline_ms: 5_000,
    };

    // Invalid job id.
    expect(inspectRenderPackageSchema.safeParse({ job_id: 'not-a-job', source: snapshot, options }).success).toBe(false);
    expect(inspectJobIdSchema.safeParse(JOB_ID).success).toBe(true);

    // Both rendered_html and content is ambiguous.
    expect(
      inspectRenderPackageSchema.safeParse({
        job_id: JOB_ID,
        source: { ...snapshot, content: '<h1>also</h1>' },
        options,
      }).success,
    ).toBe(false);

    // Unsafe asset path and mismatched base64 length.
    expect(
      inspectRenderPackageSchema.safeParse({
        job_id: JOB_ID,
        source: {
          ...snapshot,
          assets: { '../secret.txt': { mime: 'image/png', ...captureBytes('x') } },
        },
        options,
      }).success,
    ).toBe(false);
    expect(
      inspectRenderPackageSchema.safeParse({
        job_id: JOB_ID,
        source: {
          ...snapshot,
          assets: { 'logo.png': { mime: 'image/png', data_base64: 'AQ==', byte_length: 99 } },
        },
        options,
      }).success,
    ).toBe(false);

    // Compare source must belong to the same artifact and differ in version.
    expect(
      inspectRenderPackageSchema.safeParse({
        job_id: JOB_ID,
        source: snapshot,
        compare_source: {
          provenance: { source_kind: 'artifact', artifact: 'other-slug', version: 2, content_sha256: SHA_B },
          type: 'text/html',
          rendered_html: '<h1>old</h1>',
        },
        options,
      }).success,
    ).toBe(false);
    expect(
      inspectRenderPackageSchema.safeParse({
        job_id: JOB_ID,
        source: snapshot,
        compare_source: { ...snapshot, rendered_html: '<h1>same version</h1>' },
        options,
      }).success,
    ).toBe(false);

    // Prose is not an allowed source kind for a package snapshot, and draft snapshots cannot claim an artifact.
    expect(
      inspectRenderPackageSchema.safeParse({
        job_id: JOB_ID,
        source: {
          provenance: { source_kind: 'draft', artifact: 'quiet-harbor-4f2a', content_sha256: SHA_A },
          type: 'text/markdown',
          content: '# x',
        },
        options,
      }).success,
    ).toBe(false);

    // Comparison thresholds without a compare snapshot.
    expect(
      inspectRenderPackageSchema.safeParse({
        job_id: JOB_ID,
        source: snapshot,
        options: { ...options, comparison: { pixel_threshold: 0.1 } },
      }).success,
    ).toBe(false);

    // Slide selection only on slide decks.
    expect(
      inspectRenderPackageSchema.safeParse({
        job_id: JOB_ID,
        source: snapshot,
        options: { ...options, slide: 2 },
      }).success,
    ).toBe(false);

    // Unresolved provenance without exact version fails closed.
    expect(
      inspectRenderPackageSchema.safeParse({
        job_id: JOB_ID,
        source: {
          provenance: { source_kind: 'artifact', artifact: 'quiet-harbor-4f2a', content_sha256: SHA_A },
          type: 'text/html',
          rendered_html: '<h1>ok</h1>',
        },
        options,
      }).success,
    ).toBe(false);
  });

  it('checks PNG and JPEG envelopes and dimensions independently of byte_length', () => {
    const capture = makeCapture('main', 'initial', { width: 240, height: 240, device_scale_factor: 0.5 });
    const withBytes = (bytes: Buffer) => ({ ...capture, data_base64: bytes.toString('base64'), byte_length: bytes.length });
    expect(inspectCaptureSchema.safeParse(capture).success).toBe(true);
    expect(inspectCaptureSchema.safeParse({ ...withBytes(JPEG), mime: 'image/jpeg' }).success).toBe(true);
    for (const invalid of [
      { ...withBytes(png(1, 1)), width: 1, height: 1 },
      { ...withBytes(png(120, 240)), height: 240, kind: 'segment' },
      { ...capture, kind: 'comparison' },
      withBytes(Buffer.from('image:main')), withBytes(PNG.subarray(0, -1)), withBytes(JPEG),
      { ...capture, width: 2 }, { ...withBytes(JPEG), mime: 'image/jpeg', height: 2 },
    ]) expect(inspectCaptureSchema.safeParse(invalid).success).toBe(false);
  });

  it('derives changed from measured pixels, not source equality', () => {
    const metrics = {
      base_version: 4, compare_version: 2, base_content_sha256: SHA_A, compare_content_sha256: SHA_A,
      pixel_diff_count: 1, total_pixels: 3, diff_ratio: 0.333333, changed: true, thresholds: { max_diff_ratio: 0.25 },
    };
    expect(inspectComparisonResultSchema.safeParse(metrics).success).toBe(true);
    const different = { ...metrics, compare_content_sha256: SHA_B, total_pixels: 4, diff_ratio: 0.25, changed: false };
    expect(inspectComparisonResultSchema.safeParse(different).success).toBe(true);
    for (const change of [
      { changed: true }, { diff_ratio: 0 }, { pixel_diff_count: 0 }, { pixel_diff_count: 5 },
      { pixel_diff_count: 4, diff_ratio: 1, changed: false },
    ]) expect(inspectComparisonResultSchema.safeParse({ ...different, ...change }).success).toBe(false);
  });

  it('accepts a successful result and rejects malformed or oversized image combinations', () => {
    const captures = [makeCapture('main'), makeCapture('diff', 'comparison')];
    const result = inspectResultSchema.parse({
      status: 'ok',
      job_id: JOB_ID,
      elapsed_ms: 250,
      provenance: {
        source_kind: 'artifact',
        artifact: 'quiet-harbor-4f2a',
        version: 4,
        content_sha256: SHA_A,
        compare_version: 2,
        compare_content_sha256: SHA_B,
      },
      captures,
      diagnostics: emptyDiagnostics({
        entries: [
          { category: 'console', severity: 'error', message: 'ReferenceError: x is not defined' },
        ],
        accessibility_hints: [{ kind: 'missing_alt', severity: 'warning', count: 1, target: 'img' }],
      }),
      comparison: {
        base_version: 4,
        compare_version: 2,
        base_content_sha256: SHA_A,
        compare_content_sha256: SHA_B,
        pixel_diff_count: 100,
        total_pixels: 1_024_000,
        diff_ratio: 100 / 1_024_000,
        changed: false,
        thresholds: { pixel_threshold: 0.1, max_diff_ratio: 0.01, ignore_antialiasing: true },
      },
      visual_judgment: 'required',
      summary: makeSummary(request, {
        capture_count: 2,
        capture_bytes: captures.reduce((sum, capture) => sum + capture.byte_length, 0),
        comparison: {
          base_version: 4,
          compare_version: 2,
          base_content_sha256: SHA_A,
          compare_content_sha256: SHA_B,
          pixel_diff_count: 100,
          total_pixels: 1_024_000,
          diff_ratio: 100 / 1_024_000,
          changed: false,
          thresholds: { pixel_threshold: 0.1, max_diff_ratio: 0.01, ignore_antialiasing: true },
        },
      }),
    });
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.captures).toHaveLength(2);
      expect(result.summary.capture_count).toBe(2);
      for (const viewport of ['desktop', { width: 640, height: 400, device_scale_factor: 2 }] as const) {
        const pair = [makeCapture('main', 'initial', viewport), makeCapture('diff', 'comparison', viewport)];
        const summary = makeSummary(request, { viewport, comparison: result.comparison!, capture_count: 2, capture_bytes: result.summary.capture_bytes });
        const valid = { ...result, captures: pair, summary };
        expect(inspectResultSchema.safeParse(valid).success).toBe(true);
        const total_pixels = viewport === 'desktop' ? 1_000_000_000 : viewport.width * viewport.height;
        const metrics = { total_pixels, diff_ratio: 100 / total_pixels, changed: false };
        const forged = { ...summary, comparison: { ...summary.comparison, ...metrics } };
        expect(inspectSummarySchema.safeParse(forged).success).toBe(false);
        expect(inspectResultSchema.safeParse({
          ...valid, comparison: { ...result.comparison, ...metrics }, summary: forged,
        }).success).toBe(false);
      }
      for (const mutation of [
        { version: 7 }, { artifact: 'other-slug' }, { compare_version: 3 }, { compare_content_sha256: SHA_A },
        { viewport_kind: 'custom' }, { theme: 'dark' }, { slide: 1 }, { rendered_sha256: SHA_B },
        { comparison: { ...result.summary.comparison, changed: true } },
      ]) {
        expect(inspectResultSchema.safeParse({ ...result, summary: { ...result.summary, ...mutation } }).success).toBe(false);
      }
    }

    // Base64/byte_length mismatch.
    const badCapture = { ...makeCapture('bad'), byte_length: 999 };
    expect(
      inspectResultSchema.safeParse({
        status: 'ok',
        job_id: JOB_ID,
        elapsed_ms: 250,
        provenance: { source_kind: 'draft', content_sha256: SHA_A },
        captures: [badCapture],
        diagnostics: emptyDiagnostics(),
        visual_judgment: 'required',
        summary: makeSummary(
          inspectRequestSchema.parse({ source: { kind: 'draft', type: 'text/markdown', content: '# x' } }),
          { capture_count: 1, capture_bytes: 999 },
        ),
      }).success,
    ).toBe(false);

    // Aggregate image bytes over 4 MiB fail closed even when each image is individually bounded.
    const bigBytes = png(1280, 800, 0);
    const bigB64 = bigBytes.toString('base64');
    const bigCapture = (id: string) => ({
      ...makeCapture(id),
      data_base64: bigB64,
      byte_length: bigBytes.length,
    });
    expect(MAX_INSPECT_IMAGE_BYTES).toBe(4 * 1024 * 1024);
    const draftRequest = inspectRequestSchema.parse({
      source: { kind: 'draft', type: 'text/markdown', content: '# x' },
      steps: [{ action: 'capture', id: 'second' }],
    });
    const oversizedSummary = {
      ...makeSummary(draftRequest, { capture_count: 2, capture_bytes: 32 }),
      capture_bytes: bigBytes.length * 2,
    };
    expect(
      inspectResultSchema.safeParse({
        status: 'ok',
        job_id: JOB_ID,
        elapsed_ms: 250,
        provenance: { source_kind: 'draft', content_sha256: SHA_A },
        captures: [bigCapture('one'), bigCapture('two')],
        diagnostics: emptyDiagnostics(),
        visual_judgment: 'required',
        summary: oversizedSummary,
      }).success,
    ).toBe(false);

    // More than four captures, inconsistent summary, and failed results that retain images all fail.
    const plainRequest = inspectRequestSchema.parse({
      source: { kind: 'draft', type: 'text/markdown', content: '# x' },
    });
    const validFailure = {
      status: 'render_failed' as const,
      job_id: JOB_ID,
      elapsed_ms: 250,
      error: {
        code: 'render_failed' as const,
        category: 'render' as const,
        message: 'Chromium could not render the document.',
        details: { reason: 'invalid_payload' as const, limit_ms: MAX_INSPECT_DEADLINE_MS },
      },
      visual_judgment: 'not_available' as const,
      summary: makeSummary(plainRequest, {
        status: 'render_failed',
        error_code: 'render_failed',
        capture_count: 0,
        capture_bytes: 0,
      }),
    };
    expect(inspectResultSchema.safeParse(validFailure).success).toBe(true);
    for (const [code, expected, wrong] of [
      ['isolation_unavailable', 'unavailable', 'render_failed'], ['render_failed', 'render_failed', 'unavailable'],
    ] as const) {
      const failure = {
        ...validFailure, status: expected, error: { ...validFailure.error, code, category: expected === 'unavailable' ? 'unavailable' : 'render' },
        summary: { ...validFailure.summary, error_code: code, status: expected },
      };
      expect(inspectResultSchema.safeParse(failure).success).toBe(true);
      const summary = { ...failure.summary, status: wrong };
      expect(inspectSummarySchema.safeParse(summary).success).toBe(false);
      expect(inspectResultSchema.safeParse({ ...failure, status: wrong, summary }).success).toBe(false);
    }
    const proposal = {
      source_kind: 'proposal' as const, artifact: 'quiet-harbor-4f2a', proposal_id: 'p1',
      proposal_side: 'base' as const, base_version: 4, content_sha256: SHA_A,
    };
    const failure = { ...validFailure, provenance: proposal, summary: { ...validFailure.summary, ...proposal } };
    expect(inspectResultSchema.safeParse(failure).success).toBe(true);
    for (const mutation of [{ proposal_side: 'staged' }, { proposal_id: 'p2' }, { base_version: 5 }]) {
      expect(inspectResultSchema.safeParse({ ...failure, summary: { ...failure.summary, ...mutation } }).success).toBe(false);
    }
    expect(
      inspectResultSchema.safeParse({
        ...validFailure,
        status: 'unavailable',
      }).success,
    ).toBe(false);
    expect(
      inspectResultSchema.safeParse({
        status: 'unavailable',
        job_id: JOB_ID,
        elapsed_ms: 250,
        error: {
          code: 'isolation_unavailable',
          category: 'unavailable',
          message: 'The inspection worker is not configured with network isolation.',
          retryable: true,
          details: { reason: 'isolation' },
        },
        visual_judgment: 'not_available',
        summary: makeSummary(plainRequest, {
          status: 'unavailable',
          error_code: 'isolation_unavailable',
          capture_count: 0,
          capture_bytes: 0,
        }),
      }).success,
    ).toBe(true);

    // Error schema bounds text and rejects free-form details.
    expect(
      inspectErrorSchema.safeParse({
        code: 'render_failed',
        category: 'render',
        message: 'x'.repeat(501),
      }).success,
    ).toBe(false);
    expect(
      inspectErrorSchema.safeParse({
        code: 'render_failed',
        category: 'render',
        message: 'failed',
        details: { selector: '#x' },
      }).success,
    ).toBe(false);
  });
});

describe('combined multi-viewport results', () => {
  function makeChild(
    jobId: string,
    viewport: InspectViewport,
    elapsed_ms: number,
    captureCount: 1 | 2 = 1,
  ) {
    const childRequest = inspectRequestSchema.parse({
      source: { kind: 'draft', type: 'text/markdown', content: '# x' },
      viewports: [viewport],
      ...(captureCount === 2 ? { steps: [{ action: 'capture', id: 'extra' }] } : {}),
    });
    const captures = [makeCapture('main', 'initial', viewport)];
    if (captureCount === 2) captures.push(makeCapture('extra', 'step', viewport));
    const captureBytesTotal = captures.reduce((sum, capture) => sum + capture.byte_length, 0);
    return inspectResultSchema.parse({
      status: 'ok',
      job_id: jobId,
      elapsed_ms,
      provenance: { source_kind: 'draft', content_sha256: SHA_A },
      captures,
      diagnostics: emptyDiagnostics(),
      visual_judgment: 'required',
      summary: makeSummary(childRequest, {
        job_id: jobId,
        elapsed_ms,
        capture_count: captureCount,
        capture_bytes: captureBytesTotal,
      }),
    });
  }

  const DESKTOP_ID = '22222222-2222-4222-8222-222222222222';
  const MOBILE_ID = '33333333-3333-4333-8333-333333333333';
  const TABLET_ID = '44444444-4444-4444-8444-444444444444';

  it('round-trips distinct densities while rejecting identical resolved viewports', () => {
    const viewports = [1, 2].map((device_scale_factor) => ({ width: 800, height: 600, device_scale_factor }));
    const source = { kind: 'draft', type: 'text/markdown', content: '# x' };
    const request = inspectRequestSchema.parse({ source, viewports });
    const results = request.viewports.map((viewport, index) => {
      const job = inspectRenderPackageSchema.parse({
        job_id: index ? MOBILE_ID : DESKTOP_ID,
        source: { type: source.type, content: source.content, provenance: { source_kind: 'draft', content_sha256: SHA_A } },
        options: inspectJobOptionsForViewport(request, viewport),
      });
      return makeChild(job.job_id, job.options.viewport, 50);
    });
    const combined = inspectCombinedResultSchema.parse({
      status: 'ok', elapsed_ms: 100, deadline_ms: request.deadline_ms, results,
      capture_count: 2, capture_bytes: results.reduce((sum, child) => sum + child.summary.capture_bytes, 0), visual_judgment: 'required',
    });
    expect(combined.results.map((child) => child.summary.device_scale_factor)).toEqual([1, 2]);
    const duplicate = { width: 800, height: 600 };
    expect(inspectRequestSchema.safeParse({ source, viewports: [viewports[0], duplicate] }).success).toBe(false);
    expect(inspectCombinedResultSchema.safeParse({
      ...combined, capture_bytes: 2 * results[0]!.summary.capture_bytes, results: [results[0], makeChild(MOBILE_ID, duplicate, 50)],
    }).success).toBe(false);
  });

  it('accepts a desktop + mobile fan-out and validates aggregate budgets', () => {
    const desktop = makeChild(DESKTOP_ID, 'desktop', 4000);
    const mobile = makeChild(MOBILE_ID, 'mobile', 5000);
    const captureBytesTotal = desktop.summary.capture_bytes + mobile.summary.capture_bytes;
    const combined: InspectCombinedResult = inspectCombinedResultSchema.parse({
      status: 'ok',
      elapsed_ms: 5500,
      deadline_ms: 20_000,
      results: [desktop, mobile],
      capture_count: 2,
      capture_bytes: captureBytesTotal,
      visual_judgment: 'required',
    });
    expect(combined.results).toHaveLength(2);
    expect(combined.capture_count).toBe(2);
    for (const mutation of [{ content_sha256: SHA_B }, { rendered_sha256: SHA_B }]) {
      const other = inspectResultSchema.parse({
        ...mobile, provenance: { ...mobile.provenance, ...mutation }, summary: { ...mobile.summary, ...mutation },
      });
      expect(inspectCombinedResultSchema.safeParse({ ...combined, results: [desktop, other] }).success).toBe(false);
    }

    const published = (child: typeof desktop, version: number) => {
      const pin = { source_kind: 'artifact', artifact: 'quiet-harbor-4f2a', version };
      return inspectResultSchema.parse({
        ...child, provenance: { ...child.provenance, ...pin }, summary: { ...child.summary, ...pin },
      });
    };
    expect(inspectCombinedResultSchema.safeParse({
      ...combined, results: [published(desktop, 4), published(mobile, 7)],
    }).success).toBe(false);

    // Aggregate capture budget: three viewports x two captures = 6 > 4.
    const third = makeChild(TABLET_ID, 'desktop', 1000, 2);
    expect(
      inspectCombinedResultSchema.safeParse({
        status: 'ok',
        elapsed_ms: 5500,
        deadline_ms: 20_000,
        results: [
          makeChild(DESKTOP_ID, 'desktop', 1000, 2),
          makeChild(MOBILE_ID, 'mobile', 1000, 2),
          third,
        ],
        capture_count: 6,
        capture_bytes: captureBytesTotal,
        visual_judgment: 'required',
      }).success,
    ).toBe(false);

    // Aggregate work time: children use 9000ms while the shared deadline is only 8000ms.
    expect(
      inspectCombinedResultSchema.safeParse({
        status: 'ok',
        elapsed_ms: 5500,
        deadline_ms: 8000,
        results: [desktop, mobile],
        capture_count: 2,
        capture_bytes: captureBytesTotal,
        visual_judgment: 'required',
      }).success,
    ).toBe(false);

    // Wall-clock elapsed cannot exceed the combined deadline.
    expect(
      inspectCombinedResultSchema.safeParse({
        status: 'ok',
        elapsed_ms: 21_000,
        deadline_ms: 20_000,
        results: [desktop, mobile],
        capture_count: 2,
        capture_bytes: captureBytesTotal,
        visual_judgment: 'required',
      }).success,
    ).toBe(false);

    // Status and visual judgment must match the child results.
    expect(
      inspectCombinedResultSchema.safeParse({
        status: 'render_failed',
        elapsed_ms: 5500,
        deadline_ms: 20_000,
        results: [desktop, mobile],
        capture_count: 2,
        capture_bytes: captureBytesTotal,
        visual_judgment: 'required',
      }).success,
    ).toBe(false);

    // Duplicate viewports in one fan-out are rejected.
    expect(
      inspectCombinedResultSchema.safeParse({
        status: 'ok',
        elapsed_ms: 5500,
        deadline_ms: 20_000,
        results: [desktop, { ...desktop, job_id: TABLET_ID }],
        capture_count: 2,
        capture_bytes: captureBytesTotal,
        visual_judgment: 'required',
      }).success,
    ).toBe(false);
  });

  it('enforces the aggregate 4 MiB image budget across viewports', () => {
    const makeBigChild = (jobId: string, viewport: 'desktop' | 'mobile') => {
      const { width, height } = resolveInspectViewport(viewport);
      const bigBytes = png(width, height * (viewport === 'mobile' ? 2 : 1), 0);
      const childRequest = inspectRequestSchema.parse({
        source: { kind: 'draft', type: 'text/markdown', content: '# x' },
        viewports: [viewport],
      });
      const capture = {
        ...makeCapture(`big-${viewport}`, 'initial', viewport),
        height: height * (viewport === 'mobile' ? 2 : 1),
        data_base64: bigBytes.toString('base64'),
        byte_length: bigBytes.length,
      };
      return inspectResultSchema.parse({
        status: 'ok',
        job_id: jobId,
        elapsed_ms: 1000,
        provenance: { source_kind: 'draft', content_sha256: SHA_A },
        captures: [capture],
        diagnostics: emptyDiagnostics(),
        visual_judgment: 'required',
        summary: makeSummary(childRequest, {
          job_id: jobId,
          elapsed_ms: 1000,
          capture_count: 1,
          capture_bytes: bigBytes.length,
        }),
      });
    };
    const desktop = makeBigChild(DESKTOP_ID, 'desktop');
    const mobile = makeBigChild(MOBILE_ID, 'mobile');
    expect(
      inspectCombinedResultSchema.safeParse({
        status: 'ok',
        elapsed_ms: 1500,
        deadline_ms: 20_000,
        results: [desktop, mobile],
        capture_count: 2,
        capture_bytes: desktop.summary.capture_bytes + mobile.summary.capture_bytes,
        visual_judgment: 'required',
      }).success,
    ).toBe(false);
  });
});

describe('sanitized summaries', () => {
  it('unambiguously binds bundle entries and rejects keys dropped by the record parser', () => {
    expect(hashInspectionFiles({ 'index.html': 'A\nstyle.css\nB' })).not.toBe(
      hashInspectionFiles({ 'index.html': 'A', 'style.css': 'B' }),
    );
    const files = JSON.parse('{"index.html":"A","__proto__":"B"}');
    expect(inspectRequestSchema.safeParse({ source: { kind: 'draft', type: 'text/html', files } }).success).toBe(false);
  });

  it('contain only enums, bounded numbers, identifiers and hashes', () => {
    const request = inspectRequestSchema.parse({
      source: { kind: 'proposal', artifact: 'quiet-harbor-4f2a', proposal_id: 'proposal-7', side: 'staged' },
    });
    const summary = makeSummary(request, {
      diagnostics: emptyDiagnostics({
        entries: [{ category: 'console', severity: 'error', message: 'raw secret text' }],
        accessibility_hints: [
          { kind: 'missing_alt', severity: 'warning', count: 2, target: 'raw alt text', detail: 'raw detail' },
        ],
      }),
    });
    const parsed = inspectSummarySchema.parse(summary);
    expect(inspectSummarySchema.safeParse({ ...summary, diagnostics: {
      ...summary.diagnostics, sampled_nodes: 0, interactive_total: 0, interactive_unnamed: 100,
    } }).success).toBe(false);
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain('raw secret text');
    expect(serialized).not.toContain('raw alt text');
    expect(serialized).not.toContain('raw detail');
    expect(parsed.diagnostics.entry_count).toBe(1);
    expect(parsed.diagnostics.accessibility_hint_count).toBe(1);
    expect(parsed.diagnostics.accessibility_hint_kinds).toEqual(['missing_alt']);

    // Extra raw text/image fields are rejected by the strict schema.
    expect(
      inspectSummarySchema.safeParse({ ...summary, raw_text: 'artifact body' }).success,
    ).toBe(false);
    expect(
      inspectSummarySchema.safeParse({ ...summary, image_base64: 'AQ==' }).success,
    ).toBe(false);
    expect(
      inspectSummarySchema.safeParse({
        ...summary,
        diagnostics: { ...summary.diagnostics, messages: ['raw console text'] },
      }).success,
    ).toBe(false);
    // Arbitrary strings in identifier/hash slots are rejected.
    expect(
      inspectSummarySchema.safeParse({ ...summary, artifact: 'Not A Slug' }).success,
    ).toBe(false);
    expect(
      inspectSummarySchema.safeParse({ ...summary, content_sha256: 'raw artifact body' }).success,
    ).toBe(false);
    // Bounded numbers cannot be negative or exceed limits.
    expect(
      inspectSummarySchema.safeParse({ ...summary, capture_count: 5 }).success,
    ).toBe(false);
    expect(
      inspectSummarySchema.safeParse({ ...summary, step_count: MAX_INSPECT_STEPS + 1 }).success,
    ).toBe(false);
    expect(
      inspectSummarySchema.safeParse({ ...summary, elapsed_ms: MAX_INSPECT_DEADLINE_MS + 1 }).success,
    ).toBe(false);
  });
});

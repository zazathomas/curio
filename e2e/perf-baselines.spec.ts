/**
 * Phase 1 browser performance baselines (curio-assessment.md, item 1.7).
 *
 * Against the live app (built by e2e/server.ts) with a 101-item library, a small Markdown doc
 * and a large multi-file React bundle, each sample records:
 *  - time to usable: from the top-level navigation start to the artifact's own content being in
 *    the DOM (the sandboxed frame's React tree, the rendered Markdown heading, or the gallery's
 *    first page of rows);
 *  - LCP, from `largest-contentful-paint` entries (PerformanceObserver);
 *  - INP, web-vitals style: the worst interaction latency of the page, grouped from `event`
 *    entries (pointer, click and key events around one interaction), floored at the Event
 *    Timing API's 16 ms `durationThreshold`.
 *
 * Cold samples open a fresh browser context (empty HTTP cache); warm samples reload the same
 * page. Results are printed as one `PERF_BASELINES` JSON line and attached as a test
 * annotation so a run can be pasted into docs/performance-baselines.md. Each view also prints a
 * `PERF_BASELINES_COMPARISON` line: the measured p50/p75/p95 against the recorded Phase 1
 * medians, plus whether the proposed Phase 3 targets (warm usable under 1 s, p75 LCP under
 * 2.5 s, p75 INP under 200 ms) were met. The assertions guard structure and generous ceilings
 * only: the numbers are a baseline, not a budget.
 */

import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

const OWNER = 'perf-owner@example.com';
const LIBRARY_SIZE = 101;
/**
 * Cold and warm samples per view. Defaults to 1 so the full E2E suite stays fast; pass
 * `CURIO_PERF_SAMPLES=5` when re-capturing multi-sample baselines for docs/performance-baselines.md.
 */
const gate = process.env.CURIO_PERF_GATE === '1';
const SAMPLES = Number(process.env.CURIO_PERF_SAMPLES ?? (gate ? 5 : 1));
if (!Number.isSafeInteger(SAMPLES) || SAMPLES < (gate ? 5 : 1)) {
  throw new Error('CURIO_PERF_SAMPLES must be a positive integer (at least 5 with CURIO_PERF_GATE=1).');
}
/** Event Timing reports interactions only at or above this duration (the API's minimum). */
const EVENT_TIMING_FLOOR_MS = 16;
/** Generous ceilings that only a broken render or a hung page would cross. */
const CEILINGS = { usable_ms: 30_000, lcp_ms: 15_000, inp_ms: 2_000 };

interface ProbeSpec {
  /** Selector that marks the view as usable in the top-level document. */
  top?: string;
  /** Selector that marks the view as usable inside the sandboxed artifact frame. */
  frame?: string;
  /** Elements the selector must match. */
  count: number;
}

interface EventSample {
  name: string;
  start: number;
  duration: number;
  interaction: number;
}

interface Usable {
  /** `performance.now()` inside the document that became usable. */
  at: number;
  /** That document's time origin (epoch ms). */
  origin: number;
}

interface PerfProbe {
  usable: Usable | null;
  lcp: number;
  events: EventSample[];
}

/**
 * Runs at document start in every frame. A MutationObserver stamps the moment the usable
 * selector first matches; the top-level document also collects LCP and event-timing entries.
 */
function installProbe(spec: ProbeSpec): void {
  const probe: PerfProbe = { usable: null, lcp: 0, events: [] };
  (window as unknown as { __curioPerf: PerfProbe }).__curioPerf = probe;
  let topLevel = false;
  try {
    topLevel = window.top === window;
  } catch {
    topLevel = false;
  }
  const selector = topLevel ? spec.top : spec.frame;
  if (selector) {
    const check = (): void => {
      if (probe.usable || document.querySelectorAll(selector).length < spec.count) return;
      probe.usable = { at: performance.now(), origin: performance.timeOrigin };
    };
    new MutationObserver(check).observe(document, { childList: true, subtree: true });
    check();
  }
  if (!topLevel) return;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) probe.lcp = entry.startTime;
  }).observe({ type: 'largest-contentful-paint', buffered: true });
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const event = entry as PerformanceEventTiming;
      probe.events.push({
        name: event.name,
        start: event.startTime,
        duration: event.duration,
        interaction: event.interactionId ?? 0,
      });
    }
  }).observe({ type: 'event', buffered: true, durationThreshold: EVENT_TIMING_FLOOR_MS });
}

interface Sample {
  /** Navigation start to usable content. */
  usable_ms: number;
  /** The artifact frame's own navigation start to its content, when the view has a frame. */
  frame_usable_ms: number | null;
  /** Navigation start to the load event. */
  load_ms: number;
  lcp_ms: number;
  inp_ms: number;
}

interface View {
  name: string;
  url: string;
  spec: ProbeSpec;
  interact: (page: Page) => Promise<void>;
  /** Checked once after the first cold load: the fixture rendered completely. */
  verify?: (page: Page) => Promise<void>;
}

async function probeOf(page: Page): Promise<PerfProbe | null> {
  return page.evaluate(() => (window as unknown as { __curioPerf?: PerfProbe }).__curioPerf ?? null);
}

async function frameProbeOf(page: Page): Promise<PerfProbe | null> {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      const probe = await frame.evaluate(() => (window as unknown as { __curioPerf?: PerfProbe }).__curioPerf ?? null);
      if (probe) return probe;
    } catch {
      // A frame that is still navigating or already gone.
    }
  }
  return null;
}

/** The usable stamp from whichever document the view renders into. */
async function usableOf(page: Page, spec: ProbeSpec): Promise<{ usable: Usable | null; framed: boolean }> {
  const read = async (): Promise<{ usable: Usable | null; framed: boolean }> => {
    if (spec.frame) {
      const framed = await frameProbeOf(page);
      if (framed?.usable) return { usable: framed.usable, framed: true };
    }
    if (spec.top) {
      const top = await probeOf(page);
      if (top?.usable) return { usable: top.usable, framed: false };
    }
    return { usable: null, framed: false };
  };
  await expect
    .poll(async () => (await read()).usable !== null, { timeout: CEILINGS.usable_ms, intervals: [20, 50, 100] })
    .toBe(true);
  return read();
}

/** INP of one page load: the longest span from an interaction's first input to its last paint-blocked frame. */
function interactionLatencies(events: EventSample[]): number[] {
  const spans = new Map<number | string, { start: number; end: number }>();
  for (const event of events) {
    // Entries of one interaction share an id; without one, same-named events within a gesture.
    const key = event.interaction || `${event.name}:${Math.round(event.start / 250)}`;
    const span = spans.get(key) ?? { start: event.start, end: event.start + event.duration };
    spans.set(key, {
      start: Math.min(span.start, event.start),
      end: Math.max(span.end, event.start + event.duration),
    });
  }
  return [...spans.values()].map((span) => span.end - span.start);
}

async function measure(page: Page, view: View, reload = false): Promise<Sample> {
  // The probe is installed once per page (before its first navigation) and runs again on every load.
  if (!reload) await page.addInitScript(installProbe, view.spec);
  if (reload) await page.reload({ waitUntil: 'load' });
  else await page.goto(view.url, { waitUntil: 'load' });
  const { usable, framed } = await usableOf(page, view.spec);
  const navigationStart = await page.evaluate(() => performance.timeOrigin);
  // Let late LCP candidates and the first paint after the load settle before reading the probe.
  await page.waitForTimeout(250);
  await view.interact(page);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.waitForTimeout(100);

  const top = await probeOf(page);
  const load = await page.evaluate(() => {
    const entry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    return entry ? entry.loadEventEnd : performance.now();
  });
  const latencies = interactionLatencies(top?.events ?? []);
  return {
    usable_ms: Math.max(0, usable!.origin + usable!.at - navigationStart),
    frame_usable_ms: framed ? usable!.at : null,
    load_ms: Math.max(0, load),
    lcp_ms: top?.lcp ?? 0,
    // Below the API's threshold nothing is reported; the latency is then under that floor.
    inp_ms: latencies.length > 0 ? Math.max(...latencies) : EVENT_TIMING_FLOOR_MS,
  };
}

function percentile(sorted: readonly number[], fraction: number): number {
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1]!;
}

/** p50, p95 and p75 of a sample set, rounded to whole milliseconds. */
function summary(values: readonly number[]): { samples: number; p50: number; p75: number; p95: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const round = (value: number): number => Math.round(value);
  return {
    samples: values.length,
    p50: round(percentile(sorted, 0.5)),
    p75: round(percentile(sorted, 0.75)),
    p95: round(percentile(sorted, 0.95)),
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* Fixtures and views                                                                              */
/* ---------------------------------------------------------------------------------------------- */

const PANELS = 40;
const ROWS_PER_PANEL = 120;

/** The same bundle shape as the server runner: `App.tsx` plus panels of literal JSX rows. */
function largeReactBundle(): Record<string, string> {
  const files: Record<string, string> = {
    'App.tsx': [
      ...Array.from({ length: PANELS }, (_, panel) => `import { Panel${panel} } from './Panel${panel}';`),
      '',
      'export default function App() {',
      '  const panels = [',
      ...Array.from({ length: PANELS }, (_, panel) => `    Panel${panel},`),
      '  ];',
      '  return (',
      '    <main data-testid="perf-root">',
      '      <h1>Large bundle fixture</h1>',
      '      <p data-testid="perf-summary">{panels.length} panels</p>',
      '      {panels.map((Panel, index) => (',
      '        <Panel key={index} title={`Panel ${index}`} />',
      '      ))}',
      '    </main>',
      '  );',
      '}',
      '',
    ].join('\n'),
  };
  for (let panel = 0; panel < PANELS; panel += 1) {
    files[`Panel${panel}.tsx`] = [
      "import { useMemo } from 'react';",
      `export function Panel${panel}({ title }: { title: string }) {`,
      '  const label = useMemo(() => title.trim(), [title]);',
      '  return (',
      '    <section aria-label={label} data-testid="perf-panel">',
      '      <h2>{label}</h2>',
      '      <ul>',
      ...Array.from({ length: ROWS_PER_PANEL }, (_, row) => `        <li key={${row}}>baseline-row panel-${panel} row-${row}</li>`),
      '      </ul>',
      '    </section>',
      '  );',
      '}',
      '',
    ].join('\n');
  }
  return files;
}

interface Fixtures {
  small: string;
  large: string;
}

let fixtures: Fixtures;

async function galleryInteraction(page: Page): Promise<void> {
  const search = page.locator('#gallery-search');
  await search.click();
  await search.pressSequentially('perf', { delay: 20 });
  await expect(page.locator('[data-testid^="artifact-row-"], [data-testid^="artifact-card-"]').first()).toBeVisible();
}

async function artifactInteraction(page: Page): Promise<void> {
  await page.getByTestId('artifact-actions-menu').click();
  await expect(page.getByTestId('toggle-details-bar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('toggle-details-bar')).toHaveCount(0);
}

function views(): View[] {
  return [
    {
      name: 'gallery_101_items',
      url: '/',
      spec: { top: '[data-testid^="artifact-row-"], [data-testid^="artifact-card-"]', count: 20 },
      interact: galleryInteraction,
    },
    {
      name: 'small_markdown',
      url: `/a/${fixtures.small}`,
      spec: { top: '[data-testid="markdown-readonly-viewer"] h1', count: 1 },
      interact: artifactInteraction,
    },
    {
      name: 'large_react_bundle',
      url: `/a/${fixtures.large}`,
      spec: { frame: '[data-testid="perf-root"]', count: 1 },
      interact: artifactInteraction,
      // Every panel made it into the sandbox, not just the root element.
      verify: async (page) => {
        const panels = page.frameLocator('[data-testid="artifact-frame"]').locator('[data-testid="perf-panel"]');
        await expect(panels).toHaveCount(PANELS);
      },
    },
  ];
}

/* ---------------------------------------------------------------------------------------------- */
/* Sample collection and assertions                                                               */
/* ---------------------------------------------------------------------------------------------- */

interface Series {
  samples: number;
  p50: number;
  p75: number;
  p95: number;
}

interface ViewResult {
  suite: 'perf-baselines';
  view: string;
  samples: { cold: number; warm: number };
  cold: Record<string, Series | null>;
  warm: Record<string, Series | null>;
}

/** One recorded Phase 1 browser figure set, as published in docs/performance-baselines.md. */
interface Phase1Record {
  usable_ms: Series;
  lcp_p75: number;
  inp_p75: number;
}

/**
 * The Phase 1 browser numbers this fixture compares against. They are the published capture on
 * the same fixture and the same host class, so a later run can report a like-for-like delta; a
 * machine that differs from the capture should read the shape, not the absolute milliseconds.
 */
const PHASE1_BASELINES: Record<string, { cold: Phase1Record; warm: Phase1Record }> = {
  gallery_101_items: {
    cold: { usable_ms: { samples: 5, p50: 96, p75: 130, p95: 153 }, lcp_p75: 132, inp_p75: 16 },
    warm: { usable_ms: { samples: 5, p50: 43, p75: 46, p95: 47 }, lcp_p75: 52, inp_p75: 16 },
  },
  small_markdown: {
    cold: { usable_ms: { samples: 5, p50: 399, p75: 411, p95: 475 }, lcp_p75: 432, inp_p75: 16 },
    warm: { usable_ms: { samples: 5, p50: 340, p75: 347, p95: 348 }, lcp_p75: 364, inp_p75: 16 },
  },
  large_react_bundle: {
    cold: { usable_ms: { samples: 5, p50: 520, p75: 568, p95: 585 }, lcp_p75: 504, inp_p75: 16 },
    warm: { usable_ms: { samples: 5, p50: 398, p75: 410, p95: 439 }, lcp_p75: 380, inp_p75: 16 },
  },
};

/** Proposed Phase 3 targets (curio-assessment.md 3.2), evaluated per view and load. */
const TARGETS = { warm_usable_ms: 1_000, lcp_p75_ms: 2_500, inp_p75_ms: 200 } as const;

/** One measured field across a sample set, or null for a field the view does not have. */
function series(samples: Sample[], field: keyof Omit<Sample, never>): Series | null {
  const values = samples.map((sample) => sample[field]).filter((value): value is number => typeof value === 'number');
  return values.length > 0 ? summary(values) : null;
}

/**
 * `SAMPLES` cold loads, each in a fresh browser context (empty HTTP cache), then `SAMPLES`
 * warm reloads of the first page. Returns every series and the off-box requests seen.
 */
async function runView(browser: Browser, view: View): Promise<{ result: ViewResult; external: string[]; samples: Sample[] }> {
  const external: string[] = [];
  const cold: Sample[] = [];
  const warm: Sample[] = [];
  let warmPage: Page | null = null;
  for (let index = 0; index < SAMPLES; index += 1) {
    const context = await browser.newContext();
    await signIn(context, OWNER);
    const page = await context.newPage();
    page.on('request', (request) => {
      const host = new URL(request.url()).hostname;
      if (host !== '127.0.0.1' && host !== 'localhost') external.push(request.url());
    });
    cold.push(await measure(page, view));
    if (index === 0) {
      if (view.verify) await view.verify(page);
      warmPage = page;
    }
    else await context.close();
  }
  for (let index = 0; index < SAMPLES; index += 1) warm.push(await measure(warmPage!, view, true));
  await warmPage!.context().close();

  const fields = ['usable_ms', 'frame_usable_ms', 'load_ms', 'lcp_ms', 'inp_ms'] as const;
  const of = (samples: Sample[]): Record<string, Series | null> =>
    Object.fromEntries(fields.map((field) => [field, series(samples, field)]));
  return {
    result: { suite: 'perf-baselines', view: view.name, samples: { cold: SAMPLES, warm: SAMPLES }, cold: of(cold), warm: of(warm) },
    external,
    samples: [...cold, ...warm],
  };
}

function expectWithin(samples: Sample[], field: 'usable_ms' | 'lcp_ms' | 'inp_ms', ceiling: number): void {
  // Every sample of the view: the cold loads and the warm reloads.
  expect(samples, field).toHaveLength(SAMPLES * 2);
  for (const sample of samples) {
    expect(sample[field], `${field} is finite`).toBeTruthy();
    expect(sample[field], `${field} stays under ${ceiling} ms`).toBeLessThan(ceiling);
  }
}

interface TargetCheck {
  target: number;
  measured: number;
  met: boolean;
}

interface LoadComparison {
  measured: { usable_ms: Series; lcp_ms: Series; inp_ms: Series };
  phase1: Phase1Record;
  delta_pct: { usable_p50: number; usable_p75: number; usable_p95: number; lcp_p75: number; inp_p75: number };
  targets: { warm_usable_ms: TargetCheck | null; lcp_p75_ms: TargetCheck; inp_p75_ms: TargetCheck };
}

interface Comparison {
  view: string;
  samples: { cold: number; warm: number };
  loads: Record<'cold' | 'warm', LoadComparison>;
}

/** A missing series fails the report instead of dropping out of the comparison quietly. */
function requireSeries(value: Series | null | undefined, label: string): Series {
  if (value === null || value === undefined) throw new Error(`${label} was not measured`);
  return value;
}

function percentDelta(measured: number, recorded: number): number {
  return Math.round(((measured - recorded) / recorded) * 1_000) / 10;
}

function targetCheck(measured: number, target: number): TargetCheck {
  return { target, measured, met: measured <= target };
}

/** The measured percentiles against the recorded Phase 1 medians and the proposed targets. */
function compare(result: ViewResult): Comparison {
  const recorded = PHASE1_BASELINES[result.view];
  if (!recorded) throw new Error(`no recorded Phase 1 browser baseline for view ${result.view}`);
  const loads = (['cold', 'warm'] as const).map((load) => {
    const usable = requireSeries(result[load].usable_ms, `${result.view} ${load} usable`);
    const lcp = requireSeries(result[load].lcp_ms, `${result.view} ${load} LCP`);
    const inp = requireSeries(result[load].inp_ms, `${result.view} ${load} INP`);
    const phase1 = recorded[load];
    const comparison: LoadComparison = {
      measured: { usable_ms: usable, lcp_ms: lcp, inp_ms: inp },
      phase1,
      delta_pct: {
        usable_p50: percentDelta(usable.p50, phase1.usable_ms.p50),
        usable_p75: percentDelta(usable.p75, phase1.usable_ms.p75),
        usable_p95: percentDelta(usable.p95, phase1.usable_ms.p95),
        lcp_p75: percentDelta(lcp.p75, phase1.lcp_p75),
        inp_p75: percentDelta(inp.p75, phase1.inp_p75),
      },
      targets: {
        // The proposed sub-second target is for the warm preview; cold loads have none.
        warm_usable_ms: load === 'warm' ? targetCheck(usable.p75, TARGETS.warm_usable_ms) : null,
        lcp_p75_ms: targetCheck(lcp.p75, TARGETS.lcp_p75_ms),
        inp_p75_ms: targetCheck(inp.p75, TARGETS.inp_p75_ms),
      },
    };
    return [load, comparison] as const;
  });
  return {
    view: result.view,
    samples: result.samples,
    loads: Object.fromEntries(loads) as Record<'cold' | 'warm', LoadComparison>,
  };
}

function report(result: ViewResult, external: string[], samples: Sample[]): void {
  expectWithin(samples, 'usable_ms', CEILINGS.usable_ms);
  expectWithin(samples, 'lcp_ms', CEILINGS.lcp_ms);
  expectWithin(samples, 'inp_ms', CEILINGS.inp_ms);
  expect(external, 'every request stayed on the local origins').toEqual([]);
  if (gate) {
    for (const load of ['cold', 'warm'] as const) {
      expect(result[load].lcp_ms?.p75, result.view + ' ' + load + ' LCP p75').toBeLessThanOrEqual(2500);
      expect(result[load].inp_ms?.p75, result.view + ' ' + load + ' INP p75').toBeLessThanOrEqual(200);
    }
    if (result.view === 'large_react_bundle') {
      const warm = result.warm.usable_ms!.p75;
      if (warm > 750) console.warn(`Warm React usability p75 above 750 ms: ${warm} ms`);
      expect(warm, 'warm React usability p75').toBeLessThanOrEqual(1000);
    }
  }
  const comparison = compare(result);
  for (const load of ['cold', 'warm'] as const) {
    for (const [metric, check] of Object.entries(comparison.loads[load].targets)) {
      if (check && !check.met) {
        console.warn(
          `${result.view} ${load} ${metric}: ${check.measured} misses the proposed target ${check.target}`,
        );
      }
    }
  }
  console.log(`PERF_BASELINES_COMPARISON ${JSON.stringify(comparison)}`);
  test.info().annotations.push({ type: 'perf-baselines-comparison', description: JSON.stringify(comparison) });
  console.log(`PERF_BASELINES ${JSON.stringify(result)}`);
  test.info().annotations.push({ type: 'perf-baselines', description: JSON.stringify(result) });
}

test.describe('Phase 1 performance baselines', () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeAll(async ({ request }: { request: APIRequestContext }) => {
    const login = await request.post('/auth/local-login', { data: { email: OWNER }, headers: { origin: APP_ORIGIN } });
    expect(login.ok(), 'local sign-in for the fixture owner').toBeTruthy();
    const small = await createArtifact(request, {
      title: 'Perf baseline small markdown',
      type: 'text/markdown',
      content: '# Perf baseline small document\n\nA short Markdown document used by the browser performance baseline.\n\n## Notes\n\n- First note\n- Second note\n- Third note\n',
    });
    const large = await createArtifact(request, {
      title: 'Perf baseline large react bundle',
      type: 'application/vnd.curio.react',
      files: largeReactBundle(),
    });
    const BATCH_SIZE = 10;
    for (let start = 1; start <= LIBRARY_SIZE; start += BATCH_SIZE) {
      const end = Math.min(LIBRARY_SIZE, start + BATCH_SIZE - 1);
      await Promise.all(
        Array.from({ length: end - start + 1 }, (_, offset) => {
          const index = start + offset;
          return createArtifact(request, {
            title: `Perf baseline library item ${String(index).padStart(3, '0')}`,
            type: 'text/markdown',
            content: `# Perf baseline library item ${index}\n\nLibrary entry ${index} of ${LIBRARY_SIZE}.\n\n- Alpha\n- Beta\n- Gamma\n`,
          });
        }),
      );
    }
    fixtures = { small: small.slug, large: large.slug };
  });

  test('cold and warm gallery load on a 101-item library, with LCP and INP at p75', async ({ browser }) => {
    const view = views()[0]!;
    const { result, external, samples } = await runView(browser, view);
    report(result, external, samples);
  });

  test('time to a usable artifact view for a small Markdown doc and a large React bundle, with LCP and INP at p75', async ({ browser }) => {
    for (const view of views().slice(1)) {
      const { result, external, samples } = await runView(browser, view);
      report(result, external, samples);
    }
  });
});

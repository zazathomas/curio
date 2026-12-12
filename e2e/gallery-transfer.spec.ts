/**
 * Gallery transfer baselines (curio-assessment.md, item 3.2).
 *
 * The Phase 1 browser fixture measures how long views take; this fixture measures what the
 * browser actually pulls over HTTP to paint the gallery on a cold load. It is deliberately not
 * a scan of the Vite output directory: `apps/web/dist` totals include lazy editor and diagram
 * chunks the gallery never requests, and a build total is not an initial transfer.
 *
 * One sample is a fresh browser context (empty HTTP cache) that navigates to `/` with a
 * 101-item library. Through the DevTools protocol we record every same-origin script request
 * the browser had started before the gallery's first page of rows was in the DOM, then:
 *  - `transfer_bytes`: `Network.loadingFinished.encodedDataLength`, the encoded body plus
 *    response headers that crossed the wire (gzip is negotiated from Chromium's
 *    `Accept-Encoding` by the app's own response compression, not by this fixture);
 *  - `decoded_bytes`: the sum of `Network.dataReceived.dataLength`, the decompressed body.
 * A script over the app's 1 KiB compression threshold must arrive with `Content-Encoding`
 * and with fewer bytes on the wire than decoded, so the measurement cannot pass on
 * uncompressed responses.
 *
 * Results print as one `GALLERY_TRANSFER` JSON line and are attached as a test annotation so a
 * run can be pasted into docs/performance-baselines.md.
 */

import { expect, test, type Browser, type Request } from '@playwright/test';
import { APP_ORIGIN, createArtifact, signIn } from './helpers';

const OWNER = 'perf-transfer-owner@example.com';
const LIBRARY_SIZE = 101;
/** The first page of the gallery; the same usable definition as the Phase 1 browser fixture. */
const USABLE_ROWS = 20;
const gate = process.env.CURIO_PERF_GATE === '1';
const SAMPLES = Number(process.env.CURIO_PERF_SAMPLES ?? (gate ? 5 : 1));
if (!Number.isSafeInteger(SAMPLES) || SAMPLES < (gate ? 5 : 1)) {
  throw new Error('CURIO_PERF_SAMPLES must be a positive integer (at least 5 with CURIO_PERF_GATE=1).');
}
/** The app compresses compressible responses only above this size (O-07). */
const COMPRESSION_THRESHOLD_BYTES = 1024;
/** Proposed Phase 3 budget: compressed initial gallery JS under 200 KiB, at p75. */
const BUDGET_BYTES = 200 * 1024;
const USABLE_TIMEOUT_MS = 30_000;

interface TransferWindow {
  __galleryUsableAt?: number;
}

interface InitialRequest {
  url: string;
  wall_time: number;
  type: string | undefined;
}

interface ResponseMeta {
  status: number;
  headers: Record<string, string>;
}

interface JsTransfer {
  url: string;
  status: number;
  content_encoding: string | null;
  transfer_bytes: number;
  decoded_bytes: number;
}

interface ColdSample {
  usable_ms: number;
  js_files: JsTransfer[];
  js_transfer_bytes: number;
  js_decoded_bytes: number;
}

interface TransferSeries {
  samples: number;
  p50: number;
  p75: number;
  p95: number;
  min: number;
  max: number;
}

let libraryReady = false;

/** Same-origin module scripts: the hashed SPA chunks and the vendored libraries. */
function isScriptRequest(request: InitialRequest): boolean {
  if (request.type !== 'Script') return false;
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return false;
  return url.pathname.endsWith('.js') && (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/vendor/'));
}

function headerOf(headers: Record<string, string>, name: string): string | null {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return null;
}

/** A lookup that fails loudly instead of dropping a request the report would then miscount. */
function requireEntry<T>(map: Map<string, T>, id: string, url: string, what: string): T {
  const value = map.get(id);
  if (value === undefined) throw new Error(`${what} missing for initial gallery script ${url}`);
  return value;
}

/**
 * One cold gallery load: a fresh context, network events from before the first navigation, then
 * every script the browser had started before the first page of rows was in the DOM.
 */
async function measure(browser: Browser): Promise<ColdSample> {
  const context = await browser.newContext();
  await signIn(context, OWNER);
  const page = await context.newPage();
  try {
    const cdp = await context.newCDPSession(page);
    const requested = new Map<string, InitialRequest>();
    const responses = new Map<string, ResponseMeta>();
    const decoded = new Map<string, number>();
    const encoded = new Map<string, number>();
    cdp.on('Network.requestWillBeSent', (event) => {
      requested.set(event.requestId, { url: event.request.url, wall_time: event.wallTime, type: event.type });
    });
    cdp.on('Network.responseReceived', (event) => {
      responses.set(event.requestId, { status: event.response.status, headers: event.response.headers });
    });
    cdp.on('Network.dataReceived', (event) => {
      decoded.set(event.requestId, (decoded.get(event.requestId) ?? 0) + event.dataLength);
    });
    cdp.on('Network.loadingFinished', (event) => {
      encoded.set(event.requestId, event.encodedDataLength);
    });
    await cdp.send('Network.enable');

    const external: string[] = [];
    page.on('request', (request: Request) => {
      const host = new URL(request.url()).hostname;
      if (host !== '127.0.0.1' && host !== 'localhost') external.push(request.url());
    });

    await page.addInitScript((rows: number) => {
      const windowWithStamp = window as unknown as TransferWindow;
      const check = (): void => {
        if (windowWithStamp.__galleryUsableAt !== undefined) return;
        const rendered = document.querySelectorAll(
          '[data-testid^="artifact-row-"], [data-testid^="artifact-card-"]',
        ).length;
        if (rendered >= rows) windowWithStamp.__galleryUsableAt = performance.timeOrigin + performance.now();
      };
      new MutationObserver(check).observe(document, { childList: true, subtree: true });
      check();
    }, USABLE_ROWS);

    await page.goto('/', { waitUntil: 'load' });
    await page.waitForFunction(
      () => (window as unknown as TransferWindow).__galleryUsableAt !== undefined,
      undefined,
      { timeout: USABLE_TIMEOUT_MS },
    );
    const usable = await page.evaluate(() => ({
      usable_epoch_ms: (window as unknown as TransferWindow).__galleryUsableAt as number,
      time_origin_ms: performance.timeOrigin,
    }));
    // Let the last in-flight script events arrive before the window is read.
    await page.waitForTimeout(250);

    const initial = [...requested.entries()].filter(
      ([, request]) => request.wall_time * 1000 <= usable.usable_epoch_ms && isScriptRequest(request),
    );
    const jsFiles = initial.map(([id, request]) => {
      const response = requireEntry(responses, id, request.url, 'response');
      const transfer = requireEntry(encoded, id, request.url, 'encoded length');
      const body = requireEntry(decoded, id, request.url, 'decoded length');
      return {
        url: new URL(request.url).pathname,
        status: response.status,
        content_encoding: headerOf(response.headers, 'content-encoding'),
        transfer_bytes: transfer,
        decoded_bytes: body,
      } satisfies JsTransfer;
    });
    expect(external, 'every request stayed on the local origins').toEqual([]);
    expect(jsFiles.length, 'the gallery requested at least one script before its first page rendered').toBeGreaterThan(0);
    for (const file of jsFiles) {
      expect(file.status, `${file.url} answered`).toBe(200);
      expect(file.decoded_bytes, `${file.url} decoded body`).toBeGreaterThan(0);
      expect(file.transfer_bytes, `${file.url} transferred bytes`).toBeGreaterThan(0);
      if (file.decoded_bytes >= COMPRESSION_THRESHOLD_BYTES) {
        expect(file.content_encoding, `${file.url} arrived compressed`).toMatch(/^(?:gzip|deflate)$/);
        expect(file.transfer_bytes, `${file.url} is smaller on the wire than decoded`).toBeLessThan(file.decoded_bytes);
      }
    }
    return {
      usable_ms: Math.max(0, usable.usable_epoch_ms - usable.time_origin_ms),
      js_files: jsFiles,
      js_transfer_bytes: jsFiles.reduce((total, file) => total + file.transfer_bytes, 0),
      js_decoded_bytes: jsFiles.reduce((total, file) => total + file.decoded_bytes, 0),
    };
  } finally {
    await context.close();
  }
}

function percentile(sorted: readonly number[], fraction: number): number {
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1]!;
}

function summary(values: readonly number[]): TransferSeries {
  const sorted = [...values].sort((a, b) => a - b);
  const round = (value: number): number => Math.round(value);
  return {
    samples: values.length,
    p50: round(percentile(sorted, 0.5)),
    p75: round(percentile(sorted, 0.75)),
    p95: round(percentile(sorted, 0.95)),
    min: round(sorted[0]!),
    max: round(sorted[sorted.length - 1]!),
  };
}

function report(samples: ColdSample[]): void {
  const totals = summary(samples.map((sample) => sample.js_transfer_bytes));
  const decoded = summary(samples.map((sample) => sample.js_decoded_bytes));
  const files = summary(samples.map((sample) => sample.js_files.length));
  const usable = summary(samples.map((sample) => sample.usable_ms));
  const fileSets = samples.map((sample) => sample.js_files.map((file) => file.url).sort().join('\n'));
  const stable = fileSets.every((set) => set === fileSets[0]);

  // The per-file breakdown of the sample whose total is the median, so one sample is not
  // presented as the whole observation.
  const ordered = [...samples].sort((a, b) => a.js_transfer_bytes - b.js_transfer_bytes);
  const median = ordered[Math.floor((ordered.length - 1) / 2)]!;

  const result = {
    suite: 'gallery-transfer',
    samples: samples.length,
    library_items: LIBRARY_SIZE,
    window: `same-origin scripts started before the first ${USABLE_ROWS} gallery rows rendered`,
    budget_bytes: BUDGET_BYTES,
    budget_basis: 'compressed initial gallery JS, p75 across cold samples',
    budget_met: totals.p75 <= BUDGET_BYTES,
    stable_file_set: stable,
    encodings: [...new Set(median.js_files.map((file) => file.content_encoding))],
    cold: {
      js_transfer_bytes: totals,
      js_decoded_bytes: decoded,
      js_files: files,
      usable_ms: usable,
    },
    median_sample: {
      js_transfer_bytes: median.js_transfer_bytes,
      js_decoded_bytes: median.js_decoded_bytes,
      files: [...median.js_files].sort((a, b) => b.transfer_bytes - a.transfer_bytes),
    },
  };
  if (!stable) console.warn('Initial gallery script set changed between cold samples; compare totals with care.');
  if (!result.budget_met) {
    console.warn(
      `Initial gallery JS p75 is ${totals.p75} bytes, over the proposed ${BUDGET_BYTES}-byte budget.`,
    );
  }
  if (gate) {
    expect(totals.p75, 'initial gallery JS p75 within the proposed 200 KiB budget').toBeLessThanOrEqual(BUDGET_BYTES);
  }
  console.log(`GALLERY_TRANSFER ${JSON.stringify(result)}`);
  test.info().annotations.push({ type: 'gallery-transfer', description: JSON.stringify(result) });
}

test.describe('gallery transfer baselines', () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeAll(async ({ request }) => {
    const login = await request.post('/auth/local-login', { data: { email: OWNER }, headers: { origin: APP_ORIGIN } });
    expect(login.ok(), 'local sign-in for the transfer fixture owner').toBeTruthy();
    const BATCH_SIZE = 10;
    for (let start = 1; start <= LIBRARY_SIZE; start += BATCH_SIZE) {
      const end = Math.min(LIBRARY_SIZE, start + BATCH_SIZE - 1);
      await Promise.all(
        Array.from({ length: end - start + 1 }, (_, offset) => {
          const index = start + offset;
          return createArtifact(request, {
            title: `Transfer library item ${String(index).padStart(3, '0')}`,
            type: 'text/markdown',
            content: `# Transfer library item ${index}\n\nLibrary entry ${index} of ${LIBRARY_SIZE}.\n\n- Alpha\n- Beta\n- Gamma\n`,
          });
        }),
      );
    }
    libraryReady = true;
  });

  test('cold gallery load transfers compressed JS and reports encoded response sizes', async ({ browser }) => {
    expect(libraryReady, 'the 101-item library fixture exists').toBe(true);
    const samples: ColdSample[] = [];
    for (let index = 0; index < SAMPLES; index += 1) samples.push(await measure(browser));
    report(samples);
  });
});

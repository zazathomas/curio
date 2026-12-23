// Run under a separate heap and parent-enforced deadline: a synchronous regression
// in preparation must not wedge the test runner or rely on an event-loop timer.
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { MIME } from '@curio/shared';
import { buildInspectionSnapshot } from '../../src/services/inspectionRender.js';
import { createHarness } from '../helpers.js';

/**
 * CPU milliseconds this process has used. A wall clock would also count time spent waiting for
 * other programs, so a busy machine would fail work that was perfectly well bounded.
 */
function cpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

/**
 * Normal work here takes under 1 s of CPU. Work that grows with the square of these inputs takes
 * tens of seconds (46 s for a backtracking `url(` scan), so this limit separates the two on any runner.
 */
const MAX_STEP_CPU_MS = 5000;
function assertBounded(startedAt: number): void {
  const used = Math.round(cpuMs() - startedAt);
  assert(used < MAX_STEP_CPU_MS, `Preparation used ${used} ms of CPU (limit ${MAX_STEP_CPU_MS} ms).`);
}

const h = await createHarness({ dialect: 'sqlite' });
try {
  const snapshot = {
    provenance: { source_kind: 'draft' as const, content_sha256: 'a'.repeat(64) },
    title: null, language: null, compiledJs: null, capabilities: [], artifactId: null,
  };
  const options = { theme: 'light' as const, policy: { CAP_STORAGE: false }, assets: {} };
  const malformed = 'body{background:url(' + ' '.repeat(256_000);
  const start = cpuMs();
  const ping = setImmediate().then(() => h.app.request('/healthz'));
  const html = await buildInspectionSnapshot({ ...snapshot, type: MIME.HTML, content: null, files: {
    'index.html': `<style>${malformed}</style><link rel="stylesheet" href="site.css">`,
    'site.css': `a{background:url( 'https://external.invalid/file' )}${malformed}`,
  } }, options);
  assert(!html.files?.['site.css']?.includes('external.invalid'));
  assert.equal((await ping).status, 200);
  assertBounded(start);
  const comments = '<!-- leading -->\n'.repeat(1000);
  for (const doctype of ['', '<!DOCTYPE html>']) {
    const before = cpuMs();
    const health = setImmediate().then(() => h.app.request('/healthz'));
    const content = `${comments}${doctype}<html><head></head><body>Ready</body></html>`;
    const page = await buildInspectionSnapshot({ ...snapshot, type: MIME.HTML, content, files: null }, options);
    assert.equal(page.files?.['index.html']?.match(/<!doctype html>/gi)?.length, 1);
    assert.equal((await health).status, 200);
    assertBounded(before);
  }
  const references = `[ref]: /${'x'.repeat(128_000)}\n\n${'[link][ref] '.repeat(4096)}`;
  const nested = '['.repeat(512) + '0,'.repeat(300_000) + '0' + ']'.repeat(512);
  // markdown-it 15.2 caps reference expansion itself, so a reference bomb renders as a small page
  // instead of being rejected. Either way the output must stay close to the size of the source.
  for (const [type, content] of [
    [MIME.MARKDOWN, references], [MIME.SLIDES, references],
    [MIME.MARKDOWN, `[ref]: /${'x'.repeat(256)}\n\n${'[link][ref] '.repeat(150_000)}`],
  ] as const) {
    const before = cpuMs();
    const health = setImmediate().then(() => h.app.request('/healthz'));
    const page = await buildInspectionSnapshot({ ...snapshot, type, content, files: null }, options);
    assert(JSON.stringify(page).length < content.length * 3 + 100_000);
    assert.equal((await health).status, 200);
    assertBounded(before);
  }
  for (const [type, content] of [
    [MIME.SLIDES, 'a\n---\n'.repeat(50_000)],
    [MIME.MARKDOWN, '```\n' + '&'.repeat(3_500_000) + '\n```'],
    [MIME.MARKDOWN, `[ref]: /${'x'.repeat(1024)}\n\n${'[link][ref]\n\n'.repeat(50_000)}`],
    [MIME.JSON, nested], [MIME.JSON, `"${'&'.repeat(3_500_000)}"`],
  ] as const) {
    const before = cpuMs();
    const health = setImmediate().then(() => h.app.request('/healthz'));
    await assert.rejects(buildInspectionSnapshot({ ...snapshot, type, content, files: null }, options),
      { status: 413, code: 'payload_too_large' });
    assert.equal((await health).status, 200);
    assertBounded(before);
  }
  for (const content of ['x\n'.repeat(1_000_000), ','.repeat(2_000_000), '&'.repeat(3_500_000)]) {
    await assert.rejects(buildInspectionSnapshot({ ...snapshot, type: MIME.CSV, content, files: null }, options),
      { status: 413, code: 'payload_too_large' });
  }
} finally {
  await h.close();
}

// Run under a separate heap and parent-enforced deadline: a synchronous regression
// in preparation must not wedge the test runner or rely on an event-loop timer.
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { MIME } from '@curio/shared';
import { buildInspectionSnapshot } from '../../src/services/inspectionRender.js';
import { createHarness } from '../helpers.js';

const h = await createHarness({ dialect: 'sqlite' });
try {
  const snapshot = {
    provenance: { source_kind: 'draft' as const, content_sha256: 'a'.repeat(64) },
    title: null, language: null, compiledJs: null, capabilities: [], artifactId: null,
  };
  const options = { theme: 'light' as const, policy: { CAP_STORAGE: false }, assets: {} };
  const malformed = 'body{background:url(' + ' '.repeat(256_000);
  const start = performance.now();
  const ping = setImmediate().then(() => h.app.request('/healthz'));
  const html = await buildInspectionSnapshot({ ...snapshot, type: MIME.HTML, content: null, files: {
    'index.html': `<style>${malformed}</style><link rel="stylesheet" href="site.css">`,
    'site.css': `a{background:url( 'https://external.invalid/file' )}${malformed}`,
  } }, options);
  assert(!html.files?.['site.css']?.includes('external.invalid'));
  assert.equal((await ping).status, 200);
  assert(performance.now() - start < 1500);
  const comments = '<!-- leading -->\n'.repeat(1000);
  for (const doctype of ['', '<!DOCTYPE html>']) {
    const before = performance.now();
    const health = setImmediate().then(() => h.app.request('/healthz'));
    const content = `${comments}${doctype}<html><head></head><body>Ready</body></html>`;
    const page = await buildInspectionSnapshot({ ...snapshot, type: MIME.HTML, content, files: null }, options);
    assert.equal(page.files?.['index.html']?.match(/<!doctype html>/gi)?.length, 1);
    assert.equal((await health).status, 200);
    assert(performance.now() - before < 1500);
  }
  const references = `[ref]: /${'x'.repeat(128_000)}\n\n${'[link][ref] '.repeat(4096)}`;
  const nested = '['.repeat(512) + '0,'.repeat(300_000) + '0' + ']'.repeat(512);
  for (const [type, content] of [
    [MIME.MARKDOWN, references], [MIME.SLIDES, references], [MIME.SLIDES, 'a\n---\n'.repeat(50_000)],
    [MIME.MARKDOWN, `[ref]: /${'x'.repeat(256)}\n\n${'[link][ref] '.repeat(150_000)}`],
    [MIME.MARKDOWN, '```\n' + '&'.repeat(3_500_000) + '\n```'],
    [MIME.MARKDOWN, `[ref]: /${'x'.repeat(1024)}\n\n${'[link][ref]\n\n'.repeat(50_000)}`],
    [MIME.JSON, nested], [MIME.JSON, `"${'&'.repeat(3_500_000)}"`],
  ] as const) {
    const before = performance.now();
    const health = setImmediate().then(() => h.app.request('/healthz'));
    await assert.rejects(buildInspectionSnapshot({ ...snapshot, type, content, files: null }, options),
      { status: 413, code: 'payload_too_large' });
    assert.equal((await health).status, 200);
    assert(performance.now() - before < 1500);
  }
  for (const content of ['x\n'.repeat(1_000_000), ','.repeat(2_000_000), '&'.repeat(3_500_000)]) {
    await assert.rejects(buildInspectionSnapshot({ ...snapshot, type: MIME.CSV, content, files: null }, options),
      { status: 413, code: 'payload_too_large' });
  }
} finally {
  await h.close();
}

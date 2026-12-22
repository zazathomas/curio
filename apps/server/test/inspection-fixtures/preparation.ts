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
  for (const content of ['x\n'.repeat(1_000_000), ','.repeat(2_000_000), '&'.repeat(3_500_000)]) {
    await assert.rejects(buildInspectionSnapshot({ ...snapshot, type: MIME.CSV, content, files: null }, options),
      { status: 413, code: 'payload_too_large' });
  }
} finally {
  await h.close();
}

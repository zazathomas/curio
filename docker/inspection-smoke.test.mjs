import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { checkCapture, fixture, sandboxActive } from './inspection-smoke.mjs';

const sharp = createRequire(new URL('../apps/inspection-worker/package.json', import.meta.url))('sharp');

test('smoke requires the pinned swatch, background and full desktop PNG', async () => {
  const job = fixture();
  const image = (background) => sharp({ create: { width: 1280, height: 800, channels: 3, background } });
  const blank = await image('white').png().toBuffer();
  const swatch = await image('white').composite([{
    input: { create: { width: 60, height: 60, channels: 3, background: '#ff0055' } }, left: 20, top: 20,
  }]).png().toBuffer();
  const result = (bytes) => ({
    job_id: job.job_id, provenance: job.source.provenance, status: 'ok',
    diagnostics: { capability_limitations: ['external_network_blocked'] },
    captures: [{ kind: 'initial', viewport: 'desktop', theme: 'light', mime: 'image/png',
      width: 1280, height: 800, data_base64: bytes.toString('base64') }],
  });
  const valid = result(swatch);
  await checkCapture(valid, job, sharp);
  for (const bad of [{ result: valid }, { ...valid, job_id: crypto.randomUUID() }, { ...valid, provenance: {} },
    result(swatch.subarray(0, 100)), result(blank), result(await image('#ff0055').png().toBuffer())]) {
    await assert.rejects(checkCapture(bad, job, sharp));
  }
});

test('container seccomp and non-root settings alone cannot satisfy the Chromium smoke', () => {
  const baseline = { depth: 1, filters: 1, seccomp: 2, noNewPrivs: 1 };
  const browser = { ...baseline, args: ['--remote-debugging-pipe'] };
  const renderer = { ...baseline, args: ['--type=renderer'], depth: 2, filters: 2 };
  assert.equal(sandboxActive([browser, renderer], baseline), true);
  // Real Chromium renderers expose one space-joined argv element in /proc.
  const joinedRenderer = { ...renderer, args: [`/usr/lib/chromium/chromium --type=renderer --remote-debugging-pipe`, ''] };
  assert.equal(sandboxActive([browser, joinedRenderer], baseline), true);
  for (const change of [{ depth: 1 }, { filters: 1 }, { noNewPrivs: 0 }, { seccomp: 0 }]) {
    assert.equal(sandboxActive([browser, { ...renderer, ...change }], baseline), false);
  }
  for (const arg of ['no-sandbox', 'disable-seccomp-filter-sandbox']) {
    assert.throws(() => sandboxActive([{ args: [...browser.args, `--${arg}`] }, renderer], baseline));
    assert.throws(() => sandboxActive([browser, { ...joinedRenderer, args: [`--type=renderer --${arg}`] }], baseline));
  }
});

test('a volume collision cannot seed or delete a foreign volume or container', () => {
  // Shell functions intercept all external tooling, including EXIT trap cleanup.
  const run = spawnSync('bash', ['-c', `
    node() { echo run-uuid; }
    pnpm() { :; }
    docker() {
      echo "$*" >&3
      case "$1 $2" in
        'image inspect') echo 1000:1000 ;;
        'volume create') echo foreign ;;
        'volume inspect') echo other-uuid ;;
      esac
    }
    exec 3>&1
    INSPECTION_SMOKE_SKIP_BUILD=1
    source scripts/inspection-smoke.sh
  `], { cwd: new URL('../', import.meta.url), encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stdout, /volume inspect .*foreign/);
  assert.doesNotMatch(run.stdout, /volume rm|rm -fv|foreign:\/data/);
});

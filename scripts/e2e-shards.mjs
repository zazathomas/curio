// Build once before invoking. File groups keep beforeAll and serial suites together.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, resolve } from 'node:path';

const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
let base = Number(process.env.E2E_PORT ?? 3210);
const count = Number(process.env.CURIO_E2E_SHARDS ?? 2);
if (!Number.isInteger(count) || count < 1 || count > 4 || !Number.isInteger(base) || base < 1024 || base + 10 * count > 65536) {
  throw new Error('Expected 1–4 shards and ten available ports per shard');
}
if (process.env.E2E_RENDER_ORIGIN || process.env.E2E_TARGET_RENDER_ORIGIN || process.env.E2E_DATABASE_URL ||
    process.env.E2E_DISPOSABLE_POSTGRES || process.env.E2E_SQLITE_PATH) {
  throw new Error('Use test:e2e:built for custom render or database overrides');
}
const dry = process.argv.includes('--list');
// Probe every port the servers bind before starting either shard. Playwright still
// refuses to reuse any existing server if a competing process wins a later race.
async function available(start) {
  const probes = [];
  try {
    for (let offset = 0; offset < count * 10; offset++) {
      const probe = createServer();
      await new Promise((ok, fail) => probe.once('error', fail).listen(start + offset, '127.0.0.1', ok));
      probes.push(probe);
    }
    return true;
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    return false;
  } finally {
    for (const probe of probes) probe.close();
  }
}
if (!dry) {
  for (let attempt = 0; !await available(base); attempt++) {
    if (attempt >= 8) throw new Error('Cannot find a free browser test port range');
    base = 20000 + ((process.pid + attempt) % 500) * 50;
  }
}
const children = new Set();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    process.exitCode = 1;
    for (const child of children) child.kill(signal);
  });
}
mkdirSync('.data', { recursive: true });
const dir = mkdtempSync(resolve('.data', 'inventory-'));
const history = resolve('.data', 'e2e-durations.json');
const weights = new Map();
for (const file of [new URL('e2e-weights.json', import.meta.url), history]) {
  try {
    for (const [name, ms] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) {
      if (Number.isFinite(ms) && ms > 0) weights.set(name, ms);
    }
  } catch { /* Missing timings use test counts. */ }
}

async function collect(index, files = []) {
  if (process.exitCode) throw new Error('Interrupted');
  const manifest = resolve(dir, index + '.json');
  const args = [cli, 'test', '--reporter=' + (index && !dry ? 'list,' : '') + './scripts/e2e-inventory.mjs'];
  const env = { ...process.env, CURIO_INVENTORY: manifest };
  if (!index || dry) args.push('--list');
  if (index) {
    // App, model, MCP fallback and import target use ports +0 through +4.
    const port = base + 10 * (index - 1);
    env.E2E_PORT = String(port);
    env.CURIO_E2E_SHARD = basename(dir) + '-' + index;
    args.push('--output=test-results/' + env.CURIO_E2E_SHARD);
    for (const name of files) args.push('(?:^|/)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$');
  }
  const status = await new Promise((ok, fail) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', env });
    children.add(child);
    child.on('error', fail);
    child.on('close', code => { children.delete(child); ok(code); });
  });
  if (status !== 0) throw new Error('Playwright failed for shard ' + index);
  return JSON.parse(readFileSync(manifest, 'utf8'));
}

try {
  const inventory = await collect(0);
  const missing = new Set(inventory.map(row => row.id));
  if (!missing.size || missing.size !== inventory.length) throw new Error('Empty or duplicate test inventory');
  const sizes = new Map();
  for (const { file } of inventory) sizes.set(file, (sizes.get(file) ?? 0) + 1);
  const cost = name => weights.get(name) ?? 2500 * sizes.get(name);
  const bins = Array.from({ length: Math.min(count, sizes.size) }, () => ({ files: [], ms: 0 }));
  for (const name of [...sizes.keys()].sort().sort((a, b) => cost(b) - cost(a))) {
    const bin = bins.reduce((a, b) => a.ms <= b.ms ? a : b);
    bin.files.push(name);
    bin.ms += cost(name);
  }
  console.log('Estimated test seconds per shard:', bins.map(b => Math.round(b.ms / 1000)));
  const runs = await Promise.allSettled(bins.map((b, i) => collect(i + 1, b.files)));
  const times = Object.create(null);
  for (const run of runs) {
    if (run.status === 'rejected') throw run.reason;
    for (const { id, file, ms, ran } of run.value) {
      if (!missing.delete(id) || (!dry && !ran)) throw new Error('Unexpected, duplicated or unreported test: ' + id);
      times[file] = (times[file] ?? 0) + ms;
    }
  }
  if (missing.size) throw new Error('Missing ' + missing.size + ' Playwright tests');
  console.log('Verified inventory:', inventory.length, 'tests in', sizes.size, 'files');
  if (!dry && !process.exitCode) {
    writeFileSync(resolve(dir, 'times.json'), JSON.stringify(times));
    renameSync(resolve(dir, 'times.json'), history);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

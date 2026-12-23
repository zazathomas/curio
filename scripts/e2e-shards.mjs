// Build once before invoking. File groups keep beforeAll and serial suites together.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { availableParallelism } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
let base = Number(process.env.E2E_PORT ?? 3210);
// `--shard=N/M` runs only job N of M (1-indexed) and is what CI uses. `--parallel=K` splits every
// job into K bins that run side by side, each with its own server, ports, database and browser.
// Without it the whole suite is split locally into an auto-scaled bin count (2-4) or
// CURIO_E2E_SHARDS when explicitly set.
const shardArg = process.argv.find((arg) => arg.startsWith('--shard='));
const parallelArg = process.argv.find((arg) => arg.startsWith('--parallel='));
const parallel = parallelArg === undefined ? 1 : Number(parallelArg.slice('--parallel='.length));
if (!Number.isInteger(parallel) || parallel < 1 || parallel > 4 || (parallelArg !== undefined && shardArg === undefined)) {
  throw new Error('Expected --parallel=1-4 together with --shard=N/M');
}
const reuseWebDist = process.argv.includes('--reuse-web-dist');
if (reuseWebDist && process.env.E2E_WEB_DIST_PATH?.trim()) {
  throw new Error('--reuse-web-dist cannot be combined with E2E_WEB_DIST_PATH');
}
let shard = null;
let count;
if (shardArg !== undefined) {
  const match = /^--shard=(\d+)\/(\d+)$/.exec(shardArg);
  if (!match) throw new Error('Expected --shard=N/M with 1 <= N <= M');
  shard = Number(match[1]);
  count = Number(match[2]);
  if (!Number.isInteger(shard) || shard < 1 || shard > count) {
    throw new Error(`Expected shard 1-${count}, received ${match[1]}`);
  }
  count *= parallel;
} else {
  const countEnv = process.env.CURIO_E2E_SHARDS?.trim();
  count = countEnv ? Number(countEnv) : Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)));
}
if (!Number.isInteger(count) || count < 1 || count > 8 || !Number.isInteger(base) || base < 1024 || base + 10 * count > 65536) {
  throw new Error('Expected 1-8 shards and ten available ports per shard');
}
if (process.env.E2E_RENDER_ORIGIN || process.env.E2E_TARGET_RENDER_ORIGIN || process.env.E2E_DATABASE_URL ||
    process.env.E2E_DISPOSABLE_POSTGRES || process.env.E2E_SQLITE_PATH) {
  throw new Error('Use test:e2e:built for custom render or database overrides');
}
const dry = process.argv.includes('--list');
// Probe every port the selected servers bind before starting. Playwright still
// refuses to reuse any existing server if a competing process wins a later race.
async function available(start, span) {
  const probes = [];
  try {
    for (let offset = 0; offset < span; offset++) {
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
  // Independent shard invocations get disjoint ten-port ranges so they can share a host.
  const span = shard ? 10 * parallel : count * 10;
  for (let attempt = 0; !await available(shard ? base + 10 * parallel * (shard - 1) : base, span); attempt++) {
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
const WEB_ROOT = fileURLToPath(new URL('../apps/web', import.meta.url));
let webDistPath = dry ? undefined : process.env.E2E_WEB_DIST_PATH?.trim() || undefined;

/** Run `vite build` once for the web app into `outDir`. */
async function buildWebAppOnce(outDir) {
  const vitePackage = createRequire(resolve(WEB_ROOT, 'package.json')).resolve('vite/package.json');
  const viteBin = resolve(dirname(vitePackage), 'bin', 'vite.js');
  await new Promise((ok, fail) => {
    const build = spawn(process.execPath, [viteBin, 'build', '--outDir', outDir, '--emptyOutDir'], {
      cwd: WEB_ROOT,
      stdio: 'inherit',
    });
    build.on('error', fail);
    build.on('close', (code, signal) => {
      if (code === 0) ok();
      else fail(new Error(`vite build exited with ${signal ?? `code ${code}`}`));
    });
  });
}

if (!dry) {
  // Every shard serves one immutable, run-private snapshot instead of rebuilding the SPA N times.
  const snapshot = resolve(dir, 'web-dist');
  if (reuseWebDist) {
    const source = resolve(WEB_ROOT, 'dist');
    if (!existsSync(resolve(source, 'index.html'))) {
      throw new Error('--reuse-web-dist requires a completed @curio/web build at apps/web/dist');
    }
    rmSync(snapshot, { recursive: true, force: true });
    cpSync(source, snapshot, { recursive: true });
    webDistPath = snapshot;
  } else if ((!shard || parallel > 1) && !webDistPath) {
    rmSync(snapshot, { recursive: true, force: true });
    await buildWebAppOnce(snapshot);
    webDistPath = snapshot;
  }
  if (webDistPath) {
    webDistPath = resolve(webDistPath);
    if (!existsSync(resolve(webDistPath, 'index.html'))) {
      throw new Error(`Web dist snapshot is missing index.html: ${webDistPath}`);
    }
  }
}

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
    if (webDistPath) env.E2E_WEB_DIST_PATH = webDistPath;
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

/** Deterministic weighted largest-first bin packing over every inventoried file. */
function packBins(sizes, binCount) {
  const cost = name => weights.get(name) ?? 2500 * sizes.get(name);
  const bins = Array.from({ length: binCount }, () => ({ files: [], ms: 0 }));
  for (const name of [...sizes.keys()].sort().sort((a, b) => cost(b) - cost(a))) {
    const bin = bins.reduce((a, b) => a.ms <= b.ms ? a : b);
    bin.files.push(name);
    bin.ms += cost(name);
  }
  return bins;
}

try {
  const inventory = await collect(0);
  const missing = new Set(inventory.map(row => row.id));
  if (!missing.size || missing.size !== inventory.length) throw new Error('Empty or duplicate test inventory');
  const sizes = new Map();
  for (const { file } of inventory) sizes.set(file, (sizes.get(file) ?? 0) + 1);
  // A single shard must see the same bin layout as every other shard invocation.
  const bins = packBins(sizes, shard ? count : Math.min(count, sizes.size));
  const packed = new Set(bins.flatMap(b => b.files));
  if (packed.size !== sizes.size || bins.reduce((n, b) => n + b.files.length, 0) !== sizes.size) {
    throw new Error('Shard assignment lost or duplicated test files');
  }
  console.error('Estimated test seconds per shard:', bins.map(b => Math.round(b.ms / 1000)));
  if (shard) {
    const mine = Array.from({ length: parallel }, (_, offset) => (shard - 1) * parallel + offset + 1);
    if (dry) {
      // Print only assigned paths so the listing stays pipeable.
      for (const index of mine) for (const name of bins[index - 1].files) console.log(name);
    } else {
      // Verify strictly against each bin's assignment: an orphaned file in no bin, or a file
      // claimed by two bins, fails the run instead of silently passing.
      const runs = await Promise.allSettled(mine.map(async (index) => {
        const { files } = bins[index - 1];
        if (!files.length) return;
        const label = 'bin ' + index + '/' + count;
        const expected = new Set(inventory.filter(row => files.includes(row.file)).map(row => row.id));
        const assigned = expected.size;
        if (!assigned) throw new Error(label + ' has no inventoried tests');
        for (const { id, ran } of await collect(index, files)) {
          if (!expected.delete(id) || !ran) throw new Error('Unexpected, duplicated or unreported test: ' + id);
        }
        if (expected.size) throw new Error('Missing ' + expected.size + ' Playwright tests from ' + label);
        console.error('Verified inventory for ' + label + ':', assigned, 'tests in', files.length, 'files');
      }));
      const failed = runs.find((run) => run.status === 'rejected');
      if (failed) throw failed.reason;
    }
  } else {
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
    console.error('Verified inventory:', inventory.length, 'tests in', sizes.size, 'files');
    if (!dry && !process.exitCode) {
      writeFileSync(resolve(dir, 'times.json'), JSON.stringify(times));
      renameSync(resolve(dir, 'times.json'), history);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

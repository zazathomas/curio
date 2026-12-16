// Compare against Zee's current task base, including staged, unstaged, and new files.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const base = process.env.ZEE_TASK_BASE;
if (!base || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) throw new Error('ZEE_TASK_BASE must be the task base commit SHA');

// E2E sharding weights must stay in lockstep with the spec directory: a deleted spec leaves a
// stale key behind, and a new spec without a weight silently unbalances the CI shards.
const e2eSpecs = readdirSync(new URL('../e2e/', import.meta.url))
  .filter((name) => name.endsWith('.spec.ts'))
  .map((name) => `e2e/${name}`);
const e2eWeights = JSON.parse(readFileSync(new URL('./e2e-weights.json', import.meta.url), 'utf8'));
const staleWeights = Object.keys(e2eWeights).filter((key) => !e2eSpecs.includes(key));
const missingWeights = e2eSpecs.filter((spec) => !(spec in e2eWeights));
if (staleWeights.length || missingWeights.length) {
  throw new Error(
    'e2e-weights.json is out of sync with e2e/*.spec.ts' +
      (staleWeights.length ? `; stale: ${staleWeights.join(', ')}` : '') +
      (missingWeights.length ? `; missing: ${missingWeights.join(', ')}` : ''),
  );
}

const files = (...args) => execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);
const changed = [...files('diff', '--name-only', '--no-renames', '-z', base, '--'), ...files('ls-files', '--others', '--exclude-standard', '-z')];
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit' });
// The publication also embeds pages outside docs/, including the agent skill.
const published = new Set(JSON.parse(readFileSync(new URL('./docs-artifact/pages.json', import.meta.url), 'utf8')).map(page => page.path));
const docs = changed.some(p => published.has(p) || /^(README\.md$|docs\/|scripts\/(docs-artifact\/|sync-docs-artifact))/.test(p));
const skill = changed.some(p => /^(packages\/curio-mcp|skills\/curio)\/SKILL\.md$/.test(p));
if (docs || skill) run('cmp', 'packages/curio-mcp/SKILL.md', 'skills/curio/SKILL.md');

const sharedChanged = changed.some(p => p.startsWith('packages/shared/'));
const vendorChanged = changed.some(p => p === 'scripts/build-vendor.ts' || p.startsWith('apps/web/src/kit/'));
if (sharedChanged) run('pnpm', '--filter', '@curio/shared', 'build');

const suites = new Set(changed.filter(p => /^e2e\/[\w-]+\.spec\.ts$/.test(p) && existsSync(p)));
for (const [paths, spec] of [
  [/\/(BrowserChecks|browserChecks|browser-checks)\./i, 'browser-checks'],
  [/\/(SlideProposalDiff|slideComparison|slide-proposal-diff|proposals|ProposalsDrawer)\./, 'slide-proposal-review'],
  [/\/(handoff|ReviewItemHandoff|ReviewInboxPage|CommentRail|ProposalsDrawer)\./, 'review-handoff'],
  [/\/(RefreshFreshness|refresh|refresh-freshness)\./, 'refresh-freshness'],
  [/\/(RefreshFreshness|refresh|refresh-freshness)\./, 'phase4-collab'],
  [/\/(ArtifactDependencies|dependencies|HistoryPage)\./, 'artifact-dependencies'],
]) {
  if (changed.some(p => paths.test(p))) suites.add(`e2e/${spec}.spec.ts`);
}

// Deduplicate specs already executed by an earlier explicit Playwright command in the same Zee gate.
const gateCommands = (process.env.ZEE_GATE_COMMANDS ?? '').split('\n');
const selfIdx = gateCommands.findIndex(c => /\bzee:task:e2e\b|zee-task-checks\.mjs/.test(c));
for (const priorCmd of (selfIdx >= 0 ? gateCommands.slice(0, selfIdx) : [])) {
  if (!/\b(playwright\s+test|test:e2e(?::built)?)\b/.test(priorCmd) || /--grep\b|-g\b/.test(priorCmd)) continue;
  for (const m of priorCmd.matchAll(/\be2e\/[\w-]+\.spec\.ts\b/g)) suites.delete(m[0]);
}

const needDocsSmoke = docs && !suites.has('e2e/sandbox.spec.ts');
if (suites.size || needDocsSmoke) {
  // e2e/server.ts compiles @curio/web into .data/e2e-web-dist and loads @curio/server via tsx,
  // so only the vendored browser runtime bundle is needed here (full 6-package build runs in final gate).
  if (vendorChanged || !existsSync('apps/server/vendor/manifest.json')) {
    run('pnpm', 'build:vendor');
  }
  if (suites.size) run('pnpm', 'exec', 'playwright', 'test', ...suites);
  if (needDocsSmoke) {
    run('pnpm', 'exec', 'playwright', 'test', 'e2e/sandbox.spec.ts', '--grep', 'renders the repo docs bundle offline');
  }
}

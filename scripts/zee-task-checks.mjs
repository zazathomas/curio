// Compare against Zee's current task base, including staged, unstaged, and new files.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const base = process.env.ZEE_TASK_BASE;
if (!base || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) throw new Error('ZEE_TASK_BASE must be the task base commit SHA');
const files = (...args) => execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);
const changed = [...files('diff', '--name-only', '--no-renames', '-z', base, '--'), ...files('ls-files', '--others', '--exclude-standard', '-z')];
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit' });
// The publication also embeds pages outside docs/, including the agent skill.
const published = new Set(JSON.parse(readFileSync(new URL('./docs-artifact/pages.json', import.meta.url), 'utf8')).map(page => page.path));
const docs = changed.some(p => published.has(p) || /^(README\.md$|docs\/|scripts\/(docs-artifact\/|sync-docs-artifact))/.test(p));
const skill = changed.some(p => /^(packages\/curio-mcp|skills\/curio)\/SKILL\.md$/.test(p));
if (docs || skill) run('cmp', 'packages/curio-mcp/SKILL.md', 'skills/curio/SKILL.md');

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
if (docs || suites.size) {
  run('pnpm', 'build');
  if (suites.size) run('pnpm', 'exec', 'playwright', 'test', ...suites);
  if (docs && !suites.has('e2e/sandbox.spec.ts')) {
    run('pnpm', 'exec', 'playwright', 'test', 'e2e/sandbox.spec.ts', '--grep', 'renders the repo docs bundle offline');
  }
} else if (changed.some(p => p.startsWith('packages/shared/'))) {
  run('pnpm', '--filter', '@curio/shared', 'build');
}

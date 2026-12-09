import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../zee-task-checks.mjs', import.meta.url));
let cwd, env;
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const run = (extraEnv = {}) => execFileSync(process.execPath, [script], { cwd, env: { ...env, ...extraEnv }, stdio: 'pipe' });
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'curio-task-gate-'));
  git('init', '-q');
  git('-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base');
  env = { ...process.env, ZEE_TASK_BASE: git('rev-parse', 'HEAD'), ZEE_GATE_COMMANDS: '', PATH: `${cwd}:${process.env.PATH}` };
  writeFileSync(join(cwd, 'pnpm'), '#!/bin/sh\necho "$*" >> commands\n', { mode: 0o700 });
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

it('warms vendor only when missing and runs changed + related suites without a full 6-package build', () => {
  mkdirSync(join(cwd, 'e2e'));
  writeFileSync(join(cwd, 'e2e/new.spec.ts'), '');
  mkdirSync(join(cwd, 'components'));
  writeFileSync(join(cwd, 'components/SlideProposalDiff.tsx'), '');
  git('add', 'components');
  run();
  expect(readFileSync(join(cwd, 'commands'), 'utf8').trim().split('\n')).toEqual([
    'build:vendor',
    'exec playwright test e2e/new.spec.ts e2e/slide-proposal-review.spec.ts',
  ]);

  // With vendor already present (symlinked worktree) and new.spec.ts already run earlier in the gate:
  writeFileSync(join(cwd, 'commands'), '');
  mkdirSync(join(cwd, 'apps/server/vendor'), { recursive: true });
  writeFileSync(join(cwd, 'apps/server/vendor/manifest.json'), '{}');
  run({ ZEE_GATE_COMMANDS: 'pnpm exec playwright test e2e/new.spec.ts\npnpm zee:task:e2e' });
  expect(readFileSync(join(cwd, 'commands'), 'utf8').trim().split('\n')).toEqual([
    'exec playwright test e2e/slide-proposal-review.spec.ts',
  ]);
});

it('rebuilds a changed shared package without starting a browser', () => {
  mkdirSync(join(cwd, 'packages/shared'), { recursive: true });
  writeFileSync(join(cwd, 'packages/shared/index.ts'), '');
  run();
  expect(readFileSync(join(cwd, 'commands'), 'utf8')).toBe('--filter @curio/shared build\n');
});

it('requires identical skills and exercises docs publication without running every browser test', () => {
  for (const dir of ['packages/curio-mcp', 'skills/curio']) mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(join(cwd, 'README.md'), 'docs');
  writeFileSync(join(cwd, 'packages/curio-mcp/SKILL.md'), 'new');
  writeFileSync(join(cwd, 'skills/curio/SKILL.md'), 'old');
  git('add', 'README.md', 'packages', 'skills');
  expect(() => run()).toThrow();
  writeFileSync(join(cwd, 'skills/curio/SKILL.md'), 'new');
  run();
  expect(readFileSync(join(cwd, 'commands'), 'utf8').trim().split('\n')).toEqual([
    'build:vendor',
    'exec playwright test e2e/sandbox.spec.ts --grep renders the repo docs bundle offline',
  ]);
});

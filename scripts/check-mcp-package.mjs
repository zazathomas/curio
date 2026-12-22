#!/usr/bin/env node
/**
 * Pack `curio-mcp` into a clean temporary project, install the tarball, and validate every
 * documented invocation against the installed binary's own help text. Never publishes.
 */

import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  MIN_DOCUMENTED_COMMANDS,
  extractDocumentedCommands,
  loadDocumentedSources,
  parseHelpUsage,
  validateDocumentedCommands,
} from './lib/documented-commands.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const packageDir = path.join(repoRoot, 'packages/curio-mcp');
const distDir = path.join(packageDir, 'dist');
const distCli = path.join(distDir, 'cli.js');
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const SENSITIVE_ENV = [
  'CURIO_CONFIG_DIR',
  'CURIO_TOKEN',
  'CURIO_URL',
  'GITHUB_TOKEN',
  'NODE_AUTH_TOKEN',
  'NPM_AUTH_TOKEN',
  'NPM_TOKEN',
];

function sanitizedEnv(emptyUserConfig) {
  const env = { ...process.env };
  for (const key of SENSITIVE_ENV) delete env[key];
  env.npm_config_userconfig = emptyUserConfig;
  env.npm_config_update_notifier = 'false';
  return env;
}

async function runNpm(args, cwd, env) {
  try {
    return await execFileAsync(npmCommand, args, { cwd, env, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    const stderr =
      error && typeof error === 'object' && 'stderr' in error ? String(error.stderr).trim() : '';
    throw new Error(`npm ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`);
  }
}

async function runInstalledHelp(installedBin, args, cwd, env) {
  try {
    const { stdout, stderr } = await execFileAsync(installedBin, args, { cwd, env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      return {
        code: typeof error.code === 'number' ? error.code : 1,
        stdout: 'stdout' in error ? String(error.stdout ?? '') : '',
        stderr: 'stderr' in error ? String(error.stderr ?? '') : '',
      };
    }
    throw error;
  }
}

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (!(await pathExists(distDir)) || !(await pathExists(distCli))) {
    throw new Error('packages/curio-mcp/dist is missing. Run `pnpm --filter curio-mcp build` first.');
  }

  const tempRoot = await mkdtemp(path.join(tmpdir(), 'curio-mcp-package-'));
  try {
    const packDir = path.join(tempRoot, 'pack');
    const projectDir = path.join(tempRoot, 'project');
    const emptyUserConfig = path.join(tempRoot, 'npmrc');
    await mkdir(packDir);
    await mkdir(projectDir);
    await writeFile(emptyUserConfig, '', 'utf8');
    const env = sanitizedEnv(emptyUserConfig);

    await runNpm(['pack', '--pack-destination', packDir, '--json'], packageDir, env);
    const tarballs = (await readdir(packDir)).filter((name) => name.endsWith('.tgz'));
    if (tarballs.length !== 1) {
      throw new Error(`Expected one tarball from npm pack, found ${tarballs.length}.`);
    }
    const tarballPath = path.join(packDir, tarballs[0]);
    await writeFile(
      path.join(projectDir, 'package.json'),
      `${JSON.stringify({ name: 'curio-mcp-package-check', private: true, version: '0.0.0' }, null, 2)}\n`,
      'utf8',
    );
    await runNpm(
      ['install', tarballPath, '--ignore-scripts', '--no-audit', '--no-fund', '--no-save'],
      projectDir,
      env,
    );

    const installedPackageDir = path.join(projectDir, 'node_modules', 'curio-mcp');
    const installedCli = path.join(installedPackageDir, 'dist', 'cli.js');
    const installedBin = path.join(
      projectDir,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'curio-mcp.cmd' : 'curio-mcp',
    );
    const runHelp = (args) =>
      process.platform === 'win32'
        ? runInstalledHelp(process.execPath, [installedCli, ...args], projectDir, env)
        : runInstalledHelp(installedBin, args, projectDir, env);

    const help = await runHelp(['help']);
    if (help.code !== 0) {
      throw new Error(`Installed curio-mcp help exited ${help.code}: ${help.stderr || help.stdout}`);
    }
    const agentHelp = await runHelp(['agent', 'help']);
    if (agentHelp.code !== 0) {
      throw new Error(
        `Installed curio-mcp agent help exited ${agentHelp.code}: ${agentHelp.stderr || agentHelp.stdout}`,
      );
    }

    const packageErrors = [];
    if (!(await pathExists(path.join(installedPackageDir, 'SKILL.md')))) {
      packageErrors.push('packed package is missing SKILL.md');
    }
    const expectedReferences = (await readdir(path.join(packageDir, 'references')))
      .filter((name) => name.endsWith('.md'))
      .sort();
    const installedReferenceDir = path.join(installedPackageDir, 'references');
    const installedReferences = (await pathExists(installedReferenceDir))
      ? await readdir(installedReferenceDir)
      : [];
    for (const reference of expectedReferences) {
      if (!installedReferences.includes(reference)) {
        packageErrors.push(`packed package is missing references/${reference}`);
      }
    }
    if (expectedReferences.length === 0) {
      packageErrors.push('packages/curio-mcp/references has no Markdown files');
    }

    const usage = parseHelpUsage(help.stdout, agentHelp.stdout);
    const sources = await loadDocumentedSources(repoRoot);
    const { commands, pinned } = extractDocumentedCommands(sources);
    if (commands.length < MIN_DOCUMENTED_COMMANDS) {
      packageErrors.push(
        `found only ${commands.length} documented commands (expected at least ${MIN_DOCUMENTED_COMMANDS})`,
      );
    }
    const validation = validateDocumentedCommands(commands, usage);
    const errors = [...packageErrors, ...validation.errors];
    if (errors.length > 0) {
      for (const error of errors) console.error(error);
      console.error(`curio-mcp package check failed with ${errors.length} error(s).`);
      process.exitCode = 1;
      return;
    }

    const installedPackage = JSON.parse(
      await readFile(path.join(installedPackageDir, 'package.json'), 'utf8'),
    );
    console.log(
      `Validated ${validation.checked} documented commands (skipped ${pinned.length} pinned) ` +
        `against installed ${installedPackage.name}@${installedPackage.version}.`,
    );
    console.log(`Included SKILL.md and ${expectedReferences.length} references/*.md files.`);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

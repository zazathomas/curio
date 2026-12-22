/**
 * Keeps documented `curio-mcp` invocations true to the source CLI's own help text.
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  extractDocumentedCommands,
  loadDocumentedSources,
  MIN_DOCUMENTED_COMMANDS,
  parseHelpUsage,
  validateDocumentedCommands,
  type DocumentedSource,
  type HelpUsage,
} from '../../../scripts/lib/documented-commands.mjs';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', cliPath, ...args], { cwd: repoRoot });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

let usage: HelpUsage;
const acceptedFlagsByCommand = new Map<string, string[]>();

function acceptedFlagsFromError(stderr: string): string[] | null {
  const match = /Accepted options: (.*?)\. Run /.exec(stderr);
  if (!match) return null;
  const list = match[1]!;
  return list === 'none' ? [] : list.split(', ').map((flag) => flag.replace(/^--/, ''));
}

beforeAll(async () => {
  const help = await runCli(['help']);
  expect(help.code, help.stderr).toBe(0);
  const agentHelp = await runCli(['agent', 'help']);
  expect(agentHelp.code, agentHelp.stderr).toBe(0);
  usage = parseHelpUsage(help.stdout, agentHelp.stdout);
  for (const command of usage.commands.keys()) {
    const result = await runCli([command, '--bogus-flag']);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain(`Unknown option --bogus-flag for \`curio-mcp ${command}\``);
    const accepted = acceptedFlagsFromError(result.stderr);
    expect(accepted, result.stderr).not.toBeNull();
    acceptedFlagsByCommand.set(command, accepted ?? []);
  }
});

function extract(text: string, file = 'fixture.md', kind: 'markdown' | 'typescript' = 'markdown') {
  return extractDocumentedCommands([{ file, kind, text }]);
}

function validateFixture(text: string, kind: 'markdown' | 'typescript' = 'markdown') {
  const { commands } = extract(text, 'fixture.md', kind);
  return { commands, result: validateDocumentedCommands(commands, usage) };
}

describe('documented curio-mcp commands', () => {
  it('validates all real docs and command strings against the source CLI help', async () => {
    const sources: DocumentedSource[] = await loadDocumentedSources(repoRoot);
    const { commands, pinned } = extractDocumentedCommands(sources);
    expect(commands.length).toBeGreaterThanOrEqual(MIN_DOCUMENTED_COMMANDS);
    expect(pinned.length).toBeGreaterThanOrEqual(1);
    expect(pinned.every((entry) => entry.pinnedVersion !== null)).toBe(true);

    const result = validateDocumentedCommands(commands, usage);
    expect(result.errors).toEqual([]);
    expect(result.checked).toBe(commands.length);
  });
  it('accepts exactly the flags listed on each help usage line', () => {
    expect(acceptedFlagsByCommand.size).toBe(usage.commands.size);
    for (const [command, entry] of usage.commands) {
      expect([...(acceptedFlagsByCommand.get(command) ?? [])].sort(), `curio-mcp ${command}`).toEqual(
        [...entry.flags].sort(),
      );
    }
  });
});

describe('command extractor', () => {
  it('handles fences, continuations, inline code, quotes, comments, node and pinned versions', () => {
    const text = [
      '# Guide',
      '',
      'Run `npx -y curio-mcp list --scope mine --json # trailing comment` in a shell.',
      '',
      '```bash',
      'npx -y curio-mcp login \\',
      '  --url https://curio.example.com \\',
      '  --scope "curio:read curio:write" # scoped',
      'node packages/curio-mcp/dist/cli.js doctor --url https://curio.example.com --json',
      'npx -y curio-mcp agent service install --dry-run',
      '```',
      '',
      'Ignore `pnpm --filter curio-mcp build`, package paths like `packages/curio-mcp/test/cli.test.ts`, and config arrays.',
      '```json',
      '{ "args": ["-y", "curio-mcp"] }',
      '```',
      '',
      '`curio-mcp@1.0.0 doctor` is pinned.',
    ].join('\n');
    const { commands, pinned } = extract(text);
    expect(commands.map((entry) => [entry.command, entry.agentSubcommand, entry.serviceAction, entry.flags])).toEqual([
      ['list', null, null, ['scope', 'json']],
      ['login', null, null, ['url', 'scope']],
      ['doctor', null, null, ['url', 'json']],
      ['agent', 'service', 'install', ['dry-run']],
    ]);
    expect(commands[0]).toMatchObject({ file: 'fixture.md', line: 3 });
    expect(commands[1]).toMatchObject({ file: 'fixture.md', line: 6 });
    expect(pinned).toHaveLength(1);
    expect(pinned[0]).toMatchObject({ file: 'fixture.md', line: 18, pinnedVersion: '1.0.0' });
  });

  it('extracts bare proxy invocations without treating package paths as commands', () => {
    const { commands, pinned } = extract('`curio-mcp` and packages/curio-mcp/README.md');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ file: 'fixture.md', line: 1, command: null, flags: [] });
    expect(pinned).toEqual([]);
  });

  it('extracts bare invocations, TypeScript command strings and JSX text while ignoring config arrays', () => {
    const text = [
      "const cli = 'node packages/curio-mcp/dist/cli.js';",
      'const login = `${cli} login --url ${origin}`;',
      "const snippet = { code: 'npx -y curio-mcp' };",
      '// npx -y curio-mcp frobnicate is a comment.',
      "const config = JSON.stringify({ mcpServers: { curio: { command: 'npx', args: ['-y', 'curio-mcp@1.0.0'] } } });",
      'const jsx = <code>npx -y curio-mcp agent start</code>;',
    ].join('\n');
    const { commands, pinned } = extract(text, 'fixture.tsx', 'typescript');
    expect(commands.map((entry) => [entry.line, entry.command, entry.agentSubcommand, entry.flags])).toEqual([
      [1, null, null, []],
      [2, 'login', null, ['url']],
      [3, null, null, []],
      [6, 'agent', 'start', []],
    ]);
    expect(pinned).toEqual([]);
  });
});

describe('command validator', () => {
  it('rejects a bogus command instead of silently skipping it', () => {
    const { commands, result } = validateFixture('`curio-mcp frobnicate`');
    expect(commands).toHaveLength(1);
    expect(result.errors.join('\n')).toContain('unknown command "frobnicate"');
  });

  it('rejects a bogus flag', () => {
    const { result } = validateFixture('`curio-mcp list --bogus`');
    expect(result.errors.join('\n')).toContain('unknown flag "--bogus" for "curio-mcp list"');
  });

  it('rejects a bogus agent subcommand', () => {
    const { result } = validateFixture('`curio-mcp agent frobnicate`');
    expect(result.errors.join('\n')).toContain('unknown agent subcommand "frobnicate"');
  });

  it('rejects a bogus service action', () => {
    const { result } = validateFixture('`curio-mcp agent service frobnicate`');
    expect(result.errors.join('\n')).toContain('unknown agent service action "frobnicate"');
  });

  it('rejects an unrecognised package version instead of skipping it', () => {
    const { commands, result } = validateFixture('`npx -y curio-mcp@latest login`');
    expect(commands).toHaveLength(1);
    expect(result.errors.join('\n')).toContain('unknown command "curio-mcp@latest"');
  });

  it('accepts valid agent and service flags from the usage lines', () => {
    const { result } = validateFixture(
      '`npx -y curio-mcp agent service install --dry-run` and `curio-mcp login --url https://curio.example.com --scope "curio:read"`',
    );
    expect(result.errors).toEqual([]);
    expect(result.checked).toBe(2);
  });
});

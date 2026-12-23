/**
 * CLI UX for configuring and operating always-on Curio agents:
 *  - interactive `agent init` (detects runner CLIs) + non-interactive backward compatibility
 *  - `agent add` / `remove` / `list` / `prune` (dry-run, active session protection)
 *  - `agent doctor` per-runner MCP config detection and `--probe-sse`
 *  - `agent service install|uninstall|status|restart|logs` for launchd and systemd (no secret leakage)
 *  - SIGHUP config hot reload
 */

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { credentialsDir } from '../src/credentials.js';
import {
  ALWAYS_ON_AGENT_TOOLS,
  attachSighupReload,
  probeAgentSse,
  runAgentCommand,
  type AgentCliDeps,
  type AgentPrompt,
} from '../src/agent/cli.js';
import { ALL_TOOLS, SCOPE, TOOL_SCOPES } from '../../shared/src/scopes.js';
import {
  AGENT_SERVICE_LABEL,
  AGENT_SERVICE_UNIT_NAME,
  assertNoEmbeddedSecrets,
  renderAgentServiceUnit,
  resolveAgentServicePaths,
  runAgentServiceCommand,
} from '../src/agent/service.js';
import type { AgentSupervisor } from '../src/agent/supervisor.js';
import type { AgentsConfig } from '../src/agent/config.js';
import type { TokenProvider } from '../src/agent/token-provider.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const savedConfigDir = process.env.CURIO_CONFIG_DIR;
const savedPath = process.env.PATH;
const savedToken = process.env.CURIO_TOKEN;
let tempDir = '';

afterEach(async () => {
  process.env.CURIO_CONFIG_DIR = savedConfigDir;
  process.env.PATH = savedPath;
  process.env.CURIO_TOKEN = savedToken;
  vi.restoreAllMocks();
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = '';
});

async function makeTempDir(prefix: string): Promise<string> {
  tempDir = await mkdtemp(path.join(tmpdir(), prefix));
  return tempDir;
}

function collector(): { text: string; write: (text: string) => void } {
  const state = { text: '', write: (_text: string) => undefined as void };
  state.write = (text: string) => {
    state.text += text;
  };
  return state;
}

/** Scripted prompt: answers are consumed in order per prompt kind; an exhausted queue fails the test. */
class ScriptedPrompt implements AgentPrompt {
  closed = false;
  readonly asked: string[] = [];
  constructor(
    readonly inputs: string[] = [],
    readonly selects: string[] = [],
    readonly confirms: boolean[] = [],
  ) {}

  private take<T>(queue: T[], kind: string, question: string): T {
    const value = queue.shift();
    if (value === undefined) throw new Error(`Scripted prompt has no ${kind} left for: ${question}`);
    this.asked.push(`${kind}: ${question} -> ${String(value)}`);
    return value;
  }

  async input(question: string): Promise<string> {
    return this.take(this.inputs, 'input', question);
  }

  async select(question: string): Promise<string> {
    return this.take(this.selects, 'select', question);
  }

  async confirm(question: string): Promise<boolean> {
    return this.take(this.confirms, 'confirm', question);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function writeValidConfig(file: string, extra: Record<string, unknown> = {}): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeJson(file, {
    url: 'https://curio.example.com',
    keep_awake: false,
    agents: [{ name: 'pi-doc', runner: 'pi', cwd: path.dirname(file), catch_all: true }],
    ...extra,
  });
}

/** `runAgentServiceCommand` takes the already-parsed `--flags` map. */
function flags(...entries: Array<[string, string | boolean]>): Map<string, string | boolean> {
  return new Map<string, string | boolean>(entries);
}

/** Pins stdin/stdout to non-TTY so `init` takes its historical non-interactive path. */
function forceNonTty(): () => void {
  const originals = [process.stdin, process.stdout].map((stream) => ({
    stream,
    descriptor: Object.getOwnPropertyDescriptor(stream, 'isTTY'),
  }));
  for (const { stream } of originals) Object.defineProperty(stream, 'isTTY', { value: false, configurable: true });
  return () => {
    for (const { stream, descriptor } of originals) {
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
      else Reflect.deleteProperty(stream, 'isTTY');
    }
  };
}

async function initConfig(configPath: string, cwd: string): Promise<void> {
  await runAgentCommand(['init', '--config', configPath, '--url', 'https://curio.example.com', '--name', 'pi-doc', '--runner', 'pi', '--cwd', cwd]);
}

describe('agent init — interactive wizard', () => {
  it('detects runner CLIs on PATH and walks through runner, handle, cwd, worktree, catch_all, and url', async () => {
    const dir = await makeTempDir('curio-agent-init-');
    process.env.CURIO_CONFIG_DIR = dir;
    const binDir = path.join(dir, 'bin');
    await mkdir(binDir, { recursive: true });
    for (const name of ['pi', 'claude']) {
      const file = path.join(binDir, name);
      await writeFile(file, '#!/bin/sh\nexit 0\n', 'utf8');
      await chmod(file, 0o755);
    }
    process.env.PATH = binDir;

    const workdir = path.join(dir, 'work');
    await mkdir(workdir, { recursive: true });
    const configPath = path.join(dir, 'agents.json');
    const prompt = new ScriptedPrompt(
      ['pi-doc', '', 'claude-ui', workdir, 'https://curio.example.com'],
      ['pi', 'claude'],
      [true, true, true, false, true, false],
    );
    const out = collector();
    const code = await runAgentCommand(['init', '--config', configPath, '--cwd', dir], {
      stdout: out.write,
      prompt,
    });
    expect(code).toBe(0);
    expect(prompt.closed).toBe(true);
    expect(out.text).toContain('Detected agent CLIs on PATH: pi (');
    expect(out.text).toContain(`claude (${path.join(binDir, 'claude')})`);
    expect(out.text).toContain(`Created Curio agent config at ${configPath}`);
    expect(out.text).toContain('Configured agents: @pi-doc (pi), @claude-ui (claude)');

    const config = JSON.parse(await readFile(configPath, 'utf8')) as {
      url: string;
      keep_awake: boolean;
      max_concurrent_runs: number;
      agents: Record<string, unknown>[];
    };
    expect(config.url).toBe('https://curio.example.com');
    expect(config.keep_awake).toBe(true);
    expect(config.max_concurrent_runs).toBe(3);
    expect(config.agents).toHaveLength(2);
    expect(config.agents[0]).toMatchObject({
      name: 'pi-doc',
      runner: 'pi',
      cwd: dir,
      catch_all: true,
      worktree: true,
      timeout_ms: 600_000,
      session_max_turns: 40,
    });
    expect(config.agents[1]).toMatchObject({
      name: 'claude-ui',
      runner: 'claude',
      cwd: workdir,
      catch_all: false,
      worktree: false,
      extra_args: ['--allowedTools', ALWAYS_ON_AGENT_TOOLS.map((tool) => `mcp__curio__${tool}`).join(',')],
    });
    expect(out.text).toContain(
      `Pre-approved Curio tools for @claude-ui: ${ALWAYS_ON_AGENT_TOOLS.join(', ')}; sharing and deleting were not pre-approved.`,
    );
    // Prompts: runner, handle, cwd, worktree, catch_all, preapprove, add-another; then runner, handle, cwd, worktree, preapprove, add-another; url.
    expect(prompt.asked.map((entry) => entry.split(' -> ')[0])).toEqual([
      'select: Which agent CLI should run this agent?',
      'input: Handle for this agent (mentioned in comments as @<handle>)',
      'input: Working directory for @pi-doc',
      'confirm: Run @pi-doc in its own git worktree of ' + dir + '? (recommended for code-editing agents)',
      'confirm: Should @pi-doc answer comments that are not addressed to a specific agent (catch_all)?',
      'confirm: Add another agent?',
      'select: Which agent CLI should run this agent?',
      'input: Handle for this agent (mentioned in comments as @<handle>)',
      'input: Working directory for @claude-ui',
      'confirm: Run @claude-ui in its own git worktree of ' + workdir + '? (recommended for code-editing agents)',
      'confirm: Pre-approve the Curio tools @claude-ui needs (read, comment, create, edit; no sharing or deleting)?',
      'confirm: Add another agent?',
      'input: Curio server URL (leave empty to set it later)',
    ]);
  });

  it('re-asks on invalid answers, rejects duplicate handles, and falls back to a manual runner when nothing is detected', async () => {
    const dir = await makeTempDir('curio-agent-init2-');
    process.env.CURIO_CONFIG_DIR = dir;
    const emptyBin = path.join(dir, 'empty-bin');
    await mkdir(emptyBin, { recursive: true });
    process.env.PATH = emptyBin;
    const configPath = path.join(dir, 'agents.json');
    const prompt = new ScriptedPrompt(
      [
        'nonsense',
        'codex',
        'bad name!',
        'codex-1',
        '/definitely/missing/dir',
        dir,
        'codex',
        'codex-1',
        'codex-2',
        dir,
      ],
      ['__manual__', '__manual__'],
      [false, true, true, false, false],
    );
    const out = collector();
    const code = await runAgentCommand(['init', '--config', configPath, '--url', 'https://curio.example.com'], {
      stdout: out.write,
      prompt,
    });
    expect(code).toBe(0);
    expect(out.text).toContain('No agent CLIs (pi, claude, codex, opencode) were found on PATH');
    expect(out.text).toContain('Unsupported runner "nonsense"');
    expect(out.text).toContain('Agent name may only contain letters, digits, ".", "_", and "-"');
    expect(out.text).toContain('Directory does not exist: /definitely/missing/dir');
    expect(out.text).toContain('An agent named "@codex-1" is already configured here');
    const config = JSON.parse(await readFile(configPath, 'utf8')) as { agents: Record<string, unknown>[] };
    expect(config.agents.map((agent) => agent.name)).toEqual(['codex-1', 'codex-2']);
    expect(config.agents[0]).toMatchObject({ runner: 'codex', cwd: dir, catch_all: true, worktree: false });
    expect(config.agents[1]).toMatchObject({ runner: 'codex', cwd: dir, catch_all: false, worktree: false });
    // Every scripted answer was consumed and --url answered the server question.
    expect(prompt.inputs).toEqual([]);
    expect(prompt.selects).toEqual([]);
    expect(prompt.confirms).toEqual([]);
    expect(prompt.asked.some((entry) => entry.startsWith('input: Curio server URL'))).toBe(false);
  });

  it('keeps the non-interactive flag-only behaviour identical on non-TTY streams (no prompt)', async () => {
    const dir = await makeTempDir('curio-agent-init3-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    const prompt = new ScriptedPrompt([], [], []); // any prompt use throws "no ... left"
    const out = collector();
    const code = await runAgentCommand(
      ['init', '--config', configPath, '--url', 'https://curio.example.com', '--name', 'pi-doc', '--runner', 'pi', '--cwd', dir],
      { stdout: out.write, prompt },
    );
    expect(code).toBe(0);
    expect(prompt.asked).toEqual([]);
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
    expect(config).toMatchObject({
      url: 'https://curio.example.com',
      keep_awake: true,
      max_concurrent_runs: 3,
      max_agent_hops: 8,
      agents: [
        {
          name: 'pi-doc',
          runner: 'pi',
          cwd: dir,
          catch_all: true,
          timeout_ms: 600_000,
          max_output_bytes: 262_144,
          session_max_turns: 40,
          worktree: false,
        },
      ],
    });

    // No flags at all on a non-TTY stream: the historical defaults (runner pi, catch-all) still apply
    // and nothing is ever prompted.
    const restoreTty = forceNonTty();
    const defaultsPath = path.join(dir, 'defaults.json');
    try {
      await runAgentCommand(['init', '--config', defaultsPath, '--cwd', dir], { stdout: out.write });
    } finally {
      restoreTty();
    }
    const defaults = JSON.parse(await readFile(path.join(dir, 'defaults.json'), 'utf8')) as { agents: Record<string, unknown>[] };
    expect(defaults.agents[0]).toMatchObject({ name: 'pi', runner: 'pi', catch_all: true, cwd: dir });

    // --force is required to overwrite.
    await expect(runAgentCommand(['init', '--config', defaultsPath], { stdout: () => undefined })).rejects.toThrow(/already exists/);
    const forced = await runAgentCommand(['init', '--config', defaultsPath, '--force'], { stdout: () => undefined });
    expect(forced).toBe(0);
  });

  it('refuses an unsupported --runner and closes the prompt even when a later step fails', async () => {
    const dir = await makeTempDir('curio-agent-init4-');
    process.env.CURIO_CONFIG_DIR = dir;
    await expect(
      runAgentCommand(['init', '--config', path.join(dir, 'a.json'), '--runner', 'unknown-cli'], { stdout: () => undefined }),
    ).rejects.toThrow(/Unsupported --runner "unknown-cli"/);

    // Interactive run whose script runs out of answers: the prompt is still closed.
    const prompt = new ScriptedPrompt(['codex', 'codex-x', dir], ['__manual__'], []);
    await expect(
      runAgentCommand(['init', '--config', path.join(dir, 'b.json')], { stdout: () => undefined, prompt }),
    ).rejects.toThrow(/Scripted prompt has no confirm left for: Run @codex-x in its own git worktree/);
    expect(prompt.closed).toBe(true);
    await expect(readFile(path.join(dir, 'b.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('agent add / remove / list', () => {
  it('add appends a validated agent without touching existing agents or unknown keys', async () => {
    const dir = await makeTempDir('curio-agent-add-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    await initConfig(configPath, dir);
    const original = JSON.parse(await readFile(configPath, 'utf8')) as { agents: unknown[] };
    // Unknown keys (forward compatibility) must survive an add untouched.
    await writeJson(configPath, { ...original, custom_note: 'keep me', agents: [{ ...(original.agents[0] as object), custom_agent_key: 1 }] });

    const out = collector();
    const code = await runAgentCommand(
      [
        'add',
        '--name',
        'claude-ui',
        '--runner',
        'claude',
        '--cwd',
        dir,
        '--model',
        'claude-sonnet-4-5',
        '--system',
        'Focus on docs.',
        '--worktree',
        '--config',
        configPath,
      ],
      { stdout: out.write },
    );
    expect(code).toBe(0);
    expect(out.text).toContain('Added @claude-ui (claude, model claude-sonnet-4-5) to ' + configPath);

    const after = JSON.parse(await readFile(configPath, 'utf8')) as {
      custom_note: string;
      agents: Record<string, unknown>[];
    };
    expect(after.custom_note).toBe('keep me');
    expect(after.agents).toHaveLength(2);
    expect(after.agents[0]).toEqual({ ...(original.agents[0] as object), custom_agent_key: 1 });
    expect(after.agents[1]).toEqual({
      name: 'claude-ui',
      runner: 'claude',
      cwd: dir,
      model: 'claude-sonnet-4-5',
      system: 'Focus on docs.',
      extra_args: ['--allowedTools', ALWAYS_ON_AGENT_TOOLS.map((tool) => `mcp__curio__${tool}`).join(',')],
      catch_all: false,
      worktree: true,
    });
  });

  it('add rejects duplicate handles (case-insensitive), two catch-all agents, bad runners, and missing flags', async () => {
    const dir = await makeTempDir('curio-agent-add2-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    await initConfig(configPath, dir);
    const deps: AgentCliDeps = { stdout: () => undefined };
    await expect(runAgentCommand(['add', '--name', 'PI-DOC', '--runner', 'claude', '--config', configPath], deps)).rejects.toThrow(
      /already configured in/,
    );
    await expect(
      runAgentCommand(['add', '--name', 'claude-ui', '--runner', 'claude', '--catch-all', '--config', configPath], deps),
    ).rejects.toThrow(/At most one agent may have catch_all: true/);
    await expect(runAgentCommand(['add', '--name', 'x', '--runner', 'nope', '--config', configPath], deps)).rejects.toThrow(
      /Unsupported --runner "nope"/,
    );
    await expect(runAgentCommand(['add', '--name', 'x', '--config', configPath], deps)).rejects.toThrow(/Usage: curio-mcp agent add/);
    await expect(runAgentCommand(['add', '--name', 'bad name', '--runner', 'pi', '--config', configPath], deps)).rejects.toThrow(
      /Invalid agents\.json configuration: agents\.1\.name/,
    );
    // Nothing was written by any failed add.
    const current = JSON.parse(await readFile(configPath, 'utf8')) as { agents: unknown[] };
    expect(current.agents).toHaveLength(1);
    await expect(runAgentCommand(['add', '--name', 'x', '--runner', 'pi', '--config', path.join(dir, 'missing.json')], deps)).rejects.toThrow(
      /Agent config not found at .*missing\.json/,
    );
  });

  it('remove deletes one agent, protects the last remaining agent, and list prints table and json', async () => {
    const dir = await makeTempDir('curio-agent-remove-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    await initConfig(configPath, dir);
    await runAgentCommand(['add', '--name', 'claude-ui', '--runner', 'claude', '--model', 'm-1', '--worktree', '--config', configPath], {
      stdout: () => undefined,
    });
    await runAgentCommand(['add', '--name', 'codex-be', '--runner', 'codex', '--config', configPath], { stdout: () => undefined });

    const json = collector();
    expect(await runAgentCommand(['list', '--config', configPath, '--json'], { stdout: json.write })).toBe(0);
    const listed = JSON.parse(json.text) as { config: string; url: string; agents: Record<string, unknown>[] };
    expect(listed.config).toBe(configPath);
    expect(listed.url).toBe('https://curio.example.com');
    expect(listed.agents).toEqual([
      { handle: 'pi-doc', runner: 'pi', model: null, cwd: dir, catch_all: true, worktree: false },
      { handle: 'claude-ui', runner: 'claude', model: 'm-1', cwd: process.cwd(), catch_all: false, worktree: true },
      { handle: 'codex-be', runner: 'codex', model: null, cwd: process.cwd(), catch_all: false, worktree: false },
    ]);

    const table = collector();
    expect(await runAgentCommand(['list', '--config', configPath], { stdout: table.write })).toBe(0);
    expect(table.text).toContain(`Agents in ${configPath} (server https://curio.example.com):`);
    expect(table.text).toContain('HANDLE');
    expect(table.text).toContain('CATCH_ALL');
    expect(table.text).toMatch(/@claude-ui\s+claude\s+m-1\s+\S+\s+no\s+yes/);
    expect(table.text).toMatch(/@pi-doc\s+pi\s+\(default\)\s+\S+\s+yes\s+no/);

    const removed = collector();
    expect(await runAgentCommand(['remove', 'Claude-UI', '--config', configPath], { stdout: removed.write })).toBe(0);
    expect(removed.text).toContain('Removed @claude-ui from ' + configPath);
    expect(removed.text).toContain('2 agents remain: @pi-doc, @codex-be');
    await runAgentCommand(['remove', 'codex-be', '--config', configPath], { stdout: () => undefined });

    const deps: AgentCliDeps = { stdout: () => undefined };
    await expect(runAgentCommand(['remove', 'pi-doc', '--config', configPath], deps)).rejects.toThrow(
      /Cannot remove "@pi-doc": it is the only agent in .*agents\.json and at least one agent must stay configured/,
    );
    await expect(runAgentCommand(['remove', 'ghost', '--config', configPath], deps)).rejects.toThrow(
      /Agent "@ghost" is not configured in .* Run `curio-mcp agent list --config .*` to see the configured agents/,
    );
    await expect(runAgentCommand(['remove', '--config', configPath], deps)).rejects.toThrow(/Usage: curio-mcp agent remove <handle>/);
    const remaining = JSON.parse(await readFile(configPath, 'utf8')) as { agents: { name: string }[] };
    expect(remaining.agents.map((agent) => agent.name)).toEqual(['pi-doc']);
  });

  it('documents every subcommand in `agent help`', async () => {
    const out = collector();
    expect(await runAgentCommand(['help'], { stdout: out.write })).toBe(0);
    for (const command of ['agent init', 'agent add --name', 'agent remove <handle>', 'agent list', 'agent prune', 'agent doctor', 'agent service install|uninstall|status|restart|logs']) {
      expect(out.text).toContain(command);
    }
    await expect(runAgentCommand(['frobnicate'], { stdout: () => undefined })).rejects.toThrow(/Unknown agent subcommand "frobnicate"/);
  });
});

describe('agent prune', () => {
  interface SeedFiles {
    active: string;
    rotatedOld: string;
    rotatedActiveId: string;
    rotatedCurrentGeneration: string;
    rotatedCard: string;
    rotatedRecent: string;
    removedAgent: string;
    worktreeFile: string;
    notes: string;
  }

  async function seedState(stateDir: string): Promise<SeedFiles> {
    const sessions = path.join(stateDir, 'pi-doc', 'sessions');
    const oldAgentSessions = path.join(stateDir, 'old-agent', 'sessions');
    const worktreeNested = path.join(stateDir, 'worktrees', 'repo-hash', 'pi-doc');
    await mkdir(sessions, { recursive: true });
    await mkdir(oldAgentSessions, { recursive: true });
    await mkdir(worktreeNested, { recursive: true });
    const files = {
      active: path.join(sessions, 'doc.jsonl'),
      rotatedOld: path.join(sessions, 'doc.g1.jsonl'),
      rotatedActiveId: path.join(sessions, 'doc.g2.jsonl'),
      rotatedCurrentGeneration: path.join(sessions, 'other.g3.jsonl'),
      rotatedCard: path.join(sessions, 'board--card-123.g1.jsonl'),
      rotatedRecent: path.join(sessions, 'recent.g1.jsonl'),
      removedAgent: path.join(oldAgentSessions, 'x.g1.jsonl'),
      worktreeFile: path.join(worktreeNested, 'notes.g1.jsonl'),
      notes: path.join(sessions, 'notes.txt'),
    };
    const old = new Date(Date.now() - 40 * DAY_MS);
    for (const file of Object.values(files)) {
      await writeFile(file, '{}\n', 'utf8');
      await utimes(file, old, old);
    }
    await utimes(files.rotatedRecent, new Date(), new Date());
    // The supervisor considers `doc.g2` (recorded id) and `other.g3` (current generation) active.
    await writeJson(path.join(stateDir, 'supervisor-state.json'), {
      version: 2,
      agents: {
        'pi-doc': {
          sessions: {
            doc: { id: files.rotatedActiveId, generation: 2, turns: 3, startedAt: 1, lastHandledAt: 0 },
            other: { id: '', generation: 3, turns: 0, startedAt: 1, lastHandledAt: 0 },
            'board#card:123': { id: '', generation: 0, turns: 0, startedAt: 1, lastHandledAt: 0 },
          },
        },
      },
    });
    return files;
  }

  it('dry-run lists only rotated, expired, inactive files and the real run deletes exactly those', async () => {
    const dir = await makeTempDir('curio-agent-prune-');
    process.env.CURIO_CONFIG_DIR = dir;
    const stateDir = path.join(dir, 'state');
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, { state_dir: stateDir });
    const files = await seedState(stateDir);

    const dry = collector();
    expect(await runAgentCommand(['prune', '--config', configPath, '--dry-run'], { stdout: dry.write })).toBe(0);
    expect(dry.text).toContain('prune pi-doc/sessions/doc.g1.jsonl');
    expect(dry.text).toContain('prune old-agent/sessions/x.g1.jsonl');
    expect(dry.text).toContain('prune pi-doc/sessions/board--card-123.g1.jsonl');
    expect(dry.text).toContain('(40.0 days old');
    expect(dry.text).toContain('Would prune 3 rotated session files');
    // doc.g2 (recorded session id) and other.g3 (current generation, id not yet recorded) stay.
    expect(dry.text).toContain('Kept 2 active session files referenced by');
    for (const file of Object.values(files)) expect(await readFile(file, 'utf8')).toBe('{}\n');

    const real = collector();
    expect(await runAgentCommand(['prune', '--config', configPath, '--max-age-days', '30'], { stdout: real.write })).toBe(0);
    expect(real.text).toContain('Pruned 3 rotated session files');
    await expect(readFile(files.rotatedOld)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(files.removedAgent)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(files.rotatedCard)).rejects.toMatchObject({ code: 'ENOENT' });
    // Active (recorded id), current generation, non-rotated, recent, and worktree files survive.
    for (const key of ['active', 'rotatedActiveId', 'rotatedCurrentGeneration', 'rotatedRecent', 'worktreeFile', 'notes'] as const) {
      expect(await readFile(files[key], 'utf8')).toBe('{}\n');
    }
    // Pruning again finds nothing.
    const again = collector();
    await runAgentCommand(['prune', '--config', configPath], { stdout: again.write });
    expect(again.text).toBe(`No rotated session files (*.g<N>.jsonl) older than 30 days in ${stateDir}.\nKept 2 active session files referenced by ${path.join(stateDir, 'supervisor-state.json')}\n`);
  });

  it('refuses to prune when the state file is unreadable, rejects negative ages, and tolerates a missing state dir', async () => {
    const dir = await makeTempDir('curio-agent-prune2-');
    process.env.CURIO_CONFIG_DIR = dir;
    const stateDir = path.join(dir, 'state');
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, { state_dir: stateDir });
    const files = await seedState(stateDir);
    await writeFile(path.join(stateDir, 'supervisor-state.json'), '{not json', 'utf8');

    await expect(runAgentCommand(['prune', '--config', configPath], { stdout: () => undefined })).rejects.toThrow(/Refusing to prune/);
    expect(await readFile(files.rotatedOld, 'utf8')).toBe('{}\n');
    await expect(runAgentCommand(['prune', '--config', configPath, '--max-age-days', '-1'], { stdout: () => undefined })).rejects.toThrow(
      /--max-age-days must be 0 or greater \(received "-1"\)/,
    );

    // Fractional ages are allowed and dry-run never deletes.
    await seedState(stateDir);
    const out = collector();
    expect(await runAgentCommand(['prune', '--config', configPath, '--max-age-days', '0.5', '--dry-run'], { stdout: out.write })).toBe(0);
    expect(out.text).toContain('Would prune 3 rotated session files');
    expect((await readdir(path.join(stateDir, 'pi-doc', 'sessions'))).sort()).toContain('doc.g1.jsonl');

    const missingState = path.join(dir, 'nowhere.json');
    await writeValidConfig(missingState, { state_dir: path.join(dir, 'does-not-exist') });
    const none = collector();
    expect(await runAgentCommand(['prune', '--config', missingState], { stdout: none.write })).toBe(0);
    expect(none.text).toBe(`No agent state directory at ${path.join(dir, 'does-not-exist')}; nothing to prune.\n`);
  });

  it('defaults state_dir to <config dir>/agent-state', async () => {
    const dir = await makeTempDir('curio-agent-prune3-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath);
    const out = collector();
    await runAgentCommand(['prune', '--config', configPath], { stdout: out.write });
    expect(out.text).toContain(credentialsDir());
    expect(out.text).toContain(path.join(credentialsDir(), 'agent-state'));
  });
});

describe('agent doctor — runner MCP configuration', () => {
  it('detects a "curio" MCP entry for pi, claude, codex, and opencode and warns with an exact fix when missing', async () => {
    const dir = await makeTempDir('curio-agent-doctor-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, {
      agents: [
        { name: 'pi-doc', runner: 'pi', cwd: dir, catch_all: true },
        { name: 'pi-two', runner: 'pi', cwd: dir },
        { name: 'claude-ui', runner: 'claude', cwd: dir },
        { name: 'codex-be', runner: 'codex', cwd: dir },
        { name: 'oc-fe', runner: 'opencode', cwd: dir },
      ],
    });
    // pi: registered. claude: ~/.claude.json exists but lacks curio. codex: registered (quoted TOML table).
    // opencode: config file is unreadable (a directory).
    await mkdir(path.join(dir, '.pi', 'agent'), { recursive: true });
    await writeJson(path.join(dir, '.pi', 'agent', 'mcp.json'), { mcpServers: { other: { command: 'npx' }, curio: { url: 'https://curio.example.com/mcp' } } });
    await writeJson(path.join(dir, '.claude.json'), { mcpServers: { other: {} } });
    await mkdir(path.join(dir, '.codex'), { recursive: true });
    await writeFile(path.join(dir, '.codex', 'config.toml'), 'model = "gpt"\n[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers."curio"]\ncommand = "npx"\n', 'utf8');
    await mkdir(path.join(dir, '.config', 'opencode', 'opencode.json'), { recursive: true });

    const out = collector();
    const code = await runAgentCommand(['doctor', '--config', configPath, '--json'], { stdout: out.write, homeDir: dir });
    // No credentials on this machine -> doctor as a whole is unhealthy; the MCP checks are warnings.
    expect(code).toBe(1);
    const report = JSON.parse(out.text) as { checks: { name: string; level: string; detail: string }[] };
    const check = (name: string) => report.checks.find((entry) => entry.name === name);
    // cwd matters for pi, so both pi agents keep their own check.
    expect(check('mcp_config:pi:pi-doc')).toMatchObject({ level: 'ok', detail: `${path.join(dir, '.pi', 'agent', 'mcp.json')} registers the "curio" MCP server` });
    expect(check('mcp_config:pi:pi-two')).toMatchObject({ level: 'ok', detail: `${path.join(dir, '.pi', 'agent', 'mcp.json')} registers the "curio" MCP server` });
    expect(report.checks.filter((entry) => entry.name.startsWith('mcp_config:pi:'))).toHaveLength(2);
    expect(check('mcp_config:claude:claude-ui')).toMatchObject({
      level: 'warn',
      detail:
        `No "curio" MCP server found in ~/.claude.json (user scope and local projects for this cwd up to the git root), ` +
        `${path.join(dir, '.mcp.json')}. ` +
        `Fix: claude mcp add --transport http -s user curio https://curio.example.com/mcp (user scope in ~/.claude.json), ` +
        `or cd ${dir} && claude mcp add --transport http curio https://curio.example.com/mcp (local scope for that cwd)`,
    });
    expect(check('mcp_config:codex')).toMatchObject({ level: 'ok', detail: `${path.join(dir, '.codex', 'config.toml')} registers the "curio" MCP server` });
    expect(check('mcp_config:opencode:oc-fe')?.level).toBe('warn');
    expect(check('mcp_config:opencode:oc-fe')?.detail).toContain(`Could not read ${path.join(dir, '.config', 'opencode', 'opencode.json')}.`);
    expect(check('mcp_config:opencode:oc-fe')?.detail).toContain('~/.config/opencode/opencode.json');
    expect(report.checks.some((entry) => entry.name.startsWith('mcp_config:'))).toBe(true);
  });

  it('ignores mcpServers in ~/.claude/settings.json (Claude never reads it), finds opencode mcp.curio, and skips invalid JSON', async () => {
    const dir = await makeTempDir('curio-agent-doctor2-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, {
      url: undefined,
      agents: [
        { name: 'claude-ui', runner: 'claude', cwd: dir, catch_all: true },
        { name: 'oc-fe', runner: 'opencode', cwd: dir },
      ],
    });
    await writeFile(path.join(dir, '.claude.json'), '{ this is not json', 'utf8');
    await mkdir(path.join(dir, '.claude'), { recursive: true });
    await writeJson(path.join(dir, '.claude', 'settings.json'), { mcpServers: { curio: { command: 'npx' } } });
    await mkdir(path.join(dir, '.config', 'opencode'), { recursive: true });
    await writeJson(path.join(dir, '.config', 'opencode', 'opencode.json'), { mcp: { curio: { type: 'local' } } });

    const out = collector();
    await runAgentCommand(['doctor', '--config', configPath, '--json'], { stdout: out.write, homeDir: dir });
    const report = JSON.parse(out.text) as { checks: { name: string; level: string; detail: string }[] };
    const check = (name: string) => report.checks.find((entry) => entry.name === name);
    expect(check('mcp_config:claude:claude-ui')).toMatchObject({ level: 'warn' });
    expect(check('mcp_config:opencode:oc-fe')).toMatchObject({ level: 'ok' });
    // Without a server URL the hint keeps the <curio-url> placeholder.
    expect(check('mcp_config:opencode:oc-fe')?.detail).not.toContain('<curio-url>');

    // Both claude files present but invalid/empty: the check warns and names the unreadable file.
    await writeFile(path.join(dir, '.claude', 'settings.json'), 'null', 'utf8');
    const out2 = collector();
    await runAgentCommand(['doctor', '--config', configPath, '--json'], { stdout: out2.write, homeDir: dir });
    const report2 = JSON.parse(out2.text) as { checks: { name: string; level: string; detail: string }[] };
    expect(report2.checks.find((entry) => entry.name === 'mcp_config:claude:claude-ui')).toMatchObject({
      level: 'warn',
      detail: expect.stringContaining(`Could not read ${path.join(dir, '.claude.json')}.`),
    });
  });
});

describe('agent doctor --probe-sse', () => {
  const staticProvider: TokenProvider = {
    mode: 'static',
    getBaseUrl: async () => 'https://curio.example.com',
    getToken: async () => 'curio_test_token',
    refreshAfterUnauthorized: async () => null,
  };

  function sseResponse(chunks: string[], headers: Record<string, string>, status = 200): {
    response: Response;
    cancelled: () => boolean;
  } {
    let cancelled = false;
    const encoder = new TextEncoder();
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(encoder.encode(chunks[index++] ?? ''));
        }
        // After the scripted frames the stream stays open like a live SSE connection.
      },
      cancel() {
        cancelled = true;
      },
    });
    return { response: new Response(stream, { status, headers }), cancelled: () => cancelled };
  }

  it('verifies HTTP 200, no-transform and the ready frame (split across chunks), then aborts cleanly', async () => {
    const { response, cancelled } = sseResponse(
      ['event: ready\ndata: {"keepal', 'ive_ms":10000,"ts":1}\n\n', ': keepalive\n\n'],
      { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform' },
    );
    let signal: AbortSignal | null | undefined;
    const fetchFn: typeof fetch = async (_input, init) => {
      signal = init?.signal ?? null;
      return response;
    };
    const probe = await probeAgentSse(staticProvider, fetchFn);
    expect(probe).toEqual({ status: 200, cacheControl: 'no-cache, no-transform', keepaliveMs: 10000, failure: null });
    expect(cancelled()).toBe(true);
    expect(signal?.aborted).toBe(true);
  });

  it('warns when Cache-Control lacks no-transform and when no ready frame arrives in time', async () => {
    const { response, cancelled } = sseResponse(['event: ready\ndata: {}\n\n'], { 'cache-control': 'no-cache' });
    const probe = await probeAgentSse(staticProvider, async () => response);
    expect(probe).toMatchObject({ status: 200, cacheControl: 'no-cache', failure: null });
    expect(cancelled()).toBe(true);

    const quiet = sseResponse([': keepalive\n\n'], { 'cache-control': 'no-cache, no-transform' });
    const timedOut = await probeAgentSse(staticProvider, async () => quiet.response, { timeoutMs: 150 });
    expect(timedOut.failure).toBe('no `ready` frame arrived within 150ms');
    expect(timedOut.status).toBe(200);
    expect(quiet.cancelled()).toBe(true);

    // A stream that ends before its ready frame is reported, never left hanging.
    const ended = new Response('event: other\ndata: {}\n\n', { status: 200, headers: { 'cache-control': 'no-cache' } });
    const endedProbe = await probeAgentSse(staticProvider, async () => ended);
    expect(endedProbe.failure).toBe('the stream closed before a `ready` frame arrived');
    expect(endedProbe.cacheControl).toBe('no-cache');
  });

  it('reports HTTP errors and transport failures as errors', async () => {
    const unavailable = new Response('busy', { status: 503, headers: { 'retry-after': '1' } });
    const probe = await probeAgentSse(staticProvider, async () => unavailable);
    expect(probe).toEqual({ status: 503, cacheControl: null, keepaliveMs: null, failure: 'HTTP 503' });

    const offline = await probeAgentSse(staticProvider, async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(offline).toMatchObject({ status: null, failure: 'request failed: ECONNREFUSED' });
  });

  it('is wired into doctor as the `sse_probe` check (ok vs. missing no-transform warning)', async () => {
    const dir = await makeTempDir('curio-agent-probe-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, {
      agents: [{ name: 'pi-doc', runner: 'pi', bin: process.execPath, cwd: dir, catch_all: true }],
    });
    process.env.CURIO_TOKEN = 'curio_test_token';
    process.env.PATH = savedPath;

    function doctorFetch(body: Response): { fetchFn: typeof fetch } {
      return {
        fetchFn: async (input) => {
          const url = String(input);
          if (url.includes('/api/v1/agents/events')) return body;
          if (url.endsWith('/api/v1/me')) return new Response(JSON.stringify({ authenticated: true, user: { email: 'owner@example.com' }, token: { scopes: ['curio:read', 'curio:write', 'curio:comment'] } }), { status: 200 });
          if (url.endsWith('/api/v1/agents')) return new Response(JSON.stringify({ agents: [] }), { status: 200 });
          throw new Error(`Unexpected fetch ${url}`);
        },
      };
    }

    const good = doctorFetch(sseResponse(['event: ready\ndata: {"keepalive_ms":10000}\n\n'], { 'cache-control': 'no-cache, no-transform' }).response);
    const out = collector();
    const code = await runAgentCommand(['doctor', '--config', configPath, '--json', '--probe-sse'], { stdout: out.write, fetchFn: good.fetchFn, homeDir: dir });
    expect(code, out.text).toBe(0);
    const report = JSON.parse(out.text) as { checks: { name: string; level: string; detail: string }[] };
    expect(report.checks.find((entry) => entry.name === 'sse_probe')).toEqual({
      name: 'sse_probe',
      level: 'ok',
      detail: 'SSE stream ready: HTTP 200, Cache-Control "no-cache, no-transform", keepalive_ms=10000',
    });

    const stripped = sseResponse(['event: ready\ndata: {"keepalive_ms":10000}\n\n'], { 'cache-control': 'no-cache' });
    const bad = doctorFetch(stripped.response);
    const out2 = collector();
    const code2 = await runAgentCommand(['doctor', '--config', configPath, '--json', '--probe-sse'], { stdout: out2.write, fetchFn: bad.fetchFn, homeDir: dir });
    expect(code2, out2.text).toBe(0); // a warning, not an error
    const report2 = JSON.parse(out2.text) as { checks: { name: string; level: string; detail: string }[] };
    expect(report2.checks.find((entry) => entry.name === 'sse_probe')).toMatchObject({
      level: 'warn',
      detail: 'SSE `ready` frame received (HTTP 200, keepalive_ms=10000) but Cache-Control "no-cache" lacks "no-transform"; a transforming proxy may corrupt the event stream.',
    });
    // Without --probe-sse the stream is never opened.
    const plain = doctorFetch(new Response('', { status: 200 }));
    const out3 = collector();
    await runAgentCommand(['doctor', '--config', configPath, '--json'], { stdout: out3.write, fetchFn: plain.fetchFn, homeDir: dir });
    const report3 = JSON.parse(out3.text) as { checks: { name: string }[] };
    expect(report3.checks.some((entry) => entry.name === 'sse_probe')).toBe(false);
  });
});

describe('agent service — macOS launchd', () => {
  interface ExecCall {
    command: string;
    args: string[];
  }

  function execRecorder(reply: (call: ExecCall) => string | { error: string }): { calls: ExecCall[]; exec: NonNullable<AgentCliDeps['service']>['exec'] } {
    const calls: ExecCall[] = [];
    return {
      calls,
      exec: async (command, args) => {
        const call = { command, args };
        calls.push(call);
        const result = reply(call);
        if (typeof result === 'string') return { stdout: result, stderr: '' };
        throw new Error(result.error);
      },
    };
  }

  async function setup(): Promise<{ dir: string; configPath: string; cliEntry: string }> {
    const dir = await makeTempDir('curio-agent-service-');
    // Paths with XML-significant characters prove escaping; spaces prove argument quoting.
    const configDir = path.join(dir, 'curio & "configs" <work>');
    const configPath = path.join(configDir, 'agents.json');
    await writeValidConfig(configPath);
    const cliEntry = path.join(dir, 'curio-mcp', 'dist', 'cli.js');
    await mkdir(path.dirname(cliEntry), { recursive: true });
    await writeFile(cliEntry, '#!/usr/bin/env node\n', 'utf8');
    return { dir, configPath, cliEntry };
  }

  const secretEnv = { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', CURIO_TOKEN: 'curio_SECRET_TOKEN_VALUE_1234567890' };

  it('install --dry-run prints the escaped plist to stdout without writing files or running launchctl', async () => {
    const { dir, configPath, cliEntry } = await setup();
    const exec = execRecorder(() => '');
    const out = collector();
    const err = collector();
    const code = await runAgentServiceCommand('install', flags(['config', configPath], ['dry-run', true]), {
      platform: 'darwin',
      homeDir: dir,
      uid: 501,
      env: secretEnv,
      nodePath: '/opt/homebrew/bin/node',
      cliEntryPath: cliEntry,
      exec: exec.exec,
      stdout: out.write,
      stderr: err.write,
    });
    expect(code).toBe(0);
    expect(exec.calls).toEqual([]);
    await expect(readFile(path.join(dir, 'Library', 'LaunchAgents', `${AGENT_SERVICE_LABEL}.plist`))).rejects.toMatchObject({ code: 'ENOENT' });

    // stdout is exactly the unit file so it can be redirected to disk.
    const plist = out.text;
    const xml = (value: string): string =>
      value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const escapedConfigDir = xml(path.dirname(configPath));
    expect(plist.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist')).toBe(true);
    expect(plist.endsWith('</plist>\n')).toBe(true);
    expect(plist).toContain('<key>Label</key>\n  <string>dev.curio.agent-supervisor</string>');
    expect(plist).toContain('<key>ProgramArguments</key>');
    for (const argument of ['/opt/homebrew/bin/node', cliEntry, 'agent', 'start', '--config']) {
      expect(plist).toContain(`<string>${argument}</string>`);
    }
    expect(plist).toContain(`<string>${path.join(dir, 'curio &amp; &quot;configs&quot; &lt;work&gt;', 'agents.json')}</string>`);
    expect(plist).not.toContain(`<string>${configPath}</string>`);
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(plist).toContain('<key>KeepAlive</key>\n  <true/>');
    expect(plist).toContain(`<string>${escapedConfigDir}/logs/agent-supervisor.log</string>`);
    expect(plist).toContain(`<string>${escapedConfigDir}/logs/agent-supervisor.error.log</string>`);
    expect(plist).toContain(`<key>PATH</key>\n    <string>${secretEnv.PATH}</string>`);
    expect(plist).toContain(`<key>WorkingDirectory</key>\n  <string>${escapedConfigDir}</string>`);
    // Secrets never reach the unit.
    expect(plist).not.toContain('CURIO_TOKEN');
    expect(plist).not.toContain(secretEnv.CURIO_TOKEN);

    expect(err.text).toContain(`[dry-run] Would write ${path.join(dir, 'Library', 'LaunchAgents', `${AGENT_SERVICE_LABEL}.plist`)}`);
    expect(err.text).toContain(`[dry-run] Would run: launchctl bootout gui/501/${AGENT_SERVICE_LABEL}`);
    expect(err.text).toContain(`[dry-run] Would run: launchctl bootstrap gui/501 ${path.join(dir, 'Library', 'LaunchAgents', `${AGENT_SERVICE_LABEL}.plist`)}`);
    expect(err.text).toContain('[note] CURIO_TOKEN is set in this shell but is NOT written into the service unit');
  });

  it('install writes the plist, bootstraps launchd, and status/restart/logs/uninstall round-trip', async () => {
    const { dir, configPath, cliEntry } = await setup();
    const exec = execRecorder((call) => {
      if (call.command === 'launchctl' && call.args[0] === 'print') {
        return 'dev.curio.agent-supervisor = {\n\tactive count = 1\n\tstate = running\n\tpid = 4242\n\tlast exit code = 0\n}\n';
      }
      return '';
    });
    const deps = {
      platform: 'darwin' as const,
      homeDir: dir,
      uid: 501,
      env: secretEnv,
      nodePath: '/opt/homebrew/bin/node',
      cliEntryPath: cliEntry,
      exec: exec.exec,
    };
    const plistPath = path.join(dir, 'Library', 'LaunchAgents', `${AGENT_SERVICE_LABEL}.plist`);
    const out = collector();
    const err = collector();
    // Through the `agent service` CLI wiring (`runAgentCommand`).
    const code = await runAgentCommand(['service', 'install', '--config', configPath], {
      stdout: out.write,
      stderr: err.write,
      service: { ...deps, stdout: undefined, stderr: undefined },
    });
    expect(code, err.text).toBe(0);
    const written = await readFile(plistPath, 'utf8');
    expect(written).toContain('<key>KeepAlive</key>');
    expect(written).toContain('agent');
    expect(written).not.toContain(secretEnv.CURIO_TOKEN);
    expect(await readdir(path.join(path.dirname(configPath), 'logs'))).toEqual([]);
    expect(exec.calls).toEqual([
      { command: 'launchctl', args: ['bootout', `gui/501/${AGENT_SERVICE_LABEL}`] },
      { command: 'launchctl', args: ['bootstrap', 'gui/501', plistPath] },
    ]);
    expect(out.text).toContain(`Installed ${AGENT_SERVICE_LABEL} (launchd).`);
    expect(out.text).toContain(`curio-mcp agent service status --config ${configPath}`);

    const statusOut = collector();
    expect(await runAgentCommand(['service', 'status', '--config', configPath], { stdout: statusOut.write, service: deps })).toBe(0);
    expect(statusOut.text).toContain(`Unit:    ${plistPath} (installed)`);
    expect(statusOut.text).toContain('State:   active (state=running, pid=4242, last exit code=0)');
    expect(statusOut.text).toContain(`Logs:    ${path.join(path.dirname(configPath), 'logs')}`);

    const restartDry = collector();
    const restartErr = collector();
    expect(await runAgentCommand(['service', 'restart', '--config', configPath, '--dry-run'], { stdout: restartDry.write, stderr: restartErr.write, service: deps })).toBe(0);
    expect(restartDry.text).toBe('');
    expect(restartErr.text).toBe(`[dry-run] Would run: launchctl kickstart -k gui/501/${AGENT_SERVICE_LABEL}\n`);
    const restartOut = collector();
    expect(await runAgentCommand(['service', 'restart', '--config', configPath], { stdout: restartOut.write, service: deps })).toBe(0);
    expect(exec.calls.at(-1)).toEqual({ command: 'launchctl', args: ['kickstart', '-k', `gui/501/${AGENT_SERVICE_LABEL}`] });
    expect(restartOut.text).toBe(`Restarted ${AGENT_SERVICE_LABEL}.\n`);

    await writeFile(path.join(path.dirname(configPath), 'logs', 'agent-supervisor.log'), `${Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join('\n')}\n`, 'utf8');
    await writeFile(path.join(path.dirname(configPath), 'logs', 'agent-supervisor.error.log'), '', 'utf8');
    const logsOut = collector();
    expect(await runAgentCommand(['service', 'logs', '--config', configPath], { stdout: logsOut.write, service: deps })).toBe(0);
    expect(logsOut.text).toContain(`==> stdout: ${path.join(path.dirname(configPath), 'logs', 'agent-supervisor.log')}`);
    expect(logsOut.text).toContain('\nline 31\n');
    expect(logsOut.text).not.toContain('\nline 30\n');
    expect(logsOut.text).toContain('line 80');
    expect(logsOut.text).toContain('==> stderr:');
    expect(logsOut.text).toContain('(empty)');

    const uninstallDry = collector();
    const uninstallErr = collector();
    expect(await runAgentCommand(['service', 'uninstall', '--config', configPath, '--dry-run'], { stdout: uninstallDry.write, stderr: uninstallErr.write, service: deps })).toBe(0);
    expect(await readFile(plistPath, 'utf8')).toContain('KeepAlive');
    expect(uninstallErr.text).toContain(`[dry-run] Would run: launchctl bootout gui/501/${AGENT_SERVICE_LABEL}`);
    expect(uninstallErr.text).toContain(`[dry-run] Would remove ${plistPath}`);

    const uninstallOut = collector();
    expect(await runAgentCommand(['service', 'uninstall', '--config', configPath], { stdout: uninstallOut.write, service: deps })).toBe(0);
    expect(exec.calls.at(-1)).toEqual({ command: 'launchctl', args: ['bootout', `gui/501/${AGENT_SERVICE_LABEL}`] });
    await expect(readFile(plistPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(uninstallOut.text).toBe(`Uninstalled ${AGENT_SERVICE_LABEL} (removed ${plistPath}).\n`);
    const again = collector();
    expect(await runAgentServiceCommand('uninstall', flags(['config', configPath]), { ...deps, stdout: again.write })).toBe(0);
    expect(again.text).toContain('nothing to uninstall');

    const missingStatus = collector();
    expect(await runAgentServiceCommand('status', flags(['config', configPath]), { ...deps, stdout: missingStatus.write })).toBe(1);
    expect(missingStatus.text).toContain('(not installed)');
    await expect(runAgentServiceCommand('restart', flags(['config', configPath]), deps)).rejects.toThrow(/Run `curio-mcp agent service install --config .*` first/);
  });

  it('reports an inactive or unloadable service, refuses --environment-file on launchd, and validates the config', async () => {
    const { dir, configPath, cliEntry } = await setup();
    const plistPath = path.join(dir, 'Library', 'LaunchAgents', `${AGENT_SERVICE_LABEL}.plist`);
    await mkdir(path.dirname(plistPath), { recursive: true });
    await writeFile(plistPath, '<plist/>', 'utf8');
    const idle = execRecorder(() => 'x = {\n\tstate = waiting\n\tlast exit code = 1\n}\n');
    const out = collector();
    expect(await runAgentServiceCommand('status', flags(['config', configPath]), { platform: 'darwin', homeDir: dir, uid: 501, exec: idle.exec, stdout: out.write })).toBe(1);
    expect(out.text).toContain('State:   inactive (state=waiting, last exit code=1)');

    const unloaded = execRecorder(() => ({ error: 'Could not find service "dev.curio.agent-supervisor" in domain for uid: 501' }));
    const out2 = collector();
    expect(await runAgentServiceCommand('status', flags(['config', configPath]), { platform: 'darwin', homeDir: dir, uid: 501, exec: unloaded.exec, stdout: out2.write })).toBe(1);
    expect(out2.text).toContain('State:   not loaded (Could not find service "dev.curio.agent-supervisor" in domain for uid: 501)');

    const envFile = path.join(dir, 'curio.env');
    await writeFile(envFile, 'CURIO_TOKEN=curio_secret\n', { mode: 0o600 });
    await expect(
      runAgentServiceCommand('install', flags(['config', configPath], ['environment-file', envFile]), {
        platform: 'darwin',
        homeDir: dir,
        uid: 501,
        exec: idle.exec,
      }),
    ).rejects.toThrow(/launchd has no EnvironmentFile support; sign in with `curio-mcp login`/);

    await writeFile(configPath, '{"agents": []}\n', 'utf8');
    await expect(
      runAgentServiceCommand('install', flags(['config', configPath], ['dry-run', true]), { platform: 'darwin', homeDir: dir, uid: 501, cliEntryPath: cliEntry }),
    ).rejects.toThrow(/At least one agent must be configured/);

    // A unit pointing at a missing CLI entry would crash-loop, so install refuses before writing.
    await writeValidConfig(configPath);
    await expect(
      runAgentServiceCommand('install', flags(['config', configPath]), { platform: 'darwin', homeDir: dir, uid: 501, cliEntryPath: path.join(dir, 'missing-cli.js') }),
    ).rejects.toThrow(/CLI entry .* does not exist/);
    await expect(
      runAgentServiceCommand('install', flags(['config', configPath], ['dry-run', true]), { platform: 'darwin', homeDir: dir, uid: 501, cliEntryPath: path.join(dir, 'missing-cli.js') }),
    ).resolves.toBe(0);
    await expect(runAgentServiceCommand('enable', flags(), { platform: 'darwin' })).rejects.toThrow(/Unknown agent service action "enable"/);
    await expect(runAgentServiceCommand('install', flags(), { platform: 'win32' })).rejects.toThrow(/supported on macOS \(launchd\) and Linux/);
  });
});

describe('agent service — Linux systemd user unit', () => {
  it('renders a quoted, secret-free unit with Restart=always and <configDir>/logs, and install enables it', async () => {
    const dir = await makeTempDir('curio-agent-systemd-');
    const configPath = path.join(dir, 'my configs 100%', 'agents.json');
    await writeValidConfig(configPath);
    const cliEntry = path.join(dir, 'curio cli', 'dist', 'cli.js');
    await mkdir(path.dirname(cliEntry), { recursive: true });
    await writeFile(cliEntry, '', 'utf8');
    const calls: Array<{ command: string; args: string[] }> = [];
    const exec = async (command: string, args: string[]) => {
      calls.push({ command, args });
      return { stdout: '', stderr: '' };
    };
    const env = { PATH: '/home/me/.nvm/versions/node/bin:/usr/local/bin:/usr/bin:/bin 100% "quoted"', CURIO_TOKEN: 'curio_SECRET_TOKEN_VALUE_1234567890', OTHER_API_KEY: 'sk-abc' };
    const out = collector();
    const err = collector();
    const deps = { platform: 'linux' as const, homeDir: dir, uid: 1000, env, nodePath: '/usr/bin/node', cliEntryPath: cliEntry, exec, stdout: out.write, stderr: err.write };

    const dryCode = await runAgentServiceCommand('install', flags(['config', configPath], ['dry-run', true]), deps);
    expect(dryCode).toBe(0);
    expect(calls).toEqual([]);
    const unit = out.text;
    const configDir = path.dirname(configPath);
    // systemd expands `%` even in path settings, so a literal percent is doubled everywhere.
    const specifierEscaped = (value: string): string => value.replace(/%/g, '%%');
    expect(unit.startsWith('[Unit]\n')).toBe(true);
    expect(unit).toContain('Description=Curio always-on agent supervisor');
    expect(unit).toContain(`WorkingDirectory=${specifierEscaped(configDir)}`);
    // Plain words stay unquoted; paths with spaces are double-quoted.
    expect(unit).toContain(`ExecStart=/usr/bin/node "${cliEntry}" agent start --config "${specifierEscaped(configPath)}"`);
    expect(unit).not.toContain('ExecStart="/usr/bin/node" "' + cliEntry + '" "agent"');
    expect(unit).toContain('Restart=always\nRestartSec=5');
    expect(unit).toContain(`Environment="PATH=${env.PATH.replace(/%/g, '%%').replace(/"/g, '\\"')}"`);
    expect(unit).toContain(`StandardOutput=append:${specifierEscaped(configDir)}/logs/agent-supervisor.log`);
    expect(unit).toContain(`StandardError=append:${specifierEscaped(configDir)}/logs/agent-supervisor.error.log`);
    expect(unit).toContain('[Install]\nWantedBy=default.target');
    expect(unit).not.toContain('EnvironmentFile=');
    expect(unit).not.toContain('CURIO_TOKEN');
    expect(unit).not.toContain('curio_SECRET_TOKEN_VALUE_1234567890');
    expect(unit).not.toContain('sk-abc');
    expect(err.text).toContain(`[dry-run] Would write ${path.join(dir, '.config', 'systemd', 'user', AGENT_SERVICE_UNIT_NAME)}`);
    expect(err.text).toContain('[dry-run] Would run: systemctl --user daemon-reload');
    expect(err.text).toContain(`[dry-run] Would run: systemctl --user enable --now ${AGENT_SERVICE_UNIT_NAME}`);

    const code = await runAgentServiceCommand('install', flags(['config', configPath]), deps);
    expect(code).toBe(0);
    const unitPath = path.join(dir, '.config', 'systemd', 'user', AGENT_SERVICE_UNIT_NAME);
    expect(await readFile(unitPath, 'utf8')).toBe(unit);
    expect(calls).toEqual([
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      { command: 'systemctl', args: ['--user', 'enable', '--now', AGENT_SERVICE_UNIT_NAME] },
    ]);
    expect(out.text.split('[Unit]')[1]).toContain(`Installed ${AGENT_SERVICE_LABEL} (systemd user service).`);
    expect(out.text).toContain('sudo loginctl enable-linger "$USER"');
    expect(await readdir(path.join(path.dirname(configPath), 'logs'))).toEqual([]);

    const statusExec = async (command: string, args: string[]) => {
      calls.push({ command, args });
      return { stdout: 'ActiveState=activating\nSubState=start\nMainPID=0\nUnitFileState=enabled\n', stderr: '' };
    };
    const statusOut = collector();
    expect(await runAgentServiceCommand('status', flags(['config', configPath]), { ...deps, exec: statusExec, stdout: statusOut.write })).toBe(1);
    expect(calls.at(-1)).toEqual({ command: 'systemctl', args: ['--user', 'show', AGENT_SERVICE_UNIT_NAME, '--property=ActiveState,SubState,MainPID,UnitFileState'] });
    expect(statusOut.text).toContain('State:   inactive (ActiveState=activating, SubState=start, MainPID=0, UnitFileState=enabled)');

    const activeExec = async () => ({ stdout: 'ActiveState=active\nSubState=running\nMainPID=77\nUnitFileState=enabled\n', stderr: '' });
    const activeOut = collector();
    expect(await runAgentServiceCommand('status', flags(['config', configPath]), { ...deps, exec: activeExec, stdout: activeOut.write })).toBe(0);
    expect(activeOut.text).toContain('State:   active (ActiveState=active, SubState=running, MainPID=77, UnitFileState=enabled)');

    const restartOut = collector();
    expect(await runAgentServiceCommand('restart', flags(['config', configPath]), { ...deps, stdout: restartOut.write })).toBe(0);
    expect(calls.at(-1)).toEqual({ command: 'systemctl', args: ['--user', 'restart', AGENT_SERVICE_UNIT_NAME] });

    const uninstallOut = collector();
    expect(await runAgentServiceCommand('uninstall', flags(['config', configPath]), { ...deps, stdout: uninstallOut.write })).toBe(0);
    expect(calls.slice(-2)).toEqual([
      { command: 'systemctl', args: ['--user', 'disable', '--now', AGENT_SERVICE_UNIT_NAME] },
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
    ]);
    await expect(readFile(unitPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(uninstallOut.text).toContain('Uninstalled');
  });

  it('references an existing EnvironmentFile by path only (contents never copied) and validates it', async () => {
    const dir = await makeTempDir('curio-agent-systemd2-');
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath);
    const envFile = path.join(dir, 'curio-agent.env');
    await writeFile(envFile, 'CURIO_TOKEN=curio_top_secret_value\n', { mode: 0o600 });
    const out = collector();
    const code = await runAgentServiceCommand('install', flags(['config', configPath], ['dry-run', true], ['environment-file', envFile]), {
      platform: 'linux',
      homeDir: dir,
      env: {},
      nodePath: '/usr/bin/node',
      cliEntryPath: process.execPath,
      stdout: out.write,
      stderr: () => undefined,
    });
    expect(code).toBe(0);
    expect(out.text).toContain(`EnvironmentFile=${envFile}`);
    expect(out.text).not.toContain('curio_top_secret_value');
    expect(out.text).not.toContain('CURIO_TOKEN');

    await expect(
      runAgentServiceCommand('install', flags(['config', configPath], ['dry-run', true], ['environment-file', 'relative.env']), {
        platform: 'linux',
        homeDir: dir,
        stderr: () => undefined,
      }),
    ).rejects.toThrow(/--environment-file must be an absolute path/);
    await expect(
      runAgentServiceCommand('install', flags(['config', configPath], ['dry-run', true], ['environment-file', path.join(dir, 'missing.env')]), {
        platform: 'linux',
        homeDir: dir,
        stderr: () => undefined,
      }),
    ).rejects.toThrow(/does not exist/);
  });

  it('fails a systemctl step with an actionable error instead of swallowing it', async () => {
    const dir = await makeTempDir('curio-agent-systemd3-');
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath);
    await expect(
      runAgentServiceCommand('install', flags(['config', configPath]), {
        platform: 'linux',
        homeDir: dir,
        env: {},
        cliEntryPath: process.execPath,
        exec: async () => {
          throw new Error('Failed to connect to bus: No medium found');
        },
        stderr: () => undefined,
      }),
    ).rejects.toThrow('systemctl --user daemon-reload failed: Failed to connect to bus: No medium found');
  });

  it('refuses to render any unit that embeds a secret value', () => {
    expect(() => assertNoEmbeddedSecrets('Environment="PATH=/x"\n', { CURIO_TOKEN: 'curio_abc' })).not.toThrow();
    expect(() => assertNoEmbeddedSecrets('Environment="PATH=/x/curio_abc"\n', { CURIO_TOKEN: 'curio_abc' })).toThrow(/embeds the value of CURIO_TOKEN/);
    expect(() => assertNoEmbeddedSecrets('<key>CURIO_TOKEN</key>', {})).toThrow(/embeds CURIO_TOKEN/);
    expect(() => assertNoEmbeddedSecrets('Environment=CURIO_TOKEN=abc', {})).toThrow(/embeds CURIO_TOKEN/);
  });

  it('resolves unit paths per platform', () => {
    const base = resolveAgentServicePaths({ platform: 'darwin', configPath: '/configs/curio/agents.json', homeDir: '/home/me' });
    expect(base).toMatchObject({
      platform: 'darwin',
      unitPath: '/home/me/Library/LaunchAgents/dev.curio.agent-supervisor.plist',
      configDir: '/configs/curio',
      logsDir: '/configs/curio/logs',
      stdoutLogPath: '/configs/curio/logs/agent-supervisor.log',
      stderrLogPath: '/configs/curio/logs/agent-supervisor.error.log',
    });
    expect(resolveAgentServicePaths({ platform: 'linux', configPath: '/configs/curio/agents.json', homeDir: '/home/me' }).unitPath).toBe(
      '/home/me/.config/systemd/user/curio-agent-supervisor.service',
    );
    const rendered = renderAgentServiceUnit({ paths: base, nodePath: '/n', cliEntryPath: '/c', pathEnv: '/bin' });
    expect(rendered).toContain('<key>ProgramArguments</key>');
  });
});

describe('SIGHUP config hot reload', () => {
  function fakeSupervisor(reloadConfig?: (config: AgentsConfig) => Promise<void>): AgentSupervisor {
    return { reloadConfig } as unknown as AgentSupervisor;
  }

  async function flushReload(): Promise<void> {
    await vi.waitFor(() => true, { timeout: 2_000, interval: 10 });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  it('reloads a valid config on SIGHUP, logs warnings on invalid JSON, and detaches on exit', async () => {
    const dir = await makeTempDir('curio-agent-reload-');
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath);
    const reloadConfig = vi.fn(async (_config: AgentsConfig) => undefined);
    const logs: Array<{ level: string; msg: string; extra: Record<string, unknown> }> = [];
    const log = (level: string, msg: string, extra: Record<string, unknown> = {}) => logs.push({ level, msg, extra });
    const listenersBefore = process.listenerCount('SIGHUP');

    const detach = attachSighupReload({ supervisor: fakeSupervisor(reloadConfig), configPath, log });
    expect(process.listenerCount('SIGHUP')).toBe(listenersBefore + 1);

    process.emit('SIGHUP');
    await flushReload();
    expect(reloadConfig).toHaveBeenCalledTimes(1);
    expect(reloadConfig.mock.calls[0]![0]).toMatchObject({ agents: [{ name: 'pi-doc' }] });
    expect(logs).toEqual([
      {
        level: 'info',
        msg: 'config_reloaded',
        extra: { file: configPath, agents: ['pi-doc'] },
      },
    ]);

    // An invalid file only warns; the daemon keeps its last valid config and stays up.
    await writeFile(configPath, '{ "agents": [', 'utf8');
    process.emit('SIGHUP');
    await flushReload();
    expect(reloadConfig).toHaveBeenCalledTimes(1);
    expect(logs[1]).toMatchObject({ level: 'warn', msg: 'config_reload_failed' });
    expect(logs[1]!.extra.message).toMatch(/Invalid JSON in .*agents\.json/);

    await writeJson(configPath, { agents: [{ name: 'pi-doc', runner: 'pi' }, { name: 'pi-doc', runner: 'pi' }] });
    process.emit('SIGHUP');
    await flushReload();
    expect(reloadConfig).toHaveBeenCalledTimes(1);
    expect(logs[2]!.extra.message).toMatch(/Duplicate agent name "pi-doc"/);

    await writeValidConfig(configPath, { agents: [{ name: 'pi-doc', runner: 'pi' }, { name: 'claude-ui', runner: 'claude' }] });
    process.emit('SIGHUP');
    await flushReload();
    expect(reloadConfig).toHaveBeenCalledTimes(2);
    expect(logs.at(-1)).toMatchObject({ level: 'info', msg: 'config_reloaded', extra: { agents: ['pi-doc', 'claude-ui'] } });

    // A supervisor whose reload throws keeps the listener alive and reports the failure.
    detach();
    const failing = fakeSupervisor(async () => {
      throw new Error('cannot drop agent with live lease');
    });
    const detachFailing = attachSighupReload({ supervisor: failing, configPath, log });
    process.emit('SIGHUP');
    await flushReload();
    expect(logs.at(-1)).toMatchObject({ level: 'warn', msg: 'config_reload_failed' });
    expect(logs.at(-1)!.extra.message).toBe('cannot drop agent with live lease');

    detachFailing();
    expect(process.listenerCount('SIGHUP')).toBe(listenersBefore);
  });

  it('explains that an older supervisor without reloadConfig needs a restart instead of pretending to reload', async () => {
    const dir = await makeTempDir('curio-agent-reload2-');
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath);
    const logs: Array<{ level: string; msg: string }> = [];
    const detach = attachSighupReload({ supervisor: fakeSupervisor(), configPath, log: (level, msg) => logs.push({ level, msg }) });
    process.emit('SIGHUP');
    await flushReload();
    expect(logs).toEqual([{ level: 'warn', msg: 'config_reload_unsupported' }]);
    detach();
  });
});

function doctorOkFetch(): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.endsWith('/api/v1/me')) {
      return new Response(
        JSON.stringify({
          authenticated: true,
          user: { email: 'owner@example.com' },
          token: { scopes: ['curio:read', 'curio:write', 'curio:comment'] },
        }),
        { status: 200 },
      );
    }
    if (url.endsWith('/api/v1/agents')) {
      return new Response(JSON.stringify({ agents: [] }), { status: 200 });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };
}

interface DoctorReportForTests {
  ok: boolean;
  summary?: string;
  checks: { name: string; level: string; detail: string }[];
}

async function doctorReport(configPath: string, homeDir: string, extra: AgentCliDeps = {}): Promise<DoctorReportForTests> {
  const out = collector();
  await runAgentCommand(['doctor', '--config', configPath, '--json'], {
    stdout: out.write,
    homeDir,
    ...extra,
  });
  return JSON.parse(out.text) as DoctorReportForTests;
}

describe('always-on agent pre-approval', () => {
  it('exports only least-privilege tools backed by read, write and comment scopes', () => {
    const expected = [
      'curio_whoami',
      'curio_get',
      'curio_list',
      'curio_versions',
      'curio_diff',
      'curio_comments_list',
      'curio_proposals_list',
      'curio_comment_add',
      'curio_patch',
      'curio_update',
      'curio_create',
      'curio_propose',
    ];
    expect([...ALWAYS_ON_AGENT_TOOLS]).toEqual(expected);
    expect(new Set(ALWAYS_ON_AGENT_TOOLS).size).toBe(ALWAYS_ON_AGENT_TOOLS.length);
    const forbidden = [
      'curio_share',
      'curio_revoke',
      'curio_delete',
      'curio_restore',
      'curio_storage_write',
      'curio_set_governance',
      'curio_proposal_merge',
      'curio_proposal_reject',
    ];
    const allowedScopes = [SCOPE.READ, SCOPE.WRITE, SCOPE.COMMENT, null];
    for (const tool of ALWAYS_ON_AGENT_TOOLS) {
      expect(ALL_TOOLS).toContain(tool);
      expect(forbidden).not.toContain(tool);
      expect(allowedScopes).toContain(TOOL_SCOPES[tool]);
    }
  });

  it('writes claude --allowedTools extra_args on init and add and prints what was pre-approved', async () => {
    const dir = await makeTempDir('curio-agent-preapprove-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    const allowList = ALWAYS_ON_AGENT_TOOLS.map((tool) => `mcp__curio__${tool}`).join(',');
    const out = collector();
    expect(
      await runAgentCommand(
        ['init', '--config', configPath, '--url', 'https://curio.example.com', '--name', 'claude-ui', '--runner', 'claude', '--cwd', dir],
        { stdout: out.write },
      ),
    ).toBe(0);
    const config = JSON.parse(await readFile(configPath, 'utf8')) as { agents: Record<string, unknown>[] };
    expect(config.agents[0]).toMatchObject({ extra_args: ['--allowedTools', allowList] });
    const line = `Pre-approved Curio tools for @claude-ui: ${ALWAYS_ON_AGENT_TOOLS.join(', ')}; sharing and deleting were not pre-approved.`;
    expect(out.text).toContain(line);
    // Never edits other programs' config files.
    await expect(readFile(path.join(dir, '.claude.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path.join(dir, '.claude', 'settings.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    const added = collector();
    expect(
      await runAgentCommand(
        ['add', '--name', 'claude-two', '--runner', 'claude', '--cwd', dir, '--config', configPath],
        { stdout: added.write },
      ),
    ).toBe(0);
    expect(added.text).toContain(
      `Pre-approved Curio tools for @claude-two: ${ALWAYS_ON_AGENT_TOOLS.join(', ')}; sharing and deleting were not pre-approved.`,
    );

    const skipped = collector();
    expect(
      await runAgentCommand(
        ['add', '--name', 'claude-three', '--runner', 'claude', '--cwd', dir, '--no-preapprove', '--config', configPath],
        { stdout: skipped.write },
      ),
    ).toBe(0);
    expect(skipped.text).not.toContain('Pre-approved Curio tools');
    const after = JSON.parse(await readFile(configPath, 'utf8')) as { agents: Record<string, unknown>[] };
    expect(after.agents[1]).toMatchObject({ extra_args: ['--allowedTools', allowList] });
    expect(after.agents[2]).not.toHaveProperty('extra_args');
  });

  it('adds nothing for codex, which allows the same tools by default', async () => {
    const dir = await makeTempDir('curio-agent-preapprove-codex-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    const out = collector();
    expect(
      await runAgentCommand(
        ['init', '--config', configPath, '--url', 'https://curio.example.com', '--name', 'codex-be', '--runner', 'codex', '--cwd', dir],
        { stdout: out.write },
      ),
    ).toBe(0);
    expect(out.text).not.toContain('Pre-approved Curio tools');
    expect(out.text).not.toContain('approval_mode');
    const written = JSON.parse(await readFile(configPath, 'utf8')) as { agents: Record<string, unknown>[] };
    expect(written.agents[0]).not.toHaveProperty('extra_args');
  });

  it('interactive init asks before pre-approving (default yes) and --no-preapprove skips both prompt and extra_args', async () => {
    const dir = await makeTempDir('curio-agent-preapprove-interactive-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    const defaults: Array<{ question: string; defaultValue: boolean }> = [];
    const basePrompt = new ScriptedPrompt(['claude-ui', dir], ['claude'], [false, true, true, false]);
    const prompt: AgentPrompt = {
      input: (question) => basePrompt.input(question),
      select: (question) => basePrompt.select(question),
      confirm: async (question, defaultValue) => {
        defaults.push({ question, defaultValue });
        return basePrompt.confirm(question);
      },
    };
    const out = collector();
    expect(
      await runAgentCommand(['init', '--config', configPath, '--url', 'https://curio.example.com'], { stdout: out.write, prompt }),
    ).toBe(0);
    const preapproveQuestion = defaults.find((entry) => entry.question.startsWith('Pre-approve the Curio tools'));
    expect(preapproveQuestion?.defaultValue).toBe(true);
    const config = JSON.parse(await readFile(configPath, 'utf8')) as { agents: Record<string, unknown>[] };
    expect(config.agents[0]).toMatchObject({
      extra_args: ['--allowedTools', ALWAYS_ON_AGENT_TOOLS.map((tool) => `mcp__curio__${tool}`).join(',')],
    });

    const skippedPath = path.join(dir, 'skipped.json');
    const skipPrompt = new ScriptedPrompt(['claude-two', dir], ['claude'], [false, true, false]);
    const skipOut = collector();
    expect(
      await runAgentCommand(
        ['init', '--config', skippedPath, '--url', 'https://curio.example.com', '--no-preapprove'],
        { stdout: skipOut.write, prompt: skipPrompt },
      ),
    ).toBe(0);
    const skippedConfig = JSON.parse(await readFile(skippedPath, 'utf8')) as { agents: Record<string, unknown>[] };
    expect(skippedConfig.agents[0]).not.toHaveProperty('extra_args');
    expect(skipOut.text).not.toContain('Pre-approved Curio tools');
  });
});

describe('agent doctor — permissions:<agent>', () => {
  it('accepts claude allow rules from extra_args in every documented flag form', async () => {
    const dir = await makeTempDir('curio-agent-perm-claude-extra-');
    process.env.CURIO_CONFIG_DIR = dir;
    process.env.CURIO_TOKEN = 'curio_test_token';
    const configPath = path.join(dir, 'agents.json');
    const variants: Array<{ name: string; extra_args?: string[] }> = [
      { name: 'a', extra_args: ['--allowedTools', 'mcp__curio__curio_get,mcp__curio__curio_comment_add,mcp__curio__curio_patch'] },
      { name: 'b', extra_args: ['--allowed-tools=mcp__curio__curio_get mcp__curio__curio_comment_add,mcp__curio__curio_patch'] },
      {
        name: 'c',
        extra_args: [
          '--allowedTools',
          'mcp__curio__curio_get',
          '--allowedTools=mcp__curio__curio_comment_add',
          '--allowed-tools',
          'mcp__curio__curio_patch',
        ],
      },
      { name: 'd', extra_args: ['--allowedTools', 'mcp__curio'] },
      { name: 'e', extra_args: ['--allowedTools', 'mcp__curio__*'] },
    ];
    await writeValidConfig(configPath, {
      agents: variants.map((variant) => ({
        name: variant.name,
        runner: 'claude',
        bin: process.execPath,
        cwd: dir,
        ...(variant.name === 'a' ? { catch_all: true } : {}),
        ...(variant.extra_args ? { extra_args: variant.extra_args } : {}),
      })),
    });
    const report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    for (const variant of variants) {
      const check = report.checks.find((entry) => entry.name === `permissions:${variant.name}`);
      expect(check, variant.name).toMatchObject({ level: 'ok' });
      expect(check?.detail).toContain('curio_get, curio_comment_add, curio_patch are allowed');
    }
  });

  it('accepts claude allow rules from all three settings files and reports --permission-mode acceptEdits as insufficient', async () => {
    const dir = await makeTempDir('curio-agent-perm-claude-settings-');
    process.env.CURIO_CONFIG_DIR = dir;
    process.env.CURIO_TOKEN = 'curio_test_token';
    const project = path.join(dir, 'project');
    await mkdir(project, { recursive: true });
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, {
      agents: [
        { name: 'claude-a', runner: 'claude', bin: process.execPath, cwd: project, catch_all: true },
        { name: 'claude-b', runner: 'claude', bin: process.execPath, cwd: project },
      ],
    });

    // 1. User settings: ~/.claude/settings.json
    await mkdir(path.join(dir, '.claude'), { recursive: true });
    await writeJson(path.join(dir, '.claude', 'settings.json'), {
      permissions: { allow: ['mcp__curio__*'] },
    });
    let report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    expect(report.checks.find((entry) => entry.name === 'permissions:claude-a')?.level).toBe('ok');

    // 2. Project settings: <cwd>/.claude/settings.json
    await rm(path.join(dir, '.claude', 'settings.json'));
    await mkdir(path.join(project, '.claude'), { recursive: true });
    await writeJson(path.join(project, '.claude', 'settings.json'), {
      permissions: { allow: ['mcp__curio__curio_get', 'mcp__curio__curio_comment_add', 'mcp__curio__curio_patch'] },
    });
    report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    expect(report.checks.find((entry) => entry.name === 'permissions:claude-a')?.level).toBe('ok');

    // 3. Project-local settings: <cwd>/.claude/settings.local.json
    await rm(path.join(project, '.claude', 'settings.json'));
    await writeJson(path.join(project, '.claude', 'settings.local.json'), {
      permissions: { allow: ['mcp__curio__curio_get', 'mcp__curio__curio_comment_add', 'mcp__curio__curio_patch'] },
    });
    report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    expect(report.checks.find((entry) => entry.name === 'permissions:claude-b')?.level).toBe('ok');

    // acceptEdits approves file edits only, never MCP tools; warn with the exact copy-paste fix.
    await rm(path.join(project, '.claude', 'settings.local.json'));
    const acceptEditsConfig = path.join(dir, 'accept-edits.json');
    await writeValidConfig(acceptEditsConfig, {
      agents: [
        {
          name: 'claude-c',
          runner: 'claude',
          bin: process.execPath,
          cwd: project,
          catch_all: true,
          extra_args: ['--permission-mode', 'acceptEdits'],
        },
      ],
    });
    report = await doctorReport(acceptEditsConfig, dir, { fetchFn: doctorOkFetch() });
    const check = report.checks.find((entry) => entry.name === 'permissions:claude-c');
    expect(check).toMatchObject({ level: 'warn' });
    expect(check?.detail).toContain('Permission modes (acceptEdits) do not approve Curio MCP tools.');
    expect(check?.detail).toContain(
      'Fix: add "extra_args": ["--allowedTools", "mcp__curio__curio_get,mcp__curio__curio_comment_add,mcp__curio__curio_patch"] to @claude-c in agents.json',
    );
    expect(check?.detail).not.toContain('bypassPermissions');
  });

  it.each(['*', 'mcp__*', 'mcp__curio__curio_p*'])('treats the broad deny rule %s as blocking curio_patch', async (rule) => {
    const dir = await makeTempDir('curio-agent-deny-glob-');
    process.env.CURIO_CONFIG_DIR = dir;
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, {
      agents: [{ name: 'claude-ui', runner: 'claude', cwd: dir, extra_args: ['--allowedTools', 'mcp__curio__*'] }],
    });
    await mkdir(path.join(dir, '.claude'), { recursive: true });
    await writeJson(path.join(dir, '.claude', 'settings.json'), { permissions: { deny: [rule] } });
    const out = collector();
    await runAgentCommand(['doctor', '--config', configPath, '--json'], { stdout: out.write, homeDir: dir });
    const report = JSON.parse(out.text) as { checks: { name: string; level: string; detail: string }[] };
    const check = report.checks.find((entry) => entry.name === 'permissions:claude-ui');
    expect(check).toMatchObject({ level: 'warn' });
    expect(check?.detail).toContain('A deny rule wins');
    expect(check?.detail).toContain('curio_patch');
  });

  it('lets deny rules win across settings files and extra_args, and says "could not tell" for unparseable files', async () => {
    const dir = await makeTempDir('curio-agent-perm-claude-deny-');
    process.env.CURIO_CONFIG_DIR = dir;
    process.env.CURIO_TOKEN = 'curio_test_token';
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, {
      agents: [{ name: 'claude-deny', runner: 'claude', bin: process.execPath, cwd: dir, catch_all: true }],
    });
    await mkdir(path.join(dir, '.claude'), { recursive: true });
    await writeJson(path.join(dir, '.claude', 'settings.json'), {
      permissions: {
        allow: ['mcp__curio__curio_get', 'mcp__curio__curio_comment_add', 'mcp__curio__curio_patch'],
        deny: ['mcp__curio__curio_patch'],
      },
    });
    await writeJson(configPath, {
      url: 'https://curio.example.com',
      keep_awake: false,
      agents: [
        {
          name: 'claude-deny',
          runner: 'claude',
          bin: process.execPath,
          cwd: dir,
          catch_all: true,
          extra_args: ['--disallowedTools', 'mcp__curio__curio_get'],
        },
      ],
    });
    let report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    let check = report.checks.find((entry) => entry.name === 'permissions:claude-deny');
    expect(check).toMatchObject({ level: 'warn' });
    expect(check?.detail).toContain('Curio tools not allowed');
    expect(check?.detail).toContain('curio_get');
    expect(check?.detail).toContain('curio_patch');
    expect(check?.detail).toContain('A deny rule wins');

    // Unparseable settings file warns with "could not tell" instead of claiming a clean result.
    await writeValidConfig(configPath, {
      agents: [{ name: 'claude-broken', runner: 'claude', bin: process.execPath, cwd: dir, catch_all: true }],
    });
    await writeFile(path.join(dir, '.claude', 'settings.json'), '{ this is not json', 'utf8');
    report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    check = report.checks.find((entry) => entry.name === 'permissions:claude-broken');
    expect(check).toMatchObject({ level: 'warn' });
    expect(check?.detail).toContain('could not tell');
    expect(check?.detail).toContain(path.join(dir, '.claude', 'settings.json'));
    expect(check?.detail).toContain('Fix: add "extra_args"');
  });

  it('warns for codex only when an explicit approval mode blocks Curio tools', async () => {
    const dir = await makeTempDir('curio-agent-perm-codex-');
    process.env.CURIO_CONFIG_DIR = dir;
    process.env.CURIO_TOKEN = 'curio_test_token';
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, {
      agents: [{ name: 'codex-be', runner: 'codex', bin: process.execPath, cwd: dir, catch_all: true }],
    });
    await mkdir(path.join(dir, '.codex'), { recursive: true });
    const tomlPath = path.join(dir, '.codex', 'config.toml');
    const server = '[mcp_servers.curio]\nurl = "https://curio.example.com/mcp"\n';
    const tool = (name: string, mode: string): string => `[mcp_servers.curio.tools."${name}"]\napproval_mode = '${mode}' # note\n`;
    const permissions = async (toml: string | null) => {
      if (toml === null) await rm(tomlPath, { force: true });
      else await writeFile(tomlPath, toml, 'utf8');
      const report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
      return report.checks.find((entry) => entry.name === 'permissions:codex-be');
    };

    // Matches codex-cli 0.179: the default, `auto` and `approve` let annotated Curio tools run.
    for (const toml of [null, server, `${server}default_tools_approval_mode = "auto"\n`, server + tool('curio_patch', 'approve')]) {
      expect(await permissions(toml), String(toml)).toMatchObject({ level: 'ok' });
    }
    const writes = await permissions(`${server}default_tools_approval_mode = "writes"\n`);
    expect(writes).toMatchObject({ level: 'warn' });
    expect(writes?.detail).toContain('cancel: curio_comment_add, curio_patch (');
    expect(writes?.detail).toContain('[mcp_servers.curio.tools.curio_patch]\napproval_mode = "approve"');
    const prompt = await permissions(`${server}default_tools_approval_mode = "prompt"\n${tool('curio_get', 'approve')}`);
    expect(prompt?.detail).toContain('cancel: curio_comment_add, curio_patch (');
    expect((await permissions(server + tool('curio_patch', 'prompt')))?.detail).toContain('cancel: curio_patch (');
    // Another server's settings are irrelevant.
    expect(await permissions(`${server}[mcp_servers.other]\ndefault_tools_approval_mode = "prompt"\n`)).toMatchObject({ level: 'ok' });
    const broken = await permissions(`this is not valid toml\n${server}`);
    expect(broken).toMatchObject({ level: 'warn' });
    expect(broken?.detail).toContain('could not tell');
  });

  it('fails doctor for a codex agent outside a git repository unless the check is skipped', async () => {
    const dir = await makeTempDir('curio-agent-codex-git-');
    process.env.CURIO_CONFIG_DIR = dir;
    process.env.CURIO_TOKEN = 'curio_test_token';
    const configPath = path.join(dir, 'agents.json');
    const gitCheck = async (extra: Record<string, unknown>) => {
      await writeValidConfig(configPath, {
        agents: [{ name: 'codex-be', runner: 'codex', bin: process.execPath, cwd: dir, catch_all: true, ...extra }],
      });
      const report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
      return report.checks.find((entry) => entry.name === 'git:codex-be');
    };
    const failed = await gitCheck({});
    expect(failed).toMatchObject({ level: 'error' });
    expect(failed?.detail).toContain('"extra_args": ["--skip-git-repo-check"]');
    expect(await gitCheck({ extra_args: ['--skip-git-repo-check'] })).toBeUndefined();
  });

  it.each([
    ['codex', '.codex/config.toml', '[mcp_servers.curio]\nurl = "https://c.example/mcp"\nbearer_token_env_var = "CURIO_TOKEN"\n', 'error'],
    ['codex', '.codex/config.toml', '[mcp_servers.curio]\ncommand = "npx"\nenv_vars = ["CURIO_URL", "CURIO_TOKEN"]\n', 'error'],
    ['codex', '.codex/config.toml', '[mcp_servers.curio]\nurl = "https://c.example/mcp"\nbearer_token_env_var = "MY_TOKEN"\n[mcp_servers.x]\nbearer_token_env_var = "CURIO_TOKEN"\n', 'ok'],
    ['claude', '.claude.json', '{"mcpServers":{"curio":{"url":"https://c.example/mcp","headers":{"Authorization":"Bearer ${CURIO_TOKEN}"}}}}', 'error'],
    ['pi', '.pi/agent/mcp.json', '{"mcpServers":{"curio":{"command":"npx","env":{"CURIO_TOKEN":"${CURIO_TOKEN}"}}}}', 'error'],
    ['pi', '.pi/agent/mcp.json', '{"mcpServers":{"curio":{"command":"npx","env":{"CURIO_TOKEN":"curio_literal"}}}}', 'ok'],
    ['opencode', '.config/opencode/opencode.jsonc', '{"mcp":{"curio":{"headers":{"Authorization":"Bearer {env:CURIO_TOKEN}"}}}}', 'error'],
  ])('checks whether %s in %s relies on the stripped CURIO_TOKEN', async (runner, file, text, level) => {
    const dir = await makeTempDir('curio-agent-token-env-');
    process.env.CURIO_CONFIG_DIR = dir;
    process.env.CURIO_TOKEN = 'curio_test_token';
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, { agents: [{ name: 'one', runner, bin: process.execPath, cwd: dir, catch_all: true }] });
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text, 'utf8');
    const report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    const check = report.checks.find((entry) => entry.name.startsWith(`mcp_config:${runner}`));
    expect(check, check?.detail).toMatchObject({ level });
    if (level === 'error') expect(check?.detail).toContain('passthrough_env');
  });
});

describe('agent doctor — scoped mcp_config checks', () => {
  it('honours claude user scope, this cwd local scope up to the git root, and <cwd>/.mcp.json', async () => {
    const dir = await makeTempDir('curio-agent-mcp-claude-');
    process.env.CURIO_CONFIG_DIR = dir;
    process.env.CURIO_TOKEN = 'curio_test_token';
    const repo = path.join(dir, 'repo');
    const sub = path.join(repo, 'sub');
    const other = path.join(dir, 'other');
    await mkdir(path.join(repo, '.git'), { recursive: true });
    await mkdir(sub, { recursive: true });
    await mkdir(other, { recursive: true });
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, {
      agents: [{ name: 'claude-a', runner: 'claude', bin: process.execPath, cwd: sub, catch_all: true }],
    });

    // Another project in ~/.claude.json must not report a false ok.
    await writeJson(path.join(dir, '.claude.json'), {
      projects: { [other]: { mcpServers: { curio: { command: 'npx' } } } },
    });
    let report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    let check = report.checks.find((entry) => entry.name === 'mcp_config:claude:claude-a');
    expect(check).toMatchObject({ level: 'warn' });
    expect(check?.detail).toContain('-s user');
    expect(check?.detail).toContain(`cd ${sub}`);

    // Local scope for a parent directory up to the git root is honoured.
    await writeJson(path.join(dir, '.claude.json'), {
      projects: { [repo]: { mcpServers: { curio: { command: 'npx' } } } },
    });
    report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    check = report.checks.find((entry) => entry.name === 'mcp_config:claude:claude-a');
    expect(check).toMatchObject({ level: 'ok', detail: `${path.join(dir, '.claude.json')} registers the "curio" MCP server` });

    // Local scope for the exact cwd, user scope, and <cwd>/.mcp.json also count.
    await writeJson(path.join(dir, '.claude.json'), {
      projects: { [sub]: { mcpServers: { curio: { command: 'npx' } } } },
    });
    report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    expect(report.checks.find((entry) => entry.name === 'mcp_config:claude:claude-a')?.level).toBe('ok');
    await writeJson(path.join(dir, '.claude.json'), { mcpServers: { curio: { command: 'npx' } } });
    report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    expect(report.checks.find((entry) => entry.name === 'mcp_config:claude:claude-a')?.level).toBe('ok');
    await rm(path.join(dir, '.claude.json'));
    await writeJson(path.join(sub, '.mcp.json'), { mcpServers: { curio: { command: 'npx' } } });
    report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    expect(report.checks.find((entry) => entry.name === 'mcp_config:claude:claude-a')).toMatchObject({
      level: 'ok',
      detail: `${path.join(sub, '.mcp.json')} registers the "curio" MCP server`,
    });

    // One check per agent when cwd matters: one claude agent sees its local scope, the other does not.
    await rm(path.join(sub, '.mcp.json'));
    await writeJson(path.join(dir, '.claude.json'), {
      projects: { [repo]: { mcpServers: { curio: { command: 'npx' } } } },
    });
    const twoAgents = path.join(dir, 'agents-two.json');
    await writeValidConfig(twoAgents, {
      agents: [
        { name: 'claude-a', runner: 'claude', bin: process.execPath, cwd: sub, catch_all: true },
        { name: 'claude-b', runner: 'claude', bin: process.execPath, cwd: other },
      ],
    });
    report = await doctorReport(twoAgents, dir, { fetchFn: doctorOkFetch() });
    expect(report.checks.find((entry) => entry.name === 'mcp_config:claude:claude-a')?.level).toBe('ok');
    expect(report.checks.find((entry) => entry.name === 'mcp_config:claude:claude-b')?.level).toBe('warn');
  });

  it('reads opencode .json/.jsonc in home and project, tolerates comments and trailing commas inside strings, and hints mcp.curio', async () => {
    const dir = await makeTempDir('curio-agent-mcp-opencode-');
    process.env.CURIO_CONFIG_DIR = dir;
    process.env.CURIO_TOKEN = 'curio_test_token';
    const project = path.join(dir, 'project');
    await mkdir(project, { recursive: true });
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, {
      agents: [{ name: 'oc-fe', runner: 'opencode', bin: process.execPath, cwd: project, catch_all: true }],
    });
    const jsonc = [
      '{',
      '  // comment with "quotes" and [brackets]',
      `  "note": "keep // not a comment and ,] inside strings",`,
      '  /* block comment */',
      '  "mcp": {',
      '    "curio": {',
      '      "type": "remote",',
      '      "url": "https://curio.example.com/mcp?a=1,}",',
      '    },',
      '  },',
      '}',
    ].join('\n');
    await writeFile(path.join(project, 'opencode.jsonc'), jsonc, 'utf8');
    let report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    expect(report.checks.find((entry) => entry.name === 'mcp_config:opencode:oc-fe')).toMatchObject({
      level: 'ok',
      detail: `${path.join(project, 'opencode.jsonc')} registers the "curio" MCP server`,
    });

    await rm(path.join(project, 'opencode.jsonc'));
    await mkdir(path.join(dir, '.config', 'opencode'), { recursive: true });
    await writeFile(path.join(dir, '.config', 'opencode', 'opencode.json'), jsonc, 'utf8');
    report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    expect(report.checks.find((entry) => entry.name === 'mcp_config:opencode:oc-fe')).toMatchObject({
      level: 'ok',
      detail: `${path.join(dir, '.config', 'opencode', 'opencode.json')} registers the "curio" MCP server`,
    });

    // The old mcp.servers shape is not the real entry; the fix names mcp.curio.
    await writeJson(path.join(dir, '.config', 'opencode', 'opencode.json'), {
      mcp: { servers: { curio: { type: 'local' } } },
    });
    report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    const missing = report.checks.find((entry) => entry.name === 'mcp_config:opencode:oc-fe');
    expect(missing).toMatchObject({ level: 'warn' });
    expect(missing?.detail).toContain('mcp.curio');
    expect(missing?.detail).not.toContain('"mcp" -> "servers"');
  });

  it('accepts <cwd>/.pi/mcp.json for pi agents', async () => {
    const dir = await makeTempDir('curio-agent-mcp-pi-project-');
    process.env.CURIO_CONFIG_DIR = dir;
    process.env.CURIO_TOKEN = 'curio_test_token';
    const project = path.join(dir, 'project');
    await mkdir(path.join(project, '.pi'), { recursive: true });
    await writeJson(path.join(project, '.pi', 'mcp.json'), { mcpServers: { curio: { url: 'https://curio.example.com/mcp' } } });
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, {
      agents: [{ name: 'pi-doc', runner: 'pi', bin: process.execPath, cwd: project, catch_all: true }],
    });
    const report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    expect(report.checks.find((entry) => entry.name === 'mcp_config:pi:pi-doc')).toMatchObject({
      level: 'ok',
      detail: `${path.join(project, '.pi', 'mcp.json')} registers the "curio" MCP server`,
    });
  });
});

describe('agent doctor — plain text summary', () => {
  async function setupReadyDoctor(dir: string): Promise<{ configPath: string; binDir: string }> {
    const binDir = path.join(dir, 'bin');
    await mkdir(binDir, { recursive: true });
    const keepAwakeBin = process.platform === 'darwin' ? 'caffeinate' : 'systemd-inhibit';
    if (process.platform === 'darwin' || process.platform === 'linux') {
      const file = path.join(binDir, keepAwakeBin);
      await writeFile(file, '#!/bin/sh\nexit 0\n', 'utf8');
      await chmod(file, 0o755);
    }
    const configPath = path.join(dir, 'agents.json');
    await writeValidConfig(configPath, {
      agents: [{ name: 'pi-doc', runner: 'pi', bin: process.execPath, cwd: dir, catch_all: true }],
    });
    await mkdir(path.join(dir, '.pi', 'agent'), { recursive: true });
    await writeJson(path.join(dir, '.pi', 'agent', 'mcp.json'), { mcpServers: { curio: { url: 'https://curio.example.com/mcp' } } });
    return { configPath, binDir };
  }

  it('ends with Ready when every check is ok and keeps the JSON shape', async () => {
    const dir = await makeTempDir('curio-agent-doctor-summary-ready-');
    process.env.CURIO_CONFIG_DIR = dir;
    process.env.CURIO_TOKEN = 'curio_test_token';
    process.env.PATH = savedPath;
    const { configPath, binDir } = await setupReadyDoctor(dir);
    process.env.PATH = binDir;

    const out = collector();
    const code = await runAgentCommand(['doctor', '--config', configPath], {
      stdout: out.write,
      homeDir: dir,
      fetchFn: doctorOkFetch(),
    });
    expect(code, out.text).toBe(0);
    expect(out.text.endsWith('Ready\n')).toBe(true);
    expect(out.text).not.toContain('Fix these');

    const report = await doctorReport(configPath, dir, { fetchFn: doctorOkFetch() });
    expect(report.ok).toBe(true);
    expect(report.summary).toBe('Ready');
    expect(Array.isArray(report.checks)).toBe(true);
  });

  it('lists only warn and FAIL checks in order under Fix these N things first', async () => {
    const dir = await makeTempDir('curio-agent-doctor-summary-fix-');
    process.env.CURIO_CONFIG_DIR = dir;
    delete process.env.CURIO_TOKEN;
    process.env.PATH = savedPath;
    const { configPath, binDir } = await setupReadyDoctor(dir);
    process.env.PATH = binDir;
    await rm(path.join(dir, '.pi', 'agent', 'mcp.json'));

    const out = collector();
    const code = await runAgentCommand(['doctor', '--config', configPath], {
      stdout: out.write,
      homeDir: dir,
    });
    expect(code, out.text).toBe(1);
    const summaryStart = out.text.indexOf('Fix these 2 things first:\n');
    expect(summaryStart).toBeGreaterThan(-1);
    const summary = out.text.slice(summaryStart);
    expect(summary).toBe(
      'Fix these 2 things first:\n  - credentials (details above)\n  - mcp_config:pi:pi-doc (details above)\n',
    );
    expect(out.text).toContain('[FAIL] credentials:');
    expect(out.text).toContain('[warn] mcp_config:pi:pi-doc:');
    expect(summary).not.toContain('[ok]');

    const report = await doctorReport(configPath, dir);
    expect(report.ok).toBe(false);
    expect(report.summary).toBe('Fix these 2 things first');
    expect(report.checks.find((entry) => entry.name === 'credentials')?.level).toBe('error');
    expect(report.checks.find((entry) => entry.name === 'mcp_config:pi:pi-doc')?.level).toBe('warn');
  });
});

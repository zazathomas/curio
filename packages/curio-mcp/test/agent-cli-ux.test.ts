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
  attachSighupReload,
  probeAgentSse,
  runAgentCommand,
  type AgentCliDeps,
  type AgentPrompt,
} from '../src/agent/cli.js';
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
      [true, true, true, false, false],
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
    expect(config.agents[1]).toMatchObject({ name: 'claude-ui', runner: 'claude', cwd: workdir, catch_all: false, worktree: false });
    // Prompts: runner, handle, cwd, worktree, catch_all, add-another; then runner, handle, cwd, worktree, add-another; url.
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
    expect(check('mcp_config:pi')).toMatchObject({ level: 'ok', detail: `${path.join(dir, '.pi', 'agent', 'mcp.json')} registers the "curio" MCP server` });
    expect(report.checks.filter((entry) => entry.name === 'mcp_config:pi')).toHaveLength(1); // deduplicated per runner
    expect(check('mcp_config:claude')).toMatchObject({
      level: 'warn',
      detail:
        `No "curio" MCP server found in ~/.claude.json or ~/.claude/settings.json. ` +
        `Fix: claude mcp add --transport http curio https://curio.example.com/mcp (writes ~/.claude.json or ~/.claude/settings.json)`,
    });
    expect(check('mcp_config:codex')).toMatchObject({ level: 'ok', detail: `${path.join(dir, '.codex', 'config.toml')} registers the "curio" MCP server` });
    expect(check('mcp_config:opencode')?.level).toBe('warn');
    expect(check('mcp_config:opencode')?.detail).toContain(`Could not read ${path.join(dir, '.config', 'opencode', 'opencode.json')}.`);
    expect(check('mcp_config:opencode')?.detail).toContain('~/.config/opencode/opencode.json');
    expect(report.checks.some((entry) => entry.name.startsWith('mcp_config:'))).toBe(true);
  });

  it('finds curio in the ~/.claude/settings.json fallback and in opencode mcp.servers, and skips invalid JSON', async () => {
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
    await writeJson(path.join(dir, '.config', 'opencode', 'opencode.json'), { mcp: { servers: { curio: { type: 'local' } } } });

    const out = collector();
    await runAgentCommand(['doctor', '--config', configPath, '--json'], { stdout: out.write, homeDir: dir });
    const report = JSON.parse(out.text) as { checks: { name: string; level: string; detail: string }[] };
    const check = (name: string) => report.checks.find((entry) => entry.name === name);
    expect(check('mcp_config:claude')).toMatchObject({ level: 'ok', detail: `${path.join(dir, '.claude', 'settings.json')} registers the "curio" MCP server` });
    expect(check('mcp_config:opencode')).toMatchObject({ level: 'ok' });
    // Without a server URL the hint keeps the <curio-url> placeholder.
    expect(check('mcp_config:opencode')?.detail).not.toContain('<curio-url>');

    // Both claude files present but invalid/empty: the check warns and names the unreadable file.
    await writeFile(path.join(dir, '.claude', 'settings.json'), 'null', 'utf8');
    const out2 = collector();
    await runAgentCommand(['doctor', '--config', configPath, '--json'], { stdout: out2.write, homeDir: dir });
    const report2 = JSON.parse(out2.text) as { checks: { name: string; level: string; detail: string }[] };
    expect(report2.checks.find((entry) => entry.name === 'mcp_config:claude')).toMatchObject({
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

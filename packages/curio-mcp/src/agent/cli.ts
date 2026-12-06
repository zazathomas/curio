/**
 * CLI handlers for `curio-mcp agent init|start|doctor`.
 */

import { execFile } from 'node:child_process';
import { access, constants, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { readCredentials } from '../credentials.js';
import {
  AGENT_RUNNERS,
  DEFAULT_MAX_AGENT_HOPS,
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_SESSION_MAX_TURNS,
  DEFAULT_TIMEOUT_MS,
  agentConfigSchema,
  agentsConfigSchema,
  defaultAgentsConfigPath,
  loadAgentsConfig,
  parseAgentsConfig,
  type AgentRunner,
  type AgentsConfig,
} from './config.js';
import { AgentSupervisor } from './supervisor.js';
import { authorizedFetch, createTokenProvider, type FetchLike } from './token-provider.js';

const AGENT_HELP = `curio-mcp agent — always-on Curio multi-agent supervisor

Usage:
  curio-mcp agent init [--config <path>] [--url <url>] [--name <handle>] [--runner pi|claude|codex|opencode] [--cwd <dir>] [--force]
  curio-mcp agent start [--config <path>] [--name <handle>] [--runner pi|claude|codex|opencode|acp] [--url <url>] [--bin <path>] [--cwd <dir>] [--model <id>] [--system <text>] [--catch-all] [--timeout-ms <ms>] [--max-concurrent-runs <n>] [--no-keep-awake]
  curio-mcp agent doctor [--config <path>] [--url <url>] [--json]

Config:
  Defaults to ~/.config/curio/agents.json (or $CURIO_CONFIG_DIR/agents.json).
`;

interface ParsedAgentArgs {
  flags: Map<string, string | boolean>;
  positionals: string[];
}

function parseAgentArgs(argv: string[]): ParsedAgentArgs {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(name, next);
      index += 1;
    } else {
      flags.set(name, true);
    }
  }
  return { flags, positionals };
}

function stringFlag(args: ParsedAgentArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

function numberFlag(args: ParsedAgentArgs, name: string): number | undefined {
  const value = stringFlag(args, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`--${name} must be a number (received "${value}").`);
  }
  return parsed;
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function findExecutable(bin: string): Promise<string | null> {
  if (bin.includes(path.sep) || (process.platform === 'win32' && bin.includes('/'))) {
    try {
      await access(bin, constants.X_OK);
      return path.resolve(bin);
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH ?? '';
  const extensions =
    process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = path.join(dir, `${bin}${ext}`);
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

const execFileAsync = promisify(execFile);

async function isGitRepository(dir: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree']);
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

/** Keys present in the raw JSON that the schema does not know (top level and per agent). */
async function unknownConfigKeys(filePath: string): Promise<string[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return [];
  }
  if (!raw || typeof raw !== 'object') return [];
  const topKnown = new Set(Object.keys(agentsConfigSchema.innerType().shape));
  const agentKnown = new Set(Object.keys(agentConfigSchema.shape));
  const unknown: string[] = [];
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (!topKnown.has(key)) unknown.push(key);
  }
  const agents = (raw as { agents?: unknown }).agents;
  if (Array.isArray(agents)) {
    agents.forEach((agent, index) => {
      if (!agent || typeof agent !== 'object') return;
      const label = typeof (agent as { name?: unknown }).name === 'string' ? `@${(agent as { name: string }).name}` : `agents[${index}]`;
      for (const key of Object.keys(agent as Record<string, unknown>)) {
        if (!agentKnown.has(key)) unknown.push(`${label}.${key}`);
      }
    });
  }
  return unknown;
}

export interface AgentCliDeps {
  fetchFn?: FetchLike | undefined;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export async function runAgentInit(args: ParsedAgentArgs, deps: AgentCliDeps = {}): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const targetPath = path.resolve(stringFlag(args, 'config') ?? defaultAgentsConfigPath());
  const force = args.flags.get('force') === true;

  if (!force && (await fileExists(targetPath))) {
    throw new Error(
      `Config already exists at ${targetPath}. Pass --force to overwrite it, or edit it directly.`,
    );
  }

  const runnerInput = (stringFlag(args, 'runner') ?? 'pi').trim().toLowerCase();
  if (!AGENT_RUNNERS.includes(runnerInput as AgentRunner)) {
    throw new Error(`Unsupported --runner "${runnerInput}". Choose one of: ${AGENT_RUNNERS.join(', ')}.`);
  }
  const runner = runnerInput as AgentRunner;
  const name = (stringFlag(args, 'name') ?? runner).trim();
  const cwd = path.resolve(stringFlag(args, 'cwd') ?? process.cwd());
  const stored = await readCredentials();
  const url = stringFlag(args, 'url') ?? process.env.CURIO_URL?.trim() ?? stored?.base_url;

  // Every tunable is written out with its default so the file documents itself.
  const config = parseAgentsConfig({
    ...(url ? { url } : {}),
    keep_awake: true,
    max_concurrent_runs: DEFAULT_MAX_CONCURRENT_RUNS,
    max_agent_hops: DEFAULT_MAX_AGENT_HOPS,
    agents: [
      {
        name,
        runner,
        cwd,
        catch_all: true,
        timeout_ms: DEFAULT_TIMEOUT_MS,
        max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
        session_max_turns: DEFAULT_SESSION_MAX_TURNS,
        worktree: false,
      },
    ],
  });

  await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  await writeFile(targetPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  writeOut(
    `Created Curio agent config at ${targetPath}\n` +
      `Next steps:\n` +
      `  1. Sign in (if not already): curio-mcp login --url ${url ?? 'https://curio.example.com'}\n` +
      `  2. Verify setup:             curio-mcp agent doctor --config ${targetPath}\n` +
      `  3. Start supervisor:         curio-mcp agent start --config ${targetPath}\n`,
  );
  return 0;
}

export interface DoctorCheck {
  name: string;
  level: 'ok' | 'warn' | 'error';
  detail: string;
}

export async function runAgentDoctor(args: ParsedAgentArgs, deps: AgentCliDeps = {}): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const fetchFn = deps.fetchFn ?? fetch;
  const jsonMode = args.flags.get('json') === true;
  const checks: DoctorCheck[] = [];

  const configPath = stringFlag(args, 'config') ?? defaultAgentsConfigPath();
  let config: AgentsConfig | null = null;
  try {
    const loaded = await loadAgentsConfig(configPath);
    config = loaded.config;
    checks.push({
      name: 'config',
      level: 'ok',
      detail: `Valid config at ${loaded.path} (${config.agents.length} agent${config.agents.length === 1 ? '' : 's'}: ${config.agents.map((a) => `@${a.name}`).join(', ')})`,
    });
    // Zod strips unknown keys silently; a typo such as "session_max_turn" would just be ignored.
    const unknown = await unknownConfigKeys(loaded.path);
    if (unknown.length > 0) {
      checks.push({
        name: 'config_keys',
        level: 'warn',
        detail: `Unknown keys are ignored: ${unknown.join(', ')}`,
      });
    }
  } catch (error) {
    const exists = await fileExists(configPath);
    checks.push({
      name: 'config',
      level: exists ? 'error' : 'warn',
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const resolvedUrl = stringFlag(args, 'url') ?? config?.url ?? process.env.CURIO_URL?.trim();
  let provider = null;
  try {
    provider = await createTokenProvider({ baseUrl: resolvedUrl, fetchFn });
    const baseUrl = await provider.getBaseUrl();
    checks.push({
      name: 'credentials',
      level: 'ok',
      detail: `Using ${provider.mode === 'static' ? 'CURIO_TOKEN' : 'OAuth 2.1 credentials'} for ${baseUrl}`,
    });
  } catch (error) {
    checks.push({
      name: 'credentials',
      level: 'error',
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  if (provider) {
    try {
      const meRes = await authorizedFetch(
        provider,
        '/api/v1/me',
        { headers: { accept: 'application/json' } },
        fetchFn,
      );
      if (!meRes.ok) {
        checks.push({
          name: 'auth',
          level: 'error',
          detail: `GET /api/v1/me returned HTTP ${meRes.status}`,
        });
      } else {
        const me = (await meRes.json()) as {
          authenticated?: boolean;
          user?: { email?: string };
          token?: { scopes?: string[] } | null;
        };
        if (!me.authenticated || !me.user?.email) {
          checks.push({ name: 'auth', level: 'error', detail: 'Token or session is not authenticated.' });
        } else {
          checks.push({
            name: 'auth',
            level: 'ok',
            detail: `Authenticated as ${me.user.email}`,
          });
          const scopes = me.token?.scopes ?? (await readCredentials())?.scopes ?? [];
          const required = ['curio:read', 'curio:write', 'curio:comment'];
          const missing = scopes.length > 0 ? required.filter((scope) => !scopes.includes(scope)) : [];
          if (missing.length > 0) {
            checks.push({
              name: 'scopes',
              level: 'warn',
              detail: `Missing recommended scopes: ${missing.join(', ')} (have: ${scopes.join(' ')})`,
            });
          } else if (scopes.length > 0) {
            checks.push({
              name: 'scopes',
              level: 'ok',
              detail: `Scopes include ${required.join(', ')}`,
            });
          }
        }
      }

      const agentsRes = await authorizedFetch(
        provider,
        '/api/v1/agents',
        { headers: { accept: 'application/json' } },
        fetchFn,
      );
      if (agentsRes.ok) {
        const payload = (await agentsRes.json()) as { agents?: { handle: string; online: boolean }[] };
        const online = (payload.agents ?? []).filter((entry) => entry.online).map((entry) => `@${entry.handle}`);
        checks.push({
          name: 'server',
          level: 'ok',
          detail:
            online.length > 0
              ? `Agent inbox API reachable (online: ${online.join(', ')})`
              : 'Agent inbox API reachable (no agents currently online)',
        });
      } else {
        checks.push({
          name: 'server',
          level: 'error',
          detail: `GET /api/v1/agents returned HTTP ${agentsRes.status}`,
        });
      }
    } catch (error) {
      checks.push({
        name: 'server',
        level: 'error',
        detail: `Failed to reach Curio server: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  if (config) {
    for (const agent of config.agents) {
      const bin = agent.bin ?? agent.runner;
      const found = await findExecutable(bin);
      checks.push({
        name: `runner:${agent.name}`,
        level: found ? 'ok' : 'error',
        detail: found ? `${bin} -> ${found}` : `Executable "${bin}" not found in PATH`,
      });
      const cwd = path.resolve(agent.cwd ?? process.cwd());
      let cwdOk = false;
      try {
        const info = await stat(cwd);
        cwdOk = info.isDirectory();
        checks.push({
          name: `cwd:${agent.name}`,
          level: cwdOk ? 'ok' : 'error',
          detail: cwdOk ? cwd : `${cwd} is not a directory`,
        });
      } catch {
        checks.push({
          name: `cwd:${agent.name}`,
          level: 'error',
          detail: `Working directory does not exist: ${cwd}`,
        });
      }
      if (agent.worktree === true && cwdOk) {
        const repo = await isGitRepository(cwd);
        checks.push({
          name: `worktree:${agent.name}`,
          level: repo ? 'ok' : 'error',
          detail: repo
            ? `will run in a git worktree of ${cwd} (branch curio-agent/${agent.name})`
            : `worktree: true but ${cwd} is not a git repository`,
        });
      }
    }
    // Two agents editing the same checkout step on each other's working tree.
    const byCwd = new Map<string, string[]>();
    for (const agent of config.agents) {
      if (agent.worktree === true) continue;
      const cwd = path.resolve(agent.cwd ?? process.cwd());
      byCwd.set(cwd, [...(byCwd.get(cwd) ?? []), agent.name]);
    }
    for (const [cwd, names] of byCwd) {
      if (names.length < 2) continue;
      checks.push({
        name: 'shared_cwd',
        level: 'warn',
        detail: `${names.map((n) => `@${n}`).join(', ')} share ${cwd}; set "worktree": true on code-editing agents so they get separate git worktrees`,
      });
    }
    if (config.max_agent_hops === 0) {
      checks.push({ name: 'handoffs', level: 'ok', detail: 'agent-to-agent hand-offs disabled (max_agent_hops: 0)' });
    } else if (config.agents.length > 1) {
      checks.push({
        name: 'handoffs',
        level: 'ok',
        detail: `agent-to-agent hand-offs enabled, ${config.max_agent_hops ?? DEFAULT_MAX_AGENT_HOPS} hops per card/thread between human comments`,
      });
    }
  }

  if (process.platform === 'darwin' || process.platform === 'linux') {
    const keepAwakeBin = process.platform === 'darwin' ? 'caffeinate' : 'systemd-inhibit';
    const found = await findExecutable(keepAwakeBin);
    checks.push({
      name: 'keep_awake',
      level: found ? 'ok' : 'warn',
      detail: found ? `${keepAwakeBin} available (${found})` : `${keepAwakeBin} not found on PATH`,
    });
  }

  const healthy = !checks.some((check) => check.level === 'error');
  if (jsonMode) {
    writeOut(`${JSON.stringify({ ok: healthy, checks }, null, 2)}\n`);
  } else {
    for (const check of checks) {
      const badge = check.level === 'ok' ? '[ok]  ' : check.level === 'warn' ? '[warn]' : '[FAIL]';
      writeOut(`${badge} ${check.name}: ${check.detail}\n`);
    }
  }
  return healthy ? 0 : 1;
}

export async function resolveStartConfig(args: ParsedAgentArgs): Promise<AgentsConfig> {
  const explicitConfig = stringFlag(args, 'config');
  const flagName = stringFlag(args, 'name');
  const flagRunner = stringFlag(args, 'runner');
  const flagUrl = stringFlag(args, 'url');
  const flagPollMs = numberFlag(args, 'poll-ms');
  const flagTimeoutMs = numberFlag(args, 'timeout-ms');
  const flagMaxOutputBytes = numberFlag(args, 'max-output-bytes');
  const flagMaxConcurrent = numberFlag(args, 'max-concurrent-runs');
  const flagKeepAwake = args.flags.get('no-keep-awake') === true ? false : args.flags.get('keep-awake') === true ? true : undefined;

  let config: AgentsConfig;
  if (explicitConfig) {
    const loaded = await loadAgentsConfig(explicitConfig);
    config = loaded.config;
    if (flagName) {
      const filtered = config.agents.filter((a) => a.name.toLowerCase() === flagName.toLowerCase());
      if (filtered.length === 0) {
        throw new Error(`Agent "${flagName}" was not found in ${loaded.path}.`);
      }
      config = { ...config, agents: filtered };
    }
  } else if (flagName || flagRunner) {
    const runner = (flagRunner ?? 'pi').trim().toLowerCase();
    const name = (flagName ?? runner).trim();
    const catchAll = args.flags.get('catch-all') === true || !flagName;
    const bin = stringFlag(args, 'bin');
    const cwd = stringFlag(args, 'cwd');
    const model = stringFlag(args, 'model');
    const system = stringFlag(args, 'system');
    config = parseAgentsConfig({
      ...(flagUrl ? { url: flagUrl } : {}),
      ...(flagPollMs !== undefined ? { poll_ms: flagPollMs } : {}),
      ...(flagKeepAwake !== undefined ? { keep_awake: flagKeepAwake } : {}),
      ...(flagMaxConcurrent !== undefined ? { max_concurrent_runs: flagMaxConcurrent } : {}),
      agents: [
        {
          name,
          runner,
          ...(bin ? { bin } : {}),
          ...(cwd ? { cwd } : {}),
          ...(model ? { model } : {}),
          ...(system ? { system } : {}),
          catch_all: catchAll,
          ...(flagTimeoutMs !== undefined ? { timeout_ms: flagTimeoutMs } : {}),
          ...(flagMaxOutputBytes !== undefined ? { max_output_bytes: flagMaxOutputBytes } : {}),
        },
      ],
    });
  } else {
    const loaded = await loadAgentsConfig(defaultAgentsConfigPath());
    config = loaded.config;
  }

  return parseAgentsConfig({
    ...config,
    ...(flagUrl ? { url: flagUrl } : {}),
    ...(flagPollMs !== undefined ? { poll_ms: flagPollMs } : {}),
    ...(flagKeepAwake !== undefined ? { keep_awake: flagKeepAwake } : {}),
    ...(flagMaxConcurrent !== undefined ? { max_concurrent_runs: flagMaxConcurrent } : {}),
    agents: config.agents.map((agent) => ({
      ...agent,
      ...(flagTimeoutMs !== undefined ? { timeout_ms: flagTimeoutMs } : {}),
      ...(flagMaxOutputBytes !== undefined ? { max_output_bytes: flagMaxOutputBytes } : {}),
    })),
  });
}

export async function runAgentStart(args: ParsedAgentArgs, deps: AgentCliDeps = {}): Promise<number> {
  const config = await resolveStartConfig(args);
  const tokenProvider = await createTokenProvider({
    baseUrl: config.url,
    fetchFn: deps.fetchFn,
  });
  const supervisor = new AgentSupervisor({
    config,
    tokenProvider,
    fetchFn: deps.fetchFn,
  });
  await supervisor.start();

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void supervisor.stop();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  // Resolves 0 after a clean stop, 1 when a fatal condition (e.g. every handle lease lost to
  // another daemon) stopped the supervisor so a service manager restarts it cleanly.
  return supervisor.waitForExit();
}

export async function runAgentCommand(argv: string[], deps: AgentCliDeps = {}): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const [subcommand = 'help', ...rest] = argv;
  const args = parseAgentArgs(rest);

  switch (subcommand) {
    case 'help':
    case '--help':
    case '-h':
      writeOut(AGENT_HELP);
      return 0;
    case 'init':
      return runAgentInit(args, deps);
    case 'doctor':
      return runAgentDoctor(args, deps);
    case 'start':
      return runAgentStart(args, deps);
    default:
      throw new Error(`Unknown agent subcommand "${subcommand}". Run \`curio-mcp agent help\`.`);
  }
}

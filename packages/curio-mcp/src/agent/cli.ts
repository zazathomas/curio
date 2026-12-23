/**
 * CLI handlers for `curio-mcp agent init|add|remove|list|prune|start|doctor|service`.
 */

import { execFile } from 'node:child_process';
import { access, constants, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { readCredentials, credentialsDir } from '../credentials.js';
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
  type AgentEntryConfig,
  type AgentRunner,
  type AgentsConfig,
} from './config.js';
import { runAgentServiceCommand, type AgentServiceDeps } from './service.js';
import { AgentSupervisor, type SupervisorLogEntry } from './supervisor.js';
import { authorizedFetch, createTokenProvider, type FetchLike, type TokenProvider } from './token-provider.js';

const AGENT_HELP = `curio-mcp agent — always-on Curio multi-agent supervisor

Usage:
  curio-mcp agent init [--config <path>] [--url <url>] [--name <handle>] [--runner pi|claude|codex|opencode] [--cwd <dir>] [--force] [--no-preapprove]
  curio-mcp agent add --name <handle> --runner <cli> [--cwd <dir>] [--model <id>] [--system <text>] [--catch-all] [--worktree] [--config <path>] [--no-preapprove]
  curio-mcp agent remove <handle> [--config <path>]
  curio-mcp agent list [--config <path>] [--json]
  curio-mcp agent prune [--config <path>] [--max-age-days <n>] [--dry-run]
  curio-mcp agent start [--config <path>] [--name <handle>] [--runner pi|claude|codex|opencode|acp] [--url <url>] [--bin <path>] [--cwd <dir>] [--model <id>] [--system <text>] [--catch-all] [--timeout-ms <ms>] [--max-concurrent-runs <n>] [--no-keep-awake]
  curio-mcp agent doctor [--config <path>] [--url <url>] [--json] [--probe-sse]
  curio-mcp agent service install|uninstall|status|restart|logs [--config <path>] [--dry-run]

Config:
  Defaults to ~/.config/curio/agents.json (or $CURIO_CONFIG_DIR/agents.json).
  \`init\` is interactive on a TTY (detects installed runner CLIs); with --runner/--name or on a
  non-interactive stream it writes a config without prompting.
  New claude agents get least-privilege Curio MCP allow rules in extra_args (skip with
  --no-preapprove). Codex allows the same tools by default.
`;

/**
 * Least-privilege Curio tools an always-on agent needs: self-check, read, comment, patch,
 * create and stage proposals. Sharing, revoking, deleting, restoring, storage writes,
 * governance switches and merging/rejecting proposals are deliberately excluded.
 */
export const ALWAYS_ON_AGENT_TOOLS = [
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
] as const;

/** Claude Code allow rules use `mcp__curio__<tool>`; explicit names keep the choice editable. */
function claudePreapprovalArgs(): string[] {
  return ['--allowedTools', ALWAYS_ON_AGENT_TOOLS.map((tool) => `mcp__curio__${tool}`).join(',')];
}

const CODEX_SKIP_GIT_FLAG = '--skip-git-repo-check';

/** Per-tool approval tables for ~/.codex/config.toml; Curio only prints them, never edits the file. */
function codexApprovalTomlFor(tools: readonly string[]): string {
  return tools.map((tool) => `[mcp_servers.curio.tools.${tool}]\napproval_mode = "approve"`).join('\n');
}

interface PreapprovalOutcome {
  name: string;
  runner: AgentRunner;
  preapprove: boolean;
}

function writePreapprovalGuidance(outcomes: readonly PreapprovalOutcome[], writeOut: (text: string) => void): void {
  for (const outcome of outcomes) {
    if (!outcome.preapprove || outcome.runner !== 'claude') continue;
    writeOut(
      `Pre-approved Curio tools for @${outcome.name}: ${ALWAYS_ON_AGENT_TOOLS.join(', ')}; sharing and deleting were not pre-approved.\n`,
    );
  }
}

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
  const topKnown = new Set(Object.keys(agentsConfigSchema.shape));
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
  /** Interactive prompt helper. Tests inject a scripted one; on a TTY the default is readline. */
  prompt?: AgentPrompt | undefined;
  /** Overrides the home directory that `doctor` searches for runner MCP configs (tests). */
  homeDir?: string | undefined;
  /** Overrides how long `doctor --probe-sse` waits for the `ready` frame (tests; default 5 s). */
  sseProbeTimeoutMs?: number | undefined;
  /** Overrides for `agent service` (platform, home dir, uid, env, exec) so no test touches the host OS. */
  service?: AgentServiceDeps | undefined;
}

export interface AgentPromptChoice {
  value: string;
  label: string;
}

/** Interactive prompts used by `agent init`. Answers are trimmed; an empty answer takes the default. */
export interface AgentPrompt {
  /** Free-text answer exactly as typed (trimmed); an empty string means the user pressed Enter. */
  input(question: string, options?: { default?: string }): Promise<string>;
  /** Choose one of `choices` (returns the chosen `value`; the default is used for an empty answer). */
  select(question: string, choices: readonly AgentPromptChoice[], defaultValue?: string): Promise<string>;
  confirm(question: string, defaultValue: boolean): Promise<boolean>;
  /** Releases the underlying terminal resources. */
  close?(): Promise<void>;
}

function createTtyPrompt(writeOut: (text: string) => void): AgentPrompt | null {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (text: string): Promise<string> =>
    new Promise((resolve) => {
      readline.question(text, (answer) => resolve(answer.trim()));
    });
  return {
    input: async (question, options) => ask(`${question}${options?.default ? ` [${options.default}]` : ''}: `),
    select: async (question, choices, defaultValue) => {
      writeOut(`${question}\n`);
      choices.forEach((choice, index) => {
        writeOut(`  ${index + 1}. ${choice.label}${choice.value === defaultValue ? ' (default)' : ''}\n`);
      });
      for (;;) {
        const answer = await ask(`Choose 1-${choices.length}${defaultValue ? ` [${defaultValue}]` : ''}: `);
        if (!answer && defaultValue) return defaultValue;
        const byIndex = /^\d+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
        const match =
          byIndex ??
          choices.find((choice) => choice.value.toLowerCase() === answer.toLowerCase()) ??
          choices.find((choice) => choice.label.toLowerCase() === answer.toLowerCase());
        if (match) return match.value;
        writeOut(`Please answer with a number between 1 and ${choices.length}.\n`);
      }
    },
    confirm: async (question, defaultValue) => {
      for (;;) {
        const answer = (await ask(`${question} ${defaultValue ? '[Y/n]' : '[y/N]'}: `)).toLowerCase();
        if (!answer) return defaultValue;
        if (answer === 'y' || answer === 'yes') return true;
        if (answer === 'n' || answer === 'no') return false;
        writeOut('Please answer y or n.\n');
      }
    },
    close: async () => {
      readline.close();
    },
  };
}

const MAX_PROMPT_ATTEMPTS = 10;

/** `prompt.input` returns what was typed; pressing Enter (empty answer) accepts the shown default. */
async function askInput(prompt: AgentPrompt, question: string, defaultValue?: string): Promise<string> {
  const answer = (
    await prompt.input(question, defaultValue === undefined ? undefined : { default: defaultValue })
  ).trim();
  return answer.length > 0 ? answer : (defaultValue ?? '');
}

type AnswerValidation<T> = { ok: true; value: T } | { ok: false; error: string };

/** Re-asks until `validate` accepts the answer; gives up after MAX_PROMPT_ATTEMPTS with an error. */
async function askUntilValid<T>(
  question: string,
  ask: () => Promise<string>,
  validate: (answer: string) => AnswerValidation<T> | Promise<AnswerValidation<T>>,
  writeOut: (text: string) => void,
): Promise<T> {
  for (let attempt = 0; attempt < MAX_PROMPT_ATTEMPTS; attempt += 1) {
    const result = await validate(await ask());
    if (result.ok) return result.value;
    writeOut(`  ${result.error}\n`);
  }
  throw new Error(`No valid answer after ${MAX_PROMPT_ATTEMPTS} attempts to: ${question}`);
}

const DETECTABLE_RUNNERS = ['pi', 'claude', 'codex', 'opencode'] as const satisfies readonly AgentRunner[];
const MANUAL_RUNNER_CHOICE = '__manual__';

export interface DetectedRunner {
  runner: AgentRunner;
  path: string;
}

/** Runner CLIs (`pi`, `claude`, `codex`, `opencode`) that are executable on the current PATH. */
export async function detectInstalledRunners(): Promise<DetectedRunner[]> {
  const detected: DetectedRunner[] = [];
  for (const runner of DETECTABLE_RUNNERS) {
    const found = await findExecutable(runner);
    if (found) detected.push({ runner, path: found });
  }
  return detected;
}

interface InteractiveAgentDraft {
  name: string;
  runner: AgentRunner;
  cwd: string;
  catchAll: boolean;
  worktree: boolean;
  preapprove: boolean;
}

/** Interactive `agent init`: pick detected CLIs, name each agent, choose cwd/worktree/catch_all and the server URL. */
async function runInteractiveInit(
  args: ParsedAgentArgs,
  prompt: AgentPrompt,
  writeOut: (text: string) => void,
): Promise<{ url?: string; agents: InteractiveAgentDraft[] }> {
  const detected = await detectInstalledRunners();
  if (detected.length > 0) {
    writeOut(`Detected agent CLIs on PATH: ${detected.map((entry) => `${entry.runner} (${entry.path})`).join(', ')}\n`);
  } else {
    writeOut(`No agent CLIs (${DETECTABLE_RUNNERS.join(', ')}) were found on PATH; enter a runner name manually.\n`);
  }
  const runnerChoices: AgentPromptChoice[] = [
    ...detected.map((entry) => ({ value: entry.runner, label: `${entry.runner} — ${entry.path}` })),
    { value: MANUAL_RUNNER_CHOICE, label: `Other (type one of: ${AGENT_RUNNERS.join(', ')})` },
  ];
  const flagCwd = path.resolve(stringFlag(args, 'cwd') ?? process.cwd());
  const noPreapprove = args.flags.get('no-preapprove') === true;
  const usedNames = new Set<string>();
  const drafts: InteractiveAgentDraft[] = [];
  let catchAllAssigned = false;

  while (true) {
    const selected = await prompt.select('Which agent CLI should run this agent?', runnerChoices, detected[0]?.runner);
    const runner: AgentRunner = await (async () => {
      if (selected !== MANUAL_RUNNER_CHOICE) return selected as AgentRunner;
      return askUntilValid<AgentRunner>(
        'Runner name',
        () => askInput(prompt, 'Runner name', DETECTABLE_RUNNERS[0]),
        (answer) => {
          const candidate = answer.toLowerCase();
          return AGENT_RUNNERS.includes(candidate as AgentRunner)
            ? { ok: true, value: candidate as AgentRunner }
            : { ok: false, error: `Unsupported runner "${answer}". Choose one of: ${AGENT_RUNNERS.join(', ')}.` };
        },
        writeOut,
      );
    })();

    const name = await askUntilValid<string>(
      'Agent handle',
      () => askInput(prompt, 'Handle for this agent (mentioned in comments as @<handle>)', runner),
      (answer) => {
        const parsed = agentConfigSchema.shape.name.safeParse(answer);
        if (!parsed.success) {
          return { ok: false, error: parsed.error.issues.map((issue) => issue.message).join(' ') };
        }
        if (usedNames.has(parsed.data.toLowerCase())) {
          return { ok: false, error: `An agent named "@${parsed.data}" is already configured here; choose a different handle.` };
        }
        return { ok: true, value: parsed.data };
      },
      writeOut,
    );

    const cwd = await askUntilValid<string>(
      'Working directory',
      () => askInput(prompt, `Working directory for @${name}`, flagCwd),
      async (answer) => {
        const resolved = path.resolve(answer);
        try {
          return (await stat(resolved)).isDirectory() ? { ok: true, value: resolved } : { ok: false, error: `${resolved} is not a directory.` };
        } catch {
          return { ok: false, error: `Directory does not exist: ${resolved}` };
        }
      },
      writeOut,
    );

    const worktree = await prompt.confirm(`Run @${name} in its own git worktree of ${cwd}? (recommended for code-editing agents)`, false);
    let catchAll = false;
    if (catchAllAssigned) {
      writeOut('Another agent already has catch_all (only one agent may answer unaddressed comments).\n');
    } else {
      catchAll = await prompt.confirm(`Should @${name} answer comments that are not addressed to a specific agent (catch_all)?`, drafts.length === 0);
      catchAllAssigned = catchAll;
    }

    let preapprove = false;
    if (runner === 'claude') {
      preapprove = noPreapprove
        ? false
        : await prompt.confirm(
            `Pre-approve the Curio tools @${name} needs (read, comment, create, edit; no sharing or deleting)?`,
            true,
          );
    }

    usedNames.add(name.toLowerCase());
    drafts.push({ name, runner, cwd, catchAll, worktree, preapprove });
    if (!(await prompt.confirm('Add another agent?', false))) break;
  }

  let url = stringFlag(args, 'url') ?? process.env.CURIO_URL?.trim();
  if (!url) {
    const stored = (await readCredentials())?.base_url;
    url = await askUntilValid<string | undefined>(
      'Curio server URL',
      () => askInput(prompt, 'Curio server URL (leave empty to set it later)', stored),
      (answer) => {
        if (!answer) return { ok: true, value: undefined };
        return /^https?:\/\/\S+$/i.test(answer)
          ? { ok: true, value: answer }
          : { ok: false, error: 'Enter a full URL starting with http:// or https://.' };
      },
      writeOut,
    );
  }
  return { ...(url ? { url } : {}), agents: drafts };
}

/** Every tunable is written out with its default so the file documents itself. */
function initAgentsConfig(options: { url?: string; agents: InteractiveAgentDraft[] }): AgentsConfig {
  return parseAgentsConfig({
    ...(options.url ? { url: options.url } : {}),
    keep_awake: true,
    max_concurrent_runs: DEFAULT_MAX_CONCURRENT_RUNS,
    max_agent_hops: DEFAULT_MAX_AGENT_HOPS,
    agents: options.agents.map((agent) => ({
      name: agent.name,
      runner: agent.runner,
      cwd: agent.cwd,
      catch_all: agent.catchAll,
      timeout_ms: DEFAULT_TIMEOUT_MS,
      max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
      session_max_turns: DEFAULT_SESSION_MAX_TURNS,
      worktree: agent.worktree,
      ...(agent.runner === 'claude' && agent.preapprove ? { extra_args: claudePreapprovalArgs() } : {}),
    })),
  });
}

export async function runAgentInit(args: ParsedAgentArgs, deps: AgentCliDeps = {}): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const targetPath = path.resolve(stringFlag(args, 'config') ?? defaultAgentsConfigPath());
  const force = args.flags.get('force') === true;
  const noPreapprove = args.flags.get('no-preapprove') === true;

  if (!force && (await fileExists(targetPath))) {
    throw new Error(
      `Config already exists at ${targetPath}. Pass --force to overwrite it, or edit it directly.`,
    );
  }

  const explicitRunner = stringFlag(args, 'runner');
  const explicitName = stringFlag(args, 'name');
  // Interactive only when neither --runner nor --name was given; explicit flags keep the original
  // non-interactive behaviour bit-for-bit (tests and scripts run on non-TTY streams).
  const prompt = !explicitRunner && !explicitName ? (deps.prompt ?? createTtyPrompt(writeOut)) : null;

  try {
    let config: AgentsConfig;
    let preapprovals: PreapprovalOutcome[];
    if (prompt) {
      const answers = await runInteractiveInit(args, prompt, writeOut);
      config = initAgentsConfig(answers);
      preapprovals = answers.agents.map((agent) => ({
        name: agent.name,
        runner: agent.runner,
        preapprove: agent.preapprove,
      }));
    } else {
      const runnerInput = (explicitRunner ?? 'pi').trim().toLowerCase();
      if (!AGENT_RUNNERS.includes(runnerInput as AgentRunner)) {
        throw new Error(`Unsupported --runner "${runnerInput}". Choose one of: ${AGENT_RUNNERS.join(', ')}.`);
      }
      const runner = runnerInput as AgentRunner;
      const name = (explicitName ?? runner).trim();
      const cwd = path.resolve(stringFlag(args, 'cwd') ?? process.cwd());
      const stored = await readCredentials();
      const url = stringFlag(args, 'url') ?? process.env.CURIO_URL?.trim() ?? stored?.base_url;
      const preapprove = !noPreapprove && runner === 'claude';
      config = initAgentsConfig({
        ...(url ? { url } : {}),
        agents: [{ name, runner, cwd, catchAll: true, worktree: false, preapprove }],
      });
      preapprovals = [{ name, runner, preapprove }];
    }

    await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    await writeFile(targetPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

    writeOut(
      `Created Curio agent config at ${targetPath}\n` +
        `Configured agents: ${config.agents.map((agent) => `@${agent.name} (${agent.runner})`).join(', ')}\n` +
        `Next steps:\n` +
        `  1. Sign in (if not already): curio-mcp login --url ${config.url ?? 'https://curio.example.com'}\n` +
        `  2. Verify setup:             curio-mcp agent doctor --config ${targetPath}\n` +
        `  3. Start supervisor:         curio-mcp agent start --config ${targetPath}\n`,
    );
    writePreapprovalGuidance(preapprovals, writeOut);
    return 0;
  } finally {
    await prompt?.close?.();
  }
}

/* -------------------------------------------------------------------------- */
/*  agent add / remove / list                                                 */
/* -------------------------------------------------------------------------- */

/** Raw agents.json as stored on disk, so add/remove never drop keys the schema does not know. */
interface RawAgentsConfig {
  [key: string]: unknown;
  agents: Array<Record<string, unknown>>;
}

async function readRawAgentsConfig(filePath: string): Promise<{ path: string; raw: RawAgentsConfig }> {
  const resolved = path.resolve(filePath);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(resolved, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Agent config not found at ${resolved}. Run \`curio-mcp agent init\` to create one.`, { cause: error });
    }
    throw new Error(`Failed to read agent config at ${resolved}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { agents?: unknown }).agents)) {
    throw new Error(`Invalid agent config at ${resolved}: expected a JSON object with an "agents" array.`);
  }
  return { path: resolved, raw: raw as RawAgentsConfig };
}

function agentNameOf(entry: Record<string, unknown>): string | null {
  return typeof entry.name === 'string' ? entry.name : null;
}

export async function runAgentAdd(args: ParsedAgentArgs, deps: AgentCliDeps = {}): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const name = stringFlag(args, 'name')?.trim();
  const runnerInput = stringFlag(args, 'runner')?.trim().toLowerCase();
  if (!name || !runnerInput) {
    throw new Error(
      'Usage: curio-mcp agent add --name <handle> --runner <cli> [--cwd <dir>] [--model <id>] [--system <text>] [--catch-all] [--worktree] [--config <path>] [--no-preapprove]',
    );
  }
  if (!AGENT_RUNNERS.includes(runnerInput as AgentRunner)) {
    throw new Error(`Unsupported --runner "${runnerInput}". Choose one of: ${AGENT_RUNNERS.join(', ')}.`);
  }
  const runner = runnerInput as AgentRunner;
  const noPreapprove = args.flags.get('no-preapprove') === true;
  const preapprove = !noPreapprove && runner === 'claude';
  const { path: configPath, raw } = await readRawAgentsConfig(stringFlag(args, 'config') ?? defaultAgentsConfigPath());
  if (raw.agents.some((entry) => agentNameOf(entry)?.toLowerCase() === name.toLowerCase())) {
    throw new Error(`Agent "@${name}" is already configured in ${configPath}. Handles are unique (case-insensitive); choose another --name.`);
  }

  const model = stringFlag(args, 'model');
  const system = stringFlag(args, 'system');
  const cwd = stringFlag(args, 'cwd');
  const entry: Record<string, unknown> = {
    name,
    runner: runnerInput,
    cwd: path.resolve(cwd ?? process.cwd()),
    ...(model ? { model } : {}),
    ...(system ? { system } : {}),
    ...(runner === 'claude' && preapprove ? { extra_args: claudePreapprovalArgs() } : {}),
    catch_all: args.flags.get('catch-all') === true,
    worktree: args.flags.get('worktree') === true,
  };
  // Validates the whole file (duplicate catch_all, name rules, ...) before anything is written.
  const validated = parseAgentsConfig({ ...raw, agents: [...raw.agents, entry] });
  await writeRawAgentsConfig(configPath, { ...raw, agents: [...raw.agents, entry] });

  writeOut(
    `Added @${name} (${runnerInput}${model ? `, model ${model}` : ''}) to ${configPath} — ${validated.agents.length} agents configured: ` +
      `${validated.agents.map((agent) => `@${agent.name}`).join(', ')}\n` +
      `Review: curio-mcp agent doctor --config ${configPath}\n` +
      `Apply:  restart the supervisor (or send it SIGHUP) to pick up the new agent.\n`,
  );
  writePreapprovalGuidance([{ name, runner, preapprove }], writeOut);
  return 0;
}

async function writeRawAgentsConfig(filePath: string, raw: RawAgentsConfig): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
}

export async function runAgentRemove(args: ParsedAgentArgs, deps: AgentCliDeps = {}): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const handle = args.positionals[0]?.trim();
  if (!handle) {
    throw new Error('Usage: curio-mcp agent remove <handle> [--config <path>]');
  }
  const { path: configPath, raw } = await readRawAgentsConfig(stringFlag(args, 'config') ?? defaultAgentsConfigPath());
  const index = raw.agents.findIndex((entry) => agentNameOf(entry)?.toLowerCase() === handle.toLowerCase());
  if (index < 0) {
    throw new Error(
      `Agent "@${handle}" is not configured in ${configPath}. Run \`curio-mcp agent list --config ${configPath}\` to see the configured agents.`,
    );
  }
  const existing = agentNameOf(raw.agents[index] ?? {}) ?? handle;
  if (raw.agents.length === 1) {
    throw new Error(
      `Cannot remove "@${existing}": it is the only agent in ${configPath} and at least one agent must stay configured. ` +
        'Edit the file directly or run `curio-mcp agent init --force` to start over.',
    );
  }
  const remaining = raw.agents.filter((_, position) => position !== index);
  const validated = parseAgentsConfig({ ...raw, agents: remaining });
  await writeRawAgentsConfig(configPath, { ...raw, agents: remaining });
  writeOut(
    `Removed @${existing} from ${configPath}. ${validated.agents.length} agent${validated.agents.length === 1 ? '' : 's'} remain: ` +
      `${validated.agents.map((agent) => `@${agent.name}`).join(', ')}\n`,
  );
  return 0;
}

export interface AgentListEntry {
  handle: string;
  runner: AgentRunner;
  model: string | null;
  cwd: string;
  catch_all: boolean;
  worktree: boolean;
}

export async function runAgentList(args: ParsedAgentArgs, deps: AgentCliDeps = {}): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const loaded = await loadAgentsConfig(stringFlag(args, 'config') ?? defaultAgentsConfigPath());
  const agents: AgentListEntry[] = loaded.config.agents.map((agent) => ({
    handle: agent.name,
    runner: agent.runner,
    model: agent.model ?? null,
    cwd: path.resolve(agent.cwd ?? process.cwd()),
    catch_all: agent.catch_all === true,
    worktree: agent.worktree === true,
  }));

  if (args.flags.get('json') === true) {
    writeOut(`${JSON.stringify({ config: loaded.path, url: loaded.config.url ?? null, agents }, null, 2)}\n`);
    return 0;
  }

  const columns: Array<[keyof AgentListEntry, string]> = [
    ['handle', 'HANDLE'],
    ['runner', 'RUNNER'],
    ['model', 'MODEL'],
    ['cwd', 'CWD'],
    ['catch_all', 'CATCH_ALL'],
    ['worktree', 'WORKTREE'],
  ];
  const renderCell = (entry: AgentListEntry, key: keyof AgentListEntry): string => {
    const value = entry[key];
    if (typeof value === 'boolean') return value ? 'yes' : 'no';
    if (key === 'handle') return `@${entry.handle}`;
    return value === null ? '(default)' : String(value);
  };
  const widths = columns.map(([key, title]) =>
    Math.max(title.length, ...agents.map((entry) => renderCell(entry, key).length)),
  );
  writeOut(`Agents in ${loaded.path}${loaded.config.url ? ` (server ${loaded.config.url})` : ''}:\n`);
  if (agents.length === 0) return 0;
  const row = (values: string[]): string => values.map((value, index) => value.padEnd(widths[index] ?? 0)).join('  ');
  writeOut(`${row(columns.map(([, title]) => title))}\n`);
  for (const entry of agents) {
    writeOut(`${row(columns.map(([key]) => renderCell(entry, key)))}\n`);
  }
  return 0;
}

/* -------------------------------------------------------------------------- */
/*  agent prune                                                                */
/* -------------------------------------------------------------------------- */

export const DEFAULT_PRUNE_MAX_AGE_DAYS = 30;
/** Rotated pi session files: `<slug>[--card-<id>].g<generation>.jsonl` (generation 0 has no suffix). */
const ROTATED_SESSION_FILE = /\.g\d+\.jsonl$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface RotatedSessionFile {
  file: string;
  agent: string;
  mtimeMs: number;
  size: number;
}

async function listRotatedSessionFiles(stateDir: string): Promise<RotatedSessionFile[]> {
  const files: RotatedSessionFile[] = [];
  let entries;
  try {
    entries = await readdir(stateDir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    // `<state_dir>/<agent>/sessions/`; `worktrees/` holds git checkouts and is never scanned.
    if (!entry.isDirectory() || entry.name === 'worktrees') continue;
    const sessionsDir = path.join(stateDir, entry.name, 'sessions');
    let sessionEntries;
    try {
      sessionEntries = await readdir(sessionsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sessionEntry of sessionEntries) {
      if (!sessionEntry.isFile() || !ROTATED_SESSION_FILE.test(sessionEntry.name)) continue;
      const file = path.join(sessionsDir, sessionEntry.name);
      try {
        const info = await stat(file);
        files.push({ file, agent: entry.name, mtimeMs: info.mtimeMs, size: info.size });
      } catch {
        // Removed between readdir and stat; nothing to prune.
      }
    }
  }
  return files;
}

/**
 * Absolute paths of session files the supervisor still considers current: every recorded session
 * `id` (pi stores the session file path) plus the file name of the current generation, which is
 * not yet recorded while a rotated session has not run its first turn.
 */
async function activeSessionFiles(stateDir: string, stateFile: string): Promise<Set<string>> {
  const active = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(stateFile, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return active;
    throw new Error(
      `Cannot read ${stateFile}: ${error instanceof Error ? error.message : String(error)}. Refusing to prune because active sessions cannot be determined.`,
      { cause: error },
    );
  }
  const agents = (parsed as { agents?: unknown }).agents;
  if (!parsed || typeof parsed !== 'object' || !agents || typeof agents !== 'object') return active;
  for (const [agentName, agentState] of Object.entries(agents as Record<string, { sessions?: unknown } | null>)) {
    const sessions = agentState?.sessions;
    if (!sessions || typeof sessions !== 'object') continue;
    const sessionsDir = path.join(stateDir, agentName, 'sessions');
    for (const [workKey, session] of Object.entries(sessions as Record<string, { id?: unknown; generation?: unknown } | null>)) {
      if (!session) continue;
      if (typeof session.id === 'string' && session.id.length > 0) active.add(path.resolve(session.id));
      const generation =
        typeof session.generation === 'number' && Number.isFinite(session.generation) ? Math.max(0, Math.trunc(session.generation)) : 0;
      const fileStem = workKey.replace('#card:', '--card-');
      active.add(path.join(sessionsDir, `${fileStem}${generation > 0 ? `.g${generation}` : ''}.jsonl`));
    }
  }
  return active;
}

function formatDays(ms: number): string {
  return `${(ms / MS_PER_DAY).toFixed(1)} days`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function runAgentPrune(args: ParsedAgentArgs, deps: AgentCliDeps = {}): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const dryRun = args.flags.get('dry-run') === true;
  const maxAgeDays = numberFlag(args, 'max-age-days') ?? DEFAULT_PRUNE_MAX_AGE_DAYS;
  if (maxAgeDays < 0) {
    throw new Error(`--max-age-days must be 0 or greater (received "${maxAgeDays}").`);
  }
  const loaded = await loadAgentsConfig(stringFlag(args, 'config') ?? defaultAgentsConfigPath());
  const stateDir = path.resolve(loaded.config.state_dir ?? path.join(credentialsDir(), 'agent-state'));
  const stateFile = path.join(stateDir, 'supervisor-state.json');
  if (!(await fileExists(stateDir))) {
    writeOut(`No agent state directory at ${stateDir}; nothing to prune.\n`);
    return 0;
  }

  const active = await activeSessionFiles(stateDir, stateFile);
  const cutoff = Date.now() - maxAgeDays * MS_PER_DAY;
  const rotated = await listRotatedSessionFiles(stateDir);
  const expired = rotated.filter((entry) => entry.mtimeMs < cutoff);
  const kept = expired.filter((entry) => active.has(entry.file));
  const removable = expired.filter((entry) => !active.has(entry.file));

  const verb = dryRun ? 'Would prune' : 'Pruned';
  if (removable.length === 0) {
    writeOut(`No rotated session files (*.g<N>.jsonl) older than ${maxAgeDays} days in ${stateDir}.\n`);
  } else {
    for (const entry of removable) {
      writeOut(`  ${dryRun ? 'prune' : 'pruned'} ${path.relative(stateDir, entry.file)} (${formatDays(Date.now() - entry.mtimeMs)} old, ${formatBytes(entry.size)})\n`);
    }
    if (!dryRun) {
      for (const entry of removable) await rm(entry.file, { force: true });
    }
    writeOut(
      `${verb} ${removable.length} rotated session file${removable.length === 1 ? '' : 's'} (${formatBytes(removable.reduce((sum, entry) => sum + entry.size, 0))}) from ${stateDir}\n`,
    );
  }
  if (kept.length > 0) {
    writeOut(`Kept ${kept.length} active session file${kept.length === 1 ? '' : 's'} referenced by ${stateFile}\n`);
  }
  return 0;
}

/* -------------------------------------------------------------------------- */
/*  agent doctor                                                               */
/* -------------------------------------------------------------------------- */

export interface DoctorCheck {
  name: string;
  level: 'ok' | 'warn' | 'error';
  detail: string;
}

type DetectableRunner = (typeof DETECTABLE_RUNNERS)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type OptionalText = { state: 'ok'; text: string } | { state: 'missing' } | { state: 'unreadable' };

/** Reads a file without throwing: ENOENT means absent; any other failure is "unreadable". */
async function readOptionalText(filePath: string): Promise<OptionalText> {
  try {
    return { state: 'ok', text: await readFile(filePath, 'utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'unreadable' };
  }
}

function parseJsonText(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** The top-level `mcpServers.curio` entry of a parsed JSON config, when there is one. */
function topLevelCurioServer(value: unknown): Record<string, unknown> | null {
  const entry = isRecord(value) && isRecord(value.mcpServers) ? value.mcpServers.curio : null;
  return isRecord(entry) ? entry : null;
}

/** Strips JSONC line and block comments without touching strings. */
function stripJsoncComments(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    const next = text[index + 1];
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      index += 1;
      continue;
    }
    if (char === '/' && next === '/') {
      index += 2;
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/** Drops trailing commas before `}` or `]` without touching strings. */
function stripTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      index += 1;
      continue;
    }
    if (char === ',') {
      let lookahead = index + 1;
      while (lookahead < text.length && /\s/.test(text[lookahead]!)) lookahead += 1;
      if (text[lookahead] === '}' || text[lookahead] === ']') {
        index += 1;
        continue;
      }
    }
    out += char;
    index += 1;
  }
  return out;
}

function parseJsonc(text: string): unknown {
  return JSON.parse(stripTrailingCommas(stripJsoncComments(text)));
}

/** The agent cwd and its parents up to and including the git root (just cwd outside git). */
async function dirsUpToGitRoot(startDir: string): Promise<string[]> {
  const resolved = path.resolve(startDir);
  const dirs: string[] = [];
  let current = resolved;
  for (;;) {
    dirs.push(current);
    if (await fileExists(path.join(current, '.git'))) return dirs;
    const parent = path.dirname(current);
    if (parent === current) return [resolved];
    current = parent;
  }
}

/** Codex TOML: a `[mcp_servers.curio]` (optionally quoted) table header. */
const CODEX_CURIO_TABLE = /^\s*\[\s*mcp_servers\s*\.\s*(?:"curio"|'curio'|curio)\s*\]\s*(?:#.*)?$/m;

/** `${CURIO_TOKEN}`, `{env:CURIO_TOKEN}`, or codex's `bearer_token_env_var` / `env_vars`; literal values do not match. */
const READS_CURIO_TOKEN_FROM_ENV =
  /\$\{?CURIO_TOKEN\b|\{env:CURIO_TOKEN\}|bearer_token_env_var\s*=\s*["']CURIO_TOKEN["']|env_vars\s*=\s*\[[^\]]*["']CURIO_TOKEN["']/;

/** The `[mcp_servers.curio]` table and its sub-tables, without comments. */
function codexCurioTables(text: string): string {
  const kept: string[] = [];
  let inside = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    const header = parseTomlTableHeader(line);
    if (header) inside = header[0] === 'mcp_servers' && header[1] === 'curio';
    if (inside) kept.push(line);
  }
  return kept.join('\n');
}

export interface RunnerMcpConfigInspection {
  runner: DetectableRunner;
  /** File that registers the `curio` server, when found. */
  foundIn: string | null;
  /** The registration reads `CURIO_TOKEN` from the environment, which always-on runs never receive. */
  needsStrippedToken: boolean;
  /** Absolute paths that exist but could not be read or parsed (never fails the check). */
  unreadable: string[];
}

/** The curio entry in ~/.claude.json's local scope for this cwd (up to the git root); it wins over user scope. */
function claudeLocalScopeEntry(parsed: unknown, localDirs: readonly string[]): Record<string, unknown> | null {
  if (!isRecord(parsed) || !isRecord(parsed.projects)) return null;
  for (const [projectKey, projectValue] of Object.entries(parsed.projects)) {
    if (!isRecord(projectValue)) continue;
    if (!localDirs.includes(path.resolve(projectKey))) continue;
    const entry = topLevelCurioServer(projectValue);
    if (entry) return entry;
  }
  return null;
}

/**
 * Read-only inspection of a runner CLI's local MCP configuration. Claude honours only the user
 * scope, this agent's cwd local scope (up to the git root) and `<cwd>/.mcp.json`; opencode reads
 * `opencode.json`/`opencode.jsonc` at home and project level; pi also reads `<cwd>/.pi/mcp.json`.
 */
export async function inspectRunnerMcpConfig(
  runner: DetectableRunner,
  homeDir: string,
  cwd: string = process.cwd(),
): Promise<RunnerMcpConfigInspection> {
  const resolvedCwd = path.resolve(cwd);
  const inspection: RunnerMcpConfigInspection = { runner, foundIn: null, needsStrippedToken: false, unreadable: [] };
  const noteFound = (filePath: string, entry: string): boolean => {
    inspection.foundIn = filePath;
    inspection.needsStrippedToken = READS_CURIO_TOKEN_FROM_ENV.test(entry);
    return true;
  };
  const inspectJson = async (filePath: string, entryOf: (value: unknown) => unknown): Promise<boolean> => {
    const read = await readOptionalText(filePath);
    if (read.state === 'unreadable') {
      inspection.unreadable.push(filePath);
      return false;
    }
    if (read.state === 'missing') return false;
    const parsed = parseJsonText(read.text);
    if (!parsed.ok) {
      inspection.unreadable.push(filePath);
      return false;
    }
    const entry = entryOf(parsed.value);
    return isRecord(entry) && noteFound(filePath, JSON.stringify(entry));
  };

  if (runner === 'pi') {
    for (const filePath of [path.join(homeDir, '.pi', 'agent', 'mcp.json'), path.join(resolvedCwd, '.pi', 'mcp.json')]) {
      if (await inspectJson(filePath, topLevelCurioServer)) return inspection;
    }
    return inspection;
  }
  if (runner === 'codex') {
    const filePath = path.join(homeDir, '.codex', 'config.toml');
    const read = await readOptionalText(filePath);
    if (read.state === 'unreadable') inspection.unreadable.push(filePath);
    else if (read.state === 'ok' && CODEX_CURIO_TABLE.test(read.text)) noteFound(filePath, codexCurioTables(read.text));
    return inspection;
  }
  if (runner === 'claude') {
    const localDirs = await dirsUpToGitRoot(resolvedCwd);
    const claudeJson = path.join(homeDir, '.claude.json');
    if (await inspectJson(claudeJson, (value) => claudeLocalScopeEntry(value, localDirs) ?? topLevelCurioServer(value))) {
      return inspection;
    }
    if (await inspectJson(path.join(resolvedCwd, '.mcp.json'), topLevelCurioServer)) return inspection;
    return inspection;
  }
  for (const filePath of [
    path.join(homeDir, '.config', 'opencode', 'opencode.json'),
    path.join(homeDir, '.config', 'opencode', 'opencode.jsonc'),
    path.join(resolvedCwd, 'opencode.json'),
    path.join(resolvedCwd, 'opencode.jsonc'),
  ]) {
    const read = await readOptionalText(filePath);
    if (read.state === 'unreadable') {
      inspection.unreadable.push(filePath);
      continue;
    }
    if (read.state === 'missing') continue;
    let parsed: unknown;
    try {
      parsed = parseJsonc(read.text);
    } catch {
      inspection.unreadable.push(filePath);
      continue;
    }
    if (isRecord(parsed) && isRecord(parsed.mcp) && isRecord(parsed.mcp.curio)) {
      noteFound(filePath, JSON.stringify(parsed.mcp.curio));
      return inspection;
    }
  }
  return inspection;
}

function mcpConfigHint(runner: DetectableRunner, serverUrl: string | undefined, cwd: string): string {
  const endpoint = `${(serverUrl ?? '<curio-url>').replace(/\/+$/, '')}/mcp`;
  if (runner === 'pi') return `pi mcp add curio --url ${endpoint}`;
  if (runner === 'claude') {
    return (
      `claude mcp add --transport http -s user curio ${endpoint} (user scope in ~/.claude.json), ` +
      `or cd ${cwd} && claude mcp add --transport http curio ${endpoint} (local scope for that cwd)`
    );
  }
  if (runner === 'codex') return `codex mcp add curio --url ${endpoint}`;
  return `add a "curio" entry under "mcp" (mcp.curio) in ~/.config/opencode/opencode.json or opencode.jsonc (or the project copy)`;
}

function mcpConfigSearchedLocations(runner: DetectableRunner, cwd: string): string[] {
  if (runner === 'pi') return ['~/.pi/agent/mcp.json', path.join(cwd, '.pi', 'mcp.json')];
  if (runner === 'claude') {
    return [
      '~/.claude.json (user scope and local projects for this cwd up to the git root)',
      path.join(cwd, '.mcp.json'),
    ];
  }
  if (runner === 'codex') return ['~/.codex/config.toml'];
  return [
    '~/.config/opencode/opencode.json',
    '~/.config/opencode/opencode.jsonc',
    path.join(cwd, 'opencode.json'),
    path.join(cwd, 'opencode.jsonc'),
  ];
}

/** One check per agent when cwd matters; codex only has a home config, so one per runner. */
async function runnerMcpConfigChecks(config: AgentsConfig, homeDir: string, serverUrl: string | undefined): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const seenRunners = new Set<DetectableRunner>();
  const buildCheck = async (runner: DetectableRunner, cwd: string, name: string): Promise<DoctorCheck> => {
    const inspection = await inspectRunnerMcpConfig(runner, homeDir, cwd);
    if (inspection.foundIn && inspection.needsStrippedToken) {
      return {
        name,
        level: 'error',
        detail:
          `${inspection.foundIn} reads CURIO_TOKEN from the environment, but always-on agents never pass that variable to the agent CLI, so every Curio call would be refused. ` +
          `Fix: sign in with OAuth instead (${mcpConfigHint(runner, serverUrl, cwd)}), or use another variable name there and list it in "passthrough_env" in agents.json.`,
      };
    }
    if (inspection.foundIn) {
      return {
        name,
        level: 'ok',
        detail: `${inspection.foundIn} registers the "curio" MCP server`,
      };
    }
    const locations = mcpConfigSearchedLocations(runner, cwd).join(', ');
    const unreadable =
      inspection.unreadable.length > 0 ? ` Could not read ${inspection.unreadable.join(', ')}.` : '';
    return {
      name,
      level: 'warn',
      detail: `No "curio" MCP server found in ${locations}.${unreadable} Fix: ${mcpConfigHint(runner, serverUrl, cwd)}`,
    };
  };
  for (const agent of config.agents) {
    if (agent.runner === 'acp') continue;
    const runner: DetectableRunner = agent.runner;
    const cwd = path.resolve(agent.cwd ?? process.cwd());
    if (runner === 'codex') {
      if (seenRunners.has(runner)) continue;
      seenRunners.add(runner);
      checks.push(await buildCheck(runner, cwd, `mcp_config:${runner}`));
    } else {
      checks.push(await buildCheck(runner, cwd, `mcp_config:${runner}:${agent.name}`));
    }
  }
  return checks;
}

const REQUIRED_CURIO_TOOLS = ['curio_get', 'curio_comment_add', 'curio_patch'] as const;

/** Claude allow/deny rules: `mcp__curio` and `mcp__curio__*` cover every curio tool; deny wins. */
function claudeRuleMatchesTool(rule: string, tool: string): boolean {
  const trimmed = rule.trim();
  if (trimmed === 'mcp__curio' || trimmed === 'mcp__curio__*') return true;
  const prefix = 'mcp__curio__';
  if (!trimmed.startsWith(prefix)) return false;
  const pattern = trimmed.slice(prefix.length);
  if (pattern === '*' || pattern === tool) return true;
  return pattern.endsWith('*') && tool.startsWith(pattern.slice(0, -1));
}

/** Deny rules also accept globs anywhere in the tool name (`*`, `mcp__*`), unlike allow rules. */
function claudeDenyRuleMatchesTool(rule: string, tool: string): boolean {
  if (claudeRuleMatchesTool(rule, tool)) return true;
  if (!rule.includes('*')) return false;
  const pattern = rule.trim().split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${pattern}$`).test(`mcp__curio__${tool}`);
}

interface ClaudeExtraArgRules {
  allow: string[];
  deny: string[];
  permissionModes: string[];
}

/** Reads --allowedTools/--allowed-tools/--disallowedTools variants from a claude agent's extra_args. */
function parseClaudeExtraArgs(extraArgs: readonly string[]): ClaudeExtraArgRules {
  const allow: string[] = [];
  const deny: string[] = [];
  const permissionModes: string[] = [];
  const allowFlags = new Set(['allowedTools', 'allowed-tools']);
  const denyFlags = new Set(['disallowedTools', 'disallowed-tools']);
  for (let index = 0; index < extraArgs.length; index += 1) {
    const token = extraArgs[index]!;
    if (!token.startsWith('--')) continue;
    const body = token.slice(2);
    const equalsIndex = body.indexOf('=');
    const name = equalsIndex === -1 ? body : body.slice(0, equalsIndex);
    const inlineValue = equalsIndex === -1 ? undefined : body.slice(equalsIndex + 1);
    if (name === 'permission-mode') {
      const mode = inlineValue ?? extraArgs[index + 1];
      if (mode !== undefined && (inlineValue !== undefined || !mode.startsWith('--'))) {
        permissionModes.push(mode);
        if (inlineValue === undefined) index += 1;
      }
      continue;
    }
    const target = allowFlags.has(name) ? allow : denyFlags.has(name) ? deny : null;
    if (!target) continue;
    const values: string[] = [];
    if (inlineValue !== undefined) {
      values.push(inlineValue);
    } else {
      while (index + 1 < extraArgs.length && !extraArgs[index + 1]!.startsWith('--')) {
        values.push(extraArgs[index + 1]!);
        index += 1;
      }
    }
    for (const value of values) {
      for (const rule of value.split(/[\s,]+/)) {
        if (rule.length > 0) target.push(rule);
      }
    }
  }
  return { allow, deny, permissionModes };
}

interface ClaudeSettingsRules {
  allow: string[];
  deny: string[];
  parsed: string[];
  unparsed: string[];
}

async function parseClaudeSettingsFiles(files: readonly string[]): Promise<ClaudeSettingsRules> {
  const result: ClaudeSettingsRules = { allow: [], deny: [], parsed: [], unparsed: [] };
  for (const filePath of files) {
    const read = await readOptionalText(filePath);
    if (read.state === 'missing') continue;
    if (read.state === 'unreadable') {
      result.unparsed.push(filePath);
      continue;
    }
    const parsed = parseJsonText(read.text);
    if (!parsed.ok || !isRecord(parsed.value)) {
      result.unparsed.push(filePath);
      continue;
    }
    result.parsed.push(filePath);
    const permissions = parsed.value.permissions;
    if (!isRecord(permissions)) continue;
    for (const key of ['allow', 'deny'] as const) {
      const list = permissions[key];
      if (!Array.isArray(list)) continue;
      const target = key === 'allow' ? result.allow : result.deny;
      for (const rule of list) {
        if (typeof rule === 'string') target.push(rule);
      }
    }
  }
  return result;
}

async function inspectClaudeAgentPermissions(agent: AgentEntryConfig, homeDir: string): Promise<DoctorCheck> {
  const name = `permissions:${agent.name}`;
  const cwd = path.resolve(agent.cwd ?? process.cwd());
  const extraRules = parseClaudeExtraArgs(agent.extra_args ?? []);
  const settings = await parseClaudeSettingsFiles([
    path.join(homeDir, '.claude', 'settings.json'),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(cwd, '.claude', 'settings.local.json'),
  ]);
  const allowRules = [...extraRules.allow, ...settings.allow];
  const denyRules = [...extraRules.deny, ...settings.deny];
  const isAllowed = (tool: string): boolean =>
    allowRules.some((rule) => claudeRuleMatchesTool(rule, tool)) &&
    !denyRules.some((rule) => claudeDenyRuleMatchesTool(rule, tool));
  const missing = REQUIRED_CURIO_TOOLS.filter((tool) => !isAllowed(tool));
  const couldNotTell =
    settings.unparsed.length > 0
      ? ` could not tell whether ${settings.unparsed.join(', ')} allows tools (file did not parse).`
      : '';
  if (missing.length === 0) {
    const sources: string[] = [];
    if (agent.extra_args && agent.extra_args.length > 0) sources.push('extra_args');
    sources.push(...settings.parsed);
    return {
      name,
      level: 'ok',
      detail: `Curio tools ${REQUIRED_CURIO_TOOLS.join(', ')} are allowed${sources.length > 0 ? ` (from ${sources.join(', ')})` : ''}.${couldNotTell}`,
    };
  }
  const denied = missing.filter((tool) => denyRules.some((rule) => claudeDenyRuleMatchesTool(rule, tool)));
  const allowFix = missing.map((tool) => `mcp__curio__${tool}`).join(',');
  const modeNote =
    extraRules.permissionModes.length > 0
      ? ` Permission modes (${extraRules.permissionModes.join(', ')}) do not approve Curio MCP tools.`
      : '';
  const denyNote =
    denied.length > 0
      ? ` A deny rule wins: remove ${denied.join(', ')} from permissions.deny or --disallowedTools.`
      : '';
  return {
    name,
    level: 'warn',
    detail:
      `Curio tools not allowed: ${missing.join(', ')}.${modeNote}${denyNote}${couldNotTell} ` +
      `Fix: add "extra_args": ["--allowedTools", "${allowFix}"] to @${agent.name} in agents.json, ` +
      `or add those rules to permissions.allow in ~/.claude/settings.json, .claude/settings.json or .claude/settings.local.json.`,
  };
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#') return line.slice(0, index);
  }
  return line;
}

function tomlIndexOfOutsideQuotes(text: string, target: string): number {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === target) return index;
  }
  return -1;
}

function tomlBracketDelta(value: string): number {
  let delta = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (const char of value) {
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '[' || char === '{') delta += 1;
    else if (char === ']' || char === '}') delta -= 1;
  }
  return delta;
}

function unquoteTomlSegment(segment: string): string {
  const trimmed = segment.trim();
  if (trimmed.length >= 2 && (trimmed.startsWith('"') && trimmed.endsWith('"'))) return trimmed.slice(1, -1);
  if (trimmed.length >= 2 && (trimmed.startsWith("'") && trimmed.endsWith("'"))) return trimmed.slice(1, -1);
  return trimmed;
}

function splitTomlKeyPath(pathText: string): string[] | null {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const char of pathText) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '.') {
      segments.push(unquoteTomlSegment(current));
      current = '';
      continue;
    }
    current += char;
  }
  if (quote) return null;
  segments.push(unquoteTomlSegment(current));
  return segments.every((segment) => segment.length > 0) ? segments : null;
}

function parseTomlTableHeader(line: string): string[] | null | undefined {
  if (!line.startsWith('[')) return undefined;
  const arrayTable = line.startsWith('[[');
  const closing = arrayTable ? ']]' : ']';
  if (!line.endsWith(closing)) return null;
  const inner = line.slice(arrayTable ? 2 : 1, line.length - closing.length).trim();
  if (inner.length === 0) return null;
  return splitTomlKeyPath(inner);
}

/**
 * Approval modes set for the `curio` server in ~/.codex/config.toml. Codex decides from Curio's own
 * read-only/destructive annotations by default, so only an explicit stricter mode matters.
 */
interface CodexApprovalModes {
  tools: Map<string, string>;
  serverDefault: string | null;
  unparsed: boolean;
}

function readCodexApprovalModes(text: string): CodexApprovalModes {
  const tools = new Map<string, string>();
  let serverDefault: string | null = null;
  let unparsed = false;
  let table: string[] = [];
  let pendingBrackets = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (line.length === 0) continue;
    if (pendingBrackets > 0) {
      pendingBrackets = Math.max(0, pendingBrackets + tomlBracketDelta(line));
      continue;
    }
    const header = parseTomlTableHeader(line);
    if (header === null) {
      unparsed = true;
      continue;
    }
    if (header !== undefined) {
      table = header;
      continue;
    }
    const equalsIndex = tomlIndexOfOutsideQuotes(line, '=');
    if (equalsIndex <= 0) {
      unparsed = true;
      continue;
    }
    const key = splitTomlKeyPath(line.slice(0, equalsIndex).trim());
    if (key === null) {
      unparsed = true;
      continue;
    }
    const value = line.slice(equalsIndex + 1).trim();
    pendingBrackets = Math.max(0, tomlBracketDelta(value));
    if (key.length !== 1 || table[0] !== 'mcp_servers' || table[1] !== 'curio') continue;
    if (table.length === 4 && table[2] === 'tools' && key[0] === 'approval_mode') {
      tools.set(table[3]!, unquoteTomlSegment(value));
    } else if (table.length === 2 && key[0] === 'default_tools_approval_mode') {
      serverDefault = unquoteTomlSegment(value);
    }
  }
  return { tools, serverDefault, unparsed };
}

async function inspectCodexAgentPermissions(agent: AgentEntryConfig, homeDir: string): Promise<DoctorCheck> {
  const name = `permissions:${agent.name}`;
  const configPath = path.join(homeDir, '.codex', 'config.toml');
  const read = await readOptionalText(configPath);
  let modes: CodexApprovalModes = { tools: new Map(), serverDefault: null, unparsed: false };
  let couldNotTell = '';
  if (read.state === 'unreadable') {
    couldNotTell = ` could not tell whether ${configPath} restricts tools (file could not be read).`;
  } else if (read.state === 'ok') {
    modes = readCodexApprovalModes(read.text);
    if (modes.unparsed) couldNotTell = ` could not tell whether ${configPath} parses cleanly (some lines did not parse).`;
  }
  // `prompt` cancels every call in codex exec; `writes` cancels everything that is not read-only.
  const blocked = REQUIRED_CURIO_TOOLS.filter((tool) => {
    const mode = modes.tools.get(tool) ?? modes.serverDefault;
    return mode === 'prompt' || (mode === 'writes' && tool !== 'curio_get');
  });
  if (blocked.length === 0) {
    return {
      name,
      level: couldNotTell ? 'warn' : 'ok',
      detail: `Codex allows ${REQUIRED_CURIO_TOOLS.join(', ')} by default; nothing in ${configPath} blocks them.${couldNotTell}`,
    };
  }
  return {
    name,
    level: 'warn',
    detail:
      `${configPath} makes codex exec cancel: ${blocked.join(', ')} (approval mode "prompt" or "writes").${couldNotTell} ` +
      `Fix: remove that setting, or add:\n${codexApprovalTomlFor(blocked)}`,
  };
}

/** `codex exec` refuses to start outside a git repository; trusting the directory does not help. */
function codexGitCheck(agent: AgentEntryConfig, cwd: string, isRepo: boolean): DoctorCheck | null {
  if (isRepo || agent.extra_args?.includes(CODEX_SKIP_GIT_FLAG)) return null;
  return {
    name: `git:${agent.name}`,
    level: 'error',
    detail:
      `Codex will not run in ${cwd} because it is not a git repository. ` +
      `Fix: run git init there, choose a repository as "cwd", or add "extra_args": ["${CODEX_SKIP_GIT_FLAG}"] to @${agent.name} in agents.json.`,
  };
}

const SSE_READY_PROBE_TIMEOUT_MS = 5_000;

export interface SseProbeResult {
  status: number | null;
  cacheControl: string | null;
  keepaliveMs: number | null;
  failure: string | null;
}

interface SseFrame {
  event: string;
  data: string;
}

/** One complete frame (`event:` + `data:` lines) or null for comment/keepalive-only frames. */
function parseSseFrame(raw: string): SseFrame | null {
  let eventName = 'message';
  const dataLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trimStart());
  }
  return dataLines.length === 0 ? null : { event: eventName, data: dataLines.join('\n') };
}

/**
 * Reads the next data-bearing SSE frame from `stream`, buffering partial chunks across reads.
 * Resolves null when the stream ends; rejects when `aborted` settles so a transport that ignores
 * the abort signal can never hang the caller.
 */
async function readSseFrame(
  stream: { reader: ReadableStreamDefaultReader<Uint8Array>; decoder: TextDecoder; buffer: string },
  aborted: Promise<never>,
): Promise<SseFrame | null> {
  for (;;) {
    const terminator = /\r?\n\r?\n/.exec(stream.buffer);
    if (terminator && terminator.index !== undefined) {
      const raw = stream.buffer.slice(0, terminator.index);
      stream.buffer = stream.buffer.slice(terminator.index + terminator[0].length);
      const frame = parseSseFrame(raw);
      if (frame) return frame;
      continue;
    }
    const chunk = await Promise.race([stream.reader.read(), aborted]);
    if (chunk.done) return null;
    stream.buffer += stream.decoder.decode(chunk.value, { stream: true });
  }
}

/**
 * Opens `GET /api/v1/agents/events` briefly, verifies HTTP 200, that `Cache-Control` keeps
 * `no-transform` (a modifying proxy would corrupt SSE), and that a `ready` frame arrives, then
 * aborts the stream. Never leaves the connection open.
 */
export async function probeAgentSse(
  provider: TokenProvider,
  fetchFn: FetchLike,
  options: { timeoutMs?: number } = {},
): Promise<SseProbeResult> {
  const timeoutMs = options.timeoutMs ?? SSE_READY_PROBE_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([controller.signal, timeout]);
  const result: SseProbeResult = { status: null, cacheControl: null, keepaliveMs: null, failure: null };

  let response: Response;
  try {
    response = await authorizedFetch(
      provider,
      `/api/v1/agents/events?since=${encodeURIComponent(String(Date.now()))}`,
      { method: 'GET', headers: { accept: 'text/event-stream' }, signal },
      fetchFn,
    );
  } catch (error) {
    controller.abort();
    result.failure = `request failed: ${error instanceof Error ? error.message : String(error)}`;
    return result;
  }
  result.status = response.status;
  result.cacheControl = response.headers.get('cache-control');
  if (response.status !== 200 || !response.body) {
    controller.abort();
    await response.body?.cancel().catch(() => undefined);
    result.failure = response.status !== 200 ? `HTTP ${response.status}` : 'response has no body';
    return result;
  }

  const stream = { reader: response.body.getReader(), decoder: new TextDecoder(), buffer: '' };
  // The deadline must hold even when a transport ignores the abort signal: every read races an
  // abort promise so the probe always returns and always releases the stream.
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('probe aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    for (;;) {
      const frame = await readSseFrame(stream, aborted);
      if (frame === null) {
        result.failure = 'the stream closed before a `ready` frame arrived';
        break;
      }
      // Replay traffic may arrive before `ready`; only that frame carries the keepalive hint.
      if (frame.event !== 'ready') continue;
      try {
        const payload = JSON.parse(frame.data) as { keepalive_ms?: unknown };
        if (typeof payload.keepalive_ms === 'number' && Number.isFinite(payload.keepalive_ms)) {
          result.keepaliveMs = payload.keepalive_ms;
        }
      } catch {
        // Older servers send an empty or non-JSON ready payload.
      }
      break;
    }
  } catch (error) {
    result.failure =
      timeout.aborted && !controller.signal.aborted
        ? `no \`ready\` frame arrived within ${timeoutMs}ms`
        : `reading the stream failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    signal.removeEventListener('abort', onAbort);
    controller.abort();
    await stream.reader.cancel().catch(() => undefined);
    await response.body.cancel().catch(() => undefined);
  }
  return result;
}

function sseProbeCheck(probe: SseProbeResult): DoctorCheck {
  const name = 'sse_probe';
  if (probe.failure && (probe.status === null || probe.status !== 200)) {
    return { name, level: 'error', detail: `GET /api/v1/agents/events ${probe.failure}` };
  }
  const cacheControl = probe.cacheControl === null ? '(no Cache-Control header)' : `Cache-Control "${probe.cacheControl}"`;
  if (probe.failure) {
    return {
      name,
      level: 'warn',
      detail: `SSE stream opened with HTTP 200 but ${probe.failure}; a buffering proxy may be holding the response (${cacheControl}).`,
    };
  }
  if (!probe.cacheControl || !/no-transform/i.test(probe.cacheControl)) {
    return {
      name,
      level: 'warn',
      detail: `SSE \`ready\` frame received (HTTP 200, keepalive_ms=${probe.keepaliveMs ?? 'unknown'}) but ${cacheControl} lacks "no-transform"; a transforming proxy may corrupt the event stream.`,
    };
  }
  return {
    name,
    level: 'ok',
    detail: `SSE stream ready: HTTP 200, ${cacheControl}, keepalive_ms=${probe.keepaliveMs ?? 'unknown'}`,
  };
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
  let provider: TokenProvider | null = null;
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
    const homeDir = deps.homeDir ?? homedir();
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
      if (agent.runner === 'claude') {
        checks.push(await inspectClaudeAgentPermissions(agent, homeDir));
      } else if (agent.runner === 'codex') {
        checks.push(await inspectCodexAgentPermissions(agent, homeDir));
        const gitCheck = cwdOk ? codexGitCheck(agent, cwd, await isGitRepository(cwd)) : null;
        if (gitCheck) checks.push(gitCheck);
      }
    }
    // Read-only: does each runner CLI's local MCP config know the "curio" server? Missing is a
    // warning with the exact registration command; unreadable optional files never fail doctor.
    checks.push(...(await runnerMcpConfigChecks(config, homeDir, resolvedUrl)));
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

  if (provider && args.flags.get('probe-sse') === true) {
    checks.push(sseProbeCheck(await probeAgentSse(provider, fetchFn, { timeoutMs: deps.sseProbeTimeoutMs })));
  }

  const healthy = !checks.some((check) => check.level === 'error');
  const fixes = checks.filter((check) => check.level !== 'ok');
  const summary = fixes.length === 0 ? 'Ready' : fixes.length === 1 ? 'Fix this first' : `Fix these ${fixes.length} things first`;
  if (jsonMode) {
    writeOut(`${JSON.stringify({ ok: healthy, checks, summary }, null, 2)}\n`);
  } else {
    for (const check of checks) {
      const badge = check.level === 'ok' ? '[ok]  ' : check.level === 'warn' ? '[warn]' : '[FAIL]';
      writeOut(`${badge} ${check.name}: ${check.detail}\n`);
    }
    if (fixes.length === 0) {
      writeOut('Ready\n');
    } else {
      writeOut(`${summary}:\n`);
      for (const check of fixes) writeOut(`  - ${check.name} (details above)\n`);
    }
  }
  return healthy ? 0 : 1;
}

/* -------------------------------------------------------------------------- */
/*  agent start (incl. SIGHUP hot reload)                                      */
/* -------------------------------------------------------------------------- */

export type StartConfigSource = { kind: 'file'; path: string } | { kind: 'inline' };

export async function resolveStartConfigWithSource(args: ParsedAgentArgs): Promise<{
  config: AgentsConfig;
  source: StartConfigSource;
}> {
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
  let source: StartConfigSource = { kind: 'inline' };
  if (explicitConfig) {
    const loaded = await loadAgentsConfig(explicitConfig);
    config = loaded.config;
    source = { kind: 'file', path: loaded.path };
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
    source = { kind: 'file', path: loaded.path };
  }

  return {
    config: parseAgentsConfig({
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
    }),
    source,
  };
}

export async function resolveStartConfig(args: ParsedAgentArgs): Promise<AgentsConfig> {
  return (await resolveStartConfigWithSource(args)).config;
}

export interface ConfigReloadTarget {
  supervisor: AgentSupervisor;
  /** Resolved path of the config file the supervisor was started from. */
  configPath: string;
  log(level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>): void;
}

/**
 * POSIX `SIGHUP` hot reload: re-read and validate the config file, then hand it to
 * `supervisor.reloadConfig()`. An invalid file only logs a warning; the running daemon keeps
 * its last valid config. Returns the detach function (called on exit).
 */
export function attachSighupReload(target: ConfigReloadTarget): () => void {
  let reloading = false;
  const handler = (): void => {
    if (reloading) return;
    reloading = true;
    void (async () => {
      try {
        const loaded = await loadAgentsConfig(target.configPath);
        // `reloadConfig` is provided by the supervisor build that supports hot reload; probe for it
        // structurally so this CLI still runs (with a restart hint) against older supervisors.
        const reloadable = target.supervisor as AgentSupervisor & {
          reloadConfig?: (nextConfig: AgentsConfig) => Promise<void>;
        };
        if (typeof reloadable.reloadConfig !== 'function') {
          target.log('warn', 'config_reload_unsupported', {
            file: loaded.path,
            message: 'This supervisor does not support hot reload; restart the daemon to apply the new config.',
          });
          return;
        }
        await reloadable.reloadConfig(loaded.config);
        target.log('info', 'config_reloaded', {
          file: loaded.path,
          agents: loaded.config.agents.map((agent) => agent.name),
        });
      } catch (error) {
        target.log('warn', 'config_reload_failed', {
          file: target.configPath,
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        reloading = false;
      }
    })();
  };
  process.on('SIGHUP', handler);
  return () => {
    process.removeListener('SIGHUP', handler);
  };
}

function daemonLogWriter(deps: AgentCliDeps): (entry: SupervisorLogEntry) => void {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  return (entry) => {
    const line = `${JSON.stringify(entry)}\n`;
    if (entry.level === 'error') writeErr(line);
    else writeOut(line);
  };
}

export async function runAgentStart(args: ParsedAgentArgs, deps: AgentCliDeps = {}): Promise<number> {
  const { config, source } = await resolveStartConfigWithSource(args);
  const tokenProvider = await createTokenProvider({
    baseUrl: config.url,
    fetchFn: deps.fetchFn,
  });
  const writeLog = daemonLogWriter(deps);
  const supervisor = new AgentSupervisor({
    config,
    tokenProvider,
    fetchFn: deps.fetchFn,
    onLog: writeLog,
  });

  // Hot reload only applies when the config came from a file; inline flag configs have nothing
  // to re-read.
  const detachReload =
    source.kind === 'file'
      ? attachSighupReload({
          supervisor,
          configPath: source.path,
          log: (level, msg, extra) => writeLog({ ts: new Date().toISOString(), level, msg, ...(extra ?? {}) }),
        })
      : null;

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void supervisor.stop();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    await supervisor.start();
    // Resolves 0 after a clean stop, 1 when a fatal condition (e.g. every handle lease lost to
    // another daemon) stopped the supervisor so a service manager restarts it cleanly.
    return await supervisor.waitForExit();
  } finally {
    detachReload?.();
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
  }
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
    case 'add':
      return runAgentAdd(args, deps);
    case 'remove':
      return runAgentRemove(args, deps);
    case 'list':
      return runAgentList(args, deps);
    case 'prune':
      return runAgentPrune(args, deps);
    case 'doctor':
      return runAgentDoctor(args, deps);
    case 'start':
      return runAgentStart(args, deps);
    case 'service': {
      const [action = 'help', ...serviceRest] = rest;
      const service = deps.service;
      return runAgentServiceCommand(action, parseAgentArgs(serviceRest).flags, {
        ...service,
        stdout: service?.stdout ?? deps.stdout,
        stderr: service?.stderr ?? deps.stderr,
      });
    }
    default:
      throw new Error(`Unknown agent subcommand "${subcommand}". Run \`curio-mcp agent help\`.`);
  }
}

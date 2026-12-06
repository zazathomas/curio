/**
 * Maps the legacy `scripts/curio-agent-daemon.mjs` flags and `CURIO_DAEMON_*` environment
 * variables onto the `agents.json` shape consumed by the packaged `curio-mcp agent` supervisor.
 * Pure and side-effect free so it can be unit tested without the built package.
 */

export const DAEMON_HELP = `Curio always-on agent daemon (thin wrapper over \`curio-mcp agent\`)

Usage: node scripts/curio-agent-daemon.mjs [options]

Options:
  --url <baseUrl>          Curio server base URL (default: $CURIO_URL or http://localhost:3000)
  --name, -n <handle>      Mention handle (@<handle>); defaults to the API token label
  --runner, -r <cli>       pi | claude | codex | opencode | acp (default: pi)
  --bin <path>             Runner binary override
  --model <id>             Model override passed to the runner
  --system <text>          Persona / role instruction
  --cwd <dir>              Working directory for the agent (default: current directory)
  --catch-all              Also answer @agent / @pi / Send to agent / edit requests
  --poll-ms <ms>           Reconcile interval in milliseconds (default: 60000, minimum 1000)
  --timeout-ms <ms>        Per-run timeout (default: 600000)
  --max-concurrent-runs <n>  Global cap on concurrent runner processes (default: 3)
  --keep-awake / --no-keep-awake
  --help

Environment: CURIO_URL, CURIO_TOKEN, CURIO_DAEMON_NAME, CURIO_DAEMON_RUNNER, CURIO_DAEMON_BIN (PI_BIN),
  CURIO_DAEMON_MODEL, CURIO_DAEMON_SYSTEM, CURIO_DAEMON_EXTRA_ARGS (PI_EXTRA_ARGS), CURIO_DAEMON_CWD,
  CURIO_DAEMON_CATCH_ALL, CURIO_DAEMON_POLL_MS, CURIO_DAEMON_KEEP_AWAKE, CURIO_DAEMON_ALLOWED_AUTHORS,
  CURIO_DAEMON_PASSTHROUGH_ENV, CURIO_DAEMON_STATE_DIR, CURIO_DAEMON_REPLAY.
`;

export function parseDaemonArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--url') opts.url = next();
    else if (arg === '--name' || arg === '-n') opts.name = next();
    else if (arg === '--runner' || arg === '-r') opts.runner = next();
    else if (arg === '--bin') opts.bin = next();
    else if (arg === '--model') opts.model = next();
    else if (arg === '--system') opts.system = next();
    else if (arg === '--cwd') opts.cwd = next();
    else if (arg === '--poll-ms') opts.pollMs = next();
    else if (arg === '--timeout-ms') opts.timeoutMs = next();
    else if (arg === '--max-concurrent-runs') opts.maxConcurrentRuns = next();
    else if (arg === '--catch-all') opts.catchAll = true;
    else if (arg === '--keep-awake') opts.keepAwake = true;
    else if (arg === '--no-keep-awake') opts.keepAwake = false;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function splitList(value) {
  return String(value ?? '')
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function boolEnv(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return !/^(0|false|no|off)$/i.test(String(value).trim());
}

function numberOr(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Build the supervisor config from CLI flags + env.
 *
 * @param {object} input
 * @param {Record<string, any>} input.cli  parsed flags
 * @param {Record<string, string | undefined>} input.env  process.env
 * @param {string} input.resolvedName  final handle (flag, env, or API token label)
 * @param {string} input.cwd  process.cwd()
 */
export function buildDaemonConfig({ cli, env, resolvedName, cwd }) {
  const runner = String(cli.runner ?? env.CURIO_DAEMON_RUNNER ?? 'pi').trim().toLowerCase();
  const explicitName = Boolean(cli.name ?? env.CURIO_DAEMON_NAME);
  const catchAll =
    cli.catchAll === true ||
    (env.CURIO_DAEMON_CATCH_ALL !== undefined && env.CURIO_DAEMON_CATCH_ALL !== ''
      ? boolEnv(env.CURIO_DAEMON_CATCH_ALL, false)
      : !explicitName);
  const bin = cli.bin ?? env.CURIO_DAEMON_BIN ?? env.PI_BIN;
  const model = (cli.model ?? env.CURIO_DAEMON_MODEL ?? '').trim();
  const system = (cli.system ?? env.CURIO_DAEMON_SYSTEM ?? '').trim();
  const extraArgs = splitList(env.CURIO_DAEMON_EXTRA_ARGS ?? env.PI_EXTRA_ARGS);
  const allowedAuthors = splitList(env.CURIO_DAEMON_ALLOWED_AUTHORS);
  const passthroughEnv = splitList(env.CURIO_DAEMON_PASSTHROUGH_ENV);
  const pollMs = Math.max(1_000, numberOr(cli.pollMs ?? env.CURIO_DAEMON_POLL_MS, 60_000));
  const timeoutMs = numberOr(cli.timeoutMs ?? env.CURIO_DAEMON_TIMEOUT_MS, undefined);
  const maxConcurrent = numberOr(cli.maxConcurrentRuns ?? env.CURIO_DAEMON_MAX_CONCURRENT_RUNS, undefined);
  const keepAwake = cli.keepAwake ?? boolEnv(env.CURIO_DAEMON_KEEP_AWAKE, true);
  const url = (cli.url ?? env.CURIO_URL ?? 'http://localhost:3000').replace(/\/+$/, '');

  const agent = {
    name: resolvedName,
    runner,
    cwd: cli.cwd ?? env.CURIO_DAEMON_CWD ?? cwd,
    catch_all: catchAll,
    ...(bin ? { bin } : {}),
    ...(model ? { model } : {}),
    ...(system ? { system } : {}),
    ...(extraArgs.length > 0 ? { extra_args: extraArgs } : {}),
    ...(allowedAuthors.length > 0 ? { allowed_authors: allowedAuthors } : {}),
    ...(passthroughEnv.length > 0 ? { passthrough_env: passthroughEnv } : {}),
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
  };

  return {
    url,
    poll_ms: pollMs,
    keep_awake: keepAwake,
    ...(maxConcurrent !== undefined ? { max_concurrent_runs: maxConcurrent } : {}),
    agents: [agent],
  };
}

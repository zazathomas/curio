/**
 * Background service management for the Curio always-on agent supervisor:
 * `curio-mcp agent service install|uninstall|status|restart|logs [--config <path>] [--dry-run]`.
 *
 * Security rule (non-negotiable): generated launchd plists and systemd units NEVER embed
 * secrets. They invoke `curio-mcp agent start --config <path>` so the daemon authenticates with
 * the OAuth credentials stored by `curio-mcp login`, or with a static token supplied through a
 * user-managed systemd `EnvironmentFile` that is only referenced by path (never read or copied).
 */

import { execFile } from 'node:child_process';
import { access, constants, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { defaultAgentsConfigPath, loadAgentsConfig } from './config.js';

export const AGENT_SERVICE_LABEL = 'dev.curio.agent-supervisor';
export const AGENT_SERVICE_UNIT_NAME = 'curio-agent-supervisor.service';
export const AGENT_SERVICE_STDOUT_LOG = 'agent-supervisor.log';
export const AGENT_SERVICE_STDERR_LOG = 'agent-supervisor.error.log';
/** launchd relaunch throttle; mirrors systemd `RestartSec`. */
const RESTART_DELAY_SECONDS = 5;
const LOG_TAIL_LINES = 50;

export type ServicePlatform = 'darwin' | 'linux';

export const AGENT_SERVICE_HELP = `curio-mcp agent service — run the supervisor as a launchd / systemd user service

Usage:
  curio-mcp agent service install [--config <path>] [--dry-run] [--environment-file <path>]
  curio-mcp agent service uninstall [--config <path>] [--dry-run]
  curio-mcp agent service status [--config <path>]
  curio-mcp agent service restart [--config <path>] [--dry-run]
  curio-mcp agent service logs [--config <path>]

Generated units never contain secrets: the service runs \`curio-mcp agent start --config <path>\`
and authenticates with the OAuth credentials stored by \`curio-mcp login\`. A static CURIO_TOKEN
must live in a user-managed systemd EnvironmentFile (Linux only; referenced by path, never read).
\`launchctl\` (macOS) or \`systemctl --user\` (Linux) are only invoked without --dry-run.
`;

export interface AgentServiceDeps {
  /** Overrides `process.platform` (tests exercise every branch on any host). */
  platform?: NodeJS.Platform | undefined;
  /** Overrides `os.homedir()` for the unit location (tests). */
  homeDir?: string | undefined;
  /** Overrides `process.getuid()` for the launchd `gui/<uid>` domain (tests). */
  uid?: number | undefined;
  /** Environment consulted for `PATH` and the embedded-secret guard (tests inject fake secrets). */
  env?: NodeJS.ProcessEnv | undefined;
  /** Node binary written into the unit (defaults to `process.execPath`). */
  nodePath?: string | undefined;
  /** `curio-mcp` CLI entry written into the unit (defaults to the packaged `dist/cli.js`). */
  cliEntryPath?: string | undefined;
  /** Runs `launchctl` / `systemctl` (tests record calls instead of touching the host OS). */
  exec?: ((command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>) | undefined;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export interface AgentServicePaths {
  platform: ServicePlatform;
  /** launchd plist or systemd unit file that is written. */
  unitPath: string;
  configPath: string;
  configDir: string;
  logsDir: string;
  stdoutLogPath: string;
  stderrLogPath: string;
}

export interface AgentServiceUnitOptions {
  paths: AgentServicePaths;
  nodePath: string;
  cliEntryPath: string;
  /** PATH snapshot so runner CLIs installed outside `/usr/bin` (Homebrew, nvm) stay findable. */
  pathEnv: string;
  /** systemd only: existing user-managed file referenced with `EnvironmentFile=`. */
  environmentFile?: string | undefined;
}

export interface AgentServiceStatus {
  platform: ServicePlatform;
  unitPath: string;
  installed: boolean;
  /** launchd `state = running` / systemd `ActiveState=active`. */
  active: boolean;
  /** Raw `key = value` (launchd) or `KEY=VALUE` (systemd) properties reported by the service manager. */
  properties: Record<string, string>;
  /** Why the service manager could not be queried (undefined when it answered). */
  error: string | undefined;
}

const execFileAsync = promisify(execFile);

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function resolvePlatform(deps: AgentServiceDeps): ServicePlatform {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new Error(
      `Background agent services are supported on macOS (launchd) and Linux (systemd user units) only (current platform: "${platform}").`,
    );
  }
  return platform;
}

export function defaultCliEntryPath(): string {
  // `dist/agent/service.js` -> `dist/cli.js` (the packaged `curio-mcp` bin).
  return fileURLToPath(new URL('../cli.js', import.meta.url));
}

export function resolveAgentServicePaths(options: {
  platform: ServicePlatform;
  configPath: string;
  homeDir: string;
}): AgentServicePaths {
  const configPath = path.resolve(options.configPath);
  const configDir = path.dirname(configPath);
  const logsDir = path.join(configDir, 'logs');
  const unitPath =
    options.platform === 'darwin'
      ? path.join(options.homeDir, 'Library', 'LaunchAgents', `${AGENT_SERVICE_LABEL}.plist`)
      : path.join(options.homeDir, '.config', 'systemd', 'user', AGENT_SERVICE_UNIT_NAME);
  return {
    platform: options.platform,
    unitPath,
    configPath,
    configDir,
    logsDir,
    stdoutLogPath: path.join(logsDir, AGENT_SERVICE_STDOUT_LOG),
    stderrLogPath: path.join(logsDir, AGENT_SERVICE_STDERR_LOG),
  };
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * systemd `ExecStart` word: plain words stay readable and unquoted; anything outside a conservative
 * safe set is double-quoted with `\` / `"` escaped and `%` doubled (a unit specifier otherwise).
 */
function quoteSystemdExecArg(value: string): string {
  if (!/[^A-Za-z0-9_./:@+-]/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

/** Path settings (`WorkingDirectory=`, `EnvironmentFile=`, `append:` logs) take no quotes but expand `%` specifiers. */
function escapeSystemdSpecifiers(value: string): string {
  return value.replace(/%/g, '%%');
}

export function renderLaunchdPlist(options: AgentServiceUnitOptions): string {
  const { paths } = options;
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n' +
    '<dict>\n' +
    '  <key>Label</key>\n' +
    `  <string>${xmlEscape(AGENT_SERVICE_LABEL)}</string>\n` +
    '  <key>ProgramArguments</key>\n' +
    '  <array>\n' +
    [options.nodePath, options.cliEntryPath, 'agent', 'start', '--config', paths.configPath]
      .map((argument) => `    <string>${xmlEscape(argument)}</string>`)
      .join('\n') +
    '\n' +
    '  </array>\n' +
    '  <key>WorkingDirectory</key>\n' +
    `  <string>${xmlEscape(paths.configDir)}</string>\n` +
    '  <key>EnvironmentVariables</key>\n' +
    '  <dict>\n' +
    '    <key>PATH</key>\n' +
    `    <string>${xmlEscape(options.pathEnv)}</string>\n` +
    '  </dict>\n' +
    '  <key>RunAtLoad</key>\n' +
    '  <true/>\n' +
    '  <key>KeepAlive</key>\n' +
    '  <true/>\n' +
    `  <key>ThrottleInterval</key>\n` +
    `  <integer>${RESTART_DELAY_SECONDS}</integer>\n` +
    '  <key>StandardOutPath</key>\n' +
    `  <string>${xmlEscape(paths.stdoutLogPath)}</string>\n` +
    '  <key>StandardErrorPath</key>\n' +
    `  <string>${xmlEscape(paths.stderrLogPath)}</string>\n` +
    '</dict>\n' +
    '</plist>\n'
  );
}

export function renderSystemdUnit(options: AgentServiceUnitOptions): string {
  const { paths } = options;
  const execStart = [options.nodePath, options.cliEntryPath, 'agent', 'start', '--config', paths.configPath]
    .map(quoteSystemdExecArg)
    .join(' ');
  // `Environment=` values are shell-style assignments: quote and escape `\`, `"`, and `%`.
  const pathAssignment = quoteSystemdExecArg(`PATH=${options.pathEnv}`);
  const lines = [
    '[Unit]',
    'Description=Curio always-on agent supervisor',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${escapeSystemdSpecifiers(paths.configDir)}`,
    `ExecStart=${execStart}`,
    'Restart=always',
    `RestartSec=${RESTART_DELAY_SECONDS}`,
    `Environment=${pathAssignment}`,
  ];
  if (options.environmentFile) {
    lines.push(`EnvironmentFile=${escapeSystemdSpecifiers(options.environmentFile)}`);
  }
  lines.push(
    `StandardOutput=append:${escapeSystemdSpecifiers(paths.stdoutLogPath)}`,
    `StandardError=append:${escapeSystemdSpecifiers(paths.stderrLogPath)}`,
    '',
    '[Install]',
    'WantedBy=default.target',
  );
  return `${lines.join('\n')}\n`;
}

export function renderAgentServiceUnit(options: AgentServiceUnitOptions): string {
  return options.paths.platform === 'darwin' ? renderLaunchdPlist(options) : renderSystemdUnit(options);
}

const SECRET_ENV_NAME = /(TOKEN|SECRET|PASSWORD|API_KEY|APIKEY)/i;

/**
 * Defense in depth for the no-secrets rule: a unit only ever contains paths and PATH, but if a
 * future edit leaks the value of any secret-looking environment variable the install refuses.
 */
export function assertNoEmbeddedSecrets(contents: string, env: NodeJS.ProcessEnv): void {
  for (const [name, value] of Object.entries(env)) {
    if (!value || !SECRET_ENV_NAME.test(name)) continue;
    if (contents.includes(value)) {
      throw new Error(`Refusing to write a service unit that embeds the value of ${name}.`);
    }
  }
  if (
    /<(?:key|string)>[^<]*CURIO_TOKEN[^<]*<\/(?:key|string)>|^Environment=.*CURIO_TOKEN/m.test(contents)
  ) {
    throw new Error('Refusing to write a service unit that embeds CURIO_TOKEN.');
  }
}

interface ServiceManagerCommands {
  /** `[command, args]` steps; `ignoreFailure` steps are best-effort teardown/idempotency steps. */
  steps: Array<{ command: string; args: string[]; ignoreFailure?: boolean }>;
}

function launchdTarget(uid: number): string {
  return `gui/${uid}/${AGENT_SERVICE_LABEL}`;
}

function serviceManagerCommands(
  action: 'install' | 'uninstall' | 'restart' | 'status',
  paths: AgentServicePaths,
  uid: number,
): ServiceManagerCommands {
  if (paths.platform === 'darwin') {
    const target = launchdTarget(uid);
    switch (action) {
      case 'install':
        return {
          steps: [
            { command: 'launchctl', args: ['bootout', target], ignoreFailure: true },
            { command: 'launchctl', args: ['bootstrap', `gui/${uid}`, paths.unitPath] },
          ],
        };
      case 'uninstall':
        return { steps: [{ command: 'launchctl', args: ['bootout', target], ignoreFailure: true }] };
      case 'restart':
        return { steps: [{ command: 'launchctl', args: ['kickstart', '-k', target] }] };
      case 'status':
        return { steps: [{ command: 'launchctl', args: ['print', target] }] };
    }
  }
  const systemctl = (args: string[]): { command: string; args: string[] } => ({
    command: 'systemctl',
    args: ['--user', ...args],
  });
  switch (action) {
    case 'install':
      return {
        steps: [systemctl(['daemon-reload']), systemctl(['enable', '--now', AGENT_SERVICE_UNIT_NAME])],
      };
    case 'uninstall':
      return {
        steps: [
          systemctl(['disable', '--now', AGENT_SERVICE_UNIT_NAME]),
          systemctl(['daemon-reload']),
        ].map((step) => ({ ...step, ignoreFailure: true })),
      };
    case 'restart':
      return { steps: [systemctl(['restart', AGENT_SERVICE_UNIT_NAME])] };
    case 'status':
      return {
        steps: [
          systemctl([
            'show',
            AGENT_SERVICE_UNIT_NAME,
            '--property=ActiveState,SubState,MainPID,UnitFileState',
          ]),
        ],
      };
  }
}

/** `key = value` lines (launchd print) or `KEY=VALUE` lines (systemctl show). */
function parseServiceManagerProperties(output: string): Record<string, string> {
  const properties: Record<string, string> = {};
  for (const line of output.split('\n')) {
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    const value = line.slice(equals + 1).trim();
    if (key) properties[key] = value;
  }
  return properties;
}

function resolveExec(deps: AgentServiceDeps): NonNullable<AgentServiceDeps['exec']> {
  return (
    deps.exec ??
    (async (command: string, args: string[]) => {
      const result = await execFileAsync(command, args);
      return { stdout: result.stdout, stderr: result.stderr };
    })
  );
}

async function runServiceSteps(
  steps: ServiceManagerCommands['steps'],
  deps: AgentServiceDeps,
): Promise<void> {
  const exec = resolveExec(deps);
  for (const step of steps) {
    try {
      await exec(step.command, step.args);
    } catch (error) {
      if (step.ignoreFailure) continue;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${step.command} ${step.args.join(' ')} failed: ${message}`, { cause: error });
    }
  }
}

async function queryServiceStatus(paths: AgentServicePaths, uid: number, deps: AgentServiceDeps): Promise<AgentServiceStatus> {
  const installed = await fileExists(paths.unitPath);
  const status: AgentServiceStatus = {
    platform: paths.platform,
    unitPath: paths.unitPath,
    installed,
    active: false,
    properties: {},
    error: undefined,
  };
  if (!installed) return status;
  try {
    const { steps } = serviceManagerCommands('status', paths, uid);
    const output = await resolveExec(deps)(steps[0]!.command, steps[0]!.args);
    status.properties = parseServiceManagerProperties(output.stdout);
  } catch (error) {
    status.error = error instanceof Error ? error.message : String(error);
    return status;
  }
  if (paths.platform === 'darwin') {
    status.active = status.properties['state'] === 'running';
  } else {
    status.active = status.properties['ActiveState'] === 'active';
  }
  return status;
}

function flagString(flags: ReadonlyMap<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

async function validateEnvironmentFile(environmentFile: string | undefined, platform: ServicePlatform): Promise<string | undefined> {
  if (!environmentFile) return undefined;
  if (platform === 'darwin') {
    throw new Error(
      'launchd has no EnvironmentFile support; sign in with `curio-mcp login` (the service reads those OAuth credentials) instead of --environment-file.',
    );
  }
  const resolved = path.resolve(environmentFile);
  if (!path.isAbsolute(environmentFile)) {
    throw new Error(`--environment-file must be an absolute path (received "${environmentFile}").`);
  }
  if (!(await fileExists(resolved))) {
    throw new Error(`--environment-file ${resolved} does not exist. Create it (0600) before installing the service.`);
  }
  return resolved;
}

async function installAgentService(flags: ReadonlyMap<string, string | boolean>, deps: AgentServiceDeps): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const dryRun = flags.get('dry-run') === true;
  const platform = resolvePlatform(deps);
  const configPath = path.resolve(flagString(flags, 'config') ?? defaultAgentsConfigPath());
  // Validate now so a service manager never crash-loops on an invalid config.
  await loadAgentsConfig(configPath);
  const environmentFile = await validateEnvironmentFile(flagString(flags, 'environment-file'), platform);
  const paths = resolveAgentServicePaths({
    platform,
    configPath,
    homeDir: deps.homeDir ?? homedir(),
  });
  const nodePath = deps.nodePath ?? process.execPath;
  const cliEntryPath = path.resolve(deps.cliEntryPath ?? defaultCliEntryPath());
  const env = deps.env ?? process.env;
  const pathEnv = env.PATH ?? '/usr/bin:/bin';
  const contents = renderAgentServiceUnit({ paths, nodePath, cliEntryPath, pathEnv, environmentFile });
  assertNoEmbeddedSecrets(contents, env);
  const uid = deps.uid ?? process.getuid?.() ?? 0;
  const steps = serviceManagerCommands('install', paths, uid).steps;

  if (!dryRun && !(await fileExists(cliEntryPath))) {
    throw new Error(
      `curio-mcp CLI entry ${cliEntryPath} does not exist. Build the package (pnpm --filter curio-mcp build) or run from the installed package.`,
    );
  }

  for (const name of Object.keys(env)) {
    if (SECRET_ENV_NAME.test(name)) {
      writeErr(
        `[note] ${name} is set in this shell but is NOT written into the service unit; the service uses the OAuth credentials stored by \`curio-mcp login\`.\n`,
      );
    }
  }

  if (dryRun) {
    writeErr(`[dry-run] Would write ${paths.unitPath} and create ${paths.logsDir}\n`);
    writeOut(contents);
    for (const step of steps) {
      writeErr(`[dry-run] Would run: ${step.command} ${step.args.join(' ')}\n`);
    }
    return 0;
  }

  await mkdir(paths.logsDir, { recursive: true });
  await mkdir(path.dirname(paths.unitPath), { recursive: true });
  await writeFile(paths.unitPath, contents, { encoding: 'utf8', mode: 0o644 });
  await runServiceSteps(steps, deps);

  writeOut(
    `Installed ${AGENT_SERVICE_LABEL} (${platform === 'darwin' ? 'launchd' : 'systemd user service'}).\n` +
      `  unit: ${paths.unitPath}\n` +
      `  logs: ${paths.stdoutLogPath}\n` +
      `  check: curio-mcp agent service status --config ${paths.configPath}\n` +
      `  view:  curio-mcp agent service logs --config ${paths.configPath}\n`,
  );
  if (platform === 'linux') {
    writeOut('  keep running after logout: sudo loginctl enable-linger "$USER"\n');
  }
  return 0;
}

async function uninstallAgentService(flags: ReadonlyMap<string, string | boolean>, deps: AgentServiceDeps): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const dryRun = flags.get('dry-run') === true;
  const platform = resolvePlatform(deps);
  const paths = resolveAgentServicePaths({
    platform,
    configPath: flagString(flags, 'config') ?? defaultAgentsConfigPath(),
    homeDir: deps.homeDir ?? homedir(),
  });
  const uid = deps.uid ?? process.getuid?.() ?? 0;
  const steps = serviceManagerCommands('uninstall', paths, uid).steps;
  const installed = await fileExists(paths.unitPath);
  if (!installed && !dryRun) {
    writeOut(`No ${AGENT_SERVICE_LABEL} unit at ${paths.unitPath}; nothing to uninstall.\n`);
    return 0;
  }

  if (dryRun) {
    for (const step of steps) {
      writeErr(`[dry-run] Would run: ${step.command} ${step.args.join(' ')}\n`);
    }
    writeErr(`[dry-run] Would remove ${paths.unitPath}\n`);
    return 0;
  }
  await runServiceSteps(steps, deps);
  await rm(paths.unitPath, { force: true });
  writeOut(`Uninstalled ${AGENT_SERVICE_LABEL} (removed ${paths.unitPath}).\n`);
  return 0;
}

async function restartAgentService(flags: ReadonlyMap<string, string | boolean>, deps: AgentServiceDeps): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const dryRun = flags.get('dry-run') === true;
  const platform = resolvePlatform(deps);
  const paths = resolveAgentServicePaths({
    platform,
    configPath: flagString(flags, 'config') ?? defaultAgentsConfigPath(),
    homeDir: deps.homeDir ?? homedir(),
  });
  if (!(await fileExists(paths.unitPath))) {
    throw new Error(
      `No ${AGENT_SERVICE_LABEL} unit at ${paths.unitPath}. Run \`curio-mcp agent service install --config ${paths.configPath}\` first.`,
    );
  }
  const uid = deps.uid ?? process.getuid?.() ?? 0;
  const steps = serviceManagerCommands('restart', paths, uid).steps;
  if (dryRun) {
    for (const step of steps) {
      writeErr(`[dry-run] Would run: ${step.command} ${step.args.join(' ')}\n`);
    }
    return 0;
  }
  await runServiceSteps(steps, deps);
  writeOut(`Restarted ${AGENT_SERVICE_LABEL}.\n`);
  return 0;
}

async function statusAgentService(flags: ReadonlyMap<string, string | boolean>, deps: AgentServiceDeps): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const platform = resolvePlatform(deps);
  const paths = resolveAgentServicePaths({
    platform,
    configPath: flagString(flags, 'config') ?? defaultAgentsConfigPath(),
    homeDir: deps.homeDir ?? homedir(),
  });
  const uid = deps.uid ?? process.getuid?.() ?? 0;
  const status = await queryServiceStatus(paths, uid, deps);
  writeOut(
    `Service: ${AGENT_SERVICE_LABEL} (${platform === 'darwin' ? 'launchd' : 'systemd user'})\n` +
      `Unit:    ${paths.unitPath} (${status.installed ? 'installed' : 'not installed'})\n` +
      `Config:  ${paths.configPath}\n` +
      `Logs:    ${paths.logsDir}\n`,
  );
  if (!status.installed) {
    writeOut('State:   not installed\n');
    return 1;
  }
  if (status.error !== undefined) {
    writeOut(`State:   not loaded (${status.error.trim()})\n`);
    return 1;
  }
  const manager = platform === 'darwin' ? 'launchctl' : 'systemctl --user';
  const shown = Object.entries(status.properties)
    .filter(([key]) => ['state', 'pid', 'last exit code', 'ActiveState', 'SubState', 'MainPID', 'UnitFileState'].includes(key))
    .map(([key, value]) => `${key}=${value}`)
    .join(', ');
  writeOut(`State:   ${status.active ? 'active' : 'inactive'} (${shown || `no properties from ${manager}`})\n`);
  return status.active ? 0 : 1;
}

function tailLines(text: string, limit: number): string {
  const lines = text.split('\n');
  // Drop the trailing empty element produced by a final newline before tailing.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(Math.max(0, lines.length - limit)).join('\n');
}

async function logsAgentService(flags: ReadonlyMap<string, string | boolean>, deps: AgentServiceDeps): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const platform = resolvePlatform(deps);
  const paths = resolveAgentServicePaths({
    platform,
    configPath: flagString(flags, 'config') ?? defaultAgentsConfigPath(),
    homeDir: deps.homeDir ?? homedir(),
  });
  writeOut(`Service logs for ${AGENT_SERVICE_LABEL} (last ${LOG_TAIL_LINES} lines per file)\n`);
  for (const [label, logPath] of [
    ['stdout', paths.stdoutLogPath],
    ['stderr', paths.stderrLogPath],
  ] as const) {
    writeOut(`==> ${label}: ${logPath}\n`);
    let text: string;
    try {
      const info = await stat(logPath);
      if (!info.isFile()) throw new Error('not a file');
      text = await readFile(logPath, 'utf8');
    } catch {
      writeOut('(no log file yet)\n');
      continue;
    }
    const tail = tailLines(text, LOG_TAIL_LINES);
    writeOut(tail.length > 0 ? `${tail}\n` : '(empty)\n');
  }
  return 0;
}

/**
 * `curio-mcp agent service <action>`. `flags` are the already-parsed `--flags` after the action.
 */
export async function runAgentServiceCommand(
  action: string,
  flags: ReadonlyMap<string, string | boolean>,
  deps: AgentServiceDeps = {},
): Promise<number> {
  switch (action) {
    case 'help':
    case '--help':
    case '-h': {
      (deps.stdout ?? ((text: string) => process.stdout.write(text)))(AGENT_SERVICE_HELP);
      return 0;
    }
    case 'install':
      return installAgentService(flags, deps);
    case 'uninstall':
      return uninstallAgentService(flags, deps);
    case 'status':
      return statusAgentService(flags, deps);
    case 'restart':
      return restartAgentService(flags, deps);
    case 'logs':
      return logsAgentService(flags, deps);
    default:
      throw new Error(`Unknown agent service action "${action}". Run \`curio-mcp agent service help\`.`);
  }
}

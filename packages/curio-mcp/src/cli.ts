#!/usr/bin/env node
/**
 * curio-mcp — stdio MCP connector plus the human Curio CLI.
 *
 * MCP proxy (default):
 *   CURIO_URL=https://curio.example.com CURIO_TOKEN=curio_xxx_yyy npx -y curio-mcp
 *
 * Human CLI (Phase 2, OAuth 2.1):
 *   npx -y curio-mcp login [--url <url>] [--device] [--scope "..."] [--artifact-scope slug]
 *   npx -y curio-mcp list [--scope mine|shared|public|session|folder] [--query q] [--json]
 *   npx -y curio-mcp get <slug> [--version N] [--out file] [--json]
 *   npx -y curio-mcp share <slug> --email <addr> [--role viewer|contributor|editor] [--unlimited | --expires-in-hours <hours> | --expires-at <iso>] [--json]
 *   npx -y curio-mcp export <slug> --out <file> [--history] [--comments] [--json]
 *   npx -y curio-mcp import <file> [--json]
 *   npx -y curio-mcp doctor [--url <url>] [--json]
 *   npx -y curio-mcp logout
 *
 * `list`, `get`, `share`, `export`, `import`, `whoami` and `doctor` accept `--url` and
 * `--token`, so an API token works without `curio-mcp login`.
 */

import { runProxy } from './proxy.js';
import { CliAuthError, loginDevice, loginPkce } from './oauth-client.js';
import { runGet, runList, runShare } from './commands.js';
import { runExport, runImport } from './portable.js';
import type { ApiCredentials } from './cli-api.js';
import { clearCredentials, normalizeServerUrl, readCredentials } from './credentials.js';
import { authorizedFetch, createTokenProvider, type TokenProvider } from './agent/token-provider.js';
import { runDoctor } from './doctor.js';
import { runAgentCommand } from './agent/cli.js';

const HELP = `curio — artifacts from the terminal

Usage:
  curio-mcp                                # stdio MCP proxy (CURIO_URL + CURIO_TOKEN, or run login first)
  curio-mcp login [--url <url>] [--device] [--scope "<scopes>"] [--artifact-scope <slug>]
  curio-mcp logout
  curio-mcp doctor [--url <url>] [--token <token>] [--json]
  curio-mcp list [--url <url>] [--token <token>] [--scope mine|shared|public|session|folder] [--query <text>] [--type <mime>] [--limit <n>] [--json]
  curio-mcp get <slug> [--url <url>] [--token <token>] [--version N] [--out <file>] [--json]
  curio-mcp share <slug> --email <addr> [--url <url>] [--token <token>] [--role viewer|contributor|editor] [--unlimited | --expires-in-hours <hours> | --expires-at <iso>] [--json]
  curio-mcp export <slug> --out <file> [--url <url>] [--token <token>] [--history] [--comments] [--json]
  curio-mcp import <file> [--url <url>] [--token <token>] [--json]
  curio-mcp whoami [--url <url>] [--token <token>] [--json]
  curio-mcp agent init|add|remove|list|prune|service|start|doctor [options]

Environment:
  CURIO_URL       server base URL used by login/list/get/share/export/import/doctor (required with CURIO_TOKEN)
  CURIO_TOKEN     explicit API token (requires CURIO_URL; wins over saved OAuth credentials)
  CURIO_CONFIG_DIR override for ~/.config/curio
`;

interface ParsedArgs {
  flags: Map<string, string | boolean>;
  positionals: string[];
}

const VALUE_FLAGS = new Set([
  'url',
  'token',
  'scope',
  'artifact-scope',
  'query',
  'type',
  'limit',
  'version',
  'out',
  'email',
  'role',
  'expires-in-hours',
  'expires-at',
]);

// Flags that never take a value, so `curio export --history <slug>` cannot consume the slug.
const BOOLEAN_FLAGS = new Set(['json', 'history', 'comments', 'device', 'unlimited']);

/**
 * Accepted flags per command, in help order. Anything else is a usage error instead of a
 * silently ignored typo (`--tokn` must not fall back to the saved OAuth profile).
 */
const COMMAND_FLAGS: Record<string, readonly string[]> = {
  login: ['url', 'device', 'scope', 'artifact-scope'],
  logout: [],
  list: ['url', 'token', 'scope', 'query', 'type', 'limit', 'json'],
  get: ['url', 'token', 'version', 'out', 'json'],
  share: ['url', 'token', 'email', 'role', 'unlimited', 'expires-in-hours', 'expires-at', 'json'],
  export: ['url', 'token', 'out', 'history', 'comments', 'json'],
  import: ['url', 'token', 'json'],
  doctor: ['url', 'token', 'json'],
  whoami: ['url', 'token', 'json'],
};

function assertKnownFlags(command: string, args: ParsedArgs): void {
  const allowed = COMMAND_FLAGS[command];
  // `agent` owns its subcommand flags and parses `rest` itself.
  if (!allowed) return;
  const unknown = [...args.flags.keys()].filter((name) => !allowed.includes(name));
  if (unknown.length === 0) return;
  const names = unknown.map((name) => `--${name}`).join(', ');
  throw new CliAuthError(
    `Unknown option ${names} for \`curio-mcp ${command}\`. ` +
      `Accepted options: ${allowed.map((name) => `--${name}`).join(', ') || 'none'}. Run \`curio-mcp help\`.`,
  );
}

function parseArgs(argv: string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? '';
    if (!argument.startsWith('--')) {
      positionals.push(argument);
      continue;
    }
    const eqIdx = argument.indexOf('=');
    if (eqIdx !== -1) {
      flags.set(argument.slice(2, eqIdx), argument.slice(eqIdx + 1));
      continue;
    }
    const name = argument.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !BOOLEAN_FLAGS.has(name) && (VALUE_FLAGS.has(name) || !next.startsWith('--'))) {
      flags.set(name, next);
      index += 1;
    } else {
      flags.set(name, true);
    }
  }
  return { flags, positionals };
}

function positiveIntFlag(args: ParsedArgs, name: string): number | undefined {
  const value = stringFlag(args, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new CliAuthError(`--${name} must be a positive integer (received "${value}").`);
  }
  return parsed;
}

function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

/** Credential flags for one command: `--token`/`--url` beat the environment, which beats the saved profile. */
function credentialsFrom(args: ParsedArgs): ApiCredentials {
  const token = stringFlag(args, 'token');
  const baseUrl = stringFlag(args, 'url');
  return {
    ...(token === undefined ? {} : { token }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
  };
}

function baseUrlFrom(args: ParsedArgs): string {
  const url = stringFlag(args, 'url') ?? process.env.CURIO_URL?.trim();
  if (!url) {
    throw new CliAuthError('Pass --url https://curio.example.com (or set CURIO_URL).');
  }
  try {
    return normalizeServerUrl(url);
  } catch (error) {
    throw new CliAuthError(error instanceof Error ? error.message : String(error));
  }
}

async function runLogin(args: ParsedArgs): Promise<number> {
  const baseUrl = baseUrlFrom(args);
  const scope = stringFlag(args, 'scope');
  const artifactScope = stringFlag(args, 'artifact-scope');
  const device = args.flags.get('device') === true || !process.stdout.isTTY;
  const credentials = device
    ? await loginDevice({ baseUrl, ...(scope ? { scope } : {}), ...(artifactScope ? { artifactScope } : {}) })
    : await loginPkce({ baseUrl, ...(scope ? { scope } : {}), ...(artifactScope ? { artifactScope } : {}) });
  process.stderr.write(
    `Signed in to ${credentials.base_url} (scopes: ${credentials.scopes.join(' ') || 'none'}` +
      `${credentials.artifact_scope ? `, artifacts: ${credentials.artifact_scope.join(', ')}` : ''}).\n`,
  );
  return 0;
}

async function runCommand(argv: string[]): Promise<number> {
  const [command = 'help', ...rest] = argv;
  const args = parseArgs(rest);
  // `curio-mcp <command> --help` prints the same usage instead of failing the flag check.
  if (args.flags.has('help')) {
    process.stdout.write(HELP);
    return 0;
  }
  assertKnownFlags(command, args);

  switch (command) {
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return 0;
    case 'login':
      return runLogin(args);
    case 'logout': {
      const existing = await readCredentials();
      await clearCredentials();
      process.stderr.write(existing ? `Removed credentials for ${existing.base_url}.\n` : 'No stored credentials.\n');
      return 0;
    }
    case 'list': {
      const scope = stringFlag(args, 'scope') ?? 'mine';
      if (!['mine', 'shared', 'public', 'session', 'folder'].includes(scope)) {
        throw new CliAuthError(`Unknown scope "${scope}".`);
      }
      const limit = positiveIntFlag(args, 'limit');
      process.stdout.write(
        await runList({
          scope,
          ...(stringFlag(args, 'query') ? { query: stringFlag(args, 'query') } : {}),
          ...(stringFlag(args, 'type') ? { type: stringFlag(args, 'type') } : {}),
          ...(limit !== undefined ? { limit } : {}),
          json: args.flags.get('json') === true,
          credentials: credentialsFrom(args),
        }),
      );
      return 0;
    }
    case 'get': {
      const slug = args.positionals[0];
      if (!slug) throw new CliAuthError('Usage: curio get <slug> [--version N] [--out file] [--json]');
      const version = positiveIntFlag(args, 'version');
      process.stdout.write(
        await runGet(slug, {
          ...(version !== undefined ? { version } : {}),
          ...(stringFlag(args, 'out') ? { out: stringFlag(args, 'out') } : {}),
          json: args.flags.get('json') === true,
          credentials: credentialsFrom(args),
        }),
      );
      return 0;
    }
    case 'share': {
      const slug = args.positionals[0];
      if (!slug) {
        throw new CliAuthError(
          'Usage: curio share <slug> --email <addr> [--role viewer] [--unlimited | --expires-in-hours <hours> | --expires-at <iso>] [--json]',
        );
      }
      const unlimited = args.flags.get('unlimited') === true;
      const expiresInHours = positiveIntFlag(args, 'expires-in-hours');
      const expiresAt = stringFlag(args, 'expires-at');
      if ([unlimited, expiresInHours !== undefined, expiresAt !== undefined].filter(Boolean).length > 1) {
        throw new CliAuthError('Pass at most one of --unlimited, --expires-in-hours, or --expires-at.');
      }
      const emails: string[] = [];
      for (const [name, value] of args.flags) {
        if (name === 'email' && typeof value === 'string') emails.push(value);
      }
      process.stdout.write(
        await runShare(slug, {
          emails,
          ...(stringFlag(args, 'role') ? { role: stringFlag(args, 'role') } : {}),
          ...(unlimited ? { unlimited: true } : {}),
          ...(expiresInHours !== undefined ? { expiresInHours } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          json: args.flags.get('json') === true,
          credentials: credentialsFrom(args),
        }),
      );
      return 0;
    }
    case 'export': {
      const slug = args.positionals[0];
      if (!slug) {
        throw new CliAuthError('Usage: curio export <slug> --out <file> [--history] [--comments] [--json]');
      }
      const out = stringFlag(args, 'out');
      if (!out) throw new CliAuthError('Pass --out <file> to choose where the portable archive is written.');
      process.stdout.write(
        await runExport(slug, {
          out,
          history: args.flags.get('history') === true,
          comments: args.flags.get('comments') === true,
          json: args.flags.get('json') === true,
          credentials: credentialsFrom(args),
        }),
      );
      return 0;
    }
    case 'import': {
      const file = args.positionals[0];
      if (!file) throw new CliAuthError('Usage: curio import <file> [--json]');
      process.stdout.write(
        await runImport(file, { json: args.flags.get('json') === true, credentials: credentialsFrom(args) }),
      );
      return 0;
    }
    case 'agent':
      return runAgentCommand(rest);
    case 'doctor': {
      const url = stringFlag(args, 'url') ?? process.env.CURIO_URL?.trim();
      const token = stringFlag(args, 'token') ?? process.env.CURIO_TOKEN?.trim();
      return runDoctor({
        ...(url ? { baseUrl: url } : {}),
        ...(token ? { token } : {}),
        json: args.flags.get('json') === true,
      });
    }
    case 'whoami': {
      // Reuse the proxy credential path so `whoami` exercises the same profile match/refresh.
      const override = credentialsFrom(args);
      const provider = await createTokenProvider({
        ...(override.token === undefined ? {} : { token: override.token }),
        ...(override.baseUrl === undefined ? {} : { baseUrl: override.baseUrl }),
      });
      await provider.getToken();
      const credentials = await readCredentials();
      if (!credentials || provider.mode !== 'oauth') {
        process.stdout.write(
          `${JSON.stringify({ base_url: await provider.getBaseUrl(), mode: provider.mode }, null, 2)}\n`,
        );
        return 0;
      }
      process.stdout.write(
        `${JSON.stringify(
          {
            base_url: await provider.getBaseUrl(),
            scopes: credentials.scopes,
            artifact_scope: credentials.artifact_scope,
            expires_at: new Date(credentials.expires_at).toISOString(),
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    default:
      throw new CliAuthError(`Unknown command "${command}". Run \`curio-mcp help\`.`);
  }
}

async function runProxyMode(): Promise<void> {
  // Static CURIO_TOKEN wins; otherwise reuse the saved OAuth profile (matching `CURIO_URL`).
  let provider: TokenProvider;
  try {
    provider = await createTokenProvider();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[curio-mcp] ${message}\n`);
    process.exit(1);
  }

  let baseUrl: string;
  try {
    baseUrl = await provider.getBaseUrl();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[curio-mcp] ${message}\n`);
    process.exit(1);
  }

  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
  const proxy = runProxy({
    url: baseUrl,
    authorizedFetch: (path, init) => authorizedFetch(provider, path, init),
    authMode: provider.mode,
    clientName: process.env.CURIO_CLIENT_NAME,
  });
  await proxy.done;
}

const argv = process.argv.slice(2);
if (argv.length === 0) {
  runProxyMode()
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[curio-mcp] ${message}\n`);
      process.exit(1);
    });
} else {
  runCommand(argv)
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[curio] ${message}\n`);
      process.exit(1);
    });
}

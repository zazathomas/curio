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
 *   npx -y curio-mcp share <slug> --email <addr> [--role viewer|contributor|editor] [--json]
 *   npx -y curio-mcp logout
 */

import { runProxy } from './proxy.js';
import { CliAuthError, ensureAccessToken, loginDevice, loginPkce } from './oauth-client.js';
import { runGet, runList, runShare } from './commands.js';
import { clearCredentials, readCredentials } from './credentials.js';
import { runAgentCommand } from './agent/cli.js';

const HELP = `curio — artifacts from the terminal

Usage:
  curio-mcp                                # stdio MCP proxy (needs CURIO_URL + CURIO_TOKEN)
  curio-mcp login [--url <url>] [--device] [--scope "<scopes>"] [--artifact-scope <slug>]
  curio-mcp logout
  curio-mcp list [--scope mine|shared|public|session|folder] [--query <text>] [--type <mime>] [--json]
  curio-mcp get <slug> [--version N] [--out <file>] [--json]
  curio-mcp share <slug> --email <addr> [--role viewer|contributor|editor] [--json]
  curio-mcp agent init|add|remove|list|prune|service|start|doctor [options]

Environment:
  CURIO_URL       server base URL used by login/list/get/share when --url is absent
  CURIO_CONFIG_DIR override for ~/.config/curio
`;

interface ParsedArgs {
  flags: Map<string, string | boolean>;
  positionals: string[];
}

const VALUE_FLAGS = new Set([
  'url',
  'scope',
  'artifact-scope',
  'query',
  'type',
  'limit',
  'version',
  'out',
  'email',
  'role',
]);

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
    if (next !== undefined && (VALUE_FLAGS.has(name) || !next.startsWith('--'))) {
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

function baseUrlFrom(args: ParsedArgs): string {
  const url = stringFlag(args, 'url') ?? process.env.CURIO_URL?.trim();
  if (!url) {
    throw new CliAuthError('Pass --url https://curio.example.com (or set CURIO_URL).');
  }
  if (!/^https?:\/\//.test(url)) {
    throw new CliAuthError(`Server URL must start with http:// or https:// (received "${url}").`);
  }
  return url.replace(/\/+$/, '');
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
        }),
      );
      return 0;
    }
    case 'share': {
      const slug = args.positionals[0];
      if (!slug) throw new CliAuthError('Usage: curio share <slug> --email <addr> [--role viewer] [--json]');
      const emails: string[] = [];
      for (const [name, value] of args.flags) {
        if (name === 'email' && typeof value === 'string') emails.push(value);
      }
      process.stdout.write(
        await runShare(slug, {
          emails,
          ...(stringFlag(args, 'role') ? { role: stringFlag(args, 'role') } : {}),
          json: args.flags.get('json') === true,
        }),
      );
      return 0;
    }
    case 'agent':
      return runAgentCommand(rest);
    case 'whoami': {
      const credentials = await ensureAccessToken();
      process.stdout.write(
        `${JSON.stringify(
          {
            base_url: credentials.base_url,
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

function runProxyMode(): never {
  const url = process.env.CURIO_URL?.trim();
  const token = process.env.CURIO_TOKEN?.trim();
  if (!url) {
    process.stderr.write(
      `[curio-mcp] CURIO_URL is not set. Example:\n  CURIO_URL=https://curio.example.com CURIO_TOKEN=curio_... npx -y curio-mcp\n` +
        `[curio-mcp] Or use the CLI: npx -y curio-mcp login --url https://curio.example.com\n`,
    );
    process.exit(1);
  }
  if (!token) {
    process.stderr.write(
      '[curio-mcp] CURIO_TOKEN is not set. Create a token in Curio → Settings → API tokens, then pass it as CURIO_TOKEN.\n',
    );
    process.exit(1);
  }
  if (!/^https?:\/\//.test(url)) {
    process.stderr.write(`[curio-mcp] CURIO_URL must start with http:// or https:// (received "${url}").\n`);
    process.exit(1);
  }
  if (!token.startsWith('curio_')) {
    process.stderr.write('[curio-mcp] CURIO_TOKEN must be a Curio API token starting with "curio_".\n');
    process.exit(1);
  }
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
  const proxy = runProxy({ url, token, clientName: process.env.CURIO_CLIENT_NAME });
  void proxy.done.then(() => process.exit(0));
  // `runProxy` keeps the process alive on stdio; return type is never for the type checker.
  return undefined as never;
}

const argv = process.argv.slice(2);
if (argv.length === 0) {
  runProxyMode();
} else {
  runCommand(argv)
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[curio] ${message}\n`);
      process.exit(1);
    });
}

#!/usr/bin/env node
/**
 * Curio always-on agent daemon — thin wrapper over the packaged `curio-mcp agent` supervisor.
 *
 * Keeps the historical single-agent CLI (`--name`, `--runner`, `--catch-all`, `CURIO_DAEMON_*`)
 * while delegating every behaviour (SSE inbox, reconcile, runner adapters, live step feed,
 * run summaries, cancellation, restart recovery) to `packages/curio-mcp/src/agent/*` so there is
 * exactly one implementation to test and harden.
 *
 * Requires the package to be built: `pnpm --filter curio-mcp build` (part of `pnpm build`).
 */

import { access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildDaemonConfig, DAEMON_HELP, parseDaemonArgs } from './lib/daemon-config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(here, '../packages/curio-mcp/dist/agent');

async function loadSupervisorModules() {
  try {
    await access(path.join(distDir, 'supervisor.js'));
  } catch {
    throw new Error(
      `curio-mcp is not built (missing ${distDir}). Run \`pnpm --filter curio-mcp build\` (or \`pnpm build\`) first.`,
    );
  }
  const [supervisorMod, configMod, tokenMod] = await Promise.all([
    import(pathToFileURL(path.join(distDir, 'supervisor.js')).href),
    import(pathToFileURL(path.join(distDir, 'config.js')).href),
    import(pathToFileURL(path.join(distDir, 'token-provider.js')).href),
  ]);
  return { supervisorMod, configMod, tokenMod };
}

function log(level, msg, extra = {}) {
  const line = `${JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra })}\n`;
  if (level === 'error') process.stderr.write(line);
  else process.stdout.write(line);
}

async function main() {
  const cli = parseDaemonArgs(process.argv.slice(2));
  if (cli.help) {
    process.stdout.write(DAEMON_HELP);
    return 0;
  }

  const { supervisorMod, configMod, tokenMod } = await loadSupervisorModules();
  const url = (cli.url ?? process.env.CURIO_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
  const tokenProvider = await tokenMod.createTokenProvider({ baseUrl: url });

  // Resolve the handle: flag > env > API token label > runner name.
  let name = (cli.name ?? process.env.CURIO_DAEMON_NAME ?? '').trim();
  if (!name) {
    const res = await tokenMod.authorizedFetch(tokenProvider, '/api/v1/me', { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`GET /api/v1/me returned HTTP ${res.status}; check CURIO_URL / CURIO_TOKEN.`);
    const me = await res.json();
    if (!me?.authenticated) throw new Error('CURIO_TOKEN is invalid or expired.');
    const label = typeof me?.token?.name === 'string' ? me.token.name.trim() : '';
    name = /^[a-zA-Z0-9._-]{1,64}$/.test(label) ? label : String(cli.runner ?? process.env.CURIO_DAEMON_RUNNER ?? 'pi');
  }

  const config = configMod.parseAgentsConfig(
    buildDaemonConfig({ cli, env: process.env, resolvedName: name, cwd: process.cwd() }),
  );
  const stateDir = path.resolve(process.env.CURIO_DAEMON_STATE_DIR ?? 'local/agent-daemon');

  const supervisor = new supervisorMod.AgentSupervisor({ config, tokenProvider, stateDir });
  await supervisor.start();

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void supervisor.stop();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return supervisor.waitForExit();
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    log('error', 'daemon_fatal', { message: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  });

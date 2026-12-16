/**
 * E2E server bootstrap for Playwright.
 *
 * BASE_URL and RENDER_ORIGIN are distinct hostnames on the same port so the browser sees a
 * real cross-origin render host (`127.0.0.1` app, `localhost` render) with no DNS changes.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../apps/server/src/config.js';
import { createDatabase } from '../apps/server/src/db/index.js';
import { createApp } from '../apps/server/src/index.js';
import { createCurioServer } from '../apps/server/src/server.js';

const port = Number(process.env.E2E_PORT ?? 3210);
/**
 * Phase 4 portability boots a second, fully isolated deployment: its own database (SQLite
 * file or Postgres schema), asset directory, session secret and port. It is only used as the
 * portable-import destination, so the default suites still run against the primary app.
 */
const targetPort = port + 4;
// Keep shards inside their own temporary inventory folder, including both
// deployment databases, both asset trees, fallback assets and generated SPA.
const shard = process.env.CURIO_E2E_SHARD;
if (shard && !/^inventory-[A-Za-z0-9]{6}-[1-8]$/.test(shard)) throw new Error('Invalid shard directory');
const dataDir = shard ? path.resolve('.data', shard.slice(0, -2), shard.slice(-1)) : path.resolve('.data');
await mkdir(dataDir, { recursive: true });

/**
 * Postgres is opt-in through the disposable-run contract only: `E2E_DISPOSABLE_POSTGRES=1`
 * plus an explicit loopback connection string whose database is named `curio_e2e`. This is
 * what `scripts/phase4-postgres-browser.sh` provides. `DATABASE_URL`, `TEST_DATABASE_URL` and
 * `SQLITE_PATH` from the caller are never read, so an inherited production database can not be
 * migrated, seeded or written by a browser run.
 */
const disposablePostgres = process.env.E2E_DISPOSABLE_POSTGRES === '1';
const postgresBaseUrl = process.env.E2E_DATABASE_URL?.trim() || null;

function disposablePostgresUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('E2E_DATABASE_URL is not a valid connection URL.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const database = url.pathname.replace(/^\//, '');
  const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  const scheme = url.protocol === 'postgres:' || url.protocol === 'postgresql:';
  if (!disposablePostgres || !scheme || !loopback || database !== 'curio_e2e') {
    throw new Error(
      'Refusing to use E2E_DATABASE_URL. The browser suite only accepts a disposable Postgres ' +
        'database created by scripts/phase4-postgres-browser.sh: set E2E_DISPOSABLE_POSTGRES=1 ' +
        'and point E2E_DATABASE_URL at a loopback server with database "curio_e2e". ' +
        `Observed scheme=${url.protocol} host=${host || '(none)'} database=${database || '(none)'}.`,
    );
  }
  return url;
}

if (postgresBaseUrl) {
  try {
    disposablePostgresUrl(postgresBaseUrl);
  } catch (error) {
    process.stderr.write(`[e2e] ${(error as Error).message}\n`);
    process.exit(1);
  }
}

const sqlitePath = (!shard && process.env.E2E_SQLITE_PATH) || path.join(dataDir, 'e2e.db');
// The portable-import target's database is always this run's own private file; it is never
// taken from the environment, so an inherited path can never be deleted or seeded here.
const targetSqlitePath = path.join(dataDir, 'e2e-target.db');

if (!postgresBaseUrl) {
  // Fresh SQLite databases per run so artifact slugs, users and audit chains start clean.
  for (const file of [sqlitePath, targetSqlitePath]) {
    await rm(file, { force: true });
    await rm(`${file}-wal`, { force: true });
    await rm(`${file}-shm`, { force: true });
  }
}
const assetsDir = path.join(dataDir, 'e2e-assets');
const targetAssetsDir = path.join(dataDir, 'e2e-target-assets');
await rm(assetsDir, { force: true, recursive: true });
await rm(targetAssetsDir, { force: true, recursive: true });

/**
 * Create a fresh, run-private schema and return a URL whose `search_path` selects it. The
 * schema name is random and nothing is ever dropped: a schema visible on the server was not
 * created by this run, so it is not ours to remove.
 */
async function postgresSchemaUrl(label: 'app' | 'target'): Promise<string> {
  const suffix = `${process.pid.toString(36)}_${randomBytes(6).toString('hex')}`;
  const schema = `curio_e2e_${label}_${suffix}`;
  const base = postgresBaseUrl as string;
  const admin = await createDatabase({ databaseUrl: base });
  try {
    await admin.exec(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.close();
  }
  const url = new URL(base);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  return url.toString();
}

/** Connection settings for one app instance (never more than one database key). */
async function databaseEnv(label: 'app' | 'target'): Promise<Record<string, string>> {
  if (!postgresBaseUrl) return { SQLITE_PATH: label === 'app' ? sqlitePath : targetSqlitePath };
  return { DATABASE_URL: await postgresSchemaUrl(label) };
}

/**
 * The SPA for this run is built from the current source into a private, gitignored directory next
 * to the database and assets. `createApp` would otherwise serve `apps/web/dist` directly, and a
 * `pnpm build` running in this checkout while the suite runs empties it (`emptyOutDir`) until the
 * new bundle lands, answering page loads in that window with `503 web_build_missing`. Vite empties
 * `webDist` on every build, so it never holds a stale bundle.
 */
const WEB_ROOT = fileURLToPath(new URL('../apps/web', import.meta.url));
const providedWebDist = process.env.E2E_WEB_DIST_PATH?.trim();

/** Run `vite build` for the web app with `WEB_ROOT` as the project root into `outDir`. */
async function buildWebApp(outDir: string): Promise<void> {
  // `vite` is a dependency of `@curio/web`, not of the repository root, so resolve it from there.
  const vitePackage = createRequire(path.join(WEB_ROOT, 'package.json')).resolve('vite/package.json');
  const viteBin = path.join(path.dirname(vitePackage), 'bin', 'vite.js');
  await new Promise<void>((resolve, reject) => {
    const build = spawn(
      process.execPath,
      [viteBin, 'build', '--outDir', outDir, '--emptyOutDir'],
      // Inherited so Vite's progress and build errors reach this process's output unchanged.
      { cwd: WEB_ROOT, stdio: 'inherit' },
    );
    build.on('error', reject);
    build.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`vite build exited with ${signal ?? `code ${code}`}`));
    });
  });
}

let webDist: string;
if (providedWebDist) {
  webDist = path.resolve(providedWebDist);
  const index = await stat(path.join(webDist, 'index.html')).catch(() => null);
  if (!index?.isFile()) {
    process.stderr.write(`[e2e] E2E_WEB_DIST_PATH does not contain index.html: ${webDist}\n`);
    process.exit(1);
  }
} else {
  webDist = path.join(dataDir, 'e2e-web-dist');
  await buildWebApp(webDist).catch((error: Error) => {
    process.stderr.write(`[e2e] building the web app failed: ${error.message}\n`);
    return process.exit(1);
  });
}
process.env.WEB_DIST_PATH = webDist;
process.stdout.write(`[e2e] serving the web app from ${webDist}\n`);

/**
 * Mock OpenAI-compatible upstream for the `ai.complete` browser suite (RT-6). It lives in
 * the same process as the app so the browser cannot reach it: all traffic is server-side.
 */
const modelPort = port + 1;
const modelServer = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for (const part of ['Hello', ' from', ' the mock', ' model']) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
    }
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise<void>((resolve) => modelServer.listen(modelPort, '127.0.0.1', resolve));

/**
 * Mock Streamable HTTP MCP connector for the `connectors` browser suite (RT-7). The suite
 * registers it through the operator API, so the whole publish -> consent -> call path runs.
 */
const mcpPort = port + 2;
const mcpServer = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (message.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    const respond = (payload: Record<string, unknown>): void => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (message.method === 'initialize') {
      respond({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'e2e-connector', version: '1.0.0' },
        },
      });
      return;
    }
    if (message.method === 'tools/list') {
      respond({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          tools: [
            {
              name: 'echo',
              description: 'Echo a message',
              inputSchema: { type: 'object' },
              // M28: living dashboards may only schedule tools verified read-only.
              annotations: { readOnlyHint: true },
            },
            {
              name: 'delete_everything',
              description: 'Not allowed for artifacts',
              inputSchema: { type: 'object' },
              annotations: { destructiveHint: true },
            },
          ],
        },
      });
      return;
    }
    if (message.method === 'tools/call') {
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      respond({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [{ type: 'text', text: `echo:${String(args.message ?? '')}` }],
          structuredContent: { echoed: args.message ?? null },
          isError: false,
        },
      });
      return;
    }
    respond({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method' } });
  });
});
await new Promise<void>((resolve) => mcpServer.listen(mcpPort, '127.0.0.1', resolve));

/** Opt-in test seam: E2E lowers the refresh floor so the freshness spec needs no 15 s sleep. */
function e2eRefreshRateLimitMs(): number {
  const raw = process.env.E2E_REFRESH_RATE_LIMIT_MS?.trim();
  if (!raw) return 150;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    process.stderr.write(`[e2e] E2E_REFRESH_RATE_LIMIT_MS must be a positive number, received ${JSON.stringify(raw)}\n`);
    process.exit(1);
  }
  return value;
}
const refreshRateLimitMs = e2eRefreshRateLimitMs();

const testEnv = {
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  SESSION_SECRET: 'e2e-session-secret-e2e-session-secret-32bytes',
  AUTH_MODE: 'local',
  LOCAL_DEV_AUTO_LOGIN: 'false',
  OPERATOR_EMAILS: 'operator@example.com',
  POLICY_PUBLIC_LINKS: process.env.E2E_PUBLIC_LINKS ?? 'true',
  LOG_LEVEL: process.env.E2E_LOG_LEVEL ?? 'warn',
  MAX_CONTENT_BYTES: '10485760',
  // Phase 2 capabilities exercised by the browser suites.
  CAP_STORAGE: process.env.E2E_CAP_STORAGE ?? 'true',
  // Phase 3 capabilities exercised by the browser suites.
  CAP_AI_COMPLETE: process.env.E2E_CAP_AI_COMPLETE ?? 'true',
  CAP_CONNECTORS: process.env.E2E_CAP_CONNECTORS ?? 'true',
  MODEL_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
  MODEL_API_KEY: 'e2e-model-key',
  MODEL_MODEL: 'mock-model',
  ALLOW_VIEWER_BYOK: 'true',
  USER_DAILY_TOKENS: '1000000',
  EMBED_FRAME_ANCESTORS: process.env.E2E_EMBED_FRAME_ANCESTORS ?? 'https://docs.example.com',
};
const config = loadConfig({
  ...testEnv,
  PORT: String(port),
  BASE_URL: `http://127.0.0.1:${port}`,
  RENDER_ORIGIN: process.env.E2E_RENDER_ORIGIN ?? `http://localhost:${port}`,
  ...(await databaseEnv('app')),
  ASSETS_DIR: assetsDir,
});

const curio = await createApp({ config, refreshRateLimitMs, skipStartupOrphanSweep: true });
const server = createCurioServer(curio);

// The isolated portable-import destination (Phase 4). A distinct session secret proves the
// two deployments never share viewer sessions, and its database is never the primary one.
const targetConfig = loadConfig({
  ...testEnv,
  PORT: String(targetPort),
  BASE_URL: `http://127.0.0.1:${targetPort}`,
  RENDER_ORIGIN: process.env.E2E_TARGET_RENDER_ORIGIN ?? `http://localhost:${targetPort}`,
  SESSION_SECRET: 'e2e-target-session-secret-e2e-target-32b',
  ...(await databaseEnv('target')),
  ASSETS_DIR: targetAssetsDir,
});
const target = await createApp({ config: targetConfig, refreshRateLimitMs, skipStartupOrphanSweep: true });
const targetServer = createCurioServer(target);
await new Promise<void>((resolve) => targetServer.listen(targetPort, '127.0.0.1', resolve));

// Exercise real inherited CSP in a separate single-host deployment, using the same built SPA.
const fallbackPort = port + 3;
const fallback = await createApp({
  refreshRateLimitMs,
  skipStartupOrphanSweep: true,
  config: loadConfig({
    ...testEnv,
    PORT: String(fallbackPort),
    BASE_URL: 'http://127.0.0.1:' + fallbackPort,
    RENDER_ORIGIN: '',
    SQLITE_PATH: ':memory:',
    ASSETS_DIR: path.join(dataDir, 'e2e-fallback-assets'),
  }),
});
const fallbackServer = createCurioServer(fallback);
await new Promise<void>((resolve) => fallbackServer.listen(fallbackPort, '127.0.0.1', resolve));

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(
    `[e2e] curio listening on ${port} (base=${config.baseUrl} render=${config.renderOrigin ?? 'srcdoc'}, db=${config.databaseUrl ? 'postgres' : 'sqlite'})\n`,
  );
  process.stdout.write(
    `[e2e] portable target listening on ${targetPort} (base=${targetConfig.baseUrl}, db=${targetConfig.databaseUrl ? 'postgres' : 'sqlite'})\n`,
  );
});

const shutdown = async (): Promise<void> => {
  fallbackServer.close();
  await fallback.deps.collab.close();
  await fallback.close();
  targetServer.close();
  await target.deps.collab.close();
  await target.close();
  server.close();
  modelServer.close();
  mcpServer.close();
  await curio.deps.collab.close();
  await curio.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

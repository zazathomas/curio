/**
 * Test harness: boots the real app against SQLite (:memory:) or Postgres when
 * TEST_DATABASE_URL is set, so every suite runs on both dialects (Section 6.4 parity).
 */

import { loadConfig, type AppConfig } from '../src/config.js';
import { createDatabase, runMigrations, type Db } from '../src/db/index.js';
import { Repo } from '../src/db/repo.js';
import { createApp, type CurioApp } from '../src/index.js';
import { createLogger, type Logger } from '../src/logger.js';
import { rm } from 'node:fs/promises';

export const TEST_POSTGRES_URL = process.env.TEST_DATABASE_URL;

export interface HarnessOptions {
  workLimitOverrides?: Parameters<typeof createApp>[0]['workLimitOverrides'];
  env?: Record<string, string | undefined>;
  /** Force a dialect regardless of TEST_DATABASE_URL. */
  dialect?: 'sqlite' | 'postgres';
  /**
   * AUTH-6 test seam: in-process requests have no socket, so plugin tests inject the peer
   * that the identity plugin would otherwise read from the connection.
   */
  peer?: { address: string | null; port: number | null };
  /** Capture structured logs instead of discarding them (privacy assertions). */
  logger?: Logger;
}

export function testEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base = {
    NODE_ENV: 'test',
    BASE_URL: 'http://localhost:3000',
    SQLITE_PATH: ':memory:',
    SESSION_SECRET: 'test-session-secret-test-session-secret-32',
    AUTH_MODE: 'local',
    LOG_LEVEL: 'silent',
    // Content-addressed asset writes need a writable directory in tests; isolate per fork
    // so parallel test files never delete each other's shared blobs.
    ASSETS_DIR: new URL(`../../../.data/test-assets-${process.pid}`, import.meta.url).pathname,
    // Non-SMTP mail (sign-in links included) spools to the local sink: one fresh directory per
    // config so no test reads another's messages. createHarness() removes its own on close().
    EMAIL_SINK_DIR: new URL(
      `../../../.data/test-mail-${process.pid}-${Math.random().toString(36).slice(2, 10)}`,
      import.meta.url,
    ).pathname,
  };
  const merged: Record<string, string | undefined> = { ...base, ...extra };
  // Postgres harnesses opt out of the default SQLite path.
  if (merged.DATABASE_URL) delete merged.SQLITE_PATH;
  return merged as NodeJS.ProcessEnv;
}

export function testConfig(extra: Record<string, string | undefined> = {}): AppConfig {
  return loadConfig(testEnv(extra));
}

function postgresBaseUrl(): string {
  return TEST_POSTGRES_URL ?? 'postgres://curio:curio@localhost:55432/curio_test';
}

/**
 * Postgres schema administration connection, one per worker process. Opening a pool per
 * harness lifecycle (one to `CREATE SCHEMA`, a second to `DROP SCHEMA`) dominated PG test
 * runtime; `allowExitOnIdle` keeps these admin sockets from holding the worker open.
 */
let admin: { promise: Promise<Db>; closed: boolean } | undefined;

function postgresAdmin(): Promise<Db> {
  if (admin?.closed) return Promise.reject(new Error('The Postgres admin connection for this test worker is closed.'));
  admin ??= {
    promise: createDatabase({ databaseUrl: postgresBaseUrl(), allowExitOnIdle: true }).catch((error: unknown) => {
      admin = undefined;
      throw error;
    }),
    closed: false,
  };
  return admin.promise;
}

process.once('beforeExit', () => {
  const current = admin;
  if (!current) return;
  current.closed = true;
  void current.promise.then((db) => db.close()).catch(() => undefined);
});

/**
 * Postgres test isolation: every harness gets its own schema (selected through the
 * connection `search_path`) instead of dropping `public`. Parallel files, leftover pools,
 * and abrupt teardown then cannot pull the schema out from under a running test.
 */
const schemaByDb = new WeakMap<Db, string>();

function uniqueSchema(): string {
  return `curio_t_${process.pid.toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function withSearchPath(url: string, schema: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('options', `-csearch_path=${schema}`);
  return parsed.toString();
}

/** Fresh, empty Postgres schema with no migrations applied. */
export async function createEmptyPostgresDb(): Promise<Db> {
  const baseUrl = postgresBaseUrl();
  const schema = uniqueSchema();
  const adminDb = await postgresAdmin();
  await adminDb.exec(`CREATE SCHEMA ${schema}`);
  const db = await createDatabase({ databaseUrl: withSearchPath(baseUrl, schema) });
  schemaByDb.set(db, schema);
  return db;
}

/** Close a test database and drop the schema it owned (Postgres only). */
export async function closeTestDb(db: Db): Promise<void> {
  const schema = schemaByDb.get(db);
  await db.close();
  if (!schema) return;
  schemaByDb.delete(db);
  const current = admin;
  // A worker that is already shutting down has closed the shared pool; nothing left to drop.
  if (!current || current.closed) return;
  const adminDb = await current.promise;
  await adminDb.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
}

/**
 * Migrated SQLite template, serialized once per worker process. Every harness starts from
 * this snapshot: schema and `_migrations` are identical to a fresh boot, but the 40+ files
 * are not replayed (and not re-read from disk) per test.
 */
let sqliteTemplatePromise: Promise<Buffer> | undefined;

function sqliteTemplate(): Promise<Buffer> {
  sqliteTemplatePromise ??= (async () => {
    const template = await createDatabase({ sqlitePath: ':memory:' });
    try {
      await runMigrations(template);
      if (!template.serialize) throw new Error('SQLite database cannot be serialized for the test template.');
      return template.serialize();
    } finally {
      await template.close();
    }
  })().catch((error: unknown) => {
    sqliteTemplatePromise = undefined;
    throw error;
  });
  return sqliteTemplatePromise;
}

export async function createTestDb(dialect?: 'sqlite' | 'postgres'): Promise<Db> {
  const usePostgres = (dialect ?? (TEST_POSTGRES_URL ? 'postgres' : 'sqlite')) === 'postgres';
  if (usePostgres) {
    const db = await createEmptyPostgresDb();
    await runMigrations(db);
    return db;
  }
  return createDatabase({ sqliteInitialData: await sqliteTemplate() });
}

export interface Harness {
  app: CurioApp['app'];
  curio: CurioApp;
  db: Db;
  repo: Repo;
  config: AppConfig;
  close: () => Promise<void>;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const env = { ...options.env };
  if (options.dialect === 'postgres' || (!options.dialect && TEST_POSTGRES_URL)) {
    env.DATABASE_URL = TEST_POSTGRES_URL ?? 'postgres://curio:curio@localhost:55432/curio_test';
  }
  const config = loadConfig(testEnv(env));
  const db = await createTestDb(options.dialect);
  const curio = await createApp({
    config,
    db,
    logger: options.logger ?? createLogger('silent'),
    workLimitOverrides: options.workLimitOverrides,
    ...(options.peer ? { peerResolver: () => options.peer ?? { address: null, port: null } } : {}),
  });
  return {
    app: curio.app,
    curio,
    db,
    repo: curio.deps.repo,
    config,
    close: async () => {
      // Stop background services (retention sweeps, collab rooms) before the DB goes away.
      await curio.close();
      await closeTestDb(db);
      // Spooled messages can hold magic links: they do not outlive the harness.
      await rm(config.emailSinkDir, { recursive: true, force: true });
    },
  };
}

export async function jsonRequest(
  app: CurioApp['app'],
  path: string,
  init: RequestInit & { headers?: Record<string, string> } = {},
): Promise<{ status: number; body: unknown; headers: Headers; text: string }> {
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === 'string' && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const response = await app.fetch(new Request(`http://localhost:3000${path}`, { ...init, headers }));
  const text = await response.text();
  let body: unknown = text;
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, body, headers: response.headers, text };
}

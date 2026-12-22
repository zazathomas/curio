/**
 * Test harness: boots the real app against SQLite (:memory:) or Postgres when
 * TEST_DATABASE_URL is set, so every suite runs on both dialects (Section 6.4 parity).
 */

import { sql } from 'drizzle-orm';
import { rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { loadConfig, type AppConfig } from '../src/config.js';
import type { ClientMetadataTransport, HostResolver } from '../src/services/clientMetadata.js';
import { createDatabase, runMigrations, type Db } from '../src/db/index.js';
import { Repo } from '../src/db/repo.js';
import { createApp, type CurioApp } from '../src/index.js';
import { createLogger, type Logger } from '../src/logger.js';

export const TEST_POSTGRES_URL = process.env.TEST_DATABASE_URL;
const workerAssetsDir = new URL(`../../../.data/test-assets-${process.pid}`, import.meta.url).pathname;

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
  /** Test seam: CIMD host resolver and transport (real ones by default). */
  clientMetadataResolver?: HostResolver;
  clientMetadataTransport?: ClientMetadataTransport;
  clientMetadataNow?: () => number;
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
    ASSETS_DIR: workerAssetsDir,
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

/**
 * Postgres test isolation: every harness gets its own schema (selected through the
 * connection `search_path`) instead of dropping `public`. Parallel files, leftover pools,
 * and abrupt teardown then cannot pull the schema out from under a running test.
 */
const schemaByDb = new WeakMap<Db, string>();

interface PooledPostgresDb {
  db: Db;
  schema: string;
  /** User tables present after migrations (excluding `_migrations`), sorted. */
  tables: string[];
  /** Non-internal triggers present after migrations, sorted. */
  triggers: string[];
}

const pooledByDb = new WeakMap<Db, PooledPostgresDb>();
const idlePooledDbs: PooledPostgresDb[] = [];
const activePooledDbs = new Set<PooledPostgresDb>();

function uniqueSchema(): string {
  return `curio_t_${process.pid.toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function withSearchPath(url: string, schema: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('options', `-csearch_path=${schema}`);
  return parsed.toString();
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

async function listUserTables(db: Db): Promise<string[]> {
  const rows = await db.all<{ tablename: string }>(
    sql`SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_migrations' ORDER BY tablename`,
  );
  return rows.map((row) => row.tablename);
}

async function listTriggers(db: Db): Promise<string[]> {
  const rows = await db.all<{ tgname: string }>(sql`
    SELECT t.tgname
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND NOT t.tgisinternal
    ORDER BY t.tgname`);
  return rows.map((row) => row.tgname);
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

async function dropSchema(schema: string): Promise<void> {
  const current = admin;
  // A worker that is already shutting down has closed the shared pool; nothing left to drop.
  if (!current || current.closed) return;
  const adminDb = await current.promise;
  await adminDb.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
}

async function hasCrossSchemaReferences(db: Db): Promise<boolean> {
  const row = await db.get<{ present: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1
      FROM pg_constraint con
      JOIN pg_class child ON child.oid = con.conrelid
      JOIN pg_namespace child_ns ON child_ns.oid = child.relnamespace
      JOIN pg_class parent ON parent.oid = con.confrelid
      JOIN pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace
      WHERE con.contype = 'f'
        AND parent_ns.nspname = current_schema()
        AND child_ns.nspname <> current_schema()
    ) AS present`);
  return Boolean(row?.present);
}

async function acquirePooledPostgresDb(): Promise<PooledPostgresDb> {
  const idle = idlePooledDbs.pop();
  if (idle) {
    activePooledDbs.add(idle);
    pooledByDb.set(idle.db, idle);
    return idle;
  }
  const baseUrl = postgresBaseUrl();
  const schema = uniqueSchema();
  const adminDb = await postgresAdmin();
  await adminDb.exec(`CREATE SCHEMA ${schema}`);
  let db: Db | undefined;
  try {
    db = await createDatabase({ databaseUrl: withSearchPath(baseUrl, schema), allowExitOnIdle: true });
    await runMigrations(db);
    const entry: PooledPostgresDb = {
      db,
      schema,
      tables: await listUserTables(db),
      triggers: await listTriggers(db),
    };
    activePooledDbs.add(entry);
    pooledByDb.set(db, entry);
    return entry;
  } catch (error) {
    if (db) await db.close().catch(() => undefined);
    await dropSchema(schema).catch(() => undefined);
    throw error;
  }
}

async function resetPooledPostgresDb(entry: PooledPostgresDb): Promise<void> {
  if (!entry.db.health().ok) throw new Error('Postgres test database is closed.');
  // Tests that alter the schema (extra tables, dropped triggers) must not leak that DDL
  // into the next harness: discard the schema and let the next acquire replay migrations.
  const tables = await listUserTables(entry.db);
  const triggers = await listTriggers(entry.db);
  if (!sameList(tables, entry.tables) || !sameList(triggers, entry.triggers)) {
    throw new Error('Postgres test schema changed outside migrations.');
  }
  // CASCADE walks foreign keys across schemas; never let one harness truncate another's rows.
  if (await hasCrossSchemaReferences(entry.db)) {
    throw new Error('Postgres test schema is referenced by a foreign key from another schema.');
  }
  if (tables.length === 0) return;
  await entry.db.exec(`TRUNCATE ${tables.map(quoteIdent).join(', ')} RESTART IDENTITY CASCADE`);
}

async function releasePooledPostgresDb(entry: PooledPostgresDb): Promise<void> {
  activePooledDbs.delete(entry);
  try {
    await resetPooledPostgresDb(entry);
    idlePooledDbs.push(entry);
  } catch {
    await entry.db.close().catch(() => undefined);
    await dropSchema(entry.schema).catch(() => undefined);
  }
}

/** Fresh, empty Postgres schema with no migrations applied (never pooled). */
export async function createEmptyPostgresDb(): Promise<Db> {
  const baseUrl = postgresBaseUrl();
  const schema = uniqueSchema();
  const adminDb = await postgresAdmin();
  await adminDb.exec(`CREATE SCHEMA ${schema}`);
  const db = await createDatabase({ databaseUrl: withSearchPath(baseUrl, schema) });
  schemaByDb.set(db, schema);
  return db;
}

/** Close a test database and return pooled schemas to the idle pool (or drop unpooled ones). */
export async function closeTestDb(db: Db): Promise<void> {
  const pooled = pooledByDb.get(db);
  if (pooled) {
    pooledByDb.delete(db);
    await releasePooledPostgresDb(pooled);
    return;
  }
  const schema = schemaByDb.get(db);
  await db.close().catch(() => undefined);
  if (!schema) return;
  schemaByDb.delete(db);
  await dropSchema(schema).catch(() => undefined);
}

let workerShutdown: Promise<void> | undefined;

function shutdownWorker(): Promise<void> {
  workerShutdown ??= (async () => {
    const entries = [...activePooledDbs, ...idlePooledDbs.splice(0)];
    activePooledDbs.clear();
    for (const entry of entries) {
      await entry.db.close().catch(() => undefined);
      await dropSchema(entry.schema).catch(() => undefined);
    }
    const current = admin;
    if (!current) return;
    current.closed = true;
    const adminDb = await current.promise.catch(() => undefined);
    if (adminDb) await adminDb.close().catch(() => undefined);
  })();
  return workerShutdown;
}

function cleanupWorkerAssets(): void {
  try {
    rmSync(workerAssetsDir, { recursive: true, force: true });
  } catch {
    /* best effort: the worker is exiting */
  }
}

process.once('beforeExit', () => {
  cleanupWorkerAssets();
  void shutdownWorker();
});
process.once('exit', cleanupWorkerAssets);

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
    return (await acquirePooledPostgresDb()).db;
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
  // Harness DBs are :memory:/templated snapshots that cannot be corrupt at startup; tests
  // exercising the default-on quick_check use createApp directly (sqlite-durability.test.ts).
  if (!('SQLITE_STARTUP_CHECK' in env)) env.SQLITE_STARTUP_CHECK = 'false';
  const config = loadConfig(testEnv(env));
  const db = await createTestDb(options.dialect);
  const curio = await createApp({
    config,
    db,
    logger: options.logger ?? createLogger('silent'),
    workLimitOverrides: options.workLimitOverrides,
    skipMigrations: true,
    skipPostgresBus: true,
    skipStartupOrphanSweep: true,
    ...(options.peer ? { peerResolver: () => options.peer ?? { address: null, port: null } } : {}),
    ...(options.clientMetadataResolver ? { clientMetadataResolver: options.clientMetadataResolver } : {}),
    ...(options.clientMetadataTransport ? { clientMetadataTransport: options.clientMetadataTransport } : {}),
    ...(options.clientMetadataNow ? { clientMetadataNow: options.clientMetadataNow } : {}),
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

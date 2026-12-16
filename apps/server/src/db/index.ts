/**
 * Database factory: one portable interface over SQLite (better-sqlite3) and Postgres 16 (pg).
 *
 * All queries are built with Drizzle's `sql` template (safe parameter binding, dialect-aware
 * escaping) and executed through this adapter, so SQL text lives in one place for both dialects.
 * Timestamps are integer epoch milliseconds everywhere.
 */

import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import Database from 'better-sqlite3';
import pg from 'pg';

export type Dialect = 'sqlite' | 'postgres';

export interface Queryable {
  all<T = Record<string, unknown>>(query: SQL): Promise<T[]>;
  get<T = Record<string, unknown>>(query: SQL): Promise<T | undefined>;
  run(query: SQL): Promise<{ changes: number }>;
  exec(sqlText: string): Promise<void>;
}

export interface DbHealth {
  ok: boolean;
  /** `corrupt` once any statement returned SQLITE_CORRUPT or a check failed; `unsupported` for Postgres checks. */
  reason?: 'corrupt' | 'closed' | undefined;
  detail?: string | undefined;
}

export interface DbBackupResult {
  path: string;
  bytes: number;
  durationMs: number;
}

export interface Db extends Queryable {
  readonly dialect: Dialect;
  transaction<T>(fn: (tx: Queryable) => Promise<T>, options?: { immediate?: boolean }): Promise<T>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
  /**
   * Structural check. SQLite runs `PRAGMA quick_check` (page/btree structure, not index content)
   * and remembers a failure so `/readyz` reports it; Postgres has no equivalent and returns ok.
   */
  integrityCheck(): Promise<DbHealth>;
  /** Cheap, no-I/O view of the last known state (corruption seen on any statement, or closed). */
  health(): DbHealth;
  /**
   * Consistent online copy of the database to `destPath` (SQLite: the backup API, safe while
   * writes continue). Postgres deployments use `pg_dump`; the method rejects there.
   */
  backup(destPath: string): Promise<DbBackupResult>;
  /**
   * Whole-database snapshot as a buffer (SQLite only). Test helpers use it to clone an already
   * migrated in-memory database instead of replaying every migration for each harness.
   */
  serialize?(): Buffer;
}

function toQuery(dialect: PgDialect | SQLiteSyncDialect, query: SQL): { sql: string; params: unknown[] } {
  const built = dialect.sqlToQuery(query);
  return { sql: built.sql, params: built.params as unknown[] };
}

class SqliteDb implements Db {
  readonly dialect = 'sqlite' as const;
  private readonly dialectImpl = new SQLiteSyncDialect();
  private readonly client: Database.Database;
  private mutexChain: Promise<unknown> = Promise.resolve();
  private closed = false;
  private corruptDetail: string | null = null;

  constructor(source: string | Buffer) {
    this.client = new Database(source);
    this.client.pragma('journal_mode = WAL');
    this.client.pragma('foreign_keys = ON');
    this.client.pragma('busy_timeout = 5000');
  }

  /** Remember the first SQLITE_CORRUPT/NOTADB error so readiness can report it without rescanning. */
  private noteError(error: unknown): void {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT_INDEX') {
      this.corruptDetail ??= error instanceof Error ? error.message : String(error);
    }
  }

  private static encode(params: unknown[]): unknown[] {
    return params.map((p) => {
      if (typeof p === 'boolean') return p ? 1 : 0;
      if (p === undefined) return null;
      return p;
    });
  }

  private enqueue<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.mutexChain.then(fn, fn);
    this.mutexChain = next.catch(() => undefined);
    return next.catch((error: unknown) => {
      this.noteError(error);
      throw error;
    });
  }

  private rawAll<T>(query: SQL): T[] {
    const { sql, params } = toQuery(this.dialectImpl, query);
    return this.client.prepare(sql).all(...SqliteDb.encode(params)) as T[];
  }

  private rawGet<T>(query: SQL): T | undefined {
    const { sql, params } = toQuery(this.dialectImpl, query);
    return this.client.prepare(sql).get(...SqliteDb.encode(params)) as T | undefined;
  }

  private rawRun(query: SQL): { changes: number } {
    const { sql, params } = toQuery(this.dialectImpl, query);
    const info = this.client.prepare(sql).run(...SqliteDb.encode(params));
    return { changes: info.changes };
  }

  private rawExec(sqlText: string): void {
    this.client.exec(sqlText);
  }

  all<T>(query: SQL): Promise<T[]> {
    return this.enqueue(() => this.rawAll<T>(query));
  }

  get<T>(query: SQL): Promise<T | undefined> {
    return this.enqueue(() => this.rawGet<T>(query));
  }

  run(query: SQL): Promise<{ changes: number }> {
    return this.enqueue(() => this.rawRun(query));
  }

  exec(sqlText: string): Promise<void> {
    return this.enqueue(() => this.rawExec(sqlText));
  }

  /**
   * Serialized transaction. SQLite has a single writer, and the audit chain requires
   * `BEGIN IMMEDIATE` so no two writers can read the same chain head (AGENTS.md).
   */
  transaction<T>(fn: (tx: Queryable) => Promise<T>, options?: { immediate?: boolean }): Promise<T> {
    return this.enqueue(async () => {
      this.client.exec(options?.immediate === false ? 'BEGIN' : 'BEGIN IMMEDIATE');
      try {
        const result = await fn({
          all: async <R>(q: SQL) => this.rawAll<R>(q),
          get: async <R>(q: SQL) => this.rawGet<R>(q),
          run: async (q: SQL) => this.rawRun(q),
          exec: async (s: string) => this.rawExec(s),
        });
        this.client.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.client.exec('ROLLBACK');
        } catch {
          /* already rolled back */
        }
        throw error;
      }
    });
  }

  async ping(): Promise<boolean> {
    try {
      await this.enqueue(() => {
        this.client.prepare('SELECT 1').get();
      });
      return true;
    } catch {
      return false;
    }
  }

  async integrityCheck(): Promise<DbHealth> {
    if (this.closed) return { ok: false, reason: 'closed' };
    try {
      const rows = await this.enqueue(() => this.client.pragma('quick_check') as Array<Record<string, unknown>>);
      const messages = rows.map((row) => String(Object.values(row)[0] ?? '')).filter((m) => m && m !== 'ok');
      if (messages.length === 0) return { ok: true };
      this.corruptDetail ??= messages.slice(0, 5).join('; ');
      return { ok: false, reason: 'corrupt', detail: this.corruptDetail };
    } catch (error) {
      this.noteError(error);
      const detail = error instanceof Error ? error.message : String(error);
      this.corruptDetail ??= detail;
      return { ok: false, reason: 'corrupt', detail };
    }
  }

  health(): DbHealth {
    if (this.closed) return { ok: false, reason: 'closed' };
    if (this.corruptDetail !== null) return { ok: false, reason: 'corrupt', detail: this.corruptDetail };
    return { ok: true };
  }

  async backup(destPath: string): Promise<DbBackupResult> {
    if (this.closed) throw new Error('Database is closed.');
    const startedAt = Date.now();
    // better-sqlite3's backup API copies pages with the online backup mechanism: consistent, and
    // writers keep going (the copy restarts if the source changes mid-way).
    await this.client.backup(destPath);
    const { stat } = await import('node:fs/promises');
    const info = await stat(destPath);
    return { path: destPath, bytes: info.size, durationMs: Date.now() - startedAt };
  }

  /** Snapshot the database (SQLite's serialization API) so a test template can be cloned. */
  serialize(): Buffer {
    if (this.closed) throw new Error('Database is closed.');
    if (this.client.memory) return this.client.serialize();
    // Fold the WAL into the main file first: a WAL-only page would otherwise be missing from the copy.
    try {
      this.client.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Best effort: serialize still copies committed pages.
    }
    return this.client.serialize();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.mutexChain.catch(() => undefined);
    // Fold the WAL back into the main file so a stopped container leaves one self-contained
    // database on the volume (a WAL straddling an image swap or a bind mount is how pages go missing).
    try {
      this.client.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Best effort: a checkpoint failure must not block shutdown.
    }
    this.client.close();
  }
}

// Return bigint columns (epoch ms, serial ids) as JS numbers rather than strings.
pg.types.setTypeParser(20, (value: string) => Number(value));

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

class PostgresDb implements Db {
  readonly dialect = 'postgres' as const;
  private readonly dialectImpl = new PgDialect();
  private readonly pool: pg.Pool;
  private closedFlag = false;

  async integrityCheck(): Promise<DbHealth> {
    return this.health();
  }

  health(): DbHealth {
    return this.closedFlag ? { ok: false, reason: 'closed' } : { ok: true };
  }

  async backup(): Promise<DbBackupResult> {
    throw new Error('Online backups are only built in for SQLite; use pg_dump or your provider\'s PITR for Postgres.');
  }

  constructor(connectionString: string, options: PostgresPoolOptions = {}) {
    this.pool = new pg.Pool({
      connectionString,
      max: options.poolMax ?? envPositiveInt('PG_POOL_MAX', 20),
      connectionTimeoutMillis: options.connectionTimeoutMillis ?? envPositiveInt('PG_CONNECTION_TIMEOUT_MS', 10_000),
      idleTimeoutMillis: options.idleTimeoutMillis ?? envPositiveInt('PG_IDLE_TIMEOUT_MS', 30_000),
      statement_timeout: options.statementTimeoutMs ?? envPositiveInt('PG_STATEMENT_TIMEOUT_MS', 30_000),
      ...(options.allowExitOnIdle ? { allowExitOnIdle: true } : {}),
    });
    this.pool.on('error', (err) => {
      if (options.onPoolError) {
        options.onPoolError(err);
      } else {
        console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: 'postgres_pool_error', message: err.message }));
      }
    });
  }

  async all<T>(query: SQL): Promise<T[]> {
    const { sql, params } = toQuery(this.dialectImpl, query);
    const result = await this.pool.query(sql, params as never[]);
    return result.rows as T[];
  }

  async get<T>(query: SQL): Promise<T | undefined> {
    const rows = await this.all<T>(query);
    return rows[0];
  }

  async run(query: SQL): Promise<{ changes: number }> {
    const { sql, params } = toQuery(this.dialectImpl, query);
    const result = await this.pool.query(sql, params as never[]);
    return { changes: result.rowCount ?? 0 };
  }

  async exec(sqlText: string): Promise<void> {
    await this.pool.query(sqlText);
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn({
        all: async <R>(q: SQL) => {
          const { sql, params } = toQuery(this.dialectImpl, q);
          const res = await client.query(sql, params as never[]);
          return res.rows as R[];
        },
        get: async <R>(q: SQL) => {
          const { sql, params } = toQuery(this.dialectImpl, q);
          const res = await client.query(sql, params as never[]);
          return res.rows[0] as R | undefined;
        },
        run: async (q: SQL) => {
          const { sql, params } = toQuery(this.dialectImpl, q);
          const res = await client.query(sql, params as never[]);
          return { changes: res.rowCount ?? 0 };
        },
        exec: async (s: string) => {
          await client.query(s);
        },
      });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.closedFlag = true;
    await this.pool.end();
  }
}

export interface PostgresPoolOptions {
  poolMax?: number | undefined;
  connectionTimeoutMillis?: number | undefined;
  idleTimeoutMillis?: number | undefined;
  statementTimeoutMs?: number | undefined;
  onPoolError?: ((err: Error) => void) | undefined;
  /** Do not keep the event loop alive for idle connections (short-lived admin/test pools). */
  allowExitOnIdle?: boolean | undefined;
}

export interface DatabaseOptions extends PostgresPoolOptions {
  sqlitePath?: string | undefined;
  databaseUrl?: string | undefined;
  /** Open a SQLite database from an in-memory snapshot (see `Db.serialize`). */
  sqliteInitialData?: Buffer | undefined;
}

export async function createDatabase(options: DatabaseOptions): Promise<Db> {
  if (options.databaseUrl && (options.sqlitePath || options.sqliteInitialData)) {
    throw new Error(
      'Both DATABASE_URL and SQLITE_PATH are set. Configure exactly one database: DATABASE_URL for Postgres 16, or SQLITE_PATH for SQLite.',
    );
  }
  if (options.databaseUrl) {
    const db = new PostgresDb(options.databaseUrl, options);
    await db.exec('SELECT 1');
    return db;
  }
  if (options.sqliteInitialData) return new SqliteDb(options.sqliteInitialData);
  if (options.sqlitePath) {
    const dir = path.dirname(options.sqlitePath);
    if (dir && dir !== '.' && dir !== ':memory:') {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(dir, { recursive: true });
    }
    return new SqliteDb(options.sqlitePath);
  }
  throw new Error('No database configured. Set DATABASE_URL (Postgres 16) or SQLITE_PATH (SQLite).');
}

const migrationsDir = fileURLToPath(new URL('./migrations', import.meta.url));

interface MigrationSet {
  /** Sorted `*.sql` filenames for the dialect, in apply order. */
  files: string[];
  /** Raw file text keyed by filename (before any dialect-specific rewrite). */
  text: Map<string, string>;
}

/**
 * Migration filenames and SQL text never change during a process, and a test suite boots
 * hundreds of databases: read the directory and files once per dialect.
 */
const migrationCache = new Map<Dialect, Promise<MigrationSet>>();

function migrationsFor(dialect: Dialect): Promise<MigrationSet> {
  const cached = migrationCache.get(dialect);
  if (cached) return cached;
  const pending = (async (): Promise<MigrationSet> => {
    const dir = path.join(migrationsDir, dialect === 'sqlite' ? 'sqlite' : 'pg');
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    const contents = await Promise.all(files.map((file) => readFile(path.join(dir, file), 'utf8')));
    const text = new Map<string, string>();
    files.forEach((file, index) => text.set(file, contents[index] ?? ''));
    return { files, text };
  })();
  migrationCache.set(dialect, pending);
  // A transient read failure must not poison every later boot in this process.
  void pending.catch(() => {
    if (migrationCache.get(dialect) === pending) migrationCache.delete(dialect);
  });
  return pending;
}

/** Single-line `ALTER TABLE t ADD COLUMN c ...;`: the one statement form that is not idempotent. */
const ADD_COLUMN_PATTERN = /^[ \t]*ALTER\s+TABLE\s+"?(\w+)"?\s+ADD\s+COLUMN\s+"?(\w+)"?[^;\n]*;/gim;

/**
 * SQLite has no `ADD COLUMN IF NOT EXISTS`, so a database left between a file's DDL and its
 * `_migrations` row would otherwise fail every restart with `duplicate column name`. Comment
 * out the `ADD COLUMN` statements whose column is already present.
 */
async function withoutExistingColumns(db: Db, text: string): Promise<string> {
  const referenced = new Set<string>();
  for (const match of text.matchAll(ADD_COLUMN_PATTERN)) referenced.add(match[1] ?? '');
  const present = new Map<string, Set<string>>();
  for (const table of referenced) {
    const rows = await db.all<{ name: string }>(sql`SELECT name FROM pragma_table_info(${table})`);
    present.set(table, new Set(rows.map((row) => String(row.name).toLowerCase())));
  }
  return text.replace(ADD_COLUMN_PATTERN, (statement: string, table: string, column: string) =>
    present.get(table)?.has(column.toLowerCase())
      ? `-- skipped: ${table}.${column} already exists`
      : statement,
  );
}

/**
 * Apply pending SQL migrations for the active dialect. Each file is applied together with
 * its `_migrations` row in one transaction, so a crash mid-file can never leave the schema
 * and the bookkeeping out of step. Files are otherwise idempotent; on SQLite, `ADD COLUMN`
 * statements whose column already exists are skipped so a database interrupted by the
 * older runner still starts.
 */
export async function runMigrations(db: Db): Promise<void> {
  const { files, text } = await migrationsFor(db.dialect);

  await db.exec(
    'CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)',
  );
  const applied = await db.all<{ name: string }>(sql`SELECT name FROM _migrations`);
  const done = new Set(applied.map((row) => row.name));

  for (const file of files) {
    if (done.has(file)) continue;
    const raw = text.get(file);
    if (raw === undefined) throw new Error(`Migration file ${file} is missing from the ${db.dialect} migration set.`);
    const body = db.dialect === 'sqlite' ? await withoutExistingColumns(db, raw) : raw;
    await db.transaction(async (tx) => {
      await tx.exec(body);
      await tx.run(sql`INSERT INTO _migrations (name, applied_at) VALUES (${file}, ${Date.now()})`);
    });
  }
}

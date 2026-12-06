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

export interface Db extends Queryable {
  readonly dialect: Dialect;
  transaction<T>(fn: (tx: Queryable) => Promise<T>, options?: { immediate?: boolean }): Promise<T>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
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

  constructor(filename: string) {
    this.client = new Database(filename);
    this.client.pragma('journal_mode = WAL');
    this.client.pragma('foreign_keys = ON');
    this.client.pragma('busy_timeout = 5000');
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
    return next;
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

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.mutexChain.catch(() => undefined);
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

  constructor(connectionString: string, options: PostgresPoolOptions = {}) {
    this.pool = new pg.Pool({
      connectionString,
      max: options.poolMax ?? envPositiveInt('PG_POOL_MAX', 20),
      connectionTimeoutMillis: options.connectionTimeoutMillis ?? envPositiveInt('PG_CONNECTION_TIMEOUT_MS', 10_000),
      idleTimeoutMillis: options.idleTimeoutMillis ?? envPositiveInt('PG_IDLE_TIMEOUT_MS', 30_000),
      statement_timeout: options.statementTimeoutMs ?? envPositiveInt('PG_STATEMENT_TIMEOUT_MS', 30_000),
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
    await this.pool.end();
  }
}

export interface PostgresPoolOptions {
  poolMax?: number | undefined;
  connectionTimeoutMillis?: number | undefined;
  idleTimeoutMillis?: number | undefined;
  statementTimeoutMs?: number | undefined;
  onPoolError?: ((err: Error) => void) | undefined;
}

export interface DatabaseOptions extends PostgresPoolOptions {
  sqlitePath?: string | undefined;
  databaseUrl?: string | undefined;
}

export async function createDatabase(options: DatabaseOptions): Promise<Db> {
  if (options.databaseUrl && options.sqlitePath) {
    throw new Error(
      'Both DATABASE_URL and SQLITE_PATH are set. Configure exactly one database: DATABASE_URL for Postgres 16, or SQLITE_PATH for SQLite.',
    );
  }
  if (options.databaseUrl) {
    const db = new PostgresDb(options.databaseUrl, options);
    await db.exec('SELECT 1');
    return db;
  }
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
  const dialectDir = db.dialect === 'sqlite' ? 'sqlite' : 'pg';
  const dir = path.join(migrationsDir, dialectDir);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();

  await db.exec(
    'CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)',
  );
  const applied = await db.all<{ name: string }>(sql`SELECT name FROM _migrations`);
  const done = new Set(applied.map((row) => row.name));

  for (const file of files) {
    if (done.has(file)) continue;
    const raw = await readFile(path.join(dir, file), 'utf8');
    const text = db.dialect === 'sqlite' ? await withoutExistingColumns(db, raw) : raw;
    await db.transaction(async (tx) => {
      await tx.exec(text);
      await tx.run(sql`INSERT INTO _migrations (name, applied_at) VALUES (${file}, ${Date.now()})`);
    });
  }
}

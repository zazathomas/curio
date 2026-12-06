/**
 * SQLite durability: WAL checkpoint on close, `quick_check` at startup, corruption surfaced by
 * `/readyz`, and the operator online backup (`POST /api/v1/admin/db/backup`).
 */

import { mkdtemp, open, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/db/index.js';
import { loadConfig } from '../src/config.js';
import { createApp, type CurioApp } from '../src/index.js';
import { createLogger } from '../src/logger.js';
import { healthRoutes, ReadinessGate } from '../src/routes/health.js';
import { jsonRequest, testEnv } from './helpers.js';
import { signIn } from './support.js';

const tempDirs: string[] = [];
let curio: CurioApp | undefined;

afterEach(async () => {
  if (curio) {
    await curio.close();
    curio = undefined;
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'curio-sqlite-'));
  tempDirs.push(dir);
  return dir;
}

/** Build a multi-page database and clobber the middle of page 2 so quick_check fails. */
async function writeCorruptDb(file: string): Promise<void> {
  const raw = new Database(file);
  raw.pragma('journal_mode = DELETE');
  raw.exec('CREATE TABLE junk (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  const insert = raw.prepare('INSERT INTO junk (body) VALUES (?)');
  for (let i = 0; i < 2_000; i += 1) insert.run('x'.repeat(200));
  raw.close();
  const pageSize = 4096;
  const handle = await open(file, 'r+');
  try {
    await handle.write(Buffer.alloc(512, 0xff), 0, 512, pageSize + 100);
  } finally {
    await handle.close();
  }
}

describe('SQLite durability', () => {
  it('checkpoints and truncates the WAL on close so the volume holds one self-contained file', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'curio.db');
    const db = await createDatabase({ sqlitePath: file });
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    const filler = 'y'.repeat(100);
    for (let i = 0; i < 500; i += 1) await db.run(sql`INSERT INTO t (v) VALUES (${filler})`);
    const walBefore = await stat(`${file}-wal`);
    expect(walBefore.size).toBeGreaterThan(0);
    expect(db.health()).toEqual({ ok: true });
    expect((await db.integrityCheck()).ok).toBe(true);
    await db.close();
    const walAfter = await stat(`${file}-wal`).catch(() => null);
    expect(walAfter === null || walAfter.size === 0).toBe(true);
    expect(db.health()).toEqual({ ok: false, reason: 'closed' });
    const reopened = new Database(file, { readonly: true });
    expect((reopened.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n).toBe(500);
    reopened.close();
  });

  it('writes a consistent online backup that passes quick_check and contains the rows', async () => {
    const dir = await tempDir();
    const db = await createDatabase({ sqlitePath: path.join(dir, 'curio.db') });
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    await db.exec("INSERT INTO t (v) VALUES ('a'), ('b'), ('c')");
    const dest = path.join(dir, 'backups', 'copy.db');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(path.dirname(dest), { recursive: true });
    const result = await db.backup(dest);
    expect(result.path).toBe(dest);
    expect(result.bytes).toBeGreaterThan(0);
    await db.exec("INSERT INTO t (v) VALUES ('after-backup')");
    await db.close();
    const copy = new Database(dest, { readonly: true });
    expect(copy.pragma('quick_check')).toEqual([{ quick_check: 'ok' }]);
    expect((copy.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n).toBe(3);
    copy.close();
  });

  it('remembers SQLITE_CORRUPT from any statement and reports it on /readyz while ping still succeeds', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'corrupt.db');
    await writeCorruptDb(file);
    const db = await createDatabase({ sqlitePath: file });
    expect(await db.ping()).toBe(true);
    expect(db.health()).toEqual({ ok: true });
    const check = await db.integrityCheck();
    expect(check.ok).toBe(false);
    expect(check.reason).toBe('corrupt');
    expect(db.health().reason).toBe('corrupt');

    const app = healthRoutes({
      repo: { ping: async () => true, dbHealth: () => db.health(), dialect: 'sqlite' } as never,
      config: loadConfig(testEnv()),
      startedAt: Date.now(),
      metrics: () => ({ counters: {}, gauges: {} }),
      admin: { isOperator: () => false },
      readiness: new ReadinessGate(),
    });
    const res = await app.request('http://localhost/readyz');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'unavailable', checks: { database: 'corrupt', dialect: 'sqlite' } });
    await db.close();
  });

  it('refuses to start on a database that fails quick_check, with the repair path in the error', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'corrupt.db');
    await writeCorruptDb(file);
    const config = loadConfig(testEnv({ SQLITE_PATH: file }));
    await expect(createApp({ config, logger: createLogger('silent') })).rejects.toThrow(/quick_check[\s\S]*\.recover[\s\S]*SQLITE_STARTUP_CHECK=false/);
    // The bypass exists for emergencies.
    const bypass = loadConfig(testEnv({ SQLITE_PATH: file, SQLITE_STARTUP_CHECK: 'false' }));
    curio = await createApp({ config: bypass, logger: createLogger('silent') });
    expect(curio.deps.repo.dbHealth().ok).toBe(true);
  });

  it('lets operators trigger and audit an online backup into BACKUP_DIR, never choosing the path themselves', async () => {
    const dir = await tempDir();
    const backupDir = path.join(dir, 'backups');
    const config = loadConfig(
      testEnv({ SQLITE_PATH: path.join(dir, 'curio.db'), BACKUP_DIR: backupDir, OPERATOR_EMAILS: 'ops@example.com' }),
    );
    curio = await createApp({ config, logger: createLogger('silent') });
    const harness = { app: curio.app, repo: curio.deps.repo } as never;
    const operator = await signIn(harness, 'ops@example.com');
    const user = await signIn(harness, 'user@example.com');

    const denied = await jsonRequest(curio.app, '/api/v1/admin/db/backup', {
      method: 'POST',
      headers: { cookie: `curio_session=${user.cookie}`, origin: 'http://localhost:3000' },
    });
    expect(denied.status).toBe(403);

    const res = await jsonRequest(curio.app, '/api/v1/admin/db/backup', {
      method: 'POST',
      headers: { cookie: `curio_session=${operator.cookie}`, origin: 'http://localhost:3000' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as { path: string; bytes: number; duration_ms: number };
    expect(path.dirname(body.path)).toBe(backupDir);
    expect(path.basename(body.path)).toMatch(/^curio-\d{4}-\d{2}-\d{2}T.*\.db$/);
    expect(body.bytes).toBeGreaterThan(0);
    expect(await readdir(backupDir)).toEqual([path.basename(body.path)]);
    const copy = new Database(body.path, { readonly: true });
    expect(copy.pragma('quick_check')).toEqual([{ quick_check: 'ok' }]);
    expect((copy.prepare("SELECT count(*) AS n FROM users WHERE email = 'ops@example.com'").get() as { n: number }).n).toBe(1);
    copy.close();

    const health = await jsonRequest(curio.app, '/api/v1/admin/db/health', {
      headers: { cookie: `curio_session=${operator.cookie}` },
    });
    expect(health.body).toEqual({ dialect: 'sqlite', ok: true, reason: null, detail: null });

    const audit = await curio.deps.repo.listAudit({ action: 'admin.database_backup', limit: 10 });
    expect(audit.length).toBeGreaterThanOrEqual(1);
  });
});

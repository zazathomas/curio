/**
 * Harness performance seams: per-worker Postgres schema pooling and opt-in createApp
 * test switches. Production defaults must stay untouched (migrations, startup checks,
 * orphan inventory, PG LISTEN bus, and the 15 s interactive refresh floor).
 */

import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createDatabase, type Db } from '../src/db/index.js';
import { createApp, type CurioApp } from '../src/index.js';
import { createLogger } from '../src/logger.js';
import { REFRESH_RATE_LIMIT_MS } from '../src/services/refresh.js';
import {
  TEST_POSTGRES_URL,
  closeTestDb,
  createEmptyPostgresDb,
  createHarness,
  createTestDb,
  testConfig,
  testEnv,
  type Harness,
} from './helpers.js';
import { signIn, webRequest } from './support.js';

async function currentSchema(db: Db): Promise<string> {
  const row = await db.get<{ schema: string }>(sql`SELECT current_schema() AS schema`);
  return String(row?.schema);
}

async function triggerNames(db: Db): Promise<string[]> {
  const rows = await db.all<{ tgname: string }>(sql`
    SELECT t.tgname
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND NOT t.tgisinternal
    ORDER BY t.tgname`);
  return rows.map((row) => row.tgname);
}

let curio: CurioApp | undefined;
let harness: Harness | undefined;
let rawDb: Db | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  if (curio) await curio.close();
  curio = undefined;
  if (rawDb) await closeTestDb(rawDb);
  rawDb = undefined;
});

describe.skipIf(!TEST_POSTGRES_URL)('Postgres harness schema pool', () => {
  it('reuses a schema across sequential harnesses, truncates all rows, resets identity, and keeps migrations and triggers', async () => {
    const first = await createTestDb('postgres');
    let schema: string;
    let migrations: string[];
    let triggers: string[];
    try {
      schema = await currentSchema(first);
      expect(schema).toMatch(/^curio_t_/);
      migrations = (await first.all<{ name: string }>(sql`SELECT name FROM _migrations ORDER BY name`)).map(
        (row) => row.name,
      );
      expect(migrations.length).toBeGreaterThan(0);
      triggers = await triggerNames(first);
      expect(triggers).toEqual(expect.arrayContaining(['audit_log_no_delete', 'audit_log_no_update']));

      const now = Date.now();
      await first.run(
        sql`INSERT INTO users (id, email, created_at, is_operator) VALUES ('u-pool', 'pool@example.com', ${now}, ${false})`,
      );
      await first.run(sql`INSERT INTO artifacts (id, slug, owner_id, type, title, capabilities_json, public, agent_share_lock, current_version, created_at, updated_at)
        VALUES ('a-pool', 'pool-doc', 'u-pool', 'text/markdown', 'Pool doc', '[]', ${false}, ${false}, 1, ${now}, ${now})`);
      const inserted = await first.get<{ id: number }>(
        sql`INSERT INTO audit_log (ts, actor_type, action, prev_hash) VALUES (${now}, 'system', 'pool.one', 'hash') RETURNING id`,
      );
      expect(Number(inserted?.id)).toBe(1);
    } finally {
      await closeTestDb(first);
    }

    const second = await createTestDb('postgres');
    try {
      expect(await currentSchema(second)).toBe(schema);
      expect(
        (await second.all<{ name: string }>(sql`SELECT name FROM _migrations ORDER BY name`)).map((row) => row.name),
      ).toEqual(migrations);
      expect(await triggerNames(second)).toEqual(triggers);

      const tables = await second.all<{ tablename: string }>(
        sql`SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_migrations'`,
      );
      expect(tables.length).toBeGreaterThan(0);
      for (const { tablename } of tables) {
        const count = await second.get<{ n: number }>(
          sql.raw(`SELECT COUNT(*)::int AS n FROM "${tablename.replaceAll('"', '""')}"`),
        );
        expect(Number(count?.n), `${tablename} should be empty`).toBe(0);
      }

      const newAudit = await second.get<{ id: number }>(
        sql`INSERT INTO audit_log (ts, actor_type, action, prev_hash) VALUES (${Date.now()}, 'system', 'pool.two', 'hash') RETURNING id`,
      );
      expect(Number(newAudit?.id)).toBe(1);
      await expect(second.run(sql`UPDATE audit_log SET action = 'tampered' WHERE id = 1`)).rejects.toThrow();
      await expect(second.run(sql`DELETE FROM audit_log WHERE id = 1`)).rejects.toThrow();
    } finally {
      await closeTestDb(second);
    }
  });

  it('gives concurrent harnesses distinct schemas', async () => {
    const [a, b] = await Promise.all([createTestDb('postgres'), createTestDb('postgres')]);
    try {
      const [schemaA, schemaB] = await Promise.all([currentSchema(a), currentSchema(b)]);
      expect(schemaA).toMatch(/^curio_t_/);
      expect(schemaB).toMatch(/^curio_t_/);
      expect(schemaA).not.toBe(schemaB);
    } finally {
      await Promise.all([closeTestDb(a), closeTestDb(b)]);
    }
  });

  it('returns an unpooled empty schema from createEmptyPostgresDb', async () => {
    const first = await createEmptyPostgresDb();
    let schema: string;
    try {
      schema = await currentSchema(first);
      expect(schema).toMatch(/^curio_t_/);
      const tables = await first.all<{ tablename: string }>(
        sql`SELECT tablename FROM pg_tables WHERE schemaname = current_schema()`,
      );
      expect(tables).toEqual([]);
    } finally {
      await closeTestDb(first);
    }

    const second = await createEmptyPostgresDb();
    try {
      const nextSchema = await currentSchema(second);
      expect(nextSchema).toMatch(/^curio_t_/);
      expect(nextSchema).not.toBe(schema);
      const tables = await second.all<{ tablename: string }>(
        sql`SELECT tablename FROM pg_tables WHERE schemaname = current_schema()`,
      );
      expect(tables).toEqual([]);
    } finally {
      await closeTestDb(second);
    }
  });

  it('discards a schema whose tables were changed by a test', async () => {
    const first = await createTestDb('postgres');
    const schema = await currentSchema(first);
    await first.exec('CREATE TABLE leaked_table (id INTEGER PRIMARY KEY)');
    await first.exec('INSERT INTO leaked_table (id) VALUES (1)');
    await closeTestDb(first);

    const second = await createTestDb('postgres');
    try {
      expect(await currentSchema(second)).not.toBe(schema);
      const leaked = await second.get<{ present: boolean }>(sql`SELECT to_regclass('leaked_table') IS NOT NULL AS present`);
      expect(leaked?.present).toBe(false);
    } finally {
      await closeTestDb(second);
    }
  });

  it('never cascades a truncate into a referencing schema', async () => {
    const a = await createTestDb('postgres');
    const b = await createTestDb('postgres');
    try {
      const schemaA = await currentSchema(a);
      await a.run(
        sql`INSERT INTO users (id, email, created_at, is_operator) VALUES ('u-cross', 'cross@example.com', ${Date.now()}, ${false})`,
      );
      await b.exec(`CREATE TABLE child_cross (id TEXT PRIMARY KEY, user_id TEXT REFERENCES "${schemaA}".users(id))`);
      await b.run(sql`INSERT INTO child_cross (id, user_id) VALUES ('c1', 'u-cross')`);

      // Closing A sees the cross-schema FK and drops A instead of TRUNCATE ... CASCADE.
      await closeTestDb(a);
      const rows = await b.all<{ id: string }>(sql`SELECT id FROM child_cross`);
      expect(rows.map((row) => row.id)).toEqual(['c1']);
    } finally {
      await closeTestDb(a).catch(() => undefined);
      await closeTestDb(b);
    }
  });
});

describe('createApp test seams default to production behavior', () => {
  it('keeps testEnv production defaults and only createHarness disables SQLite startup check', async () => {
    expect(testConfig().SQLITE_STARTUP_CHECK).toBe(true);
    expect(testEnv().SQLITE_STARTUP_CHECK).toBeUndefined();

    harness = await createHarness();
    expect(harness.config.SQLITE_STARTUP_CHECK).toBe(false);
    await harness.close();
    harness = await createHarness({ env: { SQLITE_STARTUP_CHECK: 'true' } });
    expect(harness.config.SQLITE_STARTUP_CHECK).toBe(true);
  });

  it('runs migrations by default on a supplied unmigrated database', async () => {
    const dialect = TEST_POSTGRES_URL ? 'postgres' : 'sqlite';
    rawDb =
      dialect === 'postgres'
        ? await createEmptyPostgresDb()
        : await createDatabase({ sqlitePath: ':memory:' });
    const config = loadConfig(
      testEnv(dialect === 'postgres' && TEST_POSTGRES_URL ? { DATABASE_URL: TEST_POSTGRES_URL } : {}),
    );
    curio = await createApp({ config, db: rawDb, logger: createLogger('silent') });

    const tables =
      dialect === 'postgres'
        ? await rawDb.all<{ name: string }>(
            sql`SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema()`,
          )
        : await rawDb.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table'`);
    expect(tables.map((row) => row.name)).toContain('audit_log');
    const migrations = await rawDb.all<{ name: string }>(sql`SELECT name FROM _migrations`);
    expect(migrations.length).toBeGreaterThan(0);
  });

  it('enforces REFRESH_RATE_LIMIT_MS by default', async () => {
    harness = await createHarness({
      env: { CAP_CONNECTORS: 'true', CAP_STORAGE: 'true', REFRESH_SCHEDULER_ENABLED: 'false' },
    });
    const now = Date.now();
    await harness.repo.insertConnector({
      id: crypto.randomUUID(),
      name: 'metrics',
      url: 'http://127.0.0.1:9/mcp',
      authKind: 'none',
      authSecretRef: null,
      allowedTools: ['read_metric'],
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
    const owner = await signIn(harness, 'pool-refresh@example.com');
    const created = await webRequest(harness, owner, '/api/v1/artifacts', {
      method: 'POST',
      body: {
        title: 'Rate limited dashboard',
        type: 'text/html',
        content: '<!doctype html><html><body>dashboard</body></html>',
        capabilities: ['connectors'],
        connector_tools: ['metrics/read_metric'],
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const slug = (created.body as { slug: string }).slug;
    const artifact = await harness.repo.findArtifactBySlug(slug);
    await harness.repo.upsertRefreshSchedule({
      artifactId: artifact!.id,
      connectorTool: 'metrics/read_metric',
      args: {},
      targetKind: 'bundle_file',
      targetKey: 'data.json',
      intervalSeconds: 0,
      enabled: true,
      lastRunAt: null,
      lastSuccessAt: null,
      lastStatus: null,
      lastError: null,
      consecutiveFailures: 0,
      nextRunAt: null,
      createdBy: owner.userId,
      updatedAt: now,
    });

    const first = await webRequest(harness, owner, `/api/v1/artifacts/${slug}/refresh/run`, { method: 'POST' });
    expect(first.status).not.toBe(429);
    const second = await webRequest(harness, owner, `/api/v1/artifacts/${slug}/refresh/run`, { method: 'POST' });
    expect(second.status).toBe(429);
    const body = second.body as { error: string; message: string };
    expect(body.error).toBe('rate_limited');
    expect(body.message).toContain(`${Math.round(REFRESH_RATE_LIMIT_MS / 1000)} seconds`);
  });
});

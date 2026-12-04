/**
 * AD-3 on Postgres 16: the runtime role can only append to the hash-chained audit log.
 *
 * The test applies `docker/postgres/init/05-curio-app-role.sql` (with its `public` schema
 * swapped for the isolated test schema) before migrations run, so it exercises the real
 * deployment SQL: default privileges give the app role ordinary DML, and
 * `0015_audit_role_privileges.sql` narrows `audit_log` to INSERT + SELECT.
 *
 * Runs only when TEST_DATABASE_URL is set (CI's Postgres job).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations, type Db } from '../src/db/index.js';
import { closeTestDb, createEmptyPostgresDb } from './helpers.js';

const APP_ROLE = 'curio_app';
const initSqlPath = fileURLToPath(
  new URL('../../../docker/postgres/init/05-curio-app-role.sql', import.meta.url),
);

let db: Db | undefined;
afterEach(async () => {
  if (db) await closeTestDb(db);
  db = undefined;
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('audit log privileges for the runtime role (AD-3)', () => {
  it('grants INSERT/SELECT on audit_log and denies UPDATE/DELETE', async () => {
    db = await createEmptyPostgresDb();
    const schema = await db.get<{ current_schema: string }>(sql`SELECT current_schema() AS current_schema`);
    const schemaName = String(schema?.current_schema);
    expect(schemaName).toMatch(/^curio_t_/);

    // Role creation is cluster-wide; it is shared by every run of this suite.
    await db.exec(`DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
    CREATE ROLE ${APP_ROLE} LOGIN PASSWORD 'curio_app';
  END IF;
END
$$;`);

    // Deployment SQL, scoped to the isolated schema instead of `public`.
    const initSql = readFileSync(initSqlPath, 'utf8');
    await db.exec(initSql.replaceAll('SCHEMA public', `SCHEMA ${schemaName}`));

    // Migrations run as the owner role; 0015 narrows audit_log for the app role.
    await runMigrations(db);

    const privileges = await db.all<{ table_name: string; privilege_type: string }>(
      sql`SELECT table_name, privilege_type
          FROM information_schema.role_table_grants
          WHERE grantee = ${APP_ROLE}
            AND table_schema = ${schemaName}
            AND table_name IN ('audit_log', 'artifacts')
          ORDER BY table_name, privilege_type`,
    );
    const auditPrivileges = privileges
      .filter((row) => row.table_name === 'audit_log')
      .map((row) => row.privilege_type.toUpperCase())
      .sort();
    // INSERT + SELECT only (plus the implicit REFERENCES/TRIGGER grants Postgres reports
    // for tables; UPDATE/DELETE/TRUNCATE must never appear).
    expect(auditPrivileges).toContain('INSERT');
    expect(auditPrivileges).toContain('SELECT');
    expect(auditPrivileges).not.toContain('UPDATE');
    expect(auditPrivileges).not.toContain('DELETE');
    expect(auditPrivileges).not.toContain('TRUNCATE');

    // Ordinary artifact tables stay writable for the runtime role.
    const artifactPrivileges = privileges
      .filter((row) => row.table_name === 'artifacts')
      .map((row) => row.privilege_type.toUpperCase());
    expect(artifactPrivileges).toEqual(expect.arrayContaining(['INSERT', 'SELECT', 'UPDATE', 'DELETE']));

    // Enforcement, not just metadata: the app role can append…
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${APP_ROLE}`);
      await tx.run(
        sql`INSERT INTO audit_log (ts, actor_type, action, prev_hash)
            VALUES (${Date.now()}, 'system', 'test.append_only', 'test-hash')`,
      );
      const rows = await tx.all<{ action: string }>(sql`SELECT action FROM audit_log`);
      expect(rows.map((row) => row.action)).toContain('test.append_only');
    });

    // …but cannot rewrite or delete history.
    await expect(
      db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${APP_ROLE}`);
        await tx.run(sql`UPDATE audit_log SET action = 'tampered'`);
      }),
    ).rejects.toThrow(/permission denied|append-only/i);
    await expect(
      db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${APP_ROLE}`);
        await tx.run(sql`DELETE FROM audit_log`);
      }),
    ).rejects.toThrow(/permission denied|append-only/i);

    const remaining = await db.all<{ action: string }>(sql`SELECT action FROM audit_log`);
    expect(remaining.map((row) => row.action)).toEqual(['test.append_only']);
  });
});

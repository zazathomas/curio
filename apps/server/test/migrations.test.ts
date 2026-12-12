/**
 * Phase 2 migrations must apply cleanly over a populated Phase 1 database (PHASE-2-PLAN §4).
 * Runs against both dialects when TEST_DATABASE_URL is set.
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase, runMigrations, type Db } from '../src/db/index.js';
import { TEST_POSTGRES_URL, closeTestDb, createEmptyPostgresDb } from './helpers.js';

const migrationsDir = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

let db: Db | undefined;
afterEach(async () => {
  if (db) await closeTestDb(db);
  db = undefined;
});

async function dialectDbs(): Promise<{ dialect: 'sqlite' | 'postgres'; db: Db } | null> {
  if (process.env.TEST_DATABASE_URL ?? TEST_POSTGRES_URL) {
    // A dedicated empty schema, so only 0001 is applied by the test itself.
    return { dialect: 'postgres', db: await createEmptyPostgresDb() };
  }
  const sqliteDb = await createDatabase({ sqlitePath: ':memory:' });
  return { dialect: 'sqlite', db: sqliteDb };
}

describe('additive Phase 3 migrations', () => {
  it('adds the Phase 3 tables and columns over a populated Phase 2 database', async () => {
    const created = await dialectDbs();
    if (!created) return;
    db = created.db;
    const { dialect } = created;

    // Simulate a Phase 1 + Phase 2 install: every migration up to 0007 is applied.
    const phase2 = [
      '0001_init.sql',
      '0002_m9_folders_stars_tags.sql',
      '0003_m10_storage.sql',
      '0004_m11_collab.sql',
      '0005_m12_comments_pending.sql',
      '0006_m13_assets.sql',
      '0007_m14_oauth.sql',
    ];
    for (const file of phase2) await db.exec(migrationTextSync(dialect, file));
    await db.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
    for (const file of phase2) {
      await db.run(sql`INSERT INTO _migrations (name, applied_at) VALUES (${file}, ${Date.now()})`);
    }

    const now = Date.now();
    await db.run(sql`INSERT INTO users (id, email, created_at, is_operator) VALUES ('u3', 'phase2@example.com', ${now}, ${true})`);
    await db.run(sql`INSERT INTO artifacts (id, slug, owner_id, type, title, capabilities_json, public, agent_share_lock, current_version, created_at, updated_at)
      VALUES ('a3', 'phase2-doc', 'u3', 'text/markdown', 'Phase 2 doc', '["downloads"]', ${true}, ${false}, 1, ${now}, ${now})`);
    await db.run(sql`INSERT INTO artifact_versions (id, artifact_id, version, title, type, content, content_sha256, byte_size, capabilities_json, created_via, created_at)
      VALUES ('v3', 'a3', 1, 'Phase 2 doc', 'text/markdown', '# phase 2', 'cafebabe', 9, '["downloads"]', 'web', ${now})`);
    await db.run(sql`INSERT INTO grants (id, artifact_id, principal_kind, principal, role, status, invited_at)
      VALUES ('g3', 'a3', 'email', 'reader@example.com', 'viewer', 'active', ${now})`);

    await runMigrations(db);

    // Phase 1 + 2 rows survive untouched.
    const artifact = await db.get<Record<string, unknown>>(sql`SELECT * FROM artifacts WHERE id = 'a3'`);
    expect(String(artifact?.slug)).toBe('phase2-doc');
    expect(Number(artifact?.current_version)).toBe(1);
    // Phase 3 columns land with safe defaults.
    expect(Number(artifact?.legal_hold ?? 0)).toBe(0);
    expect(artifact?.legal_hold_reason).toBeNull();
    expect(Number(artifact?.embed_enabled ?? 0)).toBe(0);
    expect(String(artifact?.connector_tools_json)).toBe('[]');
    expect(String((await db.get<Record<string, unknown>>(sql`SELECT * FROM artifact_versions WHERE id = 'v3'`))?.content_sha256)).toBe('cafebabe');

    // Phase 3 tables exist and accept rows that reference surviving users/artifacts.
    await db.run(sql`INSERT INTO external_identities (provider, external_id, user_id, email, updated_at)
      VALUES ('tailscale', '42', 'u3', 'phase2@example.com', ${now})`);
    await db.run(sql`INSERT INTO ai_usage_daily (user_id, day_utc, tokens_used, updated_at) VALUES ('u3', '2025-01-01', 10, ${now})`);
    await db.run(sql`INSERT INTO connectors (id, name, url, auth_kind, allowed_tools_json, enabled, created_at, updated_at)
      VALUES ('c3', 'github', 'https://mcp.example.com/mcp', 'none', '["search"]', ${true}, ${now}, ${now})`);
    await db.run(sql`INSERT INTO groups (id, name, external_id, source, created_at, updated_at)
      VALUES ('gr3', 'engineering', 'ext-1', 'scim', ${now}, ${now})`);
    await db.run(sql`INSERT INTO group_members (group_id, user_id, added_at) VALUES ('gr3', 'u3', ${now})`);
    await db.run(sql`INSERT INTO scim_tokens (id, name, prefix, token_hash, created_by, created_at)
      VALUES ('st3', 'idp', 'scim_abc', 'hash3', 'u3', ${now})`);

    // Re-running migrations is still a no-op.
    await runMigrations(db);
    const applied = await db.all<{ name: string }>(sql`SELECT name FROM _migrations ORDER BY name ASC`);
    expect(applied.map((row) => row.name)).toEqual(
      readdirSync(path.join(migrationsDir, dialect === 'sqlite' ? 'sqlite' : 'pg'))
        .filter((file) => file.endsWith('.sql'))
        .sort(),
    );
  });
});

describe('additive Phase 2 migrations', () => {
  it('upgrades a populated Phase 1 database without losing rows', async () => {
    const created = await dialectDbs();
    if (!created) return;
    db = created.db;
    const { dialect } = created;

    // Simulate a Phase 1 install: only 0001 has been applied.
    await db.exec(migrationTextSync(dialect, '0001_init.sql'));
    await db.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
    await db.run(sql`INSERT INTO _migrations (name, applied_at) VALUES ('0001_init.sql', ${Date.now()})`);

    const now = Date.now();
    await db.run(sql`INSERT INTO users (id, email, created_at, is_operator) VALUES ('u1', 'legacy@example.com', ${now}, ${false})`);
    await db.run(sql`INSERT INTO artifacts (id, slug, owner_id, type, title, capabilities_json, public, agent_share_lock, current_version, created_at, updated_at)
      VALUES ('a1', 'legacy-doc', 'u1', 'text/markdown', 'Legacy', '[]', ${false}, ${false}, 1, ${now}, ${now})`);
    await db.run(sql`INSERT INTO artifact_versions (id, artifact_id, version, title, type, content, content_sha256, byte_size, capabilities_json, created_via, created_at)
      VALUES ('v1', 'a1', 1, 'Legacy', 'text/markdown', '# legacy', 'deadbeef', 8, '[]', 'web', ${now})`);
    await db.run(sql`INSERT INTO grants (id, artifact_id, principal_kind, principal, role, status, invited_at)
      VALUES ('g1', 'a1', 'email', 'reader@example.com', 'viewer', 'active', ${now})`);

    await runMigrations(db);

    // Every migration file is recorded exactly once, in filename order.
    const applied = await db.all<{ name: string }>(sql`SELECT name FROM _migrations ORDER BY name ASC`);
    const expected = readdirSync(
      path.join(migrationsDir, dialect === 'sqlite' ? 'sqlite' : 'pg'),
    )
      .filter((file) => file.endsWith('.sql'))
      .sort();
    expect(applied.map((row) => row.name)).toEqual(expected);
    expect(expected).toContain('0002_m9_folders_stars_tags.sql');

    // Phase 1 data survives and the new columns carry safe defaults.
    const artifact = await db.get<Record<string, unknown>>(sql`SELECT * FROM artifacts WHERE id = 'a1'`);
    expect(String(artifact?.slug)).toBe('legacy-doc');
    expect(artifact?.folder_id).toBeNull();
    expect(Number(artifact?.forking_disabled ?? 0)).toBe(0);

    // New Phase 2 tables exist and accept rows that reference Phase 1 rows.
    await db.run(sql`INSERT INTO folders (id, name, parent_id, owner_id, created_at) VALUES ('f1', 'Legacy folder', NULL, 'u1', ${now})`);
    await db.run(sql`INSERT INTO folder_grants (id, folder_id, principal_kind, principal, role, status, invited_at)
      VALUES ('fg1', 'f1', 'email', 'reader@example.com', 'viewer', 'active', ${now})`);
    await db.run(sql`INSERT INTO artifact_stars (user_id, artifact_id, created_at) VALUES ('u1', 'a1', ${now})`);
    await db.run(sql`INSERT INTO artifact_tags (artifact_id, tag, created_at) VALUES ('a1', 'legacy', ${now})`);
    await db.run(sql`UPDATE artifacts SET folder_id = 'f1' WHERE id = 'a1'`);

    const version = await db.get<Record<string, unknown>>(sql`SELECT * FROM artifact_versions WHERE id = 'v1'`);
    expect(String(version?.content_sha256)).toBe('deadbeef');
    const grant = await db.get<Record<string, unknown>>(sql`SELECT * FROM grants WHERE id = 'g1'`);
    expect(String(grant?.principal)).toBe('reader@example.com');

    // Re-running migrations is a no-op (idempotent runner).
    await runMigrations(db);
    const stillApplied = await db.all<{ name: string }>(sql`SELECT name FROM _migrations`);
    expect(stillApplied).toHaveLength(expected.length);
  });
});

describe('additive Phase 4 migrations (0016-0019)', () => {
  it('adds the Phase 4 tables and columns over a populated Phase 3 database', async () => {
    const created = await dialectDbs();
    if (!created) return;
    db = created.db;
    const { dialect } = created;

    // Simulate a Phase 3 install: every migration up to 0015 has been applied.
    const phase3 = [
      '0001_init.sql',
      '0002_m9_folders_stars_tags.sql',
      '0003_m10_storage.sql',
      '0004_m11_collab.sql',
      '0005_m12_comments_pending.sql',
      '0006_m13_assets.sql',
      '0007_m14_oauth.sql',
      '0008_m16_external_identities.sql',
      '0009_m17_ai_usage.sql',
      '0010_m18_connectors.sql',
      '0011_m19_groups.sql',
      '0012_m20_legal_hold.sql',
      '0013_m21_embed.sql',
      '0014_m24_preferences.sql',
      // 0015 is Postgres-only (runtime role privileges for the audit log).
      ...(dialect === 'postgres' ? ['0015_audit_role_privileges.sql'] : []),
    ];
    for (const file of phase3) await db.exec(migrationTextSync(dialect, file));
    await db.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
    for (const file of phase3) {
      await db.run(sql`INSERT INTO _migrations (name, applied_at) VALUES (${file}, ${Date.now()})`);
    }

    const now = Date.now();
    await db.run(sql`INSERT INTO users (id, email, created_at, is_operator) VALUES ('u4', 'phase3@example.com', ${now}, ${true})`);
    await db.run(sql`INSERT INTO artifacts (id, slug, owner_id, type, title, capabilities_json, public, agent_share_lock, current_version, created_at, updated_at)
      VALUES ('a4', 'phase3-doc', 'u4', 'text/markdown', 'Phase 3 doc', '[]', ${false}, ${false}, 2, ${now}, ${now})`);
    await db.run(sql`INSERT INTO artifact_versions (id, artifact_id, version, title, type, content, content_sha256, byte_size, capabilities_json, created_via, created_at)
      VALUES ('v4', 'a4', 2, 'Phase 3 doc', 'text/markdown', '# phase 3 v2', 'feedface', 13, '[]', 'web', ${now})`);
    await db.run(sql`INSERT INTO comments (id, artifact_id, version, author_id, author_via, body, created_at)
      VALUES ('cm4', 'a4', 2, 'u4', 'web', 'keep me', ${now})`);
    await db.run(sql`INSERT INTO grants (id, artifact_id, principal_kind, principal, role, status, invited_at, expires_at)
      VALUES ('g4', 'a4', 'email', 'reader@example.com', 'viewer', 'active', ${now}, ${now + 86_400_000})`);

    await runMigrations(db);

    // Phase 1-3 rows survive untouched, including the JIT deadline on the grant.
    const artifact = await db.get<Record<string, unknown>>(sql`SELECT * FROM artifacts WHERE id = 'a4'`);
    expect(String(artifact?.slug)).toBe('phase3-doc');
    expect(Number(artifact?.current_version)).toBe(2);
    expect(Number(artifact?.agent_proposal_lock ?? 0)).toBe(0);
    expect(Number(artifact?.is_template ?? 0)).toBe(0);
    expect(artifact?.template_category ?? null).toBeNull();
    const grant = await db.get<Record<string, unknown>>(sql`SELECT * FROM grants WHERE id = 'g4'`);
    expect(Number(grant?.expires_at)).toBe(now + 86_400_000);
    expect(String((await db.get<Record<string, unknown>>(sql`SELECT * FROM comments WHERE id = 'cm4'`))?.body)).toBe('keep me');

    // Every Phase 4 table exists and accepts rows that reference surviving rows.
    await db.run(sql`INSERT INTO edit_proposals (id, artifact_id, base_version, title, content, content_sha256, byte_size, status, author_id, author_via, created_at)
      VALUES ('p4', 'a4', 2, 'Proposal', '# proposed', 'abcd', 10, 'open', 'u4', 'web', ${now})`);
    await db.run(sql`INSERT INTO comment_reactions (comment_id, user_id, emoji, created_at) VALUES ('cm4', 'u4', '👍', ${now})`);
    await db.run(sql`INSERT INTO comment_mentions (comment_id, principal_kind, principal) VALUES ('cm4', 'email', 'reader@example.com')`);
    await db.run(sql`INSERT INTO artifact_links (source_artifact_id, target_slug, created_at) VALUES ('a4', 'phase3-doc', ${now})`);
    await db.run(sql`INSERT INTO artifact_refresh_schedules (artifact_id, connector_tool, args_json, target_kind, target_key, interval_seconds, enabled, updated_at)
      VALUES ('a4', 'github/search_issues', '{}', 'bundle_file', 'data.json', 300, ${true}, ${now})`);

    const proposals = await db.all<{ id: string }>(sql`SELECT id FROM edit_proposals`);
    expect(proposals.map((row) => row.id)).toEqual(['p4']);

    // Re-running migrations is still a no-op and records every Phase 4 file exactly once.
    await runMigrations(db);
    const applied = await db.all<{ name: string }>(sql`SELECT name FROM _migrations ORDER BY name ASC`);
    expect(applied.map((row) => row.name)).toEqual(
      readdirSync(path.join(migrationsDir, dialect === 'sqlite' ? 'sqlite' : 'pg'))
        .filter((file) => file.endsWith('.sql'))
        .sort(),
    );
    for (const file of ['0016_m24_proposals.sql', '0017_m25_reactions_mentions.sql', '0018_m27_templates_backlinks.sql', '0019_m28_refresh.sql']) {
      expect(applied.map((row) => row.name)).toContain(file);
    }
  });
});

it('adds content-free idempotency records keyed per principal, operation and key', async () => {
  const created = await dialectDbs();
  if (!created) return;
  db = created.db;
  await runMigrations(db);
  const now = Date.now();
  await db.run(sql`INSERT INTO users (id, email, created_at, is_operator) VALUES ('idem-user', 'idem@example.com', ${now}, ${false})`);
  const insert = () => db!.run(sql`INSERT INTO idempotency_records
    (principal_id, operation, idempotency_key, input_hash, target, reference_json, created_at, expires_at)
    VALUES ('idem-user', 'artifact.create', 'retry-key', 'hash', NULL, '{"slug":"doc"}', ${now}, ${now + 86_400_000})`);
  await insert();
  await expect(insert()).rejects.toBeTruthy();
  const rows = await db.all<Record<string, unknown>>(sql`SELECT * FROM idempotency_records`);
  expect(rows).toHaveLength(1);
  expect(String(rows[0]?.reference_json)).toBe('{"slug":"doc"}');
  // A distinct principal or operation may reuse the same caller key.
  await db.run(sql`INSERT INTO users (id, email, created_at, is_operator) VALUES ('idem-user-2', 'idem2@example.com', ${now}, ${false})`);
  await db.run(sql`INSERT INTO idempotency_records
    (principal_id, operation, idempotency_key, input_hash, target, reference_json, created_at, expires_at)
    VALUES ('idem-user-2', 'artifact.create', 'retry-key', 'hash', NULL, '{}', ${now}, ${now + 86_400_000})`);
  await db.run(sql`INSERT INTO idempotency_records
    (principal_id, operation, idempotency_key, input_hash, target, reference_json, created_at, expires_at)
    VALUES ('idem-user', 'artifact.fork', 'retry-key', 'hash', 'source', '{}', ${now}, ${now + 86_400_000})`);
  expect(await db.all(sql`SELECT * FROM idempotency_records`)).toHaveLength(3);
});

it('backfills last_success_at only when the legacy attempt proves a success', async () => {
  const created = await dialectDbs();
  if (!created) return;
  db = created.db;
  // The only legacy columns the additive migration reads.
  await db.exec('CREATE TABLE artifact_refresh_schedules (artifact_id TEXT PRIMARY KEY, last_run_at BIGINT, last_status TEXT)');
  await db.exec("INSERT INTO artifact_refresh_schedules VALUES ('a', 123, 'ok'), ('b', 456, 'error'), ('c', NULL, NULL)");
  await db.exec(migrationTextSync(created.dialect, '0036_refresh_last_success.sql'));
  const rows = await db.all<{ last_success_at: number | string | null }>(sql`SELECT last_success_at FROM artifact_refresh_schedules ORDER BY artifact_id`);
  expect(rows.map(row => row.last_success_at === null ? null : Number(row.last_success_at))).toEqual([123, null, null]);
});

/** Read one migration file synchronously so the test can apply Phase 1 selectively. */
function migrationTextSync(dialect: 'sqlite' | 'postgres', file: string): string {
  const dir = path.join(migrationsDir, dialect === 'sqlite' ? 'sqlite' : 'pg');
  return readFileSync(path.join(dir, file), 'utf8');
}

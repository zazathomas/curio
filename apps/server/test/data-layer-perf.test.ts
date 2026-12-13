/**
 * Regression suite for the data-layer audit fixes: full-range audit export, atomic and
 * crash-tolerant migrations, hot indexes, batched group/comment/mention/activity queries,
 * cursor-paginated comments, normalized email lookups, and the single-version metadata
 * projection that keeps metadata-only reads from loading version payloads.
 */

import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../src/context.js';
import { createDatabase, runMigrations, type Db } from '../src/db/index.js';
import { MAX_VERSION_REF_LOOKUP } from '../src/db/repo.js';
import type { Comment, User } from '../src/db/types.js';
import { silentLogger } from '../src/logger.js';
import { exportAuditJsonl, hashRow, recordAudit } from '../src/services/audit.js';
import { ActivityService } from '../src/services/activity.js';
import { GroupService } from '../src/services/groups.js';
import { mentionTargets } from '../src/services/mentions.js';
import { loadVersion, loadVersionMetadata } from '../src/services/sharing.js';
import {
  createHarness,
  closeTestDb,
  createEmptyPostgresDb,
  jsonRequest,
  type Harness,
} from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';

const migrationsDir = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

let harness: Harness | undefined;
let bareDb: Db | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (harness) await harness.close();
  harness = undefined;
  if (bareDb) await closeTestDb(bareDb);
  bareDb = undefined;
});

/** Fresh database with no migrations applied: SQLite in memory, or an empty Postgres schema. */
async function freshDb(): Promise<{ dialect: 'sqlite' | 'postgres'; db: Db }> {
  const db = process.env.TEST_DATABASE_URL ? await createEmptyPostgresDb() : await createDatabase({ sqlitePath: ':memory:' });
  bareDb = db;
  return { dialect: db.dialect, db };
}

function migrationFiles(dialect: 'sqlite' | 'postgres'): string[] {
  // Migration folders are named after the driver prefix (`sqlite/`, `pg/`), not the dialect.
  return readdirSync(path.join(migrationsDir, dialect === 'postgres' ? 'pg' : 'sqlite'))
    .filter((file) => file.endsWith('.sql'))
    .sort();
}

async function tableExists(db: Db, table: string): Promise<boolean> {
  const rows =
    db.dialect === 'sqlite'
      ? await db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${table}`)
      : await db.all<{ table_name: string }>(
          sql`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ${table}`,
        );
  return rows.length > 0;
}

async function indexNames(db: Db): Promise<Set<string>> {
  const rows =
    db.dialect === 'sqlite'
      ? await db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'index'`)
      : await db.all<{ name: string }>(sql`SELECT indexname AS name FROM pg_indexes`);
  return new Set(rows.map((row) => row.name));
}

/** Count every statement the adapter executes, standalone or inside a transaction. */
function queryCounter(db: Db): { count: () => number; reset: () => void } {
  // The Postgres adapter implements `get()` on top of `all()`, so counting both would double
  // count single-row reads there; SQLite's `get()` is its own statement.
  const spies =
    db.dialect === 'postgres'
      ? [vi.spyOn(db, 'all'), vi.spyOn(db, 'run')]
      : [vi.spyOn(db, 'all'), vi.spyOn(db, 'get'), vi.spyOn(db, 'run')];
  return {
    count: () => spies.reduce((total, spy) => total + spy.mock.calls.length, 0),
    reset: () => spies.forEach((spy) => spy.mockClear()),
  };
}

/** Browser-session actor for direct service calls, with the user row operators need. */
async function webActor(harness: Harness, session: Session): Promise<Actor> {
  return {
    kind: 'human',
    userId: session.userId,
    email: session.email,
    user: (await harness.repo.findUserById(session.userId)) ?? null,
    scopes: [],
    artifactScope: null,
    tokenId: null,
    tokenName: null,
    sessionId: null,
    clientSessionId: null,
    clientName: 'web',
    via: 'web',
    authSource: 'session',
    ip: null,
    userAgent: null,
  };
}

async function insertGroup(harness: Harness, name: string, members: User[]): Promise<string> {
  const id = crypto.randomUUID();
  await harness.repo.insertGroup({
    id,
    name,
    externalId: null,
    source: 'local',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  for (const member of members) {
    await harness.repo.addGroupMember({ groupId: id, userId: member.id, addedAt: Date.now() });
  }
  return id;
}

function seedComment(index: number, artifactId: string, authorId: string, parentId: string | null = null): Comment {
  return {
    id: `comment-${index}`,
    artifactId,
    anchorKind: null,
    anchorJson: null,
    version: 1,
    authorId,
    authorVia: 'web',
    agentName: null,
    parentId,
    body: `Comment ${index}`,
    sentToAgent: false,
    createdAt: 1_000 + index,
    resolvedAt: null,
  };
}

describe('audit JSONL export (AD-3)', () => {
  it('exports every row in the filtered range, oldest first, across ascending id pages', async () => {
    harness = await createHarness();
    for (let i = 0; i < 250; i += 1) {
      await recordAudit(harness.repo, { ts: 1_000 + i, actorType: 'system', action: 'export.step' });
    }
    // A later row outside the filter proves the filtered head is not the global head.
    await recordAudit(harness.repo, { ts: 2_000, actorType: 'system', action: 'export.tail' });
    const total = await harness.repo.countAudit();

    // No filter: the whole chain, not the 100-row default page of `listAudit`.
    const exported = await exportAuditJsonl(harness.repo);
    expect(exported.rows).toBe(total);
    const lines = exported.jsonl.split('\n');
    expect(lines).toHaveLength(total);
    const ids = lines.map((line) => (JSON.parse(line) as { id: number }).id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(exported.chainHead).toBe(hashRow((await harness.repo.latestAudit())!));

    // A filter narrows the range; `limit` never truncates an export.
    const newest = (await harness.repo.listAudit({ action: 'export.step', limit: 1 }))[0]!;
    const filtered = await exportAuditJsonl(harness.repo, { action: 'export.step', limit: 5 });
    expect(filtered.rows).toBe(250);
    expect(filtered.chainHead).toBe(hashRow(newest));
    expect(filtered.chainHead).not.toBe(exported.chainHead);

    // Page boundaries: an exact multiple (10 x 25) needs one empty page to stop, and a
    // non-multiple (36 x 7) stops on the short page. Both reproduce the same export.
    const exact = await exportAuditJsonl(harness.repo, { action: 'export.step' }, 25);
    const odd = await exportAuditJsonl(harness.repo, { action: 'export.step' }, 7);
    expect(exact).toEqual(filtered);
    expect(odd).toEqual(filtered);
    expect(await exportAuditJsonl(harness.repo, { action: 'never.recorded' })).toEqual({
      jsonl: '',
      chainHead: '0'.repeat(64),
      rows: 0,
    });
  });

  it('serves the complete export through the operator endpoint', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'export-ops@example.com' } });
    const ops = await signIn(harness, 'export-ops@example.com');
    for (let i = 0; i < 180; i += 1) {
      await recordAudit(harness.repo, { ts: 5_000 + i, actorType: 'system', action: 'export.http' });
    }
    const res = await jsonRequest(harness.app, '/api/v1/admin/audit/export?action=export.http', {
      headers: { cookie: `curio_session=${ops.cookie}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/x-ndjson');
    const lines = res.text.split('\n');
    expect(lines).toHaveLength(180);
    expect((JSON.parse(lines[0]!) as { action: string }).action).toBe('export.http');
    expect(res.headers.get('x-curio-chain-head')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('AdminService.audit hydrates actor emails for the whole page with one query', async () => {
    harness = await createHarness();
    const operator = await signIn(harness, 'audit-admin@example.com');
    await harness.repo.setUserOperator(operator.userId, true);
    for (let i = 0; i < 5; i += 1) {
      await recordAudit(harness.repo, {
        ts: 9_000 + i,
        actorType: 'human',
        actorId: i % 2 === 0 ? operator.userId : 'deleted-user',
        action: 'admin.page',
      });
    }
    const actor = await webActor(harness, operator);
    const perActor = vi.spyOn(harness.repo, 'findUserById');
    const batched = vi.spyOn(harness.repo, 'findUsersByIds');

    const page = await harness.curio.deps.admin.audit(actor, { action: 'admin.page' });

    // `listAudit` is newest first: rows 4, 3, 2, 1, 0 of the seeded set.
    expect(page.entries.map((entry) => entry.actor_email)).toEqual([
      'audit-admin@example.com',
      null,
      'audit-admin@example.com',
      null,
      'audit-admin@example.com',
    ]);
    expect(batched).toHaveBeenCalledTimes(1);
    expect(perActor).not.toHaveBeenCalled();
  });
});

describe('migration runner', () => {
  it('applies each file atomically with its bookkeeping row', async () => {
    const { db } = await freshDb();
    // A pre-existing `audit_log` without the `ts` column makes 0001 fail part-way through,
    // after it has already created `users` and the other tables.
    await db.exec('CREATE TABLE audit_log (wrong TEXT)');

    await expect(runMigrations(db)).rejects.toThrow();

    expect(await tableExists(db, 'users')).toBe(false);
    expect(await db.all(sql`SELECT name FROM _migrations`)).toEqual([]);

    await db.exec('DROP TABLE audit_log');
    await runMigrations(db);
    const applied = await db.all<{ name: string }>(sql`SELECT name FROM _migrations ORDER BY name ASC`);
    expect(applied.map((row) => row.name)).toEqual(migrationFiles(db.dialect));
    expect(await tableExists(db, 'users')).toBe(true);
  });

  it('finishes a SQLite ADD COLUMN file that a crash left applied but unrecorded', async () => {
    const { dialect, db } = await freshDb();
    // Postgres DDL was already atomic under the previous runner, so only SQLite can be
    // left between a file's DDL and its `_migrations` row.
    if (dialect !== 'sqlite') return;
    await runMigrations(db);

    // Whole file applied, bookkeeping missing: previously `duplicate column name: legal_hold`.
    await db.run(sql`DELETE FROM _migrations WHERE name = '0012_m20_legal_hold.sql'`);
    await runMigrations(db);
    expect(await db.all(sql`SELECT name FROM _migrations WHERE name = '0012_m20_legal_hold.sql'`)).toHaveLength(1);

    // Half the file applied (crash between its two statements): only the missing column is added.
    await db.run(sql`DELETE FROM _migrations WHERE name = '0012_m20_legal_hold.sql'`);
    await db.exec('ALTER TABLE artifacts DROP COLUMN legal_hold_reason');
    await runMigrations(db);
    const columns = (await db.all<{ name: string }>(sql`SELECT name FROM pragma_table_info('artifacts')`)).map(
      (row) => row.name,
    );
    expect(columns).toEqual(expect.arrayContaining(['legal_hold', 'legal_hold_reason']));
    expect(columns.filter((column) => column === 'legal_hold')).toHaveLength(1);
  });

  it('lands the same 0029 hot-index set on both dialects', async () => {
    harness = await createHarness();
    const names = await indexNames(harness.db);
    for (const index of ['idx_artifacts_legal_hold', 'idx_artifact_links_source', 'idx_audit_log_action']) {
      expect(names.has(index), `missing index ${index}`).toBe(true);
    }
    // `listAuditAfterId` accepts the same filters as `listAudit` (used by the export).
    expect(await harness.repo.listAuditAfterId(0, 5, { action: 'nothing.matches' })).toEqual([]);
  });
});

describe('batched group, mention, and activity queries', () => {
  it('GroupService.list and get load members and emails in a bounded number of queries', async () => {
    harness = await createHarness();
    const groups = new GroupService({
      repo: harness.repo,
      broker: harness.curio.deps.broker,
      policy: harness.curio.deps.policy,
      logger: silentLogger,
    });
    const members: User[] = [];
    for (const email of ['g-a@example.com', 'g-b@example.com', 'g-c@example.com']) {
      const session = await signIn(harness, email);
      members.push((await harness.repo.findUserByEmail(session.email))!);
    }
    const groupIds: string[] = [];
    for (const name of ['alpha', 'beta', 'gamma', 'delta']) {
      groupIds.push(await insertGroup(harness, name, members));
    }
    const perGroupMembers = vi.spyOn(harness.repo, 'listGroupMembers');
    const perUserLookup = vi.spyOn(harness.repo, 'findUserById');
    const queries = queryCounter(harness.db);

    const listed = await groups.list();
    expect(listed.map((group) => [group.name, group.member_count])).toEqual([
      ['alpha', 3],
      ['beta', 3],
      ['delta', 3],
      ['gamma', 3],
    ]);
    // One query for the groups and one for every membership, whatever the group count.
    expect(queries.count()).toBe(2);
    expect(perGroupMembers).not.toHaveBeenCalled();

    queries.reset();
    const detail = await groups.get(groupIds[1]!);
    expect(detail.group.member_count).toBe(3);
    expect(detail.members.map((member) => member.email).sort()).toEqual(members.map((m) => m.email).sort());
    expect(queries.count()).toBe(3);
    expect(perUserLookup).not.toHaveBeenCalled();
  });

  it('removes a member addressed with a mixed-case email, like addMember does', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: 'member-ops@example.com' } });
    const ops = await signIn(harness, 'member-ops@example.com');
    const member = await signIn(harness, 'mixed-case@example.com');
    const group = (
      (await webRequest(harness, ops, '/api/v1/admin/groups', { method: 'POST', body: { name: 'mixed-case' } }))
        .body as { group: { id: string } }
    ).group;
    const added = await webRequest(harness, ops, `/api/v1/admin/groups/${group.id}/members`, {
      method: 'POST',
      body: { email: '  Mixed-Case@Example.COM ' },
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);

    const removed = await webRequest(harness, ops, `/api/v1/admin/groups/${group.id}/members`, {
      method: 'DELETE',
      body: { email: 'Mixed-Case@Example.COM' },
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body).toEqual({ removed: true, revoked_streams: 0 });
    expect(await harness.repo.listGroupMembers(group.id)).toEqual([]);
    const audit = await harness.repo.listAudit({ action: 'group.member_removed' });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details?.target_email).toBe('mixed-case@example.com');

    // Lookups normalize the same way for primary addresses and verified aliases.
    expect((await harness.repo.findUserByEmail('  Mixed-Case@Example.COM '))?.id).toBe(member.userId);
    expect((await harness.repo.findUserByAnyEmail('MIXED-CASE@example.com'))?.id).toBe(member.userId);
    await harness.repo.insertAlias({ email: 'alias@example.com', userId: member.userId, verifiedAt: Date.now() });
    expect((await harness.repo.findUserByAnyEmail(' Alias@Example.com '))?.id).toBe(member.userId);
    const both = await harness.repo.findUsersByAnyEmails(['ALIAS@example.com', 'mixed-case@example.com']);
    expect(both.map((user) => user.id)).toEqual([member.userId]);
  });

  it('mentionTargets resolves every group grant with one query', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'mention-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Mention targets' });
    for (const name of ['red', 'green', 'blue']) {
      const id = await insertGroup(harness, name, []);
      await harness.repo.upsertGrant({
        id: crypto.randomUUID(),
        artifactId: artifact.id,
        folderId: null,
        principalKind: 'group',
        principal: id,
        role: 'viewer',
        status: 'active',
        invitedBy: null,
        invitedAt: Date.now(),
        acceptedAt: Date.now(),
        expiresAt: null,
      });
    }
    const perGroup = vi.spyOn(harness.repo, 'findGroupById');
    const batched = vi.spyOn(harness.repo, 'findGroupsByIds');

    const targets = await mentionTargets(harness.repo, { id: artifact.id, ownerId: owner.userId });

    expect([...targets.groups.keys()].sort()).toEqual(['blue', 'green', 'red']);
    expect(perGroup).not.toHaveBeenCalled();
    expect(batched).toHaveBeenCalledTimes(1);
  });

  it('ActivityService.list hydrates every actor on the page with one query', async () => {
    harness = await createHarness();
    const activity = new ActivityService({ repo: harness.repo, policy: harness.curio.deps.policy });
    const owner = await signIn(harness, 'activity-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Activity' });
    for (let i = 0; i < 6; i += 1) {
      await recordAudit(harness.repo, {
        ts: Date.now() + i,
        actorType: 'human',
        actorId: i % 2 === 0 ? owner.userId : 'deleted-user',
        action: 'artifact.updated',
        artifactId: artifact.id,
        details: { version: i + 2 },
      });
    }
    const actor = await webActor(harness, owner);
    const perActor = vi.spyOn(harness.repo, 'findUserById');
    const batched = vi.spyOn(harness.repo, 'findUsersByIds');

    const feed = await activity.list(actor, artifact.slug, { limit: 4 });

    expect(feed.entries).toHaveLength(4);
    // Newest first: rows 5, 4, 3, 2 of the seeded set. `artifact.created` counts as well.
    expect(feed.counts.version).toBe(7);
    expect(feed.entries.map((entry) => entry.actor_email)).toEqual([
      null,
      'activity-owner@example.com',
      null,
      'activity-owner@example.com',
    ]);
    expect(batched).toHaveBeenCalledTimes(1);
    expect(perActor).not.toHaveBeenCalled();
  });
});

describe('cursor-paginated comments', () => {
  it('repo.listCommentsPage walks chronological pages and caps the default page at 500', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'paginate-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Pagination' });
    await harness.repo.transaction(async (tx) => {
      for (let i = 0; i < 506; i += 1) {
        await tx.insertComment(seedComment(i, artifact.id, owner.userId, i % 3 === 0 ? null : `comment-${i - (i % 3)}`));
      }
    });
    await harness.repo.resolveComment('comment-1', 1_700_000_000_000);
    await harness.repo.resolveComment('comment-4', 1_700_000_000_000);

    // Default call: bounded, with a cursor to continue.
    const firstPage = await harness.repo.listCommentsPage(artifact.id);
    expect(firstPage.items).toHaveLength(500);
    expect(firstPage.nextCursor).not.toBeNull();
    expect(await harness.repo.listComments(artifact.id)).toHaveLength(500);

    // Explicit pages in (created_at, id) order, without gaps or repeats.
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await harness.repo.listCommentsPage(artifact.id, { limit: 200, cursor: cursor ?? undefined });
      seen.push(...page.items.map((comment) => comment.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(506);
    expect(new Set(seen).size).toBe(506);
    expect(seen[0]).toBe('comment-0');
    expect(seen.at(-1)).toBe('comment-505');

    // Resolved comments are filtered in the query, so an unresolved page stays full.
    const open = await harness.repo.listCommentsPage(artifact.id, { includeResolved: false, limit: 500 });
    expect(open.items).toHaveLength(500);
    expect(open.items.some((comment) => comment.id === 'comment-1' || comment.id === 'comment-4')).toBe(false);
    expect(open.nextCursor).not.toBeNull();
    const openRest = await harness.repo.listCommentsPage(artifact.id, {
      includeResolved: false,
      limit: 500,
      cursor: open.nextCursor!,
    });
    expect(openRest.items).toHaveLength(4);
    expect(openRest.nextCursor).toBeNull();
  });

  it('deleteCommentTree collects nested replies that live past the first page', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'tree-owner@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Deep tree' });
    await harness.repo.transaction(async (tx) => {
      for (let i = 0; i < 2005; i += 1) {
        await tx.insertComment(seedComment(i, artifact.id, owner.userId, i === 0 ? null : 'comment-0'));
      }
    });
    // The root and its 2004 direct children span two 2000-row pages.
    expect(await harness.repo.deleteCommentTree(artifact.id, 'comment-0')).toBe(2005);
    expect(await harness.repo.listComments(artifact.id)).toEqual([]);
  });

  it('CommentService.listPage issues a bounded number of queries and attaches reactions correctly', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'comments-owner@example.com');
    const viewer = await signIn(harness, 'comments-viewer@example.com');
    const artifact = await createArtifact(harness, owner, { title: 'Batched comments' });
    await grant(harness, artifact.id, viewer.email, 'editor');
    await harness.repo.transaction(async (tx) => {
      for (let i = 0; i < 9; i += 1) {
        await tx.insertComment(seedComment(i, artifact.id, i % 2 === 0 ? owner.userId : viewer.userId));
      }
    });
    await harness.repo.addReaction('comment-2', viewer.userId, '👍', 1);
    await harness.repo.addReaction('comment-2', owner.userId, '👍', 2);
    await harness.repo.addReaction('comment-7', viewer.userId, '⭐', 3);
    await harness.repo.resolveComment('comment-8', 1_700_000_000_000);

    const actor = await webActor(harness, owner);
    const comments = harness.curio.deps.comments;
    const perUser = vi.spyOn(harness.repo, 'findUserById');
    const reactionLoads = vi.spyOn(harness.repo, 'listReactions');
    const queries = queryCounter(harness.db);

    const first = await comments.listPage(actor, artifact.slug, { limit: 4 });
    const queriesForFour = queries.count();
    expect(first.comments.map((comment) => comment.id)).toEqual(['comment-0', 'comment-1', 'comment-2', 'comment-3']);
    expect(first.next_cursor).not.toBeNull();

    const rest = await comments.listPage(actor, artifact.slug, {
      limit: 4,
      cursor: first.next_cursor ?? undefined,
    });
    expect(rest.comments.map((comment) => comment.id)).toEqual(['comment-4', 'comment-5', 'comment-6', 'comment-7']);
    expect(rest.next_cursor).not.toBeNull();

    queries.reset();
    const all = await comments.list(actor, artifact.slug);
    // Hydration cost is per page, not per comment: 9 rows cost the same as 4.
    expect(queries.count()).toBe(queriesForFour);
    expect(all).toHaveLength(9);
    // One reactions query per list call, each covering exactly that page.
    expect(reactionLoads.mock.calls.map((call) => call[0]?.length)).toEqual([4, 4, 9]);
    expect(perUser).not.toHaveBeenCalled();

    // Reactions aggregate on the right comment, with `mine` from the viewer's perspective.
    expect(all[2]?.reactions).toEqual([{ emoji: '👍', count: 2, mine: true }]);
    expect(all[7]?.reactions).toEqual([{ emoji: '⭐', count: 1, mine: false }]);
    expect(all[0]?.reactions).toEqual([]);
    expect(all[1]?.author_email).toBe('comments-viewer@example.com');
    expect(all[1]?.author_label).toBe('comments-viewer@example.com');

    // Unresolved pages stay full because the filter runs in SQL, not after loading.
    const open = await comments.list(actor, artifact.slug, { includeResolved: false });
    expect(open).toHaveLength(8);
    expect(open.some((comment) => comment.id === 'comment-8')).toBe(false);

    // The REST shape is unchanged: `{ comments: [...] }`.
    const res = await webRequest(harness, viewer, `/api/v1/artifacts/${artifact.slug}/comments`);
    expect(res.status).toBe(200);
    expect((res.body as { comments: unknown[] }).comments).toHaveLength(9);
  });
});

/* ---------- metadata-only version reads (single-row projection, item 1.5) ---------- */

/** The columns of `artifact_versions` that carry a version's payload. */
const VERSION_PAYLOAD_COLUMNS = ['content', 'files_json', 'compiled_js'] as const;
/** The bulk-export projection: source payload only, never compiled JS or hashes. */
const EXPORT_VERSION_COLUMNS = ['artifact_id', 'version', 'title', 'type', 'language', 'content', 'files_json'];
/** The projection shared by `findVersionMetadata` and `listVersionMetadata`. */
const VERSION_METADATA_COLUMNS = [
  'id',
  'artifact_id',
  'version',
  'title',
  'type',
  'language',
  'content_sha256',
  'byte_size',
  'capabilities_json',
  'change_note',
  'created_by',
  'created_via',
  'session_id',
  'created_at',
];

/**
 * Column list of a statement that reads `artifact_versions` directly (`['*']` for a whole
 * row); null for every other statement. Reads the text each adapter hands its driver, so the
 * assertion is the same on SQLite and Postgres.
 */
function artifactVersionsColumns(statement: string): string[] | null {
  const match = /\bselect\s+([\s\S]*?)\s+from\s+"?artifact_versions"?\b/i.exec(statement);
  if (!match) return null;
  return match[1]!.split(',').map((column) => column.trim());
}

/** Payload columns a select list reads; `*` reads all of them. */
function payloadColumnsSelected(columns: string[]): string[] {
  return VERSION_PAYLOAD_COLUMNS.filter((column) => columns.includes('*') || columns.includes(column));
}

/** UTF-8 bytes of payload in rows returned from `artifact_versions`. */
function payloadBytesIn(rows: Record<string, unknown>[]): number {
  return rows.reduce(
    (total, row) =>
      total +
      VERSION_PAYLOAD_COLUMNS.reduce(
        (rowBytes, column) =>
          rowBytes + (typeof row[column] === 'string' ? Buffer.byteLength(row[column] as string) : 0),
        0,
      ),
    0,
  );
}

interface TracedRun {
  /** Statements executed. */
  statements: number;
  /** Column lists of the statements that read `artifact_versions` directly. */
  versionReads: string[][];
  /** Payload bytes those statements returned from the database. */
  payloadBytes: number;
}

interface StatementLog {
  /** Forget everything recorded so far. */
  reset: () => void;
  /** Report what executed since the last reset. */
  trace: () => Promise<TracedRun>;
}

/**
 * Records what the adapter executes, as SQL text compiled with the adapter's own dialect.
 * Like `queryCounter`, it watches the methods each adapter implements natively (Postgres
 * resolves `get()` through `all()`) and returns the rows' payload size along with the text.
 */
function statementLog(db: Db): StatementLog {
  const dialect = db.dialect === 'postgres' ? new PgDialect() : new SQLiteSyncDialect();
  const text = (query: SQL): string => dialect.sqlToQuery(query).sql;
  const spies = [vi.spyOn(db, 'all'), vi.spyOn(db, 'run'), ...(db.dialect === 'sqlite' ? [vi.spyOn(db, 'get')] : [])];
  return {
    reset: () => spies.forEach((spy) => spy.mockClear()),
    trace: async () => {
      let payloadBytes = 0;
      let statements = 0;
      const versionReads: string[][] = [];
      for (const spy of spies) {
        for (const [index, [query]] of spy.mock.calls.entries()) {
          statements += 1;
          const columns = artifactVersionsColumns(text(query));
          if (!columns) continue;
          versionReads.push(columns);
          const result = spy.mock.results[index];
          if (result?.type !== 'return') continue;
          const value: unknown = await result.value;
          payloadBytes += payloadBytesIn((Array.isArray(value) ? value : [value]) as Record<string, unknown>[]);
        }
      }
      return { statements, versionReads, payloadBytes };
    },
  };
}

/** Run one operation on a fresh log and report what it executed. */
async function traced<T>(log: StatementLog, run: () => Promise<T>): Promise<{ result: T; run: TracedRun }> {
  log.reset();
  const result = await run();
  return { result, run: await log.trace() };
}

/** Payload bytes stored for an artifact's versions, read straight from the table. */
async function storedPayloadBytes(db: Db, artifactId: string): Promise<number> {
  const rows = await db.all<Record<string, unknown>>(
    sql`SELECT content, files_json, compiled_js FROM artifact_versions WHERE artifact_id = ${artifactId}`,
  );
  return payloadBytesIn(rows);
}

let rpcId = 0;

/** Open a Streamable HTTP MCP session for an agent token. */
async function openMcpSession(h: Harness, token: string): Promise<string> {
  rpcId += 1;
  const init = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcId,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'metadata-reads', version: '1.0.0' } },
      }),
    }),
  );
  expect(init.status).toBe(200);
  const sessionId = init.headers.get('mcp-session-id');
  expect(sessionId).toBeTruthy();
  return sessionId as string;
}

/** Call `curio_get` and return both the structured payload and the text an agent reads. */
async function callGet(
  h: Harness,
  token: string,
  sessionId: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown>; text: string }> {
  rpcId += 1;
  const res = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name: 'curio_get', arguments: args } }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content?: { text: string }[] };
  };
  return {
    isError: body.result?.isError === true,
    data: body.result?.structuredContent ?? {},
    text: body.result?.content?.[0]?.text ?? '',
  };
}

/** Publish `parent + 1` through the REST rolling-commit path. */
async function publish(
  h: Harness,
  session: Session,
  slug: string,
  parent: number,
  content: string,
): Promise<void> {
  const res = await webRequest(h, session, `/api/v1/artifacts/${slug}`, {
    method: 'PUT',
    body: { content, parent_version: parent },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** Create an artifact with an exact request body (the shared helper always adds Markdown content). */
async function createBundle(h: Harness, session: Session, files: Record<string, string>): Promise<{ slug: string; id: string }> {
  const res = await jsonRequest(h.app, '/api/v1/artifacts', {
    method: 'POST',
    headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
    body: JSON.stringify({ title: 'Large bundle', type: 'application/vnd.curio.react', files }),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const artifact = (await h.repo.findArtifactBySlug(String((res.body as { slug: string }).slug)))!;
  return { slug: artifact.slug, id: artifact.id };
}

/**
 * A multi-file React bundle whose source and compiled JS are large enough to dominate the
 * version row: `files` panels of literal JSX, each tagged with a sentinel string.
 */
function largeReactBundle(files = 40, linesPerFile = 120): Record<string, string> {
  const bundle: Record<string, string> = {
    'App.tsx': [
      ...Array.from({ length: files }, (_, file) => `import { Panel${file} } from './Panel${file}';`),
      'export default function App() {',
      `  return <main>${Array.from({ length: files }, (_, file) => `<Panel${file} />`).join('')}</main>;`,
      '}',
      '',
    ].join('\n'),
  };
  for (let file = 0; file < files; file += 1) {
    const rows = Array.from(
      { length: linesPerFile },
      (_, row) =>
        `      <li key={${row}} className="row panel-${file}">panel-${file}-sentinel-${row} row ${row} of panel ${file}</li>`,
    );
    bundle[`Panel${file}.tsx`] = [
      "import { useMemo } from 'react';",
      `export function Panel${file}({ title }: { title: string }) {`,
      '  const label = useMemo(() => title.trim(), [title]);',
      '  return (',
      '    <section aria-label={label}>',
      ...rows,
      '    </section>',
      '  );',
      '}',
      '',
    ].join('\n');
  }
  return bundle;
}

describe('metadata-only version reads', () => {
  it('reads one version through the same 14-column projection as the list, without payloads', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'projection-owner@example.com');
    const artifact = await createArtifact(h, owner, {
      title: 'Projection',
      content: '# Body that a metadata read must not load\n',
    });
    const log = statementLog(h.db);

    const single = await traced(log, () => h.repo.findVersionMetadata(artifact.id, 1));
    const list = await traced(log, () => h.repo.listVersionMetadata(artifact.id));
    const full = await h.repo.findVersion(artifact.id, 1);

    // The single-row lookup selects exactly the columns the list projection selects.
    expect(single.run.versionReads).toEqual([VERSION_METADATA_COLUMNS]);
    expect(list.run.versionReads).toEqual([VERSION_METADATA_COLUMNS]);
    expect(single.run.payloadBytes).toBe(0);

    // Every other field is the full row's, and the payload is null rather than absent.
    expect(single.result).toEqual({ ...full!, content: null, files: null, compiledJs: null });
    expect(single.result?.contentSha256).toBe(full?.contentSha256);
    expect(single.result?.byteSize).toBe(full?.byteSize);

    // A version that has no row is `undefined`, exactly as with `findVersion`.
    expect(await h.repo.findVersionMetadata(artifact.id, 9)).toBeUndefined();
    expect(await h.repo.findVersion(artifact.id, 9)).toBeUndefined();
  });

  it('REST metadata reads never select content, files_json or compiled_js and answer exactly like a full read without the payload', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'rest-meta-owner@example.com');
    const outsider = await signIn(h, 'rest-meta-outsider@example.com');
    const artifact = await createArtifact(h, owner, {
      title: 'REST metadata',
      content: '# REST body\n\nA paragraph.\n',
    });
    const log = statementLog(h.db);
    const read = (session: Session, path: string) =>
      traced(log, () => webRequest(h, session, `/api/v1/artifacts/${artifact.slug}${path}`));

    const metadata = await read(owner, '?include_content=false');
    const full = await read(owner, '?include_content=true');
    const byDefault = await read(owner, '');

    // SQL: one read of the version row, through the metadata projection; zero payload bytes.
    expect(metadata.result.status).toBe(200);
    expect(metadata.run.versionReads).toEqual([VERSION_METADATA_COLUMNS]);
    expect(payloadColumnsSelected(metadata.run.versionReads[0]!)).toEqual([]);
    expect(metadata.run.payloadBytes).toBe(0);
    // The projection narrows a statement; it does not add a round trip.
    expect(metadata.run.statements).toBe(full.run.statements);

    // Full reads (`include_content=true` and the default) still select the whole row.
    for (const complete of [full, byDefault]) {
      expect(complete.result.status).toBe(200);
      expect(complete.run.versionReads).toEqual([['*']]);
      expect(payloadColumnsSelected(complete.run.versionReads[0]!)).toEqual([...VERSION_PAYLOAD_COLUMNS]);
      expect(complete.run.payloadBytes).toBe(await storedPayloadBytes(h.db, artifact.id));
      expect(complete.result.body).toEqual(full.result.body);
    }
    expect((full.result.body as { version: { content: string } }).version.content).toBe('# REST body\n\nA paragraph.\n');

    // Response: the full read's body with only the payload nulled, and the same ETag inputs.
    const fullVersion = (full.result.body as { version: Record<string, unknown> }).version;
    expect(metadata.result.body).toEqual({
      ...(full.result.body as Record<string, unknown>),
      version: { ...fullVersion, content: null, files: null },
    });
    const etag = full.result.headers.get('etag');
    // The validator is built from `content_sha256`, the version number and the focus-mode default.
    const focusMode = Number((full.result.body as { focus_mode_default: boolean }).focus_mode_default);
    expect(etag).toBe(`"${String(fullVersion.content_sha256)}-v1-f${focusMode}"`);
    expect(metadata.result.headers.get('etag')).toBe(etag);

    // A conditional metadata read revalidates against that same ETag.
    const revalidated = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}?include_content=false`, {
      headers: { cookie: `curio_session=${owner.cookie}`, 'if-none-match': etag ?? '' },
    });
    expect(revalidated.status).toBe(304);

    // Access is decided before the version is loaded: a reader without a grant is refused
    // uniformly, with nothing to distinguish the two kinds of read.
    const deniedFull = await read(outsider, '?include_content=true');
    const deniedMetadata = await read(outsider, '?include_content=false');
    expect(deniedMetadata.result.status).toBe(403);
    expect(deniedMetadata.result.body).toEqual(deniedFull.result.body);
    expect(deniedMetadata.run.versionReads).toEqual([]);
  });

  it('MCP curio_get(include_content=false) uses the same projection and answers like the REST metadata read', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'mcp-meta-owner@example.com');
    const artifact = await createArtifact(h, owner, { title: 'MCP metadata', content: '# Agent body\n' });
    const token = await mintToken(h, owner.userId, ['curio:read']);
    const sessionId = await openMcpSession(h, token);
    const log = statementLog(h.db);

    const metadata = await traced(log, () =>
      callGet(h, token, sessionId, { artifact: artifact.slug, include_content: false }),
    );
    const full = await traced(log, () => callGet(h, token, sessionId, { artifact: artifact.slug }));

    expect(metadata.result.isError).toBe(false);
    expect(metadata.run.versionReads).toEqual([VERSION_METADATA_COLUMNS]);
    expect(metadata.run.payloadBytes).toBe(0);
    expect(metadata.run.statements).toBe(full.run.statements);
    // A default `curio_get` is still a full read.
    expect(full.run.versionReads).toEqual([['*']]);
    expect(full.run.payloadBytes).toBe(await storedPayloadBytes(h.db, artifact.id));

    // The structured payload is the full answer with the payload nulled...
    const fullVersion = full.result.data.version as Record<string, unknown>;
    expect(fullVersion.content).toBe('# Agent body\n');
    expect(metadata.result.data.version).toEqual({ ...fullVersion, content: null, files: null });
    // ...and it is the same metadata REST returns for `include_content=false`.
    const rest = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}?include_content=false`);
    expect(metadata.result.data.version).toEqual((rest.body as { version: unknown }).version);
    expect(metadata.result.data.id).toBe((rest.body as { id: string }).id);
    expect(metadata.result.data.current_version).toBe((rest.body as { current_version: number }).current_version);
  });

  it('answers historical, pruned and missing versions exactly like full reads for every reader', async () => {
    harness = await createHarness({ env: { POLICY_PUBLIC_LINKS: 'true' } });
    const h = harness;
    const owner = await signIn(h, 'history-meta-owner@example.com');
    const artifact = await createArtifact(h, owner, { content: '# v1\n', max_versions: 2 });
    await publish(h, owner, artifact.slug, 1, '# v2\n');
    await publish(h, owner, artifact.slug, 2, '# v3\n');
    expect((await h.repo.listVersionMetadata(artifact.id)).map((version) => version.version)).toEqual([3, 2]);
    const current = (await h.repo.findArtifactBySlug(artifact.slug))!;
    const policy = await h.curio.deps.policy.get();

    // Service level: a retained historical version, the pruned one, and one that never existed.
    const retained = await loadVersionMetadata(h.repo, current, 2, policy);
    expect(retained).toEqual({ ...(await loadVersion(h.repo, current, 2, policy)), content: null, files: null, compiledJs: null });

    const failureOf = async (
      load: typeof loadVersion,
      target: typeof current,
      version: number,
      withPolicy: boolean,
    ): Promise<unknown> =>
      load(h.repo, target, version, withPolicy ? policy : undefined).then(
        () => 'resolved',
        (error: unknown) => error,
      );
    const prunedDetails = { requested_version: 1, current_version: 3, retention_limit: 2 };
    // With the policy in hand, and with only the stored setting to fall back on.
    for (const withPolicy of [true, false]) {
      const fullError = await failureOf(loadVersion, current, 1, withPolicy);
      const metadataError = await failureOf(loadVersionMetadata, current, 1, withPolicy);
      expect(metadataError).toMatchObject({ status: 404, code: 'version_pruned', details: prunedDetails });
      expect(metadataError).toEqual(fullError);
      expect(await failureOf(loadVersion, current, 99, withPolicy)).toMatchObject({
        status: 404,
        code: 'not_found',
        message: 'Version not found.',
      });
      expect(await failureOf(loadVersionMetadata, current, 99, withPolicy)).toEqual(
        await failureOf(loadVersion, current, 99, withPolicy),
      );
    }
    // An artifact on the default cap explains the window from the stored setting.
    const uncapped = await createArtifact(h, owner, { content: '# uncapped v1\n' });
    await publish(h, owner, uncapped.slug, 1, '# uncapped v2\n');
    await publish(h, owner, uncapped.slug, 2, '# uncapped v3\n');
    expect(await h.repo.deleteVersion(uncapped.id, 1)).toBe(true);
    const uncappedRow = (await h.repo.findArtifactBySlug(uncapped.slug))!;
    expect(uncappedRow.maxVersions).toBeNull();
    expect(await failureOf(loadVersionMetadata, uncappedRow, 1, false)).toMatchObject({
      status: 404,
      code: 'version_pruned',
      details: { requested_version: 1, current_version: 3 },
    });

    // REST: each historical answer matches the full read, status and body.
    for (const version of [2, 1, 99]) {
      const full = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}?version=${version}`);
      const metadata = await webRequest(
        h,
        owner,
        `/api/v1/artifacts/${artifact.slug}?version=${version}&include_content=false`,
      );
      expect(metadata.status).toBe(full.status);
      if (full.status === 200) {
        const fullVersion = (full.body as { version: Record<string, unknown> }).version;
        expect(metadata.body).toEqual({
          ...(full.body as Record<string, unknown>),
          version: { ...fullVersion, content: null, files: null },
        });
        expect(fullVersion.content).toBe('# v2\n');
      } else {
        expect(metadata.body).toEqual(full.body);
      }
    }
    const pruned = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}?version=1&include_content=false`);
    expect(pruned.body).toMatchObject({
      error: 'version_pruned',
      message: 'Version 1 was pruned by the rolling 2-version retention window (current version is v3).',
      ...prunedDetails,
    });
    expect((await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}?version=99&include_content=false`)).body).toMatchObject({
      error: 'not_found',
      message: 'Version not found.',
    });

    // MCP: the same answers reach an agent, as data or as an error payload.
    const token = await mintToken(h, owner.userId, ['curio:read']);
    const sessionId = await openMcpSession(h, token);
    for (const version of [2, 1, 99]) {
      const full = await callGet(h, token, sessionId, { artifact: artifact.slug, version });
      const metadata = await callGet(h, token, sessionId, { artifact: artifact.slug, version, include_content: false });
      expect(metadata.isError).toBe(full.isError);
      if (full.isError) {
        expect(metadata.data).toEqual(full.data);
      } else {
        expect(metadata.data.version).toEqual({ ...(full.data.version as Record<string, unknown>), content: null, files: null });
        expect(metadata.text).not.toContain('# v2');
      }
    }
    expect((await callGet(h, token, sessionId, { artifact: artifact.slug, version: 1 })).data).toMatchObject({
      error: 'version_pruned',
      ...prunedDetails,
    });

    // Anonymous public-link visitors are pinned to the current version on both kinds of read.
    const linked = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);
    for (const query of ['?version=1', '?version=1&include_content=false']) {
      const anonymous = await jsonRequest(h.app, `/api/v1/artifacts/${artifact.slug}${query}`);
      expect(anonymous.status).toBe(200);
      expect((anonymous.body as { version: { version: number } }).version.version).toBe(3);
    }
  });

  it('benchmarks metadata-only against full reads on a small Markdown doc and a large React bundle', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'bench-meta-owner@example.com');
    const small = await createArtifact(h, owner, { title: 'Small doc', content: '# Small doc\n\nA few lines of Markdown.\n' });
    const large = await createBundle(h, owner, largeReactBundle());
    const log = statementLog(h.db);
    const skipped: Record<string, number> = {};

    for (const fixture of [small, large]) {
      const stored = await storedPayloadBytes(h.db, fixture.id);
      const read = (path: string) =>
        traced(log, () => webRequest(h, owner, `/api/v1/artifacts/${fixture.slug}${path}`));
      const metadata = await read('?include_content=false');
      const full = await read('?include_content=true');
      const byDefault = await read('');

      // Metadata read: the 14-column projection, zero payload bytes, and the same number of
      // statements whether the version holds ten bytes or a whole bundle.
      expect(metadata.result.status).toBe(200);
      expect(metadata.run.versionReads).toEqual([VERSION_METADATA_COLUMNS]);
      expect(metadata.run.payloadBytes).toBe(0);
      expect(metadata.run.statements).toBe(full.run.statements);

      // Full and default reads are unchanged: the whole row and all of its payload.
      for (const complete of [full, byDefault]) {
        expect(complete.result.status).toBe(200);
        expect(complete.run.versionReads).toEqual([['*']]);
        expect(complete.run.payloadBytes).toBe(stored);
        expect(complete.result.body).toEqual(full.result.body);
      }
      expect(payloadColumnsSelected(full.run.versionReads[0]!)).toEqual([...VERSION_PAYLOAD_COLUMNS]);

      // The two answers differ by exactly the payload.
      const fullVersion = full.result.body as { version: Record<string, unknown> };
      expect(metadata.result.body).toEqual({
        ...(full.result.body as Record<string, unknown>),
        version: { ...fullVersion.version, content: null, files: null },
      });
      expect(metadata.result.headers.get('etag')).toBe(full.result.headers.get('etag'));
      expect(Buffer.byteLength(metadata.result.text)).toBeLessThan(Buffer.byteLength(full.result.text));
      skipped[fixture.slug] = full.run.payloadBytes - metadata.run.payloadBytes;
    }

    // The saving is the payload: negligible for a small doc, most of the row for a bundle.
    expect(skipped[small.slug]).toBeGreaterThan(0);
    expect(skipped[large.slug]).toBeGreaterThan(skipped[small.slug]! * 100);
    expect(skipped[large.slug]).toBeGreaterThan(200_000);

    // An agent's metadata read of the bundle returns neither source nor compiled JS.
    const token = await mintToken(h, owner.userId, ['curio:read']);
    const sessionId = await openMcpSession(h, token);
    const agentMetadata = await traced(log, () =>
      callGet(h, token, sessionId, { artifact: large.slug, include_content: false }),
    );
    const agentFull = await traced(log, () => callGet(h, token, sessionId, { artifact: large.slug }));
    expect(agentMetadata.run.versionReads).toEqual([VERSION_METADATA_COLUMNS]);
    expect(agentMetadata.run.payloadBytes).toBe(0);
    expect(agentMetadata.result.text).not.toContain('sentinel');
    expect(agentFull.run.versionReads).toEqual([['*']]);
    expect(agentFull.run.payloadBytes).toBe(skipped[large.slug]);
    expect(agentFull.result.text).toContain('sentinel');
    expect(Buffer.byteLength(agentMetadata.result.text)).toBeLessThan(Buffer.byteLength(agentFull.result.text) / 10);
  });
});

/* ---------- exact bulk version reads (parameterized pair lookup, item 4.1) ---------- */

describe('exact bulk version reads', () => {
  it('resolves exact (artifact, version) pairs in request order through the narrow export projection', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'bulk-refs-owner@example.com');
    const first = await createArtifact(h, owner, { title: 'First', content: '# First v1\n' });
    const second = await createArtifact(h, owner, { title: 'Second', content: '# Second v1\n' });
    await publish(h, owner, second.slug, 1, '# Second v2\n');

    const refs = [
      { artifactId: second.id, version: 2 },
      { artifactId: first.id, version: 1 },
      // The same artifact at an older version is a distinct exact pair.
      { artifactId: second.id, version: 1 },
      // A repeated pair resolves to one row.
      { artifactId: second.id, version: 2 },
      // An artifact with no such version never resolves through another artifact's row.
      { artifactId: first.id, version: 2 },
      { artifactId: crypto.randomUUID(), version: 1 },
    ];
    const log = statementLog(h.db);
    const { result, run } = await traced(log, () => h.repo.findVersionsByRefs(refs));

    // Request order, duplicates collapsed, missing pairs absent: no cross product, no fan-out.
    expect(result.map((row) => `${row.title}@v${row.version}`)).toEqual(['Second@v2', 'First@v1', 'Second@v1']);
    expect(run.versionReads).toHaveLength(1);
    expect(run.versionReads[0]).toEqual(EXPORT_VERSION_COLUMNS);
    expect(payloadColumnsSelected(run.versionReads[0]!)).toEqual(['content', 'files_json']);
    expect(run.payloadBytes).toBe(
      Buffer.byteLength('# Second v2\n') + Buffer.byteLength('# First v1\n') + Buffer.byteLength('# Second v1\n'),
    );

    // An empty request costs no statement at all.
    const empty = await traced(log, () => h.repo.findVersionsByRefs([]));
    expect(empty.result).toEqual([]);
    expect(empty.run.statements).toBe(0);

    // The same exact pairs through the size-metadata projection: three columns, no payload.
    const sizes = await traced(log, () => h.repo.findVersionSizes(refs));
    expect(sizes.result.map((row) => `${row.artifactId}:${row.version}:${row.byteSize}`)).toEqual([
      `${second.id}:2:${Buffer.byteLength('# Second v2\n')}`,
      `${first.id}:1:${Buffer.byteLength('# First v1\n')}`,
      `${second.id}:1:${Buffer.byteLength('# Second v1\n')}`,
    ]);
    expect(sizes.run.versionReads).toEqual([['artifact_id', 'version', 'byte_size']]);
    expect(sizes.run.payloadBytes).toBe(0);
    expect(sizes.run.statements).toBe(1);
    const emptySizes = await traced(log, () => h.repo.findVersionSizes([]));
    expect(emptySizes.result).toEqual([]);
    expect(emptySizes.run.statements).toBe(0);

    // One statement resolves at most MAX_VERSION_REF_LOOKUP pairs; callers chunk, never widen.
    const oversized = Array.from({ length: MAX_VERSION_REF_LOOKUP + 1 }, (_, index) => ({
      artifactId: crypto.randomUUID(),
      version: index + 1,
    }));
    const capError = new RegExp(`at most ${MAX_VERSION_REF_LOOKUP} pairs per call, received ${MAX_VERSION_REF_LOOKUP + 1}`);
    await expect(h.repo.findVersionsByRefs(oversized)).rejects.toThrow(capError);
    await expect(h.repo.findVersionSizes(oversized)).rejects.toThrow(capError);
  });

  it('never selects compiled_js or hashes for a bulk export payload', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'bulk-refs-bundle@example.com');
    const bundle = await createBundle(h, owner, {
      'App.tsx': 'export default function App() { return <main>bundle</main>; }',
    });
    const full = await h.repo.findVersion(bundle.id, 1);
    expect(full?.compiledJs).toBeTruthy();

    const log = statementLog(h.db);
    const { result, run } = await traced(log, () =>
      h.repo.findVersionsByRefs([{ artifactId: bundle.id, version: 1 }]),
    );
    expect(run.versionReads).toEqual([EXPORT_VERSION_COLUMNS]);
    expect(payloadColumnsSelected(run.versionReads[0]!)).toEqual(['content', 'files_json']);
    expect(payloadColumnsSelected(run.versionReads[0]!)).not.toContain('compiled_js');
    // The source bundle is identical to the full row's; only compiled JS was left behind.
    expect(result[0]?.files).toEqual(full?.files);
    expect(result[0]?.content).toBe(full?.content);
    expect(run.payloadBytes).toBeLessThan(await storedPayloadBytes(h.db, bundle.id));
    expect((await storedPayloadBytes(h.db, bundle.id)) - run.payloadBytes).toBe(
      Buffer.byteLength(full!.compiledJs!, 'utf8'),
    );
    // The size metadata is exactly the payload accounting the byte cap uses: content plus
    // every bundle file, and never the compiled JS or the JSON envelope.
    const [size] = await h.repo.findVersionSizes([{ artifactId: bundle.id, version: 1 }]);
    expect(size?.byteSize).toBe(
      Object.values(full!.files ?? {}).reduce((total, value) => total + Buffer.byteLength(value, 'utf8'), 0),
    );
  });
});

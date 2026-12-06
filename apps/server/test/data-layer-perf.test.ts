/**
 * Regression suite for the data-layer audit fixes: full-range audit export, atomic and
 * crash-tolerant migrations, hot indexes, batched group/comment/mention/activity queries,
 * cursor-paginated comments, and normalized email lookups.
 */

import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../src/context.js';
import { createDatabase, runMigrations, type Db } from '../src/db/index.js';
import type { Comment, User } from '../src/db/types.js';
import { silentLogger } from '../src/logger.js';
import { exportAuditJsonl, hashRow, recordAudit } from '../src/services/audit.js';
import { ActivityService } from '../src/services/activity.js';
import { GroupService } from '../src/services/groups.js';
import { mentionTargets } from '../src/services/mentions.js';
import {
  createHarness,
  closeTestDb,
  createEmptyPostgresDb,
  jsonRequest,
  type Harness,
} from './helpers.js';
import { createArtifact, grant, signIn, webRequest, type Session } from './support.js';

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

/**
 * Proposal storage (migration 0037): original ordered patch hunks, explicit predecessor links
 * (`revision` / `reapply`), proposal-scoped check runs and distinct proposal outcomes at the
 * repository layer. Pre-0037 rows stay in place and read as ineligible for reapply; a
 * reapplication is written only while the artifact still sits on the version its hunks were
 * applied to, and the original is never modified; proposal findings never reach the
 * published-version check tables or the share measurement; and a purge removes every proposal
 * check row with its artifact.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase, runMigrations, type Db } from '../src/db/index.js';
import { Repo, type NewVersionInput } from '../src/db/repo.js';
import type { BrowserCheckStatus, BrowserCheckViewportOutcome, EditProposal, ProposalCheckRun } from '../src/db/types.js';
import { createEmptyPostgresDb, createHarness, closeTestDb, TEST_POSTGRES_URL, type Harness } from './helpers.js';
import { createArtifact, signIn } from './support.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const MIGRATION = '0037_proposal_provenance.sql';

let harness: Harness | undefined;
let db: Db | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  if (db) await closeTestDb(db);
  db = undefined;
});

/** The db dialect name `postgres` maps to the `pg` migration directory. */
function migrationDir(dialect: 'sqlite' | 'postgres'): string {
  return path.join(MIGRATIONS_DIR, dialect === 'postgres' ? 'pg' : dialect);
}

function migrationNames(dialect: 'sqlite' | 'postgres'): string[] {
  return readdirSync(migrationDir(dialect))
    .filter((file) => file.endsWith('.sql'))
    .sort();
}

function migrationText(dialect: 'sqlite' | 'postgres', file: string): string {
  return readFileSync(path.join(migrationDir(dialect), file), 'utf8');
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Distinct, increasing timestamps so "oldest first" ordering is deterministic. */
let clock = 1_700_000_000_000;
function proposal(
  fields: Partial<EditProposal> & Pick<EditProposal, 'artifactId' | 'authorId'>,
): EditProposal {
  clock += 1;
  const content = fields.content ?? '# proposed\n';
  return {
    id: crypto.randomUUID(),
    baseVersion: 1,
    title: 'Proposal',
    summary: null,
    content,
    files: null,
    compiledJs: null,
    contentSha256: sha256(content),
    byteSize: Buffer.byteLength(content, 'utf8'),
    status: 'open',
    authorVia: 'web',
    createdAt: clock,
    resolvedBy: null,
    resolvedAt: null,
    rejectionReason: null,
    mergedVersion: null,
    patches: null,
    predecessorId: null,
    linkKind: null,
    ...fields,
  };
}

function versionInput(artifactId: string, version: number, content: string, title: string): NewVersionInput {
  return {
    id: crypto.randomUUID(),
    artifactId,
    version,
    title,
    type: 'text/markdown',
    language: null,
    content,
    files: null,
    compiledJs: null,
    contentSha256: sha256(content),
    byteSize: Buffer.byteLength(content, 'utf8'),
    capabilities: [],
    changeNote: null,
    createdBy: null,
    createdVia: 'web',
    sessionId: null,
    createdAt: Date.now(),
  };
}

type Viewports = Record<'desktop' | 'mobile', BrowserCheckViewportOutcome>;
const RUN_ERROR: Viewports = { desktop: { outcome: 'error', error: { category: 'runtime', line: 12, column: 3 } }, mobile: { outcome: 'pass', error: null } };
const RUN_PASS: Viewports = { desktop: { outcome: 'pass', error: null }, mobile: { outcome: 'pass', error: null } };
const RUN_INCONCLUSIVE: Viewports = { desktop: { outcome: 'inconclusive', error: { category: 'timeout', line: null, column: null } }, mobile: { outcome: 'pass', error: null } };

function checkRun(
  proposalId: string,
  artifactId: string,
  recordedBy: string,
  status: BrowserCheckStatus,
  recordedAt: number,
): ProposalCheckRun {
  const viewports = status === 'error' ? RUN_ERROR : status === 'pass' ? RUN_PASS : RUN_INCONCLUSIVE;
  return { id: crypto.randomUUID(), proposalId, artifactId, status, recordedAt, recordedBy, desktop: viewports.desktop, mobile: viewports.mobile };
}

async function count(h: Harness, table: string): Promise<number> {
  const row = await h.db.get<{ count: number }>(sql`SELECT COUNT(*) AS count FROM ${sql.raw(table)}`);
  return Number(row?.count ?? 0);
}

/** Write a run that references no proposal — the one shape the foreign key normally refuses. */
async function withProposalFksOff(h: Harness, write: () => Promise<void>): Promise<void> {
  if (h.db.dialect === 'postgres') {
    await h.db.exec('ALTER TABLE edit_proposal_check_runs DISABLE TRIGGER ALL');
    try {
      await write();
    } finally {
      await h.db.exec('ALTER TABLE edit_proposal_check_runs ENABLE TRIGGER ALL');
    }
    return;
  }
  await h.db.exec('PRAGMA foreign_keys = OFF');
  try {
    await write();
  } finally {
    await h.db.exec('PRAGMA foreign_keys = ON');
  }
}

describe('0037 proposal provenance migration', () => {
  it('adds provenance columns and proposal check tables over a populated database, leaving legacy rows ineligible', async () => {
    const dialect = TEST_POSTGRES_URL ? 'postgres' : 'sqlite';
    db = TEST_POSTGRES_URL ? await createEmptyPostgresDb() : await createDatabase({ sqlitePath: ':memory:' });

    // Every earlier migration is applied by hand, so 0037 is the only pending file.
    const earlier = migrationNames(dialect).filter((name) => name < MIGRATION);
    expect(migrationNames(dialect)).toContain(MIGRATION);
    for (const file of earlier) await db.exec(migrationText(dialect, file));
    await db.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
    for (const file of earlier) {
      await db.run(sql`INSERT INTO _migrations (name, applied_at) VALUES (${file}, ${Date.now()})`);
    }

    const now = Date.now();
    await db.run(sql`INSERT INTO users (id, email, created_at, is_operator) VALUES ('u37', 'legacy-proposer@example.com', ${now}, ${false})`);
    await db.run(sql`INSERT INTO artifacts (id, slug, owner_id, type, title, capabilities_json, public, agent_share_lock, current_version, created_at, updated_at)
      VALUES ('a37', 'legacy-proposal-doc', 'u37', 'text/markdown', 'Legacy doc', '[]', ${false}, ${false}, 2, ${now}, ${now})`);
    for (const version of [1, 2]) {
      await db.run(sql`INSERT INTO artifact_versions (id, artifact_id, version, title, type, content, content_sha256, byte_size, capabilities_json, created_via, created_at)
        VALUES (${'v37-' + version}, 'a37', ${version}, 'Legacy doc', 'text/markdown', ${'# legacy v' + version}, 'legacy', 10, '[]', 'web', ${now})`);
    }
    // A proposal written the pre-0037 way: none of the provenance columns exist yet.
    await db.run(sql`INSERT INTO edit_proposals (id, artifact_id, base_version, title, content, content_sha256, byte_size, status, author_id, author_via, created_at)
      VALUES ('p37', 'a37', 1, 'Legacy proposal', '# legacy proposal', 'legacy', 8, 'open', 'u37', 'web', ${now})`);

    await runMigrations(db);

    // The legacy row survives with its new columns NULL: unlinked, and without original hunks.
    const legacy = await db.get<Record<string, unknown>>(sql`SELECT * FROM edit_proposals WHERE id = 'p37'`);
    expect(legacy).toMatchObject({ title: 'Legacy proposal', base_version: 1, patches_json: null, predecessor_id: null, link_kind: null });

    // Re-running is a no-op, and every file is recorded exactly once.
    await runMigrations(db);
    const applied = await db.all<{ name: string }>(sql`SELECT name FROM _migrations ORDER BY name ASC`);
    expect(applied.map((row) => row.name)).toEqual(migrationNames(dialect));

    const repo = new Repo(db, dialect);
    expect(await repo.findProposal('p37')).toMatchObject({ patches: null, predecessorId: null, linkKind: null });
    // Stale (base v1, live v2) but with no hunks on record: never a reapply candidate.
    expect(await repo.listReapplicableProposals('a37', 2)).toEqual([]);

    // The new tables reference surviving rows, and a dangling proposal id is refused.
    const revision = proposal({ artifactId: 'a37', authorId: 'u37', predecessorId: 'p37', linkKind: 'revision' });
    await repo.insertProposal(revision);
    await repo.insertProposalCheckRun(checkRun('p37', 'a37', 'u37', 'error', now));
    expect(
      await repo.insertProposalCheckOutcome({
        artifactId: 'a37',
        proposalId: 'p37',
        kind: 'corrected_by_revision',
        resolvedAt: now,
        successorId: revision.id,
      }),
    ).toBe(true);
    await expect(repo.insertProposalCheckRun(checkRun('missing', 'a37', 'u37', 'pass', now))).rejects.toThrow();
    expect((await repo.listProposalSuccessors('p37')).map((row) => [row.id, row.linkKind])).toEqual([[revision.id, 'revision']]);
  });
});

describe('proposal lineage', () => {
  it('round-trips ordered patches and explicit links, and refuses links that leave the artifact', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'lineage-owner@example.com');
    const doc = await createArtifact(harness, owner);
    const other = await createArtifact(harness, owner);
    const repo = harness.repo;

    const hunks = [
      { search: '# v1\n', replace: '# v2\n' },
      { search: 'Regression doc', replace: 'Regression doc, revised' },
    ];
    const original = proposal({ artifactId: doc.id, authorId: owner.userId, patches: hunks });
    const revision = proposal({ artifactId: doc.id, authorId: owner.userId, predecessorId: original.id, linkKind: 'revision', content: '# v2\n' });
    const noHunks = proposal({ artifactId: doc.id, authorId: owner.userId, patches: [] });
    for (const row of [original, revision, noHunks]) await repo.insertProposal(row);

    // Hunks come back in order and byte-for-byte; an unlinked proposal reads back unlinked.
    expect(await repo.findProposal(original.id)).toMatchObject({ patches: hunks, predecessorId: null, linkKind: null });
    expect(await repo.findProposal(revision.id)).toMatchObject({ predecessorId: original.id, linkKind: 'revision', patches: null });
    // An empty hunk list is "no original hunks", never a reappliable empty patch.
    expect(await repo.findProposal(noHunks.id)).toMatchObject({ patches: null });
    // A caller written before 0037 omits the provenance fields entirely (undefined, not
    // null). Drizzle drops undefined parameters, so the row must still land with NULLs —
    // unlinked and ineligible — rather than as a shifted INSERT or a 500.
    const preProvenance = {
      ...proposal({ artifactId: doc.id, authorId: owner.userId }),
      patches: undefined,
      predecessorId: undefined,
      linkKind: undefined,
    } as unknown as EditProposal;
    await repo.insertProposal(preProvenance);
    expect(await repo.findProposal(preProvenance.id)).toMatchObject({ patches: null, predecessorId: null, linkKind: null });
    expect(await repo.listProposalSuccessors(preProvenance.id)).toEqual([]);

    const successors = await repo.listProposalSuccessors(original.id);
    expect(successors.map((row) => [row.id, row.linkKind, row.predecessorId])).toEqual([[revision.id, 'revision', original.id]]);
    expect(await repo.listProposalSuccessors(revision.id)).toEqual([]);

    // Lineage stays inside one artifact, and a link carries both of its fields.
    const foreign = proposal({ artifactId: other.id, authorId: owner.userId });
    await repo.insertProposal(foreign);
    await expect(
      repo.insertProposal(proposal({ artifactId: doc.id, authorId: owner.userId, predecessorId: foreign.id, linkKind: 'revision' })),
    ).rejects.toThrow(/does not exist on artifact/);
    await expect(
      repo.insertProposal(proposal({ artifactId: doc.id, authorId: owner.userId, predecessorId: 'never-created', linkKind: 'revision' })),
    ).rejects.toThrow(/does not exist on artifact/);
    await expect(repo.insertProposal(proposal({ artifactId: doc.id, authorId: owner.userId, linkKind: 'revision' }))).rejects.toThrow(/both/);
    await expect(repo.insertProposal(proposal({ artifactId: doc.id, authorId: owner.userId, predecessorId: original.id }))).rejects.toThrow(/both/);
    expect(await repo.listProposalSuccessors(original.id)).toHaveLength(1);

    // Stored hunks are re-validated on read: malformed or empty JSON reads as "no hunks".
    await harness.db.run(sql`UPDATE edit_proposals SET patches_json = '{"not":"hunks"}' WHERE id = ${original.id}`);
    await harness.db.run(sql`UPDATE edit_proposals SET patches_json = '[]' WHERE id = ${noHunks.id}`);
    expect((await repo.findProposal(original.id))?.patches).toBeNull();
    expect((await repo.findProposal(noHunks.id))?.patches).toBeNull();
  });
});

describe('reapplication', () => {
  it('inserts against the live version atomically, preserves the original, and refuses a moved version', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'reapply-owner@example.com');
    const doc = await createArtifact(harness, owner);
    const other = await createArtifact(harness, owner);
    const repo = harness.repo;
    const hunks = [{ search: '# v1', replace: '# v1\n\nReapplied' }];
    const reapplied = (predecessorId: string, baseVersion: number): EditProposal =>
      proposal({ artifactId: doc.id, authorId: owner.userId, predecessorId, linkKind: 'reapply', patches: hunks, baseVersion });
    const liveVersion = async (): Promise<number> => (await repo.findArtifactBySlug(doc.slug))!.currentVersion;

    const original = proposal({ artifactId: doc.id, authorId: owner.userId, patches: hunks, status: 'superseded', resolvedAt: clock });
    await repo.insertProposal(original);
    expect((await repo.listReapplicableProposals(doc.id, 1)).map((row) => row.id)).toEqual([original.id]);

    // Landed on the live version: based on it, linked to the original, hunks carried forward.
    const first = reapplied(original.id, 1);
    expect(await repo.insertReapplication(first, 1)).toEqual({ outcome: 'inserted', currentVersion: 1 });
    expect(await repo.findProposal(first.id)).toMatchObject({ baseVersion: 1, predecessorId: original.id, linkKind: 'reapply', patches: hunks, status: 'open' });
    // The original is untouched: still superseded with its own hunks, and the predecessor of exactly one row.
    expect(await repo.findProposal(original.id)).toMatchObject({ status: 'superseded', patches: hunks, predecessorId: null, linkKind: null });
    expect((await repo.listProposalSuccessors(original.id)).map((row) => row.id)).toEqual([first.id]);

    // A competing publish moves the artifact to v2: the same expected version now loses, and
    // nothing is written. Retried against v2, the same reapplication lands on v2.
    expect(await repo.commitVersion(doc.id, 1, versionInput(doc.id, 2, '# v2\n', 'Regression doc'))).toBe(true);
    const second = reapplied(original.id, 1);
    expect(await repo.insertReapplication(second, 1)).toEqual({ outcome: 'version_moved', currentVersion: 2 });
    expect(await repo.findProposal(second.id)).toBeUndefined();
    expect(await repo.insertReapplication(reapplied(original.id, 2), 2)).toEqual({ outcome: 'inserted', currentVersion: 2 });
    expect((await repo.listProposalSuccessors(original.id)).map((row) => row.baseVersion)).toEqual([1, 2]);

    // Racing a publish, both under the artifact lock: the commit always lands, and the
    // reapplication either wins the lock first or sees the commit and reports the move.
    const racing = reapplied(original.id, 2);
    const [committed, outcome] = await Promise.all([
      repo.commitVersion(doc.id, 2, versionInput(doc.id, 3, '# v3\n', 'Regression doc')),
      repo.insertReapplication(racing, 2),
    ]);
    expect(committed).toBe(true);
    expect([{ outcome: 'inserted', currentVersion: 2 }, { outcome: 'version_moved', currentVersion: 3 }]).toContainEqual(outcome);
    expect(await liveVersion()).toBe(3);
    expect((await repo.findProposal(racing.id)) !== undefined).toBe(outcome.outcome === 'inserted');

    // Ineligible originals: no hunks on record, still current, merged, or on another artifact.
    const current = await liveVersion();
    const noHunks = proposal({ artifactId: doc.id, authorId: owner.userId, status: 'superseded' });
    const upToDate = proposal({ artifactId: doc.id, authorId: owner.userId, patches: hunks, baseVersion: current });
    const merged = proposal({ artifactId: doc.id, authorId: owner.userId, patches: hunks, status: 'merged', mergedVersion: 2 });
    const foreign = proposal({ artifactId: other.id, authorId: owner.userId, patches: hunks, status: 'superseded' });
    for (const row of [noHunks, upToDate, merged, foreign]) await repo.insertProposal(row);
    for (const ineligible of [noHunks, upToDate, merged, foreign]) {
      expect(await repo.insertReapplication(reapplied(ineligible.id, current), current)).toEqual({ outcome: 'ineligible' });
    }
    // Only rows with hunks on record that sit behind the live version are candidates: the
    // superseded original qualifies; nothing without hunks, nothing current, nothing merged.
    const candidates = (await repo.listReapplicableProposals(doc.id, current)).map((row) => row.id);
    expect(candidates).toContain(original.id);
    for (const ineligible of [noHunks, upToDate, merged, foreign]) expect(candidates).not.toContain(ineligible.id);
    // The foreign row is a candidate on its own artifact, where it is superseded, not on `doc`.
    expect((await repo.listReapplicableProposals(other.id, 1)).map((row) => row.id)).toEqual([foreign.id]);

    // A soft-deleted artifact has nothing left to reapply onto.
    await repo.softDeleteArtifact(doc.id, Date.now(), Date.now());
    expect(await repo.insertReapplication(reapplied(original.id, current), current)).toEqual({ outcome: 'artifact_gone' });

    // A reapplication must be marked as one and based on the version it is compared against.
    await expect(repo.insertReapplication(proposal({ artifactId: doc.id, authorId: owner.userId, predecessorId: original.id, linkKind: 'revision' }), 3)).rejects.toThrow(/reapply/);
    await expect(repo.insertReapplication(reapplied(original.id, 2), 3)).rejects.toThrow(/cannot be compared against/);
  });
});

describe('proposal check runs', () => {
  it('keeps proposal findings off the published-version checks and bounded per proposal', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-checks-owner@example.com');
    const doc = await createArtifact(harness, owner, { type: 'text/html', content: '<!doctype html><html><body><h1>v1</h1></body></html>' });
    const repo = harness.repo;
    const selected = proposal({ artifactId: doc.id, authorId: owner.userId });
    const other = proposal({ artifactId: doc.id, authorId: owner.userId });
    for (const row of [selected, other]) await repo.insertProposal(row);

    // Startup findings land on the selected proposal only.
    const base = 1_700_000_000_000;
    await repo.insertProposalCheckRun(checkRun(selected.id, doc.id, owner.userId, 'error', base));
    const runs = await repo.listProposalCheckRuns(selected.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      proposalId: selected.id,
      artifactId: doc.id,
      status: 'error',
      recordedAt: base,
      recordedBy: owner.userId,
      desktop: { outcome: 'error', error: { category: 'runtime', line: 12, column: 3 } },
      mobile: { outcome: 'pass', error: null },
    });
    expect(await repo.listProposalCheckRuns(other.id)).toEqual([]);
    // Published-version checks and the share measurement are untouched.
    expect(await repo.listCheckRuns(doc.id)).toEqual([]);
    expect(await count(harness, 'artifact_check_runs')).toBe(0);
    expect(await count(harness, 'artifact_check_outcomes')).toBe(0);

    // Bounded: pruning keeps the newest runs of one proposal and leaves another's alone.
    for (let index = 1; index <= 12; index += 1) {
      await repo.insertProposalCheckRun(checkRun(selected.id, doc.id, owner.userId, 'pass', base + index));
    }
    await repo.insertProposalCheckRun(checkRun(other.id, doc.id, owner.userId, 'inconclusive', base + 100));
    expect(await repo.pruneProposalCheckRuns(selected.id, 10)).toBe(3);
    const kept = await repo.listProposalCheckRuns(selected.id);
    expect(kept.map((run) => run.recordedAt)).toEqual(Array.from({ length: 10 }, (_, index) => base + 3 + index));
    expect(kept.every((run) => run.status === 'pass')).toBe(true);
    expect((await repo.listProposalCheckRuns(other.id)).map((run) => run.status)).toEqual(['inconclusive']);

    // The published-run sanitizer applies on read: anything beyond enums and positions
    // degrades to a bare `other` error, so no message, URL or stack can be returned.
    await harness.db.run(
      sql`UPDATE edit_proposal_check_runs SET viewports_json = ${JSON.stringify({
        desktop: { outcome: 'error', error: { category: 'runtime', line: 1, column: 1, message: '<script>alert(1)</script>' } },
        mobile: { outcome: 'pass', stack: 'https://evil.example/x.js:1:2' },
      })} WHERE proposal_id = ${other.id}`,
    );
    const [raw] = await repo.listProposalCheckRuns(other.id);
    expect(raw?.desktop).toEqual({ outcome: 'error', error: { category: 'other', line: null, column: null } });
    expect(raw?.mobile).toEqual({ outcome: 'error', error: { category: 'other', line: null, column: null } });
    expect(JSON.stringify(raw)).not.toMatch(/<script>|evil\.example/);

    // Deleting a proposal cascades its runs; the sweep is defense in depth for rows that
    // only a replica with disabled constraints could leave behind.
    await harness.db.run(sql`DELETE FROM edit_proposals WHERE id = ${other.id}`);
    expect(await repo.listProposalCheckRuns(other.id)).toEqual([]);
    expect(await repo.deleteOrphanedProposalCheckRuns()).toBe(0);
    await withProposalFksOff(harness, async () => {
      await repo.insertProposalCheckRun(checkRun('orphaned-proposal', doc.id, owner.userId, 'error', base));
    });
    expect(await count(harness, 'edit_proposal_check_runs')).toBe(11);
    expect(await repo.deleteOrphanedProposalCheckRuns()).toBe(1);
    expect(await repo.deleteOrphanedProposalCheckRuns()).toBe(0);
    expect(await repo.listProposalCheckRuns(selected.id)).toHaveLength(10);
  });
});

describe('proposal check outcomes', () => {
  it('records each distinct outcome once per original proposal', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-outcomes-owner@example.com');
    const doc = await createArtifact(harness, owner);
    const repo = harness.repo;
    const original = proposal({ artifactId: doc.id, authorId: owner.userId });
    const revision = proposal({ artifactId: doc.id, authorId: owner.userId, predecessorId: original.id, linkKind: 'revision' });
    const reapplied = proposal({ artifactId: doc.id, authorId: owner.userId, predecessorId: original.id, linkKind: 'reapply' });
    const next = proposal({ artifactId: doc.id, authorId: owner.userId, predecessorId: reapplied.id, linkKind: 'revision' });
    for (const row of [original, revision, reapplied, next]) await repo.insertProposal(row);

    const corrected = { artifactId: doc.id, proposalId: original.id, kind: 'corrected_by_revision' as const, resolvedAt: 1000, successorId: revision.id };
    expect(await repo.insertProposalCheckOutcome(corrected)).toBe(true);
    // Re-recording (a retried merge, a repeated sweep) never counts the same original twice.
    expect(await repo.insertProposalCheckOutcome({ ...corrected, resolvedAt: 2000, successorId: reapplied.id })).toBe(false);
    expect(await repo.insertProposalCheckOutcome({ artifactId: doc.id, proposalId: original.id, kind: 'reapplied', resolvedAt: 3000, successorId: reapplied.id })).toBe(true);
    // A second original counts separately, even for the same kind.
    expect(await repo.insertProposalCheckOutcome({ artifactId: doc.id, proposalId: reapplied.id, kind: 'reapplied', resolvedAt: 4000, successorId: next.id })).toBe(true);

    const outcomes = await repo.listProposalCheckOutcomes(doc.id);
    expect(outcomes).toEqual([
      corrected,
      { artifactId: doc.id, proposalId: original.id, kind: 'reapplied', resolvedAt: 3000, successorId: reapplied.id },
      { artifactId: doc.id, proposalId: reapplied.id, kind: 'reapplied', resolvedAt: 4000, successorId: next.id },
    ]);
    expect(await repo.listProposalCheckOutcomes((await createArtifact(harness, owner)).id)).toEqual([]);
    // The published-version measurement is untouched.
    expect(await count(harness, 'artifact_check_outcomes')).toBe(0);
  });
});

describe('artifact purge', () => {
  it('removes proposal check runs and outcomes with their artifact and nothing else', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'proposal-purge-owner@example.com');
    const doc = await createArtifact(harness, owner);
    const other = await createArtifact(harness, owner);
    const repo = harness.repo;
    const hunks = [{ search: '# v1', replace: '# v2' }];
    const docOriginal = proposal({ artifactId: doc.id, authorId: owner.userId, patches: hunks, status: 'superseded' });
    const otherOriginal = proposal({ artifactId: other.id, authorId: owner.userId, patches: hunks, status: 'superseded' });
    for (const row of [docOriginal, otherOriginal]) await repo.insertProposal(row);
    const docReapplied = proposal({ artifactId: doc.id, authorId: owner.userId, predecessorId: docOriginal.id, linkKind: 'reapply', patches: hunks });
    const otherReapplied = proposal({ artifactId: other.id, authorId: owner.userId, predecessorId: otherOriginal.id, linkKind: 'reapply', patches: hunks });
    expect(await repo.insertReapplication(docReapplied, 1)).toMatchObject({ outcome: 'inserted' });
    expect(await repo.insertReapplication(otherReapplied, 1)).toMatchObject({ outcome: 'inserted' });
    for (const [row, artifactId, successor] of [
      [docOriginal, doc.id, docReapplied.id],
      [otherOriginal, other.id, otherReapplied.id],
    ] as const) {
      await repo.insertProposalCheckRun(checkRun(row.id, artifactId, owner.userId, 'error', 1));
      await repo.insertProposalCheckOutcome({ artifactId, proposalId: row.id, kind: 'reapplied', resolvedAt: 1, successorId: successor });
    }
    expect(await count(harness, 'edit_proposal_check_runs')).toBe(2);
    expect(await count(harness, 'edit_proposal_check_outcomes')).toBe(2);

    expect(await repo.purgeArtifact(doc.id)).toBe(true);
    expect(await repo.findProposal(docOriginal.id)).toBeUndefined();
    expect(await repo.findProposal(docReapplied.id)).toBeUndefined();
    expect(await repo.listProposalCheckRuns(docOriginal.id)).toEqual([]);
    expect(await repo.listProposalCheckOutcomes(doc.id)).toEqual([]);
    expect(await repo.listProposalSuccessors(docOriginal.id)).toEqual([]);
    expect(await count(harness, 'edit_proposal_check_runs')).toBe(1);
    expect(await count(harness, 'edit_proposal_check_outcomes')).toBe(1);

    // The other artifact keeps its rows, and a second purge has nothing left to claim.
    expect((await repo.listProposalCheckRuns(otherOriginal.id)).map((run) => run.proposalId)).toEqual([otherOriginal.id]);
    expect((await repo.listProposalCheckOutcomes(other.id)).map((outcome) => [outcome.proposalId, outcome.successorId])).toEqual([[otherOriginal.id, otherReapplied.id]]);
    expect(await repo.purgeArtifact(doc.id)).toBe(false);
  });
});

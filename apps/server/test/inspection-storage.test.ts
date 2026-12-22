/**
 * Automated inspection storage (migration 0044): latest sanitized summary per exact published
 * artifact/version/hash and capture key, expiring scheduling claims, stale/pruned rejection,
 * bounded retention, legal-hold expiry exemption and clean pruning/purge deletion — all
 * independent of human browser-check runs and outcomes.
 */

import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildInspectSummary, inspectSummarySchema, type InspectSummary } from '@curio/shared';
import type { InspectionTrigger } from '../src/db/types.js';
import {
  Repo,
  INSPECTION_SUMMARY_TTL_MS,
  MAX_AUTOMATED_INSPECTION_SUMMARIES_PER_VERSION,
  MAX_INSPECTION_CLAIM_TTL_MS,
} from '../src/db/repo.js';
import { createDatabase, runMigrations, type Db } from '../src/db/index.js';
import {
  TEST_POSTGRES_URL,
  closeTestDb,
  createEmptyPostgresDb,
  createHarness,
  type Harness,
} from './helpers.js';
import { createArtifact, signIn, webRequest } from './support.js';

let harness: Harness | undefined;
let db: Db | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (harness) await harness.close();
  harness = undefined;
  if (db) await closeTestDb(db);
  db = undefined;
});

const JOB_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_JOB_ID = '22222222-2222-4222-8222-222222222222';
const BASE = 1_700_000_000_000;

function diagnostics() {
  return {
    entries: [],
    console_error_count: 0,
    page_error_count: 0,
    failed_request_count: 0,
    csp_violation_count: 0,
    visible_text_chars: 12,
    visible_media: 0,
    sampled_nodes: 4,
    truncated: false,
    interactive_total: 0,
    interactive_unnamed: 0,
    images_total: 0,
    images_without_alt: 0,
    lang_missing: false,
    accessibility_hints: [],
    capability_limitations: ['storage_disabled' as const],
  };
}

function makeSummary(input: {
  slug: string;
  version: number;
  sha: string;
  viewport?: 'desktop' | 'mobile' | { width: number; height: number };
  theme?: 'light' | 'dark';
  jobId?: string;
  status?: 'ok' | 'render_failed' | 'unavailable';
}): InspectSummary {
  const status = input.status ?? 'ok';
  const errorCode = status === 'render_failed' ? 'render_failed' : status === 'unavailable' ? 'inspector_unavailable' : undefined;
  return buildInspectSummary({
    job_id: input.jobId ?? JOB_ID,
    provenance: {
      source_kind: 'artifact',
      artifact: input.slug,
      version: input.version,
      content_sha256: input.sha,
    },
    status,
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    viewport: input.viewport ?? 'desktop',
    theme: input.theme ?? 'light',
    capture_count: status === 'ok' ? 1 : 0,
    capture_bytes: status === 'ok' ? 64 : 0,
    step_count: 0,
    elapsed_ms: 250,
    diagnostics: diagnostics(),
  });
}

async function writeSummary(
  h: Harness,
  input: {
    artifactId: string;
    slug: string;
    version: number;
    sha: string;
    viewport?: 'desktop' | 'mobile' | { width: number; height: number };
    theme?: 'light' | 'dark';
    trigger?: InspectionTrigger;
    recordedAt?: number;
    expiresAt?: number;
    claimId?: string;
    jobId?: string;
    status?: 'ok' | 'render_failed' | 'unavailable';
  },
) {
  return h.repo.upsertInspectionSummary({
    artifactId: input.artifactId,
    version: input.version,
    contentSha256: input.sha,
    trigger: input.trigger ?? 'publish',
    summary: makeSummary({
      slug: input.slug,
      version: input.version,
      sha: input.sha,
      ...(input.viewport !== undefined ? { viewport: input.viewport } : {}),
      ...(input.theme !== undefined ? { theme: input.theme } : {}),
      ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    }),
    recordedAt: input.recordedAt ?? BASE,
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.claimId !== undefined ? { claimId: input.claimId } : {}),
  });
}

async function count(h: Harness, table: string): Promise<number> {
  const row = await h.db.get<{ count: number }>(sql`SELECT COUNT(*) AS count FROM ${sql.raw(table)}`);
  return Number(row?.count ?? 0);
}

describe('0044 automated inspection storage migration', () => {
  it('adds the paired summary and claim tables over a fresh database on the active dialect', async () => {
    const dialect = TEST_POSTGRES_URL ? 'postgres' : 'sqlite';
    db = TEST_POSTGRES_URL ? await createEmptyPostgresDb() : await createDatabase({ sqlitePath: ':memory:' });
    await runMigrations(db);
    const tables = await db.all<{ name: string }>(
      sql`SELECT name FROM sqlite_master WHERE type = 'table'`,
    ).catch(async () => {
      const rows = await db!.all<{ tablename: string }>(
        sql`SELECT tablename FROM pg_tables WHERE schemaname = current_schema()`,
      );
      return rows.map((row) => ({ name: row.tablename }));
    });
    const names = tables.map((row) => row.name);
    expect(names).toContain('artifact_inspection_summaries');
    expect(names).toContain('artifact_inspection_claims');
    if (dialect === 'sqlite') {
      const columns = await db.all<{ name: string }>(sql`PRAGMA table_info(artifact_inspection_summaries)`);
      expect(columns.map((column) => column.name)).toEqual(
        expect.arrayContaining(['artifact_id', 'version', 'content_sha256', 'viewport_key', 'trigger', 'recorded_at', 'expires_at', 'summary_json']),
      );
    }
    // Re-running is a no-op.
    await runMigrations(db);
  });
});

describe('latest sanitized summaries', () => {
  it('stores independent desktop/mobile summaries for the exact version hash with trigger, timestamp and expiry', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'inspect-storage-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const version = await harness.repo.findVersion(artifact.id, 1);
    expect(version).toBeTruthy();
    const sha = version!.contentSha256;

    const desktop = await writeSummary(harness, {
      artifactId: artifact.id,
      slug: artifact.slug,
      version: 1,
      sha,
      trigger: 'publish',
      recordedAt: BASE,
    });
    expect(desktop.outcome).toBe('stored');
    const mobile = await writeSummary(harness, {
      artifactId: artifact.id,
      slug: artifact.slug,
      version: 1,
      sha,
      viewport: 'mobile',
      trigger: 'schedule',
      recordedAt: BASE + 10,
    });
    expect(mobile.outcome).toBe('stored');

    const stored = await harness.repo.listInspectionSummaries(artifact.id, { version: 1, now: BASE + 20 });
    expect(stored).toHaveLength(2);
    expect(stored.map((entry) => entry.viewportKey).sort()).toEqual([
      'desktop:1280x800:light:',
      'mobile:390x844:light:',
    ]);
    const desktopRow = stored.find((entry) => entry.viewportKey.startsWith('desktop'))!;
    expect(desktopRow).toMatchObject({
      artifactId: artifact.id,
      version: 1,
      contentSha256: sha,
      trigger: 'publish',
      recordedAt: BASE,
      expiresAt: BASE + INSPECTION_SUMMARY_TTL_MS,
    });
    expect(desktopRow.summary.status).toBe('ok');
    // Raw row holds only the sanitized summary JSON; no image data or raw strings.
    const raw = await harness.db.get<Record<string, unknown>>(
      sql`SELECT summary_json FROM artifact_inspection_summaries WHERE artifact_id = ${artifact.id} AND viewport_key = ${desktopRow.viewportKey}`,
    );
    expect(String(raw?.summary_json)).not.toMatch(/base64|raw_text|<script>/);
    expect(JSON.parse(String(raw?.summary_json))).toEqual(desktopRow.summary);

    // Newer completion replaces only its own capture key, and a late older completion cannot overwrite it.
    const newer = await writeSummary(harness, {
      artifactId: artifact.id,
      slug: artifact.slug,
      version: 1,
      sha,
      recordedAt: BASE + 100,
      jobId: OTHER_JOB_ID,
    });
    expect(newer.outcome).toBe('stored');
    const late = await writeSummary(harness, {
      artifactId: artifact.id,
      slug: artifact.slug,
      version: 1,
      sha,
      recordedAt: BASE + 50,
    });
    expect(late).toEqual({ outcome: 'stale', recordedAt: BASE + 100 });
    const fetched = await harness.repo.findInspectionSummary({
      artifactId: artifact.id,
      version: 1,
      contentSha256: sha,
      viewportKey: 'desktop:1280x800:light:',
    });
    expect(fetched).toMatchObject({ jobId: OTHER_JOB_ID, recordedAt: BASE + 100 });
    expect(fetched?.summary.job_id).toBe(OTHER_JOB_ID);
    // The untouched mobile row survives.
    expect(
      (
        await harness.repo.findInspectionSummary({
          artifactId: artifact.id,
          version: 1,
          contentSha256: sha,
          viewportKey: 'mobile:390x844:light:',
        })
      )?.recordedAt,
    ).toBe(BASE + 10);
  });

  it('rejects non-published, interactive, comparison, malformed and raw-shape summaries before writing', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'inspect-reject-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const sha = (await harness.repo.findVersion(artifact.id, 1))!.contentSha256;
    const base = await writeSummary(harness, {
      artifactId: artifact.id,
      slug: artifact.slug,
      version: 1,
      sha,
    });
    expect(base.outcome).toBe('stored');

    const draft = inspectSummaryForTest({
      job_id: JOB_ID,
      source_kind: 'draft',
      content_sha256: sha,
      status: 'ok',
      visual_judgment: 'required',
      viewport_kind: 'desktop',
      viewport_width: 1280,
      viewport_height: 800,
      theme: 'light',
      capture_count: 1,
      capture_bytes: 10,
      step_count: 0,
      elapsed_ms: 10,
      diagnostics: diagnosticsSummary(),
    });
    await expect(
      harness.repo.upsertInspectionSummary({
        artifactId: artifact.id,
        version: 1,
        contentSha256: sha,
        trigger: 'publish',
        summary: draft,
        recordedAt: BASE + 1,
      }),
    ).rejects.toThrow(/published artifact/i);

    const proposal = makeSummary({
      slug: artifact.slug,
      version: 1,
      sha,
    });
    const proposalSummary = inspectSummaryForTest({
      ...proposal,
      source_kind: 'proposal',
      artifact: artifact.slug,
      proposal_id: 'proposal-1',
      proposal_side: 'staged',
      base_version: 1,
      version: undefined,
    });
    await expect(
      harness.repo.upsertInspectionSummary({
        artifactId: artifact.id,
        version: 1,
        contentSha256: sha,
        trigger: 'publish',
        summary: proposalSummary,
        recordedAt: BASE + 1,
      }),
    ).rejects.toThrow(/published artifact/i);

    const interactive = inspectSummaryForTest({
      ...proposal,
      version: 1,
      step_count: 1,
    });
    await expect(
      harness.repo.upsertInspectionSummary({
        artifactId: artifact.id,
        version: 1,
        contentSha256: sha,
        trigger: 'publish',
        summary: interactive,
        recordedAt: BASE + 1,
      }),
    ).rejects.toThrow(/interactive/i);

    const comparison = inspectSummaryForTest({
      ...proposal,
      version: 1,
      compare_version: 2,
      compare_content_sha256: 'b'.repeat(64),
      comparison: {
        changed: false,
        pixel_diff_count: 0,
        total_pixels: 1280 * 800,
        diff_ratio: 0,
        pixel_threshold: 0.1,
        max_diff_ratio: 0.01,
        ignore_antialiasing: true,
      },
    });
    await expect(
      harness.repo.upsertInspectionSummary({
        artifactId: artifact.id,
        version: 1,
        contentSha256: sha,
        trigger: 'publish',
        summary: comparison,
        recordedAt: BASE + 1,
      }),
    ).rejects.toThrow(/comparison/i);

    const withRaw = { ...proposal, raw_text: 'artifact body', image_base64: 'AQ==' } as unknown as InspectSummary;
    await expect(
      harness.repo.upsertInspectionSummary({
        artifactId: artifact.id,
        version: 1,
        contentSha256: sha,
        trigger: 'manual',
        summary: withRaw,
        recordedAt: BASE + 1,
      }),
    ).rejects.toThrow(/Invalid inspection summary/i);
    await expect(
      harness.repo.upsertInspectionSummary({
        artifactId: artifact.id,
        version: 1,
        contentSha256: sha,
        trigger: 'bogus' as InspectionTrigger,
        summary: proposal,
        recordedAt: BASE + 1,
      }),
    ).rejects.toThrow(/trigger/i);

    // Only the one valid desktop row remains.
    expect(await harness.repo.listInspectionSummaries(artifact.id, { now: BASE + 10 })).toHaveLength(1);
  });

  it('rejects stale/pruned results under concurrency and bounds summaries per exact version', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'inspect-stale-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const sha = (await harness.repo.findVersion(artifact.id, 1))!.contentSha256;

    // Wrong hash or missing version never writes.
    const wrongHash = 'b'.repeat(64);
    expect(
      await writeSummary(harness, {
        artifactId: artifact.id,
        slug: artifact.slug,
        version: 1,
        sha: wrongHash,
      }),
    ).toEqual({ outcome: 'hash_mismatch' });
    expect(
      await writeSummary(harness, {
        artifactId: artifact.id,
        slug: artifact.slug,
        version: 99,
        sha,
      }),
    ).toEqual({ outcome: 'source_pruned' });
    expect(await count(harness, 'artifact_inspection_summaries')).toBe(0);

    // Concurrent completions race on the same key: the newest recordedAt wins deterministically.
    const results = await Promise.all(
      [BASE + 30, BASE + 10, BASE + 20, BASE + 40].map((recordedAt) =>
        writeSummary(harness!, {
          artifactId: artifact.id,
          slug: artifact.slug,
          version: 1,
          sha,
          recordedAt,
          jobId: recordedAt % 2 === 0 ? OTHER_JOB_ID : JOB_ID,
        }),
      ),
    );
    expect(results.some((result) => result.outcome === 'stored')).toBe(true);
    const winner = await harness.repo.findInspectionSummary({
      artifactId: artifact.id,
      version: 1,
      contentSha256: sha,
      viewportKey: 'desktop:1280x800:light:',
    });
    expect(winner?.recordedAt).toBe(BASE + 40);

    // Bound per exact version/hash: newest capture summaries are kept.
    for (let index = 0; index < 6; index += 1) {
      const result = await writeSummary(harness, {
        artifactId: artifact.id,
        slug: artifact.slug,
        version: 1,
        sha,
        viewport: { width: 500 + index, height: 500 },
        recordedAt: BASE + 100 + index,
      });
      expect(result.outcome).toBe('stored');
    }
    const kept = await harness.repo.listInspectionSummaries(artifact.id, { version: 1, now: BASE + 200 });
    expect(kept).toHaveLength(MAX_AUTOMATED_INSPECTION_SUMMARIES_PER_VERSION);
    expect(kept.map((entry) => entry.recordedAt).sort()).toEqual([BASE + 102, BASE + 103, BASE + 104, BASE + 105]);

    // Soft-deleting/pruning the artifact source rejects even valid-looking completions.
    await harness.repo.softDeleteArtifact(artifact.id, BASE + 500, BASE + 900);
    expect(
      await writeSummary(harness, {
        artifactId: artifact.id,
        slug: artifact.slug,
        version: 1,
        sha,
        viewport: 'mobile',
        recordedAt: BASE + 600,
      }),
    ).toEqual({ outcome: 'source_pruned' });
  });
});

describe('expiring scheduling claims', () => {
  it.skipIf(!TEST_POSTGRES_URL).each(['release', 'expiry'])('serializes PostgreSQL %s against a completing claim', async (mode) => {
    const h = harness = await createHarness();
    const owner = await signIn(h, 'claim-race@example.com');
    const { id, slug } = await createArtifact(h, owner, { content: '# claim' });
    const sha = (await h.repo.findVersion(id, 1))!.contentSha256;
    const claim = { artifactId: id, version: 1, contentSha256: sha, claimId: 'race' };
    expect(await h.repo.acquireInspectionClaim({ ...claim, trigger: 'publish', now: BASE, expiresAt: BASE + 100 }))
      .toMatchObject({ outcome: 'claimed' });
    let removal: Promise<number> | undefined;
    const completed = await h.repo.transaction(async (tx) => {
      const run = tx.query.run.bind(tx.query);
      vi.spyOn(tx.query, 'run').mockImplementation(async (query) => {
        if (new PgDialect().sqlToQuery(query).sql.startsWith('INSERT INTO artifact_inspection_summaries')) {
          // Pause immediately before INSERT until the other connection either deletes
          // the claim or is demonstrably blocked by this transaction (no timing race).
          let done = false;
          removal = (mode === 'release' ? h.repo.releaseInspectionClaim(id, 1, sha, 'race').then(Number)
            : h.repo.deleteExpiredInspectionClaims(BASE + 100)).finally(() => { done = true; });
          await vi.waitFor(async () => {
            const row = await tx.query.get<{ blocked: boolean }>(sql`SELECT EXISTS (
              SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
            ) AS blocked`);
            expect(done || row?.blocked).toBe(true);
          }, { timeout: 3000, interval: 10 });
        }
        return run(query);
      });
      return tx.upsertInspectionSummary({ ...claim, trigger: 'publish', recordedAt: BASE + 1,
        summary: makeSummary({ slug, version: 1, sha }) });
    });
    expect(completed.outcome).toBe('stored');
    expect(await removal).toBe(0);
    expect(await count(h, 'artifact_inspection_summaries')).toBe(1);
  });

  it('deduplicates duplicate claims, replaces expired claims atomically and rejects late completions', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'inspect-claim-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const sha = (await harness.repo.findVersion(artifact.id, 1))!.contentSha256;

    const first = await harness.repo.acquireInspectionClaim({
      artifactId: artifact.id,
      version: 1,
      contentSha256: sha,
      trigger: 'publish',
      now: BASE,
      expiresAt: BASE + 60_000,
      claimId: 'claim-1',
    });
    expect(first.outcome).toBe('claimed');
    if (first.outcome !== 'claimed') throw new Error('expected claim');
    expect(first.claim).toMatchObject({ claimId: 'claim-1', trigger: 'publish', claimedAt: BASE, expiresAt: BASE + 60_000 });

    // Live duplicate is blocked until expiry.
    expect(
      await harness.repo.acquireInspectionClaim({
        artifactId: artifact.id,
        version: 1,
        contentSha256: sha,
        trigger: 'schedule',
        now: BASE + 1_000,
        expiresAt: BASE + 61_000,
        claimId: 'claim-2',
      }),
    ).toEqual({ outcome: 'already_claimed', expiresAt: BASE + 60_000 });

    // Exactly at expiry a new holder atomically takes over; the old holder can no longer release.
    const takeover = await harness.repo.acquireInspectionClaim({
      artifactId: artifact.id,
      version: 1,
      contentSha256: sha,
      trigger: 'schedule',
      now: BASE + 60_000,
      expiresAt: BASE + 120_000,
      claimId: 'claim-2',
    });
    expect(takeover.outcome).toBe('claimed');
    expect(await harness.repo.releaseInspectionClaim(artifact.id, 1, sha, 'claim-1')).toBe(false);
    expect(await harness.repo.releaseInspectionClaim(artifact.id, 1, sha, 'claim-2')).toBe(true);

    // Old claim completion is rejected after takeover and cannot overwrite a stored result.
    const freshClaim = await harness.repo.acquireInspectionClaim({
      artifactId: artifact.id,
      version: 1,
      contentSha256: sha,
      trigger: 'publish',
      now: BASE + 200_000,
      expiresAt: BASE + 260_000,
      claimId: 'claim-3',
    });
    expect(freshClaim.outcome).toBe('claimed');
    await expect(
      writeSummary(harness, {
        artifactId: artifact.id,
        slug: artifact.slug,
        version: 1,
        sha,
        recordedAt: BASE + 200_500,
        claimId: 'claim-1',
      }),
    ).resolves.toEqual({ outcome: 'claim_lost' });
    expect(await count(harness, 'artifact_inspection_summaries')).toBe(0);

    // Completion after expiry is late even when nobody took over yet.
    const stored = await writeSummary(harness, {
      artifactId: artifact.id,
      slug: artifact.slug,
      version: 1,
      sha,
      recordedAt: BASE + 260_000,
      claimId: 'claim-3',
    });
    expect(stored).toEqual({ outcome: 'claim_lost' });

    // A timely completion stores and consumes the matching claim; replaying it is claim_lost.
    const timely = await harness.repo.acquireInspectionClaim({
      artifactId: artifact.id,
      version: 1,
      contentSha256: sha,
      trigger: 'publish',
      now: BASE + 300_000,
      expiresAt: BASE + 360_000,
      claimId: 'claim-4',
    });
    expect(timely.outcome).toBe('claimed');
    expect(
      (
        await writeSummary(harness, {
          artifactId: artifact.id,
          slug: artifact.slug,
          version: 1,
          sha,
          recordedAt: BASE + 300_500,
          claimId: 'claim-4',
        })
      ).outcome,
    ).toBe('stored');
    expect(await count(harness, 'artifact_inspection_claims')).toBe(0);
    expect(
      await writeSummary(harness, {
        artifactId: artifact.id,
        slug: artifact.slug,
        version: 1,
        sha,
        recordedAt: BASE + 300_600,
        claimId: 'claim-4',
      }),
    ).toEqual({ outcome: 'claim_lost' });
    expect(await harness.repo.releaseInspectionClaim(artifact.id, 1, sha, 'claim-4')).toBe(false);

    // Pruned source / wrong hash cannot be claimed; TTL and timestamp bounds are enforced.
    expect(
      await harness.repo.acquireInspectionClaim({
        artifactId: artifact.id,
        version: 9,
        contentSha256: sha,
        trigger: 'publish',
        now: BASE,
        expiresAt: BASE + 1_000,
      }),
    ).toEqual({ outcome: 'source_pruned' });
    expect(
      await harness.repo.acquireInspectionClaim({
        artifactId: artifact.id,
        version: 1,
        contentSha256: 'c'.repeat(64),
        trigger: 'publish',
        now: BASE,
        expiresAt: BASE + 1_000,
      }),
    ).toEqual({ outcome: 'hash_mismatch' });
    await expect(
      harness.repo.acquireInspectionClaim({
        artifactId: artifact.id,
        version: 1,
        contentSha256: sha,
        trigger: 'publish',
        now: BASE,
        expiresAt: BASE + MAX_INSPECTION_CLAIM_TTL_MS + 1,
      }),
    ).rejects.toThrow(/TTL/i);

    // Expired claims can be swept.
    const expiring = await harness.repo.acquireInspectionClaim({
      artifactId: artifact.id,
      version: 1,
      contentSha256: sha,
      trigger: 'publish',
      now: BASE + 400_000,
      expiresAt: BASE + 401_000,
      claimId: 'claim-expire',
    });
    expect(expiring.outcome).toBe('claimed');
    expect(await harness.repo.deleteExpiredInspectionClaims(BASE + 400_999)).toBe(0);
    expect(await harness.repo.deleteExpiredInspectionClaims(BASE + 401_000)).toBe(1);
  });
});

describe('pruning, retention, legal hold and purge isolation', () => {
  it.skipIf(Boolean(TEST_POSTGRES_URL))('truncates more versions than the SQLite bind limit and cleans inspection rows', async () => {
    const h = harness = await createHarness();
    const owner = await signIn(h, 'inspect-many@example.com');
    const artifact = await createArtifact(h, owner, { content: '# v1' });
    const sha = (await h.repo.findVersion(artifact.id, 1))!.contentSha256;
    await writeSummary(h, { artifactId: artifact.id, slug: artifact.slug, version: 1, sha });
    const opts = await h.db.all<{ compile_options: string }>(sql`PRAGMA compile_options`);
    const limit = Number(opts.find((row) => row.compile_options.startsWith('MAX_VARIABLE_NUMBER='))?.compile_options.split('=')[1] ?? 32766);
    const newest = limit + 3;
    await h.db.run(sql`WITH RECURSIVE seq(n) AS (SELECT 2 UNION ALL SELECT n+1 FROM seq WHERE n < ${newest})
      INSERT INTO artifact_versions (id, artifact_id, version, title, type, content_sha256, byte_size, created_via, created_at)
      SELECT 'bulk-' || n, ${artifact.id}, n, 'bulk', 'text/plain', ${sha}, 0, 'web', ${BASE} FROM seq`);
    const removed = await h.repo.truncateOldestVersions(artifact.id, 2);
    expect(removed).toHaveLength(limit + 1);
    expect(removed.at(-1)).toBe(newest - 2);
    expect((await h.repo.listVersionMetadata(artifact.id)).map((v) => v.version)).toEqual([newest, newest - 1]);
    expect(await count(h, 'artifact_inspection_summaries')).toBe(0);
  });

  it('commits bulk truncation after a failed inspection statement and sweeps both orphan tables', async () => {
    const h = harness = await createHarness();
    const owner = await signIn(h, 'inspect-truncate@example.com');
    const artifact = await createArtifact(h, owner, { content: '# v1' });
    const sha = (await h.repo.findVersion(artifact.id, 1))!.contentSha256;
    await writeSummary(h, { artifactId: artifact.id, slug: artifact.slug, version: 1, sha });
    await h.repo.acquireInspectionClaim({
      artifactId: artifact.id, version: 1, contentSha256: sha, trigger: 'publish', now: BASE, expiresAt: BASE + 1000,
    });
    const response = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT', body: { content: '# v2', parent_version: 1 },
    });
    expect(response.status).toBe(200);
    // A real statement failure aborts the PostgreSQL transaction until rollback to savepoint.
    const cleanup = vi.spyOn(Repo.prototype, 'deleteInspectionClaimsForVersions').mockImplementationOnce(async function (this: Repo) {
      await this.query.run(sql`DELETE FROM nonexistent_inspection_table`);
      return 0;
    });
    expect(await h.repo.truncateOldestVersions(artifact.id, 1)).toEqual([1]);
    expect(cleanup).toHaveBeenCalledOnce();
    expect((await h.repo.listVersionMetadata(artifact.id)).map((v) => v.version)).toEqual([2]);
    expect(await count(h, 'artifact_inspection_claims')).toBe(1);
    expect(await h.repo.deleteOrphanedInspectionSummaries()).toBe(1);
    expect(await count(h, 'artifact_inspection_claims')).toBe(0);
    expect(await count(h, 'artifact_inspection_summaries')).toBe(0);
  });

  it('rolling version pruning removes only that version summaries/claims and leaves human outcomes intact', async () => {
    harness = await createHarness({ env: { MAX_VERSIONS_PER_ARTIFACT: '2' } });
    const owner = await signIn(harness, 'inspect-prune-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const sha1 = (await harness.repo.findVersion(artifact.id, 1))!.contentSha256;

    expect(
      (
        await writeSummary(harness, {
          artifactId: artifact.id,
          slug: artifact.slug,
          version: 1,
          sha: sha1,
          recordedAt: BASE,
        })
      ).outcome,
    ).toBe('stored');
    expect(
      (
        await harness.repo.acquireInspectionClaim({
          artifactId: artifact.id,
          version: 1,
          contentSha256: sha1,
          trigger: 'publish',
          now: BASE,
          expiresAt: BASE + 60_000,
          claimId: 'claim-v1',
        })
      ).outcome,
    ).toBe('claimed');

    // Human browser-check run + content-free outcome for v1: only the run goes with the version.
    await harness.repo.insertCheckRun({
      id: crypto.randomUUID(),
      artifactId: artifact.id,
      version: 1,
      status: 'error',
      recordedAt: BASE + 1,
      recordedBy: owner.userId,
      desktop: { outcome: 'error', error: { category: 'runtime', line: 1, column: 1 } },
      mobile: { outcome: 'pass', error: null },
    });
    expect(
      await harness.repo.insertCheckOutcome({
        artifactId: artifact.id,
        failedVersion: 1,
        resolution: 'uncorrected_at_share',
        resolvedAt: BASE + 2,
        passingVersion: null,
        correctedAfterShareAt: null,
      }),
    ).toBe(true);

    const v2 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v2\n', parent_version: 1 },
    });
    expect(v2.status, JSON.stringify(v2.body)).toBe(200);
    // v1 still exists and keeps its summary until v3 pushes it out of the window.
    expect(await harness.repo.listInspectionSummaries(artifact.id, { version: 1, now: BASE + 10 })).toHaveLength(1);

    const v3 = await webRequest(harness, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { content: '# v3\n', parent_version: 2 },
    });
    expect(v3.status, JSON.stringify(v3.body)).toBe(200);
    expect(await harness.repo.listInspectionSummaries(artifact.id, { version: 1, includeExpired: true })).toEqual([]);
    expect(await count(harness, 'artifact_inspection_summaries')).toBe(0);
    expect(await count(harness, 'artifact_inspection_claims')).toBe(0);
    expect(await count(harness, 'artifact_check_runs')).toBe(0);
    // Human outcome measurements are never touched by automated-summary pruning.
    expect(await count(harness, 'artifact_check_outcomes')).toBe(1);
  });

  it.each([
    ['true', 'deleteInspectionSummariesForVersions'], ['false', 'deleteInspectionSummariesForVersions'],
    ['true', 'deleteInspectionClaimsForVersions'], ['false', 'deleteInspectionClaimsForVersions'],
  ] as const)('recovers failed post-commit cleanup with inspection enabled=%s: %s', async (enabled, method) => {
    const h = harness = await createHarness({ env: { MAX_VERSIONS_PER_ARTIFACT: '1', INSPECTION_ENABLED: enabled } });
    const owner = await signIn(h, 'inspect-recover@example.com');
    const artifact = await createArtifact(h, owner, { content: '# v1' });
    const sha = (await h.repo.findVersion(artifact.id, 1))!.contentSha256;
    await writeSummary(h, { artifactId: artifact.id, slug: artifact.slug, version: 1, sha });
    await h.repo.acquireInspectionClaim({
      artifactId: artifact.id, version: 1, contentSha256: sha, trigger: 'publish', now: BASE, expiresAt: BASE + 1000,
    });
    const cleanup = vi.spyOn(Repo.prototype, method).mockRejectedValueOnce(new Error('offline'));
    const response = await webRequest(h, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT', body: { content: '# v2', parent_version: 1 },
    });
    expect(response.status).toBe(200);
    expect(await h.repo.findVersion(artifact.id, 2)).toBeTruthy();
    expect(await h.repo.findVersion(artifact.id, 1)).toBeFalsy();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(await count(h, 'artifact_inspection_claims')).toBe(1);
    expect(await h.repo.deleteOrphanedInspectionSummaries()).toBe(1);
    expect(await count(h, 'artifact_inspection_claims')).toBe(0);
    expect(await count(h, 'artifact_inspection_summaries')).toBe(0);
  });

  it.each(['refresh', 'hold'])('rechecks expiry candidates after an intervening %s', async (change) => {
    const h = harness = await createHarness();
    const owner = await signIn(h, 'inspect-race@example.com');
    const artifact = await createArtifact(h, owner, { content: '# v1' });
    const sha = (await h.repo.findVersion(artifact.id, 1))!.contentSha256;
    const source = { artifactId: artifact.id, slug: artifact.slug, version: 1, sha };
    await writeSummary(h, { ...source, expiresAt: BASE + 100 });
    const select = h.repo.query.all.bind(h.repo.query);
    const candidates = vi.spyOn(h.repo.query, 'all').mockImplementationOnce(async (query) => {
      const rows = await select(query);
      if (change === 'refresh') {
        await writeSummary(h, { ...source, jobId: OTHER_JOB_ID, recordedAt: BASE + 101 });
      } else {
        await h.repo.setArtifactLegalHold(artifact.id, true, 'Litigation', BASE + 101);
      }
      return rows;
    });
    expect(await h.repo.deleteExpiredInspectionSummaries(BASE + 101)).toBe(0);
    candidates.mockRestore();
    expect(await h.repo.listInspectionSummaries(artifact.id, { includeExpired: true })).toMatchObject([
      { jobId: change === 'refresh' ? OTHER_JOB_ID : JOB_ID },
    ]);
  });

  it('expiry cleanup skips legal-hold artifacts and purge removes summaries/claims with the artifact', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'inspect-expiry-owner@example.com');
    const held = await createArtifact(harness, owner, { title: 'Held doc', content: '# held\n' });
    const other = await createArtifact(harness, owner, { title: 'Other doc', content: '# other\n' });
    const heldSha = (await harness.repo.findVersion(held.id, 1))!.contentSha256;
    const otherSha = (await harness.repo.findVersion(other.id, 1))!.contentSha256;

    await writeSummary(harness, {
      artifactId: held.id,
      slug: held.slug,
      version: 1,
      sha: heldSha,
      recordedAt: BASE,
      expiresAt: BASE + 1_000,
    });
    await writeSummary(harness, {
      artifactId: other.id,
      slug: other.slug,
      version: 1,
      sha: otherSha,
      recordedAt: BASE,
      expiresAt: BASE + 1_000,
    });
    await harness.repo.acquireInspectionClaim({
      artifactId: other.id,
      version: 1,
      contentSha256: otherSha,
      trigger: 'publish',
      now: BASE,
      expiresAt: BASE + 2_000,
      claimId: 'claim-other',
    });
    await harness.repo.insertCheckRun({
      id: crypto.randomUUID(),
      artifactId: other.id,
      version: 1,
      status: 'pass',
      recordedAt: BASE,
      recordedBy: owner.userId,
      desktop: { outcome: 'pass', error: null },
      mobile: { outcome: 'pass', error: null },
    });

    // Before expiry nothing is listed as active once expired; includeExpired still exposes rows.
    expect(await harness.repo.listInspectionSummaries(other.id, { now: BASE + 2_000 })).toEqual([]);
    expect(await harness.repo.listInspectionSummaries(other.id, { includeExpired: true })).toHaveLength(1);

    await harness.repo.setArtifactLegalHold(held.id, true, 'Litigation', BASE);
    expect(await harness.repo.deleteExpiredInspectionSummaries(BASE + 2_500)).toBe(1);
    expect((await harness.repo.listInspectionSummaries(held.id, { includeExpired: true }))).toHaveLength(1);
    expect(await harness.repo.listInspectionSummaries(other.id, { includeExpired: true })).toEqual([]);
    // Human check runs are untouched by summary expiry cleanup.
    expect(await count(harness, 'artifact_check_runs')).toBe(1);

    // Legal hold blocks purge and leaves the summary in place.
    await harness.repo.softDeleteArtifact(held.id, BASE + 3_000, BASE + 4_000);
    expect(await harness.repo.purgeArtifact(held.id)).toBe(false);
    expect(await harness.repo.listInspectionSummaries(held.id, { includeExpired: true })).toHaveLength(1);

    // Purge of the unheld artifact deletes its summary/claim and leaves the held artifact intact.
    expect(await harness.repo.purgeArtifact(other.id)).toBe(true);
    expect(await harness.repo.listInspectionSummaries(other.id, { includeExpired: true })).toEqual([]);
    expect(await count(harness, 'artifact_inspection_claims')).toBe(0);
    expect(await harness.repo.findArtifactById(held.id, { includeDeleted: true })).toBeTruthy();

    // Releasing hold allows expiry cleanup (or purge) to cleanly delete held artifact rows.
    await harness.repo.setArtifactLegalHold(held.id, false, null, BASE + 5_000);
    expect(await harness.repo.deleteExpiredInspectionSummaries(BASE + 5_000)).toBe(1);
    expect(await count(harness, 'artifact_inspection_summaries')).toBe(0);
  });

  it('orphan sweeps clean summaries/claims whose exact version or hash is gone', async () => {
    harness = await createHarness();
    const owner = await signIn(harness, 'inspect-orphan-owner@example.com');
    const artifact = await createArtifact(harness, owner, { content: '# v1\n' });
    const sha = (await harness.repo.findVersion(artifact.id, 1))!.contentSha256;
    await writeSummary(harness, {
      artifactId: artifact.id,
      slug: artifact.slug,
      version: 1,
      sha,
      recordedAt: BASE,
    });
    // Simulate a replica that removed the version without the cleanup hook.
    await harness.db.run(sql`DELETE FROM artifact_versions WHERE artifact_id = ${artifact.id} AND version = 1`);
    expect(await harness.repo.deleteOrphanedInspectionSummaries()).toBe(1);
    expect(await count(harness, 'artifact_inspection_summaries')).toBe(0);
    expect(await harness.repo.deleteOrphanedInspectionSummaries()).toBe(0);
  });
});

/** Build a valid schema summary from raw fields (throws if the fixture itself is invalid). */
function inspectSummaryForTest(value: unknown): InspectSummary {
  return inspectSummarySchema.parse(value);
}

function diagnosticsSummary() {
  return {
    entry_count: 0,
    console_error_count: 0,
    page_error_count: 0,
    failed_request_count: 0,
    csp_violation_count: 0,
    visible_text_chars: 12,
    visible_media: 0,
    sampled_nodes: 4,
    truncated: false,
    interactive_total: 0,
    interactive_unnamed: 0,
    images_total: 0,
    images_without_alt: 0,
    lang_missing: false,
    accessibility_hint_count: 0,
    accessibility_hint_kinds: [],
    capability_limitations: ['storage_disabled'],
  };
}


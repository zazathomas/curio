/**
 * Phase 4 bulk-export read batching (assessment item 4.1).
 *
 * A bulk export pins the current version of every authorized candidate. Phase 1 read those
 * versions one statement at a time, so the SQL work of an export grew with the size of the
 * library. Phase 4 resolves exact `(artifactId, version)` pairs in bounded chunks through a
 * narrow export projection. This suite measures the serial baseline and the batched path on
 * the live repository - SQLite by default and Postgres when `TEST_DATABASE_URL` is set - and
 * prints statement counts, returned payload bytes and elapsed time for the 20, 50 and 101
 * item fixtures (101 is the Phase 1 library). Timings are reported, never asserted: the
 * assertions cover statement counts, chunk bounds, projection, row order and byte totals.
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/index.js';
import { MAX_VERSION_REF_LOOKUP, type ExportVersionRow, type VersionRef } from '../src/db/repo.js';
import { BULK_VERSION_CHUNK, MAX_BULK_PAYLOAD_READ_BYTES, planVersionReadGroups } from '../src/services/export.js';
import { createHarness, type Harness } from './helpers.js';
import { signIn } from './support.js';
let harness: Harness | undefined;
let tempDir = '';

afterEach(async () => {
  vi.restoreAllMocks();
  if (harness) await harness.close();
  harness = undefined;
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = '';
});

/* ------------------------------ measurement ------------------------------ */

const VERSION_PAYLOAD_COLUMNS = ['content', 'files_json', 'compiled_js'] as const;

/** The narrow shape both reads produce, so a serial row and a batched row compare directly. */
type NarrowVersion = Pick<
  ExportVersionRow,
  'artifactId' | 'version' | 'title' | 'type' | 'language' | 'content' | 'files'
>;

function narrow(row: ExportVersionRow | NarrowVersion): NarrowVersion {
  return {
    artifactId: row.artifactId,
    version: row.version,
    title: row.title,
    type: row.type,
    language: row.language,
    content: row.content,
    files: row.files,
  };
}

/** Column list of a statement that reads `artifact_versions` directly; null for every other statement. */
function versionColumns(statement: string): string[] | null {
  const match = /\bselect\s+([\s\S]*?)\s+from\s+"?artifact_versions"?\b/i.exec(statement);
  if (!match) return null;
  return match[1]!.split(',').map((column) => column.trim());
}

/** Payload bytes carried by rows returned from `artifact_versions`. */
function payloadBytesOf(rows: Record<string, unknown>[]): number {
  return rows.reduce(
    (total, row) =>
      total +
      VERSION_PAYLOAD_COLUMNS.reduce(
        (rowBytes, column) => rowBytes + (typeof row[column] === 'string' ? Buffer.byteLength(row[column] as string) : 0),
        0,
      ),
    0,
  );
}

interface VersionStatement {
  /** Columns the statement selected. */
  columns: string[];
  /** Exact `(artifact_id, version)` predicates the statement ANDed together. */
  pairs: number;
  /** Payload bytes that statement returned. */
  payloadBytes: number;
}

interface Trace {
  /** Statements executed. */
  statements: number;
  /** Statements that read `artifact_versions` directly. */
  versionStatements: VersionStatement[];
  /** Payload bytes every recorded statement returned. */
  payloadBytes: number;
}

interface StatementLog {
  reset: () => void;
  trace: () => Promise<Trace>;
}

/**
 * Records what the adapter executes as SQL text compiled with the adapter's own dialect.
 * Like the metadata-read tracer, it watches the methods each adapter implements natively
 * (Postgres resolves `get()` through `all()`).
 */
function statementLog(db: Db): StatementLog {
  const dialect = db.dialect === 'postgres' ? new PgDialect() : new SQLiteSyncDialect();
  const text = (query: SQL): string => dialect.sqlToQuery(query).sql;
  const spies = [vi.spyOn(db, 'all'), vi.spyOn(db, 'run'), ...(db.dialect === 'sqlite' ? [vi.spyOn(db, 'get')] : [])];
  return {
    reset: () => spies.forEach((spy) => spy.mockClear()),
    trace: async () => {
      let statements = 0;
      let payloadBytes = 0;
      const versionStatements: VersionStatement[] = [];
      for (const spy of spies) {
        for (const [index, [query]] of spy.mock.calls.entries()) {
          statements += 1;
          const statement = text(query);
          const columns = versionColumns(statement);
          if (!columns) continue;
          const result = spy.mock.results[index];
          const rows =
            result?.type === 'return'
              ? ((await result.value) as unknown)
              : undefined;
          const returned = (Array.isArray(rows) ? rows : rows === undefined ? [] : [rows]) as Record<string, unknown>[];
          const bytes = payloadBytesOf(returned);
          payloadBytes += bytes;
          versionStatements.push({
            columns,
            pairs: (statement.match(/\bversion\s*=/gi) ?? []).length,
            payloadBytes: bytes,
          });
        }
      }
      return { statements, versionStatements, payloadBytes };
    },
  };
}

interface Measured<T> {
  result: T;
  trace: Trace;
  /** Median of the recorded runs; reported for comparison only. */
  medianMs: number;
}

/** Run an operation three times on a fresh log and report the last trace plus the median duration. */
async function measure<T>(log: StatementLog, run: () => Promise<T>, repeats = 3): Promise<Measured<T>> {
  const durations: number[] = [];
  let result!: T;
  let trace!: Trace;
  for (let index = 0; index < repeats; index += 1) {
    log.reset();
    const started = performance.now();
    result = await run();
    durations.push(performance.now() - started);
    trace = await log.trace();
  }
  durations.sort((left, right) => left - right);
  return { result, trace, medianMs: durations[Math.floor(durations.length / 2)]! };
}

/* -------------------------------- fixtures -------------------------------- */

let seedClock = 0;

interface SeededArtifact {
  id: string;
  slug: string;
  version: number;
}

/** Insert one versioned artifact straight into the repository (the Phase 1 library shape). */
async function seedArtifact(
  h: Harness,
  ownerId: string,
  slug: string,
  options: { content?: string; files?: Record<string, string>; compiledJs?: string } = {},
): Promise<SeededArtifact> {
  const id = randomUUID();
  const files = options.files ?? null;
  const type = files ? 'application/vnd.curio.react' : 'text/markdown';
  const title = `Library item ${slug}`;
  const content = files ? null : (options.content ?? `# ${title}\n\nBody.\n`);
  const createdAt = Date.now() + (seedClock += 1);
  await h.repo.insertArtifact({ id, slug, ownerId, type, title, capabilities: [], createdAt });
  await h.repo.insertVersion({
    id: randomUUID(),
    artifactId: id,
    version: 1,
    title,
    type,
    language: files ? 'tsx' : 'markdown',
    ...(content === null ? {} : { content }),
    ...(files ? { files } : {}),
    ...(options.compiledJs ? { compiledJs: options.compiledJs } : {}),
    contentSha256: '0'.repeat(64),
    byteSize: (content ? Buffer.byteLength(content, 'utf8') : 0) + (files ? Buffer.byteLength(JSON.stringify(files), 'utf8') : 0),
    capabilities: [],
    createdBy: ownerId,
    createdVia: 'web',
    createdAt,
  });
  return { id, slug, version: 1 };
}

/**
 * The authorized candidate order a bulk export lists: owned artifacts by immutable ID
 * descending, across the repository's 100-row pages (never by mutable activity).
 */
async function authorizedCandidates(h: Harness, ownerId: string): Promise<{ id: string; slug: string; version: number }[]> {
  const emails = await h.repo.allEmailsForUser(ownerId);
  const candidates: { id: string; slug: string; version: number }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await h.repo.listArtifacts({
      scope: 'mine',
      userId: ownerId,
      emails,
      limit: 100,
      orderById: true,
      ...(cursor ? { cursor } : {}),
    });
    for (const item of page.items) candidates.push({ id: item.id, slug: item.slug, version: item.currentVersion });
    if (!page.nextCursor || page.items.length === 0) break;
    cursor = page.nextCursor;
  }
  return candidates;
}

function chunkRefs(refs: VersionRef[]): VersionRef[][] {
  const chunks: VersionRef[][] = [];
  for (let offset = 0; offset < refs.length; offset += BULK_VERSION_CHUNK) {
    chunks.push(refs.slice(offset, offset + BULK_VERSION_CHUNK));
  }
  return chunks;
}

async function serialRead(h: Harness, refs: VersionRef[]): Promise<NarrowVersion[]> {
  const rows: NarrowVersion[] = [];
  for (const ref of refs) {
    const version = await h.repo.findVersion(ref.artifactId, ref.version);
    // A missing version stays missing, exactly as the batched lookup leaves it absent.
    if (version) rows.push(narrow(version));
  }
  return rows;
}

async function batchedRead(h: Harness, refs: VersionRef[]): Promise<{ rows: ExportVersionRow[]; groups: number[] }> {
  // Pass 1: cheap size metadata per bounded chunk, exactly as the export service budgets it.
  const sized: { ref: VersionRef; byteSize: number }[] = [];
  for (const chunk of chunkRefs(refs)) {
    const sizes = await h.repo.findVersionSizes(chunk);
    const byRef = new Map(sizes.map((row) => [`${row.artifactId}:${row.version}`, row.byteSize]));
    for (const ref of chunk) {
      const byteSize = byRef.get(`${ref.artifactId}:${ref.version}`);
      if (byteSize !== undefined) sized.push({ ref, byteSize });
    }
  }
  // Pass 2: payloads, in byte-aware groups that the shared planner produced.
  const rows: ExportVersionRow[] = [];
  const groups = planVersionReadGroups(sized);
  for (const group of groups) rows.push(...(await h.repo.findVersionsByRefs(group.map((entry) => entry.ref))));
  return { rows, groups: groups.map((group) => group.length) };
}

/* --------------------------------- suites --------------------------------- */

describe('bulk export exact-version reads (4.1)', () => {
  it('resolves 20, 50 and 101 pinned versions in bounded chunks instead of one statement each', async () => {
    harness = await createHarness();
    const h = harness;
    const owner = await signIn(h, 'phase4-batch-owner@example.com');
    for (let index = 1; index <= 101; index += 1) {
      await seedArtifact(
        h,
        owner.userId,
        `phase4-library-${String(index).padStart(3, '0')}`,
        { content: `# Library item ${index} of 101\n\nBody text for the Phase 1 fixture.\n` },
      );
    }

    const candidates = await authorizedCandidates(h, owner.userId);
    expect(candidates).toHaveLength(101);
    const refs = candidates.map((candidate) => ({ artifactId: candidate.id, version: candidate.version }));
    const log = statementLog(h.db);
    const rows: string[] = [`dialect=${h.db.dialect} chunk=${BULK_VERSION_CHUNK}`];

    for (const size of [20, 50, 101]) {
      const fixtureRefs = refs.slice(0, size);
      const chunks = chunkRefs(fixtureRefs);
      const serial = await measure(log, () => serialRead(h, fixtureRefs));
      const batched = await measure(log, () => batchedRead(h, fixtureRefs));

      // The Phase 1 baseline: one full-row statement per artifact.
      expect(serial.trace.versionStatements).toHaveLength(size);
      expect(serial.trace.statements).toBe(size);
      expect(serial.trace.versionStatements.every((statement) => statement.columns.join(',') === '*')).toBe(true);

      // Phase 4, pass 1: one cheap 3-column size statement per bounded chunk, no payload.
      const sizeStatements = batched.trace.versionStatements.filter(
        (statement) => statement.columns.join(',') === 'artifact_id,version,byte_size',
      );
      const payloadStatements = batched.trace.versionStatements.filter(
        (statement) => statement.columns.join(',') === 'artifact_id,version,title,type,language,content,files_json',
      );
      expect(sizeStatements).toHaveLength(chunks.length);
      expect(sizeStatements.map((statement) => statement.pairs)).toEqual(chunks.map((chunk) => chunk.length));
      expect(sizeStatements.every((statement) => statement.payloadBytes === 0)).toBe(true);

      // Phase 4, pass 2: one narrow payload statement per byte-bounded group. Small rows
      // still batch exactly like the chunk, so the SQL work stays chunk-shaped.
      expect(payloadStatements).toHaveLength(chunks.length);
      expect(batched.result.groups).toEqual(chunks.map((chunk) => chunk.length));
      expect(payloadStatements.map((statement) => statement.pairs)).toEqual(batched.result.groups);
      expect(batched.trace.statements).toBe(chunks.length * 2);
      for (const statement of [...sizeStatements, ...payloadStatements]) {
        expect(statement.pairs).toBeLessThanOrEqual(BULK_VERSION_CHUNK);
        expect(statement.columns).not.toContain('*');
        expect(statement.columns).not.toContain('compiled_js');
        expect(statement.columns).not.toContain('content_sha256');
      }

      // Same rows, same order, same payload bytes - only the number of statements changed.
      const serialRows = serial.result.map(narrow);
      expect(batched.result.rows.map(narrow)).toEqual(serialRows);
      expect(batched.result.rows.map((row) => row.artifactId)).toEqual(fixtureRefs.map((ref) => ref.artifactId));
      expect(batched.trace.payloadBytes).toBe(serial.trace.payloadBytes);
      // A payload statement retains at most one budgeted group, never the whole library.
      const peakPayloadBytes = Math.max(...payloadStatements.map((statement) => statement.payloadBytes));
      expect(peakPayloadBytes).toBeLessThanOrEqual(MAX_BULK_PAYLOAD_READ_BYTES);

      rows.push(
        `fixture=${size} serial.statements=${serial.trace.statements} serial.payload_bytes=${serial.trace.payloadBytes} serial.ms=${serial.medianMs.toFixed(1)} ` +
          `batched.size_statements=${sizeStatements.length} batched.payload_statements=${payloadStatements.length} ` +
          `batched.payload_bytes=${batched.trace.payloadBytes} batched.peak_statement_payload_bytes=${peakPayloadBytes} batched.ms=${batched.medianMs.toFixed(1)}`,
      );
    }

    // A bulk export chunk must fit inside the repository's one-statement parameter cap.
    expect(BULK_VERSION_CHUNK).toBeLessThanOrEqual(MAX_VERSION_REF_LOOKUP);

    // A bundle library shows the projection's saving: compiled JS is never read to export source.
    const bundles: SeededArtifact[] = [];
    for (let index = 0; index < 5; index += 1) {
      bundles.push(
        await seedArtifact(h, owner.userId, `phase4-bundle-${index}`, {
          files: { 'App.tsx': `export default function App() { return <main>bundle ${index}</main>; }` },
          compiledJs: '/* compiled */' + 'x'.repeat(4_000 + index),
        }),
      );
    }
    const bundleRefs = bundles.map((bundle) => ({ artifactId: bundle.id, version: bundle.version }));
    const serialBundles = await measure(log, () => serialRead(h, bundleRefs));
    const batchedBundles = await measure(log, () => batchedRead(h, bundleRefs));
    expect(batchedBundles.result.rows.map(narrow)).toEqual(serialBundles.result.map(narrow));
    expect(batchedBundles.trace.payloadBytes).toBeLessThan(serialBundles.trace.payloadBytes);
    rows.push(
      `fixture=bundles(5) serial.statements=${serialBundles.trace.statements} serial.payload_bytes=${serialBundles.trace.payloadBytes} ` +
        `batched.payload_statements=${batchedBundles.result.groups.length} batched.payload_bytes=${batchedBundles.trace.payloadBytes} ` +
        `skipped_compiled_js_bytes=${serialBundles.trace.payloadBytes - batchedBundles.trace.payloadBytes}`,
    );

    // Skewed sizes: rows whose payload alone exceeds the read budget must never arrive in one
    // statement. Metadata bounds the peak before any payload is fetched.
    const skewedBytes = 9 * 1024 * 1024;
    const skewedPrefix = '# Skewed\n\n';
    const skewed: SeededArtifact[] = [];
    for (let index = 0; index < 3; index += 1) {
      skewed.push(
        await seedArtifact(h, owner.userId, `phase4-skewed-${index}`, {
          content: skewedPrefix + 'S'.repeat(skewedBytes - Buffer.byteLength(skewedPrefix, 'utf8')),
        }),
      );
    }
    const skewedRefs = skewed.map((item) => ({ artifactId: item.id, version: item.version }));
    const serialSkewed = await measure(log, () => serialRead(h, skewedRefs));
    const batchedSkewed = await measure(log, () => batchedRead(h, skewedRefs));
    const skewedPayloads = batchedSkewed.trace.versionStatements.filter(
      (statement) => statement.columns.join(',') === 'artifact_id,version,title,type,language,content,files_json',
    );
    expect(batchedSkewed.result.groups).toEqual([1, 1, 1]);
    expect(skewedPayloads).toHaveLength(3);
    expect(batchedSkewed.result.rows.map(narrow)).toEqual(serialSkewed.result.map(narrow));
    expect(batchedSkewed.trace.payloadBytes).toBe(serialSkewed.trace.payloadBytes);
    const skewedPeak = Math.max(...skewedPayloads.map((statement) => statement.payloadBytes));
    // One oversized row at a time, not the whole chunk: peak stays at the largest single row.
    expect(skewedPeak).toBeLessThanOrEqual(Math.max(MAX_BULK_PAYLOAD_READ_BYTES, skewedBytes));
    expect(skewedPeak).toBeLessThan(serialSkewed.trace.payloadBytes);
    rows.push(
      `fixture=skewed(3x9MiB) serial.statements=${serialSkewed.trace.statements} serial.payload_bytes=${serialSkewed.trace.payloadBytes} ` +
        `batched.payload_statements=${batchedSkewed.result.groups.length} batched.payload_bytes=${batchedSkewed.trace.payloadBytes} ` +
        `batched.peak_statement_payload_bytes=${skewedPeak} budget_bytes=${MAX_BULK_PAYLOAD_READ_BYTES}`,
    );

    // Reproducible evidence for the report; durations vary by machine and are never asserted.
    console.log(['Phase 4 bulk export read batching (medians are observations, not limits):', ...rows].join('\n'));
  }, 60_000);

  it('bulk export service pins 120 candidates through the same bounded chunks and order', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'curio-phase4-batch-'));
    const jobDump = path.join(tempDir, 'job.json');
    const entry = path.join(tempDir, 'worker.mjs');
    await writeFile(
      entry,
      [
        "import { writeFileSync } from 'node:fs';",
        "let input = '';",
        'for await (const chunk of process.stdin) input += chunk;',
        'const job = JSON.parse(input);',
        `writeFileSync(${JSON.stringify(jobDump)}, JSON.stringify(job));`,
        'process.stdout.write(JSON.stringify({',
        '  ok: true,',
        '  job_id: job.job_id,',
        "  filename: 'curio-export.zip',",
        "  mime: 'application/zip',",
        `  data_base64: Buffer.from('PK\\u0003\\u0004phase4').toString('base64'),`,
        '}));',
        '',
      ].join('\n'),
      'utf8',
    );
    harness = await createHarness({ env: { EXPORT_WORKER_ENTRY: entry } });
    const h = harness;
    const owner = await signIn(h, 'phase4-batch-service@example.com');
    const seeded: SeededArtifact[] = [];
    for (let index = 0; index < 120; index += 1) {
      seeded.push(await seedArtifact(h, owner.userId, `phase4-service-${String(index + 1).padStart(3, '0')}`));
    }
    const slugById = new Map(seeded.map((item) => [item.id, item.slug]));

    const chunkSizes: number[] = [];
    const sizeChunkSizes: number[] = [];
    const callOrder: string[] = [];
    const refsSeen: VersionRef[] = [];
    const findSizes = h.repo.findVersionSizes.bind(h.repo);
    vi.spyOn(h.repo, 'findVersionSizes').mockImplementation(async (refs) => {
      sizeChunkSizes.push(refs.length);
      callOrder.push(`sizes:${refs.length}`);
      return findSizes(refs);
    });
    const findVersions = h.repo.findVersionsByRefs.bind(h.repo);
    vi.spyOn(h.repo, 'findVersionsByRefs').mockImplementation(async (refs) => {
      chunkSizes.push(refs.length);
      callOrder.push(`payload:${refs.length}`);
      refsSeen.push(...refs);
      return findVersions(refs);
    });
    const perVersion = vi.spyOn(h.repo, 'findVersion');

    const response = await h.app.fetch(
      new Request('http://localhost:3000/api/v1/exports/bulk', {
        method: 'POST',
        headers: {
          cookie: `curio_session=${owner.cookie}`,
          origin: h.config.baseUrl,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ scope: 'mine' }),
      }),
    );
    expect(response.status).toBe(200);

    // One lookup per chunk, never one per artifact. Size metadata is read for the whole
    // candidate set before the first payload statement, so the byte cap needs no payloads.
    expect(perVersion).not.toHaveBeenCalled();
    const expectedChunks = chunkRefs(seedRefs(seeded)).map((chunk) => chunk.length);
    expect(sizeChunkSizes).toEqual(expectedChunks);
    expect(chunkSizes).toEqual(expectedChunks);
    expect(Math.max(...sizeChunkSizes, ...chunkSizes)).toBeLessThanOrEqual(BULK_VERSION_CHUNK);
    expect(callOrder).toEqual([
      ...expectedChunks.map((size) => `sizes:${size}`),
      ...expectedChunks.map((size) => `payload:${size}`),
    ]);

    // The worker job holds every candidate exactly once, in the order the chunks were read.
    const job = JSON.parse(await readFile(jobDump, 'utf8')) as {
      format: string;
      options?: { bulk?: boolean };
      artifacts: { slug: string; version: number }[];
    };
    expect(job.format).toBe('zip');
    expect(job.options).toMatchObject({ bulk: true });
    expect(job.artifacts.map((artifact) => artifact.slug)).toEqual(refsSeen.map((ref) => slugById.get(ref.artifactId)));
    expect(job.artifacts).toHaveLength(120);
    expect(job.artifacts.every((artifact) => artifact.version === 1)).toBe(true);

    const audits = await h.repo.listAudit({ action: 'exports.bulk' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ scope: 'mine', artifacts: 120 });
  }, 60_000);
});

function seedRefs(items: SeededArtifact[]): VersionRef[] {
  // Only the count matters: the recorded chunk sizes are compared against the same chunking.
  return items.map((item) => ({ artifactId: item.id, version: item.version }));
}

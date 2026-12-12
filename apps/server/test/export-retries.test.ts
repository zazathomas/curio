/**
 * Optional 24-hour idempotency for single and bulk exports.
 *
 * These suites call the export service directly (route rollout comes later) and assert that a
 * lost-response retry or a parallel pair runs the no-network worker and writes the audit row
 * exactly once, that the original version/scope is pinned, that failures and missing result
 * files are replayed without a second dispatch, and that revoked access to any pinned input
 * denies the replay before stored bytes are released.
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../src/context.js';
import { IDEMPOTENCY_TTL_MS, idempotencyInputHash } from '../src/services/idempotency.js';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
let tempDir = '';

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = '';
});

interface Fixture {
  h: Harness;
  dispatchLog: string;
  retryDir: string;
}

/**
 * Harness with a stand-in worker that appends its job id to a dispatch log, so the tests can
 * prove exactly one job reached the sandbox. A failing worker exits before writing a result.
 */
async function fixture(options: { fail?: boolean; workerTimeoutMs?: number } = {}): Promise<Fixture> {
  tempDir = await mkdtemp(path.join(tmpdir(), 'curio-export-retries-'));
  const dispatchLog = path.join(tempDir, 'dispatch.log');
  const entry = path.join(tempDir, 'worker.mjs');
  const lines = [
    "import { appendFileSync } from 'node:fs';",
    "let input = '';",
    'for await (const chunk of process.stdin) input += chunk;',
    'const job = JSON.parse(input);',
    `appendFileSync(${JSON.stringify(dispatchLog)}, job.job_id + '\\n');`,
  ];
  if (options.fail) {
    lines.push("process.stderr.write('worker boom\\n');", 'process.exit(1);');
  } else {
    lines.push(
      'const bulk = job.options?.bulk === true;',
      "const body = Buffer.from('EXPORT:' + job.artifacts.map(function (a) { return a.slug + '@' + a.version; }).join(','));",
      "const filename = bulk ? 'curio-export.zip' : job.artifacts[0].slug + '-v' + job.artifacts[0].version + '.' + job.format;",
      'process.stdout.write(JSON.stringify({',
      '  ok: true,',
      '  job_id: job.job_id,',
      '  filename: filename,',
      "  mime: bulk ? 'application/zip' : 'application/octet-stream',",
      "  data_base64: body.toString('base64'),",
      '}));',
    );
  }
  await writeFile(entry, lines.join('\n'), 'utf8');
  const queueDir = path.join(tempDir, 'queue');
  harness = await createHarness({
    env: {
      EXPORT_WORKER_ENTRY: entry,
      EXPORT_QUEUE_DIR: queueDir,
      ...(options.workerTimeoutMs ? { EXPORT_WORKER_TIMEOUT_MS: String(options.workerTimeoutMs) } : {}),
    },
  });
  return { h: harness, dispatchLog, retryDir: path.join(queueDir, 'retries') };
}

async function webActor(h: Harness, session: Session): Promise<Actor> {
  return {
    kind: 'human',
    userId: session.userId,
    email: session.email,
    user: (await h.repo.findUserById(session.userId)) ?? null,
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

async function dispatches(f: Fixture): Promise<number> {
  try {
    return (await readFile(f.dispatchLog, 'utf8')).split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

async function resultFiles(f: Fixture): Promise<string[]> {
  return (await readdir(f.retryDir).catch(() => [] as string[])).filter((name) => name.endsWith('.bin'));
}

describe('single export idempotency', () => {
  it('replays one export, audit row and bounded spool file after a lost response', async () => {
    const f = await fixture();
    const owner = await signIn(f.h, 'export-retry-owner@example.com');
    const artifact = await createArtifact(f.h, owner, { content: '# Secret body\n' });
    const actor = await webActor(f.h, owner);

    const first = await f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'single-key');
    const second = await f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'single-key');

    expect(second.filename).toBe(first.filename);
    expect(second.contentType).toBe(first.contentType);
    expect(second.format).toBe('docx');
    expect(second.version).toBe(1);
    expect(Buffer.from(second.body).equals(Buffer.from(first.body))).toBe(true);
    expect(await dispatches(f)).toBe(1);
    expect(await f.h.repo.listAudit({ action: 'artifact.exported' })).toHaveLength(1);

    const record = await f.h.repo.findIdempotencyRecord(owner.userId, 'export.artifact', 'single-key');
    expect(record).toBeTruthy();
    expect(record!.expiresAt - record!.createdAt).toBe(IDEMPOTENCY_TTL_MS);
    // The replay reference stays content-free: ids, version, format, size and a hash only.
    expect(record!.referenceJson).not.toContain('Secret body');
    expect(record!.referenceJson).not.toContain(owner.email);

    const files = await resultFiles(f);
    expect(files).toHaveLength(1);
    const file = path.join(f.retryDir, files[0]!);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(f.retryDir)).mode & 0o777).toBe(0o700);
    expect(Buffer.from(await readFile(file)).equals(Buffer.from(first.body))).toBe(true);
  });

  it('commits one export under parallel retries', async () => {
    const f = await fixture();
    const owner = await signIn(f.h, 'export-retry-race@example.com');
    const artifact = await createArtifact(f.h, owner);
    const actor = await webActor(f.h, owner);

    const [first, second] = await Promise.all([
      f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'race-key'),
      f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'race-key'),
    ]);

    expect(second.filename).toBe(first.filename);
    expect(Buffer.from(second.body).equals(Buffer.from(first.body))).toBe(true);
    expect(await dispatches(f)).toBe(1);
    expect(await f.h.repo.listAudit({ action: 'artifact.exported' })).toHaveLength(1);
  });

  it('pins the original version and rejects mismatched reuse of the key', async () => {
    const f = await fixture();
    const owner = await signIn(f.h, 'export-retry-pinned@example.com');
    const artifact = await createArtifact(f.h, owner, { content: '# v1\n' });
    const actor = await webActor(f.h, owner);

    const first = await f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'pinned-key');
    expect(first.version).toBe(1);
    const published = await webRequest(f.h, owner, `/api/v1/artifacts/${artifact.slug}`, {
      method: 'PUT',
      body: { parent_version: 1, content: '# v2\n' },
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);

    const replay = await f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'pinned-key');
    expect(replay.version).toBe(1);
    expect(Buffer.from(replay.body).equals(Buffer.from(first.body))).toBe(true);
    expect(await dispatches(f)).toBe(1);
    expect(await f.h.repo.listAudit({ action: 'artifact.exported' })).toHaveLength(1);

    await expect(
      f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'pdf' }, 'pinned-key'),
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_mismatch' });
    expect(await dispatches(f)).toBe(1);
  });

  it('replays a failed export without re-dispatching and without leaking worker diagnostics', async () => {
    const f = await fixture({ fail: true });
    const owner = await signIn(f.h, 'export-retry-failure@example.com');
    const artifact = await createArtifact(f.h, owner);
    const actor = await webActor(f.h, owner);

    const firstFailure = await f.h.curio.deps.exports
      .exportArtifact(actor, artifact.slug, { format: 'docx' }, 'failure-key')
      .catch((error: unknown) => error);
    expect(firstFailure).toMatchObject({ status: 502, code: 'export_failed', details: { reason: 'worker_crashed' } });
    expect(JSON.stringify(firstFailure)).not.toContain('worker boom');

    const secondFailure = await f.h.curio.deps.exports
      .exportArtifact(actor, artifact.slug, { format: 'docx' }, 'failure-key')
      .catch((error: unknown) => error);
    expect(secondFailure).toMatchObject({ status: 502, code: 'export_failed' });
    expect(await dispatches(f)).toBe(1);
    expect(await f.h.repo.listAudit({ action: 'artifact.exported' })).toHaveLength(0);
  });

  it('refuses an expired result file without re-dispatching and accepts a fresh key', async () => {
    const f = await fixture();
    const owner = await signIn(f.h, 'export-retry-expired@example.com');
    const artifact = await createArtifact(f.h, owner);
    const actor = await webActor(f.h, owner);

    const first = await f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'expired-key');
    const files = await resultFiles(f);
    expect(files).toHaveLength(1);
    await rm(path.join(f.retryDir, files[0]!));

    await expect(
      f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'expired-key'),
    ).rejects.toMatchObject({ status: 410, code: 'export_result_expired' });
    expect(await dispatches(f)).toBe(1);
    expect(await f.h.repo.listAudit({ action: 'artifact.exported' })).toHaveLength(1);

    const fresh = await f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'fresh-key');
    expect(Buffer.from(fresh.body).equals(Buffer.from(first.body))).toBe(true);
    expect(await dispatches(f)).toBe(2);
    expect(await f.h.repo.listAudit({ action: 'artifact.exported' })).toHaveLength(2);
  });

  it('never re-dispatches an interrupted claim, but reuses the key once its record expires', async () => {
    const f = await fixture({ workerTimeoutMs: 1000 });
    const owner = await signIn(f.h, 'export-retry-interrupted@example.com');
    const artifact = await createArtifact(f.h, owner);
    const actor = await webActor(f.h, owner);
    const input = { format: 'docx', version: null, pdf: null, rendered_html: null };
    const now = Date.now();
    await f.h.repo.insertIdempotencyRecord({
      principalId: owner.userId,
      operation: 'export.artifact',
      key: 'interrupted-key',
      inputHash: idempotencyInputHash('export.artifact', artifact.slug, input),
      target: artifact.slug,
      referenceJson: JSON.stringify({
        status: 'pending',
        job_id: randomUUID(),
        artifact_id: artifact.id,
        slug: artifact.slug,
        version: 1,
        format: 'docx',
      }),
      createdAt: now - 10_000,
      expiresAt: now + IDEMPOTENCY_TTL_MS,
    });

    await expect(
      f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'interrupted-key'),
    ).rejects.toMatchObject({ status: 410, code: 'export_result_unavailable' });
    expect(await dispatches(f)).toBe(0);
    expect(await f.h.repo.listAudit({ action: 'artifact.exported' })).toHaveLength(0);

    // The 24-hour window eventually releases the key; only then may a new job be scheduled.
    await f.h.db.run(
      sql`UPDATE idempotency_records SET expires_at = ${Date.now() - 1}
        WHERE principal_id = ${owner.userId} AND operation = 'export.artifact' AND idempotency_key = 'interrupted-key'`,
    );
    const fresh = await f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'interrupted-key');
    expect(fresh.version).toBe(1);
    expect(await dispatches(f)).toBe(1);
    expect(await f.h.repo.listAudit({ action: 'artifact.exported' })).toHaveLength(1);
  });

  it('denies a replay after access to the pinned artifact is revoked', async () => {
    const f = await fixture();
    const owner = await signIn(f.h, 'export-retry-revoke-owner@example.com');
    const viewer = await signIn(f.h, 'export-retry-revoke-viewer@example.com');
    const artifact = await createArtifact(f.h, owner);
    await grant(f.h, artifact.id, viewer.email, 'contributor');
    const actor = await webActor(f.h, viewer);

    await f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'revoked-key');
    await f.h.repo.revokeGrant(artifact.id, viewer.email, Date.now());

    await expect(
      f.h.curio.deps.exports.exportArtifact(actor, artifact.slug, { format: 'docx' }, 'revoked-key'),
    ).rejects.toMatchObject({ status: 403, code: 'access_denied' });
    expect(await dispatches(f)).toBe(1);
    expect(await f.h.repo.listAudit({ action: 'artifact.exported' })).toHaveLength(1);
  });
});

describe('bulk export idempotency', () => {
  it('replays one bulk ZIP and one bulk audit row after a lost response', async () => {
    const f = await fixture();
    const owner = await signIn(f.h, 'export-retry-bulk@example.com');
    await createArtifact(f.h, owner, { content: '# One\n' });
    await createArtifact(f.h, owner, { content: '# Two\n' });
    const actor = await webActor(f.h, owner);

    const first = await f.h.curio.deps.exports.exportBulk(actor, { scope: 'mine' }, 'bulk-key');
    const second = await f.h.curio.deps.exports.exportBulk(actor, { scope: 'mine' }, 'bulk-key');

    expect(second.filename).toBe(first.filename);
    expect(second.contentType).toBe('application/zip');
    expect(second.version).toBe(0);
    expect(Buffer.from(second.body).equals(Buffer.from(first.body))).toBe(true);
    expect(await dispatches(f)).toBe(1);
    const audits = await f.h.repo.listAudit({ action: 'exports.bulk' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ scope: 'mine', artifacts: 2 });
  });

  it('denies a replay after access to any pinned bulk input is revoked', async () => {
    const f = await fixture();
    const owner = await signIn(f.h, 'export-retry-bulk-owner@example.com');
    const viewer = await signIn(f.h, 'export-retry-bulk-viewer@example.com');
    const firstArtifact = await createArtifact(f.h, owner, { content: '# One\n' });
    const secondArtifact = await createArtifact(f.h, owner, { content: '# Two\n' });
    await grant(f.h, firstArtifact.id, viewer.email, 'contributor');
    await grant(f.h, secondArtifact.id, viewer.email, 'contributor');
    const actor = await webActor(f.h, viewer);

    await f.h.curio.deps.exports.exportBulk(actor, { scope: 'shared' }, 'bulk-revoked-key');
    await f.h.repo.revokeGrant(secondArtifact.id, viewer.email, Date.now());

    await expect(
      f.h.curio.deps.exports.exportBulk(actor, { scope: 'shared' }, 'bulk-revoked-key'),
    ).rejects.toMatchObject({ status: 403, code: 'access_denied' });
    expect(await dispatches(f)).toBe(1);
    expect(await f.h.repo.listAudit({ action: 'exports.bulk' })).toHaveLength(1);
  });
});

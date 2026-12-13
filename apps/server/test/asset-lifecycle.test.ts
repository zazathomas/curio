import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ORPHAN_GRACE_MS, sweepAssetOrphans } from '../src/services/assetLifecycle.js';
import { LocalFsAssetStore } from '../src/services/assetStore.js';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, signIn, webRequest } from './support.js';

describe('journaled asset cleanup', () => {
  let h: Harness;
  let store: LocalFsAssetStore;
  let dir: string;
  const data = Buffer.from('staging fixture');
  const sha = createHash('sha256').update(data).digest('hex');
  const age = async (): Promise<void> => {
    await h.db.run(sql`UPDATE asset_blob_candidates SET touched_at = ${Date.now() - ORPHAN_GRACE_MS - 1000}`);
  };
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'curio-asset-lifecycle-'));
    h = await createHarness({ env: { ASSETS_DIR: dir, OPERATOR_EMAILS: 'operator@example.com' } });
    store = new LocalFsAssetStore(dir);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('requires an operator and explicit deletion, ignores untracked bytes and honors grace', async () => {
    const user = await signIn(h, 'visitor@example.com');
    const operator = await signIn(h, 'operator@example.com');
    const endpoint = '/api/v1/admin/storage/orphans';
    const apply = { method: 'POST', body: { dry_run: false } };
    const generation = await h.repo.stageAssetBlob(sha, data.byteLength);
    await store.put(sha, data);
    const other = 'c'.repeat(64);
    await store.put(other, data);
    expect((await webRequest(h, user, endpoint, apply)).status).toBe(403);
    expect((await webRequest(h, operator, endpoint, apply)).body).toMatchObject({ removed: 0 });
    await age();
    const preview = await webRequest(h, operator, endpoint, { method: 'POST', body: {} });
    expect(preview.body).toMatchObject({ dry_run: true, eligible: 1, bytes: data.length, removed: 0 });
    expect((await webRequest(h, operator, endpoint, { method: 'POST', body: { dry_run: 'false' } })).status).toBe(400);
    expect(await store.exists(sha)).toBe(true);
    const deletion = await webRequest(h, operator, endpoint, apply);
    expect(deletion.body).toMatchObject({ removed: 1, failed: 0 });
    expect(await store.exists(sha)).toBe(false);
    expect(await store.exists(other)).toBe(true);
    expect((await h.repo.listAudit({ action: 'asset.orphans_collected' })).length).toBe(2);
    const next = await h.repo.stageAssetBlob(sha, data.length);
    expect(next).not.toBe(generation);
    await expect(h.repo.transaction((tx) => tx.confirmStagedBlobs(new Map([[sha, generation]])))).rejects.toThrow(/expired/);
  });

  it('rechecks a fresh stage and a new reference after inventory, including shared copies', async () => {
    const owner = await signIn(h, 'assets@example.com');
    const { id } = await createArtifact(h, owner);
    await h.repo.stageAssetBlob(sha, data.length);
    await store.put(sha, data);
    await age();
    const batch = h.repo.orphanBatch.bind(h.repo);
    const query = vi.spyOn(h.repo, 'orphanBatch');
    query.mockImplementationOnce(async (...args) => {
      const candidates = await batch(...args);
      await h.repo.stageAssetBlob(sha, data.length);
      return candidates;
    });
    expect((await sweepAssetOrphans(h.repo, store, false)).removed).toBe(0);
    await age();
    query.mockImplementationOnce(async (...args) => {
      const candidates = await batch(...args);
      await h.repo.insertAsset({ id: crypto.randomUUID(), sha256: sha, artifactId: id, bytes: data.length,
        filename: 'image.png', mime: 'image/png', scanState: 'clean', createdBy: owner.userId, createdAt: Date.now() });
      return candidates;
    });
    expect((await sweepAssetOrphans(h.repo, store, false)).removed).toBe(0);
    expect(await store.exists(sha)).toBe(true);
  });

  it('retries failed deletes and allows only one collector to remove a blob', async () => {
    await h.repo.stageAssetBlob(sha, data.length);
    await store.put(sha, data);
    await age();
    const remove = vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('temporary storage failure'));
    expect(await sweepAssetOrphans(h.repo, store, false)).toMatchObject({ removed: 0, failed: 1 });
    const results = await Promise.all([sweepAssetOrphans(h.repo, store, false), sweepAssetOrphans(h.repo, store, false)]);
    expect(results.reduce((n, report) => n + report.removed, 0)).toBe(1);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(await store.exists(sha)).toBe(false);
  });
});

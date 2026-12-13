import type { Repo } from '../db/repo.js';
import type { ArtifactAsset } from '../db/types.js';
import type { Logger } from '../logger.js';
import type { AssetStore } from './assetStore.js';
import { payloadTooLarge, ServiceError } from './errors.js';
import type { PolicyValues } from './policy.js';

/** The final quota decision belongs in the transaction that creates the references.
 * Charge the bytes actually stored after re-encoding, not the compressed upload size. */
export async function checkAssetQuota(tx: Repo, owner: string, bytes: number, policy: PolicyValues): Promise<void> {
  const limit = policy.MAX_USER_ASSET_BYTES;
  if (!bytes || !limit) return;
  await tx.lockAssetOwner(owner);
  const used = await tx.userAssetBytes(owner);
  if (used + bytes > limit) {
    throw payloadTooLarge(
      `Adding ${bytes} bytes to ${used} bytes would use ${used + bytes} bytes, exceeding MAX_USER_ASSET_BYTES (${limit}).`,
      { limit, observed: used + bytes },
    );
  }
}

/** Copies do not stage bytes. Keep the original reference alive until its copy commits. */
export async function checkAssetCopy(tx: Repo, sources: ArtifactAsset[], owner: string, policy: PolicyValues): Promise<void> {
  const first = sources[0];
  if (!first) return;
  await checkAssetQuota(tx, owner, sources.reduce((n, asset) => n + asset.bytes, 0), policy);
  const live = new Map((await tx.lockSourceAssets(first.artifactId)).map((row) => [row.id, row.sha256]));
  if (sources.some((asset) => live.get(asset.id) !== asset.sha256)) {
    throw new ServiceError(409, 'asset_changed', 'The source assets changed during the copy. Retry the operation.');
  }
}

export const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
const DELETE_BATCH = 50;

/** Recheck under the same lock used by writers. A failed delete rolls back the claim. */
async function collect(repo: Repo, store: AssetStore, sha: string, cutoff: number): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('Invalid asset digest.');
  return repo.transaction(async (tx) => {
    if (!(await tx.claimOrphan(sha, cutoff))) return false;
    await store.delete(sha);
    return true;
  });
}

/** Explicit removals may reclaim their own last reference, but never a staged upload. */
export async function collectRemoved(repo: Repo, store: AssetStore, sha: string): Promise<void> {
  await collect(repo, store, sha, 0);
}

/** Retention and manual purges share the same staged-writer protection. */
export async function purgeWithAssets(
  deps: { repo: Repo; assetStore?: AssetStore | undefined; logger: Logger }, id: string,
): Promise<boolean> {
  const hashes = await deps.repo.purgeArtifactWithBlobs(id);
  if (!hashes) return false;
  if (deps.assetStore) {
    for (const sha of hashes) {
      await collectRemoved(deps.repo, deps.assetStore, sha).catch(() => deps.logger.warn('asset_delete_deferred'));
    }
  }
  return true;
}

/** Only journaled hashes on this deployment are candidates. Never crawl or delete arbitrary
 * bucket contents. A collector handles one hash per transaction; a new stage of that hash
 * waits until the delete finishes, and a failed store delete leaves the candidate retryable. */
export async function sweepAssetOrphans(repo: Repo, store: AssetStore, dryRun = true) {
  const cutoff = Date.now() - ORPHAN_GRACE_MS;
  const inventory = await repo.orphanInventory(cutoff);
  let removed = 0;
  let failed = 0;
  if (!dryRun) {
    for (const sha of await repo.orphanBatch(cutoff, DELETE_BATCH)) {
      try {
        if (await collect(repo, store, sha, cutoff)) removed++;
      } catch {
        failed++;
      }
    }
  }
  return { dry_run: dryRun, eligible: inventory.count, bytes: inventory.bytes, removed, failed, batch_limit: DELETE_BATCH };
}

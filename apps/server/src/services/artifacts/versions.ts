/**
 * Per-artifact version budget: the effective cap, the pre-commit refusal, and rolling prune.
 *
 * Reads surface the same effective limit as writes enforce, so a viewer never sees a cap the
 * publisher cannot honor. All functions take the repository explicitly; none hold state.
 */

import {
  ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT,
  resolveVersionLimit,
} from '@curio/shared';
import type { Repo } from '../../db/repo.js';
import type { Artifact } from '../../db/types.js';
import { unprocessable } from '../errors.js';
import type { PolicyValues } from '../policy.js';

/**
 * Resolve the effective per-artifact version cap:
 * - Defaults to DEFAULT_MAX_VERSIONS_PER_ARTIFACT (or operator policy override if set > 0)
 * - Artifact-level `max_versions` overrides the default (lower or higher)
 * - Absolute ceiling is ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT versions per artifact.
 */
export function effectiveVersionLimit(artifact: Artifact, policy: PolicyValues): number {
  return resolveVersionLimit(artifact.maxVersions, policy.MAX_VERSIONS_PER_ARTIFACT);
}

/**
 * CM-8: enforce the effective per-artifact version cap. The error names both the limit and
 * the current version count so the caller can raise the limit or publish a new artifact.
 */
export async function assertVersionBudget(
  repo: Repo,
  artifact: Artifact,
  policy: PolicyValues,
): Promise<void> {
  const limit = effectiveVersionLimit(artifact, policy);
  const storedCount = await repo.countVersions(artifact.id);
  if (storedCount < limit) return;
  const nextVersion = artifact.currentVersion + 1;
  throw unprocessable(
    'version_limit_reached',
    `"${artifact.title}" already has ${storedCount} version(s) and MAX_VERSIONS_PER_ARTIFACT / max_versions limit is ${limit} (ceiling ${ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT}), so v${nextVersion} cannot be created. Raise the limit or publish a new artifact.`,
    { limit, current_versions: storedCount, attempted_version: nextVersion },
  );
}

/**
 * Prune older non-current versions down to the effective version cap after a rolling
 * commit succeeds. The selection and deletion run in one locked transaction (see
 * `Repo.pruneVersionsToLimit`), so a concurrent publish or a version that becomes protected
 * cannot be lost, and a legal hold placed before the transaction wins and skips deletion.
 */
export async function pruneRollingVersions(
  repo: Repo,
  artifact: Artifact,
  policy: PolicyValues,
): Promise<void> {
  const outcome = await repo.pruneVersionsToLimit(artifact.id, policy.MAX_VERSIONS_PER_ARTIFACT);
  if (outcome.deleted.length > 0) {
    // Browser-check findings are version-keyed: they go with the pruned versions.
    await repo.deleteCheckRunsForVersions(artifact.id, outcome.deleted);
  }
}

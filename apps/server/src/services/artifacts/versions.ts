/**
 * Per-artifact version budget: the effective cap, the pre-commit refusal, and rolling prune.
 *
 * Reads surface the same effective limit as writes enforce, so a viewer never sees a cap the
 * publisher cannot honor. All functions take the repository explicitly; none hold state.
 */

import {
  ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT,
  DEFAULT_MAX_VERSIONS_PER_ARTIFACT,
} from '@curio/shared';
import type { Repo } from '../../db/repo.js';
import type { Artifact } from '../../db/types.js';
import { unprocessable } from '../errors.js';
import type { PolicyValues } from '../policy.js';

/**
 * Resolve the effective per-artifact version cap:
 * - Defaults to 10 (or operator policy override if set > 0)
 * - Artifact-level `max_versions` overrides the default (lower or higher)
 * - Absolute ceiling is 20 versions per artifact.
 */
export function effectiveVersionLimit(artifact: Artifact, policy: PolicyValues): number {
  const base =
    artifact.maxVersions ??
    (policy.MAX_VERSIONS_PER_ARTIFACT > 0 ? policy.MAX_VERSIONS_PER_ARTIFACT : DEFAULT_MAX_VERSIONS_PER_ARTIFACT);
  return Math.min(Math.max(1, base), ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT);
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
 * commit succeeds. Running post-commit guarantees a losing CAS race never deletes history
 * and handles `effectiveLimit === 1` cleanly since the newly committed version is now live.
 */
export async function pruneRollingVersions(
  repo: Repo,
  artifact: Artifact,
  currentVersion: number,
  policy: PolicyValues,
): Promise<void> {
  const limit = effectiveVersionLimit(artifact, policy);
  const versions = await repo.listVersionMetadata(artifact.id);
  if (versions.length <= limit) return;
  // Never prune the newly committed live version; prefer oldest "Data refresh..." version, else oldest non-current.
  const candidates = versions
    .filter((v) => v.version !== currentVersion)
    .sort((a, b) => a.version - b.version);
  let remaining = versions.length;
  while (remaining > limit && candidates.length > 0) {
    const refreshIndex = candidates.findIndex((v) => v.changeNote?.startsWith('Data refresh') ?? false);
    const target = refreshIndex >= 0 ? candidates.splice(refreshIndex, 1)[0]! : candidates.shift()!;
    const deleted = await repo.deleteVersion(artifact.id, target.version);
    if (deleted) {
      remaining -= 1;
      // Browser-check findings are version-keyed: they go with the pruned version.
      await repo.deleteCheckRunsForVersions(artifact.id, [target.version]);
      // Automated inspection summaries/claims follow their exact pruned version; human
      // check outcomes and measurements are deliberately untouched.
      await repo.deleteInspectionSummariesForVersions(artifact.id, [target.version]);
      await repo.deleteInspectionClaimsForVersions(artifact.id, [target.version]);
    }
  }
}

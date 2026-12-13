/**
 * Per-facade dependency context shared by the artifact service modules.
 *
 * A context is created by the `ArtifactService` constructor and passed by reference to the
 * read, publishing, mutation, and library modules. There is no module-level state: two
 * services (or two test harnesses) never share hooks, gates, or an idempotency store.
 */

import type { Artifact } from '../../db/types.js';
import type { Repo } from '../../db/repo.js';
import type { Logger } from '../../logger.js';
import type { AssetStore } from '../assetStore.js';
import type { Broker } from '../broker.js';
import { IdempotencyService } from '../idempotency.js';
import type { PolicyService } from '../policy.js';
import type { SecretScanMode } from '../secretScan.js';
import type {
  ArtifactServiceDeps,
  BacklinkSyncer,
  CapabilityGate,
  DeleteGate,
  ProposalRouter,
  VersionObserver,
} from './types.js';

/** Late-wired callbacks (index.ts) that stay mutable for the facade's lifetime. */
export interface ArtifactHooks {
  deleteGate: DeleteGate | null;
  capabilityGate: CapabilityGate | null;
  connectorToolsValidator: ((tools: string[]) => Promise<void>) | null;
  versionObserver: VersionObserver | null;
  proposalRouter: ProposalRouter | null;
  backlinkSyncer: BacklinkSyncer | null;
}

export interface ArtifactContext {
  readonly repo: Repo;
  readonly policy: PolicyService;
  readonly broker: Broker;
  readonly logger: Logger;
  readonly baseUrl: string;
  readonly secretScan: { mode: SecretScanMode } | undefined;
  readonly assetStore: AssetStore | undefined;
  readonly hooks: ArtifactHooks;
  readonly idempotency: IdempotencyService;
}

export function createArtifactHooks(): ArtifactHooks {
  return {
    deleteGate: null,
    capabilityGate: null,
    connectorToolsValidator: null,
    versionObserver: null,
    proposalRouter: null,
    backlinkSyncer: null,
  };
}

export function createArtifactContext(deps: ArtifactServiceDeps, hooks: ArtifactHooks): ArtifactContext {
  return {
    repo: deps.repo,
    policy: deps.policy,
    broker: deps.broker,
    logger: deps.logger,
    baseUrl: deps.baseUrl,
    secretScan: deps.secretScan,
    assetStore: deps.assetStore,
    hooks,
    idempotency: new IdempotencyService(deps.repo),
  };
}

/** Re-index outgoing `curio://` references after a publish (never fails the publish). */
export async function indexBacklinks(
  ctx: ArtifactContext,
  artifact: Artifact,
  content: string | null,
  files: Record<string, string> | null,
): Promise<void> {
  if (!ctx.hooks.backlinkSyncer) return;
  try {
    await ctx.hooks.backlinkSyncer({ id: artifact.id, slug: artifact.slug }, content, files);
  } catch (error) {
    ctx.logger.warn('backlink_index_failed', { slug: artifact.slug, message: (error as Error).message });
  }
}

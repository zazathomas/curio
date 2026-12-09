/**
 * Proposal-scoped startup checks and proposal measurements (0037).
 *
 * A reviewer previews a staged proposal (exact base or exact staged output) in the sandbox
 * and runs the same desktop + mobile startup checks as for a published version. The findings
 * are recorded on the *proposal* only: they never become a published-version check, never
 * gate sharing or approval, and never imply that the output looks right. Like version checks
 * they hold only enums and bounded positions (AC-8) and are capped per proposal.
 *
 * Two content-free, deduplicated counters describe what happens to proposals afterwards:
 * - `proposals_corrected_by_revision`: distinct proposals whose latest check failed and
 *   whose explicitly linked, *changed* revision was later merged;
 * - `proposals_reapplied`: distinct superseded patch proposals whose original hunks were
 *   later reapplied, each matching exactly once, onto a newer current version.
 * Both are written once per original proposal through `edit_proposal_check_outcomes`
 * (`ON CONFLICT DO NOTHING`), so a retry, a re-run, or a second successor never counts the
 * same original twice. The counter increments only when that row is new.
 */

import { sql } from 'drizzle-orm';
import type { ProposalCheckSubmitInput } from '@curio/shared';
import type { Actor } from '../context.js';
import type { AppConfig } from '../config.js';
import type { Artifact, ArtifactVersion, BrowserCheckStatus, EditProposal, ProposalCheckRun } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import {
  isCheckableType,
  statusOf,
  viewportView,
  type BrowserCheckViewportView,
  type MetricsRegistry,
} from './browserChecks.js';
import { ServiceError, unprocessable } from './errors.js';
import { uuid } from './crypto.js';

/** Latest runs kept per proposal; older re-runs are pruned on insert. */
export const MAX_PROPOSAL_CHECK_RUNS_PER_PROPOSAL = 10;

export const PROPOSAL_METRICS = {
  correctedByRevision: 'proposals_corrected_by_revision',
  reapplied: 'proposals_reapplied',
} as const;

/** `# HELP` text published on `/metrics` for each counter above. */
export const PROPOSAL_METRIC_HELP: Record<(typeof PROPOSAL_METRICS)[keyof typeof PROPOSAL_METRICS], string> = {
  [PROPOSAL_METRICS.correctedByRevision]:
    'Distinct proposals whose latest startup check failed and whose explicitly linked, changed revision was later merged (counted once per original proposal).',
  [PROPOSAL_METRICS.reapplied]:
    'Distinct superseded patch proposals whose original hunks were later reapplied exactly onto a newer current version (counted once per original proposal).',
};

export interface ProposalCheckRunView {
  id: string;
  proposal_id: string;
  status: BrowserCheckStatus;
  recorded_at: number;
  recorded_by: string;
  desktop: BrowserCheckViewportView;
  mobile: BrowserCheckViewportView;
}

/** Effective availability plus the sanitized runs recorded on one proposal. */
export interface ProposalChecksView {
  slug: string;
  /** `ARTIFACT_CHECKS_ENABLED` on this deployment. */
  enabled: boolean;
  /** The proposal's MIME type can be checked in a browser (text/html, application/vnd.curio.react). */
  applicable: boolean;
  proposal_id: string;
  /** The proposal's status; runs can only be added while it is open. */
  proposal_status: EditProposal['status'];
  base_version: number;
  current_version: number;
  /** SHA-256 of the exact staged payload the runs describe. */
  content_sha256: string;
  /** Status of the latest run, or null when the proposal has never been checked. */
  status: BrowserCheckStatus | null;
  runs: ProposalCheckRunView[];
}

export interface ProposalCheckServiceDeps {
  repo: Repo;
  config: Pick<AppConfig, 'ARTIFACT_CHECKS_ENABLED'>;
  /** In-process counters; incremented only when the database reports a new outcome. */
  metrics: MetricsRegistry;
  logger: Logger;
}

function runView(run: ProposalCheckRun): ProposalCheckRunView {
  return {
    id: run.id,
    proposal_id: run.proposalId,
    status: run.status,
    recorded_at: run.recordedAt,
    recorded_by: run.recordedBy,
    desktop: viewportView(run.desktop),
    mobile: viewportView(run.mobile),
  };
}

/** MIME type of a proposal's payload: the base version's, or the artifact's once the base is pruned. */
function proposalType(artifact: Pick<Artifact, 'type'>, base: Pick<ArtifactVersion, 'type'> | null): string {
  return base?.type ?? artifact.type;
}

export class ProposalCheckService {
  constructor(private readonly deps: ProposalCheckServiceDeps) {
    for (const [name, help] of Object.entries(PROPOSAL_METRIC_HELP)) this.deps.metrics.describe(name, help);
  }

  get enabled(): boolean {
    return this.deps.config.ARTIFACT_CHECKS_ENABLED;
  }

  /**
   * Record one desktop + mobile run against the exact staged payload of an open proposal.
   * The caller has already authorized the reviewer; here the payload digest must equal the
   * proposal's stored `content_sha256`, so findings can never be filed against output that
   * differs from what is stored. The recorder is always the signed-in actor.
   *
   * `recorded_at` is strictly increasing per proposal: recordings are serialized on the
   * proposal row (SQLite's `BEGIN IMMEDIATE` writer lock; `FOR UPDATE` on Postgres) and each
   * run is stamped at least 1 ms after the newest one already stored, so two runs in the same
   * millisecond keep their submission order regardless of their random ids — which is what the
   * latest-status read, the per-proposal pruning, and the correction measurement all rely on.
   */
  async record(
    actor: Actor & { userId: string },
    artifact: Pick<Artifact, 'id' | 'slug'>,
    proposal: EditProposal,
    input: ProposalCheckSubmitInput,
  ): Promise<ProposalCheckRunView> {
    if (!this.enabled) {
      throw unprocessable(
        'checks_disabled',
        'Browser checks are disabled on this deployment (ARTIFACT_CHECKS_ENABLED=false).',
      );
    }
    if (input.content_sha256 !== proposal.contentSha256) {
      throw new ServiceError(
        409,
        'proposal_output_mismatch',
        'The rendered output does not match this proposal\u2019s staged payload. Reload the preview and run the check again.',
        { proposal_id: proposal.id, content_sha256: proposal.contentSha256 },
      );
    }
    const desktop = viewportView(input.desktop);
    const mobile = viewportView(input.mobile);
    const run: ProposalCheckRun = {
      id: uuid(),
      proposalId: proposal.id,
      artifactId: artifact.id,
      status: statusOf(input.desktop, input.mobile),
      recordedAt: 0,
      recordedBy: actor.userId,
      desktop,
      mobile,
    };
    await this.deps.repo.transaction(async (tx) => {
      if (tx.dialect === 'postgres') {
        await tx.query.get(sql`SELECT id FROM edit_proposals WHERE id = ${proposal.id} FOR UPDATE`);
      }
      const stored = await tx.listProposalCheckRuns(proposal.id);
      const newest = stored.length > 0 ? stored[stored.length - 1]!.recordedAt : null;
      // Never before the wall clock, and never on the same millisecond as the newest stored run.
      run.recordedAt = Math.max(Date.now(), newest === null ? 0 : newest + 1);
      await tx.insertProposalCheckRun(run);
      await tx.pruneProposalCheckRuns(proposal.id, MAX_PROPOSAL_CHECK_RUNS_PER_PROPOSAL);
    });
    await recordAudit(this.deps.repo, {
      ts: run.recordedAt,
      actorType: 'human',
      actorId: actor.userId,
      action: 'proposal.check_recorded',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug: artifact.slug,
        proposal_id: proposal.id,
        status: run.status,
        desktop: desktop.outcome,
        mobile: mobile.outcome,
      },
    });
    return runView(run);
  }

  /** Effective availability and the bounded, sanitized runs of one proposal. */
  async list(
    artifact: Pick<Artifact, 'id' | 'slug' | 'type' | 'currentVersion'>,
    proposal: EditProposal,
    base: Pick<ArtifactVersion, 'type'> | null,
  ): Promise<ProposalChecksView> {
    const applicable = isCheckableType(proposalType(artifact, base));
    const runs = this.enabled && applicable ? await this.deps.repo.listProposalCheckRuns(proposal.id) : [];
    return {
      slug: artifact.slug,
      enabled: this.enabled,
      applicable,
      proposal_id: proposal.id,
      proposal_status: proposal.status,
      base_version: proposal.baseVersion,
      current_version: artifact.currentVersion,
      content_sha256: proposal.contentSha256,
      status: runs.length > 0 ? runs[runs.length - 1]!.status : null,
      runs: runs.map(runView),
    };
  }

  /**
   * A linked revision was merged. When the original's latest check still fails and the
   * revision changed the payload, the original is counted once as corrected by revision.
   */
  async recordRevisionMerged(
    artifact: Pick<Artifact, 'id'>,
    original: Pick<EditProposal, 'id' | 'contentSha256'>,
    revision: Pick<EditProposal, 'id' | 'contentSha256'>,
    now: number,
  ): Promise<void> {
    try {
      if (!this.enabled) return;
      const latest = latestProposalRun(await this.deps.repo.listProposalCheckRuns(original.id));
      if (!latest || latest.status !== 'error' || revision.contentSha256 === original.contentSha256) return;
      const created = await this.deps.repo.insertProposalCheckOutcome({
        artifactId: artifact.id,
        proposalId: original.id,
        kind: 'corrected_by_revision',
        resolvedAt: now,
        successorId: revision.id,
      });
      if (created) this.deps.metrics.increment(PROPOSAL_METRICS.correctedByRevision);
    } catch (error) {
      this.deps.logger.warn('proposal_revision_measurement_failed', { message: (error as Error).message });
    }
  }

  /** A superseded patch proposal was reapplied onto a newer version: counted once. */
  async recordReapplied(
    artifact: Pick<Artifact, 'id'>,
    source: Pick<EditProposal, 'id' | 'status'>,
    successor: Pick<EditProposal, 'id'>,
    now: number,
  ): Promise<void> {
    try {
      if (!this.enabled || source.status !== 'superseded') return;
      const created = await this.deps.repo.insertProposalCheckOutcome({
        artifactId: artifact.id,
        proposalId: source.id,
        kind: 'reapplied',
        resolvedAt: now,
        successorId: successor.id,
      });
      if (created) this.deps.metrics.increment(PROPOSAL_METRICS.reapplied);
    } catch (error) {
      this.deps.logger.warn('proposal_reapply_measurement_failed', { message: (error as Error).message });
    }
  }
}

/** The most recent run of one proposal (rows come back oldest first), or null when it has never been checked. */
function latestProposalRun(runs: readonly ProposalCheckRun[]): ProposalCheckRun | null {
  return runs.length > 0 ? runs[runs.length - 1]! : null;
}

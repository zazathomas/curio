/**
 * Staged edit proposals (M24, `curio_propose`).
 *
 * A proposal is a reviewable diff against an immutable base version. Contributors and agents
 * can stage one without touching `current_version`; an editor or owner merges it into the next
 * immutable version or rejects it. Proposals run the exact same payload validation and
 * publish-time secret scanning as a real publish — on submission *and* on merge
 * (PHASE-4-COLLAB-PLAN §1.3 item 2).
 *
 * Review and lineage (0037): a reviewer previews the exact base and the exact staged output
 * in the sandbox and records startup findings on the proposal alone (`renderDoc`, `listChecks`,
 * `submitCheck`). A proposal staged from search-and-replace hunks keeps those hunks, so a stale
 * or superseded one can be reapplied onto the current version as a *new* proposal whenever every
 * hunk still matches exactly once (`reapply`); the original is never modified and nothing is
 * ever force-merged. A new proposal may explicitly replace an earlier one
 * (`revises_proposal_id`), which is what lets a failed check be followed by a measured fix.
 */

import {
  applyPatches,
  canPerform,
  hasRole,
  type Capability,
  type CreateProposalInput,
  type ProposalCheckSubmitInput,
  type ProposalReapplyBlockReason,
  type ReapplyProposalInput,
  type Role,
} from '@curio/shared';
import { MIME } from '@curio/shared/mime';
import { splitSlides } from '@curio/shared/slides';
import type { Actor } from '../context.js';
import type { AppConfig } from '../config.js';
import type { Artifact, ArtifactVersion, EditProposal, ProposalLinkKind } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { Broker } from './broker.js';
import { assertValidText, type ArtifactService, type PublishWarning } from './artifacts.js';
import { isCheckableType, type MetricsRegistry } from './browserChecks.js';
import {
  ProposalCheckService,
  type ProposalCheckRunView,
  type ProposalChecksView,
} from './proposalChecks.js';
import type { ProposalRenderResult } from './proposalRender.js';
import { buildProposalRenderDocument } from './proposalRender.js';
import { buildProposalComparison, type ProposalComparison } from './proposalComparison.js';
import { ServiceError, accessDenied, invalidRequest, notFound, unprocessable, versionConflict } from './errors.js';
import type { PolicyService } from './policy.js';
import { assertCan, loadVersion, resolveAccess, type Access } from './sharing.js';
import { recordAudit } from './audit.js';
import { sha256, uuid } from './crypto.js';
import { cleanAssetIds, isProposalRenderSide } from './render.js';
import type { CommitOutcome, IdempotencyRequest } from './idempotency.js';
import {
  PROPOSAL_RETRY_OPERATION,
  ProposalRetries,
  assertProposalScope,
  parseCreateReference,
  parseMergeReference,
  parseReapplyReference,
  parseRejectReference,
  proposalReplayMismatch,
} from './proposalRetries.js';

export interface ProposalServiceDeps {
  repo: Repo;
  policy: PolicyService;
  broker: Broker;
  artifacts: ArtifactService;
  logger: Logger;
  baseUrl: string;
  /** Render tokens are bound with the session secret; previews follow `RENDER_ORIGIN` when set. */
  config: AppConfig;
  /** In-process counters for the proposal measurements (incremented on new outcome rows only). */
  metrics: MetricsRegistry;
}

export const MAX_PROPOSAL_LIST_DIFF_BYTES = 16 * 1024;

/** Slide comparison bounds: slides delivered per deck, UTF-8 bytes of Markdown per slide, and of speaker notes. */
export const MAX_SLIDE_DIFF_SLIDES = 200;
export const MAX_SLIDE_DIFF_SLIDE_BYTES = 16 * 1024;
export const MAX_SLIDE_DIFF_NOTES_BYTES = 4 * 1024;

/** Cut `text` to at most `maxBytes` of UTF-8, ending with `suffix` when anything was cut. */
function truncateUtf8(text: string, maxBytes: number, suffix: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let lo = 0;
  let hi = Math.min(text.length, budget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Avoid leaving a dangling high surrogate at the cut boundary.
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return { text: `${text.slice(0, lo)}${suffix}`, truncated: true };
}

function truncateDiff(unified: string, maxBytes = MAX_PROPOSAL_LIST_DIFF_BYTES): { diff: string; truncated: boolean } {
  const cut = truncateUtf8(unified, maxBytes, '\n... [truncated]');
  return { diff: cut.text, truncated: cut.truncated };
}

/** One proposal that explicitly revises or reapplies another (forward lineage). */
export interface ProposalLinkView {
  id: string;
  link_kind: ProposalLinkKind | null;
  status: EditProposal['status'];
  base_version: number;
}

/** Whether a proposal's original hunks can be reapplied onto `currentVersion`, and why not. */
export function reapplyEligibility(
  proposal: Pick<EditProposal, 'status' | 'baseVersion' | 'patches'>,
  currentVersion: number,
): { eligible: boolean; reason: ProposalReapplyBlockReason | null } {
  if (!proposal.patches) return { eligible: false, reason: 'no_patches' };
  if (proposal.status === 'merged') return { eligible: false, reason: 'merged' };
  if (proposal.status === 'rejected') return { eligible: false, reason: 'rejected' };
  if (proposal.status === 'open' && proposal.baseVersion >= currentVersion) {
    return { eligible: false, reason: 'not_stale' };
  }
  return { eligible: true, reason: null };
}

/** API shape for one proposal (never carries the proposal body — use `/diff`). */
export interface ProposalView {
  id: string;
  base_version: number;
  title: string;
  summary: string | null;
  status: EditProposal['status'];
  author_email: string | null;
  author_via: string;
  created_at: number;
  resolved_at: number | null;
  rejection_reason: string | null;
  merged_version: number | null;
  byte_size: number;
  content_sha256: string;
  /** The artifact's live version when this view was built. */
  current_version: number;
  /** True when the artifact has moved past the proposal's base version. */
  stale: boolean;
  /** The proposal this one explicitly revises or reapplies; null for an unlinked proposal. */
  revises_proposal_id: string | null;
  /** Set together with `revises_proposal_id`; null for an unlinked proposal. */
  link_kind: ProposalLinkKind | null;
  /** Number of original search-and-replace hunks, or null when staged from content/files. */
  hunk_count: number | null;
  /** Whether the original hunks can be reapplied onto the current version, and why not. */
  reapply: { eligible: boolean; reason: ProposalReapplyBlockReason | null };
  /** Proposals that explicitly revise or reapply this one, oldest first (single-proposal reads). */
  successors?: ProposalLinkView[];
  /** Bounded unified diff from `base_version` to the proposed payload (populated in `list`). */
  diff?: string | null;
  /** True when `diff` exceeded 16 KiB and was truncated. */
  diff_truncated?: boolean;
}

export interface ProposalList {
  proposals: ProposalView[];
  /** Proposals matching the status filter, independent of the page size (never capped). */
  total: number;
  /** True when more matching proposals exist beyond `offset + proposals.length`. */
  has_more: boolean;
  current_version: number;
  role: Role | null;
  /** True when the caller may merge/reject (editor or owner). */
  can_review: boolean;
  /** True when the caller may stage a proposal (contributor or above). */
  can_propose: boolean;
  agent_proposal_lock: boolean;
}

export interface ProposalDiff {
  proposal: ProposalView;
  from: { version: number; content_sha256: string };
  to: { version: number; content_sha256: string };
  /** Artifact type of the compared payloads, so the client knows whether a slide comparison applies. */
  artifact_type: string;
  unified: string;
  files: { file: string; status: string; patch: string }[];
  additions: number;
  deletions: number;
  /**
   * Bounded comparison metadata beside the unified diff: inferred runtime use, inherited
   * declarations/grants, and live context. Proposals never change grants.
   */
  comparison: ProposalComparison;
}

/** One slide of a compared deck, exactly as stored at that version (Markdown bounded, hash exact). */
export interface SlideDiffSlide {
  /** 1-based slide number within its own deck. */
  index: number;
  markdown: string;
  notes: string | null;
  /** SHA-256 of the full `[Markdown, notes]` pair as JSON, so slide equality stays exact when either is truncated. */
  key: string;
  /** True when `markdown` exceeded `MAX_SLIDE_DIFF_SLIDE_BYTES` and was cut. */
  truncated: boolean;
  /** True when `notes` exceeded `MAX_SLIDE_DIFF_NOTES_BYTES` and was cut. */
  notes_truncated: boolean;
}

export interface SlideDiffSide {
  /** Slides in the full deck, independent of the delivered page. */
  count: number;
  /** True when more than `MAX_SLIDE_DIFF_SLIDES` slides exist and only the first ones were delivered. */
  truncated: boolean;
  slides: SlideDiffSlide[];
}

export type SlideDiffUnavailableReason =
  /** The proposal's artifact is not a slide deck. */
  | 'not_slides'
  /** The immutable base version no longer exists; the live version is never substituted. */
  | 'base_missing'
  /** Either payload is a file bundle rather than a single Markdown deck. */
  | 'bundle';

interface SlideDiffTarget {
  version: number;
  content_sha256: string;
}

export type ProposalSlideDiff =
  | {
      proposal: ProposalView;
      status: 'ok';
      /** The immutable base version and the staged payload; never the artifact's live content. */
      from: SlideDiffTarget;
      to: SlideDiffTarget;
      base: SlideDiffSide;
      staged: SlideDiffSide;
    }
  | {
      proposal: ProposalView;
      status: 'unavailable';
      reason: SlideDiffUnavailableReason;
      message: string;
      /** Null only when the base version itself is gone. */
      from: SlideDiffTarget | null;
      to: SlideDiffTarget;
    };

/** Split one deck into bounded slides. Equality keys hash the full, untruncated [Markdown, notes] pair. */
function slideDiffSide(markdown: string): SlideDiffSide {
  const slides = splitSlides(markdown);
  return {
    count: slides.length,
    truncated: slides.length > MAX_SLIDE_DIFF_SLIDES,
    slides: slides.slice(0, MAX_SLIDE_DIFF_SLIDES).map((slide) => {
      const cut = truncateUtf8(slide.markdown, MAX_SLIDE_DIFF_SLIDE_BYTES, '\n… [truncated]');
      const cutNotes = slide.notes === null ? null : truncateUtf8(slide.notes, MAX_SLIDE_DIFF_NOTES_BYTES, '\n… [truncated]');
      return {
        index: slide.index,
        markdown: cut.text,
        notes: cutNotes?.text ?? null,
        // JSON keeps the pair unambiguous: Markdown "a\nb" with no notes never hashes like "a" with notes "b".
        key: sha256(JSON.stringify([slide.markdown, slide.notes])),
        truncated: cut.truncated,
        notes_truncated: cutNotes?.truncated ?? false,
      };
    }),
  };
}

/** Result of a successful reapplication: a new open proposal linked to its untouched original. */
export interface ReapplyResult {
  proposal: ProposalView;
  slug: string;
  /** The stale or superseded proposal whose hunks were applied again. */
  reapplied_from: string;
  /** The live version the hunks were applied to (the new proposal's `base_version`). */
  version: number;
  applied_hunks: number;
}

/** Sandbox preview descriptor of one proposal side, addressed to the artifact it belongs to. */
export type ProposalRenderDoc = ProposalRenderResult & { slug: string; title: string };

/** Result of staging a proposal (or replaying a committed one for the same retry key). */
export interface ProposalCreateResult {
  proposal: ProposalView;
}

/** Result of accepting a proposal into the next immutable version. */
export interface ProposalMergeResult {
  proposal: ProposalView;
  slug: string;
  version: number;
  change_note: string;
  capabilities: Capability[];
  warnings?: PublishWarning[];
}

/** Result of rejecting (or withdrawing) a proposal. */
export interface ProposalRejectResult {
  proposal: ProposalView;
}

/** What a merge commits with its replay record; the view is rebuilt from the live rows. */
interface MergeCommit {
  mergedVersion: number;
  changeNote: string;
  superseded: number;
}

/** What a reapplication commits with its replay record; the view is rebuilt from the live row. */
interface ReapplyCommit {
  proposal: EditProposal;
  appliedHunks: number;
}

/**
 * Thrown inside the reapplication transaction when the live version moved. The transaction must
 * roll back (and drop its replay claim) before the 409 is built, because building the rebase
 * diff reads through the repository and a nested read would deadlock SQLite's writer mutex.
 */
class ReapplyVersionMoved extends Error {
  constructor(readonly liveVersion: number) {
    super('The artifact moved while reapplying the proposal.');
    this.name = 'ReapplyVersionMoved';
  }
}

/**
 * Thrown inside the merge's version transaction when the retry key already owns the merge. The
 * whole transaction (claim, version, resolution, reference) rolls back, so a conflicting request
 * runs no side effects, and the committed result is replayed instead.
 */
class MergeRetryReplay extends Error {
  constructor(readonly reference: Record<string, unknown>) {
    super('This merge already committed under the same idempotency key.');
    this.name = 'MergeRetryReplay';
  }
}

export class ProposalService {
  /** Proposal-scoped startup checks and measurements (0037); authorized by the methods below. */
  readonly checks: ProposalCheckService;
  /** Optional 24-hour idempotency for create, merge, reject and reapply. */
  private readonly retries: ProposalRetries;

  constructor(private readonly deps: ProposalServiceDeps) {
    this.checks = new ProposalCheckService({
      repo: deps.repo,
      config: deps.config,
      metrics: deps.metrics,
      logger: deps.logger,
    });
    this.retries = new ProposalRetries(deps.repo);
  }

  private async view(
    proposal: EditProposal,
    currentVersion: number,
    extra?: { diff?: string | null; diff_truncated?: boolean; successors?: ProposalLinkView[] },
  ): Promise<ProposalView> {
    const author = await this.deps.repo.findUserById(proposal.authorId);
    const { diff, diff_truncated, successors } = extra ?? {};
    return {
      id: proposal.id,
      base_version: proposal.baseVersion,
      title: proposal.title,
      summary: proposal.summary,
      status: proposal.status,
      author_email: author?.email ?? null,
      author_via: proposal.authorVia,
      created_at: proposal.createdAt,
      resolved_at: proposal.resolvedAt,
      rejection_reason: proposal.rejectionReason,
      merged_version: proposal.mergedVersion,
      byte_size: proposal.byteSize,
      content_sha256: proposal.contentSha256,
      current_version: currentVersion,
      stale: proposal.baseVersion < currentVersion,
      revises_proposal_id: proposal.predecessorId,
      link_kind: proposal.linkKind,
      hunk_count: proposal.patches?.length ?? null,
      reapply: reapplyEligibility(proposal, currentVersion),
      ...(diff === undefined ? {} : { diff, diff_truncated: diff_truncated ?? false }),
      ...(successors ? { successors } : {}),
    };
  }

  /** Stage a proposal for a contributor+ caller (M24 `POST /proposals`). */
  async create(
    actor: Actor,
    slug: string,
    input: CreateProposalInput,
    idempotencyKey?: string,
  ): Promise<ProposalCreateResult> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.anonymous || !actor.userId) throw accessDenied();
    assertCan(access, 'propose', policy);
    const artifact = access.artifact;
    if (artifact.public) {
      throw invalidRequest('Comments and proposals are disabled while an artifact has a public link.');
    }
    assertProposalScope(actor, slug);
    const retry = this.retries.request(actor, PROPOSAL_RETRY_OPERATION.create, slug, input, idempotencyKey);
    // A lost-response retry returns the committed proposal without re-running encoding checks,
    // payload preparation, secret scans, broker fan-out or audit.
    const replayed = await this.retries.replay(retry, (reference) => this.replayCreatedProposal(artifact, reference));
    if (replayed !== null) return { proposal: await this.view(replayed, artifact.currentVersion) };
    // REST-8: proposal metadata passes the same encoding gate as artifact titles. Patch hunks
    // are gated here, before `applyPatches`, so a NUL or lone surrogate inside `search`/`replace`
    // reports `encoding_invalid` with its position instead of surfacing as `patch_failed` or being
    // echoed back inside the candidate lines. `content`/`files` are gated by `prepareAndScan`.
    if (input.title !== undefined) assertValidText(input.title, 'Title');
    if (input.summary != null) assertValidText(input.summary, 'Summary');
    if (typeof input.change_note === 'string') assertValidText(input.change_note, 'Change note');
    for (const hunk of input.patches ?? []) {
      assertValidText(hunk.search, 'Patch search');
      assertValidText(hunk.replace, 'Patch replace');
    }

    const baseVersion = input.base_version ?? artifact.currentVersion;
    const base = await loadVersion(this.deps.repo, artifact, baseVersion, policy);
    if (baseVersion > artifact.currentVersion) {
      throw invalidRequest(
        `base_version ${baseVersion} does not exist; "${artifact.title}" is at v${artifact.currentVersion}.`,
      );
    }
    // A revision names a predecessor on this same artifact that the caller can see. The
    // predecessor is only ever read here: it is never modified or resolved by its revision.
    const predecessor =
      input.revises_proposal_id === undefined
        ? null
        : await this.loadVisibleProposal(actor, access, input.revises_proposal_id);

    // Resolve the candidate payload: hunks apply against the immutable base version.
    let content: string | null = input.content ?? null;
    let files: Record<string, string> | null = input.files ?? null;
    if (input.patches) {
      const target = base.files
        ? ({ kind: 'bundle', files: base.files } as const)
        : ({ kind: 'single', content: base.content ?? '' } as const);
      const patched = applyPatches(target, input.patches);
      if (!patched.ok) {
        throw unprocessable('patch_failed', patched.message, {
          index: patched.index,
          reason: patched.reason,
          ...(patched.file ? { file: patched.file } : {}),
          ...(patched.candidates ? { candidates: patched.candidates } : {}),
          ...(patched.match_lines ? { match_lines: patched.match_lines } : {}),
        });
      }
      content = patched.target.kind === 'single' ? patched.target.content : null;
      files = patched.target.kind === 'bundle' ? patched.target.files : null;
    }
    if (files === null && content === null) {
      throw invalidRequest('Provide patches or content/files for this proposal.');
    }

    // Same validation + secret scan as a publish, but nothing is committed yet.
    const prepared = await this.deps.artifacts.prepareAndScan(actor, artifact, artifact.type, base.language, {
      content: files ? null : content,
      files,
      capabilities: base.capabilities,
    });
    // A revision must actually change the payload; an identical resubmission is not a fix.
    if (predecessor && prepared.contentSha256 === predecessor.contentSha256) {
      throw unprocessable(
        'revision_unchanged',
        `This proposal is identical to "${predecessor.title}", the one it claims to revise. Change the proposed content or leave out revises_proposal_id.`,
        { revises_proposal_id: predecessor.id },
      );
    }

    const now = Date.now();
    const proposal: EditProposal = {
      id: uuid(),
      artifactId: artifact.id,
      baseVersion,
      title: input.title ?? `Proposed change to "${artifact.title}"`,
      summary: input.summary ?? null,
      content: prepared.content,
      files: prepared.files,
      compiledJs: prepared.compiledJs,
      contentSha256: prepared.contentSha256,
      byteSize: prepared.byteSize,
      status: 'open',
      authorId: actor.userId,
      authorVia: actor.via === 'agent' ? 'agent' : 'web',
      createdAt: now,
      resolvedBy: null,
      resolvedAt: null,
      rejectionReason: null,
      mergedVersion: null,
      // The ordered hunks, exactly as submitted, are what a later reapply replays.
      patches: input.patches ?? null,
      predecessorId: predecessor?.id ?? null,
      linkKind: predecessor ? 'revision' : null,
    };
    const outcome = await this.retries.commit<EditProposal>(
      retry,
      async (tx) => {
        await tx.insertProposal(proposal);
        return {
          result: proposal,
          reference: {
            proposal_id: proposal.id,
            artifact_id: artifact.id,
            content_sha256: proposal.contentSha256,
          },
        };
      },
      (reference) => this.replayCreatedProposal(artifact, reference),
    );
    if (!outcome.replayed) {
      this.deps.broker.publish(artifact.id, {
        type: 'proposal_created',
        proposal_id: proposal.id,
        base_version: baseVersion,
        updated_at: now,
      });
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'proposal.created',
        artifactId: artifact.id,
        ip: actor.ip,
        userAgent: actor.userAgent,
        sessionId: actor.sessionId,
        details: {
          slug,
          proposal_id: proposal.id,
          base_version: baseVersion,
          bytes: prepared.byteSize,
          bundle: prepared.files !== null,
          hunks: input.patches?.length ?? 0,
          revises: predecessor?.id ?? null,
          client: actor.clientName,
        },
      });
    }
    return { proposal: await this.view(outcome.result, artifact.currentVersion) };
  }

  /**
   * List proposals for a caller with read access. REST calls without `limit`/`offset` get the
   * most recent 100; MCP pages through with real `total`/`has_more` values.
   */
  async list(
    actor: Actor,
    slug: string,
    options: {
      status?: EditProposal['status'] | 'all';
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<ProposalList> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    const statuses = options.status === 'all' ? undefined : [options.status ?? 'open'];
    const offset = Math.max(options.offset ?? 0, 0);
    const page = { statuses, offset, ...(options.limit !== undefined ? { limit: options.limit } : {}) };
    const [proposals, total] = await Promise.all([
      this.deps.repo.listProposals(access.artifact.id, page),
      this.deps.repo.countProposals(access.artifact.id, { statuses }),
    ]);
    const role = access.role;
    const baseCache = new Map<number, ArtifactVersion | null>();
    const views = await Promise.all(
      proposals.map(async (proposal) => {
        const canSeeDiff =
          !access.anonymous && (proposal.authorId === actor.userId || hasRole(access.role, 'contributor'));
        if (!canSeeDiff) {
          return this.view(proposal, access.artifact.currentVersion);
        }
        let base = baseCache.get(proposal.baseVersion);
        if (base === undefined) {
          base = (await this.deps.repo.findVersion(access.artifact.id, proposal.baseVersion)) ?? null;
          baseCache.set(proposal.baseVersion, base);
        }
        if (!base) {
          return this.view(proposal, access.artifact.currentVersion, { diff: null, diff_truncated: false });
        }
        const staged: ArtifactVersion = {
          ...base,
          id: proposal.id,
          version: proposal.baseVersion,
          content: proposal.content,
          files: proposal.files,
          compiledJs: proposal.compiledJs,
          contentSha256: proposal.contentSha256,
          byteSize: proposal.byteSize,
          createdAt: proposal.createdAt,
          createdBy: proposal.authorId,
          createdVia: proposal.authorVia,
          changeNote: proposal.summary,
        };
        const rawUnified = this.deps.artifacts.buildDiff(base, staged).unified;
        const { diff, truncated } = truncateDiff(rawUnified);
        return this.view(proposal, access.artifact.currentVersion, { diff, diff_truncated: truncated });
      }),
    );
    return {
      proposals: views,
      total,
      has_more: offset + views.length < total,
      current_version: access.artifact.currentVersion,
      role,
      can_review: canPerform(role, 'review_proposal', {
        editorsCanInvite: policy.POLICY_EDITORS_CAN_INVITE,
      }),
      can_propose: !access.anonymous && canPerform(role, 'propose'),
      agent_proposal_lock: access.artifact.agentProposalLock,
    };
  }

  /** Unified diff between the proposal's base version and its staged payload. */
  async diff(actor: Actor, slug: string, proposalId: string): Promise<ProposalDiff> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read_history', policy);
    const proposal = await this.loadVisibleProposal(actor, access, proposalId);
    const base = await this.deps.repo.findVersion(access.artifact.id, proposal.baseVersion);
    if (!base) throw notFound('The proposal base version no longer exists.');
    const staged: ArtifactVersion = {
      ...base,
      id: proposal.id,
      version: proposal.baseVersion,
      content: proposal.content,
      files: proposal.files,
      compiledJs: proposal.compiledJs,
      contentSha256: proposal.contentSha256,
      byteSize: proposal.byteSize,
      createdAt: proposal.createdAt,
      createdBy: proposal.authorId,
      createdVia: proposal.authorVia,
      changeNote: proposal.summary,
    };
    const diff = this.deps.artifacts.buildDiff(base, staged);
    // Metadata only: the live version's content is never loaded for a review, and collaborator
    // counts stay in the sharing surface (this read only needs declarations and freshness).
    const refresh = await this.deps.repo.findRefreshSchedule(access.artifact.id);
    return {
      proposal: await this.view(proposal, access.artifact.currentVersion, { successors: await this.successorsOf(proposal) }),
      from: { version: base.version, content_sha256: base.contentSha256 },
      to: { version: staged.version, content_sha256: staged.contentSha256 },
      unified: diff.unified,
      files: diff.files,
      additions: diff.additions,
      deletions: diff.deletions,
      artifact_type: base.type,
      comparison: buildProposalComparison({
        base,
        staged,
        live: access.artifact,
        refresh: refresh ?? null,
        additions: diff.additions,
        deletions: diff.deletions,
      }),
    };
  }

  /**
   * Bounded slide-by-slide payload for a slides proposal: the base version's deck and the staged
   * deck, split and capped, read from the exact immutable versions — never the live content. The
   * alignment into changed / added / removed / unchanged slides happens on the client
   * (`apps/web/src/lib/slideComparison.ts`); this read only authorizes and bounds the input.
   */
  async slideDiff(actor: Actor, slug: string, proposalId: string): Promise<ProposalSlideDiff> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read_history', policy);
    const proposal = await this.loadVisibleProposal(actor, access, proposalId);
    const view = await this.view(proposal, access.artifact.currentVersion, {
      successors: await this.successorsOf(proposal),
    });
    const to = { version: proposal.baseVersion, content_sha256: proposal.contentSha256 };
    const base = await this.deps.repo.findVersion(access.artifact.id, proposal.baseVersion);
    if (!base) {
      return {
        proposal: view,
        status: 'unavailable',
        reason: 'base_missing',
        message: `Version ${proposal.baseVersion}, the base of this proposal, no longer exists, so its slides cannot be compared.`,
        from: null,
        to,
      };
    }
    const from = { version: base.version, content_sha256: base.contentSha256 };
    if (base.type !== MIME.SLIDES) {
      return {
        proposal: view,
        status: 'unavailable',
        reason: 'not_slides',
        message: 'Slides can only be compared on a slide deck.',
        from,
        to,
      };
    }
    if (base.files || proposal.files || base.content === null || proposal.content === null) {
      return {
        proposal: view,
        status: 'unavailable',
        reason: 'bundle',
        message: 'This proposal changes a file bundle, which has no slides to compare.',
        from,
        to,
      };
    }
    return {
      proposal: view,
      status: 'ok',
      from,
      to,
      base: slideDiffSide(base.content),
      staged: slideDiffSide(proposal.content),
    };
  }

  /**
   * Accept a proposal: re-validate, re-scan for secrets, and commit version N+1 through the
   * artifact service so the SSE/Yjs/audit path is identical to any other publish.
   */
  async merge(
    actor: Actor,
    slug: string,
    proposalId: string,
    options: { force?: boolean } = {},
    idempotencyKey?: string,
  ): Promise<ProposalMergeResult> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'review_proposal', policy);
    const artifact = access.artifact;
    this.assertMayMerge(actor, access);
    assertProposalScope(actor, slug);
    const retry = this.retries.request(
      actor,
      PROPOSAL_RETRY_OPERATION.merge,
      slug,
      { proposal_id: proposalId, force: options.force === true },
      idempotencyKey,
    );
    // A winner commits its version, resolution and retry record together. It can win
    // between any two preflight reads, before the version transaction takes its lock.
    const replay = () => this.retries.replay(retry, (reference) => this.replayMergedProposal(access, reference));
    const replayed = await replay();
    if (replayed !== null) return replayed;
    const proposal = await this.loadProposal(artifact, proposalId);
    if (proposal.status !== 'open') {
      const winner = await replay();
      if (winner !== null) return winner;
      throw new ServiceError(
        409,
        'proposal_not_open',
        `This proposal is already ${proposal.status}; nothing was merged.`,
        { status: proposal.status },
      );
    }

    if (proposal.baseVersion !== artifact.currentVersion && options.force !== true) {
      const winner = await replay();
      if (winner !== null) return winner;
      const base = await this.deps.repo.findVersion(artifact.id, proposal.baseVersion);
      const current = await this.deps.repo.findVersion(artifact.id, artifact.currentVersion);
      const diff = base && current ? this.deps.artifacts.buildDiff(base, current).unified : '';
      throw versionConflict(artifact.currentVersion, proposal.baseVersion, diff);
    }

    // Re-run the publish checks on merge: a secret added in between must not slip through.
    const current = await loadVersion(this.deps.repo, artifact, artifact.currentVersion, policy);
    const prepared = await this.deps.artifacts.prepareAndScan(actor, artifact, artifact.type, current.language, {
      content: proposal.files ? null : proposal.content,
      files: proposal.files,
      capabilities: current.capabilities,
    });

    const author = await this.deps.repo.findUserById(proposal.authorId);
    const changeNote = `Merged proposal "${proposal.title}" (${author?.email ?? proposal.authorVia})`;
    const now = Date.now();
    // The retry claim, the version row and the proposal resolution commit in one transaction,
    // under the same artifact row lock as any publish. A conflicting or already-resolved request
    // therefore writes nothing and runs none of the `update` side effects.
    const committed: { commit: MergeCommit | null } = { commit: null };
    let published: Awaited<ReturnType<ArtifactService['update']>>;
    try {
      published = await this.deps.artifacts.update(
        actor,
        slug,
        {
          content: prepared.files ? undefined : (prepared.content ?? ''),
          ...(prepared.files ? { files: prepared.files } : {}),
          parent_version: artifact.currentVersion,
          change_note: changeNote,
        },
        {
          skipCapabilityGate: true,
          versionCommit: {
            beforeInsert: async (tx, liveVersion) => {
              // A same-key Retry may have won since this request read the artifact; replay it
              // rather than publishing a second version for the same key.
              if (liveVersion !== artifact.currentVersion) {
                if (idempotencyKey) {
                  const reference = await this.retries.lookupWithin(tx, retry);
                  if (reference) throw new MergeRetryReplay(reference);
                }
                return false;
              }
              const reference = await this.retries.claimWithin(tx, retry);
              if (reference) throw new MergeRetryReplay(reference);
              const liveProposal = await tx.findProposal(proposal.id);
              if (!liveProposal || liveProposal.status !== 'open') {
                throw new ServiceError(
                  409,
                  'proposal_not_open',
                  `This proposal is already ${liveProposal?.status ?? 'gone'}; nothing was merged.`,
                );
              }
              return true;
            },
            afterInsert: async (tx, version) => {
              const resolved = await tx.resolveProposal(proposal.id, {
                status: 'merged',
                resolvedBy: actor.userId,
                resolvedAt: now,
                mergedVersion: version,
              });
              if (!resolved) {
                throw new ServiceError(
                  409,
                  'proposal_not_open',
                  'Another reviewer resolved this proposal first; nothing else was written.',
                );
              }
              // Superseding the other open proposals belongs to the same resolution.
              const superseded = await tx.supersedeOpenProposals(artifact.id, proposal.id, now);
              await this.retries.completeWithin(tx, retry, {
                proposal_id: proposal.id,
                artifact_id: artifact.id,
                merged_version: version,
                change_note: changeNote,
                superseded,
              });
              committed.commit = { mergedVersion: version, changeNote, superseded };
            },
          },
        },
      );
    } catch (error) {
      // The winner's version and replay record committed together, so replaying it now is safe.
      if (error instanceof MergeRetryReplay) return this.replayMergedProposal(access, error.reference);
      if (error instanceof ServiceError && error.code === 'version_conflict') {
        const winner = await replay();
        if (winner !== null) return winner;
      }
      throw error;
    }

    if (published.no_op) {
      // Identical to the live version: no version row is written, so the resolution claims the
      // key in its own transaction (still atomically with the proposal state transition).
      return this.mergeWithoutVersion(actor, slug, access, proposal, published.version, changeNote, retry, {
        force: options.force === true,
        authorEmail: author?.email ?? null,
        ...(published.warnings ? { warnings: published.warnings } : {}),
      });
    }
    const commit = committed.commit;
    if (!commit) {
      throw new ServiceError(
        500,
        'merge_commit_missing',
        'The merged version was not recorded; retry the merge.',
      );
    }
    await this.afterMergeCommitted(actor, slug, access, proposal, commit, now, {
      force: options.force === true,
      authorEmail: author?.email ?? null,
    });
    const fresh = (await this.deps.repo.findProposal(proposal.id)) ?? proposal;
    return {
      ...(await this.mergeResult(access, fresh, commit)),
      ...(published.warnings ? { warnings: published.warnings } : {}),
    };
  }

  /**
   * Resolve a proposal whose payload equals the live version. There is no version row to commit
   * with, so the retry claim and the resolution share one transaction of their own.
   */
  private async mergeWithoutVersion(
    actor: Actor,
    slug: string,
    access: Access,
    proposal: EditProposal,
    version: number,
    changeNote: string,
    retry: IdempotencyRequest,
    extra: { force: boolean; authorEmail: string | null; warnings?: PublishWarning[] },
  ): Promise<ProposalMergeResult> {
    const now = Date.now();
    const outcome = await this.retries.commit<MergeCommit>(
      retry,
      async (tx) => {
        const liveProposal = await tx.findProposal(proposal.id);
        if (!liveProposal || liveProposal.status !== 'open') {
          throw new ServiceError(
            409,
            'proposal_not_open',
            `This proposal is already ${liveProposal?.status ?? 'gone'}; nothing was merged.`,
          );
        }
        const resolved = await tx.resolveProposal(proposal.id, {
          status: 'merged',
          resolvedBy: actor.userId,
          resolvedAt: now,
          mergedVersion: version,
        });
        if (!resolved) {
          throw new ServiceError(
            409,
            'proposal_not_open',
            'Another reviewer resolved this proposal first; nothing else was written.',
          );
        }
        const superseded = await tx.supersedeOpenProposals(access.artifact.id, proposal.id, now);
        return {
          result: { mergedVersion: version, changeNote, superseded },
          reference: {
            proposal_id: proposal.id,
            artifact_id: access.artifact.id,
            merged_version: version,
            change_note: changeNote,
            superseded,
          },
        };
      },
      (reference) => this.resolveMergeCommit(access, reference),
    );
    const fresh = (await this.deps.repo.findProposal(proposal.id)) ?? proposal;
    if (!outcome.replayed) {
      await this.afterMergeCommitted(actor, slug, access, proposal, outcome.result, now, extra);
    }
    return {
      ...(await this.mergeResult(access, fresh, outcome.result)),
      ...(outcome.replayed || !extra.warnings ? {} : { warnings: extra.warnings }),
    };
  }

  /** Broker, measurement and audit work for a merge that just committed. Never runs on a replay. */
  private async afterMergeCommitted(
    actor: Actor,
    slug: string,
    access: Access,
    proposal: EditProposal,
    commit: MergeCommit,
    now: number,
    extra: { force: boolean; authorEmail: string | null },
  ): Promise<void> {
    this.deps.broker.publish(access.artifact.id, {
      type: 'proposal_resolved',
      proposal_id: proposal.id,
      status: 'merged',
      updated_at: now,
    });
    // Measurement: a merged revision whose original still failed its latest check counts
    // that original once as corrected. Durable and deduplicated; never fails the merge.
    if (proposal.linkKind === 'revision' && proposal.predecessorId !== null) {
      const original = await this.deps.repo.findProposal(proposal.predecessorId);
      if (original) await this.checks.recordRevisionMerged(access.artifact, original, proposal, now);
    }
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'proposal.merged',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        proposal_id: proposal.id,
        base_version: proposal.baseVersion,
        merged_version: commit.mergedVersion,
        force: extra.force,
        superseded: commit.superseded,
        author: extra.authorEmail,
      },
    });
  }

  /** Build the public merge result from the committed proposal and its version row. */
  private async mergeResult(
    access: Access,
    proposal: EditProposal,
    commit: MergeCommit,
  ): Promise<ProposalMergeResult> {
    const version = await this.deps.repo.findVersion(access.artifact.id, commit.mergedVersion);
    if (!version) throw notFound('The merged version no longer exists.');
    return {
      proposal: await this.view(proposal, commit.mergedVersion, { successors: await this.successorsOf(proposal) }),
      slug: access.artifact.slug,
      version: commit.mergedVersion,
      change_note: commit.changeNote,
      capabilities: version.capabilities,
    };
  }

  /** Reject (editor+) or withdraw (author) a proposal. */
  async reject(
    actor: Actor,
    slug: string,
    proposalId: string,
    reason?: string,
    idempotencyKey?: string,
  ): Promise<ProposalRejectResult> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    const artifact = access.artifact;
    const proposal = await this.loadProposal(artifact, proposalId);
    const isAuthor = proposal.authorId === actor.userId;
    if (!(isAuthor || canPerform(access.role, 'review_proposal'))) {
      throw accessDenied();
    }
    assertProposalScope(actor, slug);
    const retry = this.retries.request(
      actor,
      PROPOSAL_RETRY_OPERATION.reject,
      slug,
      { proposal_id: proposalId, reason: reason ?? null },
      idempotencyKey,
    );
    // A lost-response retry returns the committed rejection without a second broker event or audit.
    const replayed = await this.retries.replay(retry, (reference) =>
      this.replayRejectedProposal(artifact, reference),
    );
    if (replayed !== null) return { proposal: await this.view(replayed, artifact.currentVersion) };
    if (proposal.status !== 'open') {
      throw new ServiceError(409, 'proposal_not_open', `This proposal is already ${proposal.status}.`, {
        status: proposal.status,
      });
    }
    if (typeof reason === 'string' && reason.length > 0) {
      assertValidText(reason, 'Rejection reason');
    }
    const now = Date.now();
    const outcome = await this.retries.commit<EditProposal>(
      retry,
      async (tx) => {
        const resolved = await tx.resolveProposal(proposal.id, {
          status: 'rejected',
          resolvedBy: actor.userId,
          resolvedAt: now,
          rejectionReason: reason ?? null,
        });
        if (!resolved) {
          throw new ServiceError(409, 'proposal_not_open', 'Another reviewer resolved this proposal first.');
        }
        const fresh: EditProposal = {
          ...proposal,
          status: 'rejected',
          resolvedBy: actor.userId,
          resolvedAt: now,
          rejectionReason: reason ?? null,
          mergedVersion: null,
        };
        return {
          result: fresh,
          reference: { proposal_id: proposal.id, artifact_id: artifact.id },
        };
      },
      (reference) => this.replayRejectedProposal(artifact, reference),
    );
    if (!outcome.replayed) {
      this.deps.broker.publish(artifact.id, {
        type: 'proposal_resolved',
        proposal_id: proposal.id,
        status: 'rejected',
        updated_at: now,
      });
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'proposal.rejected',
        artifactId: artifact.id,
        ip: actor.ip,
        sessionId: actor.sessionId,
        // The reason is reviewer metadata; the proposal body never enters the audit log.
        details: { slug, proposal_id: proposal.id, withdrawn: isAuthor, reason: reason ?? null },
      });
    }
    return { proposal: await this.view(outcome.result, artifact.currentVersion) };
  }

  /**
   * Sandbox preview of one side of a proposal — the exact base version (`base`) or the exact
   * staged payload (`staged`) — for a signed-in reviewer. Never grants sandbox capabilities or
   * BYOK whatever the base version declares, never reads the live content in place of a pruned
   * base version, and returns only a descriptor: the document itself is served behind a
   * short-lived token bound to this proposal, side, base version and payload hash.
   */
  async renderDoc(actor: Actor, slug: string, proposalId: string, side: string): Promise<ProposalRenderDoc> {
    if (actor.via !== 'web' || !actor.userId) throw accessDenied();
    if (!isProposalRenderSide(side)) throw invalidRequest('side must be "base" or "staged".');
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read_history', policy);
    const proposal = await this.loadVisibleProposal(actor, access, proposalId);
    const base = (await this.deps.repo.findVersion(access.artifact.id, proposal.baseVersion)) ?? null;
    const doc = buildProposalRenderDocument({
      config: this.deps.config,
      policy,
      artifact: access.artifact,
      proposal,
      side,
      base,
      // Uploaded images become signed, cookie-less URLs; only this artifact's own clean assets.
      assetIds: await cleanAssetIds(this.deps.repo, access.artifact.id),
    });
    return { ...doc, slug: access.artifact.slug, title: proposal.title };
  }

  /** Sanitized startup findings recorded on one proposal (never on a published version). */
  async listChecks(actor: Actor, slug: string, proposalId: string): Promise<ProposalChecksView> {
    if (actor.via !== 'web' || !actor.userId) throw accessDenied();
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read_history', policy);
    const proposal = await this.loadVisibleProposal(actor, access, proposalId);
    const base = (await this.deps.repo.findVersion(access.artifact.id, proposal.baseVersion)) ?? null;
    return this.checks.list(access.artifact, proposal, base);
  }

  /**
   * Record one desktop + mobile startup run against the exact staged payload of an open
   * proposal. Web sessions only, and only the proposal's author or a reviewer (editor+) — the
   * same people who may act on what the findings say. Findings never gate merge or sharing.
   */
  async submitCheck(actor: Actor, slug: string, proposalId: string, input: ProposalCheckSubmitInput): Promise<ProposalCheckRunView> {
    if (actor.via !== 'web' || !actor.userId) throw accessDenied();
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read_history', policy);
    const proposal = await this.loadVisibleProposal(actor, access, proposalId);
    if (proposal.authorId !== actor.userId && !canPerform(access.role, 'review_proposal')) {
      throw accessDenied();
    }
    if (proposal.status !== 'open') {
      throw new ServiceError(
        409,
        'proposal_not_open',
        `This proposal is already ${proposal.status}; startup checks can only be recorded while it is open.`,
        { status: proposal.status },
      );
    }
    const base = (await this.deps.repo.findVersion(access.artifact.id, proposal.baseVersion)) ?? null;
    const type = base?.type ?? access.artifact.type;
    if (!isCheckableType(type)) {
      throw unprocessable(
        'check_type_unsupported',
        `Browser checks run on HTML and React artifacts; this proposal changes ${type}.`,
        { type },
      );
    }
    return this.checks.record({ ...actor, userId: actor.userId }, access.artifact, proposal, input);
  }

  /**
   * Reapply the original hunks of a stale or superseded patch proposal onto the current
   * version as a new, open proposal linked to the untouched original. Every hunk must match
   * exactly once; a failing hunk is reported by index and nothing is written. The live
   * version is compared atomically with `expected_current_version`, so a reapply racing a
   * publish can never land a proposal that is already stale. Never force-merges.
   */
  async reapply(actor: Actor, slug: string, proposalId: string, input: ReapplyProposalInput, idempotencyKey?: string): Promise<ReapplyResult> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.anonymous || !actor.userId) throw accessDenied();
    assertCan(access, 'propose', policy);
    const artifact = access.artifact;
    if (artifact.public) {
      throw invalidRequest('Comments and proposals are disabled while an artifact has a public link.');
    }
    assertProposalScope(actor, slug);
    const retry = this.retries.request(
      actor,
      PROPOSAL_RETRY_OPERATION.reapply,
      slug,
      { proposal_id: proposalId, expected_current_version: input.expected_current_version },
      idempotencyKey,
    );
    // A lost-response retry returns the proposal this key already created; it is never re-applied.
    const replayed = await this.retries.replay(retry, (reference) =>
      this.replayReappliedProposal(access, reference),
    );
    if (replayed !== null) return replayed;
    const source = await this.loadVisibleProposal(actor, access, proposalId);
    const eligibility = reapplyEligibility(source, artifact.currentVersion);
    if (eligibility.reason === 'no_patches') {
      throw unprocessable(
        'reapply_unsupported',
        `"${source.title}" was staged from content rather than search-and-replace hunks, so there is nothing to apply again.`,
        { proposal_id: source.id },
      );
    }
    if (eligibility.reason === 'merged' || eligibility.reason === 'rejected') {
      throw new ServiceError(
        409,
        'reapply_ineligible',
        `This proposal is already ${source.status}; only a stale or superseded proposal can be reapplied.`,
        { status: source.status },
      );
    }
    const expected = input.expected_current_version;
    // The version the caller saw comes first: if it moved, the rebase diff is the useful answer.
    if (expected !== artifact.currentVersion) throw await this.versionMoved(artifact, expected);
    if (eligibility.reason === 'not_stale') {
      throw new ServiceError(
        409,
        'reapply_not_stale',
        `This proposal is open against the current version ${artifact.currentVersion}, so it can be merged as it is; there is nothing to reapply.`,
        { current_version: artifact.currentVersion },
      );
    }

    const current = await loadVersion(this.deps.repo, artifact, expected, policy);
    const hunks = source.patches ?? [];
    const target = current.files
      ? ({ kind: 'bundle', files: current.files } as const)
      : ({ kind: 'single', content: current.content ?? '' } as const);
    const patched = applyPatches(target, hunks);
    if (!patched.ok) {
      throw unprocessable(
        'patch_failed',
        `Hunk ${patched.index} of "${source.title}" no longer matches version ${expected}; the proposal was not reapplied. ${patched.message}`,
        {
          proposal_id: source.id,
          current_version: expected,
          index: patched.index,
          reason: patched.reason,
          ...(patched.file ? { file: patched.file } : {}),
          ...(patched.candidates ? { candidates: patched.candidates } : {}),
          ...(patched.match_lines ? { match_lines: patched.match_lines } : {}),
        },
      );
    }
    // Same publish-time validation and secret scan as any other proposal.
    const prepared = await this.deps.artifacts.prepareAndScan(actor, artifact, artifact.type, current.language, {
      content: patched.target.kind === 'single' ? patched.target.content : null,
      files: patched.target.kind === 'bundle' ? patched.target.files : null,
      capabilities: current.capabilities,
    });

    const now = Date.now();
    const proposal: EditProposal = {
      id: uuid(),
      artifactId: artifact.id,
      baseVersion: expected,
      title: reappliedTitle(source.title, expected),
      summary: source.summary,
      content: prepared.content,
      files: prepared.files,
      compiledJs: prepared.compiledJs,
      contentSha256: prepared.contentSha256,
      byteSize: prepared.byteSize,
      status: 'open',
      authorId: actor.userId,
      authorVia: actor.via === 'agent' ? 'agent' : 'web',
      createdAt: now,
      resolvedBy: null,
      resolvedAt: null,
      rejectionReason: null,
      mergedVersion: null,
      // The same hunks, so this proposal can itself be reapplied if the artifact moves on again.
      patches: hunks,
      predecessorId: source.id,
      linkKind: 'reapply',
    };
    const outcome = await this.commitReapplication(retry, access, artifact, expected, proposal, patched.applied_hunks);
    if (!outcome.replayed) {
      this.deps.broker.publish(artifact.id, {
        type: 'proposal_created',
        proposal_id: proposal.id,
        base_version: expected,
        updated_at: now,
      });
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'proposal.reapplied',
        artifactId: artifact.id,
        ip: actor.ip,
        userAgent: actor.userAgent,
        sessionId: actor.sessionId,
        // Metadata only: neither the hunks nor the payload enter the audit chain.
        details: {
          slug,
          proposal_id: proposal.id,
          reapplied_from: source.id,
          source_status: source.status,
          base_version: expected,
          hunks: hunks.length,
          client: actor.clientName,
        },
      });
      // Measurement: a superseded original counts once as recovered, whatever happens to the
      // new proposal afterwards. Stale-but-open originals are not part of that number.
      await this.checks.recordReapplied(artifact, source, proposal, now);
    }
    return {
      proposal: await this.view(outcome.result.proposal, expected, { successors: [] }),
      slug,
      reapplied_from: source.id,
      version: expected,
      applied_hunks: outcome.result.appliedHunks,
    };
  }

  /** Owner switch: force every agent edit through a proposal (M24). */
  async setLock(actor: Actor, slug: string, locked: boolean): Promise<{ agent_proposal_lock: boolean }> {
    if (actor.via !== 'web') {
      throw new ServiceError(
        403,
        'access_denied',
        'Only a signed-in browser session may toggle agent_proposal_lock.',
      );
    }
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (!hasRole(access.role, 'owner')) throw accessDenied();
    const now = Date.now();
    await this.deps.repo.setArtifactProposalLock(access.artifact.id, locked, now);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: 'human',
      actorId: actor.userId,
      action: locked ? 'proposal.lock_enabled' : 'proposal.lock_disabled',
      artifactId: access.artifact.id,
      ip: actor.ip,
    });
    return { agent_proposal_lock: locked };
  }

  /** Count of open proposals (badge on the artifact toolbar). */
  async countOpen(actor: Actor, slug: string): Promise<number> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    return this.deps.repo.countProposals(access.artifact.id, { statuses: ['open'] });
  }

  /** A proposal of this artifact that the caller may read in full: its author, or anyone with `contributor` or above. */
  private async loadVisibleProposal(actor: Actor, access: Access, proposalId: string): Promise<EditProposal> {    const proposal = await this.loadProposal(access.artifact, proposalId);
    if (proposal.authorId !== actor.userId && !hasRole(access.role, 'contributor')) throw accessDenied();
    return proposal;
  }

  /** Proposals that explicitly revise or reapply `proposal`, oldest first. */
  private async successorsOf(proposal: EditProposal): Promise<ProposalLinkView[]> {
    const successors = await this.deps.repo.listProposalSuccessors(proposal.id);
    return successors.map((row) => ({
      id: row.id,
      link_kind: row.linkKind,
      status: row.status,
      base_version: row.baseVersion,
    }));
  }

  /**
   * 409 naming the version that won and carrying the unified diff from the caller's version
   * to it (AI-7), so the caller can rebase in one step. `basedOn` is never the live version
   * when this is called, so the diff always describes a real change.
   */
  private async versionMoved(artifact: Artifact, basedOn: number): Promise<ServiceError> {
    const fresh = (await this.deps.repo.findArtifactById(artifact.id)) ?? artifact;
    const base = await this.deps.repo.findVersion(artifact.id, basedOn);
    const current = await this.deps.repo.findVersion(artifact.id, fresh.currentVersion);
    const diff = base && current ? this.deps.artifacts.buildDiff(base, current).unified : '';
    return versionConflict(fresh.currentVersion, basedOn, diff);
  }

  private async loadProposal(artifact: Artifact, proposalId: string): Promise<EditProposal> {
    const proposal = await this.deps.repo.findProposal(proposalId);
    if (!proposal || proposal.artifactId !== artifact.id) throw notFound('Proposal not found.');
    return proposal;
  }

  /** Merge authorization shared by the fresh path and every replay: owners may bypass the lock. */
  private assertMayMerge(actor: Actor, access: Access): void {
    if (access.artifact.agentProposalLock && (actor.via === 'agent' || !hasRole(access.role, 'owner'))) {
      throw new ServiceError(
        403,
        'access_denied',
        'This artifact requires proposals for edits; only the signed-in owner may merge proposals.',
      );
    }
  }

  /** The proposal a create retry committed; the stored reference must still match artifact and payload. */
  private async replayCreatedProposal(artifact: Artifact, reference: Record<string, unknown>): Promise<EditProposal> {
    const ref = parseCreateReference(reference);
    if (ref.artifactId !== artifact.id) throw proposalReplayMismatch();
    const proposal = await this.loadProposal(artifact, ref.proposalId);
    if (proposal.contentSha256 !== ref.contentSha256) throw proposalReplayMismatch();
    return proposal;
  }

  /** The proposal a reject retry committed; it must still be rejected on the same artifact. */
  private async replayRejectedProposal(artifact: Artifact, reference: Record<string, unknown>): Promise<EditProposal> {
    const ref = parseRejectReference(reference);
    if (ref.artifactId !== artifact.id) throw proposalReplayMismatch();
    const proposal = await this.loadProposal(artifact, ref.proposalId);
    if (proposal.status !== 'rejected') throw proposalReplayMismatch();
    return proposal;
  }

  /** A merge replay is only valid while the proposal is still merged at the stored version. */
  private async verifyMergedProposal(
    access: Access,
    reference: Record<string, unknown>,
  ): Promise<{ proposal: EditProposal; commit: MergeCommit }> {
    const ref = parseMergeReference(reference);
    if (ref.artifactId !== access.artifact.id) throw proposalReplayMismatch();
    const proposal = await this.loadProposal(access.artifact, ref.proposalId);
    if (proposal.status !== 'merged' || proposal.mergedVersion !== ref.mergedVersion) {
      throw proposalReplayMismatch();
    }
    return {
      proposal,
      commit: { mergedVersion: ref.mergedVersion, changeNote: ref.changeNote, superseded: ref.superseded },
    };
  }

  private async resolveMergeCommit(access: Access, reference: Record<string, unknown>): Promise<MergeCommit> {
    return (await this.verifyMergedProposal(access, reference)).commit;
  }

  /** Rebuild the merge result from the committed proposal and version without side effects. */
  private async replayMergedProposal(access: Access, reference: Record<string, unknown>): Promise<ProposalMergeResult> {
    const { proposal, commit } = await this.verifyMergedProposal(access, reference);
    return this.mergeResult(access, proposal, commit);
  }

  /** A reapplication replay must still be the linked proposal this key committed. */
  private async loadReappliedProposal(
    access: Access,
    reference: Record<string, unknown>,
  ): Promise<{ proposal: EditProposal; sourceProposalId: string; appliedHunks: number }> {
    const ref = parseReapplyReference(reference);
    if (ref.artifactId !== access.artifact.id) throw proposalReplayMismatch();
    const proposal = await this.loadProposal(access.artifact, ref.proposalId);
    if (
      proposal.linkKind !== 'reapply' ||
      proposal.predecessorId !== ref.sourceProposalId ||
      proposal.baseVersion !== ref.baseVersion
    ) {
      throw proposalReplayMismatch();
    }
    return { proposal, sourceProposalId: ref.sourceProposalId, appliedHunks: ref.appliedHunks };
  }

  private async resolveReapplyCommit(access: Access, reference: Record<string, unknown>): Promise<ReapplyCommit> {
    const { proposal, appliedHunks } = await this.loadReappliedProposal(access, reference);
    return { proposal, appliedHunks };
  }

  /**
   * Commit a reapplication and its replay record atomically. The live version and the source's
   * eligibility are re-checked under the artifact row lock, in the same transaction that claims
   * the key, so a concurrent publish or resolution can never land a stale reapplication — or a
   * second one for the same retry key. A version race rolls the record back first and only then
   * builds the 409 rebase diff: reading through the repository inside the transaction would
   * wait on SQLite's writer mutex forever.
   */
  private async commitReapplication(
    retry: IdempotencyRequest,
    access: Access,
    artifact: Artifact,
    expected: number,
    proposal: EditProposal,
    appliedHunks: number,
  ): Promise<CommitOutcome<ReapplyCommit>> {
    try {
      return await this.retries.commit<ReapplyCommit>(
        retry,
        async (tx) => {
          // The repo primitive takes the artifact row lock and re-checks the live version and the
          // source's exact eligibility inside this transaction, so the claim and the reapplication
          // commit together: no second proposal for the same key, and never a stale one.
          const inserted = await this.deps.repo.insertReapplication(proposal, expected, tx);
          if (inserted.outcome === 'artifact_gone') throw accessDenied();
          if (inserted.outcome === 'version_moved') throw new ReapplyVersionMoved(inserted.currentVersion);
          if (inserted.outcome === 'ineligible') {
            throw new ServiceError(
              409,
              'reapply_ineligible',
              'This proposal was resolved or reapplied by someone else first; reload it and try again.',
            );
          }
          return {
            result: { proposal, appliedHunks },
            reference: {
              proposal_id: proposal.id,
              artifact_id: artifact.id,
              source_proposal_id: proposal.predecessorId,
              base_version: expected,
              applied_hunks: appliedHunks,
            },
          };
        },
        (reference) => this.resolveReapplyCommit(access, reference),
      );
    } catch (error) {
      if (error instanceof ReapplyVersionMoved) throw await this.versionMoved(artifact, expected);
      throw error;
    }
  }

  /** Rebuild the reapplication result under the caller's live authorization, without side effects. */
  private async replayReappliedProposal(access: Access, reference: Record<string, unknown>): Promise<ReapplyResult> {
    const { proposal, sourceProposalId, appliedHunks } = await this.loadReappliedProposal(access, reference);
    return {
      proposal: await this.view(proposal, proposal.baseVersion, { successors: [] }),
      slug: access.artifact.slug,
      reapplied_from: sourceProposalId,
      version: proposal.baseVersion,
      applied_hunks: appliedHunks,
    };
  }
}

/** `<title> (reapplied to vN)`, cut by code points so the result never exceeds the 200-character title limit. */
function reappliedTitle(title: string, version: number): string {
  const suffix = ` (reapplied to v${version})`;
  if (title.length + suffix.length <= 200) return `${title}${suffix}`;
  const ellipsis = '\u2026';
  const keep = 200 - suffix.length - ellipsis.length;
  const points = Array.from(title);
  return `${points.slice(0, keep).join('')}${ellipsis}${suffix}`;
}

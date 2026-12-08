/**
 * Staged edit proposals (M24, `curio_propose`).
 *
 * A proposal is a reviewable diff against an immutable base version. Contributors and agents
 * can stage one without touching `current_version`; an editor or owner merges it into the next
 * immutable version or rejects it. Proposals run the exact same payload validation and
 * publish-time secret scanning as a real publish — on submission *and* on merge
 * (PHASE-4-COLLAB-PLAN §1.3 item 2).
 */

import {
  applyPatches,
  canPerform,
  hasRole,
  type Capability,
  type CreateProposalInput,
  type Role,
} from '@curio/shared';
import { MIME } from '@curio/shared/mime';
import { splitSlides } from '@curio/shared/slides';
import type { Actor } from '../context.js';
import type { Artifact, ArtifactVersion, EditProposal } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import type { Broker } from './broker.js';
import { assertValidText, type ArtifactService, type PublishWarning } from './artifacts.js';
import { ServiceError, accessDenied, invalidRequest, notFound, unprocessable, versionConflict } from './errors.js';
import type { PolicyService } from './policy.js';
import { assertCan, loadVersion, resolveAccess } from './sharing.js';
import { recordAudit } from './audit.js';
import { sha256, uuid } from './crypto.js';

export interface ProposalServiceDeps {
  repo: Repo;
  policy: PolicyService;
  broker: Broker;
  artifacts: ArtifactService;
  logger: Logger;
  baseUrl: string;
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
  /** True when the artifact has moved past the proposal's base version. */
  stale: boolean;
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

export class ProposalService {
  constructor(private readonly deps: ProposalServiceDeps) {}

  private async view(
    proposal: EditProposal,
    currentVersion: number,
    diffInfo?: { diff: string | null; diff_truncated: boolean },
  ): Promise<ProposalView> {
    const author = await this.deps.repo.findUserById(proposal.authorId);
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
      stale: proposal.baseVersion < currentVersion,
      ...(diffInfo ?? {}),
    };
  }

  /** Stage a proposal for a contributor+ caller (M24 `POST /proposals`). */
  async create(actor: Actor, slug: string, input: CreateProposalInput): Promise<{ proposal: ProposalView }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.anonymous || !actor.userId) throw accessDenied();
    assertCan(access, 'propose', policy);
    const artifact = access.artifact;
    if (artifact.public) {
      throw invalidRequest('Comments and proposals are disabled while an artifact has a public link.');
    }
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
    };
    await this.deps.repo.insertProposal(proposal);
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
        client: actor.clientName,
      },
    });
    return { proposal: await this.view(proposal, artifact.currentVersion) };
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
    const proposal = await this.loadProposal(access.artifact, proposalId);
    if (proposal.authorId !== actor.userId && !hasRole(access.role, 'contributor')) throw accessDenied();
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
    return {
      proposal: await this.view(proposal, access.artifact.currentVersion),
      from: { version: base.version, content_sha256: base.contentSha256 },
      to: { version: staged.version, content_sha256: staged.contentSha256 },
      unified: diff.unified,
      files: diff.files,
      additions: diff.additions,
      deletions: diff.deletions,
      artifact_type: base.type,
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
    const proposal = await this.loadProposal(access.artifact, proposalId);
    if (proposal.authorId !== actor.userId && !hasRole(access.role, 'contributor')) throw accessDenied();
    const view = await this.view(proposal, access.artifact.currentVersion);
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
  ): Promise<{
    proposal: ProposalView;
    slug: string;
    version: number;
    change_note: string;
    capabilities: Capability[];
    warnings?: PublishWarning[];
  }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'review_proposal', policy);
    const artifact = access.artifact;
    if (artifact.agentProposalLock && (actor.via === 'agent' || !hasRole(access.role, 'owner'))) {
      throw new ServiceError(
        403,
        'access_denied',
        'This artifact requires proposals for edits; only the signed-in owner may merge proposals.',
      );
    }
    const proposal = await this.loadProposal(artifact, proposalId);
    if (proposal.status !== 'open') {
      throw new ServiceError(
        409,
        'proposal_not_open',
        `This proposal is already ${proposal.status}; nothing was merged.`,
        { status: proposal.status },
      );
    }

    if (proposal.baseVersion !== artifact.currentVersion && options.force !== true) {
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
    // `update` re-validates, writes the immutable version, mirrors it into live rooms, and
    // audits `artifact.updated`; the proposal bookkeeping happens below.
    const result = await this.deps.artifacts.update(
      actor,
      slug,
      {
        content: prepared.files ? undefined : (prepared.content ?? ''),
        ...(prepared.files ? { files: prepared.files } : {}),
        parent_version: artifact.currentVersion,
        change_note: changeNote,
      },
      { skipCapabilityGate: true },
    );

    const now = Date.now();
    const resolved = await this.deps.repo.resolveProposal(proposal.id, {
      status: 'merged',
      resolvedBy: actor.userId,
      resolvedAt: now,
      mergedVersion: result.version,
    });
    if (!resolved) {
      throw new ServiceError(
        409,
        'proposal_not_open',
        'Another reviewer resolved this proposal first; nothing else was written.',
      );
    }
    const superseded = await this.deps.repo.supersedeOpenProposals(artifact.id, proposal.id, now);
    this.deps.broker.publish(artifact.id, {
      type: 'proposal_resolved',
      proposal_id: proposal.id,
      status: 'merged',
      updated_at: now,
    });
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'proposal.merged',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        proposal_id: proposal.id,
        base_version: proposal.baseVersion,
        merged_version: result.version,
        force: options.force === true,
        superseded,
        author: author?.email ?? null,
      },
    });

    const fresh = (await this.deps.repo.findProposal(proposal.id)) ?? proposal;
    return {
      proposal: await this.view(fresh, result.version),
      slug,
      version: result.version,
      change_note: changeNote,
      capabilities: result.capabilities,
      ...(result.warnings ? { warnings: result.warnings } : {}),
    };
  }

  /** Reject (editor+) or withdraw (author) a proposal. */
  async reject(
    actor: Actor,
    slug: string,
    proposalId: string,
    reason?: string,
  ): Promise<{ proposal: ProposalView }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    const artifact = access.artifact;
    const proposal = await this.loadProposal(artifact, proposalId);
    const isAuthor = proposal.authorId === actor.userId;
    if (!(isAuthor || canPerform(access.role, 'review_proposal'))) {
      throw accessDenied();
    }
    if (proposal.status !== 'open') {
      throw new ServiceError(409, 'proposal_not_open', `This proposal is already ${proposal.status}.`, {
        status: proposal.status,
      });
    }
    if (typeof reason === 'string' && reason.length > 0) {
      assertValidText(reason, 'Rejection reason');
    }
    const now = Date.now();
    const resolved = await this.deps.repo.resolveProposal(proposal.id, {
      status: 'rejected',
      resolvedBy: actor.userId,
      resolvedAt: now,
      rejectionReason: reason ?? null,
    });
    if (!resolved) {
      throw new ServiceError(409, 'proposal_not_open', 'Another reviewer resolved this proposal first.');
    }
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
    const fresh = (await this.deps.repo.findProposal(proposal.id)) ?? proposal;
    return { proposal: await this.view(fresh, artifact.currentVersion) };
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

  private async loadProposal(artifact: Artifact, proposalId: string): Promise<EditProposal> {
    const proposal = await this.deps.repo.findProposal(proposalId);
    if (!proposal || proposal.artifactId !== artifact.id) throw notFound('Proposal not found.');
    return proposal;
  }
}

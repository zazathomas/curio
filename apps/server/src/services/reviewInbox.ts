/**
 * Personal review inbox: the open `@mentions`, reviewable staged proposals, and live
 * confirmations that belong to one signed-in human, merged newest-first.
 *
 * Eligibility is derived from current state on every read — the viewer's effective artifact
 * role (owner, direct, group, or folder grant), open comment threads, reviewable proposals,
 * and unexpired confirmations — so the inbox is a projection rather than a second copy of
 * the activity feed. The only persisted inbox state is a viewer's own dismissal of a
 * mention (`inbox_mention_dismissals`), which never affects anyone else. Comment bodies,
 * proposal payloads, and confirmation payloads never enter the projection (AC-8, EM-3).
 */

import { canPerform, hasRole, maxRole, type Role } from '@curio/shared';
import type { Actor } from '../context.js';
import type { Artifact, Comment, Grant, PendingAction } from '../db/types.js';
import {
  decodeCursor,
  encodeCursor,
  type KeysetPosition,
  type MentionCandidateRow,
  type ProposalCandidateRow,
  type Repo,
} from '../db/repo.js';
import { recordAudit } from './audit.js';
import { PENDING_TTL_MS } from './confirmations.js';
import { ServiceError, invalidRequest, notFound } from './errors.js';
import { proposalReviewPath } from './proposalLinks.js';
import { folderRoleMap, groupIdsForActor } from './sharing.js';

export type InboxKind = 'mention' | 'proposal' | 'confirmation';

export interface InboxItem {
  kind: InboxKind;
  /** Mention: the comment id. Proposal: the proposal id. Confirmation: the pending action id. */
  id: string;
  created_at: number;
  /** Null only for a confirmation whose artifact has since been purged. */
  artifact_slug: string | null;
  artifact_title: string | null;
  /** Short title: artifact title (mention), proposal title, or confirmation summary. */
  label: string;
  /** Why the item is in this inbox, in one sentence. */
  reason: string;
  /** Exact destination: the comment thread, the proposal diff, or the confirmation page. */
  url: string;
  /** Who created the item: the mentioner, the proposal author, or the requester (self). */
  actor_email: string | null;
  actor_via: 'web' | 'agent' | null;
  /** Confirmations only: when the decision lapses (epoch ms). */
  expires_at: number | null;
}

export interface InboxPage {
  items: InboxItem[];
  /** Opaque keyset cursor for the next page; null on the last page. */
  next_cursor: string | null;
}

export interface ReviewInboxDeps {
  repo: Repo;
}

/** Matches the reply-depth bound enforced by `CommentService.add`. */
const MAX_THREAD_DEPTH = 16;
/** SQL candidates fetched per round trip before in-memory eligibility filtering. */
const CANDIDATE_BATCH = 200;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

/** The viewer's current principals, resolved once per request. */
export interface InboxViewer {
  userId: string;
  /** Primary email plus verified aliases, lower-cased. */
  emails: string[];
  /** DB memberships plus plugin-asserted groups. */
  groupIds: string[];
  /** Effective folder roles (a folder grant applies to every descendant folder). */
  folderRoles: Map<string, Role>;
  /** Artifact-scoped sub-token allowlist; null for a browser session. */
  artifactScope: string[] | null;
}

/** Local alias kept so the existing source methods keep their short parameter type. */
type Viewer = InboxViewer;

interface RawItem {
  item: InboxItem;
}

/** A signed-in browser session; asserted once per request by `assertHuman`. */
type SignedIn = Actor & { userId: string };

function compareNewest(a: RawItem, b: RawItem): number {
  return b.item.created_at - a.item.created_at || (a.item.id < b.item.id ? 1 : a.item.id > b.item.id ? -1 : 0);
}

/** Current principals of a signed-in viewer: emails, groups, and the folders they reach. */
export async function resolveInboxViewer(
  repo: Repo,
  actor: Actor & { userId: string },
  now = Date.now(),
): Promise<InboxViewer> {
  const emails = (await repo.allEmailsForUser(actor.userId)).map((email) => email.toLowerCase()).sort();
  const groupIds = [...new Set(await groupIdsForActor(repo, actor))].sort();
  const folderRoles = await folderRoleMap(repo, emails, now, groupIds);
  return { userId: actor.userId, emails, groupIds, folderRoles, artifactScope: actor.artifactScope };
}

/**
 * Effective role per artifact for the viewer, mirroring `resolveAccess` in
 * `sharing.ts` (max of direct, group, and inherited folder grants; owner; workspace
 * templates) but resolved in bulk for a page of candidates. Deleted, expired (unless held),
 * and otherwise unreachable artifacts get no entry; anonymous public-link access never
 * counts, because the inbox is a signed-in surface. Exported so the read-only handoff uses
 * the same role predicate without going through the human-only inbox API.
 */
export async function inboxRolesFor(
  repo: Repo,
  viewer: InboxViewer,
  artifacts: Artifact[],
  now = Date.now(),
): Promise<Map<string, Role>> {
  const roles = new Map<string, Role>();
  const live = artifacts.filter(
    (artifact) =>
      artifact.deletedAt === null && !(artifact.expiresAt !== null && artifact.expiresAt <= now && !artifact.legalHold),
  );
  if (live.length === 0) return roles;
  const grantsByArtifact = new Map<string, Grant[]>();
  for (const grant of await repo.listGrantsForArtifacts(live.map((artifact) => artifact.id))) {
    const bucket = grantsByArtifact.get(grant.artifactId);
    if (bucket) bucket.push(grant);
    else grantsByArtifact.set(grant.artifactId, [grant]);
  }
  for (const artifact of live) {
    if (artifact.ownerId === viewer.userId) {
      roles.set(artifact.id, 'owner');
      continue;
    }
    let direct: Role | null = null;
    for (const grant of grantsByArtifact.get(artifact.id) ?? []) {
      if (grant.status !== 'active' || (grant.expiresAt !== null && grant.expiresAt <= now)) continue;
      const addressed =
        grant.principalKind === 'group'
          ? viewer.groupIds.includes(grant.principal)
          : viewer.emails.includes(grant.principal.toLowerCase());
      if (addressed) direct = maxRole(direct, grant.role as Role);
    }
    const inherited = artifact.folderId ? (viewer.folderRoles.get(artifact.folderId) ?? null) : null;
    const effective = maxRole(direct, inherited);
    if (effective) {
      roles.set(artifact.id, effective);
      continue;
    }
    if (
      artifact.isTemplate &&
      artifact.templateVisibility === 'workspace' &&
      (!viewer.artifactScope || viewer.artifactScope.includes(artifact.slug))
    ) {
      roles.set(artifact.id, 'viewer');
    }
  }
  return roles;
}

/** Same rule `ProposalService.merge` applies to a human: editor or owner, and only the owner under the proposal lock. */
export function canReviewProposal(artifact: Artifact, role: Role | null): boolean {
  if (!canPerform(role, 'review_proposal')) return false;
  return !artifact.agentProposalLock || hasRole(role, 'owner');
}

export class ReviewInboxService {
  constructor(private readonly deps: ReviewInboxDeps) {}

  /**
   * One page of the viewer's inbox, newest first. Each source is paged independently with
   * the same keyset position, so merging the newest `limit` of the union and emitting the
   * last item's position never skips or repeats an item across pages.
   */
  async list(actor: Actor, options: { limit?: number | undefined; cursor?: string | null | undefined } = {}): Promise<InboxPage> {
    this.assertHuman(actor);
    const limit = Math.min(Math.max(Math.floor(options.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
    const after = this.position(options.cursor);
    const now = Date.now();
    const viewer = await this.viewer(actor, now);
    // One extra item per source proves whether another page exists.
    const wanted = limit + 1;
    const [mentions, proposals, confirmations] = await Promise.all([
      this.mentionItems(actor, viewer, after, wanted, now),
      this.proposalItems(actor, viewer, after, wanted, now),
      this.confirmationItems(actor, viewer, after, wanted, now),
    ]);
    const merged = [...mentions, ...proposals, ...confirmations].sort(compareNewest);
    const items = merged.map((entry) => entry.item).slice(0, limit);
    const last = items[items.length - 1];
    return {
      items,
      next_cursor: merged.length > limit && last ? encodeCursor(last.created_at, last.id) : null,
    };
  }

  /**
   * Dismiss one mention for the calling user only. Idempotent: repeating the dismissal is a
   * no-op. The mention must be one the caller currently receives (they can reach the
   * artifact, comments are enabled, and a mention row addresses them); anything else is the
   * same `404` so the route never reveals comments on artifacts the caller cannot see.
   */
  async dismissMention(actor: Actor, commentId: string): Promise<{ ok: true; id: string }> {
    this.assertHuman(actor);
    const now = Date.now();
    const comment = await this.deps.repo.findComment(commentId);
    const missing = (): ServiceError => notFound('Mention not found.');
    if (!comment) throw missing();
    const [artifact] = await this.deps.repo.listArtifactsByIds([comment.artifactId]);
    // CO-3: comments (and with them mentions) are disabled while an artifact is public.
    if (!artifact || artifact.public) throw missing();
    const viewer = await this.viewer(actor, now);
    const roles = await this.rolesFor(viewer, [artifact], now);
    if (!roles.has(artifact.id)) throw missing();
    const mentions = await this.deps.repo.listMentions(comment.id);
    const addressed = mentions.some((mention) =>
      mention.principalKind === 'group'
        ? viewer.groupIds.includes(mention.principal)
        : viewer.emails.includes(mention.principal),
    );
    if (!addressed) throw missing();

    // Idempotent: a repeat is a no-op and leaves no second audit entry behind.
    const inserted = await this.deps.repo.insertMentionDismissal(actor.userId, comment.id, now);
    if (inserted) {
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: 'human',
        actorId: actor.userId,
        action: 'inbox.mention_dismissed',
        artifactId: artifact.id,
        ip: actor.ip,
        userAgent: actor.userAgent,
        sessionId: actor.sessionId,
        // Metadata only: the comment body never enters the audit log (AC-8).
        details: { slug: artifact.slug, comment_id: comment.id },
      });
    }
    return { ok: true, id: comment.id };
  }

  /* ------------------------------ sources ------------------------------ */

  /** Mentions addressed to the viewer on artifacts they can currently read, in open threads. */
  private async mentionItems(
    actor: SignedIn,
    viewer: Viewer,
    after: KeysetPosition | null,
    wanted: number,
    now: number,
  ): Promise<RawItem[]> {
    const seen = new Set<string>();
    const items = await this.collect<MentionCandidateRow, InboxItem>(
      wanted,
      after,
      (position, size) =>
        this.deps.repo.listMentionsForPrincipals(viewer, { limit: size, after: position, now }),
      (row) => ({ at: row.createdAt, id: row.commentId }),
      async (batch) => {
        // One comment may address several of the viewer's principals; keep it once, preferring
        // a direct email match over a group match so the reason is stable.
        const byComment = new Map<string, MentionCandidateRow>();
        for (const row of batch) {
          if (seen.has(row.commentId)) continue;
          const existing = byComment.get(row.commentId);
          if (!existing || (existing.principalKind === 'group' && row.principalKind === 'email')) {
            byComment.set(row.commentId, row);
          }
        }
        for (const commentId of byComment.keys()) seen.add(commentId);
        return this.eligibleMentions(actor, viewer, [...byComment.values()], now);
      },
    );
    return items.map((item) => ({ item }));
  }

  /** Drop mentions whose artifact is no longer readable, whose thread resolved, or that the viewer dismissed. */
  private async eligibleMentions(
    actor: SignedIn,
    viewer: Viewer,
    rows: MentionCandidateRow[],
    now: number,
  ): Promise<InboxItem[]> {
    if (rows.length === 0) return [];
    const artifacts = await this.deps.repo.listArtifactsByIds([...new Set(rows.map((row) => row.artifactId))]);
    const roles = await this.rolesFor(viewer, artifacts, now);
    const dismissed = new Set(
      await this.deps.repo.listMentionDismissals(
        actor.userId,
        rows.map((row) => row.commentId),
      ),
    );
    const open = await this.openCommentThreads(rows.map((row) => row.commentId));
    const kept = rows.filter(
      (row) => roles.has(row.artifactId) && !dismissed.has(row.commentId) && open.has(row.commentId),
    );
    if (kept.length === 0) return [];
    const [comments, groups] = await Promise.all([
      this.deps.repo.findCommentsByIds(kept.map((row) => row.commentId)),
      this.deps.repo.findGroupsByIds([
        ...new Set(kept.flatMap((row) => (row.principalKind === 'group' ? [row.principal] : []))),
      ]),
    ]);
    const commentById = new Map(comments.map((comment) => [comment.id, comment]));
    const users = await this.deps.repo.findUsersByIds([...new Set(comments.map((comment) => comment.authorId))]);
    const emailByUserId = new Map(users.map((user) => [user.id, user.email]));
    const artifactById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
    const groupNames = new Map(groups.map((group) => [group.id, group.name]));
    const items: InboxItem[] = [];
    for (const row of kept) {
      const artifact = artifactById.get(row.artifactId);
      const comment = commentById.get(row.commentId);
      if (!artifact || !comment) continue;
      const who = authorLabel(emailByUserId.get(comment.authorId) ?? null, comment.authorVia);
      const reason =
        row.principalKind === 'group'
          ? `Your group ${groupNames.get(row.principal) ?? row.principal} was mentioned by ${who}.`
          : `You were mentioned by ${who}.`;
      items.push({
        kind: 'mention',
        id: comment.id,
        created_at: comment.createdAt,
        artifact_slug: artifact.slug,
        artifact_title: artifact.title,
        label: artifact.title,
        reason,
        url: `/a/${artifact.slug}?comment=${comment.id}`,
        actor_email: emailByUserId.get(comment.authorId) ?? null,
        actor_via: comment.authorVia,
        expires_at: null,
      });
    }
    return items;
  }

  /** Open proposals the viewer may merge or reject; never their own browser submissions. */
  private async proposalItems(
    actor: SignedIn,
    viewer: Viewer,
    after: KeysetPosition | null,
    wanted: number,
    now: number,
  ): Promise<RawItem[]> {
    const items = await this.collect<ProposalCandidateRow, InboxItem>(
      wanted,
      after,
      (position, size) =>
        this.deps.repo.listOpenProposalsForPrincipals(
          { userId: viewer.userId, emails: viewer.emails, groupIds: viewer.groupIds, folderIds: [...viewer.folderRoles.keys()] },
          { limit: size, after: position, now },
        ),
      (row) => ({ at: row.createdAt, id: row.id }),
      async (batch) => {
        // Own browser submissions are already excluded in SQL; what remains needs a role that
        // may merge or reject (editor or owner, and only the owner under the proposal lock).
        const artifacts = await this.deps.repo.listArtifactsByIds([...new Set(batch.map((row) => row.artifactId))]);
        const roles = await this.rolesFor(viewer, artifacts, now);
        const artifactById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
        const kept = batch.filter((row) => {
          const artifact = artifactById.get(row.artifactId);
          return artifact !== undefined && this.canReview(artifact, roles.get(row.artifactId) ?? null);
        });
        if (kept.length === 0) return [];
        const users = await this.deps.repo.findUsersByIds([...new Set(kept.map((row) => row.authorId))]);
        const emailByUserId = new Map(users.map((user) => [user.id, user.email]));
        return kept.map((row) => {
          const artifact = artifactById.get(row.artifactId)!;
          const email = emailByUserId.get(row.authorId) ?? null;
          const who = row.authorId === actor.userId ? 'Your agent' : authorLabel(email, row.authorVia);
          const stale =
            row.baseVersion < row.currentVersion
              ? ` It is based on v${row.baseVersion} and the artifact is now at v${row.currentVersion}.`
              : '';
          return {
            kind: 'proposal' as const,
            id: row.id,
            created_at: row.createdAt,
            artifact_slug: artifact.slug,
            artifact_title: artifact.title,
            label: row.title,
            reason: `${who} proposed this change; review the diff.${stale}`,
            url: proposalReviewPath(artifact.slug, row.id),
            actor_email: email,
            actor_via: row.authorVia === 'agent' ? 'agent' : 'web',
            expires_at: null,
          };
        });
      },
    );
    return items.map((item) => ({ item }));
  }

  /**
   * Live (unresolved, unexpired) confirmations the viewer requested through an agent. A
   * decision linked to an artifact is listed only while the viewer can still reach that
   * artifact: its title, slug, and the request summary (which names the artifact) must not
   * surface after a grant revocation, ownership transfer, or deletion. Rows the viewer can no
   * longer act on are dropped inside the paging loop, so the remaining ones keep their place.
   */
  private async confirmationItems(
    actor: SignedIn,
    viewer: Viewer,
    after: KeysetPosition | null,
    wanted: number,
    now: number,
  ): Promise<RawItem[]> {
    // `expires_at` is `created_at + TTL` on every row, so it orders exactly like `created_at`.
    const items = await this.collect<PendingAction, InboxItem>(
      wanted,
      after,
      (position, size) =>
        this.deps.repo.listLivePendingActionsForUser(actor.userId, {
          limit: size,
          after: position ? { at: position.at + PENDING_TTL_MS, id: position.id } : null,
          now,
        }),
      (action) => ({ at: action.expiresAt - PENDING_TTL_MS, id: action.id }),
      async (batch) => {
        const artifacts = await this.deps.repo.listArtifactsByIds([
          ...new Set(batch.flatMap((action) => (action.artifactId ? [action.artifactId] : []))),
        ]);
        const roles = await this.rolesFor(viewer, artifacts, now);
        const artifactById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
        return batch
          .filter((action) => action.artifactId === null || roles.has(action.artifactId))
          .map((action) => {
            const artifact = action.artifactId ? artifactById.get(action.artifactId) : undefined;
            return {
              kind: 'confirmation' as const,
              id: action.id,
              created_at: action.expiresAt - PENDING_TTL_MS,
              artifact_slug: artifact?.slug ?? null,
              artifact_title: artifact?.title ?? null,
              label: summaryOf(action),
              reason: 'Your agent requested this action; approve or deny it before it expires.',
              url: `/confirm/${action.id}`,
              actor_email: actor.email,
              actor_via: 'agent' as const,
              expires_at: action.expiresAt,
            };
          });
      },
    );
    return items.map((item) => ({ item }));
  }

  /**
   * Walk SQL candidates newest-first in bounded batches, keeping the rows `keep` returns,
   * until `wanted` rows are kept or the source is exhausted. The keyset advances past every
   * fetched row so filtered-out rows are never fetched twice within one page.
   */
  private async collect<T, U>(
    wanted: number,
    after: KeysetPosition | null,
    fetchPage: (after: KeysetPosition | null, size: number) => Promise<T[]>,
    position: (row: T) => KeysetPosition,
    keep: (rows: T[]) => Promise<U[]>,
  ): Promise<U[]> {
    const kept: U[] = [];
    let cursor = after;
    for (;;) {
      const size = Math.max(CANDIDATE_BATCH, wanted);
      const rows = await fetchPage(cursor, size);
      if (rows.length === 0) return kept;
      for (const row of await keep(rows)) {
        kept.push(row);
        if (kept.length >= wanted) return kept;
      }
      cursor = position(rows[rows.length - 1]!);
      if (rows.length < size) return kept;
    }
  }

  /* ----------------------------- eligibility --------------------------- */

  /** Inbox reads and dismissals are for a signed-in browser session only. */
  private assertHuman(actor: Actor): asserts actor is Actor & { userId: string } {
    if (!actor.userId || !actor.user) {
      throw new ServiceError(401, 'authentication_required', 'Sign in to view your inbox.');
    }
    if (actor.via !== 'web') {
      throw new ServiceError(
        403,
        'access_denied',
        'The inbox is only available to a signed-in browser session; API tokens cannot read it.',
      );
    }
  }

  private position(cursor: string | null | undefined): KeysetPosition | null {
    if (cursor === undefined || cursor === null || cursor.length === 0) return null;
    const decoded = decodeCursor(cursor);
    if (!decoded || !Number.isSafeInteger(decoded.updatedAt) || decoded.updatedAt < 0 || decoded.id.length === 0 || decoded.id.length > 128) {
      throw invalidRequest('The inbox cursor is malformed; request the first page without a cursor.');
    }
    return { at: decoded.updatedAt, id: decoded.id };
  }

  /** Current principals of the viewer: emails, groups, and the folders they reach. */
  private async viewer(actor: Actor & { userId: string }, now: number): Promise<Viewer> {
    return resolveInboxViewer(this.deps.repo, actor, now);
  }

  /** Effective role per artifact for the viewer (shared with the handoff resource). */
  private async rolesFor(viewer: Viewer, artifacts: Artifact[], now: number): Promise<Map<string, Role>> {
    return inboxRolesFor(this.deps.repo, viewer, artifacts, now);
  }

  /** Same rule `ProposalService.merge` applies to a human: editor or owner, and only the owner under the proposal lock. */
  private canReview(artifact: Artifact, role: Role | null): boolean {
    return canReviewProposal(artifact, role);
  }

  /**
   * Comments whose whole thread (the comment and every ancestor) is still unresolved. A
   * resolved reply or root closes the thread for everything beneath it, so a mention inside
   * leaves the inbox as soon as any ancestor is resolved.
   */
  private async openCommentThreads(commentIds: string[]): Promise<Set<string>> {
    const open = new Set<string>();
    const cache = new Map<string, Comment | null>();
    for (const comment of await this.deps.repo.findCommentsByIds(commentIds)) cache.set(comment.id, comment);
    const load = async (id: string): Promise<Comment | null> => {
      if (!cache.has(id)) cache.set(id, (await this.deps.repo.findComment(id)) ?? null);
      return cache.get(id) ?? null;
    };
    for (const id of commentIds) {
      let cursor = await load(id);
      let isOpen = cursor !== null;
      const visited = new Set<string>();
      while (cursor && isOpen && visited.size < MAX_THREAD_DEPTH && !visited.has(cursor.id)) {
        visited.add(cursor.id);
        if (cursor.resolvedAt !== null) isOpen = false;
        else cursor = cursor.parentId ? await load(cursor.parentId) : null;
      }
      if (isOpen) open.add(id);
    }
    return open;
  }
}

/** `email` for a human author, `email's agent` for an agent-authored row, never a display name. */
function authorLabel(email: string | null, via: string): string {
  if (via === 'agent') return email ? `${email}'s agent` : 'an agent';
  return email ?? 'a teammate';
}

/** Human-readable summary stored on every pending action by `ConfirmationService.create`. */
function summaryOf(action: PendingAction): string {
  return typeof action.payload.summary === 'string' && action.payload.summary.length > 0
    ? action.payload.summary
    : `${action.kind} request`;
}

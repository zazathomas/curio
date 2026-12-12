/**
 * User-scoped agent inbox replay shared by `GET /api/v1/agents/events` (SSE catch-up on
 * connect) and `GET /api/v1/agents/inbox` (one-shot reconciliation for always-on daemons).
 *
 * Returns human comments (and agent hand-offs addressed to another agent) plus open pending
 * edit requests created at or after `since`, oldest first, for the non-public artifacts the actor
 * owns or holds a grant on. The query is inverted
 * so a daemon polling every minute costs O(new events), not O(artifacts): the two `created_at`
 * indexes are scanned for rows newer than `since` first, and only the artifacts those rows
 * point at are then checked for access. When nothing changed there are no candidates and the
 * replay answers without touching the artifact table at all. Replaying through one endpoint
 * lets a daemon reconcile with a single request instead of listing every artifact's comments
 * on a timer.
 */

import { maxRole, type Role } from '@curio/shared';
import type { Actor } from '../context.js';
import type { Artifact, Grant } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { ArtifactService } from './artifacts.js';
import type { UserInboxEvent } from './broker.js';
import { mentionedHandles } from './comments.js';
import { folderRoleMap, groupIdsForActor } from './sharing.js';

const MAX_EVENTS = 100;
/**
 * Rows scanned per table on each replay. A 60 s window usually holds a handful; hitting the
 * cap means a busier window than one scan covers, which is reported through `truncated` so
 * the daemon asks again from the last event it received.
 */
const SCAN_CAP = 500;

export interface AgentInboxDeps {
  repo: Repo;
  /**
   * No longer read by the replay (it used to page through the library listing on every
   * call); accepted so existing construction sites keep compiling.
   */
  artifacts?: ArtifactService | undefined;
}

export interface InboxReplayResult {
  events: UserInboxEvent[];
  /** True when either scan hit its cap or more accessible events exist than `limit` allows; callers should ask again from the last `ts`. */
  truncated: boolean;
  /** Server clock at the time of the query, so daemons can anchor cursors to server time. */
  now: number;
}

/**
 * The inbox's read gate for a candidate artifact: live, non-public, and inside an
 * artifact-scoped credential's allowlist. Exported so the handoff resource applies exactly
 * the same private/public and scope restrictions when it exposes review work.
 */
export function inboxAccessibleArtifact(artifact: Artifact, actor: Actor, now: number): boolean {
  return (
    !artifact.public &&
    artifact.deletedAt === null &&
    !(artifact.expiresAt !== null && artifact.expiresAt <= now && !artifact.legalHold) &&
    (!actor.artifactScope || actor.artifactScope.includes(artifact.slug))
  );
}

/**
 * Role a non-owner holds on `artifact` through sharing only: `max(direct email or group grant,
 * inherited folder grant)`, counting active, unexpired grants that address one of the user's
 * emails or groups. Null when the artifact was never shared with them. Workspace-wide template
 * readability is deliberately not part of this: the inbox covers owned and shared artifacts.
 */
export function sharedRole(
  artifact: Artifact,
  emails: string[],
  groupIds: string[],
  grants: Grant[],
  folderRoles: Map<string, Role>,
  now: number,
): Role | null {
  let direct: Role | null = null;
  for (const grant of grants) {
    if (grant.status !== 'active' || (grant.expiresAt !== null && grant.expiresAt <= now)) continue;
    const addressed =
      grant.principalKind === 'group'
        ? groupIds.includes(grant.principal)
        : emails.includes(grant.principal.toLowerCase());
    if (addressed) direct = maxRole(direct, grant.role as Role);
  }
  const inherited = artifact.folderId ? (folderRoles.get(artifact.folderId) ?? null) : null;
  return maxRole(direct, inherited);
}

export class AgentInboxService {
  constructor(private readonly deps: AgentInboxDeps) {}

  async replay(actor: Actor, since: number, limit = MAX_EVENTS): Promise<InboxReplayResult> {
    const now = Date.now();
    const cap = Math.min(Math.max(Math.floor(limit), 1), MAX_EVENTS);
    const userId = actor.userId;
    if (!userId) return { events: [], truncated: false, now };

    // Step 1: what changed since `since` (two indexed range scans, oldest first). The rows are
    // only candidates: they come from every user's artifacts and are filtered by access next.
    const [recentComments, openEdits] = await Promise.all([
      this.deps.repo.listRecentHumanCommentsSince(since, SCAN_CAP),
      this.deps.repo.listOpenPendingEditsSince(since, SCAN_CAP),
    ]);
    const scanTruncated = recentComments.length >= SCAN_CAP || openEdits.length >= SCAN_CAP;
    const candidateIds = [
      ...new Set([
        ...recentComments.map((row) => row.comment.artifactId),
        ...openEdits.map((row) => row.request.artifactId),
      ]),
    ];
    // Nothing changed anywhere: answer without a single artifact lookup.
    if (candidateIds.length === 0) return { events: [], truncated: false, now };

    // Step 2: authorize only the candidate artifacts (normally a handful).
    const accessible = await this.accessibleSlugs(actor, userId, await this.deps.repo.listArtifactsByIds(candidateIds), now);
    const visibleComments = recentComments.filter((row) => accessible.has(row.comment.artifactId));
    const visibleEdits = openEdits.filter((row) => accessible.has(row.request.artifactId));

    const events: UserInboxEvent[] = [];
    for (const { comment, authorEmail } of visibleComments.slice(0, cap)) {
      const slug = accessible.get(comment.artifactId);
      if (!slug) continue;
      events.push({
        type: 'agent_inbox',
        event_id: `comment:${comment.id}`,
        kind: 'comment_created',
        artifact_slug: slug,
        artifact_id: comment.artifactId,
        comment_id: comment.id,
        author_email: authorEmail,
        author_via: comment.authorVia,
        parent_id: comment.parentId,
        sent_to_agent: comment.sentToAgent,
        mentioned_handles: mentionedHandles(comment.body),
        ts: comment.createdAt,
      });
    }
    for (const { request, authorEmail } of visibleEdits.slice(0, cap)) {
      const slug = accessible.get(request.artifactId);
      if (!slug) continue;
      events.push({
        type: 'agent_inbox',
        event_id: `pending_edit:${request.id}`,
        kind: 'pending_edit_created',
        artifact_slug: slug,
        artifact_id: request.artifactId,
        request_id: request.id,
        author_email: authorEmail,
        author_via: 'web',
        ts: request.createdAt,
      });
    }
    events.sort((a, b) => a.ts - b.ts || a.event_id.localeCompare(b.event_id));
    const truncated = scanTruncated || visibleComments.length > cap || visibleEdits.length > cap;
    return { events, truncated, now };
  }

  /**
   * Slug by artifact id for the candidate artifacts the actor may read comments on: the same
   * set the library listing's "mine" and "shared" scopes produce (owned, or shared through an
   * active direct, group, or inherited folder grant). Public, deleted, expired (unless held),
   * and otherwise unreachable artifacts are dropped without any existence hint (AC-8, CO-3),
   * and an artifact-scoped token only ever sees its allowlisted slugs (AI-3). One batched grant
   * query serves every candidate; only artifacts owned by someone else need grant lookups.
   */
  private async accessibleSlugs(
    actor: Actor,
    userId: string,
    artifacts: Artifact[],
    now: number,
  ): Promise<Map<string, string>> {
    const slugByArtifactId = new Map<string, string>();
    const live = artifacts.filter((artifact) => inboxAccessibleArtifact(artifact, actor, now));
    const shared = live.filter((artifact) => artifact.ownerId !== userId);
    if (shared.length === 0) {
      for (const artifact of live) slugByArtifactId.set(artifact.id, artifact.slug);
      return slugByArtifactId;
    }

    const emails = (await this.deps.repo.allEmailsForUser(userId)).map((email) => email.toLowerCase());
    const groupIds = await groupIdsForActor(this.deps.repo, actor);
    const grantsByArtifact = new Map<string, Grant[]>();
    for (const grant of await this.deps.repo.listGrantsForArtifacts(shared.map((artifact) => artifact.id))) {
      const bucket = grantsByArtifact.get(grant.artifactId);
      if (bucket) bucket.push(grant);
      else grantsByArtifact.set(grant.artifactId, [grant]);
    }
    const folderRoles = shared.some((artifact) => artifact.folderId !== null)
      ? await folderRoleMap(this.deps.repo, emails, now, groupIds)
      : new Map<string, Role>();

    for (const artifact of live) {
      if (
        artifact.ownerId === userId ||
        sharedRole(artifact, emails, groupIds, grantsByArtifact.get(artifact.id) ?? [], folderRoles, now) !== null
      ) {
        slugByArtifactId.set(artifact.id, artifact.slug);
      }
    }
    return slugByArtifactId;
  }
}

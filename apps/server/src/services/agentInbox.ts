/**
 * User-scoped agent inbox replay shared by `GET /api/v1/agents/events` (SSE catch-up on
 * connect) and `GET /api/v1/agents/inbox` (one-shot reconciliation for always-on daemons).
 *
 * Walks every non-public artifact the actor owns or has been shared (paginated, bounded) and
 * returns human comments plus open pending edit requests created at or after `since`, oldest
 * first. Replaying through one endpoint lets a daemon reconcile with a single request instead
 * of listing every artifact's comments on a timer.
 */

import type { Actor } from '../context.js';
import type { Repo } from '../db/repo.js';
import type { ArtifactService } from './artifacts.js';
import type { UserInboxEvent } from './broker.js';

/** Upper bound on artifact pages walked per replay (100 per page). */
const MAX_ARTIFACT_PAGES = 20;
const MAX_EVENTS = 100;

export interface AgentInboxDeps {
  repo: Repo;
  artifacts: ArtifactService;
}

export interface InboxReplayResult {
  events: UserInboxEvent[];
  /** True when the artifact walk or either query hit its cap; callers should ask again from the last `ts`. */
  truncated: boolean;
  /** Server clock at the time of the query, so daemons can anchor cursors to server time. */
  now: number;
}

export class AgentInboxService {
  constructor(private readonly deps: AgentInboxDeps) {}

  /** Slug by artifact id for every non-public artifact the actor can see (owned + shared). */
  async accessibleArtifactSlugs(actor: Actor): Promise<{ slugByArtifactId: Map<string, string>; truncated: boolean }> {
    const slugByArtifactId = new Map<string, string>();
    let truncated = false;
    for (const scope of ['mine', 'shared'] as const) {
      let cursor: string | undefined;
      let pages = 0;
      for (;;) {
        const page = await this.deps.artifacts.list(actor, { scope, limit: 100, ...(cursor ? { cursor } : {}) });
        for (const item of page.items) {
          if (item.public) continue;
          if (actor.artifactScope && !actor.artifactScope.includes(item.slug)) continue;
          slugByArtifactId.set(item.id, item.slug);
        }
        pages += 1;
        if (!page.nextCursor) break;
        if (pages >= MAX_ARTIFACT_PAGES) {
          truncated = true;
          break;
        }
        cursor = page.nextCursor;
      }
    }
    return { slugByArtifactId, truncated };
  }

  async replay(actor: Actor, since: number, limit = MAX_EVENTS): Promise<InboxReplayResult> {
    const now = Date.now();
    const cap = Math.min(Math.max(Math.floor(limit), 1), MAX_EVENTS);
    if (!actor.userId) return { events: [], truncated: false, now };
    const { slugByArtifactId, truncated: artifactsTruncated } = await this.accessibleArtifactSlugs(actor);
    const artifactIds = [...slugByArtifactId.keys()];
    if (artifactIds.length === 0) return { events: [], truncated: artifactsTruncated, now };

    const [recentComments, openEdits] = await Promise.all([
      this.deps.repo.listRecentHumanCommentsForArtifacts(artifactIds, since, cap),
      this.deps.repo.listOpenPendingEditsForArtifacts(artifactIds, since, cap),
    ]);
    const events: UserInboxEvent[] = [];
    for (const { comment, authorEmail } of recentComments) {
      const slug = slugByArtifactId.get(comment.artifactId);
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
        ts: comment.createdAt,
      });
    }
    for (const { request, authorEmail } of openEdits) {
      const slug = slugByArtifactId.get(request.artifactId);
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
    const truncated = artifactsTruncated || recentComments.length >= cap || openEdits.length >= cap;
    return { events, truncated, now };
  }
}

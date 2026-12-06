/**
 * Unified per-artifact activity timeline (M25).
 *
 * The hash-chained audit log is the source of truth; this service projects the
 * non-sensitive subset of its rows for one artifact into a chronological feed. It never
 * re-reads artifact bodies, storage values, prompt text, or any row the audit log itself
 * deliberately redacts (AC-8, EM-3, AD-3).
 */

import type { Actor } from '../context.js';
import type { Repo } from '../db/repo.js';
import type { PolicyService } from './policy.js';
import { assertCan, resolveAccess } from './sharing.js';

export type ActivityKind =
  | 'version'
  | 'proposal'
  | 'comment'
  | 'access'
  | 'export'
  | 'governance'
  | 'refresh';

export interface ActivityEntryView {
  id: number;
  kind: ActivityKind;
  action: string;
  at: number;
  actor_email: string | null;
  actor_type: string;
  summary: string;
  detail: Record<string, unknown> | null;
}

export interface ActivityServiceDeps {
  repo: Repo;
  policy: PolicyService;
}

/** Audit action → timeline bucket. Anything absent here is intentionally not surfaced. */
const ACTION_KINDS: Record<string, ActivityKind> = {
  'artifact.created': 'version',
  'artifact.updated': 'version',
  'artifact.patched': 'version',
  'artifact.restored': 'version',
  'artifact.snapshot': 'version',
  'artifact.forked': 'version',
  'artifact.duplicated': 'version',
  'artifact.tags_updated': 'version',
  'proposal.created': 'proposal',
  'proposal.merged': 'proposal',
  'proposal.rejected': 'proposal',
  'proposal.lock_enabled': 'proposal',
  'proposal.lock_disabled': 'proposal',
  'comment.created': 'comment',
  'comment.resolved': 'comment',
  'comment.mentioned': 'comment',
  'share.invited': 'access',
  'share.revoked': 'access',
  'share.blocked': 'access',
  'share.grant_expired': 'access',
  'share.public_link_enabled': 'access',
  'share.public_link_disabled': 'access',
  'share.lock_enabled': 'access',
  'share.lock_disabled': 'access',
  'share.embed_enabled': 'access',
  'share.embed_disabled': 'access',
  'artifact.downloaded': 'export',
  'artifact.exported': 'export',
  'exports.bulk': 'export',
  'artifact.deleted': 'governance',
  'retention.legal_hold_placed': 'governance',
  'retention.legal_hold_released': 'governance',
  'retention.soft_deleted': 'governance',
  'retention.purged': 'governance',
  'admin.artifact_taken_down': 'governance',
  'admin.artifact_transferred': 'governance',
  'artifact.refreshed': 'refresh',
};

/** Human-readable one-liner. Metadata only: never artifact or comment content. */
function summarize(kind: ActivityKind, action: string, details: Record<string, unknown> | null): string {
  const version = typeof details?.version === 'number' ? details.version : null;
  switch (action) {
    case 'artifact.created':
      return `Published v${version ?? 1}`;
    case 'artifact.updated':
      return `Published v${version ?? '?'}`;
    case 'artifact.patched':
      return `Patched to v${version ?? '?'} (${String(details?.applied_hunks ?? 0)} hunk(s))`;
    case 'artifact.restored':
      return `Restored v${String(details?.from_version ?? '?')} as v${version ?? '?'}`;
    case 'artifact.snapshot':
      return `Saved a named version (v${version ?? '?'})`;
    case 'artifact.forked':
      return 'Forked from another artifact';
    case 'artifact.duplicated':
      return 'Duplicated into a new artifact';
    case 'artifact.tags_updated':
      return 'Updated tags';
    case 'proposal.created':
      return `Proposed a change on v${String(details?.base_version ?? '?')}`;
    case 'proposal.merged':
      return `Merged a proposal into v${String(details?.merged_version ?? '?')}`;
    case 'proposal.rejected':
      return details?.withdrawn === true ? 'Withdrew a proposal' : 'Rejected a proposal';
    case 'proposal.lock_enabled':
      return 'Required proposals for agent edits';
    case 'proposal.lock_disabled':
      return 'Allowed direct agent edits again';
    case 'comment.created':
      return details?.reply === true ? 'Replied in a thread' : 'Added a comment';
    case 'comment.resolved':
      return 'Resolved a comment';
    case 'comment.mentioned':
      return `Mentioned ${String(details?.count ?? 1)} teammate(s)`;
    case 'share.invited':
      return `Shared as ${String(details?.role ?? 'viewer')} (${String(details?.count ?? 1)} principal(s))`;
    case 'share.revoked':
      return 'Revoked access';
    case 'share.blocked':
      return 'A share was blocked by policy';
    case 'share.grant_expired':
      return `A ${String(details?.role ?? 'viewer')} grant expired`;
    case 'share.public_link_enabled':
      return 'Enabled the public link';
    case 'share.public_link_disabled':
      return 'Disabled the public link';
    case 'share.lock_enabled':
      return 'Required confirmation for agent shares';
    case 'share.lock_disabled':
      return 'Stopped requiring confirmation for agent shares';
    case 'share.embed_enabled':
      return 'Enabled embedding on approved sites';
    case 'share.embed_disabled':
      return 'Disabled embedding';
    case 'artifact.downloaded':
      return 'Downloaded the artifact';
    case 'artifact.exported':
      return `Exported as ${String(details?.format ?? 'file')}`;
    case 'exports.bulk':
      return 'Bulk-exported the library';
    case 'artifact.deleted':
      return 'Deleted the artifact';
    case 'retention.legal_hold_placed':
      return 'Placed a legal hold';
    case 'retention.legal_hold_released':
      return 'Released a legal hold';
    case 'retention.soft_deleted':
      return 'Soft-deleted by the retention policy';
    case 'retention.purged':
      return 'Purged by the retention policy';
    case 'admin.artifact_taken_down':
      return 'Taken down by an operator';
    case 'admin.artifact_transferred':
      return 'Ownership transferred by an operator';
    case 'artifact.refreshed':
      return `Refreshed ${String(details?.target_key ?? 'data')} from ${String(details?.connector ?? 'a connector')}`;
    default:
      return kind === 'version' ? 'Published a version' : action.replace(/[._]/g, ' ');
  }
}

export class ActivityService {
  constructor(private readonly deps: ActivityServiceDeps) {}

  /** Chronological (newest first) activity for one artifact the caller can read. */
  async list(actor: Actor, slug: string, options: { limit?: number } = {}): Promise<{
    slug: string;
    entries: ActivityEntryView[];
    counts: Record<ActivityKind, number>;
  }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = await this.deps.repo.listAudit({ artifactId: access.artifact.id, limit: 400 });
    const counts: Record<ActivityKind, number> = {
      version: 0,
      proposal: 0,
      comment: 0,
      access: 0,
      export: 0,
      governance: 0,
      refresh: 0,
    };
    // Only surfaced actions become entries, but every row feeds the per-kind counts.
    const surfaced = rows.filter((row) => {
      const kind = ACTION_KINDS[row.action];
      if (!kind) return false;
      counts[kind] += 1;
      return true;
    }).slice(0, limit);
    // One batched lookup for every actor on the page instead of one query per actor.
    const actorIds = [...new Set(surfaced.flatMap((row) => (row.actorId ? [row.actorId] : [])))];
    const emails = new Map((await this.deps.repo.findUsersByIds(actorIds)).map((user) => [user.id, user.email]));
    const entries: ActivityEntryView[] = surfaced.map((row) => ({
      id: row.id,
      kind: ACTION_KINDS[row.action]!,
      action: row.action,
      at: row.ts,
      actor_email: (row.actorId && emails.get(row.actorId)) || null,
      actor_type: row.actorType,
      summary: summarize(ACTION_KINDS[row.action]!, row.action, row.details),
      detail: this.safeDetail(row.details),
    }));
    return { slug, entries, counts };
  }

  /**
   * Whitelist of detail keys that may be shown: counts, versions, roles, and names of record
   * types. Anything else (paths, hashes of content, client strings) stays in the audit log.
   */
  private safeDetail(details: Record<string, unknown> | null): Record<string, unknown> | null {
    if (!details) return null;
    const allowed = [
      'version',
      'from_version',
      'merged_version',
      'base_version',
      'role',
      'count',
      'format',
      'applied_hunks',
      'reply',
      'reason',
      'principal_kind',
      'target_key',
      'connector',
      'tool',
      'status',
    ];
    const out: Record<string, unknown> = {};
    for (const key of allowed) {
      const value = details[key];
      if (value === undefined || value === null) continue;
      if (typeof value === 'string' && key === 'reason') {
        out[key] = value.slice(0, 200);
        continue;
      }
      if (['string', 'number', 'boolean'].includes(typeof value)) out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : null;
  }
}

/**
 * Read paths and view construction.
 *
 * `ArtifactReads` authorizes once through the shared `resolveAccess`/`assertCan` predicates and
 * then projects rows into the view shapes REST and MCP both return. Anonymous public-link
 * readers are clamped to the current version here, before any content is loaded.
 */

import {
  canPerform,
  diffTargets,
  extensionForMime,
  extractArtifactPreview,
  extractThumbnailSource,
  hasRole,
  maxRole,
  type ArtifactPreview,
  type ListQuery,
  type Role,
} from '@curio/shared';
import type { Actor } from '../../context.js';
import { decodeCursor, type ArtifactSummaryRow, type Repo } from '../../db/repo.js';
import type { Artifact, ArtifactVersion } from '../../db/types.js';
import type { PolicyService } from '../policy.js';
import { canReviewProposal } from '../reviewInbox.js';
import { toAgentRunView } from '../comments.js';
import { accessDenied, invalidRequest, notFound } from '../errors.js';
import { aggregateReactions } from '../reactions.js';
import {
  assertCan,
  folderRoleMap,
  groupIdsForActor,
  loadVersion,
  loadVersionMetadata,
  resolveAccess,
  type Access,
} from '../sharing.js';
import type { ArtifactContext } from './context.js';
import { resourceUri, versionView, type ArtifactView, type CommentView, type VersionView } from './types.js';
import { effectiveVersionLimit } from './versions.js';

export interface DiffResult {
  from: VersionView;
  to: VersionView;
  unified: string;
  files: { file: string; status: string; patch: string }[];
  additions: number;
  deletions: number;
}

/** Unified diff between two stored versions; shared by reads and the stale-write error path. */
export function buildDiff(fromVersion: ArtifactVersion, toVersion: ArtifactVersion): DiffResult {
  const diff = diffTargets(
    fromVersion.files
      ? { kind: 'bundle', files: fromVersion.files }
      : { kind: 'single', content: fromVersion.content ?? '' },
    toVersion.files
      ? { kind: 'bundle', files: toVersion.files }
      : { kind: 'single', content: toVersion.content ?? '' },
    `content.${extensionForMime(toVersion.type)}`,
  );
  return {
    from: versionView(fromVersion),
    to: versionView(toVersion),
    unified: diff.patch,
    files: diff.files.map((file) => ({ file: file.file, status: file.status, patch: file.patch })),
    additions: diff.additions,
    deletions: diff.deletions,
  };
}

/** Nav-rail counts: shared authz context, exact list semantics for each library scope. */
export async function artifactCountsForActor(
  repo: Repo,
  policyService: PolicyService,
  actor: Actor,
): Promise<{ all: number; starred: number; templates: number; shared: number }> {
  if (!actor.userId) throw accessDenied();
  const policy = await policyService.get();
  const emails = await repo.allEmailsForUser(actor.userId);
  const groupIds = await groupIdsForActor(repo, actor);
  const now = Date.now();
  if (actor.via === 'web' && (actor.sessionId || actor.authSource === 'local_dev')) {
    await repo.activateGrantsForEmails(emails, now);
  }
  const folderMap = await folderRoleMap(repo, emails, now, groupIds);
  const userId = actor.userId;
  const base = {
    userId,
    emails,
    galleryMetadata: actor.via === 'web',
    includePreview: false,
    sessionId: actor.clientSessionId ?? actor.sessionId,
    limit: 1,
    offset: 0,
    ...(actor.artifactScope ? { slugs: actor.artifactScope } : {}),
  };
  const folderIds = [...folderMap.keys()];
  const [mine, starred, templates, shared] = await Promise.all([
    repo.listArtifacts({ ...base, scope: 'mine' }),
    repo.listArtifacts({ ...base, scope: 'mine', starredBy: userId }),
    repo.listArtifacts({
      ...base,
      scope: 'templates',
      galleryMetadata: false,
      folderIds,
      groupIds,
      publicAllowed: policy.POLICY_PUBLIC_LINKS,
    }),
    repo.listArtifacts({ ...base, scope: 'shared', folderIds, groupIds }),
  ]);
  const count = (result: { total?: number; items: unknown[] }): number => result.total ?? result.items.length;
  return {
    all: count(mine),
    starred: count(starred),
    templates: count(templates),
    shared: count(shared),
  };
}

/** Authorize a read and derive its ETag from metadata columns before any body is loaded. */
export async function loadArtifactVersionMetadataForRead(
  repo: Repo,
  policyService: PolicyService,
  actor: Actor,
  slug: string,
  requestedVersion?: number,
): Promise<{ access: Access; version: ArtifactVersion; entityTag: string }> {
  const policy = await policyService.get();
  const access = await resolveAccess(repo, actor, slug, { policy });
  assertCan(access, 'read', policy);
  let versionNumber = requestedVersion ?? access.artifact.currentVersion;
  if (access.anonymous && versionNumber !== access.artifact.currentVersion) {
    versionNumber = access.artifact.currentVersion;
  }
  const version = await loadVersionMetadata(repo, access.artifact, versionNumber, policy);
  return {
    access,
    version,
    entityTag: `${version.contentSha256}-v${version.version}-f${Number(access.artifact.focusModeDefault)}`,
  };
}

export class ArtifactReads {
  constructor(private readonly ctx: ArtifactContext) {}

  private async toView(
    access: Access,
    version: ArtifactVersion | null,
    actor?: Actor,
  ): Promise<ArtifactView> {
    const { artifact } = access;
    const [tags, policy] = await Promise.all([this.ctx.repo.listTags(artifact.id), this.ctx.policy.get()]);
    const starred = actor?.userId ? await this.ctx.repo.isStarred(actor.userId, artifact.id) : false;
    const effectiveMaxVersions = effectiveVersionLimit(artifact, policy);
    return {
      slug: artifact.slug,
      url: `/a/${artifact.slug}`,
      resource_uri: resourceUri(artifact.slug),
      id: artifact.id,
      title: artifact.title,
      type: artifact.type,
      icon: artifact.icon,
      description: artifact.description,
      capabilities: artifact.capabilities,
      connector_tools: artifact.connectorTools,
      storage_mode: artifact.storageMode,
      public: artifact.public,
      public_notice_enabled: artifact.publicNoticeEnabled,
      focus_mode_default: artifact.focusModeDefault,
      agent_share_lock: artifact.agentShareLock,
      agent_proposal_lock: artifact.agentProposalLock,
      is_template: artifact.isTemplate,
      template_category: artifact.templateCategory,
      template_visibility: artifact.templateVisibility,
      // UI-UX U5: governance status in the Inspect drawer (retention must skip holds).
      legal_hold: artifact.legalHold,
      folder_id: artifact.folderId,
      forked_from: artifact.forkedFrom,
      forking_disabled: artifact.forkingDisabled,
      tags,
      starred,
      max_versions: artifact.maxVersions,
      effective_max_versions: effectiveMaxVersions,
      current_version: artifact.currentVersion,
      created_at: artifact.createdAt,
      updated_at: artifact.updatedAt,
      expires_at: artifact.expiresAt,
      owned: hasRole(access.role, 'owner'),
      ...(actor?.via === 'web' ? {
        can_invite: canPerform(access.role, 'invite', { editorsCanInvite: policy.POLICY_EDITORS_CAN_INVITE }),
      } : {}),
      role: access.role,
      version: version ? versionView(version) : null,
    };
  }

  async get(
    actor: Actor,
    slug: string,
    options: {
      version?: number | undefined;
      includeContent?: boolean;
      includeComments?: boolean;
    } = {},
  ): Promise<ArtifactView> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    let versionNumber = options.version ?? access.artifact.currentVersion;
    if (access.anonymous && versionNumber !== access.artifact.currentVersion) {
      // Public-link visitors only ever see the current version (AC-4).
      versionNumber = access.artifact.currentVersion;
    }
    // A metadata-only read projects the row without its payload columns instead of loading
    // content, bundle JSON and compiled JS only to drop them.
    const version =
      options.includeContent === false
        ? await loadVersionMetadata(this.ctx.repo, access.artifact, versionNumber, policy)
        : await loadVersion(this.ctx.repo, access.artifact, versionNumber, policy);
    const view = await this.toView(access, version, actor);

    if (options.includeComments) {
      const canReadComments = !access.anonymous && (access.role !== null || !access.artifact.public);
      if (canReadComments && !access.artifact.public) {
        view.comments = await this.listComments(access, actor.userId);
      }
    }
    return view;
  }

  /**
   * The inert gallery thumbnail summary for one artifact's current version (web UI only).
   *
   * Uses the same extractor and the same source limits as the gallery list query
   * (`include_preview=true`: 64 KiB of content, 4 KiB of bundle JSON), so the Share view's
   * preview matches the artifact's grid card exactly. Authorization is the normal read check;
   * non-web callers get `null`, keeping excerpts out of the API/MCP contract like the list.
   */
  async preview(
    actor: Actor,
    slug: string,
  ): Promise<{ slug: string; version: number; preview: ArtifactPreview | null; thumbnail_source: string | null; thumbnail_language: string | null }> {
    const view = await this.get(actor, slug);
    const version = view.version;
    if (actor.via !== 'web' || !version) {
      return { slug: view.slug, version: version?.version ?? view.current_version, preview: null, thumbnail_source: null, thumbnail_language: null };
    }
    const content = typeof version.content === 'string' ? version.content.slice(0, 65536) : null;
    const files = version.files ? JSON.stringify(version.files).slice(0, 4096) : null;
    return {
      slug: view.slug,
      version: version.version,
      preview: extractArtifactPreview(version.type, view.title, content, files),
      thumbnail_source: extractThumbnailSource(version.type, content),
      thumbnail_language: version.language ?? null,
    };
  }

  private async listComments(access: Access, viewerId: string | null = null): Promise<CommentView[]> {
    const comments = await this.ctx.repo.listComments(access.artifact.id);
    if (comments.length === 0) return [];
    const commentIds = comments.map((comment) => comment.id);
    const uniqueAuthorIds = [...new Set(comments.map((comment) => comment.authorId))];
    const [reactions, allMentions, authorUsers, agentRuns] = await Promise.all([
      this.ctx.repo.listReactions(commentIds),
      this.ctx.repo.listMentionsForComments(commentIds),
      this.ctx.repo.findUsersByIds(uniqueAuthorIds),
      this.ctx.repo.listAgentRuns(commentIds),
    ]);
    const reactionsByComment = new Map<string, typeof reactions>();
    for (const reaction of reactions) {
      const bucket = reactionsByComment.get(reaction.commentId);
      if (bucket) bucket.push(reaction);
      else reactionsByComment.set(reaction.commentId, [reaction]);
    }
    const authors = new Map<string, string | null>(authorUsers.map((user) => [user.id, user.email]));
    const agentRunsByComment = new Map<string, typeof agentRuns>();
    for (const run of agentRuns) {
      const bucket = agentRunsByComment.get(run.commentId);
      if (bucket) bucket.push(run);
      else agentRunsByComment.set(run.commentId, [run]);
    }

    const mentionedGroupIds = [
      ...new Set(allMentions.filter((m) => m.principalKind === 'group').map((m) => m.principal)),
    ];
    const groupsById = new Map(
      (await this.ctx.repo.findGroupsByIds(mentionedGroupIds)).map((group) => [group.id, group.name]),
    );
    const mentionsByComment = new Map<string, { principal_kind: 'email' | 'group'; principal: string }[]>();
    for (const row of allMentions) {
      const list = mentionsByComment.get(row.commentId) ?? [];
      list.push({
        principal_kind: row.principalKind === 'group' ? 'group' : 'email',
        principal: row.principalKind === 'group' ? (groupsById.get(row.principal) ?? row.principal) : row.principal,
      });
      mentionsByComment.set(row.commentId, list);
    }

    return comments.map((comment) => {
      const email = authors.get(comment.authorId) ?? null;
      let anchor: Record<string, unknown> | null = null;
      if (comment.anchorJson) {
        try {
          anchor = JSON.parse(comment.anchorJson) as Record<string, unknown>;
        } catch {
          anchor = null;
        }
      }
      return {
        id: comment.id,
        author_email: email,
        author_label: email ? (comment.authorVia === 'agent' ? `agent via ${email}` : email) : comment.authorVia,
        author_via: comment.authorVia,
        agent_name: comment.agentName,
        body: comment.body,
        parent_id: comment.parentId,
        version: comment.version,
        sent_to_agent: comment.sentToAgent,
        created_at: comment.createdAt,
        resolved_at: comment.resolvedAt,
        anchor_kind: comment.anchorKind,
        anchor,
        reactions: aggregateReactions(reactionsByComment.get(comment.id) ?? [], viewerId),
        mentions: mentionsByComment.get(comment.id) ?? [],
        // Latest persisted daemon run per handle (Live agent step feed); the step feed itself is ephemeral.
        agent_runs: (agentRunsByComment.get(comment.id) ?? []).map(toAgentRunView),
      };
    });
  }

  async list(actor: Actor, query: ListQuery): Promise<{ items: ArtifactSummaryRow[]; nextCursor: string | null; total?: number }> {
    // The repository ignores a cursor it cannot decode (returning the first page); reject it instead.
    if (query.cursor !== undefined && decodeCursor(query.cursor) === null) {
      throw invalidRequest('cursor is malformed; pass the next_cursor returned by a previous page.');
    }
    if (query.cursor !== undefined && query.sort !== undefined && query.sort !== 'updated:desc') {
      throw invalidRequest('cursor pagination is only supported with the default sort; use offset with custom sort.');
    }
    const policy = await this.ctx.policy.get();
    const includePreview = actor.via === 'web' && query.include_preview === true;
    const galleryMetadata = actor.via === 'web' && Boolean(actor.userId) && query.scope !== 'public' && query.scope !== 'templates';
    if (query.needs_review && !galleryMetadata) return { items: [], nextCursor: null };
    if (query.scope === 'public' && !policy.POLICY_PUBLIC_LINKS) {
      return { items: [], nextCursor: null };
    }
    if (query.scope === 'templates' && !actor.userId) {
      // Anonymous visitors may browse public templates when public links are enabled.
      if (!policy.POLICY_PUBLIC_LINKS) return { items: [], nextCursor: null };
      return this.ctx.repo.listArtifacts({
        scope: 'templates',
        userId: null,
        publicAllowed: true,
        includePreview,
        query: query.query,
        ...(query.sort ? { sort: query.sort } : {}),
        ...(query.category ? { category: query.category } : {}),
        limit: query.limit,
        ...(query.offset !== undefined ? { offset: query.offset } : {}),
        cursor: query.cursor,
      });
    }
    if (!actor.userId) {
      if (query.scope !== 'public') throw accessDenied();
      return this.ctx.repo.listArtifacts({
        scope: 'public',
        userId: null,
        includePreview,
        query: query.query,
        type: query.type,
        ...(query.sort ? { sort: query.sort } : {}),
        limit: query.limit,
        ...(query.offset !== undefined ? { offset: query.offset } : {}),
        cursor: query.cursor,
        ...(query.tag ? { tag: query.tag } : {}),
      });
    }
    const emails = await this.ctx.repo.allEmailsForUser(actor.userId);
    const groupIds = await groupIdsForActor(this.ctx.repo, actor);
    if (query.scope === 'shared' && actor.via === 'web' && (actor.sessionId || actor.authSource === 'local_dev')) {
      await this.ctx.repo.activateGrantsForEmails(emails, Date.now());
    }
    const folderMap = await folderRoleMap(this.ctx.repo, emails, Date.now(), groupIds);

    // `scope: "folder"` lists one folder; the caller must reach it directly or by grant.
    if (query.scope === 'folder') {
      if (!query.folder_id) throw invalidRequest('folder_id is required when scope is "folder".');
      const folder = await this.ctx.repo.findFolderById(query.folder_id);
      if (!folder) throw notFound('Folder not found.');
      if (folder.ownerId !== actor.userId && !folderMap.has(folder.id)) throw accessDenied();
    }

    const result = await this.ctx.repo.listArtifacts({
      scope: query.scope,
      userId: actor.userId,
      emails,
      galleryMetadata,
      includePreview,
      ...(query.needs_review ? {
        reviewFolderIds: [...folderMap].filter(([, role]) => canPerform(role, 'review_proposal')).map(([id]) => id),
        reviewOwnerFolderIds: [...folderMap].filter(([, role]) => hasRole(role, 'owner')).map(([id]) => id),
      } : {}),
      sessionId: actor.clientSessionId ?? actor.sessionId,
      query: query.query,
      type: query.type,
      ...(query.sort ? { sort: query.sort } : {}),
      ...(query.sort === 'role:asc' ? { folderRoles: folderMap } : {}),
      limit: query.limit,
      ...(query.offset !== undefined ? { offset: query.offset } : {}),
      cursor: query.cursor,
      ...(query.scope === 'folder' && query.folder_id ? { folderId: query.folder_id } : {}),
      ...(query.scope === 'shared' || query.scope === 'templates' ? { folderIds: [...folderMap.keys()] } : {}),
      ...(query.scope === 'shared' || query.scope === 'templates' || query.scope === 'folder' ? { groupIds } : {}),
      ...(query.starred ? { starredBy: actor.userId } : {}),
      ...(query.tag ? { tag: query.tag } : {}),
      ...(query.scope === 'templates' && query.category ? { category: query.category } : {}),
      ...(query.scope === 'templates' ? { publicAllowed: policy.POLICY_PUBLIC_LINKS } : {}),
      ...(actor.artifactScope ? { slugs: actor.artifactScope } : {}),
    });

    const items: ArtifactSummaryRow[] = result.items.map((item) => {
      if (item.ownerId === actor.userId) return { ...item, role: 'owner' };
      const folderRole = item.folderId ? (folderMap.get(item.folderId) ?? null) : null;
      const merged = maxRole(item.role as Role, folderRole);
      return { ...item, role: merged ?? item.role };
    });

    // Attach library metadata (tags + star state) for the gallery in one round trip.
    const tagRows = await this.ctx.repo.listTagRows(items.map((item) => item.id));
    const tagMap = new Map<string, string[]>();
    for (const row of tagRows) {
      const list = tagMap.get(row.artifactId) ?? [];
      list.push(row.tag);
      tagMap.set(row.artifactId, list);
    }
    const starredIds = new Set(await this.ctx.repo.listStarredArtifactIds(actor.userId, items.map((item) => item.id)));
    return {
      items: items.map((item) => ({
        ...item,
        tags: tagMap.get(item.id) ?? [],
        starred: starredIds.has(item.id),
        ...(actor.via === 'web' ? {
          canInvite: canPerform(item.role as Role, 'invite', { editorsCanInvite: policy.POLICY_EDITORS_CAN_INVITE }),
          ...(galleryMetadata && !canReviewProposal(item, item.role as Role) ? { openProposals: 0 } : {}),
        } : {}),
      })),
      nextCursor: result.nextCursor,
      ...(result.total !== undefined ? { total: result.total } : {}),
    };
  }

  async versions(actor: Actor, slug: string): Promise<{ artifact: Artifact; versions: VersionView[] }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'read_history', policy);
    const versions = await this.ctx.repo.listVersionMetadata(access.artifact.id);
    // Author emails are exposed only to signed-in callers who already read history with a role;
    // a public-link visitor (or any anonymous caller) never receives an email (AC-8).
    const canSeeAuthors = actor.userId !== null && access.role !== null && !access.anonymous;
    if (!canSeeAuthors) {
      return {
        artifact: access.artifact,
        versions: versions.map((version) => versionView(version as ArtifactVersion)),
      };
    }
    const authorIds = versions
      .map((version) => version.createdBy)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    // One batched lookup for the whole page, never one query per version row.
    const authorEmails = new Map(
      (await this.ctx.repo.findUsersByIds(authorIds)).map((user) => [user.id, user.email] as const),
    );
    return {
      artifact: access.artifact,
      versions: versions.map((version) =>
        versionView(version as ArtifactVersion, authorEmails.get(version.createdBy ?? '') ?? null),
      ),
    };
  }

  async diff(actor: Actor, slug: string, from: number, to?: number): Promise<DiffResult> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'read_history', policy);
    const target = to ?? access.artifact.currentVersion;
    if (access.anonymous && target !== access.artifact.currentVersion) {
      const fromVersion = await this.ctx.repo.findVersion(access.artifact.id, from);
      if (!fromVersion || from !== target) throw accessDenied();
    }
    const fromVersion = await loadVersion(this.ctx.repo, access.artifact, from, policy);
    const toVersion = await loadVersion(this.ctx.repo, access.artifact, target, policy);
    return buildDiff(fromVersion, toVersion);
  }

  /** Authorize and load the exact version payload used to build a render document. */
  async loadForRender(
    actor: Actor,
    slug: string,
    version?: number | undefined,
  ): Promise<{ artifact: Artifact; version: ArtifactVersion }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    let versionNumber = version ?? access.artifact.currentVersion;
    if (access.anonymous && versionNumber !== access.artifact.currentVersion) {
      versionNumber = access.artifact.currentVersion;
    }
    const loaded = await loadVersion(this.ctx.repo, access.artifact, versionNumber, policy);
    return { artifact: access.artifact, version: loaded };
  }
}

/**
 * Explicit source pins (`artifact_dependencies`): an editor declares that an artifact was
 * checked against an exact version of another artifact.
 *
 * Contract (REST `GET|PUT /api/v1/artifacts/:slug/dependencies`,
 * `DELETE /api/v1/artifacts/:slug/dependencies/:source`):
 * - Pins are independent of the inferred `curio://` backlink index (M27): nothing here reads
 *   or writes `artifact_links`, and publishing never touches a pin.
 * - Only a signed-in editor or above may declare, re-pin, or remove. A declaration needs
 *   `read_history` on the source and a still-retained source version; a pin on the artifact
 *   itself is refused; every artifact holds at most `MAX_DEPENDENCIES_PER_ARTIFACT` pins,
 *   enforced inside the same transaction as the insert (no check-then-insert gap) and
 *   reported without naming how many pins exist, since some may be invisible to the caller.
 *   Removing likewise needs `read_history` on the source, so a 200-vs-404 probe can never
 *   confirm a hidden pin on a guessed slug.
 * - Listing needs `read` on the dependent and is never served to anonymous visitors. Each
 *   pin is shown only when the caller can read the source's history *right now*: a source
 *   that was revoked, deleted, or sits outside an artifact-scoped credential's allowlist is
 *   omitted entirely — no slug, title, or count (AC-8).
 * - Agent credentials (AI-3) must hold both endpoints of the edge in their artifact scope for
 *   every operation; the REST layer additionally enforces the matching `curio:*` scope.
 * - A pin exposes `current` (pinned version is still the source's latest) or `changed`
 *   (the source moved on) with an exact `from`/`to` history link, so a reader opens the diff
 *   the pin names rather than whatever is latest.
 */

import {
  MAX_DEPENDENCIES_PER_ARTIFACT,
  canPerform,
  type DependencyStatus,
  type DependencyUpsertInput,
} from '@curio/shared';
import type { Actor } from '../context.js';
import type { Artifact, ArtifactDependency } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import { recordAudit } from './audit.js';
import { uuid } from './crypto.js';
import { ServiceError, accessDenied, notFound } from './errors.js';
import type { PolicyService, PolicyValues } from './policy.js';
import { assertCan, loadVersion, resolveAccess } from './sharing.js';

export interface DependencySourceView {
  slug: string;
  title: string;
  type: string;
  current_version: number;
}

export interface DependencyView {
  id: string;
  source: DependencySourceView;
  /** Exact source version the dependent was checked against. */
  pinned_version: number;
  status: DependencyStatus;
  /** False once the pinned version fell out of the rolling retention window. */
  pinned_version_retained: boolean;
  /** Relative history link (`/a/<source>/history?from=&to=`) for a changed source; null while current. */
  diff_url: string | null;
  declared_by: string;
  created_at: number;
  updated_at: number;
}

export interface DependenciesView {
  slug: string;
  /** Only pins whose source the caller can read; hidden sources are absent, not counted. */
  dependencies: DependencyView[];
  /** Caller may declare, re-pin, or remove (signed in, editor or above). */
  can_edit: boolean;
  limit: number;
}

export interface DependencyServiceDeps {
  repo: Repo;
  policy: PolicyService;
}

/** Exact, shareable comparison link for one source revision range. */
export function dependencyDiffPath(slug: string, from: number, to: number): string {
  return `/a/${encodeURIComponent(slug)}/history?from=${from}&to=${to}`;
}

/**
 * AI-3: an artifact-scoped credential may only name an allowlisted slug. Checked for both
 * endpoints of an edge, so a token scoped to the dependent can never learn about a source
 * outside its allowlist (not even that a pin on it exists).
 */
function assertInArtifactScope(actor: Actor, slug: string): void {
  if (actor.artifactScope && !actor.artifactScope.includes(slug)) {
    throw new ServiceError(
      403,
      'artifact_scope_violation',
      `This token is scoped to ${actor.artifactScope.join(', ')} and cannot access "${slug}".`,
      { allowed: actor.artifactScope },
    );
  }
}

export class DependencyService {
  constructor(private readonly deps: DependencyServiceDeps) {}

  /** Pins on one artifact, filtered to the sources the caller can read (authenticated readers). */
  async list(actor: Actor, slug: string, readableLimit = MAX_DEPENDENCIES_PER_ARTIFACT): Promise<DependenciesView> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    // Anonymous public-link visitors never see pins — nor whether any exist.
    if (access.anonymous || !actor.userId) throw accessDenied();
    const dependencies: DependencyView[] = [];
    for (const row of await this.deps.repo.listDependencies(access.artifact.id)) {
      const source = await this.readableSource(actor, row.sourceArtifactId, policy);
      if (!source) continue;
      dependencies.push(await this.view(row, source));
      // Apply the limit after authorization: hidden pins must not affect truncation hints.
      if (dependencies.length >= readableLimit) break;
    }
    return {
      slug: access.artifact.slug,
      dependencies,
      can_edit: canPerform(access.role, 'edit', { editorsCanInvite: policy.POLICY_EDITORS_CAN_INVITE }),
      limit: MAX_DEPENDENCIES_PER_ARTIFACT,
    };
  }

  /**
   * Declare a pin, or re-pin an existing one to another retained version. Omitting
   * `version` pins the source's current version.
   */
  async declare(actor: Actor, slug: string, input: DependencyUpsertInput): Promise<DependencyView> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    if (!actor.userId) throw accessDenied();
    const artifact = access.artifact;
    assertInArtifactScope(actor, artifact.slug);
    if (input.source === artifact.slug) {
      throw new ServiceError(
        400,
        'self_dependency',
        'An artifact cannot pin itself as a source. Name another artifact.',
        { slug: artifact.slug },
      );
    }
    assertInArtifactScope(actor, input.source);
    // The declarer must be able to read the source's history, so the pinned revision can be inspected.
    const sourceAccess = await resolveAccess(this.deps.repo, actor, input.source, { policy });
    assertCan(sourceAccess, 'read_history', policy);
    const source = sourceAccess.artifact;
    // Exact and retained: a pruned version answers `version_pruned`, a missing one `not_found`.
    const version = await loadVersion(this.deps.repo, source, input.version ?? source.currentVersion, policy);

    // The cap is checked and the row written in one transaction (locked on the dependent), so
    // two concurrent declarations at the cap cannot both land.
    const now = Date.now();
    const result = await this.deps.repo.upsertDependency(
      {
        id: uuid(),
        artifactId: artifact.id,
        sourceArtifactId: source.id,
        sourceVersion: version.version,
        declaredBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      },
      MAX_DEPENDENCIES_PER_ARTIFACT,
    );
    if (result.outcome === 'artifact_gone') throw notFound('Artifact not found.');
    if (result.outcome === 'limit_reached') {
      // Names the configured limit only: the caller may not be able to see every pin that
      // counts toward it, so the current total must not come back (AC-8).
      throw new ServiceError(
        400,
        'dependency_limit_reached',
        `This artifact has reached its limit of ${MAX_DEPENDENCIES_PER_ARTIFACT} declared source pins (MAX_DEPENDENCIES_PER_ARTIFACT); remove a pin before declaring another.`,
        { limit: MAX_DEPENDENCIES_PER_ARTIFACT },
      );
    }

    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: result.outcome === 'repinned' ? 'artifact.dependency_repinned' : 'artifact.dependency_declared',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      // Metadata only: slugs and version numbers, never artifact text (AC-8).
      details: {
        slug: artifact.slug,
        source_slug: source.slug,
        version: version.version,
        previous_version: result.outcome === 'repinned' ? result.previousVersion : null,
        client: actor.clientName,
      },
    });
    return this.view(result.row, source);
  }

  /**
   * Remove the pin on one source. The caller must be able to read the source's history: the
   * source is resolved *before* any lookup or deletion, so a revoked, missing, or soft-deleted
   * source all answer the same uniform denial and an editor can never use a 200-vs-404
   * difference to confirm a hidden pin on a guessed slug.
   */
  async remove(actor: Actor, slug: string, sourceSlug: string): Promise<{ deleted: boolean; source_slug: string }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    if (!actor.userId) throw accessDenied();
    const artifact = access.artifact;
    assertInArtifactScope(actor, artifact.slug);
    assertInArtifactScope(actor, sourceSlug);
    const sourceAccess = await resolveAccess(this.deps.repo, actor, sourceSlug, { policy });
    assertCan(sourceAccess, 'read_history', policy);
    const source = sourceAccess.artifact;
    const deleted = await this.deps.repo.deleteDependency(artifact.id, source.id);
    if (!deleted) throw notFound(`No source pin for "${sourceSlug}" is declared on this artifact.`);
    const now = Date.now();
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.dependency_removed',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug: artifact.slug, source_slug: source.slug, client: actor.clientName },
    });
    return { deleted: true, source_slug: source.slug };
  }

  /**
   * The source of a pin, but only when the caller may read its history: the artifact must
   * still exist, sit inside an artifact-scoped credential's allowlist, and resolve to a role
   * holding `read_history`. Anything else hides the pin completely (uniform, no hints).
   */
  private async readableSource(actor: Actor, sourceArtifactId: string, policy: PolicyValues): Promise<Artifact | null> {
    const source = await this.deps.repo.findArtifactById(sourceArtifactId);
    if (!source) return null;
    if (actor.artifactScope && !actor.artifactScope.includes(source.slug)) return null;
    try {
      const sourceAccess = await resolveAccess(this.deps.repo, actor, source.slug, { policy });
      assertCan(sourceAccess, 'read_history', policy);
      return source;
    } catch {
      return null;
    }
  }

  private async view(row: ArtifactDependency, source: Artifact): Promise<DependencyView> {
    const changed = source.currentVersion !== row.sourceVersion;
    const retained = await this.deps.repo.hasVersion(source.id, row.sourceVersion);
    return {
      id: row.id,
      source: {
        slug: source.slug,
        title: source.title,
        type: source.type,
        current_version: source.currentVersion,
      },
      pinned_version: row.sourceVersion,
      status: changed ? 'changed' : 'current',
      pinned_version_retained: retained,
      diff_url: changed ? dependencyDiffPath(source.slug, row.sourceVersion, source.currentVersion) : null,
      declared_by: row.declaredBy,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    };
  }
}

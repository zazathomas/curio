/**
 * Library and template mutations: metadata-only settings, version-limit configuration,
 * and the copy-based template operations.
 *
 * These paths never mint a version unless they explicitly say so; each one authorizes through
 * `resolveAccess`/`assertCan`, writes once, audits once, and returns the same projection REST
 * and MCP expose.
 */

import {
  ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT,
  DEFAULT_MAX_VERSIONS_PER_ARTIFACT,
  generateSlug,
  hasRole,
  isValidSlug,
} from '@curio/shared';
import type { Actor } from '../../context.js';
import type { ArtifactAsset } from '../../db/types.js';
import { recordAudit } from '../audit.js';
import { checkAssetCopy } from '../assetLifecycle.js';
import { uuid } from '../crypto.js';
import { ServiceError, accessDenied, invalidRequest, notFound } from '../errors.js';
import { assertCan, loadVersion, resolveAccess } from '../sharing.js';
import { emitPublished, indexBacklinks, type ArtifactContext } from './context.js';
import { permittedCapabilities, type ArtifactPublishing } from './publishing.js';
import {
  artifactUrl,
  assertValidMetadata,
  resolveArtifactExpiry,
  resourceUri,
  type CreateResult,
} from './types.js';

export class ArtifactLibrary {
  constructor(
    private readonly ctx: ArtifactContext,
    private readonly publishing: ArtifactPublishing,
  ) {}

  /* --------------------------- library (M9) --------------------------- */

  /** Star/unstar an artifact for the current user (WEB-1). Requires read access. */
  async star(actor: Actor, slug: string, starred: boolean): Promise<{ slug: string; starred: boolean }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    if (!actor.userId) throw accessDenied();
    if (starred) await this.ctx.repo.addStar(actor.userId, access.artifact.id, Date.now());
    else await this.ctx.repo.removeStar(actor.userId, access.artifact.id);
    return { slug, starred };
  }

  /** Replace the tag set on an artifact (editors and above). */
  async setTags(actor: Actor, slug: string, tags: string[]): Promise<{ slug: string; tags: string[] }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    const unique = [...new Set(tags)].slice(0, 20).sort();
    await this.ctx.repo.replaceTags(access.artifact.id, unique, Date.now());
    await recordAudit(this.ctx.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.tags_updated',
      artifactId: access.artifact.id,
      ip: actor.ip,
      sessionId: actor.sessionId,
      details: { slug, tags: unique },
    });
    return { slug, tags: unique };
  }

  /** File an artifact into a folder the caller owns, or unfile it (AC-7). */
  async setFolder(actor: Actor, slug: string, folderId: string | null): Promise<{ slug: string; folder_id: string | null }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    if (folderId) {
      const folder = await this.ctx.repo.findFolderById(folderId);
      if (!folder) throw notFound('Folder not found.');
      if (folder.ownerId !== actor.userId) throw accessDenied();
    }
    await this.ctx.repo.setArtifactFolder(access.artifact.id, folderId, Date.now());
    await recordAudit(this.ctx.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: folderId ? 'artifact.filed' : 'artifact.unfiled',
      artifactId: access.artifact.id,
      ip: actor.ip,
      details: { slug, folder_id: folderId },
    });
    return { slug, folder_id: folderId };
  }

  /** Owner switch that blocks forking (LC-7). */
  async setForkingDisabled(actor: Actor, slug: string, disabled: boolean): Promise<{ slug: string; forking_disabled: boolean }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'manage_capabilities', policy);
    await this.ctx.repo.setArtifactForkingDisabled(access.artifact.id, disabled, Date.now());
    await recordAudit(this.ctx.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: disabled ? 'artifact.fork_disabled' : 'artifact.fork_enabled',
      artifactId: access.artifact.id,
      ip: actor.ip,
      details: { slug },
    });
    return { slug, forking_disabled: disabled };
  }

  /** Owner / co-owner / operator: set, extend, or clear an artifact's auto-expiry (TTL). */
  async setExpiry(
    actor: Actor,
    slug: string,
    input: { expires_in_hours?: number | null | undefined; expires_at?: number | null | undefined },
  ): Promise<{ slug: string; expires_at: number | null }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    const operator = actor.user?.isOperator === true;
    if (!hasRole(access.role, 'owner') && !operator) throw accessDenied();
    const now = Date.now();
    const expiresAt = resolveArtifactExpiry(input, now);
    await this.ctx.repo.setArtifactExpiry(access.artifact.id, expiresAt, now);
    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.expiry_updated',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug, expires_at: expiresAt, operator },
    });
    return { slug, expires_at: expiresAt };
  }

  async setFocusModeDefault(actor: Actor, slug: string, enabled: boolean): Promise<{ focus_mode_default: boolean }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    if (!hasRole(access.role, 'owner')) throw accessDenied();
    const now = Date.now();
    await this.ctx.repo.setArtifactFocusModeDefault(access.artifact.id, enabled, now);
    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.focus_mode_default_updated',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { focus_mode_default: enabled },
    });
    return { focus_mode_default: enabled };
  }

  /**
   * Owner / co-owner: configure per-artifact max_versions (1..ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT,
   * or null to reset to DEFAULT_MAX_VERSIONS_PER_ARTIFACT). If the artifact currently has more
   * versions than the new limit, requires `truncate: true` (otherwise returns 409
   * `truncation_required` listing the exact versions the same pruning selector would remove).
   * A lowered limit that would delete versions is refused with `409 legal_hold` while the
   * artifact is held. A confirmed call may send back `expected_versions`; if the selection
   * changed in between, it answers 409 again instead of deleting unseen versions.
   */
  async setMaxVersions(
    actor: Actor,
    slug: string,
    maxVersions: number | null,
    options: { truncate?: boolean; expectedVersions?: number[] } = {},
  ): Promise<{
    slug: string;
    max_versions: number | null;
    effective_max_versions: number;
    truncated_versions: number[];
  }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    if (!hasRole(access.role, 'owner')) {
      throw accessDenied();
    }
    if (maxVersions !== null) {
      if (!Number.isInteger(maxVersions) || maxVersions < 1 || maxVersions > ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT) {
        throw invalidRequest(
          `max_versions must be an integer between 1 and ${ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT} (or null for default ${DEFAULT_MAX_VERSIONS_PER_ARTIFACT}).`,
        );
      }
    }
    const now = Date.now();
    const outcome = await this.ctx.repo.applyMaxVersionLimit({
      artifactId: access.artifact.id,
      maxVersions,
      policyMaxVersions: policy.MAX_VERSIONS_PER_ARTIFACT,
      truncate: options.truncate === true,
      ...(options.expectedVersions !== undefined ? { expectedVersions: options.expectedVersions } : {}),
      updatedAt: now,
    });
    if (outcome.outcome === 'artifact_gone') throw notFound('Artifact not found.');
    if (outcome.outcome === 'legal_hold') {
      await recordAudit(this.ctx.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'artifact.max_versions_refused',
        artifactId: access.artifact.id,
        ip: actor.ip,
        userAgent: actor.userAgent,
        sessionId: actor.sessionId,
        details: {
          slug,
          max_versions: maxVersions,
          target_limit: outcome.targetLimit,
          legal_hold: true,
          legal_hold_reason: outcome.legalHoldReason,
        },
      });
      throw new ServiceError(
        409,
        'legal_hold',
        `"${access.artifact.title}" is under legal hold (${outcome.legalHoldReason ?? 'no reason recorded'}), so its versions cannot be deleted. Ask an operator to release the hold first.`,
        { slug: access.artifact.slug, legal_hold_reason: outcome.legalHoldReason },
      );
    }
    if (outcome.outcome === 'truncation_required') {
      const toRemove = outcome.versionsToRemove;
      const message =
        toRemove.length === 0
          ? `The versions selected for deletion at a limit of ${outcome.targetLimit} changed; re-confirm with the current list.`
          : `Lowering the version limit to ${outcome.targetLimit} will permanently delete ${toRemove.length} version(s) (${toRemove.map((v) => `v${v}`).join(', ')}). Confirm with truncate=true to proceed.`;
      throw new ServiceError(409, 'truncation_required', message, {
        current_count: outcome.currentCount,
        target_limit: outcome.targetLimit,
        excess_count: toRemove.length,
        versions_to_remove: toRemove,
      });
    }
    const truncatedVersions = outcome.truncatedVersions;
    if (truncatedVersions.length > 0) {
      await this.ctx.repo.deleteCheckRunsForVersions(access.artifact.id, truncatedVersions);
    }
    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.max_versions_updated',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        max_versions: maxVersions,
        effective_max_versions: outcome.effectiveLimit,
        ...(truncatedVersions.length > 0 ? { truncated_versions: truncatedVersions } : {}),
      },
    });
    return {
      slug,
      max_versions: maxVersions,
      effective_max_versions: outcome.effectiveLimit,
      truncated_versions: truncatedVersions,
    };
  }

  /* ----------------------- templates (M27) ---------------------------- */

  /** M27: owner (or operator) marks an artifact as a reusable organization template. */
  async markTemplate(
    actor: Actor,
    slug: string,
    input: {
      is_template: boolean;
      category?: string | null | undefined;
      visibility?: 'workspace' | 'shared' | undefined;
    },
  ): Promise<{
    slug: string;
    is_template: boolean;
    template_category: string | null;
    template_visibility: 'workspace' | 'shared';
  }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    const operator = actor.user?.isOperator === true;
    if (!hasRole(access.role, 'owner') && !operator) throw accessDenied();
    const category = input.category === undefined ? access.artifact.templateCategory : input.category;
    const visibility: 'workspace' | 'shared' = input.is_template
      ? (input.visibility ?? access.artifact.templateVisibility ?? 'shared')
      : 'shared';
    if (input.is_template && visibility === 'workspace') {
      const assets = await this.ctx.repo.listAssets(access.artifact.id);
      if (assets.some((asset) => asset.scanState !== 'clean')) {
        throw new ServiceError(
          422,
          'asset_scan_pending',
          'All uploaded assets must finish security scanning before publishing a workspace-wide template.',
        );
      }
    }
    const now = Date.now();
    await this.ctx.repo.setArtifactTemplate(
      access.artifact.id,
      input.is_template,
      input.is_template ? (category ?? null) : null,
      now,
      visibility,
    );
    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: input.is_template ? 'artifact.template_enabled' : 'artifact.template_disabled',
      artifactId: access.artifact.id,
      ip: actor.ip,
      sessionId: actor.sessionId,
      details: { slug, category: input.is_template ? (category ?? null) : null, visibility, operator },
    });
    return {
      slug,
      is_template: input.is_template,
      template_category: input.is_template ? (category ?? null) : null,
      template_visibility: visibility,
    };
  }

  /**
   * Create a separate, decoupled template artifact copy from an existing readable artifact.
   * Editing the original artifact never affects the saved template.
   */
  async saveAsTemplate(
    actor: Actor,
    slug: string,
    input: {
      title?: string | undefined;
      category?: string | null | undefined;
      visibility?: 'workspace' | 'shared' | undefined;
    } = {},
  ): Promise<
    CreateResult & {
      source_slug: string;
      source_version: number;
      is_template: true;
      template_category: string | null;
      template_visibility: 'workspace' | 'shared';
      assets_copied: number;
    }
  > {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    if (!actor.userId) throw accessDenied();
    const source = access.artifact;
    if (source.forkingDisabled && !hasRole(access.role, 'owner')) {
      throw new ServiceError(
        403,
        'forking_disabled',
        'The owner of this artifact has disabled copying/forking it.',
      );
    }
    assertValidMetadata({ Title: input.title });

    const visibility: 'workspace' | 'shared' = input.visibility ?? 'workspace';
    const category = input.category?.trim() ? input.category.trim() : null;
    const sourceAssets = await this.ctx.repo.listAssets(source.id);
    if (visibility === 'workspace' && sourceAssets.some((asset) => asset.scanState !== 'clean')) {
      throw new ServiceError(
        422,
        'asset_scan_pending',
        'All uploaded assets must finish security scanning before publishing a workspace-wide template.',
      );
    }

    const current = await loadVersion(this.ctx.repo, source, source.currentVersion, policy);
    const capabilities = permittedCapabilities(current.capabilities, policy);
    const storageMode = capabilities.includes('storage') ? (source.storageMode ?? 'shared') : null;
    const prepared = await this.publishing.preparePayload(
      source.type,
      current.language,
      { content: current.content, files: current.files, capabilities },
      policy,
    );
    await this.publishing.scanSecrets(actor, null, prepared);

    const now = Date.now();
    let newSlug = generateSlug();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!(await this.ctx.repo.findArtifactBySlugAnyState(newSlug))) break;
      newSlug = generateSlug();
    }
    if (!isValidSlug(newSlug)) throw new Error('Generated slug was invalid.');

    const title = input.title?.trim() || source.title;
    const artifactId = uuid();
    const copiedAssets: ArtifactAsset[] = sourceAssets.map((asset) => ({
      ...asset,
      id: uuid(),
      artifactId,
      createdBy: actor.userId as string,
      createdAt: now,
    }));

    await this.ctx.repo.transaction(async (tx) => {
      await checkAssetCopy(tx, sourceAssets, actor.userId!, policy);
      await tx.insertArtifact({
        id: artifactId,
        slug: newSlug,
        ownerId: actor.userId as string,
        type: source.type,
        title,
        icon: source.icon,
        description: source.description,
        capabilities,
        storageMode,
        sessionId: actor.clientSessionId,
        forkedFrom: source.id,
        isTemplate: true,
        templateCategory: category,
        templateVisibility: visibility,
        createdAt: now,
      });
      await tx.insertVersion({
        id: uuid(),
        artifactId,
        version: 1,
        title,
        type: source.type,
        language: prepared.language,
        content: prepared.content,
        files: prepared.files,
        compiledJs: prepared.compiledJs,
        contentSha256: prepared.contentSha256,
        byteSize: prepared.byteSize,
        capabilities,
        changeNote: `Saved as template from ${source.slug} v${source.currentVersion}`,
        createdBy: actor.userId,
        createdVia: actor.via === 'agent' ? actor.clientName : 'web',
        sessionId: actor.clientSessionId,
        createdAt: now,
      });
      for (const asset of copiedAssets) await tx.insertAsset(asset);
    });

    const tags = await this.ctx.repo.listTags(source.id);
    if (tags.length > 0) await this.ctx.repo.replaceTags(artifactId, tags, now);
    await indexBacklinks(this.ctx, { ...source, id: artifactId, slug: newSlug }, prepared.content, prepared.files);

    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.save_as_template',
      artifactId,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug: newSlug,
        source_slug: source.slug,
        source_artifact_id: source.id,
        source_version: source.currentVersion,
        category,
        visibility,
        assets_copied: copiedAssets.length,
        client: actor.clientName,
      },
    });
    emitPublished(this.ctx, {
      artifactId,
      slug: newSlug,
      ownerId: actor.userId as string,
      type: source.type,
      version: 1,
      contentSha256: prepared.contentSha256,
      actor,
    });

    return {
      slug: newSlug,
      url: artifactUrl(this.ctx.baseUrl, newSlug),
      version: 1,
      capabilities,
      resource_uri: resourceUri(newSlug),
      title,
      type: source.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      source_slug: source.slug,
      source_version: source.currentVersion,
      is_template: true,
      template_category: category,
      template_visibility: visibility,
      assets_copied: copiedAssets.length,
    };
  }

  /**
   * M27: create a new artifact owned by the caller from a readable template, copying the
   * current version, uploaded assets, and tags, and recording lineage in `forked_from`.
   */
  async instantiate(
    actor: Actor,
    slug: string,
    input: { title?: string | undefined; icon?: string | undefined; description?: string | undefined } = {},
  ): Promise<CreateResult & { forked_from: string; forked_from_slug: string; forked_from_version: number; assets_copied: number }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    if (!actor.userId) throw accessDenied();
    const template = access.artifact;
    if (!template.isTemplate) {
      throw new ServiceError(
        400,
        'not_a_template',
        `"${template.title}" is not published as a template, so it cannot be instantiated. Ask its owner to enable the Template toggle in the Share dialog.`,
      );
    }
    assertValidMetadata({ Title: input.title, Description: input.description });

    const current = await loadVersion(this.ctx.repo, template, template.currentVersion, policy);
    const capabilities = permittedCapabilities(current.capabilities, policy);
    const storageMode = capabilities.includes('storage') ? (template.storageMode ?? 'shared') : null;
    const prepared = await this.publishing.preparePayload(
      template.type,
      current.language,
      { content: current.content, files: current.files, capabilities },
      policy,
    );
    // Instantiating is a publish: an existing secret must not multiply across the library.
    await this.publishing.scanSecrets(actor, null, prepared);

    const now = Date.now();
    let newSlug = generateSlug();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!(await this.ctx.repo.findArtifactBySlugAnyState(newSlug))) break;
      newSlug = generateSlug();
    }
    if (!isValidSlug(newSlug)) throw new Error('Generated slug was invalid.');

    const title = input.title ?? template.title;
    const artifactId = uuid();
    const templateAssets = await this.ctx.repo.listAssets(template.id);
    const copiedAssets: ArtifactAsset[] = templateAssets.map((asset) => ({
      ...asset,
      id: uuid(),
      artifactId,
      createdBy: actor.userId as string,
      createdAt: now,
    }));

    await this.ctx.repo.transaction(async (tx) => {
      await checkAssetCopy(tx, templateAssets, actor.userId!, policy);
      await tx.insertArtifact({
        id: artifactId,
        slug: newSlug,
        ownerId: actor.userId as string,
        type: template.type,
        title,
        icon: input.icon ?? template.icon,
        description: input.description ?? template.description,
        capabilities,
        storageMode,
        sessionId: actor.clientSessionId,
        forkedFrom: template.id,
        createdAt: now,
      });
      await tx.insertVersion({
        id: uuid(),
        artifactId,
        version: 1,
        title,
        type: template.type,
        language: prepared.language,
        content: prepared.content,
        files: prepared.files,
        compiledJs: prepared.compiledJs,
        contentSha256: prepared.contentSha256,
        byteSize: prepared.byteSize,
        capabilities,
        changeNote: `Created from template ${template.slug} v${template.currentVersion}`,
        createdBy: actor.userId,
        createdVia: actor.via === 'agent' ? actor.clientName : 'web',
        sessionId: actor.clientSessionId,
        createdAt: now,
      });
      for (const asset of copiedAssets) await tx.insertAsset(asset);
    });

    const tags = await this.ctx.repo.listTags(template.id);
    if (tags.length > 0) await this.ctx.repo.replaceTags(artifactId, tags, now);
    await indexBacklinks(this.ctx, { ...template, id: artifactId, slug: newSlug }, prepared.content, prepared.files);

    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.instantiated',
      artifactId,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug: newSlug,
        template_slug: template.slug,
        template_artifact_id: template.id,
        template_version: template.currentVersion,
        assets_copied: copiedAssets.length,
        client: actor.clientName,
      },
    });
    emitPublished(this.ctx, {
      artifactId,
      slug: newSlug,
      ownerId: actor.userId as string,
      type: template.type,
      version: 1,
      contentSha256: prepared.contentSha256,
      actor,
    });

    return {
      slug: newSlug,
      url: artifactUrl(this.ctx.baseUrl, newSlug),
      version: 1,
      capabilities,
      resource_uri: resourceUri(newSlug),
      title,
      type: template.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      forked_from: template.id,
      forked_from_slug: template.slug,
      forked_from_version: template.currentVersion,
      assets_copied: copiedAssets.length,
    };
  }
}

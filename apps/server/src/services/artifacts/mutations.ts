/**
 * Versioned mutations and their exactly-once effects.
 *
 * Every write keeps the same order of gates: authorization, parent-version/proposal/confirmation
 * checks, payload preparation and scans, version budget, CAS commit, then broker/observer/backlink
 * notifications and audit. Replays re-authorize and rebuild a result from a minimal reference;
 * they never repeat a committed side effect.
 */

import {
  applyPatches,
  artifactKindLabel,
  boardDocumentSchema,
  extensionForMime,
  generateSlug,
  hasRole,
  isValidSlug,
  mergeBoardDocuments,
  MIME,
  MISSING_PARENT_VERSION,
  validateBundlePath,
  type Capability,
  type CreateArtifactInput,
  type PatchArtifactInput,
  type Role,
  type UpdateArtifactInput,
} from '@curio/shared';
import type { Actor } from '../../context.js';
import type { Artifact, ArtifactAsset } from '../../db/types.js';
import { recordAudit } from '../audit.js';
import { checkAssetCopy, purgeWithAssets } from '../assetLifecycle.js';
import { uuid } from '../crypto.js';
import {
  ServiceError,
  accessDenied,
  notFound,
  payloadTooLarge,
  unprocessable,
  versionConflict,
} from '../errors.js';
import { proposalReviewPath } from '../proposalLinks.js';
import { assertCan, loadVersion, resolveAccess, type Access } from '../sharing.js';
import { emitPublished, indexBacklinks, type ArtifactContext } from './context.js';
import { buildDiff } from './reads.js';
import { permittedCapabilities, type ArtifactPublishing } from './publishing.js';
import {
  PRIVILEGED_CAPABILITIES,
  artifactUrl,
  assertValidMetadata,
  resolveArtifactExpiry,
  resourceUri,
  type CapabilityGateRequest,
  type CreateResult,
  type ForkResult,
  type PendingCapabilityFields,
  type ProposalCandidate,
  type ProposalRoutedFields,
  type PublishWarning,
  type PatchResult,
  type UpdateResult,
  type WriteOptions,
} from './types.js';
import { assertVersionBudget, pruneRollingVersions } from './versions.js';

/**
 * LC-3: every versioned write names the version it was authored against. REST and MCP
 * schemas require `parent_version`; this guard covers internal callers (refresh schedules,
 * confirmation replays, tests) that build the input themselves and must fail before any write.
 */
function assertParentVersion<T extends { parent_version?: number | undefined }>(
  input: T,
): asserts input is T & { parent_version: number } {
  if (input.parent_version === undefined) {
    throw new ServiceError(
      400,
      MISSING_PARENT_VERSION,
      'Provide parent_version: the version this change was authored against.',
    );
  }
}

export class ArtifactMutations {
  constructor(
    private readonly ctx: ArtifactContext,
    private readonly publishing: ArtifactPublishing,
  ) {}

  /* ------------------------------- create ------------------------------- */

  async create(actor: Actor, input: CreateArtifactInput, idempotencyKey?: string): Promise<CreateResult> {
    if (!actor.userId) throw accessDenied();
    const idempotency = {
      principalId: actor.userId,
      operation: 'artifact.create',
      key: idempotencyKey,
      target: null,
      input,
    };
    // A lost-response retry must not re-run prep-time audit or notifications.
    const replayed = await this.ctx.idempotency.replay<CreateResult>(idempotency, (reference) =>
      this.replayCreate(actor, reference),
    );
    if (replayed !== null) return replayed;

    assertValidMetadata({ Title: input.title, Description: input.description, 'Change note': input.change_note });
    const policy = await this.ctx.policy.get();
    const capabilities = (input.capabilities ?? []) as Capability[];
    const storageMode = input.storage_mode ?? null;
    this.publishing.checkCapabilities(capabilities, storageMode, policy);
    const connectorTools = input.connector_tools ?? [];
    await this.publishing.checkConnectorTools(capabilities, connectorTools);

    const prepared = await this.publishing.preparePayload(
      input.type,
      input.language ?? null,
      {
        content: input.content ?? null,
        files: input.files ?? null,
        capabilities,
        change_note: input.change_note,
      },
      policy,
    );
    const secretWarnings = await this.publishing.scanSecrets(actor, null, prepared);
    // Warnings describe what the publisher submitted, before the SVG sanitizer strips anything.
    const htmlWarnings = this.publishing.scanHtmlWarnings(input.type, input.content ?? null, input.files ?? null, policy);
    const warnings: PublishWarning[] = [...secretWarnings, ...htmlWarnings];

    const now = Date.now();
    const expiresAt = resolveArtifactExpiry(input, now);
    let slug = generateSlug();
    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = await this.ctx.repo.findArtifactBySlugAnyState(slug);
      if (!existing) break;
      slug = generateSlug();
    }
    if (!isValidSlug(slug)) throw new Error('Generated slug was invalid.');

    const artifactId = uuid();
    const result: CreateResult = {
      slug,
      url: artifactUrl(this.ctx.baseUrl, slug),
      version: 1,
      capabilities,
      resource_uri: resourceUri(slug),
      title: input.title,
      type: input.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      ...(prepared.note ? { note: prepared.note } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    const outcome = await this.ctx.idempotency.commit<CreateResult>(
      idempotency,
      async (tx) => {
        await tx.insertArtifact({
          id: artifactId,
          slug,
          ownerId: actor.userId as string,
          type: input.type,
          title: input.title,
          icon: input.icon ?? null,
          description: input.description ?? null,
          capabilities,
          connectorTools,
          storageMode,
          sessionId: actor.clientSessionId,
          maxVersions: input.max_versions ?? null,
          expiresAt,
          createdAt: now,
        });
        await tx.insertVersion({
          id: uuid(),
          artifactId,
          version: 1,
          title: input.title,
          type: input.type,
          language: prepared.language,
          content: prepared.content,
          files: prepared.files,
          compiledJs: prepared.compiledJs,
          contentSha256: prepared.contentSha256,
          byteSize: prepared.byteSize,
          capabilities,
          changeNote: input.change_note ?? 'Initial version',
          createdBy: actor.userId,
          createdVia: actor.via === 'agent' ? actor.clientName : 'web',
          sessionId: actor.clientSessionId,
          createdAt: now,
        });
        return {
          result,
          reference: {
            artifact_id: artifactId,
            slug,
            version: 1,
            sanitized: prepared.sanitized,
            transpiled: prepared.transpiled,
            note: prepared.note ?? null,
          },
        };
      },
      (reference) => this.replayCreate(actor, reference),
    );

    if (!outcome.replayed) {
      await indexBacklinks(this.ctx, { id: artifactId, slug } as Artifact, prepared.content, prepared.files);
      await recordAudit(this.ctx.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'artifact.created',
        artifactId,
        ip: actor.ip,
        userAgent: actor.userAgent,
        sessionId: actor.sessionId,
        details: {
          slug,
          type: input.type,
          bytes: prepared.byteSize,
          capabilities,
          connector_tools: connectorTools,
          bundle: prepared.files !== null,
          transpiled: prepared.transpiled,
          sanitized: prepared.sanitized,
          client: actor.clientName,
        },
      });
      emitPublished(this.ctx, {
        artifactId,
        slug,
        ownerId: actor.userId as string,
        type: input.type,
        version: 1,
        contentSha256: prepared.contentSha256,
        actor,
      });
    }
    return outcome.result;
  }

  /** Artifact-scoped credentials may only replay artifacts their allowlist names. */
  private assertReplayScope(actor: Actor, slugs: (string | null | undefined)[]): void {
    if (!actor.artifactScope) return;
    for (const slug of slugs) {
      if (!slug || actor.artifactScope.includes(slug)) continue;
      throw new ServiceError(
        403,
        'artifact_scope_violation',
        `This token is scoped to ${actor.artifactScope.join(', ')} and cannot access "${slug}".`,
        { allowed: actor.artifactScope },
      );
    }
  }

  /** Reauthorize and rebuild a create result from its minimal stored reference. */
  private async replayCreate(actor: Actor, reference: Record<string, unknown>): Promise<CreateResult> {
    const slug = typeof reference.slug === 'string' ? reference.slug : '';
    const artifactId = typeof reference.artifact_id === 'string' ? reference.artifact_id : '';
    const versionNumber = typeof reference.version === 'number' ? reference.version : 0;
    if (!slug || !artifactId || versionNumber < 1) {
      throw new ServiceError(
        500,
        'idempotency_corrupt',
        'The stored idempotency result could not be replayed. Retry with a new idempotency key.',
      );
    }
    this.assertReplayScope(actor, [slug]);
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    if (access.artifact.id !== artifactId) throw accessDenied();
    const version = await this.ctx.repo.findVersion(artifactId, versionNumber);
    if (!version) throw notFound();
    const note = typeof reference.note === 'string' ? reference.note : null;
    return {
      slug,
      url: artifactUrl(this.ctx.baseUrl, slug),
      version: version.version,
      capabilities: version.capabilities,
      resource_uri: resourceUri(slug),
      title: version.title,
      type: version.type,
      sanitized: reference.sanitized === true,
      transpiled: reference.transpiled === true,
      ...(note ? { note } : {}),
    };
  }

  /* ------------------------- update / patch ---------------------------- */

  private async conflictIfStale(
    artifact: Artifact,
    parentVersion: number | undefined,
  ): Promise<void> {
    if (parentVersion === undefined) return;
    if (parentVersion === artifact.currentVersion) return;
    throw await this.lostRace(artifact, parentVersion);
  }

  /**
   * VS-3: another writer committed between the staleness check and `commitVersion`. The 409
   * names the version that won and carries the unified diff from the caller's base version to
   * it, exactly like the stale-parent path (AI-7), so the caller can rebase in one step.
   */
  private async lostRace(artifact: Artifact, basedOn: number): Promise<ServiceError> {
    const fresh = await this.ctx.repo.findArtifactById(artifact.id);
    // `commitVersion` also reports a lost race when the row was soft-deleted meanwhile; that
    // is answered like any other request for a deleted artifact (uniform, non-enumerating).
    if (!fresh) throw accessDenied();
    const base = await this.ctx.repo.findVersion(artifact.id, basedOn);
    const current = await this.ctx.repo.findVersion(artifact.id, fresh.currentVersion);
    if (!base) {
      // A parent_version that was never published has no diff to rebase from, so name the
      // missing version instead of telling the caller to rebase using an empty diff.
      return new ServiceError(
        409,
        'version_conflict',
        `Version conflict: parent_version ${basedOn} does not exist. "${artifact.title}" is at version ${fresh.currentVersion}; read it and pass that version as parent_version.`,
        { current_version: fresh.currentVersion, parent_version: basedOn, diff: '' },
      );
    }
    const diff = current ? buildDiff(base, current).unified : '';
    return versionConflict(fresh.currentVersion, basedOn, diff);
  }

  /**
   * RT-5: queue the write when an agent would grant a privileged capability the artifact does
   * not have yet. `downloads` is not privileged, so adding it never queues. Returns the pending
   * fields, or null when nothing needs confirmation.
   */
  private async gateCapabilityChange(
    actor: Actor,
    request: CapabilityGateRequest,
    options: WriteOptions,
    connectorToolsExpanded = false,
  ): Promise<Required<Omit<PendingCapabilityFields, 'pending_confirmation'>> | null> {
    if (options.skipCapabilityGate || actor.via !== 'agent' || !this.ctx.hooks.capabilityGate) return null;
    // The confirmation summary, the queued payload, and the executor summary all list the
    // gated additions only.
    const added = request.added.filter((capability) => PRIVILEGED_CAPABILITIES.has(capability));
    if (added.length === 0 && !connectorToolsExpanded) return null;
    const pending = await this.ctx.hooks.capabilityGate(actor, { ...request, added });
    if (!pending) return null;
    return {
      confirmation_id: pending.id,
      confirmation_url: pending.confirmation_url,
      code: pending.code,
      expires_at: pending.expires_at,
    };
  }

  /**
   * M24: with `agent_proposal_lock` on, edits from agents or non-owner editors are staged
   * as proposals instead of committing version N+1. When off (default), editors and agents
   * with edit permission publish directly.
   */
  private async routeToProposal(
    actor: Actor,
    artifact: Artifact,
    role: Role | null,
    candidate: ProposalCandidate,
  ): Promise<{ proposalId: string; baseVersion: number } | null> {
    if (!artifact.agentProposalLock || !this.ctx.hooks.proposalRouter) return null;
    if (actor.via !== 'agent' && hasRole(role, 'owner')) return null;
    return this.ctx.hooks.proposalRouter(actor, artifact, candidate);
  }

  /** Result shape for a write that was staged instead of committed (M24). */
  private proposalRoutedResult(
    artifact: Artifact,
    routed: { proposalId: string; baseVersion: number },
  ): CreateResult & Required<Omit<ProposalRoutedFields, 'status'>> & { status: 'proposal_created' } {
    return {
      status: 'proposal_created',
      proposal_id: routed.proposalId,
      proposal_url: `${this.ctx.baseUrl}${proposalReviewPath(artifact.slug, routed.proposalId)}`,
      base_version: routed.baseVersion,
      slug: artifact.slug,
      url: artifactUrl(this.ctx.baseUrl, artifact.slug),
      version: artifact.currentVersion,
      capabilities: artifact.capabilities,
      resource_uri: resourceUri(artifact.slug),
      title: artifact.title,
      type: artifact.type,
      sanitized: false,
      transpiled: false,
    };
  }

  /** Shared shape for "queued for approval, nothing committed yet" write results. */
  private pendingWriteResult(
    artifact: Artifact,
    pending: Required<Omit<PendingCapabilityFields, 'pending_confirmation'>>,
  ): CreateResult & Required<PendingCapabilityFields> {
    return {
      ...pending,
      pending_confirmation: true,
      slug: artifact.slug,
      url: artifactUrl(this.ctx.baseUrl, artifact.slug),
      version: artifact.currentVersion,
      capabilities: artifact.capabilities,
      resource_uri: resourceUri(artifact.slug),
      title: artifact.title,
      type: artifact.type,
      sanitized: false,
      transpiled: false,
    };
  }

  async update(
    actor: Actor,
    slug: string,
    input: UpdateArtifactInput,
    options: WriteOptions = {},
  ): Promise<UpdateResult> {
    assertParentVersion(input);
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    assertValidMetadata({ Title: input.title, 'Change note': input.change_note });
    const artifact = access.artifact;
    const current = await loadVersion(this.ctx.repo, artifact, artifact.currentVersion, policy);

    let effectiveContent = input.content ?? (input.files ? null : current.content);
    let effectiveParentVersion = input.parent_version;
    if (
      artifact.type === MIME.BOARD &&
      input.parent_version !== artifact.currentVersion &&
      typeof input.content === 'string' &&
      typeof current.content === 'string'
    ) {
      // Attempt 3-way card-level merge so concurrent disjoint card moves never 409.
      const baseRow = await this.ctx.repo.findVersion(artifact.id, input.parent_version);
      if (baseRow?.content) {
        try {
          const baseParsed = boardDocumentSchema.safeParse(JSON.parse(baseRow.content));
          const currentParsed = boardDocumentSchema.safeParse(JSON.parse(current.content));
          const incomingParsed = boardDocumentSchema.safeParse(JSON.parse(input.content));
          if (baseParsed.success && currentParsed.success && incomingParsed.success) {
            const merged = mergeBoardDocuments(baseParsed.data, currentParsed.data, incomingParsed.data);
            if (merged.ok) {
              effectiveContent = JSON.stringify(merged.merged, null, 2);
              effectiveParentVersion = artifact.currentVersion;
            }
          }
        } catch {
          // Fall through to standard conflict check.
        }
      }
    }
    await this.conflictIfStale(artifact, effectiveParentVersion);
    // M24: a locked artifact stages agent and non-owner editor writes as proposals instead of publishing.
    const routed = options.skipProposalLock
      ? null
      : await this.routeToProposal(actor, artifact, access.role, {
          content: effectiveContent,
          files: input.files ?? (input.content ? null : current.files),
          baseVersion: effectiveParentVersion,
          title: input.title,
          changeNote: input.change_note,
          source: 'update',
        });
    if (routed) return { ...this.proposalRoutedResult(artifact, routed), change_note: null };
    const capabilities = (input.capabilities ?? artifact.capabilities) as Capability[];
    const effectiveStorageMode = capabilities.includes('storage') ? artifact.storageMode : null;
    this.publishing.checkCapabilities(capabilities, effectiveStorageMode, policy);
    // Roll forward on all normal artifacts; never prune historical versions under legal hold.
    const rollingPrune = !artifact.legalHold;
    const connectorTools: string[] = input.connector_tools ?? artifact.connectorTools;
    await this.publishing.checkConnectorTools(capabilities, connectorTools);
    const addedConnectorTools = connectorTools.filter((tool) => !artifact.connectorTools.includes(tool));
    const title = input.title ?? artifact.title;
    const inputLanguage = (input as { language?: string | null | undefined }).language;
    const targetLanguage = inputLanguage !== undefined ? inputLanguage : current.language;

    const pending = await this.gateCapabilityChange(
      actor,
      {
        action: 'update',
        artifact,
        added: capabilities.filter((capability) => !artifact.capabilities.includes(capability)),
        capabilities,
        connectorTools,
        addedConnectorTools,
        payload: {
          title: title === artifact.title ? null : title,
          content: effectiveContent,
          files: input.files ?? null,
          capabilities,
          connector_tools: input.connector_tools ?? null,
          added_connector_tools: addedConnectorTools,
          parent_version: effectiveParentVersion,
          change_note: input.change_note ?? null,
        },
      },
      options,
      addedConnectorTools.length > 0,
    );
    if (pending) {
      return { ...this.pendingWriteResult(artifact, pending), change_note: null };
    }

    const submittedFiles = input.files ?? (input.content ? null : current.files);
    const prepared = await this.publishing.preparePayload(
      artifact.type,
      targetLanguage,
      {
        content: effectiveContent,
        files: submittedFiles,
        capabilities,
        change_note: input.change_note,
      },
      policy,
    );
    const secretWarnings = await this.publishing.scanSecrets(actor, artifact, prepared);
    const htmlWarnings = this.publishing.scanHtmlWarnings(artifact.type, effectiveContent, submittedFiles, policy);
    const updateWarnings: PublishWarning[] = [...secretWarnings, ...htmlWarnings];

    const capabilitiesUnchanged =
      capabilities.length === artifact.capabilities.length &&
      capabilities.every((capability) => artifact.capabilities.includes(capability));
    const connectorToolsUnchanged =
      connectorTools.length === artifact.connectorTools.length &&
      connectorTools.every((tool) => artifact.connectorTools.includes(tool));
    const storageModeUnchanged = effectiveStorageMode === artifact.storageMode;
    const languageUnchanged = prepared.language === current.language;
    if (
      prepared.contentSha256 === current.contentSha256 &&
      title === artifact.title &&
      languageUnchanged &&
      capabilitiesUnchanged &&
      storageModeUnchanged &&
      connectorToolsUnchanged
    ) {
      return {
        slug,
        url: artifactUrl(this.ctx.baseUrl, slug),
        version: artifact.currentVersion,
        capabilities: artifact.capabilities,
        resource_uri: resourceUri(slug),
        title: artifact.title,
        type: artifact.type,
        sanitized: prepared.sanitized,
        transpiled: prepared.transpiled,
        ...(prepared.note ? { note: prepared.note } : {}),
        ...(updateWarnings.length > 0 ? { warnings: updateWarnings } : {}),
        change_note: current.changeNote,
        no_op: true,
      };
    }

    if (!rollingPrune) {
      await assertVersionBudget(this.ctx.repo, artifact, policy);
    }

    const now = Date.now();
    const version = artifact.currentVersion + 1;
    const committed = await this.ctx.repo.commitVersion(
      artifact.id,
      effectiveParentVersion,
      {
        id: uuid(),
        artifactId: artifact.id,
        version,
        title,
        type: artifact.type,
        language: prepared.language,
        content: prepared.content,
        files: prepared.files,
        compiledJs: prepared.compiledJs,
        contentSha256: prepared.contentSha256,
        byteSize: prepared.byteSize,
        capabilities,
        changeNote: input.change_note ?? null,
        createdBy: actor.userId,
        createdVia: actor.via === 'agent' ? actor.clientName : 'web',
        sessionId: actor.clientSessionId,
        createdAt: now,
      },
      options.versionCommit,
    );
    if (!committed) {
      throw await this.lostRace(artifact, input.parent_version);
    }

    if (rollingPrune) {
      await pruneRollingVersions(this.ctx.repo, artifact, version, policy);
    }

    this.ctx.broker.publish(artifact.id, {
      type: 'version_updated',
      version,
      updated_at: now,
      author_via: actor.via === 'agent' ? actor.clientName : 'web',
    });
    await this.ctx.hooks.versionObserver?.(artifact, { content: prepared.content, files: prepared.files });
    await this.closePendingEdits(artifact, version, now);
    await indexBacklinks(this.ctx, artifact, prepared.content, prepared.files);

    if (connectorTools !== artifact.connectorTools) {
      await this.ctx.repo.setArtifactConnectorTools(artifact.id, connectorTools, now);
    }
    if (!capabilities.includes('storage') && artifact.storageMode !== null) {
      await this.ctx.repo.setArtifactStorageMode(artifact.id, null, now);
    }
    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.updated',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        version,
        bytes: prepared.byteSize,
        parent_version: input.parent_version,
        client: actor.clientName,
        transpiled: prepared.transpiled,
        sanitized: prepared.sanitized,
      },
    });
    emitPublished(this.ctx, {
      artifactId: artifact.id,
      slug,
      ownerId: artifact.ownerId,
      type: artifact.type,
      version,
      contentSha256: prepared.contentSha256,
      actor,
    });

    return {
      slug,
      url: artifactUrl(this.ctx.baseUrl, slug),
      version,
      capabilities,
      resource_uri: resourceUri(slug),
      title,
      type: artifact.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      ...(prepared.note ? { note: prepared.note } : {}),
      ...(updateWarnings.length > 0 ? { warnings: updateWarnings } : {}),
      change_note: input.change_note ?? null,
    };
  }

  async patch(
    actor: Actor,
    slug: string,
    input: PatchArtifactInput,
    options: WriteOptions = {},
  ): Promise<PatchResult> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    const artifact = access.artifact;
    // Metadata-only PATCH: unversioned fields never mint a version.
    if (input.patches === undefined) return this.updateMetadata(actor, access, input);
    assertParentVersion(input);
    assertValidMetadata({ 'Change note': input.change_note });
    const current = await loadVersion(this.ctx.repo, artifact, artifact.currentVersion, policy);

    let effectiveParentVersion = input.parent_version;
    let patchContent: string | null = null;
    let patchFiles: Record<string, string> | null = null;
    let appliedHunks = 0;

    if (
      artifact.type === MIME.BOARD &&
      input.parent_version !== artifact.currentVersion &&
      typeof current.content === 'string'
    ) {
      const baseRow = await this.ctx.repo.findVersion(artifact.id, input.parent_version);
      if (baseRow && typeof baseRow.content === 'string') {
        const basePatched = applyPatches({ kind: 'single', content: baseRow.content }, input.patches);
        if (!basePatched.ok) {
          throw unprocessable('patch_failed', basePatched.message, {
            index: basePatched.index,
            reason: basePatched.reason,
            ...(basePatched.file ? { file: basePatched.file } : {}),
            ...(basePatched.candidates ? { candidates: basePatched.candidates } : {}),
            ...(basePatched.match_lines ? { match_lines: basePatched.match_lines } : {}),
          });
        }
        try {
          const baseParsed = boardDocumentSchema.safeParse(JSON.parse(baseRow.content));
          const currentParsed = boardDocumentSchema.safeParse(JSON.parse(current.content));
          const incomingRaw = basePatched.target.kind === 'single' ? basePatched.target.content : '';
          const incomingParsed = boardDocumentSchema.safeParse(JSON.parse(incomingRaw));
          if (baseParsed.success && currentParsed.success && incomingParsed.success) {
            const merged = mergeBoardDocuments(baseParsed.data, currentParsed.data, incomingParsed.data);
            if (merged.ok) {
              patchContent = JSON.stringify(merged.merged, null, 2);
              appliedHunks = basePatched.applied_hunks;
              effectiveParentVersion = artifact.currentVersion;
            }
          }
        } catch {
          // Fall through to standard conflict check.
        }
      }
      await this.conflictIfStale(artifact, effectiveParentVersion);
    } else {
      await this.conflictIfStale(artifact, input.parent_version);
      const target = current.files
        ? ({ kind: 'bundle', files: current.files } as const)
        : ({ kind: 'single', content: current.content ?? '' } as const);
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
      patchContent = patched.target.kind === 'single' ? patched.target.content : null;
      patchFiles = patched.target.kind === 'bundle' ? patched.target.files : null;
      appliedHunks = patched.applied_hunks;
    }

    const capabilities = (input.capabilities ?? artifact.capabilities) as Capability[];
    const effectiveStorageMode = capabilities.includes('storage') ? artifact.storageMode : null;
    this.publishing.checkCapabilities(capabilities, effectiveStorageMode, policy);
    const connectorTools: string[] = input.connector_tools ?? artifact.connectorTools;
    await this.publishing.checkConnectorTools(capabilities, connectorTools);
    const rollingPatchPrune = !artifact.legalHold;
    const addedConnectorTools = connectorTools.filter((tool) => !artifact.connectorTools.includes(tool));

    // M24: stage the applied hunk result as a proposal when the artifact is locked.
    const routedPatch = await this.routeToProposal(actor, artifact, access.role, {
      content: patchContent,
      files: patchFiles,
      baseVersion: effectiveParentVersion,
      changeNote: input.change_note,
      source: 'patch',
    });
    if (routedPatch) {
      return {
        ...this.proposalRoutedResult(artifact, routedPatch),
        applied_hunks: appliedHunks,
        change_note: null,
      };
    }

    const pending = await this.gateCapabilityChange(
      actor,
      {
        action: 'patch',
        artifact,
        added: capabilities.filter((capability) => !artifact.capabilities.includes(capability)),
        capabilities,
        connectorTools,
        addedConnectorTools,
        payload: {
          patches: input.patches,
          capabilities: input.capabilities ?? null,
          connector_tools: input.connector_tools ?? null,
          added_connector_tools: addedConnectorTools,
          parent_version: input.parent_version,
          change_note: input.change_note ?? null,
        },
      },
      options,
      addedConnectorTools.length > 0,
    );
    if (pending) {
      return { ...this.pendingWriteResult(artifact, pending), applied_hunks: 0, change_note: null };
    }

    const prepared = await this.publishing.preparePayload(
      artifact.type,
      current.language,
      { content: patchContent, files: patchFiles, capabilities, change_note: input.change_note },
      policy,
    );

    const secretWarnings = await this.publishing.scanSecrets(actor, artifact, prepared);
    const htmlWarnings = this.publishing.scanHtmlWarnings(artifact.type, patchContent, patchFiles, policy);
    const patchWarnings: PublishWarning[] = [...secretWarnings, ...htmlWarnings];

    const capabilitiesUnchanged =
      capabilities.length === artifact.capabilities.length &&
      capabilities.every((capability) => artifact.capabilities.includes(capability));
    const connectorToolsUnchanged =
      connectorTools.length === artifact.connectorTools.length &&
      connectorTools.every((tool) => artifact.connectorTools.includes(tool));
    const storageModeUnchanged = effectiveStorageMode === artifact.storageMode;
    if (
      prepared.contentSha256 === current.contentSha256 &&
      capabilitiesUnchanged &&
      storageModeUnchanged &&
      connectorToolsUnchanged
    ) {
      return {
        slug,
        url: artifactUrl(this.ctx.baseUrl, slug),
        version: artifact.currentVersion,
        capabilities: artifact.capabilities,
        resource_uri: resourceUri(slug),
        title: artifact.title,
        type: artifact.type,
        sanitized: prepared.sanitized,
        transpiled: prepared.transpiled,
        ...(prepared.note ? { note: prepared.note } : {}),
        ...(patchWarnings.length > 0 ? { warnings: patchWarnings } : {}),
        applied_hunks: appliedHunks,
        change_note: current.changeNote,
        no_op: true,
      };
    }

    if (!rollingPatchPrune) {
      await assertVersionBudget(this.ctx.repo, artifact, policy);
    }

    const now = Date.now();
    const version = artifact.currentVersion + 1;
    const committed = await this.ctx.repo.commitVersion(artifact.id, effectiveParentVersion, {
      id: uuid(),
      artifactId: artifact.id,
      version,
      title: artifact.title,
      type: artifact.type,
      language: prepared.language,
      content: prepared.content,
      files: prepared.files,
      compiledJs: prepared.compiledJs,
      contentSha256: prepared.contentSha256,
      byteSize: prepared.byteSize,
      capabilities,
      changeNote: input.change_note ?? `${appliedHunks} patch hunk(s)`,
      createdBy: actor.userId,
      createdVia: actor.via === 'agent' ? actor.clientName : 'web',
      sessionId: actor.clientSessionId,
      createdAt: now,
    });
    if (!committed) {
      throw await this.lostRace(artifact, input.parent_version);
    }

    if (rollingPatchPrune) {
      await pruneRollingVersions(this.ctx.repo, artifact, version, policy);
    }

    this.ctx.broker.publish(artifact.id, {
      type: 'version_updated',
      version,
      updated_at: now,
      author_via: actor.via === 'agent' ? actor.clientName : 'web',
    });
    await this.ctx.hooks.versionObserver?.(artifact, { content: prepared.content, files: prepared.files });
    await this.closePendingEdits(artifact, version, now);
    await indexBacklinks(this.ctx, artifact, prepared.content, prepared.files);

    if (connectorTools !== artifact.connectorTools) {
      await this.ctx.repo.setArtifactConnectorTools(artifact.id, connectorTools, now);
    }
    if (!capabilities.includes('storage') && artifact.storageMode !== null) {
      await this.ctx.repo.setArtifactStorageMode(artifact.id, null, now);
    }
    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.patched',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        version,
        parent_version: input.parent_version,
        applied_hunks: appliedHunks,
        bytes: prepared.byteSize,
        client: actor.clientName,
      },
    });
    emitPublished(this.ctx, {
      artifactId: artifact.id,
      slug,
      ownerId: artifact.ownerId,
      type: artifact.type,
      version,
      contentSha256: prepared.contentSha256,
      actor,
    });

    return {
      slug,
      url: artifactUrl(this.ctx.baseUrl, slug),
      version,
      capabilities,
      resource_uri: resourceUri(slug),
      title: artifact.title,
      type: artifact.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      ...(patchWarnings.length > 0 ? { warnings: patchWarnings } : {}),
      applied_hunks: appliedHunks,
      change_note: input.change_note ?? null,
    };
  }

  /**
   * Metadata-only PATCH (title/description/icon). These fields are unversioned, so no
   * version is minted and `current_version` stays put. A supplied `parent_version` is still
   * honored as a lock so a client working from a stale copy gets the usual 409 instead of
   * overwriting blind. Legal hold is respected: no version is rewritten or pruned, and the
   * audit row records the hold state at the time of the edit.
   */
  private async updateMetadata(actor: Actor, access: Access, input: PatchArtifactInput): Promise<PatchResult> {
    const artifact = access.artifact;
    assertValidMetadata({ Title: input.title, Description: input.description, 'Change note': input.change_note });
    await this.conflictIfStale(artifact, input.parent_version);
    const title = input.title ?? artifact.title;
    const description = input.description === undefined ? artifact.description : input.description;
    const icon = input.icon === undefined ? artifact.icon : input.icon;
    const result: PatchResult = {
      slug: artifact.slug,
      url: artifactUrl(this.ctx.baseUrl, artifact.slug),
      version: artifact.currentVersion,
      capabilities: artifact.capabilities,
      resource_uri: resourceUri(artifact.slug),
      title,
      type: artifact.type,
      sanitized: false,
      transpiled: false,
      applied_hunks: 0,
      change_note: input.change_note ?? null,
      metadata_updated: true,
      description,
      icon,
    };
    if (title === artifact.title && description === artifact.description && icon === artifact.icon) {
      return { ...result, no_op: true };
    }

    const fields: ('title' | 'description' | 'icon')[] = [];
    if (input.title !== undefined) fields.push('title');
    if (input.description !== undefined) fields.push('description');
    if (input.icon !== undefined) fields.push('icon');
    const now = Date.now();
    await this.ctx.repo.updateArtifactMeta(artifact.id, {
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.icon === undefined ? {} : { icon: input.icon }),
      updatedAt: now,
    });
    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.metadata_updated',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug: artifact.slug,
        fields,
        version: artifact.currentVersion,
        legal_hold: artifact.legalHold,
        ...(input.change_note ? { change_note: input.change_note } : {}),
      },
    });
    return result;
  }

  /* ------------------------- restore / fork (M9) ----------------------- */

  /**
   * Additive restore (VS-4): write version `N+1` whose payload equals version `K`.
   * History stays append-only, so the intermediate versions remain intact.
   */
  async restore(
    actor: Actor,
    slug: string,
    input: { version: number; change_note?: string | undefined },
    options: WriteOptions = {},
  ): Promise<UpdateResult> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    const artifact = access.artifact;
    const source = await loadVersion(this.ctx.repo, artifact, input.version, policy);
    assertValidMetadata({ 'Change note': input.change_note });
    const current = await loadVersion(this.ctx.repo, artifact, artifact.currentVersion, policy);
    const capabilities = source.capabilities;
    const effectiveStorageMode = capabilities.includes('storage') ? artifact.storageMode : null;
    const capabilitiesUnchanged =
      capabilities.length === artifact.capabilities.length &&
      capabilities.every((capability) => artifact.capabilities.includes(capability));
    const storageModeUnchanged = effectiveStorageMode === artifact.storageMode;
    if (
      source.version === artifact.currentVersion ||
      (source.contentSha256 === current.contentSha256 &&
        source.language === current.language &&
        capabilitiesUnchanged &&
        storageModeUnchanged)
    ) {
      return {
        slug,
        url: artifactUrl(this.ctx.baseUrl, slug),
        version: artifact.currentVersion,
        capabilities: artifact.capabilities,
        resource_uri: resourceUri(slug),
        title: artifact.title,
        type: artifact.type,
        sanitized: false,
        transpiled: false,
        change_note: current.changeNote,
        no_op: true,
      };
    }

    this.publishing.checkCapabilities(capabilities, effectiveStorageMode, policy);
    const connectorTools: string[] = artifact.connectorTools;
    await this.publishing.checkConnectorTools(capabilities, connectorTools);
    const rollingPrune = !artifact.legalHold;
    if (!rollingPrune) {
      await assertVersionBudget(this.ctx.repo, artifact, policy);
    }
    const changeNote = input.change_note ?? `Restored from version ${source.version}`;

    // M24: honor agent_proposal_lock just like update() and patch().
    const routed = options.skipProposalLock
      ? null
      : await this.routeToProposal(actor, artifact, access.role, {
          content: source.content,
          files: source.files,
          baseVersion: artifact.currentVersion,
          changeNote,
          change_note: changeNote,
          source: 'update',
        });
    if (routed) return { ...this.proposalRoutedResult(artifact, routed), change_note: null };

    const pending = await this.gateCapabilityChange(
      actor,
      {
        action: 'update',
        artifact,
        added: capabilities.filter((capability) => !artifact.capabilities.includes(capability)),
        capabilities,
        connectorTools,
        // A restore restores content and capabilities only; connector tools stay artifact-level.
        addedConnectorTools: [],
        payload: {
          content: source.content,
          files: source.files,
          capabilities,
          added_connector_tools: [],
          parent_version: artifact.currentVersion,
          change_note: changeNote,
        },
      },
      options,
    );
    if (pending) {
      return { ...this.pendingWriteResult(artifact, pending), change_note: null };
    }

    const prepared = await this.publishing.preparePayload(
      artifact.type,
      source.language,
      { content: source.content, files: source.files, capabilities, change_note: changeNote },
      policy,
    );
    const secretWarnings = await this.publishing.scanSecrets(actor, artifact, prepared);

    const now = Date.now();
    const version = artifact.currentVersion + 1;
    const committed = await this.ctx.repo.commitVersion(artifact.id, artifact.currentVersion, {
      id: uuid(),
      artifactId: artifact.id,
      version,
      title: artifact.title,
      type: artifact.type,
      language: prepared.language,
      content: prepared.content,
      files: prepared.files,
      compiledJs: prepared.compiledJs,
      contentSha256: prepared.contentSha256,
      byteSize: prepared.byteSize,
      capabilities,
      changeNote,
      createdBy: actor.userId,
      createdVia: actor.via === 'agent' ? actor.clientName : 'web',
      sessionId: actor.clientSessionId,
      createdAt: now,
    });
    if (!committed) {
      // A restore is authored against the version that was current when it was requested.
      throw await this.lostRace(artifact, artifact.currentVersion);
    }

    if (rollingPrune) {
      await pruneRollingVersions(this.ctx.repo, artifact, version, policy);
    }
    if (!capabilities.includes('storage') && artifact.storageMode !== null) {
      await this.ctx.repo.setArtifactStorageMode(artifact.id, null, now);
    }

    this.ctx.broker.publish(artifact.id, {
      type: 'version_updated',
      version,
      updated_at: now,
      author_via: actor.via === 'agent' ? actor.clientName : 'web',
    });
    await this.ctx.hooks.versionObserver?.(artifact, { content: prepared.content, files: prepared.files });
    await this.closePendingEdits(artifact, version, now);
    await indexBacklinks(this.ctx, artifact, prepared.content, prepared.files);
    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.restored',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug, from_version: source.version, version, client: actor.clientName },
    });
    emitPublished(this.ctx, {
      artifactId: artifact.id,
      slug,
      ownerId: artifact.ownerId,
      type: artifact.type,
      version,
      contentSha256: prepared.contentSha256,
      actor,
    });

    return {
      slug,
      url: artifactUrl(this.ctx.baseUrl, slug),
      version,
      capabilities,
      resource_uri: resourceUri(slug),
      title: artifact.title,
      type: artifact.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      ...(secretWarnings.length > 0 ? { warnings: secretWarnings } : {}),
      change_note: changeNote,
    };
  }

  /**
   * Fork into a new artifact owned by the caller (LC-7). Anyone who can read the source may
   * fork unless the owner disabled forking; lineage is recorded in `forked_from`.
   */
  async fork(
    actor: Actor,
    slug: string,
    input: { title?: string | undefined; icon?: string | undefined; description?: string | undefined } = {},
    idempotencyKey?: string,
  ): Promise<ForkResult> {
    if (!actor.userId) throw accessDenied();
    const idempotency = {
      principalId: actor.userId,
      operation: 'artifact.fork',
      key: idempotencyKey,
      target: slug,
      input,
    };
    const replayed = await this.ctx.idempotency.replay<ForkResult>(idempotency, (reference) =>
      this.replayFork(actor, reference),
    );
    if (replayed !== null) return replayed;

    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    const source = access.artifact;
    if (source.forkingDisabled) {
      throw new ServiceError(
        403,
        'forking_disabled',
        'The owner disabled forking for this artifact, so it cannot be copied into your library.',
      );
    }
    assertValidMetadata({ Title: input.title, Description: input.description });

    const current = await loadVersion(this.ctx.repo, source, source.currentVersion, policy);
    const capabilities = permittedCapabilities(current.capabilities, policy);
    const storageMode = capabilities.includes('storage') ? (source.storageMode ?? 'shared') : null;
    const prepared = await this.publishing.preparePayload(
      source.type,
      current.language,
      { content: current.content, files: current.files, capabilities },
      policy,
    );
    // Forking is a publish: an existing secret must not multiply across the library.
    await this.publishing.scanSecrets(actor, null, prepared);

    const now = Date.now();
    let newSlug = generateSlug();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!(await this.ctx.repo.findArtifactBySlugAnyState(newSlug))) break;
      newSlug = generateSlug();
    }
    if (!isValidSlug(newSlug)) throw new Error('Generated slug was invalid.');

    const title = input.title ?? source.title;
    const sourceTags = await this.ctx.repo.listTags(source.id);
    const artifactId = uuid();
    const result: ForkResult = {
      slug: newSlug,
      url: artifactUrl(this.ctx.baseUrl, newSlug),
      version: 1,
      capabilities,
      resource_uri: resourceUri(newSlug),
      title,
      type: source.type,
      sanitized: prepared.sanitized,
      transpiled: prepared.transpiled,
      forked_from: source.id,
      forked_from_slug: source.slug,
      forked_from_version: source.currentVersion,
    };
    const outcome = await this.ctx.idempotency.commit<ForkResult>(
      idempotency,
      async (tx) => {
        await tx.insertArtifact({
          id: artifactId,
          slug: newSlug,
          ownerId: actor.userId as string,
          type: source.type,
          title,
          icon: input.icon ?? source.icon,
          description: input.description ?? source.description,
          capabilities,
          storageMode,
          sessionId: actor.clientSessionId,
          forkedFrom: source.id,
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
          changeNote: `Forked from ${source.slug} v${source.currentVersion}`,
          createdBy: actor.userId,
          createdVia: actor.via === 'agent' ? actor.clientName : 'web',
          sessionId: actor.clientSessionId,
          createdAt: now,
        });
        // Tags belong to the fork mutation: a replay finds them already committed.
        for (const tag of sourceTags) await tx.insertTag(artifactId, tag, now);
        return {
          result,
          reference: {
            artifact_id: artifactId,
            slug: newSlug,
            version: 1,
            sanitized: prepared.sanitized,
            transpiled: prepared.transpiled,
            source_artifact_id: source.id,
            source_slug: source.slug,
            source_version: source.currentVersion,
          },
        };
      },
      (reference) => this.replayFork(actor, reference),
    );

    if (!outcome.replayed) {
      await indexBacklinks(this.ctx, { id: artifactId, slug: newSlug } as Artifact, prepared.content, prepared.files);
      await recordAudit(this.ctx.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'artifact.forked',
        artifactId,
        ip: actor.ip,
        userAgent: actor.userAgent,
        sessionId: actor.sessionId,
        details: {
          slug: newSlug,
          from_slug: source.slug,
          from_artifact_id: source.id,
          from_version: source.currentVersion,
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
    }
    return outcome.result;
  }

  /**
   * Reauthorize a fork replay against both the source (still readable, forkable) and the
   * created artifact (still readable, within an artifact-scoped credential's allowlist).
   */
  private async replayFork(actor: Actor, reference: Record<string, unknown>): Promise<ForkResult> {
    const sourceSlug = typeof reference.source_slug === 'string' ? reference.source_slug : '';
    const sourceId = typeof reference.source_artifact_id === 'string' ? reference.source_artifact_id : '';
    const sourceVersion = typeof reference.source_version === 'number' ? reference.source_version : 0;
    if (!sourceSlug || !sourceId || sourceVersion < 1) {
      throw new ServiceError(
        500,
        'idempotency_corrupt',
        'The stored idempotency result could not be replayed. Retry with a new idempotency key.',
      );
    }
    this.assertReplayScope(actor, [sourceSlug]);
    const policy = await this.ctx.policy.get();
    const sourceAccess = await resolveAccess(this.ctx.repo, actor, sourceSlug, { policy });
    assertCan(sourceAccess, 'read', policy);
    if (sourceAccess.artifact.id !== sourceId) throw accessDenied();
    if (sourceAccess.artifact.forkingDisabled) {
      throw new ServiceError(
        403,
        'forking_disabled',
        'The owner disabled forking for this artifact, so it cannot be copied into your library.',
      );
    }
    const created = await this.replayCreate(actor, reference);
    return {
      ...created,
      forked_from: sourceId,
      forked_from_slug: sourceSlug,
      forked_from_version: sourceVersion,
    };
  }

  /**
   * Duplicate an owned artifact into a brand-new artifact of the same owner (LC-7).
   *
   * Unlike `fork`, this is owner-only and carries the uploaded asset rows across so a
   * duplicated report still renders its images. Asset bytes are content-addressed, so the
   * clone reuses the existing `sha256` blobs in the `AssetStore` instead of re-uploading;
   * deleting the original therefore leaves the duplicate's images intact.
   */
  async duplicate(
    actor: Actor,
    slug: string,
    input: { title?: string | undefined; icon?: string | undefined; description?: string | undefined } = {},
  ): Promise<
    CreateResult & {
      duplicated_from: string;
      duplicated_from_slug: string;
      duplicated_from_version: number;
      assets_copied: number;
    }
  > {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    // LC-7: duplicating copies ownership-scoped state (assets), so it stays owner-only.
    if (!hasRole(access.role, 'owner')) throw accessDenied();
    if (!actor.userId) throw accessDenied();
    assertValidMetadata({ Title: input.title, Description: input.description });
    const source = access.artifact;

    const current = await loadVersion(this.ctx.repo, source, source.currentVersion, policy);
    const capabilities = permittedCapabilities(current.capabilities, policy);
    const storageMode = capabilities.includes('storage') ? (source.storageMode ?? 'shared') : null;
    const prepared = await this.publishing.preparePayload(
      source.type,
      current.language,
      { content: current.content, files: current.files, capabilities },
      policy,
    );
    // A duplicate is a publish: an existing secret must not multiply across the library.
    await this.publishing.scanSecrets(actor, null, prepared);

    const now = Date.now();
    let newSlug = generateSlug();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!(await this.ctx.repo.findArtifactBySlugAnyState(newSlug))) break;
      newSlug = generateSlug();
    }
    if (!isValidSlug(newSlug)) throw new Error('Generated slug was invalid.');

    const title = input.title ?? `${source.title} (copy)`;
    const artifactId = uuid();
    const sourceAssets = await this.ctx.repo.listAssets(source.id);
    const copiedAssets: ArtifactAsset[] = sourceAssets.map((asset) => ({
      ...asset,
      id: uuid(),
      artifactId,
      createdBy: actor.userId as string,
      createdAt: now,
    }));

    await this.ctx.repo.transaction(async (tx) => {
      await tx.insertArtifact({
        id: artifactId,
        slug: newSlug,
        ownerId: actor.userId as string,
        type: source.type,
        title,
        icon: input.icon ?? source.icon,
        description: input.description ?? source.description,
        capabilities,
        storageMode,
        sessionId: actor.clientSessionId,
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
        changeNote: `Duplicated from ${source.slug} v${source.currentVersion}`,
        createdBy: actor.userId,
        createdVia: actor.via === 'agent' ? actor.clientName : 'web',
        sessionId: actor.clientSessionId,
        createdAt: now,
      });
      // Content-addressed rows only: the blobs are already in the store, so the clone
      // survives deletion of the original (assets.remove keeps shared blobs).
      await checkAssetCopy(tx, sourceAssets, actor.userId!, policy);
      for (const asset of copiedAssets) await tx.insertAsset(asset);
    });

    const tags = await this.ctx.repo.listTags(source.id);
    if (tags.length > 0) await this.ctx.repo.replaceTags(artifactId, tags, now);
    await indexBacklinks(this.ctx, { id: artifactId, slug: newSlug } as Artifact, prepared.content, prepared.files);

    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.duplicated',
      artifactId,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug: newSlug,
        from_slug: source.slug,
        from_artifact_id: source.id,
        from_version: source.currentVersion,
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
      duplicated_from: source.id,
      duplicated_from_slug: source.slug,
      duplicated_from_version: source.currentVersion,
      assets_copied: copiedAssets.length,
    };
  }

  /** ED-4: a new version answers every open edit request for this artifact. */
  private async closePendingEdits(artifact: Artifact, version: number, ts: number): Promise<void> {
    const closed = await this.ctx.repo.resolveOpenPendingEdits(artifact.id, version, ts);
    if (closed > 0) {
      this.ctx.broker.publish(artifact.id, { type: 'resource_updated', reason: 'pending_edit' });
    }
  }

  /* ---------------------------- snapshots ------------------------------ */

  /**
   * Materialize an immutable version from a collaboration room (VS-5). Identical content is
   * deduplicated against the current version so periodic snapshots never spam history.
   */
  async commitCollabSnapshot(
    artifact: Artifact,
    snapshot: {
      content: string;
      capabilities: Capability[];
      changeNote: string;
      createdBy: string | null;
      createdVia: string;
      actorType: 'human' | 'agent' | 'system';
    },
  ): Promise<number | null> {
    const policy = await this.ctx.policy.get();
    const prepared = await this.publishing.preparePayload(
      artifact.type,
      null,
      { content: snapshot.content, files: null, capabilities: snapshot.capabilities },
      policy,
    );
    const current = await this.ctx.repo.findVersion(artifact.id, artifact.currentVersion);
    // Identical content is deduplicated, so a capped artifact with no edits stays quiet.
    if (current && current.contentSha256 === prepared.contentSha256) return null;
    const rollingPrune = !artifact.legalHold;
    if (!rollingPrune) {
      await assertVersionBudget(this.ctx.repo, artifact, policy);
    }

    const now = Date.now();
    const version = artifact.currentVersion + 1;
    const committed = await this.ctx.repo.commitVersion(artifact.id, artifact.currentVersion, {
      id: uuid(),
      artifactId: artifact.id,
      version,
      title: artifact.title,
      type: artifact.type,
      language: prepared.language,
      content: prepared.content,
      files: prepared.files,
      compiledJs: prepared.compiledJs,
      contentSha256: prepared.contentSha256,
      byteSize: prepared.byteSize,
      capabilities: snapshot.capabilities,
      changeNote: snapshot.changeNote,
      createdBy: snapshot.createdBy,
      createdVia: snapshot.createdVia,
      sessionId: null,
      createdAt: now,
    });
    if (!committed) return null;

    if (rollingPrune) {
      await pruneRollingVersions(this.ctx.repo, artifact, version, policy);
    }

    this.ctx.broker.publish(artifact.id, {
      type: 'version_updated',
      version,
      updated_at: now,
      author_via: snapshot.createdVia,
    });
    await this.closePendingEdits(artifact, version, now);
    await indexBacklinks(this.ctx, artifact, prepared.content, prepared.files);
    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: snapshot.actorType,
      actorId: snapshot.createdBy,
      action: 'artifact.snapshot',
      artifactId: artifact.id,
      details: { slug: artifact.slug, version, note: snapshot.changeNote, via: snapshot.createdVia },
    });
    emitPublished(this.ctx, {
      artifactId: artifact.id,
      slug: artifact.slug,
      ownerId: artifact.ownerId,
      type: artifact.type,
      version,
      contentSha256: prepared.contentSha256,
      actor: null,
      actorUserId: snapshot.createdBy,
    });
    return version;
  }

  /* ------------------------------- delete ------------------------------ */

  async remove(
    actor: Actor,
    slug: string,
    options: { permanent?: boolean; skipDeleteGate?: boolean } = {},
  ): Promise<
    | { deleted: true; slug: string; permanent: boolean; purge_after: number | null; grace_days: number }
    | { deleted: false; pending_confirmation: true; confirmation_id: string; confirmation_url: string; code: string; expires_at: number }
  > {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    assertCan(access, 'delete', policy);
    const artifact = access.artifact;
    // CM-8 legal hold: deletion (manual or automated) is refused while the hold is active.
    if (artifact.legalHold) {
      throw new ServiceError(
        409,
        'legal_hold',
        `"${artifact.title}" is under legal hold (${artifact.legalHoldReason ?? 'no reason recorded'}), so it cannot be deleted. ` +
          'Ask an operator to release the hold first.',
        { slug: artifact.slug, legal_hold_reason: artifact.legalHoldReason },
      );
    }

    // `skipDeleteGate` is set only by the HL-2 executor replaying an approved confirmation.
    if (actor.via === 'agent' && this.ctx.hooks.deleteGate && !options.skipDeleteGate) {
      const pending = await this.ctx.hooks.deleteGate(actor, artifact);
      if (pending) {
        return {
          deleted: false,
          pending_confirmation: true,
          confirmation_id: pending.id,
          confirmation_url: pending.confirmation_url,
          code: pending.code,
          expires_at: pending.expires_at,
        };
      }
    }

    const now = Date.now();
    const graceDays = Math.max(0, policy.RETENTION_PURGE_GRACE_DAYS ?? 7);
    const permanent = options.permanent === true;
    if (permanent) {
      const purged = await purgeWithAssets(this.ctx, artifact.id);
      if (purged) {
        this.ctx.broker.revokeArtifact(artifact.id, { type: 'artifact_deleted', updated_at: now });
        await recordAudit(this.ctx.repo, {
          ts: now,
          actorType: actor.via === 'agent' ? 'agent' : 'human',
          actorId: actor.userId,
          action: 'artifact.purged',
          artifactId: artifact.id,
          ip: actor.ip,
          userAgent: actor.userAgent,
          sessionId: actor.sessionId,
          details: { slug, permanent: true, client: actor.clientName },
        });
      }
      return { deleted: true, slug, permanent: true, purge_after: null, grace_days: graceDays };
    }

    const purgeAfter = now + graceDays * 24 * 3600 * 1000;
    await this.ctx.repo.softDeleteArtifact(artifact.id, now, purgeAfter);
    this.ctx.broker.revokeArtifact(artifact.id, { type: 'artifact_deleted', updated_at: now });
    await recordAudit(this.ctx.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.deleted',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug, permanent: false, purge_after: purgeAfter, grace_days: graceDays, client: actor.clientName },
    });
    return { deleted: true, slug, permanent: false, purge_after: purgeAfter, grace_days: graceDays };
  }

  /* ---------------------------- downloads ------------------------------ */

  async download(
    actor: Actor,
    slug: string,
    options: { version?: number | undefined } = {},
  ): Promise<{ filename: string; contentType: string; body: Uint8Array; bundling: boolean }> {
    const policy = await this.ctx.policy.get();
    const access = await resolveAccess(this.ctx.repo, actor, slug, { policy });
    const artifact = access.artifact;

    if (access.anonymous) {
      if (!artifact.capabilities.includes('downloads') || !policy.CAP_DOWNLOADS) {
        throw accessDenied();
      }
    } else {
      assertCan(access, 'download', policy);
    }

    const versionNumber = resolveDownloadVersion(access, options.version);
    const version = await loadVersion(this.ctx.repo, artifact, versionNumber, policy);

    await recordAudit(this.ctx.repo, {
      ts: Date.now(),
      actorType: access.anonymous ? 'anonymous' : actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.downloaded',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      details: {
        slug,
        version: versionNumber,
        bundle: version.files !== null,
        public_link: access.viaPublicLink,
      },
    });

    if (version.files) {
      const { default: JSZip } = await import('jszip');
      const zip = new JSZip();
      for (const [path, value] of Object.entries(version.files)) {
        const check = validateBundlePath(path);
        if (!check.ok) continue;
        zip.file(path, value);
      }
      const buffer = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
      const total = buffer.byteLength;
      if (total > policy.MAX_DOWNLOAD_BYTES) {
        throw payloadTooLarge(
          `Download would be ${total} bytes, exceeding the configured limit of ${policy.MAX_DOWNLOAD_BYTES} bytes (MAX_DOWNLOAD_BYTES).`,
          { limit: policy.MAX_DOWNLOAD_BYTES, observed: total },
        );
      }
      return {
        filename: `${slug}-v${versionNumber}.zip`,
        contentType: 'application/zip',
        body: buffer,
        bundling: true,
      };
    }

    const text = version.content ?? '';
    const body = new TextEncoder().encode(text);
    if (body.byteLength > policy.MAX_DOWNLOAD_BYTES) {
      throw payloadTooLarge(
        `Download is ${body.byteLength} bytes, exceeding the configured limit of ${policy.MAX_DOWNLOAD_BYTES} bytes (MAX_DOWNLOAD_BYTES).`,
        { limit: policy.MAX_DOWNLOAD_BYTES, observed: body.byteLength },
      );
    }
    return {
      filename: `${slug}.${extensionForMime(artifact.type)}`,
      contentType: artifact.type === MIME.CODE ? 'text/plain' : artifact.type,
      body,
      bundling: false,
    };
  }

  /** Label used in audit entries and emails. */
  kindLabel(type: string): string {
    return artifactKindLabel(type);
  }
}

function resolveDownloadVersion(access: Access, requested: number | undefined): number {
  const current = access.artifact.currentVersion;
  if (requested === undefined) return current;
  if (access.anonymous && requested !== current) throw accessDenied();
  return requested;
}

/**
 * Portable REST service (Phase 4, portable v1).
 *
 * One artifact at a time moves between deployments as a bounded ZIP. Export always needs
 * the caller's live `download` rights and an `export`-scoped credential; history and comments
 * are separate opt-ins, each authorized again at read time. Import never trusts the archive:
 * the whole ZIP is validated, the source is republished through the normal policy/secret/
 * compile path, and every asset is re-sniffed, re-encoded, rescanned, quota-checked, and
 * staged before one transaction creates a private v1 with fresh rows.
 *
 * Nothing here restores grants, discussions, history, dependency pins, capabilities,
 * connector tools, storage, or credentials, and no source service is ever contacted.
 */

import {
  MAX_PORTABLE_ARCHIVE_BYTES,
  MAX_PORTABLE_ARCHIVE_RECORDS,
  MAX_PORTABLE_DEPENDENCIES,
  MAX_PORTABLE_PATH_LENGTH,
  MAX_PORTABLE_RECORD_TEXT_BYTES,
  SCOPE,
  generateSlug,
  hasScope,
  isValidSlug,
  utf8ByteSize,
  type PortableArchiveOptions,
  type PortableCommentRecord,
  type PortableDependency,
  type PortableHistoryRecord,
} from '@curio/shared';
import type { Actor } from '../context.js';
import type { AppConfig } from '../config.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { artifactUrl, assertValidText, type ArtifactService } from './artifacts.js';
import type { AssetService } from './assets.js';
import { recordAudit } from './audit.js';
import type { CommentService } from './comments.js';
import { uuid } from './crypto.js';
import type { DependencyService } from './dependencies.js';
import {
  ServiceError,
  accessDenied,
  authenticationRequired,
  invalidRequest,
  payloadTooLarge,
  unprocessable,
} from './errors.js';
import type { PolicyService } from './policy.js';
import {
  PortableArchiveError,
  createPortableArchive,
  readPortableArchive,
  type PortableDecodedAsset,
} from './portableArchive.js';
import { loadPortableAssets, preparePortableImportAssets } from './portableAssets.js';
import { assertCan, loadVersion, resolveAccess } from './sharing.js';

export interface PortableServiceDeps {
  repo: Repo;
  policy: PolicyService;
  artifacts: ArtifactService;
  assets: AssetService;
  comments: CommentService;
  dependencies: DependencyService;
  config: AppConfig;
  logger: Logger;
}

export interface PortableExportResult {
  filename: string;
  bytes: Uint8Array;
}

export interface PortableImportResult {
  slug: string;
  url: string;
  version: 1;
  content_sha256: string;
}

/** Map a codec failure onto the same actionable error contract as every other route. */
function archiveFailure(error: PortableArchiveError): ServiceError {
  const details = { reason: error.code, ...(error.details ?? {}) };
  switch (error.code) {
    case 'archive_too_large':
      return payloadTooLarge(error.message, details);
    case 'manifest_invalid':
    case 'source_invalid':
    case 'history_invalid':
    case 'comments_invalid':
    case 'archive_digest_mismatch':
      return unprocessable('portable_archive_invalid', error.message, details);
    case 'invalid_input':
      return invalidRequest(error.message, details);
    default:
      return new ServiceError(400, 'portable_archive_invalid', error.message, details);
  }
}

export class PortableService {
  constructor(private readonly deps: PortableServiceDeps) {}

  /* -------------------------------- export ------------------------------- */

  /**
   * Build one archive from the current stored source. Every read is bounded and authorized;
   * authorization is repeated after the build so a revocation that lands mid-export still
   * prevents the bytes from leaving.
   */
  async exportArtifact(
    actor: Actor,
    slug: string,
    options: PortableArchiveOptions,
  ): Promise<PortableExportResult> {
    const policy = await this.deps.policy.get();
    this.assertArtifactScope(actor, slug);
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    if (access.anonymous || !actor.userId) throw accessDenied();
    // AI-3/AC-5: an export is a live download, not just a metadata read.
    assertCan(access, 'download', policy);
    if (options.include_history) {
      this.requireReadScope(actor, 'history');
      assertCan(access, 'read_history', policy);
    }
    if (options.include_comments) {
      this.requireReadScope(actor, 'comments');
      assertCan(access, 'read_comments', policy);
      // CO-3: an artifact with a public link never exposes comments, not even as records.
      if (access.artifact.public) throw accessDenied();
    }

    const artifact = access.artifact;
    const version = await loadVersion(this.deps.repo, artifact, artifact.currentVersion, policy);
    // Refuse to move a live secret into another deployment. Even under `SECRET_SCAN_MODE=warn`
    // an archive is a new copy, so a finding blocks the export instead of traveling with it.
    const findings = await this.deps.artifacts.scanSecrets(actor, artifact, {
      content: version.content,
      files: version.files,
    });
    if (findings.length > 0) {
      throw unprocessable(
        'secret_detected',
        `The artifact source contains ${findings.length} pattern(s) that look like credentials; remove them before creating a portable archive.`,
        {
          findings: findings.slice(0, 10).map((finding) => ({
            rule: finding.rule,
            file: finding.file,
            line: finding.line,
            column: finding.column,
            redacted_match: finding.redacted_match,
          })),
        },
      );
    }

    const assets = await loadPortableAssets(this.deps.assets, artifact.id);
    const history = options.include_history ? await this.historyRecords(artifact.id) : undefined;
    const comments = options.include_comments
      ? await this.commentRecords(actor, slug, access.artifact.public)
      : undefined;
    const dependencies = await this.dependencyRecords(actor, slug);

    let bytes: Uint8Array;
    try {
      bytes = createPortableArchive({
        title: artifact.title,
        type: artifact.type,
        language: version.language,
        source: version.files
          ? { kind: 'bundle', files: version.files }
          : { kind: 'single', content: version.content ?? '' },
        assets,
        dependencies,
        ...(history ? { history } : {}),
        ...(comments ? { comments } : {}),
        options,
        created_at: Date.now(),
      }).bytes;
    } catch (error) {
      if (error instanceof PortableArchiveError) throw archiveFailure(error);
      throw error;
    }

    // Final reauthorization: the archive is built, so prove the grant and version still stand
    // right before the bytes leave.
    const finalPolicy = await this.deps.policy.get();
    this.assertArtifactScope(actor, slug);
    const finalAccess = await resolveAccess(this.deps.repo, actor, slug, { policy: finalPolicy });
    assertCan(finalAccess, 'download', finalPolicy);
    if (
      finalAccess.artifact.id !== artifact.id ||
      finalAccess.artifact.currentVersion !== artifact.currentVersion
    ) {
      throw new ServiceError(
        409,
        'artifact_changed',
        'The artifact changed while its portable archive was being built. Retry the export.',
        { current_version: finalAccess.artifact.currentVersion, exported_version: artifact.currentVersion },
      );
    }
    if (options.include_history) assertCan(finalAccess, 'read_history', finalPolicy);
    if (options.include_comments) assertCan(finalAccess, 'read_comments', finalPolicy);

    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.portable_exported',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        version: artifact.currentVersion,
        bytes: bytes.byteLength,
        assets: assets.length,
        dependencies: dependencies.length,
        history_records: history?.length ?? 0,
        comments_records: comments?.length ?? 0,
        include_history: options.include_history,
        include_comments: options.include_comments,
        client: actor.clientName,
      },
    });

    return { filename: `${slug}.curio.zip`, bytes };
  }

  /** Archive-only version records; never restored by import. */
  private async historyRecords(artifactId: string): Promise<PortableHistoryRecord[]> {
    const versions = await this.deps.repo.listVersions(artifactId);
    if (versions.length > MAX_PORTABLE_ARCHIVE_RECORDS) {
      throw payloadTooLarge(
        `History has ${versions.length} retained versions, exceeding the portable record limit of ${MAX_PORTABLE_ARCHIVE_RECORDS}. Export without --history or reduce retention.`,
        { limit: MAX_PORTABLE_ARCHIVE_RECORDS, observed: versions.length },
      );
    }
    return versions.map((version) => {
      this.assertRecordSize(`Version ${version.version} content`, version.content);
      if (version.files) {
        for (const [path, value] of Object.entries(version.files)) {
          this.assertRecordSize(`Version ${version.version} file "${path}"`, value);
        }
      }
      return {
        version: version.version,
        created_at: version.createdAt,
        title: version.title.slice(0, 200),
        language: version.language,
        content: version.content,
        files: version.files,
      };
    });
  }

  /** Archive-only comment records; CO-3 keeps public-link artifacts out entirely. */
  private async commentRecords(
    actor: Actor,
    slug: string,
    isPublic: boolean,
  ): Promise<PortableCommentRecord[]> {
    if (isPublic) throw accessDenied();
    const page = await this.deps.comments.listPage(actor, slug, {
      includeResolved: true,
      limit: MAX_PORTABLE_ARCHIVE_RECORDS + 1,
    });
    if (page.comments.length > MAX_PORTABLE_ARCHIVE_RECORDS || page.next_cursor !== null) {
      throw payloadTooLarge(
        `Comments exceed the portable record limit of ${MAX_PORTABLE_ARCHIVE_RECORDS}; export without --comments or reduce the thread.`,
        { limit: MAX_PORTABLE_ARCHIVE_RECORDS, observed: page.comments.length, has_more: page.next_cursor !== null },
      );
    }
    return page.comments.map((comment) => {
      const author = (comment.author_label ?? comment.author_email ?? 'Unknown').slice(0, 200);
      const anchor = comment.anchor ? JSON.stringify(comment.anchor) : null;
      if (anchor !== null && anchor.length > MAX_PORTABLE_PATH_LENGTH) {
        throw payloadTooLarge(
          `Comment ${comment.id} anchor exceeds the portable path limit of ${MAX_PORTABLE_PATH_LENGTH} characters.`,
          { limit: MAX_PORTABLE_PATH_LENGTH, observed: anchor.length },
        );
      }
      return {
        id: comment.id.slice(0, 128),
        created_at: comment.created_at,
        author,
        body: comment.body,
        version: Math.max(1, comment.version),
        resolved: comment.resolved_at !== null,
        anchor,
      };
    });
  }

  /** Authorized pin metadata only: hidden or revoked sources are absent, never counted. */
  private async dependencyRecords(actor: Actor, slug: string): Promise<PortableDependency[]> {
    const view = await this.deps.dependencies.list(actor, slug, MAX_PORTABLE_DEPENDENCIES + 1);
    if (view.dependencies.length > MAX_PORTABLE_DEPENDENCIES) {
      throw payloadTooLarge(
        `Dependencies exceed the portable limit of ${MAX_PORTABLE_DEPENDENCIES} readable pins.`,
        { limit: MAX_PORTABLE_DEPENDENCIES, observed: view.dependencies.length },
      );
    }
    return view.dependencies.map((dependency) => ({
      name: dependency.source.slug,
      version: String(dependency.pinned_version),
    }));
  }

  private assertRecordSize(label: string, value: string | null | undefined): void {
    if (value === null || value === undefined) return;
    const bytes = utf8ByteSize(value);
    if (bytes > MAX_PORTABLE_RECORD_TEXT_BYTES) {
      throw payloadTooLarge(
        `${label} is ${bytes} bytes, exceeding the portable record limit of ${MAX_PORTABLE_RECORD_TEXT_BYTES} bytes.`,
        { limit: MAX_PORTABLE_RECORD_TEXT_BYTES, observed: bytes },
      );
    }
  }

  /* -------------------------------- import ------------------------------- */

  /**
   * Import one archive as a fresh private v1. The whole archive is validated first, then
   * source and every asset are prepared under destination policy, blobs are staged, and a
   * single transaction creates the artifact, version, and asset rows. A failure at any
   * point leaves no artifact and removes only blobs this import created.
   */
  async importArtifact(actor: Actor, archive: Uint8Array): Promise<PortableImportResult> {
    if (!actor.userId) throw authenticationRequired();
    this.assertUnrestrictedWrite(actor);
    if (archive.byteLength === 0) throw invalidRequest('The portable archive is empty.');
    if (archive.byteLength > MAX_PORTABLE_ARCHIVE_BYTES) {
      throw payloadTooLarge(
        `Portable archive is ${archive.byteLength} bytes, exceeding the ${MAX_PORTABLE_ARCHIVE_BYTES}-byte limit (MAX_PORTABLE_ARCHIVE_BYTES).`,
        { limit: MAX_PORTABLE_ARCHIVE_BYTES, observed: archive.byteLength },
      );
    }

    let decoded: ReturnType<typeof readPortableArchive>;
    try {
      decoded = readPortableArchive(archive);
    } catch (error) {
      if (error instanceof PortableArchiveError) throw archiveFailure(error);
      throw error;
    }

    const manifest = decoded.manifest;
    assertValidText(manifest.artifact.title, 'Title');
    if (manifest.artifact.language !== null) {
      assertValidText(manifest.artifact.language, 'Language');
    }
    const policy = await this.deps.policy.get();

    // Normal publish path: encoding, size, bundle paths, type schemas, transpile, sanitize,
    // and the destination's secret-scan policy. Capabilities are always empty on import.
    const prepared = await this.deps.artifacts.prepareAndScan(
      actor,
      null,
      manifest.artifact.type,
      manifest.artifact.language,
      {
        content: decoded.source.kind === 'single' ? decoded.source.content : null,
        files: decoded.source.kind === 'bundle' ? decoded.source.files : null,
        capabilities: [],
      },
    );
    if (prepared.contentSha256 !== manifest.source.content_sha256) {
      throw unprocessable(
        'source_hash_mismatch',
        'The archive source does not survive destination normalization unchanged, so its declared content hash would not be preserved.',
        {
          expected: manifest.source.content_sha256,
          observed: prepared.contentSha256,
        },
      );
    }

    const assets = await preparePortableImportAssets({
      assets: this.deps.assets,
      repo: this.deps.repo,
      userId: actor.userId,
      decoded: decoded.assets as PortableDecodedAsset[],
      policy,
    });
    const slug = await this.uniqueSlug();
    const artifactId = uuid();
    const now = Date.now();
    const createdBlobs = new Set<string>();
    let committed = false;

    try {
      for (const asset of assets) {
        if (createdBlobs.has(asset.sha256)) continue;
        let created: boolean;
        try {
          created = await this.deps.assets.storeImportedBlob(asset.sha256, asset.bytes, asset.mime);
        } catch (error) {
          this.deps.logger.warn('portable_import_blob_failed', {
            message: (error as Error).message,
            sha256: asset.sha256,
          });
          throw new ServiceError(
            502,
            'asset_store_failed',
            'The asset store could not accept an imported asset; nothing was created.',
          );
        }
        if (created) createdBlobs.add(asset.sha256);
      }

      await this.deps.repo.transaction(async (tx) => {
        await tx.insertArtifact({
          id: artifactId,
          slug,
          ownerId: actor.userId as string,
          type: manifest.artifact.type,
          title: manifest.artifact.title,
          icon: null,
          description: null,
          capabilities: [],
          connectorTools: [],
          storageMode: null,
          sessionId: actor.clientSessionId,
          createdAt: now,
        });
        await tx.insertVersion({
          id: uuid(),
          artifactId,
          version: 1,
          title: manifest.artifact.title,
          type: manifest.artifact.type,
          language: prepared.language,
          content: prepared.content,
          files: prepared.files,
          compiledJs: prepared.compiledJs,
          contentSha256: prepared.contentSha256,
          byteSize: prepared.byteSize,
          capabilities: [],
          changeNote: 'Imported from portable archive',
          createdBy: actor.userId,
          createdVia: actor.via === 'agent' ? actor.clientName : 'web',
          sessionId: actor.clientSessionId,
          createdAt: now,
        });
        for (const asset of assets) {
          await tx.insertAsset({
            id: asset.id,
            artifactId,
            sha256: asset.sha256,
            mime: asset.mime,
            bytes: asset.bytes.byteLength,
            filename: asset.filename,
            scanState: 'clean',
            createdBy: actor.userId,
            createdAt: now,
          });
        }
      });
      committed = true;
    } finally {
      if (!committed) await this.releaseStagedBlobs(createdBlobs);
    }

    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'artifact.portable_imported',
      artifactId,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        version: 1,
        archive_bytes: archive.byteLength,
        source_bytes: prepared.byteSize,
        content_sha256: prepared.contentSha256,
        assets: assets.length,
        archive_dependencies: decoded.dependencies.length,
        archive_history: decoded.history !== null,
        archive_comments: decoded.comments !== null,
        client: actor.clientName,
      },
    });

    return {
      slug,
      url: artifactUrl(this.deps.config.baseUrl, slug),
      version: 1,
      content_sha256: prepared.contentSha256,
    };
  }

  /** Delete only blobs this failed import created and no row references. */
  private async releaseStagedBlobs(shas: ReadonlySet<string>): Promise<void> {
    for (const sha of shas) {
      try {
        await this.deps.assets.discardImportedBlob(sha);
      } catch (error) {
        this.deps.logger.warn('portable_import_blob_cleanup_failed', {
          sha256: sha,
          message: (error as Error).message,
        });
      }
    }
  }

  private async uniqueSlug(): Promise<string> {
    let slug = generateSlug();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (!(await this.deps.repo.findArtifactBySlugAnyState(slug))) break;
      slug = generateSlug();
    }
    if (!isValidSlug(slug)) throw new Error('Generated slug was invalid.');
    return slug;
  }

  /** AI-3: an artifact-scoped credential may only name an allowlisted slug. */
  private assertArtifactScope(actor: Actor, slug: string): void {
    if (actor.artifactScope && !actor.artifactScope.includes(slug)) {
      throw new ServiceError(
        403,
        'artifact_scope_violation',
        `This token is scoped to ${actor.artifactScope.join(', ')} and cannot access "${slug}".`,
        { allowed: actor.artifactScope },
      );
    }
  }

  /** Optional archive records are reads; an `export`-only credential cannot request them. */
  private requireReadScope(actor: Actor, kind: 'history' | 'comments'): void {
    if (actor.via !== 'agent') return;
    if (hasScope(actor.scopes, SCOPE.READ)) return;
    throw new ServiceError(
      403,
      'missing_scope',
      `Including archive ${kind} needs the "${SCOPE.READ}" scope in addition to "${SCOPE.EXPORT}".`,
      { required_scope: SCOPE.READ },
    );
  }

  /** Import creates a brand-new artifact, so a slug-limited or read-only credential cannot drive it. */
  private assertUnrestrictedWrite(actor: Actor): void {
    if (actor.artifactScope) {
      throw new ServiceError(
        403,
        'artifact_scope_violation',
        'Portable import creates a new artifact and cannot be performed by an artifact-scoped token.',
        { allowed: actor.artifactScope },
      );
    }
    if (actor.via === 'agent' && !hasScope(actor.scopes, SCOPE.WRITE)) {
      throw new ServiceError(
        403,
        'missing_scope',
        `Portable import needs the "${SCOPE.WRITE}" scope.`,
        { required_scope: SCOPE.WRITE },
      );
    }
  }
}

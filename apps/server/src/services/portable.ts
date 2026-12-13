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
import { MAX_VERSION_REF_LOOKUP, type Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { artifactUrl, assertValidText, type ArtifactService } from './artifacts.js';
import type { AssetService } from './assets.js';
import { appendAuditWithinTransaction, recordAudit } from './audit.js';
import { checkAssetQuota } from './assetLifecycle.js';
import type { WorkLaneGate } from './workLimits.js';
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
} from './portableArchive.js';
import {
  loadPortableAssets,
  portableAssetName,
  preparePortableImportAssets,
  referencedPortableAssetIds,
} from './portableAssets.js';
import { scanText } from './secretScan.js';
import { assertCan, loadVersionMetadata, resolveAccess } from './sharing.js';

export interface PortableServiceDeps {
  gate: WorkLaneGate;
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

type VersionMetadata = Awaited<ReturnType<Repo['listVersionMetadata']>>[number];

interface PortableScanTarget {
  label: string;
  text: string | null | undefined;
}

/** Signed URL shapes Curio itself mints; they must never travel inside an archive. */
const SIGNED_URL_PATTERNS: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  {
    rule: 'signed_asset_url',
    pattern: /(?:\/api\/v1\/render\/assets|\/assets)\/[A-Za-z0-9_-]+\/\d{10,}\.[A-Za-z0-9_-]{20,}/g,
  },
  {
    rule: 'signed_render_url',
    pattern:
      /(?:\/r\/|\/api\/v1\/render\/)[^/\s"']+\/(?:v\/\d+|p\/[0-9a-fA-F-]+\/(?:base|staged)|\d{10,}\.[A-Za-z0-9_-]{20,})/g,
  },
  {
    rule: 'signed_url_query',
    pattern: /[?&](?:X-Amz-Signature|X-Amz-Credential|Signature|access_token|token|sig)=[A-Za-z0-9%._~-]{16,}/gi,
  },
];

function textBytes(value: string | null | undefined): number {
  return value === null || value === undefined ? 0 : utf8ByteSize(value);
}

function historyRecordBytes(record: PortableHistoryRecord): number {
  let bytes = textBytes(record.title) + textBytes(record.language) + textBytes(record.content);
  if (record.files) {
    for (const [path, value] of Object.entries(record.files)) {
      bytes += textBytes(path) + textBytes(value);
    }
  }
  return bytes;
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

/** Consume chunked bodies only after admission. Avoid Hono's eager chunked-body buffering. */
async function readArchiveBody(
  body: ReadableStream<Uint8Array> | null, limit: number, signal: AbortSignal,
): Promise<Uint8Array> {
  if (!body) throw invalidRequest('The portable archive is empty.');
  const reader = body.getReader();
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  let bytes = new Uint8Array(0);
  let used = 0;
  try {
    if (signal.aborted) abort();
    for (;;) {
      const chunk = await reader.read();
      if (signal.aborted) throw new ServiceError(408, 'archive_interrupted', 'Portable upload cancelled or timed out.');
      if (chunk.done) break;
      const next = used + chunk.value.byteLength;
      if (next > limit) {
        void reader.cancel().catch(() => undefined);
        throw payloadTooLarge(
          `Portable archive reached ${next} bytes, exceeding the ${limit}-byte limit (MAX_DOWNLOAD_BYTES capped by MAX_PORTABLE_ARCHIVE_BYTES).`,
          { limit, observed: next },
        );
      }
      if (next > bytes.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(next, bytes.length * 2, 8192)));
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(chunk.value, used);
      used = next;
    }
  } finally {
    signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
  if (!used) throw invalidRequest('The portable archive is empty.');
  return bytes.subarray(0, used);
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
    return this.deps.gate.run(() => this.prepareExport(actor, slug, options));
  }

  private async prepareExport(actor: Actor, slug: string, options: PortableArchiveOptions): Promise<PortableExportResult> {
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
    const metadata = await loadVersionMetadata(this.deps.repo, artifact, artifact.currentVersion, policy);
    // The live download limit and the portable profile both cap how much this export may read.
    const budget = Math.min(policy.MAX_DOWNLOAD_BYTES, MAX_PORTABLE_ARCHIVE_BYTES);
    const sourceBytes = metadata.byteSize;
    if (sourceBytes > budget) {
      throw payloadTooLarge(
        `Portable export source is ${sourceBytes} bytes, exceeding the live limit of ${budget} bytes (MAX_DOWNLOAD_BYTES capped by the ${MAX_PORTABLE_ARCHIVE_BYTES}-byte portable profile).`,
        {
          limit: budget,
          observed: sourceBytes,
          max_download_bytes: policy.MAX_DOWNLOAD_BYTES,
          archive_limit: MAX_PORTABLE_ARCHIVE_BYTES,
        },
      );
    }

    // Preflight metadata and counts before any history payload or asset blob is retained.
    const historyPreflight = options.include_history
      ? await this.preflightHistory(artifact.id)
      : null;
    const assetRows = await this.deps.assets.listExportableAssets(artifact.id);
    const comments = options.include_comments
      ? await this.commentRecords(actor, slug, artifact.public)
      : undefined;
    const dependencies = await this.dependencyRecords(actor, slug);
    const commentBytes = comments?.reduce(
      (total, comment) =>
        total + textBytes(comment.body) + textBytes(comment.author) + textBytes(comment.anchor),
      0,
    ) ?? 0;
    const dependencyBytes = dependencies.reduce(
      (total, dependency) => total + textBytes(dependency.name) + textBytes(dependency.version),
      0,
    );
    const fixedBytes = sourceBytes + commentBytes + dependencyBytes;
    const historyExpectedBytes = historyPreflight?.bytes ?? 0;
    const assetPreflightBytes = assetRows.reduce((total, asset) => total + asset.bytes, 0);
    const preflightTotal = fixedBytes + historyExpectedBytes + assetPreflightBytes;
    if (preflightTotal > budget) {
      throw payloadTooLarge(
        `Portable export would read ${preflightTotal} bytes (source, history, assets, comments), exceeding the live limit of ${budget} bytes (MAX_DOWNLOAD_BYTES capped by the ${MAX_PORTABLE_ARCHIVE_BYTES}-byte portable profile).`,
        {
          limit: budget,
          observed: preflightTotal,
          max_download_bytes: policy.MAX_DOWNLOAD_BYTES,
          archive_limit: MAX_PORTABLE_ARCHIVE_BYTES,
        },
      );
    }

    // The history batches already contain the current source. Reuse it rather than
    // reading it twice, and never select compiled JS on either path.
    const scanTargets: PortableScanTarget[] = [];
    const loaded = historyPreflight
      ? await this.loadHistoryRecords(artifact.id, historyPreflight.metadata, budget - fixedBytes, scanTargets)
      : null;
    const history = loaded?.records;
    const historyBytes = loaded?.bytes ?? 0;
    const row = history
      ? history.find((row) => row.version === metadata.version)
      : (await this.deps.repo.findVersionsByRefs([{ artifactId: artifact.id, version: metadata.version }]))[0];
    if (!row) throw new ServiceError(409, 'artifact_changed', 'The version disappeared. Retry the export.');
    const version = { content: row.content ?? null, files: row.files ?? null, language: row.language ?? null };
    scanTargets.push(...this.exportScanTargets(
      artifact, version, comments, dependencies, assetRows.map((asset) => asset.filename),
    ));
    // Scan everything textual that would travel, independently of SECRET_SCAN_MODE, and never
    // echo the matched value in the response or audit row.
    await this.rejectPortableCredentials(actor, artifact.id, scanTargets);

    const assetAllowance = Math.max(0, budget - fixedBytes - historyBytes);
    const assets = await loadPortableAssets(this.deps.assets, artifact.id, assetAllowance);
    // The asset list can change between preflight and the read; scan the names actually loaded.
    await this.rejectPortableCredentials(
      actor,
      artifact.id,
      assets.map((asset) => ({ label: 'asset filename', text: asset.name })),
    );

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

    if (bytes.byteLength > budget) {
      throw payloadTooLarge(
        `Portable archive is ${bytes.byteLength} bytes, exceeding the live limit of ${budget} bytes (MAX_DOWNLOAD_BYTES capped by the ${MAX_PORTABLE_ARCHIVE_BYTES}-byte portable profile).`,
        {
          limit: budget,
          observed: bytes.byteLength,
          max_download_bytes: policy.MAX_DOWNLOAD_BYTES,
          archive_limit: MAX_PORTABLE_ARCHIVE_BYTES,
        },
      );
    }

    // Final reauthorization: the archive is built, so prove the grant, optional-record access,
    // dependency visibility, and clean asset set still stand right before the bytes leave.
    const finalPolicy = await this.deps.policy.get();
    const finalLimit = Math.min(finalPolicy.MAX_DOWNLOAD_BYTES, MAX_PORTABLE_ARCHIVE_BYTES);
    if (bytes.byteLength > finalLimit) {
      throw payloadTooLarge(
        `Portable archive is ${bytes.byteLength} bytes, exceeding the current live limit of ${finalLimit} bytes (MAX_DOWNLOAD_BYTES capped by the ${MAX_PORTABLE_ARCHIVE_BYTES}-byte portable profile).`,
        {
          limit: finalLimit,
          observed: bytes.byteLength,
          max_download_bytes: finalPolicy.MAX_DOWNLOAD_BYTES,
          archive_limit: MAX_PORTABLE_ARCHIVE_BYTES,
        },
      );
    }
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
    if (options.include_comments) {
      assertCan(finalAccess, 'read_comments', finalPolicy);
      // CO-3 again: a public link created mid-export still suppresses comments.
      if (finalAccess.artifact.public) throw accessDenied();
    }

    const finalAssets = await this.deps.assets.listExportableAssets(artifact.id);
    const exportedAssets = new Map(assets.map((asset) => [asset.name, asset]));
    const assetsChanged =
      finalAssets.length !== assets.length ||
      finalAssets.some((row) => {
        const exported = exportedAssets.get(portableAssetName(row));
        return !exported || exported.mime !== row.mime || exported.sha256 !== row.sha256;
      });
    if (assetsChanged) {
      throw new ServiceError(
        409,
        'export_changed',
        'The artifact\'s assets changed while its portable archive was being built. Retry the export.',
      );
    }
    const finalDependencies = await this.dependencyRecords(actor, slug);
    if (JSON.stringify(finalDependencies) !== JSON.stringify(dependencies)) {
      throw new ServiceError(
        409,
        'export_changed',
        'Dependency visibility changed while the portable archive was being built. Retry the export.',
      );
    }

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
        limit: budget,
        client: actor.clientName,
      },
    });

    return { filename: `${slug}.curio.zip`, bytes };
  }

  /** Metadata-only history check: count and declared bytes before any payload is loaded. */
  private async preflightHistory(artifactId: string): Promise<{ metadata: VersionMetadata[]; bytes: number }> {
    const metadata = await this.deps.repo.listVersionMetadata(artifactId);
    if (metadata.length > MAX_PORTABLE_ARCHIVE_RECORDS) {
      throw payloadTooLarge(
        `History has ${metadata.length} retained versions, exceeding the portable record limit of ${MAX_PORTABLE_ARCHIVE_RECORDS}. Export without --history or reduce retention.`,
        { limit: MAX_PORTABLE_ARCHIVE_RECORDS, observed: metadata.length },
      );
    }
    return {
      metadata,
      bytes: metadata.reduce((total, version) => total + version.byteSize, 0),
    };
  }

  /** Load preflighted history in narrow batches, enforcing the actual byte allowance. */
  private async loadHistoryRecords(
    artifactId: string,
    metadata: readonly VersionMetadata[],
    allowance: number,
    scanTargets: PortableScanTarget[],
  ): Promise<{ records: PortableHistoryRecord[]; bytes: number }> {
    const records: PortableHistoryRecord[] = [];
    let bytes = 0;
    for (let start = 0; start < metadata.length; start += MAX_VERSION_REF_LOOKUP) {
      const batch = metadata.slice(start, start + MAX_VERSION_REF_LOOKUP);
      // Narrow projection: reads source content/files only, never the compiled React bundle.
      const rows = await this.deps.repo.findVersionsByRefs(
        batch.map((meta) => ({ artifactId, version: meta.version })),
      );
      const byVersion = new Map(rows.map((row) => [row.version, row]));
      for (const meta of batch) {
        const row = byVersion.get(meta.version);
        if (!row) {
          throw new ServiceError(
            409,
            'artifact_changed',
            'A history version disappeared while the portable archive was being built. Retry the export.',
          );
        }
        this.assertRecordSize(`Version ${meta.version} content`, row.content);
        if (row.files) {
          for (const [path, value] of Object.entries(row.files)) {
            this.assertRecordSize(`Version ${meta.version} file "${path}"`, value);
          }
        }
        const record: PortableHistoryRecord = {
          version: meta.version,
          created_at: meta.createdAt,
          title: row.title.slice(0, 200),
          language: row.language,
          content: row.content,
          files: row.files,
        };
        bytes += historyRecordBytes(record);
        if (bytes > allowance) {
          throw payloadTooLarge(
            `Portable history reads ${bytes} bytes, exceeding the remaining export limit of ${allowance} bytes.`,
            { limit: allowance, observed: bytes },
          );
        }
        records.push(record);
        scanTargets.push({ label: `history v${record.version} title`, text: record.title });
        scanTargets.push({ label: `history v${record.version} language`, text: record.language });
        if (record.files) {
          for (const [path, value] of Object.entries(record.files)) {
            scanTargets.push({ label: `history v${record.version} path "${path}"`, text: path });
            scanTargets.push({ label: `history v${record.version} file`, text: value });
          }
        } else {
          scanTargets.push({ label: `history v${record.version}`, text: record.content });
        }
      }
    }
    return { records, bytes };
  }

  /** Every textual field the archive would carry, labeled without echoing values. */
  private exportScanTargets(
    artifact: { title: string; type: string },
    version: { content: string | null; files: Record<string, string> | null; language: string | null },
    comments: readonly PortableCommentRecord[] | undefined,
    dependencies: readonly PortableDependency[],
    assetFilenames: readonly string[],
  ): PortableScanTarget[] {
    const targets: PortableScanTarget[] = [
      { label: 'artifact title', text: artifact.title },
      { label: 'artifact language', text: version.language },
    ];
    if (version.files) {
      for (const [path, value] of Object.entries(version.files)) {
        targets.push({ label: `source path "${path}"`, text: path });
        targets.push({ label: 'source file', text: value });
      }
    } else {
      targets.push({ label: 'source', text: version.content });
    }
    for (const comment of comments ?? []) {
      targets.push({ label: 'comment author', text: comment.author });
      targets.push({ label: 'comment body', text: comment.body });
      targets.push({ label: 'comment anchor', text: comment.anchor });
    }
    for (const dependency of dependencies) {
      targets.push({ label: 'dependency name', text: dependency.name });
      targets.push({ label: 'dependency version', text: dependency.version });
    }
    for (const filename of assetFilenames) {
      targets.push({ label: 'asset filename', text: filename });
    }
    return targets;
  }

  /**
   * Refuse credentials and signed URLs independently of SECRET_SCAN_MODE. Only rule names
   * and counts are returned or audited: matched values never reach a response or audit row.
   */
  private async rejectPortableCredentials(
    actor: Actor,
    artifactId: string,
    targets: readonly PortableScanTarget[],
  ): Promise<void> {
    const rules = new Set<string>();
    let credentialFindings = 0;
    let signedUrls = 0;
    for (const target of targets) {
      if (typeof target.text !== 'string' || target.text.length === 0) continue;
      for (const finding of scanText(target.text, target.label)) {
        credentialFindings += 1;
        rules.add(finding.rule);
      }
      for (const pattern of SIGNED_URL_PATTERNS) {
        let matches = 0;
        for (const _match of target.text.matchAll(pattern.pattern)) matches += 1;
        if (matches > 0) {
          signedUrls += matches;
          rules.add(pattern.rule);
        }
      }
    }
    const total = credentialFindings + signedUrls;
    if (total === 0) return;
    const sortedRules = [...rules].sort();
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'secret.blocked',
      artifactId,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        surface: 'portable_export',
        count: total,
        credential_findings: credentialFindings,
        signed_urls: signedUrls,
        rules: sortedRules,
        client: actor.clientName,
      },
    });
    throw unprocessable(
      'secret_detected',
      'The portable archive would contain credential-like data or signed URLs; remove them before creating a portable archive.',
      {
        count: total,
        credential_findings: credentialFindings,
        signed_urls: signedUrls,
        rules: sortedRules,
      },
    );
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
    // Dependencies are reads. An export-only credential never sees even visible pins.
    if (actor.via === 'agent' && !hasScope(actor.scopes, SCOPE.READ)) return [];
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
   * point leaves no artifact; blobs staged before the failure are deferred to safe collection
   * rather than deleted, so another concurrent import cannot lose its shared blob.
   */
  async importArtifact(actor: Actor, body: ReadableStream<Uint8Array> | null, requestSignal: AbortSignal): Promise<PortableImportResult> {
    if (!actor.userId) throw authenticationRequired();
    this.assertUnrestrictedWrite(actor);
    return this.deps.gate.run(async () => {
      const policy = await this.deps.policy.get();
      const limit = Math.min(policy.MAX_DOWNLOAD_BYTES, MAX_PORTABLE_ARCHIVE_BYTES);
      const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(120_000)]);
      const archive = await readArchiveBody(body, limit, signal);
      return this.importBytes(actor, archive);
    });
  }

  private async importBytes(actor: Actor, archive: Uint8Array): Promise<PortableImportResult> {
    const userId = actor.userId;
    if (!userId) throw authenticationRequired();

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
      userId,
      decoded: decoded.assets,
      referencedAssetIds: referencedPortableAssetIds(decoded.source),
      policy,
    });
    const slug = await this.uniqueSlug();
    const artifactId = uuid();
    const now = Date.now();
    const createdBlobs = new Set<string>();
    const staged = new Map<string, string>();
    let committed = false;

    try {
      for (const asset of assets) {
        if (staged.has(asset.sha256)) continue;
        const generation = await this.deps.repo.stageAssetBlob(asset.sha256, asset.bytes.byteLength);
        staged.set(asset.sha256, generation);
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

      const livePolicy = await this.deps.policy.get();
      if (archive.byteLength > livePolicy.MAX_DOWNLOAD_BYTES) {
        throw payloadTooLarge(
          `Portable archive is ${archive.byteLength} bytes, exceeding MAX_DOWNLOAD_BYTES (${livePolicy.MAX_DOWNLOAD_BYTES}).`,
          { limit: livePolicy.MAX_DOWNLOAD_BYTES, observed: archive.byteLength },
        );
      }
      await this.deps.repo.transaction(async (tx) => {
        await checkAssetQuota(tx, userId, assets.reduce((sum, asset) => sum + asset.bytes.byteLength, 0), livePolicy);
        await tx.confirmStagedBlobs(staged);
        await tx.insertArtifact({
          id: artifactId,
          slug,
          ownerId: userId,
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
        await appendAuditWithinTransaction(tx, {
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
      });
      committed = true;
    } finally {
      if (!committed) await this.deferStagedBlobs(createdBlobs);
    }

    return {
      slug,
      url: artifactUrl(this.deps.config.baseUrl, slug),
      version: 1,
      content_sha256: prepared.contentSha256,
    };
  }

  /** Defer blobs written by a failed import to safe collection; never delete a shared blob. */
  private async deferStagedBlobs(shas: ReadonlySet<string>): Promise<void> {
    for (const sha of shas) {
      try {
        await this.deps.assets.deferImportedBlob(sha);
      } catch (error) {
        this.deps.logger.warn('portable_import_blob_defer_failed', {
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

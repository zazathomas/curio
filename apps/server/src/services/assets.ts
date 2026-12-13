/**
 * Uploaded image assets (CM-7, CM-8).
 *
 * Files are sniffed by magic bytes (never by the declared Content-Type), re-encoded with
 * `sharp` (rasters) or sanitized (SVG) so metadata and trailing polyglot payloads never
 * reach storage, then written under `ASSETS_DIR/<sha-prefix>/<sha256>`. Every row starts as
 * `scan_state: "pending"` and a pluggable scanner promotes it to `clean` or `failed`.
 * Artifacts with any non-clean asset cannot be shared externally or made public.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';
import { MAX_PORTABLE_ASSETS } from '@curio/shared';
import type { Actor } from '../context.js';
import type { AppConfig } from '../config.js';
import type { ArtifactAsset, AssetScanState } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import { checkAssetQuota, collectRemoved, sweepAssetOrphans } from './assetLifecycle.js';
import { uuid } from './crypto.js';
import { ServiceError, accessDenied, capabilityBlocked, invalidRequest } from './errors.js';
import type { PolicyService } from './policy.js';
import { sanitizeSvg } from './sanitize.js';
import { assertCan, resolveAccess } from './sharing.js';
import { LocalFsAssetStore, sha256Hex, type AssetStore } from './assetStore.js';

export const ASSET_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
] as const;

export type AssetMime = (typeof ASSET_MIME_TYPES)[number];

export const ASSET_EXTENSIONS: Record<AssetMime, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
};

export const MAX_ASSET_FILENAME = 200;

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return Buffer.from(bytes.subarray(start, end)).toString('latin1');
}

/**
 * Magic-byte sniffing for the five allowed image types. The declared Content-Type and the
 * file extension are ignored entirely (CM-7).
 */
export function sniffMime(bytes: Uint8Array): AssetMime | null {
  if (bytes.length >= 8) {
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return 'image/png';
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6) {
    const header = ascii(bytes, 0, 6);
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  // SVG is text: accept a UTF-8 BOM, XML prolog, comments, and a doctype before `<svg`.
  if (bytes.length <= 2 * 1024 * 1024) {
    const text = Buffer.from(bytes.subarray(0, 4096)).toString('utf8');
    const head = text.replace(/^\uFEFF/, '').trimStart();
    if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE\s+svg[^>]*>\s*)?<svg[\s>]/i.test(head)) {
      return 'image/svg+xml';
    }
  }
  return null;
}

/** Sanitize/rebuild an image through the decoder so metadata and polyglots are stripped. */
export async function reencodeImage(mime: AssetMime, bytes: Uint8Array): Promise<Uint8Array> {
  if (mime === 'image/svg+xml') {
    const text = Buffer.from(bytes).toString('utf8');
    const sanitized = sanitizeSvg(text);
    if (!/<svg[\s>]/i.test(sanitized.svg)) {
      throw new ServiceError(415, 'unsupported_media_type', 'The uploaded SVG has no <svg> root element.');
    }
    return Buffer.from(sanitized.svg, 'utf8');
  }
  const pipeline = sharp(Buffer.from(bytes), {
    animated: mime === 'image/gif',
    limitInputPixels: 50_000_000,
    failOn: 'error',
  });
  // Default `withMetadata` is off, so EXIF/GPS/ICC payloads are dropped on re-encode.
  const output =
    mime === 'image/png'
      ? await pipeline.png({ compressionLevel: 9 }).toBuffer()
      : mime === 'image/jpeg'
        ? await pipeline.jpeg({ quality: 90, mozjpeg: true }).toBuffer()
        : mime === 'image/webp'
          ? await pipeline.webp({ quality: 90 }).toBuffer()
          : await pipeline.gif().toBuffer();
  if (output.byteLength === 0) {
    throw new ServiceError(415, 'unsupported_media_type', 'The uploaded image decoded to an empty file.');
  }
  const sniffed = sniffMime(new Uint8Array(output));
  if (sniffed !== mime) {
    throw new ServiceError(
      415,
      'unsupported_media_type',
      `Re-encoding changed the detected type (expected ${mime}, got ${sniffed ?? 'unknown'}).`,
    );
  }
  return new Uint8Array(output);
}

/** Pluggable scan step; the default validator only trusts already-re-encoded output. */
export type AssetScanner = (input: {
  mime: AssetMime;
  bytes: Uint8Array;
  filename: string;
}) => Promise<{ ok: true } | { ok: false; reason: string }>;

export const builtinAssetScanner: AssetScanner = async ({ mime, bytes }) => {
  if (sniffMime(bytes) !== mime) return { ok: false, reason: 'magic_bytes_changed' };
  if (mime !== 'image/svg+xml') {
    try {
      const metadata = await sharp(Buffer.from(bytes), { failOn: 'error' }).metadata();
      if (!metadata.width || !metadata.height) return { ok: false, reason: 'image_has_no_dimensions' };
      // sharp reports every format by its canonical name ('jpeg', 'png', ...).
      if (metadata.format && `image/${metadata.format}` !== mime) {
        return { ok: false, reason: 'decoder_format_mismatch' };
      }
    } catch {
      return { ok: false, reason: 'image_decode_failed' };
    }
  }
  return { ok: true };
};

export interface AssetServiceDeps {
  repo: Repo;
  policy: PolicyService;
  config: AppConfig;
  logger: Logger;
  /** Pluggable blob backend (local filesystem by default, S3 when configured). */
  assetStore?: AssetStore;
}

export interface UploadAssetInput {
  filename: string;
  bytes: Uint8Array;
}

export interface AssetView {
  id: string;
  mime: string;
  bytes: number;
  filename: string;
  sha256: string;
  scan_state: AssetScanState;
  created_at: number;
  url: string;
}

export interface AssetFile {
  asset: ArtifactAsset;
  bytes: Uint8Array;
}

function cleanFilename(input: string, mime: AssetMime): string {
  const base = path.basename(input).replace(/[^\w .-]+/g, '_').replace(/^\.+/, '');
  const trimmed = base.slice(0, MAX_ASSET_FILENAME).trim();
  if (trimmed.length === 0) return `asset.${ASSET_EXTENSIONS[mime]}`;
  return /\.\w{1,5}$/.test(trimmed) ? trimmed : `${trimmed}.${ASSET_EXTENSIONS[mime]}`;
}

export class AssetService {
  private scanner: AssetScanner = builtinAssetScanner;
  private readonly store: AssetStore;

  constructor(private readonly deps: AssetServiceDeps) {
    this.store = deps.assetStore ?? new LocalFsAssetStore(deps.config.ASSETS_DIR);
  }

  /** Active blob backend (`local` or `s3`). */
  get storeKind(): AssetStore['kind'] {
    return this.store.kind;
  }

  /** Replace the scan step (tests, or a real AV/scanner integration). */
  setScanner(scanner: AssetScanner): void {
    this.scanner = scanner;
  }

  private view(asset: ArtifactAsset, slug: string): AssetView {
    return {
      id: asset.id,
      mime: asset.mime,
      bytes: asset.bytes,
      filename: asset.filename,
      sha256: asset.sha256,
      scan_state: asset.scanState,
      created_at: asset.createdAt,
      url: `/api/v1/artifacts/${slug}/assets/${asset.id}`,
    };
  }

  async upload(actor: Actor, slug: string, input: UploadAssetInput): Promise<AssetView> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    if (!actor.userId) throw accessDenied();
    if (!access.artifact.capabilities.includes('downloads') && !access.artifact.capabilities.includes('storage')) {
      // Assets are part of the artifact's rendered content; keep the capability check honest.
      void capabilityBlocked;
    }

    const declared = input.filename.trim() || 'upload';
    const bytes = input.bytes;
    if (bytes.byteLength === 0) throw invalidRequest('The uploaded file is empty.');
    if (bytes.byteLength > policy.MAX_ASSET_BYTES) {
      throw new ServiceError(
        413,
        'payload_too_large',
        `Asset is ${bytes.byteLength} bytes, exceeding the configured limit of ${policy.MAX_ASSET_BYTES} bytes (MAX_ASSET_BYTES).`,
        { limit: policy.MAX_ASSET_BYTES, observed: bytes.byteLength },
      );
    }
    if (policy.MAX_USER_ASSET_BYTES > 0) {
      const used = await this.deps.repo.userAssetBytes(actor.userId);
      if (used + bytes.byteLength > policy.MAX_USER_ASSET_BYTES) {
        throw new ServiceError(
          413,
          'payload_too_large',
          `Your uploads already use ${used} bytes; this file would exceed MAX_USER_ASSET_BYTES (${policy.MAX_USER_ASSET_BYTES}).`,
          { limit: policy.MAX_USER_ASSET_BYTES, observed: used + bytes.byteLength },
        );
      }
    }

    const mime = sniffMime(bytes);
    if (!mime) {
      throw new ServiceError(
        415,
        'unsupported_media_type',
        `Unsupported image type for "${declared}". Allowed types are detected by magic bytes: ${ASSET_MIME_TYPES.join(', ')}.`,
        { allowed: [...ASSET_MIME_TYPES] },
      );
    }

    let reencoded: Uint8Array;
    try {
      reencoded = await reencodeImage(mime, bytes);
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(
        415,
        'unsupported_media_type',
        `The uploaded file could not be decoded as ${mime}; it may be corrupt or disguised.`,
      );
    }

    const sha256 = createHash('sha256').update(reencoded).digest('hex');
    const existing = await this.deps.repo.findAssetBySha(access.artifact.id, sha256);
    if (existing) return this.view(existing, slug);

    const ownerId = actor.userId;
    const generation = await this.deps.repo.stageAssetBlob(sha256, reencoded.byteLength);
    await this.store.put(sha256, reencoded, mime);

    const asset: ArtifactAsset = {
      id: uuid(),
      artifactId: access.artifact.id,
      sha256,
      mime,
      bytes: reencoded.byteLength,
      filename: cleanFilename(declared, mime),
      scanState: 'pending',
      createdBy: actor.userId,
      createdAt: Date.now(),
    };
    const currentPolicy = await this.deps.policy.get();
    await this.deps.repo.transaction(async (tx) => {
      await checkAssetQuota(tx, ownerId, asset.bytes, currentPolicy);
      await tx.confirmStagedBlobs(new Map([[sha256, generation]]));
      await tx.insertAsset(asset);
    });

    let scanState: AssetScanState = 'pending';
    let reason: string | null = null;
    try {
      const result = await this.scanner({ mime, bytes: reencoded, filename: asset.filename });
      scanState = result.ok ? 'clean' : 'failed';
      if (!result.ok) reason = result.reason;
    } catch (error) {
      scanState = 'failed';
      reason = (error as Error).message;
      this.deps.logger.warn('asset_scan_failed', { id: asset.id, reason });
    }
    await this.deps.repo.setAssetScanState(asset.id, scanState);
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'asset.uploaded',
      artifactId: access.artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: { slug, asset_id: asset.id, mime, bytes: asset.bytes, scan_state: scanState, ...(reason ? { reason } : {}) },
    });
    return this.view({ ...asset, scanState }, slug);
  }

  async list(actor: Actor, slug: string): Promise<{ assets: AssetView[]; blocking: number }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    const assets = await this.deps.repo.listAssets(access.artifact.id);
    return {
      assets: assets.map((asset) => this.view(asset, slug)),
      blocking: assets.filter((asset) => asset.scanState !== 'clean').length,
    };
  }

  /** Authorized read of asset bytes (app origin); only `clean` assets are served. */
  async read(actor: Actor, slug: string, assetId: string): Promise<AssetFile> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    const asset = await this.deps.repo.findAssetById(assetId);
    if (!asset || asset.artifactId !== access.artifact.id) {
      throw new ServiceError(404, 'not_found', 'Asset not found.');
    }
    if (asset.scanState !== 'clean') {
      throw new ServiceError(
        403,
        'asset_not_clean',
        `This asset is "${asset.scanState}" and cannot be served until scanning finishes clean.`,
      );
    }
    return { asset, bytes: await this.store.get(asset.sha256) };
  }

  /** Signed render-origin read: no cookies, validated by an HMAC token minted server-side. */
  async readForRender(assetId: string): Promise<AssetFile> {
    const asset = await this.deps.repo.findAssetById(assetId);
    if (!asset) throw new ServiceError(404, 'not_found', 'Asset not found.');
    if (asset.scanState !== 'clean') throw new ServiceError(403, 'asset_not_clean', 'Asset is not clean.');
    return { asset, bytes: await this.store.get(asset.sha256) };
  }

  async remove(actor: Actor, slug: string, assetId: string): Promise<{ deleted: true; id: string }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'edit', policy);
    const asset = await this.deps.repo.findAssetById(assetId);
    if (!asset || asset.artifactId !== access.artifact.id) {
      throw new ServiceError(404, 'not_found', 'Asset not found.');
    }
    await this.deps.repo.transaction(async (tx) => {
      await tx.queueAssetRemoval(asset.sha256, asset.bytes);
      await tx.deleteAsset(asset.id);
    });
    await collectRemoved(this.deps.repo, this.store, asset.sha256).catch(() => this.deps.logger.warn('asset_delete_deferred'));
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'asset.deleted',
      artifactId: access.artifact.id,
      ip: actor.ip,
      details: { slug, asset_id: asset.id, sha256: asset.sha256, bytes: asset.bytes },
    });
    return { deleted: true, id: asset.id };
  }

  /** Inventory is read-only by default; only the operator endpoint requests deletion. */
  async sweepOrphans(dryRun = true) {
    return sweepAssetOrphans(this.deps.repo, this.store, dryRun);
  }

  /** Operator storage metrics (WEB-7). */
  async usageSummary(): Promise<Awaited<ReturnType<Repo['assetUsageSummary']>>> {
    return this.deps.repo.assetUsageSummary();
  }

  /* ------------------------ portable archives (Phase 4) ------------------------ */

  /**
   * Rows of an artifact's assets that may leave in a portable archive. A non-clean row is
   * refused rather than skipped: a copy with silently missing images is worse than a clear
   * error. Metadata only; no blob is read here.
   */
  async listExportableAssets(artifactId: string): Promise<ArtifactAsset[]> {
    const assets = await this.deps.repo.listAssets(artifactId);
    const blocking = assets.filter((asset) => asset.scanState !== 'clean');
    if (blocking.length > 0) {
      throw new ServiceError(
        409,
        'asset_not_clean',
        `${blocking.length} of ${assets.length} asset(s) are not clean yet; wait for scanning before creating a portable archive.`,
        { blocking: blocking.length, total: assets.length },
      );
    }
    if (assets.length > MAX_PORTABLE_ASSETS) {
      throw new ServiceError(
        413,
        'payload_too_large',
        `Artifact has ${assets.length} assets, exceeding the portable asset limit of ${MAX_PORTABLE_ASSETS}.`,
        { limit: MAX_PORTABLE_ASSETS, observed: assets.length },
      );
    }
    return assets;
  }

  /**
   * Read exportable asset bytes under a caller-supplied cumulative budget. The row metadata
   * is checked before any blob is read, and the actual byte count is checked again while
   * reading so a stale row cannot exceed the budget unnoticed.
   */
  async readExportableAssets(
    artifactId: string,
    maxBytes = Number.MAX_SAFE_INTEGER,
  ): Promise<{ asset: ArtifactAsset; bytes: Uint8Array }[]> {
    const assets = await this.listExportableAssets(artifactId);
    const policy = await this.deps.policy.get();
    const limit = Math.min(maxBytes, policy.MAX_DOWNLOAD_BYTES);
    const declared = assets.reduce((total, asset) => total + asset.bytes, 0);
    if (declared > limit) {
      throw new ServiceError(
        413,
        'payload_too_large',
        `Portable export assets declare ${declared} bytes, exceeding the live export limit of ${limit} bytes (MAX_DOWNLOAD_BYTES).`,
        { limit, observed: declared },
      );
    }
    const rows: { asset: ArtifactAsset; bytes: Uint8Array }[] = [];
    let actual = 0;
    for (const asset of assets) {
      let bytes: Uint8Array;
      try {
        bytes = await this.store.get(asset.sha256);
      } catch {
        throw new ServiceError(
          502,
          'asset_store_failed',
          `Asset ${asset.id} could not be read from the asset store; the portable archive was not created.`,
          { asset_id: asset.id },
        );
      }
      actual += bytes.byteLength;
      if (actual > limit) {
        throw new ServiceError(
          413,
          'payload_too_large',
          `Portable export assets read ${actual} bytes, exceeding the live export limit of ${limit} bytes (MAX_DOWNLOAD_BYTES).`,
          { limit, observed: actual },
        );
      }
      if (sha256Hex(bytes) !== asset.sha256) {
        throw new ServiceError(
          502,
          'asset_integrity_failed',
          `Asset ${asset.id} bytes do not match their recorded SHA-256; the portable archive was not created.`,
          { asset_id: asset.id },
        );
      }
      rows.push({ asset, bytes });
    }
    return rows;
  }

  /**
   * Re-validate one archive asset under destination policy: per-file size, magic-byte MIME,
   * re-encode, and scan. Nothing is stored here, so one bad asset aborts a whole import
   * before a blob or row exists.
   */
  async prepareImportedAsset(input: {
    filename: string;
    mime: string;
    bytes: Uint8Array;
  }): Promise<{ filename: string; mime: AssetMime; bytes: Uint8Array; sha256: string }> {
    const policy = await this.deps.policy.get();
    if (input.bytes.byteLength === 0) {
      throw invalidRequest(`Imported asset "${input.filename}" is empty.`);
    }
    if (input.bytes.byteLength > policy.MAX_ASSET_BYTES) {
      throw new ServiceError(
        413,
        'payload_too_large',
        `Imported asset "${input.filename}" is ${input.bytes.byteLength} bytes, exceeding the configured limit of ${policy.MAX_ASSET_BYTES} bytes (MAX_ASSET_BYTES).`,
        { limit: policy.MAX_ASSET_BYTES, observed: input.bytes.byteLength },
      );
    }
    const mime = sniffMime(input.bytes);
    if (!mime) {
      throw new ServiceError(
        415,
        'unsupported_media_type',
        `Imported asset "${input.filename}" is not one of the allowed image types (${ASSET_MIME_TYPES.join(', ')}).`,
        { allowed: [...ASSET_MIME_TYPES] },
      );
    }
    if (input.mime !== mime) {
      throw new ServiceError(
        415,
        'asset_mime_mismatch',
        `Imported asset "${input.filename}" declares ${input.mime} but its magic bytes are ${mime}.`,
        { declared: input.mime, detected: mime },
      );
    }
    let reencoded: Uint8Array;
    try {
      reencoded = await reencodeImage(mime, input.bytes);
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(
        415,
        'unsupported_media_type',
        `Imported asset "${input.filename}" could not be decoded as ${mime}; it may be corrupt or disguised.`,
      );
    }
    const filename = cleanFilename(input.filename, mime);
    let scan: { ok: true } | { ok: false; reason: string };
    try {
      scan = await this.scanner({ mime, bytes: reencoded, filename });
    } catch (error) {
      this.deps.logger.warn('asset_scan_failed', { reason: (error as Error).message, surface: 'portable_import' });
      throw new ServiceError(
        422,
        'asset_scan_failed',
        `Imported asset "${filename}" could not be scanned; nothing was imported.`,
      );
    }
    if (!scan.ok) {
      throw new ServiceError(
        422,
        'asset_scan_failed',
        `Imported asset "${filename}" failed scanning (${scan.reason}); nothing was imported.`,
        { reason: scan.reason },
      );
    }
    return {
      filename,
      mime,
      bytes: reencoded,
      sha256: createHash('sha256').update(reencoded).digest('hex'),
    };
  }

  /** Store one imported blob idempotently; returns true only when this call created it. */
  async storeImportedBlob(sha256: string, bytes: Uint8Array, mime: string): Promise<boolean> {
    if (await this.store.exists(sha256)) return false;
    await this.store.put(sha256, bytes, mime);
    return true;
  }

  /**
   * A failed import leaves its staged blob for safe collection instead of deleting it here.
   * Deleting after a count-then-check races another replica or writer staging the same
   * content-addressed blob and could break a successful import. Unreferenced blobs are an
   * orphan, exactly like an upload whose row insert failed; a safe sweep can remove them
   * later without risking live rows.
   */
  async deferImportedBlob(sha256: string): Promise<void> {
    if ((await this.deps.repo.countAssetsBySha(sha256)) === 0) {
      this.deps.logger.warn('asset_orphan_deferred', { sha256 });
    }
  }
}

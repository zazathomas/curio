/**
 * Uploaded assets inside portable archives (Phase 4).
 *
 * Portable v1 carries only an artifact's `clean` image bytes. Export uses the original asset
 * id as the archive-relative name prefix, so an imported copy can keep the same id and the
 * source's existing `/api/v1/artifacts/<slug>/assets/<id>` references still resolve through
 * the render pipeline (which signs by id, never by slug). Import re-sniffs, re-encodes and
 * scans every byte again under the destination policy; an archive is never trusted to carry
 * already-safe blobs.
 */

import { MAX_PORTABLE_ARCHIVE_BYTES } from '@curio/shared';
import type { Repo } from '../db/repo.js';
import type { ArtifactAsset } from '../db/types.js';
import { uuid } from './crypto.js';
import { ServiceError, unprocessable } from './errors.js';
import type { PolicyValues } from './policy.js';
import type { AssetMime, AssetService } from './assets.js';
import type { PortableBinaryAsset, PortableDecodedAsset } from './portableArchive.js';

/** Separates the preserved asset id from the original filename inside an archive entry. */
const ASSET_NAME_SEPARATOR = '__';
const ASSET_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNSUPPORTED_NAME_CHARS = /[^A-Za-z0-9._@+~-]+/g;
const MAX_PORTABLE_FILENAME = 120;

/** Make an original filename safe for a portable entry name (already a basename in storage). */
function portableFilename(input: string): string {
  const base = input
    .replace(/^.*[/\\]/, '')
    .replace(UNSUPPORTED_NAME_CHARS, '_')
    .replace(/^\.+/, '')
    .slice(0, MAX_PORTABLE_FILENAME);
  return base.length > 0 ? base : 'asset';
}

/**
 * Portable archive entry name for one stored asset: `<asset id>__<safe filename>`.
 * The id is opaque and survives round trips so local render references keep resolving.
 */
export function portableAssetName(asset: Pick<ArtifactAsset, 'id' | 'filename'>): string {
  return `${asset.id}${ASSET_NAME_SEPARATOR}${portableFilename(asset.filename)}`;
}

/** Split an archive asset name back into its (optional) preserved id and displayed filename. */
export function parsePortableAssetName(name: string): { assetId: string | null; filename: string } {
  const separator = name.indexOf(ASSET_NAME_SEPARATOR);
  if (separator > 0) {
    const candidate = name.slice(0, separator);
    if (ASSET_ID_RE.test(candidate)) {
      const filename = name.slice(separator + ASSET_NAME_SEPARATOR.length);
      return { assetId: candidate, filename: filename.length > 0 ? filename : 'asset' };
    }
  }
  return { assetId: null, filename: name };
}

/**
 * Read every asset of an artifact for export. A non-clean or unreadable asset fails the whole
 * export: silently omitting it would produce a copy whose images are missing.
 */
export async function loadPortableAssets(
  assets: AssetService,
  artifactId: string,
): Promise<PortableBinaryAsset[]> {
  const rows = await assets.readExportableAssets(artifactId);
  return rows.map(({ asset, bytes }) => ({
    name: portableAssetName(asset),
    mime: asset.mime,
    bytes,
  }));
}

export interface PreparedPortableAsset {
  /** Preserved source id when it is free, otherwise a fresh id. */
  id: string;
  filename: string;
  mime: AssetMime;
  bytes: Uint8Array;
  sha256: string;
}

export interface PreparePortableAssetsInput {
  assets: AssetService;
  repo: Repo;
  userId: string;
  decoded: readonly PortableDecodedAsset[];
  policy: PolicyValues;
}

/**
 * Validate every archive asset under the destination policy before anything is written:
 * magic-byte MIME, re-encode, scan, per-file size, quota, and id reuse. The whole set is
 * prepared up front so one bad asset aborts the import before any blob or row exists.
 */
export async function preparePortableImportAssets(
  input: PreparePortableAssetsInput,
): Promise<PreparedPortableAsset[]> {
  if (input.decoded.length === 0) return [];
  const used = input.policy.MAX_USER_ASSET_BYTES > 0
    ? await input.repo.userAssetBytes(input.userId)
    : 0;
  let total = 0;
  const ids = new Set<string>();
  const prepared: PreparedPortableAsset[] = [];

  for (const asset of input.decoded) {
    const parsed = parsePortableAssetName(asset.name);
    const clean = await input.assets.prepareImportedAsset({
      filename: parsed.filename,
      mime: asset.mime,
      bytes: asset.bytes,
    });
    total += clean.bytes.byteLength;
    if (total > MAX_PORTABLE_ARCHIVE_BYTES) {
      throw new ServiceError(
        413,
        'payload_too_large',
        `Imported assets total ${total} bytes, exceeding the portable archive limit of ${MAX_PORTABLE_ARCHIVE_BYTES} bytes.`,
        { limit: MAX_PORTABLE_ARCHIVE_BYTES, observed: total },
      );
    }
    if (input.policy.MAX_USER_ASSET_BYTES > 0 && used + total > input.policy.MAX_USER_ASSET_BYTES) {
      throw new ServiceError(
        413,
        'payload_too_large',
        `Your uploads already use ${used} bytes; this import would exceed MAX_USER_ASSET_BYTES (${input.policy.MAX_USER_ASSET_BYTES}).`,
        { limit: input.policy.MAX_USER_ASSET_BYTES, observed: used + total },
      );
    }

    if (parsed.assetId && ids.has(parsed.assetId)) {
      throw unprocessable(
        'archive_ambiguous',
        `Portable archive repeats asset id "${parsed.assetId}"; import refuses to guess which row it belongs to.`,
        { asset_id: parsed.assetId },
      );
    }
    // Reuse the source id only on a clean destination. A collision gets a new row id; the
    // artifact and blob stay independent of the source while the bytes are still local.
    const id =
      parsed.assetId && !(await input.repo.findAssetById(parsed.assetId))
        ? parsed.assetId
        : uuid();
    ids.add(id);
    prepared.push({
      id,
      filename: clean.filename,
      mime: clean.mime,
      bytes: clean.bytes,
      sha256: clean.sha256,
    });
  }
  return prepared;
}

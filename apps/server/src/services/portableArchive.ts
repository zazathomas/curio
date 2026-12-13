/**
 * Bounded portable archive codec (Phase 4 portable v1).
 *
 * The reader is intentionally paranoid: it never inflates, never extracts to disk, and
 * validates the zip layout (signatures, flags, methods, names, offsets, sizes, CRCs),
 * the strict manifest schema, the exact inventory, UTF-8 source text, the portable source
 * digest, Curio's canonical `content_sha256`, and every entry hash before returning a single
 * byte to the caller.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  MAX_PORTABLE_ARCHIVE_BYTES,
  MAX_PORTABLE_ARCHIVE_ENTRIES,
  MAX_PORTABLE_ARCHIVE_RECORDS,
  MAX_PORTABLE_ASSETS,
  MAX_PORTABLE_MANIFEST_BYTES,
  MAX_PORTABLE_SOURCE_FILES,
  PORTABLE_ARCHIVE_FORMAT,
  PORTABLE_ARCHIVE_VERSION,
  PORTABLE_ASSET_PREFIX,
  PORTABLE_COMMENTS_PATH,
  PORTABLE_HISTORY_PATH,
  PORTABLE_MANIFEST_PATH,
  PORTABLE_SINGLE_SOURCE_PATH,
  PORTABLE_SOURCE_PREFIX,
  portableArchiveOptionsSchema,
  portableCommentsFileSchema,
  portableEntryNameKey,
  portableHistoryFileSchema,
  portableManifestSchema,
  validateBundle,
  validateBundlePath,
  validatePortableEntryName,
  type PortableArchiveOptions,
  type PortableCommentRecord,
  type PortableDependency,
  type PortableHistoryRecord,
  type PortableManifest,
} from '@curio/shared';
import { contentSha256 as curioContentSha256 } from './artifacts.js';

export type PortableArchiveErrorCode =
  | 'invalid_input'
  | 'archive_too_large'
  | 'archive_malformed'
  | 'archive_unsupported'
  | 'archive_path_invalid'
  | 'archive_ambiguous'
  | 'archive_encoding_invalid'
  | 'archive_crc_mismatch'
  | 'archive_inventory_mismatch'
  | 'archive_digest_mismatch'
  | 'manifest_invalid'
  | 'source_invalid'
  | 'history_invalid'
  | 'comments_invalid';

export class PortableArchiveError extends Error {
  constructor(
    readonly code: PortableArchiveErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PortableArchiveError';
  }
}

export interface PortableBinaryAsset {
  /** Original artifact-relative asset name (validated like a bundle path). */
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export type PortableSourceInput =
  | { kind: 'single'; content: string }
  | { kind: 'bundle'; files: Record<string, string> };

export interface CreatePortableArchiveInput {
  title: string;
  type: string;
  language?: string | null;
  source: PortableSourceInput;
  assets?: PortableBinaryAsset[];
  /** Dependency pins are inert metadata: never resolved, installed, or executed. */
  dependencies?: PortableDependency[];
  /** Only included when `options.include_history` is true. */
  history?: PortableHistoryRecord[];
  /** Only included when `options.include_comments` is true. */
  comments?: PortableCommentRecord[];
  options?: Partial<PortableArchiveOptions>;
  created_at?: number;
}

export interface PortableArchiveBuild {
  bytes: Uint8Array;
  manifest: PortableManifest;
}

export type PortableDecodedSource =
  | {
      kind: 'single';
      mime: string;
      digest: string;
      content: string;
      bytes: Uint8Array;
    }
  | {
      kind: 'bundle';
      mime: string;
      digest: string;
      files: Record<string, string>;
      fileBytes: Record<string, Uint8Array>;
    };

export interface PortableDecodedAsset {
  name: string;
  mime: string;
  sha256: string;
  bytes: Uint8Array;
}

export interface PortableDecodedArchive {
  manifest: PortableManifest;
  source: PortableDecodedSource;
  assets: PortableDecodedAsset[];
  dependencies: PortableDependency[];
  history: PortableHistoryRecord[] | null;
  comments: PortableCommentRecord[] | null;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

function hasUtf8Bom(bytes: Uint8Array): boolean {
  return bytes[0] === UTF8_BOM[0] && bytes[1] === UTF8_BOM[1] && bytes[2] === UTF8_BOM[2];
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Canonical digest of the current source. Bundle path names participate so renaming a
 * file changes the digest even when all bytes stay the same.
 */
export function canonicalPortableSourceDigest(
  kind: 'single' | 'bundle',
  files: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
): string {
  const hash = createHash('sha256');
  hash.update('curio.portable.source.v1\0');
  hash.update(kind);
  hash.update('\0');
  if (kind === 'single') {
    const only = files[0];
    if (!only) throw new Error('A single source digest requires exactly one file.');
    hash.update(String(only.bytes.byteLength));
    hash.update(':');
    hash.update(only.bytes);
    return hash.digest('hex');
  }
  const sorted = [...files].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  for (const file of sorted) {
    hash.update(String(file.path.length));
    hash.update(':');
    hash.update(file.path);
    hash.update(String(file.bytes.byteLength));
    hash.update(':');
    hash.update(file.bytes);
  }
  return hash.digest('hex');
}

function encodeSourceText(value: string, label: string): Uint8Array {
  if (typeof value !== 'string') {
    throw new PortableArchiveError('source_invalid', `${label} must be a string.`);
  }
  if (value.includes('\0')) {
    throw new PortableArchiveError('source_invalid', `${label} must not contain NUL bytes.`);
  }
  const bytes = utf8Encoder.encode(value);
  let roundTrip: string;
  try {
    roundTrip = utf8Decoder.decode(bytes);
  } catch {
    throw new PortableArchiveError('source_invalid', `${label} is not valid UTF-8.`);
  }
  if (roundTrip !== value) {
    throw new PortableArchiveError('source_invalid', `${label} contains invalid Unicode.`);
  }
  return bytes;
}

function decodeUtf8(bytes: Uint8Array, label: string): string {
  if (hasUtf8Bom(bytes)) {
    throw new PortableArchiveError(
      'archive_encoding_invalid',
      `${label} must not start with a UTF-8 BOM.`,
    );
  }
  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    throw new PortableArchiveError('archive_encoding_invalid', `${label} is not valid UTF-8.`);
  }
  if (text.includes('\0')) {
    throw new PortableArchiveError('archive_encoding_invalid', `${label} contains a NUL byte.`);
  }
  return text;
}

function parseJson<T>(
  schema: z.ZodType<T>,
  bytes: Uint8Array,
  label: string,
  invalidCode: PortableArchiveErrorCode,
): T {
  let value: unknown;
  try {
    value = JSON.parse(decodeUtf8(bytes, label));
  } catch (error) {
    if (error instanceof PortableArchiveError) throw error;
    throw new PortableArchiveError(invalidCode, `${label} is not valid JSON.`);
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue && issue.path.length > 0 ? ` at ${issue.path.join('.')}` : '';
    throw new PortableArchiveError(
      invalidCode,
      `${label} is invalid${where}: ${issue?.message ?? 'schema validation failed'}.`,
      { issues: result.error.issues.slice(0, 5) },
    );
  }
  return result.data;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipInputEntry {
  name: string;
  bytes: Uint8Array;
}

function writeU16(buffer: Buffer, offset: number, value: number): void {
  buffer.writeUInt16LE(value, offset);
}

function writeU32(buffer: Buffer, offset: number, value: number): void {
  buffer.writeUInt32LE(value, offset);
}

const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_VERSION_NEEDED = 20;
const ZIP_VERSION_MADE_BY = 0x0314;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_DOS_DATE_1980 = 0x0021;
/** Unix regular-file mode 0644 in the high central-directory attribute bits. */
const ZIP_EXTERNAL_ATTR_REGULAR = (0o100644 << 16) >>> 0;

function writePortableZip(entries: readonly ZipInputEntry[]): Uint8Array {
  if (entries.length === 0 || entries.length > MAX_PORTABLE_ARCHIVE_ENTRIES) {
    throw new PortableArchiveError(
      'archive_too_large',
      `Portable archive has ${entries.length} entries; the limit is ${MAX_PORTABLE_ARCHIVE_ENTRIES}.`,
      { limit: MAX_PORTABLE_ARCHIVE_ENTRIES, observed: entries.length },
    );
  }
  const seen = new Map<string, string>();
  const prepared = entries.map((entry) => {
    const path = validatePortableEntryName(entry.name);
    if (!path.ok) {
      throw new PortableArchiveError('archive_path_invalid', path.message, { path: entry.name });
    }
    const key = portableEntryNameKey(entry.name);
    const previous = seen.get(key);
    if (previous !== undefined) {
      throw new PortableArchiveError(
        'archive_ambiguous',
        `Archive path "${entry.name}" collides with "${previous}" under case/Unicode normalization.`,
        { path: entry.name, collides_with: previous },
      );
    }
    seen.set(key, entry.name);
    const nameBytes = utf8Encoder.encode(entry.name);
    const bytes = Buffer.from(entry.bytes);
    return { ...entry, nameBytes, data: bytes, crc: crc32(bytes) };
  });

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of prepared) {
    if (entry.data.byteLength > 0xffffffff - offset - 30 - entry.nameBytes.byteLength) {
      throw new PortableArchiveError(
        'archive_too_large',
        'Portable archive exceeds the 32-bit ZIP profile.',
      );
    }
    const local = Buffer.alloc(30 + entry.nameBytes.byteLength);
    writeU32(local, 0, ZIP_LOCAL_SIGNATURE);
    writeU16(local, 4, ZIP_VERSION_NEEDED);
    writeU16(local, 6, ZIP_FLAG_UTF8);
    writeU16(local, 8, 0);
    writeU16(local, 10, 0);
    writeU16(local, 12, ZIP_DOS_DATE_1980);
    writeU32(local, 14, entry.crc);
    writeU32(local, 18, entry.data.byteLength);
    writeU32(local, 22, entry.data.byteLength);
    writeU16(local, 26, entry.nameBytes.byteLength);
    writeU16(local, 28, 0);
    entry.nameBytes.forEach((byte, index) => {
      local[30 + index] = byte;
    });
    locals.push(local, entry.data);

    const central = Buffer.alloc(46 + entry.nameBytes.byteLength);
    writeU32(central, 0, ZIP_CENTRAL_SIGNATURE);
    writeU16(central, 4, ZIP_VERSION_MADE_BY);
    writeU16(central, 6, ZIP_VERSION_NEEDED);
    writeU16(central, 8, ZIP_FLAG_UTF8);
    writeU16(central, 10, 0);
    writeU16(central, 12, 0);
    writeU16(central, 14, ZIP_DOS_DATE_1980);
    writeU32(central, 16, entry.crc);
    writeU32(central, 20, entry.data.byteLength);
    writeU32(central, 24, entry.data.byteLength);
    writeU16(central, 28, entry.nameBytes.byteLength);
    writeU16(central, 30, 0);
    writeU16(central, 32, 0);
    writeU16(central, 34, 0);
    writeU16(central, 36, 0);
    writeU32(central, 38, ZIP_EXTERNAL_ATTR_REGULAR);
    writeU32(central, 42, offset);
    entry.nameBytes.forEach((byte, index) => {
      central[46 + index] = byte;
    });
    centrals.push(central);

    offset += local.byteLength + entry.data.byteLength;
  }

  const centralOffset = offset;
  const centralSize = centrals.reduce((total, buffer) => total + buffer.byteLength, 0);
  const totalSize = centralOffset + centralSize + 22;
  if (totalSize > MAX_PORTABLE_ARCHIVE_BYTES) {
    throw new PortableArchiveError(
      'archive_too_large',
      `Portable archive is ${totalSize} bytes, exceeding the ${MAX_PORTABLE_ARCHIVE_BYTES}-byte limit.`,
      { limit: MAX_PORTABLE_ARCHIVE_BYTES, observed: totalSize },
    );
  }

  const eocd = Buffer.alloc(22);
  writeU32(eocd, 0, ZIP_EOCD_SIGNATURE);
  writeU16(eocd, 4, 0);
  writeU16(eocd, 6, 0);
  writeU16(eocd, 8, prepared.length);
  writeU16(eocd, 10, prepared.length);
  writeU32(eocd, 12, centralSize);
  writeU32(eocd, 16, centralOffset);
  writeU16(eocd, 20, 0);

  return new Uint8Array(Buffer.concat([...locals, ...centrals, eocd]));
}

interface CentralEntry {
  name: string;
  nameBytes: Uint8Array;
  flags: number;
  crc: number;
  size: number;
  localOffset: number;
}

interface ParsedZipEntry {
  name: string;
  bytes: Uint8Array;
}

function requireRange(view: DataView, offset: number, length: number, label: string): void {
  if (
    !Number.isInteger(offset) ||
    !Number.isInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > view.byteLength
  ) {
    throw new PortableArchiveError(
      'archive_malformed',
      `Portable archive is truncated while reading ${label}.`,
    );
  }
}

function readU16(view: DataView, offset: number, label: string): number {
  requireRange(view, offset, 2, label);
  return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number, label: string): number {
  requireRange(view, offset, 4, label);
  return view.getUint32(offset, true);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** Decode source text and prove the bytes round-trip exactly (catches decoder BOM stripping). */
function decodeSourceUtf8(bytes: Uint8Array, label: string): string {
  const text = decodeUtf8(bytes, label);
  if (!sameBytes(utf8Encoder.encode(text), bytes)) {
    throw new PortableArchiveError(
      'archive_encoding_invalid',
      `${label} does not round-trip through UTF-8; refusing digest-verified text that decodes differently.`,
    );
  }
  return text;
}

function parsePortableZip(bytes: Uint8Array): Map<string, ParsedZipEntry> {
  if (bytes.byteLength > MAX_PORTABLE_ARCHIVE_BYTES) {
    throw new PortableArchiveError(
      'archive_too_large',
      `Portable archive is ${bytes.byteLength} bytes, exceeding the ${MAX_PORTABLE_ARCHIVE_BYTES}-byte wire limit.`,
      { limit: MAX_PORTABLE_ARCHIVE_BYTES, observed: bytes.byteLength },
    );
  }
  if (bytes.byteLength < 22) {
    throw new PortableArchiveError('archive_malformed', 'Portable archive is too short to be a zip file.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = bytes.byteLength - 22;
  if (readU32(view, eocdOffset, 'end of central directory') !== ZIP_EOCD_SIGNATURE) {
    throw new PortableArchiveError(
      'archive_unsupported',
      'Portable archive has no terminal central directory (zip comments, prepended data, and multi-disk archives are not supported).',
    );
  }
  if (readU16(view, eocdOffset + 20, 'end of central directory') !== 0) {
    throw new PortableArchiveError('archive_unsupported', 'Portable archive zip comments are not supported.');
  }
  const diskNumber = readU16(view, eocdOffset + 4, 'end of central directory');
  const centralDisk = readU16(view, eocdOffset + 6, 'end of central directory');
  const entriesOnDisk = readU16(view, eocdOffset + 8, 'end of central directory');
  const entryCount = readU16(view, eocdOffset + 10, 'end of central directory');
  const centralSize = readU32(view, eocdOffset + 12, 'end of central directory');
  const centralOffset = readU32(view, eocdOffset + 16, 'end of central directory');

  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
    throw new PortableArchiveError('archive_unsupported', 'Multi-disk portable archives are not supported.');
  }
  if (entryCount === 0) {
    throw new PortableArchiveError('archive_malformed', 'Portable archive contains no entries.');
  }
  if (entryCount > MAX_PORTABLE_ARCHIVE_ENTRIES) {
    throw new PortableArchiveError(
      'archive_too_large',
      `Portable archive has ${entryCount} entries, exceeding the ${MAX_PORTABLE_ARCHIVE_ENTRIES}-entry limit.`,
      { limit: MAX_PORTABLE_ARCHIVE_ENTRIES, observed: entryCount },
    );
  }
  if (centralOffset + centralSize !== eocdOffset) {
    throw new PortableArchiveError(
      'archive_malformed',
      'Portable archive central directory does not end at the end-of-central-directory record.',
    );
  }

  const centralEntries: CentralEntry[] = [];
  const keys = new Map<string, string>();
  let cursor = centralOffset;
  let expandedTotal = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (readU32(view, cursor, 'central directory entry') !== ZIP_CENTRAL_SIGNATURE) {
      throw new PortableArchiveError(
        'archive_malformed',
        `Portable archive central directory entry ${index} has an invalid signature.`,
      );
    }
    const versionNeeded = readU16(view, cursor + 6, 'central directory entry');
    const flags = readU16(view, cursor + 8, 'central directory entry');
    const method = readU16(view, cursor + 10, 'central directory entry');
    const crc = readU32(view, cursor + 16, 'central directory entry');
    const compressedSize = readU32(view, cursor + 20, 'central directory entry');
    const size = readU32(view, cursor + 24, 'central directory entry');
    const nameLength = readU16(view, cursor + 28, 'central directory entry');
    const extraLength = readU16(view, cursor + 30, 'central directory entry');
    const commentLength = readU16(view, cursor + 32, 'central directory entry');
    const diskStart = readU16(view, cursor + 34, 'central directory entry');
    const externalAttributes = readU32(view, cursor + 38, 'central directory entry');
    const localOffset = readU32(view, cursor + 42, 'central directory entry');
    requireRange(view, cursor + 46, nameLength + extraLength + commentLength, 'central directory entry');
    if (cursor + 46 + nameLength + extraLength + commentLength > centralOffset + centralSize) {
      throw new PortableArchiveError(
        'archive_malformed',
        `Portable archive central directory entry ${index} overruns the central directory.`,
      );
    }

    if (method !== 0) {
      throw new PortableArchiveError(
        'archive_unsupported',
        `Portable archive entry ${index} uses compression method ${method}; only STORE (0) is supported.`,
      );
    }
    if ((flags & 0x0001) !== 0) {
      throw new PortableArchiveError('archive_unsupported', `Portable archive entry ${index} is encrypted.`);
    }
    if (flags !== ZIP_FLAG_UTF8) {
      throw new PortableArchiveError(
        'archive_unsupported',
        `Portable archive entry ${index} uses unsupported zip flags 0x${flags.toString(16)}; data descriptors and non-UTF-8 names are not supported.`,
      );
    }
    if (versionNeeded > ZIP_VERSION_NEEDED) {
      throw new PortableArchiveError(
        'archive_unsupported',
        `Portable archive entry ${index} requires zip version ${versionNeeded / 10}; only version 2.0 is supported.`,
      );
    }
    if (compressedSize !== size) {
      throw new PortableArchiveError(
        'archive_malformed',
        `Portable archive entry ${index} is not stored (compressed ${compressedSize} bytes, expanded ${size} bytes).`,
      );
    }
    if (extraLength !== 0 || commentLength !== 0) {
      throw new PortableArchiveError(
        'archive_unsupported',
        `Portable archive entry ${index} carries extra fields or a comment; only the fixed profile is supported.`,
      );
    }
    if (diskStart !== 0) {
      throw new PortableArchiveError('archive_unsupported', 'Multi-disk portable archives are not supported.');
    }
    const unixMode = externalAttributes >>> 16;
    const fileType = unixMode & 0o170000;
    const dosAttributes = externalAttributes & 0xffff;
    if (fileType !== 0o100000 || dosAttributes !== 0) {
      throw new PortableArchiveError(
        'archive_unsupported',
        `Portable archive entry ${index} is not a regular file (unix mode 0o${unixMode.toString(8)}, DOS attributes 0x${dosAttributes.toString(16)}); symlinks, directories, devices, and special entries are not supported.`,
      );
    }
    if (size > MAX_PORTABLE_ARCHIVE_BYTES - expandedTotal) {
      throw new PortableArchiveError(
        'archive_too_large',
        `Portable archive expands to more than ${MAX_PORTABLE_ARCHIVE_BYTES} bytes at entry ${index}.`,
        { limit: MAX_PORTABLE_ARCHIVE_BYTES, observed: expandedTotal + size },
      );
    }
    expandedTotal += size;

    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = decodeUtf8(nameBytes, `Portable archive entry name ${index}`);
    const path = validatePortableEntryName(name);
    if (!path.ok) {
      throw new PortableArchiveError('archive_path_invalid', path.message, { path: name });
    }
    const key = portableEntryNameKey(name);
    const previous = keys.get(key);
    if (previous !== undefined) {
      throw new PortableArchiveError(
        'archive_ambiguous',
        `Portable archive entry "${name}" collides with "${previous}" under case/Unicode normalization.`,
        { path: name, collides_with: previous },
      );
    }
    keys.set(key, name);

    centralEntries.push({ name, nameBytes, flags, crc, size, localOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  if (cursor !== centralOffset + centralSize) {
    throw new PortableArchiveError(
      'archive_malformed',
      'Portable archive central directory size does not match its entries.',
    );
  }

  const entries = new Map<string, ParsedZipEntry>();
  let expectedOffset = 0;
  for (const entry of centralEntries) {
    if (entry.localOffset !== expectedOffset) {
      throw new PortableArchiveError(
        'archive_malformed',
        `Portable archive entry "${entry.name}" has an overlapping or non-contiguous local header offset.`,
      );
    }
    if (readU32(view, entry.localOffset, 'local file header') !== ZIP_LOCAL_SIGNATURE) {
      throw new PortableArchiveError(
        'archive_malformed',
        `Portable archive entry "${entry.name}" has an invalid local header.`,
      );
    }
    const localFlags = readU16(view, entry.localOffset + 6, 'local file header');
    const localMethod = readU16(view, entry.localOffset + 8, 'local file header');
    const localCrc = readU32(view, entry.localOffset + 14, 'local file header');
    const localCompressed = readU32(view, entry.localOffset + 18, 'local file header');
    const localSize = readU32(view, entry.localOffset + 22, 'local file header');
    const localNameLength = readU16(view, entry.localOffset + 26, 'local file header');
    const localExtraLength = readU16(view, entry.localOffset + 28, 'local file header');
    if (
      localFlags !== entry.flags ||
      localMethod !== 0 ||
      localCrc !== entry.crc ||
      localCompressed !== entry.size ||
      localSize !== entry.size ||
      localExtraLength !== 0 ||
      localNameLength !== entry.nameBytes.byteLength
    ) {
      throw new PortableArchiveError(
        'archive_malformed',
        `Portable archive entry "${entry.name}" has local and central headers that disagree.`,
      );
    }
    const localName = bytes.subarray(
      entry.localOffset + 30,
      entry.localOffset + 30 + localNameLength,
    );
    if (!sameBytes(localName, entry.nameBytes)) {
      throw new PortableArchiveError(
        'archive_malformed',
        `Portable archive entry "${entry.name}" has a different local file name.`,
      );
    }
    const dataStart = entry.localOffset + 30 + localNameLength;
    const dataEnd = dataStart + entry.size;
    if (dataEnd > centralOffset) {
      throw new PortableArchiveError(
        'archive_malformed',
        `Portable archive entry "${entry.name}" overruns the central directory.`,
      );
    }
    const data = bytes.subarray(dataStart, dataEnd);
    if (crc32(data) !== entry.crc) {
      throw new PortableArchiveError(
        'archive_crc_mismatch',
        `Portable archive entry "${entry.name}" failed its CRC-32 check.`,
        { path: entry.name },
      );
    }
    entries.set(entry.name, { name: entry.name, bytes: data });
    expectedOffset = dataEnd;
  }
  if (expectedOffset !== centralOffset) {
    throw new PortableArchiveError(
      'archive_malformed',
      'Portable archive contains unreferenced bytes between its entries and central directory.',
    );
  }
  return entries;
}

function requireEntry(entries: Map<string, ParsedZipEntry>, path: string): Uint8Array {
  const entry = entries.get(path);
  if (!entry) {
    throw new PortableArchiveError(
      'archive_inventory_mismatch',
      `Portable archive is missing required entry "${path}".`,
      { path },
    );
  }
  return entry.bytes;
}

function parseRecordFile<T>(
  entries: Map<string, ParsedZipEntry>,
  path: string,
  schema: z.ZodType<T>,
  label: string,
  code: PortableArchiveErrorCode,
): T {
  const bytes = requireEntry(entries, path);
  return parseJson<T>(schema, bytes, label, code);
}

/**
 * Build a bounded portable archive. Every byte, path, digest, and inventory row is
 * derived here; history/comments are included only under their explicit opt-ins.
 */
export function createPortableArchive(input: CreatePortableArchiveInput): PortableArchiveBuild {
  const optionResult = portableArchiveOptionsSchema.safeParse(input.options ?? {});
  if (!optionResult.success) {
    const issue = optionResult.error.issues[0];
    throw new PortableArchiveError(
      'invalid_input',
      `Portable archive options are invalid: ${issue?.message ?? 'schema validation failed'}.`,
    );
  }
  const options = optionResult.data;

  const sourceEntries: ZipInputEntry[] = [];
  const sourceFileRecords: Array<{ path: string; sha256: string; size: number }> = [];
  let sourceDigest: string;
  let sourceRecord: PortableManifest['source'];

  if (input.source.kind === 'single') {
    const bytes = encodeSourceText(input.source.content, 'Artifact source');
    const record = {
      path: PORTABLE_SINGLE_SOURCE_PATH,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    };
    sourceEntries.push({ name: PORTABLE_SINGLE_SOURCE_PATH, bytes });
    sourceFileRecords.push(record);
    sourceDigest = canonicalPortableSourceDigest('single', [{ path: '', bytes }]);
    sourceRecord = {
      kind: 'single',
      mime: input.type,
      digest: sourceDigest,
      content_sha256: curioContentSha256(input.source.content, null),
      files: sourceFileRecords,
    };
  } else if (input.source.kind === 'bundle') {
    const bundleResult = validateBundle(input.type, input.source.files, {
      maxFiles: MAX_PORTABLE_SOURCE_FILES,
    });
    if (!bundleResult.ok) {
      throw new PortableArchiveError('source_invalid', bundleResult.message, {
        code: bundleResult.code,
        limit: bundleResult.limit,
        observed: bundleResult.observed,
      });
    }
    const names = Object.keys(input.source.files).sort();
    if (names.length > MAX_PORTABLE_SOURCE_FILES) {
      throw new PortableArchiveError(
        'source_invalid',
        `Bundle source contains ${names.length} files; the portable limit is ${MAX_PORTABLE_SOURCE_FILES}.`,
        { limit: MAX_PORTABLE_SOURCE_FILES, observed: names.length },
      );
    }
    const digestFiles: Array<{ path: string; bytes: Uint8Array }> = [];
    for (const name of names) {
      const filePath = validateBundlePath(name);
      if (!filePath.ok) {
        throw new PortableArchiveError('source_invalid', filePath.message, { path: name });
      }
      const value = input.source.files[name];
      if (typeof value !== 'string') {
        throw new PortableArchiveError('source_invalid', `Bundle source file "${name}" must be a string.`);
      }
      const bytes = encodeSourceText(value, `Bundle source file "${name}"`);
      const archivePath = `${PORTABLE_SOURCE_PREFIX}${name}`;
      sourceEntries.push({ name: archivePath, bytes });
      sourceFileRecords.push({
        path: archivePath,
        sha256: sha256Hex(bytes),
        size: bytes.byteLength,
      });
      digestFiles.push({ path: name, bytes });
    }
    sourceDigest = canonicalPortableSourceDigest('bundle', digestFiles);
    sourceRecord = {
      kind: 'bundle',
      mime: input.type,
      digest: sourceDigest,
      content_sha256: curioContentSha256(null, input.source.files),
      files: sourceFileRecords,
    };
  } else {
    throw new PortableArchiveError('source_invalid', 'Portable source kind must be "single" or "bundle".');
  }

  const assets = input.assets ?? [];
  if (assets.length > MAX_PORTABLE_ASSETS) {
    throw new PortableArchiveError(
      'invalid_input',
      `Portable archive has ${assets.length} assets; the limit is ${MAX_PORTABLE_ASSETS}.`,
      { limit: MAX_PORTABLE_ASSETS, observed: assets.length },
    );
  }
  const assetEntries: ZipInputEntry[] = [];
  const assetRecords: Array<{
    name: string;
    path: string;
    mime: string;
    sha256: string;
    size: number;
  }> = [];
  for (const asset of assets) {
    const name = validateBundlePath(asset.name);
    if (!name.ok) {
      throw new PortableArchiveError('invalid_input', name.message, { path: asset.name });
    }
    if (!(asset.bytes instanceof Uint8Array)) {
      throw new PortableArchiveError('invalid_input', `Asset "${asset.name}" must carry binary bytes.`);
    }
    const bytes = new Uint8Array(asset.bytes);
    const archivePath = `${PORTABLE_ASSET_PREFIX}${asset.name}`;
    assetEntries.push({ name: archivePath, bytes });
    assetRecords.push({
      name: asset.name,
      path: archivePath,
      mime: asset.mime,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });
  }
  assetRecords.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

  const payloadEntries: ZipInputEntry[] = [...sourceEntries, ...assetEntries];
  const history = input.history ?? [];
  const comments = input.comments ?? [];
  if (history.length > 0 && !options.include_history) {
    throw new PortableArchiveError(
      'invalid_input',
      'History records were supplied without include_history; refusing to leak archive-only records.',
    );
  }
  if (comments.length > 0 && !options.include_comments) {
    throw new PortableArchiveError(
      'invalid_input',
      'Comments were supplied without include_comments; refusing to leak archive-only records.',
    );
  }
  if (options.include_history) {
    if (history.length > MAX_PORTABLE_ARCHIVE_RECORDS) {
      throw new PortableArchiveError(
        'history_invalid',
        `History contains ${history.length} records; the limit is ${MAX_PORTABLE_ARCHIVE_RECORDS}.`,
        { limit: MAX_PORTABLE_ARCHIVE_RECORDS, observed: history.length },
      );
    }
    const file = parseJson(
      portableHistoryFileSchema,
      utf8Encoder.encode(
        JSON.stringify({
          format: 'curio.portable.history',
          version: PORTABLE_ARCHIVE_VERSION,
          records: history,
        }),
      ),
      'Portable history records',
      'history_invalid',
    );
    payloadEntries.push({
      name: PORTABLE_HISTORY_PATH,
      bytes: utf8Encoder.encode(JSON.stringify(file)),
    });
  }
  if (options.include_comments) {
    if (comments.length > MAX_PORTABLE_ARCHIVE_RECORDS) {
      throw new PortableArchiveError(
        'comments_invalid',
        `Comments contain ${comments.length} records; the limit is ${MAX_PORTABLE_ARCHIVE_RECORDS}.`,
        { limit: MAX_PORTABLE_ARCHIVE_RECORDS, observed: comments.length },
      );
    }
    const file = parseJson(
      portableCommentsFileSchema,
      utf8Encoder.encode(
        JSON.stringify({
          format: 'curio.portable.comments',
          version: PORTABLE_ARCHIVE_VERSION,
          records: comments,
        }),
      ),
      'Portable comments records',
      'comments_invalid',
    );
    payloadEntries.push({
      name: PORTABLE_COMMENTS_PATH,
      bytes: utf8Encoder.encode(JSON.stringify(file)),
    });
  }

  payloadEntries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const manifestEntries = payloadEntries.map((entry) => ({
    path: entry.name,
    sha256: sha256Hex(entry.bytes),
    size: entry.bytes.byteLength,
  }));

  const manifest = parseJson(
    portableManifestSchema,
    utf8Encoder.encode(
      JSON.stringify({
        format: PORTABLE_ARCHIVE_FORMAT,
        version: PORTABLE_ARCHIVE_VERSION,
        created_at: input.created_at ?? Date.now(),
        artifact: {
          title: input.title,
          type: input.type,
          language: input.language ?? null,
        },
        source: sourceRecord,
        assets: assetRecords,
        dependencies: input.dependencies ?? [],
        archive: {
          history: options.include_history,
          comments: options.include_comments,
        },
        entries: manifestEntries,
      }),
    ),
    'Portable manifest',
    'manifest_invalid',
  );

  const manifestBytes = utf8Encoder.encode(JSON.stringify(manifest));
  if (manifestBytes.byteLength > MAX_PORTABLE_MANIFEST_BYTES) {
    throw new PortableArchiveError(
      'archive_too_large',
      `Portable manifest is ${manifestBytes.byteLength} bytes, exceeding the ${MAX_PORTABLE_MANIFEST_BYTES}-byte limit.`,
      { limit: MAX_PORTABLE_MANIFEST_BYTES, observed: manifestBytes.byteLength },
    );
  }
  const zipInput: ZipInputEntry[] = [
    { name: PORTABLE_MANIFEST_PATH, bytes: manifestBytes },
    ...payloadEntries,
  ];
  return { bytes: writePortableZip(zipInput), manifest };
}

/**
 * Read and fully validate a portable archive. Nothing is written to disk and no compressed
 * data is ever inflated: the format only accepts STORE entries.
 */
export function readPortableArchive(input: Uint8Array): PortableDecodedArchive {
  if (!(input instanceof Uint8Array)) {
    throw new PortableArchiveError('archive_malformed', 'Portable archive input must be bytes.');
  }
  const entries = parsePortableZip(input);
  const manifestBytes = requireEntry(entries, PORTABLE_MANIFEST_PATH);
  if (manifestBytes.byteLength > MAX_PORTABLE_MANIFEST_BYTES) {
    throw new PortableArchiveError(
      'archive_too_large',
      `Portable manifest is ${manifestBytes.byteLength} bytes, exceeding the ${MAX_PORTABLE_MANIFEST_BYTES}-byte limit.`,
      { limit: MAX_PORTABLE_MANIFEST_BYTES, observed: manifestBytes.byteLength },
    );
  }
  const manifest = parseJson(
    portableManifestSchema,
    manifestBytes,
    'Portable manifest',
    'manifest_invalid',
  );

  const inventory = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  if (inventory.size !== manifest.entries.length) {
    throw new PortableArchiveError('manifest_invalid', 'Portable manifest contains duplicate inventory paths.');
  }
  const actualPaths = [...entries.keys()].filter((path) => path !== PORTABLE_MANIFEST_PATH);
  if (actualPaths.length !== inventory.size) {
    throw new PortableArchiveError(
      'archive_inventory_mismatch',
      `Portable archive has ${actualPaths.length} payload entries but the manifest declares ${inventory.size}.`,
      { declared: inventory.size, observed: actualPaths.length },
    );
  }
  for (const path of actualPaths) {
    const declared = inventory.get(path);
    const bytes = requireEntry(entries, path);
    if (!declared) {
      throw new PortableArchiveError(
        'archive_inventory_mismatch',
        `Portable archive entry "${path}" is not listed in the manifest inventory.`,
        { path },
      );
    }
    if (declared.size !== bytes.byteLength || declared.sha256 !== sha256Hex(bytes)) {
      throw new PortableArchiveError(
        'archive_inventory_mismatch',
        `Portable archive entry "${path}" does not match its manifest hash or size.`,
        { path },
      );
    }
  }
  for (const declared of manifest.entries) {
    if (!entries.has(declared.path)) {
      throw new PortableArchiveError(
        'archive_inventory_mismatch',
        `Portable manifest lists missing entry "${declared.path}".`,
        { path: declared.path },
      );
    }
  }

  let source: PortableDecodedSource;
  if (manifest.source.kind === 'single') {
    const file = manifest.source.files[0];
    if (!file) {
      throw new PortableArchiveError('manifest_invalid', 'Single-source archive declares no source file.');
    }
    const bytes = requireEntry(entries, file.path);
    const content = decodeSourceUtf8(bytes, 'Artifact source');
    const digest = canonicalPortableSourceDigest('single', [{ path: '', bytes }]);
    if (digest !== manifest.source.digest) {
      throw new PortableArchiveError(
        'archive_digest_mismatch',
        'Portable source digest does not match its canonical bytes.',
        { expected: manifest.source.digest, observed: digest },
      );
    }
    const contentHash = curioContentSha256(content, null);
    if (contentHash !== manifest.source.content_sha256) {
      throw new PortableArchiveError(
        'archive_digest_mismatch',
        'Portable source content_sha256 does not match Curio\'s canonical content hash.',
        { expected: manifest.source.content_sha256, observed: contentHash },
      );
    }
    source = {
      kind: 'single',
      mime: manifest.source.mime,
      digest,
      content,
      bytes: new Uint8Array(bytes),
    };
  } else {
    const files: Record<string, string> = {};
    const fileBytes: Record<string, Uint8Array> = {};
    const digestFiles: Array<{ path: string; bytes: Uint8Array }> = [];
    for (const file of manifest.source.files) {
      const name = file.path.slice(PORTABLE_SOURCE_PREFIX.length);
      const path = validateBundlePath(name);
      if (!path.ok) {
        throw new PortableArchiveError('manifest_invalid', path.message, { path: file.path });
      }
      const bytes = requireEntry(entries, file.path);
      files[name] = decodeSourceUtf8(bytes, `Bundle source file "${name}"`);
      fileBytes[name] = new Uint8Array(bytes);
      digestFiles.push({ path: name, bytes });
    }
    const bundleResult = validateBundle(manifest.source.mime, files, {
      maxFiles: MAX_PORTABLE_SOURCE_FILES,
    });
    if (!bundleResult.ok) {
      throw new PortableArchiveError('manifest_invalid', bundleResult.message);
    }
    const digest = canonicalPortableSourceDigest('bundle', digestFiles);
    if (digest !== manifest.source.digest) {
      throw new PortableArchiveError(
        'archive_digest_mismatch',
        'Portable source digest does not match its canonical bundle bytes.',
        { expected: manifest.source.digest, observed: digest },
      );
    }
    const contentHash = curioContentSha256(null, files);
    if (contentHash !== manifest.source.content_sha256) {
      throw new PortableArchiveError(
        'archive_digest_mismatch',
        'Portable source content_sha256 does not match Curio\'s canonical bundle content hash.',
        { expected: manifest.source.content_sha256, observed: contentHash },
      );
    }
    source = { kind: 'bundle', mime: manifest.source.mime, digest, files, fileBytes };
  }

  const assets: PortableDecodedAsset[] = manifest.assets.map((asset) => {
    const bytes = requireEntry(entries, asset.path);
    return {
      name: asset.name,
      mime: asset.mime,
      sha256: asset.sha256,
      bytes: new Uint8Array(bytes),
    };
  });

  const history = manifest.archive.history
    ? parseRecordFile(
        entries,
        PORTABLE_HISTORY_PATH,
        portableHistoryFileSchema,
        'Portable history records',
        'history_invalid',
      ).records
    : null;
  const comments = manifest.archive.comments
    ? parseRecordFile(
        entries,
        PORTABLE_COMMENTS_PATH,
        portableCommentsFileSchema,
        'Portable comments records',
        'comments_invalid',
      ).records
    : null;

  return {
    manifest,
    source,
    assets,
    dependencies: manifest.dependencies,
    history,
    comments,
  };
}

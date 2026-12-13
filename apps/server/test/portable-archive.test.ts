/**
 * Bounded portable archive codec: round trips and fail-closed validation of a deliberately
 * narrow STORE-only ZIP v1 profile.
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAX_PORTABLE_ARCHIVE_ENTRIES,
  MAX_PORTABLE_ARCHIVE_BYTES,
  PORTABLE_ASSET_PREFIX,
  PORTABLE_COMMENTS_PATH,
  PORTABLE_HISTORY_PATH,
  PORTABLE_MANIFEST_PATH,
  PORTABLE_SINGLE_SOURCE_PATH,
  PORTABLE_SOURCE_PREFIX,
  portableArchiveOptionsSchema,
  portableManifestSchema,
  type PortableManifest,
} from '@curio/shared';
import {
  PortableArchiveError,
  canonicalPortableSourceDigest,
  createPortableArchive,
  readPortableArchive,
  type PortableArchiveErrorCode,
} from '../src/services/portableArchive.js';
import { contentSha256 as curioContentSha256 } from '../src/services/artifacts.js';

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

interface TestZipEntry {
  name: string;
  data: Uint8Array;
  method?: number;
  flags?: number;
  crc?: number;
  externalAttributes?: number;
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
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Minimal strict-profile writer used to craft valid and deliberately malformed archives. */
function testZip(entries: readonly TestZipEntry[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data);
    const method = entry.method ?? 0;
    const flags = entry.flags ?? 0x0800;
    const crc = entry.crc ?? crc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(entry.externalAttributes ?? ((0o100644 << 16) >>> 0), 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);

    offset += local.length + data.length;
  }
  const centralOffset = offset;
  const centralSize = centrals.reduce((total, buffer) => total + buffer.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, eocd]));
}

/** Read back the exact STORE entries written by the codec or `testZip`. */
function unzipStore(bytes: Uint8Array): TestZipEntry[] {
  const buffer = Buffer.from(bytes);
  const eocd = buffer.length - 22;
  expect(buffer.readUInt32LE(eocd)).toBe(0x06054b50);
  const count = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  const entries: TestZipEntry[] = [];
  let cursor = centralOffset;
  for (let index = 0; index < count; index += 1) {
    expect(buffer.readUInt32LE(cursor)).toBe(0x02014b50);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const dataStart = localOffset + 30 + localNameLength;
    entries.push({ name, data: Uint8Array.from(buffer.subarray(dataStart, dataStart + size)) });
    cursor += 46 + nameLength;
  }
  return entries;
}

function replaceEntry(
  entries: TestZipEntry[],
  name: string,
  data: Uint8Array,
): TestZipEntry[] {
  return entries.map((entry) => (entry.name === name ? { ...entry, data } : entry));
}

function manifestOf(entries: TestZipEntry[]): PortableManifest {
  const manifest = entries.find((entry) => entry.name === PORTABLE_MANIFEST_PATH);
  expect(manifest).toBeTruthy();
  return JSON.parse(fromUtf8.decode(manifest!.data)) as PortableManifest;
}

function withManifest(entries: TestZipEntry[], manifest: PortableManifest): TestZipEntry[] {
  const data = utf8.encode(JSON.stringify(manifest));
  return replaceEntry(entries, PORTABLE_MANIFEST_PATH, data);
}

function failureCode(run: () => unknown): PortableArchiveErrorCode {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PortableArchiveError);
    return (error as PortableArchiveError).code;
  }
  throw new Error('Expected the archive operation to fail.');
}

const binaryAsset = Uint8Array.from({ length: 256 }, (_, index) => (255 - index) & 0xff);

function singleArchive(options: { history?: boolean; comments?: boolean } = {}): Uint8Array {
  return createPortableArchive({
    title: 'Portable notes',
    type: 'text/markdown',
    language: null,
    source: { kind: 'single', content: '# Hello\n\nUnicode ✓ and \u{1F680}\n' },
    assets: [{ name: 'media/pixel.bin', mime: 'application/octet-stream', bytes: binaryAsset }],
    dependencies: [{ name: 'react', version: '19.1.0' }],
    history: options.history ? [{ version: 1, created_at: 1_700_000_000_000, content: '# Old' }] : undefined,
    comments: options.comments
      ? [{ id: 'c-1', created_at: 1_700_000_000_000, author: 'Ada', body: 'Looks good.' }]
      : undefined,
    options: {
      include_history: options.history ?? false,
      include_comments: options.comments ?? false,
    },
    created_at: 1_700_000_000_000,
  }).bytes;
}

describe('portable archive options', () => {
  it('defaults both archive-only record opt-ins to false', () => {
    expect(portableArchiveOptionsSchema.parse({})).toEqual({
      include_history: false,
      include_comments: false,
    });
  });

  it('rejects fields that are not part of the v1 request contract', () => {
    expect(
      portableArchiveOptionsSchema.safeParse({ include_history: true, include_permissions: true }).success,
    ).toBe(false);
  });
});

describe('portable archive round trips', () => {
  it('preserves single source bytes, digest, binary assets, dependency pins and inert records', () => {
    const bytes = singleArchive({ history: true, comments: true });
    const archive = readPortableArchive(bytes);

    expect(archive.source.kind).toBe('single');
    if (archive.source.kind !== 'single') throw new Error('unreachable');
    expect(archive.source.content).toBe('# Hello\n\nUnicode ✓ and \u{1F680}\n');
    expect(archive.source.bytes).toEqual(utf8.encode(archive.source.content));
    expect(archive.source.digest).toBe(archive.manifest.source.digest);
    expect(archive.source.digest).toBe(canonicalPortableSourceDigest('single', [
      { path: '', bytes: archive.source.bytes },
    ]));
    expect(archive.manifest.source.content_sha256).toBe(
      curioContentSha256('# Hello\n\nUnicode ✓ and \u{1F680}\n', null),
    );
    expect(archive.assets).toHaveLength(1);
    expect(archive.assets[0]?.name).toBe('media/pixel.bin');
    expect(archive.assets[0]?.bytes).toEqual(binaryAsset);
    expect(archive.dependencies).toEqual([{ name: 'react', version: '19.1.0' }]);
    expect(archive.history).toEqual([
      { version: 1, created_at: 1_700_000_000_000, content: '# Old' },
    ]);
    expect(archive.comments?.[0]?.body).toBe('Looks good.');
    expect(archive.manifest.archive).toEqual({ history: true, comments: true });

    const names = unzipStore(bytes).map((entry) => entry.name);
    expect(names).toEqual([
      PORTABLE_MANIFEST_PATH,
      PORTABLE_COMMENTS_PATH,
      PORTABLE_HISTORY_PATH,
      PORTABLE_ASSET_PREFIX + 'media/pixel.bin',
      PORTABLE_SINGLE_SOURCE_PATH,
    ]);
  });

  it('keeps history and comments independently absent unless opted in', () => {
    const archive = readPortableArchive(singleArchive());
    expect(archive.manifest.archive).toEqual({ history: false, comments: false });
    expect(archive.history).toBeNull();
    expect(archive.comments).toBeNull();
    expect(unzipStore(singleArchive()).map((entry) => entry.name)).not.toContain(PORTABLE_HISTORY_PATH);
    expect(unzipStore(singleArchive()).map((entry) => entry.name)).not.toContain(PORTABLE_COMMENTS_PATH);
  });

  it('round trips a bundle source with nested paths and its canonical digest', () => {
    const files = {
      'App.tsx': 'export default function App() { return <main>Hi</main>; }\n',
      'components/Card.tsx': 'export const Card = () => <article>Card</article>;\n',
      'index.html': '<div id="root"></div>\n',
    };
    const built = createPortableArchive({
      title: 'Bundle',
      type: 'application/vnd.curio.react',
      language: 'tsx',
      source: { kind: 'bundle', files },
      assets: [{ name: 'media/logo.png', mime: 'image/png', bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]) }],
      created_at: 1,
    });
    const archive = readPortableArchive(built.bytes);
    expect(archive.source.kind).toBe('bundle');
    if (archive.source.kind !== 'bundle') throw new Error('unreachable');
    expect(archive.source.files).toEqual(files);
    expect(archive.source.digest).toBe(built.manifest.source.digest);
    expect(built.manifest.source.content_sha256).toBe(curioContentSha256(null, files));
    expect(Object.keys(archive.source.fileBytes).sort()).toEqual(Object.keys(files).sort());
    expect(archive.source.fileBytes['App.tsx']).toEqual(utf8.encode(files['App.tsx']));
    expect(archive.manifest.source.files.map((file) => file.path)).toEqual(
      Object.keys(files)
        .sort()
        .map((name) => `${PORTABLE_SOURCE_PREFIX}${name}`),
    );
    expect(archive.assets[0]?.bytes).toEqual(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('changes the canonical digest when a bundle path changes but bytes stay equal', () => {
    const bytes = utf8.encode('same');
    const first = canonicalPortableSourceDigest('bundle', [{ path: 'a.ts', bytes }]);
    const second = canonicalPortableSourceDigest('bundle', [{ path: 'b.ts', bytes }]);
    expect(first).not.toBe(second);
  });
});

describe('portable archive fail-closed validation', () => {
  it('refuses history or comments records without their opt-in', () => {
    expect(
      failureCode(() =>
        createPortableArchive({
          title: 'Leak check',
          type: 'text/plain',
          source: { kind: 'single', content: 'x' },
          history: [{ version: 1, created_at: 1 }],
        }),
      ),
    ).toBe('invalid_input');
    expect(
      failureCode(() =>
        createPortableArchive({
          title: 'Leak check',
          type: 'text/plain',
          source: { kind: 'single', content: 'x' },
          comments: [{ id: 'c', created_at: 1, author: 'A', body: 'B' }],
        }),
      ),
    ).toBe('invalid_input');
  });

  it('rejects unknown manifest fields (runtime state, permissions, credentials, compiled output)', () => {
    const manifest = readPortableArchive(singleArchive()).manifest;
    for (const extra of [
      { runtime_state: { sessions: [] } },
      { permissions: [{ role: 'owner' }] },
      { credentials: { token: 'secret' } },
      { compiled_output: 'bundle.js' },
    ]) {
      expect(portableManifestSchema.safeParse({ ...manifest, ...extra }).success).toBe(false);
    }
    expect(
      portableManifestSchema.safeParse({
        ...manifest,
        artifact: { ...manifest.artifact, compiled_js: 'console.log(1)' },
      }).success,
    ).toBe(false);
  });

  it('rejects archives larger than the 25 MiB wire ceiling', () => {
    const oversized = new Uint8Array(MAX_PORTABLE_ARCHIVE_BYTES + 1);
    expect(failureCode(() => readPortableArchive(oversized))).toBe('archive_too_large');
  });

  it('rejects too many entries before inspecting names or the manifest', () => {
    const entries: TestZipEntry[] = [];
    for (let index = 0; index <= MAX_PORTABLE_ARCHIVE_ENTRIES; index += 1) {
      entries.push({ name: `${PORTABLE_ASSET_PREFIX}f${index}.bin`, data: new Uint8Array(0) });
    }
    expect(failureCode(() => readPortableArchive(testZip(entries)))).toBe('archive_too_large');
  });

  it('rejects truncated archives and trailing zip comments', () => {
    const archive = singleArchive();
    expect(failureCode(() => readPortableArchive(archive.subarray(0, archive.length - 7)))).toBe(
      'archive_unsupported',
    );
    const withComment = new Uint8Array(archive.length + 1);
    withComment.set(archive, 0);
    expect(failureCode(() => readPortableArchive(withComment))).toBe('archive_unsupported');
  });

  it('rejects compressed entries without inflating them', () => {
    const entries = unzipStore(singleArchive()).map((entry) =>
      entry.name === PORTABLE_SINGLE_SOURCE_PATH ? { ...entry, method: 8 } : entry,
    );
    expect(failureCode(() => readPortableArchive(testZip(entries)))).toBe('archive_unsupported');
  });

  it('rejects encrypted entries', () => {
    const entries = unzipStore(singleArchive()).map((entry) =>
      entry.name === PORTABLE_SINGLE_SOURCE_PATH ? { ...entry, flags: 0x0801 } : entry,
    );
    expect(failureCode(() => readPortableArchive(testZip(entries)))).toBe('archive_unsupported');
  });

  it('rejects symlinks, directories, devices and other non-regular external attributes', () => {
    const base = unzipStore(singleArchive());
    const attributes = [
      (0o120777 << 16) >>> 0,
      (0o040755 << 16) >>> 0,
      (0o010644 << 16) >>> 0,
      (0o020644 << 16) >>> 0,
      (0o060644 << 16) >>> 0,
      (0o140644 << 16) >>> 0,
      0,
      (((0o100644 << 16) >>> 0) | 0x10) >>> 0,
    ];
    for (const externalAttributes of attributes) {
      const entries = base.map((entry) =>
        entry.name === PORTABLE_SINGLE_SOURCE_PATH ? { ...entry, externalAttributes } : entry,
      );
      expect(failureCode(() => readPortableArchive(testZip(entries)))).toBe('archive_unsupported');
    }
  });

  it('rejects a forged manifest content_sha256 that does not match Curio canonical hashing', () => {
    const entries = unzipStore(singleArchive());
    const manifest = manifestOf(entries);
    const tampered: PortableManifest = {
      ...manifest,
      source: { ...manifest.source, content_sha256: '2'.repeat(64) },
    };
    expect(failureCode(() => readPortableArchive(testZip(withManifest(entries, tampered))))).toBe(
      'archive_digest_mismatch',
    );
  });

  it('rejects UTF-8 BOMs in names and source so decoded bytes always equal verified bytes', () => {
    const entries = unzipStore(singleArchive());
    const bomName = [
      ...entries,
      { name: `\uFEFF${PORTABLE_ASSET_PREFIX}bom.bin`, data: new Uint8Array([1]) },
    ];
    expect(failureCode(() => readPortableArchive(testZip(bomName)))).toBe('archive_encoding_invalid');

    const manifest = manifestOf(entries);
    const bomSource = Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8.encode('# BOM source')]);
    const digest = createHash('sha256').update(bomSource).digest('hex');
    const tampered: PortableManifest = {
      ...manifest,
      entries: manifest.entries.map((entry) =>
        entry.path === PORTABLE_SINGLE_SOURCE_PATH
          ? { ...entry, size: bomSource.length, sha256: digest }
          : entry,
      ),
      source: {
        ...manifest.source,
        content_sha256: curioContentSha256('\uFEFF# BOM source', null),
        files: [{ path: PORTABLE_SINGLE_SOURCE_PATH, size: bomSource.length, sha256: digest }],
      },
    };
    const rewritten = replaceEntry(withManifest(entries, tampered), PORTABLE_SINGLE_SOURCE_PATH, bomSource);
    expect(failureCode(() => readPortableArchive(testZip(rewritten)))).toBe('archive_encoding_invalid');
  });

  it('rejects traversal, absolute, backslash, directory and special entry names', () => {
    for (const name of [
      '../evil',
      '/absolute',
      'source\\content',
      'assets/',
      'assets/.DS_Store',
      'assets/CON.txt',
      'assets/../../etc/passwd',
      'other/file.txt',
    ]) {
      const entries = [...unzipStore(singleArchive()), { name, data: utf8.encode('x') }];
      expect(failureCode(() => readPortableArchive(testZip(entries)))).toBe('archive_path_invalid');
    }
  });

  it('rejects case/normalization-ambiguous and duplicate entry names', () => {
    const base = unzipStore(singleArchive());
    const ambiguous = [...base, { name: `${PORTABLE_ASSET_PREFIX}MEDIA/PIXEL.BIN`, data: new Uint8Array([1]) }];
    expect(failureCode(() => readPortableArchive(testZip(ambiguous)))).toBe('archive_ambiguous');
    const duplicate = [...base, { name: PORTABLE_SINGLE_SOURCE_PATH, data: utf8.encode('duplicate') }];
    expect(failureCode(() => readPortableArchive(testZip(duplicate)))).toBe('archive_ambiguous');
  });

  it('rejects CRC mismatches', () => {
    const entries = unzipStore(singleArchive()).map((entry) =>
      entry.name === PORTABLE_SINGLE_SOURCE_PATH ? { ...entry, crc: 0 } : entry,
    );
    expect(failureCode(() => readPortableArchive(testZip(entries)))).toBe('archive_crc_mismatch');
  });

  it('rejects payload bytes that do not match the manifest inventory', () => {
    const entries = replaceEntry(
      unzipStore(singleArchive()),
      `${PORTABLE_ASSET_PREFIX}media/pixel.bin`,
      Uint8Array.from([1, 2, 3]),
    );
    expect(failureCode(() => readPortableArchive(testZip(entries)))).toBe('archive_inventory_mismatch');
  });

  it('rejects manifests with a missing or extra inventory row', () => {
    const entries = unzipStore(singleArchive());
    const manifest = manifestOf(entries);
    const withoutSource = entries.filter((entry) => entry.name !== PORTABLE_SINGLE_SOURCE_PATH);
    expect(failureCode(() => readPortableArchive(testZip(withoutSource)))).toBe('archive_inventory_mismatch');
    const withExtra = [...entries, { name: `${PORTABLE_ASSET_PREFIX}extra.bin`, data: new Uint8Array(0) }];
    expect(failureCode(() => readPortableArchive(testZip(withExtra)))).toBe('archive_inventory_mismatch');
    const missing = {
      ...manifest,
      entries: manifest.entries.filter((entry) => entry.path !== PORTABLE_SINGLE_SOURCE_PATH),
      source: { ...manifest.source, files: [] },
    };
    expect(failureCode(() => readPortableArchive(testZip(withManifest(entries, missing as PortableManifest))))).toBe(
      'manifest_invalid',
    );
    const extra = {
      ...manifest,
      entries: [...manifest.entries, { path: `${PORTABLE_ASSET_PREFIX}extra.bin`, sha256: '0'.repeat(64), size: 0 }],
    };
    expect(failureCode(() => readPortableArchive(testZip(withManifest(entries, extra))))).toBe(
      'manifest_invalid',
    );
  });

  it('rejects a digest that does not match the canonical source bytes', () => {
    const entries = unzipStore(singleArchive());
    const manifest = manifestOf(entries);
    const tampered: PortableManifest = {
      ...manifest,
      source: { ...manifest.source, digest: '0'.repeat(64) },
    };
    expect(failureCode(() => readPortableArchive(testZip(withManifest(entries, tampered))))).toBe(
      'archive_digest_mismatch',
    );
  });

  it('rejects invalid UTF-8 source bytes before returning them', () => {
    const entries = unzipStore(singleArchive());
    const manifest = manifestOf(entries);
    const invalid = Uint8Array.from([0xff, 0xfe, 0xfd]);
    const digest = createHash('sha256').update(invalid).digest('hex');
    const tampered: PortableManifest = {
      ...manifest,
      entries: manifest.entries.map((entry) =>
        entry.path === PORTABLE_SINGLE_SOURCE_PATH
          ? { ...entry, size: invalid.length, sha256: digest }
          : entry,
      ),
      source: {
        ...manifest.source,
        files: [{ path: PORTABLE_SINGLE_SOURCE_PATH, size: invalid.length, sha256: digest }],
      },
    };
    const rewritten = replaceEntry(withManifest(entries, tampered), PORTABLE_SINGLE_SOURCE_PATH, invalid);
    expect(failureCode(() => readPortableArchive(testZip(rewritten)))).toBe('archive_encoding_invalid');
  });

  it('rejects manifests whose declared records do not match the opt-in flags', () => {
    const entries = unzipStore(singleArchive());
    const manifest = manifestOf(entries);
    const tampered: PortableManifest = {
      ...manifest,
      archive: { history: true, comments: false },
    };
    expect(failureCode(() => readPortableArchive(testZip(withManifest(entries, tampered))))).toBe(
      'manifest_invalid',
    );
  });
});

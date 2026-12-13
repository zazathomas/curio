/**
 * Bounded portable archive contract (v1).
 *
 * A portable zip carries exactly one artifact: its current open-format source, clean
 * uploaded asset bytes, dependency pins as inert metadata, and independently optional
 * archive-only history/comment records. It never carries runtime state, credentials,
 * permissions, compiled output, or deployment metadata.
 *
 * The wire profile is deliberately narrow: STORE entries only, fixed safe paths, UTF-8
 * names, no directories, extras, comments, encryption, or data descriptors. The server
 * codec in `apps/server/src/services/portableArchive.ts` validates every header, offset,
 * CRC, size, digest, inventory entry, and schema before exposing any byte.
 */

import { z } from 'zod';
import { artifactTypeSchema } from './schemas.js';
import { validateBundlePath } from './validation.js';

export const PORTABLE_ARCHIVE_FORMAT = 'curio.portable';
export const PORTABLE_ARCHIVE_VERSION = 1;

/** Absolute wire and expanded ceiling for every portable archive. */
export const MAX_PORTABLE_ARCHIVE_BYTES = 25 * 1024 * 1024;
/** Total zip entries, including `manifest.json`. */
export const MAX_PORTABLE_ARCHIVE_ENTRIES = 256;
export const MAX_PORTABLE_MANIFEST_BYTES = 256 * 1024;
export const MAX_PORTABLE_SOURCE_FILES = 128;
export const MAX_PORTABLE_ASSETS = 128;
export const MAX_PORTABLE_DEPENDENCIES = 128;
export const MAX_PORTABLE_ARCHIVE_RECORDS = 200;
export const MAX_PORTABLE_RECORD_TEXT_BYTES = 1024 * 1024;
export const MAX_PORTABLE_COMMENT_BYTES = 20 * 1024;
export const MAX_PORTABLE_PATH_LENGTH = 512;

export const PORTABLE_MANIFEST_PATH = 'manifest.json';
export const PORTABLE_SOURCE_PREFIX = 'source/';
export const PORTABLE_SINGLE_SOURCE_PATH = 'source/content';
export const PORTABLE_ASSET_PREFIX = 'assets/';
export const PORTABLE_HISTORY_PATH = 'archive/history.json';
export const PORTABLE_COMMENTS_PATH = 'archive/comments.json';

const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

const SPECIAL_ENTRY_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '__MACOSX']);
const SEGMENT_OK = /^[A-Za-z0-9._@+~-]+$/;

export interface PortablePathIssue {
  ok: false;
  code: 'path_invalid' | 'path_ambiguous';
  message: string;
  path: string;
}

export type PortablePathResult = { ok: true } | PortablePathIssue;

const ALLOWED_EXACT_PATHS = new Set([
  PORTABLE_MANIFEST_PATH,
  PORTABLE_SINGLE_SOURCE_PATH,
  PORTABLE_HISTORY_PATH,
  PORTABLE_COMMENTS_PATH,
]);

/**
 * Validate one raw zip entry name before any normalization. Raw names are ASCII-only,
 * relative, slash-separated, free of traversal/special entries, and restricted to the
 * fixed portable profile (`manifest.json`, `source/*`, `assets/*`, `archive/*.json`).
 */
export function validatePortableEntryName(raw: string): PortablePathResult {
  const fail = (message: string): PortablePathIssue => ({
    ok: false,
    code: 'path_invalid',
    message,
    path: raw,
  });

  if (typeof raw !== 'string' || raw.length === 0) return fail('Portable entry names must not be empty.');
  if (raw.length > MAX_PORTABLE_PATH_LENGTH) {
    return fail(
      `Portable entry name exceeds ${MAX_PORTABLE_PATH_LENGTH} characters (observed ${raw.length}).`,
    );
  }
  for (const character of raw) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return fail('Portable entry names must not contain control characters.');
    }
    if (character === '\\') return fail('Portable entry names must use forward slashes.');
  }
  if (raw.startsWith('/')) return fail('Portable entry names must be relative.');
  if (raw.endsWith('/')) return fail('Portable archives must not contain directory entries.');
  if (raw.includes('//')) return fail('Portable entry names must not contain empty path segments.');

  for (const segment of raw.split('/')) {
    if (segment === '.' || segment === '..') {
      return fail('Portable entry names must not contain "." or ".." segments.');
    }
    if (!SEGMENT_OK.test(segment)) {
      return fail(
        `Portable entry segment "${segment}" must use only ASCII letters, digits, ".", "_", "-", "@", "+", or "~".`,
      );
    }
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      return fail(`Portable entry segment "${segment}" must not end with a dot or space.`);
    }
    if (SPECIAL_ENTRY_NAMES.has(segment)) {
      return fail(`Portable entry segment "${segment}" is a special archive entry and is not allowed.`);
    }
    const device = (segment.split('.')[0] ?? segment).toUpperCase();
    if (WINDOWS_RESERVED_NAMES.has(device)) {
      return fail(`Portable entry segment "${segment}" uses a reserved device name.`);
    }
  }

  if (ALLOWED_EXACT_PATHS.has(raw)) return { ok: true };
  if (raw.startsWith(PORTABLE_SOURCE_PREFIX) && raw.length > PORTABLE_SOURCE_PREFIX.length) {
    return { ok: true };
  }
  if (raw.startsWith(PORTABLE_ASSET_PREFIX) && raw.length > PORTABLE_ASSET_PREFIX.length) {
    return { ok: true };
  }
  return fail(
    `Portable entry "${raw}" is outside the fixed inventory (expected manifest.json, source/*, assets/*, or archive/*.json).`,
  );
}

/**
 * Ambiguity key for a validated entry name. The archive itself remains case- and
 * normalization-preserving; this key only detects case-insensitive or Unicode-normalized
 * collisions that different filesystems would resolve differently.
 */
export function portableEntryNameKey(raw: string): string {
  return raw.normalize('NFC').toLowerCase();
}

function portablePathSchema(label: string): z.ZodType<string> {
  return z
    .string()
    .min(1)
    .max(MAX_PORTABLE_PATH_LENGTH)
    .superRefine((value, ctx) => {
      const result = validatePortableEntryName(value);
      if (!result.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label}: ${result.message}` });
      }
    });
}

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, 'SHA-256 digests are lowercase hexadecimal.');
const sizeSchema = z.number().int().nonnegative().max(MAX_PORTABLE_ARCHIVE_BYTES);

function uniquePaths(
  items: readonly { path: string }[],
  ctx: z.RefinementCtx,
  field: string,
): void {
  const exact = new Set<string>();
  const ambiguous = new Map<string, string>();
  items.forEach((item, index) => {
    if (exact.has(item.path)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field, index, 'path'],
        message: `Duplicate archive path "${item.path}".`,
      });
      return;
    }
    exact.add(item.path);
    const key = portableEntryNameKey(item.path);
    const previous = ambiguous.get(key);
    if (previous !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field, index, 'path'],
        message: `Ambiguous archive path "${item.path}" collides with "${previous}" under case/Unicode normalization.`,
      });
    } else {
      ambiguous.set(key, item.path);
    }
  });
}

export const portableEntrySchema = z
  .object({
    path: portablePathSchema('Archive entry path'),
    sha256: sha256Schema,
    size: sizeSchema,
  })
  .strict();

export type PortableEntry = z.infer<typeof portableEntrySchema>;

export const portableSourceFileSchema = z
  .object({
    path: portablePathSchema('Source file path'),
    sha256: sha256Schema,
    size: sizeSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.path.startsWith(PORTABLE_SOURCE_PREFIX) || value.path === PORTABLE_SOURCE_PREFIX) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['path'],
        message: 'Source files must live under "source/".',
      });
    }
  });

export type PortableSourceFile = z.infer<typeof portableSourceFileSchema>;

function sourceFilesSchema(): z.ZodType<PortableSourceFile[]> {
  return z
    .array(portableSourceFileSchema)
    .min(1)
    .max(MAX_PORTABLE_SOURCE_FILES)
    .superRefine((files, ctx) => uniquePaths(files, ctx, 'files'));
}

export const portableSourceSchema = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('single'),
        mime: artifactTypeSchema,
        /** Canonical portable byte digest (`curio.portable.source.v1`). */
        digest: sha256Schema,
        /** Curio's stored `content_sha256`, directly comparable with artifact versions. */
        content_sha256: sha256Schema,
        files: sourceFilesSchema().refine((files) => files.length === 1, {
          message: 'A single-source archive declares exactly one source file.',
        }),
      })
      .strict(),
    z
      .object({
        kind: z.literal('bundle'),
        mime: artifactTypeSchema,
        /** Canonical portable byte digest (`curio.portable.source.v1`). */
        digest: sha256Schema,
        /** Curio's stored `content_sha256`, directly comparable with artifact versions. */
        content_sha256: sha256Schema,
        files: sourceFilesSchema(),
      })
      .strict(),
  ])
  .superRefine((source, ctx) => {
    if (source.kind === 'single' && source.files[0]?.path !== PORTABLE_SINGLE_SOURCE_PATH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['files', 0, 'path'],
        message: `A single-source archive must use "${PORTABLE_SINGLE_SOURCE_PATH}".`,
      });
    }
  });

export type PortableSource = z.infer<typeof portableSourceSchema>;

const bundleNameSchema = z
  .string()
  .min(1)
  .max(MAX_PORTABLE_PATH_LENGTH)
  .superRefine((value, ctx) => {
    const result = validateBundlePath(value);
    if (!result.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Asset name: ${result.message}` });
    }
  });

export const portableAssetSchema = z
  .object({
    name: bundleNameSchema,
    path: portablePathSchema('Asset archive path'),
    mime: z
      .string()
      .min(3)
      .max(200)
      .regex(
        /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i,
        'Asset MIME types use the "type/subtype" form.',
      ),
    sha256: sha256Schema,
    size: sizeSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.path !== `${PORTABLE_ASSET_PREFIX}${value.name}`) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['path'],
        message: `Asset archive paths must be "${PORTABLE_ASSET_PREFIX}" followed by the original name.`,
      });
    }
  });

export type PortableAsset = z.infer<typeof portableAssetSchema>;

export const portableDependencySchema = z
  .object({
    /** Package/import name, recorded for humans and reproducibility notes only. */
    name: z.string().trim().min(1).max(214),
    /** Exact pinned version; never executed or resolved during import. */
    version: z.string().trim().min(1).max(100),
  })
  .strict();

export type PortableDependency = z.infer<typeof portableDependencySchema>;

export const portableHistoryRecordSchema = z
  .object({
    version: z.number().int().positive().max(1_000_000_000),
    created_at: z.number().int().nonnegative(),
    title: z.string().max(200).optional(),
    language: z.string().max(64).nullable().optional(),
    content: z.string().max(MAX_PORTABLE_RECORD_TEXT_BYTES).nullable().optional(),
    files: z
      .record(
        z.string().min(1).max(MAX_PORTABLE_PATH_LENGTH),
        z.string().max(MAX_PORTABLE_RECORD_TEXT_BYTES),
      )
      .nullable()
      .optional(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (record.files) {
      const names = Object.keys(record.files);
      if (names.length > MAX_PORTABLE_SOURCE_FILES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['files'],
          message: `History record contains ${names.length} files; the limit is ${MAX_PORTABLE_SOURCE_FILES}.`,
        });
      }
      for (const name of names) {
        const result = validateBundlePath(name);
        if (!result.ok) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['files', name],
            message: `History record file path: ${result.message}`,
          });
        }
      }
    }
  });

export type PortableHistoryRecord = z.infer<typeof portableHistoryRecordSchema>;

export const portableCommentRecordSchema = z
  .object({
    id: z.string().min(1).max(128),
    created_at: z.number().int().nonnegative(),
    author: z.string().max(200),
    body: z.string().max(MAX_PORTABLE_COMMENT_BYTES),
    version: z.number().int().positive().max(1_000_000_000).optional(),
    resolved: z.boolean().optional(),
    anchor: z.string().max(MAX_PORTABLE_PATH_LENGTH).nullable().optional(),
  })
  .strict();

export type PortableCommentRecord = z.infer<typeof portableCommentRecordSchema>;

export const portableHistoryFileSchema = z
  .object({
    format: z.literal('curio.portable.history'),
    version: z.literal(PORTABLE_ARCHIVE_VERSION),
    records: z.array(portableHistoryRecordSchema).max(MAX_PORTABLE_ARCHIVE_RECORDS),
  })
  .strict();

export type PortableHistoryFile = z.infer<typeof portableHistoryFileSchema>;

export const portableCommentsFileSchema = z
  .object({
    format: z.literal('curio.portable.comments'),
    version: z.literal(PORTABLE_ARCHIVE_VERSION),
    records: z.array(portableCommentRecordSchema).max(MAX_PORTABLE_ARCHIVE_RECORDS),
  })
  .strict();

export type PortableCommentsFile = z.infer<typeof portableCommentsFileSchema>;

/**
 * Portable export/share request options. Both opt-ins default to `false`: history and
 * comments never travel unless the caller explicitly asks and is authorized for them.
 */
export const portableArchiveOptionsSchema = z
  .object({
    include_history: z.boolean().default(false),
    include_comments: z.boolean().default(false),
  })
  .strict();

export type PortableArchiveOptions = z.infer<typeof portableArchiveOptionsSchema>;

export const portableArtifactMetadataSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    type: artifactTypeSchema,
    language: z.string().max(64).nullable(),
  })
  .strict();

export type PortableArtifactMetadata = z.infer<typeof portableArtifactMetadataSchema>;

export const portableManifestSchema = z
  .object({
    format: z.literal(PORTABLE_ARCHIVE_FORMAT),
    version: z.literal(PORTABLE_ARCHIVE_VERSION),
    created_at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    artifact: portableArtifactMetadataSchema,
    source: portableSourceSchema,
    assets: z.array(portableAssetSchema).max(MAX_PORTABLE_ASSETS),
    dependencies: z.array(portableDependencySchema).max(MAX_PORTABLE_DEPENDENCIES),
    archive: z
      .object({
        history: z.boolean(),
        comments: z.boolean(),
      })
      .strict(),
    /** Exact inventory of every zip entry except `manifest.json`, including record files. */
    entries: z
      .array(portableEntrySchema)
      .min(1)
      .max(MAX_PORTABLE_ARCHIVE_ENTRIES - 1),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const add = (message: string, path?: (string | number)[]): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    };

    if (manifest.source.mime !== manifest.artifact.type) {
      add('Source MIME must match the artifact type.', ['source', 'mime']);
    }

    uniquePaths(manifest.entries, ctx, 'entries');
    uniquePaths(manifest.assets, ctx, 'assets');

    const entries = new Map<string, PortableEntry>();
    for (const entry of manifest.entries) {
      if (entry.path === PORTABLE_MANIFEST_PATH) {
        add('The manifest must not list itself in its inventory.', ['entries']);
      }
      entries.set(entry.path, entry);
    }

    const expectInventory = (item: { path: string; sha256: string; size: number }, label: string): void => {
      const entry = entries.get(item.path);
      if (!entry) {
        add(`${label} "${item.path}" is missing from the manifest inventory.`, ['entries']);
      } else if (entry.sha256 !== item.sha256 || entry.size !== item.size) {
        add(`${label} "${item.path}" does not match its inventory digest or size.`, ['entries']);
      }
    };

    for (const file of manifest.source.files) expectInventory(file, 'Source file');
    for (const asset of manifest.assets) expectInventory(asset, 'Asset');

    const declared = new Set<string>();
    for (const file of manifest.source.files) declared.add(file.path);
    for (const asset of manifest.assets) declared.add(asset.path);
    const historyEntry = entries.get(PORTABLE_HISTORY_PATH);
    const commentsEntry = entries.get(PORTABLE_COMMENTS_PATH);

    if (manifest.archive.history !== (historyEntry !== undefined)) {
      add(
        manifest.archive.history
          ? `History is enabled but "${PORTABLE_HISTORY_PATH}" is missing from the inventory.`
          : `History is disabled but "${PORTABLE_HISTORY_PATH}" is present in the inventory.`,
        ['archive', 'history'],
      );
    }
    if (manifest.archive.comments !== (commentsEntry !== undefined)) {
      add(
        manifest.archive.comments
          ? `Comments are enabled but "${PORTABLE_COMMENTS_PATH}" is missing from the inventory.`
          : `Comments are disabled but "${PORTABLE_COMMENTS_PATH}" is present in the inventory.`,
        ['archive', 'comments'],
      );
    }
    if (historyEntry) declared.add(PORTABLE_HISTORY_PATH);
    if (commentsEntry) declared.add(PORTABLE_COMMENTS_PATH);

    for (const entry of manifest.entries) {
      if (!declared.has(entry.path)) {
        add(`Archive entry "${entry.path}" is not declared by the manifest.`, ['entries']);
      }
    }
    if (manifest.entries.length !== declared.size) {
      add(
        `Manifest inventory lists ${manifest.entries.length} entries but declares ${declared.size} payload entries.`,
        ['entries'],
      );
    }
  });

export type PortableManifest = z.infer<typeof portableManifestSchema>;

/**
 * `curio_get` is the widest read contract, so its discovery JSON Schema and its runtime Zod
 * parser are generated from one typed field table: each option is declared once with its
 * runtime validator, advertised JSON Schema fragment and (where applicable) runtime-only
 * legacy aliases. Discovery therefore cannot drift from runtime validation, and defaults are
 * shared between the advertised schema and argument normalization.
 */

import { z } from 'zod';
import {
  MAX_BOUNDED_READ_LINES,
  MAX_READ_CURSOR_CHARS,
  MAX_SEARCH_QUERY_CHARS,
} from '../../../services/boundedReads.js';

/** Advertised defaults; the field table and runtime normalization both read them. */
export const CURIO_GET_DEFAULTS = {
  preview_only: false,
  include_content: true,
  include_comments: false,
  include_pending: false,
  include_checks: false,
  include_inspection: false,
  manifest: false,
} as const;

const SHA256_PATTERN = '^[a-f0-9]{64}$';

const ARTIFACT_DESCRIPTION =
  'Artifact identifier: slug (e.g. "quiet-harbor-4f2a"), curio://slug, or browser URL.';

/**
 * One entry per canonical option. `runtime` is the authoritative validator; `discovery` is the
 * JSON Schema fragment advertised for the same option; `aliases` are accepted at runtime but
 * never advertised (they predate the bounded-read options).
 */
interface CurioGetField {
  runtime: z.ZodTypeAny;
  discovery: Record<string, unknown>;
  aliases?: readonly string[];
  required?: boolean;
}

const CURIO_GET_FIELDS = {
  artifact: {
    required: true,
    runtime: z.string(),
    discovery: { type: 'string', description: ARTIFACT_DESCRIPTION },
  },
  version: {
    runtime: z.number().int().positive().optional(),
    discovery: { type: 'integer', minimum: 1 },
  },
  preview_only: {
    runtime: z.boolean().optional(),
    discovery: {
      type: 'boolean', default: CURIO_GET_DEFAULTS.preview_only,
      description: 'Use for display only. Return the exact title, version, hash and link, plus an inert excerpt for safe text in Apps hosts. No executable or bundle source. Omit for editing.',
    },
  },
  include_content: {
    runtime: z.boolean().optional(),
    discovery: { type: 'boolean', default: CURIO_GET_DEFAULTS.include_content },
  },
  include_comments: {
    runtime: z.boolean().optional(),
    discovery: { type: 'boolean', default: CURIO_GET_DEFAULTS.include_comments },
  },
  include_pending: {
    runtime: z.boolean().optional(),
    discovery: {
      type: 'boolean', default: CURIO_GET_DEFAULTS.include_pending,
      description: 'Phase 2 (selection-bound edit requests).',
    },
  },
  include_checks: {
    runtime: z.boolean().optional(),
    discovery: {
      type: 'boolean',
      default: CURIO_GET_DEFAULTS.include_checks,
      description: 'Desktop/mobile browser-check findings for the exact version returned (pass/error/inconclusive; sanitized categories only).',
    },
  },
  include_inspection: {
    runtime: z.boolean().optional(),
    discovery: {
      type: 'boolean',
      default: CURIO_GET_DEFAULTS.include_inspection,
      description:
        'Authorized automated visual-inspection summaries for the exact version returned. Requires curio:inspect and read access; separate from include_checks and never includes images or artifact text.',
    },
  },
  manifest: {
    runtime: z.boolean().optional(),
    aliases: ['include_manifest'] as const,
    discovery: {
      type: 'boolean',
      default: CURIO_GET_DEFAULTS.manifest,
      description:
        'Bounded read: list bundle files (path, bytes, lines, sha256) without transferring their content. Single-file artifacts report their content metadata.',
    },
  },
  file: {
    runtime: z.string().optional(),
    discovery: {
      type: 'string',
      description:
        'Bounded read: read exactly one bundle file by validated relative path (no "..", absolute paths, backslashes, or URL schemes).',
    },
  },
  line_start: {
    runtime: z.number().int().min(1).optional(),
    aliases: ['start_line'] as const,
    discovery: {
      type: 'integer',
      minimum: 1,
      description: 'Bounded read: first line (1-based) of the selected file or single-file content.',
    },
  },
  line_end: {
    runtime: z.number().int().min(1).optional(),
    aliases: ['end_line'] as const,
    discovery: {
      type: 'integer',
      minimum: 1,
      description: `Bounded read: last line (1-based, inclusive). At most ${MAX_BOUNDED_READ_LINES} lines per response.`,
    },
  },
  search: {
    runtime: z.string().min(1).max(MAX_SEARCH_QUERY_CHARS).optional(),
    aliases: ['query'] as const,
    discovery: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_SEARCH_QUERY_CHARS,
      description:
        'Bounded read: case-sensitive literal search across the source (or the selected file). Returns up to 50 matching lines per page plus a version-pinned cursor.',
    },
  },
  if_sha256: {
    runtime: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    aliases: ['sha256'] as const,
    discovery: {
      type: 'string',
      pattern: SHA256_PATTERN,
      description:
        'Conditional read: when this equals the selected version\'s content_sha256, return only metadata with unchanged:true and no content.',
    },
  },
  cursor: {
    runtime: z.string().min(1).max(MAX_READ_CURSOR_CHARS).optional(),
    discovery: {
      type: 'string',
      minLength: 1,
      description:
        'Pass next_cursor unchanged to continue the pinned version, file and range. Repeat search for search pages.',
      maxLength: MAX_READ_CURSOR_CHARS,
    },
  },
} satisfies Record<string, CurioGetField>;

/** Runtime-only aliases mapped to their canonical option, generated from the field table. */
export const CURIO_GET_LEGACY_ALIASES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    Object.entries(CURIO_GET_FIELDS).flatMap(([canonical, field]) =>
      ((field as CurioGetField).aliases ?? []).map((alias) => [alias, canonical]),
    ),
  ),
);

type CurioGetFieldTable = typeof CURIO_GET_FIELDS;

/** Canonical options plus runtime-only aliases, each validated by the canonical schema. */
type CurioGetShape = {
  [K in keyof CurioGetFieldTable]: CurioGetFieldTable[K]['runtime'];
} & {
  [K in keyof CurioGetFieldTable as CurioGetFieldTable[K] extends {
    aliases: readonly (infer A extends string)[];
  }
    ? A
    : never]: CurioGetFieldTable[K]['runtime'];
};

function buildRuntimeShape(): CurioGetShape {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [name, field] of Object.entries(CURIO_GET_FIELDS)) {
    shape[name] = field.runtime;
    for (const alias of (field as CurioGetField).aliases ?? []) shape[alias] = field.runtime;
  }
  return shape as CurioGetShape;
}

function buildDiscoveryInputSchema(): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, field] of Object.entries(CURIO_GET_FIELDS)) {
    properties[name] = field.discovery;
    if ((field as CurioGetField).required) required.push(name);
  }
  return {
    type: 'object',
    ...(required.length > 0 ? { required } : {}),
    properties,
  };
}

/**
 * Runtime parser; accepts every advertised option plus the documented legacy aliases, and
 * rejects unknown keys so a typo (`include_comment`) fails as `unrecognized_keys` up front
 * instead of silently reading without the intended option.
 */
export const curioGetRuntimeSchema = z.object(buildRuntimeShape()).strict();

export type CurioGetInput = z.infer<typeof curioGetRuntimeSchema>;

/** Discovery descriptor for `tools/list` (SEP-1865 adds `_meta.ui` separately). */
export const CURIO_GET_DISCOVERY_SCHEMA = {
  description:
    'Read artifact metadata and content (optionally a specific version, comments, or pending actions). Opt into bounded reads for bundles and large files: manifest lists files with sizes/hashes, file reads one bundle file, line_start/line_end read a line window, search returns matching lines, and cursor continues a bounded page. Responses are byte/line/match-bounded and user-authored source is fenced as untrusted data.',
  inputSchema: buildDiscoveryInputSchema(),
} as const;

/** Canonical view of a parsed call: aliases are folded once, before the read runs. */
export interface NormalizedCurioGetInput {
  artifact: string;
  version: number | undefined;
  previewOnly: boolean;
  includeContent: boolean;
  /** Distinguishes an omitted include_content from an explicit `true` (preview_only contract). */
  includeContentProvided: boolean;
  includeComments: boolean;
  includePending: boolean;
  includeChecks: boolean;
  includeInspection: boolean;
  manifest: boolean;
  file: string | undefined;
  lineStart: number | undefined;
  lineEnd: number | undefined;
  search: string | undefined;
  ifSha256: string | undefined;
  cursor: string | undefined;
}

export function parseCurioGetArguments(args: Record<string, unknown>): NormalizedCurioGetInput {
  const input = curioGetRuntimeSchema.parse(args);
  return {
    artifact: input.artifact,
    version: input.version,
    previewOnly: input.preview_only ?? CURIO_GET_DEFAULTS.preview_only,
    includeContent: input.include_content ?? CURIO_GET_DEFAULTS.include_content,
    includeContentProvided: input.include_content !== undefined,
    includeComments: input.include_comments ?? CURIO_GET_DEFAULTS.include_comments,
    includePending: input.include_pending ?? CURIO_GET_DEFAULTS.include_pending,
    includeChecks: input.include_checks ?? CURIO_GET_DEFAULTS.include_checks,
    includeInspection: input.include_inspection ?? CURIO_GET_DEFAULTS.include_inspection,
    manifest:
      input.manifest === true ||
      input.include_manifest === true ||
      CURIO_GET_DEFAULTS.manifest,
    file: input.file,
    lineStart: input.line_start ?? input.start_line,
    lineEnd: input.line_end ?? input.end_line,
    search: input.search ?? input.query,
    ifSha256: input.if_sha256 ?? input.sha256,
    cursor: input.cursor,
  };
}

/**
 * `curio_get` is the widest read contract, so its discovery JSON Schema and its runtime Zod
 * parser live together: every advertised option is accepted at runtime, defaults are defined
 * once, and the legacy aliases that shipped before the bounded-read options stay supported
 * without being advertised to new clients.
 */

import { z } from 'zod';
import {
  MAX_BOUNDED_READ_LINES,
  MAX_READ_CURSOR_CHARS,
  MAX_SEARCH_QUERY_CHARS,
} from '../../../services/boundedReads.js';

/** Advertised defaults; the discovery schema and runtime normalization both read them. */
export const CURIO_GET_DEFAULTS = {
  preview_only: false,
  include_content: true,
  include_comments: false,
  include_pending: false,
  include_checks: false,
  manifest: false,
} as const;

/** Pre-bounded-read argument names kept for old connectors; never advertised. */
export const CURIO_GET_LEGACY_ALIASES = {
  include_manifest: 'manifest',
  start_line: 'line_start',
  end_line: 'line_end',
  query: 'search',
  sha256: 'if_sha256',
} as const;

const ARTIFACT_PROP = {
  type: 'string',
  description: 'Artifact identifier: slug (e.g. "quiet-harbor-4f2a"), curio://slug, or browser URL.',
} as const;

const SHA256_PATTERN = '^[a-f0-9]{64}$';

/** Discovery descriptor for `tools/list` (SEP-1865 adds `_meta.ui` separately). */
export const CURIO_GET_DISCOVERY_SCHEMA = {
  description:
    'Read artifact metadata and content (optionally a specific version, comments, or pending actions). Opt into bounded reads for bundles and large files: manifest lists files with sizes/hashes, file reads one bundle file, line_start/line_end read a line window, search returns matching lines, and cursor continues a bounded page. Responses are byte/line/match-bounded and user-authored source is fenced as untrusted data.',
  inputSchema: {
    type: 'object',
    required: ['artifact'],
    properties: {
      artifact: ARTIFACT_PROP,
      version: { type: 'integer' },
      preview_only: {
        type: 'boolean', default: CURIO_GET_DEFAULTS.preview_only,
        description: 'Use for display only. Return the exact title, version, hash and link, plus an inert excerpt for safe text in Apps hosts. No executable or bundle source. Omit for editing.',
      },
      include_content: { type: 'boolean', default: CURIO_GET_DEFAULTS.include_content },
      include_comments: { type: 'boolean', default: CURIO_GET_DEFAULTS.include_comments },
      include_pending: {
        type: 'boolean', default: CURIO_GET_DEFAULTS.include_pending,
        description: 'Phase 2 (selection-bound edit requests).',
      },
      include_checks: {
        type: 'boolean',
        default: CURIO_GET_DEFAULTS.include_checks,
        description: 'Desktop/mobile browser-check findings for the exact version returned (pass/error/inconclusive; sanitized categories only).',
      },
      manifest: {
        type: 'boolean',
        default: CURIO_GET_DEFAULTS.manifest,
        description:
          'Bounded read: list bundle files (path, bytes, lines, sha256) without transferring their content. Single-file artifacts report their content metadata.',
      },
      file: {
        type: 'string',
        description:
          'Bounded read: read exactly one bundle file by validated relative path (no "..", absolute paths, backslashes, or URL schemes).',
      },
      line_start: {
        type: 'integer',
        minimum: 1,
        description: 'Bounded read: first line (1-based) of the selected file or single-file content.',
      },
      line_end: {
        type: 'integer',
        minimum: 1,
        description: `Bounded read: last line (1-based, inclusive). At most ${MAX_BOUNDED_READ_LINES} lines per response.`,
      },
      search: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_SEARCH_QUERY_CHARS,
        description:
          'Bounded read: case-sensitive literal search across the source (or the selected file). Returns up to 50 matching lines per page plus a version-pinned cursor.',
      },
      if_sha256: {
        type: 'string',
        pattern: SHA256_PATTERN,
        description:
          'Conditional read: when this equals the selected version\'s content_sha256, return only metadata with unchanged:true and no content.',
      },
      cursor: {
        type: 'string',
        description:
          'Pass next_cursor unchanged to continue the pinned version, file and range. Repeat search for search pages.',
        maxLength: MAX_READ_CURSOR_CHARS,
      },
    },
  },
} as const;

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

/** Runtime parser; accepts every advertised option plus the documented legacy aliases. */
export const curioGetRuntimeSchema = z.object({
  artifact: z.string(),
  version: z.number().int().positive().optional(),
  include_content: z.boolean().optional(),
  preview_only: z.boolean().optional(),
  include_comments: z.boolean().optional(),
  include_pending: z.boolean().optional(),
  include_checks: z.boolean().optional(),
  manifest: z.boolean().optional(),
  include_manifest: z.boolean().optional(),
  file: z.string().optional(),
  line_start: z.number().int().min(1).optional(),
  line_end: z.number().int().min(1).optional(),
  start_line: z.number().int().min(1).optional(),
  end_line: z.number().int().min(1).optional(),
  search: z.string().min(1).max(MAX_SEARCH_QUERY_CHARS).optional(),
  query: z.string().min(1).max(MAX_SEARCH_QUERY_CHARS).optional(),
  if_sha256: sha256Schema.optional(),
  sha256: sha256Schema.optional(),
  cursor: z.string().min(1).max(MAX_READ_CURSOR_CHARS).optional(),
});

export type CurioGetInput = z.infer<typeof curioGetRuntimeSchema>;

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
    previewOnly: input.preview_only === true,
    includeContent: input.include_content !== false,
    includeContentProvided: input.include_content !== undefined,
    includeComments: input.include_comments === true,
    includePending: input.include_pending === true,
    includeChecks: input.include_checks === true,
    manifest: input.manifest === true || input.include_manifest === true,
    file: input.file,
    lineStart: input.line_start ?? input.start_line,
    lineEnd: input.line_end ?? input.end_line,
    search: input.search ?? input.query,
    ifSha256: input.if_sha256 ?? input.sha256,
    cursor: input.cursor,
  };
}

/**
 * Zod schemas for every untrusted boundary: REST request bodies, MCP tool input,
 * and the parent/frame `MessageChannel` bridge (AGENTS.md "Strict TypeScript & Zod Boundaries").
 */

import './zodErrors.js';
import { z } from 'zod';
import {
  EXPORT_FORMATS,
  MAX_RENDERED_HTML_BYTES,
  PDF_LAYOUTS,
  PDF_MEDIA_MODES,
  PDF_ORIENTATIONS,
  PDF_PAGE_SIZES,
} from './export.js';
import { CODE_LANGUAGES, SUPPORTED_MIME_TYPES } from './mime.js';
import { GRANTABLE_ROLES } from './roles.js';
import { ALL_SCOPES } from './scopes.js';

export const emailSchema = z
  .string()
  .trim()
  .email({ message: 'Enter a valid email address.' })
  .max(320)
  .transform((value) => value.toLowerCase());

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

function isValidArtifactIcon(value: string): boolean {
  if (value.length === 0) return true;
  if (/\s/.test(value)) return false;
  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(value), (s) => s.segment);
  if (
    graphemes.length >= 1 &&
    graphemes.length <= 2 &&
    graphemes.every((g) => /\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{So}|\u20E3/u.test(g))
  ) {
    return true;
  }
  return /^[a-zA-Z0-9_-]{1,8}$/.test(value);
}

export const artifactIconSchema = z
  .string()
  .trim()
  .max(64)
  .refine(isValidArtifactIcon, {
    message: 'Icon must be empty, a single emoji or symbol glyph, or a short icon key (max 8 chars, no spaces).',
  });

// SAFETY: SUPPORTED_MIME_TYPES is a non-empty readonly tuple of string literals; Zod's
// z.enum needs a mutable tuple type, which the cassette cast supplies without changing values.
export const artifactTypeSchema = z.enum(SUPPORTED_MIME_TYPES as unknown as [string, ...string[]]);

export const capabilitySchema = z.enum(['downloads', 'storage', 'ai.complete', 'connectors']);
export type Capability = z.infer<typeof capabilitySchema>;

// SAFETY: GRANTABLE_ROLES is a non-empty readonly tuple of role literals; only its
// mutability differs from z.enum's parameter type.
export const roleSchema = z.enum(GRANTABLE_ROLES as unknown as [string, ...string[]]);

// SAFETY: ALL_SCOPES is a non-empty readonly tuple of scope literals; only its
// mutability differs from z.enum's parameter type.
export const scopeSchema = z.enum(ALL_SCOPES as unknown as [string, ...string[]]);

export const slugSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Artifact identifiers look like "quiet-harbor-4f2a".');

/**
 * Optional 24-hour idempotency key shared by REST (`Idempotency-Key`) and MCP
 * (`idempotency_key`). Keeping one bounded schema means both transports reject the same
 * values with the same actionable message before a record is claimed.
 */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

export const idempotencyKeySchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    if (value.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Idempotency keys cannot be empty; omit the key to opt out.',
        params: { code: 'invalid_idempotency_key' },
      });
    } else if (value.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
      ctx.addIssue({
        code: 'custom',
        message: `Idempotency keys must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} characters (got ${value.length}).`,
        params: { code: 'invalid_idempotency_key', limit: IDEMPOTENCY_KEY_MAX_LENGTH, observed: value.length },
      });
    } else if (
      [...value].some((char) => {
        const code = char.codePointAt(0) ?? 0;
        return code < 0x20 || code === 0x7f;
      })
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Idempotency keys cannot contain control characters.',
        params: { code: 'invalid_idempotency_key' },
      });
    }
  });

export const filesSchema = z
  .record(z.string().min(1).max(512), z.string())
  .refine((files) => Object.keys(files).length > 0, { message: 'files must not be empty' });

export const bundlePathSchema = z.string().url().optional();

/** `"<connector>/<tool>"` declaration for RT-7 view-time connector calls. */
export const connectorToolRefSchema = z
  .string()
  .trim()
  .min(3)
  .max(200)
  .regex(
    /^[a-z0-9][a-z0-9_-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/,
    'Connector tools are declared as "<connector>/<tool>", e.g. "github/search_issues".',
  );

export const connectorToolsSchema = z.array(connectorToolRefSchema).max(50);

const contentTypeFields = {
  content: z.string().optional(),
  files: filesSchema.optional(),
};

/** Default per-artifact version cap when not explicitly configured. */
export const DEFAULT_MAX_VERSIONS_PER_ARTIFACT = 25;
/** Absolute ceiling on versions per artifact; no artifact or policy may exceed this. */
export const ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT = 100;
/** Default number of version metadata rows returned by `curio_versions`. */
export const DEFAULT_VERSIONS_PAGE_LIMIT = 25;

/** Version numbers a confirming truncate call was shown; a changed selection answers 409 again. */
export const expectedVersionsSchema = z.array(z.number().int().min(1)).max(10_000).optional();

export const artifactMaxVersionsSchema = z
  .object({
    max_versions: z.number().int().min(1).max(ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT).nullable(),
    truncate: z.boolean().optional(),
    expected_versions: expectedVersionsSchema,
  })
  .strict();

export const artifactExpirySchema = z
  .object({
    expires_in_hours: z.number().int().min(1).max(8760).nullable().optional(),
    expires_at: z.number().int().positive().nullable().optional(),
  })
  .strict();

/** POST /api/v1/artifacts and `curio_create` (CM-1..CM-5). */
export const createArtifactSchema = z
  .object({
    title: z.string().trim().min(1, 'Title is required.').max(200),
    type: artifactTypeSchema,
    // SAFETY: CODE_LANGUAGES is a non-empty readonly tuple of string literals; only its
    // mutability differs from z.enum's parameter type.
    language: z.enum(CODE_LANGUAGES as unknown as [string, ...string[]]).optional(),
    capabilities: z.array(capabilitySchema).max(8).optional(),
    connector_tools: connectorToolsSchema.optional(),
    storage_mode: z.enum(['shared', 'personal']).nullable().optional(),
    description: z.string().trim().max(2000).optional(),
    icon: artifactIconSchema.nullable().optional(),
    change_note: z.string().trim().max(500).optional(),
    max_versions: z.number().int().min(1).max(ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT).optional(),
    /** Optional per-artifact TTL in hours (1..8760 = 1 year). */
    expires_in_hours: z.number().int().min(1).max(8760).nullable().optional(),
    /** Optional absolute epoch-ms expiry timestamp. */
    expires_at: z.number().int().positive().nullable().optional(),
    ...contentTypeFields,
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasContent = typeof value.content === 'string' && value.content.length > 0;
    const hasFiles = value.files !== undefined;
    if (hasContent && hasFiles) {
      ctx.addIssue({ code: 'custom', message: 'Provide either content or files, not both.', path: ['files'] });
    }
    if (!hasContent && !hasFiles) {
      ctx.addIssue({ code: 'custom', message: 'Provide content or files for the artifact.', path: ['content'] });
    }
    if (value.type === 'application/vnd.curio.code' && !value.language) {
      ctx.addIssue({ code: 'custom', message: 'Code artifacts require a language.', path: ['language'] });
    }
  });

export const artifactTitleSchema = z.string().trim().min(1, 'Title cannot be empty.').max(200);

const updateArtifactShape = {
  title: artifactTitleSchema.optional(),
  content: z.string().optional(),
  files: filesSchema.optional(),
  capabilities: z.array(capabilitySchema).max(8).optional(),
  connector_tools: connectorToolsSchema.optional(),
  change_note: z.string().trim().max(500).optional(),
};

function validateExclusiveContentOrFiles(
  value: { content?: string | undefined; files?: Record<string, string> | undefined },
  ctx: z.RefinementCtx,
): void {
  const hasContent = typeof value.content === 'string' && value.content.length > 0;
  const hasFiles = value.files !== undefined;
  if (hasContent && hasFiles) {
    ctx.addIssue({ code: 'custom', message: 'Provide either content or files, not both.', path: ['files'] });
  }
}

/** Error code for a write that omits its `parent_version` optimistic lock. */
export const MISSING_PARENT_VERSION = 'missing_parent_version';

/**
 * PUT /api/v1/artifacts/:slug. `parent_version` is mandatory (LC-3, P0-2). The key is
 * optional in the object shape only so the refinement below can report its absence with the
 * stable code `missing_parent_version` (pinned through `params.code`) instead of a generic
 * "Required" field error.
 */
export const updateArtifactSchema = z
  .object({
    ...updateArtifactShape,
    parent_version: z.number().int().min(1, 'parent_version must be a positive integer.').optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    validateExclusiveContentOrFiles(value, ctx);
    if (value.parent_version === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['parent_version'],
        message: 'parent_version is required: name the version this change was authored against.',
        params: { code: MISSING_PARENT_VERSION },
      });
    }
  });

/** `curio_update` MCP tool: requires `parent_version` optimistic lock (P0-2). */
export const mcpUpdateArtifactSchema = z
  .object({
    artifact: z.string().trim().min(1, 'Artifact identifier is required.'),
    ...updateArtifactShape,
    parent_version: z.number().int().min(1, 'parent_version must be a positive integer.'),
  })
  .strict()
  .superRefine(validateExclusiveContentOrFiles);

/** `curio_set_governance` MCP tool: update artifact sharing/governance flags (P1-8). */
const governanceFlagsShape = {
  public: z.boolean().optional(),
  agent_share_lock: z.boolean().optional(),
  agent_proposal_lock: z.boolean().optional(),
  forking_disabled: z.boolean().optional(),
  max_versions: z.number().int().min(1).max(ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT).nullable().optional(),
  truncate: z.boolean().optional(),
  expected_versions: expectedVersionsSchema,
};

function hasAtLeastOneGovernanceFlag(value: {
  public?: boolean | undefined;
  agent_share_lock?: boolean | undefined;
  agent_proposal_lock?: boolean | undefined;
  forking_disabled?: boolean | undefined;
  max_versions?: number | null | undefined;
}): boolean {
  return (
    value.public !== undefined ||
    value.agent_share_lock !== undefined ||
    value.agent_proposal_lock !== undefined ||
    value.forking_disabled !== undefined ||
    value.max_versions !== undefined
  );
}

const GOVERNANCE_FLAG_MESSAGE =
  'Provide at least one governance flag to update (public, agent_share_lock, agent_proposal_lock, forking_disabled, or max_versions).';

export const setGovernanceSchema = z
  .object(governanceFlagsShape)
  .strict()
  .refine(hasAtLeastOneGovernanceFlag, { message: GOVERNANCE_FLAG_MESSAGE });

export const mcpSetGovernanceSchema = z
  .object({
    artifact: z.string().trim().min(1, 'Artifact identifier is required.'),
    ...governanceFlagsShape,
  })
  .strict()
  .refine(hasAtLeastOneGovernanceFlag, { message: GOVERNANCE_FLAG_MESSAGE });

/** Unversioned artifact fields a metadata-only PATCH may edit. */
const patchMetadataShape = {
  title: artifactTitleSchema.optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  icon: artifactIconSchema.nullable().optional(),
};

/**
 * PATCH /api/v1/artifacts/:slug. A request is either hunk-based (`patches` under the
 * `parent_version` lock, minting a version; LC-2) or metadata-only (title/description/icon,
 * which never mints a version) — never both.
 */
export const patchArtifactSchema = z
  .object({
    parent_version: z.number().int().positive({ message: 'parent_version must be a positive integer.' }).optional(),
    patches: z
      .array(
        z
          .object({
            file: z.string().min(1).max(512).optional(),
            search: z.string(),
            replace: z.string(),
          })
          .strict(),
      )
      .min(1, 'Provide at least one patch hunk.')
      .optional(),
    ...patchMetadataShape,
    change_note: z.string().trim().max(500).optional(),
    capabilities: z.array(capabilitySchema).max(8).optional(),
    connector_tools: connectorToolsSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasPatches = value.patches !== undefined;
    const hasMetadata = value.title !== undefined || value.description !== undefined || value.icon !== undefined;
    if (hasPatches && hasMetadata) {
      ctx.addIssue({
        code: 'custom',
        path: ['patches'],
        message: 'Provide either patch hunks or title/description/icon, not both.',
      });
    }
    if (!hasPatches && !hasMetadata) {
      ctx.addIssue({
        code: 'custom',
        path: ['patches'],
        message: 'Provide at least one patch hunk or a metadata field (title, description, icon).',
      });
    }
    if (hasPatches && value.parent_version === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['parent_version'],
        message: 'parent_version is required with patch hunks.',
      });
    }
    if (!hasPatches && (value.capabilities !== undefined || value.connector_tools !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['capabilities'],
        message: 'capabilities and connector_tools belong to a version; provide them with patch hunks.',
      });
    }
  });

export const listScopeSchema = z.enum(['mine', 'shared', 'public', 'session', 'folder', 'templates']);

const booleanParam = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((value) => value === true || value === 'true' || value === '1');

/** M27: template category label (e.g. "Runbooks", "Postmortems"). */
export const templateCategorySchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9 _-]*$/i, 'Template categories are letters, digits, spaces, dashes, or underscores.');

/**
 * Opaque pagination cursor: base64url of `{"u":<updated_at>,"i":<id>}` (see the server's
 * `encodeCursor`). Only well-formed base64url is accepted; anything else is a 400 rather than
 * a silently ignored first page.
 */
export const listCursorSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[A-Za-z0-9_-]+$/, 'cursor must be the base64url next_cursor returned by a previous page.');

/** Supported server-side sort orders for `GET /api/v1/artifacts`. */
export const ARTIFACT_SORT_VALUES = [
  'updated:desc',
  'updated:asc',
  'title:asc',
  'title:desc',
  'type:asc',
  'version:desc',
  'owner:asc',
  'role:asc',
] as const;

export type ArtifactSort = (typeof ARTIFACT_SORT_VALUES)[number];

export const artifactSortSchema = z.enum(ARTIFACT_SORT_VALUES);

/** GET /api/v1/artifacts. Strict: unknown parameters are rejected instead of ignored. */
export const listQuerySchema = z
  .object({
    scope: listScopeSchema.default('mine'),
    query: z.string().trim().max(200).optional(),
    type: artifactTypeSchema.optional(),
    sort: artifactSortSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).max(100_000).optional(),
    cursor: listCursorSchema.optional(),
    folder_id: z.string().uuid().optional(),
    tag: z.string().trim().min(1).max(32).optional(),
    starred: booleanParam.optional(),
    needs_review: booleanParam.optional(),
    include_preview: booleanParam.optional(),
    /** `scope: "templates"` category filter (M27). */
    category: templateCategorySchema.optional(),
  })
  .strict();

export const diffQuerySchema = z.object({
  from: z.coerce.number().int().positive(),
  to: z.coerce.number().int().positive().optional(),
});

export const getArtifactQuerySchema = z.object({
  version: z.coerce.number().int().positive().optional(),
  include_content: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => v === true || v === 'true')
    .optional(),
  include_comments: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => v === true || v === 'true')
    .optional(),
  /** Opt-in authorized visual-inspection summaries for the exact version returned. */
  include_inspection: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => v === true || v === 'true')
    .optional(),
});

/** `GET /api/v1/artifacts/:slug/inspections?version=N` (exact-version summary reads). */
export const inspectionSummariesQuerySchema = z
  .object({ version: z.coerce.number().int().positive().optional() })
  .strict();

/** M27: template category label (e.g. "Runbooks", "Postmortems"). */

export const groupNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9 _.-]*$/i, 'Group names are letters, digits, spaces, dots, dashes, or underscores.');

/** JIT grants (M23): a grant may never outlive 365 days from the request. */
export const MAX_GRANT_EXPIRY_HOURS = 8760;

/**
 * AUTH-7 invite delivery: `magic_link` emails a single-use sign-in token; `sso` emails a
 * link-less notice and relies on OIDC or the identity plugin to sign the recipient in.
 */
export const inviteDeliverySchema = z.enum(['magic_link', 'sso']);
export type InviteDelivery = z.infer<typeof inviteDeliverySchema>;

export const shareRequestSchema = z
  .object({
    emails: z.array(emailSchema).max(20).default([]),
    groups: z.array(groupNameSchema).max(20).optional(),
    role: roleSchema,
    /** JIT grant window in hours (24, 168, 720…); null means unlimited. Mutually exclusive with expires_at. */
    expires_in_hours: z
      .number()
      .int()
      .positive({ message: 'expires_in_hours must be a positive integer.' })
      .max(MAX_GRANT_EXPIRY_HOURS, {
        message: `expires_in_hours must be at most ${MAX_GRANT_EXPIRY_HOURS} (365 days).`,
      })
      .nullable()
      .optional(),
    /** Absolute expiry (ISO 8601, must be in the future); null means unlimited. Mutually exclusive with expires_in_hours. */
    expires_at: z.string().datetime({ offset: true }).nullable().optional(),
    /** AUTH-7: omit for the policy default; agents may only send the default. */
    delivery: inviteDeliverySchema.optional(),
  })
  .strict()
  .refine((value) => value.emails.length > 0 || (value.groups?.length ?? 0) > 0, {
    message: 'Provide at least one email address or group name.',
  })
  .refine((value) => !(value.expires_in_hours !== undefined && value.expires_at !== undefined), {
    message: 'Provide expires_in_hours or expires_at, not both.',
    path: ['expires_at'],
  });

export const revokeRequestSchema = z
  .object({
    emails: z.array(emailSchema).max(20).default([]),
    groups: z.array(groupNameSchema).max(20).optional(),
  })
  .strict()
  .refine((value) => value.emails.length > 0 || (value.groups?.length ?? 0) > 0, {
    message: 'Provide at least one email address or group name.',
  });

export const publicLinkSchema = z.object({ public: z.boolean() }).strict();
export const shareLockSchema = z.object({ agent_share_lock: z.boolean() }).strict();

/** POST /api/v1/tokens */
export const createTokenSchema = z
  .object({
    name: z.string().trim().min(1, 'Give the token a label.').max(100),
    scopes: z.array(scopeSchema).max(9).optional(),
    expires_at: z.string().datetime().optional(),
    /** Artifact-scoped sub-token: only these slugs are reachable (AI-3). */
    artifact_scope: z.array(slugSchema).max(50).optional(),
  })
  .strict();

export const createAliasSchema = z.object({ email: emailSchema }).strict();

/** GET/PUT /api/v1/preferences (EM-2, WEB-6). */
export const preferencesUpdateSchema = z
  .object({
    /** Opt-in comment notification emails (default off). */
    comment_notifications: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'No preference keys supplied.' });

/* ------------------------- Phase 2: library (M9) ------------------------- */

export const tagSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .transform((value) => value.toLowerCase())
  .refine((value) => /^[a-z0-9][a-z0-9_-]*$/.test(value), {
    message: 'Tags use letters, digits, "-" and "_" and start with a letter or digit.',
  });

export const createFolderSchema = z
  .object({
    name: z.string().trim().min(1, 'Name the folder.').max(120),
    parent_id: z.string().uuid().nullable().optional(),
  })
  .strict();

export const updateFolderSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    parent_id: z.string().uuid().nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update.' });

export const folderGrantSchema = z
  .object({
    emails: z.array(emailSchema).max(20).default([]),
    groups: z.array(groupNameSchema).max(20).optional(),
    role: roleSchema,
  })
  .strict()
  .refine((value) => value.emails.length > 0 || (value.groups?.length ?? 0) > 0, {
    message: 'Provide at least one email address or group name.',
  });

export const moveArtifactSchema = z.object({ folder_id: z.string().uuid().nullable() }).strict();

export const tagsUpdateSchema = z.object({ tags: z.array(tagSchema).max(20) }).strict();

export const restoreSchema = z
  .object({
    version: z.number().int().positive(),
    change_note: z.string().trim().max(500).optional(),
  })
  .strict();

export const forkSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    icon: z.string().trim().max(64).optional(),
    description: z.string().trim().max(2000).optional(),
  })
  .strict();

export const forkLockSchema = z.object({ forking_disabled: z.boolean() }).strict();

/** POST /api/v1/artifacts/:slug/duplicate (LC-7): copies an owned artifact and its assets. */
export const duplicateSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    icon: z.string().trim().max(64).optional(),
    description: z.string().trim().max(2000).optional(),
  })
  .strict();

/* ------------------------ Phase 2: storage (M10) ------------------------ */

export const MAX_STORAGE_KEY_LENGTH = 256;
export const MAX_STORAGE_VALUE_BYTES = 262_144;

export const storageKeySchema = z
  .string()
  .min(1, 'Storage keys must not be empty.')
  .max(MAX_STORAGE_KEY_LENGTH)
  .refine((value) => !value.includes('/') && !value.includes('\0'), {
    message: 'Storage keys must not contain "/" or null bytes.',
  })
  // eslint-disable-next-line no-control-regex
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), {
    message: 'Storage keys must not contain control characters.',
  });

export const storageWriteSchema = z
  .object({
    value: z.unknown(),
    if_updated_at: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();

export const storageQuerySchema = z.object({
  key: storageKeySchema.optional(),
  prefix: z.string().max(MAX_STORAGE_KEY_LENGTH).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

export const storageClearSchema = z.object({}).strict();

/* -------------------- Phase 2: anchors (M12, CO-2, ED-4) -------------------- */

/**
 * Structured comment/edit-request anchors. One shape per artifact kind so a thread can be
 * re-located after re-renders (CO-2): Markdown text ranges, code lines, CSV cells, slide
 * numbers, and Excalidraw element ids.
 */
export const regionAnchorTargetSchema = z
  .object({
    selector: z.string().min(1).max(500),
    tag: z.string().min(1).max(32).optional(),
    offsetX: z.number().finite().min(0).max(1),
    offsetY: z.number().finite().min(0).max(1),
    offsetW: z.number().finite().gt(0).max(1),
    offsetH: z.number().finite().gt(0).max(1),
  })
  .strict();

export const regionAnchorSceneSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().positive(),
    height: z.number().finite().positive(),
  })
  .strict();

export const regionAnchorSchema = z
  .object({
    kind: z.literal('region'),
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    width: z.number().finite().gt(0).max(1),
    height: z.number().finite().gt(0).max(1),
    slideIndex: z.number().int().positive().optional(),
    scene: regionAnchorSceneSchema.optional(),
    target: regionAnchorTargetSchema.optional(),
    viewportWidth: z.number().int().positive().max(20_000).optional(),
    viewportHeight: z.number().int().positive().max(20_000).optional(),
    excerpt: z.string().max(500).optional(),
    label: z.string().max(200).optional(),
  })
  .strict();

export type RegionAnchorTarget = z.infer<typeof regionAnchorTargetSchema>;
export type RegionAnchorScene = z.infer<typeof regionAnchorSceneSchema>;
export type RegionAnchor = z.infer<typeof regionAnchorSchema>;

export const commentAnchorSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('markdown_range'),
      heading: z.string().max(300).optional(),
      quote: z.string().max(2000).optional(),
      start: z.number().int().nonnegative().optional(),
      end: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('code_line'),
      file: z.string().max(512).optional(),
      startLine: z.number().int().positive(),
      endLine: z.number().int().positive().optional(),
    })
    .strict(),
  z.object({ kind: z.literal('csv_cell'), row: z.number().int().nonnegative(), col: z.number().int().nonnegative() }).strict(),
  z.object({ kind: z.literal('slide'), index: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal('excalidraw_element'), elementId: z.string().min(1).max(200) }).strict(),
  z
    .object({
      kind: z.literal('board_card'),
      cardId: z.string().min(1).max(200),
      cardTitle: z.string().max(200).optional(),
    })
    .strict(),
  regionAnchorSchema,
]);

/* -------------------- Task board artifact (application/vnd.curio.board+json) -------------------- */

const BOARD_LINK_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const boardLinkSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(
    (value) => {
      if (value.startsWith('curio://')) {
        const slug = value.slice('curio://'.length);
        return slug.length >= 1 && slug.length <= 128 && BOARD_LINK_SLUG_RE.test(slug);
      }
      if (value.startsWith('/a/')) {
        const slug = value.slice('/a/'.length);
        return slug.length >= 1 && slug.length <= 128 && BOARD_LINK_SLUG_RE.test(slug);
      }
      try {
        const parsed = new URL(value);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password;
      } catch {
        return false;
      }
    },
    {
      message: 'Links must be curio://<slug>, /a/<slug>, or a valid http(s):// URL without embedded credentials.',
    },
  );

export const boardPrioritySchema = z.enum(['urgent', 'high', 'medium', 'low']);
export const boardCardTypeSchema = z.enum(['epic', 'task', 'subtask']);
export type BoardPriority = z.infer<typeof boardPrioritySchema>;

export const boardColumnSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(80),
  })
  .strict();

export const boardCardSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    column_id: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(200),
    /** Work item hierarchy level: epic, task (default), or subtask. */
    type: boardCardTypeSchema.optional(),
    /** Optional parent card ID (e.g. an epic for a task, or a task/epic for a subtask). */
    parent_id: z.string().trim().min(1).max(64).nullable().optional(),
    description: z.string().max(10000).optional(),
    /** Person email/name or @agent handle (e.g. "@pi-sec", "alice@company.com"). */
    assignee: z.string().trim().max(120).nullable().optional(),
    priority: boardPrioritySchema.nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(32)).max(12).optional(),
    /** Linked Curio artifacts or web URLs (curio://<slug>, /a/<slug>, or http(s)://). */
    links: z.array(boardLinkSchema).max(20).optional(),
  })
  .strict();

export const boardDocumentSchema = z
  .object({
    version: z.literal(1).default(1),
    columns: z.array(boardColumnSchema).min(1, 'Board must have at least one column.').max(20),
    cards: z.array(boardCardSchema).max(500).default([]),
  })
  .strict()
  .superRefine((doc, ctx) => {
    const columnIds = new Set<string>();
    for (let i = 0; i < doc.columns.length; i += 1) {
      const col = doc.columns[i]!;
      if (columnIds.has(col.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate column id "${col.id}".`,
          path: ['columns', i, 'id'],
        });
      } else {
        columnIds.add(col.id);
      }
    }

    const cardById = new Map<string, (typeof doc.cards)[number]>();
    for (let i = 0; i < doc.cards.length; i += 1) {
      const card = doc.cards[i]!;
      if (cardById.has(card.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate card id "${card.id}".`,
          path: ['cards', i, 'id'],
        });
      } else {
        cardById.set(card.id, card);
      }
      if (!columnIds.has(card.column_id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Card "${card.id}" references unknown column_id "${card.column_id}".`,
          path: ['cards', i, 'column_id'],
        });
      }
    }

    for (let i = 0; i < doc.cards.length; i += 1) {
      const card = doc.cards[i]!;
      const parentId = card.parent_id;
      if (parentId === undefined || parentId === null) continue;
      if (parentId === card.id) {
        ctx.addIssue({
          code: 'custom',
          message: `Card "${card.id}" cannot be its own parent.`,
          path: ['cards', i, 'parent_id'],
        });
        continue;
      }
      if (!cardById.has(parentId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Card "${card.id}" references unknown parent_id "${parentId}".`,
          path: ['cards', i, 'parent_id'],
        });
        continue;
      }
      const visited = new Set<string>([card.id]);
      let cursor: string | null | undefined = parentId;
      while (cursor !== undefined && cursor !== null) {
        if (visited.has(cursor)) {
          ctx.addIssue({
            code: 'custom',
            message: `Card "${card.id}" has a circular parent_id chain involving "${cursor}".`,
            path: ['cards', i, 'parent_id'],
          });
          break;
        }
        visited.add(cursor);
        cursor = cardById.get(cursor)?.parent_id;
      }
    }
  });

export type BoardColumn = z.infer<typeof boardColumnSchema>;
export type BoardCardType = z.infer<typeof boardCardTypeSchema>;
export type BoardCard = z.infer<typeof boardCardSchema>;
export type BoardDocument = z.infer<typeof boardDocumentSchema>;

/* -------------------- Always-on agent presence heartbeat -------------------- */

export const agentHeartbeatSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Agent name is required.')
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/, 'Agent name may only contain letters, numbers, ., _, and -.'),
    runner: z.string().trim().min(1).max(32).optional(),
    description: z.string().trim().max(160).nullable().optional(),
    catch_all: z.boolean().optional(),
    instance_id: z.string().trim().min(1).max(128).optional(),
    /** Optional model identifier configured for this agent (presence metadata). */
    model: z.string().trim().max(128).nullable().optional(),
    /** Optional machine hostname running this daemon (presence metadata). */
    host: z.string().trim().max(128).nullable().optional(),
    /** Number of currently active runs on this agent (presence metadata). */
    active_runs: z.number().finite().int().min(0).max(1000).optional(),
    /** Optional `curio-mcp` daemon version string (presence metadata). */
    daemon_version: z.string().trim().max(64).nullable().optional(),
  })
  .strict();

export const agentHeartbeatBatchSchema = z
  .object({
    agents: z.array(agentHeartbeatSchema).min(1).max(64),
  })
  .strict();

export type AgentHeartbeatBatchInput = z.infer<typeof agentHeartbeatBatchSchema>;

export const agentProgressPhaseSchema = z.enum(['thinking', 'working', 'done', 'cancelled', 'error']);
export type AgentProgressPhase = z.infer<typeof agentProgressPhaseSchema>;

export const agentProgressSchema = z
  .object({
    slug: z.string().trim().min(1, 'Artifact slug is required.').max(128),
    comment_id: z.string().trim().min(1, 'Comment id is required.').max(128),
    handle: z
      .string()
      .trim()
      .min(1, 'Agent handle is required.')
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/, 'Agent handle may only contain letters, numbers, ., _, and -.'),
    phase: agentProgressPhaseSchema,
    detail: z.string().max(160).optional(),
  })
  .strict();

export type AgentProgressInput = z.infer<typeof agentProgressSchema>;

/** Terminal status of a daemon run, persisted as an explainable summary on the comment. */
export const agentRunStatusSchema = z.enum(['done', 'error', 'cancelled']);
export type AgentRunStatus = z.infer<typeof agentRunStatusSchema>;

const AGENT_RUN_MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

/** Epoch-millisecond timestamps: integers in [0, Number.MAX_SAFE_INTEGER] (no NaN/Infinity). */
const epochMs = z.number().finite().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/**
 * `POST /api/v1/agents/run`: a daemon records how its run on a comment ended (duration, step
 * count, status, error). Same targeting rules as `agentProgressSchema`; the summary is the only
 * part of a run that is persisted (the live step feed stays ephemeral).
 */
export const agentRunSchema = z
  .object({
    slug: z.string().trim().min(1, 'Artifact slug is required.').max(128),
    comment_id: z.string().trim().min(1, 'Comment id is required.').max(128),
    handle: z
      .string()
      .trim()
      .min(1, 'Agent handle is required.')
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/, 'Agent handle may only contain letters, numbers, ., _, and -.'),
    status: agentRunStatusSchema,
    started_at: epochMs,
    ended_at: epochMs,
    duration_ms: z.number().finite().int().min(0).max(AGENT_RUN_MAX_DURATION_MS),
    step_count: z.number().finite().int().min(0).max(100_000),
    /** Failure reason, shown next to the ❌ reaction. Never includes the raw transcript. */
    error: z.string().trim().max(500).optional(),
    /** Optional model identifier used for this run (metadata only). */
    model: z.string().trim().max(128).optional(),
    /** Optional token telemetry emitted by the runner (metadata only). */
    input_tokens: z.number().finite().int().min(0).max(100_000_000).optional(),
    output_tokens: z.number().finite().int().min(0).max(100_000_000).optional(),
    cache_read_tokens: z.number().finite().int().min(0).max(100_000_000).optional(),
  })
  .strict()
  // A run cannot end before it starts; the server clamps the stored span defensively as well.
  .refine((run) => run.ended_at >= run.started_at, {
    message: 'ended_at must be greater than or equal to started_at.',
    path: ['ended_at'],
  });

export type AgentRunInput = z.infer<typeof agentRunSchema>;

export type CommentAnchor = z.infer<typeof commentAnchorSchema>;

/* ------------------------------------------------------------------ */
/* Version-specific browser checks (desktop + mobile, run in the        */
/* reviewer's browser). A record is keyed by the exact version and       */
/* carries only enums and bounded integers: never a message, URL,       */
/* selector, stack, or any other artifact-derived string (AC-8).        */
/* ------------------------------------------------------------------ */

export const BROWSER_CHECK_VIEWPORTS = ['desktop', 'mobile'] as const;
export type BrowserCheckViewport = (typeof BROWSER_CHECK_VIEWPORTS)[number];

export const browserCheckOutcomeSchema = z.enum(['pass', 'error', 'inconclusive']);
export type BrowserCheckOutcome = z.infer<typeof browserCheckOutcomeSchema>;

/** Coarse failure class; the only error detail a reviewer's browser may report. */
export const browserCheckErrorCategorySchema = z.enum([
  'runtime',
  'console',
  'resource',
  'layout',
  'timeout',
  'csp',
  'other',
]);
export type BrowserCheckErrorCategory = z.infer<typeof browserCheckErrorCategorySchema>;

/** Source positions are small non-negative integers, so nothing can hide in them. */
export const BROWSER_CHECK_MAX_POSITION = 1_000_000;

const checkPosition = z.number().int().min(0).max(BROWSER_CHECK_MAX_POSITION);

export const browserCheckErrorSchema = z
  .object({
    category: browserCheckErrorCategorySchema,
    line: checkPosition.nullable().optional(),
    column: checkPosition.nullable().optional(),
  })
  .strict();
export type BrowserCheckError = z.infer<typeof browserCheckErrorSchema>;

export const browserCheckViewportResultSchema = z
  .object({
    outcome: browserCheckOutcomeSchema,
    /** Required for `error`, optional for `inconclusive`, forbidden for `pass`. */
    error: browserCheckErrorSchema.nullable().optional(),
  })
  .strict()
  .refine((result) => result.outcome !== 'error' || result.error !== undefined, {
    message: 'An error outcome must carry an error category.',
    path: ['error'],
  })
  .refine((result) => result.outcome !== 'pass' || result.error == null, {
    message: 'A passing viewport cannot carry an error.',
    path: ['error'],
  });
export type BrowserCheckViewportResult = z.infer<typeof browserCheckViewportResultSchema>;

/** `POST /api/v1/artifacts/:slug/checks` body (web session, editor or above). */
export const browserCheckSubmitSchema = z
  .object({
    version: z.number().int().positive(),
    desktop: browserCheckViewportResultSchema,
    mobile: browserCheckViewportResultSchema,
  })
  .strict();
export type BrowserCheckSubmitInput = z.infer<typeof browserCheckSubmitSchema>;

/** `GET /api/v1/artifacts/:slug/checks?version=N` (defaults to the current version). */
export const browserCheckQuerySchema = z
  .object({ version: z.coerce.number().int().positive().optional() })
  .strict();
export type BrowserCheckQuery = z.infer<typeof browserCheckQuerySchema>;

/**
 * Bounded startup diagnostics collected inside a check frame (RD-10/CO-7). Every field is a
 * boolean or a non-negative integer: no text, tag, selector, URL, accessible name or error
 * message ever crosses the bridge. `sampled_nodes` is capped by `BROWSER_CHECK_MAX_DOM_SAMPLE`
 * and `truncated` says whether the cap was reached, so a huge document can never turn a check
 * into an unbounded DOM walk.
 */
export const BROWSER_CHECK_MAX_DOM_SAMPLE = 500;
const checkCount = z.number().int().min(0).max(BROWSER_CHECK_MAX_POSITION);
const sampleCount = z.number().int().min(0).max(BROWSER_CHECK_MAX_DOM_SAMPLE);

export const browserCheckDiagnosticsSchema = z
  .object({
    /** Characters of visible text found in the sampled DOM (0 means none was seen). */
    visible_text_chars: checkCount,
    /** Rendered images, SVG roots, canvases, videos, audio, pictures, iframes and embeds. */
    visible_media: sampleCount,
    /** DOM nodes visited before the sample cap (or the walk end). */
    sampled_nodes: sampleCount,
    /** True when the DOM sample cap or the text-character cap ended the walk early. */
    truncated: z.boolean(),
    /** Rendered interactive controls that were sampled. */
    interactive_total: sampleCount,
    /** Sampled interactive controls with no accessible name found by the heuristic. */
    interactive_unnamed: sampleCount,
    /** Rendered images that were sampled. */
    images_total: sampleCount,
    /** Sampled images without an `alt` attribute (an empty `alt` is decorative, not missing). */
    images_without_alt: sampleCount,
    /** True when the document root has no non-empty `lang` attribute. */
    lang_missing: z.boolean(),
  })
  .strict()
  .superRefine((diagnostics, ctx) => {
    // Counts are nested facts: a control or image can never exceed the nodes that were sampled,
    // and an unnamed/missing-alt subset can never exceed its total. Reject inconsistent telemetry
    // instead of describing a state the frame could not have observed.
    const inconsistent = (path: keyof typeof diagnostics, value: number, maximum: number, message: string): void => {
      if (value > maximum) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    };
    inconsistent('visible_media', diagnostics.visible_media, diagnostics.sampled_nodes, 'visible_media exceeds sampled_nodes.');
    inconsistent('interactive_total', diagnostics.interactive_total, diagnostics.sampled_nodes, 'interactive_total exceeds sampled_nodes.');
    inconsistent('images_total', diagnostics.images_total, diagnostics.sampled_nodes, 'images_total exceeds sampled_nodes.');
    inconsistent(
      'interactive_unnamed',
      diagnostics.interactive_unnamed,
      diagnostics.interactive_total,
      'interactive_unnamed exceeds interactive_total.',
    );
    inconsistent(
      'images_without_alt',
      diagnostics.images_without_alt,
      diagnostics.images_total,
      'images_without_alt exceeds images_total.',
    );
    if (diagnostics.visible_text_chars > 0 && diagnostics.sampled_nodes === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visible_text_chars'], message: 'Text cannot be observed in an empty sample.' });
    }
  });
export type BrowserCheckDiagnostics = z.infer<typeof browserCheckDiagnosticsSchema>;

/* ------------------------------------------------------------------ */
/* Explicit source pins: an artifact declares that it was checked       */
/* against an exact version of another artifact. Pins are declared by   */
/* editors independently of the inferred `curio://` backlink index and  */
/* are only shown to viewers who can read the source's history.         */
/* ------------------------------------------------------------------ */

/** Upper bound on declared source pins per artifact (AI-7: limit errors name it). */
export const MAX_DEPENDENCIES_PER_ARTIFACT = 50;

/** `PUT /api/v1/artifacts/:slug/dependencies`; omitting `version` pins the source's current version. */
export const dependencyUpsertSchema = z
  .object({
    source: slugSchema,
    version: z.coerce.number().int().positive().optional(),
  })
  .strict();
export type DependencyUpsertInput = z.infer<typeof dependencyUpsertSchema>;

/** `current`: the pinned version is still the source's latest; `changed`: the source has moved on. */
export const dependencyStatusSchema = z.enum(['current', 'changed']);
export type DependencyStatus = z.infer<typeof dependencyStatusSchema>;

export const createCommentSchema = z
  .object({
    body: z.string().trim().min(1, 'Comment body is required.').max(10000),
    parent_id: z.string().uuid().optional(),
    anchor: commentAnchorSchema.optional(),
    /** "Send to agent": emit an MCP resource update even without an @agent mention (CO-4). */
    send_to_agent: z.boolean().optional(),
  })
  .strict();

export const updateCommentSchema = z
  .object({
    body: z.string().trim().min(1, 'Comment body is required.').max(10000),
  })
  .strict();

export const pendingEditStatusSchema = z.enum(['open', 'resolved', 'dismissed']);

/* ------------------------- Phase 2: exports (M15) ------------------------ */

export const pdfExportOptionsSchema = z
  .object({
    layout: z.enum(PDF_LAYOUTS).optional(),
    page_size: z.enum(PDF_PAGE_SIZES).optional(),
    orientation: z.enum(PDF_ORIENTATIONS).optional(),
    media: z.enum(PDF_MEDIA_MODES).optional(),
  })
  .strict();

export const exportRequestSchema = z
  .object({
    format: z.enum(EXPORT_FORMATS),
    version: z.number().int().positive().optional(),
    pdf: pdfExportOptionsSchema.optional(),
    /** Script-stripped DOM snapshot from the web viewer for React/HTML PDF and PNG exports. */
    rendered_html: z.string().min(1).max(MAX_RENDERED_HTML_BYTES).optional(),
  })
  .strict();

export const bulkExportSchema = z
  .object({ scope: z.enum(['mine', 'shared']).default('mine') })
  .strict();

export const createPendingEditSchema = z
  .object({
    anchor: commentAnchorSchema,
    excerpt: z.string().trim().min(1, 'Select something to edit.').max(2000),
    instruction: z.string().trim().min(1, 'Describe the change you want.').max(5000),
  })
  .strict();

export const updatePendingEditSchema = z
  .object({
    status: z.enum(['resolved', 'dismissed']),
    resolved_version: z.number().int().positive().optional(),
  })
  .strict();

/** PUT /api/v1/admin/policies (AD-1, AD-2). */
export const policyUpdateSchema = z
  .object({
    POLICY_PUBLIC_LINKS: z.boolean().optional(),
    POLICY_EMAIL_DOMAINS: z.array(z.string().trim().toLowerCase()).max(50).optional(),
    POLICY_AGENT_SHARE_CONFIRMATION: z.enum(['all', 'external', 'off']).optional(),
    POLICY_EDITORS_CAN_INVITE: z.boolean().optional(),
    /** AUTH-7: SSO-only domains and the per-invite delivery override. */
    POLICY_SSO_DOMAINS: z.array(z.string().trim().toLowerCase()).max(50).optional(),
    POLICY_INVITE_DELIVERY_OVERRIDE: z.boolean().optional(),
    CDN_ALLOWLIST: z.array(z.string().trim()).max(50).optional(),
    CAP_DOWNLOADS: z.boolean().optional(),
    CAP_STORAGE: z.boolean().optional(),
    CAP_AI_COMPLETE: z.boolean().optional(),
    CAP_CONNECTORS: z.boolean().optional(),
    MAX_CONTENT_BYTES: z.number().int().positive().optional(),
    MAX_RENDERED_BYTES: z.number().int().positive().optional(),
    MAX_ASSET_BYTES: z.number().int().positive().optional(),
    MAX_USER_ASSET_BYTES: z.number().int().nonnegative().optional(),
    MAX_VERSIONS_PER_ARTIFACT: z.number().int().nonnegative().max(10_000).optional(),
    MAX_STORAGE_BYTES: z.number().int().positive().optional(),
    MAX_STORAGE_VALUE_BYTES: z.number().int().min(1024).max(1_048_576).optional(),
    MAX_BUNDLE_FILES: z.number().int().positive().max(500).optional(),
    MAX_GRANTS_PER_ARTIFACT: z.number().int().positive().max(500).optional(),
    MAX_DOWNLOAD_BYTES: z.number().int().positive().optional(),
    INVITE_EXPIRY_DAYS: z.number().int().positive().max(365).optional(),
    RETENTION_PURGE_GRACE_DAYS: z.number().int().min(0).max(365).optional(),
    // UI-UX U2: workspace branding (public metadata, operator-editable).
    BRAND_NAME: z.string().trim().min(1).max(60).optional(),
    BRAND_BANNER_TEXT: z.string().trim().max(200).optional(),
    BRAND_BANNER_TONE: z.enum(['neutral', 'info', 'warning']).optional(),
    BRAND_LOGO_URL: z
      .string()
      .trim()
      .max(500)
      .refine((v) => v === '' || v.startsWith('/') || /^https?:\/\//i.test(v), {
        message: 'BRAND_LOGO_URL must be empty, a same-origin /path, or an http(s) URL.',
      })
      .optional(),
    BRAND_FAVICON_URL: z
      .string()
      .trim()
      .max(500)
      .refine((v) => v === '' || v.startsWith('/') || /^https?:\/\//i.test(v), {
        message: 'BRAND_FAVICON_URL must be empty, a same-origin /path, or an http(s) URL.',
      })
      .optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'No policy keys supplied.' });

export const offboardSchema = z
  .object({
    /** New owner for the offboarded user's artifacts, by user id (UUID). */
    transfer_to: z.string().uuid().optional(),
    /** New owner by primary email or verified alias (the admin console's email picker). */
    transfer_to_email: emailSchema.optional(),
    reason: z.string().trim().max(500).optional(),
    /** Delete artifacts under legal hold too (audited as an override). Without it, held artifacts are left in place. */
    force_legal_hold: z.boolean().optional(),
  })
  .strict()
  .refine((value) => !(value.transfer_to && value.transfer_to_email), {
    message: 'Provide either transfer_to or transfer_to_email, not both.',
    path: ['transfer_to_email'],
  });

/**
 * `GET /api/v1/admin/users` — operator-only user search. `q` matches the primary email,
 * display name, and verified aliases (email, name, and alias substrings); an empty `q`
 * lists users by email.
 */
export const adminUserSearchQuerySchema = z
  .object({
    q: z.string().trim().max(200).default(''),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

/**
 * `GET /api/v1/admin/audit` — operator audit log search and pagination.
 * Preserves exact `action` / `actor` / `before_id` parameters alongside server-side
 * explorer filters (`action_query`, `action_prefixes`, `actor_query`, `offset`).
 */
export const adminAuditQuerySchema = z
  .object({
    artifact: z.string().trim().min(1).max(200).optional(),
    action: z.string().trim().min(1).max(200).optional(),
    action_query: z.string().trim().max(200).optional(),
    action_prefixes: z.string().trim().max(300).optional(),
    actor: z.string().trim().min(1).max(200).optional(),
    actor_query: z.string().trim().max(200).optional(),
    from: z.coerce.number().int().min(0).optional(),
    to: z.coerce.number().int().min(0).optional(),
    limit: z.coerce.number().int().min(1).max(1000).optional(),
    offset: z.coerce.number().int().min(0).optional(),
    before_id: z.coerce.number().int().min(1).optional(),
  })
  .strict();

export const takedownSchema = z
  .object({
    reason: z.string().trim().min(1).max(500),
    /** Take down even if the artifact is under legal hold (audited as an override). */
    force_legal_hold: z.boolean().optional(),
  })
  .strict();

export const transferSchema = z.object({ to_user_id: z.string().uuid() }).strict();

export const magicLinkRequestSchema = z
  .object({
    email: emailSchema,
    artifact_id: z.string().uuid().optional(),
    redirect_to: z.string().max(512).optional(),
  })
  .strict();

/**
 * Local part of a `<local>@localhost` dev address (AUTH-1.3): 1–64 characters, starting with an
 * alphanumeric and continuing with alphanumerics, dots, underscores, `+` or `-`.
 */
const LOCALHOST_EMAIL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/;

/**
 * Email accepted by local sign-in: any `emailSchema` value, or a strict `<local>@localhost`
 * dev address (no `..` in the local part). Normalised (trimmed, lowercased) on the way out.
 */
export const localEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(320, 'Email must be 320 characters or fewer.')
  .refine(
    (value) =>
      emailSchema.safeParse(value).success ||
      (value.endsWith('@localhost') &&
        LOCALHOST_EMAIL_RE.test(value.slice(0, -'@localhost'.length)) &&
        !value.includes('..')),
    { message: 'Email must be a valid address, or name@localhost for local development.' },
  );

/** POST /auth/local-login: an omitted or blank `email` falls back to the configured dev user. */
export const localLoginRequestSchema = z
  .object({
    email: z
      .string()
      .optional()
      .transform((value) => (value?.trim() ? value : undefined))
      .pipe(localEmailSchema.optional()),
  })
  .strict();

/* ------------------------------------------------------------------ */
/* Phase 3: operator-managed MCP connectors (RT-7).                    */
/* ------------------------------------------------------------------ */

export const connectorNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Connector names are lowercase letters, digits, dashes, or underscores.');

const connectorUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }, { message: 'Connector URLs must be absolute http(s) endpoints.' });

export const connectorCreateSchema = z
  .object({
    name: connectorNameSchema,
    url: connectorUrlSchema,
    auth_kind: z.enum(['none', 'bearer', 'forward_user_jwt']),
    /** Environment variable name holding the bearer secret (never the secret itself). */
    auth_secret_ref: z
      .string()
      .trim()
      .max(128)
      .regex(/^[A-Z][A-Z0-9_]*$/, 'auth_secret_ref is an environment variable name like CONNECTOR_GITHUB_TOKEN.')
      .optional(),
    allowed_tools: z.array(z.string().trim().min(1).max(128)).max(200),
    enabled: z.boolean().optional(),
  })
  .strict();

export const connectorUpdateSchema = connectorCreateSchema.partial().strict();

export const groupSourceSchema = z.enum(['local', 'scim', 'plugin', 'oidc']);

export const groupCreateSchema = z
  .object({
    name: groupNameSchema,
    source: groupSourceSchema.optional(),
  })
  .strict();

export const groupRenameSchema = z.object({ name: groupNameSchema }).strict();

export const groupMemberSchema = z
  .object({
    user_id: z.string().uuid().optional(),
    email: emailSchema.optional(),
  })
  .strict()
  .refine((value) => Boolean(value.user_id ?? value.email), {
    message: 'Provide user_id or email.',
  });

export const embedToggleSchema = z.object({ embed_enabled: z.boolean() }).strict();
export const publicNoticeToggleSchema = z.object({ public_notice_enabled: z.boolean() }).strict();
export const focusModeDefaultSchema = z.object({ focus_mode_default: z.boolean() }).strict();

export const legalHoldSchema = z
  .object({
    held: z.boolean(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

export const retentionRunSchema = z.object({ dry_run: z.boolean().optional() }).strict();

export const scimTokenCreateSchema = z
  .object({ name: z.string().trim().min(1).max(100) })
  .strict();

export const connectorCallSchema = z
  .object({
    tool: connectorToolRefSchema,
    args: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/* ------------------------------------------------------------------ */
/* Phase 4: staged edit proposals (M24).                               */
/* ------------------------------------------------------------------ */

/** One search-and-replace hunk applied against the proposal's base version. */
export const proposalPatchSchema = z
  .object({
    file: z.string().min(1).max(512).optional(),
    search: z.string(),
    replace: z.string(),
  })
  .strict();

export const proposalStatusSchema = z.enum(['open', 'merged', 'rejected', 'superseded']);

/** POST /api/v1/artifacts/:slug/proposals and `curio_propose`. */
export const createProposalSchema = z
  .object({
    base_version: z.number().int().positive().optional(),
    title: z.string().trim().min(1, 'Give the proposal a title.').max(200).optional(),
    summary: z.string().trim().max(2000).optional(),
    content: z.string().optional(),
    files: filesSchema.optional(),
    patches: z.array(proposalPatchSchema).min(1).max(200).optional(),
    change_note: z.string().trim().max(500).optional(),
    /**
     * The proposal this one explicitly replaces with changed content (0037 lineage). The
     * predecessor must live on the same artifact and be visible to the caller; it is never
     * modified or resolved by the revision.
     */
    revises_proposal_id: z.string().trim().min(1).max(64).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasPatches = value.patches !== undefined;
    const hasContent = typeof value.content === 'string' && value.content.length > 0;
    const hasFiles = value.files !== undefined;
    if (hasPatches && (hasContent || hasFiles)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide either patches or content/files, not both.',
        path: ['patches'],
      });
    }
    if (!hasPatches && !hasContent && !hasFiles) {
      ctx.addIssue({ code: 'custom', message: 'Provide patches or content/files.', path: ['content'] });
    }
    if (hasContent && hasFiles) {
      ctx.addIssue({ code: 'custom', message: 'Provide either content or files, not both.', path: ['files'] });
    }
  });

export const mergeProposalSchema = z
  .object({
    /** Reviewer override for a proposal whose base version is no longer current. */
    force: z.boolean().optional(),
  })
  .strict();

export const rejectProposalSchema = z
  .object({ reason: z.string().trim().max(500).optional() })
  .strict();

export const proposalLockSchema = z.object({ agent_proposal_lock: z.boolean() }).strict();

export const proposalListQuerySchema = z.object({
  status: z.union([proposalStatusSchema, z.literal('all')]).default('open'),
});

/**
 * `POST /api/v1/artifacts/:slug/proposals/:id/reapply` and `curio_proposal_reapply`: the
 * original hunks of a stale or superseded patch proposal are applied again, each exactly
 * once, onto the version the caller saw. A different live version answers `409
 * version_conflict`; nothing is ever force-merged and the original is left untouched.
 */
export const reapplyProposalSchema = z
  .object({
    /** The artifact's live `current_version` as the caller last read it. */
    expected_current_version: z.number().int().positive(),
  })
  .strict();
export type ReapplyProposalInput = z.infer<typeof reapplyProposalSchema>;

/** Why a proposal's original hunks cannot be reapplied; null when they can. */
export const proposalReapplyBlockReasonSchema = z.enum([
  /** Staged from `content`/`files` (or predates migration 0037): no hunks to apply again. */
  'no_patches',
  /** Still open against the current version: it can be merged as is, nothing to reapply. */
  'not_stale',
  'merged',
  'rejected',
]);
export type ProposalReapplyBlockReason = z.infer<typeof proposalReapplyBlockReasonSchema>;

/** Sides of a proposal preview: the exact base version or the exact staged payload. */
export const proposalRenderSideSchema = z.enum(['base', 'staged']);
export type ProposalRenderSideName = z.infer<typeof proposalRenderSideSchema>;

/**
 * `POST /api/v1/artifacts/:slug/proposals/:id/checks` body (web reviewer session only). The
 * digest binds the findings to the exact staged payload the reviewer's browser rendered (the
 * `content_sha256` of the render-doc descriptor), so a run can never be filed against output
 * that differs from what is stored.
 */
export const proposalCheckSubmitSchema = browserCheckSubmitSchema
  .omit({ version: true })
  .extend({
    content_sha256: z.string().regex(/^[0-9a-f]{64}$/, 'content_sha256 must be a lowercase hex SHA-256 digest.'),
  })
  .strict();
export type ProposalCheckSubmitInput = z.infer<typeof proposalCheckSubmitSchema>;

/* ------------------------------------------------------------------ */
/* Phase 4: reactions, mentions & activity (M25).                      */
/* ------------------------------------------------------------------ */

export type ReactionEmojiCategory = 'Quick' | 'Smileys' | 'Work' | 'Status' | 'Celebrate';

export interface ReactionEmojiEntry {
  readonly emoji: string;
  readonly name: string;
  readonly category: ReactionEmojiCategory;
  readonly keywords: string;
}

export const REACTION_EMOJI_CATEGORIES: readonly ReactionEmojiCategory[] = [
  'Quick',
  'Smileys',
  'Work',
  'Status',
  'Celebrate',
] as const;

/** Categorized allowlisted reaction catalog for the comment emoji picker (M25). */
export const REACTION_EMOJI_CATALOG = [
  // Quick
  { emoji: '👍', name: 'Thumbs up', category: 'Quick', keywords: 'like yes approve ok +1' },
  { emoji: '👎', name: 'Thumbs down', category: 'Quick', keywords: 'dislike no -1' },
  { emoji: '❤️', name: 'Heart', category: 'Quick', keywords: 'love like favorite' },
  { emoji: '🔥', name: 'Fire', category: 'Quick', keywords: 'hot lit great awesome' },
  { emoji: '🎉', name: 'Party popper', category: 'Quick', keywords: 'tada celebrate congrats' },
  { emoji: '🚀', name: 'Rocket', category: 'Quick', keywords: 'ship launch fast deploy' },
  { emoji: '👀', name: 'Eyes', category: 'Quick', keywords: 'look review watching' },
  { emoji: '✅', name: 'Check mark', category: 'Quick', keywords: 'done approved complete yes' },
  { emoji: '❓', name: 'Question', category: 'Quick', keywords: 'ask help unclear' },
  { emoji: '💯', name: 'Hundred', category: 'Quick', keywords: '100 perfect agree' },
  { emoji: '🙌', name: 'Raising hands', category: 'Quick', keywords: 'hooray praise thanks' },
  { emoji: '👏', name: 'Clap', category: 'Quick', keywords: 'applause bravo nice' },
  // Smileys
  { emoji: '😀', name: 'Grinning', category: 'Smileys', keywords: 'happy smile' },
  { emoji: '😊', name: 'Smiling', category: 'Smileys', keywords: 'blush happy warm' },
  { emoji: '😁', name: 'Beaming', category: 'Smileys', keywords: 'grin excited' },
  { emoji: '😂', name: 'Joy', category: 'Smileys', keywords: 'laugh funny lol' },
  { emoji: '🤣', name: 'Rolling laugh', category: 'Smileys', keywords: 'rofl hilarious funny' },
  { emoji: '😉', name: 'Wink', category: 'Smileys', keywords: 'wink sly' },
  { emoji: '😍', name: 'Heart eyes', category: 'Smileys', keywords: 'love adore' },
  { emoji: '🥳', name: 'Partying', category: 'Smileys', keywords: 'celebrate birthday' },
  { emoji: '😎', name: 'Cool', category: 'Smileys', keywords: 'sunglasses smooth' },
  { emoji: '🤔', name: 'Thinking', category: 'Smileys', keywords: 'hmm consider ponder' },
  { emoji: '🤨', name: 'Raised eyebrow', category: 'Smileys', keywords: 'skeptical doubt' },
  { emoji: '😮', name: 'Surprised', category: 'Smileys', keywords: 'wow oh' },
  { emoji: '😢', name: 'Sad', category: 'Smileys', keywords: 'tear cry sorry' },
  { emoji: '😭', name: 'Loudly crying', category: 'Smileys', keywords: 'sob' },
  { emoji: '😤', name: 'Triumph', category: 'Smileys', keywords: 'determined huff' },
  { emoji: '🤯', name: 'Mind blown', category: 'Smileys', keywords: 'shocked amazed' },
  { emoji: '🙏', name: 'Thank you', category: 'Smileys', keywords: 'please thanks grateful' },
  { emoji: '🤝', name: 'Handshake', category: 'Smileys', keywords: 'deal agree partner' },
  // Work
  { emoji: '💡', name: 'Light bulb', category: 'Work', keywords: 'idea tip insight' },
  { emoji: '⚡', name: 'Lightning', category: 'Work', keywords: 'fast performance zap' },
  { emoji: '🛠️', name: 'Hammer and wrench', category: 'Work', keywords: 'build tools fix' },
  { emoji: '🔧', name: 'Wrench', category: 'Work', keywords: 'fix config repair' },
  { emoji: '🧪', name: 'Test tube', category: 'Work', keywords: 'test experiment qa' },
  { emoji: '🐛', name: 'Bug', category: 'Work', keywords: 'issue defect debug' },
  { emoji: '🔒', name: 'Locked', category: 'Work', keywords: 'security private auth' },
  { emoji: '🔑', name: 'Key', category: 'Work', keywords: 'access secret token' },
  { emoji: '📌', name: 'Pushpin', category: 'Work', keywords: 'pin important note' },
  { emoji: '📎', name: 'Paperclip', category: 'Work', keywords: 'attach file link' },
  { emoji: '📝', name: 'Memo', category: 'Work', keywords: 'write docs edit note' },
  { emoji: '📋', name: 'Clipboard', category: 'Work', keywords: 'copy checklist spec' },
  { emoji: '📊', name: 'Bar chart', category: 'Work', keywords: 'metrics data dashboard' },
  { emoji: '📈', name: 'Chart increasing', category: 'Work', keywords: 'growth up trend' },
  { emoji: '📉', name: 'Chart decreasing', category: 'Work', keywords: 'drop down latency' },
  { emoji: '🧭', name: 'Compass', category: 'Work', keywords: 'direction navigate' },
  { emoji: '🎯', name: 'Bullseye', category: 'Work', keywords: 'target goal accurate' },
  { emoji: '⏱️', name: 'Stopwatch', category: 'Work', keywords: 'time speed deadline' },
  // Status
  { emoji: '✔️', name: 'Check', category: 'Status', keywords: 'yes ok verified' },
  { emoji: '❌', name: 'Cross mark', category: 'Status', keywords: 'no fail reject' },
  { emoji: '⚠️', name: 'Warning', category: 'Status', keywords: 'caution alert risk' },
  { emoji: '🚫', name: 'Prohibited', category: 'Status', keywords: 'blocked forbidden no' },
  { emoji: '🔴', name: 'Red circle', category: 'Status', keywords: 'critical blocker error' },
  { emoji: '🟠', name: 'Orange circle', category: 'Status', keywords: 'high warning' },
  { emoji: '🟡', name: 'Yellow circle', category: 'Status', keywords: 'medium pending' },
  { emoji: '🟢', name: 'Green circle', category: 'Status', keywords: 'healthy pass ok' },
  { emoji: '🔵', name: 'Blue circle', category: 'Status', keywords: 'info status' },
  { emoji: '🟣', name: 'Purple circle', category: 'Status', keywords: 'feature custom' },
  { emoji: '⭐', name: 'Star', category: 'Status', keywords: 'favorite highlight' },
  { emoji: '🌟', name: 'Glowing star', category: 'Status', keywords: 'shine great' },
  { emoji: '✨', name: 'Sparkles', category: 'Status', keywords: 'polish clean magic' },
  { emoji: '💬', name: 'Speech balloon', category: 'Status', keywords: 'comment chat discuss' },
  { emoji: '📣', name: 'Megaphone', category: 'Status', keywords: 'announce broadcast' },
  { emoji: '🔔', name: 'Bell', category: 'Status', keywords: 'notify alert ping' },
  { emoji: '🏷️', name: 'Label', category: 'Status', keywords: 'tag category' },
  { emoji: '🔗', name: 'Link', category: 'Status', keywords: 'url reference' },
  // Celebrate
  { emoji: '🏆', name: 'Trophy', category: 'Celebrate', keywords: 'win award champion' },
  { emoji: '🥇', name: 'Gold medal', category: 'Celebrate', keywords: 'first win best' },
  { emoji: '🎁', name: 'Wrapped gift', category: 'Celebrate', keywords: 'present bonus' },
  { emoji: '🎈', name: 'Balloon', category: 'Celebrate', keywords: 'party fun' },
  { emoji: '☕', name: 'Coffee', category: 'Celebrate', keywords: 'break morning cafe' },
  { emoji: '🍕', name: 'Pizza', category: 'Celebrate', keywords: 'food lunch team' },
  { emoji: '🌱', name: 'Seedling', category: 'Celebrate', keywords: 'grow new start' },
  { emoji: '🌈', name: 'Rainbow', category: 'Celebrate', keywords: 'bright colorful' },
  { emoji: '☀️', name: 'Sun', category: 'Celebrate', keywords: 'bright sunny day' },
  { emoji: '🌙', name: 'Moon', category: 'Celebrate', keywords: 'night dark' },
  { emoji: '💎', name: 'Gem', category: 'Celebrate', keywords: 'quality rare polish' },
  { emoji: '🧠', name: 'Brain', category: 'Celebrate', keywords: 'smart think ai' },
] as const satisfies readonly ReactionEmojiEntry[];

/** Allowlisted reaction set derived from the full categorized catalog. */
// SAFETY: REACTION_EMOJI_CATALOG is a non-empty const tuple of emoji entries.
export const REACTION_EMOJIS = REACTION_EMOJI_CATALOG.map((entry) => entry.emoji) as unknown as readonly [
  (typeof REACTION_EMOJI_CATALOG)[number]['emoji'],
  ...(typeof REACTION_EMOJI_CATALOG)[number]['emoji'][],
];

export const reactionSchema = z
  .object({
    // SAFETY: REACTION_EMOJIS is a non-empty readonly tuple; only mutability differs.
    emoji: z.enum(REACTION_EMOJIS as unknown as [string, ...string[]]),
  })
  .strict();

export const activityQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/* ------------------------------------------------------------------ */
/* Personal review inbox: open mentions, reviewable proposals, live    */
/* confirmations for one signed-in human (never the general activity   */
/* feed). Inputs for `GET /api/v1/inbox`, `DELETE /api/v1/inbox/mentions/:id`, */
/* and the exact comment-thread read.                                   */
/* ------------------------------------------------------------------ */

export const inboxQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    /** Opaque keyset cursor returned as `next_cursor` by the previous page. */
    cursor: z.string().min(1).max(2000).optional(),
  })
  .strict();

export type InboxQuery = z.infer<typeof inboxQuerySchema>;

/** `:id` of `DELETE /api/v1/inbox/mentions/:id` — the mentioned comment's id. */
export const inboxMentionDismissSchema = z.object({ id: z.string().uuid() }).strict();

/** `:id` of `GET /api/v1/artifacts/:slug/comments/:id/thread`. */
export const commentThreadParamsSchema = z.object({ id: z.string().uuid() }).strict();

/* ------------------------------------------------------------------ */
/* Phase 4: templates & backlinks (M27).                               */
/* ------------------------------------------------------------------ */


export const templateVisibilitySchema = z.enum(['workspace', 'shared']);
export type TemplateVisibility = z.infer<typeof templateVisibilitySchema>;

export const templateToggleSchema = z
  .object({
    is_template: z.boolean(),
    /** Cleared (null) when the artifact stops being a template. */
    category: templateCategorySchema.nullable().optional(),
    /** Workspace-wide (all signed-in users/agents) vs shared-only visibility. */
    visibility: templateVisibilitySchema.optional(),
  })
  .strict();

export const saveAsTemplateSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    category: templateCategorySchema.nullable().optional(),
    visibility: templateVisibilitySchema.default('workspace'),
  })
  .strict();

export const instantiateSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    icon: z.string().trim().max(64).optional(),
    description: z.string().trim().max(2000).optional(),
  })
  .strict();

/* ------------------------------------------------------------------ */
/* Phase 4: living auto-refreshing dashboards (M28).                   */
/* ------------------------------------------------------------------ */

export const refreshTargetKindSchema = z.enum(['bundle_file', 'storage_key']);

export const refreshConfigureSchema = z
  .object({
    connector_tool: connectorToolRefSchema,
    args: z.record(z.string(), z.unknown()).optional(),
    target_kind: refreshTargetKindSchema,
    target_key: z.string().trim().min(1, 'Name the file or storage key to update.').max(512),
    /** `0` means on-demand only; otherwise at least REFRESH_MIN_INTERVAL_SECONDS. */
    interval_seconds: z.number().int().nonnegative().max(2_592_000).default(0),
    enabled: z.boolean().default(true),
  })
  .strict();

export type CreateProposalInput = z.infer<typeof createProposalSchema>;
export type ProposalPatch = z.infer<typeof proposalPatchSchema>;
export type RefreshConfigureInput = z.infer<typeof refreshConfigureSchema>;
export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];

/* ------------------------------------------------------------------ */
/* MessageChannel bridge (RD-6). Parent validates every frame message. */
/* ------------------------------------------------------------------ */

export const MAX_BRIDGE_FILENAME = 200;

export const bridgeDownloadSchema = z
  .object({
    type: z.literal('curio:download'),
    request_id: z.string().min(1).max(64),
    filename: z.string().min(1).max(MAX_BRIDGE_FILENAME),
    mime: z.string().min(1).max(200).optional(),
    data: z.string().max(64 * 1024 * 1024),
    encoding: z.enum(['utf8', 'base64']).optional(),
  })
  .strict();

export const bridgeReadySchema = z.object({ type: z.literal('curio:ready') }).strict();

/**
 * The opaque colour at the artifact's edges (rgb()/rgba() from getComputedStyle, or
 * `transparent`). Lets the host add an adaptive contrast edge when an edge-to-edge app's
 * background blends into the surrounding chrome. Purely presentational; never content.
 */
export const bridgeAppearanceSchema = z
  .object({
    type: z.literal('curio:appearance'),
    background: z
      .string()
      .max(64)
      .regex(/^(?:rgba?\(\s*\d{1,3}(?:\.\d+)?\s*,\s*\d{1,3}(?:\.\d+)?\s*,\s*\d{1,3}(?:\.\d+)?\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)|transparent)$/),
  })
  .strict();

/**
 * Gallery card picture: the thumbnail frame rasterizes itself and sends pixels only, never markup.
 * The host shows it as an inert `<img>`, so a later visit does not have to run the app again.
 */
export const MAX_THUMBNAIL_PICTURE_CHARS = 600_000;
export const bridgeThumbnailSchema = z
  .object({
    type: z.literal('curio:thumbnail'),
    image: z
      .string()
      .max(MAX_THUMBNAIL_PICTURE_CHARS)
      .regex(/^data:image\/(?:webp|png);base64,[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();

// Artifact-local URL state, not a navigation target or other page state.
export const artifactFragmentSchema = z.string().max(512).regex(/^(?:[\w/-]|%[\da-fA-F]{2})*$/);
const bridgeFragmentSubscribeSchema = z.object({ type: z.literal('curio:fragment:subscribe') }).strict();
const bridgeFragmentSetSchema = z.object({
  type: z.literal('curio:fragment:set'),
  fragment: artifactFragmentSchema,
}).strict();

export const bridgeErrorSchema = z
  .object({
    type: z.literal('curio:error'),
    message: z.string().max(8000),
    stack: z.string().max(16000).optional(),
    source: z.string().max(2000).optional(),
    line: z.number().optional(),
    column: z.number().optional(),
  })
  .strict();

export const bridgeCspSchema = z
  .object({
    type: z.literal('curio:csp-violation'),
    blocked_uri: z.string().max(2000),
    directive: z.string().max(2000),
    disposition: z.string().max(100).optional(),
  })
  .strict();

/** `window.curio.storage.*` request (ST-3, ST-6). The sandbox never sends an artifact id. */
export const bridgeStorageSchema = z
  .object({
    type: z.literal('curio:storage'),
    request_id: z.string().min(1).max(64),
    op: z.enum(['get', 'set', 'delete', 'list', 'clear']),
    key: storageKeySchema.optional(),
    prefix: z.string().max(MAX_STORAGE_KEY_LENGTH).optional(),
    value: z.unknown().optional(),
    if_updated_at: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();

/** Longest external link URL the host accepts over the bridge. */
export const MAX_BRIDGE_LINK_URL_LENGTH = 2048;

// eslint-disable-next-line no-control-regex
const ASCII_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Destination of a `curio:open-link` request: an explicit `http://` or `https://` URL with
 * no embedded credentials (`https://trusted.example@evil.example` spoofs), control
 * characters, or excess length. Relative, protocol-relative, `#fragment`, `javascript:`,
 * `data:`, and `blob:` targets are rejected: the frame keeps handling those itself. Returns
 * the canonical `URL.href`, or `null` when the value is not a safe external link.
 */
export function parseSafeExternalUrl(raw: string): string | null {
  const value = raw.trim();
  if (value === '' || ASCII_CONTROL_CHARS.test(value) || !/^https?:\/\//i.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.hostname === '' || parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.href.length > MAX_BRIDGE_LINK_URL_LENGTH) return null;
  return parsed.href;
}

/**
 * `curio:open-link`: a sandboxed artifact clicked an external http(s) link it cannot open
 * itself. No artifact capability gates the request; the host re-validates the URL, shows the
 * destination for the viewer's confirmation, and only then opens it in a new tab.
 */
export const bridgeOpenLinkSchema = z
  .object({
    type: z.literal('curio:open-link'),
    url: z
      .string()
      .min(1)
      .max(MAX_BRIDGE_LINK_URL_LENGTH)
      .refine((value) => parseSafeExternalUrl(value) !== null, 'Must be an absolute http(s) URL without credentials'),
  })
  .strict();

/* ------------------------------------------------------------------ */
/* Phase 3: in-artifact AI calls (RT-6) and MCP connectors (RT-7).     */
/* ------------------------------------------------------------------ */

export const AI_MAX_MESSAGES = 50;
export const AI_MAX_MESSAGE_CHARS = 20_000;
export const AI_MAX_TOKENS_CAP = 4096;

export const aiMessageSchema = z
  .object({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string().min(1).max(AI_MAX_MESSAGE_CHARS),
  })
  .strict();

/** `POST /api/v1/artifacts/:slug/complete` body (RT-6). */
export const aiCompleteSchema = z
  .object({
    messages: z.array(aiMessageSchema).min(1).max(AI_MAX_MESSAGES),
    system: z.string().max(AI_MAX_MESSAGE_CHARS).optional(),
    temperature: z.number().min(0).max(2).optional(),
    max_tokens: z.number().int().min(1).max(AI_MAX_TOKENS_CAP).optional(),
  })
  .strict();

export type AiCompleteRequest = z.infer<typeof aiCompleteSchema>;
export type AiMessage = z.infer<typeof aiMessageSchema>;

/** `window.curio.ai.complete(...)` over the MessageChannel bridge. */
export const bridgeAiSchema = z
  .object({
    type: z.literal('curio:ai'),
    request_id: z.string().min(1).max(64),
    messages: z.array(aiMessageSchema).min(1).max(AI_MAX_MESSAGES),
    system: z.string().max(AI_MAX_MESSAGE_CHARS).optional(),
    temperature: z.number().min(0).max(2).optional(),
    max_tokens: z.number().int().min(1).max(AI_MAX_TOKENS_CAP).optional(),
  })
  .strict();

/** `window.curio.connectors.call(tool, args)` over the MessageChannel bridge (RT-7). */
export const bridgeConnectorSchema = z
  .object({
    type: z.literal('curio:connector'),
    request_id: z.string().min(1).max(64),
    tool: z.string().min(3).max(200),
    args: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const bridgeSelectionSchema = z
  .object({
    type: z.literal('curio:selection'),
    quote: z.string().max(2000),
  })
  .strict();

export const bridgeShortcutSchema = z
  .object({
    type: z.literal('curio:shortcut'),
    key: z.enum(['Escape', 'f', 'c', 'i', '?', 'k', 'a']),
    meta: z.boolean().optional(),
    ctrl: z.boolean().optional(),
  })
  .strict();

export const bridgeRegionResolvedSchema = z
  .object({
    type: z.literal('curio:region-resolved'),
    request_id: z.string().min(1).max(64),
    ok: z.boolean(),
    region: regionAnchorSchema.optional(),
    error: z.string().max(200).optional(),
  })
  .strict();

export const bridgeRegionRectEntrySchema = z
  .object({
    id: z.string().min(1).max(128),
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().nonnegative(),
    height: z.number().finite().nonnegative(),
    visible: z.boolean(),
  })
  .strict();

export const bridgeRegionRectsSchema = z
  .object({
    type: z.literal('curio:region-rects'),
    rects: z.array(bridgeRegionRectEntrySchema).max(200),
  })
  .strict();

/**
 * Reply to a `curio:snapshot` request: the frame's script-stripped DOM with its active
 * stylesheets inlined. `width` and `height` are the captured viewport in CSS pixels.
 */
export const bridgeSnapshotResultSchema = z
  .object({
    type: z.literal('curio:snapshot-result'),
    request_id: z.string().min(1).max(64),
    ok: z.boolean(),
    html: z.string().max(MAX_RENDERED_HTML_BYTES).optional(),
    width: z.number().int().positive().max(16384).optional(),
    height: z.number().int().positive().max(65536).optional(),
    error: z.string().max(1000).optional(),
  })
  .strict();

export const bridgeMessageSchema = z.discriminatedUnion('type', [
  bridgeReadySchema,
  bridgeAppearanceSchema,
  bridgeThumbnailSchema,
  bridgeFragmentSubscribeSchema,
  bridgeFragmentSetSchema,
  bridgeDownloadSchema,
  bridgeStorageSchema,
  bridgeOpenLinkSchema,
  bridgeAiSchema,
  bridgeConnectorSchema,
  bridgeSnapshotResultSchema,
  bridgeRegionResolvedSchema,
  bridgeRegionRectsSchema,
  bridgeErrorSchema,
  bridgeCspSchema,
  bridgeSelectionSchema,
  bridgeShortcutSchema,
]);

/** Resource load failure reported by the check frame's capture-phase error listener. */
export const browserCheckResourceErrorSchema = z
  .object({ type: z.literal('curio:resource-error'), tag: z.string().min(1).max(32) })
  .strict();

/** Reply to the parent's bounded `curio:check-layout` probe (extents plus startup diagnostics). */
export const browserCheckLayoutResultSchema = z
  .object({
    type: z.literal('curio:check-layout-result'),
    request_id: z.string().min(1).max(64),
    ok: z.boolean(),
    inner_width: checkCount.optional(),
    scroll_width: checkCount.optional(),
    inner_height: checkCount.optional(),
    scroll_height: checkCount.optional(),
    diagnostics: browserCheckDiagnosticsSchema.optional(),
    error: z.string().max(200).optional(),
  })
  .strict();

/** Everything a check frame may send: the shared bridge messages plus the two check-only types. */
export const browserCheckTelemetrySchema = z.union([
  bridgeMessageSchema,
  browserCheckResourceErrorSchema,
  browserCheckLayoutResultSchema,
]);
export type BrowserCheckTelemetry = z.infer<typeof browserCheckTelemetrySchema>;

export type BridgeMessage = z.infer<typeof bridgeMessageSchema>;
export type BridgeDownload = z.infer<typeof bridgeDownloadSchema>;
export type BridgeStorage = z.infer<typeof bridgeStorageSchema>;
export type BridgeOpenLink = z.infer<typeof bridgeOpenLinkSchema>;
export type BridgeAi = z.infer<typeof bridgeAiSchema>;
export type BridgeConnector = z.infer<typeof bridgeConnectorSchema>;
export type BridgeSnapshotResult = z.infer<typeof bridgeSnapshotResultSchema>;
export type BridgeRegionResolved = z.infer<typeof bridgeRegionResolvedSchema>;
export type BridgeRegionRectEntry = z.infer<typeof bridgeRegionRectEntrySchema>;
export type BridgeRegionRects = z.infer<typeof bridgeRegionRectsSchema>;

export type CreateArtifactInput = z.infer<typeof createArtifactSchema>;
export type UpdateArtifactInput = z.infer<typeof updateArtifactSchema>;
export type PatchArtifactInput = z.infer<typeof patchArtifactSchema>;
export type ListQuery = z.infer<typeof listQuerySchema>;
export type ShareRequest = z.infer<typeof shareRequestSchema>;
export type PolicyUpdate = z.infer<typeof policyUpdateSchema>;

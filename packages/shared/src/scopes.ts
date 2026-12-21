/**
 * Scoped agent credentials (AI-3) and the tool→scope map covering all 25 tools
 * (12 Phase 1 + 7 Phase 2 + 5 Phase 4 + 1 governance).
 */

export const SCOPE = {
  READ: 'curio:read',
  WRITE: 'curio:write',
  COMMENT: 'curio:comment',
  SHARE: 'curio:share',
  DELETE: 'curio:delete',
  STORAGE_WRITE: 'curio:storage_write',
  EXPORT: 'curio:export',
  INSPECT: 'curio:inspect',
  ADMIN: 'admin',
} as const;

export type Scope = (typeof SCOPE)[keyof typeof SCOPE];

export const ALL_SCOPES: readonly Scope[] = [
  SCOPE.READ,
  SCOPE.WRITE,
  SCOPE.COMMENT,
  SCOPE.SHARE,
  SCOPE.DELETE,
  SCOPE.STORAGE_WRITE,
  SCOPE.EXPORT,
  SCOPE.INSPECT,
  SCOPE.ADMIN,
];

/** Default scopes for a newly created static token (AI-3). */
export const DEFAULT_TOKEN_SCOPES: readonly Scope[] = [SCOPE.READ, SCOPE.WRITE, SCOPE.EXPORT];

/** Scopes an operator must opt into explicitly. */
export const OPT_IN_SCOPES: readonly Scope[] = [
  SCOPE.COMMENT,
  SCOPE.SHARE,
  SCOPE.DELETE,
  SCOPE.STORAGE_WRITE,
  SCOPE.INSPECT,
  SCOPE.ADMIN,
];

export const PHASE1_TOOLS = [
  'curio_create',
  'curio_update',
  'curio_patch',
  'curio_get',
  'curio_diff',
  'curio_list',
  'curio_versions',
  'curio_delete',
  'curio_share',
  'curio_revoke',
  'curio_sharing',
  'curio_whoami',
] as const;

export type Phase1Tool = (typeof PHASE1_TOOLS)[number];

/** Phase 2 tools (AI-2). */
export const PHASE2_TOOLS = [
  'curio_comments_list',
  'curio_comment_add',
  'curio_restore',
  'curio_fork',
  'curio_storage_read',
  'curio_storage_write',
  'curio_export',
] as const;

export type Phase2Tool = (typeof PHASE2_TOOLS)[number];

/** Phase 4 tools (M24 staged edit proposals). */
export const PHASE4_TOOLS = [
  'curio_propose',
  'curio_proposals_list',
  'curio_proposal_merge',
  'curio_proposal_reject',
  'curio_proposal_reapply',
] as const;

export type Phase4Tool = (typeof PHASE4_TOOLS)[number];

/** Owner-only governance switches (fork lock, proposal lock, share lock) on one artifact. */
export const GOVERNANCE_TOOLS = ['curio_set_governance'] as const;

export type GovernanceTool = (typeof GOVERNANCE_TOOLS)[number];

/** Phase 5 opt-in offline visual inspection (`curio:inspect`). */
export const PHASE5_TOOLS = ['curio_inspect'] as const;

export type Phase5Tool = (typeof PHASE5_TOOLS)[number];

export const ALL_TOOLS = [
  ...PHASE1_TOOLS,
  ...PHASE2_TOOLS,
  ...PHASE4_TOOLS,
  ...GOVERNANCE_TOOLS,
  ...PHASE5_TOOLS,
] as const;
export type CurioTool = (typeof ALL_TOOLS)[number];

/**
 * Required scope per MCP tool (AI-3, PRD 5.1). `null` means any authenticated credential may
 * call and discover the tool: `curio_whoami` only reports the caller's own credential, so a
 * write- or share-only token must still be able to self-diagnose.
 */
export const TOOL_SCOPES: Record<CurioTool, Scope | null> = {
  curio_create: SCOPE.WRITE,
  curio_update: SCOPE.WRITE,
  curio_patch: SCOPE.WRITE,
  curio_get: SCOPE.READ,
  curio_diff: SCOPE.READ,
  curio_list: SCOPE.READ,
  curio_versions: SCOPE.READ,
  curio_delete: SCOPE.DELETE,
  curio_share: SCOPE.SHARE,
  curio_revoke: SCOPE.SHARE,
  curio_sharing: SCOPE.READ,
  curio_whoami: null,
  curio_comments_list: SCOPE.READ,
  curio_comment_add: SCOPE.COMMENT,
  curio_restore: SCOPE.WRITE,
  curio_fork: SCOPE.WRITE,
  curio_storage_read: SCOPE.READ,
  curio_storage_write: SCOPE.STORAGE_WRITE,
  curio_export: SCOPE.EXPORT,
  curio_propose: SCOPE.WRITE,
  curio_proposals_list: SCOPE.READ,
  curio_proposal_merge: SCOPE.WRITE,
  curio_proposal_reject: SCOPE.WRITE,
  curio_proposal_reapply: SCOPE.WRITE,
  curio_set_governance: SCOPE.SHARE,
  curio_inspect: SCOPE.INSPECT,
};

/** MCP annotation hints per tool (AI-4). */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export const TOOL_ANNOTATIONS: Record<CurioTool, ToolAnnotations> = {
  curio_create: { destructiveHint: false, openWorldHint: false },
  curio_update: { destructiveHint: false, openWorldHint: false },
  curio_patch: { destructiveHint: false, openWorldHint: false },
  curio_get: { readOnlyHint: true, openWorldHint: false },
  curio_diff: { readOnlyHint: true, openWorldHint: false },
  curio_list: { readOnlyHint: true, openWorldHint: false },
  curio_versions: { readOnlyHint: true, openWorldHint: false },
  curio_delete: { destructiveHint: true, openWorldHint: false },
  curio_share: { destructiveHint: true, openWorldHint: false },
  curio_revoke: { destructiveHint: true, openWorldHint: false },
  curio_sharing: { readOnlyHint: true, openWorldHint: false },
  curio_whoami: { readOnlyHint: true, openWorldHint: false },
  curio_comments_list: { readOnlyHint: true, openWorldHint: false },
  curio_comment_add: { destructiveHint: false, openWorldHint: false },
  curio_restore: { destructiveHint: true, openWorldHint: false },
  curio_fork: { destructiveHint: true, openWorldHint: false },
  curio_storage_read: { readOnlyHint: true, openWorldHint: false },
  curio_storage_write: { destructiveHint: true, openWorldHint: false },
  curio_export: { readOnlyHint: true, openWorldHint: false },
  // Staging a proposal never mutates the current version, so it is not destructive.
  curio_propose: { destructiveHint: false, openWorldHint: false },
  curio_proposals_list: { readOnlyHint: true, openWorldHint: false },
  // Merging publishes a new current version and supersedes every other open proposal;
  // rejecting closes a proposal for good (it can never be reopened).
  curio_proposal_merge: { destructiveHint: true, openWorldHint: false },
  curio_proposal_reject: { destructiveHint: true, openWorldHint: false },
  // Reapplying only stages a new proposal against the current version; the original is kept.
  curio_proposal_reapply: { destructiveHint: false, openWorldHint: false },
  // Toggling a lock changes who may edit, fork or share; treated as destructive.
  curio_set_governance: { destructiveHint: true, openWorldHint: false },
  // Inspection is read-only and never persists images or creates versions.
  curio_inspect: { readOnlyHint: true, openWorldHint: false },
};

export function isScope(value: unknown): value is Scope {
  return typeof value === 'string' && (ALL_SCOPES as readonly string[]).includes(value);
}

export function normalizeScopes(input: readonly string[]): Scope[] {
  const out: Scope[] = [];
  for (const s of input) {
    if (isScope(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

export function hasScope(granted: readonly string[] | null | undefined, required: Scope | null): boolean {
  if (!granted || granted.length === 0) return false;
  // A scope-free tool (curio_whoami) is available to any scoped credential so write/share-only tokens can self-diagnose.
  if (required === null) return true;
  return granted.includes(required);
}

/** `tools/list` filtering (AI-3): a tool is visible only when its scope is granted. */
export function visibleTools(granted: readonly string[] | null | undefined): CurioTool[] {
  return ALL_TOOLS.filter((tool) => hasScope(granted, TOOL_SCOPES[tool]));
}

export function parseScopesJson(json: string | null | undefined): Scope[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return normalizeScopes(parsed.filter((x): x is string => typeof x === 'string'));
  } catch {
    return [];
  }
}

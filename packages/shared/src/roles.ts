/**
 * Monotonic role hierarchy (AC-2): viewer < contributor < editor < co_owner == owner.
 */

export const ROLES = ['viewer', 'contributor', 'editor', 'co_owner', 'owner'] as const;
export type Role = (typeof ROLES)[number];

/** Roles that can appear on a grant row (co_owner grants full owner-equivalent rights). */
export const GRANTABLE_ROLES = ['viewer', 'contributor', 'editor', 'co_owner'] as const;
export type GrantableRole = (typeof GRANTABLE_ROLES)[number];

export const ROLE_RANK: Record<Role, number> = {
  viewer: 1,
  contributor: 2,
  editor: 3,
  co_owner: 4,
  owner: 4,
};

export const ROLE_LABELS: Record<Role, string> = {
  viewer: 'Viewer',
  contributor: 'Contributor',
  editor: 'Editor',
  co_owner: 'Co-owner',
  owner: 'Owner',
};

export type Action =
  | 'read'
  | 'read_history'
  | 'read_comments'
  | 'download'
  | 'comment'
  | 'edit'
  | 'invite'
  | 'delete'
  | 'public_link'
  | 'manage_capabilities'
  | 'share_lock'
  | 'storage_read'
  | 'storage_write_personal'
  | 'storage_write_shared'
  /** M24: file a staged proposal instead of writing a version directly. */
  | 'propose'
  /** M24: accept (merge) or reject a staged proposal. */
  | 'review_proposal';

/** Minimum role required for each AC-2 action. */
const ACTION_MIN_ROLE: Record<Action, Role> = {
  read: 'viewer',
  read_history: 'viewer',
  read_comments: 'viewer',
  download: 'contributor',
  comment: 'contributor',
  edit: 'editor',
  invite: 'editor',
  delete: 'owner',
  public_link: 'owner',
  manage_capabilities: 'owner',
  share_lock: 'owner',
  storage_read: 'viewer',
  storage_write_personal: 'viewer',
  storage_write_shared: 'contributor',
  propose: 'contributor',
  review_proposal: 'editor',
};

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export function isGrantableRole(value: unknown): value is GrantableRole {
  return typeof value === 'string' && (GRANTABLE_ROLES as readonly string[]).includes(value);
}

/** True when `actual` is at least as privileged as `required`. */
export function hasRole(actual: Role | null | undefined, required: Role): boolean {
  if (!actual) return false;
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

export interface RolePolicy {
  /** POLICY_EDITORS_CAN_INVITE (default true). */
  editorsCanInvite?: boolean;
}

/**
 * Role capability check (AC-2). `role === null` means anonymous, which only ever
 * holds read access on a public-link artifact and never comment/download/storage.
 */
export function canPerform(
  role: Role | null,
  action: Action,
  policy: RolePolicy = {},
  options: { anonymous?: boolean } = {},
): boolean {
  if (!role) return false;
  if (options.anonymous) {
    // Anonymous public-link visitors: current version read only (AC-4, CO-3).
    return action === 'read';
  }
  const required = ACTION_MIN_ROLE[action];
  if (!hasRole(role, required)) return false;
  if (action === 'invite' && role === 'editor' && policy.editorsCanInvite === false) {
    return false;
  }
  return true;
}

/** Highest of two roles, used for folder ∪ direct grants (Phase 2 forward-compat). */
export function maxRole(a: Role | null, b: Role | null): Role | null {
  if (!a) return b;
  if (!b) return a;
  return ROLE_RANK[a] >= ROLE_RANK[b] ? a : b;
}

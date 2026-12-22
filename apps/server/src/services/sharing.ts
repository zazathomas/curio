/**
 * Access control: effective role resolution and uniform denials (AC-1, AC-2, AC-8).
 *
 * Effective role = owner, else the highest active grant matching the user's primary email
 * or any verified alias. Public-link visitors get anonymous read-only access to the current
 * version when the artifact is public and policy allows it.
 */

import { sql } from 'drizzle-orm';
import {
  ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT,
  canPerform,
  DEFAULT_MAX_VERSIONS_PER_ARTIFACT,
  hasRole,
  maxRole,
  MAX_GRANT_EXPIRY_HOURS,
  type Action,
  type Capability,
  type Role,
} from '@curio/shared';
import type { Actor } from '../context.js';
import type { Artifact, ArtifactVersion, Grant, Group, PendingAction } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import { emailDomainAllowed, emailRequiresSso, type PolicyService, type PolicyValues } from './policy.js';
import { ServiceError, accessDenied, invalidRequest, notFound } from './errors.js';
import type { Broker } from './broker.js';
import type { EmailService } from './email.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import { uuid } from './crypto.js';
import type { AuthService } from './auth.js';
import type { PendingDecision, PendingGate, PendingRequest } from './confirmations.js';
import type { CurioIdentityPlugin } from '../auth/plugins/types.js';
import { inviteDeliveryCeiling, type AppConfig, type InviteDelivery } from '../config.js';
import { issueRenderToken } from './render.js';
import { IdempotencyService, type IdempotencyRequest } from './idempotency.js';
import {
  appliedInviteReference,
  confirmationDeniedError,
  confirmationExpiredError,
  inviteRetryInput,
  parseInviteRetryReference,
  parsePublicRetryReference,
  parseRevokeRetryReference,
  pendingInviteReference,
  pendingShareOutcomes,
  revokeRetryInput,
  SHARE_INVITE_OPERATION,
  SHARE_PUBLIC_OPERATION,
  SHARE_REVOKE_OPERATION,
} from './shareRetries.js';

export interface Access {
  artifact: Artifact;
  role: Role | null;
  anonymous: boolean;
  viaPublicLink: boolean;
  grant: Grant | null;
}

export interface AccessOptions {
  policy: PolicyValues;
  /** Wall clock; injectable for tests. */
  now?: number;
}

/**
 * Effective role per folder for a user's addresses (AC-7). A grant on a folder applies to
 * every descendant folder, so the map is the transitive closure of `max(grant, ancestor)`.
 */
export async function folderRoleMap(
  repo: Repo,
  emails: string[],
  now = Date.now(),
  groupIds: string[] = [],
): Promise<Map<string, Role>> {
  if (emails.length === 0 && groupIds.length === 0) return new Map();
  const grants = await repo.listFolderGrantsForPrincipals(emails, groupIds, now);
  if (grants.length === 0) return new Map();
  const direct = new Map<string, Role>();
  for (const grant of grants) {
    const current = direct.get(grant.folderId) ?? null;
    const merged = maxRole(current, grant.role as Role);
    if (merged) direct.set(grant.folderId, merged);
  }
  const folders = await repo.listDescendantFolders([...direct.keys()]);
  const parentOf = new Map(folders.map((folder) => [folder.id, folder.parentId]));
  const effective = new Map<string, Role>();
  // A folder inherits every grant placed on it or on any ancestor, taking the strongest.
  for (const folder of folders) {
    let cursor: string | null = folder.id;
    let best: Role | null = null;
    let guard = 0;
    while (cursor && guard < 64) {
      best = maxRole(best, direct.get(cursor) ?? null);
      cursor = parentOf.get(cursor) ?? null;
      guard += 1;
    }
    if (best) effective.set(folder.id, best);
  }
  return effective;
}

/**
 * Group ids that apply to an actor: DB memberships plus names asserted by the active
 * identity plugin (AC-7).
 */
export async function groupIdsForActor(repo: Repo, actor: Actor): Promise<string[]> {
  const ids = new Set<string>();
  if (actor.userId) {
    for (const group of await repo.listGroupsForUser(actor.userId)) ids.add(group.id);
  }
  const names = actor.groups ?? [];
  if (names.length > 0) {
    const groups = await repo.findGroupsByNames(names);
    const byName = new Map(groups.map((group) => [group.name.trim().toLowerCase(), group]));
    for (const name of names) {
      const group = byName.get(name.trim().toLowerCase());
      if (group) ids.add(group.id);
    }
  }
  return [...ids];
}

/**
 * Resolve access to an artifact for an actor.
 *
 * Non-enumeration (AC-8, SEC-1): a missing, soft-deleted, expired, or unauthorized artifact
 * all throw the same `403 access_denied` with no title or existence hints, so a caller
 * cannot use the response to tell whether a slug exists. Links and grants on a deleted
 * artifact stop working immediately (LC-3) without changing that answer.
 */
export async function resolveAccess(
  repo: Repo,
  actor: Actor,
  slug: string,
  options: AccessOptions,
): Promise<Access> {
  const artifact = await repo.findArtifactBySlug(slug);
  // A missing slug (including a soft-deleted artifact) is denied exactly like a forbidden one.
  if (!artifact) throw accessDenied();
  const checkNow = options.now ?? Date.now();
  // Expired artifacts immediately stop being accessible unless protected by legal hold.
  if (artifact.expiresAt !== null && artifact.expiresAt <= checkNow && !artifact.legalHold) {
    throw accessDenied();
  }

  if (actor.userId) {
    if (artifact.ownerId === actor.userId) {
      return { artifact, role: 'owner', anonymous: false, viaPublicLink: false, grant: null };
    }
    const emails = await repo.allEmailsForUser(actor.userId);
    const groupIds = await groupIdsForActor(repo, actor);
    let grants = await repo.listGrants(artifact.id);
    const now = options.now ?? Date.now();
    // A live browser session already proved the exact mailbox. A bearer token or a
    // guessed +tag spelling must never accept an invitation. Re-read after races.
    if (actor.via === 'web' && (actor.sessionId || actor.authSource === 'local_dev') && grants.some((grant) =>
      grant.status === 'pending' && grant.principalKind === 'email' && emails.includes(grant.principal) &&
      (grant.expiresAt === null || grant.expiresAt > now))) {
      await repo.activateGrantsForEmails(emails, now, artifact.id);
      grants = await repo.listGrants(artifact.id);
    }
    const active = grants.filter(
      (grant) =>
        grant.status === 'active' &&
        (grant.expiresAt === null || grant.expiresAt > now) &&
        (grant.principalKind === 'group'
          ? groupIds.includes(grant.principal)
          : emails.includes(grant.principal)),
    );
    const best = active.sort(
      (a, b) => roleRank(b.role) - roleRank(a.role),
    )[0];
    // AC-7: effective role is max(direct grant, group grant, inherited folder grant).
    const folderRole = artifact.folderId
      ? (await folderRoleMap(repo, emails, now, groupIds)).get(artifact.folderId) ?? null
      : null;
    const effectiveRole = maxRole(
      maxRole((best?.role as Role | undefined) ?? null, groupRole(active)),
      folderRole,
    );
    if (effectiveRole) {
      return {
        artifact,
        role: effectiveRole,
        anonymous: false,
        viaPublicLink: false,
        grant: best ?? null,
      };
    }
    // Workspace-wide templates are readable by any signed-in user or agent
    // (never anonymous visitors, and never bypassing an artifact-scoped sub-token).
    if (
      artifact.isTemplate &&
      artifact.templateVisibility === 'workspace' &&
      (!actor.artifactScope || actor.artifactScope.includes(artifact.slug))
    ) {
      return {
        artifact,
        role: 'viewer',
        anonymous: false,
        viaPublicLink: false,
        grant: null,
      };
    }
  }

  if (artifact.public && options.policy.POLICY_PUBLIC_LINKS) {
    return { artifact, role: null, anonymous: true, viaPublicLink: true, grant: null };
  }

  // Uniform denial: no title, no existence hints (AC-8).
  throw accessDenied();
}

/** Highest active group grant among the actor's groups (AC-7 `max(...)`). */
function groupRole(active: Grant[]): Role | null {
  let best: Role | null = null;
  for (const grant of active) {
    if (grant.principalKind !== 'group') continue;
    best = maxRole(best, grant.role as Role);
  }
  return best;
}

const GRANT_ROLE_RANK: Record<string, number> = { viewer: 1, contributor: 2, editor: 3, co_owner: 4, owner: 5 };

function roleRank(role: string): number {
  return GRANT_ROLE_RANK[role] ?? 0;
}

/** Throw the uniform denial unless the actor holds `action` rights. */
export function assertCan(access: Access, action: Action, policy: PolicyValues): void {
  const allowed = access.anonymous
    ? action === 'read'
    : canPerform(access.role, action, { editorsCanInvite: policy.POLICY_EDITORS_CAN_INVITE });
  if (!allowed) throw accessDenied();
}

/** Public-link visitors only ever see the current version (AC-4). */
export function resolveVersionNumber(
  access: Access,
  requested: number | undefined,
): number {
  const current = access.artifact.currentVersion;
  if (requested === undefined) return current;
  if (access.anonymous && requested !== current) throw accessDenied();
  return requested;
}

/**
 * Why a version row is absent: a historical number below the current version was pruned and
 * gets an explanation naming the retention window; anything else simply does not exist.
 */
async function missingVersionError(
  repo: Repo,
  artifact: Artifact,
  version: number,
  policy?: PolicyValues,
): Promise<ServiceError> {
  if (version >= 1 && version < artifact.currentVersion) {
    let base: number | null = artifact.maxVersions;
    if (base === null && policy) {
      base =
        policy.MAX_VERSIONS_PER_ARTIFACT > 0
          ? policy.MAX_VERSIONS_PER_ARTIFACT
          : DEFAULT_MAX_VERSIONS_PER_ARTIFACT;
    }
    if (base === null) {
      const setting = await repo.getSetting('MAX_VERSIONS_PER_ARTIFACT');
      const val = typeof setting?.value === 'number' ? setting.value : Number(setting?.value);
      base = Number.isFinite(val) && val > 0 ? val : DEFAULT_MAX_VERSIONS_PER_ARTIFACT;
    }
    const limit = Math.min(Math.max(1, base), ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT);
    return new ServiceError(
      404,
      'version_pruned',
      `Version ${version} was pruned by the rolling ${limit}-version retention window (current version is v${artifact.currentVersion}).`,
      {
        requested_version: version,
        current_version: artifact.currentVersion,
        retention_limit: limit,
      },
    );
  }
  return notFound('Version not found.');
}

/** Load a version with existence guard; explains pruned versions vs missing ones. */
export async function loadVersion(
  repo: Repo,
  artifact: Artifact,
  version: number,
  policy?: PolicyValues,
): Promise<ArtifactVersion> {
  const found = await repo.findVersion(artifact.id, version);
  if (found) return found;
  throw await missingVersionError(repo, artifact, version, policy);
}

/**
 * Same guard and errors as `loadVersion`, for callers that only need a version's metadata.
 * `content`, `files` and `compiledJs` come back null, and their columns are never read: a
 * metadata-only read must not load a bundle's source and compiled JS just to discard them.
 */
export async function loadVersionMetadata(
  repo: Repo,
  artifact: Artifact,
  version: number,
  policy?: PolicyValues,
): Promise<ArtifactVersion> {
  const found = await repo.findVersionMetadata(artifact.id, version);
  if (found) return found;
  throw await missingVersionError(repo, artifact, version, policy);
}

export function isOwner(access: Access): boolean {
  return hasRole(access.role, 'owner');
}

/* ------------------------------------------------------------------------- */
/* Sharing operations (AC-3..AC-8, HL-2/HL-3)                                 */
/* ------------------------------------------------------------------------- */

export interface SharingServiceDeps {
  repo: Repo;
  policy: PolicyService;
  broker: Broker;
  email: EmailService;
  auth: AuthService;
  logger: Logger;
  baseUrl: string;
  /** Wired after construction to avoid a circular dependency with the confirmation service. */
  gate?: PendingGate;
  /** Active identity plugin; used for zero-SMTP invite delivery (AUTH-6). */
  identityPlugin?: CurioIdentityPlugin | null;
  /** Runtime config; drives the embed allowlist and render-origin snippet (RD-3). */
  config?: AppConfig | undefined;
  /** Wired by index.ts: an effective share (grants written or public link enabled) feeds the checks measurement. */
  onEffectiveShare?: ((artifact: Artifact) => Promise<void>) | undefined;
}

export interface ShareOptions {
  /**
   * Set only by the HL-2 approval executor: the human approval replaces the policy gate
   * for this single call. Never derive this from request input — it is a per-call flag,
   * not a mode that can be toggled on the shared service (which would let a concurrent
   * agent request slip past the gate while an approval is executing).
   */
  skipGate?: boolean;
}

export interface ShareOutcome {
  /** Email address or group name the grant targets. */
  email: string;
  /** `email` or `group` (AC-7 group principals). */
  principal_kind?: 'email' | 'group';
  status: 'invited' | 'updated' | 'pending_confirmation' | 'blocked';
  reason?: string;
  /** AUTH-7: how the invitee was told (`magic_link` carries a sign-in token, `sso` does not). */
  delivery?: InviteDelivery;
  confirmation_url?: string;
  code?: string;
  /** JIT grant deadline (epoch ms); null when the grant does not expire. */
  expires_at?: number | null;
}

/** AUTH-7: what the Share dialog needs to pick and explain an invite delivery. */
export interface InviteDeliveryView {
  /** Deliveries this deployment can perform at all (auth-mode ceiling). */
  options: InviteDelivery[];
  /** Domains whose users always get the `sso` notice and can never receive a magic link. */
  sso_domains: string[];
  /** Whether a signed-in human may pick a non-default delivery. */
  override_allowed: boolean;
}

/**
 * Default delivery for one address under the deployment's ceiling (AUTH-7). SSO-only
 * domains and SSO-only modes get the link-less notice; everything else gets a magic link.
 */
export function defaultInviteDelivery(email: string, ceiling: InviteDelivery[], ssoDomains: string[]): InviteDelivery {
  const sso = ceiling.includes('sso');
  const magic = ceiling.includes('magic_link');
  if (sso && (!magic || emailRequiresSso(email, ssoDomains))) return 'sso';
  if (magic) return 'magic_link';
  // Unreachable in practice (every mode offers at least one), but fail toward the
  // token-less path rather than minting a link nobody can redeem.
  return 'sso';
}

/** API-shaped grant row for the Share dialog and `curio_sharing` (M23 adds `expires_at`). */
export interface GrantView {
  id: string;
  principal: string;
  principal_kind: 'email' | 'group';
  /** Human-readable principal: the group name for group grants, the email otherwise. */
  principal_name: string;
  role: string;
  status: string;
  invited_at: number;
  accepted_at: number | null;
  /** JIT deadline (epoch ms); null when the grant does not expire. */
  expires_at: number | null;
}

export interface PendingInviteView {
  id: string;
  emails: string[];
  groups: string[];
  role: string;
  expires_at: number;
  code: string;
}

export interface SharingView {
  inherited_access?: boolean;
  can_invite?: boolean;
  can_manage?: boolean;
  grants: GrantView[];
  pending_invites: PendingInviteView[];
  public: boolean;
  embed_enabled: boolean;
  public_notice_enabled: boolean;
  embed_allowed_origins: string[];
  agent_share_lock: boolean;
  /** M24: every agent edit becomes a staged proposal until an editor merges it. */
  agent_proposal_lock: boolean;
  /** M27: artifact is discoverable as an organization template. */
  is_template: boolean;
  template_category: string | null;
  template_visibility: 'workspace' | 'shared';
  expires_at: number | null;
  capabilities: Capability[];
  policy_public_links: boolean;
  policy_editors_can_invite: boolean;
  /** AUTH-7: deliveries available, SSO-only domains, and whether a human may override. */
  invite_delivery: InviteDeliveryView;
}

/**
 * Canonical key for invite de-duplication: the lower-cased address with any `+tag`
 * removed from the local part, so `Probe+x@example.invalid` and `probe@example.invalid`
 * count as one mailbox. Dots stay part of the mailbox (`Probe.Tag+x@` → `probe.tag@`), a
 * `+` in the domain is not a tag, and a local part consisting solely of a tag is left
 * intact. Only the key is canonical; grants and delivery keep the first spelling seen.
 */
export function inviteKey(email: string): string {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at <= 0) return normalized;
  const plus = normalized.slice(0, at).indexOf('+');
  if (plus <= 0) return normalized;
  return `${normalized.slice(0, plus)}${normalized.slice(at)}`;
}

/** API-shaped result of a revoke call (results only; nothing is queued). */
export interface RevokeOutcome {
  email: string;
  status: 'revoked' | 'cancelled_pending' | 'not_found';
  principal_kind?: 'email' | 'group';
}

export interface RevokeResult {
  results: RevokeOutcome[];
}

/** Result of an invite (or a gated invite that is waiting for a human). */
export interface InviteResult {
  results: ShareOutcome[];
  pending?: { id: string; confirmation_url: string; code: string; expires_at: number };
}

/** Result of a public-link toggle (or the queued HL-2 confirmation the agent got instead). */
export type PublicToggleResult =
  | { public: boolean }
  | {
      pending_confirmation: true;
      confirmation_id: string;
      confirmation_url: string;
      code: string;
      expires_at: number;
    };

/** Everything one invite write transaction needs; computed once before any write. */
interface InvitePlan {
  actor: Actor;
  artifact: Artifact;
  role: Role;
  /** Invitable addresses (normalized request spelling). */
  emails: string[];
  groups: Group[];
  now: number;
  jit: boolean;
  explicitExpiry: boolean;
  expiresAt: number | null;
  /** Results assembled so far; blocked entries first, then invited/updated ones. */
  results: ShareOutcome[];
  existing: Grant[];
  /** Chosen delivery per requested address, so mail is never decided inside a transaction. */
  deliveries: Map<string, InviteDelivery>;
}

interface InviteRoleChange {
  principalKind: 'email' | 'group';
  principal: string;
  role: Role;
}

/** One revoke/denial outcome whose live-stream close and audit row run after commit. */
interface RevokeSideEffect {
  action: 'share.revoked' | 'share.pending_cancelled';
  groupName?: string;
  targetEmail?: string;
  userIds: string[];
}

/** The response an agent gets when its public-link enablement was queued (HL-2). */
function pendingPublicResult(decision: PendingDecision): PublicToggleResult {
  return {
    pending_confirmation: true,
    confirmation_id: decision.id,
    confirmation_url: decision.confirmation_url,
    code: decision.code,
    expires_at: decision.expires_at,
  };
}

function pendingPublicReference(decision: PendingDecision, role: Role | null): Record<string, unknown> {
  return {
    kind: 'pending',
    role,
    action_id: decision.id,
    code: decision.code,
    confirmation_url: decision.confirmation_url,
    expires_at: decision.expires_at,
  };
}

/** The load-bearing side effects that may only run after the write transaction committed. */
interface AppliedInvite {
  role: Role;
  results: ShareOutcome[];
  invitedEmails: string[];
  mail: { email: string; delivery: InviteDelivery }[];
  roleChanges: InviteRoleChange[];
}

export class SharingService {
  private readonly idempotency: IdempotencyService;

  constructor(private readonly deps: SharingServiceDeps) {
    this.idempotency = new IdempotencyService(deps.repo);
  }

  setGate(gate: PendingGate): void {
    this.deps.gate = gate;
  }

  setIdentityPlugin(plugin: CurioIdentityPlugin | null): void {
    this.deps.identityPlugin = plugin;
  }

  /** Measurement only: must never block or fail a share. */
  setEffectiveShareObserver(observer: (artifact: Artifact) => Promise<void>): void {
    this.deps.onEffectiveShare = observer;
  }

  private async notifyEffectiveShare(artifact: Artifact): Promise<void> {
    if (!this.deps.onEffectiveShare) return;
    try {
      await this.deps.onEffectiveShare(artifact);
    } catch (error) {
      this.deps.logger.warn('share_observer_failed', { message: (error as Error).message });
    }
  }

  async view(actor: Actor, slug: string): Promise<SharingView> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    const grants = await this.deps.repo.listGrants(access.artifact.id);
    // Group grants store the group id; surface the human name for the Share dialog.
    const groupIds = grants.filter((grant) => grant.principalKind === 'group').map((grant) => grant.principal);
    const groupsById = new Map((await this.deps.repo.findGroupsByIds(groupIds)).map((group) => [group.id, group]));
    const named: GrantView[] = grants.map((grant) => {
      const group = grant.principalKind === 'group' ? groupsById.get(grant.principal) : undefined;
      return {
        id: grant.id,
        principal: grant.principal,
        principal_kind: grant.principalKind === 'group' ? 'group' : 'email',
        principal_name: group?.name ?? grant.principal,
        role: grant.role,
        status: grant.status,
        invited_at: grant.invitedAt,
        accepted_at: grant.acceptedAt,
        expires_at: grant.expiresAt,
      };
    });
    const pendingActions = await this.listOpenPendingShares(this.deps.repo, access.artifact.id, Date.now());
    const pendingInvites: PendingInviteView[] = pendingActions.map((row) => ({
      id: row.id,
      emails: row.emails,
      groups: row.groups,
      role: row.role,
      expires_at: row.expiresAt,
      code: row.code,
    }));
    return {
      ...(actor.via === 'web' && !access.anonymous ? {
        inherited_access: access.artifact.folderId
          ? await this.deps.repo.hasInheritedAccess(access.artifact.folderId, Date.now()) : false,
        can_invite: canPerform(access.role, 'invite', { editorsCanInvite: policy.POLICY_EDITORS_CAN_INVITE }),
        can_manage: isOwner(access),
      } : {}),
      grants: named,
      pending_invites: pendingInvites,
      public: access.artifact.public,
      embed_enabled: access.artifact.embedEnabled,
      public_notice_enabled: access.artifact.publicNoticeEnabled,
      embed_allowed_origins: this.deps.config?.EMBED_FRAME_ANCESTORS ?? [],
      agent_share_lock: access.artifact.agentShareLock,
      agent_proposal_lock: access.artifact.agentProposalLock,
      is_template: access.artifact.isTemplate,
      template_category: access.artifact.templateCategory,
      template_visibility: access.artifact.templateVisibility,
      expires_at: access.artifact.expiresAt,
      capabilities: access.artifact.capabilities,
      policy_public_links: policy.POLICY_PUBLIC_LINKS,
      policy_editors_can_invite: policy.POLICY_EDITORS_CAN_INVITE,
      invite_delivery: this.inviteDeliveryView(policy),
    };
  }

  /**
   * Resolve the JIT deadline for a share request (M23). `expires_in_hours` and
   * `expires_at` are mutually exclusive at the schema boundary; this repeats the check so
   * an MCP/CLI caller that bypasses the REST schema still gets an actionable error.
   */
  private resolveExpiry(
    input: {
      expires_in_hours?: number | null | undefined;
      expires_at?: string | null | undefined;
    },
    now: number,
    policy: PolicyValues,
  ): number | null {
    if (input.expires_in_hours !== undefined && input.expires_at !== undefined) {
      throw new ServiceError(400, 'invalid_expiry', 'Provide expires_in_hours or expires_at, not both.');
    }
    // Explicit null means unlimited: the grant never expires.
    if (input.expires_at === null || input.expires_in_hours === null) return null;
    if (input.expires_at !== undefined) {
      const parsed = Date.parse(input.expires_at);
      if (!Number.isFinite(parsed)) {
        throw new ServiceError(
          400,
          'invalid_expiry',
          `expires_at must be an ISO 8601 timestamp; received "${input.expires_at}".`,
        );
      }
      if (parsed <= now) {
        throw new ServiceError(
          400,
          'invalid_expiry',
          `expires_at must be in the future: received ${new Date(parsed).toISOString()} but the current time is ${new Date(now).toISOString()}.`,
        );
      }
      return parsed;
    }
    if (input.expires_in_hours !== undefined) {
      const hours = input.expires_in_hours;
      if (!Number.isInteger(hours) || hours <= 0) {
        throw new ServiceError(
          400,
          'invalid_expiry',
          `expires_in_hours must be a positive integer; received ${hours}.`,
        );
      }
      if (hours > MAX_GRANT_EXPIRY_HOURS) {
        throw new ServiceError(
          400,
          'invalid_expiry',
          `expires_in_hours is ${hours}, exceeding the maximum of ${MAX_GRANT_EXPIRY_HOURS} hours (365 days).`,
        );
      }
      const computed = now + hours * 3600 * 1000;
      if (computed <= now) {
        throw new ServiceError(400, 'invalid_expiry', 'Computed grant expiry must be in the future.');
      }
      return computed;
    }
    // No JIT window requested: pending invites keep the standard invite window.
    const computed = now + policy.INVITE_EXPIRY_DAYS * 24 * 3600 * 1000;
    if (computed <= now) {
      throw new ServiceError(400, 'invalid_expiry', 'Computed grant expiry must be in the future.');
    }
    return computed;
  }

  /** AUTH-7: deliveries the deployment can perform; without config, fall back to magic links only. */
  private deliveryCeiling(): InviteDelivery[] {
    return this.deps.config ? inviteDeliveryCeiling(this.deps.config) : ['magic_link'];
  }

  /** AUTH-7: what the Share dialog needs to pick and explain an invite delivery. */
  inviteDeliveryView(policy: PolicyValues): InviteDeliveryView {
    return {
      options: this.deliveryCeiling(),
      sso_domains: policy.POLICY_SSO_DOMAINS,
      override_allowed: policy.POLICY_INVITE_DELIVERY_OVERRIDE,
    };
  }

  /**
   * AUTH-7: resolve the delivery for one address. The default is the only option for
   * agents; a human may deviate when policy allows, but never toward a magic link for an
   * SSO-only domain (that would hand an IdP-governed identity to whoever owns the inbox).
   */
  private resolveDelivery(
    actor: Actor,
    email: string,
    requested: InviteDelivery | undefined,
    ceiling: InviteDelivery[],
    policy: PolicyValues,
  ): InviteDelivery {
    const ssoOnly = emailRequiresSso(email, policy.POLICY_SSO_DOMAINS);
    if (ssoOnly && !ceiling.includes('sso')) {
      // Misconfiguration, surfaced before any grant row is written: the domain demands SSO
      // but this deployment has no OIDC issuer or identity plugin to sign the invitee in.
      throw new ServiceError(
        400,
        'sso_unavailable',
        `${email} belongs to an SSO-only domain (POLICY_SSO_DOMAINS) but AUTH_MODE=${this.deps.config?.AUTH_MODE ?? 'unknown'} offers no SSO sign-in. Configure OIDC or an identity plugin, or remove the domain from POLICY_SSO_DOMAINS.`,
        { email },
      );
    }
    const fallback = defaultInviteDelivery(email, ceiling, policy.POLICY_SSO_DOMAINS);
    if (requested === undefined || requested === fallback) return fallback;
    if (requested === 'magic_link' && ssoOnly) {
      throw new ServiceError(
        400,
        'sso_required',
        `${email} belongs to an SSO-only domain (POLICY_SSO_DOMAINS); it cannot receive a magic link.`,
        { email, delivery: fallback },
      );
    }
    if (actor.via === 'agent') {
      throw new ServiceError(
        403,
        'invite_delivery_override_denied',
        `Agents send the policy default delivery ("${fallback}" for ${email}); omit "delivery" or ask a signed-in user to share.`,
        { email, delivery: fallback },
      );
    }
    if (!policy.POLICY_INVITE_DELIVERY_OVERRIDE) {
      throw new ServiceError(
        403,
        'invite_delivery_override_denied',
        `Operator policy (POLICY_INVITE_DELIVERY_OVERRIDE=false) fixes the delivery for ${email} to "${fallback}".`,
        { email, delivery: fallback },
      );
    }
    return requested;
  }

  /** Invite one or more emails at a role, honoring policy gates and HL-2 (AC-3, HL-2). */
  async invite(
    actor: Actor,
    slug: string,
    input: {
      emails: string[];
      groups?: string[];
      role: Role;
      /** JIT grant window in hours (M23); null means unlimited. */
      expires_in_hours?: number | null | undefined;
      /** Absolute JIT deadline as an ISO 8601 timestamp (M23); null means unlimited. */
      expires_at?: string | null | undefined;
      /**
       * AUTH-7: requested delivery. Omit for the policy default. Agents may only request
       * the default; humans may deviate when POLICY_INVITE_DELIVERY_OVERRIDE is on.
       */
      delivery?: InviteDelivery | undefined;
    },
    options: ShareOptions = {},
    idempotencyKey?: string,
  ): Promise<InviteResult> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'invite', policy);
    const artifact = access.artifact;
    const ceiling = this.deliveryCeiling();
    if (input.delivery !== undefined && !ceiling.includes(input.delivery)) {
      throw new ServiceError(
        400,
        'invite_delivery_unavailable',
        `Invite delivery "${input.delivery}" is not available under AUTH_MODE=${this.deps.config?.AUTH_MODE ?? 'unknown'}. Available: ${ceiling.join(', ')}.`,
        { delivery: input.delivery, available: ceiling },
      );
    }

    // One invite per mailbox: addresses that differ only by case or by a `+tag` in the
    // local part collapse onto the first spelling seen, which is also where the email goes.
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const raw of input.emails) {
      const email = raw.trim().toLowerCase();
      const key = inviteKey(email);
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push(email);
    }
    const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
    for (const email of normalized) {
      if (email.length < 3 || email.length > 320 || !EMAIL_RE.test(email)) {
        throw new ServiceError(
          400,
          'invalid_email',
          `Invalid email address "${email}". Provide a valid email address such as "name@example.com".`,
          { email },
        );
      }
    }
    // AC-7: groups are first-class grant principals alongside email addresses.
    const groupNames = [...new Set((input.groups ?? []).map((name) => name.trim()).filter((name) => name.length > 0))];
    if (normalized.length === 0 && groupNames.length === 0) {
      throw invalidRequest('Provide at least one email address or group.');
    }
    if (!(['viewer', 'contributor', 'editor', 'co_owner'] as string[]).includes(input.role)) {
      throw invalidRequest('Role must be viewer, contributor, editor, or co_owner.');
    }
    if (input.role === 'co_owner' && !hasRole(access.role, 'owner')) {
      throw accessDenied();
    }
    // A retry must replay before wall-clock validation (an absolute `expires_at` that has
    // since passed) would reject it, but only after current access/role checks so revoked
    // access still fails closed.
    const retry: IdempotencyRequest = {
      principalId: actor.userId ?? '',
      operation: SHARE_INVITE_OPERATION,
      key: idempotencyKey,
      target: slug,
      input: inviteRetryInput({
        emails: normalized,
        groups: groupNames,
        role: input.role,
        expires_in_hours: input.expires_in_hours,
        expires_at: input.expires_at,
        delivery: input.delivery,
      }),
    };
    const replay = (reference: Record<string, unknown>) => this.replayInvite(actor, slug, reference);
    const replayed = await this.idempotency.replay<InviteResult>(retry, replay);
    if (replayed !== null) return replayed;
    // Validate JIT / computed expiry before HL-2 gating so invalid timestamps never queue pending actions.
    const now = Date.now();
    const explicitExpiry = input.expires_in_hours !== undefined || input.expires_at !== undefined;
    const expiresAt = this.resolveExpiry(input, now, policy);
    const jit = explicitExpiry && expiresAt !== null;
    if (expiresAt !== null && expiresAt <= now) {
      throw new ServiceError(400, 'invalid_expiry', 'Grant expiry must be in the future.');
    }
    const groups = [];
    if (groupNames.length > 0) {
      const foundGroups = await this.deps.repo.findGroupsByNames(groupNames);
      const byName = new Map(foundGroups.map((group) => [group.name.trim().toLowerCase(), group]));
      for (const name of groupNames) {
        const group = byName.get(name.trim().toLowerCase());
        if (!group) {
          const known = (await this.deps.repo.listGroups()).map((entry) => entry.name);
          throw invalidRequest(
            `Group "${name}" does not exist. Known groups: ${known.join(', ') || '(none)'}.`,
            { groups: known },
          );
        }
        groups.push(group);
      }
    }

    // CM-7: an artifact with pending/failed assets must not leave the deployment.
    const nonCleanAssets = await this.deps.repo.countNonCleanAssets(artifact.id);
    const actorDomain = actor.email?.split('@')[1]?.toLowerCase() ?? '';
    const results: ShareOutcome[] = [];
    for (const email of normalized) {
      if (!emailDomainAllowed(email, policy.POLICY_EMAIL_DOMAINS)) {
        results.push({ email, status: 'blocked', reason: 'email_domain_not_allowed' });
        continue;
      }
      const external = (email.split('@')[1]?.toLowerCase() ?? '') !== actorDomain;
      if (nonCleanAssets > 0 && external) {
        results.push({ email, status: 'blocked', reason: 'assets_not_scanned' });
        continue;
      }
      results.push({ email, status: 'invited', delivery: this.resolveDelivery(actor, email, input.delivery, ceiling, policy) });
    }
    const invitable = results.filter((result) => result.status === 'invited').map((result) => result.email);
    const shareableGroups: typeof groups = [];
    for (const group of groups) {
      if (nonCleanAssets > 0) {
        results.push({
          email: group.name,
          principal_kind: 'group',
          status: 'blocked',
          reason: 'assets_not_scanned',
        });
        continue;
      }
      shareableGroups.push(group);
    }
    const deliveries = new Map<string, InviteDelivery>();
    for (const result of results) {
      if (result.status !== 'invited' || !result.delivery) continue;
      deliveries.set(result.email, result.delivery);
      // M23: a JIT window replaces the default invite window on both pending and active
      // grants, so `expires_at` survives the pending -> active transition unchanged.
      result.expires_at = expiresAt;
    }
    // Group-only shares skip the email path entirely (no magic links, no SMTP).
    if (invitable.length === 0 && shareableGroups.length === 0) {
      const blockedResults = results;
      const outcome = await this.idempotency.commit<InviteResult>(
        retry,
        async () => ({
          result: { results: blockedResults },
          reference: appliedInviteReference(input.role, blockedResults),
        }),
        replay,
      );
      if (!outcome.replayed) {
        await recordAudit(this.deps.repo, {
          ts: Date.now(),
          actorType: actor.via === 'agent' ? 'agent' : 'human',
          actorId: actor.userId,
          action: 'share.blocked',
          artifactId: artifact.id,
          ip: actor.ip,
          details: {
            reason: blockedResults.every((result) => result.reason === 'assets_not_scanned')
              ? 'assets_not_scanned'
              : 'email_domain_not_allowed',
            count: blockedResults.length,
          },
        });
      }
      return outcome.result;
    }

    // Grant-count cap (MAX_GRANTS_PER_ARTIFACT).
    const existing = await this.deps.repo.listGrants(artifact.id);
    const activeOrPending = existing.filter((grant) => grant.status === 'active' || grant.status === 'pending');
    const newCount =
      invitable.filter((email) => !activeOrPending.some((grant) => grant.principalKind === 'email' && inviteKey(grant.principal) === inviteKey(email))).length +
      shareableGroups.filter((group) => !activeOrPending.some((grant) => grant.principalKind === 'group' && grant.principal === group.id)).length;
    if (activeOrPending.length + newCount > policy.MAX_GRANTS_PER_ARTIFACT) {
      throw invalidRequest(
        `This artifact already has ${activeOrPending.length} grant(s); adding ${newCount} more would exceed MAX_GRANTS_PER_ARTIFACT (${policy.MAX_GRANTS_PER_ARTIFACT}).`,
      );
    }

    const targets = [...invitable, ...shareableGroups.map((group) => `group:${group.name}`)];
    const plan: InvitePlan = {
      actor,
      artifact,
      role: input.role,
      emails: invitable,
      groups: shareableGroups,
      now,
      jit,
      explicitExpiry,
      expiresAt,
      results,
      existing,
      deliveries,
    };
    // HL-2: policy-gated agent shares never execute immediately.
    if (actor.via === 'agent' && this.deps.gate && !options.skipGate) {
      const gate = this.deps.gate;
      const pendingRequest: PendingRequest = {
        actor,
        kind: 'share',
        artifact,
        summary: `Share "${artifact.title}" with ${targets.join(', ')} as ${input.role}`,
        payload: {
          emails: invitable,
          groups: shareableGroups.map((group) => group.name),
          role: input.role,
          expires_in_hours: typeof input.expires_in_hours === 'number' ? input.expires_in_hours : null,
          expires_at: typeof input.expires_at === 'string' ? input.expires_at : null,
          ...(explicitExpiry && expiresAt === null ? { never_expires: true } : {}),
          delivery: input.delivery ?? null,
          blocked: results.filter((r) => r.status === 'blocked'),
        },
      };

      // Re-use one open share confirmation for the same normalized email(s) and role, so an
      // agent that retries with a fresh key cannot flood the owner with identical prompts.
      if (!gate.resumingInline?.() && invitable.length > 0 && shareableGroups.length === 0 && actor.userId) {
        const existingMatch = await this.findOpenSharePending(actor.userId, artifact.id, input.role, invitable, now);
        if (existingMatch) {
          const decision: PendingDecision = {
            id: existingMatch.id,
            confirmation_url: `${this.deps.baseUrl}/confirm/${existingMatch.id}`,
            code: existingMatch.code,
            expires_at: existingMatch.expiresAt,
          };
          const outcome = await this.idempotency.commit<InviteResult>(
            retry,
            async () => ({
              result: { results: pendingShareOutcomes(results, decision), pending: decision },
              reference: pendingInviteReference(decision, input.role, results),
            }),
            replay,
          );
          return outcome.result;
        }
      }

      if (idempotencyKey && gate.preflight && gate.stage && gate.resume) {
        // Idempotent gated path: the pending row commits atomically with the retry claim, and
        // the prompt/mail/elicitation only run once that transaction is out of the way.
        if (await gate.preflight(pendingRequest)) {
          let staged: PendingDecision | null = null;
          let applied: AppliedInvite | null = null;
          const outcome = await this.idempotency.commit<InviteResult>(
            retry,
            async (tx) => {
              const decision = await gate.stage!(pendingRequest, tx);
              if (decision) {
                staged = decision;
                return {
                  result: { results: pendingShareOutcomes(results, decision), pending: decision },
                  reference: pendingInviteReference(decision, input.role, results),
                };
              }
              applied = await this.applyInviteWrites(tx, plan);
              return {
                result: { results: applied.results },
                reference: appliedInviteReference(input.role, applied.results),
              };
            },
            replay,
          );
          if (outcome.replayed) return outcome.result;
          if (staged) {
            // A timeout / unsupported host / non-allowlisted client returns the decision for
            // the web or email path. An inline approval returns null: the human replaced the
            // gate, so the grants are written now (never inside the elicitation wait).
            const fallback = await gate.resume(pendingRequest, staged);
            if (fallback) return outcome.result;
            applied = await this.deps.repo.transaction((tx) => this.applyInviteWrites(tx, plan));
            // The claim is already durable; refresh it so later retries report the applied
            // outcome instead of the intermediate pending handle.
            await this.deps.repo.setIdempotencyRecordReference(
              actor.userId as string,
              SHARE_INVITE_OPERATION,
              (idempotencyKey as string).trim(),
              JSON.stringify(appliedInviteReference(input.role, applied.results)),
            );
          }
          if (!applied) {
            throw new ServiceError(
              500,
              'idempotency_corrupt',
              'The share could not be applied after confirmation. Retry with a new idempotency key.',
            );
          }
          await this.afterInvite(actor, access, artifact, plan, applied);
          return { results: applied.results };
        }
        // Current policy no longer requires confirmation: continue to the immediate write.
      } else {
        const decision = await gate(pendingRequest);
        if (decision) {
          const outcome = await this.idempotency.commit<InviteResult>(
            retry,
            async () => ({
              result: { results: pendingShareOutcomes(results, decision), pending: decision },
              reference: pendingInviteReference(decision, input.role, results),
            }),
            replay,
          );
          return outcome.result;
        }
      }
    }

    let applied: AppliedInvite | undefined;
    const outcome = await this.idempotency.commit<InviteResult>(
      retry,
      async (tx) => {
        applied = await this.applyInviteWrites(tx, plan);
        return {
          result: { results: applied.results },
          reference: appliedInviteReference(input.role, applied.results),
        };
      },
      replay,
    );
    if (!outcome.replayed && applied) await this.afterInvite(actor, access, artifact, plan, applied);
    return outcome.result;
  }

  /**
   * Write every grant for one invite (and nothing else) through the caller's transaction.
   * Mail, magic links, broker pushes and audit rows are deliberately deferred until after
   * commit, so a rollback never leaves a delivered link or a false sharing notice behind.
   */
  private async applyInviteWrites(tx: Repo, plan: InvitePlan): Promise<AppliedInvite> {
    const { actor, artifact, role, emails: invitable, groups: shareableGroups, now, jit, explicitExpiry, expiresAt, results, existing } = plan;
    // Grants are matched by canonical key so a `+tag` variant re-uses the row already on
    // record for that mailbox instead of adding a second grant. Legacy duplicates resolve to
    // the live row.
    const grantByKey = new Map<string, Grant>();
    for (const grant of existing) {
      if (grant.principalKind !== 'email') continue;
      const key = inviteKey(grant.principal);
      const prior = grantByKey.get(key);
      if (!prior || (prior.status !== 'active' && grant.status === 'active')) grantByKey.set(key, grant);
    }
    const invitedEmails: string[] = [];
    const mail: { email: string; delivery: InviteDelivery }[] = [];
    const roleChanges: InviteRoleChange[] = [];
    for (const requested of invitable) {
      const current =
        existing.find((grant) => grant.principalKind === 'email' && grant.principal === requested) ??
        grantByKey.get(inviteKey(requested));
      // The spelling on record stays the principal: the magic link issued below must match
      // the grant row exactly for redemption to activate it.
      const email = current?.principal ?? requested;
      const isActive = current?.status === 'active';
      invitedEmails.push(email);
      const effectiveExpiresAt = isActive && !explicitExpiry ? current.expiresAt : expiresAt;
      await tx.upsertGrant({
        id: current?.id ?? uuid(),
        artifactId: artifact.id,
        folderId: null,
        principalKind: 'email',
        principal: email,
        role,
        status: isActive ? 'active' : 'pending',
        invitedBy: actor.userId,
        invitedAt: now,
        acceptedAt: isActive ? current.acceptedAt : null,
        expiresAt: effectiveExpiresAt,
      });

      if (current && current.role !== role) {
        // Downgrades take effect on live rooms within a second (AC-6, ED-2) — pushed after
        // commit so the transaction never waits on stream work.
        roleChanges.push({ principalKind: 'email', principal: email, role });
      }
      const matched = results.find((result) => result.email === requested);
      if (matched) {
        matched.email = email;
        matched.status = current ? 'updated' : 'invited';
        matched.expires_at = effectiveExpiresAt;
      }
      if (isActive) continue;
      // AUTH-7: mail (and a single-use magic link) is issued by `afterInvite`, never inside
      // this transaction: delivery must not be held open by the write, and a retry must not
      // repeat it.
      mail.push({ email, delivery: plan.deliveries.get(requested) ?? 'sso' });
    }

    // AC-7: group grants act on every member immediately (resolution is per request).
    for (const group of shareableGroups) {
      const current = await tx.findGrant(artifact.id, group.id, 'group');
      await tx.upsertGrant({
        id: current?.id ?? uuid(),
        artifactId: artifact.id,
        folderId: null,
        principalKind: 'group',
        principal: group.id,
        role,
        status: 'active',
        invitedBy: actor.userId,
        invitedAt: now,
        acceptedAt: now,
        expiresAt: jit ? expiresAt : null,
      });
      results.push({
        email: group.name,
        principal_kind: 'group',
        status: current ? 'updated' : 'invited',
        expires_at: jit ? expiresAt : null,
      });
      if (current?.status === 'active' && current.role !== role) {
        roleChanges.push({ principalKind: 'group', principal: group.id, role });
      }
    }

    return { role, results, invitedEmails, mail, roleChanges };
  }

  /**
   * Deliver everything the write transaction could not: magic links, invite mail (or the
   * zero-SMTP plugin notice), live-stream role pushes, the owner alert and the audit row.
   * Only the request that actually committed runs this, so retries repeat none of it.
   */
  private async afterInvite(
    actor: Actor,
    access: Access,
    artifact: Artifact,
    plan: InvitePlan,
    applied: AppliedInvite,
  ): Promise<void> {
    const { role, expiresAt } = plan;
    const slug = artifact.slug;
    const artifactUrl = `${this.deps.baseUrl}/a/${artifact.slug}`;
    // Notify only after commit. A hint contains no artifact data and never changes
    // a room's role; the recipient must still authenticate and resolve the grant.
    for (const user of await this.deps.repo.findUsersByAnyEmails(applied.invitedEmails)) {
      this.deps.broker.libraryChanged(user.id);
    }
    for (const group of plan.groups) {
      if (applied.roleChanges.some((change) => change.principalKind === 'group' && change.principal === group.id)) continue;
      // Adding a group grant must not downgrade an editor with a stronger direct grant.
      for (const member of await this.deps.repo.listGroupMembers(group.id)) this.deps.broker.libraryChanged(member.userId);
    }
    for (const { email, delivery } of applied.mail) {
      // AUTH-7: `sso` recipients get the artifact URL only; the grant activates on their
      // first OIDC / plugin sign-in. `magic_link` recipients get a single-use sign-in token.
      const link =
        delivery === 'magic_link'
          ? await this.deps.auth.issueMagicLink({
              email,
              purpose: 'invite',
              artifactId: artifact.id,
              role,
              createdBy: actor.userId,
              ip: actor.ip,
              userAgent: actor.userAgent,
            })
          : null;
      const openUrl = link?.link ?? artifactUrl;
      const emailInput = {
        to: email,
        inviterEmail: actor.email ?? 'A teammate',
        title: artifact.title,
        type: artifact.type,
        role,
        expiresAt,
        artifactUrl: openUrl,
        reportUrl: `${this.deps.baseUrl}/.well-known/security.txt`,
      };

      try {
        await this.deps.email.send(
          link ? this.deps.email.invitation(emailInput) : this.deps.email.invitationSso(emailInput),
        );
        // Magic link is delivered by email; do not log or return it to the caller.
        void link;
      } catch (error) {
        this.deps.logger.warn('invitation_email_failed', { message: (error as Error).message });
      }
      // Zero-SMTP deployments: the identity plugin forwards the same notice (never
      // artifact content, tokens, or tracking pixels — EM-3).
      if (!this.deps.email.enabled && this.deps.identityPlugin?.notify) {
        try {
          await this.deps.identityPlugin.notify({
            kind: 'invite',
            toEmail: email,
            subject: `${actor.email ?? 'A teammate'} shared "${artifact.title}" with you`,
            summary: `You were invited as ${role} to "${artifact.title}".`,
            url: openUrl,
          });
        } catch (error) {
          this.deps.logger.warn('invitation_plugin_notify_failed', { message: (error as Error).message });
        }
      }
    }

    // Downgrades take effect on live rooms within a second (AC-6, ED-2).
    for (const change of applied.roleChanges) {
      if (change.principalKind === 'group') {
        for (const member of await this.deps.repo.listGroupMembers(change.principal)) {
          this.deps.broker.accessChanged(member.userId, artifact.id, change.role);
        }
        continue;
      }
      const grantee = await this.deps.repo.findUserByAnyEmail(change.principal);
      if (grantee) this.deps.broker.accessChanged(grantee.id, artifact.id, change.role);
    }

    // Owner notification when an editor changes grants (AC-2).
    await this.notifyEffectiveShare(artifact);
    if (access.role === 'editor' && actor.userId !== artifact.ownerId) {
      const owner = await this.deps.repo.findUserById(artifact.ownerId);
      if (owner && this.deps.email.enabled) {
        try {
          await this.deps.email.send(
            this.deps.email.sharingChanged({
              to: owner.email,
              actorEmail: actor.email ?? 'an editor',
              title: artifact.title,
              changes: applied.invitedEmails.map((email) => `${email} → ${role}`),
              artifactUrl,
            }),
          );
        } catch (error) {
          this.deps.logger.warn('sharing_alert_failed', { message: (error as Error).message });
        }
      }
    }

    await recordAudit(this.deps.repo, {
      ts: plan.now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'share.invited',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        role,
        count: plan.emails.length + plan.groups.length,
        groups: plan.groups.map((group) => group.name),
        expires_at: expiresAt,
        jit: plan.jit,
        client: actor.clientName,
      },
    });
  }

  /** Open share confirmation matching this normalized email set and role, if any. */
  private async findOpenSharePending(
    userId: string,
    artifactId: string,
    role: Role,
    emails: string[],
    now: number,
  ): Promise<PendingAction | undefined> {
    const openPending = (await this.deps.repo.listPendingActionsForUser(userId)).filter(
      (pa) => pa.artifactId === artifactId && pa.kind === 'share' && pa.resolvedAt === null && pa.expiresAt > now,
    );
    return openPending.find((pa) => {
      const payload = pa.payload as { emails?: unknown; groups?: unknown; role?: unknown };
      const pendingEmails = Array.isArray(payload.emails)
        ? payload.emails.filter((entry): entry is string => typeof entry === 'string').map((entry) => inviteKey(entry))
        : [];
      const pendingGroups = Array.isArray(payload.groups) ? payload.groups : [];
      return (
        pendingGroups.length === 0 &&
        payload.role === role &&
        pendingEmails.length === emails.length &&
        emails.every((email) => pendingEmails.includes(inviteKey(email)))
      );
    });
  }

  /**
   * Reauthorize and rebuild an invite response from its retry reference. Current access and
   * role are re-checked first (a revoked grant fails closed), then the recorded delivery is
   * re-validated against current policy, and a queued action is resolved from its own row so
   * a human denial or expiry can never be replayed as success.
   */
  private async replayInvite(actor: Actor, slug: string, reference: Record<string, unknown>): Promise<InviteResult> {
    const parsed = parseInviteRetryReference(reference);
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'invite', policy);
    if (parsed.role === 'co_owner' && !hasRole(access.role, 'owner')) throw accessDenied();

    if (parsed.kind === 'applied') {
      this.assertInviteDeliveryReplay(parsed.results, policy);
      return { results: parsed.results };
    }

    const action = await this.deps.repo.findPendingActionById(parsed.action_id);
    if (!action) {
      throw new ServiceError(
        500,
        'idempotency_corrupt',
        'The stored idempotency result could not be replayed. Retry with a new idempotency key.',
      );
    }
    // A human decision is final: retries may not execute a denied or expired request again.
    if (action.resolution === 'denied') throw confirmationDeniedError(action.id, action.kind);
    if (action.resolution === 'expired' || action.expiresAt <= Date.now()) throw confirmationExpiredError();
    this.assertInviteDeliveryReplay(parsed.results, policy);
    if (action.resolution === 'approved') return { results: parsed.results };

    const decision: PendingDecision = {
      id: parsed.action_id,
      confirmation_url: parsed.confirmation_url,
      code: parsed.code,
      expires_at: parsed.expires_at,
    };
    return { results: pendingShareOutcomes(parsed.results, decision), pending: decision };
  }

  /**
   * A recorded invite must still satisfy current delivery policy: a delivery the deployment
   * no longer offers, or a magic link aimed at a domain that has since become SSO-only, is
   * refused instead of being replayed as if it had been delivered.
   */
  private assertInviteDeliveryReplay(results: ShareOutcome[], policy: PolicyValues): void {
    const ceiling = this.deliveryCeiling();
    for (const result of results) {
      if (result.status !== 'invited' && result.status !== 'updated') continue;
      if (result.principal_kind === 'group') continue;
      const delivery = result.delivery;
      if (!delivery) continue;
      if (!ceiling.includes(delivery)) {
        throw new ServiceError(
          400,
          'invite_delivery_unavailable',
          `Invite delivery "${delivery}" is not available under AUTH_MODE=${this.deps.config?.AUTH_MODE ?? 'unknown'}. Available: ${ceiling.join(', ')}.`,
          { delivery, available: ceiling },
        );
      }
      if (delivery === 'magic_link' && emailRequiresSso(result.email, policy.POLICY_SSO_DOMAINS)) {
        throw new ServiceError(
          400,
          'sso_required',
          `${result.email} belongs to an SSO-only domain (POLICY_SSO_DOMAINS); it cannot receive a magic link.`,
          { email: result.email, delivery: 'sso' },
        );
      }
    }
  }

  /** Reauthorize a revoke replay: the caller must still be able to change this artifact's grants. */
  private async replayRevoke(actor: Actor, slug: string, reference: Record<string, unknown>): Promise<RevokeResult> {
    const parsed = parseRevokeRetryReference(reference);
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'invite', policy);
    return { results: parsed.results };
  }

  /**
   * Reauthorize a public-link replay. Enabling is re-validated against current policy and
   * asset scanning; a queued action is resolved from its row so a denial/expiry is final.
   */
  private async replayPublic(actor: Actor, slug: string, reference: Record<string, unknown>): Promise<PublicToggleResult> {
    const parsed = parsePublicRetryReference(reference);
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'public_link', policy);

    if (parsed.kind === 'applied') {
      if (parsed.public) await this.assertPublicLinkEnableAllowed(access.artifact, policy);
      return { public: parsed.public };
    }

    const action = await this.deps.repo.findPendingActionById(parsed.action_id);
    if (!action) {
      throw new ServiceError(
        500,
        'idempotency_corrupt',
        'The stored idempotency result could not be replayed. Retry with a new idempotency key.',
      );
    }
    if (action.resolution === 'denied') throw confirmationDeniedError(action.id, action.kind);
    if (action.resolution === 'expired' || action.expiresAt <= Date.now()) throw confirmationExpiredError();
    await this.assertPublicLinkEnableAllowed(access.artifact, policy);
    if (action.resolution === 'approved') return { public: true };

    return {
      pending_confirmation: true,
      confirmation_id: parsed.action_id,
      confirmation_url: parsed.confirmation_url,
      code: parsed.code,
      expires_at: parsed.expires_at,
    };
  }

  /** Operator policy and asset scanning must both allow a public link (AC-4, CM-7). */
  private async assertPublicLinkEnableAllowed(artifact: Artifact, policy: PolicyValues): Promise<void> {
    if (!policy.POLICY_PUBLIC_LINKS) {
      throw invalidRequest('Public links are disabled by operator policy (POLICY_PUBLIC_LINKS=false).');
    }
    if ((await this.deps.repo.countNonCleanAssets(artifact.id)) > 0) {
      throw new ServiceError(
        409,
        'assets_not_scanned',
        'This artifact has assets that are not scanned clean yet, so a public link cannot be enabled. Retry once scanning finishes.',
      );
    }
  }

  /** Load unresolved, unexpired share `pending_actions` for one artifact. */
  private async listOpenPendingShares(
    handle: Repo,
    artifactId: string,
    now: number,
  ): Promise<
    {
      id: string;
      code: string;
      expiresAt: number;
      payload: Record<string, unknown>;
      emails: string[];
      groups: string[];
      role: string;
    }[]
  > {
    const rows = await handle.query.all<Record<string, unknown>>(
      sql`SELECT id, payload_json, code, expires_at FROM pending_actions
          WHERE artifact_id = ${artifactId}
            AND kind = 'share'
            AND resolved_at IS NULL
            AND expires_at > ${now}
          ORDER BY expires_at DESC`,
    );
    return rows.map((row) => {
      let payload: Record<string, unknown> = {};
      if (typeof row.payload_json === 'string') {
        try {
          payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        } catch {
          payload = {};
        }
      } else if (typeof row.payload_json === 'object' && row.payload_json !== null) {
        payload = row.payload_json as Record<string, unknown>;
      }
      const emails = Array.isArray(payload.emails)
        ? payload.emails.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean)
        : [];
      const groups = Array.isArray(payload.groups)
        ? payload.groups.map((entry) => String(entry).trim()).filter(Boolean)
        : [];
      const role = typeof payload.role === 'string' ? payload.role : 'viewer';
      return {
        id: String(row.id),
        code: String(row.code),
        expiresAt: Number(row.expires_at),
        payload,
        emails,
        groups,
        role,
      };
    });
  }

  /** Remove one email/group from open share `pending_actions`, resolving as denied if emptied. */
  private async cancelPendingInvitePrincipal(
    handle: Repo,
    actor: Actor,
    artifact: Artifact,
    kind: 'email' | 'group',
    principal: string,
    now: number,
  ): Promise<boolean> {
    const openShares = await this.listOpenPendingShares(handle, artifact.id, now);
    let cancelled = false;
    for (const entry of openShares) {
      const hasMatch =
        kind === 'email'
          ? entry.emails.includes(principal)
          : entry.groups.includes(principal);
      if (!hasMatch) continue;
      cancelled = true;
      const nextEmails = kind === 'email' ? entry.emails.filter((e) => e !== principal) : entry.emails;
      const nextGroups = kind === 'group' ? entry.groups.filter((g) => g !== principal) : entry.groups;
      if (nextEmails.length === 0 && nextGroups.length === 0) {
        await handle.resolvePendingAction(
          entry.id,
          'denied',
          actor.userId ?? artifact.ownerId,
          now,
        );
      } else {
        const targets = [...nextEmails, ...nextGroups.map((group) => `group:${group}`)];
        const nextPayload: Record<string, unknown> = {
          ...entry.payload,
          emails: nextEmails,
          groups: nextGroups,
          summary: `Share "${artifact.title}" with ${targets.join(', ')} as ${entry.role}`,
        };
        await handle.query.run(
          sql`UPDATE pending_actions SET payload_json = ${JSON.stringify(nextPayload)} WHERE id = ${entry.id} AND resolved_at IS NULL`,
        );
      }
    }
    return cancelled;
  }

  /** Revoke grants immediately and close open SSE streams (AC-6). */
  async revoke(
    actor: Actor,
    slug: string,
    emails: string[],
    groups: string[] = [],
    idempotencyKey?: string,
  ): Promise<RevokeResult> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'invite', policy);
    const artifact = access.artifact;
    const normalizedEmails = emails.map((raw) => raw.trim().toLowerCase());
    const normalizedGroups = groups.map((name) => name.trim());
    const retry: IdempotencyRequest = {
      principalId: actor.userId ?? '',
      operation: SHARE_REVOKE_OPERATION,
      key: idempotencyKey,
      target: slug,
      input: revokeRetryInput(normalizedEmails, normalizedGroups),
    };
    const replay = (reference: Record<string, unknown>) => this.replayRevoke(actor, slug, reference);
    // Revocation is replayed only for a caller who can still manage this artifact's grants.
    const replayed = await this.idempotency.replay<RevokeResult>(retry, replay);
    if (replayed !== null) return replayed;

    const now = Date.now();
    let sideEffects: RevokeSideEffect[] = [];
    const outcome = await this.idempotency.commit<RevokeResult>(
      retry,
      async (tx) => {
        const applied = await this.applyRevoke(tx, actor, artifact, normalizedEmails, normalizedGroups, now);
        sideEffects = applied.sideEffects;
        return {
          result: { results: applied.results },
          reference: { kind: 'applied', role: access.role, results: applied.results },
        };
      },
      replay,
    );
    if (!outcome.replayed) await this.afterRevoke(actor, artifact, slug, sideEffects, now);
    return outcome.result;
  }

  /** Mark grants revoked (or cancel their open confirmations) through the caller's transaction. */
  private async applyRevoke(
    tx: Repo,
    actor: Actor,
    artifact: Artifact,
    emails: string[],
    groups: string[],
    now: number,
  ): Promise<{ results: RevokeOutcome[]; sideEffects: RevokeSideEffect[] }> {
    const results: RevokeOutcome[] = [];
    const sideEffects: RevokeSideEffect[] = [];
    for (const groupName of groups) {
      const group = await tx.findGroupByName(groupName);
      if (group) {
        const revoked = await tx.revokeGrant(artifact.id, group.id, now, 'group');
        if (revoked) {
          results.push({ email: group.name, status: 'revoked', principal_kind: 'group' });
          const userIds = (await tx.listGroupMembers(group.id)).map((member) => member.userId);
          sideEffects.push({ action: 'share.revoked', groupName: group.name, userIds });
          continue;
        }
      }
      const cancelled = await this.cancelPendingInvitePrincipal(
        tx,
        actor,
        artifact,
        'group',
        group?.name ?? groupName,
        now,
      );
      if (cancelled) {
        results.push({ email: group?.name ?? groupName, status: 'cancelled_pending', principal_kind: 'group' });
        sideEffects.push({ action: 'share.pending_cancelled', groupName: group?.name ?? groupName, userIds: [] });
      } else {
        results.push({ email: group?.name ?? groupName, status: 'not_found', principal_kind: 'group' });
      }
    }
    for (const email of emails) {
      const revoked = await tx.revokeGrant(artifact.id, email, now);
      if (revoked) {
        results.push({ email, status: 'revoked', principal_kind: 'email' });
        const grantee = await tx.findUserByAnyEmail(email);
        sideEffects.push({ action: 'share.revoked', targetEmail: email, userIds: grantee ? [grantee.id] : [] });
        continue;
      }
      const cancelled = await this.cancelPendingInvitePrincipal(tx, actor, artifact, 'email', email, now);
      if (cancelled) {
        results.push({ email, status: 'cancelled_pending', principal_kind: 'email' });
        sideEffects.push({ action: 'share.pending_cancelled', targetEmail: email, userIds: [] });
      } else {
        results.push({ email, status: 'not_found', principal_kind: 'email' });
      }
    }
    return { results, sideEffects };
  }

  /** Close live streams and audit each revoke/cancel once the write committed. */
  private async afterRevoke(
    actor: Actor,
    artifact: Artifact,
    slug: string,
    sideEffects: RevokeSideEffect[],
    now: number,
  ): Promise<void> {
    for (const effect of sideEffects) {
      for (const userId of effect.userIds) this.deps.broker.revokeAccess(userId, artifact.id);
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: effect.action,
        artifactId: artifact.id,
        ...(effect.targetEmail ? { targetEmail: effect.targetEmail } : {}),
        ip: actor.ip,
        sessionId: actor.sessionId,
        details: effect.groupName
          ? { slug, group: effect.groupName, client: actor.clientName }
          : { slug, client: actor.clientName },
      });
    }
  }

  /** Toggle the public link (owner only, policy-gated, HL-2 for agents) (AC-4, HL-2). */
  async setPublic(
    actor: Actor,
    slug: string,
    isPublic: boolean,
    options: ShareOptions = {},
    idempotencyKey?: string,
  ): Promise<PublicToggleResult> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'public_link', policy);
    const artifact = access.artifact;
    const retry: IdempotencyRequest = {
      principalId: actor.userId ?? '',
      operation: SHARE_PUBLIC_OPERATION,
      key: idempotencyKey,
      target: slug,
      input: { public: isPublic },
    };
    const replay = (reference: Record<string, unknown>) => this.replayPublic(actor, slug, reference);
    // Enabling is re-validated on replay, so a retry never restores a link that policy has
    // since forbidden or that an unscanned asset now blocks.
    const replayed = await this.idempotency.replay<PublicToggleResult>(retry, replay);
    if (replayed !== null) return replayed;
    if (isPublic) await this.assertPublicLinkEnableAllowed(artifact, policy);

    if (isPublic && actor.via === 'agent' && this.deps.gate && !options.skipGate) {
      const gate = this.deps.gate;
      const pendingRequest: PendingRequest = {
        actor,
        kind: 'public_link',
        artifact,
        summary: `Enable a public link for "${artifact.title}"`,
        payload: { public: true },
      };
      if (idempotencyKey && gate.preflight && gate.stage && gate.resume) {
        if (await gate.preflight(pendingRequest)) {
          let staged: PendingDecision | null = null;
          let enabled = false;
          const outcome = await this.idempotency.commit<PublicToggleResult>(
            retry,
            async (tx) => {
              const decision = await gate.stage!(pendingRequest, tx);
              if (decision) {
                staged = decision;
                return {
                  result: pendingPublicResult(decision),
                  reference: pendingPublicReference(decision, access.role),
                };
              }
              await tx.setArtifactPublic(artifact.id, true, Date.now());
              enabled = true;
              return {
                result: { public: true },
                reference: { kind: 'applied', role: access.role, public: true },
              };
            },
            replay,
          );
          if (outcome.replayed) return outcome.result;
          if (staged) {
            // Only the request that queued the action prompts or mails; a retry replays it.
            const fallback = await gate.resume(pendingRequest, staged);
            if (fallback) return outcome.result;
            await this.deps.repo.transaction((tx) => tx.setArtifactPublic(artifact.id, true, Date.now()));
            enabled = true;
            await this.deps.repo.setIdempotencyRecordReference(
              actor.userId as string,
              SHARE_PUBLIC_OPERATION,
              (idempotencyKey as string).trim(),
              JSON.stringify({ kind: 'applied', role: access.role, public: true }),
            );
          }
          if (enabled) await this.afterPublic(actor, artifact, slug, true);
          return { public: true };
        }
      } else {
        const decision = await gate(pendingRequest);
        if (decision) {
          const outcome = await this.idempotency.commit<PublicToggleResult>(
            retry,
            async () => ({
              result: pendingPublicResult(decision),
              reference: pendingPublicReference(decision, access.role),
            }),
            replay,
          );
          return outcome.result;
        }
      }
    }

    let changed = false;
    const outcome = await this.idempotency.commit<PublicToggleResult>(
      retry,
      async (tx) => {
        await tx.setArtifactPublic(artifact.id, isPublic, Date.now());
        changed = true;
        return {
          result: { public: isPublic },
          reference: { kind: 'applied', role: access.role, public: isPublic },
        };
      },
      replay,
    );
    if (!outcome.replayed && changed) await this.afterPublic(actor, artifact, slug, isPublic);
    return outcome.result;
  }

  /** Close anonymous streams on disable, re-run checks on enable, and audit the toggle once. */
  private async afterPublic(actor: Actor, artifact: Artifact, slug: string, isPublic: boolean): Promise<void> {
    if (!isPublic) {
      // Disabling a public link closes any anonymous streams.
      this.deps.broker.revokeArtifact(artifact.id);
    } else {
      await this.notifyEffectiveShare(artifact);
    }
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: isPublic ? 'share.public_link_enabled' : 'share.public_link_disabled',
      artifactId: artifact.id,
      ip: actor.ip,
      sessionId: actor.sessionId,
      details: { slug, client: actor.clientName },
    });
  }

  /** Owner-controlled lock forcing confirmation on every agent share (HL-3). */
  async setShareLock(actor: Actor, slug: string, locked: boolean): Promise<{ agent_share_lock: boolean }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'share_lock', policy);
    await this.deps.repo.setArtifactShareLock(access.artifact.id, locked, Date.now());
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: locked ? 'share.lock_enabled' : 'share.lock_disabled',
      artifactId: access.artifact.id,
      ip: actor.ip,
    });
    return { agent_share_lock: locked };
  }

  /**
   * RD-3 embed toggle. Embedding widens *only* `frame-ancestors`, and only while the
   * artifact stays public, the operator keeps public links enabled, and an allowlist is
   * configured. Clearing any of those drops the widening on the next render (AD-2).
   */
  async setPublicNotice(actor: Actor, slug: string, enabled: boolean): Promise<{ public_notice_enabled: boolean }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'public_link', policy);
    await this.deps.repo.setArtifactPublicNoticeEnabled(access.artifact.id, enabled, Date.now());
    await recordAudit(this.deps.repo, {
      ts: Date.now(), actorType: actor.via === 'agent' ? 'agent' : 'human', actorId: actor.userId,
      action: enabled ? 'share.public_notice_enabled' : 'share.public_notice_disabled', artifactId: access.artifact.id,
      ip: actor.ip, sessionId: actor.sessionId, details: { slug },
    });
    return { public_notice_enabled: enabled };
  }

  async setEmbed(
    actor: Actor,
    slug: string,
    enabled: boolean,
  ): Promise<{ embed_enabled: boolean; allowed_origins: string[] }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'public_link', policy);
    const artifact = access.artifact;
    const ancestors = this.deps.config?.EMBED_FRAME_ANCESTORS ?? [];
    if (enabled) {
      if (!policy.POLICY_PUBLIC_LINKS) {
        throw invalidRequest('Public links are disabled by operator policy (POLICY_PUBLIC_LINKS=false), so embedding is unavailable.');
      }
      if (!artifact.public) {
        throw invalidRequest('Enable the public link first: only public artifacts can be embedded.');
      }
      if (ancestors.length === 0) {
        throw invalidRequest(
          'Embedding is disabled on this deployment: set EMBED_FRAME_ANCESTORS to the exact origins (e.g. https://docs.example.com) that may frame public artifacts.',
        );
      }
    }
    await this.deps.repo.setArtifactEmbedEnabled(artifact.id, enabled, Date.now());
    if (!enabled) this.deps.broker.revokeArtifact(artifact.id);
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: enabled ? 'share.embed_enabled' : 'share.embed_disabled',
      artifactId: artifact.id,
      ip: actor.ip,
      sessionId: actor.sessionId,
      details: { slug, allowed_origins: enabled ? ancestors : [] },
    });
    return { embed_enabled: enabled, allowed_origins: enabled ? ancestors : [] };
  }

  /**
   * Embed snippet for the Share dialog. Requires `RENDER_ORIGIN`: BASE_URL never serves
   * executable HTML (RD-2), so there is nothing embeddable without a separate render host.
   */
  async embedSnippet(
    actor: Actor,
    slug: string,
  ): Promise<{ embed_enabled: boolean; src: string | null; snippet: string | null; allowed_origins: string[] }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'public_link', policy);
    const artifact = access.artifact;
    const config = this.deps.config;
    const ancestors = config?.EMBED_FRAME_ANCESTORS ?? [];
    const effective = artifact.public && artifact.embedEnabled && policy.POLICY_PUBLIC_LINKS && ancestors.length > 0;
    if (!config?.renderOrigin) {
      return {
        embed_enabled: effective,
        src: null,
        snippet: null,
        allowed_origins: effective ? ancestors : [],
      };
    }
    const token = issueRenderToken(config.sessionSecret, { slug: artifact.slug, version: artifact.currentVersion });
    const src = `${config.renderOrigin}/r/${artifact.slug}/v/${artifact.currentVersion}/${token}/`;
    return {
      embed_enabled: effective,
      src,
      snippet: `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="${src}" width="100%" height="600" title="${artifact.title.replace(/"/g, '&quot;')}"></iframe>`,
      allowed_origins: effective ? ancestors : [],
    };
  }

  /** Expire pending invites past their window (called opportunistically). */
  async expireInvites(): Promise<number> {
    return this.deps.repo.expireStaleGrants(Date.now());
  }

  /**
   * M23 sweeper: active and pending grants whose JIT window elapsed become `expired`, every
   * open SSE stream and Yjs room for the grantee is closed immediately (AC-6), and each
   * expiry is written to the hash-chained audit log as `share.grant_expired`.
   *
   * Returns the number of grants that were newly expired.
   */
  async expireActiveGrants(now = Date.now()): Promise<number> {
    const due = await this.deps.repo.listDueGrants(now);
    let expired = 0;
    for (const grant of due) {
      if (!(await this.deps.repo.markGrantExpired(grant.id, now))) continue;
      expired += 1;
      const artifact = await this.deps.repo.findArtifactById(grant.artifactId, { includeDeleted: true });
      const userIds: string[] = [];
      if (grant.principalKind === 'group') {
        for (const member of await this.deps.repo.listGroupMembers(grant.principal)) {
          userIds.push(member.userId);
        }
      } else {
        const grantee = await this.deps.repo.findUserByAnyEmail(grant.principal);
        if (grantee) userIds.push(grantee.id);
      }
      // Close live SSE/Yjs connections for every affected user before the next tick.
      for (const userId of userIds) this.deps.broker.revokeAccess(userId, grant.artifactId);
      const group = grant.principalKind === 'group' ? await this.deps.repo.findGroupById(grant.principal) : undefined;
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: 'system',
        action: 'share.grant_expired',
        artifactId: grant.artifactId,
        targetEmail: grant.principalKind === 'email' ? grant.principal : null,
        details: {
          slug: artifact?.slug ?? null,
          role: grant.role,
          principal_kind: grant.principalKind,
          group: group?.name ?? null,
          expired_at: grant.expiresAt,
          live_sessions_closed: userIds.length,
        },
      });
    }
    return expired;
  }
}

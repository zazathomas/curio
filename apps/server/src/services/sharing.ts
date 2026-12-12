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
import type { Artifact, ArtifactVersion, Grant } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import { emailDomainAllowed, emailRequiresSso, type PolicyService, type PolicyValues } from './policy.js';
import { ServiceError, accessDenied, invalidRequest, notFound } from './errors.js';
import type { Broker } from './broker.js';
import type { EmailService } from './email.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import { uuid } from './crypto.js';
import type { AuthService } from './auth.js';
import type { PendingGate } from './confirmations.js';
import type { CurioIdentityPlugin } from '../auth/plugins/types.js';
import { inviteDeliveryCeiling, type AppConfig, type InviteDelivery } from '../config.js';
import { issueRenderToken } from './render.js';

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
  for (const name of actor.groups ?? []) {
    const group = await repo.findGroupByName(name);
    if (group) ids.add(group.id);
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
    const grants = await repo.listGrants(artifact.id);
    const now = options.now ?? Date.now();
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

export class SharingService {
  constructor(private readonly deps: SharingServiceDeps) {}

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
    const pendingActions = await this.listOpenPendingShares(access.artifact.id, Date.now());
    const pendingInvites: PendingInviteView[] = pendingActions.map((row) => ({
      id: row.id,
      emails: row.emails,
      groups: row.groups,
      role: row.role,
      expires_at: row.expiresAt,
      code: row.code,
    }));
    return {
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
    input: { expires_in_hours?: number | undefined; expires_at?: string | undefined },
    now: number,
    policy: PolicyValues,
  ): number {
    if (input.expires_in_hours !== undefined && input.expires_at !== undefined) {
      throw new ServiceError(400, 'invalid_expiry', 'Provide expires_in_hours or expires_at, not both.');
    }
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
      /** JIT grant window in hours (M23). */
      expires_in_hours?: number | undefined;
      /** Absolute JIT deadline as an ISO 8601 timestamp (M23). */
      expires_at?: string | undefined;
      /**
       * AUTH-7: requested delivery. Omit for the policy default. Agents may only request
       * the default; humans may deviate when POLICY_INVITE_DELIVERY_OVERRIDE is on.
       */
      delivery?: InviteDelivery | undefined;
    },
    options: ShareOptions = {},
  ): Promise<{ results: ShareOutcome[]; pending?: { id: string; confirmation_url: string; code: string; expires_at: number } }> {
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
    // Validate JIT / computed expiry before HL-2 gating so invalid timestamps never queue pending actions.
    const now = Date.now();
    const jit = input.expires_in_hours !== undefined || input.expires_at !== undefined;
    const expiresAt = this.resolveExpiry(input, now, policy);
    if (expiresAt <= now) {
      throw new ServiceError(400, 'invalid_expiry', 'Grant expiry must be in the future.');
    }
    const groups = [];
    for (const name of groupNames) {
      const group = await this.deps.repo.findGroupByName(name);
      if (!group) {
        const known = (await this.deps.repo.listGroups()).map((entry) => entry.name);
        throw invalidRequest(
          `Group "${name}" does not exist. Known groups: ${known.join(', ') || '(none)'}.`,
          { groups: known },
        );
      }
      groups.push(group);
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
    // Group-only shares skip the email path entirely (no magic links, no SMTP).
    if (invitable.length === 0 && shareableGroups.length === 0) {
      await recordAudit(this.deps.repo, {
        ts: Date.now(),
        actorType: actor.via === 'agent' ? 'agent' : 'human',
        actorId: actor.userId,
        action: 'share.blocked',
        artifactId: artifact.id,
        ip: actor.ip,
        details: {
          reason: results.every((result) => result.reason === 'assets_not_scanned')
            ? 'assets_not_scanned'
            : 'email_domain_not_allowed',
          count: results.length,
        },
      });
      return { results };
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
    // HL-2: policy-gated agent shares never execute immediately.
    if (actor.via === 'agent' && this.deps.gate && !options.skipGate) {
      // Deduplicate against already-pending share confirmations for the same normalized email(s) & role.
      if (invitable.length > 0 && shareableGroups.length === 0 && actor.userId) {
        const openPending = (await this.deps.repo.listPendingActionsForUser(actor.userId)).filter(
          (pa) => pa.artifactId === artifact.id && pa.kind === 'share' && pa.resolvedAt === null && pa.expiresAt > now,
        );
        const existingMatch = openPending.find((pa) => {
          const p = pa.payload as { emails?: unknown; groups?: unknown; role?: unknown };
          const pEmails = Array.isArray(p.emails)
            ? p.emails.filter((e): e is string => typeof e === 'string').map((e) => inviteKey(e))
            : [];
          const pGroups = Array.isArray(p.groups) ? p.groups : [];
          return (
            pGroups.length === 0 &&
            p.role === input.role &&
            pEmails.length === invitable.length &&
            invitable.every((email) => pEmails.includes(inviteKey(email)))
          );
        });
        if (existingMatch) {
          return {
            results: results.map((r) => (r.status === 'invited' ? { ...r, status: 'pending_confirmation' as const } : r)),
            pending: {
              id: existingMatch.id,
              confirmation_url: `${this.deps.baseUrl}/confirm/${existingMatch.id}`,
              code: existingMatch.code,
              expires_at: existingMatch.expiresAt,
            },
          };
        }
      }
      const decision = await this.deps.gate({
        actor,
        kind: 'share',
        artifact,
        summary: `Share "${artifact.title}" with ${targets.join(', ')} as ${input.role}`,
        payload: {
          emails: invitable,
          groups: shareableGroups.map((group) => group.name),
          role: input.role,
          expires_in_hours: input.expires_in_hours ?? null,
          expires_at: input.expires_at ?? null,
          delivery: input.delivery ?? null,
          blocked: results.filter((r) => r.status === 'blocked'),
        },
      });
      if (decision) {
        return {
          results: results.map((result) =>
            result.status === 'invited'
              ? {
                  email: result.email,
                  status: 'pending_confirmation',
                  confirmation_url: decision.confirmation_url,
                  code: decision.code,
                }
              : result,
          ),
          pending: decision,
        };
      }
    }

    // M23: a JIT window replaces the default invite window on both pending and active
    // grants, so `expires_at` survives the pending -> active transition unchanged.
    for (const result of results) {
      if (result.status === 'invited' || result.status === 'updated') result.expires_at = expiresAt;
    }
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
    const invited: string[] = [];
    for (const requested of invitable) {
      const current =
        existing.find((grant) => grant.principalKind === 'email' && grant.principal === requested) ??
        grantByKey.get(inviteKey(requested));
      // The spelling on record stays the principal: the magic link issued below must match
      // the grant row exactly for redemption to activate it.
      const email = current?.principal ?? requested;
      const isActive = current?.status === 'active';
      invited.push(email);
      const effectiveExpiresAt = isActive && !jit ? current.expiresAt : expiresAt;
      await this.deps.repo.upsertGrant({
        id: current?.id ?? uuid(),
        artifactId: artifact.id,
        folderId: null,
        principalKind: 'email',
        principal: email,
        role: input.role,
        status: isActive ? 'active' : 'pending',
        invitedBy: actor.userId,
        invitedAt: now,
        acceptedAt: isActive ? current.acceptedAt : null,
        expiresAt: effectiveExpiresAt,
      });

      if (current && current.role !== input.role) {
        // Downgrades take effect on live rooms within a second (AC-6, ED-2).
        const grantee = await this.deps.repo.findUserByAnyEmail(email);
        if (grantee) this.deps.broker.accessChanged(grantee.id, artifact.id, input.role);
      }
      const matched = results.find((result) => result.email === requested);
      if (matched) {
        matched.email = email;
        matched.status = current ? 'updated' : 'invited';
        matched.expires_at = effectiveExpiresAt;
      }
      if (isActive) continue;

      // AUTH-7: `sso` recipients get the artifact URL only; the grant activates on their
      // first OIDC / plugin sign-in. `magic_link` recipients get a single-use sign-in token.
      const delivery = matched?.delivery ?? this.resolveDelivery(actor, email, input.delivery, ceiling, policy);
      const artifactUrl = `${this.deps.baseUrl}/a/${artifact.slug}`;
      const link =
        delivery === 'magic_link'
          ? await this.deps.auth.issueMagicLink({
              email,
              purpose: 'invite',
              artifactId: artifact.id,
              role: input.role,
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
        role: input.role,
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
            summary: `You were invited as ${input.role} to "${artifact.title}".`,
            url: openUrl,
          });
        } catch (error) {
          this.deps.logger.warn('invitation_plugin_notify_failed', { message: (error as Error).message });
        }
      }
    }

    // AC-7: group grants act on every member immediately (resolution is per request).
    for (const group of shareableGroups) {
      const current = await this.deps.repo.findGrant(artifact.id, group.id, 'group');
      await this.deps.repo.upsertGrant({
        id: current?.id ?? uuid(),
        artifactId: artifact.id,
        folderId: null,
        principalKind: 'group',
        principal: group.id,
        role: input.role,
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
      if (current && current.role !== input.role) {
        for (const member of await this.deps.repo.listGroupMembers(group.id)) {
          this.deps.broker.accessChanged(member.userId, artifact.id, input.role);
        }
      }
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
              changes: invited.map((email) => `${email} → ${input.role}`),
              artifactUrl: `${this.deps.baseUrl}/a/${artifact.slug}`,
            }),
          );
        } catch (error) {
          this.deps.logger.warn('sharing_alert_failed', { message: (error as Error).message });
        }
      }
    }

    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.userId,
      action: 'share.invited',
      artifactId: artifact.id,
      ip: actor.ip,
      userAgent: actor.userAgent,
      sessionId: actor.sessionId,
      details: {
        slug,
        role: input.role,
        count: invitable.length + shareableGroups.length,
        groups: shareableGroups.map((group) => group.name),
        expires_at: expiresAt,
        jit,
        client: actor.clientName,
      },
    });

    return { results };
  }

  /** Load unresolved, unexpired share `pending_actions` for one artifact. */
  private async listOpenPendingShares(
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
    const rows = await this.deps.repo.query.all<Record<string, unknown>>(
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
    actor: Actor,
    artifact: Artifact,
    kind: 'email' | 'group',
    principal: string,
    now: number,
  ): Promise<boolean> {
    const openShares = await this.listOpenPendingShares(artifact.id, now);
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
        await this.deps.repo.resolvePendingAction(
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
        await this.deps.repo.query.run(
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
  ): Promise<{ results: { email: string; status: string; principal_kind?: 'email' | 'group' }[] }> {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'invite', policy);
    const artifact = access.artifact;
    const now = Date.now();
    const results: { email: string; status: string; principal_kind?: 'email' | 'group' }[] = [];
    for (const rawName of groups) {
      const groupName = rawName.trim();
      const group = await this.deps.repo.findGroupByName(groupName);
      if (group) {
        const revoked = await this.deps.repo.revokeGrant(artifact.id, group.id, now, 'group');
        if (revoked) {
          results.push({ email: group.name, status: 'revoked', principal_kind: 'group' });
          for (const member of await this.deps.repo.listGroupMembers(group.id)) {
            this.deps.broker.revokeAccess(member.userId, artifact.id);
          }
          await recordAudit(this.deps.repo, {
            ts: now,
            actorType: actor.via === 'agent' ? 'agent' : 'human',
            actorId: actor.userId,
            action: 'share.revoked',
            artifactId: artifact.id,
            ip: actor.ip,
            sessionId: actor.sessionId,
            details: { slug, group: group.name, client: actor.clientName },
          });
          continue;
        }
      }
      const cancelled = await this.cancelPendingInvitePrincipal(
        actor,
        artifact,
        'group',
        group?.name ?? groupName,
        now,
      );
      if (cancelled) {
        results.push({ email: group?.name ?? groupName, status: 'cancelled_pending', principal_kind: 'group' });
        await recordAudit(this.deps.repo, {
          ts: now,
          actorType: actor.via === 'agent' ? 'agent' : 'human',
          actorId: actor.userId,
          action: 'share.pending_cancelled',
          artifactId: artifact.id,
          ip: actor.ip,
          sessionId: actor.sessionId,
          details: { slug, group: group?.name ?? groupName, client: actor.clientName },
        });
      } else {
        results.push({ email: group?.name ?? rawName, status: 'not_found', principal_kind: 'group' });
      }
    }
    for (const raw of emails) {
      const email = raw.trim().toLowerCase();
      const revoked = await this.deps.repo.revokeGrant(artifact.id, email, now);
      if (revoked) {
        results.push({ email, status: 'revoked', principal_kind: 'email' });
        const grantee = await this.deps.repo.findUserByAnyEmail(email);
        if (grantee) this.deps.broker.revokeAccess(grantee.id, artifact.id);
        await recordAudit(this.deps.repo, {
          ts: now,
          actorType: actor.via === 'agent' ? 'agent' : 'human',
          actorId: actor.userId,
          action: 'share.revoked',
          artifactId: artifact.id,
          targetEmail: email,
          ip: actor.ip,
          sessionId: actor.sessionId,
          details: { slug, client: actor.clientName },
        });
        continue;
      }
      const cancelled = await this.cancelPendingInvitePrincipal(actor, artifact, 'email', email, now);
      if (cancelled) {
        results.push({ email, status: 'cancelled_pending', principal_kind: 'email' });
        await recordAudit(this.deps.repo, {
          ts: now,
          actorType: actor.via === 'agent' ? 'agent' : 'human',
          actorId: actor.userId,
          action: 'share.pending_cancelled',
          artifactId: artifact.id,
          targetEmail: email,
          ip: actor.ip,
          sessionId: actor.sessionId,
          details: { slug, client: actor.clientName },
        });
      } else {
        results.push({ email, status: 'not_found', principal_kind: 'email' });
      }
    }
    return { results };
  }

  /** Toggle the public link (owner only, policy-gated, HL-2 for agents) (AC-4, HL-2). */
  async setPublic(
    actor: Actor,
    slug: string,
    isPublic: boolean,
    options: ShareOptions = {},
  ):
    | Promise<{ public: boolean } | { pending_confirmation: true; confirmation_id: string; confirmation_url: string; code: string; expires_at: number }> {
    return this.setPublicImpl(actor, slug, isPublic, options);
  }

  private async setPublicImpl(
    actor: Actor,
    slug: string,
    isPublic: boolean,
    options: ShareOptions,
  ): Promise<
    { public: boolean } | { pending_confirmation: true; confirmation_id: string; confirmation_url: string; code: string; expires_at: number }
  > {
    const policy = await this.deps.policy.get();
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'public_link', policy);
    const artifact = access.artifact;
    if (isPublic && !policy.POLICY_PUBLIC_LINKS) {
      throw invalidRequest('Public links are disabled by operator policy (POLICY_PUBLIC_LINKS=false).');
    }
    if (isPublic && (await this.deps.repo.countNonCleanAssets(artifact.id)) > 0) {
      throw new ServiceError(
        409,
        'assets_not_scanned',
        'This artifact has assets that are not scanned clean yet, so a public link cannot be enabled. Retry once scanning finishes.',
      );
    }

    if (isPublic && actor.via === 'agent' && this.deps.gate && !options.skipGate) {
      const decision = await this.deps.gate({
        actor,
        kind: 'public_link',
        artifact,
        summary: `Enable a public link for "${artifact.title}"`,
        payload: { public: true },
      });
      if (decision) {
        return {
          pending_confirmation: true,
          confirmation_id: decision.id,
          confirmation_url: decision.confirmation_url,
          code: decision.code,
          expires_at: decision.expires_at,
        };
      }
    }

    await this.deps.repo.setArtifactPublic(artifact.id, isPublic, Date.now());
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
    return { public: isPublic };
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

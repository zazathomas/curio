/**
 * Runtime policy settings (AD-1) with operator overrides persisted in `settings`,
 * plus tightening reconciliation (AD-2).
 */

import type { AppConfig } from '../config.js';
import type { Repo } from '../db/repo.js';
import type { AuditEntry } from '../db/types.js';
import type { Logger } from '../logger.js';
import type { CurioIdentityPlugin } from '../auth/plugins/types.js';
import { recordAudit } from './audit.js';
import type { EmailService } from './email.js';
import type { Broker } from './broker.js';

export interface PolicyValues {
  POLICY_PUBLIC_LINKS: boolean;
  POLICY_EMAIL_DOMAINS: string[];
  POLICY_AGENT_SHARE_CONFIRMATION: 'all' | 'external' | 'off';
  POLICY_EDITORS_CAN_INVITE: boolean;
  /** AUTH-7: domains that must sign in through SSO; never issued magic links. */
  POLICY_SSO_DOMAINS: string[];
  /** AUTH-7: may a human sharer pick a non-default invite delivery (hybrid modes only)? */
  POLICY_INVITE_DELIVERY_OVERRIDE: boolean;
  CDN_ALLOWLIST: string[];
  CAP_DOWNLOADS: boolean;
  CAP_STORAGE: boolean;
  CAP_AI_COMPLETE: boolean;
  CAP_CONNECTORS: boolean;
  /** Derived (not operator-settable): an upstream model or viewer BYOK is configured. */
  AI_COMPLETE_AVAILABLE: boolean;
  MAX_CONTENT_BYTES: number;
  MAX_RENDERED_BYTES: number;
  MAX_ASSET_BYTES: number;
  MAX_USER_ASSET_BYTES: number;
  /** CM-8: optional per-artifact version cap; 0 means unlimited. */
  MAX_VERSIONS_PER_ARTIFACT: number;
  MAX_STORAGE_BYTES: number;
  MAX_STORAGE_VALUE_BYTES: number;
  MAX_DOWNLOAD_BYTES: number;
  MAX_BUNDLE_FILES: number;
  MAX_GRANTS_PER_ARTIFACT: number;
  INVITE_EXPIRY_DAYS: number;
  MAGIC_LINK_TTL_MINUTES: number;
  SESSION_TTL_DAYS: number;
  RETENTION_PURGE_GRACE_DAYS: number;
  /** UI-UX U2: workspace branding (public metadata, editable by operators). */
  BRAND_NAME: string;
  BRAND_BANNER_TEXT: string;
  BRAND_BANNER_TONE: 'neutral' | 'info' | 'warning';
  BRAND_LOGO_URL: string;
  BRAND_FAVICON_URL: string;
}

export type PolicyKey = keyof PolicyValues;

export const POLICY_KEYS: PolicyKey[] = [
  'POLICY_PUBLIC_LINKS',
  'POLICY_EMAIL_DOMAINS',
  'POLICY_AGENT_SHARE_CONFIRMATION',
  'POLICY_EDITORS_CAN_INVITE',
  'POLICY_SSO_DOMAINS',
  'POLICY_INVITE_DELIVERY_OVERRIDE',
  'CDN_ALLOWLIST',
  'CAP_DOWNLOADS',
  'CAP_STORAGE',
  'CAP_AI_COMPLETE',
  'CAP_CONNECTORS',
  'MAX_CONTENT_BYTES',
  'MAX_RENDERED_BYTES',
  'MAX_ASSET_BYTES',
  'MAX_USER_ASSET_BYTES',
  'MAX_VERSIONS_PER_ARTIFACT',
  'MAX_STORAGE_BYTES',
  'MAX_STORAGE_VALUE_BYTES',
  'MAX_DOWNLOAD_BYTES',
  'MAX_BUNDLE_FILES',
  'MAX_GRANTS_PER_ARTIFACT',
  'INVITE_EXPIRY_DAYS',
  'MAGIC_LINK_TTL_MINUTES',
  'SESSION_TTL_DAYS',
  'RETENTION_PURGE_GRACE_DAYS',
  'BRAND_NAME',
  'BRAND_BANNER_TEXT',
  'BRAND_BANNER_TONE',
  'BRAND_LOGO_URL',
  'BRAND_FAVICON_URL',
];

export function envPolicy(config: AppConfig): PolicyValues {
  return {
    POLICY_PUBLIC_LINKS: config.POLICY_PUBLIC_LINKS,
    POLICY_EMAIL_DOMAINS: config.POLICY_EMAIL_DOMAINS,
    POLICY_AGENT_SHARE_CONFIRMATION: config.POLICY_AGENT_SHARE_CONFIRMATION,
    POLICY_EDITORS_CAN_INVITE: config.POLICY_EDITORS_CAN_INVITE,
    POLICY_SSO_DOMAINS: config.POLICY_SSO_DOMAINS,
    POLICY_INVITE_DELIVERY_OVERRIDE: config.POLICY_INVITE_DELIVERY_OVERRIDE,
    CDN_ALLOWLIST: config.CDN_ALLOWLIST,
    CAP_DOWNLOADS: config.CAP_DOWNLOADS,
    CAP_STORAGE: config.CAP_STORAGE,
    CAP_AI_COMPLETE: config.CAP_AI_COMPLETE,
    CAP_CONNECTORS: config.CAP_CONNECTORS,
    AI_COMPLETE_AVAILABLE: Boolean(config.modelBaseUrl) || config.ALLOW_VIEWER_BYOK,
    MAX_CONTENT_BYTES: config.MAX_CONTENT_BYTES,
    MAX_RENDERED_BYTES: config.MAX_RENDERED_BYTES,
    MAX_ASSET_BYTES: config.MAX_ASSET_BYTES,
    MAX_USER_ASSET_BYTES: config.MAX_USER_ASSET_BYTES,
    MAX_VERSIONS_PER_ARTIFACT: config.MAX_VERSIONS_PER_ARTIFACT,
    MAX_STORAGE_BYTES: config.MAX_STORAGE_BYTES,
    MAX_STORAGE_VALUE_BYTES: config.MAX_STORAGE_VALUE_BYTES,
    MAX_DOWNLOAD_BYTES: config.MAX_DOWNLOAD_BYTES,
    MAX_BUNDLE_FILES: config.MAX_BUNDLE_FILES,
    MAX_GRANTS_PER_ARTIFACT: config.MAX_GRANTS_PER_ARTIFACT,
    INVITE_EXPIRY_DAYS: config.INVITE_EXPIRY_DAYS,
    MAGIC_LINK_TTL_MINUTES: config.MAGIC_LINK_TTL_MINUTES,
    SESSION_TTL_DAYS: config.SESSION_TTL_DAYS,
    RETENTION_PURGE_GRACE_DAYS: config.RETENTION_PURGE_GRACE_DAYS,
    BRAND_NAME: config.BRAND_NAME,
    BRAND_BANNER_TEXT: config.BRAND_BANNER_TEXT,
    BRAND_BANNER_TONE: config.BRAND_BANNER_TONE,
    BRAND_LOGO_URL: config.BRAND_LOGO_URL,
    BRAND_FAVICON_URL: config.BRAND_FAVICON_URL,
  };
}

/** Policy keys where `0` is a meaningful operator choice (unlimited) rather than invalid. */
const ZERO_ALLOWED: ReadonlySet<PolicyKey> = new Set<PolicyKey>([
  'MAX_USER_ASSET_BYTES',
  'MAX_VERSIONS_PER_ARTIFACT',
  'RETENTION_PURGE_GRACE_DAYS',
]);

/** String policy keys restricted to an explicit set of values. */
const STRING_ENUMS: Partial<Record<PolicyKey, readonly string[]>> = {
  BRAND_BANNER_TONE: ['neutral', 'info', 'warning'],
};

/** Max length per free-form string policy key (defense in depth over the env schema). */
const STRING_LENGTH_CAPS: Partial<Record<PolicyKey, number>> = {
  BRAND_NAME: 60,
  BRAND_BANNER_TEXT: 200,
  BRAND_LOGO_URL: 500,
  BRAND_FAVICON_URL: 500,
};

function coerce<K extends PolicyKey>(key: K, value: unknown, fallback: PolicyValues[K]): PolicyValues[K] {
  if (value === undefined || value === null) return fallback;
  if (typeof fallback === 'boolean') return (typeof value === 'boolean' ? value : fallback) as PolicyValues[K];
  if (typeof fallback === 'number') {
    const n = typeof value === 'number' ? value : Number(value);
    const zeroOk = ZERO_ALLOWED.has(key) && n === 0;
    return (Number.isFinite(n) && (n > 0 || zeroOk) ? n : fallback) as PolicyValues[K];
  }
  if (Array.isArray(fallback)) {
    if (!Array.isArray(value)) return fallback;
    return value.filter((v): v is string => typeof v === 'string').map((v) => v.toLowerCase()) as PolicyValues[K];
  }
  if (fallback === 'all' || fallback === 'external' || fallback === 'off') {
    return (['all', 'external', 'off'].includes(String(value)) ? value : fallback) as PolicyValues[K];
  }
  if (typeof fallback === 'string') {
    const enumValues = STRING_ENUMS[key];
    if (enumValues) {
      return (enumValues.includes(String(value)) ? String(value) : fallback) as PolicyValues[K];
    }
    const cap = STRING_LENGTH_CAPS[key] ?? 200;
    const text = typeof value === 'string' ? value.trim().slice(0, cap) : '';
    return ((text.length > 0 ? text : fallback) as PolicyValues[K]) ?? fallback;
  }
  return fallback as PolicyValues[K];
}

export interface ReconcileResult {
  publicArtifactsUnpublished: number;
  invitesExpired: number;
  /** AUTH-7: live magic-link sessions signed out because their domain became SSO-only. */
  ssoSessionsRevoked: number;
  /** AUTH-7: verified aliases dropped because their domain became SSO-only. */
  ssoAliasesRemoved: number;
  downloadsDisabled: boolean;
  /** AD-2: artifacts whose owner received a reconciliation notice. */
  ownersNotified: number;
  notes: string[];
}

/** AD-2: owner notifications emitted while reconciling a tightened policy. */
export interface PolicyNotificationDeps {
  email?: EmailService | undefined;
  identityPlugin?: CurioIdentityPlugin | null | undefined;
  logger?: Logger | undefined;
  /** Public origin used to build artifact links. Defaults to `config.baseUrl`. */
  baseUrl?: string | undefined;
  /** AUTH-3: closes live streams for sessions the SSO-domain sweep revokes. */
  broker?: Broker | undefined;
}

export class PolicyService {
  private cache: { value: PolicyValues; at: number } | null = null;
  private readonly notifier: PolicyNotificationDeps;

  constructor(
    private readonly repo: Repo,
    private readonly config: AppConfig,
    notifier: PolicyNotificationDeps = {},
  ) {
    this.notifier = notifier;
  }

  /** Effective policy: `settings` overrides layered over env defaults. */
  async get(): Promise<PolicyValues> {
    const now = Date.now();
    if (this.cache && now - this.cache.at < 1000) return this.cache.value;
    const defaults = envPolicy(this.config);
    const rows = await this.repo.listSettings();
    const value = { ...defaults };
    for (const row of rows) {
      if ((POLICY_KEYS as string[]).includes(row.key)) {
        const key = row.key as PolicyKey;
        (value as Record<string, unknown>)[key] = coerce(key, row.value, defaults[key] as never);
      }
    }
    this.cache = { value, at: now };
    return value;
  }

  invalidate(): void {
    this.cache = null;
  }

  /** Persist operator overrides and reconcile existing state (AD-2). */
  async update(
    patch: Partial<PolicyValues>,
    actor: { userId: string; ip?: string | null; userAgent?: string | null; sessionId?: string | null } | null,
  ): Promise<{ policy: PolicyValues; reconciliation: ReconcileResult }> {
    const before = await this.get();
    const now = Date.now();
    for (const [key, value] of Object.entries(patch)) {
      if (!(POLICY_KEYS as string[]).includes(key) || value === undefined) continue;
      await this.repo.setSetting(key, value, actor?.userId ?? null, now);
    }
    this.invalidate();
    const after = await this.get();
    const reconciliation = await this.reconcile(before, after, actor);
    return { policy: after, reconciliation };
  }

  /** Tightening rules: unpublish public links, expire disallowed invites, note capability cuts. */
  async reconcile(
    before: PolicyValues,
    after: PolicyValues,
    actor: { userId: string; ip?: string | null; userAgent?: string | null; sessionId?: string | null } | null,
  ): Promise<ReconcileResult> {
    const now = Date.now();
    const result: ReconcileResult = {
      publicArtifactsUnpublished: 0,
      invitesExpired: 0,
      ssoSessionsRevoked: 0,
      ssoAliasesRemoved: 0,
      downloadsDisabled: false,
      ownersNotified: 0,
      notes: [],
    };
    const auditActor = {
      actorType: 'human' as const,
      actorId: actor?.userId ?? null,
      ip: actor?.ip ?? null,
      userAgent: actor?.userAgent ?? null,
      sessionId: actor?.sessionId ?? null,
    };

    if (before.POLICY_PUBLIC_LINKS && !after.POLICY_PUBLIC_LINKS) {
      const publicArtifacts = await this.repo.listPublicArtifacts();
      for (const artifact of publicArtifacts) {
        await this.repo.setArtifactPublic(artifact.id, false, now);
        // RD-3/AD-2: an artifact that is no longer public cannot stay embed-enabled.
        if (artifact.embedEnabled) await this.repo.setArtifactEmbedEnabled(artifact.id, false, now);
        await recordAudit(this.repo, {
          ...auditActor,
          ts: now,
          action: 'policy.public_link_reconciled',
          artifactId: artifact.id,
          details: { reason: 'POLICY_PUBLIC_LINKS disabled', embed_disabled: artifact.embedEnabled },
        });
        result.publicArtifactsUnpublished += 1;
        result.ownersNotified += await this.notifyOwner(artifact.id, [
          'The public link was disabled because the operator policy no longer allows public artifacts.',
        ]);
      }
      if (publicArtifacts.length > 0) result.notes.push(`${publicArtifacts.length} public link(s) disabled`);
    }

    const domainsBefore = new Set(before.POLICY_EMAIL_DOMAINS);
    const domainsAfter = new Set(after.POLICY_EMAIL_DOMAINS);
    const tightened =
      after.POLICY_EMAIL_DOMAINS.length > 0 &&
      (before.POLICY_EMAIL_DOMAINS.length === 0 ||
        [...domainsBefore].some((domain) => !domainsAfter.has(domain)));
    if (tightened) {
      const expired = await this.repo.expireGrantsOutsideDomains(after.POLICY_EMAIL_DOMAINS, now);
      // One notice per artifact, listing every principal that lost access.
      const expiredByArtifact = new Map<string, string[]>();
      for (const grant of expired) {
        await recordAudit(this.repo, {
          ...auditActor,
          ts: now,
          action: 'policy.invite_expired',
          artifactId: grant.artifactId,
          targetEmail: grant.principal,
          details: { reason: 'POLICY_EMAIL_DOMAINS tightened' },
        });
        const principals = expiredByArtifact.get(grant.artifactId) ?? [];
        principals.push(grant.principal);
        expiredByArtifact.set(grant.artifactId, principals);
      }
      for (const [artifactId, principals] of expiredByArtifact) {
        result.ownersNotified += await this.notifyOwner(
          artifactId,
          principals.map(
            (principal) =>
              `${principal} lost access because their email domain is no longer allowed (POLICY_EMAIL_DOMAINS).`,
          ),
        );
      }
      result.invitesExpired = expired.length;
      if (expired.length > 0) result.notes.push(`${expired.length} pending invite(s) expired`);
    }

    // AUTH-7: a domain newly pinned to SSO must not keep any magic-link session alive. Only
    // domains added by this update are swept; sessions for long-standing SSO domains were
    // already refused at sign-in. HTTP requests fail on the next call; the Settings badge
    // (auth_method) is how a user finds what was signed out.
    const ssoBefore = new Set(before.POLICY_SSO_DOMAINS);
    const ssoAdded = after.POLICY_SSO_DOMAINS.filter((domain) => !ssoBefore.has(domain));
    if (ssoAdded.length > 0) {
      const revoked = await this.repo.revokeMagicLinkSessionsForDomains(ssoAdded, now);
      for (const entry of revoked) {
        for (const sessionId of entry.sessionIds) this.notifier.broker?.sessionRevoked(entry.userId, sessionId);
        await recordAudit(this.repo, {
          ...auditActor,
          ts: now,
          action: 'policy.sso_sessions_revoked',
          targetEmail: entry.email,
          details: { sessions: entry.sessions, reason: 'POLICY_SSO_DOMAINS added', domains: ssoAdded },
        });
        result.ssoSessionsRevoked += entry.sessions;
      }
      if (result.ssoSessionsRevoked > 0) {
        result.notes.push(
          `${result.ssoSessionsRevoked} magic-link session(s) signed out for SSO-only domain(s) ${ssoAdded.join(', ')}`,
        );
      }
      // A verified alias in an SSO-only domain would let a non-SSO primary identity reach
      // grants addressed to that domain, so the alias goes too. Streams on artifacts the
      // alias unlocked are closed; the client reconnects and is re-authorized without it.
      const aliases = await this.repo.deleteAliasesForDomains(ssoAdded);
      for (const alias of aliases) {
        for (const artifactId of alias.artifactIds) this.notifier.broker?.revokeAccess(alias.userId, artifactId);
        await recordAudit(this.repo, {
          ...auditActor,
          ts: now,
          action: 'policy.sso_alias_removed',
          targetEmail: alias.email,
          details: { user_id: alias.userId, reason: 'POLICY_SSO_DOMAINS added', domains: ssoAdded },
        });
        result.ssoAliasesRemoved += 1;
      }
      if (result.ssoAliasesRemoved > 0) {
        result.notes.push(`${result.ssoAliasesRemoved} verified alias(es) removed for SSO-only domain(s) ${ssoAdded.join(', ')}`);
      }
    }

    if (before.CAP_DOWNLOADS && !after.CAP_DOWNLOADS) {
      result.downloadsDisabled = true;
      result.notes.push('Downloads disabled; the sandbox bridge rejects window.curio.download.');
      await recordAudit(this.repo, {
        ...auditActor,
        ts: now,
        action: 'policy.capability_disabled',
        details: { capability: 'downloads' },
      });
    }

    return result;
  }

  /**
   * AD-2: tell the owner what a policy tightening did to their artifact. Metadata only —
   * never artifact content (EM-3). Returns 1 when a notification was attempted.
   */
  private async notifyOwner(artifactId: string, changes: string[]): Promise<number> {
    const artifact = await this.repo.findArtifactById(artifactId);
    if (!artifact) return 0;
    const owner = await this.repo.findUserById(artifact.ownerId);
    if (!owner) return 0;
    const baseUrl = this.notifier.baseUrl ?? this.config.baseUrl;
    const artifactUrl = `${baseUrl}/a/${artifact.slug}`;
    const email = this.notifier.email;
    this.notifier.logger?.info('policy_notice', {
      to: owner.email,
      slug: artifact.slug,
      changes,
      transport: email?.enabled ? 'smtp' : 'local_sink',
    });
    if (email) {
      try {
        await email.send(
          email.policyNotice({
            to: owner.email,
            title: artifact.title,
            slug: artifact.slug,
            changes,
            artifactUrl,
          }),
        );
      } catch (error) {
        this.notifier.logger?.warn('policy_notice_failed', { message: (error as Error).message });
      }
    }
    // Zero-SMTP deployments: the identity plugin forwards the same metadata-only notice.
    if (!email?.enabled && this.notifier.identityPlugin?.notify) {
      try {
        await this.notifier.identityPlugin.notify({
          kind: 'sharing_changed',
          toEmail: owner.email,
          subject: `Curio policy changed access to "${artifact.title}"`,
          summary: changes.join(' '),
          url: artifactUrl,
        });
      } catch (error) {
        this.notifier.logger?.warn('policy_notice_failed', { message: (error as Error).message });
      }
    }
    return 1;
  }

  /** Seed defaults into `settings` on first boot so operators see the effective values. */  async seedDefaults(): Promise<void> {
    const defaults = envPolicy(this.config);
    const existing = await this.repo.listSettings();
    const known = new Set(existing.map((row) => row.key));
    const now = Date.now();
    for (const key of POLICY_KEYS) {
      if (known.has(key)) continue;
      await this.repo.setSetting(key, defaults[key], null, now);
    }
  }
}

/** CI/email domain allowlist check (AC-3). Empty list means any domain. */
export function emailDomainAllowed(email: string, allowed: string[]): boolean {
  if (allowed.length === 0) return true;
  const domain = email.split('@')[1]?.toLowerCase() ?? '';
  return allowed.includes(domain);
}

/** AUTH-7: whether an address belongs to a domain that must sign in through SSO. */
export function emailRequiresSso(email: string, ssoDomains: string[]): boolean {
  if (ssoDomains.length === 0) return false;
  const domain = email.trim().split('@')[1]?.toLowerCase() ?? '';
  return domain.length > 0 && ssoDomains.includes(domain);
}

export function artifactOwnersPending(entry: AuditEntry): boolean {
  return entry.action.startsWith('policy.');
}

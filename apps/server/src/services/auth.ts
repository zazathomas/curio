/**
 * Pluggable human auth (AUTH-1..AUTH-5): scanner-safe magic links, sessions, OIDC,
 * local dev mode, and verified email aliases.
 *
 * GET /auth/verify never touches this module's redemption path — only POST does (AUTH-2).
 */

import { createHmac, randomBytes } from 'node:crypto';
import { authModeSupportsMagicLink, type AppConfig } from '../config.js';
import type { Repo } from '../db/repo.js';
import type { MagicLink, Session, SessionAuthMethod, User } from '../db/types.js';
import { generateSlug, localEmailSchema } from '@curio/shared';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import { invalidRequest, ServiceError } from './errors.js';
import { hashToken, randomToken, safeEqualHex, uuid } from './crypto.js';
import type { EmailService } from './email.js';
import { emailRequiresSso, type PolicyService } from './policy.js';
import type { Broker } from './broker.js';
import type { GroupService } from './groups.js';
import { extractOidcGroupClaim, filterOidcGroupNames } from './oidcGroups.js';

const FORBIDDEN_CLAIM_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const PROTECTED_IDENTITY_CLAIMS = new Set(['email', 'email_verified', 'sub', 'name']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readClaimValue(claims: Record<string, unknown>, claimPath: string): unknown {
  if (FORBIDDEN_CLAIM_SEGMENTS.has(claimPath)) return undefined;
  if (Object.prototype.hasOwnProperty.call(claims, claimPath)) return claims[claimPath];
  const segments = claimPath.split('.');
  if (segments.some((segment) => FORBIDDEN_CLAIM_SEGMENTS.has(segment))) return undefined;
  let current: unknown = claims;
  for (const segment of segments) {
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

/**
 * Inject a UserInfo-derived group claim into a copy of the ID token claims. Never touches
 * `email`, `email_verified`, `sub`, or `name`, even when the configured claim key collides
 * with one of those identity claims.
 */
function injectGroupClaim(
  claims: Record<string, unknown>,
  claimPath: string,
  value: unknown,
): Record<string, unknown> {
  if (FORBIDDEN_CLAIM_SEGMENTS.has(claimPath)) return claims;
  const exact = Object.prototype.hasOwnProperty.call(claims, claimPath);
  if (PROTECTED_IDENTITY_CLAIMS.has(claimPath)) return claims;
  const segments = claimPath.split('.');
  if (segments.some((segment) => FORBIDDEN_CLAIM_SEGMENTS.has(segment))) return claims;
  if (!exact && PROTECTED_IDENTITY_CLAIMS.has(segments[0] as string)) return claims;

  const copy: Record<string, unknown> = { ...claims };
  if (exact || segments.length === 1) {
    copy[claimPath] = value;
    return copy;
  }
  let target = copy;
  let source: unknown = claims;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i] as string;
    const sourceChild =
      isPlainObject(source) && Object.prototype.hasOwnProperty.call(source, segment)
        ? source[segment]
        : undefined;
    const child: Record<string, unknown> = isPlainObject(sourceChild) ? { ...sourceChild } : {};
    target[segment] = child;
    target = child;
    source = sourceChild;
  }
  target[segments[segments.length - 1] as string] = value;
  return copy;
}

export type MagicLinkPurpose = 'signin' | 'invite' | 'alias';

/**
 * Evaluate the OIDC `email_verified` ID token claim.
 *
 * - `true` / `"true"` is always accepted.
 * - Explicit `false` / `"false"` is always rejected, even when `OIDC_REQUIRE_EMAIL_VERIFIED=false`,
 *   so an IdP that emits the claim cannot allow unverified accounts to hijack email grants.
 * - An omitted (`undefined` / `null`) claim is accepted only when `requireEmailVerified` is `false`.
 * - Any other unexpected value fails closed.
 */
export function isOidcEmailVerified(claim: unknown, requireEmailVerified: boolean): boolean {
  if (claim === true || claim === 'true') return true;
  if (claim === false || claim === 'false') return false;
  if (claim === undefined || claim === null) return !requireEmailVerified;
  return false;
}

export interface IssueMagicLinkInput {
  email: string;
  purpose: MagicLinkPurpose;
  artifactId?: string | null;
  role?: string | null;
  createdBy?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export interface IssuedMagicLink {
  id: string;
  token: string;
  link: string;
  expiresAt: number;
  email: string;
  purpose: MagicLinkPurpose;
}

export interface SessionCookieOptions {
  name: string;
  value: string;
  maxAgeSeconds: number;
  secure: boolean;
  httpOnly: true;
  sameSite: 'Lax';
  path: '/';
}

export const SESSION_COOKIE = 'curio_session';
export const OIDC_STATE_COOKIE = 'curio_oidc';

export type RedeemResult =
  | {
      ok: true;
      user: User;
      session: Session;
      sessionToken: string;
      redirectTo: string;
      activatedGrants: number;
      purpose: MagicLinkPurpose;
    }
  | { ok: false; reason: 'invalid' | 'used' | 'expired' | 'sso_required' | 'deactivated' };

export interface RequestMeta {
  ip?: string | null;
  userAgent?: string | null;
}

export class AuthService {
  /** Memoized identity for LOCAL_DEV_AUTO_LOGIN (avoids a user lookup per request). */
  private localDevUser: User | null = null;
  /** Wired after construction (the broker is built later in createApp); closes live streams on revocation. */
  private broker: Broker | null = null;
  /** Wired after construction (groups are built later in createApp); syncs OIDC memberships on login. */
  private groups: GroupService | null = null;

  constructor(
    private readonly repo: Repo,
    private readonly config: AppConfig,
    private readonly email: EmailService,
    private readonly logger: Logger,
    /** AUTH-7: live `POLICY_SSO_DOMAINS`; absent only in narrow unit tests. */
    private readonly policy?: PolicyService,
  ) {}

  setBroker(broker: Broker): void {
    this.broker = broker;
  }

  setGroups(groups: GroupService): void {
    this.groups = groups;
  }

  /** AUTH-7: a magic link may never stand in for SSO on an SSO-only domain. */
  private async requiresSso(email: string): Promise<boolean> {
    if (!this.policy) return false;
    const policy = await this.policy.get();
    return emailRequiresSso(email, policy.POLICY_SSO_DOMAINS);
  }

  get sessionTtlMs(): number {
    return this.config.SESSION_TTL_DAYS * 24 * 3600 * 1000;
  }

  get magicLinkTtlMs(): number {
    return this.config.MAGIC_LINK_TTL_MINUTES * 60 * 1000;
  }

  verifyLink(token: string): string {
    return `${this.config.baseUrl}/auth/verify?token=${encodeURIComponent(token)}`;
  }

  artifactUrl(slug: string): string {
    return `${this.config.baseUrl}/a/${slug}`;
  }

  /** Issue a single-use magic link; the newest link invalidates older ones (AUTH-1). */
  async issueMagicLink(input: IssueMagicLinkInput): Promise<IssuedMagicLink> {
    const now = Date.now();
    const email = input.email.trim().toLowerCase();
    // AUTH-7: sign-in and invite tokens exist only in modes that redeem them; alias
    // verification stays available because it proves inbox ownership for an account that
    // already signed in through the configured mode.
    if (input.purpose !== 'alias' && !authModeSupportsMagicLink(this.config.AUTH_MODE)) {
      throw new ServiceError(
        400,
        'invite_delivery_unavailable',
        `Magic links are not issued under AUTH_MODE=${this.config.AUTH_MODE}; recipients sign in through SSO.`,
        { purpose: input.purpose },
      );
    }
    if (await this.requiresSso(email)) {
      throw new ServiceError(
        400,
        'sso_required',
        `${email} belongs to an SSO-only domain (POLICY_SSO_DOMAINS) and cannot receive a magic link.`,
        { email, purpose: input.purpose },
      );
    }
    await this.repo.invalidateMagicLinks(email, input.purpose, input.artifactId ?? null, now);
    const token = randomToken(32);
    const link: MagicLink = {
      id: uuid(),
      email,
      purpose: input.purpose,
      artifactId: input.artifactId ?? null,
      role: input.role ?? null,
      tokenHash: hashToken(token),
      expiresAt: now + this.magicLinkTtlMs,
      usedAt: null,
      createdBy: input.createdBy ?? null,
      createdAt: now,
    };
    await this.repo.insertMagicLink(link);
    await recordAudit(this.repo, {
      ts: now,
      actorType: input.createdBy ? 'human' : 'anonymous',
      actorId: input.createdBy ?? null,
      action: 'auth.magic_link_issued',
      artifactId: input.artifactId ?? null,
      targetEmail: email,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      details: { purpose: input.purpose, expires_at: link.expiresAt },
    });
    return {
      id: link.id,
      token,
      link: this.verifyLink(token),
      expiresAt: link.expiresAt,
      email,
      purpose: input.purpose,
    };
  }

  /** Read-only token lookup for the GET confirmation page (never mutates). */
  async peekMagicLink(token: string): Promise<MagicLink | undefined> {
    if (!token) return undefined;
    return this.repo.findMagicLinkByTokenHash(hashToken(token));
  }

  /**
   * True when the address belongs to an account an operator or SCIM disabled.
   * Callers answer with the same uniform response they give any other address (AC-8), so this
   * only ever suppresses delivery — it never becomes an existence oracle.
   */
  async isAccountDeactivated(email: string): Promise<boolean> {
    const user = await this.repo.findUserByAnyEmail(email);
    return user !== undefined && user.deactivatedAt !== null;
  }

  /** Atomically redeem a magic link (POST /auth/verify only). */
  async redeemMagicLink(token: string, meta: RequestMeta, existingSessionId?: string | null): Promise<RedeemResult> {
    if (!token) return { ok: false, reason: 'invalid' };
    const now = Date.now();
    const tokenHash = hashToken(token);
    const found = await this.repo.findMagicLinkByTokenHash(tokenHash);
    if (!found) return { ok: false, reason: 'invalid' };
    if (found.usedAt !== null) return { ok: false, reason: 'used' };
    if (found.expiresAt <= now) return { ok: false, reason: 'expired' };
    // AUTH-7 defense in depth: a token minted before the mode or the SSO-domain policy
    // changed must not become a session now. The token is left unconsumed; it simply
    // cannot be redeemed while the policy stands.
    if (found.purpose !== 'alias' && !authModeSupportsMagicLink(this.config.AUTH_MODE)) {
      return { ok: false, reason: 'sso_required' };
    }
    if (await this.requiresSso(found.email)) return { ok: false, reason: 'sso_required' };
    // Deactivation is checked before the token is consumed, so a disabled account cannot
    // convert a live link into a session (and a later reactivation leaves the link unused).
    if (await this.isAccountDeactivated(found.email)) return { ok: false, reason: 'deactivated' };
    if (found.purpose === 'alias' && found.createdBy) {
      const owner = await this.repo.findUserById(found.createdBy);
      if (owner?.deactivatedAt != null) return { ok: false, reason: 'deactivated' };
    }
    const redeemed = await this.repo.redeemMagicLink(tokenHash, now);
    if (!redeemed) return { ok: false, reason: 'used' };

    let redirectTo = '/';
    let activatedGrants = 0;

    if (found.purpose === 'alias' && found.createdBy) {
      const user = await this.repo.findUserById(found.createdBy);
      if (!user) return { ok: false, reason: 'invalid' };
      await this.repo.insertAlias({ email: found.email, userId: user.id, verifiedAt: now });
      const activated = await this.repo.activateGrantsForEmails([found.email], now);
      await this.repo.activateFolderGrantsForEmails([found.email], now);
      activatedGrants = activated.length;
      await recordAudit(this.repo, {
        ts: now,
        actorType: 'human',
        actorId: user.id,
        action: 'auth.alias_verified',
        targetEmail: found.email,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
      });
      const session = await this.createSession(user, meta, existingSessionId ?? null, 'magic_link');
      await this.repo.updateUserLastSeen(user.id, now);
      return {
        ok: true,
        user,
        session: session.session,
        sessionToken: session.token,
        redirectTo: '/settings',
        activatedGrants,
        purpose: found.purpose,
      };
    }

    const user = await this.provisionUser(found.email);
    const emails = await this.repo.allEmailsForUser(user.id);
    const activated = await this.repo.activateGrantsForEmails(emails, now);
    await this.repo.activateFolderGrantsForEmails(emails, now);
    activatedGrants = activated.length;

    if (found.artifactId) {
      const artifact = await this.repo.findArtifactById(found.artifactId);
      if (artifact && artifact.deletedAt === null) redirectTo = `/a/${artifact.slug}`;
    }

    const session = await this.createSession(user, meta, existingSessionId ?? null, 'magic_link');
    await this.repo.updateUserLastSeen(user.id, now);
    await recordAudit(this.repo, {
      ts: now,
      actorType: 'human',
      actorId: user.id,
      action: 'auth.session_created',
      artifactId: found.artifactId,
      targetEmail: user.email,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
      sessionId: session.session.id,
      details: { purpose: found.purpose, activated_grants: activatedGrants },
    });
    return {
      ok: true,
      user,
      session: session.session,
      sessionToken: session.token,
      redirectTo,
      activatedGrants,
      purpose: found.purpose,
    };
  }

  /** Provision a user row if new; operator status comes from OPERATOR_EMAILS (AD-4). */
  async provisionUser(email: string, displayName?: string | null): Promise<User> {
    const normalized = email.trim().toLowerCase();
    const existing = await this.repo.findUserByAnyEmail(normalized);
    if (existing) return existing;
    const now = Date.now();
    const isOperator = this.config.OPERATOR_EMAILS.includes(normalized);
    const user: User = {
      id: uuid(),
      email: normalized,
      displayName: displayName ?? null,
      createdAt: now,
      lastSeenAt: now,
      isOperator,
      commentNotifications: false,
      deactivatedAt: null,
    };
    await this.repo.insertUser(user);
    await recordAudit(this.repo, {
      ts: now,
      actorType: 'system',
      actorId: user.id,
      action: 'user.provisioned',
      targetEmail: normalized,
      details: { is_operator: isOperator },
    });
    return user;
  }

  async createSession(
    user: User,
    meta: RequestMeta,
    rotateExistingSessionId: string | null,
    /** AUTH-3: which sign-in path established this session; shown in Settings → Sessions. */
    authMethod: SessionAuthMethod,
  ): Promise<{ session: Session; token: string }> {
    const now = Date.now();
    if (rotateExistingSessionId) {
      await this.repo.revokeSession(user.id, rotateExistingSessionId, now);
    }
    const token = randomToken(32);
    const session: Session = {
      id: uuid(),
      userId: user.id,
      tokenHash: hashToken(token),
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + this.sessionTtlMs,
      revokedAt: null,
      userAgent: meta.userAgent ?? null,
      ip: meta.ip ?? null,
      authMethod,
    };
    await this.repo.insertSession(session);
    if (this.email.enabled) {
      try {
        await this.email.send(
          this.email.newSession({ to: user.email, userAgent: session.userAgent, ip: session.ip, at: now }),
        );
      } catch (error) {
        this.logger.warn('session_alert_failed', { message: (error as Error).message });
      }
    }
    return { session, token };
  }

  /** Resolve a session cookie value to its user; touched at most once a minute. */
  async authenticateSession(token: string): Promise<{ session: Session; user: User } | null> {
    if (!token) return null;
    const session = await this.repo.findSessionByTokenHash(hashToken(token));
    if (!session) return null;
    const now = Date.now();
    if (session.revokedAt !== null || session.expiresAt <= now) return null;
    const user = await this.repo.findUserById(session.userId);
    if (!user) return null;
    // A deactivated account holds no live session, even if a cookie survived the revocation (AC-7).
    if (user.deactivatedAt !== null) return null;
    if (now - session.lastSeenAt > 60_000) {
      await this.repo.touchSession(session.id, now);
      await this.repo.updateUserLastSeen(user.id, now);
    }
    return { session, user };
  }

  async revokeSessionById(user: User, sessionId: string): Promise<boolean> {
    const revoked = await this.repo.revokeSession(user.id, sessionId, Date.now());
    if (revoked > 0) {
      // AUTH-3: the revoked cookie's SSE, collab, and inbox streams close now, on every pod.
      this.broker?.sessionRevoked(user.id, sessionId);
      await recordAudit(this.repo, {
        ts: Date.now(),
        actorType: 'human',
        actorId: user.id,
        action: 'auth.session_revoked',
        sessionId,
        targetEmail: user.email,
      });
    }
    return revoked > 0;
  }

  sessionCookie(token: string): SessionCookieOptions {
    return {
      name: SESSION_COOKIE,
      value: token,
      maxAgeSeconds: Math.floor(this.sessionTtlMs / 1000),
      secure: this.config.baseUrl.startsWith('https://'),
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
    };
  }

  /* --------------------------------- OIDC -------------------------------- */

  private signState(payload: Record<string, unknown>): string {
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const mac = createHmac('sha256', this.config.sessionSecret).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  private verifyState(value: string | undefined): Record<string, unknown> | null {
    if (!value || !value.includes('.')) return null;
    const [body, mac] = value.split('.') as [string, string];
    const expected = createHmac('sha256', this.config.sessionSecret).update(body).digest('base64url');
    if (!safeEqualHex(mac, expected)) return null;
    try {
      const parsed: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  private async oidcClient(): Promise<import('openid-client').Configuration> {
    if (!this.config.OIDC_ISSUER || !this.config.OIDC_CLIENT_ID) {
      throw new Error('OIDC is not configured.');
    }
    const client = await import('openid-client');
    return client.discovery(
      new URL(this.config.OIDC_ISSUER),
      this.config.OIDC_CLIENT_ID,
      this.config.OIDC_CLIENT_SECRET ?? undefined,
    );
  }

  /** Build the authorization URL with PKCE + state (AUTH-1.2). */
  async oidcAuthorizationUrl(): Promise<{ url: string; stateCookie: string }> {
    const client = await import('openid-client');
    const config = await this.oidcClient();
    const codeVerifier = client.randomPKCECodeVerifier();
    const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier);
    const state = client.randomState();
    const nonce = client.randomNonce();
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: `${this.config.baseUrl}/auth/oidc/callback`,
      scope: this.config.oidcScopes,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
      nonce,
    });
    return {
      url: url.href,
      stateCookie: this.signState({ codeVerifier, state, nonce }),
    };
  }

  /** Complete the OIDC callback, mapping the verified email to a user row. */
  async oidcCallback(
    currentUrl: string,
    stateCookieValue: string | undefined,
    meta: RequestMeta,
  ): Promise<{ ok: true; user: User; session: Session; token: string } | { ok: false; reason: string }> {
    const state = this.verifyState(stateCookieValue);
    if (!state) return { ok: false, reason: 'invalid_state' };
    const client = await import('openid-client');
    const config = await this.oidcClient();
    let claims: Record<string, unknown>;
    try {
      const tokens = await client.authorizationCodeGrant(config, new URL(currentUrl), {
        // SAFETY: the signed state cookie is created by oidcAuthorizationUrl with these exact keys.
        pkceCodeVerifier: state.codeVerifier as string,
        expectedState: state.state as string,
        expectedNonce: state.nonce as string,
      });
      // SAFETY: IDToken is a JWT payload (string-keyed claims object); the fields we read
      // (email, email_verified, name) are re-validated below before use.
      claims = (tokens.claims() ?? {}) as unknown as Record<string, unknown>;
      const claimPath = this.config.OIDC_GROUP_CLAIM;
      const userinfoEndpoint = config.serverMetadata().userinfo_endpoint;
      if (
        this.config.oidcGroupsEnabled &&
        this.config.OIDC_FETCH_USERINFO &&
        extractOidcGroupClaim(claims, claimPath).found === false &&
        typeof tokens.access_token === 'string' &&
        tokens.access_token.length > 0 &&
        typeof claims.sub === 'string' &&
        claims.sub.length > 0 &&
        typeof userinfoEndpoint === 'string' &&
        userinfoEndpoint.length > 0
      ) {
        try {
          const userinfo = await client.fetchUserInfo(config, tokens.access_token, claims.sub);
          const info = userinfo as unknown as Record<string, unknown>;
          if (extractOidcGroupClaim(info, claimPath).found) {
            const value = readClaimValue(info, claimPath);
            if (value !== undefined) claims = injectGroupClaim(claims, claimPath, value);
          }
        } catch (error) {
          this.logger.warn('oidc_userinfo_failed', { message: (error as Error).message });
          return { ok: false, reason: 'userinfo_failed' };
        }
      }
    } catch (error) {
      this.logger.warn('oidc_callback_failed', { message: (error as Error).message });
      return { ok: false, reason: 'invalid_grant' };
    }
    return this.completeOidcClaims(claims, meta);
  }

  /** Validate OIDC ID token claims, provision/match the user, and mint an OIDC session. */
  async completeOidcClaims(
    claims: Record<string, unknown>,
    meta: RequestMeta,
  ): Promise<{ ok: true; user: User; session: Session; token: string } | { ok: false; reason: string }> {
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : null;
    const emailVerified = isOidcEmailVerified(claims.email_verified, this.config.OIDC_REQUIRE_EMAIL_VERIFIED);
    if (!email || !emailVerified) return { ok: false, reason: 'email_unverified' };
    const displayName = typeof claims.name === 'string' ? claims.name : null;
    const user = await this.provisionUser(email, displayName);
    if (user.deactivatedAt !== null) return { ok: false, reason: 'deactivated' };
    if (this.config.oidcGroupsEnabled && this.groups) {
      const extracted = extractOidcGroupClaim(claims, this.config.OIDC_GROUP_CLAIM);
      if (extracted.invalidType) {
        this.logger.warn('oidc_group_claim_invalid_type', {
          skipped_non_string: extracted.skippedNonString,
        });
      } else if (extracted.skippedNonString > 0) {
        this.logger.warn('oidc_group_claim_non_string_values', {
          skipped_non_string: extracted.skippedNonString,
        });
      }
      const filtered = filterOidcGroupNames(extracted.values, this.config.oidcGroupPatterns);
      if (filtered.skippedInvalid > 0) {
        this.logger.warn('oidc_group_names_invalid', {
          skipped_invalid: filtered.skippedInvalid,
          skipped_unmatched: filtered.skippedUnmatched,
        });
      }
      await this.groups.syncOidcMemberships(user, filtered.matched, {
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
        sessionId: null,
      });
    }
    const emails = await this.repo.allEmailsForUser(user.id);
    await this.repo.activateGrantsForEmails(emails, Date.now());
    await this.repo.activateFolderGrantsForEmails(emails, Date.now());
    const session = await this.createSession(user, meta, null, 'oidc');
    await recordAudit(this.repo, {
      ts: Date.now(),
      actorType: 'human',
      actorId: user.id,
      action: 'auth.oidc_login',
      targetEmail: user.email,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
      sessionId: session.session.id,
    });
    return { ok: true, user, session: session.session, token: session.token };
  }

  /** Local dev convenience: sign in as a loopback user without email (AUTH-1.3). */
  async localLogin(email: string | undefined, meta: RequestMeta): Promise<{ user: User; session: Session; token: string }> {
    const supplied = email?.trim();
    const target = supplied || this.config.LOCAL_DEV_EMAIL || `local-${generateSlug()}@localhost`;
    // Defensive: the route already validated `email`, and `loadConfig` validated LOCAL_DEV_EMAIL,
    // but this method is the single gate before a user row is provisioned.
    const parsed = localEmailSchema.safeParse(target);
    if (!parsed.success) {
      throw invalidRequest('Enter a valid email address, or name@localhost for local development.');
    }
    const user = await this.provisionLocalIdentity(parsed.data, 'Local developer');
    if (user.deactivatedAt !== null) {
      throw new ServiceError(
        403,
        'account_deactivated',
        'This account was deactivated by an administrator. Ask an operator to reactivate it.',
      );
    }
    const emails = await this.repo.allEmailsForUser(user.id);
    await this.repo.activateGrantsForEmails(emails, Date.now());
    await this.repo.activateFolderGrantsForEmails(emails, Date.now());
    const session = await this.createSession(user, meta, null, 'local');
    await recordAudit(this.repo, {
      ts: Date.now(),
      actorType: 'human',
      actorId: user.id,
      action: 'auth.local_login',
      targetEmail: user.email,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
      sessionId: session.session.id,
    });
    return { user, session: session.session, token: session.token };
  }

  /**
   * LOCAL_DEV_AUTO_LOGIN: the dev identity every unauthenticated request is treated as.
   * No session row or cookie is created — the actor is resolved per request — so enabling
   * this cannot mint credentials that outlive the flag. `config.ts` refuses to start with
   * this flag on a non-loopback bind unless ALLOW_NON_LOOPBACK_LOCAL_AUTH is set.
   */
  async resolveLocalDevUser(): Promise<User> {
    if (this.localDevUser) return this.localDevUser;
    const target = (this.config.LOCAL_DEV_EMAIL ?? 'dev@localhost').trim().toLowerCase();
    const user = await this.provisionLocalIdentity(target, 'Local developer');
    this.localDevUser = user;
    return user;
  }

  /**
   * Non-operator account for probes, smoke tests, and scripted checks against an
   * `AUTH_MODE=local` server (`LOCAL_TEST_USER_EMAIL`, default `tester@localhost`), reachable
   * through `POST /auth/local-login` like any other local address. It is the one `@localhost`
   * identity that is never promoted to operator, so traffic signed in as it sees the same
   * denials as a regular member; a row promoted by an earlier sign-in is demoted. `config.ts`
   * refuses to start if the address is also listed in `OPERATOR_EMAILS`.
   */
  async resolveLocalTestUser(): Promise<User> {
    let user = await this.provisionUser(this.config.LOCAL_TEST_USER_EMAIL, 'Local test user');
    if (user.isOperator) {
      await this.repo.setUserOperator(user.id, false);
      user = { ...user, isOperator: false };
    }
    return user;
  }

  /**
   * Provision a local identity and apply the `@localhost` operator shortcut, which every
   * loopback developer account gets except the test user.
   */
  private async provisionLocalIdentity(email: string, displayName: string): Promise<User> {
    if (email === this.config.LOCAL_TEST_USER_EMAIL) return this.resolveLocalTestUser();
    let user = await this.provisionUser(email, displayName);
    if (user.email.endsWith('@localhost') && !user.isOperator) {
      await this.repo.setUserOperator(user.id, true);
      user = { ...user, isOperator: true };
    }
    return user;
  }

  static newEphemeralEmail(): string {
    return `user-${randomBytes(4).toString('hex')}@example.com`;
  }
}

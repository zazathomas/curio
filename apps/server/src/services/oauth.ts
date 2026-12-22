/**
 * OAuth 2.1 authorization server (AI-1, AI-3): authorization code + PKCE S256, device
 * authorization grant, 15-minute access tokens, and rotating refresh tokens whose reuse
 * revokes the whole family with a high-severity audit record.
 */

import { timingSafeEqual, createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  DEFAULT_TOKEN_SCOPES,
  SCOPE,
  normalizeScopes,
  type Scope,
} from '@curio/shared';
import type { AppConfig } from '../config.js';
import type { OAuthClient, OAuthDeviceCode, OAuthRefreshToken, User } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import { hashToken, randomHex, randomToken, uuid } from './crypto.js';
import type { Broker } from './broker.js';
import type { EmailService } from './email.js';
import { checkRateLimit, RATE_LIMITS, type RateLimiter } from '../middleware/rateLimit.js';
import {
  ClientMetadataError,
  type ClientMetadataService,
  type ValidatedClientMetadata,
  looksLikeClientIdUrl,
  matchesRedirectUri,
  redirectUriProblem,
} from './clientMetadata.js';

export const OAUTH_SCOPES: readonly Scope[] = [
  SCOPE.READ,
  SCOPE.WRITE,
  SCOPE.COMMENT,
  SCOPE.SHARE,
  SCOPE.DELETE,
  SCOPE.STORAGE_WRITE,
  SCOPE.EXPORT,
  SCOPE.INSPECT,
];

export const AUTH_CODE_TTL_MS = 10 * 60 * 1000;
export const DEVICE_CODE_TTL_MS = 10 * 60 * 1000;
export const DEVICE_POLL_INTERVAL_SECONDS = 5;
const USER_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export interface OAuthErrorPayload {
  error: string;
  error_description?: string;
  status?: number;
}

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

export interface OAuthServiceDeps {
  repo: Repo;
  config: AppConfig;
  logger: Logger;
  /** AUTH-3: new-session security alert for CLI/OAuth logins. */
  email?: EmailService | undefined;
  /** Ends the live streams and MCP sessions held by an access token of a revoked family. */
  broker: Broker;
  /** Per-user rate limiting for opt-in CIMD lookups (10/min). */
  limiter: RateLimiter;
  /** Client ID Metadata Document fetcher (CIMD; constructor deps default to the real ones). */
  clientMetadata: ClientMetadataService;
  now?: () => number;
}

/** Request metadata attached to a new token family (AUTH-3 security alert). */
export interface OAuthClientContext {
  userAgent?: string | null;
  ip?: string | null;
}

export interface IssuedTokens {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
  artifact_scope?: string[];
}

export interface AuthorizeInput {
  clientId: string;
  redirectUri: string;
  scopes: Scope[];
  artifactScope: string[] | null;
  codeChallenge: string;
}

/** Authorization request client: registered (opaque id) or CIMD (client_id URL). */
export interface AuthorizedClient {
  id: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  /** CIMD clients: the verified client_id host; null for dynamically registered clients. */
  host: string | null;
}

function base64url(bytes: Buffer | string): string {
  return Buffer.from(bytes).toString('base64url');
}

/** RFC 7636 S256 verification (constant-time compare of the digests). */
export function verifyPkce(verifier: string, challenge: string): boolean {
  if (verifier.length < 43 || verifier.length > 128) return false;
  const expected = Buffer.from(base64url(createHash('sha256').update(verifier).digest()), 'utf8');
  const actual = Buffer.from(challenge, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function userCode(): string {
  const raw = Array.from({ length: 8 }, () => {
    const index = Math.floor(Math.random() * USER_CODE_ALPHABET.length);
    return USER_CODE_ALPHABET[index] ?? 'A';
  }).join('');
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/** Host of a client_id URL for logs and audit rows; never the full URL or body. */
function clientIdHost(clientId: string): string {
  try {
    return new URL(clientId).hostname || 'invalid';
  } catch {
    return 'invalid';
  }
}

export class OAuthService {
  constructor(private readonly deps: OAuthServiceDeps) {}

  private clock(): number {
    return this.deps.now?.() ?? Date.now();
  }

  get accessTtlSeconds(): number {
    return this.deps.config.OAUTH_ACCESS_TOKEN_TTL_SECONDS;
  }

  private get refreshTtlMs(): number {
    return this.deps.config.OAUTH_REFRESH_TOKEN_TTL_DAYS * 24 * 3600 * 1000;
  }

  /** Parse and validate requested scopes (space-delimited). `admin` is never granted. */
  parseScopes(raw: string | undefined, user: User): Scope[] {
    const requested = (raw ?? '')
      .split(/\s+/)
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    const scopes = normalizeScopes(requested.length > 0 ? requested : [...DEFAULT_TOKEN_SCOPES]);
    if (scopes.length === 0) {
      throw new OAuthError('invalid_scope', 'No supported scopes were requested.');
    }
    for (const scope of scopes) {
      if (scope === SCOPE.ADMIN) {
        throw new OAuthError('invalid_scope', 'The admin scope is not available to OAuth clients.');
      }
      if (!OAUTH_SCOPES.includes(scope)) {
        throw new OAuthError('invalid_scope', `Unsupported scope "${scope}".`);
      }
    }
    if (requested.includes(SCOPE.ADMIN) && user.isOperator) {
      throw new OAuthError('invalid_scope', 'Use a static operator token for admin access.');
    }
    return scopes;
  }

  parseArtifactScope(raw: string | undefined): string[] | null {
    if (!raw || raw.trim().length === 0) return null;
    const slugs = raw
      .split(/[\s,]+/)
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    for (const slug of slugs) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
        throw new OAuthError('invalid_request', `Artifact scope "${slug}" is not a valid artifact slug.`);
      }
    }
    return slugs.length > 0 ? slugs : null;
  }

  async registerClient(input: { clientName: string; redirectUris: string[] }): Promise<OAuthClient> {
    if (input.redirectUris.length === 0) {
      throw new OAuthError('invalid_redirect_uri', 'Register at least one redirect URI.');
    }
    for (const uri of input.redirectUris) {
      const problem = redirectUriProblem(uri);
      if (problem) throw new OAuthError('invalid_redirect_uri', problem);
    }
    const client: OAuthClient = {
      id: uuid(),
      clientName: input.clientName.trim().slice(0, 100) || 'Curio CLI',
      redirectUris: input.redirectUris,
      grantTypes: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
      createdAt: this.clock(),
    };
    await this.deps.repo.insertOAuthClient(client);
    await recordAudit(this.deps.repo, {
      ts: this.clock(),
      actorType: 'system',
      action: 'oauth.client_registered',
      details: { client_id: client.id, name: client.clientName, redirects: client.redirectUris.length },
    });
    return client;
  }

  async requireClient(clientId: string): Promise<OAuthClient> {
    const client = await this.deps.repo.findOAuthClient(clientId);
    if (!client) throw new OAuthError('invalid_client', 'Unknown client_id. Register the client first.');
    return client;
  }

  /**
   * Resolve the client and redirect_uri for an authorization request without redirecting
   * anywhere. Registered (opaque) clients match exactly; CIMD client_id URLs fetch (or
   * serve the cached) metadata document, validate its redirect_uris (with the RFC 8252
   * loopback port rule) and never persist the client until approval.
   */
  async resolveAuthorizeClient(input: {
    userId: string;
    clientId: string;
    redirectUri: string;
  }): Promise<AuthorizedClient> {
    if (looksLikeClientIdUrl(input.clientId)) {
      if (!this.deps.config.OAUTH_CLIENT_METADATA_ENABLED) {
        throw new OAuthError('invalid_client', 'client_id metadata documents are not enabled on this server.');
      }
      const denied = checkRateLimit(this.deps.limiter, RATE_LIMITS.oauthClientMetadataUser, input.userId);
      if (denied) {
        throw new OAuthError(
          'rate_limited',
          `Too many client metadata lookups; retry in ${denied.retryAfterSeconds}s.`,
          429,
        );
      }
      let metadata: ValidatedClientMetadata;
      try {
        metadata = await this.deps.clientMetadata.resolve(input.clientId);
      } catch (error) {
        if (error instanceof ClientMetadataError) {
          // Never log or return the response body; one uniform error keeps this from
          // becoming a port scanner for the browser.
          this.deps.logger.warn('oauth_client_metadata_rejected', {
            client_id_host: clientIdHost(input.clientId),
            reason: error.reason,
          });
          throw new OAuthError('invalid_client', 'The client_id metadata document is unavailable or invalid.');
        }
        throw error;
      }
      if (!metadata.redirectUris.some((uri) => matchesRedirectUri(uri, input.redirectUri, true))) {
        throw new OAuthError(
          'invalid_request',
          'redirect_uri does not match a redirect URI in the client metadata document.',
        );
      }
      return {
        id: metadata.clientId,
        clientName: metadata.clientName,
        redirectUris: metadata.redirectUris,
        grantTypes: metadata.grantTypes,
        host: metadata.host,
      };
    }
    const client = await this.requireClient(input.clientId);
    if (!client.redirectUris.includes(input.redirectUri)) {
      throw new OAuthError('invalid_request', 'redirect_uri does not exactly match a registered URI.');
    }
    return {
      id: client.id,
      clientName: client.clientName,
      redirectUris: client.redirectUris,
      grantTypes: client.grantTypes,
      host: null,
    };
  }

  async validateRedirect(clientId: string, redirectUri: string): Promise<OAuthClient> {
    const client = await this.requireClient(clientId);
    // Token-endpoint and refresh lookups use the stored row only: no CIMD refetch. CIMD
    // clients keep the RFC 8252 loopback port leniency after approval.
    const allowLoopbackPort = looksLikeClientIdUrl(client.id);
    if (!client.redirectUris.some((uri) => matchesRedirectUri(uri, redirectUri, allowLoopbackPort))) {
      throw new OAuthError(
        'invalid_request',
        allowLoopbackPort
          ? 'redirect_uri does not match a redirect URI in the stored client metadata.'
          : 'redirect_uri does not exactly match a registered URI.',
      );
    }
    return client;
  }

  async createAuthCode(input: AuthorizeInput & { user: User; client?: AuthorizedClient }): Promise<string> {
    const client = input.client ?? (await this.resolveAuthorizeClient({
      userId: input.user.id,
      clientId: input.clientId,
      redirectUri: input.redirectUri,
    }));
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(input.codeChallenge)) {
      throw new OAuthError('invalid_request', 'code_challenge must be a 43-128 character S256 value.');
    }
    const now = this.clock();
    // Persist a CIMD client only after the user approved this valid request; deny paths
    // never reach here. Audit only the verified host and the self-reported name.
    if (client.host !== null) {
      await this.deps.repo.upsertOAuthClient({
        id: client.id,
        clientName: client.clientName,
        redirectUris: client.redirectUris,
        grantTypes: client.grantTypes,
        createdAt: now,
      });
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: 'human',
        actorId: input.user.id,
        action: 'oauth.client_metadata_approved',
        targetEmail: input.user.email,
        details: { client_id_host: client.host, name: client.clientName },
      });
    }
    const code = randomToken(32);
    await this.deps.repo.insertAuthCode({
      id: hashToken(code),
      clientId: client.id,
      userId: input.user.id,
      redirectUri: input.redirectUri,
      scopes: input.scopes,
      artifactScope: input.artifactScope,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: 'S256',
      expiresAt: now + AUTH_CODE_TTL_MS,
      usedAt: null,
      createdAt: now,
    });
    return code;
  }

  /** Mint an OAuth access token (15 min by default) plus a refresh token in a new family. */
  private async issueTokens(
    user: User,
    client: OAuthClient,
    scopes: Scope[],
    artifactScope: string[] | null,
    familyId?: string,
    context: OAuthClientContext = {},
    options: { repo?: Repo; refreshId?: string; skipAudit?: boolean } = {},
  ): Promise<IssuedTokens> {
    const repo = options.repo ?? this.deps.repo;
    const now = this.clock();
    // Prune already-expired short-lived OAuth access tokens so they do not accumulate in api_tokens.
    await repo.query.run(
      sql`DELETE FROM api_tokens WHERE user_id = ${user.id} AND kind = 'oauth' AND expires_at IS NOT NULL AND expires_at <= ${now}`,
    );
    // Match static tokens: hex keeps the prefix free of the underscore separator.
    const prefix = randomHex(4);
    const accessToken = `curio_${prefix}_${randomToken(32)}`;
    await repo.insertToken({
      id: uuid(),
      userId: user.id,
      kind: 'oauth',
      name: `oauth:${client.clientName}`.slice(0, 100),
      prefix,
      tokenHash: hashToken(accessToken),
      scopes,
      artifactScopeJson: artifactScope ? JSON.stringify(artifactScope) : null,
      oauthClientId: client.id,
      createdAt: now,
      lastUsedAt: null,
      expiresAt: now + this.accessTtlSeconds * 1000,
      revokedAt: null,
    });

    const refreshPlain = randomToken(48);
    const refresh: OAuthRefreshToken = {
      id: options.refreshId ?? uuid(),
      familyId: familyId ?? uuid(),
      userId: user.id,
      clientId: client.id,
      tokenHash: hashToken(refreshPlain),
      scopes,
      artifactScope,
      replacedById: null,
      expiresAt: now + this.refreshTtlMs,
      revokedAt: null,
      createdAt: now,
    };
    await repo.insertRefreshToken(refresh);
    // AUTH-3: a brand-new token family is a new session (CLI login). Refresh rotation
    // re-uses the family and must not re-alert.
    if (!familyId) await this.alertNewSession(user, client, context);
    if (!options.skipAudit) {
      await recordAudit(this.deps.repo, {
        ts: now,
        actorType: 'human',
        actorId: user.id,
        action: familyId ? 'oauth.token_refreshed' : 'oauth.token_issued',
        targetEmail: user.email,
        details: {
          client_id: client.id,
          family_id: refresh.familyId,
          scopes,
          artifact_scope: artifactScope,
          expires_in: this.accessTtlSeconds,
        },
      });
    }
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.accessTtlSeconds,
      refresh_token: refreshPlain,
      scope: scopes.join(' '),
      ...(artifactScope ? { artifact_scope: artifactScope } : {}),
    };
  }

  /**
   * AUTH-3: security alert for a new OAuth/CLI login. Metadata only (device + IP), and it
   * never blocks the token response.
   */
  private async alertNewSession(
    user: User,
    client: OAuthClient,
    context: OAuthClientContext,
  ): Promise<void> {
    const now = this.clock();
    this.deps.logger.info('oauth_session_alert', {
      user: user.email,
      client: client.clientName,
      transport: this.deps.email?.enabled ? 'smtp' : 'local_sink',
    });
    try {
      await this.deps.email?.send(
        // The template is shared with browser sessions so operators see one alert format.
        this.deps.email.newSession({
          to: user.email,
          userAgent: context.userAgent ?? `Curio CLI (${client.clientName})`,
          ip: context.ip ?? null,
          at: now,
        }),
      );
    } catch (error) {
      this.deps.logger.warn('session_alert_failed', { message: (error as Error).message });
    }
  }

  async exchangeCode(input: {
    clientId: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
    context?: OAuthClientContext | undefined;
  }): Promise<IssuedTokens> {
    const client = await this.validateRedirect(input.clientId, input.redirectUri);
    const code = await this.deps.repo.findAuthCode(hashToken(input.code));
    if (!code || code.clientId !== client.id || code.redirectUri !== input.redirectUri) {
      throw new OAuthError('invalid_grant', 'Authorization code is invalid.');
    }
    if (!verifyPkce(input.codeVerifier, code.codeChallenge)) {
      throw new OAuthError('invalid_grant', 'PKCE verification failed (code_verifier does not match).');
    }
    const consumed = await this.deps.repo.consumeAuthCode(code.id, this.clock());
    if (!consumed) throw new OAuthError('invalid_grant', 'Authorization code was already used or expired.');
    const user = await this.deps.repo.findUserById(code.userId);
    if (!user) throw new OAuthError('invalid_grant', 'The authorizing user no longer exists.');
    return this.issueTokens(
      user,
      client,
      normalizeScopes(code.scopes),
      code.artifactScope,
      undefined,
      input.context ?? {},
    );
  }

  /** Rotate a refresh token; reusing a rotated token revokes the whole family (AI-3). */
  async exchangeRefresh(input: { clientId: string; refreshToken: string }): Promise<IssuedTokens> {
    const client = await this.requireClient(input.clientId);
    const tokenHash = hashToken(input.refreshToken);
    const outcome = await this.deps.repo.transaction(async (tx) => {
      const now = this.clock();
      const token = await tx.findRefreshTokenByHash(tokenHash);
      if (!token || token.clientId !== client.id) {
        return { status: 'invalid' as const };
      }
      /** Revoke the family and its access tokens; names the access tokens for the broker. */
      const revokeFamily = async () => {
        const accessTokens = await tx.query.all<{ id: string }>(
          sql`SELECT id FROM api_tokens WHERE user_id = ${token.userId} AND oauth_client_id = ${token.clientId} AND revoked_at IS NULL`,
        );
        const revoked = await tx.revokeRefreshFamily(token.familyId, now);
        const accessRevoked = await tx.revokeOAuthAccessTokens(token.userId, token.clientId, now);
        return { status: 'reused' as const, token, revoked, accessRevoked, accessTokenIds: accessTokens.map((row) => row.id), now };
      };
      if (token.replacedById !== null || token.revokedAt !== null) return revokeFamily();
      if (token.expiresAt <= now) {
        return { status: 'expired' as const };
      }
      const user = await tx.findUserById(token.userId);
      if (!user) {
        return { status: 'no_user' as const };
      }
      const newRefreshId = uuid();
      // Claim the token atomically inside the transaction before minting its replacement.
      const { changes } = await tx.query.run(
        sql`UPDATE oauth_refresh_tokens SET replaced_by_id = ${newRefreshId}, revoked_at = ${now}
            WHERE id = ${token.id} AND replaced_by_id IS NULL AND revoked_at IS NULL`,
      );
      if (changes !== 1) return revokeFamily();
      const scopes = normalizeScopes(token.scopes);
      const issued = await this.issueTokens(user, client, scopes, token.artifactScope, token.familyId, {}, {
        repo: tx,
        refreshId: newRefreshId,
        skipAudit: true,
      });
      return {
        status: 'ok' as const,
        issued,
        user,
        scopes,
        artifactScope: token.artifactScope,
        familyId: token.familyId,
        now,
      };
    });

    if (outcome.status === 'invalid') {
      throw new OAuthError('invalid_grant', 'Refresh token is invalid.');
    }
    if (outcome.status === 'expired') {
      throw new OAuthError('invalid_grant', 'Refresh token expired; sign in again.');
    }
    if (outcome.status === 'no_user') {
      throw new OAuthError('invalid_grant', 'The token owner no longer exists.');
    }
    if (outcome.status === 'reused') {
      // Only the first replay of a family raises the alert and audit entry.
      if (outcome.revoked > 0 || outcome.accessRevoked > 0) {
        await recordAudit(this.deps.repo, {
          ts: outcome.now,
          actorType: 'human',
          actorId: outcome.token.userId,
          action: 'oauth.refresh_reuse',
          details: {
            severity: 'high',
            family_id: outcome.token.familyId,
            client_id: outcome.token.clientId,
            refresh_tokens_revoked: outcome.revoked,
            access_tokens_revoked: outcome.accessRevoked,
          },
        });
        this.deps.logger.warn('oauth_refresh_reuse', {
          family: outcome.token.familyId,
          client: outcome.token.clientId,
        });
      }
      // Every access token of the family is dead: end the MCP sessions and streams they hold
      // open, here and on every replica. Other credentials of the same user keep theirs.
      for (const tokenId of outcome.accessTokenIds) {
        this.deps.broker.tokenRevoked(outcome.token.userId, tokenId);
      }
      throw new OAuthError(
        'invalid_grant',
        'Refresh token reuse detected: the entire token family was revoked. Run `curio login` again.',
      );
    }

    await recordAudit(this.deps.repo, {
      ts: outcome.now,
      actorType: 'human',
      actorId: outcome.user.id,
      action: 'oauth.token_refreshed',
      targetEmail: outcome.user.email,
      details: {
        client_id: client.id,
        family_id: outcome.familyId,
        scopes: outcome.scopes,
        artifact_scope: outcome.artifactScope,
        expires_in: this.accessTtlSeconds,
      },
    });
    return outcome.issued;
  }

  async startDevice(input: {
    clientId: string;
    scopes: Scope[];
    artifactScope: string[] | null;
  }): Promise<{
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
  }> {
    const client = await this.requireClient(input.clientId);
    const plain = randomToken(32);
    const code = userCode();
    const now = this.clock();
    await this.deps.repo.insertDeviceCode({
      id: uuid(),
      deviceCodeHash: hashToken(plain),
      userCode: code,
      clientId: client.id,
      scopes: input.scopes,
      artifactScope: input.artifactScope,
      status: 'pending',
      userId: null,
      intervalSeconds: DEVICE_POLL_INTERVAL_SECONDS,
      expiresAt: now + DEVICE_CODE_TTL_MS,
      approvedAt: null,
      consumedAt: null,
      createdAt: now,
    });
    const base = this.deps.config.baseUrl;
    return {
      device_code: plain,
      user_code: code,
      verification_uri: `${base}/device`,
      verification_uri_complete: `${base}/device?user_code=${encodeURIComponent(code)}`,
      expires_in: Math.floor(DEVICE_CODE_TTL_MS / 1000),
      interval: DEVICE_POLL_INTERVAL_SECONDS,
    };
  }

  normalizeUserCode(input: string): string {
    const cleaned = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return cleaned.length === 8 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4)}` : cleaned;
  }

  async decideDevice(input: {
    userCode: string;
    user: User;
    decision: 'approve' | 'deny';
  }): Promise<{ status: OAuthDeviceCode['status']; client_id: string }> {
    const code = await this.deps.repo.findDeviceCodeByUserCode(this.normalizeUserCode(input.userCode));
    if (!code) throw new OAuthError('invalid_request', 'That code is not valid. Check the terminal and retry.');
    if (code.expiresAt <= this.clock()) throw new OAuthError('expired_token', 'This device code expired.');
    if (code.status !== 'pending') {
      throw new OAuthError('invalid_request', `This code was already ${code.status}.`);
    }
    const status = input.decision === 'approve' ? 'approved' : 'denied';
    const updated = await this.deps.repo.decideDeviceCode(code.id, status, input.user.id, this.clock());
    if (!updated) throw new OAuthError('invalid_request', 'This device code was already decided.');
    await recordAudit(this.deps.repo, {
      ts: this.clock(),
      actorType: 'human',
      actorId: input.user.id,
      action: input.decision === 'approve' ? 'oauth.device_approved' : 'oauth.device_denied',
      targetEmail: input.user.email,
      details: { client_id: code.clientId, scopes: code.scopes, artifact_scope: code.artifactScope },
    });
    return { status, client_id: code.clientId };
  }

  async pollDevice(input: {
    clientId: string;
    deviceCode: string;
    context?: OAuthClientContext | undefined;
  }): Promise<IssuedTokens> {
    const client = await this.requireClient(input.clientId);
    const code = await this.deps.repo.findDeviceCodeByHash(hashToken(input.deviceCode));
    if (!code || code.clientId !== client.id) throw new OAuthError('invalid_grant', 'Unknown device_code.');
    if (code.expiresAt <= this.clock()) throw new OAuthError('expired_token', 'This device code expired.');
    if (code.status === 'denied') throw new OAuthError('access_denied', 'The user denied this device login.');
    if (code.status === 'pending') throw new OAuthError('authorization_pending', 'The user has not approved yet.');
    if (code.status === 'consumed') throw new OAuthError('invalid_grant', 'This device code was already used.');
    if (!code.userId) throw new OAuthError('invalid_grant', 'Device code has no approving user.');
    const consumed = await this.deps.repo.consumeDeviceCode(code.id, this.clock());
    if (!consumed) throw new OAuthError('invalid_grant', 'This device code was already used.');
    const user = await this.deps.repo.findUserById(code.userId);
    if (!user) throw new OAuthError('invalid_grant', 'The approving user no longer exists.');
    return this.issueTokens(user, client, normalizeScopes(code.scopes), code.artifactScope, undefined, input.context ?? {});
  }
}

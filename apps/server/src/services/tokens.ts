/**
 * Scoped API tokens (AI-3, EM-2): `curio_<prefix>_<secret>` with the plaintext shown once.
 * Only the prefix and a SHA-256 hash are stored; scopes drive `tools/list` filtering.
 */

import { DEFAULT_TOKEN_SCOPES, isValidSlug, normalizeScopes, SCOPE, type Scope } from '@curio/shared';
import type { Actor } from '../context.js';
import type { ApiToken, User } from '../db/types.js';
import type { Repo } from '../db/repo.js';
import type { EmailService } from './email.js';
import type { Logger } from '../logger.js';
import { recordAudit } from './audit.js';
import type { Broker } from './broker.js';
import { hashToken, randomHex, randomToken, uuid } from './crypto.js';
import { ServiceError, accessDenied, invalidRequest, notFound } from './errors.js';

export const TOKEN_PREFIX = 'curio_';

export interface CreateTokenInput {
  name: string;
  scopes?: Scope[] | undefined;
  expires_at?: string | undefined;
  /** Slugs this credential may touch; null/undefined keeps it unrestricted. */
  artifactScope?: string[] | undefined;
}

export interface CreatedToken {
  token: string;
  record: ApiToken;
}

export interface TokenValidation {
  token: ApiToken;
  user: User;
}

export interface TokenServiceDeps {
  repo: Repo;
  email: EmailService;
  logger: Logger;
  /** Ends the live streams and MCP sessions a revoked token holds open, on every replica. */
  broker: Broker;
}

/** Parse `curio_<prefix>_<secret>` into its parts (null when malformed). */
export function parseToken(raw: string): { prefix: string; secret: string } | null {
  if (!raw.startsWith(TOKEN_PREFIX)) return null;
  const rest = raw.slice(TOKEN_PREFIX.length);
  const separator = rest.indexOf('_');
  if (separator <= 0 || separator === rest.length - 1) return null;
  return { prefix: rest.slice(0, separator), secret: rest.slice(separator + 1) };
}

/**
 * AI-3: the artifact allowlist is compared literally with the slugs parsed out of every
 * request, so each entry must be a canonical slug (the grammar `OAuthService.parseArtifactScope`
 * and the REST `slugSchema` already enforce). Invalid entries are refused with a 400 before any
 * token is minted, so a mistyped or crafted entry can never widen the credential's reach.
 */
export function normalizeArtifactScope(raw: string[] | undefined): string[] | null {
  if (!raw || raw.length === 0) return null;
  const slugs = [...new Set(raw)];
  const invalid = slugs.find((slug) => !isValidSlug(slug));
  if (invalid !== undefined) {
    const shown = invalid.slice(0, 128);
    throw invalidRequest(
      `artifact_scope entries must be artifact slugs like "quiet-harbor-4f2a" (lowercase letters, digits, and single hyphens, at most 128 characters); "${shown}" is not valid.`,
      { invalid_slug: shown },
    );
  }
  return slugs;
}

/**
 * Record real `/mcp` traffic for the credential that made it: an `initialize` handshake, a
 * `tools/list`, or a tool call. Token creation, OAuth authorization, and unauthenticated or
 * failed requests are not connections and never touch the column.
 */
export async function recordMcpCheck(repo: Repo, actor: Actor): Promise<void> {
  if (actor.via === 'agent' && actor.userId && actor.tokenId) {
    await repo.recordMcpCheck(actor.userId, actor.tokenId, Date.now());
  }
}

export class TokenService {
  constructor(private readonly deps: TokenServiceDeps) {}

  async connectionStatus(actor: Actor) {
    if (actor.via !== 'web' || !actor.userId) throw accessDenied();
    const now = Date.now();
    const { oauthAuthorized, checkedAt, method, scopes, restricted } = await this.deps.repo.mcpConnection(actor.userId, now);
    return {
      oauth_authorized: oauthAuthorized,
      check: checkedAt !== null && checkedAt > now - 10 * 60_000
        ? { at: checkedAt, method, can_create: !restricted && scopes.includes(SCOPE.WRITE) }
        : null,
    };
  }

  async list(user: User): Promise<ApiToken[]> {
    return this.deps.repo.listTokens(user.id);
  }

  async create(user: User, input: CreateTokenInput): Promise<CreatedToken> {
    const name = input.name.trim();
    if (name.length === 0) throw invalidRequest('Give the token a label.');
    if (name.length > 100) throw invalidRequest('Token label must be 100 characters or fewer.');

    const scopes = normalizeScopes(input.scopes && input.scopes.length > 0 ? input.scopes : DEFAULT_TOKEN_SCOPES);
    if (scopes.length === 0) throw invalidRequest('Select at least one scope.');

    // Operator scope is not self-service (AD-1): without this check any account could mint
    // an `admin` token and take over policy, offboarding, takedown, and the audit log.
    if (scopes.includes(SCOPE.ADMIN) && user.isOperator !== true) {
      throw new ServiceError(
        403,
        'access_denied',
        'Only operator accounts can create tokens with the "admin" scope.',
        { scope: SCOPE.ADMIN },
      );
    }

    let expiresAt: number | null = null;
    if (input.expires_at) {
      const parsed = Date.parse(input.expires_at);
      if (Number.isNaN(parsed)) throw invalidRequest('expires_at must be an ISO-8601 timestamp.');
      if (parsed <= Date.now()) throw invalidRequest('expires_at must be in the future.');
      expiresAt = parsed;
    }

    const artifactScope = normalizeArtifactScope(input.artifactScope);
    // Hex keeps the prefix free of "_" so `curio_<prefix>_<secret>` parses unambiguously.
    const prefix = randomHex(4);
    const secret = randomToken(32);
    const plaintext = `${TOKEN_PREFIX}${prefix}_${secret}`;
    const now = Date.now();
    const record: ApiToken = {
      id: uuid(),
      userId: user.id,
      kind: 'static',
      name,
      prefix,
      tokenHash: hashToken(plaintext),
      scopes,
      artifactScopeJson: artifactScope ? JSON.stringify(artifactScope) : null,
      oauthClientId: null,
      createdAt: now,
      lastUsedAt: null,
      expiresAt,
      revokedAt: null,
    };
    await this.deps.repo.insertToken(record);
    await recordAudit(this.deps.repo, {
      ts: now,
      actorType: 'human',
      actorId: user.id,
      action: 'token.created',
      targetEmail: user.email,
      details: { token_id: record.id, name, scopes, expires_at: expiresAt, artifact_scope: artifactScope },
    });
    if (this.deps.email.enabled) {
      try {
        await this.deps.email.send(
          this.deps.email.tokenCreated({ to: user.email, tokenName: name, scopes, expiresAt }),
        );
      } catch (error) {
        this.deps.logger.warn('token_receipt_failed', { message: (error as Error).message });
      }
    }
    return { token: plaintext, record };
  }

  async revoke(actor: Actor, id: string): Promise<{ ok: true }> {
    if (!actor.user) throw accessDenied();
    const revoked = await this.deps.repo.revokeToken(actor.user.id, id, Date.now());
    if (!revoked) throw notFound('Token not found.');
    // Dead from here on: end the streams and MCP sessions this credential holds open, on
    // this replica and across the bus, rather than on each stream's next request.
    this.deps.broker.tokenRevoked(actor.user.id, id);
    await recordAudit(this.deps.repo, {
      ts: Date.now(),
      actorType: actor.via === 'agent' ? 'agent' : 'human',
      actorId: actor.user.id,
      action: 'token.revoked',
      targetEmail: actor.user.email,
      details: { token_id: id, name: revoked.name },
    });
    if (this.deps.email.enabled) {
      try {
        await this.deps.email.send(this.deps.email.tokenRevoked({ to: actor.user.email, tokenName: revoked.name }));
      } catch (error) {
        this.deps.logger.warn('token_receipt_failed', { message: (error as Error).message });
      }
    }
    return { ok: true };
  }

  /** Validate a bearer token: hash lookup, revocation/expiry checks, last_used_at bump. */
  async validate(raw: string): Promise<TokenValidation | null> {
    const parsed = parseToken(raw);
    if (!parsed) return null;
    const token = await this.deps.repo.findTokenByHash(hashToken(raw));
    if (!token || token.revokedAt !== null) return null;
    const now = Date.now();
    if (token.expiresAt !== null && token.expiresAt <= now) return null;
    const user = await this.deps.repo.findUserById(token.userId);
    if (!user) return null;
    await this.deps.repo.touchToken(token.id, now);
    return { token, user };
  }
}

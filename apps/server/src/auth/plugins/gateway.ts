/**
 * Built-in `gateway-assertion` identity adapter (AUTH-6).
 *
 * Two verification paths, both refusing to trust a bare header:
 *  1. Signed JWT assertion (JWKS or HMAC secret) from `GATEWAY_JWT_HEADER`, or from
 *     `Authorization` when the credential is not a `curio_` token.
 *  2. Trusted gateway peer: the socket peer is inside `TRUSTED_PROXY_CIDRS`, or Tailscale
 *     `WhoIs` confirms it carries a tag in `TRUSTED_GATEWAY_TAGS`.
 */

import { createSecretKey } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey, type JWTPayload } from 'jose';
import { normalizeScopes, type Scope } from '@curio/shared';
import { isTrustedPeer, type PeerInfo } from './peer.js';
import type { TailscaleWhoIsResponse } from './tailscale.js';
import type { CurioIdentityPlugin, ResolvedIdentity } from './types.js';

export interface GatewayPluginOptions {
  jwtHeader: string;
  jwksUrl?: string | undefined;
  jwtSecret?: string | undefined;
  issuer?: string | undefined;
  audience?: string | undefined;
  emailHeader: string;
  nameHeader: string;
  trustedProxyCidrs: readonly string[];
  trustedGatewayTags: readonly string[];
  /** Tailscale WhoIs lookup used to verify tagged gateway peers. */
  whois?: ((address: string) => Promise<TailscaleWhoIsResponse | null>) | undefined;
  clientName?: string;
  onWarn?: (message: string, details?: Record<string, unknown>) => void;
}

const ASYMMETRIC_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'EdDSA'];

function firstString(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = firstString(entry);
      if (found) return found;
    }
  }
  return null;
}

/** `scp`/`scope` may be a space-delimited string or an array (RFC 9068 / OAuth). */
export function claimScopes(claim: unknown): Scope[] {
  const raw: string[] = [];
  if (typeof claim === 'string') raw.push(...claim.split(/[\s,]+/));
  else if (Array.isArray(claim)) {
    for (const entry of claim) if (typeof entry === 'string') raw.push(...entry.split(/[\s,]+/));
  }
  return normalizeScopes(raw.filter((entry) => entry.length > 0));
}

export function claimGroups(claim: unknown): string[] {
  if (Array.isArray(claim)) return claim.filter((entry): entry is string => typeof entry === 'string');
  if (typeof claim === 'string') return claim.split(/[\s,]+/).filter((entry) => entry.length > 0);
  return [];
}

export class GatewayAssertionPlugin implements CurioIdentityPlugin {
  readonly name = 'gateway-assertion';
  private readonly jwks: JWTVerifyGetKey | null;

  constructor(private readonly options: GatewayPluginOptions) {
    this.jwks = options.jwksUrl ? createRemoteJWKSet(new URL(options.jwksUrl)) : null;
  }

  async authenticate(req: Request, peer: PeerInfo): Promise<ResolvedIdentity | null> {
    const assertion = req.headers.get(this.options.jwtHeader) ?? bearerFrom(req);
    if (assertion && assertion.includes('.')) {
      const identity = await this.fromJwt(assertion);
      if (identity) return identity;
    }
    return this.fromTrustedPeer(req, peer);
  }

  private async fromJwt(token: string): Promise<ResolvedIdentity | null> {
    const secret = this.options.jwtSecret;
    const key = secret
      ? createSecretKey(Buffer.from(secret, 'utf8'))
      : this.jwks;
    if (!key) return null;
    let payload: JWTPayload;
    try {
      const verified = await jwtVerify(token, key, {
        algorithms: secret ? ['HS256', 'HS384', 'HS512'] : ASYMMETRIC_ALGORITHMS,
        ...(this.options.issuer ? { issuer: this.options.issuer } : {}),
        ...(this.options.audience ? { audience: this.options.audience } : {}),
      });
      payload = verified.payload;
    } catch (error) {
      this.options.onWarn?.('gateway_jwt_rejected', { message: (error as Error).message });
      return null;
    }
    const subject = firstString(payload.sub);
    const email = firstString(payload['email'] ?? payload['preferred_username'] ?? payload['upn']);
    if (!subject || !email || !email.includes('@')) return null;
    const name = firstString(payload['name']) ?? firstString(payload['display_name']);
    const scopes = claimScopes(payload['scp'] ?? payload['scope']);
    const groups = claimGroups(payload['groups'] ?? payload['group']);
    return {
      provider: this.name,
      externalId: subject,
      email: email.toLowerCase(),
      ...(name ? { displayName: name } : {}),
      ...(payload['is_operator'] === true || payload['operator'] === true ? { isOperator: true } : {}),
      ...(scopes.length > 0 ? { mcpScopes: scopes } : {}),
      ...(groups.length > 0 ? { groups } : {}),
      clientName: this.options.clientName ?? 'aperture',
    };
  }

  private async fromTrustedPeer(req: Request, peer: PeerInfo): Promise<ResolvedIdentity | null> {
    const trusted = await this.isTrustedPeer(peer);
    if (!trusted) return null;
    const email = req.headers.get(this.options.emailHeader)?.trim().toLowerCase();
    if (!email || !email.includes('@')) return null;
    const name = req.headers.get(this.options.nameHeader)?.trim();
    const subject = req.headers.get('x-forwarded-subject')?.trim() || email;
    return {
      provider: this.name,
      externalId: subject,
      email,
      ...(name ? { displayName: name } : {}),
      clientName: this.options.clientName ?? 'aperture',
    };
  }

  private async isTrustedPeer(peer: PeerInfo): Promise<boolean> {
    if (!peer.address) return false;
    if (isTrustedPeer(peer.address, this.options.trustedProxyCidrs)) return true;
    if (this.options.trustedGatewayTags.length === 0 || !this.options.whois) return false;
    try {
      const whois = await this.options.whois(peer.address);
      const tags = whois?.Node?.Tags ?? [];
      return tags.some((tag) => this.options.trustedGatewayTags.includes(tag.toLowerCase()));
    } catch (error) {
      this.options.onWarn?.('gateway_peer_verify_failed', { message: (error as Error).message });
      return false;
    }
  }
}

/** `Authorization: Bearer <jwt>` when the credential is not a Curio API token. */
function bearerFrom(req: Request): string | null {
  const header = req.headers.get('authorization');
  if (!header?.toLowerCase().startsWith('bearer ')) return null;
  const raw = header.slice(7).trim();
  if (raw.length === 0 || raw.startsWith('curio_')) return null;
  return raw;
}

/**
 * Actor resolution: `Authorization: Bearer curio_...` API token, browser session cookie, or
 * an external identity plugin (AUTH-6).
 *
 * Precedence is fixed: a `curio_` token always wins (its explicit scopes are never widened
 * by a plugin), then the session cookie, then the configured plugin. Missing or invalid
 * credentials fall through to an anonymous actor; individual routes decide whether
 * anonymity is acceptable (AC-4 public links) or must be rejected (AC-8 uniform 403).
 */

import { isIP } from 'node:net';
import type { MiddlewareHandler } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { getCookie } from 'hono/cookie';
import type { Actor, AppEnv } from '../context.js';
import { ANONYMOUS } from '../context.js';
import type { AppConfig } from '../config.js';
import type { Repo } from '../db/repo.js';
import type { AuthService } from '../services/auth.js';
import type { IdentityService } from '../services/identity.js';
import { chooseClientName, normalizeScopes } from '@curio/shared';
import type { TokenService } from '../services/tokens.js';
import type { CurioIdentityPlugin } from '../auth/plugins/types.js';
import { NULL_PEER, isLoopbackAddress, isTrustedPeer, type PeerInfo } from '../auth/plugins/peer.js';

export const CLIENT_NAME_HEADER = 'x-curio-client';
export const MCP_SESSION_HEADER = 'mcp-session-id';

export interface ClientIpOptions {
  trustedProxyCidrs?: readonly string[];
  peer?: PeerInfo;
}

export function clientIp(
  c: {
    req: { header: (name: string) => string | undefined };
    get?: (key: string) => unknown;
  },
  options?: ClientIpOptions,
): string | null {
  // Route handlers running after resolveActorMiddleware reuse the already-resolved actor IP
  // so injected peerResolvers and TRUSTED_PROXY_CIDRS apply uniformly everywhere.
  if (!options) {
    const actor = c.get?.('actor') as Actor | undefined;
    if (actor) return actor.ip;
  }

  const peer = options?.peer ?? socketPeer(c);
  const config = c.get?.('renderConfig') as AppConfig | undefined;
  const trustedCidrs = options?.trustedProxyCidrs ?? config?.TRUSTED_PROXY_CIDRS ?? [];
  const trustedProxy =
    peer.address !== null &&
    (isLoopbackAddress(peer.address) || isTrustedPeer(peer.address, trustedCidrs));

  if (!trustedProxy) {
    return peer.address;
  }

  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) {
    const hops = forwarded
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    // Walk right-to-left to find the rightmost hop outside our trusted proxy perimeter.
    for (let i = hops.length - 1; i >= 0; i -= 1) {
      const hop = hops[i]!;
      if (isIP(hop) === 0) return peer.address;
      if (!isLoopbackAddress(hop) && !isTrustedPeer(hop, trustedCidrs)) {
        return hop;
      }
    }
    if (hops[0] && isIP(hops[0]) !== 0) return hops[0];
  }

  const realIp = c.req.header('x-real-ip')?.trim();
  if (realIp && isIP(realIp) !== 0) return realIp;
  return peer.address;
}

/**
 * Socket peer from the adapter (never `X-Forwarded-For`, which the caller controls).
 * In-process tests have no socket, so this fails closed to a null peer.
 */
export function socketPeer(c: unknown): PeerInfo {
  try {
    const info = getConnInfo(c as Parameters<typeof getConnInfo>[0]);
    return { address: info.remote.address ?? null, port: info.remote.port ?? null };
  } catch {
    return NULL_PEER;
  }
}

export interface ActorResolverDeps {
  config: AppConfig;
  repo: Repo;
  auth: AuthService;
  tokens: TokenService;
  /** External identity plugin, or null when plugin auth is disabled (AUTH-6). */
  identityPlugin?: CurioIdentityPlugin | null;
  identity?: IdentityService | null;
  /** Socket peer resolver; overridden in tests that need a synthetic peer. */
  peerResolver?: ((c: unknown) => PeerInfo) | undefined;
}

const TOKEN_PREFIX = 'curio_';

/** Artifact-scoped sub-tokens store a JSON array of slugs (AI-3). */
function parseArtifactScope(json: string | null): string[] | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return null;
    const slugs = parsed.filter((value): value is string => typeof value === 'string' && value.length > 0);
    return slugs.length > 0 ? slugs : null;
  } catch {
    return null;
  }
}

export function resolveActorMiddleware(deps: ActorResolverDeps): MiddlewareHandler<AppEnv> {
  const peerFor = deps.peerResolver ?? socketPeer;
  return async (c, next) => {
    const peer = peerFor(c);
    const ip = clientIp(c, { trustedProxyCidrs: deps.config.TRUSTED_PROXY_CIDRS, peer });
    const userAgent = c.req.header('user-agent') ?? null;
    const authorization = c.req.header('authorization');

    if (authorization?.toLowerCase().startsWith('bearer ')) {
      const raw = authorization.slice(7).trim();
      if (raw.startsWith(TOKEN_PREFIX)) {
        const validated = await deps.tokens.validate(raw);
        if (validated) {
          const { token, user } = validated;
          const actor: Actor = {
            kind: 'agent',
            userId: user.id,
            email: user.email,
            user,
            scopes: normalizeScopes(token.scopes),
            artifactScope: parseArtifactScope(token.artifactScopeJson),
            tokenId: token.id,
            tokenName: token.name,
            oauthClientId: token.kind === 'oauth' ? token.oauthClientId : null,
            sessionId: null,
            clientSessionId: c.req.header(MCP_SESSION_HEADER)?.slice(0, 128) ?? null,
            clientName: chooseClientName([c.req.header(CLIENT_NAME_HEADER)?.slice(0, 64), token.name], 'agent'),
            via: 'agent',
            authSource: 'token',
            groups: [],
            ip,
            userAgent,
          };
          c.set('actor', actor);
          await next();
          return;
        }
      }
      // A non-Curio bearer credential may still be a gateway JWT assertion (AUTH-6); the
      // plugin gets a chance below before we fail closed to anonymous.
      if (!raw.startsWith(TOKEN_PREFIX)) {
        const identity = await resolveViaPlugin(
          deps,
          peer,
          c.req.raw,
          c.req.path,
          ip,
          userAgent,
          c.get('isRenderHost') === true,
        );
        if (identity) {
          c.set('actor', identity);
          await next();
          return;
        }
      }
      // Fall through for MCP routes which return a structured auth error instead of redirecting.
      c.set('actor', { ...ANONYMOUS, ip, userAgent });
      await next();
      return;
    }

    const cookie = getCookie(c, 'curio_session');
    if (cookie) {
      const resolved = await deps.auth.authenticateSession(cookie);
      if (resolved) {
        const actor: Actor = {
          kind: 'human',
          userId: resolved.user.id,
          email: resolved.user.email,
          user: resolved.user,
          scopes: [],
          artifactScope: null,
          tokenId: null,
          tokenName: null,
          sessionId: resolved.session.id,
          clientSessionId: null,
          clientName: 'web',
          via: 'web',
          authSource: 'session',
          groups: [],
          ip,
          userAgent,
        };
        c.set('actor', actor);
        await next();
        return;
      }
    }

    const pluginActor = await resolveViaPlugin(
      deps,
      peer,
      c.req.raw,
      c.req.path,
      ip,
      userAgent,
      c.get('isRenderHost') === true,
    );
    if (pluginActor) {
      c.set('actor', pluginActor);
      await next();
      return;
    }

    // LOCAL_DEV_AUTO_LOGIN (never on a public bind — see config.ts): treat anonymous
    // requests as the local developer so a fresh clone needs no sign-in step. This is a
    // request-time identity, not a session: no cookie is issued and nothing is written
    // once the dev user exists.
    if (deps.config.AUTH_MODE === 'local' && deps.config.LOCAL_DEV_AUTO_LOGIN) {
      const user = await deps.auth.resolveLocalDevUser();
      c.set('actor', {
        kind: 'human',
        userId: user.id,
        email: user.email,
        user,
        scopes: [],
        artifactScope: null,
        tokenId: null,
        tokenName: null,
        sessionId: null,
        clientSessionId: null,
        clientName: 'web',
        via: 'web',
        authSource: 'local_dev',
        groups: [],
        ip,
        userAgent,
      });
      await next();
      return;
    }

    c.set('actor', { ...ANONYMOUS, ip, userAgent });
    await next();
  };
}

/**
 * Resolve an actor through the active plugin.
 *
 * `/mcp` is always forced to `via: "agent"` with an explicit scope ceiling: a
 * plugin-authenticated MCP caller must never inherit web/session privileges (AUTH-6).
 */
async function resolveViaPlugin(
  deps: ActorResolverDeps,
  peer: PeerInfo,
  request: Request,
  requestPath: string,
  ip: string | null,
  userAgent: string | null,
  isRenderHost = false,
): Promise<Actor | null> {
  const plugin = deps.identityPlugin;
  if (!plugin || !deps.identity) return null;
  // RENDER_ORIGIN sits outside plugin/gateway auth entirely (AUTH-6 §1.3.2): artifact
  // documents there are authorized by short-lived HMAC render tokens, so no identity is
  // resolved — and no user is provisioned — for a frame-load on the render host.
  if (isRenderHost) return null;
  const assertion = await plugin.authenticate(request, peer);
  if (!assertion) return null;
  const resolved = await deps.identity.resolve(assertion);
  // A disabled account never authenticates, even while its IdP keeps asserting it (AC-7).
  if (resolved.user.deactivatedAt !== null) return null;
  const isMcp = requestPath === '/mcp' || requestPath.startsWith('/mcp/');
  if (isMcp) {
    const scopes = normalizeScopes(assertion.mcpScopes ?? deps.config.gatewayMcpDefaultScopes);
    return {
      kind: 'agent',
      userId: resolved.user.id,
      email: resolved.user.email,
      user: resolved.user,
      scopes,
      artifactScope: null,
      tokenId: null,
      tokenName: `${plugin.name}:gateway`,
      sessionId: null,
      clientSessionId: null,
      clientName: chooseClientName([assertion.clientName], plugin.name),
      via: 'agent',
      authSource: 'plugin',
      groups: assertion.groups ?? [],
      ip,
      userAgent,
    };
  }
  return {
    kind: 'human',
    userId: resolved.user.id,
    email: resolved.user.email,
    user: resolved.user,
    scopes: [],
    artifactScope: null,
    tokenId: null,
    tokenName: null,
    sessionId: null,
    clientSessionId: null,
    clientName: chooseClientName([assertion.clientName], plugin.name),
    via: 'web',
    authSource: 'plugin',
    groups: assertion.groups ?? [],
    ip,
    userAgent,
  };
}

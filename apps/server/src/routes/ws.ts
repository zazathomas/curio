/**
 * WebSocket co-editing endpoint: `GET /ws/collab/:slug` (ED-2).
 *
 * Security: the upgrade requires an exact `Origin` match against BASE_URL, authenticates
 * via the HttpOnly session cookie or the active AUTH-6 identity plugin (query tokens are
 * always ignored), derives the actor IP through the shared `clientIp` helper so
 * `X-Forwarded-For` is honoured only behind trusted proxies, uses the real socket peer for
 * plugin verification, authorizes the artifact grant before upgrading, and hands the
 * connection to `CollabService`, which
 * re-checks the grant per operation batch and reacts to broker revocation/downgrade events.
 */

import { STATUS_CODES, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { CurioIdentityPlugin } from '../auth/plugins/types.js';
import type { PeerInfo } from '../auth/plugins/peer.js';
import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { Repo } from '../db/repo.js';
import { clientIp } from '../middleware/auth.js';
import type { Logger } from '../logger.js';
import type { AuthService } from '../services/auth.js';
import type { CollabService, CollabSocket } from '../services/collab.js';
import { chooseClientName } from '@curio/shared';
import { isCollaborativeType } from '../services/collab.js';
import type { IdentityService } from '../services/identity.js';
import type { PolicyService } from '../services/policy.js';
import { assertCan, resolveAccess } from '../services/sharing.js';

export interface CollabWsDeps {
  config: AppConfig;
  auth: AuthService;
  identityPlugin?: CurioIdentityPlugin | null;
  identity?: IdentityService | null;
  policy: PolicyService;
  repo: Repo;
  collab: CollabService;
  logger: Logger;
  /** Socket peer resolver; overridden in tests that need a synthetic peer. */
  peerResolver?: ((request: IncomingMessage) => PeerInfo) | undefined;
}

const SESSION_COOKIE = 'curio_session';
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;

function parseCookieHeader(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

/**
 * Convert a Node WebSocket upgrade IncomingMessage into a Fetch Request for AUTH-6 plugin
 * verification. Strips query parameters so URL tokens can never authenticate a socket.
 */
function upgradeToPluginRequest(request: IncomingMessage, baseUrl: string, pathname: string): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (typeof value === 'string') {
      headers.set(key, value);
    } else if (Array.isArray(value)) {
      for (const entry of value) headers.append(key, entry);
    }
  }
  return new Request(new URL(pathname, baseUrl), { method: 'GET', headers });
}

/** Real socket peer of an upgrade request (never a client-supplied header). */
function socketPeer(request: IncomingMessage): PeerInfo {
  return {
    address: request.socket.remoteAddress ?? null,
    port: request.socket.remotePort ?? null,
  };
}

/** Single-valued header lookup in the shape the shared `clientIp` helper expects. */
function upgradeHeader(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  if (typeof value === 'string') return value;
  return Array.isArray(value) ? value.join(', ') : undefined;
}

/**
 * Minimal HTTP rejection on a raw socket (the request never upgrades). The status line
 * carries the canonical reason phrase for `status`; the JSON body names the error code.
 */
function rejectUpgrade(socket: Duplex, status: number, code: string): void {
  const reasonPhrase = STATUS_CODES[status] ?? 'unknown';
  const body = JSON.stringify({ error: code });
  socket.write(
    `HTTP/1.1 ${status} ${reasonPhrase}\r\n` +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' +
      body,
  );
  socket.destroy();
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) {
    const parts = data.filter((part): part is Buffer => Buffer.isBuffer(part));
    if (parts.length === 0) return null;
    return new Uint8Array(Buffer.concat(parts));
  }
  return null;
}

export function attachCollabWebSocket(server: Server, deps: CollabWsDeps): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
  const expectedOrigin = new URL(deps.config.baseUrl).origin;
  const peerFor = deps.peerResolver ?? socketPeer;

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const match = url.pathname.match(/^\/ws\/collab\/([^/]+)$/);
      if (!match) {
        socket.destroy();
        return;
      }
      // ED-2: strict Origin check; a missing or mismatched Origin is always rejected.
      const origin = request.headers.origin;
      if (typeof origin !== 'string' || origin !== expectedOrigin) {
        rejectUpgrade(socket, 403, 'invalid_origin');
        return;
      }
      const peer = peerFor(request);
      // Same trusted-proxy rule as every REST/MCP request: X-Forwarded-For is read only
      // when the socket peer is loopback or inside TRUSTED_PROXY_CIDRS.
      const ip = clientIp(
        { req: { header: (name) => upgradeHeader(request, name) } },
        { trustedProxyCidrs: deps.config.TRUSTED_PROXY_CIDRS, peer },
      );
      // Cookie-only auth: any `?token=` in the URL is deliberately ignored.
      const sessionToken = parseCookieHeader(request.headers.cookie, SESSION_COOKIE);
      const resolved = sessionToken ? await deps.auth.authenticateSession(sessionToken) : null;
      let actor: Actor | null = null;
      if (resolved) {
        actor = {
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
          userAgent: request.headers['user-agent'] ?? null,
        };
      } else if (deps.identityPlugin && deps.identity) {
        const pluginReq = upgradeToPluginRequest(request, deps.config.baseUrl, url.pathname);
        const assertion = await deps.identityPlugin.authenticate(pluginReq, peer);
        if (assertion) {
          const pluginUser = await deps.identity.resolve(assertion);
          actor = {
            kind: 'human',
            userId: pluginUser.user.id,
            email: pluginUser.user.email,
            user: pluginUser.user,
            scopes: [],
            artifactScope: null,
            tokenId: null,
            tokenName: null,
            sessionId: null,
            clientSessionId: null,
            clientName: chooseClientName([assertion.clientName], deps.identityPlugin.name),
            via: 'web',
            authSource: 'plugin',
            groups: assertion.groups ?? [],
            ip,
            userAgent: request.headers['user-agent'] ?? null,
          };
        }
      }
      if (!actor && deps.config.AUTH_MODE === 'local' && deps.config.LOCAL_DEV_AUTO_LOGIN) {
        const user = await deps.auth.resolveLocalDevUser();
        actor = {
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
          userAgent: request.headers['user-agent'] ?? null,
        };
      }
      if (!actor) {
        rejectUpgrade(socket, 401, 'authentication_required');
        return;
      }
      const slug = decodeURIComponent(match[1] ?? '');
      const policy = await deps.policy.get();
      let artifact;
      let role;
      try {
        const access = await resolveAccess(deps.repo, actor, slug, { policy });
        assertCan(access, 'read', policy);
        artifact = access.artifact;
        // When require-proposals lock is on, non-owner editors are read-only in live rooms.
        role = artifact.agentProposalLock && access.role === 'editor' ? 'viewer' : access.role;
      } catch {
        rejectUpgrade(socket, 403, 'access_denied');
        return;
      }
      if (!isCollaborativeType(artifact.type)) {
        rejectUpgrade(socket, 400, 'not_collaborative');
        return;
      }

      const reauthorize = async (): Promise<typeof role> => {
        try {
          // Live policy for both steps: a policy tightened after connect (e.g. a capability or
          // sharing toggle) must apply on the next re-check, not only after a reconnect (ED-2).
          const livePolicy = await deps.policy.get();
          const access = await resolveAccess(deps.repo, actor, slug, { policy: livePolicy });
          assertCan(access, 'read', livePolicy);
          return access.artifact.agentProposalLock && access.role === 'editor' ? 'viewer' : access.role;
        } catch {
          return null;
        }
      };

      wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
        wss.emit('connection', ws, request);
        void (async () => {
          const adapter: CollabSocket = {
            get isOpen() {
              return ws.readyState === ws.OPEN;
            },
            send: (data) => {
              try {
                ws.send(typeof data === 'string' ? data : Buffer.from(data));
              } catch {
                /* socket closed */
              }
            },
            close: (code, reason) => {
              try {
                ws.close(code, reason);
              } catch {
                /* already closed */
              }
            },
          };
          // Frames can arrive while the room is still loading (sync happens in parallel), so
          // buffer them and replay once the connection exists — dropping the client's first
          // syncStep1 would leave the browser without content until a manual refresh.
          let connection: Awaited<ReturnType<typeof deps.collab.connect>> | null = null;
          const pending: Uint8Array[] = [];
          const heartbeat = setInterval(() => {
            if (ws.readyState === ws.OPEN) ws.ping();
          }, HEARTBEAT_MS);
          heartbeat.unref?.();
          ws.on('message', (data: unknown) => {
            const bytes = toUint8Array(data);
            if (!bytes) return;
            if (connection) deps.collab.handleClientMessage(connection, bytes);
            else pending.push(bytes);
          });
          ws.on('close', () => {
            clearInterval(heartbeat);
            if (connection) deps.collab.handleClose(connection);
          });
          ws.on('error', () => {
            clearInterval(heartbeat);
            if (connection) deps.collab.handleClose(connection);
          });

          const ready = await deps.collab.connect({
            artifact,
            actor,
            role: role as never,
            socket: adapter,
            reauthorize,
          });
          connection = ready;
          for (const frame of pending.splice(0)) deps.collab.handleClientMessage(ready, frame);
        })().catch((error: unknown) => {
          deps.logger.warn('collab_connect_failed', { message: (error as Error).message });
          ws.close(1011, 'connect_failed');
        });
      });
    })().catch((error: unknown) => {
      deps.logger.warn('collab_upgrade_failed', { message: (error as Error).message });
      socket.destroy();
    });
  });

  return wss;
}

/**
 * Ephemeral MCP session bookkeeping.
 *
 * Sessions exist only in this replica's memory: a session id this replica does not know is
 * gone (idle sweep, restart, revoked token) and the Streamable HTTP spec says the client must
 * re-initialize. Credential continuity is pinned by token id for static tokens and by
 * (user, OAuth client) for rotating access tokens.
 */

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Actor } from '../../context.js';

export interface SessionEntry {
  server: Server;
  transport: WebStandardStreamableHTTPServerTransport;
  actor: Actor;
  lastSeen: number;
  dispose: () => void;
}

export const SESSION_TTL_MS = 30 * 60 * 1000;

export function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((value, index) => value === sb[index]);
}

/**
 * Whether a request may continue an existing MCP session. Static tokens are pinned by
 * `tokenId`. OAuth access tokens rotate every `OAUTH_ACCESS_TOKEN_TTL_SECONDS` and each
 * refresh mints a new `api_tokens` row, so for those the identity is the (user, client)
 * pair; scopes and artifact scope must still match exactly.
 */
export function sameMcpCredential(a: Actor, b: Actor): boolean {
  if (a.userId !== b.userId || a.authSource !== b.authSource) return false;
  const aClient = a.oauthClientId ?? null;
  const bClient = b.oauthClientId ?? null;
  if (aClient !== null || bClient !== null) {
    if (aClient !== bClient) return false;
  } else if (a.tokenId !== b.tokenId) {
    return false;
  }
  if (!sameStringSet(a.scopes, b.scopes)) return false;
  if (a.artifactScope === null && b.artifactScope === null) return true;
  if (a.artifactScope === null || b.artifactScope === null) return false;
  return sameStringSet(a.artifactScope, b.artifactScope);
}

/**
 * In-memory session table shared by the `/mcp` route. Closing a session drops its resource
 * subscriptions, closes its streams and forgets the id; every operation is idempotent.
 */
export class SessionRegistry {
  private readonly sessions = new Map<string, SessionEntry>();

  get(sessionId: string | undefined): SessionEntry | undefined {
    return sessionId === undefined ? undefined : this.sessions.get(sessionId);
  }

  register(sessionId: string, entry: SessionEntry): void {
    entry.lastSeen = Date.now();
    this.sessions.set(sessionId, entry);
  }

  /** End a session and forget it. A missing id is a no-op. */
  close(sessionId: string, entry: SessionEntry | undefined = this.sessions.get(sessionId)): void {
    if (!entry) return;
    entry.dispose();
    void entry.transport.close().catch(() => undefined);
    if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId);
  }

  /** Drop sessions that have not been seen for longer than the idle TTL. */
  sweep(now = Date.now()): void {
    const cutoff = now - SESSION_TTL_MS;
    for (const [sessionId, entry] of this.sessions) {
      if (entry.lastSeen < cutoff) this.close(sessionId, entry);
    }
  }

  /**
   * A revoked token can no longer authenticate to /mcp, so nothing can use its sessions
   * again. End them as soon as the revocation is heard (from this replica or over the bus)
   * instead of leaving them, and their subscriptions, open until the idle sweep. A null
   * `tokenId` means "every session this user holds".
   */
  revokeToken(userId: string, tokenId: string | null): void {
    for (const [sessionId, entry] of this.sessions) {
      const { userId: owner, tokenId: credential } = entry.actor;
      if (owner === userId && credential !== null && (tokenId === null || credential === tokenId)) {
        this.close(sessionId, entry);
      }
    }
  }

  /** Number of live sessions (diagnostics and scoped tests). */
  get size(): number {
    return this.sessions.size;
  }
}

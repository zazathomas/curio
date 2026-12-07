/**
 * Request-scoped context types shared by middleware and routes.
 */

import type { AppConfig } from './config.js';
import type { User } from './db/types.js';
import type { Scope } from '@curio/shared';

export interface Actor {
  kind: 'human' | 'agent' | 'anonymous';
  userId: string | null;
  email: string | null;
  user: User | null;
  /** Scopes granted to the calling credential (empty for human sessions). */
  scopes: Scope[];
  /** Artifact-scoped sub-token allowlist (slugs), or null for an unrestricted credential. */
  artifactScope: string[] | null;
  tokenId: string | null;
  tokenName: string | null;
  /**
   * OAuth client that issued the access token (`api_tokens.oauth_client_id`); null for
   * static tokens. Rotated access tokens from the same client share one MCP session.
   */
  oauthClientId?: string | null;
  /** Browser session id (never exposed to the sandbox). */
  sessionId: string | null;
  /** Stable MCP session id for `session` listing scope (LC-6). */
  clientSessionId: string | null;
  /** Recorded as `created_via` / `author_via`: 'web', 'agent', or a client name. */
  clientName: string;
  via: 'web' | 'agent' | 'anonymous';
  /** How the identity was established; `plugin` means cookie-less external auth (AUTH-6). */
  authSource?: 'token' | 'session' | 'plugin' | 'local_dev' | 'anonymous';
  /** Group names asserted by the active identity plugin (Phase 3 group grants). */
  groups?: string[];
  ip: string | null;
  userAgent: string | null;
}

export const ANONYMOUS: Actor = {
  kind: 'anonymous',
  userId: null,
  email: null,
  user: null,
  scopes: [],
  artifactScope: null,
  tokenId: null,
  tokenName: null,
  sessionId: null,
  clientSessionId: null,
  clientName: 'anonymous',
  via: 'anonymous',
  authSource: 'anonymous',
  groups: [],
  ip: null,
  userAgent: null,
};

export interface AppEnv {
  Variables: {
    isRenderHost: boolean;
    renderConfig: AppConfig;
    actor: Actor;
    /** Correlation id for this request (echoed as `X-Request-Id`, present on log lines and audit rows). */
    requestId: string;
  };
}

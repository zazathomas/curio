/**
 * `CurioIdentityPlugin` contract (AUTH-6).
 *
 * Curio keeps its own RBAC/grants/audit model; a plugin only answers "who is this
 * request". Everything a plugin returns is untrusted input: the identity service maps it
 * onto `users` + `external_identities` and never grants more than the deployment's own
 * policy allows.
 */

import type { Scope } from '@curio/shared';
import type { PeerInfo } from './peer.js';

export interface ResolvedIdentity {
  /** Provider name, e.g. `tailscale` or `gateway-assertion`. */
  provider: string;
  /** Immutable provider subject (Tailscale `UserProfile.ID`, JWT `sub`). */
  externalId: string;
  /** Normalized email address. */
  email: string;
  displayName?: string;
  /** Operator grant from `CapMap` / JWT claims (unioned with `OPERATOR_EMAILS`). */
  isOperator?: boolean;
  /** Scope ceiling for plugin-authenticated `/mcp` requests. */
  mcpScopes?: Scope[];
  /** Recorded as the client name on agent writes (e.g. `tailscale`, `aperture`). */
  clientName?: string;
  /** Optional group names (drives Phase 3 group grants from asserted groups). */
  groups?: string[];
}

export interface IdentityNotification {
  kind: 'invite' | 'confirmation' | 'sharing_changed';
  toEmail: string;
  subject: string;
  summary: string;
  url: string;
  code?: string;
}

export interface CurioIdentityPlugin {
  name: string;
  authenticate(req: Request, peer: PeerInfo): Promise<ResolvedIdentity | null>;
  /**
   * Optional out-of-band delivery used when SMTP is disabled (zero-SMTP deployments).
   * Implementations must never include artifact bodies, raw tokens, or tracking pixels.
   */
  notify?(event: IdentityNotification): Promise<void>;
}

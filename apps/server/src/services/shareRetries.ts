/**
 * Retry binding for sharing mutations (invite, revoke, public-link toggle).
 *
 * Sharing has more side effects than create/fork/comment: grant rows, magic links, mail,
 * live-stream role pushes, audit rows and HL-2 pending actions. A retry record therefore
 * carries a small, content-free replay reference that is either the applied outcome or the
 * pending confirmation the request produced. Replays re-authorize current access and policy
 * and inspect the pending action, so a retry can never bypass a revocation, a policy change
 * or a human denial, and never repeats a grant change, an email or an inline prompt.
 */

import type { Role } from '@curio/shared';
import type { InviteDelivery } from '../config.js';
import { ServiceError } from './errors.js';
import type { RevokeOutcome, ShareOutcome } from './sharing.js';

export const SHARE_INVITE_OPERATION = 'share.invite';
export const SHARE_REVOKE_OPERATION = 'share.revoke';
export const SHARE_PUBLIC_OPERATION = 'share.public_link';

/** Caller-supplied invite request, normalized exactly once before it is hashed. */
export interface InviteRetrySource {
  emails: string[];
  groups: string[];
  role: string;
  expires_in_hours?: number | null | undefined;
  expires_at?: string | null | undefined;
  delivery?: InviteDelivery | undefined;
}

/**
 * Canonical invite request for the idempotency hash. `null` stands in for "omitted" so a
 * retry that explicitly sends the default is still the same request; every field is already
 * normalized (lower-cased addresses, trimmed group names) by the caller. Explicit unlimited
 * (`expires_in_hours: null` or `expires_at: null`) adds `never_expires: true` so it conflicts
 * with an omitted request while both single-null spellings hash identically.
 */
export function inviteRetryInput(source: InviteRetrySource): Record<string, unknown> {
  const unlimited = source.expires_in_hours === null || source.expires_at === null;
  return {
    emails: source.emails,
    groups: source.groups,
    role: source.role,
    expires_in_hours: source.expires_in_hours ?? null,
    expires_at: source.expires_at ?? null,
    delivery: source.delivery ?? null,
    ...(unlimited ? { never_expires: true } : {}),
  };
}

export function revokeRetryInput(emails: string[], groups: string[]): Record<string, unknown> {
  return { emails, groups };
}

interface ReferenceRole {
  /** Effective role of the requesting actor when the mutation committed (re-checked on replay). */
  role: Role | null;
}

/** A mutation that already wrote its grants (or toggled the public link). */
export type AppliedInviteReference = ReferenceRole & { kind: 'applied'; results: ShareOutcome[] };
/** A gated mutation whose only committed effect is one HL-2 `pending_actions` row. */
export type PendingInviteReference = ReferenceRole & {
  kind: 'pending';
  results: ShareOutcome[];
  action_id: string;
  code: string;
  confirmation_url: string;
  expires_at: number;
};
export type InviteRetryReference = AppliedInviteReference | PendingInviteReference;

export type RevokeRetryReference = ReferenceRole & { kind: 'applied'; results: RevokeOutcome[] };

export type PublicRetryReference =
  | (ReferenceRole & { kind: 'applied'; public: boolean })
  | (ReferenceRole & {
      kind: 'pending';
      action_id: string;
      code: string;
      confirmation_url: string;
      expires_at: number;
    });

function corrupt(operation: string): ServiceError {
  return new ServiceError(
    500,
    'idempotency_corrupt',
    'The stored idempotency result could not be replayed. Retry with a new idempotency key.',
    { operation },
  );
}

/** Never silently execute again: a corrupt replay reference must not duplicate a mutation. */
function asRecord(reference: Record<string, unknown>, operation: string): Record<string, unknown> {
  if (reference === null || typeof reference !== 'object' || Array.isArray(reference)) {
    throw corrupt(operation);
  }
  return reference;
}

function parseRole(record: Record<string, unknown>): Role | null {
  return typeof record.role === 'string' ? (record.role as Role) : null;
}

function parseResults<T extends { email: string; status: string }>(
  value: unknown,
  operation: string,
  parseStatus: (status: string) => T['status'] | null,
): T[] {
  if (!Array.isArray(value)) throw corrupt(operation);
  const results: T[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw corrupt(operation);
    const record = entry as Record<string, unknown>;
    if (typeof record.email !== 'string' || typeof record.status !== 'string') throw corrupt(operation);
    const status = parseStatus(record.status);
    if (!status) throw corrupt(operation);
    const result = {
      email: record.email,
      status,
      ...(record.principal_kind === 'email' || record.principal_kind === 'group'
        ? { principal_kind: record.principal_kind }
        : {}),
      ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
      ...(record.delivery === 'magic_link' || record.delivery === 'sso' ? { delivery: record.delivery } : {}),
      ...(typeof record.confirmation_url === 'string' ? { confirmation_url: record.confirmation_url } : {}),
      ...(typeof record.code === 'string' ? { code: record.code } : {}),
      ...(record.expires_at === null || typeof record.expires_at === 'number'
        ? { expires_at: record.expires_at }
        : {}),
    } as T;
    results.push(result);
  }
  return results;
}

const SHARE_STATUSES: ShareOutcome['status'][] = ['invited', 'updated', 'pending_confirmation', 'blocked'];
const REVOKE_STATUSES: RevokeOutcome['status'][] = ['revoked', 'cancelled_pending', 'not_found'];

function parseShareResults(record: Record<string, unknown>, operation: string): ShareOutcome[] {
  return parseResults<ShareOutcome>(record.results, operation, (status) =>
    SHARE_STATUSES.includes(status as ShareOutcome['status']) ? (status as ShareOutcome['status']) : null,
  );
}

function parsePendingFields(
  record: Record<string, unknown>,
  operation: string,
): { action_id: string; code: string; confirmation_url: string; expires_at: number } {
  const actionId = typeof record.action_id === 'string' ? record.action_id : '';
  const code = typeof record.code === 'string' ? record.code : '';
  const confirmationUrl = typeof record.confirmation_url === 'string' ? record.confirmation_url : '';
  const expiresAt = typeof record.expires_at === 'number' ? record.expires_at : Number.NaN;
  if (!actionId || !code || !confirmationUrl || !Number.isFinite(expiresAt)) throw corrupt(operation);
  return { action_id: actionId, code, confirmation_url: confirmationUrl, expires_at: expiresAt };
}

export function parseInviteRetryReference(reference: Record<string, unknown>): InviteRetryReference {
  const record = asRecord(reference, SHARE_INVITE_OPERATION);
  const role = parseRole(record);
  const results = parseShareResults(record, SHARE_INVITE_OPERATION);
  if (record.kind === 'applied') return { kind: 'applied', role, results };
  if (record.kind === 'pending') {
    return { kind: 'pending', role, results, ...parsePendingFields(record, SHARE_INVITE_OPERATION) };
  }
  throw corrupt(SHARE_INVITE_OPERATION);
}

export function parseRevokeRetryReference(reference: Record<string, unknown>): RevokeRetryReference {
  const record = asRecord(reference, SHARE_REVOKE_OPERATION);
  if (record.kind !== 'applied') throw corrupt(SHARE_REVOKE_OPERATION);
  return {
    kind: 'applied',
    role: parseRole(record),
    results: parseResults<RevokeOutcome>(record.results, SHARE_REVOKE_OPERATION, (status) =>
      REVOKE_STATUSES.includes(status as RevokeOutcome['status']) ? (status as RevokeOutcome['status']) : null,
    ),
  };
}

export function parsePublicRetryReference(reference: Record<string, unknown>): PublicRetryReference {
  const record = asRecord(reference, SHARE_PUBLIC_OPERATION);
  const role = parseRole(record);
  if (record.kind === 'applied') {
    if (typeof record.public !== 'boolean') throw corrupt(SHARE_PUBLIC_OPERATION);
    return { kind: 'applied', role, public: record.public };
  }
  if (record.kind === 'pending') {
    return { kind: 'pending', role, ...parsePendingFields(record, SHARE_PUBLIC_OPERATION) };
  }
  throw corrupt(SHARE_PUBLIC_OPERATION);
}

/** The recorded reference for a request whose only committed effect was a pending action. */
export function pendingInviteReference(
  decision: { id: string; confirmation_url: string; code: string; expires_at: number },
  role: Role,
  results: ShareOutcome[],
): Record<string, unknown> {
  return {
    kind: 'pending',
    role,
    results,
    action_id: decision.id,
    code: decision.code,
    confirmation_url: decision.confirmation_url,
    expires_at: decision.expires_at,
  };
}

export function appliedInviteReference(role: Role, results: ShareOutcome[]): Record<string, unknown> {
  return { kind: 'applied', role, results };
}

/**
 * The same applied results, seen through the HL-2 lens: a share that still waits for a human
 * reports `pending_confirmation` with the confirmation handle instead of an executed status.
 * The confirmation fields are added to the shallow copy so the stored reference stays applied.
 */
export function pendingShareOutcomes(
  results: ShareOutcome[],
  decision: { confirmation_url: string; code: string },
): ShareOutcome[] {
  return results.map((result) =>
    result.status === 'invited'
      ? {
          email: result.email,
          status: 'pending_confirmation',
          confirmation_url: decision.confirmation_url,
          code: decision.code,
        }
      : result,
  );
}

/** The recorded denial that a resolved `pending_actions` row must replay as an error. */
export function confirmationDeniedError(
  actionId: string,
  kind: string,
): ServiceError {
  return new ServiceError(
    403,
    'confirmation_denied',
    'The user declined this request. Nothing was changed.',
    { confirmation_id: actionId, kind },
  );
}

export function confirmationExpiredError(): ServiceError {
  return new ServiceError(
    400,
    'confirmation_expired',
    'This confirmation expired. Ask again with a new idempotency key.',
  );
}

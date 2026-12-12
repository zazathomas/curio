/**
 * Optional 24-hour idempotency for proposal actions (create, merge, reject, reapply).
 *
 * A retry is keyed by principal + operation + caller-supplied key, and the stored input hash
 * covers the normalized request (artifact slug, proposal id and payload), so reusing a key with
 * different input answers `409 idempotency_mismatch` instead of replaying an unrelated result.
 *
 * Every action commits its replay record in the same transaction as its state transition:
 * creation, rejection and reapplication on their own, and a merge inside the version-commit
 * transaction (claim before the version row, reference after it, proposal resolution in
 * between), under the same artifact row lock as any publish. A lost response replays the
 * committed result; a concurrent request either replays the winner or conflicts without any
 * side effects.
 *
 * Replay resolvers only ever read: they re-check the stored proposal/version against the
 * reference, while the caller's current role, agent proposal lock, artifact scope and public
 * link are re-validated on every request. A revoked caller or a mutated reference fails closed.
 * Side effects (broker fan-out, audits, measurements) run only for a fresh execution.
 */

import type { Actor } from '../context.js';
import type { Repo } from '../db/repo.js';
import {
  IdempotencyService,
  type CommitOutcome,
  type IdempotencyRequest,
  type IdempotentExecution,
} from './idempotency.js';
import { ServiceError } from './errors.js';

export const PROPOSAL_RETRY_OPERATION = {
  create: 'proposal.create',
  merge: 'proposal.merge',
  reject: 'proposal.reject',
  reapply: 'proposal.reapply',
} as const;

export type ProposalRetryOperation = (typeof PROPOSAL_RETRY_OPERATION)[keyof typeof PROPOSAL_RETRY_OPERATION];

/** Minimal, content-free references: enough to re-read the committed proposal or version. */
export interface ProposalCreateReference {
  proposalId: string;
  artifactId: string;
  contentSha256: string;
}

export interface ProposalMergeReference {
  proposalId: string;
  artifactId: string;
  mergedVersion: number;
  changeNote: string;
  superseded: number;
}

export interface ProposalRejectReference {
  proposalId: string;
  artifactId: string;
}

export interface ProposalReapplyReference {
  proposalId: string;
  artifactId: string;
  sourceProposalId: string;
  baseVersion: number;
  appliedHunks: number;
}

/** A stored result that no longer matches its proposal/version must never be replayed. */
export function proposalReplayMismatch(): ServiceError {
  return new ServiceError(
    500,
    'idempotency_corrupt',
    'The stored idempotency result no longer matches its proposal. Retry with a new idempotency key.',
  );
}

function requiredString(reference: Record<string, unknown>, field: string): string {
  const value = reference[field];
  if (typeof value !== 'string' || value.length === 0) throw proposalReplayMismatch();
  return value;
}

function requiredVersion(reference: Record<string, unknown>, field: string): number {
  const value = reference[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw proposalReplayMismatch();
  }
  return value;
}

function optionalCount(reference: Record<string, unknown>, field: string): number {
  const value = reference[field];
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw proposalReplayMismatch();
  }
  return value;
}

export function parseCreateReference(reference: Record<string, unknown>): ProposalCreateReference {
  return {
    proposalId: requiredString(reference, 'proposal_id'),
    artifactId: requiredString(reference, 'artifact_id'),
    contentSha256: requiredString(reference, 'content_sha256'),
  };
}

export function parseMergeReference(reference: Record<string, unknown>): ProposalMergeReference {
  return {
    proposalId: requiredString(reference, 'proposal_id'),
    artifactId: requiredString(reference, 'artifact_id'),
    mergedVersion: requiredVersion(reference, 'merged_version'),
    changeNote: requiredString(reference, 'change_note'),
    superseded: optionalCount(reference, 'superseded'),
  };
}

export function parseRejectReference(reference: Record<string, unknown>): ProposalRejectReference {
  return {
    proposalId: requiredString(reference, 'proposal_id'),
    artifactId: requiredString(reference, 'artifact_id'),
  };
}

export function parseReapplyReference(reference: Record<string, unknown>): ProposalReapplyReference {
  return {
    proposalId: requiredString(reference, 'proposal_id'),
    artifactId: requiredString(reference, 'artifact_id'),
    sourceProposalId: requiredString(reference, 'source_proposal_id'),
    baseVersion: requiredVersion(reference, 'base_version'),
    appliedHunks: requiredVersion(reference, 'applied_hunks'),
  };
}

/** Artifact-scoped credentials may only replay proposals on their allowlisted artifacts. */
export function assertProposalScope(actor: Actor, slug: string): void {
  if (!actor.artifactScope || actor.artifactScope.includes(slug)) return;
  throw new ServiceError(
    403,
    'artifact_scope_violation',
    `This token is scoped to ${actor.artifactScope.join(', ')} and cannot access "${slug}".`,
    { allowed: actor.artifactScope },
  );
}

export class ProposalRetries {
  private readonly idempotency: IdempotencyService;

  constructor(private readonly repo: Repo) {
    this.idempotency = new IdempotencyService(repo);
  }

  /** Normalized retry identity; the key is optional, so an absent key means "just execute". */
  request(
    actor: Actor,
    operation: ProposalRetryOperation,
    slug: string,
    input: unknown,
    key?: string | undefined,
  ): IdempotencyRequest {
    if (!actor.userId) {
      throw new ServiceError(401, 'authentication_required', 'Sign in to continue.');
    }
    return { principalId: actor.userId, operation, key, target: slug, input };
  }

  replay<T>(
    request: IdempotencyRequest,
    resolve: (reference: Record<string, unknown>) => Promise<T>,
  ): Promise<T | null> {
    return this.idempotency.replay(request, resolve);
  }

  commit<T>(
    request: IdempotencyRequest,
    execute: (tx: Repo) => Promise<IdempotentExecution<T>>,
    resolve: (reference: Record<string, unknown>) => Promise<T>,
  ): Promise<CommitOutcome<T>> {
    return this.idempotency.commit(request, execute, resolve);
  }

  /** A same-key attempt that already committed inside `tx` (or null); never claims the key. */
  lookupWithin(tx: Repo, request: IdempotencyRequest): Promise<Record<string, unknown> | null> {
    return this.idempotency.lookupWithin(tx, request);
  }

  /** Claim the key inside `tx`; returns a winner to replay, or null when this transaction owns it. */
  claimWithin(tx: Repo, request: IdempotencyRequest): Promise<Record<string, unknown> | null> {
    return this.idempotency.claimWithin(tx, request);
  }

  /** Store the committed result for a key claimed in `tx`, before that transaction commits. */
  completeWithin(tx: Repo, request: IdempotencyRequest, reference: Record<string, unknown>): Promise<void> {
    return this.idempotency.completeWithin(tx, request, reference);
  }
}

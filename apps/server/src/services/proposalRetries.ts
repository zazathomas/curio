/**
 * Optional 24-hour idempotency for proposal actions (create, merge, reject, reapply).
 *
 * A retry is keyed by principal + operation + caller-supplied key, and the stored input hash
 * covers the normalized request (artifact slug, proposal id and payload), so reusing a key with
 * different input answers `409 idempotency_mismatch` instead of replaying an unrelated result.
 *
 * Creation, rejection and reapplication commit their replay record in the same transaction as
 * the proposal state transition (and, for a reapplication, under the artifact row lock that
 * re-checks the live version and the source's exact eligibility). A merge resolves the proposal
 * after the version is published, so its record commits with that resolution: a lost response
 * replays the committed merged version rather than publishing a second one. The attempt that
 * loses a concurrent version race waits briefly for the winner's record and replays it.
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
  idempotencyInputHash,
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

/**
 * How long a concurrent merge retry waits for the attempt that won the version race to store
 * its replay reference. The winner writes it immediately after publishing, so a request that
 * supplied the same key returns the merged result instead of a spurious version conflict.
 */
export const MERGE_REPLAY_WAIT_MS = 1_000;
const MERGE_REPLAY_POLL_MS = 10;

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

/** VS-3: another writer committed the version before this merge could publish one. */
export function isVersionConflict(error: unknown): boolean {
  return error instanceof ServiceError && error.status === 409 && error.code === 'version_conflict';
}

/** The stored reference, or null while another request holds the key without a result yet. */
function storedReference(referenceJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(referenceJson);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const reference = parsed as Record<string, unknown>;
    return Object.keys(reference).length > 0 ? reference : null;
  } catch {
    return null;
  }
}

function normalizeTarget(target: unknown): string | null {
  return typeof target === 'string' && target.trim().length > 0 ? target.trim() : null;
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

  /**
   * Wait briefly for a concurrent request with the *same* key and input to store its result.
   * Returns null when no such record appears — an unrelated publish, or a caller without a key
   * — so the caller keeps its own `409 version_conflict`. Never replays a record with a
   * different input hash: that is the idempotency mismatch path, not a winner.
   */
  async awaitWinner<T>(
    request: IdempotencyRequest,
    resolve: (reference: Record<string, unknown>) => Promise<T>,
    waitMs = MERGE_REPLAY_WAIT_MS,
  ): Promise<T | null> {
    const key = typeof request.key === 'string' ? request.key.trim() : '';
    if (key.length === 0) return null;
    const target = normalizeTarget(request.target);
    const inputHash = idempotencyInputHash(request.operation, target, request.input);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const record = await this.repo.findIdempotencyRecord(request.principalId, request.operation, key);
      if (record && record.expiresAt > Date.now() && record.inputHash === inputHash) {
        const reference = storedReference(record.referenceJson);
        if (reference) return resolve(reference);
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, MERGE_REPLAY_POLL_MS));
    }
  }
}

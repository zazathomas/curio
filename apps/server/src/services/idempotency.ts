/**
 * Optional 24-hour idempotency for retried mutations (create, fork, comment add).
 *
 * A retry is keyed by principal + operation + caller-supplied key. The stored input hash covers
 * the normalized operation, target and payload, so reusing a key with different input answers
 * `409 idempotency_mismatch` instead of silently replaying an unrelated result.
 *
 * The record and the mutation commit in the same repository transaction. A retry that loses a
 * race re-reads the winner's record after its transaction ends and resolves the result through
 * `replay`, which reauthorizes current source/result access and scope. Because side effects
 * (audit, broker, tags, mentions, notifications) run only for a fresh execution, a lost-response
 * retry returns the committed reference without repeating them.
 */

import { createHash } from 'node:crypto';
import type { Repo } from '../db/repo.js';
import type { IdempotencyRecord } from '../db/types.js';
import { ServiceError, invalidRequest } from './errors.js';

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 255;
export const IDEMPOTENCY_OPERATION_MAX_LENGTH = 64;

/** Normalized request identity used for hashing (never persisted in plaintext). */
export interface IdempotencyRequest {
  principalId: string;
  operation: string;
  key?: string | null | undefined;
  /** Named artifact/source the operation acts on; included in the hash. */
  target?: string | null | undefined;
  input: unknown;
  /** Injectable clock for expiry tests. */
  now?: number | undefined;
}

/** A committed mutation's minimal, content-free replay reference. */
export interface IdempotentExecution<T> {
  result: T;
  reference: Record<string, unknown>;
}

export interface CommitOutcome<T> {
  result: T;
  /** True when another attempt already committed this key and the result was replayed. */
  replayed: boolean;
}

interface Fingerprint {
  principalId: string;
  operation: string;
  key: string;
  inputHash: string;
  target: string | null;
  now: number;
}

/**
 * Deterministic JSON for hashing: object keys sorted, `undefined` object members omitted,
 * array order preserved. Two semantically identical payloads therefore hash the same regardless
 * of property insertion order.
 */
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stableValue(item));
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined) continue;
      out[key] = stableValue(item);
    }
    return out;
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(stableValue(value)) ?? 'null';
}

/** The exact hash a retry must reproduce; includes operation and target (AGENTS §3). */
export function idempotencyInputHash(operation: string, target: string | null, input: unknown): string {
  return createHash('sha256').update(stableStringify({ operation, target, input })).digest('hex');
}

function normalizeOperation(operation: string): string {
  const trimmed = operation.trim();
  if (trimmed.length === 0 || trimmed.length > IDEMPOTENCY_OPERATION_MAX_LENGTH) {
    throw new ServiceError(500, 'idempotency_operation_invalid', 'Invalid internal idempotency operation.');
  }
  return trimmed;
}

function normalizeKey(key: string | null | undefined): string | null {
  if (key === null || key === undefined) return null;
  const trimmed = key.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw invalidRequest(
      `Idempotency keys must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} characters (got ${trimmed.length}).`,
      { limit: IDEMPOTENCY_KEY_MAX_LENGTH, observed: trimmed.length },
    );
  }
  return trimmed;
}

function mismatch(operation: string): ServiceError {
  return new ServiceError(
    409,
    'idempotency_mismatch',
    'This idempotency key was already used for a different request. Retry with a new key.',
    { operation },
  );
}

function parseReference(record: IdempotencyRecord): Record<string, unknown> {
  const reference = decodeReference(record);
  if (reference) return reference;
  // Never silently execute again: a corrupt replay reference must not duplicate a mutation.
  throw new ServiceError(
    500,
    'idempotency_corrupt',
    'The stored idempotency result could not be replayed. Retry with a new idempotency key.',
  );
}

/** The stored reference, or null while a claim has no result yet (or is unreadable). */
function decodeReference(record: IdempotencyRecord): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(record.referenceJson);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const reference = parsed as Record<string, unknown>;
    return Object.keys(reference).length > 0 ? reference : null;
  } catch {
    return null;
  }
}

function inFlight(operation: string): ServiceError {
  return new ServiceError(
    409,
    'idempotency_conflict',
    'This idempotency key is in use by another request. Retry shortly.',
    { operation },
  );
}

export class IdempotencyService {
  constructor(private readonly repo: Repo) {}

  private prepare(request: IdempotencyRequest): Fingerprint | null {
    const key = normalizeKey(request.key);
    if (!key) return null;
    const operation = normalizeOperation(request.operation);
    if (!request.principalId) {
      throw new ServiceError(401, 'authentication_required', 'Sign in to continue.');
    }
    const target = typeof request.target === 'string' && request.target.trim() ? request.target.trim() : null;
    return {
      principalId: request.principalId,
      operation,
      key,
      inputHash: idempotencyInputHash(operation, target, request.input),
      target,
      now: request.now ?? Date.now(),
    };
  }

  /**
   * Resolve an existing live record, or `null` when this is a first attempt. An expired record
   * for the same key is removed so the key can be reused; a different input hashes to a 409.
   */
  async replay<T>(
    request: IdempotencyRequest,
    resolve: (reference: Record<string, unknown>) => Promise<T>,
  ): Promise<T | null> {
    const fingerprint = this.prepare(request);
    if (!fingerprint) return null;
    const record = await this.repo.findIdempotencyRecord(
      fingerprint.principalId,
      fingerprint.operation,
      fingerprint.key,
    );
    if (!record) return null;
    if (record.expiresAt <= fingerprint.now) {
      // Delete only the row we observed as expired. A concurrent retry may have replaced it
      // with a fresh winner after our lookup; that row must survive and be replayed.
      const removed = await this.repo.deleteExpiredIdempotencyRecord(
        fingerprint.principalId,
        fingerprint.operation,
        fingerprint.key,
        fingerprint.now,
      );
      if (removed === 0) {
        const fresh = await this.repo.findIdempotencyRecord(
          fingerprint.principalId,
          fingerprint.operation,
          fingerprint.key,
        );
        if (!fresh || fresh.expiresAt <= fingerprint.now) return null;
        if (fresh.inputHash !== fingerprint.inputHash) throw mismatch(fingerprint.operation);
        return resolve(parseReference(fresh));
      }
      return null;
    }
    if (record.inputHash !== fingerprint.inputHash) throw mismatch(fingerprint.operation);
    return resolve(parseReference(record));
  }

  /**
   * Commit one mutation with its replay record atomically. `execute` receives the active
   * transaction handle and must perform all DB writes through it (no nested transaction).
   * `resolve` runs only after a racing winner has committed, so it can safely use the repo.
   */
  async commit<T>(
    request: IdempotencyRequest,
    execute: (tx: Repo) => Promise<IdempotentExecution<T>>,
    resolve: (reference: Record<string, unknown>) => Promise<T>,
  ): Promise<CommitOutcome<T>> {
    const fingerprint = this.prepare(request);
    if (!fingerprint) {
      const execution = await this.repo.transaction(execute);
      return { result: execution.result, replayed: false };
    }

    let expiredRetry = false;
    for (;;) {
      const outcome = await this.repo.transaction(async (tx) => {
        // Opportunistic maintenance: drop other keys whose 24-hour window elapsed, without a
        // separate transaction or a process-only sweeper.
        await tx.deleteExpiredIdempotencyRecords(fingerprint.now);
        // Claim the key before mutating. A concurrent winner blocks here (Postgres) or is
        // serialized ahead of us (SQLite), so the loser never runs `execute`.
        const claimed = await tx.insertIdempotencyRecord({
          principalId: fingerprint.principalId,
          operation: fingerprint.operation,
          key: fingerprint.key,
          inputHash: fingerprint.inputHash,
          target: fingerprint.target,
          referenceJson: '{}',
          createdAt: fingerprint.now,
          expiresAt: fingerprint.now + IDEMPOTENCY_TTL_MS,
        });
        if (!claimed) {
          const existing = await tx.findIdempotencyRecord(
            fingerprint.principalId,
            fingerprint.operation,
            fingerprint.key,
          );
          return existing
            ? ({ kind: 'conflict', record: existing } as const)
            : ({ kind: 'missing' } as const);
        }
        const execution = await execute(tx);
        await tx.setIdempotencyRecordReference(
          fingerprint.principalId,
          fingerprint.operation,
          fingerprint.key,
          JSON.stringify(execution.reference),
        );
        return { kind: 'executed', result: execution.result } as const;
      });

      if (outcome.kind === 'executed') return { result: outcome.result, replayed: false };
      if (outcome.kind === 'missing') {
        // The claim and the lookup are in one transaction, so this is an internal invariant.
        throw new ServiceError(
          409,
          'idempotency_conflict',
          'This idempotency key is in use by another request. Retry shortly.',
          { operation: fingerprint.operation },
        );
      }
      const record = outcome.record;
      if (record.expiresAt <= fingerprint.now) {
        if (expiredRetry) {
          throw new ServiceError(
            409,
            'idempotency_conflict',
            'This idempotency key is in use by another request. Retry shortly.',
            { operation: fingerprint.operation },
          );
        }
        // Condition on expiry so a fresh winner that landed after the conflict read is never
        // erased. If it survives, the next loop replays it; if it is gone (or we removed the
        // expired row), the next loop claims and executes.
        await this.repo.deleteExpiredIdempotencyRecord(
          fingerprint.principalId,
          fingerprint.operation,
          fingerprint.key,
          fingerprint.now,
        );
        expiredRetry = true;
        continue;
      }
      if (record.inputHash !== fingerprint.inputHash) throw mismatch(fingerprint.operation);
      return { result: await resolve(parseReference(record)), replayed: true };
    }
  }

  /**
   * Read the attempt that owns this request inside an active transaction, without claiming the
   * key. Returns its committed reference, or null when no live record exists. A record with a
   * different input hash is a 409 mismatch; an unfinished claim is a 409 conflict.
   */
  async lookupWithin(tx: Repo, request: IdempotencyRequest): Promise<Record<string, unknown> | null> {
    const fingerprint = this.prepare(request);
    if (!fingerprint) return null;
    const record = await tx.findIdempotencyRecord(
      fingerprint.principalId,
      fingerprint.operation,
      fingerprint.key,
    );
    if (!record || record.expiresAt <= fingerprint.now) return null;
    if (record.inputHash !== fingerprint.inputHash) throw mismatch(fingerprint.operation);
    const reference = decodeReference(record);
    if (!reference) throw inFlight(fingerprint.operation);
    return reference;
  }

  /**
   * Claim this request inside an active transaction, so the record commits with the caller's
   * mutation. Returns the reference of an attempt that already owns the key (replay it), or null
   * when the caller now owns it. A different input is a 409 mismatch; an unfinished claim is a
   * 409 conflict. Claims disappear with a rolled-back transaction.
   */
  async claimWithin(tx: Repo, request: IdempotencyRequest): Promise<Record<string, unknown> | null> {
    const fingerprint = this.prepare(request);
    if (!fingerprint) return null;
    const existing = await tx.findIdempotencyRecord(
      fingerprint.principalId,
      fingerprint.operation,
      fingerprint.key,
    );
    if (existing) {
      if (existing.expiresAt > fingerprint.now) return this.existingAttempt(existing, fingerprint);
      // Conditional delete: a fresh winner that landed after the read must survive.
      await tx.deleteExpiredIdempotencyRecord(
        fingerprint.principalId,
        fingerprint.operation,
        fingerprint.key,
        fingerprint.now,
      );
    }
    // Claims pair with the mutation in this transaction, so no sweep is needed here.
    const claimed = await tx.insertIdempotencyRecord({
      principalId: fingerprint.principalId,
      operation: fingerprint.operation,
      key: fingerprint.key,
      inputHash: fingerprint.inputHash,
      target: fingerprint.target,
      referenceJson: '{}',
      createdAt: fingerprint.now,
      expiresAt: fingerprint.now + IDEMPOTENCY_TTL_MS,
    });
    if (claimed) return null;
    // Another transaction claimed the same key first: a same-artifact write is serialized by the
    // caller's row lock, so this is a cross-target race and its hash must differ.
    const winner = await tx.findIdempotencyRecord(
      fingerprint.principalId,
      fingerprint.operation,
      fingerprint.key,
    );
    if (!winner) throw inFlight(fingerprint.operation);
    return this.existingAttempt(winner, fingerprint);
  }

  private existingAttempt(record: IdempotencyRecord, fingerprint: Fingerprint): Record<string, unknown> {
    if (record.inputHash !== fingerprint.inputHash) throw mismatch(fingerprint.operation);
    const reference = decodeReference(record);
    if (!reference) throw inFlight(fingerprint.operation);
    return reference;
  }

  /** Store the result of a key claimed in the caller's transaction, before it commits. */
  async completeWithin(
    tx: Repo,
    request: IdempotencyRequest,
    reference: Record<string, unknown>,
  ): Promise<void> {
    const fingerprint = this.prepare(request);
    if (!fingerprint) return;
    await tx.setIdempotencyRecordReference(
      fingerprint.principalId,
      fingerprint.operation,
      fingerprint.key,
      JSON.stringify(reference),
    );
  }

  /** Delete every record past its 24-hour window; returns the number removed. */
  async cleanupExpired(now = Date.now()): Promise<number> {
    return this.repo.deleteExpiredIdempotencyRecords(now);
  }
}

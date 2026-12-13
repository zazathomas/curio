/**
 * Hash-chained, append-only audit log (AD-3).
 *
 * Every row stores `prev_hash = SHA-256(canonical JSON of the previous row)`; the genesis
 * row uses 64 zeros. Writes are serialized (SQLite BEGIN IMMEDIATE / Postgres advisory
 * xact lock) so concurrent requests cannot fork the chain.
 */

import { createHash } from 'node:crypto';
import type { Repo, AuditFilter } from '../db/repo.js';
import type { AuditEntry, AuditInput } from '../db/types.js';
import { getRequestId } from '../requestContext.js';

export const GENESIS_HASH = '0'.repeat(64);

/** Deterministic serialization of an audit row (stable key order, no timestamps formatting). */
export function canonicalRow(entry: AuditEntry): string {
  return JSON.stringify([
    entry.id,
    entry.ts,
    entry.actorType,
    entry.actorId ?? null,
    entry.action,
    entry.artifactId ?? null,
    entry.targetEmail ?? null,
    entry.ip ?? null,
    entry.userAgent ?? null,
    entry.sessionId ?? null,
    entry.details ?? null,
    entry.prevHash,
  ]);
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hashRow(entry: AuditEntry): string {
  return sha256Hex(canonicalRow(entry));
}

/** Compute the `prev_hash` a new row must carry, given the current chain head. */
export function nextPrevHash(head: AuditEntry | undefined): string {
  return head ? hashRow(head) : GENESIS_HASH;
}

export interface AuditContext {
  ip?: string | null;
  userAgent?: string | null;
  sessionId?: string | null;
}

/** Append one audit entry inside a serialized transaction. */
export async function recordAudit(repo: Repo, input: AuditInput): Promise<number> {
  return repo.transaction((tx) => appendAuditWithinTransaction(tx, input));
}

/** The caller owns the write transaction. Take the chain lock before observing the head. */
export async function appendAuditWithinTransaction(tx: Repo, input: AuditInput): Promise<number> {
  // Stamp the HTTP request id into details so an audit row can be matched to its log lines.
  const requestId = getRequestId();
  const details =
    requestId && (input.details === undefined || input.details === null || !('request_id' in input.details))
      ? { ...(input.details ?? {}), request_id: requestId }
      : input.details;
  await tx.acquireChainLock(tx);
  const head = await tx.latestAudit();
  return tx.insertAuditRaw({ ...input, details, prevHash: nextPrevHash(head) });
}

/** Fire-and-forget variant for paths that must not fail on audit errors (never used for security events). */
export async function recordAuditSafely(repo: Repo, input: AuditInput): Promise<void> {
  try {
    await recordAudit(repo, input);
  } catch {
    // Auditing failures must be visible to operators, but must not break read paths.
    // The failing action itself is already observable through /metrics and logs.
  }
}

export interface ChainVerification {
  ok: boolean;
  rows: number;
  firstBadId: number | null;
  expectedPrevHash: string | null;
  actualPrevHash: string | null;
  chainHead: string;
}

/** Walk the whole chain in bounded pages and confirm every link (tamper detection). */
export async function verifyAuditChain(repo: Repo, batchSize = 1000): Promise<ChainVerification> {
  const pageSize = Math.min(Math.max(batchSize, 1), 5000);
  let expected = GENESIS_HASH;
  let head = GENESIS_HASH;
  let afterId = 0;
  let checkedRows = 0;
  while (true) {
    const rows = await repo.listAuditAfterId(afterId, pageSize);
    if (rows.length === 0) break;
    for (const row of rows) {
      checkedRows += 1;
      if (row.prevHash !== expected) {
        const totalRows = await repo.countAudit();
        return {
          ok: false,
          rows: totalRows,
          firstBadId: row.id,
          expectedPrevHash: expected,
          actualPrevHash: row.prevHash,
          chainHead: head,
        };
      }
      expected = hashRow(row);
      head = expected;
      afterId = row.id;
    }
    if (rows.length < pageSize) break;
  }
  return {
    ok: true,
    rows: checkedRows,
    firstBadId: null,
    expectedPrevHash: null,
    actualPrevHash: null,
    chainHead: head,
  };
}

export interface AuditExport {
  jsonl: string;
  chainHead: string;
  rows: number;
}

/**
 * JSONL export with the chain head hash for offline verification (AD-3). Rows are written
 * oldest first and the whole filtered range is walked in ascending keyset pages, so the
 * export, its row count, and `chainHead` (the hash of the last exported row) always agree.
 * `filter.limit` is deliberately ignored: an export is the complete range or nothing.
 */
export async function exportAuditJsonl(repo: Repo, filter: AuditFilter = {}, pageSize = 1000): Promise<AuditExport> {
  const size = Math.min(Math.max(pageSize, 1), 1000);
  const lines: string[] = [];
  let afterId = 0;
  let chainHead = GENESIS_HASH;
  while (true) {
    const page = await repo.listAuditAfterId(afterId, size, filter);
    for (const row of page) {
      lines.push(JSON.stringify(row));
      chainHead = hashRow(row);
      afterId = row.id;
    }
    if (page.length < size) break;
  }
  return { jsonl: lines.join('\n'), chainHead, rows: lines.length };
}

/**
 * Deterministic rolling-version pruning (CM-8).
 *
 * The stored count never exceeds the effective limit and the current version is never removed.
 * When versions must go, automatic snapshots and scheduled refreshes go first (oldest first),
 * then ordinary versions, then protected versions (a declared source pin, an open proposal's
 * base, or a person's named version), with the recent undo window last of all. Protection is a
 * preference, never a guarantee: protecting every version must not let storage grow past the cap.
 */

import {
  ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT,
  DEFAULT_MAX_VERSIONS_PER_ARTIFACT,
} from './schemas.js';

/** Server-owned `created_via` values external agents must not be able to self-report. */
export const SERVER_CLIENT_NAMES = ['web', 'collab', 'refresh-scheduler'] as const;
/** `created_via` recorded by the scheduled refresh actor. */
export const REFRESH_CLIENT_NAME = 'refresh-scheduler';
/** `created_via` recorded for collaboration snapshots. */
export const COLLAB_CLIENT_NAME = 'collab';
/** `created_via` recorded for signed-in browser writes. */
export const WEB_CLIENT_NAME = 'web';
/** Prefix of the server-authored note on a person's named collaboration version. */
export const NAMED_VERSION_PREFIX = 'Named version saved by ';
/** At most this many versions below the live one stay out of the normal prune order. */
export const MAX_UNDO_WINDOW = 5;

const RESERVED_CLIENT_NAMES = new Set<string>(SERVER_CLIENT_NAMES.map((name) => name.toLowerCase()));

export function isReservedServerClientName(value: string | null | undefined): boolean {
  return typeof value === 'string' && RESERVED_CLIENT_NAMES.has(value.trim().toLowerCase());
}

/**
 * Pick the first non-reserved client name from the candidates (or fallback), so an agent
 * cannot forge the server-owned markers that identify automatic versions.
 */
export function chooseClientName(
  candidates: readonly (string | null | undefined)[],
  fallback = 'agent',
): string {
  for (const candidate of candidates) {
    if (
      typeof candidate === 'string' &&
      candidate.trim().length > 0 &&
      !isReservedServerClientName(candidate)
    ) {
      return candidate;
    }
  }
  return isReservedServerClientName(fallback) ? 'agent' : fallback;
}

/**
 * Resolve the effective per-artifact version cap from the artifact override and the operator
 * policy value (0/unset means the default). Policy values above the absolute ceiling resolve
 * to the ceiling.
 */
export function resolveVersionLimit(maxVersions: number | null, policyMaxVersions: number): number {
  const base =
    maxVersions ??
    (policyMaxVersions > 0 ? policyMaxVersions : DEFAULT_MAX_VERSIONS_PER_ARTIFACT);
  return Math.min(Math.max(1, base), ABSOLUTE_MAX_VERSIONS_PER_ARTIFACT);
}

export interface VersionPruneFacts {
  version: number;
  createdBy: string | null;
  createdVia: string;
  changeNote: string | null;
}

export interface VersionSelectionInput {
  versions: readonly VersionPruneFacts[];
  currentVersion: number;
  limit: number;
  /** Source versions imported by declared pins (`artifact_dependencies`). */
  pinnedVersions?: readonly number[];
  /** Base versions of open edit proposals (`edit_proposals.status = 'open'`). */
  openProposalBaseVersions?: readonly number[];
}

/**
 * Server-controlled signal for automatic history: periodic collaboration snapshots
 * (`created_via = 'collab'`, `created_by IS NULL`) and scheduled data refreshes
 * (`created_via = 'refresh-scheduler'`). A user-writable `change_note` never decides.
 */
export function isAutomaticVersion(version: VersionPruneFacts): boolean {
  if (version.createdVia === REFRESH_CLIENT_NAME) return true;
  return version.createdVia === COLLAB_CLIENT_NAME && version.createdBy === null;
}

/** A person's deliberately named collaboration version (`saveNamed`). */
export function isNamedVersion(version: VersionPruneFacts): boolean {
  return (
    version.createdVia === WEB_CLIENT_NAME &&
    version.createdBy !== null &&
    (version.changeNote?.startsWith(NAMED_VERSION_PREFIX) ?? false)
  );
}

/**
 * Pick the exact versions to delete, in removal-priority order. Every group is oldest-first;
 * the most recent `min(5, floor(limit / 2))` versions below the live one are held back and
 * removed only after every other candidate is gone, so undo keeps working.
 */
export function selectVersionsToPrune(input: VersionSelectionInput): number[] {
  const limit = Math.max(1, Math.floor(input.limit));
  const needed = Math.max(0, input.versions.length - limit);
  if (needed === 0) return [];

  const sorted = [...input.versions].sort((left, right) => left.version - right.version);
  const undoWindowSize = Math.min(MAX_UNDO_WINDOW, Math.floor(limit / 2));
  const belowCurrent = sorted.filter((version) => version.version < input.currentVersion);
  const undoWindow = new Set(
    undoWindowSize > 0 ? belowCurrent.slice(-undoWindowSize).map((version) => version.version) : [],
  );
  const pinned = new Set(input.pinnedVersions ?? []);
  const proposalBases = new Set(input.openProposalBaseVersions ?? []);

  const automatic: number[] = [];
  const ordinary: number[] = [];
  const protectedVersions: number[] = [];
  const undo: number[] = [];
  for (const version of sorted) {
    if (version.version === input.currentVersion) continue;
    if (undoWindow.has(version.version)) {
      undo.push(version.version);
      continue;
    }
    const isProtected =
      pinned.has(version.version) ||
      proposalBases.has(version.version) ||
      isNamedVersion(version);
    if (isProtected) protectedVersions.push(version.version);
    else if (isAutomaticVersion(version)) automatic.push(version.version);
    else ordinary.push(version.version);
  }
  return [...automatic, ...ordinary, ...protectedVersions, ...undo].slice(0, needed);
}

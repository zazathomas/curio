import { describe, expect, it } from 'vitest';
import {
  chooseClientName,
  isReservedServerClientName,
  resolveVersionLimit,
  selectVersionsToPrune,
  type VersionPruneFacts,
} from '../src/versionPruning';

const AUTO_SNAPSHOT: Partial<VersionPruneFacts> = {
  createdVia: 'collab',
  createdBy: null,
  changeNote: 'Collaborative snapshot',
};
const AUTO_REFRESH: Partial<VersionPruneFacts> = {
  createdVia: 'refresh-scheduler',
  changeNote: 'Data refresh (metrics/read_metric)',
};
const NAMED: Partial<VersionPruneFacts> = {
  createdVia: 'web',
  createdBy: 'user-1',
  changeNote: 'Named version saved by owner@example.com',
};

function v(version: number, overrides: Partial<VersionPruneFacts> = {}): VersionPruneFacts {
  return {
    version,
    createdBy: 'user-1',
    createdVia: 'web',
    changeNote: `Version ${version}`,
    ...overrides,
  };
}

describe('selectVersionsToPrune', () => {
  it.each([
    {
      name: 'nothing to remove when the count is within the limit',
      versions: [v(1), v(2), v(3)],
      currentVersion: 3,
      limit: 3,
      expected: [],
    },
    {
      name: 'keeps the current version and removes oldest-first at limit 1',
      versions: [v(1), v(2), v(3)],
      currentVersion: 3,
      limit: 1,
      expected: [1, 2],
    },
    {
      name: 'automatic snapshots and refreshes go before ordinary versions, oldest first in each group',
      versions: [v(1), v(2, AUTO_SNAPSHOT), v(3, AUTO_REFRESH), v(4), v(5), v(6), v(7)],
      currentVersion: 7,
      limit: 3,
      pinnedVersions: [5],
      expected: [2, 3, 1, 4],
    },
    {
      name: 'protected versions go after ordinary versions, with pins, open-proposal bases and named versions',
      versions: [
        v(1),
        v(2),
        v(3, NAMED),
        v(4),
        v(5),
        v(6),
        v(7),
        v(8),
      ],
      currentVersion: 8,
      limit: 6,
      pinnedVersions: [4],
      openProposalBaseVersions: [4],
      expected: [1, 2],
    },
    {
      name: 'a named person version is protected against older ordinary versions',
      versions: [v(1, NAMED), v(2), v(3), v(4), v(5)],
      currentVersion: 5,
      limit: 3,
      expected: [2, 3],
    },
    {
      name: 'an agent cannot promote its own version to named by writing the change note',
      versions: [
        v(1, { createdVia: 'codex', createdBy: 'user-1', changeNote: 'Named version saved by agent' }),
        v(2),
        v(3),
        v(4),
        v(5),
      ],
      currentVersion: 5,
      limit: 3,
      expected: [1, 2],
    },
    {
      name: 'change_note alone never makes a version automatic; created_via decides',
      versions: [
        v(1, { createdVia: 'web', createdBy: 'user-1', changeNote: 'Data refresh (fake)' }),
        v(2, AUTO_REFRESH),
        v(3),
        v(4),
        v(5),
      ],
      currentVersion: 5,
      limit: 3,
      expected: [2, 1],
    },
    {
      name: 'a collab snapshot needs created_by NULL to count as automatic',
      versions: [
        v(1, { createdVia: 'collab', createdBy: 'user-1' }),
        v(2, AUTO_SNAPSHOT),
        v(3),
        v(4),
        v(5),
      ],
      currentVersion: 5,
      limit: 3,
      expected: [2, 1],
    },
    {
      name: 'the recent undo window is excluded, even when its versions are automatic',
      versions: [v(1), v(2), v(3), v(4), v(5, AUTO_SNAPSHOT), v(6, AUTO_REFRESH), v(7)],
      currentVersion: 7,
      limit: 5,
      expected: [1, 2],
    },
    {
      name: 'the recent undo window shrinks with a small limit',
      versions: [v(1), v(2), v(3)],
      currentVersion: 3,
      limit: 2,
      expected: [1],
    },
    {
      name: 'a pin on an automatic version promotes it to protected',
      versions: [v(1), v(2, AUTO_SNAPSHOT), v(3), v(4), v(5)],
      currentVersion: 5,
      limit: 3,
      pinnedVersions: [2],
      expected: [1, 3],
    },
    {
      name: 'protection is a preference: every version protected still prunes down to the limit',
      versions: [v(1, NAMED), v(2, NAMED), v(3)],
      currentVersion: 3,
      limit: 1,
      pinnedVersions: [1, 2],
      openProposalBaseVersions: [1, 2],
      expected: [1, 2],
    },
    {
      name: 'the current version is never removed even when it is the only protected one',
      versions: [v(1), v(2), v(3)],
      currentVersion: 3,
      limit: 2,
      pinnedVersions: [3],
      expected: [1],
    },
  ])('$name', ({ versions, currentVersion, limit, pinnedVersions, openProposalBaseVersions, expected }) => {
    expect(
      selectVersionsToPrune({
        versions,
        currentVersion,
        limit,
        ...(pinnedVersions ? { pinnedVersions } : {}),
        ...(openProposalBaseVersions ? { openProposalBaseVersions } : {}),
      }),
    ).toEqual(expected);
  });
});

describe('version pruning constants and helpers', () => {
  it('resolves the default, per-artifact override and ceiling', () => {
    expect(resolveVersionLimit(null, 0)).toBe(25);
    expect(resolveVersionLimit(null, 40)).toBe(40);
    expect(resolveVersionLimit(null, 10_000)).toBe(100);
    expect(resolveVersionLimit(7, 0)).toBe(7);
    expect(resolveVersionLimit(150, 0)).toBe(100);
    expect(resolveVersionLimit(1, 0)).toBe(1);
  });

  it('never lets a caller-supplied client name forge a server-owned marker', () => {
    expect(isReservedServerClientName('refresh-scheduler')).toBe(true);
    expect(isReservedServerClientName('Collab')).toBe(true);
    expect(isReservedServerClientName('web')).toBe(true);
    expect(isReservedServerClientName('codex')).toBe(false);
    expect(chooseClientName(['refresh-scheduler', 'token-name'], 'agent')).toBe('token-name');
    expect(chooseClientName(['refresh-scheduler'], 'web')).toBe('agent');
    expect(chooseClientName([undefined], 'codex')).toBe('codex');
  });
});

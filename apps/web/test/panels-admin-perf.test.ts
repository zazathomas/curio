import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyReactionToggle, groupAgentProgress } from '../src/components/CommentRail';
import {
  buildSideBySidePairs,
  diffViewNeedsPairs,
  type DiffRow,
} from '../src/components/DiffView';
import { prefersReducedMotion } from '../src/lib/anchors';
import { mergePolicyWithPending } from '../src/pages/AdminPage';
import { confirmationCodeRequired } from '../src/pages/ConfirmActionPage';
import { shouldRefreshVersionsAfterLimitUpdate } from '../src/pages/HistoryPage';
import { filterActiveSessions, filterActiveTokens } from '../src/pages/SettingsPage';
import type {
  AgentRunLiveView,
  MeResponse,
  ReactionView,
  SessionSummary,
  TokenSummary,
} from '../src/lib/api';

/**
 * Secondary panel / console performance and race regression checks.
 *
 * The pure helpers backing CommentRail, DiffView, Settings, Admin, ConfirmAction, History, and
 * anchors are exercised directly; the DOM wiring is covered by the browser suite.
 */

const run = (overrides: Partial<AgentRunLiveView> = {}): AgentRunLiveView => ({
  comment_id: 'c1',
  handle: 'zee',
  phase: 'working',
  steps: ['read: README.md'],
  started_at: 1_000,
  ts: 2_000,
  ...overrides,
});

const token = (overrides: Partial<TokenSummary> = {}): TokenSummary => ({
  id: 't1',
  name: 'agent',
  prefix: 'abc1234',
  scopes: ['curio:read'],
  artifact_scope: null,
  created_at: 1,
  last_used_at: null,
  expires_at: null,
  revoked_at: null,
  ...overrides,
});

const session = (overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id: 's1',
  created_at: 1,
  last_seen_at: 1,
  expires_at: 10_000,
  revoked_at: null,
  user_agent: 'test',
  ip: null,
  auth_method: 'local',
  current: false,
  active: true,
  ...overrides,
});

describe('CommentRail live-run grouping and optimistic reactions', () => {
  it('pre-groups runs by comment_id in insertion order without scanning all comments per run', () => {
    const grouped = groupAgentProgress([
      run({ comment_id: 'c1', handle: 'zee' }),
      run({ comment_id: 'c2', handle: 'pi' }),
      run({ comment_id: 'c1', handle: 'pi' }),
    ]);
    expect(Array.from(grouped.keys())).toEqual(['c1', 'c2']);
    expect(grouped.get('c1')?.map((entry) => entry.handle)).toEqual(['zee', 'pi']);
    expect(grouped.get('c2')?.map((entry) => entry.handle)).toEqual(['pi']);
    expect(grouped.get('missing')).toBeUndefined();
  });

  it('optimistically adds, toggles, and removes a reaction while preserving everyone else’s counts', () => {
    const other: ReactionView = { emoji: '👀', count: 2, mine: false };
    const added = applyReactionToggle([other], '👍', true);
    expect(added).toEqual([other, { emoji: '👍', count: 1, mine: true }]);

    const toggled = applyReactionToggle(
      [{ emoji: '👍', count: 3, mine: true }, other],
      '👍',
      false,
    );
    expect(toggled).toEqual([{ emoji: '👍', count: 2, mine: false }, other]);

    // Removing the viewer's own sole reaction drops the chip entirely.
    const removed = applyReactionToggle([{ emoji: '👍', count: 1, mine: true }, other], '👍', false);
    expect(removed).toEqual([other]);

    // A no-op toggle keeps the other reactions untouched.
    expect(applyReactionToggle([other], '👍', false)).toEqual([other]);
  });
});

describe('DiffView side-by-side pairing is only built for the split table', () => {
  it('skips pair construction for unified and patch rendering', () => {
    expect(diffViewNeedsPairs('unified', 'table')).toBe(false);
    expect(diffViewNeedsPairs('side-by-side', 'patch')).toBe(false);
    expect(diffViewNeedsPairs('unified', 'patch')).toBe(false);
    expect(diffViewNeedsPairs('side-by-side', 'table')).toBe(true);
  });

  it('pairs removed and added rows side by side while keeping context rows on both sides', () => {
    const rows: DiffRow[] = [
      { kind: 'header', text: '@@ -1 +1 @@', oldLine: null, newLine: null },
      { kind: 'context', text: 'same', oldLine: 1, newLine: 1 },
      { kind: 'remove', text: 'old-a', oldLine: 2, newLine: null },
      { kind: 'remove', text: 'old-b', oldLine: 3, newLine: null },
      { kind: 'add', text: 'new-a', oldLine: null, newLine: 2 },
    ];
    expect(buildSideBySidePairs(rows)).toEqual([
      { left: rows[0], right: rows[0] },
      { left: rows[1], right: rows[1] },
      { left: rows[2], right: rows[4] },
      { left: rows[3], right: null },
    ]);
  });
});

describe('anchor motion preference', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports reduced motion only when the media query matches', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    expect(prefersReducedMotion()).toBe(true);
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    expect(prefersReducedMotion()).toBe(false);
  });
});

describe('Settings active token and session filters', () => {
  it('drops revoked and expired tokens, and keeps the synthesized current session', () => {
    const now = 5_000;
    const tokens = [
      token({ id: 'live' }),
      token({ id: 'revoked', revoked_at: 100 }),
      token({ id: 'expired', expires_at: 5_000 }),
      token({ id: 'future', expires_at: 6_000 }),
    ];
    expect(filterActiveTokens(tokens, now).map((entry) => entry.id)).toEqual(['live', 'future']);
    expect(filterActiveTokens(null, now)).toEqual([]);

    const sessions = [
      session({ id: 'active', active: true }),
      session({ id: 'expired', active: false, expires_at: 4_000 }),
      session({ id: 'current-local', active: true, expires_at: now }),
      session({ id: 'revoked', revoked_at: 1, active: true }),
    ];
    expect(filterActiveSessions(sessions, now).map((entry) => entry.id)).toEqual(['active', 'current-local']);
    expect(filterActiveSessions(null, now)).toEqual([]);
  });
});

describe('operator console policy merge', () => {
  it('keeps newer pending optimistic intents over a late server policy response', () => {
    const server = { POLICY_PUBLIC_LINKS: true, CAP_AI_COMPLETE: false };
    const pending = new Map<string, unknown>([
      ['POLICY_PUBLIC_LINKS', false],
      ['CAP_STORAGE', true],
    ]);
    expect(mergePolicyWithPending(server, pending)).toEqual({
      POLICY_PUBLIC_LINKS: false,
      CAP_AI_COMPLETE: false,
      CAP_STORAGE: true,
    });
  });
});

describe('confirmation code requirement', () => {
  const me = (overrides: Partial<MeResponse> = {}): MeResponse => ({
    authenticated: true,
    auth_mode: 'local',
    auth_source: 'local',
    via: 'web',
    ...overrides,
  });

  it('requires the code only for cookie-less plugin identities', () => {
    expect(confirmationCodeRequired(me({ auth_source: 'plugin', via: 'plugin' }))).toBe(true);
    expect(confirmationCodeRequired(me({ auth_source: 'plugin', via: 'web' }))).toBe(true);
    expect(confirmationCodeRequired(me({ auth_source: 'local' }))).toBe(false);
    expect(confirmationCodeRequired(me({ auth_source: 'oidc' }))).toBe(false);
    expect(confirmationCodeRequired(null)).toBe(false);
  });
});

describe('history version refresh after limit update', () => {
  it('fetches versions only when the limit update truncated rows', () => {
    expect(shouldRefreshVersionsAfterLimitUpdate({ truncated_versions: [1, 2] })).toBe(true);
    expect(shouldRefreshVersionsAfterLimitUpdate({ truncated_versions: [] })).toBe(false);
  });
});

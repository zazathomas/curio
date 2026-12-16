import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type AdminUserSummary, type OffboardResult } from '../src/lib/api';
import {
  GROUP_SOURCE_FILTERS,
  GROUP_SOURCE_LABELS,
  filterGroups,
} from '../src/components/GroupsManager';
import type { GroupSummary } from '../src/lib/api';
import {
  USER_SEARCH_DEBOUNCE_MS,
  USER_SEARCH_LIMIT,
  filterExcludedUsers,
  formatUserSecondaryLabel,
  isPlausibleEmail,
} from '../src/components/UserEmailPicker';

/**
 * Operator / Settings UI helpers (web-api-and-primitives).
 *
 * The pure helpers exported by `UserEmailPicker` and the admin API client are exercised
 * directly (the client against a stubbed `fetch`). The shared primitives are DOM-bound and are
 * covered by the browser suite (`e2e/admin-groups-offboard.spec.ts`, `e2e/settings.spec.ts`).
 */

function user(overrides: Partial<AdminUserSummary> = {}): AdminUserSummary {
  return {
    id: 'user-1',
    email: 'dana@example.com',
    display_name: 'Dana Reyes',
    is_operator: false,
    aliases: ['dana.reyes@example.com'],
    created_at: 1_700_000_000_000,
    last_seen_at: null,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* UserEmailPicker helpers                                             */
/* ------------------------------------------------------------------ */

describe('filterExcludedUsers', () => {
  const users = [
    user(),
    user({ id: 'user-2', email: 'Lee@Example.com', display_name: null, aliases: ['ops@example.com'] }),
    user({ id: 'user-3', email: 'sam@example.com', display_name: 'Sam', aliases: [] }),
  ];

  it('returns every user (as a fresh array) when nothing is excluded', () => {
    const result = filterExcludedUsers(users);
    expect(result.map((entry) => entry.id)).toEqual(['user-1', 'user-2', 'user-3']);
    expect(result).not.toBe(users);
  });

  it('drops users by id and does not mutate the input', () => {
    const result = filterExcludedUsers(users, { ids: ['user-2', 'missing'] });
    expect(result.map((entry) => entry.id)).toEqual(['user-1', 'user-3']);
    expect(users).toHaveLength(3);
  });

  it('matches excluded emails case-insensitively, ignoring surrounding whitespace', () => {
    const result = filterExcludedUsers(users, { emails: [' lee@example.COM '] });
    expect(result.map((entry) => entry.id)).toEqual(['user-1', 'user-3']);
  });

  it('also hides a user whose alias address is excluded', () => {
    const result = filterExcludedUsers(users, { emails: ['OPS@example.com'] });
    expect(result.map((entry) => entry.id)).toEqual(['user-1', 'user-3']);
  });

  it('combines id and email exclusions', () => {
    const result = filterExcludedUsers(users, { ids: ['user-1'], emails: ['sam@example.com'] });
    expect(result.map((entry) => entry.id)).toEqual(['user-2']);
  });
});

describe('formatUserSecondaryLabel', () => {
  it('is empty when the account has neither a display name nor aliases', () => {
    expect(formatUserSecondaryLabel(user({ display_name: null, aliases: [] }))).toBe('');
    // A whitespace-only display name counts as absent.
    expect(formatUserSecondaryLabel(user({ display_name: '   ', aliases: [] }))).toBe('');
  });

  it('shows the display name, then aliases, joined with a middle dot', () => {
    expect(formatUserSecondaryLabel(user({ display_name: ' Dana Reyes ', aliases: ['dana.reyes@example.com'] }))).toBe(
      'Dana Reyes · dana.reyes@example.com',
    );
    expect(formatUserSecondaryLabel(user({ display_name: null, aliases: ['dana.reyes@example.com'] }))).toBe(
      'dana.reyes@example.com',
    );
  });

  it('caps the aliases and reports how many were hidden', () => {
    const aliases = ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com'];
    expect(formatUserSecondaryLabel(user({ aliases }))).toBe('Dana Reyes · a@example.com · b@example.com · +2 more');
    expect(formatUserSecondaryLabel(user({ aliases }), 3)).toBe('Dana Reyes · a@example.com · b@example.com · c@example.com · +1 more');
    expect(formatUserSecondaryLabel(user({ aliases }), 10)).toBe(
      'Dana Reyes · a@example.com · b@example.com · c@example.com · d@example.com',
    );
    // Exactly at the cap: no "+0 more" suffix.
    expect(formatUserSecondaryLabel(user({ aliases }), 2)).toBe('Dana Reyes · a@example.com · b@example.com · +2 more');
    expect(formatUserSecondaryLabel(user({ aliases: ['a@example.com', 'b@example.com'] }), 2)).toBe(
      'Dana Reyes · a@example.com · b@example.com',
    );
  });
});

describe('isPlausibleEmail', () => {
  it('accepts ordinary addresses, trimming whitespace first', () => {
    expect(isPlausibleEmail('dana@example.com')).toBe(true);
    expect(isPlausibleEmail('  dana.reyes+ops@sub.example.co  ')).toBe(true);
  });

  it('rejects empty, malformed, and multi-address input', () => {
    for (const bad of ['', '   ', 'dana', 'dana@', '@example.com', 'dana@@example.com', 'dana@example', 'dana@example.', 'dana@.com', 'dana @example.com', 'dana@example.com, lee@example.com']) {
      expect(isPlausibleEmail(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('rejects addresses longer than 254 characters', () => {
    const longLocal = 'a'.repeat(250);
    expect(isPlausibleEmail(`${longLocal}@example.com`)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Admin API client                                                    */
/* ------------------------------------------------------------------ */

type FetchCall = { url: string; method: string; body: unknown };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('admin API client', () => {
  const calls: FetchCall[] = [];
  let respond: () => Response;

  beforeEach(() => {
    calls.length = 0;
    respond = () => jsonResponse({ ok: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        });
        return respond();
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('searches the operator user directory with q and limit query params', async () => {
    respond = () => jsonResponse({ users: [user()] });
    const result = await api.adminUsers('dan', 10);
    expect(result.users[0]?.email).toBe('dana@example.com');
    expect(calls).toEqual([{ url: '/api/v1/admin/users?q=dan&limit=10', method: 'GET', body: null }]);
    await api.adminUsers();
    expect(calls[1]?.url).toBe('/api/v1/admin/users');
  });

  it('creates a local group with just a name and sends source for an OIDC group', async () => {
    respond = () => jsonResponse({ group: { id: 'g1', name: 'Platform', external_id: null, source: 'local', created_at: 1, updated_at: 2, member_count: 0 } }, 201);
    await api.createGroup('Platform');
    expect(calls[0]).toEqual({ url: '/api/v1/admin/groups', method: 'POST', body: { name: 'Platform' } });
    respond = () => jsonResponse({ group: { id: 'g2', name: 'Design', external_id: null, source: 'oidc', created_at: 1, updated_at: 2, member_count: 0 } }, 201);
    const result = await api.createGroup('Design', 'oidc');
    expect(result.group.source).toBe('oidc');
    expect(calls[1]).toEqual({ url: '/api/v1/admin/groups', method: 'POST', body: { name: 'Design', source: 'oidc' } });
  });

  it('renames a group through PATCH /api/v1/admin/groups/:id', async () => {
    respond = () => jsonResponse({ group: { id: 'g1', name: 'Platform', external_id: null, source: 'local', created_at: 1, updated_at: 2, member_count: 3 } });
    const result = await api.renameGroup('g1', 'Platform');
    expect(result.group.name).toBe('Platform');
    expect(calls[0]).toEqual({ url: '/api/v1/admin/groups/g1', method: 'PATCH', body: { name: 'Platform' } });
  });

  it('takes down an artifact, sending force_legal_hold only when asked', async () => {
    await api.takedown('quiet-harbor', 'policy violation');
    expect(calls[0]).toEqual({
      url: '/api/v1/admin/artifacts/quiet-harbor/takedown',
      method: 'POST',
      body: { reason: 'policy violation' },
    });
    await api.takedown('quiet-harbor', 'policy violation', true);
    expect(calls[1]?.body).toEqual({ reason: 'policy violation', force_legal_hold: true });
  });

  it('reports a refused takedown as an ApiError carrying the server code', async () => {
    respond = () => jsonResponse({ error: 'legal_hold', message: 'Artifact is under legal hold.' }, 409);
    await expect(api.takedown('held', 'reason')).rejects.toMatchObject({
      name: 'ApiError',
      status: 409,
      code: 'legal_hold',
      message: 'Artifact is under legal hold.',
    });
  });

  it('adds a group member and returns the member row with the already_member flag', async () => {
    respond = () => jsonResponse({ member: { user_id: 'u1', email: 'dana@example.com', added_at: 5 }, already_member: true }, 201);
    const result = await api.addGroupMember('g1', 'dana@example.com');
    expect(result).toEqual({ member: { user_id: 'u1', email: 'dana@example.com', added_at: 5 }, already_member: true });
    expect(calls[0]).toEqual({ url: '/api/v1/admin/groups/g1/members', method: 'POST', body: { email: 'dana@example.com' } });
  });

  describe('offboard', () => {
    const offboarded: OffboardResult = {
      userId: 'u1',
      sessionsRevoked: 2,
      tokensRevoked: 1,
      invitesExpired: 0,
      groupsRemoved: 3,
      groupStreamsRevoked: 1,
      artifactsTransferred: 4,
      artifactsDeleted: 0,
      artifactsHeld: 1,
      ownedArtifactSlugs: ['a', 'b'],
      heldArtifactSlugs: ['b'],
    };

    it('keeps the original string form working (the string is the transfer-to user)', async () => {
      respond = () => jsonResponse(offboarded);
      const result = await api.offboard('user-1', 'user-2');
      expect(result).toEqual(offboarded);
      expect(calls[0]).toEqual({
        url: '/api/v1/admin/users/user-1/offboard',
        method: 'POST',
        body: { transfer_to: 'user-2' },
      });
    });

    it('sends no transfer fields when neither owner option is given', async () => {
      await api.offboard('dana@example.com');
      expect(calls[0]).toEqual({ url: '/api/v1/admin/users/dana%40example.com/offboard', method: 'POST', body: {} });
    });

    it('sends the transfer-to email, legal-hold override, and reason from the options object', async () => {
      await api.offboard('user-1', {
        transferToEmail: 'Lee@Example.com',
        forceLegalHold: true,
        reason: 'left the company',
      });
      expect(calls[0]?.body).toEqual({
        transfer_to_email: 'Lee@Example.com',
        force_legal_hold: true,
        reason: 'left the company',
      });
    });

    it('sends both owner forms when both are supplied (the server decides which applies)', async () => {
      await api.offboard('user-1', { transferTo: 'user-2', transferToEmail: 'lee@example.com' });
      expect(calls[0]?.body).toEqual({ transfer_to: 'user-2', transfer_to_email: 'lee@example.com' });
    });

    it('surfaces the operator self-offboarding refusal as an ApiError', async () => {
      respond = () => jsonResponse({ error: 'cannot_offboard_self', message: 'Operators cannot offboard their own account.' }, 400);
      await expect(api.offboard('self')).rejects.toMatchObject({
        name: 'ApiError',
        status: 400,
        code: 'cannot_offboard_self',
      });
    });
  });
});

describe('group source helpers', () => {
  function group(name: string, source: GroupSummary['source']): GroupSummary {
    return { id: `id-${name}`, name, external_id: null, source, created_at: 1, updated_at: 1, member_count: 0 };
  }

  it('labels and filters OIDC groups alongside the other sources', () => {
    expect(GROUP_SOURCE_LABELS.oidc).toBe('OIDC');
    expect(GROUP_SOURCE_FILTERS).toContainEqual({ id: 'oidc', label: 'OIDC' });
    const groups = [group('Engineering', 'oidc'), group('Platform', 'local'), group('Design', 'scim')];
    expect(filterGroups(groups, '', 'oidc').map((entry) => entry.name)).toEqual(['Engineering']);
    expect(filterGroups(groups, 'oidc', 'all').map((entry) => entry.name)).toEqual(['Engineering']);
  });
});

describe('UserEmailPicker search constants', () => {
  it('debounces directory searches by ~180ms and caps them at 10 suggestions', () => {
    expect(USER_SEARCH_DEBOUNCE_MS).toBe(180);
    expect(USER_SEARCH_LIMIT).toBe(10);
  });
});

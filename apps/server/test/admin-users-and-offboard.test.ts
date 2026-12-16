/**
 * Operator user search, email-aware offboarding with group cleanup, and duplicate-aware
 * group member add.
 *
 *  - `GET /api/v1/admin/users` is operator-only (role ∩ scope) and matches email, display
 *    name, and verified aliases with escaped LIKE wildcards on the running dialect.
 *  - `POST /api/v1/admin/users/:id/offboard` takes a user id, primary email, or verified
 *    alias for the target and the transfer owner, refuses self-offboarding through any of
 *    them, and drops every group membership.
 *  - `POST /api/v1/admin/groups/:id/members` reports `already_member` and never writes a
 *    second `group.member_added` audit row for a user who is already in the group.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, mintToken, signIn, webRequest, type Session } from './support.js';
import type { User } from '../src/db/types.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

const OPERATOR = 'ops@example.com';

/** Insert an account directly so display names and wildcard-laden addresses are fully controlled. */
async function seedUser(
  h: Harness,
  email: string,
  options: { displayName?: string | null; aliases?: string[] } = {},
): Promise<User> {
  const user: User = {
    id: crypto.randomUUID(),
    email,
    displayName: options.displayName ?? null,
    createdAt: Date.now(),
    lastSeenAt: null,
    isOperator: false,
    commentNotifications: false,
    deactivatedAt: null,
  };
  await h.repo.insertUser(user);
  for (const alias of options.aliases ?? []) {
    await h.repo.insertAlias({ email: alias, userId: user.id, verifiedAt: Date.now() });
  }
  return user;
}

async function createGroup(h: Harness, ops: Session, name: string): Promise<string> {
  const created = await webRequest(h, ops, '/api/v1/admin/groups', { method: 'POST', body: { name } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return (created.body as { group: { id: string } }).group.id;
}

async function offboard(
  h: Harness,
  ops: Session,
  target: string,
  body: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await webRequest(h, ops, `/api/v1/admin/users/${target}/offboard`, { method: 'POST', body });
  return { status: res.status, body: res.body as Record<string, unknown> };
}

async function search(
  h: Harness,
  session: Session | null,
  query: string,
): Promise<{ status: number; body: { users?: Record<string, unknown>[]; error?: string; message?: string } }> {
  const res = session
    ? await webRequest(h, session, `/api/v1/admin/users?${query}`)
    : await jsonRequest(h.app, `/api/v1/admin/users?${query}`);
  return { status: res.status, body: res.body as Record<string, unknown> as never };
}

const emails = (body: { users?: Record<string, unknown>[] }): string[] =>
  (body.users ?? []).map((user) => String(user.email));

describe('GET /api/v1/admin/users — operator guards', () => {
  it('is closed to anonymous visitors, non-operators, and operator tokens without the admin scope', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    const ops = await signIn(harness, OPERATOR);
    const member = await signIn(harness, 'member@example.com');
    await seedUser(harness, 'searchable@example.com');

    expect((await search(harness, null, 'q=searchable')).status).toBe(403);
    // Auth runs before query schema validation, so non-operators cannot probe parameter rules.
    expect((await search(harness, null, 'limit=999')).status).toBe(403);
    const denied = await search(harness, member, 'q=searchable');
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('access_denied');
    expect((await search(harness, member, 'limit=999')).status).toBe(403);

    // Role ∩ scope: an operator's ordinary agent token still lacks `admin`.
    const plainToken = await mintToken(harness, ops.userId, ['curio:read']);
    const missingScope = await agentRequest(harness, plainToken, '/api/v1/admin/users?q=searchable');
    expect(missingScope.status).toBe(403);
    expect(missingScope.body).toMatchObject({ error: 'missing_scope', required_scope: 'admin' });

    const deniedToken = await mintToken(harness, member.userId, ['admin']);
    expect((await agentRequest(harness, deniedToken, '/api/v1/admin/users?q=searchable')).status).toBe(403);

    const adminToken = await mintToken(harness, ops.userId, ['admin']);
    const allowed = await agentRequest(harness, adminToken, '/api/v1/admin/users?q=searchable');
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect(emails(allowed.body as never)).toEqual(['searchable@example.com']);
  });

  it('validates q and limit, and rejects unknown parameters', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    const ops = await signIn(harness, OPERATOR);
    for (const query of [
      `q=${'a'.repeat(201)}`,
      'limit=0',
      'limit=51',
      'limit=abc',
      'limit=1.5',
      'foo=1',
    ]) {
      const res = await search(harness, ops, query);
      expect(res.status, query).toBe(400);
      expect(res.body.error, query).toBe('invalid_request');
    }
    // Defaults: no parameters at all lists users, one page at a time.
    expect((await search(harness, ops, '')).status).toBe(200);
  });
});

describe('GET /api/v1/admin/users — matching, ranking, and escaping', () => {
  async function seed(h: Harness): Promise<void> {
    await seedUser(h, 'alice@example.com', { displayName: 'Alice Anderson' });
    // Seeded addresses differ at the letter level (never only in punctuation), so the expected
    // order holds under both SQLite's binary and Postgres's linguistic collation.
    await seedUser(h, 'alicia@example.com');
    await seedUser(h, 'bob@example.com', { displayName: 'Alice Bob' });
    await seedUser(h, 'chris@example.com', { aliases: ['alice.contractor@corp.example'] });
    await seedUser(h, 'dana@example.com', { displayName: 'Dana', aliases: ['dana@partner.example'] });
    await seedUser(h, 'wild%card@example.com', { displayName: 'Wild Percent' });
    await seedUser(h, 'under_score@example.com');
    await seedUser(h, 'back\\slash@example.com');
    // A display name equal to someone else's address: an "other" match for the same query.
    await seedUser(h, 'zed@example.com', { displayName: 'alice@example.com' });
  }

  it('ranks exact email first, then email prefix, then display-name and alias matches by email', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    await seed(harness);
    const ops = await signIn(harness, OPERATOR);

    // Prefix hits (rank 1) come first, sorted by email; display-name and alias hits (rank 2)
    // follow them, also by email.
    expect(emails((await search(harness, ops, 'q=ali')).body)).toEqual([
      'alice@example.com',
      'alicia@example.com',
      'bob@example.com',
      'chris@example.com',
      'zed@example.com',
    ]);
    // A full address is an exact hit (rank 0) and outranks the display-name match.
    expect(emails((await search(harness, ops, 'q=ALICE@Example.com')).body)).toEqual([
      'alice@example.com',
      'zed@example.com',
    ]);
    expect(emails((await search(harness, ops, 'q=Anderson')).body)).toEqual(['alice@example.com']);
    expect(emails((await search(harness, ops, 'q=nobody')).body)).toEqual([]);

    const byAlias = (await search(harness, ops, 'q=alice.contractor')).body;
    expect(emails(byAlias)).toEqual(['chris@example.com']);
    expect(byAlias.users?.[0]).toMatchObject({
      email: 'chris@example.com',
      aliases: ['alice.contractor@corp.example'],
      display_name: null,
      is_operator: false,
    });

    // The page is bounded by `limit` after ranking, and the operator flag follows the account.
    expect(emails((await search(harness, ops, 'q=ali&limit=2')).body)).toEqual([
      'alice@example.com',
      'alicia@example.com',
    ]);
    const operatorRow = (await search(harness, ops, `q=${OPERATOR}`)).body.users?.[0];
    expect(operatorRow).toMatchObject({ email: OPERATOR, is_operator: true, aliases: [] });
    expect(Object.keys(operatorRow!).sort()).toEqual([
      'aliases',
      'created_at',
      'display_name',
      'email',
      'id',
      'is_operator',
      'last_seen_at',
    ]);
  });

  it('treats %, _ and backslash as literal characters instead of LIKE wildcards', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    await seed(harness);
    const ops = await signIn(harness, OPERATOR);

    // An unescaped `%` would match every account; `_` would match every one with an `o` plus
    // any character after it, and a dangling backslash would break the pattern.
    expect(emails((await search(harness, ops, 'q=%25')).body)).toEqual(['wild%card@example.com']);
    expect(emails((await search(harness, ops, 'q=_')).body)).toEqual(['under_score@example.com']);
    expect(emails((await search(harness, ops, 'q=%5C')).body)).toEqual(['back\\slash@example.com']);
    expect(emails((await search(harness, ops, 'q=wild%25card')).body)).toEqual(['wild%card@example.com']);
    expect(emails((await search(harness, ops, 'q=under_score')).body)).toEqual(['under_score@example.com']);
  });

  it('lists users by email when q is empty, honouring limit', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    await seed(harness);
    const ops = await signIn(harness, OPERATOR);
    const expected = (await harness.repo.listUsers(null))
      .map((user) => user.email)
      .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0));

    expect(emails((await search(harness, ops, 'q=')).body)).toEqual(expected);
    expect(emails((await search(harness, ops, 'q=&limit=3')).body)).toEqual(expected.slice(0, 3));
    expect(emails((await search(harness, ops, `q=${'   '}&limit=4`)).body)).toEqual(expected.slice(0, 4));
  });
});

describe('POST /api/v1/admin/users/:id/offboard — email targets, transfer owners, and group cleanup', () => {
  it('offboards by email, transfers to an owner picked by alias, drops group memberships, and audits it', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    const ops = await signIn(harness, OPERATOR);
    const owner = await signIn(harness, 'team-owner@example.com');
    const successor = await signIn(harness, 'successor@example.com');
    await harness.repo.insertAlias({ email: 'successor.alt@example.com', userId: successor.userId, verifiedAt: Date.now() });
    const leaver = await signIn(harness, 'leaver@example.com');
    await harness.repo.insertAlias({ email: 'leaver.alias@example.com', userId: leaver.userId, verifiedAt: Date.now() });

    const own = await createArtifact(harness, leaver, { title: 'Leaver owns this' });
    const teamDoc = await createArtifact(harness, owner, { title: 'Team doc' });
    const groupId = await createGroup(harness, ops, 'eng');
    const added = await webRequest(harness, ops, `/api/v1/admin/groups/${groupId}/members`, {
      method: 'POST',
      body: { email: 'leaver@example.com' },
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const shared = await webRequest(harness, owner, `/api/v1/artifacts/${teamDoc.slug}/share`, {
      method: 'POST',
      body: { emails: [], groups: ['eng'], role: 'viewer' },
    });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    expect((await webRequest(harness, leaver, `/api/v1/artifacts/${teamDoc.slug}`)).status).toBe(200);

    const result = await offboard(harness, ops, 'leaver@example.com', {
      transfer_to_email: 'successor.alt@example.com',
      reason: 'left the company',
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({
      userId: leaver.userId,
      artifactsTransferred: 1,
      artifactsDeleted: 0,
      groupsRemoved: 1,
    });
    expect(result.body.groupStreamsRevoked as number).toBeGreaterThanOrEqual(1);
    expect(result.body.sessionsRevoked as number).toBeGreaterThanOrEqual(1);

    expect((await harness.repo.findArtifactBySlug(own.slug))?.ownerId).toBe(successor.userId);
    expect(await harness.repo.listGroupMembers(groupId)).toEqual([]);
    expect(await harness.repo.listGroupsForUser(leaver.userId)).toEqual([]);
    expect(await harness.repo.listGroupsForUser(successor.userId)).toEqual([]);

    // The offboarded session is gone and the group grant no longer resolves for them.
    const me = await jsonRequest(harness.app, '/api/v1/me', { headers: { cookie: `curio_session=${leaver.cookie}` } });
    expect(me.body).toMatchObject({ authenticated: false });
    const teamAfter = await webRequest(harness, leaver, `/api/v1/artifacts/${teamDoc.slug}`);
    expect(teamAfter.status).toBe(403);

    const summary = (await harness.repo.listAudit({ action: 'admin.user_offboarded', limit: 50 })).find(
      (entry) => entry.targetEmail === 'leaver@example.com',
    );
    expect(summary?.details).toMatchObject({
      groups_removed: 1,
      artifacts_transferred: 1,
      reason: 'left the company',
    });
    expect(summary?.details?.group_streams_revoked as number).toBeGreaterThanOrEqual(1);
    const transfers = await harness.repo.listAudit({ artifactId: own.id, action: 'admin.artifact_transferred' });
    expect(transfers[0]?.details).toMatchObject({ reason: 'offboarding', to: successor.userId });
    expect(await harness.repo.listAudit({ action: 'group.memberships_cleared' })).toHaveLength(1);
  });

  it('accepts a percent-encoded email, a verified alias, or a user id, and transfer_to by id', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    const ops = await signIn(harness, OPERATOR);
    const successor = await signIn(harness, 'successor2@example.com');

    const byEmail = await signIn(harness, 'leaver-two@example.com');
    const twoDoc = await createArtifact(harness, byEmail);
    const encoded = await offboard(harness, ops, encodeURIComponent(byEmail.email), {
      transfer_to_email: 'SUCCESSOR2@example.com',
    });
    expect(encoded.status, JSON.stringify(encoded.body)).toBe(200);
    expect(encoded.body).toMatchObject({ userId: byEmail.userId, artifactsTransferred: 1 });
    expect((await harness.repo.findArtifactBySlug(twoDoc.slug))?.ownerId).toBe(successor.userId);

    const byAlias = await signIn(harness, 'leaver-three@example.com');
    await harness.repo.insertAlias({ email: 'l3.contractor@example.com', userId: byAlias.userId, verifiedAt: Date.now() });
    const viaAlias = await offboard(harness, ops, 'l3.contractor@example.com');
    expect(viaAlias.status, JSON.stringify(viaAlias.body)).toBe(200);
    expect(viaAlias.body).toMatchObject({ userId: byAlias.userId, groupsRemoved: 0, groupStreamsRevoked: 0 });

    const byId = await signIn(harness, 'leaver-four@example.com');
    const fourDoc = await createArtifact(harness, byId);
    const viaId = await offboard(harness, ops, byId.userId, { transfer_to: successor.userId });
    expect(viaId.status, JSON.stringify(viaId.body)).toBe(200);
    expect(viaId.body).toMatchObject({ userId: byId.userId, artifactsTransferred: 1 });
    expect((await harness.repo.findArtifactBySlug(fourDoc.slug))?.ownerId).toBe(successor.userId);
  });

  it('refuses self-offboarding by id, primary email, or alias and leaves the operator untouched', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    const ops = await signIn(harness, OPERATOR);
    await harness.repo.insertAlias({ email: 'ops.alias@example.com', userId: ops.userId, verifiedAt: Date.now() });
    const artifact = await createArtifact(harness, ops, { title: 'Operator artifact' });

    for (const target of [ops.userId, OPERATOR, 'ops.alias@example.com', encodeURIComponent(OPERATOR)]) {
      const res = await offboard(harness, ops, target);
      expect(res.status, target).toBe(400);
      expect(res.body.error, target).toBe('cannot_offboard_self');
    }
    // Nothing was revoked, transferred, or deleted.
    expect((await webRequest(harness, ops, `/api/v1/artifacts/${artifact.slug}`)).status).toBe(200);
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.ownerId).toBe(ops.userId);
    expect(await harness.repo.listAudit({ action: 'admin.user_offboarded' })).toEqual([]);
  });

  it('rejects a transfer to the user being offboarded, an unknown owner, and both owner fields at once', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    const ops = await signIn(harness, OPERATOR);
    const leaver = await signIn(harness, 'guarded@example.com');
    await harness.repo.insertAlias({ email: 'guarded.alt@example.com', userId: leaver.userId, verifiedAt: Date.now() });
    const artifact = await createArtifact(harness, leaver);
    const h = harness;
    const intact = async (): Promise<void> => {
      const me = await jsonRequest(h.app, '/api/v1/me', { headers: { cookie: `curio_session=${leaver.cookie}` } });
      expect(me.body).toMatchObject({ authenticated: true });
      expect((await h.repo.findArtifactBySlug(artifact.slug))?.ownerId).toBe(leaver.userId);
      expect(await h.repo.listAudit({ action: 'admin.user_offboarded' })).toEqual([]);
    };

    for (const body of [
      { transfer_to_email: 'guarded@example.com' },
      { transfer_to_email: 'guarded.alt@example.com' },
      { transfer_to: leaver.userId },
    ]) {
      const res = await offboard(harness, ops, leaver.userId, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error, JSON.stringify(body)).toBe('invalid_request');
      expect(res.body.message).toBe('Cannot transfer artifacts to the user being offboarded.');
    }

    const unknownOwner = await offboard(harness, ops, leaver.userId, { transfer_to_email: 'ghost@example.com' });
    expect(unknownOwner.status).toBe(400);
    expect(unknownOwner.body).toMatchObject({ error: 'invalid_request', message: 'Transfer target user not found.' });

    const both = await offboard(harness, ops, leaver.userId, {
      transfer_to: ops.userId,
      transfer_to_email: OPERATOR,
    });
    expect(both.status).toBe(400);
    await intact();

    const unknownTarget = await offboard(harness, ops, 'ghost@example.com');
    expect(unknownTarget.status).toBe(404);
    expect(unknownTarget.body).toMatchObject({ error: 'not_found', message: 'User not found.' });
    expect((await offboard(harness, ops, crypto.randomUUID())).status).toBe(404);
    expect((await offboard(harness, ops, 'not-an-email-or-id')).status).toBe(404);
  });

  it('is closed to non-operators and to operator tokens without the admin scope', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    const ops = await signIn(harness, OPERATOR);
    const member = await signIn(harness, 'bystander@example.com');
    const leaver = await signIn(harness, 'protected@example.com');
    const artifact = await createArtifact(harness, leaver);

    expect((await offboard(harness, member, leaver.userId)).status).toBe(403);
    const plainToken = await mintToken(harness, ops.userId, ['curio:write']);
    const denied = await agentRequest(harness, plainToken, `/api/v1/admin/users/${leaver.userId}/offboard`, {
      method: 'POST',
      body: {},
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: 'missing_scope' });

    const me = await jsonRequest(harness.app, '/api/v1/me', { headers: { cookie: `curio_session=${leaver.cookie}` } });
    expect(me.body).toMatchObject({ authenticated: true });
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.ownerId).toBe(leaver.userId);

    const adminToken = await mintToken(harness, ops.userId, ['admin']);
    const allowed = await agentRequest(harness, adminToken, `/api/v1/admin/users/protected@example.com/offboard`, {
      method: 'POST',
      body: { transfer_to_email: OPERATOR },
    });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect(allowed.body).toMatchObject({ userId: leaver.userId, artifactsTransferred: 1 });
    expect((await harness.repo.findArtifactBySlug(artifact.slug))?.ownerId).toBe(ops.userId);
  });
});

describe('POST /api/v1/admin/groups/:id/members — duplicate-aware adds', () => {
  it('reports already_member, keeps the original added_at, and audits each membership once', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    const ops = await signIn(harness, OPERATOR);
    const groupId = await createGroup(harness, ops, 'team');
    const erin = await signIn(harness, 'erin@example.com');

    const first = await webRequest(harness, ops, `/api/v1/admin/groups/${groupId}/members`, {
      method: 'POST',
      body: { email: 'erin@example.com' },
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({
      member: { user_id: erin.userId, email: 'erin@example.com', added_at: expect.any(Number) },
      already_member: false,
    });
    const addedAt = (first.body as { member: { added_at: number } }).member.added_at;

    // Same account through a differently-cased address: a no-op, not a second membership.
    const again = await webRequest(harness, ops, `/api/v1/admin/groups/${groupId}/members`, {
      method: 'POST',
      body: { email: 'ERIN@Example.com' },
    });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body).toMatchObject({
      member: { user_id: erin.userId, email: 'erin@example.com', added_at: addedAt },
      already_member: true,
    });
    expect(await harness.repo.listGroupMembers(groupId)).toEqual([
      { groupId, userId: erin.userId, addedAt },
    ]);
    expect(await harness.repo.listAudit({ action: 'group.member_added' })).toHaveLength(1);
    expect((await harness.repo.findGroupMember(groupId, erin.userId))?.addedAt).toBe(addedAt);

    // An alias and the primary address name the same account.
    const frank = await signIn(harness, 'frank@example.com');
    await harness.repo.insertAlias({ email: 'frank.alt@example.com', userId: frank.userId, verifiedAt: Date.now() });
    const byAlias = await webRequest(harness, ops, `/api/v1/admin/groups/${groupId}/members`, {
      method: 'POST',
      body: { email: 'frank.alt@example.com' },
    });
    expect(byAlias.body).toMatchObject({ already_member: false, member: { user_id: frank.userId, email: 'frank@example.com' } });
    const byPrimary = await webRequest(harness, ops, `/api/v1/admin/groups/${groupId}/members`, {
      method: 'POST',
      body: { email: 'frank@example.com' },
    });
    expect(byPrimary.body).toMatchObject({ already_member: true, member: { user_id: frank.userId } });
    expect(await harness.repo.listAudit({ action: 'group.member_added' })).toHaveLength(2);
    expect((await harness.repo.listGroupMembers(groupId)).map((member) => member.userId).sort()).toEqual(
      [erin.userId, frank.userId].sort(),
    );
  });

  it('keeps 404 for unknown users and groups, and stays operator-only', async () => {
    harness = await createHarness({ env: { OPERATOR_EMAILS: OPERATOR } });
    const ops = await signIn(harness, OPERATOR);
    const member = await signIn(harness, 'member@example.com');
    const groupId = await createGroup(harness, ops, 'sre');

    const unknown = await webRequest(harness, ops, `/api/v1/admin/groups/${groupId}/members`, {
      method: 'POST',
      body: { email: 'nobody@example.com' },
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ error: 'not_found', message: 'User not found.' });
    expect((await webRequest(harness, ops, `/api/v1/admin/groups/${crypto.randomUUID()}/members`, {
      method: 'POST',
      body: { email: 'member@example.com' },
    })).status).toBe(404);

    const denied = await webRequest(harness, member, `/api/v1/admin/groups/${groupId}/members`, {
      method: 'POST',
      body: { email: 'member@example.com' },
    });
    expect(denied.status).toBe(403);
    expect(await harness.repo.listGroupMembers(groupId)).toEqual([]);
  });

  it('addGroupMember reports whether a row was inserted', async () => {
    harness = await createHarness();
    const user = await signIn(harness, 'repo@example.com');
    const groupId = crypto.randomUUID();
    await harness.repo.insertGroup({
      id: groupId,
      name: 'repo-group',
      externalId: null,
      source: 'local',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const membership = { groupId, userId: user.userId, addedAt: Date.now() };
    expect(await harness.repo.addGroupMember(membership)).toBe(true);
    expect(await harness.repo.addGroupMember({ ...membership, addedAt: Date.now() + 1 })).toBe(false);
    expect(await harness.repo.removeGroupMember(groupId, user.userId)).toBe(true);
    expect(await harness.repo.addGroupMember(membership)).toBe(true);
  });
});

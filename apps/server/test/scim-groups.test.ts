/**
 * SCIM 2.0 `PATCH /Groups` member errors (RFC 7644 §3.5.2).
 *
 * A malformed or unknown member must come back as a SCIM Error (`invalidValue`, 400) that
 * names the offending value — never an unhandled 500 or a plain REST error body — and the
 * group must be left untouched, including by the operations that preceded it in the request.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { hashToken } from '../src/services/crypto.js';
import type { ScimToken } from '../src/db/types.js';

const SCIM_ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const SCIM_PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const SCIM_TOKEN = 'scim_test_token_for_group_patch_errors_0123456789';

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function mintScimToken(h: Harness): Promise<string> {
  const record: ScimToken = {
    id: crypto.randomUUID(),
    name: 'idp',
    prefix: SCIM_TOKEN.slice(0, 12),
    tokenHash: hashToken(SCIM_TOKEN),
    createdBy: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    revokedAt: null,
  };
  await h.repo.insertScimToken(record);
  return SCIM_TOKEN;
}

type ScimResponse = { status: number; body: Record<string, unknown>; text: string };

function scimRequest(
  h: Harness,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<ScimResponse> {
  return jsonRequest(h.app, path, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${SCIM_TOKEN}` },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  }) as Promise<ScimResponse>;
}

function patchGroup(h: Harness, groupId: string, Operations: unknown[]): Promise<ScimResponse> {
  return scimRequest(h, `/scim/v2/Groups/${groupId}`, { method: 'PATCH', body: { schemas: [SCIM_PATCH_OP], Operations } });
}

async function provisionUser(h: Harness, email: string): Promise<string> {
  const created = await scimRequest(h, '/scim/v2/Users', { method: 'POST', body: { userName: email } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return (created.body as { id: string }).id;
}

/** Create a group with the given emails as members, the way an IdP would. */
async function seedGroup(h: Harness, memberEmails: string[]): Promise<{ groupId: string; userIds: string[] }> {
  const userIds: string[] = [];
  for (const email of memberEmails) userIds.push(await provisionUser(h, email));
  const group = await scimRequest(h, '/scim/v2/Groups', {
    method: 'POST',
    body: { displayName: 'Platform', members: userIds.map((value) => ({ value })) },
  });
  expect(group.status, JSON.stringify(group.body)).toBe(201);
  return { groupId: (group.body as { id: string }).id, userIds };
}

async function groupDetail(h: Harness, groupId: string): Promise<{ displayName: string; memberIds: string[] }> {
  const detail = await scimRequest(h, `/scim/v2/Groups/${groupId}`);
  expect(detail.status, JSON.stringify(detail.body)).toBe(200);
  const body = detail.body as { displayName: string; members: { value: string }[] };
  return { displayName: body.displayName, memberIds: body.members.map((member) => member.value) };
}

function expectScimInvalidValue(response: ScimResponse, detailPattern: RegExp, context: string): void {
  expect(response.status, `${context}: ${response.text}`).toBe(400);
  expect(response.body.schemas, context).toEqual([SCIM_ERROR]);
  expect(response.body.scimType, context).toBe('invalidValue');
  expect(response.body.status, context).toBe('400');
  expect(response.body.detail, context).toMatch(detailPattern);
  expect(response.body, context).not.toHaveProperty('error');
}

describe('SCIM PATCH /Groups member errors (RFC 7644 §3.5.2)', () => {
  it('returns invalidValue for a malformed member instead of an unhandled 500', async () => {
    harness = await createHarness();
    await mintScimToken(harness);
    const { groupId, userIds } = await seedGroup(harness, ['ivy@example.com']);

    const malformed: { label: string; value: unknown }[] = [
      { label: 'empty value', value: [{ value: '' }] },
      { label: 'non-string value', value: [{ value: 42 }] },
      { label: 'missing value', value: [{ display: 'Ivy' }] },
      { label: 'bare string entry', value: ['ivy@example.com'] },
      { label: 'non-array value', value: 'ivy@example.com' },
    ];
    for (const entry of malformed) {
      for (const op of ['add', 'replace', 'remove']) {
        const context = `${entry.label} / ${op}`;
        const response = await patchGroup(harness, groupId, [{ op, path: 'members', value: entry.value }]);
        expectScimInvalidValue(response, /member/i, context);
      }
    }
    // A malformed `replace` must not strip the existing roster on its way to failing.
    expect(await groupDetail(harness, groupId)).toEqual({ displayName: 'Platform', memberIds: userIds });
  });

  it('returns invalidValue naming a member that does not exist and leaves the group untouched', async () => {
    harness = await createHarness();
    await mintScimToken(harness);
    const { groupId, userIds } = await seedGroup(harness, ['ivy@example.com']);

    const add = await patchGroup(harness, groupId, [{ op: 'add', path: 'members', value: [{ value: 'ghost' }] }]);
    expectScimInvalidValue(add, /"ghost" does not exist/, 'add');

    const replace = await patchGroup(harness, groupId, [
      { op: 'replace', path: 'members', value: [{ value: userIds[0] }, { value: 'ghost' }] },
    ]);
    expectScimInvalidValue(replace, /"ghost" does not exist/, 'replace');
    expect((await groupDetail(harness, groupId)).memberIds).toEqual(userIds);

    const remove = await patchGroup(harness, groupId, [{ op: 'remove', path: 'members', value: [{ value: 'ghost' }] }]);
    expectScimInvalidValue(remove, /"ghost" does not exist/, 'remove');
    expect((await groupDetail(harness, groupId)).memberIds).toEqual(userIds);

    // Operations earlier in the same request are not applied either: nothing is half-patched.
    const batched = await patchGroup(harness, groupId, [
      { op: 'replace', path: 'displayName', value: 'Platform Eng' },
      { op: 'remove', path: 'members', value: [{ value: userIds[0] }] },
      { op: 'add', path: 'members', value: [{ value: 'ghost' }] },
    ]);
    expectScimInvalidValue(batched, /"ghost" does not exist/, 'batched');
    expect(await groupDetail(harness, groupId)).toEqual({ displayName: 'Platform', memberIds: userIds });
  });

  it('still applies valid member operations in order', async () => {
    harness = await createHarness();
    await mintScimToken(harness);
    const { groupId, userIds } = await seedGroup(harness, ['ivy@example.com']);
    const kitId = await provisionUser(harness, 'kit@example.com');

    const patched = await patchGroup(harness, groupId, [
      { op: 'replace', path: 'displayName', value: 'Platform Eng' },
      { op: 'add', path: 'members', value: [{ value: kitId }] },
      { op: 'remove', path: 'members', value: [{ value: userIds[0] }] },
      { op: 'add', path: 'members', value: [{ value: kitId }] },
    ]);
    expect(patched.status, patched.text).toBe(200);
    expect((patched.body as { displayName: string }).displayName).toBe('Platform Eng');
    expect(((patched.body as { members: { value: string }[] }).members).map((member) => member.value)).toEqual([kitId]);
  });
});

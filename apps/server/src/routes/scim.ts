/**
 * SCIM 2.0 provisioning (RFC 7643/7644 core schemas) — AC-7.
 *
 * Bearer-token authenticated (`scim_tokens`, SHA-256 at rest). Users map to Curio accounts
 * by normalized email; groups become `groups` rows with `source: "scim"` and members are
 * `group_members` rows, so membership changes take effect on the next request and drop live
 * streams immediately. Deactivating a user runs the offboarding revocation path.
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { Actor, AppEnv } from '../context.js';
import type { AdminService } from '../services/admin.js';
import type { AuthService } from '../services/auth.js';
import type { GroupService } from '../services/groups.js';
import type { Repo } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { hashToken } from '../services/crypto.js';
import { recordAudit } from '../services/audit.js';

export interface ScimDeps {
  repo: Repo;
  auth: AuthService;
  admin: AdminService;
  groups: GroupService;
  logger: Logger;
  /** BASE_URL, used for absolute SCIM `meta.location` values. */
  baseUrl: string;
}

const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const SCIM_GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const SCIM_LIST_RESPONSE = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const SCIM_ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const SCIM_PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

/** RFC 7644 §4 / ServiceProviderConfig `filter.maxResults`: the largest page a client may request. */
const SCIM_MAX_RESULTS = 200;

const scimUserInputSchema = z
  .object({
    schemas: z.array(z.string()).optional(),
    externalId: z.string().trim().max(200).optional(),
    userName: z.string().trim().email().optional(),
    displayName: z.string().trim().max(200).optional(),
    name: z.object({ formatted: z.string().trim().max(200).optional() }).partial().optional(),
    emails: z.array(z.object({ value: z.string().trim(), primary: z.boolean().optional() }).passthrough()).optional(),
    active: z.boolean().optional(),
  })
  .passthrough();

const scimMemberSchema = z.object({ value: z.string().trim().min(1), display: z.string().optional() }).passthrough();

const scimGroupInputSchema = z
  .object({
    schemas: z.array(z.string()).optional(),
    externalId: z.string().trim().max(200).optional(),
    displayName: z.string().trim().min(1).max(64),
    members: z.array(scimMemberSchema).optional(),
  })
  .passthrough();

const scimPatchOperationSchema = z
  .object({
    op: z.enum(['add', 'replace', 'remove']),
    path: z.string().optional(),
    value: z.unknown().optional(),
  })
  .passthrough();

type ScimPatchOperation = z.infer<typeof scimPatchOperationSchema>;

const scimPatchSchema = z
  .object({
    schemas: z.array(z.string()).optional(),
    Operations: z.array(scimPatchOperationSchema).optional(),
    operations: z.array(scimPatchOperationSchema).optional(),
  })
  .passthrough();

function scimError(c: Context<AppEnv>, status: 400 | 401 | 403 | 404 | 409, detail: string, scimType?: string): Response {
  return c.json(
    { schemas: [SCIM_ERROR], detail, status: String(status), ...(scimType ? { scimType } : {}) },
    status as 400,
  );
}

/** `active` mirrors the durable deactivation flag, so an IdP sees the state it requested. */
function userResource(
  user: { id: string; email: string; displayName: string | null; deactivatedAt: number | null },
  baseUrl: string,
): Record<string, unknown> {
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: user.id,
    externalId: user.id,
    userName: user.email,
    name: { formatted: user.displayName ?? user.email },
    displayName: user.displayName ?? user.email,
    emails: [{ value: user.email, primary: true }],
    active: user.deactivatedAt === null,
    meta: { resourceType: 'User', location: `${baseUrl}/scim/v2/Users/${user.id}` },
  };
}

/**
 * Parse the one filter form SCIM clients actually send: `attributeName eq "value"`.
 *
 * An absent parameter yields no filter. A present parameter that is empty, malformed, uses
 * another operator (`co`, `sw`, `or`, `and`, ...) or names an attribute outside `allowed`
 * is rejected so callers fail closed with `invalidFilter` instead of listing everything.
 * `\"` and `\\` inside the value are unescaped.
 */
export function parseScimFilter(raw: string | null | undefined, allowed: readonly string[]): ScimFilterParse {
  if (raw === null || raw === undefined) return { ok: true, filter: null };
  const [, name = '', value = ''] = SCIM_FILTER_PATTERN.exec(raw) ?? [];
  if (!name) {
    return { ok: false, detail: 'Only filters of the form attributeName eq "value" are supported.' };
  }
  const attribute = name.toLowerCase();
  if (!allowed.includes(attribute)) {
    return {
      ok: false,
      detail: `Filtering by "${name}" is not supported here; use one of: ${allowed.join(', ')}.`,
    };
  }
  return { ok: true, filter: { attribute, value: value.replace(/\\(["\\])/g, '$1') } };
}

/** Attributes each resource type may be filtered on; anything else is `invalidFilter`. */
const SCIM_USER_FILTER_ATTRIBUTES: readonly string[] = ['username', 'externalid'];
const SCIM_GROUP_FILTER_ATTRIBUTES: readonly string[] = ['displayname', 'externalid'];

const SCIM_FILTER_PATTERN = /^\s*([A-Za-z][A-Za-z0-9._:]*)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i;

export interface ScimFilter {
  attribute: string;
  value: string;
}

export type ScimFilterParse = { ok: true; filter: ScimFilter | null } | { ok: false; detail: string };

/** `userName` is the normalized email (case-insensitive); `externalId` is the Curio user id. */
function userMatchesFilter(user: { id: string; email: string }, filter: ScimFilter): boolean {
  return filter.attribute === 'username'
    ? user.email.toLowerCase() === filter.value.toLowerCase()
    : user.id === filter.value;
}

function groupMatchesFilter(group: { name: string; external_id: string | null }, filter: ScimFilter): boolean {
  return filter.attribute === 'displayname'
    ? group.name.toLowerCase() === filter.value.toLowerCase()
    : group.external_id === filter.value;
}

interface ScimListParams {
  filter: ScimFilter | null;
  /** 1-based; values below 1 are clamped to 1 (RFC 7644 §3.4.2.4). */
  startIndex: number;
  /** Already clamped to `0..SCIM_MAX_RESULTS`; `0` means `totalResults` only. */
  count: number;
}

/**
 * RFC 7644 §3.4.2.4 pagination. Absent parameters take their defaults, values below the
 * floor clamp to it, and anything that is not a safe integer is rejected with `invalidValue`
 * rather than silently ignored.
 */
function scimIntegerParam(
  c: Context<AppEnv>,
  raw: string | null,
  name: string,
  fallback: number,
  floor: number,
): number | Response {
  if (raw === null) return fallback;
  const value = /^-?\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value)) {
    return scimError(c, 400, `${name} must be an integer, got "${raw.slice(0, 64)}".`, 'invalidValue');
  }
  return Math.max(value, floor);
}

/** Resolve `filter`, `startIndex` and `count` for a list endpoint, or an error response. */
function scimListParams(c: Context<AppEnv>, allowedFilterAttributes: readonly string[]): ScimListParams | Response {
  const searchParams = new URL(c.req.url).searchParams;
  const parsed = parseScimFilter(searchParams.get('filter'), allowedFilterAttributes);
  if (!parsed.ok) return scimError(c, 400, parsed.detail, 'invalidFilter');
  const startIndex = scimIntegerParam(c, searchParams.get('startIndex'), 'startIndex', 1, 1);
  if (startIndex instanceof Response) return startIndex;
  const count = scimIntegerParam(c, searchParams.get('count'), 'count', SCIM_MAX_RESULTS, 0);
  if (count instanceof Response) return count;
  return { filter: parsed.filter, startIndex, count: Math.min(count, SCIM_MAX_RESULTS) };
}

/** Apply the RFC page window. `count` 0 yields an empty page; callers still report `totalResults`. */
function scimPage<T>(items: T[], startIndex: number, count: number): T[] {
  const offset = startIndex - 1;
  return count === 0 ? [] : items.slice(offset, offset + count);
}

/* ------------------------------ Group PATCH ----------------------------- */

/** One validated `PATCH /Groups` operation, applied in request order once every operation has resolved. */
type GroupPatchStep =
  | { kind: 'rename'; name: string }
  | { kind: 'add-members' | 'replace-members'; userIds: string[] }
  /** `all` is resolved at apply time, so it also covers members added earlier in the request. */
  | { kind: 'remove-members'; userIds: string[] | 'all' };

/**
 * Parse the `value` of a `members` operation. An absent value yields no members (a `remove`
 * may select its target through `path` instead); anything other than an array of `{ value }`
 * entries is `invalidValue` rather than an unhandled parse error.
 */
function parseScimMembers(value: unknown): { ok: true; userIds: string[] } | { ok: false; detail: string } {
  if (value === undefined) return { ok: true, userIds: [] };
  if (!Array.isArray(value)) {
    return { ok: false, detail: 'The members operation value must be an array of { value } entries.' };
  }
  const userIds: string[] = [];
  for (const [index, entry] of value.entries()) {
    const parsed = scimMemberSchema.safeParse(entry);
    if (!parsed.success) {
      return { ok: false, detail: `Member at index ${index} must be an object with a non-empty "value".` };
    }
    userIds.push(parsed.data.value);
  }
  return { ok: true, userIds };
}

/** The first id in `userIds` with no user row, or `undefined` when every member exists. */
async function firstMissingUser(repo: Repo, userIds: string[]): Promise<string | undefined> {
  for (const userId of userIds) {
    if (!(await repo.findUserById(userId))) return userId;
  }
  return undefined;
}

/**
 * Validate every operation before any is applied, so a malformed or unknown member leaves
 * the group untouched instead of half-patched. Every member an operation names must exist.
 */
async function resolveGroupPatch(
  c: Context<AppEnv>,
  repo: Repo,
  operations: ScimPatchOperation[],
): Promise<GroupPatchStep[] | Response> {
  const steps: GroupPatchStep[] = [];
  for (const operation of operations) {
    const path = (operation.path ?? '').toLowerCase();
    if (path === 'displayname' && typeof operation.value === 'string') {
      steps.push({ kind: 'rename', name: operation.value });
      continue;
    }
    if (!path.startsWith('members')) continue;
    const members = parseScimMembers(operation.value);
    if (!members.ok) return scimError(c, 400, members.detail, 'invalidValue');
    if (operation.op === 'remove') {
      // Without a `value` list, the `members[...]` path names the target; a bare `members` path clears the roster.
      const targets: string[] | 'all' =
        members.userIds.length > 0
          ? members.userIds
          : path.includes('[')
            ? [path.slice(path.indexOf('[') + 2, path.indexOf(']') - 1)]
            : 'all';
      const missing = targets === 'all' ? undefined : await firstMissingUser(repo, targets);
      if (missing) return scimError(c, 400, `Member "${missing}" does not exist.`, 'invalidValue');
      steps.push({ kind: 'remove-members', userIds: targets });
      continue;
    }
    const missing = await firstMissingUser(repo, members.userIds);
    if (missing) return scimError(c, 400, `Member "${missing}" does not exist.`, 'invalidValue');
    steps.push({ kind: operation.op === 'replace' ? 'replace-members' : 'add-members', userIds: members.userIds });
  }
  return steps;
}

/** Apply validated steps in request order; each step sees the effects of the ones before it. */
async function applyGroupPatch(deps: ScimDeps, actor: Actor, groupId: string, steps: GroupPatchStep[]): Promise<void> {
  for (const step of steps) {
    switch (step.kind) {
      case 'rename':
        await deps.groups.rename(actor, groupId, step.name);
        break;
      case 'replace-members': {
        const wanted = new Set(step.userIds);
        for (const member of await deps.repo.listGroupMembers(groupId)) {
          if (!wanted.has(member.userId)) await deps.groups.removeMember(actor, groupId, { userId: member.userId });
        }
        for (const userId of step.userIds) await deps.groups.addMember(actor, groupId, { userId });
        break;
      }
      case 'add-members':
        for (const userId of step.userIds) await deps.groups.addMember(actor, groupId, { userId });
        break;
      case 'remove-members': {
        const userIds =
          step.userIds === 'all'
            ? (await deps.repo.listGroupMembers(groupId)).map((member) => member.userId)
            : step.userIds;
        for (const userId of userIds) await deps.groups.removeMember(actor, groupId, { userId });
        break;
      }
    }
  }
}

function scimListResponse<F, R>(filtered: readonly F[], page: readonly R[], startIndex: number) {
  return {
    schemas: [SCIM_LIST_RESPONSE],
    totalResults: filtered.length,
    startIndex,
    itemsPerPage: page.length,
    Resources: page,
  };
}

export function scimRoutes(deps: ScimDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /** Bearer token check; every SCIM request is authenticated or uniformly denied. */
  const authenticate = async (c: Context<AppEnv>): Promise<Actor | Response> => {
    const header = c.req.header('authorization') ?? '';
    if (!header.toLowerCase().startsWith('bearer ')) {
      return scimError(c, 401, 'A SCIM bearer token is required.');
    }
    const raw = header.slice(7).trim();
    const record = await deps.repo.findScimTokenByHash(hashToken(raw));
    if (!record || record.revokedAt !== null) {
      return scimError(c, 401, 'This SCIM token is invalid or revoked.');
    }
    await deps.repo.touchScimToken(record.id, Date.now());
    return {
      kind: 'agent',
      userId: record.createdBy,
      email: null,
      user: null,
      scopes: [],
      artifactScope: null,
      tokenId: record.id,
      tokenName: `scim:${record.name}`,
      sessionId: null,
      clientSessionId: null,
      clientName: 'scim',
      via: 'agent',
      authSource: 'token',
      groups: [],
      ip: null,
      userAgent: c.req.header('user-agent') ?? null,
    };
  };

  /** `active: true`: clear the durable flag and audit the transition (RFC 7643 §4.1.1). */
  const reactivate = async (actor: Actor, user: { id: string; email: string; deactivatedAt: number | null }) => {
    if (user.deactivatedAt === null) return;
    await deps.repo.setUserDeactivatedAt(user.id, null);
    await recordAudit(deps.repo, {
      ts: Date.now(),
      actorType: 'agent',
      actorId: actor.tokenId,
      action: 'scim.user_reactivated',
      targetEmail: user.email,
      details: { user_id: user.id },
    });
  };

  app.get('/scim/v2/ServiceProviderConfig', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    return c.json({
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: SCIM_MAX_RESULTS },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        {
          type: 'oauthbearertoken',
          name: 'Bearer token',
          description: 'Curio SCIM tokens minted by an operator',
          primary: true,
        },
      ],
    });
  });

  /* --------------------------------- Users -------------------------------- */

  app.get('/scim/v2/Users', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    const params = scimListParams(c, SCIM_USER_FILTER_ATTRIBUTES);
    if (params instanceof Response) return params;
    const { filter, startIndex, count } = params;
    // List every user before filtering so `totalResults` and paging stay accurate past maxResults.
    const users = await deps.repo.listUsers(null);
    const filtered = filter ? users.filter((user) => userMatchesFilter(user, filter)) : users;
    const page = scimPage(filtered, startIndex, count);
    return c.json(scimListResponse(filtered, page.map((user) => userResource(user, deps.baseUrl)), startIndex));
  });

  app.get('/scim/v2/Users/:id', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    const user = await deps.repo.findUserById(c.req.param('id'));
    if (!user) return scimError(c, 404, 'User not found.');
    return c.json(userResource(user, deps.baseUrl));
  });

  app.post('/scim/v2/Users', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    const parsed = scimUserInputSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return scimError(c, 400, 'userName must be a valid email address.', 'invalidValue');
    const email =
      parsed.data.userName?.trim().toLowerCase() ??
      parsed.data.emails?.find((entry) => entry.primary)?.value?.trim().toLowerCase();
    if (!email) return scimError(c, 400, 'userName or a primary email is required.', 'invalidValue');
    const existing = await deps.repo.findUserByAnyEmail(email);
    if (existing) return scimError(c, 409, 'A user with that userName already exists.', 'uniqueness');
    const displayName = parsed.data.displayName ?? parsed.data.name?.formatted ?? null;
    const user = await deps.auth.provisionUser(email, displayName);
    await recordAudit(deps.repo, {
      ts: Date.now(),
      actorType: 'agent',
      actorId: actor.tokenId,
      action: 'scim.user_created',
      targetEmail: user.email,
      details: { external_id: parsed.data.externalId ?? null },
    });
    if (parsed.data.active === false) await deps.admin.deactivate(actor, user.id);
    const stored = await deps.repo.findUserById(user.id);
    return c.json(userResource(stored ?? user, deps.baseUrl), 201);
  });

  app.put('/scim/v2/Users/:id', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    const user = await deps.repo.findUserById(c.req.param('id'));
    if (!user) return scimError(c, 404, 'User not found.');
    const parsed = scimUserInputSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return scimError(c, 400, 'Invalid SCIM user payload.', 'invalidValue');
    if (parsed.data.active === false) {
      await deps.admin.deactivate(actor, user.id);
    } else {
      if (parsed.data.active === true) await reactivate(actor, user);
      if (parsed.data.displayName || parsed.data.name?.formatted) {
        await deps.repo.updateUserDisplayName(user.id, parsed.data.displayName ?? parsed.data.name?.formatted ?? null);
      }
    }
    const updated = await deps.repo.findUserById(user.id);
    return c.json(userResource(updated ?? user, deps.baseUrl));
  });

  app.patch('/scim/v2/Users/:id', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    const user = await deps.repo.findUserById(c.req.param('id'));
    if (!user) return scimError(c, 404, 'User not found.');
    const parsed = scimPatchSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return scimError(c, 400, 'Invalid SCIM PatchOp payload.', 'invalidSyntax');
    const operations = parsed.data.Operations ?? parsed.data.operations ?? [];
    // `null` means no operation touched `active`; the last one wins, as for any PATCH.
    let active: boolean | null = null;
    for (const operation of operations) {
      const path = (operation.path ?? '').toLowerCase();
      if (path === 'active' && operation.op !== 'remove') {
        active = operation.value !== false && operation.value !== 'false';
      } else if (path === 'username' && typeof operation.value === 'string') {
        const next = operation.value.trim().toLowerCase();
        if (next !== user.email) {
          const clash = await deps.repo.findUserByAnyEmail(next);
          if (clash && clash.id !== user.id) return scimError(c, 409, 'That userName is already taken.', 'uniqueness');
          await deps.repo.updateUserEmail(user.id, next);
        }
      } else if (path === 'name.formatted' && typeof operation.value === 'string') {
        await deps.repo.updateUserDisplayName(user.id, operation.value);
      }
    }
    if (active === false) await deps.admin.deactivate(actor, user.id);
    if (active === true) await reactivate(actor, user);
    const updated = await deps.repo.findUserById(user.id);
    return c.json(userResource(updated ?? user, deps.baseUrl));
  });

  app.delete('/scim/v2/Users/:id', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    const user = await deps.repo.findUserById(c.req.param('id'));
    if (!user) return scimError(c, 404, 'User not found.');
    await deps.admin.deactivate(actor, user.id);
    return c.body(null, 204);
  });

  /* -------------------------------- Groups -------------------------------- */

  const groupResource = (groupId: string) => ({
    id: groupId,
    meta: { resourceType: 'Group', location: `${deps.baseUrl}/scim/v2/Groups/${groupId}` },
  });

  app.get('/scim/v2/Groups', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    const params = scimListParams(c, SCIM_GROUP_FILTER_ATTRIBUTES);
    if (params instanceof Response) return params;
    const { filter, startIndex, count } = params;
    const groups = await deps.groups.list();
    const filtered = filter ? groups.filter((group) => groupMatchesFilter(group, filter)) : groups;
    const page = scimPage(filtered, startIndex, count);
    const resources = [];
    // Member expansion costs a query per group, so only the requested page is expanded.
    for (const group of page) {
      const detail = await deps.groups.get(group.id);
      resources.push({
        schemas: [SCIM_GROUP_SCHEMA],
        id: group.id,
        externalId: group.external_id ?? group.id,
        displayName: group.name,
        members: detail.members.map((member) => ({
          value: member.user_id,
          display: member.email,
          $ref: `${groupResource(group.id).meta.location}/members/${member.user_id}`,
        })),
        meta: groupResource(group.id).meta,
      });
    }
    return c.json(scimListResponse(filtered, resources, startIndex));
  });

  app.get('/scim/v2/Groups/:id', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    try {
      const detail = await deps.groups.get(c.req.param('id'));
      return c.json({
        schemas: [SCIM_GROUP_SCHEMA],
        id: detail.group.id,
        externalId: detail.group.external_id ?? detail.group.id,
        displayName: detail.group.name,
        members: detail.members.map((member) => ({ value: member.user_id, display: member.email })),
        meta: groupResource(detail.group.id).meta,
      });
    } catch {
      return scimError(c, 404, 'Group not found.');
    }
  });

  app.post('/scim/v2/Groups', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    const parsed = scimGroupInputSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return scimError(c, 400, 'displayName is required.', 'invalidValue');
    const existing = await deps.repo.findGroupByName(parsed.data.displayName);
    if (existing) return scimError(c, 409, 'A group with that displayName already exists.', 'uniqueness');
    const group = await deps.groups.create(actor, {
      name: parsed.data.displayName,
      source: 'scim',
      externalId: parsed.data.externalId ?? null,
    });
    for (const member of parsed.data.members ?? []) {
      await deps.groups.addMember(actor, group.id, { userId: member.value });
    }
    return c.json(
      {
        schemas: [SCIM_GROUP_SCHEMA],
        id: group.id,
        externalId: group.external_id ?? group.id,
        displayName: group.name,
        members: (parsed.data.members ?? []).map((member) => ({ value: member.value })),
      },
      201,
    );
  });

  /** PUT replaces the member list; removals revoke inherited access immediately. */
  app.put('/scim/v2/Groups/:id', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    const group = await deps.repo.findGroupById(c.req.param('id'));
    if (!group) return scimError(c, 404, 'Group not found.');
    const parsed = scimGroupInputSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return scimError(c, 400, 'displayName is required.', 'invalidValue');
    if (parsed.data.displayName !== group.name) {
      await deps.groups.rename(actor, group.id, parsed.data.displayName);
    }
    const wanted = new Set((parsed.data.members ?? []).map((member) => member.value));
    const current = await deps.repo.listGroupMembers(group.id);
    for (const member of current) {
      if (!wanted.has(member.userId)) await deps.groups.removeMember(actor, group.id, { userId: member.userId });
    }
    const existingIds = new Set(current.map((member) => member.userId));
    for (const member of parsed.data.members ?? []) {
      if (!existingIds.has(member.value)) await deps.groups.addMember(actor, group.id, { userId: member.value });
    }
    return c.json({
      schemas: [SCIM_GROUP_SCHEMA],
      id: group.id,
      externalId: group.externalId ?? group.id,
      displayName: parsed.data.displayName,
      members: (parsed.data.members ?? []).map((member) => ({ value: member.value })),
    });
  });

  app.patch('/scim/v2/Groups/:id', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    const group = await deps.repo.findGroupById(c.req.param('id'));
    if (!group) return scimError(c, 404, 'Group not found.');
    const parsed = scimPatchSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return scimError(c, 400, 'Invalid SCIM PatchOp payload.', 'invalidSyntax');
    const operations = parsed.data.Operations ?? parsed.data.operations ?? [];
    const steps = await resolveGroupPatch(c, deps.repo, operations);
    if (steps instanceof Response) return steps;
    await applyGroupPatch(deps, actor, group.id, steps);
    const detail = await deps.groups.get(group.id);
    return c.json({
      schemas: [SCIM_GROUP_SCHEMA],
      id: group.id,
      externalId: detail.group.external_id ?? group.id,
      displayName: detail.group.name,
      members: detail.members.map((member) => ({ value: member.user_id, display: member.email })),
    });
  });

  app.delete('/scim/v2/Groups/:id', async (c) => {
    const actor = await authenticate(c);
    if (actor instanceof Response) return actor;
    try {
      await deps.groups.remove(actor, c.req.param('id'));
      return c.body(null, 204);
    } catch {
      return scimError(c, 404, 'Group not found.');
    }
  });

  app.all('/scim/v2/*', (c) => scimError(c, 404, 'Unsupported SCIM endpoint.'));

  return app;
}

// Exported for tests and the operator UI.
export { SCIM_GROUP_SCHEMA, SCIM_USER_SCHEMA, SCIM_PATCH_OP, SCIM_MAX_RESULTS };

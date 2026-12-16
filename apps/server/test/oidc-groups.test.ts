/**
 * OIDC group claim sync (AUTH group provisioning): pattern-filtered claim ingestion,
 * UserInfo fallback, pre-shared access on first login, revocation, and source isolation.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { verifyAuditChain } from '../src/services/audit.js';
import { GroupService } from '../src/services/groups.js';
import type { Logger } from '../src/logger.js';
import type { User } from '../src/db/types.js';

const oidcMock = vi.hoisted(() => ({
  metadata: { userinfo_endpoint: 'https://issuer.example.com/userinfo' as string | undefined },
  configuration: {} as Record<string, unknown>,
  authUrlParams: [] as Record<string, unknown>[],
  tokens: {
    access_token: 'idp-access-token-secret' as string | undefined,
    claims: {} as Record<string, unknown>,
  },
  userinfo: {} as Record<string, unknown>,
  fetchError: null as Error | null,
  grantError: null as Error | null,
  fetchCalls: [] as { accessToken: string; subject: string }[],
}));
oidcMock.configuration = { serverMetadata: () => oidcMock.metadata };

vi.mock('openid-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('openid-client')>();
  return {
    ...actual,
    discovery: vi.fn(async () => oidcMock.configuration),
    buildAuthorizationUrl: vi.fn((_config: unknown, params: Record<string, unknown>) => {
      oidcMock.authUrlParams.push(params);
      const url = new URL('https://issuer.example.com/authorize');
      if (typeof params.scope === 'string') url.searchParams.set('scope', params.scope);
      return url;
    }),
    authorizationCodeGrant: vi.fn(async () => {
      if (oidcMock.grantError) throw oidcMock.grantError;
      return {
        access_token: oidcMock.tokens.access_token,
        claims: () => oidcMock.tokens.claims,
      };
    }),
    fetchUserInfo: vi.fn(async (_config: unknown, accessToken: string, subject: string) => {
      oidcMock.fetchCalls.push({ accessToken, subject });
      if (oidcMock.fetchError) throw oidcMock.fetchError;
      return oidcMock.userinfo;
    }),
  };
});

const OIDC_ENV = {
  AUTH_MODE: 'oidc',
  OIDC_ISSUER: 'https://issuer.example.com',
  OIDC_CLIENT_ID: 'curio-client',
};

let harness: Harness | undefined;

beforeEach(() => {
  oidcMock.metadata = { userinfo_endpoint: 'https://issuer.example.com/userinfo' };
  oidcMock.tokens = {
    access_token: 'idp-access-token-secret',
    claims: {},
  };
  oidcMock.userinfo = {};
  oidcMock.fetchError = null;
  oidcMock.grantError = null;
  oidcMock.authUrlParams.length = 0;
  oidcMock.fetchCalls.length = 0;
});

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

function recordingLogger(): {
  logger: Logger;
  entries: { level: string; msg: string; [key: string]: unknown }[];
} {
  const entries: { level: string; msg: string; [key: string]: unknown }[] = [];
  const record = (level: string) => (msg: string, fields?: Record<string, unknown>) => {
    entries.push({ level, msg, ...(fields ?? {}) });
  };
  const logger: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    child: () => logger,
  };
  return { logger, entries };
}

async function createOidcHarness(
  env: Record<string, string | undefined> = {},
  logger?: Logger,
): Promise<Harness> {
  return createHarness({
    env: { ...OIDC_ENV, ...env },
    ...(logger ? { logger } : {}),
  });
}

function cookie(token: string): string {
  return `curio_session=${token}`;
}

async function sessionFor(
  h: Harness,
  email: string,
  options: { operator?: boolean } = {},
): Promise<{ user: User; token: string }> {
  let user = await h.curio.deps.auth.provisionUser(email);
  if (options.operator && !user.isOperator) {
    await h.repo.setUserOperator(user.id, true);
    user = (await h.repo.findUserById(user.id)) ?? { ...user, isOperator: true };
  }
  const session = await h.curio.deps.auth.createSession(user, {}, null, 'oidc');
  return { user, token: session.token };
}

async function createArtifactFor(
  h: Harness,
  token: string,
  title = 'OIDC grouped doc',
): Promise<{ slug: string; id: string }> {
  const created = await jsonRequest(h.app, '/api/v1/artifacts', {
    method: 'POST',
    headers: { cookie: cookie(token), origin: h.config.baseUrl },
    body: JSON.stringify({ type: 'text/markdown', title, content: '# hello' }),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const slug = (created.body as { slug: string }).slug;
  const artifact = await h.repo.findArtifactBySlug(slug);
  return { slug, id: artifact!.id };
}

async function shareArtifact(
  h: Harness,
  ownerToken: string,
  slug: string,
  input: { emails?: string[]; groups?: string[]; role: string },
): Promise<void> {
  const shared = await jsonRequest(h.app, `/api/v1/artifacts/${slug}/share`, {
    method: 'POST',
    headers: { cookie: cookie(ownerToken), origin: h.config.baseUrl },
    body: JSON.stringify({ emails: input.emails ?? [], groups: input.groups ?? [], role: input.role }),
  });
  expect(shared.status, JSON.stringify(shared.body)).toBe(200);
}

async function createFolderFor(h: Harness, ownerToken: string, name: string): Promise<string> {
  const created = await jsonRequest(h.app, '/api/v1/folders', {
    method: 'POST',
    headers: { cookie: cookie(ownerToken), origin: h.config.baseUrl },
    body: JSON.stringify({ name }),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return (created.body as { folder: { id: string } }).folder.id;
}

async function moveArtifactToFolder(
  h: Harness,
  ownerToken: string,
  slug: string,
  folderId: string,
): Promise<void> {
  const moved = await jsonRequest(h.app, `/api/v1/artifacts/${slug}/folder`, {
    method: 'PATCH',
    headers: { cookie: cookie(ownerToken), origin: h.config.baseUrl },
    body: JSON.stringify({ folder_id: folderId }),
  });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
}

async function grantFolder(
  h: Harness,
  ownerToken: string,
  folderId: string,
  input: { emails?: string[]; groups?: string[]; role: string },
): Promise<void> {
  const granted = await jsonRequest(h.app, `/api/v1/folders/${folderId}/grants`, {
    method: 'POST',
    headers: { cookie: cookie(ownerToken), origin: h.config.baseUrl },
    body: JSON.stringify({ emails: input.emails ?? [], groups: input.groups ?? [], role: input.role }),
  });
  expect(granted.status, JSON.stringify(granted.body)).toBe(200);
}

async function callbackWithClaims(
  h: Harness,
  claims: Record<string, unknown>,
  accessToken: string | undefined = 'idp-access-token-secret',
) {
  oidcMock.tokens = { access_token: accessToken, claims };
  const { stateCookie } = await h.curio.deps.auth.oidcAuthorizationUrl();
  return h.curio.deps.auth.oidcCallback(
    'https://issuer.example.com/callback?code=test-code&state=test-state',
    stateCookie,
    { ip: '203.0.113.7', userAgent: 'oidc-test-agent' },
  );
}

function sseReader(stream: Response): {
  readUntil: (needle: string, timeoutMs?: number) => Promise<{ elapsed: number }>;
  close: () => Promise<void>;
} {
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async readUntil(needle: string, timeoutMs = 2000) {
      const started = Date.now();
      while (!buffer.includes(needle)) {
        if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${needle}: ${buffer}`);
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), 50),
          ),
        ]);
        if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
      }
      return { elapsed: Date.now() - started };
    },
    close: async () => {
      await reader.cancel().catch(() => undefined);
    },
  };
}

describe('OIDC authorization scopes', () => {
  it('requests groups when group patterns are configured and honours explicit OIDC_SCOPES', async () => {
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' });
    const auto = await harness.curio.deps.auth.oidcAuthorizationUrl();
    expect(auto.stateCookie).toContain('.');
    expect(oidcMock.authUrlParams.at(-1)?.scope).toBe('openid email profile groups');
    expect(new URL(auto.url).searchParams.get('scope')).toBe('openid email profile groups');
    await harness.close();
    harness = undefined;

    harness = await createOidcHarness({
      OIDC_GROUP_PATTERNS: 'eng-*',
      OIDC_SCOPES: 'openid email',
    });
    const explicit = await harness.curio.deps.auth.oidcAuthorizationUrl();
    expect(oidcMock.authUrlParams.at(-1)?.scope).toBe('openid email');
    expect(new URL(explicit.url).searchParams.get('scope')).toBe('openid email');
  });

  it('uses the default non-group scope when group patterns are not configured', async () => {
    harness = await createOidcHarness();
    const result = await harness.curio.deps.auth.oidcAuthorizationUrl();
    expect(oidcMock.authUrlParams.at(-1)?.scope).toBe('openid email profile');
    expect(new URL(result.url).searchParams.get('scope')).toBe('openid email profile');
  });
});

describe('OIDC UserInfo fallback', () => {
  it('fetches UserInfo only when the ID token omits the group claim and injects only that claim', async () => {
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' });
    oidcMock.userinfo = {
      sub: 'sub-fallback',
      email: 'userinfo-attacker@example.com',
      email_verified: false,
      name: 'UserInfo Name',
      groups: ['eng-core'],
    };
    const result = await callbackWithClaims(harness, {
      sub: 'sub-fallback',
      email: 'fallback@example.com',
      email_verified: true,
      name: 'ID Token Name',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user.email).toBe('fallback@example.com');
    expect(result.user.displayName).toBe('ID Token Name');
    expect(oidcMock.fetchCalls).toEqual([
      { accessToken: 'idp-access-token-secret', subject: 'sub-fallback' },
    ]);
    expect((await harness.repo.listGroupsForUser(result.user.id)).map((group) => group.name)).toEqual([
      'eng-core',
    ]);
  });

  it('fails closed with userinfo_failed and logs only the error message', async () => {
    const { logger, entries } = recordingLogger();
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' }, logger);
    oidcMock.fetchError = new Error('userinfo endpoint unavailable');
    const result = await callbackWithClaims(harness, {
      sub: 'sub-fail',
      email: 'userinfo-fail@example.com',
      email_verified: true,
    });
    expect(result).toEqual({ ok: false, reason: 'userinfo_failed' });
    expect(await harness.repo.findUserByEmail('userinfo-fail@example.com')).toBeUndefined();
    const line = entries.find((entry) => entry.msg === 'oidc_userinfo_failed');
    expect(line).toBeTruthy();
    expect(line?.message).toBe('userinfo endpoint unavailable');
    expect(JSON.stringify(entries)).not.toContain('idp-access-token-secret');
  });

  it('skips UserInfo when the ID token already has the claim, when disabled, or without an endpoint', async () => {
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' });
    oidcMock.fetchError = new Error('must not be called');
    const inline = await callbackWithClaims(harness, {
      sub: 'sub-inline',
      email: 'inline@example.com',
      email_verified: true,
      groups: ['eng-inline'],
    });
    expect(inline.ok).toBe(true);
    expect(oidcMock.fetchCalls).toHaveLength(0);
    if (inline.ok) {
      expect((await harness.repo.listGroupsForUser(inline.user.id)).map((group) => group.name)).toEqual([
        'eng-inline',
      ]);
    }
    await harness.close();
    harness = undefined;

    harness = await createOidcHarness({
      OIDC_GROUP_PATTERNS: 'eng-*',
      OIDC_FETCH_USERINFO: 'false',
    });
    oidcMock.fetchError = null;
    oidcMock.userinfo = { groups: ['eng-userinfo'] };
    const disabled = await callbackWithClaims(harness, {
      sub: 'sub-disabled',
      email: 'disabled@example.com',
      email_verified: true,
    });
    expect(disabled.ok).toBe(true);
    expect(oidcMock.fetchCalls).toHaveLength(0);
    if (disabled.ok) {
      expect(await harness.repo.listGroupsForUser(disabled.user.id)).toEqual([]);
    }
    await harness.close();
    harness = undefined;

    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' });
    oidcMock.metadata = { userinfo_endpoint: undefined };
    oidcMock.userinfo = { groups: ['eng-no-endpoint'] };
    const noEndpoint = await callbackWithClaims(harness, {
      sub: 'sub-no-endpoint',
      email: 'no-endpoint@example.com',
      email_verified: true,
    });
    expect(noEndpoint.ok).toBe(true);
    expect(oidcMock.fetchCalls).toHaveLength(0);
    if (noEndpoint.ok) {
      expect(await harness.repo.listGroupsForUser(noEndpoint.user.id)).toEqual([]);
    }
  });

  it('injects dotted literal UserInfo claim keys without splitting them into nested objects', async () => {
    harness = await createOidcHarness({
      OIDC_GROUP_PATTERNS: 'eng-*',
      OIDC_GROUP_CLAIM: 'https://example.com/groups',
    });
    oidcMock.userinfo = { 'https://example.com/groups': ['eng-dotted-literal'] };
    const result = await callbackWithClaims(harness, {
      sub: 'sub-dotted',
      email: 'dotted-literal@example.com',
      email_verified: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(oidcMock.fetchCalls).toHaveLength(1);
    expect((await harness.repo.listGroupsForUser(result.user.id)).map((group) => group.name)).toEqual([
      'eng-dotted-literal',
    ]);
  });

  it('never overwrites identity claims when the configured group claim key collides', async () => {
    harness = await createOidcHarness({
      OIDC_GROUP_PATTERNS: '*',
      OIDC_GROUP_CLAIM: 'email',
    });
    const result = await callbackWithClaims(harness, {
      sub: 'sub-collide',
      email: 'collision@example.com',
      email_verified: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user.email).toBe('collision@example.com');
    expect(oidcMock.fetchCalls).toHaveLength(0);
    await harness.close();
    harness = undefined;

    // A missing `name` on the ID token triggers UserInfo fallback for claim key `name`;
    // injection must still refuse to modify the protected identity claim.
    harness = await createOidcHarness({
      OIDC_GROUP_PATTERNS: '*',
      OIDC_GROUP_CLAIM: 'name',
    });
    oidcMock.userinfo = { sub: 'sub-name', name: 'Injected Name' };
    const nameCollision = await callbackWithClaims(harness, {
      sub: 'sub-name',
      email: 'name-collision@example.com',
      email_verified: true,
    });
    expect(nameCollision.ok).toBe(true);
    if (!nameCollision.ok) return;
    expect(nameCollision.user.email).toBe('name-collision@example.com');
    expect(nameCollision.user.displayName).toBeNull();
    expect(oidcMock.fetchCalls).toHaveLength(1);
    expect(await harness.repo.listGroupsForUser(nameCollision.user.id)).toEqual([]);
  });
});

describe('OIDC group claim parsing and membership sync', () => {
  it('grants first-time access to pre-shared artifacts and folders via a pre-created oidc group', async () => {
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' });
    const ops = await sessionFor(harness, 'ops@example.com', { operator: true });
    const owner = await sessionFor(harness, 'owner@example.com');

    const created = await jsonRequest(harness.app, '/api/v1/admin/groups', {
      method: 'POST',
      headers: { cookie: cookie(ops.token), origin: harness.config.baseUrl },
      body: JSON.stringify({ name: 'eng-core', source: 'oidc' }),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const group = (created.body as { group: { id: string; source: string } }).group;
    expect(group.source).toBe('oidc');

    const artifact = await createArtifactFor(harness, owner.token, 'Group artifact');
    await shareArtifact(harness, owner.token, artifact.slug, { groups: ['eng-core'], role: 'viewer' });

    const folderArtifact = await createArtifactFor(harness, owner.token, 'Folder artifact');
    const folderId = await createFolderFor(harness, owner.token, 'Team folder');
    await moveArtifactToFolder(harness, owner.token, folderArtifact.slug, folderId);
    await grantFolder(harness, owner.token, folderId, { groups: ['eng-core'], role: 'contributor' });

    const login = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'newcomer@example.com', email_verified: true, groups: ['Eng-Core'] },
      { ip: '203.0.113.10', userAgent: 'oidc-test-agent' },
    );
    expect(login.ok).toBe(true);
    if (!login.ok) return;

    const viewArtifact = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: cookie(login.token) },
    });
    expect(viewArtifact.status, JSON.stringify(viewArtifact.body)).toBe(200);
    expect((viewArtifact.body as { role: string }).role).toBe('viewer');

    const viewFolderArtifact = await jsonRequest(harness.app, `/api/v1/artifacts/${folderArtifact.slug}`, {
      headers: { cookie: cookie(login.token) },
    });
    expect(viewFolderArtifact.status, JSON.stringify(viewFolderArtifact.body)).toBe(200);
    expect((viewFolderArtifact.body as { role: string }).role).toBe('contributor');

    expect((await harness.repo.listGroups()).filter((item) => item.name.toLowerCase() === 'eng-core')).toHaveLength(1);
    const memberships = await harness.repo.listGroupsForUser(login.user.id);
    expect(memberships.map((item) => item.id)).toEqual([group.id]);
    const addedAudit = await harness.repo.listAudit({ action: 'group.member_added' });
    expect(addedAudit).toHaveLength(1);
    expect(addedAudit[0]?.actorType).toBe('system');
    expect(addedAudit[0]?.actorId).toBe(login.user.id);
    expect(addedAudit[0]?.details).toMatchObject({ group: 'eng-core', source: 'oidc' });
  });

  it('grants first-time access through an auto-created oidc group on subsequent first logins', async () => {
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' });
    const first = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'first@example.com', email_verified: true, groups: ['eng-auto'] },
      {},
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const created = await harness.repo.findGroupByName('eng-auto');
    expect(created).toMatchObject({ name: 'eng-auto', source: 'oidc' });
    expect((await harness.repo.listGroupsForUser(first.user.id)).map((group) => group.name)).toEqual([
      'eng-auto',
    ]);

    const owner = await sessionFor(harness, 'auto-owner@example.com');
    const artifact = await createArtifactFor(harness, owner.token, 'Auto group artifact');
    await shareArtifact(harness, owner.token, artifact.slug, { groups: ['eng-auto'], role: 'viewer' });
    const folderArtifact = await createArtifactFor(harness, owner.token, 'Auto folder artifact');
    const folderId = await createFolderFor(harness, owner.token, 'Auto folder');
    await moveArtifactToFolder(harness, owner.token, folderArtifact.slug, folderId);
    await grantFolder(harness, owner.token, folderId, { groups: ['eng-auto'], role: 'editor' });

    const second = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'second@example.com', email_verified: true, groups: ['eng-auto'] },
      {},
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect((await harness.repo.listGroups()).filter((group) => group.name === 'eng-auto')).toHaveLength(1);

    const viewArtifact = await jsonRequest(harness.app, `/api/v1/artifacts/${artifact.slug}`, {
      headers: { cookie: cookie(second.token) },
    });
    expect(viewArtifact.status).toBe(200);
    expect((viewArtifact.body as { role: string }).role).toBe('viewer');
    const viewFolder = await jsonRequest(harness.app, `/api/v1/artifacts/${folderArtifact.slug}`, {
      headers: { cookie: cookie(second.token) },
    });
    expect(viewFolder.status).toBe(200);
    expect((viewFolder.body as { role: string }).role).toBe('editor');
  });

  it('matches glob and /regex/i patterns from colon and nested claim keys', async () => {
    harness = await createOidcHarness({
      OIDC_GROUP_PATTERNS: 'eng-*, /^ops-[0-9]+$/i',
      OIDC_GROUP_CLAIM: 'cognito:groups',
    });
    const result = await harness.curio.deps.auth.completeOidcClaims(
      {
        email: 'claims@example.com',
        email_verified: true,
        'cognito:groups': ['ENG-Core', 'ops-42', 'not-matched', 'invalid!name', 'eng-valid'],
      },
      {},
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const names = (await harness.repo.listGroupsForUser(result.user.id)).map((group) => group.name).sort();
    expect(names).toEqual(['ENG-Core', 'eng-valid', 'ops-42']);
    await harness.close();
    harness = undefined;

    harness = await createOidcHarness({
      OIDC_GROUP_PATTERNS: 'eng-*',
      OIDC_GROUP_CLAIM: 'realm_access.groups',
    });
    const nested = await harness.curio.deps.auth.completeOidcClaims(
      {
        email: 'nested@example.com',
        email_verified: true,
        realm_access: { groups: ['eng-nested'] },
      },
      {},
    );
    expect(nested.ok).toBe(true);
    if (!nested.ok) return;
    expect((await harness.repo.listGroupsForUser(nested.user.id)).map((group) => group.name)).toEqual([
      'eng-nested',
    ]);
  });

  it('skips invalid group names and malformed claim types while logging only counts', async () => {
    const { logger, entries } = recordingLogger();
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: '*', OIDC_GROUP_CLAIM: 'groups' }, logger);
    const rawInvalid = '-leading';
    const longName = `eng-${'x'.repeat(300)}`;
    const result = await harness.curio.deps.auth.completeOidcClaims(
      {
        email: 'invalid-names@example.com',
        email_verified: true,
        groups: [rawInvalid, 'bad!name', longName, 42, null, 'eng-good', 'ENG-GOOD'],
      },
      {},
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const groups = await harness.repo.listGroupsForUser(result.user.id);
    expect(groups.map((group) => group.name)).toEqual(['eng-good']);
    const logged = JSON.stringify(entries);
    expect(logged).toContain('skipped_non_string');
    expect(logged).toContain('skipped_invalid');
    expect(logged).not.toContain(rawInvalid);
    expect(logged).not.toContain('bad!name');
    expect(logged).not.toContain(longName);
    await harness.close();
    harness = undefined;

    const typed = recordingLogger();
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: '*', OIDC_GROUP_CLAIM: 'groups' }, typed.logger);
    const malformed = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'invalid-type@example.com', email_verified: true, groups: 123 },
      {},
    );
    expect(malformed.ok).toBe(true);
    if (!malformed.ok) return;
    expect(await harness.repo.listGroupsForUser(malformed.user.id)).toEqual([]);
    expect(await harness.repo.listGroups()).toEqual([]);
    const invalidTypeLog = typed.entries.find((entry) => entry.msg === 'oidc_group_claim_invalid_type');
    expect(invalidTypeLog).toBeTruthy();
    expect(Object.keys(invalidTypeLog!).sort()).toEqual(['level', 'msg', 'skipped_non_string']);
  });

  it('removes stale oidc memberships on dropped or omitted claims while preserving direct and folder grants and closing live streams', async () => {
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' });
    const first = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'member@example.com', email_verified: true, groups: ['eng-team'] },
      {},
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const owner = await sessionFor(harness, 'revoke-owner@example.com');
    const groupOnly = await createArtifactFor(harness, owner.token, 'Group only');
    await shareArtifact(harness, owner.token, groupOnly.slug, { groups: ['eng-team'], role: 'viewer' });
    const directArtifact = await createArtifactFor(harness, owner.token, 'Direct grant');
    await shareArtifact(harness, owner.token, directArtifact.slug, { groups: ['eng-team'], role: 'viewer' });
    const folderArtifact = await createArtifactFor(harness, owner.token, 'Folder grant');
    await shareArtifact(harness, owner.token, folderArtifact.slug, { groups: ['eng-team'], role: 'viewer' });
    const folderId = await createFolderFor(harness, owner.token, 'Preserved folder');
    await moveArtifactToFolder(harness, owner.token, folderArtifact.slug, folderId);
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: directArtifact.id,
      folderId: null,
      principalKind: 'email',
      principal: 'member@example.com',
      role: 'editor',
      status: 'active',
      invitedBy: null,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });
    await grantFolder(harness, owner.token, folderId, {
      emails: ['member@example.com'],
      role: 'contributor',
    });

    const controller = new AbortController();
    const stream = await harness.app.fetch(
      new Request(`http://localhost:3000/api/artifacts/${groupOnly.slug}/events`, {
        headers: { cookie: cookie(first.token) },
        signal: controller.signal,
      }),
    );
    expect(stream.status).toBe(200);
    const sse = sseReader(stream);
    await sse.readUntil('event: ready');

    const second = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'member@example.com', email_verified: true, groups: [] },
      {},
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const revoked = await sse.readUntil('event: access_revoked', 1500);
    expect(revoked.elapsed).toBeLessThan(1000);
    controller.abort();
    await sse.close();

    const groupOnlyView = await jsonRequest(harness.app, `/api/v1/artifacts/${groupOnly.slug}`, {
      headers: { cookie: cookie(second.token) },
    });
    expect(groupOnlyView.status).toBe(403);
    const directView = await jsonRequest(harness.app, `/api/v1/artifacts/${directArtifact.slug}`, {
      headers: { cookie: cookie(second.token) },
    });
    expect(directView.status).toBe(200);
    expect((directView.body as { role: string }).role).toBe('editor');
    const folderView = await jsonRequest(harness.app, `/api/v1/artifacts/${folderArtifact.slug}`, {
      headers: { cookie: cookie(second.token) },
    });
    expect(folderView.status).toBe(200);
    expect((folderView.body as { role: string }).role).toBe('contributor');

    expect(await harness.repo.listGroupsForUser(first.user.id)).toEqual([]);
    const removedAudit = await harness.repo.listAudit({ action: 'group.member_removed' });
    expect(removedAudit).toHaveLength(1);
    expect(removedAudit[0]?.details).toMatchObject({ group: 'eng-team', source: 'oidc' });
    expect((removedAudit[0]?.details as { revoked_streams: number }).revoked_streams).toBeGreaterThanOrEqual(1);

    const omitted = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'member@example.com', email_verified: true, groups: ['eng-team'] },
      {},
    );
    expect(omitted.ok).toBe(true);
    if (!omitted.ok) return;
    expect((await harness.repo.listGroupsForUser(first.user.id)).map((group) => group.name)).toEqual([
      'eng-team',
    ]);
    const dropped = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'member@example.com', email_verified: true },
      {},
    );
    expect(dropped.ok).toBe(true);
    if (!dropped.ok) return;
    expect(await harness.repo.listGroupsForUser(first.user.id)).toEqual([]);
    expect(await harness.repo.findGroupByName('eng-team')).toMatchObject({ source: 'oidc' });
  });

  it('restores a stale membership when stream revocation throws so a retry still revokes', async () => {
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' });
    const first = await harness.curio.deps.auth.completeOidcClaims(
      { email: 'retry-member@example.com', email_verified: true, groups: ['eng-retry'] },
      {},
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const owner = await sessionFor(harness, 'retry-owner@example.com');
    const artifact = await createArtifactFor(harness, owner.token, 'Retry revocation');
    await shareArtifact(harness, owner.token, artifact.slug, { groups: ['eng-retry'], role: 'viewer' });

    const controller = new AbortController();
    const stream = await harness.app.fetch(
      new Request(`http://localhost:3000/api/artifacts/${artifact.slug}/events`, {
        headers: { cookie: cookie(first.token) },
        signal: controller.signal,
      }),
    );
    expect(stream.status).toBe(200);
    const sse = sseReader(stream);
    await sse.readUntil('event: ready');

    const groups = new GroupService({
      repo: harness.repo,
      broker: harness.curio.deps.broker,
      policy: harness.curio.deps.policy,
      logger: recordingLogger().logger,
    });
    const spy = vi.spyOn(groups, 'revokeGroupAccess').mockRejectedValueOnce(new Error('transient revocation failure'));
    await expect(groups.syncOidcMemberships(first.user, [])).rejects.toThrow(
      'transient revocation failure',
    );
    expect((await harness.repo.listGroupsForUser(first.user.id)).map((group) => group.name)).toEqual([
      'eng-retry',
    ]);
    expect(await harness.repo.listAudit({ action: 'group.member_removed' })).toEqual([]);

    const retried = await groups.syncOidcMemberships(first.user, []);
    expect(retried.removed).toEqual(['eng-retry']);
    expect(retried.revokedStreams).toBeGreaterThanOrEqual(1);
    const revoked = await sse.readUntil('event: access_revoked', 1500);
    expect(revoked.elapsed).toBeLessThan(1000);
    controller.abort();
    await sse.close();
    spy.mockRestore();
    expect(await harness.repo.listGroupsForUser(first.user.id)).toEqual([]);
    expect(await harness.repo.listAudit({ action: 'group.member_removed' })).toHaveLength(1);
  });

  it('leaves local, scim, and plugin groups and memberships untouched', async () => {
    const { logger, entries } = recordingLogger();
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' }, logger);
    const ops = await sessionFor(harness, 'iso-ops@example.com', { operator: true });
    const createdGroups: Record<string, { id: string; source: string }> = {};
    for (const [name, source] of [
      ['eng-local', 'local'],
      ['eng-scim', 'scim'],
      ['eng-plugin', 'plugin'],
    ] as const) {
      const res = await jsonRequest(harness.app, '/api/v1/admin/groups', {
        method: 'POST',
        headers: { cookie: cookie(ops.token), origin: harness.config.baseUrl },
        body: JSON.stringify({ name, source }),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      createdGroups[name] = (res.body as { group: { id: string; source: string } }).group;
    }

    const first = await harness.curio.deps.auth.completeOidcClaims(
      {
        email: 'isolation@example.com',
        email_verified: true,
        groups: ['eng-local', 'eng-scim', 'eng-plugin', 'eng-oidc'],
      },
      {},
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    for (const name of ['eng-local', 'eng-scim', 'eng-plugin']) {
      const added = await jsonRequest(
        harness.app,
        `/api/v1/admin/groups/${createdGroups[name]!.id}/members`,
        {
          method: 'POST',
          headers: { cookie: cookie(ops.token), origin: harness.config.baseUrl },
          body: JSON.stringify({ email: 'isolation@example.com' }),
        },
      );
      expect(added.status, JSON.stringify(added.body)).toBe(201);
    }

    const conflictLogs = entries.filter((entry) => entry.msg === 'oidc_group_source_conflict');
    expect(conflictLogs).toHaveLength(3);
    for (const line of conflictLogs) {
      expect(Object.keys(line).sort()).toEqual(['existingSource', 'groupId', 'level', 'msg']);
    }
    for (const name of ['eng-local', 'eng-scim', 'eng-plugin']) {
      expect(await harness.repo.findGroupByName(name)).toMatchObject({
        id: createdGroups[name]!.id,
        source: createdGroups[name]!.source,
      });
    }

    const second = await harness.curio.deps.auth.completeOidcClaims(
      {
        email: 'isolation@example.com',
        email_verified: true,
        groups: ['eng-local', 'eng-scim', 'eng-plugin'],
      },
      {},
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const memberships = (await harness.repo.listGroupsForUser(first.user.id)).map((group) => group.name).sort();
    expect(memberships).toEqual(['eng-local', 'eng-plugin', 'eng-scim']);
    for (const name of ['eng-local', 'eng-scim', 'eng-plugin']) {
      const group = await harness.repo.findGroupByName(name);
      expect(group?.source).toBe(createdGroups[name]!.source);
    }
    const oidcCreated = (await harness.repo.listAudit({ action: 'group.created' })).filter(
      (entry) => entry.actorType === 'system',
    );
    expect(oidcCreated).toHaveLength(1);
    expect(oidcCreated[0]?.details).toMatchObject({ group: 'eng-oidc', source: 'oidc' });
    expect((await verifyAuditChain(harness.repo)).ok).toBe(true);
  });

  it('keeps concurrent same-user syncs idempotent and races into foreign-source groups as conflicts', async () => {
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' });
    const user = await harness.curio.deps.auth.provisionUser('concurrent@example.com');
    const groups = new GroupService({
      repo: harness.repo,
      broker: harness.curio.deps.broker,
      policy: harness.curio.deps.policy,
      logger: recordingLogger().logger,
    });

    const [a, b] = await Promise.all([
      groups.syncOidcMemberships(user, ['eng-race']),
      groups.syncOidcMemberships(user, ['eng-race']),
    ]);
    expect(a.created.length + b.created.length).toBe(1);
    expect(a.added.length + b.added.length).toBe(1);
    expect(a.skippedConflicts + b.skippedConflicts).toBe(0);
    expect((await harness.repo.listGroups()).filter((group) => group.name === 'eng-race')).toHaveLength(1);
    expect((await harness.repo.listGroupsForUser(user.id)).map((group) => group.name)).toEqual(['eng-race']);
    expect(await harness.repo.listAudit({ action: 'group.created' })).toHaveLength(1);
    expect(await harness.repo.listAudit({ action: 'group.member_added' })).toHaveLength(1);

    const originalInsert = harness.repo.insertGroup.bind(harness.repo);
    let injected = false;
    const insertSpy = vi.spyOn(harness.repo, 'insertGroup').mockImplementation(async (group) => {
      if (!injected && group.source === 'oidc' && group.name === 'eng-racedown') {
        injected = true;
        await originalInsert({ ...group, id: crypto.randomUUID(), source: 'scim' });
      }
      await originalInsert(group);
    });
    const race = await groups.syncOidcMemberships(user, ['eng-racedown']);
    insertSpy.mockRestore();
    expect(race).toMatchObject({ created: [], added: [], skippedConflicts: 1 });
    expect(await harness.repo.findGroupByName('eng-racedown')).toMatchObject({ source: 'scim' });
    // The raced sync's claim set omitted `eng-race`, so its stale oidc membership is gone,
    // while the conflicting SCIM group never gained a membership or a created audit.
    expect(await harness.repo.listGroupsForUser(user.id)).toEqual([]);
    expect(await harness.repo.findGroupByName('eng-race')).toMatchObject({ source: 'oidc' });

    // Wrapped Postgres `23505` errors (e.g. driver error nested under `error.cause`) also
    // recover cleanly when a racing insert created the same OIDC group.
    let wrappedInjected = false;
    const wrappedSpy = vi.spyOn(harness.repo, 'insertGroup').mockImplementation(async (group) => {
      if (!wrappedInjected && group.source === 'oidc' && group.name === 'eng-wrapped') {
        wrappedInjected = true;
        await originalInsert({ ...group, id: crypto.randomUUID(), source: 'oidc' });
        const pgErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
        });
        throw new Error('Failed query: insert into groups', { cause: pgErr });
      }
      await originalInsert(group);
    });
    const wrappedRace = await groups.syncOidcMemberships(user, ['eng-wrapped']);
    wrappedSpy.mockRestore();
    expect(wrappedRace).toMatchObject({ created: [], added: ['eng-wrapped'], skippedConflicts: 0 });
    expect((await harness.repo.listGroupsForUser(user.id)).map((group) => group.name)).toEqual([
      'eng-wrapped',
    ]);
    expect((await verifyAuditChain(harness.repo)).ok).toBe(true);
  });

  it('never elevates isOperator from group claims', async () => {
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: '*', OPERATOR_EMAILS: 'real-ops@example.com' });
    const result = await harness.curio.deps.auth.completeOidcClaims(
      {
        email: 'regular@example.com',
        email_verified: true,
        groups: ['admin', 'operators', 'eng-admin'],
      },
      {},
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user.isOperator).toBe(false);
    expect((await harness.repo.findUserById(result.user.id))?.isOperator).toBe(false);
    expect((await harness.repo.listGroupsForUser(result.user.id)).map((group) => group.name).sort()).toEqual([
      'admin',
      'eng-admin',
      'operators',
    ]);
  });

  it('writes hash-chain-valid audit entries for created groups and membership changes', async () => {
    harness = await createOidcHarness({ OIDC_GROUP_PATTERNS: 'eng-*' });
    const auth = harness.curio.deps.auth;
    const first = await auth.completeOidcClaims(
      { email: 'audit@example.com', email_verified: true, groups: ['eng-one'] },
      {},
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await auth.completeOidcClaims(
      { email: 'audit@example.com', email_verified: true, groups: ['eng-two'] },
      {},
    );
    expect(second.ok).toBe(true);

    const verification = await verifyAuditChain(harness.repo);
    expect(verification.ok).toBe(true);
    const created = await harness.repo.listAudit({ action: 'group.created' });
    expect(created.map((entry) => entry.details?.group).sort()).toEqual(['eng-one', 'eng-two']);
    for (const entry of created) {
      expect(entry.actorType).toBe('system');
      expect(entry.actorId).toBe(first.user.id);
      expect(entry.details).toMatchObject({ source: 'oidc' });
    }
    const added = await harness.repo.listAudit({ action: 'group.member_added' });
    expect(added).toHaveLength(2);
    for (const entry of added) {
      expect(entry.actorType).toBe('system');
      expect(entry.actorId).toBe(first.user.id);
      expect(entry.details).toMatchObject({ source: 'oidc' });
    }
    const removed = await harness.repo.listAudit({ action: 'group.member_removed' });
    expect(removed).toHaveLength(1);
    expect(removed[0]?.actorType).toBe('system');
    expect(removed[0]?.actorId).toBe(first.user.id);
    expect(removed[0]?.details).toMatchObject({
      group: 'eng-one',
      source: 'oidc',
      revoked_streams: 0,
    });
  });
});

/**
 * Task C: HL-2 inline approval on the MCP 2026-07-28 era (multi-round-trip requests).
 *
 * Every test drives the real app over wire traffic: the official v2 client (auto fulfilment)
 * and raw HTTP for crafted retries, bad `requestState`/`inputResponses`, concurrency and
 * fallbacks. Legacy elicitation stays covered by elicitation.test.ts.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import {
  Client,
  StreamableHTTPClientTransport,
  type FetchLike,
} from '@modelcontextprotocol/client';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import { ALL_SCOPES, SCOPE } from '@curio/shared';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';
import { hashToken } from '../src/services/crypto.js';
import type { ApiToken } from '../src/db/types.js';

const MODERN_VERSION = '2026-07-28';
const MCP_URL = 'http://localhost:3000/mcp';
const AGENT_SCOPES = [SCOPE.READ, SCOPE.WRITE, SCOPE.SHARE, SCOPE.DELETE];

let harness: Harness | undefined;
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  while (closers.length > 0) await closers.pop()?.();
  if (harness) await harness.close();
  harness = undefined;
});

interface RpcReply {
  status: number;
  text: string;
  body: {
    jsonrpc?: string;
    id?: string | number | null;
    result?: Record<string, unknown>;
    error?: { code?: number; message?: string; data?: Record<string, unknown> };
  };
}

async function rawPostWithHeaders(
  h: Harness,
  headers: Record<string, string>,
  body: unknown,
): Promise<RpcReply> {
  const res = await h.app.fetch(
    new Request(`${h.config.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
  const text = await res.text();
  let parsed: RpcReply['body'] = {};
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as RpcReply['body'];
    } catch {
      parsed = {};
    }
  }
  return { status: res.status, text, body: parsed };
}

interface RawCallOptions {
  clientName?: string;
  capabilities?: Record<string, unknown>;
  inputResponses?: Record<string, unknown>;
  requestState?: string;
  id?: number;
}

async function rawToolsCall(
  h: Harness,
  authHeaders: Record<string, string>,
  name: string,
  args: Record<string, unknown>,
  options: RawCallOptions = {},
): Promise<RpcReply> {
  const meta = {
    [PROTOCOL_VERSION_META_KEY]: MODERN_VERSION,
    [CLIENT_INFO_META_KEY]: { name: options.clientName ?? 'approval-host', version: '1.0.0' },
    [CLIENT_CAPABILITIES_META_KEY]: options.capabilities ?? { elicitation: {} },
  };
  const params: Record<string, unknown> = { name, arguments: args, _meta: meta };
  if (options.inputResponses !== undefined) params.inputResponses = options.inputResponses;
  if (options.requestState !== undefined) params.requestState = options.requestState;
  return rawPostWithHeaders(
    h,
    {
      ...authHeaders,
      'mcp-protocol-version': MODERN_VERSION,
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    { jsonrpc: '2.0', id: options.id ?? 1, method: 'tools/call', params },
  );
}

async function rawCall(
  h: Harness,
  token: string,
  name: string,
  args: Record<string, unknown>,
  options: RawCallOptions = {},
): Promise<RpcReply> {
  return rawToolsCall(h, { authorization: `Bearer ${token}` }, name, args, options);
}

interface ApprovalStart {
  result: Record<string, unknown>;
  state: string;
  inputRequests: Record<string, unknown>;
}

function expectInputRequired(reply: RpcReply): ApprovalStart {
  expect(reply.status, reply.text).toBe(200);
  expect(reply.body.error, reply.text).toBeUndefined();
  const result = reply.body.result;
  expect(result, reply.text).toBeDefined();
  expect(result?.resultType, reply.text).toBe('input_required');
  const state = result?.requestState;
  expect(typeof state).toBe('string');
  const inputRequests = result?.inputRequests;
  expect(typeof inputRequests).toBe('object');
  expect(inputRequests).not.toBeNull();
  return {
    result: result as Record<string, unknown>,
    state: state as string,
    inputRequests: inputRequests as Record<string, unknown>,
  };
}

function structured(result: Record<string, unknown> | undefined): Record<string, unknown> {
  const value = result?.structuredContent;
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function completeResult(reply: RpcReply): Record<string, unknown> {
  expect(reply.status, reply.text).toBe(200);
  expect(reply.body.error, reply.text).toBeUndefined();
  const result = reply.body.result;
  expect(result, reply.text).toBeDefined();
  expect(result?.resultType, reply.text).not.toBe('input_required');
  return result as Record<string, unknown>;
}

function answer(decision: 'allow' | 'deny'): Record<string, unknown> {
  return { confirmation: { action: 'accept', content: { decision } } };
}

function decodeRequestState(state: string): { p: Record<string, unknown>; exp?: number; b?: string } {
  const parts = state.split('.');
  expect(parts[0]).toBe('v1');
  expect(parts).toHaveLength(3);
  return JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as {
    p: Record<string, unknown>;
    exp?: number;
    b?: string;
  };
}

interface Setup {
  owner: Session;
  slug: string;
  artifactId: string;
  token: string;
}

async function setup(env: Record<string, string> = {}): Promise<Setup> {
  harness = await createHarness({
    env: {
      POLICY_AGENT_SHARE_CONFIRMATION: 'all',
      POLICY_PUBLIC_LINKS: 'true',
      CAP_STORAGE: 'true',
      ...env,
    },
  });
  const owner = await signIn(harness, 'approval-owner@example.com');
  const artifact = await createArtifact(harness, owner, {
    title: 'Approval Secret Title',
    content: '# Approval Secret Content\n',
  });
  const token = await mintToken(harness, owner.userId, AGENT_SCOPES);
  return { owner, slug: artifact.slug, artifactId: artifact.id, token };
}

async function startShare(h: Harness, setupData: Setup, email: string): Promise<ApprovalStart> {
  const reply = await rawCall(h, setupData.token, 'curio_share', {
    artifact: setupData.slug,
    emails: [email],
    role: 'viewer',
  });
  return expectInputRequired(reply);
}

async function mintOauthToken(
  h: Harness,
  userId: string,
  oauthClientId: string,
  name: string,
): Promise<{ token: string; id: string }> {
  const token = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
  const id = crypto.randomUUID();
  const record: ApiToken = {
    id,
    userId,
    kind: 'oauth',
    name,
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes: [...ALL_SCOPES],
    artifactScopeJson: null,
    oauthClientId,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await h.repo.insertToken(record);
  return { token, id };
}

function appFetch(h: Harness): FetchLike {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    return h.app.fetch(new Request(url, init));
  };
}

const GATEWAY_SECRET = 'gateway-hmac-secret-that-is-long-enough-32';
const GATEWAY_ISSUER = 'https://aperture.example.com';
const GATEWAY_AUDIENCE = 'curio';

function pluginEnv(): Record<string, string> {
  return {
    AUTH_MODE: 'plugin',
    AUTH_PLUGIN: 'gateway-assertion',
    GATEWAY_JWT_SECRET: GATEWAY_SECRET,
    GATEWAY_JWT_ISSUER: GATEWAY_ISSUER,
    GATEWAY_JWT_AUDIENCE: GATEWAY_AUDIENCE,
    POLICY_AGENT_SHARE_CONFIRMATION: 'all',
    POLICY_PUBLIC_LINKS: 'true',
    CAP_STORAGE: 'true',
  };
}

async function gatewayAuthHeader(claims: Record<string, unknown>): Promise<Record<string, string>> {
  const assertion = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(GATEWAY_ISSUER)
    .setAudience(GATEWAY_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(GATEWAY_SECRET));
  return { 'x-curio-assertion': assertion };
}

/** Cookie session for a provisioned user in plugin deployments (no local-login route). */
async function pluginSession(h: Harness, email: string): Promise<Session> {
  const user = await h.curio.deps.auth.provisionUser(email);
  const session = await h.curio.deps.auth.createSession(user, {}, null, 'oidc');
  return { cookie: session.token, userId: user.id, email: user.email };
}

async function rawPluginCall(
  h: Harness,
  assertionHeader: Record<string, string>,
  name: string,
  args: Record<string, unknown>,
  options: RawCallOptions = {},
): Promise<RpcReply> {
  return rawToolsCall(h, assertionHeader, name, args, options);
}

async function connectModern(
  h: Harness,
  token: string,
  options: { name?: string; capabilities?: Record<string, unknown> } = {},
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: appFetch(h),
  });
  const client = new Client(
    { name: options.name ?? 'official-approval-host', version: '1.0.0' },
    {
      capabilities: options.capabilities ?? { elicitation: {} },
      versionNegotiation: { mode: 'auto' },
      logger: { debug: () => undefined, warn: () => undefined },
    },
  );
  await client.connect(transport);
  closers.push(async () => {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  });
  return client;
}

/* ---------------------------------------------------------------------------------------------- */
/* Official v2 client: one auto-fulfilled multi-round-trip approval                                */
/* ---------------------------------------------------------------------------------------------- */

describe('modern HL-2 inline approval', () => {
  it('official v2 client approves a gated share through input_required', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const client = await connectModern(h, setupData.token, { name: 'approval-host' });
    let prompted: { message: string; schema: Record<string, unknown> } | undefined;
    client.setRequestHandler('elicitation/create', async (request) => {
      const params = request.params;
      if (!('requestedSchema' in params)) throw new Error('expected a form elicitation');
      prompted = {
        message: params.message,
        schema: params.requestedSchema as Record<string, unknown>,
      };
      return { action: 'accept', content: { decision: 'allow' } };
    });

    const result = await client.callTool({
      name: 'curio_share',
      arguments: { artifact: setupData.slug, emails: ['client-approved@example.com'], role: 'viewer' },
    });
    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(structured(result as Record<string, unknown>).results).toEqual([
      expect.objectContaining({ email: 'client-approved@example.com', status: 'invited' }),
    ]);

    expect(prompted?.message).toContain('client-approved@example.com');
    expect(prompted?.message).toContain('Approve this action? Code:');
    expect(prompted?.schema.required).toEqual(['decision']);
    expect(prompted?.schema.properties).toMatchObject({
      decision: { type: 'string', enum: ['allow', 'deny'] },
    });

    const artifact = await h.repo.findArtifactBySlug(setupData.slug);
    expect(await h.repo.findGrant(artifact!.id, 'client-approved@example.com')).toMatchObject({ status: 'pending' });
    const pending = await h.repo.listPendingActionsForUser(setupData.owner.userId, true);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.resolution).toBe('approved');
    const audits = await h.repo.listAudit({ artifactId: artifact!.id });
    const actions = audits.map((row) => row.action);
    expect(actions).toContain('confirmation.requested');
    expect(actions).toContain('confirmation.elicited_approved');
    expect(actions).not.toContain('mcp.tool_error');
    const approved = audits.find((row) => row.action === 'confirmation.elicited_approved')!;
    expect(approved.details).toMatchObject({
      channel: 'mcp_elicitation',
      client: 'approval-host',
      client_session_id: null,
      response_ms: expect.any(Number),
    });
    expect((approved.details as { response_ms: number }).response_ms).toBeGreaterThanOrEqual(0);
  });

  it('official v2 client accept with empty content falls back to the confirmation URL', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const client = await connectModern(h, setupData.token, { name: 'empty-accept-host' });
    client.setRequestHandler('elicitation/create', async () => ({ action: 'accept' }));

    const result = await client.callTool({
      name: 'curio_share',
      arguments: { artifact: setupData.slug, emails: ['empty-accept@example.com'], role: 'viewer' },
    });
    const body = structured(result as Record<string, unknown>);
    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(body.status).toBe('pending_confirmation');
    expect(String(body.confirmation_url)).toContain('/confirm/');
    expect(body.code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    const artifact = await h.repo.findArtifactBySlug(setupData.slug);
    expect(await h.repo.findGrant(artifact!.id, 'empty-accept@example.com')).toBeUndefined();
    const pending = await h.repo.listPendingActionsForUser(setupData.owner.userId, true);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.resolution ?? null).toBeNull();
    const actions = (await h.repo.listAudit({ artifactId: artifact!.id })).map((row) => row.action);
    expect(actions).not.toContain('confirmation.elicited_approved');
    expect(actions).not.toContain('confirmation.elicited_denied');
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Share approve / deny / cancel and malformed answers over raw HTTP                              */
/* ---------------------------------------------------------------------------------------------- */

describe('modern approval answers', () => {
  it('approves a share once and writes the DB effect and audit rows', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const start = await startShare(h, setupData, 'raw-approved@example.com');
    const pending = await h.repo.listPendingActionsForUser(setupData.owner.userId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.resolution ?? null).toBeNull();
    // Nothing executed on the first round.
    expect(await h.repo.findGrant(setupData.artifactId, 'raw-approved@example.com')).toBeUndefined();

    const retry = await rawCall(
      h,
      setupData.token,
      'curio_share',
      { artifact: setupData.slug, emails: ['raw-approved@example.com'], role: 'viewer' },
      { requestState: start.state, inputResponses: answer('allow') },
    );
    const result = completeResult(retry);
    expect(result.isError).toBeFalsy();
    expect(structured(result).results).toEqual([
      expect.objectContaining({ email: 'raw-approved@example.com', status: 'invited' }),
    ]);
    expect(await h.repo.findGrant(setupData.artifactId, 'raw-approved@example.com')).toMatchObject({ status: 'pending' });
    const resolved = await h.repo.listPendingActionsForUser(setupData.owner.userId, true);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.resolution).toBe('approved');
    const audits = await h.repo.listAudit({ artifactId: setupData.artifactId });
    expect(audits.map((row) => row.action)).toEqual(
      expect.arrayContaining(['confirmation.requested', 'confirmation.elicited_approved', 'share.invited']),
    );
    expect(audits.map((row) => row.action)).not.toContain('mcp.tool_error');
    const elicited = audits.filter((row) => row.action === 'confirmation.elicited_approved');
    expect(elicited).toHaveLength(1);
    expect(elicited[0]?.details).toMatchObject({
      channel: 'mcp_elicitation',
      client: 'approval-host',
      client_session_id: null,
      response_ms: expect.any(Number),
    });
  });

  it('denies and cancels with legacy confirmation_denied semantics', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    for (const [index, answerValue] of [
      { confirmation: { action: 'accept', content: { decision: 'deny' } } },
      { confirmation: { action: 'cancel' } },
    ].entries()) {
      const email = `denied-${index}@example.com`;
      const start = await startShare(h, setupData, email);
      const retry = await rawCall(
        h,
        setupData.token,
        'curio_share',
        { artifact: setupData.slug, emails: [email], role: 'viewer' },
        { requestState: start.state, inputResponses: answerValue },
      );
      const result = completeResult(retry);
      expect(result.isError, retry.text).toBe(true);
      expect(structured(result)).toMatchObject({ error: 'confirmation_denied', kind: 'share' });
      expect(await h.repo.findGrant(setupData.artifactId, email)).toBeUndefined();
    }
    const pending = await h.repo.listPendingActionsForUser(setupData.owner.userId, true);
    expect(pending).toHaveLength(2);
    expect(pending.every((row) => row.resolution === 'denied')).toBe(true);
    const actions = (await h.repo.listAudit({ artifactId: setupData.artifactId })).map((row) => row.action);
    expect(actions.filter((action) => action === 'confirmation.elicited_denied')).toHaveLength(2);
  });

  it('falls back to the still-open URL for missing, malformed or unexpected responses, then accepts a valid retry', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const email = 'bad-answer@example.com';
    const start = await startShare(h, setupData, email);
    const pending = (await h.repo.listPendingActionsForUser(setupData.owner.userId))[0!];
    const args = { artifact: setupData.slug, emails: [email], role: 'viewer' };
    const malformed: Record<string, unknown>[] = [
      {},
      { other: { action: 'accept', content: { decision: 'allow' } } },
      { confirmation: { roots: [] } },
      { confirmation: { action: 'accept', content: {} } },
      { confirmation: { action: 'accept', content: { decision: 'maybe' } } },
    ];
    for (const responses of malformed) {
      const reply = await rawCall(h, setupData.token, 'curio_share', args, {
        requestState: start.state,
        inputResponses: responses,
      });
      const result = completeResult(reply);
      expect(result.isError, reply.text).toBeFalsy();
      const body = structured(result);
      expect(body.status, reply.text).toBe('pending_confirmation');
      expect(body.confirmation_url).toBe(`http://localhost:3000/confirm/${pending!.id}`);
      expect(body.code).toBe(pending!.code);
    }
    expect(await h.repo.findGrant(setupData.artifactId, email)).toBeUndefined();
    const stillOpen = await h.repo.listPendingActionsForUser(setupData.owner.userId, true);
    expect(stillOpen).toHaveLength(1);
    expect(stillOpen[0]?.resolution ?? null).toBeNull();
    expect((await h.repo.listAudit({ artifactId: setupData.artifactId })).map((row) => row.action)).not.toContain(
      'confirmation.elicited_approved',
    );

    // The same state still works for a valid answer while the action is open.
    const valid = await rawCall(h, setupData.token, 'curio_share', args, {
      requestState: start.state,
      inputResponses: answer('allow'),
    });
    const validResult = completeResult(valid);
    expect(validResult.isError, valid.text).toBeFalsy();
    expect(await h.repo.findGrant(setupData.artifactId, email)).toMatchObject({ status: 'pending' });
  });

  it('contains only ids, a hash and timestamps in the signed requestState', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const email = 'state-secret@example.com';
    const start = await startShare(h, setupData, email);
    const decoded = decodeRequestState(start.state);
    expect(Object.keys(decoded.p).sort()).toEqual(['action', 'args', 'cred', 'exp', 'iat', 'tool', 'uid', 'v']);
    const serialized = JSON.stringify(decoded);
    expect(serialized).not.toContain('Approval Secret Title');
    expect(serialized).not.toContain('Approval Secret Content');
    expect(serialized).not.toContain(email);
    expect(serialized).not.toContain('raw-approved');
    expect(decoded.p.args).toMatch(/^[a-f0-9]{64}$/);
    expect(decoded.p.action).toBe((await h.repo.listPendingActionsForUser(setupData.owner.userId))[0]?.id);
    // The prompt still carries the summary/email like legacy elicitation.
    const request = start.inputRequests.confirmation as {
      params: { message: string; requestedSchema: { required: string[] } };
    };
    expect(request.params.message).toContain(email);
    expect(request.params.requestedSchema.required).toContain('decision');
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Public link, delete and capability gates                                                       */
/* ---------------------------------------------------------------------------------------------- */

describe('modern approval across gated actions', () => {
  it('approves, denies and cancels a public-link toggle', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const cases = [
      { label: 'approve', responses: answer('allow'), expectedPublic: true },
      { label: 'deny', responses: { confirmation: { action: 'accept', content: { decision: 'deny' } } }, expectedPublic: false },
      { label: 'cancel', responses: { confirmation: { action: 'cancel' } }, expectedPublic: false },
    ];
    for (const testCase of cases) {
      const artifact = await createArtifact(h, setupData.owner, {
        title: `Public ${testCase.label}`,
        content: '# public\n',
      });
      const args = { artifact: artifact.slug, public: true };
      const start = expectInputRequired(await rawCall(h, setupData.token, 'curio_set_governance', args));
      const before = await h.repo.findArtifactBySlug(artifact.slug);
      expect(before?.public, testCase.label).toBe(false);
      expect((await h.repo.listAudit({ artifactId: artifact.id })).map((row) => row.action)).not.toContain(
        'mcp.tool_error',
      );
      const retry = await rawCall(h, setupData.token, 'curio_set_governance', args, {
        requestState: start.state,
        inputResponses: testCase.responses,
      });
      const result = completeResult(retry);
      const after = await h.repo.findArtifactBySlug(artifact.slug);
      expect(after?.public, testCase.label).toBe(testCase.expectedPublic);
      const pending = await h.repo.listPendingActionsForUser(setupData.owner.userId, true);
      const row = pending.find((item) => item.artifactId === artifact.id)!;
      if (testCase.expectedPublic) {
        expect(result.isError).toBeFalsy();
        expect(row.resolution).toBe('approved');
        expect((await h.repo.listAudit({ artifactId: artifact.id })).map((entry) => entry.action)).toContain(
          'confirmation.elicited_approved',
        );
      } else {
        expect(result.isError, retry.text).toBe(true);
        expect(structured(result)).toMatchObject({ error: 'confirmation_denied', kind: 'public_link' });
        expect(row.resolution).toBe('denied');
        expect((await h.repo.listAudit({ artifactId: artifact.id })).map((entry) => entry.action)).toContain(
          'confirmation.elicited_denied',
        );
      }
    }
  });

  it('approves, denies and cancels a delete with other grantees', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const cases = [
      { label: 'approve', responses: answer('allow'), expectedDeleted: true },
      { label: 'deny', responses: { confirmation: { action: 'accept', content: { decision: 'deny' } } }, expectedDeleted: false },
      { label: 'cancel', responses: { confirmation: { action: 'cancel' } }, expectedDeleted: false },
    ];
    for (const testCase of cases) {
      const artifact = await createArtifact(h, setupData.owner, {
        title: `Delete ${testCase.label}`,
        content: '# delete\n',
      });
      await grant(h, artifact.id, 'delete-grantee@example.com', 'viewer');
      const args = { artifact: artifact.slug };
      const start = expectInputRequired(await rawCall(h, setupData.token, 'curio_delete', args));
      expect(await h.repo.findArtifactBySlug(artifact.slug), testCase.label).toBeDefined();
      expect((await h.repo.listAudit({ artifactId: artifact.id })).map((row) => row.action)).not.toContain(
        'mcp.tool_error',
      );
      const retry = await rawCall(h, setupData.token, 'curio_delete', args, {
        requestState: start.state,
        inputResponses: testCase.responses,
      });
      const result = completeResult(retry);
      const alive = await h.repo.findArtifactBySlug(artifact.slug);
      expect(Boolean(alive), testCase.label).toBe(!testCase.expectedDeleted);
      const pending = (await h.repo.listPendingActionsForUser(setupData.owner.userId, true)).find(
        (item) => item.artifactId === artifact.id,
      )!;
      if (testCase.expectedDeleted) {
        expect(result.isError).toBeFalsy();
        expect(structured(result)).toMatchObject({ status: 'deleted', slug: artifact.slug });
        expect(pending.resolution).toBe('approved');
      } else {
        expect(result.isError, retry.text).toBe(true);
        expect(structured(result)).toMatchObject({ error: 'confirmation_denied', kind: 'delete' });
        expect(pending.resolution).toBe('denied');
      }
    }
  });

  it('approves, denies and cancels a capability addition through curio_update', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const cases = [
      { label: 'approve', responses: answer('allow'), expectedStorage: true },
      { label: 'deny', responses: { confirmation: { action: 'accept', content: { decision: 'deny' } } }, expectedStorage: false },
      { label: 'cancel', responses: { confirmation: { action: 'cancel' } }, expectedStorage: false },
    ];
    for (const testCase of cases) {
      const artifact = await createArtifact(h, setupData.owner, {
        title: `Capability ${testCase.label}`,
        content: '# capability v1\n',
      });
      await grant(h, artifact.id, 'capability-grantee@example.com', 'viewer');
      const args = {
        artifact: artifact.slug,
        parent_version: 1,
        capabilities: ['storage'],
        content: `# capability ${testCase.label}\n`,
      };
      const start = expectInputRequired(await rawCall(h, setupData.token, 'curio_update', args));
      expect((await h.repo.findArtifactBySlug(artifact.slug))?.currentVersion, testCase.label).toBe(1);
      expect((await h.repo.findArtifactBySlug(artifact.slug))?.capabilities, testCase.label).toEqual([]);
      expect((await h.repo.listAudit({ artifactId: artifact.id })).map((row) => row.action)).not.toContain(
        'mcp.tool_error',
      );
      const retry = await rawCall(h, setupData.token, 'curio_update', args, {
        requestState: start.state,
        inputResponses: testCase.responses,
      });
      const result = completeResult(retry);
      const after = await h.repo.findArtifactBySlug(artifact.slug);
      expect(after?.capabilities, testCase.label).toEqual(testCase.expectedStorage ? ['storage'] : []);
      expect(after?.currentVersion, testCase.label).toBe(testCase.expectedStorage ? 2 : 1);
      const pending = (await h.repo.listPendingActionsForUser(setupData.owner.userId, true)).find(
        (item) => item.artifactId === artifact.id,
      )!;
      if (testCase.expectedStorage) {
        expect(result.isError).toBeFalsy();
        expect(pending.resolution).toBe('approved');
        expect((await h.repo.listAudit({ artifactId: artifact.id })).map((row) => row.action)).toContain(
          'confirmation.elicited_approved',
        );
      } else {
        expect(result.isError, retry.text).toBe(true);
        expect(structured(result)).toMatchObject({ error: 'confirmation_denied', kind: 'capability' });
        expect(pending.resolution).toBe('denied');
        expect((await h.repo.listAudit({ artifactId: artifact.id })).map((row) => row.action)).toContain(
          'confirmation.elicited_denied',
        );
      }
    }
  });

  it('approves and denies a capability restored by curio_restore', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    for (const testCase of [
      { label: 'approve', responses: answer('allow'), expectedStorage: true },
      { label: 'deny', responses: { confirmation: { action: 'accept', content: { decision: 'deny' } } }, expectedStorage: false },
    ]) {
      const artifact = await createArtifact(h, setupData.owner, {
        title: `Restore ${testCase.label}`,
        content: '# restore v1\n',
        capabilities: ['storage'],
      });
      const removed = await webRequest(h, setupData.owner, `/api/v1/artifacts/${artifact.slug}`, {
        method: 'PUT',
        body: { content: '# restore v2\n', capabilities: [], parent_version: 1 },
      });
      expect(removed.status, JSON.stringify(removed.body)).toBe(200);
      await grant(h, artifact.id, 'restore-grantee@example.com', 'viewer');
      const args = { artifact: artifact.slug, version: 1 };
      const start = expectInputRequired(await rawCall(h, setupData.token, 'curio_restore', args));
      expect((await h.repo.findArtifactBySlug(artifact.slug))?.currentVersion, testCase.label).toBe(2);
      const retry = await rawCall(h, setupData.token, 'curio_restore', args, {
        requestState: start.state,
        inputResponses: testCase.responses,
      });
      const result = completeResult(retry);
      const after = await h.repo.findArtifactBySlug(artifact.slug);
      expect(after?.capabilities, testCase.label).toEqual(testCase.expectedStorage ? ['storage'] : []);
      expect(after?.currentVersion, testCase.label).toBe(testCase.expectedStorage ? 3 : 2);
      const pending = (await h.repo.listPendingActionsForUser(setupData.owner.userId, true)).find(
        (item) => item.artifactId === artifact.id,
      )!;
      if (testCase.expectedStorage) {
        expect(result.isError).toBeFalsy();
        expect(pending.resolution).toBe('approved');
      } else {
        expect(result.isError, retry.text).toBe(true);
        expect(structured(result)).toMatchObject({ error: 'confirmation_denied', kind: 'capability' });
        expect(pending.resolution).toBe('denied');
      }
    }
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Signed requestState binding and failure modes                                                  */
/* ---------------------------------------------------------------------------------------------- */

describe('modern requestState verification', () => {
  it('rejects tampered, truncated, foreign-user, foreign-token, foreign-tool and changed-argument states', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const email = 'bound@example.com';
    const args = { artifact: setupData.slug, emails: [email], role: 'viewer' };
    const start = await startShare(h, setupData, email);
    const state = start.state;
    const dot = state.indexOf('.', 3);
    const flipAt = dot + 2;
    const tamperedChar = state[flipAt] === 'A' ? 'B' : 'A';
    const tampered = `${state.slice(0, flipAt)}${tamperedChar}${state.slice(flipAt + 1)}`;
    const secondSession = await signIn(h, 'foreign-approval-user@example.com');
    const foreignUserToken = await mintToken(h, secondSession.userId, AGENT_SCOPES);
    const foreignToken = await mintToken(h, setupData.owner.userId, AGENT_SCOPES, 'second-token');
    const cases: { label: string; token: string; name: string; args: Record<string, unknown>; state: string }[] = [
      { label: 'tampered', token: setupData.token, name: 'curio_share', args, state: tampered },
      { label: 'truncated', token: setupData.token, name: 'curio_share', args, state: state.slice(0, Math.floor(state.length / 2)) },
      { label: 'foreign-user', token: foreignUserToken, name: 'curio_share', args, state },
      { label: 'foreign-token', token: foreignToken, name: 'curio_share', args, state },
      {
        label: 'foreign-tool',
        token: setupData.token,
        name: 'curio_set_governance',
        args: { artifact: setupData.slug, public: true },
        state,
      },
      {
        label: 'changed-argument',
        token: setupData.token,
        name: 'curio_share',
        args: { artifact: setupData.slug, emails: ['changed@example.com'], role: 'viewer' },
        state,
      },
    ];
    for (const testCase of cases) {
      const reply = await rawCall(h, testCase.token, testCase.name, testCase.args, {
        requestState: testCase.state,
        inputResponses: answer('allow'),
      });
      expect(reply.body.error, `${testCase.label}: ${reply.text}`).toBeDefined();
      expect(reply.body.error?.code, testCase.label).toBe(-32602);
      // The wire never says why verification failed.
      expect(reply.body.error?.message, testCase.label).toBe('Invalid or expired requestState');
      expect(reply.body.error?.data, testCase.label).toEqual({ reason: 'invalid_request_state' });
    }
    expect(await h.repo.findGrant(setupData.artifactId, email)).toBeUndefined();
    const pending = await h.repo.listPendingActionsForUser(setupData.owner.userId, true);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.resolution ?? null).toBeNull();
    expect((await h.repo.listAudit({ artifactId: setupData.artifactId })).map((row) => row.action)).not.toContain(
      'confirmation.elicited_approved',
    );
  });

  it('rejects an expired requestState once the ten-minute window has passed', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const email = 'expired-state@example.com';
    const args = { artifact: setupData.slug, emails: [email], role: 'viewer' };
    const start = await startShare(h, setupData, email);
    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    let reply: RpcReply;
    try {
      vi.setSystemTime(now + 11 * 60 * 1000);
      reply = await rawCall(h, setupData.token, 'curio_share', args, {
        requestState: start.state,
        inputResponses: answer('allow'),
      });
    } finally {
      vi.useRealTimers();
    }
    expect(reply.body.error, reply.text).toBeDefined();
    expect(reply.body.error?.code).toBe(-32602);
    expect(reply.body.error?.message).toBe('Invalid or expired requestState');
    expect(await h.repo.findGrant(setupData.artifactId, email)).toBeUndefined();
    const pending = await h.repo.listPendingActionsForUser(setupData.owner.userId, true);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.resolution ?? null).toBeNull();
  });

  it('reports an already expired pending row through lostDecisionError', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const email = 'expired-row@example.com';
    const args = { artifact: setupData.slug, emails: [email], role: 'viewer' };
    const start = await startShare(h, setupData, email);
    const pending = (await h.repo.listPendingActionsForUser(setupData.owner.userId))[0]!;
    await h.db.run(sql`UPDATE pending_actions SET expires_at = ${Date.now() - 1000} WHERE id = ${pending.id}`);
    const reply = await rawCall(h, setupData.token, 'curio_share', args, {
      requestState: start.state,
      inputResponses: answer('allow'),
    });
    const result = completeResult(reply);
    expect(result.isError, reply.text).toBe(true);
    expect(structured(result)).toMatchObject({ error: 'confirmation_expired', kind: 'share' });
    expect(await h.repo.findGrant(setupData.artifactId, email)).toBeUndefined();
  });

  it('accepts a rotated OAuth access token from the same client', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const first = await mintOauthToken(h, setupData.owner.userId, 'oauth-client-1', 'oauth-access-1');
    const second = await mintOauthToken(h, setupData.owner.userId, 'oauth-client-1', 'oauth-access-2');
    const email = 'rotated-oauth@example.com';
    const args = { artifact: setupData.slug, emails: [email], role: 'viewer' };
    const start = expectInputRequired(await rawCall(h, first.token, 'curio_share', args));
    const reply = await rawCall(h, second.token, 'curio_share', args, {
      requestState: start.state,
      inputResponses: answer('allow'),
    });
    const result = completeResult(reply);
    expect(result.isError, reply.text).toBeFalsy();
    expect(await h.repo.findGrant(setupData.artifactId, email)).toMatchObject({ status: 'pending' });
    const pending = await h.repo.listPendingActionsForUser(setupData.owner.userId, true);
    expect(pending[0]?.resolution).toBe('approved');
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Single use, concurrent retries and web-first decisions                                         */
/* ---------------------------------------------------------------------------------------------- */

describe('modern approval single-use guarantees', () => {
  it('executes once for ten parallel retries and replays never queue or prompt again', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const email = 'parallel@example.com';
    const args = { artifact: setupData.slug, emails: [email], role: 'viewer' };
    const start = await startShare(h, setupData, email);
    const replies = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        rawCall(h, setupData.token, 'curio_share', args, {
          requestState: start.state,
          inputResponses: answer('allow'),
          id: 100 + index,
        }),
      ),
    );
    const outcomes = replies.map((reply) => {
      const result = completeResult(reply);
      return { isError: result.isError === true, body: structured(result) };
    });
    expect(outcomes.filter((outcome) => !outcome.isError)).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.body.error === 'confirmation_conflict')).toHaveLength(9);

    const replay = await rawCall(h, setupData.token, 'curio_share', args, {
      requestState: start.state,
      inputResponses: answer('allow'),
    });
    const replayResult = completeResult(replay);
    expect(replayResult.isError, replay.text).toBe(true);
    expect(structured(replayResult)).toMatchObject({ error: 'confirmation_conflict', kind: 'share' });

    const pending = await h.repo.listPendingActionsForUser(setupData.owner.userId, true);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.resolution).toBe('approved');
    const grants = await h.repo.listGrants(setupData.artifactId);
    expect(grants.filter((row) => row.principal === email)).toHaveLength(1);
    const actions = (await h.repo.listAudit({ artifactId: setupData.artifactId })).map((row) => row.action);
    expect(actions.filter((action) => action === 'confirmation.elicited_approved')).toHaveLength(1);
    expect(actions.filter((action) => action === 'share.invited')).toHaveLength(1);
  });

  it('reports a decision already approved or denied on the web through lostDecisionError', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const approveEmail = 'web-approved@example.com';
    const approveArgs = { artifact: setupData.slug, emails: [approveEmail], role: 'viewer' };
    const approvedStart = await startShare(h, setupData, approveEmail);
    const approvedPending = (await h.repo.listPendingActionsForUser(setupData.owner.userId))[0]!;
    const webApproval = await webRequest(h, setupData.owner, `/api/v1/confirmations/${approvedPending.id}/approve`, {
      method: 'POST',
    });
    expect(webApproval.status, JSON.stringify(webApproval.body)).toBe(200);
    const approvedRetry = await rawCall(h, setupData.token, 'curio_share', approveArgs, {
      requestState: approvedStart.state,
      inputResponses: answer('allow'),
    });
    const approvedResult = completeResult(approvedRetry);
    expect(approvedResult.isError, approvedRetry.text).toBe(true);
    expect(structured(approvedResult)).toMatchObject({ error: 'confirmation_conflict', kind: 'share' });

    const denyEmail = 'web-denied@example.com';
    const denyArgs = { artifact: setupData.slug, emails: [denyEmail], role: 'viewer' };
    const deniedStart = await startShare(h, setupData, denyEmail);
    const deniedPending = (await h.repo.listPendingActionsForUser(setupData.owner.userId)).find(
      (row) => row.resolution === null,
    )!;
    const webDenial = await webRequest(h, setupData.owner, `/api/v1/confirmations/${deniedPending.id}/deny`, {
      method: 'POST',
    });
    expect(webDenial.status, JSON.stringify(webDenial.body)).toBe(200);
    const deniedRetry = await rawCall(h, setupData.token, 'curio_share', denyArgs, {
      requestState: deniedStart.state,
      inputResponses: answer('allow'),
    });
    const deniedResult = completeResult(deniedRetry);
    expect(deniedResult.isError, deniedRetry.text).toBe(true);
    expect(structured(deniedResult)).toMatchObject({ error: 'confirmation_denied', kind: 'share' });

    const grants = await h.repo.listGrants(setupData.artifactId);
    expect(grants.filter((row) => row.principal === approveEmail)).toHaveLength(1);
    expect(grants.filter((row) => row.principal === denyEmail)).toHaveLength(0);
    const actions = (await h.repo.listAudit({ artifactId: setupData.artifactId })).map((row) => row.action);
    expect(actions).toContain('confirmation.approved');
    expect(actions).toContain('confirmation.denied');
    expect(actions).not.toContain('confirmation.elicited_approved');
    expect(actions).not.toContain('confirmation.elicited_denied');
  });

  it('fails closed when the grant is revoked or parent_version is stale between rounds', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    // Grant revoked between rounds: the request is no longer gated -> conflict, no write.
    const revokedArtifact = await createArtifact(h, setupData.owner, {
      title: 'Revoked between rounds',
      content: '# revoked v1\n',
    });
    await grant(h, revokedArtifact.id, 'revoked-grantee@example.com', 'viewer');
    const revokedArgs = {
      artifact: revokedArtifact.slug,
      parent_version: 1,
      capabilities: ['storage'],
      content: '# revoked v2\n',
    };
    const revokedStart = expectInputRequired(await rawCall(h, setupData.token, 'curio_update', revokedArgs));
    const revoked = await webRequest(h, setupData.owner, `/api/v1/artifacts/${revokedArtifact.slug}/revoke`, {
      method: 'POST',
      body: { emails: ['revoked-grantee@example.com'] },
    });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    const revokedRetry = await rawCall(h, setupData.token, 'curio_update', revokedArgs, {
      requestState: revokedStart.state,
      inputResponses: answer('allow'),
    });
    const revokedResult = completeResult(revokedRetry);
    expect(revokedResult.isError, revokedRetry.text).toBe(true);
    expect(structured(revokedResult)).toMatchObject({ error: 'confirmation_conflict' });
    expect((await h.repo.findArtifactBySlug(revokedArtifact.slug))?.currentVersion).toBe(1);
    expect((await h.repo.findArtifactBySlug(revokedArtifact.slug))?.capabilities).toEqual([]);
    const revokedPending = (await h.repo.listPendingActionsForUser(setupData.owner.userId, true)).find(
      (row) => row.artifactId === revokedArtifact.id,
    )!;
    expect(revokedPending.resolution ?? null).toBeNull();

    // parent_version stale between rounds: the normal path rejects before the gate.
    const staleArtifact = await createArtifact(h, setupData.owner, {
      title: 'Stale between rounds',
      content: '# stale v1\n',
    });
    await grant(h, staleArtifact.id, 'stale-grantee@example.com', 'viewer');
    const staleArgs = {
      artifact: staleArtifact.slug,
      parent_version: 1,
      capabilities: ['storage'],
      content: '# stale v2\n',
    };
    const staleStart = expectInputRequired(await rawCall(h, setupData.token, 'curio_update', staleArgs));
    const concurrent = await webRequest(h, setupData.owner, `/api/v1/artifacts/${staleArtifact.slug}`, {
      method: 'PUT',
      body: { content: '# concurrent v2\n', parent_version: 1 },
    });
    expect(concurrent.status, JSON.stringify(concurrent.body)).toBe(200);
    const staleRetry = await rawCall(h, setupData.token, 'curio_update', staleArgs, {
      requestState: staleStart.state,
      inputResponses: answer('allow'),
    });
    const staleResult = completeResult(staleRetry);
    expect(staleResult.isError, staleRetry.text).toBe(true);
    expect(structured(staleResult)).toMatchObject({ error: 'version_conflict', current_version: 2, parent_version: 1 });
    const staleAfter = await h.repo.findArtifactBySlug(staleArtifact.slug);
    expect(staleAfter?.currentVersion).toBe(2);
    expect(staleAfter?.capabilities).toEqual([]);
    const stalePending = (await h.repo.listPendingActionsForUser(setupData.owner.userId, true)).find(
      (row) => row.artifactId === staleArtifact.id,
    )!;
    expect(stalePending.resolution ?? null).toBeNull();
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Capability/host gating, idempotency keys and rate limits                                        */
/* ---------------------------------------------------------------------------------------------- */

describe('modern approval eligibility', () => {
  it('falls back to the URL and email for a host outside ELICITATION_CLIENT_ALLOWLIST or without elicitation', async () => {
    const setupData = await setup({ ELICITATION_CLIENT_ALLOWLIST: 'allowed-host' });
    const h = harness as Harness;
    const blockedEmail = 'blocked-host@example.com';
    const blocked = completeResult(
      await rawCall(h, setupData.token, 'curio_share', { artifact: setupData.slug, emails: [blockedEmail], role: 'viewer' }, {
        clientName: 'blocked-host',
      } as RawCallOptions),
    );
    expect(blocked.isError).toBeFalsy();
    expect(structured(blocked)).toMatchObject({
      status: 'pending_confirmation',
      confirmation_url: expect.stringContaining('/confirm/'),
      code: expect.stringMatching(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/),
    });
    const noCapabilityEmail = 'no-capability@example.com';
    const noCapability = completeResult(
      await rawCall(
        h,
        setupData.token,
        'curio_share',
        { artifact: setupData.slug, emails: [noCapabilityEmail], role: 'viewer' },
        { clientName: 'allowed-host', capabilities: {} },
      ),
    );
    expect(structured(noCapability).status).toBe('pending_confirmation');

    const allowedEmail = 'allowed-host@example.com';
    const allowedArgs = { artifact: setupData.slug, emails: [allowedEmail], role: 'viewer' };
    const start = expectInputRequired(
      await rawCall(h, setupData.token, 'curio_share', allowedArgs, { clientName: 'allowed-host' }),
    );
    // A retry from a host that is no longer allowed falls back to the open URL, no execution.
    const retry = completeResult(
      await rawCall(h, setupData.token, 'curio_share', allowedArgs, {
        clientName: 'blocked-host',
        requestState: start.state,
        inputResponses: answer('allow'),
      }),
    );
    expect(structured(retry).status).toBe('pending_confirmation');
    expect(await h.repo.findGrant(setupData.artifactId, allowedEmail)).toBeUndefined();
    const grants = await h.repo.listGrants(setupData.artifactId);
    expect(grants.filter((row) => row.principal === blockedEmail)).toHaveLength(0);
    expect(grants.filter((row) => row.principal === noCapabilityEmail)).toHaveLength(0);
  });

  it('does not attempt inline approval for calls with an idempotency_key', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const email = 'idempotent-approval@example.com';
    const args = { artifact: setupData.slug, emails: [email], role: 'viewer', idempotency_key: 'approval-idem-1' };
    const first = completeResult(await rawCall(h, setupData.token, 'curio_share', args));
    expect(first.isError, JSON.stringify(first)).toBeFalsy();
    const body = structured(first);
    expect(body.status).toBe('pending_confirmation');
    expect(String(body.confirmation_url)).toContain('/confirm/');
    const pending = await h.repo.listPendingActionsForUser(setupData.owner.userId, true);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.resolution ?? null).toBeNull();

    const replay = completeResult(
      await rawCall(h, setupData.token, 'curio_share', args, {
        inputResponses: answer('allow'),
      }),
    );
    expect(structured(replay)).toMatchObject({ status: 'pending_confirmation', code: body.code });
    expect(await h.repo.findGrant(setupData.artifactId, email)).toBeUndefined();
    expect(await h.repo.listPendingActionsForUser(setupData.owner.userId, true)).toHaveLength(1);
  });

  it('confirms a share when agent_share_lock is set even if the global policy is off', async () => {
    const setupData = await setup({ POLICY_AGENT_SHARE_CONFIRMATION: 'off' });
    const h = harness as Harness;
    const locked = await webRequest(h, setupData.owner, `/api/v1/artifacts/${setupData.slug}/share-lock`, {
      method: 'POST',
      body: { agent_share_lock: true },
    });
    expect(locked.status, JSON.stringify(locked.body)).toBe(200);
    const email = 'locked-share@example.com';
    const args = { artifact: setupData.slug, emails: [email], role: 'viewer' };
    const start = expectInputRequired(await rawCall(h, setupData.token, 'curio_share', args));
    expect(await h.repo.findGrant(setupData.artifactId, email)).toBeUndefined();
    const retry = await rawCall(h, setupData.token, 'curio_share', args, {
      requestState: start.state,
      inputResponses: answer('allow'),
    });
    expect(completeResult(retry).isError, retry.text).toBeFalsy();
    expect(await h.repo.findGrant(setupData.artifactId, email)).toMatchObject({ status: 'pending' });
  });

  it('refuses inline approval for mixed governance updates that write before the public-link gate', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const locked = await webRequest(h, setupData.owner, `/api/v1/artifacts/${setupData.slug}/share-lock`, {
      method: 'POST',
      body: { agent_share_lock: true },
    });
    expect(locked.status, JSON.stringify(locked.body)).toBe(200);
    // Reset it to false so the mixed update below performs a real pre-gate write.
    const unlocked = await webRequest(h, setupData.owner, `/api/v1/artifacts/${setupData.slug}/share-lock`, {
      method: 'POST',
      body: { agent_share_lock: false },
    });
    expect(unlocked.status, JSON.stringify(unlocked.body)).toBe(200);
    const result = completeResult(
      await rawCall(h, setupData.token, 'curio_set_governance', {
        artifact: setupData.slug,
        public: true,
        agent_share_lock: true,
      }),
    );
    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(structured(result)).toMatchObject({ status: 'pending_confirmation' });
    const artifact = await h.repo.findArtifactBySlug(setupData.slug);
    expect(artifact?.agentShareLock).toBe(true);
    expect(artifact?.public).toBe(false);
  });

  it('charges HL-4 once for the approval pair and still bounds first-round attempts', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const approvedArgs = { artifact: setupData.slug, emails: ['rate-approved@example.com'], role: 'viewer' };
    const start = expectInputRequired(await rawCall(h, setupData.token, 'curio_share', approvedArgs));
    const approved = completeResult(
      await rawCall(h, setupData.token, 'curio_share', approvedArgs, {
        requestState: start.state,
        inputResponses: answer('allow'),
      }),
    );
    expect(approved.isError, JSON.stringify(approved)).toBeFalsy();
    const openStates: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      const email = `rate-${index}@example.com`;
      const reply = await rawCall(h, setupData.token, 'curio_share', {
        artifact: setupData.slug,
        emails: [email],
        role: 'viewer',
      });
      openStates.push(expectInputRequired(reply).state);
    }
    const blocked = completeResult(
      await rawCall(h, setupData.token, 'curio_share', {
        artifact: setupData.slug,
        emails: ['rate-blocked@example.com'],
        role: 'viewer',
      }),
    );
    expect(blocked.isError, JSON.stringify(blocked)).toBe(true);
    expect(structured(blocked)).toMatchObject({ error: 'rate_limited', rule: 'pending_action_token', limit: 10 });
    expect(await h.repo.listPendingActionsForUser(setupData.owner.userId, true)).toHaveLength(10);

    // Repeated malformed retries stay bounded to the one open action and never execute.
    const openArgs = { artifact: setupData.slug, emails: ['rate-0@example.com'], role: 'viewer' };
    for (let index = 0; index < 12; index += 1) {
      const retry = completeResult(
        await rawCall(h, setupData.token, 'curio_share', openArgs, {
          requestState: openStates[0],
          inputResponses: {},
        }),
      );
      expect(retry.isError, JSON.stringify(retry)).toBeFalsy();
      expect(structured(retry).status).toBe('pending_confirmation');
    }
    expect(await h.repo.findGrant(setupData.artifactId, 'rate-0@example.com')).toBeUndefined();
    expect(await h.repo.listPendingActionsForUser(setupData.owner.userId, true)).toHaveLength(10);
  });
});

describe('modern approval with a plugin identity', () => {
  it('uses the confirmation URL and notice instead of a doomed inline suspension for share and delete', async () => {
    harness = await createHarness({ env: pluginEnv() });
    const h = harness;
    const owner = await pluginSession(h, 'plugin-approval-owner@example.com');
    const artifact = await createArtifact(h, owner, { title: 'Plugin share', content: '# plugin\n' });
    const plugin = h.curio.deps.identityPlugin;
    expect(plugin).not.toBeNull();
    const notices: { kind: string; toEmail: string; url: string; code?: string }[] = [];
    plugin!.notify = async (notice) => {
      notices.push(notice);
    };
    const headers = await gatewayAuthHeader({
      sub: 'gw-plugin-owner',
      email: owner.email,
      scp: 'curio:read curio:write curio:share curio:delete',
    });

    const share = await rawPluginCall(h, headers, 'curio_share', {
      artifact: artifact.slug,
      emails: ['plugin-invitee@example.com'],
      role: 'viewer',
    });
    const shareResult = completeResult(share);
    expect(shareResult.isError, share.text).toBeFalsy();
    expect(structured(shareResult)).toMatchObject({
      status: 'pending_confirmation',
      confirmation_url: expect.stringContaining('/confirm/'),
      code: expect.stringMatching(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/),
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'confirmation',
      toEmail: owner.email,
      url: String(structured(shareResult).confirmation_url),
      code: structured(shareResult).code,
    });
    expect(await h.repo.findGrant(artifact.id, 'plugin-invitee@example.com')).toBeUndefined();
    const sharePending = await h.repo.listPendingActionsForUser(owner.userId, true);
    expect(sharePending).toHaveLength(1);
    expect(sharePending[0]?.resolution ?? null).toBeNull();
    expect((await h.repo.listAudit({ artifactId: artifact.id })).map((row) => row.action)).toContain(
      'confirmation.requested',
    );

    const deleteArtifact = await createArtifact(h, owner, { title: 'Plugin delete', content: '# delete\n' });
    await grant(h, deleteArtifact.id, 'plugin-grantee@example.com', 'viewer');
    const deleted = await rawPluginCall(h, headers, 'curio_delete', { artifact: deleteArtifact.slug });
    const deleteResult = completeResult(deleted);
    expect(deleteResult.isError, deleted.text).toBeFalsy();
    expect(structured(deleteResult)).toMatchObject({
      status: 'pending_confirmation',
      confirmation_url: expect.stringContaining('/confirm/'),
      code: expect.stringMatching(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/),
    });
    expect(notices).toHaveLength(2);
    expect(notices[1]).toMatchObject({
      kind: 'confirmation',
      toEmail: owner.email,
      url: String(structured(deleteResult).confirmation_url),
      code: structured(deleteResult).code,
    });
    expect(await h.repo.findArtifactBySlug(deleteArtifact.slug)).toBeDefined();
    expect(await h.repo.listPendingActionsForUser(owner.userId, true)).toHaveLength(2);
  });
});

describe('modern retry fields on ungated calls', () => {
  it('ignores inputResponses and rejects requestState without touching ungated tool arguments', async () => {
    const setupData = await setup();
    const h = harness as Harness;
    const created = completeResult(
      await rawCall(
        h,
        setupData.token,
        'curio_create',
        { title: 'Ungated with responses', type: 'text/markdown', content: '# ungated\n' },
        { inputResponses: answer('allow') },
      ),
    );
    expect(created.isError, JSON.stringify(created)).toBeFalsy();
    expect(structured(created)).toMatchObject({ version: 1 });
    const artifact = await h.repo.findArtifactBySlug(String(structured(created).slug));
    expect(artifact?.title).toBe('Ungated with responses');

    const start = await startShare(h, setupData, 'state-on-ungated@example.com');
    const rejected = await rawCall(
      h,
      setupData.token,
      'curio_create',
      { title: 'Must not exist', type: 'text/markdown', content: '# nope\n' },
      { requestState: start.state, inputResponses: answer('allow') },
    );
    expect(rejected.body.error, rejected.text).toBeDefined();
    expect(rejected.body.error?.code).toBe(-32602);
    expect(await h.repo.findUserByEmail('approval-owner@example.com')).toBeDefined();
    const list = await h.repo.listArtifactsForOwner(setupData.owner.userId);
    expect(list.some((row) => row.title === 'Must not exist')).toBe(false);

    const garbage = await rawCall(
      h,
      setupData.token,
      'curio_whoami',
      {},
      { requestState: 'v1.bogus.bogus', inputResponses: answer('allow') },
    );
    expect(garbage.body.error, garbage.text).toBeDefined();
    expect(garbage.body.error?.code).toBe(-32602);
  });
});

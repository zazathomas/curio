/**
 * Phase 3 Milestone 17 — in-artifact AI calls (RT-6).
 *
 * A mock OpenAI-compatible upstream proves streaming, budget enforcement, consent-free
 * server behavior, disabled tool use, and that prompts/BYOK keys never reach logs, audit
 * rows, or error bodies.
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import type { Logger } from '../src/logger.js';
import { utcDay, estimateTokens } from '../src/services/aiComplete.js';

const PROMPT = 'SECRET-PROMPT-TEXT-do-not-log-me';
const BYOK = 'sk-viewer-secret-key-should-never-be-logged';

let harness: Harness | undefined;
let upstreams: Server[] = [];

interface CapturedRequest {
  authorization: string | null;
  body: Record<string, unknown>;
}

async function mockModelServer(
  captured: CapturedRequest[],
  options: { fail?: boolean; usage?: boolean } = {},
): Promise<string> {
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      captured.push({
        authorization: req.headers.authorization ?? null,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      });
      if (options.fail) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream exploded' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const frames = ['Hel', 'lo ', 'world'];
      for (const frame of frames) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: frame } }] })}\n\n`);
      }
      if (options.usage !== false) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 } })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  upstreams.push(server);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return `http://127.0.0.1:${port}/v1`;
}

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  for (const server of upstreams) await new Promise<void>((resolve) => server.close(() => resolve()));
  upstreams = [];
});

/** Collect structured log lines so privacy assertions can scan the whole sink. */
function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const make = (): Logger => ({
    debug: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    info: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    warn: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    error: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    child: () => make(),
  });
  return { logger: make(), lines };
}

async function sessionFor(h: Harness, email: string): Promise<{ cookie: string; userId: string }> {
  const user = await h.curio.deps.auth.provisionUser(email);
  const session = await h.curio.deps.auth.createSession(user, {}, null, 'oidc');
  return { cookie: session.token, userId: user.id };
}

async function createAiArtifact(h: Harness, cookie: string, title = 'AI playground'): Promise<string> {
  const created = await jsonRequest(h.app, '/api/v1/artifacts', {
    method: 'POST',
    headers: { cookie: `curio_session=${cookie}` },
    body: JSON.stringify({
      type: 'text/html',
      title,
      content: '<div id="out"></div>',
      capabilities: ['ai.complete'],
    }),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return (created.body as { slug: string }).slug;
}

/** Minimal `text/event-stream` parser for the route response. */
function parseSse(text: string): { event: string; data: Record<string, unknown> }[] {
  return text
    .split('\n\n')
    .map((frame) => frame.trim())
    .filter((frame) => frame.length > 0)
    .map((frame) => {
      let event = 'message';
      const data: string[] = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trim());
      }
      return { event, data: data.length > 0 ? (JSON.parse(data.join('\n')) as Record<string, unknown>) : {} };
    });
}

describe('ai.complete proxy (RT-6)', () => {
  it('streams a completion, disables tool use upstream, and audits only metadata', async () => {
    const captured: CapturedRequest[] = [];
    const baseUrl = await mockModelServer(captured);
    const { logger, lines } = capturingLogger();
    harness = await createHarness({
      env: {
        CAP_AI_COMPLETE: 'true',
        MODEL_BASE_URL: baseUrl,
        MODEL_API_KEY: 'operator-key-123',
        MODEL_MODEL: 'mock-model',
        USER_DAILY_TOKENS: '5000',
      },
      logger,
    });
    const viewer = await sessionFor(harness, 'ai-viewer@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/complete`, {
      method: 'POST',
      headers: { cookie: `curio_session=${viewer.cookie}` },
      body: JSON.stringify({
        messages: [{ role: 'user', content: PROMPT }],
        system: 'be brief',
        max_tokens: 64,
      }),
    });
    expect(response.status, response.text).toBe(200);
    const events = parseSse(response.text);
    const deltas = events.filter((event) => event.event === 'delta').map((event) => String(event.data.text));
    expect(deltas.join('')).toBe('Hello world');
    const done = events.find((event) => event.event === 'done');
    expect(done?.data.remaining).toBe(5000 - 6);
    expect((done?.data.usage as { total_tokens: number }).total_tokens).toBe(6);

    // Upstream received no tool definitions and tool use is explicitly off.
    expect(captured).toHaveLength(1);
    const body = captured[0]!.body;
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBe('none');
    expect(body.model).toBe('mock-model');
    expect(captured[0]!.authorization).toBe('Bearer operator-key-123');

    // Zero prompt/completion logging: neither the log sink nor audit rows carry the text.
    expect(lines.join('\n')).not.toContain(PROMPT);
    const audit = await harness.repo.listAudit({ action: 'ai.complete' });
    expect(audit).toHaveLength(1);
    const serialized = JSON.stringify(audit[0]?.details ?? {});
    expect(serialized).not.toContain(PROMPT);
    expect(serialized).not.toContain('Hello world');
    expect(audit[0]?.details?.total_tokens).toBe(6);
    expect(audit[0]?.details?.model).toBe('mock-model');
  });

  it('blocks anonymous public-link visitors', async () => {
    const captured: CapturedRequest[] = [];
    const baseUrl = await mockModelServer(captured);
    harness = await createHarness({
      env: {
        CAP_AI_COMPLETE: 'true',
        POLICY_PUBLIC_LINKS: 'true',
        MODEL_BASE_URL: baseUrl,
        MODEL_API_KEY: 'operator-key-123',
      },
    });
    const owner = await sessionFor(harness, 'ai-owner@example.com');
    const slug = await createAiArtifact(harness, owner.cookie);
    await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/public`, {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ public: true }),
    });

    const anonymous = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/complete`, {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(anonymous.status).toBe(401);
    expect(captured).toHaveLength(0);
  });

  it('rejects when the daily token budget is exhausted, naming limit and remaining', async () => {
    const captured: CapturedRequest[] = [];
    const baseUrl = await mockModelServer(captured);
    harness = await createHarness({
      env: {
        CAP_AI_COMPLETE: 'true',
        MODEL_BASE_URL: baseUrl,
        MODEL_API_KEY: 'operator-key-123',
        USER_DAILY_TOKENS: '12',
      },
    });
    const viewer = await sessionFor(harness, 'budget@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    // Reserve the whole budget up front so the next call must be refused.
    await harness.repo.reserveAiTokens(viewer.userId, utcDay(Date.now()), 12, 12);

    const response = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/complete`, {
      method: 'POST',
      headers: { cookie: `curio_session=${viewer.cookie}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 10 }),
    });
    expect(response.status).toBe(429);
    const body = response.body as { error: string; limit: number; remaining: number };
    expect(body.error).toBe('budget_exceeded');
    expect(body.limit).toBe(12);
    expect(body.remaining).toBe(0);
    expect(captured).toHaveLength(0);
  });

  it('refunds the reservation when the upstream fails', async () => {
    const captured: CapturedRequest[] = [];
    const baseUrl = await mockModelServer(captured, { fail: true });
    harness = await createHarness({
      env: {
        CAP_AI_COMPLETE: 'true',
        MODEL_BASE_URL: baseUrl,
        MODEL_API_KEY: 'operator-key-123',
        USER_DAILY_TOKENS: '100',
      },
    });
    const viewer = await sessionFor(harness, 'refund@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/complete`, {
      method: 'POST',
      headers: { cookie: `curio_session=${viewer.cookie}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 40 }),
    });
    expect(response.status).toBe(502);
    expect((response.body as { error: string }).error).toBe('model_unavailable');
    expect(await harness.repo.getAiUsage(viewer.userId, utcDay(Date.now()))).toBe(0);
  });

  it('uses a viewer BYOK key when allowed, and never logs or audits it', async () => {
    const captured: CapturedRequest[] = [];
    const baseUrl = await mockModelServer(captured);
    const { logger, lines } = capturingLogger();
    harness = await createHarness({
      env: {
        CAP_AI_COMPLETE: 'true',
        MODEL_BASE_URL: baseUrl,
        ALLOW_VIEWER_BYOK: 'true',
        USER_DAILY_TOKENS: '100',
      },
      logger,
    });
    const viewer = await sessionFor(harness, 'byok@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/complete`, {
      method: 'POST',
      headers: { cookie: `curio_session=${viewer.cookie}`, 'x-curio-byok': BYOK },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status, response.text).toBe(200);
    expect(captured[0]!.authorization).toBe(`Bearer ${BYOK}`);
    expect(lines.join('\n')).not.toContain(BYOK);
    const audit = await harness.repo.listAudit({ action: 'ai.complete' });
    expect(JSON.stringify(audit[0]?.details ?? {})).not.toContain(BYOK);
    expect(audit[0]?.details?.byok).toBe(true);
  });

  it('refuses BYOK keys when policy disables them', async () => {
    const captured: CapturedRequest[] = [];
    const baseUrl = await mockModelServer(captured);
    harness = await createHarness({
      env: {
        CAP_AI_COMPLETE: 'true',
        MODEL_BASE_URL: baseUrl,
        MODEL_API_KEY: 'operator-key-123',
        ALLOW_VIEWER_BYOK: 'false',
      },
    });
    const viewer = await sessionFor(harness, 'byok-off@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    const response = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/complete`, {
      method: 'POST',
      headers: { cookie: `curio_session=${viewer.cookie}`, 'x-curio-byok': BYOK },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toBe('byok_disabled');
    expect(captured).toHaveLength(0);
  });

  it('estimates usage when the upstream omits a usage block', async () => {
    const captured: CapturedRequest[] = [];
    const baseUrl = await mockModelServer(captured, { usage: false });
    harness = await createHarness({
      env: {
        CAP_AI_COMPLETE: 'true',
        MODEL_BASE_URL: baseUrl,
        MODEL_API_KEY: 'operator-key-123',
        USER_DAILY_TOKENS: '1000',
      },
    });
    const viewer = await sessionFor(harness, 'estimate@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    const response = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/complete`, {
      method: 'POST',
      headers: { cookie: `curio_session=${viewer.cookie}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }], max_tokens: 32 }),
    });
    expect(response.status).toBe(200);
    const done = parseSse(response.text).find((event) => event.event === 'done');
    const usage = done?.data.usage as { total_tokens: number };
    expect(usage.total_tokens).toBe(estimateTokens('hello') + estimateTokens('Hello world'));
    // The unused reservation is refunded (only the estimate is metered).
    expect(await harness.repo.getAiUsage(viewer.userId, utcDay(Date.now()))).toBe(usage.total_tokens);
  });

  it('refuses to publish ai.complete when no model endpoint is configured (RT-2)', async () => {
    harness = await createHarness({ env: { CAP_AI_COMPLETE: 'true' } });
    const owner = await sessionFor(harness, 'rt2@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({
        type: 'text/html',
        title: 'No model',
        content: '<div></div>',
        capabilities: ['ai.complete'],
      }),
    });
    expect(created.status).toBe(422);
    expect((created.body as { error: string }).error).toBe('capability_blocked');
  });

  it('queues HL-2 confirmation when an agent adds ai.complete to a shared artifact', async () => {
    const captured: CapturedRequest[] = [];
    const baseUrl = await mockModelServer(captured);
    harness = await createHarness({
      env: {
        CAP_AI_COMPLETE: 'true',
        MODEL_BASE_URL: baseUrl,
        MODEL_API_KEY: 'operator-key-123',
      },
    });
    const owner = await sessionFor(harness, 'hl2-owner@example.com');
    const created = await jsonRequest(harness.app, '/api/v1/artifacts', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ type: 'text/html', title: 'Shared AI', content: '<div></div>' }),
    });
    const slug = (created.body as { slug: string }).slug;
    const artifact = await harness.repo.findArtifactBySlug(slug);
    await harness.repo.upsertGrant({
      id: crypto.randomUUID(),
      artifactId: artifact!.id,
      folderId: null,
      principalKind: 'email',
      principal: 'someone-else@example.com',
      role: 'viewer',
      status: 'active',
      invitedBy: owner.userId,
      invitedAt: Date.now(),
      acceptedAt: Date.now(),
      expiresAt: null,
    });
    const minted = await jsonRequest(harness.app, '/api/v1/tokens', {
      method: 'POST',
      headers: { cookie: `curio_session=${owner.cookie}` },
      body: JSON.stringify({ name: 'capability-agent', scopes: ['curio:read', 'curio:write'] }),
    });
    const token = (minted.body as { token: string }).token;
    const update = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ capabilities: ['ai.complete'], parent_version: 1 }),
    });
    expect(update.status, JSON.stringify(update.body)).toBe(200);
    const body = update.body as { pending_confirmation?: boolean; code?: string };
    expect(body.pending_confirmation).toBe(true);
    expect(body.code).toBeTruthy();
    const pending = await harness.repo.listPendingActionsForUser(owner.userId);
    expect(pending[0]?.kind).toBe('capability');
  });
});

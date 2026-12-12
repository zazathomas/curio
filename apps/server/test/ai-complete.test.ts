/**
 * Phase 3 Milestone 17 — in-artifact AI calls (RT-6) — and the Phase 1 total-token
 * reconciliation (curio-assessment.md 1.2).
 *
 * A mock OpenAI-compatible upstream proves streaming, budget enforcement over *total*
 * tokens (input plus output), settlement exactly once, cancellation, consent-free server
 * behavior, disabled tool use, and that prompts/BYOK keys never reach logs, audit rows, or
 * error bodies.
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { AI_MAX_TOKENS_CAP } from '@curio/shared';
import type { Logger } from '../src/logger.js';
import { ANONYMOUS, type Actor } from '../src/context.js';
import {
  DEFAULT_MAX_TOKENS,
  AiCompleteService,
  estimateRequestInputTokens,
  estimateTokens,
  utcDay,
} from '../src/services/aiComplete.js';

const PROMPT = 'SECRET-PROMPT-TEXT-do-not-log-me';
const BYOK = 'sk-viewer-secret-key-should-never-be-logged';
const COMPLETION = 'Hello world';

let harness: Harness | undefined;
let upstreams: Server[] = [];

interface CapturedRequest {
  authorization: string | null;
  body: Record<string, unknown>;
}

interface ModelScript {
  /** Answer with HTTP 500 before any stream starts. */
  fail?: boolean;
  /** Delta texts to stream; defaults to three frames spelling {@link COMPLETION}. */
  frames?: string[];
  /**
   * Usage block sent after the frames; `false` omits it. Defaults to 3 + 3 = 6. An array
   * holds the block for each successive request and repeats its last entry.
   */
  usage?: false | Record<string, unknown> | (false | Record<string, unknown>)[];
  /** Extra usage blocks streamed after `usage`, each in its own frame. */
  usageFrames?: unknown[];
  /** Drop the connection after the frames, without usage or `[DONE]`. */
  cut?: boolean;
  /** Hold the stream open after the first frame until the client goes away. */
  hang?: boolean;
  /** Hold every response until this resolves (concurrency tests). */
  wait?: Promise<void>;
}

interface ModelState {
  received: number;
  /** Requests whose connection the client closed before the response finished. */
  aborted: number;
}

const DEFAULT_USAGE = { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 };

async function mockModelServer(
  captured: CapturedRequest[],
  script: ModelScript = {},
): Promise<{ baseUrl: string; state: ModelState }> {
  const state: ModelState = { received: 0, aborted: 0 };
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      captured.push({
        authorization: req.headers.authorization ?? null,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      });
      state.received += 1;
      if (script.wait) await script.wait;
      if (res.destroyed) return;
      res.on('close', () => {
        if (!res.writableFinished) state.aborted += 1;
      });
      if (script.fail) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream exploded' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const frames = script.frames ?? ['Hel', 'lo ', 'world'];
      const lastFrame = frames.length - 1;
      for (const [index, frame] of frames.entries()) {
        const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: frame } }] })}\n\n`;
        // The cut only happens once the final frame has left this process.
        const written = script.cut && index === lastFrame ? () => res.destroy() : undefined;
        res.write(payload, written);
        // Leave the response open: nothing more arrives until the client disconnects.
        if (script.hang && index === 0) return;
      }
      if (script.cut) return;
      const usage = Array.isArray(script.usage)
        ? script.usage[Math.min(state.received - 1, script.usage.length - 1)]
        : (script.usage ?? DEFAULT_USAGE);
      if (usage !== false) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage })}\n\n`);
      }
      for (const usage of script.usageFrames ?? []) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  upstreams.push(server);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, state };
}

/** A port with nothing listening, for the "endpoint could not be reached" path. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  for (const server of upstreams) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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

function aiRequest(
  h: Harness,
  cookie: string,
  slug: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): ReturnType<typeof jsonRequest> {
  return jsonRequest(h.app, `/api/v1/artifacts/${slug}/complete`, {
    method: 'POST',
    headers: { cookie: `curio_session=${cookie}`, ...headers },
    body: JSON.stringify(body),
  });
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

interface AiAuditDetails {
  total_tokens: number;
  prompt_tokens: number;
  completion_tokens: number;
  remaining: number;
  estimated_input_tokens: number;
  reserved_tokens: number;
  usage_discrepancy: number;
  usage_source: 'upstream' | 'estimated';
  aborted: boolean;
  byok: boolean;
  model: string;
}

async function aiAudit(h: Harness): Promise<AiAuditDetails[]> {
  const rows = await h.repo.listAudit({ action: 'ai.complete' });
  return rows.map((row) => row.details as unknown as AiAuditDetails);
}

async function ledger(h: Harness, userId: string): Promise<number> {
  return h.repo.getAiUsage(userId, utcDay(Date.now()));
}

async function waitFor(check: () => void, timeout = 5000): Promise<void> {
  await vi.waitFor(check, { timeout, interval: 20 });
}

async function counters(h: Harness): Promise<Record<string, number>> {
  return h.curio.deps.metrics.snapshot().counters;
}

/** `abort` listeners still registered on a signal, as Node tracks them for `EventTarget`s. */
function abortListeners(signal: AbortSignal): number {
  return getEventListeners(signal, 'abort').length;
}

const COMPLETE_URL = (slug: string): string => `http://localhost:3000/api/v1/artifacts/${slug}/complete`;

const BASE_ENV = {
  CAP_AI_COMPLETE: 'true',
  MODEL_API_KEY: 'operator-key-123',
  MODEL_MODEL: 'mock-model',
};

describe('ai.complete proxy (RT-6)', () => {
  it('streams a completion, disables tool use upstream, and audits only metadata', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured);
    const { logger, lines } = capturingLogger();
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '5000' },
      logger,
    });
    const viewer = await sessionFor(harness, 'ai-viewer@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await aiRequest(harness, viewer.cookie, slug, {
      messages: [{ role: 'user', content: PROMPT }],
      system: 'be brief',
      max_tokens: 64,
    });
    expect(response.status, response.text).toBe(200);
    const events = parseSse(response.text);
    const deltas = events.filter((event) => event.event === 'delta').map((event) => String(event.data.text));
    expect(deltas.join('')).toBe(COMPLETION);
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
    // The system prompt travels as its own upstream message.
    expect(body.messages).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: PROMPT },
    ]);

    // Zero prompt/completion logging: neither the log sink nor audit rows carry the text.
    expect(lines.join('\n')).not.toContain(PROMPT);
    expect(lines.join('\n')).not.toContain(COMPLETION);
    const audit = await aiAudit(harness);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain(PROMPT);
    expect(JSON.stringify(audit[0])).not.toContain(COMPLETION);
    expect(audit[0]).toMatchObject({
      model: 'mock-model',
      prompt_tokens: 3,
      completion_tokens: 3,
      total_tokens: 6,
      remaining: 5000 - 6,
      usage_source: 'upstream',
      aborted: false,
      byok: false,
    });
  });

  it('blocks anonymous public-link visitors', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured);
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, POLICY_PUBLIC_LINKS: 'true' },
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

  it('refuses BYOK keys when policy disables them', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured);
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, ALLOW_VIEWER_BYOK: 'false' },
    });
    const viewer = await sessionFor(harness, 'byok-off@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    const response = await aiRequest(
      harness,
      viewer.cookie,
      slug,
      { messages: [{ role: 'user', content: 'hi' }] },
      { 'x-curio-byok': BYOK },
    );
    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toBe('byok_disabled');
    expect(JSON.stringify(response.body)).not.toContain(BYOK);
    expect(captured).toHaveLength(0);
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
    const { baseUrl } = await mockModelServer(captured);
    harness = await createHarness({ env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl } });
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

describe('ai.complete total-token budget (assessment 1.2)', () => {
  const input = (content: string) => ({ messages: [{ role: 'user' as const, content }] });

  describe('estimateRequestInputTokens', () => {
    it('counts each message with its role, framing and the reply priming', () => {
      // 3 (reply priming) + [4 (framing) + 1 (`user`) + 1 (`hi`)]
      expect(estimateRequestInputTokens(input('hi'))).toBe(9);
      // An assistant turn: 4 + ceil(9 / 4) role tokens + ceil(12 / 4) content tokens.
      expect(
        estimateRequestInputTokens({
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'Hello there!' },
          ],
        }),
      ).toBe(9 + 4 + 3 + 3);
    });

    it('counts the system prompt as a message of its own', () => {
      const { messages } = input('hi');
      const withoutSystem = estimateRequestInputTokens({ messages });
      const withSystem = estimateRequestInputTokens({ messages, system: 'be brief' });
      // 4 (framing) + ceil(6 / 4) role tokens + ceil(8 / 4) content tokens.
      expect(withoutSystem).toBe(9);
      expect(withSystem).toBe(9 + 8);
    });

    it('estimates every message on its own, so short messages are never merged', () => {
      const split = estimateRequestInputTokens({
        messages: [
          { role: 'user', content: 'ab' },
          { role: 'user', content: 'cd' },
        ],
      });
      const joined = estimateRequestInputTokens({ messages: [{ role: 'user', content: 'abcd' }] });
      // Each of `ab` and `cd` rounds up to a whole token and pays its own framing and role.
      expect(joined).toBe(9);
      expect(split).toBe(3 + (4 + 1 + 1) + (4 + 1 + 1));
    });
  });

  it('charges the reported 20 input + 3 output tokens although only 16 output tokens were allowed', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured, {
      usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 },
    });
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '100' },
    });
    const viewer = await sessionFor(harness, 'probe@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await aiRequest(harness, viewer.cookie, slug, {
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 16,
    });
    expect(response.status, response.text).toBe(200);
    expect(captured[0]!.body.max_tokens).toBe(16);

    const done = parseSse(response.text).find((event) => event.event === 'done');
    expect(done?.data.usage).toEqual({ prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 });
    // The reservation was 9 estimated input + 16 output; the real 23 replaces it uncapped.
    const audit = await aiAudit(harness);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      estimated_input_tokens: 9,
      reserved_tokens: 25,
      prompt_tokens: 20,
      completion_tokens: 3,
      total_tokens: 23,
      usage_discrepancy: -2,
      usage_source: 'upstream',
      aborted: false,
    });
    // Audit, `done` event and daily ledger agree on the charge and the remaining budget.
    const charged = 23;
    expect(await ledger(harness, viewer.userId)).toBe(charged);
    expect(audit[0]?.remaining).toBe(100 - charged);
    expect(done?.data.remaining).toBe(100 - charged);
    expect(done?.data.limit).toBe(100);
  });

  it('reserves the estimated input plus the requested output before any upstream work', async () => {
    const captured: CapturedRequest[] = [];
    const gate = deferred();
    const { baseUrl, state } = await mockModelServer(captured, { usage: false, wait: gate.promise });
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '1000' },
    });
    const viewer = await sessionFor(harness, 'reserve@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    const request = {
      messages: [
        { role: 'user' as const, content: 'First question' },
        { role: 'assistant' as const, content: 'An earlier answer' },
        { role: 'user' as const, content: 'Follow-up question' },
      ],
      system: 'You are a terse assistant.',
      max_tokens: 128,
    };
    const estimatedInput = estimateRequestInputTokens(request);

    const pending = aiRequest(harness, viewer.cookie, slug, request);
    // The ledger already holds input + output while the upstream is still thinking.
    await waitFor(() => expect(state.received).toBe(1));
    expect(await ledger(harness, viewer.userId)).toBe(estimatedInput + 128);
    expect(await aiAudit(harness)).toHaveLength(0);
    gate.resolve();
    const response = await pending;
    expect(response.status, response.text).toBe(200);

    expect(captured[0]!.body.max_tokens).toBe(128);
    const audit = await aiAudit(harness);
    expect(audit[0]?.estimated_input_tokens).toBe(estimatedInput);
    expect(audit[0]?.reserved_tokens).toBe(estimatedInput + 128);
    // Without a usage block the input estimate plus the delivered text is what gets charged.
    expect(audit[0]?.usage_source).toBe('estimated');
    const charged = estimatedInput + estimateTokens(COMPLETION);
    expect(audit[0]?.total_tokens).toBe(charged);
    expect(audit[0]?.usage_discrepancy).toBe(charged - (estimatedInput + 128));
    expect(await ledger(harness, viewer.userId)).toBe(charged);
    const done = parseSse(response.text).find((event) => event.event === 'done');
    expect(done?.data.remaining).toBe(1000 - charged);
  });

  it('clamps the output allowance to the budget left after the estimated input', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured);
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '200' },
    });
    const viewer = await sessionFor(harness, 'clamp@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    const estimatedInput = estimateRequestInputTokens(input('hi'));

    // Leave room for the input plus five output tokens.
    await harness.repo.reserveAiTokens(viewer.userId, utcDay(Date.now()), 200 - estimatedInput - 5, 200);
    const response = await aiRequest(harness, viewer.cookie, slug, { ...input('hi'), max_tokens: AI_MAX_TOKENS_CAP });
    expect(response.status, response.text).toBe(200);
    expect(captured[0]!.body.max_tokens).toBe(5);
    const audit = await aiAudit(harness);
    expect(audit[0]?.reserved_tokens).toBe(estimatedInput + 5);
    // 6 reported tokens: the input was over-estimated, so the difference is refunded.
    expect(audit[0]?.usage_discrepancy).toBe(6 - (estimatedInput + 5));
    expect(await ledger(harness, viewer.userId)).toBe(200 - estimatedInput - 5 + 6);
    expect(audit[0]?.remaining).toBe(200 - (200 - estimatedInput - 5 + 6));
  });

  it('rejects with budget_exceeded when fewer than one output token would fit, naming the numbers', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured);
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '12' },
    });
    const viewer = await sessionFor(harness, 'budget@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    // Reserve the whole budget up front so the next call must be refused.
    await harness.repo.reserveAiTokens(viewer.userId, utcDay(Date.now()), 12, 12);

    const response = await aiRequest(harness, viewer.cookie, slug, { ...input('hi'), max_tokens: 10 });
    expect(response.status).toBe(429);
    const body = response.body as { error: string; message: string; limit: number; used: number; remaining: number };
    expect(body.error).toBe('budget_exceeded');
    expect(body.limit).toBe(12);
    expect(body.used).toBe(12);
    expect(body.remaining).toBe(0);
    expect(body.message).toContain(`${estimateRequestInputTokens(input('hi'))} input tokens`);
    expect(captured).toHaveLength(0);

    // Some budget left, but no more than the input alone costs.
    await harness.repo.addAiTokens(viewer.userId, utcDay(Date.now()), -estimateRequestInputTokens(input('hi')));
    const tooTight = await aiRequest(harness, viewer.cookie, slug, input('hi'));
    expect(tooTight.status).toBe(429);
    expect((tooTight.body as { remaining: number }).remaining).toBe(estimateRequestInputTokens(input('hi')));
    expect(captured).toHaveLength(0);

    // Exactly one output token more: accepted, with a one-token output allowance.
    await harness.repo.addAiTokens(viewer.userId, utcDay(Date.now()), -1);
    const minimal = await aiRequest(harness, viewer.cookie, slug, { ...input('hi'), max_tokens: DEFAULT_MAX_TOKENS });
    expect(minimal.status, minimal.text).toBe(200);
    expect(captured[0]!.body.max_tokens).toBe(1);
    // 2 already used, 10 reserved (9 input + 1 output), then 6 reported.
    expect(await ledger(harness, viewer.userId)).toBe(8);
  });

  it('lets concurrent calls near the cap share the budget without overspending', async () => {
    const captured: CapturedRequest[] = [];
    const gate = deferred();
    const { baseUrl, state } = await mockModelServer(captured, {
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      wait: gate.promise,
    });
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '40' },
    });
    const viewer = await sessionFor(harness, 'race@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    const request = { ...input('hi'), max_tokens: 16 };
    const estimatedInput = estimateRequestInputTokens(request);

    // Three viewers' requests arrive together: two fit (25 + 15 = 40), the third is refused.
    const responses = [
      aiRequest(harness, viewer.cookie, slug, request),
      aiRequest(harness, viewer.cookie, slug, request),
      aiRequest(harness, viewer.cookie, slug, request),
    ];
    await waitFor(() => expect(state.received).toBe(2));
    expect(await ledger(harness, viewer.userId)).toBe(40);
    expect(captured.map((request) => request.body.max_tokens).sort((a, b) => Number(a) - Number(b))).toEqual([6, 16]);
    gate.resolve();
    const settled = await Promise.all(responses);
    expect(settled.map((response) => response.status).sort()).toEqual([200, 200, 429]);
    const refused = settled.find((response) => response.status === 429);
    expect((refused?.body as { remaining: number }).remaining).toBe(0);

    // The second request's output was re-clamped to what the first left after the input.
    const audit = await aiAudit(harness);
    expect(audit).toHaveLength(2);
    expect(audit.map((row) => row.reserved_tokens).sort((a, b) => a - b)).toEqual([estimatedInput + 6, estimatedInput + 16]);
    expect(audit.reduce((sum, row) => sum + row.total_tokens, 0)).toBe(26);
    expect(await ledger(harness, viewer.userId)).toBe(26);

    // Afterwards the leftover budget bounds the next call as usual.
    const next = await aiRequest(harness, viewer.cookie, slug, { ...input('hi'), max_tokens: 16 });
    expect(next.status).toBe(200);
    expect(captured[2]!.body.max_tokens).toBe(40 - 26 - estimatedInput);
  });

  it('charges reported usage in full when it exceeds the reservation, then stops further spending', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured, {
      usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 },
    });
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '100' },
    });
    const viewer = await sessionFor(harness, 'undercount@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    const estimatedInput = estimateRequestInputTokens(input('hi'));

    const response = await aiRequest(harness, viewer.cookie, slug, { ...input('hi'), max_tokens: 16 });
    expect(response.status, response.text).toBe(200);
    const done = parseSse(response.text).find((event) => event.event === 'done');
    expect(done?.data.usage).toEqual({ prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 });
    expect(done?.data.remaining).toBe(0);
    // Neither the 25-token reservation nor the 100-token limit caps the real 110.
    const audit = await aiAudit(harness);
    expect(audit[0]).toMatchObject({
      estimated_input_tokens: estimatedInput,
      reserved_tokens: estimatedInput + 16,
      total_tokens: 110,
      usage_discrepancy: 110 - (estimatedInput + 16),
      remaining: 0,
    });
    expect(await ledger(harness, viewer.userId)).toBe(110);

    const after = await aiRequest(harness, viewer.cookie, slug, input('hi'));
    expect(after.status).toBe(429);
    const body = after.body as { error: string; used: number; remaining: number };
    expect(body.error).toBe('budget_exceeded');
    expect(body.used).toBe(110);
    expect(body.remaining).toBe(0);
    expect(captured).toHaveLength(1);
  });

  it.each([
    ['omitted', false],
    ['a string', { prompt_tokens: 'twenty', completion_tokens: 3, total_tokens: 23 }],
    ['fractional', { prompt_tokens: 20.5, completion_tokens: 3.5, total_tokens: 24 }],
    ['negative', { prompt_tokens: -1, completion_tokens: 4, total_tokens: 3 }],
    ['null', { prompt_tokens: null, completion_tokens: 3, total_tokens: 3 }],
    ['not an object', 'lots of tokens'],
  ])('settles on the local estimate when upstream usage is %s', async (_shape, usage) => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured, { usage: usage as ModelScript['usage'] });
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '1000' },
    });
    const viewer = await sessionFor(harness, 'malformed@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await aiRequest(harness, viewer.cookie, slug, { ...input('hello'), max_tokens: 32 });
    expect(response.status, response.text).toBe(200);
    const charged = estimateRequestInputTokens(input('hello')) + estimateTokens(COMPLETION);
    const done = parseSse(response.text).find((event) => event.event === 'done');
    expect(done?.data.usage).toEqual({
      prompt_tokens: estimateRequestInputTokens(input('hello')),
      completion_tokens: estimateTokens(COMPLETION),
      total_tokens: charged,
    });
    const audit = await aiAudit(harness);
    expect(audit[0]).toMatchObject({
      total_tokens: charged,
      usage_source: 'estimated',
      usage_discrepancy: charged - (estimateRequestInputTokens(input('hello')) + 32),
    });
    expect(await ledger(harness, viewer.userId)).toBe(charged);
    expect(await counters(harness)).toMatchObject({ ai_usage_estimated: 1 });
  });

  it.each([
    ['missing', { prompt_tokens: 20, completion_tokens: 3 }],
    ['too large', { prompt_tokens: 20, completion_tokens: 3, total_tokens: 99 }],
    ['too small', { prompt_tokens: 20, completion_tokens: 3, total_tokens: 5 }],
  ])('recomputes an %s upstream total from its input and output counts', async (_shape, usage) => {
    const { baseUrl } = await mockModelServer([], { usage });
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '1000' },
    });
    const viewer = await sessionFor(harness, 'recomputed@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await aiRequest(harness, viewer.cookie, slug, input('hi'));
    expect(response.status, response.text).toBe(200);
    const done = parseSse(response.text).find((event) => event.event === 'done');
    expect(done?.data.usage).toEqual({ prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 });
    const audit = await aiAudit(harness);
    expect(audit[0]).toMatchObject({ total_tokens: 23, usage_source: 'upstream' });
    expect(await ledger(harness, viewer.userId)).toBe(23);
  });

  it('keeps the last well-formed usage block when a later one is malformed', async () => {
    const { baseUrl } = await mockModelServer([], {
      usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 },
      usageFrames: [{ prompt_tokens: 'x', completion_tokens: 30, total_tokens: 300 }],
    });
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '1000' },
    });
    const viewer = await sessionFor(harness, 'last-good@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await aiRequest(harness, viewer.cookie, slug, input('hi'));
    expect(response.status, response.text).toBe(200);
    expect((await aiAudit(harness))[0]).toMatchObject({ total_tokens: 23, usage_source: 'upstream' });
    expect(await ledger(harness, viewer.userId)).toBe(23);
  });

  it('interrupts oversized SSE events without exposing payloads or leaving a reservation', async () => {
    const { baseUrl } = await mockModelServer([], { frames: ['x'.repeat(1024 * 1024)] });
    harness = await createHarness({ env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl } });
    const viewer = await sessionFor(harness, 'oversize@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    const response = await aiRequest(harness, viewer.cookie, slug, input('hi'));
    expect(parseSse(response.text)).toMatchObject([{ event: 'error', data: { error: 'ai_complete_interrupted' } }]);
    expect(response.text).not.toContain('xxxxxxxx');
    expect(await ledger(harness, viewer.userId)).toBe(estimateRequestInputTokens(input('hi')));
    expect(await aiAudit(harness)).toHaveLength(1);
  });

  it('settles partial usage when the upstream stream is cut mid-completion', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured, { frames: ['Hel', 'lo '], cut: true });
    const { logger, lines } = capturingLogger();
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '1000' },
      logger,
    });
    const viewer = await sessionFor(harness, 'partial@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await aiRequest(harness, viewer.cookie, slug, { ...input('hi'), max_tokens: 64 });
    expect(response.status, response.text).toBe(200);
    const events = parseSse(response.text);
    const delivered = 'Hello ';
    expect(events.filter((event) => event.event === 'delta').map((event) => event.data.text).join('')).toBe(delivered);
    expect(events.some((event) => event.event === 'done')).toBe(false);
    const failure = events.find((event) => event.event === 'error');
    expect(failure?.data.error).toBe('ai_complete_interrupted');
    expect(JSON.stringify(failure?.data)).not.toContain('Hel');

    // Only the input estimate plus the text delivered before the cut is charged; the
    // unused output allowance is refunded, once.
    const charged = estimateRequestInputTokens(input('hi')) + estimateTokens(delivered);
    const audit = await aiAudit(harness);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      total_tokens: charged,
      completion_tokens: estimateTokens(delivered),
      usage_source: 'estimated',
      aborted: true,
    });
    expect(await ledger(harness, viewer.userId)).toBe(charged);
    expect(audit[0]?.remaining).toBe(1000 - charged);
    expect(lines.join('\n')).not.toContain(PROMPT);
  });

  it('aborts upstream generation when the client cancels mid-stream and charges only what it consumed', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl, state } = await mockModelServer(captured, { hang: true });
    const { logger, lines } = capturingLogger();
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '1000' },
      logger,
    });
    const viewer = await sessionFor(harness, 'cancel@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    const controller = new AbortController();

    const response = await harness.app.fetch(
      new Request(COMPLETE_URL(slug), {
        method: 'POST',
        headers: { cookie: `curio_session=${viewer.cookie}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...input(PROMPT), max_tokens: 64 }),
        signal: controller.signal,
      }),
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain('event: delta');
    expect(first).toContain('Hel');
    expect(await ledger(harness, viewer.userId)).toBe(estimateRequestInputTokens(input(PROMPT)) + 64);

    // The browser goes away once text is already streaming.
    controller.abort();
    let rest = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    expect(rest).not.toContain('event: done');
    await waitFor(() => expect(state.aborted).toBe(1));

    const charged = estimateRequestInputTokens(input(PROMPT)) + estimateTokens('Hel');
    const audit = await aiAudit(harness);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ total_tokens: charged, usage_source: 'estimated', aborted: true });
    expect(audit[0]?.usage_discrepancy).toBe(charged - audit[0]!.reserved_tokens);
    expect(await ledger(harness, viewer.userId)).toBe(charged);
    expect(audit[0]?.remaining).toBe(1000 - charged);
    expect(lines.join('\n')).not.toContain(PROMPT);
  });

  it('aborts upstream generation when the response body is cancelled', async () => {
    const { baseUrl, state } = await mockModelServer([], { hang: true });
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '1000' },
    });
    const viewer = await sessionFor(harness, 'body-cancel@example.com');
    const h = harness;
    const slug = await createAiArtifact(h, viewer.cookie);
    const charged = estimateRequestInputTokens(input('hi')) + estimateTokens('Hel');

    const response = await harness.app.fetch(
      new Request(COMPLETE_URL(slug), {
        method: 'POST',
        headers: { cookie: `curio_session=${viewer.cookie}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...input('hi'), max_tokens: 32 }),
      }),
    );
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();

    await waitFor(() => expect(state.aborted).toBe(1));
    await waitFor(async () => expect(await aiAudit(h)).toHaveLength(1));
    expect((await aiAudit(h))[0]).toMatchObject({ total_tokens: charged, aborted: true });
    expect(await ledger(h, viewer.userId)).toBe(charged);
  });

  it('refunds everything and audits nothing when the client cancels before the model responds', async () => {
    const { baseUrl, state } = await mockModelServer([], { wait: new Promise<void>(() => undefined) });
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '1000' },
    });
    const viewer = await sessionFor(harness, 'early-cancel@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    const controller = new AbortController();

    const pending = harness.app.fetch(
      new Request(COMPLETE_URL(slug), {
        method: 'POST',
        headers: { cookie: `curio_session=${viewer.cookie}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...input('hi'), max_tokens: 64 }),
        signal: controller.signal,
      }),
    );
    await waitFor(() => expect(state.received).toBe(1));
    expect(await ledger(harness, viewer.userId)).toBe(estimateRequestInputTokens(input('hi')) + 64);
    controller.abort();
    const response = await pending;

    expect(response.status).toBe(499);
    expect(((await response.json()) as { error: string }).error).toBe('ai_complete_cancelled');
    expect(await ledger(harness, viewer.userId)).toBe(0);
    expect(await aiAudit(harness)).toHaveLength(0);
  });

  it('refunds the whole reservation when the upstream endpoint cannot be reached', async () => {
    const { logger, lines } = capturingLogger();
    harness = await createHarness({
      env: {
        ...BASE_ENV,
        // Nothing listens on this port: the endpoint cannot be reached at all.
        MODEL_BASE_URL: `http://127.0.0.1:${await closedPort()}/v1`,
        USER_DAILY_TOKENS: '100',
      },
      logger,
    });
    const viewer = await sessionFor(harness, 'refund@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await aiRequest(harness, viewer.cookie, slug, { ...input(PROMPT), max_tokens: 40 });
    expect(response.status).toBe(502);
    expect((response.body as { error: string }).error).toBe('model_unavailable');
    expect(JSON.stringify(response.body)).not.toContain(PROMPT);
    expect(await ledger(harness, viewer.userId)).toBe(0);
    expect(await aiAudit(harness)).toHaveLength(0);
    // A transport failure is logged as one metadata-only line.
    expect(lines.filter((line) => line.startsWith('ai_complete_upstream_error '))).toEqual([
      'ai_complete_upstream_error {"message":"fetch failed"}',
    ]);
  });

  it('refunds the whole reservation when the upstream fails before streaming', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured, { fail: true });
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '100' },
    });
    const viewer = await sessionFor(harness, 'refund-http@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await aiRequest(harness, viewer.cookie, slug, { ...input(PROMPT), max_tokens: 40 });
    expect(response.status).toBe(502);
    expect((response.body as { error: string; status: number }).status).toBe(500);
    expect(JSON.stringify(response.body)).not.toContain(PROMPT);
    expect(await ledger(harness, viewer.userId)).toBe(0);
    expect(await aiAudit(harness)).toHaveLength(0);
  });

  it('uses a viewer BYOK key when allowed, reconciles its usage, and never logs or audits it', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured, {
      usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 },
    });
    const { logger, lines } = capturingLogger();
    harness = await createHarness({
      env: {
        CAP_AI_COMPLETE: 'true',
        MODEL_MODEL: 'mock-model',
        MODEL_BASE_URL: baseUrl,
        // No operator key on this deployment: the viewer's key is the only credential.
        ALLOW_VIEWER_BYOK: 'true',
        USER_DAILY_TOKENS: '100',
      },
      logger,
    });
    const viewer = await sessionFor(harness, 'byok@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);

    const response = await aiRequest(
      harness,
      viewer.cookie,
      slug,
      { ...input(PROMPT), max_tokens: 16 },
      { 'x-curio-byok': BYOK },
    );
    expect(response.status, response.text).toBe(200);
    expect(captured[0]!.authorization).toBe(`Bearer ${BYOK}`);
    expect(lines.join('\n')).not.toContain(BYOK);
    expect(lines.join('\n')).not.toContain(PROMPT);
    const audit = await aiAudit(harness);
    expect(JSON.stringify(audit[0])).not.toContain(BYOK);
    expect(audit[0]).toMatchObject({
      byok: true,
      estimated_input_tokens: estimateRequestInputTokens(input(PROMPT)),
      reserved_tokens: estimateRequestInputTokens(input(PROMPT)) + 16,
      total_tokens: 23,
      usage_discrepancy: 23 - (estimateRequestInputTokens(input(PROMPT)) + 16),
      usage_source: 'upstream',
    });
    expect(await ledger(harness, viewer.userId)).toBe(23);
  });

  it('publishes label-free counters for usage discrepancies and estimated settlements', async () => {
    const captured: CapturedRequest[] = [];
    // The first request reports 23 tokens (reserved 25); the second reports none.
    const { baseUrl } = await mockModelServer(captured, {
      usage: [{ prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 }, false],
    });
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '1000' },
    });
    const viewer = await sessionFor(harness, 'metrics@example.com');
    const slug = await createAiArtifact(harness, viewer.cookie);
    expect(await counters(harness)).not.toHaveProperty('ai_usage_discrepancies');
    expect(await counters(harness)).not.toHaveProperty('ai_usage_estimated');

    // Reserved 25, settled 23: a discrepancy.
    await aiRequest(harness, viewer.cookie, slug, { ...input('hi'), max_tokens: 16 });
    expect(await counters(harness)).toMatchObject({ ai_usage_discrepancies: 1 });
    expect(await counters(harness)).not.toHaveProperty('ai_usage_estimated');

    // No usage block: settled from the estimate, which also differs from the reservation.
    await aiRequest(harness, viewer.cookie, slug, { ...input('hi'), max_tokens: 16 });
    expect(await counters(harness)).toMatchObject({ ai_usage_discrepancies: 2, ai_usage_estimated: 1 });

    const metrics = await jsonRequest(harness.app, '/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.text).toContain('# HELP curio_ai_usage_discrepancies_total ');
    expect(metrics.text).toContain('# TYPE curio_ai_usage_discrepancies_total counter');
    expect(metrics.text).toContain('curio_ai_usage_discrepancies_total 2');
    expect(metrics.text).toContain('curio_ai_usage_estimated_total 1');
    // Counters never label by artifact, viewer, model, or key.
    expect(metrics.text).not.toContain('ai-playground');
    expect(metrics.text).not.toContain(viewer.userId);
    expect(metrics.text).not.toContain('mock-model');
  });

  it('stops watching the request for disconnects once the response is over', async () => {
    const captured: CapturedRequest[] = [];
    const { baseUrl } = await mockModelServer(captured);
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: baseUrl, USER_DAILY_TOKENS: '40' },
    });
    const h = harness;
    const viewer = await sessionFor(h, 'watch@example.com');
    const slug = await createAiArtifact(h, viewer.cookie);
    const send = (signal: AbortSignal, body: Record<string, unknown>): Promise<Response> =>
      Promise.resolve(
        h.app.fetch(
          new Request(COMPLETE_URL(slug), {
            method: 'POST',
            headers: { cookie: `curio_session=${viewer.cookie}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal,
          }),
        ),
      );
    // A disconnect trips the cancel signal the route hands to the service; observe each
    // call's own signal where the route delegates.
    const begin = vi.spyOn(AiCompleteService.prototype, 'begin');
    const cancelSignalOf = (call: number): AbortSignal | undefined => begin.mock.calls[call]?.[3]?.signal;
    const settle = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

    // Streamed to the end: the model finished, so nothing of the call is left to cancel.
    const controller = new AbortController();
    const streamed = await send(controller.signal, { ...input('hi'), max_tokens: 16 });
    expect(streamed.status).toBe(200);
    expect(await streamed.text()).toContain('event: done');
    expect(cancelSignalOf(0)?.aborted).toBe(false);

    // The viewer's connection drops only after the answer was delivered: nothing is tripped late.
    controller.abort();
    await settle();
    expect(cancelSignalOf(0)?.aborted).toBe(false);

    // Refused before streaming: the request is not watched either, although no stream ever ran.
    await h.repo.reserveAiTokens(viewer.userId, utcDay(Date.now()), 40 - (await ledger(h, viewer.userId)), 40);
    const refusedController = new AbortController();
    const refused = await send(refusedController.signal, input('hi'));
    expect(refused.status).toBe(429);
    await refused.text();
    refusedController.abort();
    await settle();
    expect(cancelSignalOf(1)?.aborted).toBe(false);
    expect(await ledger(h, viewer.userId)).toBe(40);
    begin.mockRestore();
  });

  it.each([
    ['LF', '\n', false],
    ['CRLF', '\r\n', false],
    ['CR', '\r', false],
    ['split CRLF and Unicode', '\r\n', true],
    ['mixed delimiters', '', true],
  ] as const)('preserves output and provider usage across SSE framing: %s', async (_, ending, split) => {
    harness = await createHarness({
      env: { ...BASE_ENV, MODEL_BASE_URL: 'http://model.invalid/v1', USER_DAILY_TOKENS: '100' },
    });
    const h = harness;
    const email = 'framing@example.com';
    const viewer = await sessionFor(h, email);
    const slug = await createAiArtifact(h, viewer.cookie);
    const usage = { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 };
    const texts = ['Hel', 'lo ', '🌍'];
    const frames = [
      ': heartbeat',
      ...texts.map((content) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] })),
      'data: {"choices":[],' + (ending || '\n') + 'data: "usage":' + JSON.stringify(usage) + '}',
      'data: [DONE]',
      'data: ' + JSON.stringify({ usage: DEFAULT_USAGE }), // ignored after termination
    ];
    const wire = frames.map((frame, i) => frame + (ending || ['\r\n', '\n', '\r'][i % 3]!).repeat(2)).join('');
    const bytes = new TextEncoder().encode(wire);
    const service = new AiCompleteService({
      repo: h.repo, policy: h.curio.deps.policy, config: h.config, logger: capturingLogger().logger,
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          if (split) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          } else controller.enqueue(bytes);
          controller.close();
        },
      })),
    });
    const actor: Actor = { ...ANONYMOUS, kind: 'human', userId: viewer.userId, email, via: 'web', authSource: 'session' };
    const handle = await service.begin(actor, slug, { ...input('hi'), max_tokens: 16 });
    const events = [];
    for await (const event of handle.events) events.push(event);
    expect(events).toEqual([
      ...texts.map((text) => ({ type: 'delta', text })),
      expect.objectContaining({ type: 'done', usage, remaining: 77 }),
    ]);
    expect(await ledger(h, viewer.userId)).toBe(23);
    expect(await aiAudit(h)).toEqual([expect.objectContaining({ ...usage, usage_source: 'upstream', remaining: 77 })]);
  });

  it('releases its abort listeners when a stream finishes, leaving nothing to reject later', async () => {
    harness = await createHarness({
      // Never contacted: the service under test calls the injected fetch instead.
      env: { ...BASE_ENV, MODEL_BASE_URL: 'http://model.invalid/v1', USER_DAILY_TOKENS: '1000' },
    });
    const h = harness;
    const viewer = await sessionFor(h, 'released@example.com');
    const slug = await createAiArtifact(h, viewer.cookie);
    const encoder = new TextEncoder();
    const frames = [
      ...['Hel', 'lo ', 'world'].map(
        (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
      ),
      `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: DEFAULT_USAGE })}\n\n`,
      'data: [DONE]\n\n',
    ];
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    });
    const service = new AiCompleteService({
      repo: h.repo,
      policy: h.curio.deps.policy,
      config: h.config,
      logger: capturingLogger().logger,
      fetchImpl: async () => new Response(upstreamBody, { status: 200 }),
    });
    const actor: Actor = {
      ...ANONYMOUS,
      kind: 'human',
      userId: viewer.userId,
      email: 'released@example.com',
      via: 'web',
      authSource: 'session',
      clientName: 'web',
    };
    const controller = new AbortController();
    const before = abortListeners(controller.signal);
    const handle = await service.begin(actor, slug, input('hi'), { signal: controller.signal });

    // The stream listens for cancellation while it is open, and stops once it has finished.
    const events = handle.events[Symbol.asyncIterator]();
    expect((await events.next()).value).toEqual({ type: 'delta', text: 'Hel' });
    expect(abortListeners(controller.signal)).toBe(before + 1);
    const rest: string[] = [];
    for (;;) {
      const next = await events.next();
      if (next.done) break;
      rest.push(next.value.type);
    }
    expect(rest).toEqual(['delta', 'delta', 'done']);
    expect(abortListeners(controller.signal)).toBe(before);
    expect(await ledger(h, viewer.userId)).toBe(6);

    // The route aborts its controller after the response; nothing may reject unhandled.
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      controller.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });
});

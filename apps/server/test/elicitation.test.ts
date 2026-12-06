/**
 * Milestone 14: MCP elicitation for HL-2 confirmations (AI-9).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { createArtifact, mintToken, signIn, type Session } from './support.js';

let harness: Harness | undefined;
let messageId = 0;
afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
});

async function initialize(
  h: Harness,
  token: string,
  capabilities: Record<string, unknown>,
): Promise<string> {
  messageId += 1;
  const response = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: messageId,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities, clientInfo: { name: 'vitest', version: '1' } },
      }),
    }),
  );
  expect(response.status).toBe(200);
  const sessionId = response.headers.get('mcp-session-id');
  expect(sessionId).toBeTruthy();
  await response.text();
  return sessionId as string;
}

type SseMessage = Record<string, unknown>;

/** Reads the standalone SSE stream and yields complete JSON-RPC messages. */
async function openSse(h: Harness, token: string, sessionId: string): Promise<{
  next: (predicate: (message: SseMessage) => boolean, timeoutMs?: number) => Promise<SseMessage>;
  close: () => Promise<void>;
}> {
  const response = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'text/event-stream',
        'mcp-session-id': sessionId,
      },
    }),
  );
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    next: async (predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        let separator = buffer.indexOf('\n\n');
        while (separator !== -1) {
          const event = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          for (const line of event.split('\n')) {
            if (!line.startsWith('data:')) continue;
            try {
              const parsed = JSON.parse(line.slice(5).trim()) as SseMessage;
              if (predicate(parsed)) return parsed;
            } catch {
              /* keep scanning */
            }
          }
          separator = buffer.indexOf('\n\n');
        }
        if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE message: ${buffer}`);
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), 250),
          ),
        ]);
        if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    close: async () => {
      await reader.cancel().catch(() => undefined);
    },
  };
}

async function callTool(
  h: Harness,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Response> {
  messageId += 1;
  return h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: messageId,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    }),
  );
}

async function respondToElicitation(
  h: Harness,
  token: string,
  sessionId: string,
  requestId: unknown,
  first: { action: 'accept'; decision: 'allow' | 'deny' } | { action: 'decline' } | { action: 'cancel' },
): Promise<void> {
  const response = await h.app.fetch(
    new Request('http://localhost:3000/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: requestId,
        result:
          first.action === 'accept'
            ? { action: 'accept', content: { decision: first.decision } }
            : { action: first.action },
      }),
    }),
  );
  expect([200, 202]).toContain(response.status);
  await response.text();
}

async function setup(env: Record<string, string> = {}): Promise<{ owner: Session; slug: string; token: string }> {
  harness = await createHarness({ env: { POLICY_AGENT_SHARE_CONFIRMATION: 'all', ...env } });
  const owner = await signIn(harness, 'elicit-owner@example.com');
  const artifact = await createArtifact(harness, owner, { content: '# Elicit\n' });
  const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:write', 'curio:share']);
  return { owner, slug: artifact.slug, token };
}

describe('MCP elicitation for HL-2 (AI-9)', () => {
  it('executes immediately when the host approves inline', async () => {
    const { owner, slug, token } = await setup();
    const sessionId = await initialize(harness as Harness, token, { elicitation: {} });
    const sse = await openSse(harness as Harness, token, sessionId);

    const pendingCall = callTool(harness as Harness, token, sessionId, 'curio_share', {
      artifact: slug,
      emails: ['inline-ok@example.com'],
      role: 'viewer',
    });
    const request = await sse.next((message) => message.method === 'elicitation/create');
    const params = request.params as { message: string; requestedSchema: { required: string[] } };
    expect(params.message).toContain('inline-ok@example.com');
    expect(params.requestedSchema.required).toContain('decision');
    await respondToElicitation(harness as Harness, token, sessionId, request.id, {
      action: 'accept',
      decision: 'allow',
    });

    const response = await pendingCall;
    const body = (JSON.parse(await response.text()) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } }).result;
    expect(body.isError).toBeFalsy();
    expect((body.structuredContent.results as { status: string }[])[0]?.status).toBe('invited');

    const artifact = await (harness as Harness).repo.findArtifactBySlug(slug);
    const grant = await (harness as Harness).repo.findGrant(artifact!.id, 'inline-ok@example.com');
    expect(grant?.status).toBe('pending');
    const pending = await (harness as Harness).repo.listPendingActionsForUser(owner.userId, true);
    expect(pending[0]?.resolution).toBe('approved');
    const audits = await (harness as Harness).repo.listAudit({ artifactId: artifact!.id });
    expect(audits.map((row) => row.action)).toContain('confirmation.elicited_approved');
    // O-17: the audit row names the host that answered and how fast, so an auto-accepting host is visible.
    const approved = audits.find((row) => row.action === 'confirmation.elicited_approved')!;
    expect(approved.details).toMatchObject({ channel: 'mcp_elicitation', client: 'vitest', response_ms: expect.any(Number) });
    expect((approved.details as { response_ms: number }).response_ms).toBeGreaterThanOrEqual(0);
    await sse.close();
  });

  it('queues for the web/email path when the host is not on ELICITATION_CLIENT_ALLOWLIST', async () => {
    const { owner, slug, token } = await setup({ ELICITATION_CLIENT_ALLOWLIST: 'claude-code, Cursor' });
    const sessionId = await initialize(harness as Harness, token, { elicitation: {} });
    const response = await callTool(harness as Harness, token, sessionId, 'curio_share', {
      artifact: slug,
      emails: ['not-allowlisted@example.com'],
      role: 'viewer',
    });
    const body = (JSON.parse(await response.text()) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } }).result;
    // No elicitation/create was ever sent (the call returned without waiting on the host).
    expect(JSON.stringify(body.structuredContent)).toContain('confirmation');
    const pending = await (harness as Harness).repo.listPendingActionsForUser(owner.userId, true);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.resolution ?? null).toBeNull();
    const artifact = await (harness as Harness).repo.findArtifactBySlug(slug);
    expect(await (harness as Harness).repo.findGrant(artifact!.id, 'not-allowlisted@example.com')).toBeUndefined();
  });

  it('aborts the action when the host denies inline', async () => {
    const { slug, token } = await setup();
    const sessionId = await initialize(harness as Harness, token, { elicitation: {} });
    const sse = await openSse(harness as Harness, token, sessionId);

    const pendingCall = callTool(harness as Harness, token, sessionId, 'curio_share', {
      artifact: slug,
      emails: ['inline-no@example.com'],
      role: 'viewer',
    });
    const request = await sse.next((message) => message.method === 'elicitation/create');
    await respondToElicitation(harness as Harness, token, sessionId, request.id, {
      action: 'accept',
      decision: 'deny',
    });

    const response = await pendingCall;
    const body = (JSON.parse(await response.text()) as {
      result: { isError?: boolean; structuredContent: Record<string, unknown> };
    }).result;
    expect(body.isError).toBe(true);
    expect(body.structuredContent).toMatchObject({ error: 'confirmation_denied' });

    const artifact = await (harness as Harness).repo.findArtifactBySlug(slug);
    expect(await (harness as Harness).repo.findGrant(artifact!.id, 'inline-no@example.com')).toBeUndefined();
    const audits = (await (harness as Harness).repo.listAudit({ artifactId: artifact!.id })).map((row) => row.action);
    expect(audits).toContain('confirmation.elicited_denied');
    await sse.close();
  });

  it('falls back to a pending confirmation URL for hosts without elicitation', async () => {
    const { slug, token } = await setup();
    const sessionId = await initialize(harness as Harness, token, {});
    const response = await callTool(harness as Harness, token, sessionId, 'curio_share', {
      artifact: slug,
      emails: ['fallback@example.com'],
      role: 'viewer',
    });
    const body = (JSON.parse(await response.text()) as {
      result: { structuredContent: { status?: string; confirmation_url?: string; code?: string } };
    }).result.structuredContent;
    expect(body.status).toBe('pending_confirmation');
    expect(body.confirmation_url).toContain('/confirm/');
    expect(body.code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    void jsonRequest;
  });

  it('falls back to the confirmation URL when the host never answers the prompt', async () => {
    const { slug, token } = await setup({ ELICITATION_TIMEOUT_MS: '300' });
    const sessionId = await initialize(harness as Harness, token, { elicitation: {} });
    const sse = await openSse(harness as Harness, token, sessionId);
    const pendingCall = callTool(harness as Harness, token, sessionId, 'curio_share', {
      artifact: slug,
      emails: ['timeout@example.com'],
      role: 'viewer',
    });
    // Receive the elicitation request but never respond; the server must time out and fall back.
    await sse.next((message) => message.method === 'elicitation/create');
    const response = await pendingCall;
    const body = (JSON.parse(await response.text()) as {
      result: { isError?: boolean; structuredContent: { status?: string; confirmation_url?: string } };
    }).result;
    expect(body.isError).toBeFalsy();
    expect(body.structuredContent.status).toBe('pending_confirmation');
    expect(body.structuredContent.confirmation_url).toContain('/confirm/');
    await sse.close();
  });

  it('falls back when the host cancels the elicitation prompt', async () => {
    const { slug, token } = await setup();
    const sessionId = await initialize(harness as Harness, token, { elicitation: {} });
    const sse = await openSse(harness as Harness, token, sessionId);
    const pendingCall = callTool(harness as Harness, token, sessionId, 'curio_share', {
      artifact: slug,
      emails: ['cancel@example.com'],
      role: 'viewer',
    });
    const request = await sse.next((message) => message.method === 'elicitation/create');
    await respondToElicitation(harness as Harness, token, sessionId, request.id, { action: 'cancel' });
    const cancelled = await pendingCall;
    const body = (JSON.parse(await cancelled.text()) as {
      result: { structuredContent: { error?: string } };
    }).result.structuredContent;
    expect(body.error).toBe('confirmation_denied');
    await sse.close();
  });
});

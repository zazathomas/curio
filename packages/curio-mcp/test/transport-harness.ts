/**
 * Reusable parity harness for the two Curio MCP transports.
 *
 * `defineTransportParitySuite()` runs one behavioral suite against:
 *  - a real Streamable HTTP endpoint (`POST/GET/DELETE /mcp` over a socket), and
 *  - the spawned `curio-mcp` stdio connector (`node --import tsx packages/curio-mcp/src/cli.ts`).
 *
 * Both clients implement `ParityClient`, so assertions only use protocol-observable behavior:
 * initialize, tools, notifications, server→client requests (elicitation), replies,
 * cancellation, session recovery and cleanup. The HTTP client is the reference peer: the
 * stdio bridge must be indistinguishable from talking to `/mcp` directly.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, type ServerType } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport, type FetchLike } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../../apps/server/src/config.js';
import { closeTestDb, createTestDb, TEST_POSTGRES_URL } from '../../../apps/server/test/helpers.js';
import { createApp, type CurioApp } from '../../../apps/server/src/index.js';
import { hashToken } from '../../../apps/server/src/services/crypto.js';
import type { ApiToken } from '../../../apps/server/src/db/types.js';
import { createSseParser, type JsonRpcMessage } from '../src/transport.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const cliPath = path.join(repoRoot, 'packages/curio-mcp/src/cli.ts');

export interface ParityOAuthCredentials {
  base_url: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
  scopes: string[];
  artifact_scope: string[] | null;
  client_id: string;
  obtained_at: number;
}

export interface ParityTokenOptions {
  scopes?: readonly string[];
  name?: string;
  kind?: 'static' | 'oauth';
  oauthClientId?: string | null;
  expiresAt?: number | null;
}

export interface ParityServer {
  baseUrl: string;
  token: string;
  curio: CurioApp;
  /** Mint an extra credential for the same parity user (tests needing revocation/expiry). */
  mintToken: (options?: ParityTokenOptions) => Promise<string>;
  /** Revoke one credential (default: the base parity token). */
  revokeToken: (tokenToRevoke?: string) => Promise<void>;
  /** Create a real OAuth access/refresh pair through the server's OAuth endpoints. */
  createOAuthCredentials: () => Promise<ParityOAuthCredentials>;
  /** Refresh an OAuth pair through the real `/oauth/token` endpoint. */
  refreshOAuthToken: (
    clientId: string,
    refreshToken: string,
  ) => Promise<{ access_token: string; refresh_token: string; expires_in: number; scope: string }>;
  /** Make an OAuth access token answer 401 while its refresh family stays valid. */
  invalidateAccessToken: (accessToken: string) => Promise<void>;
  /**
   * Replace the server process on the same port and persistent database, as a rolling
   * restart or pod replacement does: every in-memory MCP session is gone, DB state stays.
   */
  replace: () => Promise<void>;
  /** End a live MCP session server-side (simulates an idle sweep or a replica restart). */
  dropSession: (sessionId: string) => Promise<void>;
  /** Inject a human-side event that publishes `notifications/resources/updated`. */
  addComment: (slug: string, body: string) => Promise<void>;
  /** How many distinct MCP sessions the server has assigned (observed from response headers). */
  sessionCount: () => number;
  /** Most recent session id the server assigned, or null before the first initialize. */
  latestSession: () => string | null;
  close: () => Promise<void>;
}

function reservePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

export async function startParityServer(env: Record<string, string> = {}): Promise<ParityServer> {
  const scratch = await mkdtemp(path.join(tmpdir(), 'curio-transport-parity-'));
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const config = loadConfig({
    NODE_ENV: 'test',
    PORT: String(port),
    HOST: '127.0.0.1',
    BASE_URL: baseUrl,
    ...(TEST_POSTGRES_URL ? { DATABASE_URL: TEST_POSTGRES_URL } : { SQLITE_PATH: ':memory:' }),
    SESSION_SECRET: 'stdio-parity-secret-stdio-parity-32b',
    AUTH_MODE: 'local',
    LOG_LEVEL: 'silent',
    ASSETS_DIR: path.join(scratch, 'assets'),
    EMAIL_SINK_DIR: path.join(scratch, 'mail'),
    // Inline approval is allowed only for the allowlisted host name; the short timeout keeps
    // the "host never answers" case fast.
    ELICITATION_CLIENT_ALLOWLIST: 'parity-host',
    ELICITATION_TIMEOUT_MS: '750',
    POLICY_AGENT_SHARE_CONFIRMATION: 'all',
    ...env,
  });
  const db = await createTestDb();
  let curio = await createApp({ config, db });
  // Observe session assignment server-side: the parity clients must not infer it from
  // transport-private diagnostics (stdio stderr), and this is the same header a real client
  // sees on the initialize response.
  const sessions: string[] = [];
  const recordingFetch = async (request: Request): Promise<Response> => {
    const response = await curio.app.fetch(request);
    const session = response.headers.get('mcp-session-id');
    if (session !== null && !sessions.includes(session)) sessions.push(session);
    return response;
  };
  let server: ServerType = await new Promise((resolve) => {
    const listening = serve({ fetch: recordingFetch, port, hostname: '127.0.0.1' }, () => resolve(listening));
  });

  const user = await curio.deps.auth.provisionUser('parity@example.com');
  const token = `curio_parity123_${Math.random().toString(36).slice(2, 18)}`;
  const record: ApiToken = {
    id: crypto.randomUUID(),
    userId: user.id,
    kind: 'static',
    name: 'parity',
    prefix: 'parity123',
    tokenHash: hashToken(token),
    scopes: ['curio:read', 'curio:write', 'curio:export', 'curio:share', 'curio:comment'],
    artifactScopeJson: null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await curio.deps.repo.insertToken(record);

  // Human peer for notification tests: local sign-in over the real socket, exactly like the
  // browser. Agent tokens cannot mark their own comments as "send to agent" (CO-4).
  const login = await fetch(`${baseUrl}/auth/local-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: config.baseUrl },
    body: JSON.stringify({ email: 'parity@example.com' }),
  });
  if (login.status !== 200) {
    throw new Error(`Parity human sign-in failed (HTTP ${login.status}): ${(await login.text()).slice(0, 300)}`);
  }
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const defaultScopes = ['curio:read', 'curio:write', 'curio:export', 'curio:share', 'curio:comment'];

  return {
    baseUrl,
    token,
    get curio() {
      return curio;
    },
    mintToken: async (options = {}) => {
      const minted = `curio_m${Math.random().toString(16).slice(2, 8)}_${Math.random().toString(36).slice(2, 20)}`;
      const mintedRecord: ApiToken = {
        id: crypto.randomUUID(),
        userId: user.id,
        kind: options.kind ?? 'static',
        name: options.name ?? 'parity-extra',
        prefix: minted.slice(6, 14),
        tokenHash: hashToken(minted),
        scopes: [...(options.scopes ?? defaultScopes)],
        artifactScopeJson: null,
        oauthClientId: options.oauthClientId ?? null,
        createdAt: Date.now(),
        lastUsedAt: null,
        expiresAt: options.expiresAt ?? null,
        revokedAt: null,
      };
      await curio.deps.repo.insertToken(mintedRecord);
      return minted;
    },
    revokeToken: async (tokenToRevoke = token) => {
      const row = await curio.deps.repo.findTokenByHash(hashToken(tokenToRevoke));
      if (!row) throw new Error('Parity token was not found in the database.');
      await curio.deps.repo.revokeToken(row.userId, row.id, Date.now());
      // Mirror the real revocation path: end live streams and sessions holding this token.
      curio.deps.broker.tokenRevoked(row.userId, row.id);
    },
    refreshOAuthToken: async (clientId, refreshToken) => {
      const response = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken }),
      });
      const text = await response.text();
      if (response.status !== 200) {
        throw new Error(`OAuth refresh failed (HTTP ${response.status}): ${text.slice(0, 300)}`);
      }
      return JSON.parse(text) as { access_token: string; refresh_token: string; expires_in: number; scope: string };
    },
    createOAuthCredentials: async () => {
      const redirectUri = 'http://127.0.0.1:43210/callback';
      const registered = await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Parity modern client', redirect_uris: [redirectUri] }),
      });
      const registeredBody = (await registered.json()) as { client_id?: string };
      if (registered.status !== 201 || typeof registeredBody.client_id !== 'string') {
        throw new Error(`OAuth client registration failed (HTTP ${registered.status}).`);
      }
      const clientId = registeredBody.client_id;
      const verifier = randomBytes(48).toString('base64url');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const scope = 'curio:read curio:write curio:export curio:share curio:comment';
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'parity',
        scope,
      });
      const consent = await fetch(`${baseUrl}/oauth/authorize?${query.toString()}`, {
        headers: { cookie },
        redirect: 'manual',
      });
      await consent.body?.cancel().catch(() => undefined);
      if (consent.status !== 200) {
        throw new Error(`OAuth consent page failed (HTTP ${consent.status}).`);
      }
      const approved = await fetch(`${baseUrl}/oauth/authorize`, {
        method: 'POST',
        headers: { cookie, origin: config.baseUrl, 'content-type': 'application/json' },
        redirect: 'manual',
        body: JSON.stringify({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'parity',
          scope,
          artifact_scope: '',
          decision: 'approve',
        }),
      });
      const location = approved.headers.get('location') ?? '';
      await approved.body?.cancel().catch(() => undefined);
      const code = new URL(location).searchParams.get('code');
      if (approved.status !== 303 || !code) {
        throw new Error(`OAuth approval failed (HTTP ${approved.status}).`);
      }
      const exchanged = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      });
      const text = await exchanged.text();
      if (exchanged.status !== 200) {
        throw new Error(`OAuth code exchange failed (HTTP ${exchanged.status}): ${text.slice(0, 300)}`);
      }
      const tokens = JSON.parse(text) as {
        access_token: string;
        refresh_token: string;
        expires_in: number;
        scope: string;
      };
      return {
        base_url: baseUrl,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_at: Date.now() + Math.max(60, tokens.expires_in) * 1000,
        scopes: tokens.scope.split(/\s+/).filter((entry) => entry.length > 0),
        artifact_scope: null,
        client_id: clientId,
        obtained_at: Date.now(),
      };
    },
    invalidateAccessToken: async (accessToken) => {
      const row = await curio.deps.repo.findTokenByHash(hashToken(accessToken));
      if (!row) throw new Error('OAuth access token row was not found.');
      // Revoking the access row makes the server answer 401 exactly like an expired token;
      // the OAuth refresh-token family stays valid for rotation.
      await curio.deps.repo.revokeToken(row.userId, row.id, Date.now());
    },
    replace: async () => {
      // Drain first so SSE streams end politely, then close every socket: `server.close()`
      // otherwise waits forever on the long-lived MCP event streams. The app's drain
      // listener disposes every MCP session and subscription before the database stays open.
      curio.deps.readiness.setDraining(true);
      const previous = server;
      (previous as ServerType & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => previous.close(() => resolve()));
      await curio.close();
      curio = await createApp({ config, db });
      server = await new Promise((resolve) => {
        const listening = serve({ fetch: recordingFetch, port, hostname: '127.0.0.1' }, () => resolve(listening));
      });
    },
    dropSession: async (sessionId: string) => {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}`, 'mcp-session-id': sessionId },
      });
      await response.text().catch(() => '');
    },
    sessionCount: () => sessions.length,
    latestSession: () => sessions[sessions.length - 1] ?? null,
    addComment: async (slug: string, body: string) => {
      const response = await fetch(`${baseUrl}/api/v1/artifacts/${slug}/comments`, {
        method: 'POST',
        headers: { cookie, origin: config.baseUrl, 'content-type': 'application/json' },
        body: JSON.stringify({ body, send_to_agent: true }),
      });
      const text = await response.text();
      if (response.status !== 201) {
        throw new Error(`Could not post the human comment (HTTP ${response.status}): ${text.slice(0, 300)}`);
      }
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await curio.close();
      await closeTestDb(db);
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

export interface HostRequest {
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface PendingCall {
  id: number;
  response: Promise<JsonRpcMessage>;
}

export interface ParityClient {
  /** initialize + notifications/initialized. */
  connect: (options?: { capabilities?: Record<string, unknown>; clientName?: string }) => Promise<JsonRpcMessage>;
  /** Start a request without awaiting it (needed to cancel or to answer elicitation mid-call). */
  startRequest: (method: string, params?: Record<string, unknown>, options?: { timeoutMs?: number }) => PendingCall;
  request: (method: string, params?: Record<string, unknown>, options?: { timeoutMs?: number }) => Promise<JsonRpcMessage>;
  notify: (method: string, params?: Record<string, unknown>) => Promise<void>;
  /** Reply to a server→client request (elicitation). */
  respond: (id: string | number, result: Record<string, unknown>) => Promise<void>;
  cancel: (id: string | number) => Promise<void>;
  waitForMessage: (
    predicate: (message: JsonRpcMessage) => boolean,
    options?: { timeoutMs?: number; description?: string },
  ) => Promise<JsonRpcMessage>;
  /** Every server→client message observed so far, in arrival order. */
  messages: () => JsonRpcMessage[];
  waitForHostRequest: (method: string, options?: { timeoutMs?: number }) => Promise<HostRequest>;
  hostRequests: () => HostRequest[];
  hasResponse: (id: string | number) => boolean;
  /** Resolve once the transport knows its session id (stdio learns it from its opt-in log). */
  waitForSession: (timeoutMs?: number) => Promise<string>;
  sessionId: () => string | null;
  /** Re-establish the session after `server.dropSession(...)`. */
  recover: () => Promise<void>;
  stderr: () => string;
  close: () => Promise<void>;
}

interface Waiter {
  predicate: (message: JsonRpcMessage) => boolean;
  resolve: (message: JsonRpcMessage) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ordered message log with predicate waiters; shared by both client implementations. */
class Inbox {
  private readonly messages: JsonRpcMessage[] = [];
  private readonly waiters: Waiter[] = [];

  push(message: JsonRpcMessage): void {
    this.messages.push(message);
    for (const waiter of [...this.waiters]) {
      if (!waiter.predicate(message)) continue;
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  }

  all(): JsonRpcMessage[] {
    return [...this.messages];
  }

  async waitFor(
    predicate: (message: JsonRpcMessage) => boolean,
    options: { timeoutMs?: number; description?: string } = {},
  ): Promise<JsonRpcMessage> {
    const existing = this.messages.find(predicate);
    if (existing) return existing;
    const description = options.description ?? 'message';
    const timeoutMs = options.timeoutMs ?? 5_000;
    return new Promise<JsonRpcMessage>((resolve, reject) => {
      const waiter: Waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${description}.`));
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isServerRequest(message: JsonRpcMessage): message is JsonRpcMessage & { id: string | number; method: string } {
  return typeof message.method === 'string' && message.id !== undefined && message.id !== null;
}

function isResponse(message: JsonRpcMessage): boolean {
  return message.method === undefined && message.id !== undefined && message.id !== null;
}

function toHostRequest(message: JsonRpcMessage): HostRequest {
  const request: HostRequest = { id: message.id as string | number, method: message.method as string };
  if (message.params !== undefined) request.params = message.params;
  return request;
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

async function pollUntil(deadline: number, check: () => boolean, intervalMs = 25): Promise<boolean> {
  while (Date.now() < deadline) {
    if (check()) return true;
    await delay(intervalMs);
  }
  return check();
}

abstract class BaseParityClient implements ParityClient {
  protected readonly inbox = new Inbox();
  protected nextId = 1;
  private session: string | null = null;

  constructor(protected readonly server: ParityServer) {}

  protected abstract begin(method: string, params: Record<string, unknown>, timeoutMs: number): PendingCall;

  abstract connect(options?: { capabilities?: Record<string, unknown>; clientName?: string }): Promise<JsonRpcMessage>;
  abstract notify(method: string, params?: Record<string, unknown>): Promise<void>;
  abstract respond(id: string | number, result: Record<string, unknown>): Promise<void>;
  abstract cancel(id: string | number): Promise<void>;
  abstract recover(): Promise<void>;
  abstract close(): Promise<void>;
  abstract stderr(): string;

  sessionId(): string | null {
    return this.session;
  }

  protected setSession(session: string | null): void {
    this.session = session;
  }

  protected newId(): number {
    const id = this.nextId;
    this.nextId += 1;
    return id;
  }

  startRequest(
    method: string,
    params: Record<string, unknown> = {},
    options: { timeoutMs?: number } = {},
  ): PendingCall {
    return this.begin(method, params, options.timeoutMs ?? 15_000);
  }

  request(
    method: string,
    params: Record<string, unknown> = {},
    options: { timeoutMs?: number } = {},
  ): Promise<JsonRpcMessage> {
    return this.startRequest(method, params, options).response;
  }

  messages(): JsonRpcMessage[] {
    return this.inbox.all();
  }

  hostRequests(): HostRequest[] {
    return this.inbox.all().filter(isServerRequest).map(toHostRequest);
  }

  async waitForHostRequest(method: string, options: { timeoutMs?: number } = {}): Promise<HostRequest> {
    const message = await this.waitForMessage(
      (candidate) => isServerRequest(candidate) && candidate.method === method,
      {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        description: `server request ${method}`,
      },
    );
    return toHostRequest(message);
  }

  waitForMessage(
    predicate: (message: JsonRpcMessage) => boolean,
    options: { timeoutMs?: number; description?: string } = {},
  ): Promise<JsonRpcMessage> {
    return this.inbox.waitFor(predicate, options);
  }

  hasResponse(id: string | number): boolean {
    return this.inbox.all().some((message) => isResponse(message) && String(message.id) === String(id));
  }

  async waitForSession(timeoutMs = 10_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    const found = await pollUntil(deadline, () => this.sessionId() !== null);
    const session = this.sessionId();
    if (!found || session === null) throw new Error(`No MCP session id after ${timeoutMs}ms. stderr=${this.stderr()}`);
    return session;
  }
}

/** Reference peer: talks Streamable HTTP directly, with its own standalone SSE stream. */
export class HttpParityClient extends BaseParityClient {
  private initializeParams: Record<string, unknown> | null = null;
  private protocolVersion: string | null = null;
  private readonly subscriptions = new Set<string>();
  private readonly inFlight = new Map<string, AbortController>();
  private streamAbort: AbortController | null = null;
  private streamOpening: Promise<void> | null = null;

  private endpoint(): string {
    return `${normalizeBaseUrl(this.server.baseUrl)}/mcp`;
  }

  private headers(isInitialize: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.server.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const session = this.sessionId();
    if (session !== null && !isInitialize) headers['mcp-session-id'] = session;
    if (this.protocolVersion !== null) headers['mcp-protocol-version'] = this.protocolVersion;
    return headers;
  }

  private handle(message: JsonRpcMessage): void {
    this.inbox.push(message);
    void this.maybeOpenStream();
  }

  /** Keep the SSE stream open whenever the host declared elicitation or holds subscriptions. */
  private maybeOpenStream(): Promise<void> {
    const capabilities = (this.initializeParams?.capabilities ?? {}) as { elicitation?: unknown };
    if (Boolean(capabilities.elicitation) || this.subscriptions.size > 0) return this.openStream();
    return Promise.resolve();
  }

  private openStream(): Promise<void> {
    if (this.streamOpening !== null) return this.streamOpening;
    if (this.streamAbort !== null) return Promise.resolve();
    const session = this.sessionId();
    if (session === null) return Promise.resolve();
    const controller = new AbortController();
    this.streamAbort = controller;
    const opening = (async () => {
      const headers: Record<string, string> = {
        authorization: `Bearer ${this.server.token}`,
        accept: 'text/event-stream',
        'mcp-session-id': session,
      };
      if (this.protocolVersion !== null) headers['mcp-protocol-version'] = this.protocolVersion;
      let response: Response;
      try {
        response = await fetch(this.endpoint(), { method: 'GET', headers, signal: controller.signal });
      } catch {
        return;
      }
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        if (this.streamAbort === controller) this.streamAbort = null;
        return;
      }
      void this.pump(response, controller);
    })().finally(() => {
      if (this.streamOpening === opening) this.streamOpening = null;
    });
    this.streamOpening = opening;
    return opening;
  }

  private async pump(response: Response, controller: AbortController): Promise<void> {
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    const parser = createSseParser((event) => {
      const data = event.data.trim();
      if (!data) return;
      try {
        this.handle(JSON.parse(data) as JsonRpcMessage);
      } catch {
        /* ignore malformed events */
      }
    });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) parser.push(decoder.decode(value, { stream: true }));
      }
      parser.end();
    } catch {
      /* stream aborted or dropped */
    } finally {
      await reader.cancel().catch(() => undefined);
      if (this.streamAbort === controller) this.streamAbort = null;
    }
  }

  private async exchange(message: JsonRpcMessage, signal?: AbortSignal): Promise<JsonRpcMessage | null> {
    const isInitialize = message.method === 'initialize';
    const response = await fetch(this.endpoint(), {
      method: 'POST',
      headers: this.headers(isInitialize),
      body: JSON.stringify(message),
      ...(signal ? { signal } : {}),
    });
    const session = response.headers.get('mcp-session-id');
    if (session) this.setSession(session);

    let captured: JsonRpcMessage | null = null;
    const capture = (candidate: JsonRpcMessage): void => {
      if (
        captured === null &&
        message.id !== undefined &&
        message.id !== null &&
        String(candidate.id) === String(message.id)
      ) {
        captured = candidate;
      }
      this.handle(candidate);
    };

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) {
      const text = await response.text();
      const parser = createSseParser((event) => {
        const data = event.data.trim();
        if (!data) return;
        try {
          capture(JSON.parse(data) as JsonRpcMessage);
        } catch {
          /* ignore malformed events */
        }
      });
      parser.push(text);
      parser.end();
      return captured;
    }

    const text = await response.text();
    if (!text.trim()) {
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${message.method ?? 'response'}.`);
      return null;
    }
    const parsed = JSON.parse(text) as JsonRpcMessage | JsonRpcMessage[];
    for (const candidate of Array.isArray(parsed) ? parsed : [parsed]) capture(candidate);
    return captured;
  }

  protected begin(method: string, params: Record<string, unknown>, timeoutMs: number): PendingCall {
    const id = this.newId();
    const controller = new AbortController();
    this.inFlight.set(String(id), controller);
    const exchange = this.exchange({ jsonrpc: '2.0', id, method, params }, controller.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${method}.`));
      }, timeoutMs);
      timer.unref?.();
    });
    const response = (async () => {
      try {
        const captured = await Promise.race([exchange, timeout]);
        if (captured === null) throw new Error(`No response received for ${method}.`);
        if (method === 'resources/subscribe' && captured.error === undefined) {
          const uri = params.uri;
          if (typeof uri === 'string') {
            this.subscriptions.add(uri);
            await this.openStream();
          }
        }
        if (method === 'resources/unsubscribe') {
          const uri = params.uri;
          if (typeof uri === 'string') this.subscriptions.delete(uri);
        }
        return captured;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        this.inFlight.delete(String(id));
      }
    })();
    response.catch(() => undefined);
    return { id, response };
  }

  async connect(options: { capabilities?: Record<string, unknown>; clientName?: string } = {}): Promise<JsonRpcMessage> {
    this.initializeParams = {
      protocolVersion: '2025-06-18',
      capabilities: options.capabilities ?? {},
      clientInfo: { name: options.clientName ?? 'parity-host', version: '1.0.0' },
    };
    const result = await this.request('initialize', this.initializeParams, { timeoutMs: 10_000 });
    if (result.error) throw new Error(`initialize failed: ${JSON.stringify(result.error)}`);
    this.protocolVersion =
      (result.result as { protocolVersion?: string } | undefined)?.protocolVersion ?? this.protocolVersion;
    await this.notify('notifications/initialized');
    await this.maybeOpenStream();
    return result;
  }

  async notify(method: string, params: Record<string, unknown> = {}): Promise<void> {
    await this.exchange({ jsonrpc: '2.0', method, params });
  }

  async respond(id: string | number, result: Record<string, unknown>): Promise<void> {
    await this.exchange({ jsonrpc: '2.0', id, result });
  }

  async cancel(id: string | number): Promise<void> {
    await this.notify('notifications/cancelled', { requestId: id });
    const controller = this.inFlight.get(String(id));
    if (controller) {
      this.inFlight.delete(String(id));
      controller.abort();
    }
  }

  async recover(): Promise<void> {
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.setSession(null);
    if (this.initializeParams === null) throw new Error('connect() before recover().');
    const init = await this.exchange({
      jsonrpc: '2.0',
      id: this.newId(),
      method: 'initialize',
      params: this.initializeParams,
    });
    if (init?.error) throw new Error(`re-initialize failed: ${JSON.stringify(init.error)}`);
    await this.exchange({ jsonrpc: '2.0', method: 'notifications/initialized' });
    for (const uri of [...this.subscriptions]) {
      const response = await this.exchange({
        jsonrpc: '2.0',
        id: this.newId(),
        method: 'resources/subscribe',
        params: { uri },
      });
      if (response?.error) this.subscriptions.delete(uri);
    }
    await this.openStream();
  }

  async close(): Promise<void> {
    this.streamAbort?.abort();
    this.streamAbort = null;
    const session = this.sessionId();
    if (session === null) return;
    this.setSession(null);
    const response = await fetch(this.endpoint(), {
      method: 'DELETE',
      headers: { authorization: `Bearer ${this.server.token}`, 'mcp-session-id': session },
    });
    await response.body?.cancel().catch(() => undefined);
  }

  stderr(): string {
    return '';
  }
}

/** Peer: spawns the real `curio-mcp` stdio connector and speaks newline JSON-RPC to it. */
export class StdioParityClient extends BaseParityClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    string,
    { resolve: (message: JsonRpcMessage) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private stdoutBuffer = '';
  private stderrText = '';
  private readonly sessionsBefore: number;

  constructor(server: ParityServer) {
    super(server);
    this.sessionsBefore = server.sessionCount();
    this.child = spawn(process.execPath, ['--import', 'tsx', cliPath], {
      env: {
        ...process.env,
        CURIO_URL: server.baseUrl,
        CURIO_TOKEN: server.token,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrText += chunk;
    });
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let index = this.stdoutBuffer.indexOf('\n');
    while (index !== -1) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      index = this.stdoutBuffer.indexOf('\n');
      if (!line) continue;
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(line) as JsonRpcMessage;
      } catch {
        continue;
      }
      if (message.method === undefined && message.id !== undefined && message.id !== null) {
        const pending = this.pending.get(String(message.id));
        if (pending) {
          this.pending.delete(String(message.id));
          clearTimeout(pending.timer);
          pending.resolve(message);
        }
      }
      this.inbox.push(message);
    }
  }

  private write(message: JsonRpcMessage): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  override sessionId(): string | null {
    // The server is the authority for this peer: the connector does not (and should not)
    // print its session id, so the test observes the header on the initialize response.
    return this.server.latestSession();
  }

  override async waitForSession(timeoutMs = 10_000): Promise<string> {
    const found = await pollUntil(
      Date.now() + timeoutMs,
      () => this.server.sessionCount() > this.sessionsBefore && this.server.latestSession() !== null,
    );
    const session = this.server.latestSession();
    if (!found || session === null) {
      throw new Error(`The server assigned no MCP session after ${timeoutMs}ms. stderr=${this.stderr()}`);
    }
    return session;
  }

  protected begin(method: string, params: Record<string, unknown>, timeoutMs: number): PendingCall {
    const id = this.newId();
    const response = new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${method}. stderr=${this.stderr()}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(String(id), { resolve, reject, timer });
    });
    response.catch(() => undefined);
    this.write({ jsonrpc: '2.0', id, method, params });
    return { id, response };
  }

  async connect(options: { capabilities?: Record<string, unknown>; clientName?: string } = {}): Promise<JsonRpcMessage> {
    const result = await this.request(
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: options.capabilities ?? {},
        clientInfo: { name: options.clientName ?? 'parity-host', version: '1.0.0' },
      },
      { timeoutMs: 15_000 },
    );
    if (result.error) throw new Error(`initialize failed: ${JSON.stringify(result.error)} stderr=${this.stderr()}`);
    await this.notify('notifications/initialized');
    return result;
  }

  async notify(method: string, params: Record<string, unknown> = {}): Promise<void> {
    this.write({ jsonrpc: '2.0', method, params });
  }

  async respond(id: string | number, result: Record<string, unknown>): Promise<void> {
    this.write({ jsonrpc: '2.0', id, result });
  }

  async cancel(id: string | number): Promise<void> {
    this.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
    const pending = this.pending.get(String(id));
    if (pending) {
      this.pending.delete(String(id));
      clearTimeout(pending.timer);
      pending.reject(new Error(`cancelled ${id}`));
    }
  }

  async recover(): Promise<void> {
    // A request after the server forgot the session transparently re-initializes and
    // resubscribes; the connector must never replay a call whose outcome was uncertain.
    const before = this.server.sessionCount();
    await this.request('tools/list', {}, { timeoutMs: 15_000 });
    const changed = await pollUntil(Date.now() + 10_000, () => this.server.sessionCount() > before);
    if (!changed) throw new Error(`The connector did not re-initialize. stderr=${this.stderr()}`);
  }

  async close(): Promise<void> {
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear();
    if (this.child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL');
        resolve();
      }, 10_000);
      timer.unref?.();
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      // Closing stdin is the graceful path: the connector flushes stdout, ends its MCP
      // session and exits 0.
      this.child.stdin.end();
    });
  }

  stderr(): string {
    return this.stderrText;
  }
}

/** Wait until the server records a session id different from `previous` (idle recovery). */
export async function waitForSessionReplacement(
  server: ParityServer,
  previous: string,
  timeoutMs = 10_000,
): Promise<string> {
  const replaced = await pollUntil(Date.now() + timeoutMs, () => {
    const latest = server.latestSession();
    return latest !== null && latest !== previous;
  });
  const latest = server.latestSession();
  if (!replaced || latest === null) {
    throw new Error(`The connector did not establish a replacement MCP session within ${timeoutMs}ms.`);
  }
  return latest;
}

export interface TransportParitySuiteOptions {
  label: string;
  createClient: (server: ParityServer) => ParityClient;
}

async function createArtifact(client: ParityClient, title: string, content: string): Promise<string> {
  const response = await client.request('tools/call', {
    name: 'curio_create',
    arguments: { title, type: 'text/markdown', content },
  });
  expect(response.error, JSON.stringify(response.error)).toBeUndefined();
  const result = response.result as { isError?: boolean; structuredContent?: { slug?: string } };
  expect(result.isError, JSON.stringify(result)).toBeFalsy();
  return String(result.structuredContent?.slug);
}

function patchArtifact(client: ParityClient, slug: string, parentVersion: number): Promise<JsonRpcMessage> {
  return client.request('tools/call', {
    name: 'curio_patch',
    arguments: {
      artifact: slug,
      parent_version: parentVersion,
      patches: [{ search: '# v1', replace: '# v2 patched' }],
      change_note: 'parity patch',
    },
  });
}

/** Register one behavioral suite; call once per transport. */
export function defineTransportParitySuite(options: TransportParitySuiteOptions): void {
  describe(`MCP transport parity — ${options.label}`, () => {
    let server: ParityServer;
    let client: ParityClient | undefined;

    const connect = async (connectOptions?: {
      capabilities?: Record<string, unknown>;
      clientName?: string;
    }): Promise<ParityClient> => {
      client = options.createClient(server);
      await client.connect({ capabilities: { elicitation: {} }, ...connectOptions });
      return client;
    };

    beforeAll(async () => {
      server = await startParityServer();
    });

    afterAll(async () => {
      await server?.close();
    });

    afterEach(async () => {
      if (client) await client.close();
      client = undefined;
    });

    it('initializes and lists the tools for this credential', async () => {
      const connected = await connect();
      const list = await connected.request('tools/list');
      expect(list.error).toBeUndefined();
      const tools = (list.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
      expect(tools).toContain('curio_create');
      expect(tools).toContain('curio_patch');
      expect(tools).toContain('curio_get');
    });

    it('creates, patches, and reads an artifact', async () => {
      const connected = await connect();
      const slug = await createArtifact(connected, `${options.label} round trip`, '# v1\n');

      const patched = await patchArtifact(connected, slug, 1);
      const structured = (patched.result as { structuredContent?: { version?: number } }).structuredContent;
      expect(structured?.version).toBe(2);

      const read = await connected.request('tools/call', {
        name: 'curio_get',
        arguments: { artifact: slug },
      });
      const content = (read.result as { structuredContent?: { version?: { content?: string } } }).structuredContent
        ?.version?.content;
      expect(content).toContain('# v2 patched');
    });

    it('delivers resource subscription notifications', async () => {
      const connected = await connect();
      const slug = await createArtifact(connected, `${options.label} notifications`, '# v1\n');

      const subscribed = await connected.request('resources/subscribe', { uri: `curio://${slug}` });
      expect(subscribed.error, JSON.stringify(subscribed.error)).toBeUndefined();

      // A human-side event (REST comment routed to the agent) publishes the subscription.
      await server.addComment(slug, 'Parity: please take a look at this.');

      await connected.waitForMessage(
        (message) =>
          message.method === 'notifications/resources/updated' &&
          (message.params as { uri?: string } | undefined)?.uri === `curio://${slug}`,
        { timeoutMs: 10_000, description: 'resources/updated' },
      );
    });

    it('executes an inline-approved HL-2 action exactly once', async () => {
      const connected = await connect();
      const slug = await createArtifact(connected, `${options.label} approve`, '# v1\n');

      const call = connected.startRequest('tools/call', {
        name: 'curio_share',
        arguments: { artifact: slug, emails: ['approve@example.com'], role: 'viewer' },
      });
      const request = await connected.waitForHostRequest('elicitation/create');
      expect(JSON.stringify(request.params)).toContain('approve@example.com');
      await connected.respond(request.id, { action: 'accept', content: { decision: 'allow' } });

      const result = (await call.response).result as {
        isError?: boolean;
        structuredContent?: { results?: { status: string }[] };
      };
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      expect(result.structuredContent?.results?.[0]?.status).toBe('invited');

      const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
      const grants = await server.curio.deps.repo.listGrants(artifact!.id);
      expect(grants.filter((grant) => grant.principal === 'approve@example.com')).toHaveLength(1);
    });

    it('aborts an inline-denied HL-2 action without side effects', async () => {
      const connected = await connect();
      const slug = await createArtifact(connected, `${options.label} deny`, '# v1\n');

      const call = connected.startRequest('tools/call', {
        name: 'curio_share',
        arguments: { artifact: slug, emails: ['deny@example.com'], role: 'viewer' },
      });
      const request = await connected.waitForHostRequest('elicitation/create');
      await connected.respond(request.id, { action: 'accept', content: { decision: 'deny' } });

      const result = (await call.response).result as { isError?: boolean; structuredContent?: { error?: string } };
      expect(result.isError).toBe(true);
      expect(result.structuredContent?.error).toBe('confirmation_denied');

      const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
      expect(await server.curio.deps.repo.findGrant(artifact!.id, 'deny@example.com')).toBeUndefined();
    });

    it('falls back to a web confirmation when the host never answers', async () => {
      const connected = await connect();
      const slug = await createArtifact(connected, `${options.label} timeout`, '# v1\n');

      const call = connected.startRequest('tools/call', {
        name: 'curio_share',
        arguments: { artifact: slug, emails: ['timeout@example.com'], role: 'viewer' },
      });
      // Receive the prompt but never answer: the server must time out and return the pending
      // confirmation instead of stalling the call.
      await connected.waitForHostRequest('elicitation/create');
      const result = (await call.response).result as {
        isError?: boolean;
        structuredContent?: { status?: string; confirmation_url?: string };
      };
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      expect(result.structuredContent?.status).toBe('pending_confirmation');
      expect(result.structuredContent?.confirmation_url).toContain('/confirm/');
    });

    it('never prompts a host that is not on the elicitation allowlist', async () => {
      const connected = await connect({ clientName: 'unlisted-host' });
      const slug = await createArtifact(connected, `${options.label} unlisted`, '# v1\n');

      const response = await connected.request('tools/call', {
        name: 'curio_share',
        arguments: { artifact: slug, emails: ['unlisted@example.com'], role: 'viewer' },
      });
      const result = response.result as {
        isError?: boolean;
        structuredContent?: { status?: string; confirmation_url?: string };
      };
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      expect(result.structuredContent?.status).toBe('pending_confirmation');
      expect(result.structuredContent?.confirmation_url).toContain('/confirm/');
      expect(connected.hostRequests().some((request) => request.method === 'elicitation/create')).toBe(false);
    });

    it('cancels a blocked call without replying or writing the mutation', async () => {
      const connected = await connect();
      const slug = await createArtifact(connected, `${options.label} cancel`, '# v1\n');

      const call = connected.startRequest('tools/call', {
        name: 'curio_share',
        arguments: { artifact: slug, emails: ['cancelled@example.com'], role: 'viewer' },
      });
      await connected.waitForHostRequest('elicitation/create');
      await connected.cancel(call.id);
      await call.response.catch(() => undefined);

      // A late server reply must be suppressed, not written to the host.
      await delay(400);
      expect(connected.hasResponse(call.id)).toBe(false);
      // The session keeps working afterwards.
      const list = await connected.request('tools/list');
      expect((list.result as { tools?: unknown[] }).tools?.length).toBeGreaterThan(0);

      const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
      expect(await server.curio.deps.repo.findGrant(artifact!.id, 'cancelled@example.com')).toBeUndefined();
    });

    it('recovers a dropped session, resubscribes, and never duplicates a finished call', async () => {
      const connected = await connect();
      const title = `${options.label} reconnect`;
      const slug = await createArtifact(connected, title, '# v1\n');
      const subscribed = await connected.request('resources/subscribe', { uri: `curio://${slug}` });
      expect(subscribed.error).toBeUndefined();

      const sessionId = await connected.waitForSession();
      const sessionsBeforeDrop = server.sessionCount();
      // A real disconnect: the server ends the session and tears down its event stream, the
      // same state a replica restart or an idle sweep leaves behind.
      await server.dropSession(sessionId);
      await connected.recover();

      // Recovery must establish a *new* server-side session, not resurrect the old one.
      expect(server.sessionCount()).toBeGreaterThan(sessionsBeforeDrop);
      const recoveredSession = await connected.waitForSession();
      expect(recoveredSession).not.toBe(sessionId);

      // The artifact is still writable after recovery…
      const patched = await patchArtifact(connected, slug, 1);
      expect((patched.result as { structuredContent?: { version?: number } }).structuredContent?.version).toBe(2);
      // …and only authorized subscriptions were restored, so notifications still arrive.
      await server.addComment(slug, 'Parity: after reconnect, take a look.');
      await connected.waitForMessage(
        (message) =>
          message.method === 'notifications/resources/updated' &&
          (message.params as { uri?: string } | undefined)?.uri === `curio://${slug}`,
        { timeoutMs: 10_000, description: 'resources/updated after reconnect' },
      );

      const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
      const owned = await server.curio.deps.repo.listArtifactsForOwner(artifact!.ownerId);
      expect(owned.filter((row) => row.title === title)).toHaveLength(1);
      expect(owned.filter((row) => row.slug === slug)).toHaveLength(1);
    });

    it('keeps concurrent calls distinct (no lost or duplicated work)', async () => {
      const connected = await connect();
      const titles = Array.from({ length: 5 }, (_, index) => `${options.label} concurrent ${index}`);
      const responses = await Promise.all(
        titles.map((title) =>
          connected.request('tools/call', {
            name: 'curio_create',
            arguments: { title, type: 'text/markdown', content: `# ${title}\n` },
          }),
        ),
      );
      const slugs = responses.map((response) =>
        String((response.result as { structuredContent?: { slug?: string } }).structuredContent?.slug),
      );
      expect(new Set(slugs).size).toBe(titles.length);
      for (const slug of slugs) {
        expect(await server.curio.deps.repo.findArtifactBySlug(slug)).toBeTruthy();
      }
    });
  });
}

export async function waitForCondition(
  predicate: () => boolean,
  description: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(20);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}.`);
}

/* -------------------------------------------------------------------------------------------- */
/* Modern (2026-07-28) parity: official v2 client over HTTP and over the spawned connector     */
/* -------------------------------------------------------------------------------------------- */

export interface ModernPeer {
  client: Client;
  stderr: () => string;
  close: () => Promise<void>;
}

export interface ModernConnectOptions {
  /** Envelope clientInfo.name (default `parity-host`, the inline-approval allowlist entry). */
  name?: string;
  capabilities?: Record<string, unknown>;
  versionNegotiation?: { mode?: 'auto' | 'legacy' | { pin: string } };
  token?: string;
  /** Override the target URL (for example a holding proxy in front of the real server). */
  url?: string;
  /** Fetch wrapper for the direct HTTP peer (e.g. OAuth refresh on 401). */
  httpFetch?: FetchLike;
  /** Saved OAuth profile for the spawned connector (real OAuth refresh on 401). */
  credentials?: ParityOAuthCredentials;
  /** Extra environment for the spawned connector. */
  env?: Record<string, string>;
}

export interface ModernTransportAdapter {
  kind: 'http' | 'stdio';
  label: string;
  connect: (server: ParityServer, options?: ModernConnectOptions) => Promise<ModernPeer>;
}

function createModernClient(options: ModernConnectOptions): Client {
  return new Client(
    { name: options.name ?? 'parity-host', version: '1.0.0' },
    {
      capabilities: options.capabilities ?? { elicitation: {} },
      versionNegotiation: options.versionNegotiation ?? { mode: 'auto' },
      logger: { debug: () => undefined, warn: () => undefined },
    },
  );
}

export const modernHttpAdapter: ModernTransportAdapter = {
  kind: 'http',
  label: 'Streamable HTTP',
  connect: async (server, options = {}) => {
    const token = options.token ?? server.token;
    const endpoint = `${normalizeBaseUrl(options.url ?? server.baseUrl)}/mcp`;
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      ...(options.httpFetch ? { fetch: options.httpFetch } : {}),
    });
    const client = createModernClient(options);
    await client.connect(transport);
    return {
      client,
      stderr: () => '',
      close: async () => {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
      },
    };
  },
};

export const modernStdioAdapter: ModernTransportAdapter = {
  kind: 'stdio',
  label: 'stdio connector',
  connect: async (server, options = {}) => {
    const env: Record<string, string> = { ...(options.env ?? {}) };
    let configDir: string | null = null;
    if (options.credentials) {
      configDir = await mkdtemp(path.join(tmpdir(), 'curio-modern-stdio-'));
      await mkdir(configDir, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(configDir, 'credentials.json'),
        `${JSON.stringify(options.credentials, null, 2)}\n`,
        { mode: 0o600 },
      );
      env.CURIO_CONFIG_DIR = configDir;
    } else {
      env.CURIO_TOKEN = options.token ?? server.token;
    }
    env.CURIO_URL = options.url ?? server.baseUrl;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', cliPath],
      env,
      stderr: 'pipe',
    });
    let stderrText = '';
    transport.stderr?.on('data', (chunk) => {
      stderrText += String(chunk);
    });
    const client = createModernClient(options);
    try {
      await client.connect(transport);
    } catch (error) {
      await transport.close().catch(() => undefined);
      if (configDir !== null) await rm(configDir, { recursive: true, force: true });
      throw error;
    }
    return {
      client,
      stderr: () => stderrText,
      close: async () => {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
        if (configDir !== null) await rm(configDir, { recursive: true, force: true });
      },
    };
  },
};

export interface CapturedMcpRequest {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  parsed: JsonRpcMessage | null;
}

export interface HoldingProxy {
  url: string;
  requests: () => CapturedMcpRequest[];
  waitUntilHeld: (timeoutMs?: number) => Promise<void>;
  waitUntilAborted: (timeoutMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

function waitForSignal(promise: Promise<void>, description: string, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${description}.`)), timeoutMs);
    timer.unref?.();
    promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * A real HTTP reverse proxy in front of Curio that holds matching MCP POSTs until the client
 * closes its connection. Used to observe cancellation/stream close on both transports.
 */
export async function startHoldingProxy(
  targetBaseUrl: string,
  shouldHold: (message: JsonRpcMessage) => boolean,
): Promise<HoldingProxy> {
  const target = new URL(normalizeBaseUrl(targetBaseUrl));
  const requests: CapturedMcpRequest[] = [];
  const sockets = new Set<import('node:net').Socket>();
  let markHeld: (() => void) | undefined;
  let markAborted: (() => void) | undefined;
  const heldPromise = new Promise<void>((resolve) => { markHeld = resolve; });
  const abortedPromise = new Promise<void>((resolve) => { markAborted = resolve; });
  let held = false;
  let aborted = false;
  const syncMarkHeld = (): void => { markHeld?.(); markHeld = undefined; };
  const syncMarkAborted = (): void => { markAborted?.(); markAborted = undefined; };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let parsed: JsonRpcMessage | null = null;
      try {
        const value: unknown = JSON.parse(body);
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
          parsed = value as JsonRpcMessage;
        }
      } catch {
        parsed = null;
      }
      requests.push({
        method: req.method ?? 'GET',
        headers: req.headers,
        body,
        parsed,
      });
      if (parsed !== null && shouldHold(parsed)) {
        held = true;
        syncMarkHeld();
        const onClosed = (): void => {
          if (res.writableEnded) return;
          aborted = true;
          syncMarkAborted();
        };
        req.on('aborted', onClosed);
        res.on('close', onClosed);
        return;
      }
      const forwardHeaders: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined || name === 'host' || name === 'connection' || name === 'content-length') continue;
        forwardHeaders[name] = value;
      }
      const upstream = httpRequest(
        `${target.origin}${req.url ?? '/'}`,
        { method: req.method ?? 'GET', headers: forwardHeaders },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
          upstreamRes.on('error', () => res.destroy());
        },
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('holding proxy upstream error');
      });
      res.on('close', () => {
        if (!res.writableEnded) upstream.destroy();
      });
      upstream.end(body.length > 0 ? body : undefined);
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const url = await new Promise<string>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Expected a TCP address for the holding proxy.'));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
  return {
    url,
    requests: () => [...requests],
    waitUntilHeld: (timeoutMs = 5_000) => {
      if (held) return Promise.resolve();
      return waitForSignal(heldPromise, 'the held request', timeoutMs);
    },
    waitUntilAborted: (timeoutMs = 5_000) => {
      if (aborted) return Promise.resolve();
      return waitForSignal(abortedPromise, 'the held request to be aborted', timeoutMs);
    },
    close: async () => {
      (server as { closeAllConnections?: () => void }).closeAllConnections?.();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function toolStructured(result: { structuredContent?: unknown }): Record<string, unknown> {
  const value = result.structuredContent;
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

async function createModernArtifact(client: Client, title: string, content: string): Promise<string> {
  const result = await client.callTool({
    name: 'curio_create',
    arguments: { title, type: 'text/markdown', content },
  });
  expect(result.isError, JSON.stringify(result)).toBeFalsy();
  const slug = toolStructured(result).slug;
  if (typeof slug !== 'string' || slug.length === 0) throw new Error('curio_create returned no slug.');
  return slug;
}

export interface ModernParitySuiteOptions {
  label: string;
  transport: ModernTransportAdapter;
}

/** Register one modern behavioral suite; run it once per transport. */
export function defineModernTransportParitySuite(options: ModernParitySuiteOptions): void {
  const { transport } = options;
  describe(`MCP 2026-07-28 parity — ${options.label}`, () => {
    let server: ParityServer;
    let peer: ModernPeer | undefined;
    const extraClosers: (() => Promise<void>)[] = [];

    const connect = async (connectOptions?: ModernConnectOptions): Promise<ModernPeer> => {
      peer = await transport.connect(server, connectOptions);
      return peer;
    };

    beforeAll(async () => {
      server = await startParityServer();
    });

    afterAll(async () => {
      await server?.close();
    });

    afterEach(async () => {
      while (extraClosers.length > 0) await extraClosers.pop()?.();
      if (peer) await peer.close();
      peer = undefined;
    });

    it('auto-negotiates and pins the modern era without creating an MCP session', async () => {
      const sessionsBefore = server.sessionCount();
      const { client } = await connect();
      expect(client.getProtocolEra()).toBe('modern');
      expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
      expect(client.getDiscoverResult()?.supportedVersions).toEqual(['2026-07-28']);
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain('curio_create');
      expect(tools).toContain('curio_get');
      expect(server.sessionCount()).toBe(sessionsBefore);
      await peer?.close();
      peer = undefined;

      const pinned = await connect({ versionNegotiation: { mode: { pin: '2026-07-28' } } });
      expect(pinned.client.getProtocolEra()).toBe('modern');
      expect(pinned.client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
      expect(server.sessionCount()).toBe(sessionsBefore);
    });

    it('creates, patches and reads tools and resources over the modern wire', async () => {
      const { client } = await connect();
      const slug = await createModernArtifact(client, `${options.label} modern tools`, '# v1\n');

      const read = await client.callTool({ name: 'curio_get', arguments: { artifact: slug } });
      expect(toolStructured(read).version).toMatchObject({ content: '# v1\n' });

      const patched = await client.callTool({
        name: 'curio_patch',
        arguments: {
          artifact: slug,
          parent_version: 1,
          patches: [{ search: '# v1', replace: '# v2 patched' }],
          change_note: 'modern parity patch',
        },
      });
      expect(toolStructured(patched).version).toBe(2);

      const resources = await client.listResources();
      expect(resources.resources.map((resource) => resource.uri)).toContain(`curio://${slug}`);
      const templates = await client.listResourceTemplates();
      expect(templates.resourceTemplates.map((template) => template.uriTemplate)).toContain('curio://{slug}/handoff');
      const content = await client.readResource({ uri: `curio://${slug}` });
      const first = content.contents[0];
      expect(first && 'text' in first ? first.text : '').toContain('# v2 patched');
    });

    it('approves and denies a gated share through input_required', async () => {
      const { client } = await connect();
      const slug = await createModernArtifact(client, `${options.label} modern approvals`, '# v1\n');
      const prompts: string[] = [];
      let decision: 'allow' | 'deny' = 'allow';
      client.setRequestHandler('elicitation/create', async (request) => {
        prompts.push(request.params.message);
        return { action: 'accept', content: { decision } };
      });

      const approved = await client.callTool({
        name: 'curio_share',
        arguments: { artifact: slug, emails: ['modern-approve@example.com'], role: 'viewer' },
      });
      expect(approved.isError, JSON.stringify(approved)).toBeFalsy();
      expect(toolStructured(approved).results).toEqual([
        expect.objectContaining({ email: 'modern-approve@example.com', status: 'invited' }),
      ]);
      expect(prompts.some((message) => message.includes('modern-approve@example.com'))).toBe(true);
      const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
      expect(await server.curio.deps.repo.findGrant(artifact!.id, 'modern-approve@example.com')).toMatchObject({
        status: 'pending',
      });

      decision = 'deny';
      const denied = await client.callTool({
        name: 'curio_share',
        arguments: { artifact: slug, emails: ['modern-deny@example.com'], role: 'viewer' },
      });
      expect(denied.isError).toBe(true);
      expect(toolStructured(denied)).toMatchObject({ error: 'confirmation_denied' });
      expect(await server.curio.deps.repo.findGrant(artifact!.id, 'modern-deny@example.com')).toBeUndefined();
    });

    it('listens for updates and ends gracefully when the credential is revoked', async () => {
      const token = await server.mintToken({ name: 'modern-listen-revoke' });
      const { client } = await connect({ token });
      const slug = await createModernArtifact(client, `${options.label} modern listen`, '# v1\n');
      const uri = `curio://${slug}`;
      const received: string[] = [];
      client.setNotificationHandler('notifications/resources/updated', (notification) => {
        received.push(notification.params.uri);
      });
      const sub = await client.listen({ resourceSubscriptions: [uri] });
      expect(sub.honoredFilter).toEqual({ resourceSubscriptions: [uri] });
      expect(server.curio.deps.broker.count()).toBeGreaterThanOrEqual(1);

      await server.addComment(slug, 'Modern parity listen update');
      await waitForCondition(() => received.includes(uri), 'the listen update notification');

      await server.revokeToken(token);
      await expect(sub.closed).resolves.toBe('graceful');
      await waitForCondition(() => server.curio.deps.broker.count() === 0, 'listen cleanup after revocation');
    });

    it('cancels an in-flight call, closes the request stream and never forwards cancellation', async () => {
      const proxy = await startHoldingProxy(
        server.baseUrl,
        (message) =>
          message.method === 'tools/call' &&
          (message.params as { name?: unknown } | undefined)?.name === 'curio_get' &&
          ((message.params as { arguments?: { artifact?: unknown } } | undefined)?.arguments?.artifact ===
            'modern-cancel-probe'),
      );
      extraClosers.push(() => proxy.close());
      const { client } = await connect({ url: proxy.url });
      const controller = new AbortController();
      const call = client.callTool(
        { name: 'curio_get', arguments: { artifact: 'modern-cancel-probe' } },
        { signal: controller.signal },
      );
      await proxy.waitUntilHeld();
      controller.abort(new Error('cancel the call'));
      await expect(call).rejects.toThrow();
      await proxy.waitUntilAborted();
      await delay(100);
      expect(proxy.requests().some((request) => request.parsed?.method === 'notifications/cancelled')).toBe(false);

      const list = await client.listTools();
      expect(list.tools.some((tool) => tool.name === 'curio_get')).toBe(true);
    });

    it('runs 20 parallel calls with 3 listens open', async () => {
      const { client } = await connect();
      const listened: { slug: string; uri: string }[] = [];
      const received: string[] = [];
      client.setNotificationHandler('notifications/resources/updated', (notification) => {
        received.push(notification.params.uri);
      });
      const listens: Awaited<ReturnType<Client['listen']>>[] = [];
      for (let index = 0; index < 3; index += 1) {
        const slug = await createModernArtifact(client, `${options.label} parallel listen ${index}`, `# listen ${index}\n`);
        const uri = `curio://${slug}`;
        listened.push({ slug, uri });
        listens.push(await client.listen({ resourceSubscriptions: [uri] }));
      }
      extraClosers.push(async () => {
        for (const sub of listens) await sub.close().catch(() => undefined);
      });

      const responses = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          client.callTool({
            name: 'curio_create',
            arguments: {
              title: `${options.label} parallel call ${index}`,
              type: 'text/markdown',
              content: `# parallel ${index}\n`,
            },
          }),
        ),
      );
      const slugs = responses.map((response) => {
        expect(response.isError, JSON.stringify(response)).toBeFalsy();
        return String(toolStructured(response).slug);
      });
      expect(new Set(slugs).size).toBe(20);
      for (const slug of slugs) {
        expect(await server.curio.deps.repo.findArtifactBySlug(slug)).toBeTruthy();
      }

      for (let index = 0; index < listened.length; index += 1) {
        await server.addComment(listened[index]!.slug, `parallel update ${index}`);
      }
      await waitForCondition(
        () => listened.every((entry) => received.includes(entry.uri)),
        'all three listen streams to deliver updates',
      );
    });

    it('cancels an open listen without a final result and cleans up', async () => {
      const { client } = await connect();
      const slug = await createModernArtifact(client, `${options.label} listen cancel`, '# v1\n');
      const uri = `curio://${slug}`;
      const received: string[] = [];
      client.setNotificationHandler('notifications/resources/updated', (notification) => {
        received.push(notification.params.uri);
      });
      const sub = await client.listen({ resourceSubscriptions: [uri] });
      await sub.close();
      await expect(sub.closed).resolves.toBe('local');
      const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
      await waitForCondition(
        () => server.curio.deps.broker.count(artifact!.id) === 0,
        'listen cleanup after cancel',
      );
      await server.addComment(slug, 'after cancel');
      await delay(200);
      expect(received).not.toContain(uri);
      const list = await client.listTools();
      expect(list.tools.length).toBeGreaterThan(0);
    }, 20_000);

    it('refreshes an OAuth access token once on 401 and retries the request', async () => {
      const oauth = await server.createOAuthCredentials();
      let refreshCalls = 0;
      let accessToken = oauth.access_token;
      let refreshToken = oauth.refresh_token;
      const httpFetch: FetchLike = async (input, init) => {
        const target = String(input);
        const first = await fetch(`${target}`, init);
        if (first.status !== 401) return first;
        await first.body?.cancel().catch(() => undefined);
        refreshCalls += 1;
        const rotated = await server.refreshOAuthToken(oauth.client_id, refreshToken);
        accessToken = rotated.access_token;
        refreshToken = rotated.refresh_token;
        const headers = new Headers(init?.headers);
        headers.set('authorization', `Bearer ${accessToken}`);
        return fetch(`${target}`, { ...init, headers });
      };
      const { client } = await connect({
        token: oauth.access_token,
        ...(transport.kind === 'http' ? { httpFetch } : { credentials: oauth }),
      });
      await server.invalidateAccessToken(oauth.access_token);
      const result = await client.callTool({
        name: 'curio_create',
        arguments: { title: `${options.label} refreshed`, type: 'text/markdown', content: '# refreshed\n' },
      });
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      expect(typeof toolStructured(result).slug).toBe('string');
      if (transport.kind === 'http') {
        expect(refreshCalls).toBe(1);
        expect(accessToken).not.toBe(oauth.access_token);
      } else {
        // The connector's own authorizedFetch performed the refresh on the real token endpoint.
        expect(refreshCalls).toBe(0);
      }
    });
  });
}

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
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, type ServerType } from '@hono/node-server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../../apps/server/src/config.js';
import { closeTestDb, createTestDb, TEST_POSTGRES_URL } from '../../../apps/server/test/helpers.js';
import { createApp, type CurioApp } from '../../../apps/server/src/index.js';
import { hashToken } from '../../../apps/server/src/services/crypto.js';
import type { ApiToken } from '../../../apps/server/src/db/types.js';
import { createSseParser, type JsonRpcMessage } from '../src/transport.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const cliPath = path.join(repoRoot, 'packages/curio-mcp/src/cli.ts');

export interface ParityServer {
  baseUrl: string;
  token: string;
  curio: CurioApp;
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

export async function startParityServer(env: Record<string, string> = {}): Promise<ParityServer> {
  const scratch = await mkdtemp(path.join(tmpdir(), 'curio-transport-parity-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    PORT: '3999',
    HOST: '127.0.0.1',
    BASE_URL: 'http://127.0.0.1:3999',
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
    const listening = serve({ fetch: recordingFetch, port: 0, hostname: '127.0.0.1' }, () => resolve(listening));
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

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

  return {
    baseUrl,
    token,
    get curio() {
      return curio;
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

import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { runProxy } from '../src/proxy.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serve, type ServerType } from '@hono/node-server';
import { loadConfig } from '../../../apps/server/src/config.js';
import { createApp, type CurioApp } from '../../../apps/server/src/index.js';
import { hashToken } from '../../../apps/server/src/services/crypto.js';
import type { ApiToken } from '../../../apps/server/src/db/types.js';
import {
  JsonLineWriter,
  StreamableHttpTransport,
  createSseParser,
  type JsonRpcMessage,
} from '../src/transport.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const cliPath = path.join(repoRoot, 'packages/curio-mcp/src/cli.ts');

let curio: CurioApp;
let server: ServerType;
let baseUrl: string;
let token: string;

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test',
    PORT: '3999',
    HOST: '127.0.0.1',
    BASE_URL: 'http://127.0.0.1:3999',
    SQLITE_PATH: ':memory:',
    SESSION_SECRET: 'stdio-test-secret-stdio-test-secret-32b',
    AUTH_MODE: 'local',
    LOG_LEVEL: 'silent',
  });
  curio = await createApp({ config });
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: curio.app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolve(info.port));
  });
  baseUrl = `http://127.0.0.1:${port}`;

  const user = await curio.deps.auth.provisionUser('stdio@example.com');
  token = `curio_${'stdio123'.slice(0, 8)}_secretsecretsecretsecret`;
  const record: ApiToken = {
    id: crypto.randomUUID(),
    userId: user.id,
    kind: 'static',
    name: 'stdio',
    prefix: 'stdio123',
    tokenHash: hashToken(token),
    scopes: ['curio:read', 'curio:write', 'curio:export'],
    artifactScopeJson: null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await curio.deps.repo.insertToken(record);
});

afterAll(async () => {
  server?.close();
  await curio?.close();
});

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

interface StdioHarness {
  send: (message: Record<string, unknown>) => void;
  next: (id: number) => Promise<Record<string, unknown>>;
  stderr: () => string;
  close: () => void;
}

function startStdio(): StdioHarness {
  const child = spawn(process.execPath, ['--import', 'tsx', cliPath], {
    env: { ...process.env, CURIO_URL: baseUrl, CURIO_TOKEN: token },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<number, Pending>();
  let buffer = '';
  let stderrText = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!line) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const id = parsed.id;
      if (typeof id === 'number' && pending.has(id)) {
        const entry = pending.get(id) as Pending;
        pending.delete(id);
        entry.resolve(parsed);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrText += chunk;
  });

  return {
    send: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
    next: (id) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            reject(new Error(`Timed out waiting for response ${id}. stderr: ${stderrText}`));
          }
        }, 15_000);
      }),
    stderr: () => stderrText,
    close: () => child.kill('SIGTERM'),
  };
}

describe('curio-mcp stdio connector', () => {
  it('proxies initialize, tools/list, tools/call, and resources over stdio', async () => {
    const harness = startStdio();
    try {
      const initPromise = harness.next(1);
      harness.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pi', version: '1.0.0' } },
      });
      const init = await initPromise;
      if (!init.result) throw new Error(`initialize failed: ${JSON.stringify(init)} stderr=${harness.stderr()}`);
      const serverInfo = (init.result as { serverInfo?: { name: string } }).serverInfo;
      expect(serverInfo?.name).toBe('curio');
      harness.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      const listPromise = harness.next(2);
      harness.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const list = await listPromise;
      const tools = (list.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
      expect(tools).toHaveLength(19);
      expect(tools).toContain('curio_create');
      expect(tools).not.toContain('curio_share');

      const createPromise = harness.next(3);
      harness.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'curio_create',
          arguments: { title: 'From stdio', type: 'text/markdown', content: '# stdio' },
        },
      });
      const created = await createPromise;
      const structured = (created.result as { structuredContent?: Record<string, unknown> }).structuredContent;
      expect(structured?.version).toBe(1);
      const slug = String(structured?.slug);

      const readPromise = harness.next(4);
      harness.send({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: `curio://${slug}` } });
      const read = await readPromise;
      const contents = (read.result as { contents: { text: string }[] }).contents;
      expect(contents[0]?.text).toContain('# stdio');

      // The stdio client name is recorded on the version (LC-6).
      const artifact = await curio.deps.repo.findArtifactBySlug(slug);
      const version = await curio.deps.repo.findVersion(artifact!.id, 1);
      expect(version?.createdVia).toBe('pi');
    } finally {
      harness.close();
    }
  }, 60_000);

  it('serializes initialize before subsequent pipelined requests so mcp-session-id is attached', async () => {
    const harness = startStdio();
    try {
      const p1 = harness.next(1);
      const p2 = harness.next(2);
      // Pipe initialize, notifications/initialized, and tools/list back-to-back without awaiting.
      harness.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pipe-test', version: '1.0.0' } },
      });
      harness.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      harness.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

      const init = await p1;
      expect(init.result).toBeTruthy();
      const list = await p2;
      expect((list.result as { tools?: unknown[] })?.tools?.length).toBeGreaterThan(0);
    } finally {
      harness.close();
    }
  }, 30_000);

  it('fails fast with an actionable message when CURIO_URL is missing', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', cliPath], {
      env: { ...process.env, CURIO_URL: '', CURIO_TOKEN: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderrText = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrText += chunk;
    });
    const code = await new Promise<number | null>((resolve) => {
      child.on('exit', (exitCode) => resolve(exitCode));
    });
    expect(code).toBe(1);
    expect(stderrText).toContain('CURIO_URL');
  }, 30_000);
});

/**
 * Transport hardening: incremental SSE, bounded queues, backpressure, cancellation and
 * session recovery. These drive `transport.ts`/`proxy.ts` directly with a scripted fetch so
 * the edge cases are deterministic (the parity suite covers the real server end to end).
 */

interface ScriptedSse {
  response: Response;
  push: (message: unknown) => void;
  close: () => void;
}

function scriptedSse(): ScriptedSse {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const encoder = new TextEncoder();
  return {
    response: new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    push: (message) => controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`)),
    close: () => controller.close(),
  };
}

function jsonRpcResponse(body: unknown, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Condition was not met within ${timeoutMs}ms.`);
}

const INITIALIZE: JsonRpcMessage = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: { elicitation: {} }, clientInfo: { name: 'pi' } },
};

describe('transport hardening', () => {
  it('parses SSE across chunk boundaries, CRLF, comments and multi-line data', () => {
    const events: string[] = [];
    const parser = createSseParser((event) => events.push(event.data));
    parser.push(': keep-alive\r\n\r\nevent: message\r\ndata: {"a"');
    parser.push(':1}\r\n\r\ndata: line1\ndata: line2\n\n');
    parser.end();
    expect(events).toEqual(['{"a":1}', 'line1\nline2']);
  });

  it('streams an incremental SSE POST reply (server request before the response)', async () => {
    const sse = scriptedSse();
    const fetchImpl: typeof fetch = async () => sse.response;
    const delivered: JsonRpcMessage[] = [];
    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp',
      headers: { 'x-curio-client': 'pi' },
      fetchImpl,
      deliver: (message) => delivered.push(message),
    });

    const initialized = transport.send(INITIALIZE);
    sse.push({ jsonrpc: '2.0', id: 'srv-1', method: 'elicitation/create', params: { message: 'ok?' } });
    await waitUntil(() => delivered.length === 1);
    expect(delivered[0]).toMatchObject({ id: 'srv-1', method: 'elicitation/create' });

    sse.push({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } });
    sse.close();
    await initialized;
    expect(delivered).toHaveLength(2);
    await transport.close();
  });

  it('bounds concurrent server requests and refuses the overflow instead of queueing it', async () => {
    const sse = scriptedSse();
    const posted: JsonRpcMessage[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') return sse.response;
      if (method === 'DELETE') return new Response(null, { status: 200 });
      const body = JSON.parse(String(init?.body)) as JsonRpcMessage;
      posted.push(body);
      if (body.method === 'initialize') {
        return jsonRpcResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
          { 'mcp-session-id': 'session-bounded' },
        );
      }
      return new Response(null, { status: 202 });
    };
    const delivered: JsonRpcMessage[] = [];
    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp',
      headers: {},
      fetchImpl,
      deliver: (message) => delivered.push(message),
      maxOutstandingServerRequests: 1,
    });

    await transport.send(INITIALIZE);
    await transport.requestStandaloneStream();
    sse.push({ jsonrpc: '2.0', id: 'a', method: 'sampling/createMessage', params: {} });
    sse.push({ jsonrpc: '2.0', id: 'b', method: 'sampling/createMessage', params: {} });

    await waitUntil(() => posted.some((message) => message.id === 'b' && message.error !== undefined));
    expect(delivered.filter((message) => message.method).map((message) => message.id)).toEqual(['a']);
    const refusal = posted.find((message) => message.id === 'b');
    expect((refusal?.error as { code?: number } | undefined)?.code).toBe(-32603);
    await transport.close();
  });

  it('never replays a request whose connection dropped mid-flight', async () => {
    const calls: JsonRpcMessage[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') return new Response(null, { status: 200 });
      const body = JSON.parse(String(init?.body)) as JsonRpcMessage;
      calls.push(body);
      if (body.method === 'initialize') {
        return jsonRpcResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
          { 'mcp-session-id': 'session-uncertain' },
        );
      }
      throw new TypeError('fetch failed');
    };
    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp',
      headers: {},
      fetchImpl,
      deliver: () => undefined,
    });

    await transport.send(INITIALIZE);
    const create: JsonRpcMessage = {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'curio_create', arguments: { title: 'once', type: 'text/markdown', content: '# once' } },
    };
    await expect(transport.send(create)).rejects.toThrow(/may already have been applied.*not retried/s);
    // Exactly one attempt: an uncertain mutation is never replayed.
    expect(calls.filter((message) => message.method === 'tools/call')).toHaveLength(1);
    await transport.close();
  });

  it('re-initializes a lost session, replays authorized subscriptions, and retries the 404 call once', async () => {
    const calls: JsonRpcMessage[] = [];
    const sseStreams: ScriptedSse[] = [];
    let session = 'session-one';
    let sessionLost = false;
    const fetchImpl: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') return new Response(null, { status: 200 });
      if (method === 'GET') {
        const sse = scriptedSse();
        sseStreams.push(sse);
        return sse.response;
      }
      const body = JSON.parse(String(init?.body)) as JsonRpcMessage;
      calls.push(body);
      if (body.method === 'initialize') {
        session = String(body.id).startsWith('curio-mcp-internal-') ? 'session-two' : session;
        return jsonRpcResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
          { 'mcp-session-id': session },
        );
      }
      if (body.method === 'resources/subscribe') {
        return jsonRpcResponse({ jsonrpc: '2.0', id: body.id, result: {} }, { 'mcp-session-id': session });
      }
      if (body.method === 'tools/call' && !sessionLost) {
        sessionLost = true;
        return jsonRpcResponse(
          { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } },
          { 'mcp-session-id': session, 'x-curio-mcp-session': 'not-found' },
          404,
        );
      }
      if (body.method === 'tools/call') {
        return jsonRpcResponse(
          { jsonrpc: '2.0', id: body.id, result: { version: 2 } },
          { 'mcp-session-id': session },
        );
      }
      return new Response(null, { status: 202 });
    };

    const delivered: JsonRpcMessage[] = [];
    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp',
      headers: {},
      fetchImpl,
      deliver: (message) => delivered.push(message),
    });
    await transport.send(INITIALIZE);
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await transport.send({ jsonrpc: '2.0', id: 2, method: 'resources/subscribe', params: { uri: 'curio://doc' } });

    const patch = await transport.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'curio_patch', arguments: { artifact: 'doc', parent_version: 1, patches: [] } },
    });
    void patch;

    // One 404-proven attempt plus one retry; nothing else replayed.
    const toolCalls = calls.filter((message) => message.method === 'tools/call');
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[1]).toMatchObject({ id: 3 });
    // Exactly one initialize for the original handshake and one for the recovery.
    expect(calls.filter((message) => message.method === 'initialize')).toHaveLength(2);
    // The subscription is replayed once for the new session, with the same URI.
    const subscribes = calls.filter((message) => message.method === 'resources/subscribe');
    expect(subscribes).toHaveLength(2);
    expect(subscribes[1]?.params).toMatchObject({ uri: 'curio://doc' });
    // Internal recovery traffic is never surfaced to the host.
    expect(JSON.stringify(delivered)).not.toContain('curio-mcp-internal-');
    expect(delivered.filter((message) => message.id === 3)).toHaveLength(1);
    await transport.close();
  });

  it.each([
    ['gateway 404', () => new Response('Not found', { status: 404 })],
    ['unrelated JSON 404', () => jsonRpcResponse({ error: 'not found' }, {}, 404)],
    ['heartbeat then EOF', () => new Response(': heartbeat\n\n', { headers: { 'content-type': 'text/event-stream' } })],
    ['empty response', () => new Response('')],
    ['unmatched ID', () => jsonRpcResponse({ jsonrpc: '2.0', id: 77, result: {} })],
    ['missing result', () => jsonRpcResponse({ jsonrpc: '2.0', id: 2 })],
    ['invalid error', () => jsonRpcResponse({ jsonrpc: '2.0', id: 2, error: null })],
    ['unexpected accepted', () => new Response(null, { status: 202 })],
  ] as const)('gives one uncertain outcome without replay for %s', async (_, reply) => {
    let attempts = 0;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (part) => { output += String(part); });
    const proxy = runProxy({
      url: 'https://curio.example.com', token: 'fixture', stdin, stdout,
      fetchImpl: async (_url, init) => {
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        const request = JSON.parse(String(init?.body)) as JsonRpcMessage;
        if (request.method === 'initialize') return jsonRpcResponse({ jsonrpc: '2.0', id: request.id, result: {} }, { 'mcp-session-id': 'test' });
        attempts += 1;
        return reply();
      },
    });
    stdin.end([ { ...INITIALIZE, params: {} }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'curio_create' } } ]
      .map((message) => JSON.stringify(message)).join('\n') + '\n');
    await proxy.done;
    expect(attempts).toBe(1);
    const messages = output.trim().split('\n').map((line) => JSON.parse(line) as JsonRpcMessage);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ id: 2, error: { message: expect.stringMatching(/may already have been applied/i) } });
  });

  it('never replays a mutation if recovery cannot initialize a new session', async () => {
    let initializes = 0, attempts = 0;
    const delivered: JsonRpcMessage[] = [];
    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp', deliver: (m) => delivered.push(m),
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as JsonRpcMessage;
        if (request.method === 'initialize') {
          if (++initializes === 1) return jsonRpcResponse({ jsonrpc: '2.0', id: request.id, result: {} }, { 'mcp-session-id': 'test' });
          return jsonRpcResponse({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'unavailable' } });
        }
        attempts++;
        return new Response(null, { status: 404, headers: { 'x-curio-mcp-session': 'not-found' } });
      },
    });
    await transport.send(INITIALIZE);
    await expect(transport.send({ jsonrpc: '2.0', id: 2, method: 'tools/call' })).rejects.toThrow(/replacement session/);
    expect(attempts).toBe(1);
    expect(delivered).toHaveLength(1);
    await transport.close();
  });

  it('times out a blocked POST without retrying or silently treating it as host cancellation', async () => {
    let attempts = 0;
    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp', deliver: () => undefined, requestTimeoutMs: 50,
      fetchImpl: async (_url, init) => {
        attempts++;
        return new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
        });
      },
    });
    await expect(transport.send(INITIALIZE)).rejects.toThrow(/may already have been applied/);
    expect(attempts).toBe(1);
    await transport.close();
  });

  it('coalesces late session-loss replies from the same generation', async () => {
    let inits = 0;
    let count = 0;
    const replies: JsonRpcMessage[] = [];
    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp', deliver: (m) => replies.push(m),
      fetchImpl: async (_url, init) => {
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        const request = JSON.parse(String(init?.body)) as JsonRpcMessage;
        if (request.method === 'initialize') return jsonRpcResponse({ jsonrpc: '2.0', id: request.id, result: {} }, { 'mcp-session-id': 'test-' + ++inits });
        if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (new Headers(init?.headers).get('mcp-session-id') === 'test-1') {
          if (request.id === 3) await waitUntil(() => count === 1);
          return new Response(null, { status: 404, headers: { 'x-curio-mcp-session': 'not-found' } });
        }
        count += 1;
        return jsonRpcResponse({ jsonrpc: '2.0', id: request.id, result: {} });
      },
    });
    await transport.send(INITIALIZE);
    await Promise.all([2, 3].map((id) => transport.send({ jsonrpc: '2.0', method: 'tools/list', id })));
    expect(inits).toBe(2);
    expect(replies.map((m) => m.id)).toEqual([1, 2, 3]);
    await transport.close();
  });

  it('bounds work in a burst and keeps cancellation and host replies moving under load', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (part) => { output += String(part); });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let active = 0, peak = 0, cancellations = 0, replies = 0;
    const calls: number[] = [];
    const proxy = runProxy({
      url: 'https://curio.example.com', token: 'fixture', stdin, stdout,
      fetchImpl: async (_url, init) => {
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        const req = JSON.parse(String(init?.body)) as JsonRpcMessage;
        if (req.method === 'initialize') return jsonRpcResponse({ jsonrpc: '2.0', id: req.id, result: {} }, { 'mcp-session-id': 'test' });
        if (req.method === 'notifications/cancelled') { cancellations++; return new Response(null, { status: 202 }); }
        if (!req.method) { replies++; return new Response(null, { status: 202 }); }
        calls.push(Number(req.id));
        peak = Math.max(peak, ++active);
        await gate;
        active--;
        return jsonRpcResponse({ jsonrpc: '2.0', id: req.id, result: {} });
      },
    });
    const send = (m: JsonRpcMessage) => stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
    send({ ...INITIALIZE, params: {} });
    for (let id = 2; id < 152; id++) send({ id, method: 'tools/list' });
    await waitUntil(() => active === 16);
    send({ method: 'notifications/cancelled', params: { requestId: 2 } });
    send({ method: 'notifications/cancelled', params: { requestId: 40 } });
    send({ id: 'server', result: { action: 'cancel' } });
    await waitUntil(() => cancellations === 1 && replies === 1);
    release();
    stdin.end();
    await proxy.done;
    expect(peak).toBe(16);
    expect(calls).not.toContain(40);
    const messages = output.trim().split('\n').map((line) => JSON.parse(line) as JsonRpcMessage);
    expect(messages.filter((m) => m.error)).toHaveLength(6);
    expect(new Set(messages.map((m) => m.id)).size).toBe(149);
  });

  it('counts UTF-8 bytes in stdout backpressure', () => {
    const stream = new PassThrough({ highWaterMark: 1 });
    const writer = new JsonLineWriter(stream, { maxQueuedBytes: 12 });
    writer.write('blocked');
    expect(writer.write('🔥🔥🔥')).toBe(false);
    expect(writer.backlog).toBe(0);
    writer.close();
  });

  it('bounds the stdout queue and resumes writing on drain', async () => {
    const written: string[] = [];
    let allowWrites = false;
    let drain: (() => void) | undefined;
    const stream = {
      write(line: string): boolean {
        written.push(line);
        return allowWrites;
      },
      once(event: string, listener: () => void): unknown {
        if (event === 'drain') drain = listener;
        return this;
      },
    } as unknown as NodeJS.WritableStream;
    let drains = 0;
    const writer = new JsonLineWriter(stream, {
      maxQueuedLines: 2,
      onDrain: () => {
        drains += 1;
      },
    });

    writer.write({ n: 1 });
    expect(written).toHaveLength(1);
    expect(writer.saturated).toBe(false);
    writer.write({ n: 2 });
    writer.write({ n: 3 });
    expect(writer.write({ n: 4 })).toBe(false);
    expect(writer.backlog).toBe(2);
    expect(written).toHaveLength(1);
    expect(writer.saturated).toBe(true);

    allowWrites = true;
    drain?.();
    await writer.flush();
    expect(drains).toBe(1);
    expect(writer.write({ n: 4 })).toBe(true);
    expect(written.map((line) => (JSON.parse(line) as { n: number }).n)).toEqual([1, 2, 3, 4]);
    writer.close();
  });
});

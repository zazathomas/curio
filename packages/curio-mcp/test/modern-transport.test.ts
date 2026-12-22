/**
 * 2026-07-28 stdio connector behavior over real wire traffic: header derivation and injection
 * safety, old-server fallback, interleaved probe-then-legacy, error pass-through, listen
 * bounds/cancellation/shutdown, and graceful credential-expiry stream end. Fake servers are
 * real HTTP sockets; the connector is the spawned CLI process (or `runProxy` with real fetch
 * for the request-timeout check).
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  isRecord,
} from '../src/protocol.js';
import { runProxy } from '../src/proxy.js';
import { startParityServer, waitForCondition, delay } from './transport-harness.js';
import type { JsonRpcMessage } from '../src/transport.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const cliPath = path.join(repoRoot, 'packages/curio-mcp/src/cli.ts');
const TEST_TOKEN = 'curio_testtok_secretsecretsecretsecret';
const MODERN_VERSION = '2026-07-28';
const SUBSCRIPTION_ID_META_KEY = 'io.modelcontextprotocol/subscriptionId';

function isCapturedRpc(value: unknown): value is JsonRpcMessage {
  if (!isRecord(value)) return false;
  if (value.jsonrpc !== undefined && typeof value.jsonrpc !== 'string') return false;
  if (value.method !== undefined && typeof value.method !== 'string') return false;
  if (value.params !== undefined && !isRecord(value.params)) return false;
  const id = value.id;
  return id === undefined || id === null || typeof id === 'number' || typeof id === 'string';
}

const openServers: (() => Promise<void>)[] = [];
const openConnectors: (() => void)[] = [];

afterEach(async () => {
  for (const close of openConnectors.splice(0)) close();
  for (const close of openServers.splice(0)) await close();
});

interface ServerRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  parsed: JsonRpcMessage | null;
}

type HttpHandler = (request: ServerRequest, res: ServerResponse, req: IncomingMessage) => void;

interface TestServer {
  url: string;
  requests: ServerRequest[];
  close: () => Promise<void>;
}

async function startTestServer(handler: HttpHandler): Promise<TestServer> {
  const requests: ServerRequest[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let parsed: JsonRpcMessage | null = null;
      try {
        const value: unknown = JSON.parse(body);
        if (isCapturedRpc(value)) parsed = value;
      } catch {
        parsed = null;
      }
      const captured: ServerRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
        parsed,
      };
      requests.push(captured);
      handler(captured, res, req);
    });
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const url = await new Promise<string>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Expected a TCP address.'));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
  const close = async (): Promise<void> => {
    (server as { closeAllConnections?: () => void }).closeAllConnections?.();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  openServers.push(close);
  return { url, requests, close };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function startSse(res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-store',
    'x-accel-buffering': 'no',
  });
  res.write(': keepalive\n\n');
}

function sendSse(res: ServerResponse, message: unknown): void {
  res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
}

interface RawConnector {
  send: (message: unknown) => void;
  messages: () => JsonRpcMessage[];
  waitFor: (
    predicate: (message: JsonRpcMessage) => boolean,
    description: string,
    timeoutMs?: number,
  ) => Promise<JsonRpcMessage>;
  waitForResponse: (id: string | number, timeoutMs?: number) => Promise<JsonRpcMessage>;
  stderr: () => string;
  closeStdin: () => void;
  awaitExit: (timeoutMs?: number) => Promise<number | null>;
  kill: () => void;
}

function spawnRawConnector(baseUrl: string, extraEnv: Record<string, string> = {}): RawConnector {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, ['--import', 'tsx', cliPath], {
    env: { ...process.env, CURIO_URL: baseUrl, CURIO_TOKEN: TEST_TOKEN, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines: JsonRpcMessage[] = [];
  let buffer = '';
  let stderrText = '';
  const exitPromise = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });
  interface Waiter {
    predicate: (message: JsonRpcMessage) => boolean;
    resolve: (message: JsonRpcMessage) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
  const waiters: Waiter[] = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!line) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isCapturedRpc(value)) continue;
      const message = value;
      lines.push(message);
      for (const waiter of [...waiters]) {
        if (!waiter.predicate(message)) continue;
        waiters.splice(waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrText += chunk;
  });
  const waitFor = (
    predicate: (message: JsonRpcMessage) => boolean,
    description: string,
    timeoutMs = 10_000,
  ): Promise<JsonRpcMessage> => {
    const existing = lines.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<JsonRpcMessage>((resolve, reject) => {
      const waiter: Waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for ${description}. stdout=${JSON.stringify(lines).slice(-1200)} stderr=${stderrText}`,
            ),
          );
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      waiters.push(waiter);
    });
  };
  const connector: RawConnector = {
    send: (message) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    messages: () => [...lines],
    waitFor,
    waitForResponse: (id, timeoutMs = 10_000) =>
      waitFor(
        (message) => message.method === undefined && message.id === id,
        `response ${String(id)}`,
        timeoutMs,
      ),
    stderr: () => stderrText,
    closeStdin: () => {
      child.stdin.end();
    },
    awaitExit: async (timeoutMs = 5_000) => {
      const timeout = new Promise<'timeout'>((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), timeoutMs);
        timer.unref?.();
      });
      const result = await Promise.race([exitPromise, timeout]);
      if (result === 'timeout') {
        child.kill('SIGKILL');
        throw new Error(`Connector did not exit within ${timeoutMs}ms. stderr=${stderrText}`);
      }
      return result;
    },
    kill: () => {
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
  openConnectors.push(connector.kill);
  return connector;
}

function modernMeta(clientName?: string): Record<string, unknown> {
  return {
    [PROTOCOL_VERSION_META_KEY]: MODERN_VERSION,
    ...(clientName !== undefined ? { [CLIENT_INFO_META_KEY]: { name: clientName, version: '1.0.0' } } : {}),
    [CLIENT_CAPABILITIES_META_KEY]: {},
  };
}

function modernRequest(
  id: string | number,
  method: string,
  params: Record<string, unknown> = {},
  options: { clientName?: string | null; meta?: Record<string, unknown> } = {},
): Record<string, unknown> {
  const envelope = options.clientName === null ? modernMeta() : modernMeta(options.clientName ?? 'raw-host');
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: { ...envelope, ...(options.meta ?? {}) },
    },
  };
}

function modernCall(id: string | number, name: string, args: Record<string, unknown> = {}, clientName?: string): Record<string, unknown> {
  return modernRequest(id, 'tools/call', { name, arguments: args }, { clientName });
}

function errorOf(message: JsonRpcMessage): Record<string, unknown> {
  return isRecord(message.error) ? message.error : {};
}

function legacyInitialize(clientName = 'legacy-host'): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: clientName, version: '1.0.0' },
    },
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* Header derivation, Base64 sentinel encoding and injection safety                               */
/* ---------------------------------------------------------------------------------------------- */

describe('modern connector headers', () => {
  it('derives the per-request headers, encodes unsafe Mcp-Name values, and rejects injection', async () => {
    const server = await startTestServer((request, res) => {
      if (request.parsed !== null && request.parsed.method !== undefined) {
        // A modern response never assigns a session; any header is ignored by the connector.
        sendJson(
          res,
          200,
          { jsonrpc: '2.0', id: request.parsed.id, result: { ok: true } },
          { 'mcp-session-id': 'must-not-stick' },
        );
      } else {
        res.writeHead(202);
        res.end();
      }
    });
    const connector = spawnRawConnector(server.url);
    const findRequest = (id: string | number): ServerRequest | undefined =>
      server.requests.find((request) => request.parsed?.id === id);

    const plain = modernCall('plain', 'plain_tool', { value: 1 }, 'host-a');
    connector.send(plain);
    await connector.waitForResponse('plain');
    const plainRequest = findRequest('plain');
    expect(plainRequest?.headers['mcp-protocol-version']).toBe(MODERN_VERSION);
    expect(plainRequest?.headers['mcp-method']).toBe('tools/call');
    expect(plainRequest?.headers['mcp-name']).toBe('plain_tool');
    expect(plainRequest?.headers['x-curio-client']).toBe('host-a');
    expect(plainRequest?.headers['mcp-session-id']).toBeUndefined();
    expect(plainRequest?.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`);
    expect(plainRequest?.body).toBe(JSON.stringify(plain));

    // No envelope clientInfo -> no x-curio-client header, and nothing leaks from the prior call.
    const unnamed = modernRequest('unnamed', 'tools/call', { name: 'plain_tool', arguments: {} }, { clientName: null });
    connector.send(unnamed);
    await connector.waitForResponse('unnamed');
    const unnamedRequest = findRequest('unnamed');
    expect(unnamedRequest?.headers['x-curio-client']).toBeUndefined();
    expect(unnamedRequest?.headers['mcp-name']).toBe('plain_tool');

    const otherHost = modernRequest('other-host', 'tools/list', {}, { clientName: 'host-b' });
    connector.send(otherHost);
    await connector.waitForResponse('other-host');
    const otherHostRequest = findRequest('other-host');
    expect(otherHostRequest?.headers['x-curio-client']).toBe('host-b');
    expect(otherHostRequest?.headers['mcp-name']).toBeUndefined();
    expect(otherHostRequest?.headers['mcp-method']).toBe('tools/list');

    const nameCases: { name: string; header: string; id: string }[] = [
      { id: 'enc-plain', name: 'plain-name_1', header: 'plain-name_1' },
      { id: 'enc-unicode', name: 'Hello, 世界', header: '=?base64?SGVsbG8sIOS4lueVjA==?=' },
      { id: 'enc-pad', name: ' padded ', header: '=?base64?IHBhZGRlZCA=?=' },
      { id: 'enc-newline', name: 'line1\nline2', header: '=?base64?bGluZTEKbGluZTI=?=' },
      { id: 'enc-sentinel', name: '=?base64?literal?=', header: '=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=' },
      { id: 'enc-empty', name: '', header: '=?base64??=' },
    ];
    for (const testCase of nameCases) {
      const request = modernCall(testCase.id, testCase.name);
      connector.send(request);
      await connector.waitForResponse(testCase.id);
      const captured = findRequest(testCase.id);
      expect(captured?.headers['mcp-name'], testCase.name).toBe(testCase.header);
      expect(captured?.headers['x-injected']).toBeUndefined();
      expect(captured?.parsed?.params).toMatchObject({ name: testCase.name });
    }

    const resourceRequest = modernRequest('enc-uri', 'resources/read', { uri: 'curio://doc/世界' });
    connector.send(resourceRequest);
    await connector.waitForResponse('enc-uri');
    const resourceHeader = findRequest('enc-uri')?.headers['mcp-name'];
    expect(resourceHeader).toBe(`=?base64?${Buffer.from('curio://doc/世界', 'utf8').toString('base64')}?=`);

    const promptRequest = modernRequest('enc-prompt', 'prompts/get', { name: '=?base64?literal?=' });
    connector.send(promptRequest);
    await connector.waitForResponse('enc-prompt');
    expect(findRequest('enc-prompt')?.headers['mcp-name']).toBe('=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=');

    const beforeInjection = server.requests.length;
    connector.send(modernRequest('inject-method', 'tools/call\r\nX-Injected: yes', { name: 'plain_tool' }));
    const methodError = await connector.waitForResponse('inject-method');
    expect(errorOf(methodError).code).toBe(-32020);
    expect(server.requests).toHaveLength(beforeInjection);

    connector.send(
      modernRequest('inject-version', 'tools/call', { name: 'plain_tool' }, {
        meta: { [PROTOCOL_VERSION_META_KEY]: `${MODERN_VERSION}\r\nX-Injected: yes` },
      }),
    );
    const versionError = await connector.waitForResponse('inject-version');
    expect(errorOf(versionError).code).toBe(-32020);
    expect(server.requests).toHaveLength(beforeInjection);

    connector.send(modernRequest('inject-null', 'tools/call\u0000', { name: 'plain_tool' }));
    const nullError = await connector.waitForResponse('inject-null');
    expect(errorOf(nullError).code).toBe(-32020);
    expect(server.requests).toHaveLength(beforeInjection);

    // Hostile clientInfo.name never becomes a header; the request itself still goes through.
    connector.send(modernCall('inject-client', 'plain_tool', {}, 'host-a\r\nX-Injected: yes'));
    await connector.waitForResponse('inject-client');
    const injectClient = findRequest('inject-client');
    expect(injectClient?.headers['x-injected']).toBeUndefined();
    expect(injectClient?.headers['x-curio-client']).toBeUndefined();

    // No session, no initialize, no standalone GET stream on the modern path.
    expect(server.requests.every((request) => request.method === 'POST')).toBe(true);
    expect(server.requests.some((request) => request.headers['mcp-session-id'] !== undefined)).toBe(false);
    expect(
      server.requests.some(
        (request) =>
          request.parsed?.method === 'initialize' || request.parsed?.method === 'notifications/initialized',
      ),
    ).toBe(false);

    connector.closeStdin();
    expect(await connector.awaitExit()).toBe(0);
  }, 30_000);

  it('uses CURIO_CLIENT_NAME as a fixed x-curio-client override', async () => {
    const server = await startTestServer((request, res) => {
      sendJson(res, 200, { jsonrpc: '2.0', id: request.parsed?.id ?? null, result: { ok: true } });
    });
    const connector = spawnRawConnector(server.url, { CURIO_CLIENT_NAME: 'agent-fixed' });
    connector.send(modernCall('fixed', 'plain_tool', {}, 'envelope-host'));
    await connector.waitForResponse('fixed');
    expect(server.requests[0]?.headers['x-curio-client']).toBe('agent-fixed');
    connector.closeStdin();
    expect(await connector.awaitExit()).toBe(0);
  }, 20_000);
});

/* ---------------------------------------------------------------------------------------------- */
/* Old-server fallback and interleaved probe-then-legacy                                          */
/* ---------------------------------------------------------------------------------------------- */

function oldServerHandler(request: ServerRequest, res: ServerResponse): void {
  const body = request.parsed;
  if (body === null) {
    sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (body.method === 'server/discover') {
    sendJson(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: 'Bad Request: Server not initialized' },
    });
    return;
  }
  if (body.method === 'initialize') {
    sendJson(
      res,
      200,
      {
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'curio', version: '1.0.0' },
          capabilities: { tools: {}, resources: { subscribe: true } },
        },
      },
      { 'mcp-session-id': 'old-session' },
    );
    return;
  }
  if (body.method === 'notifications/initialized') {
    res.writeHead(202);
    res.end();
    return;
  }
  if (body.method === 'tools/list' && request.headers['mcp-session-id'] === 'old-session') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: body.id,
      result: { tools: [{ name: 'curio_get', inputSchema: { type: 'object' } }] },
    });
    return;
  }
  sendJson(res, 400, {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message: 'Bad Request: Server not initialized' },
  });
}

describe('old server fallback and era interleaving', () => {
  it('turns an old server 400 id-null error into the probe id and then runs legacy traffic unchanged', async () => {
    const server = await startTestServer(oldServerHandler);
    const connector = spawnRawConnector(server.url);
    const probe = modernRequest('probe-1', 'server/discover', {}, { clientName: 'legacy-probe' });
    connector.send(probe);
    const probeReply = await connector.waitForResponse('probe-1');
    expect(probeReply.id).toBe('probe-1');
    expect(errorOf(probeReply)).toMatchObject({
      code: -32000,
      message: 'Bad Request: Server not initialized',
    });
    expect(server.requests[0]?.headers['mcp-method']).toBe('server/discover');
    expect(server.requests[0]?.headers['mcp-protocol-version']).toBe(MODERN_VERSION);
    expect(server.requests[0]?.headers['mcp-session-id']).toBeUndefined();

    const initialize = legacyInitialize();
    connector.send(initialize);
    const initReply = await connector.waitForResponse(1);
    expect(initReply.result).toMatchObject({ serverInfo: { name: 'curio' } });
    const initCapture = server.requests[1];
    expect(initCapture?.body).toBe(JSON.stringify(initialize));
    expect(initCapture?.headers['mcp-method']).toBeUndefined();
    expect(initCapture?.headers['mcp-name']).toBeUndefined();
    expect(initCapture?.headers['mcp-protocol-version']).toBeUndefined();
    expect(initCapture?.headers['mcp-session-id']).toBeUndefined();

    connector.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await waitForCondition(
      () => server.requests.some((request) => request.parsed?.method === 'notifications/initialized'),
      'legacy initialized notification',
    );
    connector.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listReply = await connector.waitForResponse(2);
    expect((listReply.result as { tools?: { name: string }[] }).tools?.[0]?.name).toBe('curio_get');
    const listCapture = server.requests.find((request) => request.parsed?.id === 2);
    expect(listCapture?.headers['mcp-session-id']).toBe('old-session');
    expect(listCapture?.headers['x-curio-client']).toBe('legacy-host');
    expect(listCapture?.headers['mcp-method']).toBeUndefined();
    expect(listCapture?.body).toBe(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));

    connector.closeStdin();
    expect(await connector.awaitExit()).toBe(0);
  }, 30_000);

  it('lets the official v2 client auto-negotiation fall back to initialize over the spawned connector', async () => {
    const server = await startTestServer(oldServerHandler);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', cliPath],
      env: { CURIO_URL: server.url, CURIO_TOKEN: TEST_TOKEN },
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'legacy-fallback-host', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' }, logger: { debug: () => undefined, warn: () => undefined } },
    );
    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe('legacy');
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain('curio_get');
      const methods = server.requests.map((request) => request.parsed?.method);
      expect(methods[0]).toBe('server/discover');
      expect(methods).toContain('initialize');
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    }
  }, 30_000);

  it('interleaves a modern probe with legacy initialize in one connector process and keeps headers separate', async () => {
    const server = await startTestServer((request, res) => {
      const body = request.parsed;
      if (body === null) {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const meta = body.params?._meta;
      const isModern = isRecord(meta) && PROTOCOL_VERSION_META_KEY in meta;
      if (isModern) {
        if (body.method === 'server/discover') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: body.id,
            result: { supportedVersions: [MODERN_VERSION], capabilities: { tools: {}, resources: { subscribe: true } } },
          });
        } else {
          sendJson(res, 200, { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'curio_patch' }] } });
        }
        return;
      }
      if (body.method === 'initialize') {
        sendJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-06-18', serverInfo: { name: 'curio', version: '1.0.0' }, capabilities: { tools: {} } },
          },
          { 'mcp-session-id': 'sess-1' },
        );
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (request.headers['mcp-session-id'] === 'sess-1') {
        sendJson(res, 200, { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'curio_create' }] } });
        return;
      }
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Bad Request: Server not initialized' } });
    });
    const connector = spawnRawConnector(server.url);
    connector.send(modernRequest('p1', 'server/discover', {}, { clientName: 'modern-probe-host' }));
    await connector.waitForResponse('p1');
    connector.send(legacyInitialize('legacy-host-after-probe'));
    await connector.waitForResponse(1);
    connector.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await waitForCondition(
      () => server.requests.some((request) => request.parsed?.method === 'notifications/initialized'),
      'legacy initialized notification',
    );
    connector.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    await connector.waitForResponse(2);
    connector.send(modernRequest('m2', 'tools/list', {}, { clientName: 'modern-after-legacy' }));
    await connector.waitForResponse('m2');

    const probe = server.requests.find((request) => request.parsed?.id === 'p1');
    expect(probe?.headers['mcp-session-id']).toBeUndefined();
    expect(probe?.headers['mcp-method']).toBe('server/discover');
    expect(probe?.headers['x-curio-client']).toBe('modern-probe-host');
    const legacyList = server.requests.find((request) => request.parsed?.id === 2);
    expect(legacyList?.headers['mcp-session-id']).toBe('sess-1');
    expect(legacyList?.headers['x-curio-client']).toBe('legacy-host-after-probe');
    const modernAfter = server.requests.find((request) => request.parsed?.id === 'm2');
    expect(modernAfter?.headers['mcp-session-id']).toBeUndefined();
    expect(modernAfter?.headers['mcp-method']).toBe('tools/list');
    expect(modernAfter?.headers['x-curio-client']).toBe('modern-after-legacy');
    connector.closeStdin();
    expect(await connector.awaitExit()).toBe(0);
  }, 30_000);

  it('serves a real Curio dual-era server across a probe, legacy initialize and modern calls in one process', async () => {
    const server = await startParityServer();
    try {
      const before = server.sessionCount();
      const connector = spawnRawConnector(server.baseUrl, { CURIO_TOKEN: server.token });
      connector.send(modernRequest('probe-real', 'server/discover', {}, { clientName: 'modern-probe' }));
      const probeReply = await connector.waitForResponse('probe-real');
      expect(probeReply.error).toBeUndefined();
      expect((probeReply.result as { supportedVersions?: string[] }).supportedVersions).toContain(MODERN_VERSION);
      expect(server.sessionCount()).toBe(before);

      connector.send(legacyInitialize('legacy-real'));
      const initReply = await connector.waitForResponse(1);
      expect(initReply.error).toBeUndefined();
      expect((initReply.result as { serverInfo?: { name?: string } }).serverInfo?.name).toBe('curio');
      expect(server.sessionCount()).toBe(before + 1);

      connector.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      await waitForCondition(() => server.latestSession() !== null, 'legacy session');
      connector.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const legacyList = await connector.waitForResponse(2);
      expect((legacyList.result as { tools?: { name: string }[] }).tools?.map((tool) => tool.name)).toContain(
        'curio_create',
      );

      connector.send(modernRequest('modern-real', 'tools/list', {}, { clientName: 'modern-real-host' }));
      const modernList = await connector.waitForResponse('modern-real');
      expect(modernList.error).toBeUndefined();
      expect((modernList.result as { tools?: { name: string }[] }).tools?.map((tool) => tool.name)).toContain(
        'curio_patch',
      );
      expect(server.sessionCount()).toBe(before + 1);
      connector.closeStdin();
      expect(await connector.awaitExit()).toBe(0);
    } finally {
      await server.close();
    }
  }, 30_000);
});

/* ---------------------------------------------------------------------------------------------- */
/* Modern JSON-RPC error bodies, old-server 400, 429/503, 401 and uncertain no-replay             */
/* ---------------------------------------------------------------------------------------------- */

describe('modern HTTP error handling', () => {
  it('passes through modern JSON-RPC errors on 400/404/429, surfaces 503/401 and never retries', async () => {
    const server = await startTestServer((request, res) => {
      const body = request.parsed;
      if (body === null || body.method === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const name = (body.params as { name?: unknown } | undefined)?.name;
      if (name === 'modern-400') {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32020, message: 'Header mismatch', data: { mismatch: { header: 'a', body: 'b' } } },
        });
        return;
      }
      if (name === 'modern-404') {
        sendJson(res, 404, {
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32601, message: 'Method not found', data: { method: 'tasks/get' } },
        });
        return;
      }
      if (name === 'modern-32022') {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: body.id,
          error: {
            code: -32022,
            message: 'Unsupported protocol version',
            data: { supported: ['2026-07-28'], requested: '1900-01-01' },
          },
        });
        return;
      }
      if (name === 'old-null') {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Bad Request: Server not initialized' },
        });
        return;
      }
      if (name === 'nonjson-400') {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('Bad gateway');
        return;
      }
      if (name === 'rpc-429') {
        sendJson(
          res,
          429,
          {
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32002, message: 'capacity', data: { retryable: true, retry_after: 9 } },
          },
          { 'retry-after': '9' },
        );
        return;
      }
      if (name === 'plain-503') {
        res.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '5' });
        res.end('draining');
        return;
      }
      if (name === 'auth-401') {
        sendJson(res, 401, { error: 'invalid_token', message: 'expired' });
        return;
      }
      if (name === 'uncertain-drop') {
        res.destroy();
        return;
      }
      sendJson(res, 200, { jsonrpc: '2.0', id: body.id, result: { ok: true } });
    });
    const connector = spawnRawConnector(server.url);
    const countFor = (name: string): number =>
      server.requests.filter((request) => (request.parsed?.params as { name?: unknown } | undefined)?.name === name).length;

    connector.send(modernCall('e-400', 'modern-400'));
    const modern400 = await connector.waitForResponse('e-400');
    expect(modern400.id).toBe('e-400');
    expect(modern400.error).toEqual({
      code: -32020,
      message: 'Header mismatch',
      data: { mismatch: { header: 'a', body: 'b' } },
    });

    connector.send(modernCall('e-404', 'modern-404'));
    const modern404 = await connector.waitForResponse('e-404');
    expect(modern404.error).toEqual({
      code: -32601,
      message: 'Method not found',
      data: { method: 'tasks/get' },
    });

    connector.send(modernCall('e-32022', 'modern-32022'));
    const unsupported = await connector.waitForResponse('e-32022');
    expect(unsupported.error).toEqual({
      code: -32022,
      message: 'Unsupported protocol version',
      data: { supported: ['2026-07-28'], requested: '1900-01-01' },
    });

    connector.send(modernCall('e-old', 'old-null'));
    const oldNull = await connector.waitForResponse('e-old');
    expect(oldNull.id).toBe('e-old');
    expect(errorOf(oldNull)).toMatchObject({ code: -32000, message: 'Bad Request: Server not initialized' });

    connector.send(modernCall('e-text', 'nonjson-400'));
    const textError = await connector.waitForResponse('e-text');
    expect(errorOf(textError)).toMatchObject({ code: -32603 });
    expect(String(errorOf(textError).message)).toContain('HTTP 400');
    expect(String(errorOf(textError).message)).toContain('Bad gateway');

    connector.send(modernCall('e-429', 'rpc-429'));
    const rpc429 = await connector.waitForResponse('e-429');
    expect(rpc429.error).toEqual({
      code: -32002,
      message: 'capacity',
      data: { retryable: true, retry_after: 9 },
    });

    connector.send(modernCall('e-503', 'plain-503'));
    const plain503 = await connector.waitForResponse('e-503');
    expect(errorOf(plain503)).toMatchObject({ code: -32603 });
    expect(String(errorOf(plain503).message)).toContain('HTTP 503');
    expect(String(errorOf(plain503).message)).toContain('Retry-After: 5');

    connector.send(modernCall('e-401', 'auth-401'));
    const auth401 = await connector.waitForResponse('e-401');
    expect(errorOf(auth401)).toMatchObject({ code: -32603 });
    expect(String(errorOf(auth401).message)).toContain('Curio rejected the token (401)');
    expect(String(errorOf(auth401).message)).toContain('CURIO_TOKEN');

    connector.send(modernCall('e-drop', 'uncertain-drop'));
    const dropped = await connector.waitForResponse('e-drop');
    expect(errorOf(dropped)).toMatchObject({ code: -32603 });
    expect(String(errorOf(dropped).message)).toMatch(/may already have been applied.*not retried/s);

    for (const name of [
      'modern-400',
      'modern-404',
      'modern-32022',
      'old-null',
      'nonjson-400',
      'rpc-429',
      'plain-503',
      'auth-401',
      'uncertain-drop',
    ]) {
      expect(countFor(name), name).toBe(1);
    }
    connector.closeStdin();
    expect(await connector.awaitExit()).toBe(0);
  }, 30_000);
});

/* ---------------------------------------------------------------------------------------------- */
/* Listen bounds, incremental delivery, cancellation, stdin close and graceful stream end         */
/* ---------------------------------------------------------------------------------------------- */

describe('modern listen streams through the connector', () => {
  it('bounds listens at 8, keeps ordinary slots free, streams incrementally, cancels, and aborts on stdin close', async () => {
    const streams = new Map<string, { res: ServerResponse; aborted: boolean; closed: boolean }>();
    const listenIds: string[] = [];
    let listenCount = 0;
    const server = await startTestServer((request, res) => {
      const body = request.parsed;
      if (body === null || body.method === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'subscriptions/listen') {
        const id = body.id;
        if (typeof id !== 'string') {
          sendJson(res, 400, { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'bad id' } });
          return;
        }
        listenCount += 1;
        listenIds.push(id);
        startSse(res);
        const entry = { res, aborted: false, closed: false };
        streams.set(id, entry);
        res.on('close', () => {
          entry.closed = true;
          if (!res.writableEnded) entry.aborted = true;
        });
        sendSse(res, {
          jsonrpc: '2.0',
          method: 'notifications/subscriptions/acknowledged',
          params: {
            _meta: { [SUBSCRIPTION_ID_META_KEY]: id },
            notifications: (body.params as { notifications?: unknown } | undefined)?.notifications ?? {},
          },
        });
        if (id.startsWith('finish-')) {
          setTimeout(() => {
            if (res.writableEnded) return;
            sendSse(res, {
              jsonrpc: '2.0',
              id,
              result: { resultType: 'complete', _meta: { [SUBSCRIPTION_ID_META_KEY]: id } },
            });
            res.end();
          }, 50);
        }
        return;
      }
      if (body.method === 'tools/list') {
        sendJson(res, 200, { jsonrpc: '2.0', id: body.id, result: { tools: [] } });
        return;
      }
      sendJson(res, 200, { jsonrpc: '2.0', id: body.id, result: {} });
    });
    const connector = spawnRawConnector(server.url);

    for (let index = 0; index < 8; index += 1) {
      connector.send(
        modernRequest(`listen-${index}`, 'subscriptions/listen', {
          notifications: { resourceSubscriptions: ['curio://doc'] },
        }),
      );
    }
    await waitForCondition(
      () =>
        listenCount === 8 &&
        connector
          .messages()
          .filter((message) => message.method === 'notifications/subscriptions/acknowledged').length >= 8,
      'eight acknowledged listens',
    );

    connector.send(modernRequest('listen-8', 'subscriptions/listen', { notifications: {} }));
    const busy = await connector.waitForResponse('listen-8');
    expect(errorOf(busy)).toMatchObject({ code: -32000 });
    expect(String(errorOf(busy).message)).toMatch(/8 subscriptions\/listen streams are already open/);
    expect(listenCount).toBe(8);

    for (let index = 0; index < 20; index += 1) {
      connector.send(modernRequest(100 + index, 'tools/list', {}));
    }
    await Promise.all(Array.from({ length: 20 }, (_, index) => connector.waitForResponse(100 + index)));

    const listenOne = streams.get('listen-1');
    expect(listenOne).toBeTruthy();
    sendSse(listenOne!.res, {
      jsonrpc: '2.0',
      method: 'notifications/resources/updated',
      params: { _meta: { [SUBSCRIPTION_ID_META_KEY]: 'listen-1' }, uri: 'curio://doc' },
    });
    await connector.waitFor(
      (message) =>
        message.method === 'notifications/resources/updated' &&
        (message.params as { _meta?: { [SUBSCRIPTION_ID_META_KEY]?: string } } | undefined)?._meta?.[
          SUBSCRIPTION_ID_META_KEY
        ] === 'listen-1',
      'incremental listen update',
    );

    // Cancel listen-0 from stdio: the connector aborts the HTTP stream and does not forward it.
    connector.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'listen-0', reason: 'test cancel', _meta: modernMeta('raw-host') },
    });
    await waitForCondition(() => streams.get('listen-0')?.aborted === true, 'listen-0 stream abort');
    await delay(100);
    expect(server.requests.some((request) => request.parsed?.method === 'notifications/cancelled')).toBe(false);
    expect(connector.messages().some((message) => message.id === 'listen-0')).toBe(false);

    // The freed slot admits one more listen.
    connector.send(modernRequest('listen-9', 'subscriptions/listen', { notifications: {} }));
    await connector.waitFor(
      (message) =>
        message.method === 'notifications/subscriptions/acknowledged' &&
        (message.params as { _meta?: { [SUBSCRIPTION_ID_META_KEY]?: string } } | undefined)?._meta?.[
          SUBSCRIPTION_ID_META_KEY
        ] === 'listen-9',
      'listen-9 acknowledged',
    );
    expect(listenIds.filter((id) => id === 'listen-9')).toHaveLength(1);

    // Free another slot before the graceful-end stream (the bound stays at 8).
    connector.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'listen-1', reason: 'free a slot', _meta: modernMeta('raw-host') },
    });
    await waitForCondition(() => streams.get('listen-1')?.aborted === true, 'listen-1 stream abort');

    // A graceful end delivers the final result in order and never re-listens silently.
    connector.send(modernRequest('finish-1', 'subscriptions/listen', { notifications: {} }));
    await connector.waitForResponse('finish-1');
    const messages = connector.messages();
    const ackIndex = messages.findIndex(
      (message) =>
        message.method === 'notifications/subscriptions/acknowledged' &&
        (message.params as { _meta?: { [SUBSCRIPTION_ID_META_KEY]?: string } } | undefined)?._meta?.[
          SUBSCRIPTION_ID_META_KEY
        ] === 'finish-1',
    );
    const finalIndex = messages.findIndex((message) => message.method === undefined && message.id === 'finish-1');
    expect(ackIndex).toBeGreaterThanOrEqual(0);
    expect(finalIndex).toBeGreaterThan(ackIndex);
    await delay(200);
    expect(listenIds.filter((id) => id === 'finish-1')).toHaveLength(1);

    // Stdin close aborts the remaining open streams and exits promptly without rejections.
    connector.closeStdin();
    const code = await connector.awaitExit(5_000);
    expect(code).toBe(0);
    await waitForCondition(
      () =>
        [...streams.entries()]
          .filter(([id]) => id !== 'finish-1')
          .every(([, entry]) => entry.closed),
      'open listen streams to close on stdin EOF',
    );
    expect(connector.stderr()).not.toMatch(/UnhandledPromiseRejection|unhandledRejection|ERR_UNHANDLED/i);
  }, 30_000);

  it('does not apply the ordinary request deadline to a long-lived listen stream', async () => {
    const server = await startTestServer((request, res) => {
      const body = request.parsed;
      if (body?.method !== 'subscriptions/listen') {
        sendJson(res, 200, { jsonrpc: '2.0', id: body?.id ?? null, result: {} });
        return;
      }
      startSse(res);
      sendSse(res, {
        jsonrpc: '2.0',
        method: 'notifications/subscriptions/acknowledged',
        params: { _meta: { [SUBSCRIPTION_ID_META_KEY]: body.id }, notifications: {} },
      });
      setTimeout(() => {
        if (res.writableEnded) return;
        sendSse(res, {
          jsonrpc: '2.0',
          method: 'notifications/resources/updated',
          params: { _meta: { [SUBSCRIPTION_ID_META_KEY]: body.id }, uri: 'curio://doc' },
        });
        sendSse(res, {
          jsonrpc: '2.0',
          id: body.id,
          result: { resultType: 'complete', _meta: { [SUBSCRIPTION_ID_META_KEY]: body.id } },
        });
        res.end();
      }, 200);
    });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const lines: JsonRpcMessage[] = [];
    let outputBuffer = '';
    let stderrText = '';
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk: string) => {
      outputBuffer += chunk;
      let index = outputBuffer.indexOf('\n');
      while (index !== -1) {
        const line = outputBuffer.slice(0, index).trim();
        outputBuffer = outputBuffer.slice(index + 1);
        index = outputBuffer.indexOf('\n');
        if (!line) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (isCapturedRpc(parsed)) lines.push(parsed);
        } catch {
          /* ignore non-JSON */
        }
      }
    });
    stderr.setEncoding('utf8');
    stderr.on('data', (chunk: string) => {
      stderrText += chunk;
    });
    const proxy = runProxy({
      url: server.url,
      token: TEST_TOKEN,
      requestTimeoutMs: 50,
      stdin,
      stdout,
      stderr,
    });
    stdin.write(`${JSON.stringify(modernRequest('slow-listen', 'subscriptions/listen', { notifications: {} }))}\n`);
    await waitForCondition(
      () => lines.some((message) => message.method === undefined && message.id === 'slow-listen'),
      'the long-lived listen final result despite a 50ms ordinary deadline',
      5_000,
    );
    expect(lines.some((message) => message.method === 'notifications/resources/updated')).toBe(true);
    expect(lines.some((message) => message.error !== undefined)).toBe(false);
    expect(stderrText).not.toContain('timed out');
    stdin.end();
    await proxy.done;
  }, 20_000);

  it('passes a graceful expiry end to the official client and never re-listens silently', async () => {
    const listenRequests: string[] = [];
    const server = await startTestServer((request, res) => {
      const body = request.parsed;
      if (body === null || body.method === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'server/discover') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            supportedVersions: [MODERN_VERSION],
            capabilities: { tools: {}, resources: { subscribe: true } },
            serverInfo: { name: 'fake-expiry', version: '1.0.0' },
          },
        });
        return;
      }
      if (body.method === 'subscriptions/listen') {
        const id = body.id;
        if (typeof id !== 'string') {
          sendJson(res, 400, { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'bad id' } });
          return;
        }
        listenRequests.push(id);
        startSse(res);
        sendSse(res, {
          jsonrpc: '2.0',
          method: 'notifications/subscriptions/acknowledged',
          params: {
            _meta: { [SUBSCRIPTION_ID_META_KEY]: id },
            notifications: (body.params as { notifications?: unknown } | undefined)?.notifications ?? {},
          },
        });
        setTimeout(() => {
          if (res.writableEnded) return;
          sendSse(res, {
            jsonrpc: '2.0',
            id,
            result: { resultType: 'complete', _meta: { [SUBSCRIPTION_ID_META_KEY]: id } },
          });
          res.end();
        }, 50);
        return;
      }
      sendJson(res, 200, { jsonrpc: '2.0', id: body.id, result: {} });
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', cliPath],
      env: { CURIO_URL: server.url, CURIO_TOKEN: TEST_TOKEN },
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'expiry-host', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' }, logger: { debug: () => undefined, warn: () => undefined } },
    );
    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe('modern');
      const sub = await client.listen({ resourceSubscriptions: ['curio://doc'] });
      expect(sub.honoredFilter).toEqual({ resourceSubscriptions: ['curio://doc'] });
      await expect(sub.closed).resolves.toBe('graceful');
      await delay(200);
      expect(listenRequests).toHaveLength(1);
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    }
  }, 30_000);
});

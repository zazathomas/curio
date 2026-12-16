/**
 * Phase 4.2 — a replacement replica.
 *
 * The same persistent database is served by a second server process on the same port while
 * every in-memory MCP session of the first one is gone. Both transports must re-initialize,
 * replay only still-authorized resource subscriptions, and deliver one subsequent update
 * without duplicating a write. The spawned stdio connector additionally has to recover from
 * an *idle* SSE stream loss (no host request to trigger it), which is the rolling-restart
 * case ClientIP affinity cannot cover.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  delay,
  HttpParityClient,
  StdioParityClient,
  waitForSessionReplacement,
  type ParityClient,
  type ParityServer,
  startParityServer,
} from './transport-harness.js';
import { StreamableHttpTransport, type JsonRpcMessage } from '../src/transport.js';

let server: ParityServer | undefined;
const clients: ParityClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  if (server) await server.close();
  server = undefined;
});

function jsonRpc(payload: Record<string, unknown>, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function markedSessionLost(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }),
    { status: 404, headers: { 'content-type': 'application/json', 'x-curio-mcp-session': 'not-found' } },
  );
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await delay(15);
  }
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

function notificationsFor(client: ParityClient, uri: string): JsonRpcMessage[] {
  return client
    .messages()
    .filter(
      (message) =>
        message.method === 'notifications/resources/updated' &&
        (message.params as { uri?: string } | undefined)?.uri === uri,
    );
}

describe('MCP replica replacement (Phase 4.2)', () => {
  it('re-initializes a direct HTTP client and replays its authorized subscription once', async () => {
    server = await startParityServer({});
    const client = new HttpParityClient(server);
    clients.push(client);
    await client.connect({ capabilities: {} });

    const slug = await createArtifact(client, 'HTTP replica replacement', '# v1\n');
    const uri = `curio://${slug}`;
    expect((await client.request('resources/subscribe', { uri })).error).toBeUndefined();
    const previousSession = await client.waitForSession();
    const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
    expect(artifact).toBeTruthy();
    expect(server.curio.deps.broker.count(artifact!.id)).toBe(1);

    await server.replace();
    // The old session id is unknown to the replacement: a marked 404 drives one bounded
    // re-initialization and one subscription replay.
    await client.recover();
    const replacementSession = await client.waitForSession();
    expect(replacementSession).not.toBe(previousSession);
    await waitFor(() => server!.curio.deps.broker.count(artifact!.id) === 1, 'HTTP resubscription');

    // Exactly one write lands after recovery and its change notification arrives once: a
    // duplicated subscription would deliver the same version_updated twice.
    await delay(50);
    const beforePatch = notificationsFor(client, uri).length;
    const patched = await client.request('tools/call', {
      name: 'curio_patch',
      arguments: {
        artifact: slug,
        parent_version: 1,
        patches: [{ search: '# v1', replace: '# v2 replaced' }],
        change_note: 'post-replacement patch',
      },
    });
    expect(
      (patched.result as { structuredContent?: { version?: number } }).structuredContent?.version,
    ).toBe(2);
    await client.waitForMessage(
      (message) =>
        message.method === 'notifications/resources/updated' &&
        (message.params as { uri?: string } | undefined)?.uri === uri,
      { timeoutMs: 10_000, description: 'resources/updated after HTTP replacement' },
    );
    await delay(100);
    expect(notificationsFor(client, uri)).toHaveLength(beforePatch + 1);

    const owned = await server.curio.deps.repo.listArtifactsForOwner(artifact!.ownerId);
    expect(owned.filter((row) => row.title === 'HTTP replica replacement')).toHaveLength(1);
    expect(owned.filter((row) => row.slug === slug)).toHaveLength(1);
  });

  it('recovers a spawned stdio connector after an idle event-stream loss and delivers one update', async () => {
    server = await startParityServer({});
    const client = new StdioParityClient(server);
    clients.push(client);
    await client.connect({ capabilities: {} });

    const slug = await createArtifact(client, 'stdio replica replacement', '# v1\n');
    const uri = `curio://${slug}`;
    expect((await client.request('resources/subscribe', { uri })).error).toBeUndefined();
    const previousSession = await client.waitForSession();
    const artifact = await server.curio.deps.repo.findArtifactBySlug(slug);
    expect(artifact).toBeTruthy();
    await waitFor(() => server!.curio.deps.broker.count(artifact!.id) === 1, 'initial stdio subscription');

    await server.replace();
    // No host request is sent: the connector notices the idle stream EOF, retries with a
    // capped single-flight backoff, hits the marked 404, re-initializes, and replays the
    // subscription on its own.
    const replacementSession = await waitForSessionReplacement(server, previousSession, 15_000);
    expect(replacementSession).not.toBe(previousSession);
    await waitFor(() => server!.curio.deps.broker.count(artifact!.id) === 1, 'stdio resubscription');
    expect(server.curio.deps.broker.count(artifact!.id)).toBe(1);

    // The connector holds a host request while its recovered standalone stream opens, so a
    // harmless request is a deterministic readiness barrier before publishing the one update.
    const ready = await client.request('tools/list', {});
    expect(ready.error).toBeUndefined();
    const beforePatch = notificationsFor(client, uri).length;
    const patched = await client.request('tools/call', {
      name: 'curio_patch',
      arguments: {
        artifact: slug,
        parent_version: 1,
        patches: [{ search: '# v1', replace: '# v2 idle' }],
        change_note: 'post-idle-reconnect patch',
      },
    });
    expect(
      (patched.result as { structuredContent?: { version?: number } }).structuredContent?.version,
    ).toBe(2);
    await client.waitForMessage(
      (message) =>
        message.method === 'notifications/resources/updated' &&
        (message.params as { uri?: string } | undefined)?.uri === uri,
      { timeoutMs: 10_000, description: 'resources/updated after idle reconnect' },
    );
    await delay(100);
    expect(notificationsFor(client, uri)).toHaveLength(beforePatch + 1);

    const read = await client.request('tools/call', {
      name: 'curio_get',
      arguments: { artifact: slug },
    });
    expect(
      (read.result as { structuredContent?: { version?: { content?: string } } }).structuredContent?.version
        ?.content,
    ).toContain('# v2 idle');

    const owned = await server.curio.deps.repo.listArtifactsForOwner(artifact!.ownerId);
    expect(owned.filter((row) => row.title === 'stdio replica replacement')).toHaveLength(1);
  });

  it('retries a transient re-initialize failure after an idle 404 without any host request', async () => {
    let initializes = 0;
    let gets = 0;
    let subscribes = 0;
    let session = 'session-one';
    const delivered: JsonRpcMessage[] = [];

    const fetchImpl: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (method === 'GET') {
        gets += 1;
        const sid = new Headers(init?.headers).get('mcp-session-id');
        if (gets === 1) {
          // The first idle stream ends on its own, exactly like a replaced replica closing it.
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(': ready\n\n'));
                setTimeout(() => {
                  try {
                    controller.close();
                  } catch {
                    // Already closed by the transport.
                  }
                }, 0);
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (sid === 'session-one') return markedSessionLost();
        return new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      const body = JSON.parse(String(init?.body)) as JsonRpcMessage;
      if (body.method === 'initialize') {
        initializes += 1;
        if (initializes === 1) {
          session = 'session-one';
          return jsonRpc(
            { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
            { 'mcp-session-id': session },
          );
        }
        if (initializes === 2) {
          // A replacement replica that is still draining: transient, not an authorization error.
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'draining' } }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          );
        }
        session = 'session-two';
        return jsonRpc(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
          { 'mcp-session-id': session },
        );
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.method === 'resources/subscribe') {
        subscribes += 1;
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      return new Response(null, { status: 202 });
    };

    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp',
      deliver: (message) => delivered.push(message),
      fetchImpl,
      standaloneRetryDelayMs: 5,
      standaloneRetryMaxDelayMs: 20,
    });
    await transport.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'transient', version: '1' } },
    });
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await transport.send({ jsonrpc: '2.0', id: 2, method: 'resources/subscribe', params: { uri: 'curio://doc' } });

    // No further host message is sent: the background stream retry does 404 -> 503 -> success.
    await waitFor(() => transport.sessionId() === 'session-two', 'replacement session after a transient 503');
    await waitFor(() => subscribes === 2 && gets >= 3, 'authorized subscription replay and reopened stream');
    expect(initializes).toBe(3);
    expect([...transport.subscriptions()]).toEqual(['curio://doc']);
    expect(delivered.some((message) => message.method === 'tools/call')).toBe(false);
    await transport.close();
  });

  it('stops retrying the event stream on a definitive authorization failure', async () => {
    let initializes = 0;
    let gets = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (method === 'GET') {
        gets += 1;
        if (gets === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                setTimeout(() => {
                  try {
                    controller.close();
                  } catch {
                    // Already closed.
                  }
                }, 0);
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return markedSessionLost();
      }
      const body = JSON.parse(String(init?.body)) as JsonRpcMessage;
      if (body.method === 'initialize') {
        initializes += 1;
        if (initializes === 1) {
          return jsonRpc(
            { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
            { 'mcp-session-id': 'session-one' },
          );
        }
        return new Response('revoked', { status: 401 });
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.method === 'resources/subscribe') {
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      return new Response(null, { status: 202 });
    };

    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp',
      deliver: () => undefined,
      fetchImpl,
      standaloneRetryDelayMs: 5,
      standaloneRetryMaxDelayMs: 20,
    });
    await transport.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'auth-stop', version: '1' } },
    });
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await transport.send({ jsonrpc: '2.0', id: 2, method: 'resources/subscribe', params: { uri: 'curio://doc' } });

    await waitFor(() => initializes >= 2, 'the rejected recovery attempt');
    await delay(80);
    // The 401 recovery is definitive: no further GET or initialize is attempted.
    expect(initializes).toBe(2);
    expect(gets).toBe(2);
    expect(transport.sessionId()).toBeNull();
    await transport.close();
  });

  it('stops the background event-stream retry loop when the GET is unauthorized', async () => {
    let initializes = 0;
    let gets = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (method === 'GET') {
        gets += 1;
        if (gets === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                setTimeout(() => {
                  try {
                    controller.close();
                  } catch {
                    // Already closed.
                  }
                }, 0);
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response('revoked', { status: 401 });
      }
      const body = JSON.parse(String(init?.body)) as JsonRpcMessage;
      if (body.method === 'initialize') {
        initializes += 1;
        return jsonRpc(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
          { 'mcp-session-id': 'session-one' },
        );
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.method === 'resources/subscribe') {
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      return new Response(null, { status: 202 });
    };

    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp',
      deliver: () => undefined,
      fetchImpl,
      standaloneRetryDelayMs: 5,
      standaloneRetryMaxDelayMs: 20,
    });
    await transport.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'get-auth', version: '1' } },
    });
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await transport.send({ jsonrpc: '2.0', id: 2, method: 'resources/subscribe', params: { uri: 'curio://doc' } });

    await waitFor(() => gets >= 2, 'the rejected GET');
    await delay(80);
    expect(gets).toBe(2);
    expect(initializes).toBe(1);
    await transport.close();
  });

  it('keeps an authorized URI through a capacity refusal and replays it on the next recovery', async () => {
    const calls: JsonRpcMessage[] = [];
    let initializes = 0;
    let session = 'session-one';
    let lostOnce = false;
    let subscribedA = 0;
    let subscribedB = 0;

    const fetchImpl: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (method === 'GET') {
        return new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      const body = JSON.parse(String(init?.body)) as JsonRpcMessage;
      calls.push(body);
      const internal = String(body.id ?? '').startsWith('curio-mcp-internal-');
      if (body.method === 'initialize') {
        initializes += 1;
        session = `session-${initializes}`;
        return jsonRpc(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
          { 'mcp-session-id': session },
        );
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.method === 'resources/subscribe' && internal && body.params?.uri === 'curio://a') {
        subscribedA += 1;
        if (subscribedA <= 2) {
          // Both bounded attempts of the first recovery find the replica at capacity.
          return jsonRpc({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32002, message: 'at capacity', data: { retryable: true } },
          });
        }
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      if (body.method === 'resources/subscribe' && internal && body.params?.uri === 'curio://b') {
        subscribedB += 1;
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      if (body.method === 'resources/subscribe') {
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      if (body.method === 'tools/list') {
        if (body.id === 4 && !lostOnce) {
          lostOnce = true;
          return markedSessionLost();
        }
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: { tools: [] } });
      }
      return new Response(null, { status: 202 });
    };

    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp',
      deliver: () => undefined,
      fetchImpl,
      subscriptionRetryDelayMs: 10,
      subscriptionRetryMaxDelayMs: 20,
    });
    await transport.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'capacity', version: '1' } },
    });
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await transport.send({ jsonrpc: '2.0', id: 2, method: 'resources/subscribe', params: { uri: 'curio://a' } });
    await transport.send({ jsonrpc: '2.0', id: 3, method: 'resources/subscribe', params: { uri: 'curio://b' } });

    await transport.send({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    expect(subscribedA).toBe(2);
    expect(subscribedB).toBe(1);
    // The capacity refusal did not revoke URI A.
    expect([...transport.subscriptions()].sort()).toEqual(['curio://a', 'curio://b']);

    // The connector retries the still-desired URI on this same session with bounded backoff;
    // no second replica loss or host request is needed.
    await waitFor(() => subscribedA === 3, 'authorized replay after capacity frees');
    expect(subscribedB).toBe(1);
    expect([...transport.subscriptions()].sort()).toEqual(['curio://a', 'curio://b']);
    await transport.close();
  });

  it('cancels a scheduled subscription replay on unsubscribe', async () => {
    let initializes = 0;
    let session = 'session-one';
    let lostOnce = false;
    let subscribedA = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (method === 'GET') {
        return new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      const body = JSON.parse(String(init?.body)) as JsonRpcMessage;
      const internal = String(body.id ?? '').startsWith('curio-mcp-internal-');
      if (body.method === 'initialize') {
        initializes += 1;
        session = `session-${initializes}`;
        return jsonRpc(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
          { 'mcp-session-id': session },
        );
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.method === 'resources/subscribe' && internal) {
        subscribedA += 1;
        return jsonRpc({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32002, message: 'at capacity', data: { retryable: true } },
        });
      }
      if (body.method === 'resources/subscribe') {
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      if (body.method === 'resources/unsubscribe') {
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      if (body.method === 'tools/list' && !lostOnce) {
        lostOnce = true;
        return markedSessionLost();
      }
      return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
    };

    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp',
      deliver: () => undefined,
      fetchImpl,
      subscriptionRetryDelayMs: 20,
      subscriptionRetryMaxDelayMs: 20,
    });
    await transport.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cancel', version: '1' } },
    });
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await transport.send({ jsonrpc: '2.0', id: 2, method: 'resources/subscribe', params: { uri: 'curio://a' } });
    await transport.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(subscribedA).toBe(2);
    expect([...transport.subscriptions()]).toEqual(['curio://a']);

    await transport.send({ jsonrpc: '2.0', id: 4, method: 'resources/unsubscribe', params: { uri: 'curio://a' } });
    expect([...transport.subscriptions()]).toEqual([]);
    await delay(50);
    // The queued replay timer must not resurrect a URI the host unsubscribed.
    expect(subscribedA).toBe(2);
    expect([...transport.subscriptions()]).toEqual([]);
    await transport.close();
  });

  it('cancels a scheduled subscription replay on close', async () => {
    let initializes = 0;
    let lostOnce = false;
    let subscribedA = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (method === 'GET') {
        return new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      const body = JSON.parse(String(init?.body)) as JsonRpcMessage;
      const internal = String(body.id ?? '').startsWith('curio-mcp-internal-');
      if (body.method === 'initialize') {
        initializes += 1;
        return jsonRpc(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
          { 'mcp-session-id': `session-${initializes}` },
        );
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.method === 'resources/subscribe' && internal) {
        subscribedA += 1;
        return jsonRpc({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32002, message: 'at capacity', data: { retryable: true } },
        });
      }
      if (body.method === 'resources/subscribe') {
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      if (body.method === 'tools/list' && !lostOnce) {
        lostOnce = true;
        return markedSessionLost();
      }
      return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
    };

    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp',
      deliver: () => undefined,
      fetchImpl,
      subscriptionRetryDelayMs: 20,
      subscriptionRetryMaxDelayMs: 20,
    });
    await transport.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'close-cancel', version: '1' } },
    });
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await transport.send({ jsonrpc: '2.0', id: 2, method: 'resources/subscribe', params: { uri: 'curio://a' } });
    await transport.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(subscribedA).toBe(2);

    await transport.close();
    await delay(50);
    expect(subscribedA).toBe(2);
  });

  it('replays only still-authorized subscriptions and keeps an uncertain replay for the next recovery', async () => {
    const calls: JsonRpcMessage[] = [];
    let initializes = 0;
    let session = 'session-one';
    let listCalls = 0;
    let flakyAttempts = 0;

    const fetchImpl: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (method === 'GET') {
        // A stream that stays open until the transport aborts it.
        return new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      const body = JSON.parse(String(init?.body)) as JsonRpcMessage;
      calls.push(body);
      const internal = String(body.id ?? '').startsWith('curio-mcp-internal-');
      if (body.method === 'initialize') {
        initializes += 1;
        session = `session-${initializes}`;
        return jsonRpc(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
          { 'mcp-session-id': session },
        );
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.method === 'resources/subscribe' && internal) {
        const uri = body.params?.uri;
        if (uri === 'curio://revoked') {
          return jsonRpc({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'not authorized' } });
        }
        if (uri === 'curio://not-found') {
          // The server's `-32002` access denial is not marked retryable, so it is definitive
          // even though the capacity refusal uses the same code.
          return jsonRpc({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32002, message: 'MCP error -32002: Resource not found or you do not have access to it.' },
          });
        }
        if (uri === 'curio://flaky') {
          flakyAttempts += 1;
          // An uncertain transport failure is not proof of revocation: retry once.
          if (flakyAttempts === 1) throw new TypeError('fetch failed');
        }
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      if (body.method === 'resources/subscribe') {
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      if (body.method === 'tools/list') {
        listCalls += 1;
        if (listCalls === 1) return markedSessionLost();
        return jsonRpc({ jsonrpc: '2.0', id: body.id, result: { tools: [] } });
      }
      return new Response(null, { status: 202 });
    };

    const transport = new StreamableHttpTransport({
      endpoint: 'https://curio.example.com/mcp',
      deliver: () => undefined,
      fetchImpl,
    });
    await transport.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'restart', version: '1' } },
    });
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    for (const [id, uri] of [
      [2, 'curio://authorized'],
      [3, 'curio://revoked'],
      [4, 'curio://flaky'],
      [7, 'curio://not-found'],
    ] as const) {
      const response = await transport.send({ jsonrpc: '2.0', id, method: 'resources/subscribe', params: { uri } });
      expect(response).toBeUndefined();
    }

    // One marked 404 on the next request: one re-initialize, authorized replay only.
    const list = await transport.send({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
    expect(list).toBeUndefined();
    expect(initializes).toBe(2);
    expect([...transport.subscriptions()].sort()).toEqual(['curio://authorized', 'curio://flaky']);
    expect(flakyAttempts).toBe(2);

    const replayed = calls
      .filter((message) => message.method === 'resources/subscribe' && String(message.id ?? '').startsWith('curio-mcp-internal-'))
      .map((message) => message.params?.uri);
    // Each URI is replayed once, except the uncertain (`curio://flaky`) one, which is retried.
    expect(replayed.filter((uri) => uri === 'curio://authorized')).toHaveLength(1);
    expect(replayed.filter((uri) => uri === 'curio://revoked')).toHaveLength(1);
    expect(replayed.filter((uri) => uri === 'curio://not-found')).toHaveLength(1);
    expect(replayed.filter((uri) => uri === 'curio://flaky')).toHaveLength(2);

    // A later request must not replay the revoked or not-found URIs again.
    await transport.send({ jsonrpc: '2.0', id: 6, method: 'tools/list' });
    expect(
      calls.filter(
        (message) => message.method === 'resources/subscribe' && String(message.id ?? '').startsWith('curio-mcp-internal-'),
      ),
    ).toHaveLength(5);
    await transport.close();
  });
});

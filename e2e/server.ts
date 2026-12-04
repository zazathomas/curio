/**
 * E2E server bootstrap for Playwright.
 *
 * BASE_URL and RENDER_ORIGIN are distinct hostnames on the same port so the browser sees a
 * real cross-origin render host (`127.0.0.1` app, `localhost` render) with no DNS changes.
 */

import { createServer } from 'node:http';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../apps/server/src/config.js';
import { createApp } from '../apps/server/src/index.js';
import { createCurioServer } from '../apps/server/src/server.js';

const port = Number(process.env.E2E_PORT ?? 3210);
const dataDir = path.resolve('.data');
await mkdir(dataDir, { recursive: true });

const sqlitePath = process.env.E2E_SQLITE_PATH ?? path.join(dataDir, 'e2e.db');
// Fresh database per run so artifact slugs, users and audit chains start clean.
await rm(sqlitePath, { force: true });
await rm(path.join(dataDir, 'e2e-assets'), { force: true, recursive: true });
await rm(`${sqlitePath}-wal`, { force: true });
await rm(`${sqlitePath}-shm`, { force: true });

/**
 * Mock OpenAI-compatible upstream for the `ai.complete` browser suite (RT-6). It lives in
 * the same process as the app so the browser cannot reach it: all traffic is server-side.
 */
const modelPort = port + 1;
const modelServer = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for (const part of ['Hello', ' from', ' the mock', ' model']) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
    }
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise<void>((resolve) => modelServer.listen(modelPort, '127.0.0.1', resolve));

/**
 * Mock Streamable HTTP MCP connector for the `connectors` browser suite (RT-7). The suite
 * registers it through the operator API, so the whole publish -> consent -> call path runs.
 */
const mcpPort = port + 2;
const mcpServer = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (message.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    const respond = (payload: Record<string, unknown>): void => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (message.method === 'initialize') {
      respond({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'e2e-connector', version: '1.0.0' },
        },
      });
      return;
    }
    if (message.method === 'tools/list') {
      respond({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          tools: [
            {
              name: 'echo',
              description: 'Echo a message',
              inputSchema: { type: 'object' },
              // M28: living dashboards may only schedule tools verified read-only.
              annotations: { readOnlyHint: true },
            },
            {
              name: 'delete_everything',
              description: 'Not allowed for artifacts',
              inputSchema: { type: 'object' },
              annotations: { destructiveHint: true },
            },
          ],
        },
      });
      return;
    }
    if (message.method === 'tools/call') {
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      respond({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [{ type: 'text', text: `echo:${String(args.message ?? '')}` }],
          structuredContent: { echoed: args.message ?? null },
          isError: false,
        },
      });
      return;
    }
    respond({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method' } });
  });
});
await new Promise<void>((resolve) => mcpServer.listen(mcpPort, '127.0.0.1', resolve));

const config = loadConfig({
  NODE_ENV: 'test',
  PORT: String(port),
  HOST: '127.0.0.1',
  BASE_URL: `http://127.0.0.1:${port}`,
  RENDER_ORIGIN: process.env.E2E_RENDER_ORIGIN ?? `http://localhost:${port}`,
  SQLITE_PATH: sqlitePath,
  SESSION_SECRET: 'e2e-session-secret-e2e-session-secret-32bytes',
  AUTH_MODE: 'local',
  LOCAL_DEV_AUTO_LOGIN: 'false',
  OPERATOR_EMAILS: 'operator@example.com',
  POLICY_PUBLIC_LINKS: process.env.E2E_PUBLIC_LINKS ?? 'true',
  LOG_LEVEL: process.env.E2E_LOG_LEVEL ?? 'warn',
  MAX_CONTENT_BYTES: '10485760',
  ASSETS_DIR: path.join(dataDir, 'e2e-assets'),
  // Phase 2 capabilities exercised by the browser suites.
  CAP_STORAGE: process.env.E2E_CAP_STORAGE ?? 'true',
  // Phase 3 capabilities exercised by the browser suites.
  CAP_AI_COMPLETE: process.env.E2E_CAP_AI_COMPLETE ?? 'true',
  CAP_CONNECTORS: process.env.E2E_CAP_CONNECTORS ?? 'true',
  MODEL_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
  MODEL_API_KEY: 'e2e-model-key',
  MODEL_MODEL: 'mock-model',
  ALLOW_VIEWER_BYOK: 'true',
  USER_DAILY_TOKENS: '1000000',
  EMBED_FRAME_ANCESTORS: process.env.E2E_EMBED_FRAME_ANCESTORS ?? 'https://docs.example.com',
});

const curio = await createApp({ config });
const server = createCurioServer(curio);
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(
    `[e2e] curio listening on ${port} (base=${config.baseUrl} render=${config.renderOrigin ?? 'srcdoc'})\n`,
  );
});

const shutdown = async (): Promise<void> => {
  server.close();
  modelServer.close();
  mcpServer.close();
  await curio.deps.collab.close();
  await curio.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

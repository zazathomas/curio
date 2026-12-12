import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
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
import { runProxy } from '../src/proxy.js';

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

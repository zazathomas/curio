/**
 * End-to-end visual inspection integration: isolated queue, real Chromium worker, and actual
 * Streamable HTTP + stdio MCP clients. Exercises create -> inspect -> patch -> compare,
 * exact draft/proposal isolation, slide/diagram/React pixels, accessible interaction replay,
 * fail-closed render failures, denial/expiry/unavailable states, and sanitized automatic
 * post-publish summaries.
 */

import {
  execFileSync,
  spawn,
  type ChildProcessByStdio,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import type { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { lstat, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, type ServerType } from '@hono/node-server';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MIME } from '@curio/shared';
import type { ApiToken } from '../src/db/types.js';
import { createHarness, type Harness } from './helpers.js';
import { createArtifact, signIn, webRequest, mintToken } from './support.js';
import { hashToken } from '../src/services/crypto.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const require = createRequire(import.meta.url);
const tscBin = require.resolve('typescript/bin/tsc');
const cliPath = path.join(repoRoot, 'packages/curio-mcp/src/cli.ts');
const fixtureDir = path.join(repoRoot, 'apps/server/test/inspection-fixtures');

const LANDING = await readFile(path.join(fixtureDir, 'landing.html'), 'utf8');
const LANDING_GREEN = LANDING.replace('--brand: #1d4ed8;', '--brand: #16a34a;');
const SLIDES = await readFile(path.join(fixtureDir, 'slides.md'), 'utf8');
const DIAGRAM = await readFile(path.join(fixtureDir, 'diagram.excalidraw.json'), 'utf8');
const REACT_DRAFT = await readFile(path.join(fixtureDir, 'react-draft.tsx'), 'utf8');
const INTERACTIVE = await readFile(path.join(fixtureDir, 'interactive.html'), 'utf8');

let tempRoot = '';
let queueDir = '';
let workerDist = '';
let worker: ChildProcessByStdio<null, null, Readable> | undefined;
let workerStderr = '';

const stacks: InspectionStack[] = [];
const clients: { close: () => Promise<void> }[] = [];

interface InspectionStack {
  h: Harness;
  baseUrl: string;
  close: () => Promise<void>;
}

function trackClient<T extends { close: () => Promise<void> }>(client: T): T {
  clients.push(client);
  return client;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 45_000, label = 'condition'): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}.${workerStderr ? ` worker stderr: ${workerStderr.slice(-500)}` : ''}`);
}

async function startStack(env: Record<string, string | undefined> = {}): Promise<InspectionStack> {
  const suffix = Math.random().toString(36).slice(2, 10);
  const h = await createHarness({
    env: {
      INSPECTION_ENABLED: 'true',
      INSPECTION_QUEUE_DIR: queueDir,
      INSPECTION_STORE_SUMMARIES: 'true',
      ASSETS_DIR: path.join(tempRoot, `assets-${suffix}`),
      ...env,
    },
  });
  let server!: ServerType;
  await new Promise<void>((resolve) => {
    server = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const stack: InspectionStack = {
    h,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      (server as ServerType & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await h.close();
    },
  };
  stacks.push(stack);
  return stack;
}

interface McpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

interface McpToolResult {
  content?: McpContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

class HttpRpcError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function parseSseResult(text: string, id: number): Record<string, unknown> | undefined {
  let data: string[] = [];
  let found: Record<string, unknown> | undefined;
  const flush = (): void => {
    if (data.length === 0) return;
    try {
      const parsed = JSON.parse(data.join('\n')) as Record<string, unknown>;
      if (parsed.id === id || parsed.result !== undefined || parsed.error !== undefined) found = parsed;
    } catch {
      // Ignore non-JSON keepalive frames.
    }
    data = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (line === '') flush();
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  flush();
  return found;
}

/** Real Streamable HTTP MCP client over a socket (initialize, tools/list, tools/call). */
class RealHttpMcpClient {
  private sessionId: string | null = null;
  private nextId = 1;
  private closed = false;

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
  }

  private async post(body: Record<string, unknown>): Promise<{ result: Record<string, unknown>; status: number }> {
    const response = await fetch(`${this.baseUrl}/mcp`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    const session = response.headers.get('mcp-session-id');
    if (session) this.sessionId = session;
    const text = await response.text();
    if (!response.ok) {
      throw new HttpRpcError(`MCP HTTP ${response.status}: ${text.slice(0, 300)}`, response.status);
    }
    if (!text.trim()) return { result: {}, status: response.status };
    const contentType = response.headers.get('content-type') ?? '';
    const message = contentType.includes('text/event-stream')
      ? parseSseResult(text, Number(body.id ?? 0))
      : (JSON.parse(text) as Record<string, unknown>);
    if (!message) throw new Error('MCP response did not contain a JSON-RPC reply.');
    if (message.error) {
      const error = message.error as { message?: string };
      throw new HttpRpcError(`MCP error: ${error.message ?? 'unknown'}`, response.status);
    }
    return { result: (message.result as Record<string, unknown> | undefined) ?? {}, status: response.status };
  }

  private async rpc(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId;
    this.nextId += 1;
    return (await this.post({ jsonrpc: '2.0', id, method, params })).result;
  }

  async initialize(): Promise<Record<string, unknown>> {
    const result = await this.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'inspection-integration-http', version: '1.0.0' },
    });
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    return result;
  }

  async listTools(): Promise<string[]> {
    const result = await this.rpc('tools/list');
    return ((result.tools as { name: string }[] | undefined) ?? []).map((tool) => tool.name);
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    const result = await this.rpc('tools/call', { name, arguments: args });
    return result as McpToolResult;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.sessionId) return;
    const session = this.sessionId;
    this.sessionId = null;
    const response = await fetch(`${this.baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${this.token}`, 'mcp-session-id': session },
    });
    await response.text().catch(() => undefined);
  }
}

interface StdioPending {
  resolve: (message: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Real stdio MCP client: spawns the shipped curio-mcp connector against the socket server. */
class RealStdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, StdioPending>();
  private buffer = '';
  private stderrText = '';
  private nextId = 1;
  private closed = false;

  constructor(baseUrl: string, token: string, configDir: string) {
    this.child = spawn(process.execPath, ['--import', 'tsx', cliPath], {
      env: {
        ...process.env,
        CURIO_URL: baseUrl,
        CURIO_TOKEN: token,
        CURIO_CONFIG_DIR: configDir,
        NODE_NO_WARNINGS: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrText += chunk;
    });
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');
      if (!line) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const id = typeof message.id === 'number' ? message.id : null;
      if (id === null) continue;
      const pending = this.pending.get(id);
      if (!pending) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.resolve(message);
    }
  }

  private request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 45_000,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId;
    this.nextId += 1;
    const response = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}. stderr=${this.stderrText.slice(-400)}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return response;
  }

  async initialize(): Promise<void> {
    const response = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'inspection-integration-stdio', version: '1.0.0' },
    });
    if (response.error) {
      const error = response.error as { message?: string };
      throw new Error(`Stdio initialize failed: ${error.message ?? 'unknown'}`);
    }
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
  }

  async listTools(): Promise<string[]> {
    const response = await this.request('tools/list');
    if (response.error) throw new Error(`Stdio tools/list failed: ${JSON.stringify(response.error)}`);
    const result = response.result as { tools?: { name: string }[] } | undefined;
    return (result?.tools ?? []).map((tool) => tool.name);
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    const response = await this.request('tools/call', { name, arguments: args });
    if (response.error) throw new Error(`Stdio ${name} failed: ${JSON.stringify(response.error)}`);
    return (response.result ?? {}) as McpToolResult;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Client closed.'));
    }
    this.pending.clear();
    if (this.child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL');
        resolve();
      }, 8_000);
      timer.unref?.();
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      this.child.stdin.end();
    });
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray<T = Record<string, unknown>>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function resultMeta(result: McpToolResult): Record<string, unknown> {
  const first = result.content?.[0];
  expect(first?.type).toBe('text');
  const parsed = JSON.parse(first?.text ?? '{}') as Record<string, unknown>;
  expect(parsed.type).toBe('inspection_result');
  return parsed;
}

function fencePayloads(
  result: McpToolResult,
  tag: 'inspection' | 'inspection_error',
): Record<string, unknown>[] {
  const open = `<untrusted_${tag}>\n`;
  const close = `\n</untrusted_${tag}>`;
  const payloads: Record<string, unknown>[] = [];
  for (const block of result.content ?? []) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    if (!block.text.startsWith(open) || !block.text.endsWith(close)) continue;
    payloads.push(JSON.parse(block.text.slice(open.length, block.text.length - close.length)) as Record<string, unknown>);
  }
  return payloads;
}

function inspectionDiagnosticsByJob(result: McpToolResult): Record<string, Record<string, unknown>> {
  const byJob: Record<string, Record<string, unknown>> = {};
  for (const payload of fencePayloads(result, 'inspection')) {
    const jobId = typeof payload.job_id === 'string' ? payload.job_id : '';
    if (jobId) byJob[jobId] = asRecord(payload.diagnostics);
  }
  return byJob;
}

interface DecodedInspectionImage {
  label: Record<string, unknown>;
  mimeType: string;
  base64: string;
  bytes: Buffer;
}

function decodedImages(result: McpToolResult): DecodedInspectionImage[] {
  const blocks = result.content ?? [];
  const images: DecodedInspectionImage[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    if (block.type === 'image') throw new Error(`Unlabelled inspection image at block ${index}`);
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(block.text) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.type !== 'inspection_image') continue;
    expect(parsed).toMatchObject({
      source_kind: expect.stringMatching(/^(artifact|proposal|draft)$/),
      content_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      viewport_kind: expect.stringMatching(/^(desktop|mobile|custom)$/),
      viewport_width: expect.any(Number),
      viewport_height: expect.any(Number),
      theme: expect.stringMatching(/^(light|dark)$/),
      capture_id: expect.stringMatching(/\S/),
      mime: expect.stringMatching(/^image\/(png|jpeg)$/),
    });
    // Consume the pair together so any image reached by the loop itself is unbound.
    index += 1;
    const next = blocks[index];
    expect(next?.type, `image block must follow label ${String(parsed.label ?? '')}`).toBe('image');
    expect(next?.mimeType).toBe(parsed.mime);
    expect(typeof next?.data).toBe('string');
    const base64 = String(next?.data);
    const bytes = Buffer.from(base64, 'base64');
    expect(bytes.byteLength).toBe(parsed.byte_length);
    images.push({ label: parsed, mimeType: String(next?.mimeType), base64, bytes });
  }
  return images;
}

function expectNoImages(result: McpToolResult): void {
  expect((result.content ?? []).some((block) => block.type === 'image')).toBe(false);
  expect(decodedImages(result)).toEqual([]);
}

async function assertDecodable(image: DecodedInspectionImage): Promise<void> {
  const meta = await sharp(image.bytes).metadata();
  expect(meta.format).toBe(image.mimeType === 'image/png' ? 'png' : 'jpeg');
  expect(meta.width).toBe(image.label.width);
  expect(meta.height).toBe(image.label.height);
  expect(image.bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}

async function pixel(image: DecodedInspectionImage, x: number, y: number): Promise<[number, number, number]> {
  const raw = await sharp(image.bytes).extract({ left: x, top: y, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
  return [raw[0] ?? 0, raw[1] ?? 0, raw[2] ?? 0];
}

async function expectPixel(
  image: DecodedInspectionImage,
  x: number,
  y: number,
  expected: [number, number, number],
  tolerance = 4,
): Promise<void> {
  const actual = await pixel(image, x, y);
  for (const channel of [0, 1, 2] as const) {
    expect(
      Math.abs(actual[channel] - expected[channel]),
      `pixel (${x},${y}) channel ${channel}: expected ${expected.join(',')} got ${actual.join(',')}`,
    ).toBeLessThanOrEqual(tolerance);
  }
}

async function inspectVia(
  client: RealHttpMcpClient | RealStdioMcpClient,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const result = await client.callTool('curio_inspect', args);
  expect(result.isError, JSON.stringify(result.structuredContent ?? result.content)).not.toBe(true);
  return result;
}

async function queueEmpty(): Promise<boolean> {
  for (const sub of ['inbox', 'processing', 'outbox']) {
    const entries = await readdir(path.join(queueDir, sub)).catch(() => []);
    if (entries.length > 0) return false;
  }
  return true;
}

function expiredTokenRecord(userId: string, token: string): ApiToken {
  return {
    id: crypto.randomUUID(),
    userId,
    kind: 'static',
    name: 'expired-inspection',
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes: ['curio:read', 'curio:inspect'],
    artifactScopeJson: null,
    oauthClientId: null,
    createdAt: Date.now() - 10_000,
    lastUsedAt: null,
    expiresAt: Date.now() - 1_000,
    revokedAt: null,
  };
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), 'curio-inspection-integration-'));
  queueDir = path.join(tempRoot, 'queue');
  mkdirSync(path.join(tempRoot, 'cli'), { recursive: true });
  // Compile the worker with tsc (the production layout) so the child runs plain JS; tsx's
  // esbuild keepNames helper leaks into page.evaluate callbacks and breaks source-mode runs.
  workerDist = path.join(repoRoot, 'apps/inspection-worker', `.integration-dist-${process.pid}`);
  execFileSync(
    process.execPath,
    [tscBin, '-p', path.join(repoRoot, 'apps/inspection-worker/tsconfig.build.json'), '--outDir', workerDist],
    { cwd: repoRoot, stdio: 'pipe' },
  );
  const spawnedWorker = spawn(process.execPath, [path.join(workerDist, 'index.js'), '--queue', queueDir], {
    env: {
      ...process.env,
      INSPECTION_NO_NETWORK: '1',
      INSPECTION_WORKER_LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  worker = spawnedWorker;
  spawnedWorker.stderr.setEncoding('utf8');
  spawnedWorker.stderr.on('data', (chunk: string) => {
    workerStderr += chunk;
    if (workerStderr.length > 4_000) workerStderr = workerStderr.slice(-4_000);
  });
  await waitFor(async () => {
    if (spawnedWorker.exitCode !== null) throw new Error(`Inspection worker exited early: ${workerStderr.slice(-500)}`);
    const info = await lstat(path.join(queueDir, 'inbox')).catch(() => null);
    return info?.isDirectory() === true;
  }, 10_000, 'inspection worker queue');
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  for (const stack of stacks.splice(0).reverse()) await stack.close().catch(() => undefined);
});

afterAll(async () => {
  if (worker && worker.exitCode === null) {
    const exited = new Promise<void>((resolve) => worker!.once('exit', () => resolve()));
    worker.kill('SIGTERM');
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (worker && worker.exitCode === null) worker.kill('SIGKILL');
          resolve();
        }, 8_000);
        timer.unref?.();
      }),
    ]);
  }
  if (workerDist) await rm(workerDist, { recursive: true, force: true }).catch(() => undefined);
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
});

it('decodedImages requires exactly one native image immediately after each inspection label', async () => {
  const bytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } }).png().toBuffer();
  const image = { type: 'image', mimeType: 'image/png', data: bytes.toString('base64') };
  const label = { type: 'text', text: JSON.stringify({
    type: 'inspection_image', source_kind: 'draft', content_sha256: 'a'.repeat(64),
    viewport_kind: 'desktop', viewport_width: 1280, viewport_height: 800, theme: 'light',
    capture_id: 'initial', mime: image.mimeType, byte_length: bytes.length, width: 1, height: 1,
  }) };
  const error = { type: 'text', text: 'Permission denied' };
  expect(() => decodedImages({ isError: true, content: [error, image] })).toThrow('Unlabelled inspection image');
  expect(() => decodedImages({ content: [label, image, image] })).toThrow('Unlabelled inspection image');
  expect(() => decodedImages({ content: [label, label, image] })).toThrow('image block must follow label');
  const paired = decodedImages({ content: [label, image] });
  expect(paired).toHaveLength(1);
  await assertDecodable(paired[0]!);
});

describe('visual inspection integration with real Chromium and MCP clients', () => {
  it('creates, inspects, patches and compares exact versions over actual HTTP and stdio clients', async () => {
    const stack = await startStack();
    const owner = await signIn(stack.h, 'inspection-flow@example.com');
    const token = await mintToken(stack.h, owner.userId, ['curio:read', 'curio:write', 'curio:inspect']);
    const http = trackClient(new RealHttpMcpClient(stack.baseUrl, token));
    await http.initialize();

    const created = await http.callTool('curio_create', {
      title: 'Inspection landing',
      type: MIME.HTML,
      content: LANDING,
    });
    expect(created.isError).not.toBe(true);
    const createdData = asRecord(created.structuredContent);
    const slug = String(createdData.slug);
    expect(createdData.version).toBe(1);
    const artifact = (await stack.h.repo.findArtifactBySlug(slug))!;
    const v1 = (await stack.h.repo.findVersion(artifact.id, 1))!;

    // Desktop + mobile from the real HTTP MCP client: exact pinned pixels, labels and mobile overflow.
    const inspected = await inspectVia(http, {
      source: { kind: 'artifact', artifact: slug },
      viewports: ['desktop', 'mobile'],
    });
    const meta = resultMeta(inspected);
    expect(meta.status).toBe('ok');
    expect(meta.visual_judgment).toBe('required');
    expect(meta.capture_count).toBe(2);
    // Image-bearing results omit structuredContent so structured-only hosts keep the images.
    expect(inspected.structuredContent).toBeUndefined();
    expect(meta.untrusted).toBeUndefined();
    const results = asArray(meta.results);
    expect(results).toHaveLength(2);
    expect(JSON.stringify(meta)).not.toContain('data_base64');
    expect(JSON.stringify(meta)).not.toContain('blocked.invalid');

    const images = decodedImages(inspected);
    expect(fencePayloads(inspected, 'inspection')).toHaveLength(2);
    expect(JSON.stringify(images.map((image) => image.label))).not.toContain('data_base64');
    expect(JSON.stringify(images.map((image) => image.label))).not.toContain('blocked.invalid');
    expect(images).toHaveLength(2);
    expect(images.map((image) => image.label.viewport_kind)).toEqual(['desktop', 'mobile']);
    for (const [index, image] of images.entries()) {
      await assertDecodable(image);
      expect(image.mimeType).toBe('image/png');
      expect(image.label).toMatchObject({
        type: 'inspection_image',
        source_kind: 'artifact',
        artifact: slug,
        version: 1,
        content_sha256: v1.contentSha256,
        theme: 'light',
        capture_id: 'initial',
        capture_kind: 'initial',
      });
      const result = asRecord(results[index]);
      expect(result.status).toBe('ok');
      expect(asRecord(result.provenance)).toMatchObject({
        source_kind: 'artifact',
        artifact: slug,
        version: 1,
        content_sha256: v1.contentSha256,
      });
    }
    const [desktop, mobile] = images;
    expect(desktop!.label).toMatchObject({
      viewport: 'desktop',
      viewport_width: 1280,
      viewport_height: 800,
      width: 1280,
      height: 800,
    });
    expect(mobile!.label).toMatchObject({
      viewport: 'mobile',
      viewport_width: 390,
      viewport_height: 844,
      width: 390,
      height: 844,
    });
    await expectPixel(desktop!, 400, 400, [29, 78, 216]);
    await expectPixel(mobile!, 120, 400, [29, 78, 216]);
    await expectPixel(mobile!, 100, 836, [245, 158, 11]);

    const desktopGeometry = asRecord(desktop!.label.geometry);
    const mobileGeometry = asRecord(mobile!.label.geometry);
    expect(Number(desktopGeometry.content_width)).toBeLessThanOrEqual(1280);
    expect(Number(mobileGeometry.content_width)).toBeGreaterThanOrEqual(720);
    const diagnosticsByJob = inspectionDiagnosticsByJob(inspected);
    const desktopDiagnostics = asRecord(diagnosticsByJob[String(asRecord(results[0]).job_id)]);
    const mobileDiagnostics = asRecord(diagnosticsByJob[String(asRecord(results[1]).job_id)]);
    const hasOverflow = (diagnostics: Record<string, unknown>): boolean =>
      asArray<Record<string, unknown>>(diagnostics.entries).some(
        (entry) => entry.category === 'layout' && /overflow/i.test(String(entry.message ?? '')),
      );
    expect(hasOverflow(desktopDiagnostics)).toBe(false);
    expect(hasOverflow(mobileDiagnostics)).toBe(true);
    expect(mobileDiagnostics.capability_limitations).toContain('external_network_blocked');
    expect(Number(mobileDiagnostics.failed_request_count)).toBeGreaterThanOrEqual(1);
    const fenced = (inspected.content ?? []).filter((block) => block.type === 'text').map((block) => block.text ?? '').join('\n');
    expect(fenced).toContain('<untrusted_inspection>');
    expect(fenced).not.toContain('blocked.invalid');

    // The stdio connector returns decodable, correctly labeled pixels for the same exact pinned version.
    const stdio = trackClient(new RealStdioMcpClient(stack.baseUrl, token, path.join(tempRoot, 'cli')));
    await stdio.initialize();
    const stdioList = await stdio.listTools();
    expect(stdioList).toContain('curio_inspect');
    const stdioInspected = await inspectVia(stdio, {
      source: { kind: 'artifact', artifact: slug, version: 1 },
      viewports: ['desktop'],
    });
    const stdioImages = decodedImages(stdioInspected);
    expect(stdioImages).toHaveLength(1);
    await assertDecodable(stdioImages[0]!);
    expect(stdioImages[0]!.label).toMatchObject({
      source_kind: 'artifact',
      artifact: slug,
      version: 1,
      content_sha256: v1.contentSha256,
      viewport_kind: 'desktop',
      capture_id: 'initial',
    });
    await expectPixel(stdioImages[0]!, 400, 400, [29, 78, 216]);

    // Patch through the stdio client to publish v2 (green), leaving v1 exact and immutable.
    const patched = await stdio.callTool('curio_patch', {
      artifact: slug,
      parent_version: 1,
      patches: [{ search: '--brand: #1d4ed8;', replace: '--brand: #16a34a;' }],
    });
    expect(patched.isError).not.toBe(true);
    const v2 = (await stack.h.repo.findVersion(artifact.id, 2))!;
    expect(v2.contentSha256).not.toBe(v1.contentSha256);
    expect(v2.content).toContain('--brand: #16a34a;');
    expect((await stack.h.repo.findVersion(artifact.id, 1))!.content).toContain('--brand: #1d4ed8;');
    expect(await stack.h.repo.listVersions(artifact.id)).toHaveLength(2);

    // Compare v2 against v1 from the HTTP client: decoded composite panels show base/compare/diff.
    const compared = await inspectVia(http, {
      source: { kind: 'artifact', artifact: slug, version: 2 },
      compare_version: 1,
      viewports: ['desktop'],
    });
    const compareMeta = resultMeta(compared);
    expect(compared.structuredContent).toBeUndefined();
    expect(compareMeta.status).toBe('ok');
    expect(compareMeta.visual_judgment).toBe('required');
    const compareResult = asRecord(asArray(compareMeta.results)[0]);
    expect(compareResult.status).toBe('ok');
    expect(asRecord(compareResult.provenance)).toMatchObject({
      source_kind: 'artifact',
      artifact: slug,
      version: 2,
      content_sha256: v2.contentSha256,
      compare_version: 1,
      compare_content_sha256: v1.contentSha256,
    });
    const comparison = asRecord(compareResult.comparison);
    expect(comparison).toMatchObject({
      base_version: 2,
      compare_version: 1,
      base_content_sha256: v2.contentSha256,
      compare_content_sha256: v1.contentSha256,
    });
    expect(comparison.changed).toBe(true);
    expect(Number(comparison.diff_ratio)).toBeGreaterThan(0);
    expect(Number(comparison.pixel_diff_count)).toBeGreaterThan(0);

    const compareImages = decodedImages(compared);
    expect(compareImages).toHaveLength(2);
    await assertDecodable(compareImages[0]!);
    await assertDecodable(compareImages[1]!);
    expect(compareImages[0]!.label).toMatchObject({
      capture_kind: 'initial',
      version: 2,
      content_sha256: v2.contentSha256,
      compare_version: 1,
      compare_content_sha256: v1.contentSha256,
    });
    await expectPixel(compareImages[0]!, 400, 400, [22, 163, 74]);
    expect(compareImages[1]!.label).toMatchObject({
      capture_kind: 'comparison',
      capture_id: 'comparison',
      version: 2,
      content_sha256: v2.contentSha256,
      compare_version: 1,
      compare_content_sha256: v1.contentSha256,
    });
    // 3 * 1280px panels + two 6px gaps, 800px + 26px header.
    expect(compareImages[1]!.label.width).toBe(3852);
    expect(compareImages[1]!.label.height).toBe(826);
    await expectPixel(compareImages[1]!, 400, 426, [22, 163, 74]);
    await expectPixel(compareImages[1]!, 1286 + 400, 426, [29, 78, 216]);
    await expectPixel(compareImages[1]!, 2572 + 400, 426, [239, 68, 68], 6);

    await waitFor(async () => queueEmpty(), 15_000, 'inspection queue cleanup');
  }, 120_000);

  it('captures offline Mermaid flowchart pixels and fails without images for invalid syntax', async () => {
    const stack = await startStack();
    const owner = await signIn(stack.h, 'inspection-mermaid@example.com');
    const token = await mintToken(stack.h, owner.userId, ['curio:read', 'curio:write', 'curio:inspect']);
    const http = trackClient(new RealHttpMcpClient(stack.baseUrl, token));
    await http.initialize();
    const inspect = (content: string) => inspectVia(http, {
      source: { kind: 'draft', type: MIME.MERMAID, content }, viewports: ['desktop'],
    });
    const flow = await inspect('flowchart TD\n A[Start] --> B[End]\n style A fill:#00ff00');
    const images = decodedImages(flow);
    expect(images, JSON.stringify(flow.structuredContent)).toHaveLength(1);
    const pixels = await sharp(images[0]!.bytes).removeAlpha().raw().toBuffer();
    let green = 0;
    for (let i = 0; i < pixels.length; i += 3) {
      if (pixels[i] === 0 && pixels[i + 1] === 255 && pixels[i + 2] === 0) green++;
    }
    expect(green).toBeGreaterThan(100);
    const malformed = await inspect('flowchart TD\n A[broken -->');
    expect(resultMeta(malformed)).toMatchObject({ status: 'render_failed', capture_count: 0, visual_judgment: 'not_available' });
    expect(malformed.structuredContent).toMatchObject({ results: [{ error: { code: 'render_failed', category: 'render' } }] });
    expectNoImages(malformed);
    const partial = await inspectVia(http, {
      source: { kind: 'draft', type: MIME.MARKDOWN,
        content: '```mermaid\nflowchart TD\n A --> B\n```\n\n```mermaid\nflowchart TD\n A[broken -->\n```' },
      viewports: ['desktop'],
    });
    expect(resultMeta(partial)).toMatchObject({ status: 'render_failed', capture_count: 0, visual_judgment: 'not_available' });
    expectNoImages(partial);
  });

  it('renders slides, diagrams, React drafts and exact proposal sides without mutating live state', async () => {
    const stack = await startStack();
    const owner = await signIn(stack.h, 'inspection-sources@example.com');
    const token = await mintToken(stack.h, owner.userId, ['curio:read', 'curio:write', 'curio:inspect']);
    const http = trackClient(new RealHttpMcpClient(stack.baseUrl, token));
    await http.initialize();
    const stdio = trackClient(new RealStdioMcpClient(stack.baseUrl, token, path.join(tempRoot, 'cli')));

    const { slug: slideSlug } = await createArtifact(stack.h, owner, {
      title: 'Inspection deck',
      type: MIME.SLIDES,
      content: SLIDES,
    });

    // Slide selection pixels and provenance over the HTTP MCP client.
    const slideResult = await inspectVia(http, {
      source: { kind: 'artifact', artifact: slideSlug },
      viewports: ['desktop'],
      slide: 2,
    });
    const slideImages = decodedImages(slideResult);
    expect(slideImages, JSON.stringify(slideResult.structuredContent ?? slideResult.content)).toHaveLength(1);
    await assertDecodable(slideImages[0]!);
    expect(slideImages[0]!.label).toMatchObject({
      source_kind: 'artifact',
      artifact: slideSlug,
      version: 1,
      slide: 2,
      capture_kind: 'initial',
    });
    // Slide 2 uses the standard dark slide surface (slide 1 is the cover gradient).
    await expectPixel(slideImages[0]!, 640, 400, [16, 36, 58]);

    // Diagram draft: standalone provenance, no artifact/version persisted.
    const artifactsBeforeDraft = await stack.h.repo.listArtifacts({
      scope: 'mine',
      userId: owner.userId,
      emails: [],
    });
    const diagramResult = await inspectVia(http, {
      source: { kind: 'draft', type: MIME.EXCALIDRAW, content: DIAGRAM },
      viewports: ['desktop'],
    });
    const diagramImages = decodedImages(diagramResult);
    expect(diagramImages).toHaveLength(1);
    await assertDecodable(diagramImages[0]!);
    expect(diagramImages[0]!.label).toMatchObject({
      source_kind: 'draft',
      capture_kind: 'initial',
    });
    expect(diagramImages[0]!.label.artifact).toBeUndefined();
    expect(diagramImages[0]!.label.version).toBeUndefined();
    // Server-rendered Excalidraw centers its min 640x480 SVG viewport in the 1280x800 page.
    await expectPixel(diagramImages[0]!, 360, 200, [170, 34, 204]);
    // White glyphs must appear inside the purple rectangle at the authored label position.
    const label = await sharp(diagramImages[0]!.bytes).extract({ left: 336, top: 220, width: 86, height: 20 })
      .removeAlpha().raw().toBuffer();
    let white = 0;
    for (let i = 0; i < label.length; i += 3) {
      if (label[i]! > 230 && label[i + 1]! > 230 && label[i + 2]! > 230) white++;
    }
    expect(white).toBeGreaterThan(20);
    expect(white).toBeLessThan(700);
    const unsupported = await inspectVia(http, {
      source: { kind: 'draft', type: MIME.EXCALIDRAW, content: JSON.stringify({
        type: 'excalidraw', elements: [{ id: 'edge', type: 'arrow', x: 0, y: 0, width: 120, height: 120 }],
      }) }, viewports: ['desktop'],
    });
    expect(resultMeta(unsupported)).toMatchObject({ status: 'unavailable', capture_count: 0, visual_judgment: 'not_available' });
    expectNoImages(unsupported);
    const artifactsAfterDiagram = await stack.h.repo.listArtifacts({
      scope: 'mine',
      userId: owner.userId,
      emails: [],
    });
    expect(artifactsAfterDiagram.items.length).toBe(artifactsBeforeDraft.items.length);

    // React bundle draft over the real stdio client (compiled server-side, rendered offline).
    await stdio.initialize();
    const reactResult = await inspectVia(stdio, {
      source: { kind: 'draft', type: MIME.REACT, files: { 'App.tsx': REACT_DRAFT } },
      viewports: ['desktop'],
    });
    const reactImages = decodedImages(reactResult);
    expect(reactImages).toHaveLength(1);
    await assertDecodable(reactImages[0]!);
    expect(reactImages[0]!.label).toMatchObject({
      source_kind: 'draft',
      capture_kind: 'initial',
    });
    expect(reactImages[0]!.label.artifact).toBeUndefined();
    await expectPixel(reactImages[0]!, 200, 200, [14, 116, 144]);
    const artifactsAfterReact = await stack.h.repo.listArtifacts({
      scope: 'mine',
      userId: owner.userId,
      emails: [],
    });
    expect(artifactsAfterReact.items.length).toBe(artifactsBeforeDraft.items.length);

    // Proposal base/staged sides stay pinned to exact payloads and never publish or merge.
    const { slug: proposalSlug, id: proposalArtifactId } = await createArtifact(stack.h, owner, {
      title: 'Proposal source',
      type: MIME.HTML,
      content: LANDING,
    });
    const baseVersion = (await stack.h.repo.findVersion(proposalArtifactId, 1))!;
    const createdProposal = await webRequest(stack.h, owner, `/api/v1/artifacts/${proposalSlug}/proposals`, {
      method: 'POST',
      body: { content: LANDING_GREEN, title: 'Greener landing' },
    });
    expect(createdProposal.status, JSON.stringify(createdProposal.body)).toBe(201);
    const proposalId = String((createdProposal.body as { proposal: { id: string } }).proposal.id);
    const proposal = (await stack.h.repo.findProposal(proposalId))!;

    const baseInspect = await inspectVia(stdio, {
      source: { kind: 'proposal', artifact: proposalSlug, proposal_id: proposalId, side: 'base' },
      viewports: ['desktop'],
    });
    const baseResult = asRecord(asArray(resultMeta(baseInspect).results)[0]);
    expect(baseResult.status).toBe('ok');
    expect(asRecord(baseResult.provenance)).toMatchObject({
      source_kind: 'proposal',
      artifact: proposalSlug,
      proposal_id: proposalId,
      proposal_side: 'base',
      base_version: 1,
      content_sha256: baseVersion.contentSha256,
    });
    const baseImages = decodedImages(baseInspect);
    expect(baseImages).toHaveLength(1);
    await assertDecodable(baseImages[0]!);
    await expectPixel(baseImages[0]!, 400, 400, [29, 78, 216]);

    const stagedInspect = await inspectVia(stdio, {
      source: { kind: 'proposal', artifact: proposalSlug, proposal_id: proposalId, side: 'staged' },
      viewports: ['desktop'],
    });
    const stagedResult = asRecord(asArray(resultMeta(stagedInspect).results)[0]);
    expect(stagedResult.status).toBe('ok');
    expect(asRecord(stagedResult.provenance)).toMatchObject({
      source_kind: 'proposal',
      artifact: proposalSlug,
      proposal_id: proposalId,
      proposal_side: 'staged',
      base_version: 1,
      content_sha256: proposal.contentSha256,
    });
    const stagedImages = decodedImages(stagedInspect);
    expect(stagedImages).toHaveLength(1);
    await assertDecodable(stagedImages[0]!);
    await expectPixel(stagedImages[0]!, 400, 400, [22, 163, 74]);

    const live = (await stack.h.repo.findArtifactBySlug(proposalSlug))!;
    expect(live.currentVersion).toBe(1);
    expect(await stack.h.repo.listVersions(proposalArtifactId)).toHaveLength(1);
    expect((await stack.h.repo.findProposal(proposalId))!.status).toBe('open');
    expect(await stack.h.repo.listCheckRuns(proposalArtifactId)).toEqual([]);
    expect(await stack.h.repo.listInspectionSummaries(proposalArtifactId, { version: 1 })).toEqual([]);
    expect((await stack.h.repo.findVersion(proposalArtifactId, 1))!.content).toBe(LANDING);
    await waitFor(async () => queueEmpty(), 15_000, 'inspection queue cleanup');
  }, 120_000);

  it('replays accessible interactions and reports render failures without a false visual pass', async () => {
    const stack = await startStack();
    const owner = await signIn(stack.h, 'inspection-interactions@example.com');
    const token = await mintToken(stack.h, owner.userId, ['curio:read', 'curio:write', 'curio:inspect']);
    const http = trackClient(new RealHttpMcpClient(stack.baseUrl, token));
    await http.initialize();

    const interacted = await inspectVia(http, {
      source: { kind: 'draft', type: MIME.HTML, content: INTERACTIVE },
      viewports: ['desktop'],
      steps: [
        { action: 'fill', locator: { label: 'Name' }, value: 'ada' },
        { action: 'click', locator: { role: 'button', name: 'Apply' } },
        { action: 'capture', id: 'after-apply' },
      ],
    });
    const stepMeta = resultMeta(interacted);
    expect(stepMeta.status, JSON.stringify(interacted.structuredContent ?? interacted.content)).toBe('ok');
    expect(stepMeta.visual_judgment).toBe('required');
    expect(stepMeta.capture_count).toBe(2);
    const stepImages = decodedImages(interacted);
    expect(stepImages).toHaveLength(2);
    await assertDecodable(stepImages[0]!);
    await assertDecodable(stepImages[1]!);
    expect(stepImages[0]!.label).toMatchObject({ capture_id: 'initial', capture_kind: 'initial', source_kind: 'draft' });
    expect(stepImages[1]!.label).toMatchObject({ capture_id: 'after-apply', capture_kind: 'step', step_index: 2 });
    await expectPixel(stepImages[0]!, 40, 150, [29, 78, 216]);
    await expectPixel(stepImages[1]!, 40, 150, [22, 163, 74]);
    const outputText = (interacted.content ?? [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('\n');
    expect(outputText).not.toContain('"ada"');
    expect(await stack.h.repo.listAudit({ action: 'artifact.inspected' })).toHaveLength(1);
    const audit = (await stack.h.repo.listAudit({ action: 'artifact.inspected' }))[0]!;
    expect(JSON.stringify(audit)).not.toContain('"ada"');
    expect(JSON.stringify(audit)).not.toContain('data_base64');

    const failed = await inspectVia(http, {
      source: { kind: 'draft', type: MIME.HTML, content: INTERACTIVE },
      viewports: ['desktop'],
      steps: [{ action: 'click', locator: { role: 'button', name: 'Missing control' } }],
    });
    const failedMeta = resultMeta(failed);
    expect(failedMeta.status).toBe('render_failed');
    expect(failedMeta.visual_judgment).toBe('not_available');
    expect(failedMeta.capture_count).toBe(0);
    const failedStructured = asRecord(failed.structuredContent);
    expect(failedStructured.status).toBe('render_failed');
    expect(failedStructured.visual_judgment).toBe('not_available');
    expect(failedStructured.capture_count).toBe(0);
    const failedResult = asRecord(asArray(failedStructured.results)[0]);
    expect(failedResult.status).toBe('render_failed');
    expect(failedResult.visual_judgment).toBe('not_available');
    expect(asRecord(failedResult.error)).toMatchObject({
      code: 'locator_not_found',
      category: 'interaction',
    });
    expectNoImages(failed);
    const failedText = (failed.content ?? []).map((block) => block.text ?? '').join('\n');
    expect(failedText).toContain('<untrusted_inspection_error>');
    expect(await stack.h.repo.listAudit({ action: 'artifact.inspected' })).toHaveLength(2);
    await waitFor(async () => queueEmpty(), 15_000, 'inspection queue cleanup');
  }, 120_000);

  it('denies scope/artifact-scope violations and expired credentials, and reports disabled deployments as unavailable', async () => {
    const stack = await startStack();
    const owner = await signIn(stack.h, 'inspection-denial@example.com');
    const { slug } = await createArtifact(stack.h, owner, {
      title: 'Denied artifact',
      type: MIME.HTML,
      content: LANDING,
    });

    const noInspectToken = await mintToken(stack.h, owner.userId, ['curio:read']);
    const noInspect = trackClient(new RealHttpMcpClient(stack.baseUrl, noInspectToken));
    await noInspect.initialize();
    expect(await noInspect.listTools()).not.toContain('curio_inspect');
    const denied = await noInspect.callTool('curio_inspect', {
      source: { kind: 'artifact', artifact: slug },
      viewports: ['desktop'],
    });
    expect(denied.isError).toBe(true);
    expect(asRecord(denied.structuredContent)).toMatchObject({
      error: 'missing_scope',
      required_scope: 'curio:inspect',
    });
    expectNoImages(denied);

    const scopedToken = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
    await stack.h.repo.insertToken({
      id: crypto.randomUUID(),
      userId: owner.userId,
      kind: 'static',
      name: 'scoped-inspection',
      prefix: scopedToken.slice(6, 14),
      tokenHash: hashToken(scopedToken),
      scopes: ['curio:read', 'curio:inspect'],
      artifactScopeJson: JSON.stringify(['different-slug']),
      oauthClientId: null,
      createdAt: Date.now(),
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    });
    const scoped = trackClient(new RealStdioMcpClient(stack.baseUrl, scopedToken, path.join(tempRoot, 'cli')));
    await scoped.initialize();
    expect(await scoped.listTools()).toContain('curio_inspect');
    const scopeViolation = await scoped.callTool('curio_inspect', {
      source: { kind: 'artifact', artifact: slug },
      viewports: ['desktop'],
    });
    expect(scopeViolation.isError).toBe(true);
    expect(asRecord(scopeViolation.structuredContent)).toMatchObject({
      error: 'artifact_scope_violation',
    });
    expectNoImages(scopeViolation);

    const expiredToken = `curio_${Math.random().toString(16).slice(2, 10)}_${Math.random().toString(36).slice(2, 20)}`;
    await stack.h.repo.insertToken(expiredTokenRecord(owner.userId, expiredToken));
    const expiredHttpRes = await fetch(`${stack.baseUrl}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${expiredToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'expired-client', version: '1.0.0' },
        },
      }),
    });
    expect(expiredHttpRes.status).toBe(401);
    await expiredHttpRes.text().catch(() => undefined);
    const expiredRest = await stack.h.app.fetch(
      new Request(`${stack.h.config.baseUrl}/api/v1/inspect`, {
        method: 'POST',
        headers: { authorization: `Bearer ${expiredToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ source: { kind: 'artifact', artifact: slug }, viewports: ['desktop'] }),
      }),
    );
    expect(expiredRest.status).toBe(401);
    await expiredRest.text().catch(() => undefined);

    // Unsupported draft type is rejected by the strict schema over a real MCP client.
    const inspectToken = await mintToken(stack.h, owner.userId, ['curio:read', 'curio:inspect']);
    const inspectClient = trackClient(new RealHttpMcpClient(stack.baseUrl, inspectToken));
    await inspectClient.initialize();
    const unsupported = await inspectClient.callTool('curio_inspect', {
      source: { kind: 'draft', type: 'image/png', content: 'not inspectable' },
      viewports: ['desktop'],
    });
    expect(unsupported.isError).toBe(true);
    expect(asRecord(unsupported.structuredContent)).toMatchObject({ error: 'validation_error' });
    expectNoImages(unsupported);
    expect(await stack.h.repo.listAudit({ action: 'artifact.inspected' })).toHaveLength(0);

    // Disabled deployment: tool hidden, direct call returns typed unavailable (never a visual pass).
    const disabled = await startStack({ INSPECTION_ENABLED: 'false' });
    const disabledOwner = await signIn(disabled.h, 'inspection-disabled@example.com');
    const { slug: disabledSlug } = await createArtifact(disabled.h, disabledOwner, {
      title: 'Disabled deployment artifact',
      type: MIME.HTML,
      content: LANDING,
    });
    const disabledToken = await mintToken(disabled.h, disabledOwner.userId, ['curio:read', 'curio:inspect']);
    const disabledClient = trackClient(new RealHttpMcpClient(disabled.baseUrl, disabledToken));
    await disabledClient.initialize();
    expect(await disabledClient.listTools()).not.toContain('curio_inspect');
    const unavailable = await disabledClient.callTool('curio_inspect', {
      source: { kind: 'artifact', artifact: disabledSlug },
      viewports: ['desktop'],
    });
    expect(unavailable.isError).not.toBe(true);
    const unavailableMeta = resultMeta(unavailable);
    expect(unavailableMeta.status).toBe('unavailable');
    expect(unavailableMeta.visual_judgment).toBe('not_available');
    expect(unavailableMeta.capture_count).toBe(0);
    const unavailableStructured = asRecord(unavailable.structuredContent);
    expect(unavailableStructured.status).toBe('unavailable');
    expect(unavailableStructured.visual_judgment).toBe('not_available');
    const unavailableResult = asRecord(asArray(unavailableStructured.results)[0]);
    expect(unavailableResult.status).toBe('unavailable');
    expect(asRecord(unavailableResult.error)).toMatchObject({ code: 'worker_unavailable' });
    expectNoImages(unavailable);
    await waitFor(async () => queueEmpty(), 10_000, 'queue cleanup');
  }, 120_000);

  it('keeps the unmodified queue daemon alive across idle periods and serves jobs after each idle gap', async () => {
    const stack = await startStack();
    const owner = await signIn(stack.h, 'inspection-idle-daemon@example.com');
    const token = await mintToken(stack.h, owner.userId, ['curio:read', 'curio:write', 'curio:inspect']);
    const http = trackClient(new RealHttpMcpClient(stack.baseUrl, token));
    await http.initialize();
    expect(worker).toBeDefined();

    // Idle past several polling intervals before the first job.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(worker!.exitCode).toBeNull();
    const first = await inspectVia(http, {
      source: { kind: 'draft', type: MIME.PLAIN, content: 'idle probe one' },
      viewports: ['desktop'],
    });
    expect(resultMeta(first).status).toBe('ok');
    await waitFor(async () => queueEmpty(), 15_000, 'first idle job cleanup');

    // Idle again, then serve a second job from the same unmodified daemon process.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(worker!.exitCode).toBeNull();
    const second = await inspectVia(http, {
      source: { kind: 'draft', type: MIME.PLAIN, content: 'idle probe two' },
      viewports: ['desktop'],
    });
    expect(resultMeta(second).status).toBe('ok');
    await waitFor(async () => queueEmpty(), 15_000, 'second idle job cleanup');

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(worker!.exitCode).toBeNull();
  }, 120_000);

  it('runs optional automatic post-publish inspections end to end and retains only sanitized summaries', async () => {
    const stack = await startStack({
      INSPECTION_AUTO_PUBLISH: 'true',
      INSPECTION_STORE_SUMMARIES: 'true',
    });
    const owner = await signIn(stack.h, 'inspection-auto-integration@example.com');
    const token = await mintToken(stack.h, owner.userId, ['curio:read', 'curio:write', 'curio:inspect']);
    const http = trackClient(new RealHttpMcpClient(stack.baseUrl, token));
    await http.initialize();

    const created = await http.callTool('curio_create', {
      title: 'Auto inspected',
      type: MIME.HTML,
      content: LANDING,
    });
    expect(created.isError).not.toBe(true);
    const createdData = asRecord(created.structuredContent);
    const slug = String(createdData.slug);
    const artifact = (await stack.h.repo.findArtifactBySlug(slug))!;
    const v1 = (await stack.h.repo.findVersion(artifact.id, 1))!;

    await waitFor(
      async () => (await stack.h.repo.listInspectionSummaries(artifact.id, { version: 1 })).length === 2,
      45_000,
      'v1 automatic inspection summaries',
    );
    const v1Summaries = await stack.h.repo.listInspectionSummaries(artifact.id, { version: 1 });
    expect(v1Summaries).toHaveLength(2);
    expect(v1Summaries.map((row) => row.summary.viewport_kind).sort()).toEqual(['desktop', 'mobile']);
    for (const row of v1Summaries) {
      expect(row.trigger).toBe('publish');
      expect(row.version).toBe(1);
      expect(row.contentSha256).toBe(v1.contentSha256);
      expect(row.summary).toMatchObject({
        source_kind: 'artifact',
        artifact: slug,
        version: 1,
        content_sha256: v1.contentSha256,
        status: 'ok',
        visual_judgment: 'required',
        capture_count: 1,
      });
      expect(row.summary.capture_bytes).toBeGreaterThan(0);
      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain('INTEGRATION_SECRET_BODY_MARKER');
      expect(serialized).not.toContain('blocked.invalid');
      expect(serialized).not.toContain('data_base64');
      expect(serialized).not.toContain('data:image/png');
      expect(serialized).not.toContain('captures');
    }
    expect(await stack.h.repo.listCheckRuns(artifact.id)).toEqual([]);

    const updated = await http.callTool('curio_update', {
      artifact: slug,
      parent_version: 1,
      content: LANDING_GREEN,
    });
    expect(updated.isError).not.toBe(true);
    const v2 = (await stack.h.repo.findVersion(artifact.id, 2))!;
    expect(v2.contentSha256).not.toBe(v1.contentSha256);
    await waitFor(
      async () => (await stack.h.repo.listInspectionSummaries(artifact.id, { version: 2 })).length === 2,
      45_000,
      'v2 automatic inspection summaries',
    );
    const v2Summaries = await stack.h.repo.listInspectionSummaries(artifact.id, { version: 2 });
    expect(v2Summaries).toHaveLength(2);
    expect(v2Summaries.every((row) => row.contentSha256 === v2.contentSha256)).toBe(true);
    expect(v2Summaries.every((row) => row.summary.status === 'ok')).toBe(true);
    const v1After = await stack.h.repo.listInspectionSummaries(artifact.id, { version: 1 });
    expect(v1After).toHaveLength(2);
    expect(v1After.every((row) => row.contentSha256 === v1.contentSha256)).toBe(true);
    expect(await stack.h.repo.listCheckRuns(artifact.id)).toEqual([]);

    // Authorized summary read over the real MCP client stays exact-version and image-free.
    const got = await http.callTool('curio_get', { artifact: slug, include_inspection: true });
    expect(got.isError).not.toBe(true);
    const gotData = asRecord(got.structuredContent);
    expect(gotData).not.toHaveProperty('checks');
    const inspection = asRecord(gotData.inspection);
    expect(inspection).toMatchObject({
      slug,
      enabled: true,
      applicable: true,
      version: 2,
      content_sha256: v2.contentSha256,
    });
    const readSummaries = asArray<Record<string, unknown>>(inspection.summaries);
    expect(readSummaries).toHaveLength(2);
    expect(JSON.stringify(readSummaries)).not.toContain('INTEGRATION_SECRET_BODY_MARKER');
    expect(JSON.stringify(readSummaries)).not.toContain('data_base64');
    expect(JSON.stringify(readSummaries)).not.toContain('captures');

    await waitFor(async () => queueEmpty(), 15_000, 'inspection queue cleanup');
  }, 120_000);
});

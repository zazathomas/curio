/**
 * Release-workflow clients for the Phase 3 MCP Apps / handoff spec.
 *
 * `HttpMcpClient` speaks JSON-RPC to the real Streamable HTTP `/mcp` endpoint through the
 * Playwright request context. `StdioMcpClient` spawns the real `curio-mcp` connector
 * (`node --import tsx packages/curio-mcp/src/cli.ts`) and speaks newline JSON-RPC over its
 * stdin/stdout. Both expose the same small surface, so the browser host harness and the
 * assertions do not know which transport supplied the messages.
 *
 * `runCliGet` is the human CLI fallback: it spawns the same connector binary in `get`
 * subcommand mode with an explicit token, exactly as a terminal would.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { APIRequestContext } from '@playwright/test';

export const MCP_APP_EXTENSION = 'io.modelcontextprotocol/ui';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const MCP_APP_RESOURCE_URI = 'ui://curio/preview.html';
export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26';
export const MCP_PROTOCOL_VERSION = '2025-06-18';

export const UI_CAPABILITIES = {
  extensions: {
    [MCP_APP_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] },
  },
} as const;

export interface McpToolResult {
  content?: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text: string;
}

export interface McpResourceRead {
  contents: McpResourceContent[];
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface McpResourceTemplate {
  uriTemplate: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface InitializeOptions {
  /** Negotiate `io.modelcontextprotocol/ui`; false is the plain text-only host. */
  apps?: boolean;
}

/**
 * The transport-neutral surface this release flow uses. Both implementations send real MCP
 * messages; nothing here is mocked in-process.
 */
export interface McpWorkflowClient {
  initialize: (options?: InitializeOptions) => Promise<void>;
  listTools: () => Promise<McpToolDefinition[]>;
  listResourceTemplates: () => Promise<McpResourceTemplate[]>;
  callTool: (name: string, args?: Record<string, unknown>) => Promise<McpToolResult>;
  readResource: (uri: string) => Promise<McpResourceRead>;
  readAppHtml: () => Promise<string>;
  close: () => Promise<void>;
}

export interface ResourceOutcome {
  contents?: McpResourceContent[];
  error?: { message: string };
}

/** Normalize a denied/unsupported resource read, whichever transport reports it. */
export async function readResourceOutcome(
  client: McpWorkflowClient,
  uri: string,
): Promise<ResourceOutcome> {
  try {
    return { contents: (await client.readResource(uri)).contents };
  } catch (error) {
    return { error: { message: error instanceof Error ? error.message : String(error) } };
  }
}

interface RpcResponse {
  result?: Record<string, unknown>;
  error?: { code?: number; message: string };
}

export class HttpMcpClient implements McpWorkflowClient {
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(
    private readonly request: APIRequestContext,
    private readonly token: string,
    private readonly clientName = 'phase3-http-apps-host',
  ) {}

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
  }

  private async request_(
    body: Record<string, unknown>,
  ): Promise<{ result: Record<string, unknown> }> {
    const response = await this.request.post('/mcp', { headers: this.headers(), data: body });
    const session = response.headers()['mcp-session-id'];
    if (session) this.sessionId = session;
    const text = await response.text();
    if (!response.ok()) {
      throw new Error(
        `MCP ${String(body.method ?? 'request')} failed (HTTP ${response.status()}): ${text.slice(0, 300)}`,
      );
    }
    if (!text.trim()) return { result: {} };
    const parsed = JSON.parse(text) as RpcResponse;
    if (parsed.error) {
      throw new Error(`MCP ${String(body.method ?? 'request')} failed: ${parsed.error.message}`);
    }
    return { result: parsed.result ?? {} };
  }

  private rpc(method: string, params: Record<string, unknown> = {}): Promise<{ result: Record<string, unknown> }> {
    const id = this.nextId;
    this.nextId += 1;
    return this.request_({ jsonrpc: '2.0', id, method, params });
  }

  private async notify(method: string, params: Record<string, unknown> = {}): Promise<void> {
    const response = await this.request.post('/mcp', {
      headers: this.headers(),
      data: { jsonrpc: '2.0', method, params },
    });
    const text = await response.text();
    if (!response.ok()) {
      throw new Error(`MCP ${method} failed (HTTP ${response.status()}): ${text.slice(0, 300)}`);
    }
  }

  async initialize(options: InitializeOptions = {}): Promise<void> {
    await this.rpc('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: options.apps === true ? UI_CAPABILITIES : {},
      clientInfo: { name: this.clientName, version: '1.0.0' },
    });
    if (!this.sessionId) throw new Error('MCP initialize did not assign a session.');
    await this.notify('notifications/initialized');
  }

  async listTools(): Promise<McpToolDefinition[]> {
    const { result } = await this.rpc('tools/list');
    return (result.tools as McpToolDefinition[] | undefined) ?? [];
  }

  async listResourceTemplates(): Promise<McpResourceTemplate[]> {
    const { result } = await this.rpc('resources/templates/list');
    return (result.resourceTemplates as McpResourceTemplate[] | undefined) ?? [];
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    const { result } = await this.rpc('tools/call', { name, arguments: args });
    return result as McpToolResult;
  }

  async readResource(uri: string): Promise<McpResourceRead> {
    const { result } = await this.rpc('resources/read', { uri });
    const contents = result.contents as McpResourceContent[] | undefined;
    if (!contents) throw new Error(`MCP resources/read returned no contents for ${uri}.`);
    return { contents };
  }

  async readAppHtml(): Promise<string> {
    const read = await this.readResource(MCP_APP_RESOURCE_URI);
    const content = read.contents[0];
    if (!content) throw new Error('The trusted MCP App resource was empty.');
    return content.text;
  }

  async close(): Promise<void> {
    if (!this.sessionId) return;
    const session = this.sessionId;
    this.sessionId = null;
    const response = await this.request.delete('/mcp', {
      headers: { authorization: `Bearer ${this.token}`, 'mcp-session-id': session },
    });
    await response.body().catch(() => undefined);
  }
}

interface StdioMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message: string };
}

const cliPath = fileURLToPath(new URL('../packages/curio-mcp/src/cli.ts', import.meta.url));

interface PendingRequest {
  resolve: (message: StdioMessage) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class StdioMcpClient implements McpWorkflowClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly childName: string;
  private readonly pending = new Map<number, PendingRequest>();
  private buffer = '';
  private stderrText = '';
  private nextId = 1;

  constructor(
    options: { baseUrl: string; token: string; clientName?: string },
  ) {
    this.childName = options.clientName ?? 'phase3-stdio-apps-host';
    this.child = spawn(process.execPath, ['--import', 'tsx', cliPath], {
      env: { ...process.env, CURIO_URL: options.baseUrl, CURIO_TOKEN: options.token },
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
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');
      if (!line) continue;
      let message: StdioMessage;
      try {
        message = JSON.parse(line) as StdioMessage;
      } catch {
        continue;
      }
      if (message.id === undefined || message.id === null || message.method !== undefined) continue;
      const id = Number(message.id);
      const pending = this.pending.get(id);
      if (!pending) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.resolve(message);
    }
  }

  private write(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 20_000,
  ): Promise<StdioMessage> {
    const id = this.nextId;
    this.nextId += 1;
    const response = new Promise<StdioMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${method}. stderr=${this.stderrText.slice(-400)}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
    });
    response.catch(() => undefined);
    this.write({ jsonrpc: '2.0', id, method, params });
    return response;
  }

  async initialize(options: InitializeOptions = {}): Promise<void> {
    const response = await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: options.apps === true ? UI_CAPABILITIES : {},
      clientInfo: { name: this.childName, version: '1.0.0' },
    });
    if (response.error) throw new Error(`initialize failed: ${response.error.message}`);
    this.write({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  }

  async listTools(): Promise<McpToolDefinition[]> {
    const response = await this.request('tools/list');
    if (response.error) throw new Error(`tools/list failed: ${response.error.message}`);
    return (response.result?.tools as McpToolDefinition[] | undefined) ?? [];
  }

  async listResourceTemplates(): Promise<McpResourceTemplate[]> {
    const response = await this.request('resources/templates/list');
    if (response.error) throw new Error(`resources/templates/list failed: ${response.error.message}`);
    return (response.result?.resourceTemplates as McpResourceTemplate[] | undefined) ?? [];
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    const response = await this.request('tools/call', { name, arguments: args });
    if (response.error) throw new Error(`${name} failed: ${response.error.message}`);
    return (response.result ?? {}) as McpToolResult;
  }

  async readResource(uri: string): Promise<McpResourceRead> {
    const response = await this.request('resources/read', { uri });
    if (response.error) throw new Error(`resources/read failed: ${response.error.message}`);
    const contents = response.result?.contents as McpResourceContent[] | undefined;
    if (!contents) throw new Error(`MCP resources/read returned no contents for ${uri}.`);
    return { contents };
  }

  async readAppHtml(): Promise<string> {
    const read = await this.readResource(MCP_APP_RESOURCE_URI);
    const content = read.contents[0];
    if (!content) throw new Error('The trusted MCP App resource was empty.');
    return content.text;
  }

  stderr(): string {
    return this.stderrText;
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
      // Closing stdin is the graceful path: the connector flushes stdout and exits 0.
      this.child.stdin.end();
    });
  }
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Spawn the real CLI with one temporary saved OAuth profile, exactly as a signed-in terminal
 * user would. The profile is 0600 in a fresh 0700 directory and is deleted when the child
 * exits; `CURIO_TOKEN`/`CURIO_URL` are removed so the stored profile is the only credential.
 */
export async function runCli(
  args: string[],
  options: { baseUrl: string; token: string; scopes?: string[] },
): Promise<CliResult> {
  const configDir = await mkdtemp(path.join(tmpdir(), 'curio-e2e-cli-'));
  try {
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    await writeFile(
      path.join(configDir, 'credentials.json'),
      `${JSON.stringify(
        {
          base_url: options.baseUrl,
          access_token: options.token,
          refresh_token: `e2e-refresh-${now}`,
          expires_at: now + 3_600_000,
          scopes: options.scopes ?? ['curio:read', 'curio:write'],
          artifact_scope: null,
          client_id: 'curio-e2e-cli',
          obtained_at: now,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const env: NodeJS.ProcessEnv = { ...process.env, CURIO_CONFIG_DIR: configDir };
    delete env.CURIO_TOKEN;
    delete env.CURIO_URL;
    const child = spawn(process.execPath, ['--import', 'tsx', cliPath, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const code = await new Promise<number | null>((resolve) => child.on('exit', (exitCode) => resolve(exitCode)));
    return { code, stdout, stderr };
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

/** Spawn the real CLI in `get` subcommand mode. */
export async function runCliGet(options: {
  baseUrl: string;
  token: string;
  slug: string;
  version?: number;
  json?: boolean;
}): Promise<CliResult> {
  const args = ['get', options.slug];
  if (options.version !== undefined) args.push('--version', String(options.version));
  if (options.json === true) args.push('--json');
  return runCli(args, options);
}

/** Spawn the real signed-in CLI to write one portable archive to `out`. */
export async function runCliExport(options: {
  baseUrl: string;
  token: string;
  slug: string;
  out: string;
  history?: boolean;
  comments?: boolean;
  json?: boolean;
}): Promise<CliResult> {
  const args = ['export', options.slug, '--out', options.out];
  if (options.history === true) args.push('--history');
  if (options.comments === true) args.push('--comments');
  if (options.json === true) args.push('--json');
  return runCli(args, options);
}

/** Spawn the real signed-in CLI to import one portable archive as a private v1. */
export async function runCliImport(options: {
  baseUrl: string;
  token: string;
  file: string;
  json?: boolean;
}): Promise<CliResult> {
  const args = ['import', options.file];
  if (options.json === true) args.push('--json');
  return runCli(args, options);
}

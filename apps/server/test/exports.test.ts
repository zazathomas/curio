/**
 * Milestone 15: export API, MCP tool, public-link gating, worker timeout, and queue mode.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { sql } from 'drizzle-orm';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VENDOR_IMPORT_MAP } from '@curio/shared';
import type { Logger } from '../src/logger.js';
import { BULK_VERSION_CHUNK, MAX_BULK_ARTIFACTS, MAX_BULK_PAYLOAD_READ_BYTES, MAX_BULK_RAW_BYTES, MAX_EXPORT_ASSET_BYTES } from '../src/services/export.js';
import { buildCurioBootstrap } from '../src/services/render.js';
import { STANDALONE_APP_SPECIFIER, STANDALONE_HTML_CSP } from '../src/services/standaloneHtml.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, grant, mintToken, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
let child: ChildProcess | undefined;
let tempDir = '';
let vendorTempDir = '';
let assetsTempDir = '';
let bulkTempDir = '';
const workerEntry = path.resolve(process.cwd(), 'apps/export-worker/src/index.ts');

afterEach(async () => {
  vi.restoreAllMocks();
  if (child) {
    child.kill('SIGKILL');
    child = undefined;
  }
  for (const dir of [tempDir, vendorTempDir, assetsTempDir, bulkTempDir]) {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
  tempDir = '';
  vendorTempDir = '';
  assetsTempDir = '';
  bulkTempDir = '';
  if (harness) await harness.close();
  harness = undefined;
});

function exportEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { EXPORT_WORKER_ENTRY: workerEntry, ...extra };
}

/** Collect structured server logs so failure diagnostics can be asserted without reaching clients. */
function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const make = (): Logger => ({
    debug: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    info: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    warn: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    error: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
    child: () => make(),
  });
  return { logger: make(), lines };
}

/** Write a stand-in export worker that reads the job from stdin and then runs `body`. */
async function fakeWorker(body: string): Promise<string> {
  tempDir = await mkdtemp(path.join(tmpdir(), 'curio-fake-worker-'));
  const entry = path.join(tempDir, 'worker.mjs');
  await writeFile(
    entry,
    [
      "let input = '';",
      'for await (const chunk of process.stdin) input += chunk;',
      'const job = JSON.parse(input);',
      body,
      '',
    ].join('\n'),
    'utf8',
  );
  return entry;
}

async function create(h: Harness, session: Session, content = '# Export\n\nBody text.\n'): Promise<string> {
  const artifact = await createArtifact(h, session, { content });
  return artifact.slug;
}

/** Isolated asset store per test so blob deletions never touch other suites' files. */
async function freshAssetsDir(): Promise<string> {
  assetsTempDir = await mkdtemp(path.join(tmpdir(), 'curio-export-assets-'));
  return assetsTempDir;
}

/**
 * Marker vendor bundle: each file is identifiable in the export, so "only referenced
 * libraries" is assertable without the real (large) vendored build.
 */
async function withVendorDir<T>(run: () => Promise<T>): Promise<T> {
  vendorTempDir = await mkdtemp(path.join(tmpdir(), 'curio-export-vendor-'));
  const files: Record<string, string> = {
    'react-stack.js': '/* vendor react-stack */',
    'tailwind-browser.js': '/* vendor tailwind */',
    'lucide-react.js': '/* vendor lucide-react */',
    'xyflow.css': '/* vendor xyflow css */',
    'katex.min.css':
      '@font-face{font-family:KaTeX_Main;src:url(fonts/KaTeX_Main-Regular.woff2) format("woff2"),url(fonts/KaTeX_Main-Regular.woff) format("woff"),url(fonts/KaTeX_Main-Regular.ttf) format("truetype")}',
    'clsx.js': '/* vendor clsx */',
    'mermaid.js': '/* vendor mermaid (never referenced) */',
  };
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(vendorTempDir, name), content, 'utf8');
  }
  await mkdir(path.join(vendorTempDir, 'fonts'));
  await writeFile(path.join(vendorTempDir, 'fonts', 'KaTeX_Main-Regular.woff2'), 'woff2-font-bytes', 'utf8');
  const previous = process.env.VENDOR_DIR;
  process.env.VENDOR_DIR = vendorTempDir;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.VENDOR_DIR;
    else process.env.VENDOR_DIR = previous;
  }
}

const JS_DATA_URL = 'data:text/javascript;base64,';

function decodeJsDataUrl(url: string): string {
  expect(url.startsWith(JS_DATA_URL)).toBe(true);
  return Buffer.from(url.slice(JS_DATA_URL.length), 'base64').toString('utf8');
}

function importMapOf(html: string): Record<string, string> {
  const match = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html);
  expect(match, 'standalone document carries an import map').toBeTruthy();
  return (JSON.parse(match![1] ?? '{}') as { imports: Record<string, string> }).imports;
}

interface UploadedAsset {
  id: string;
  sha256: string;
  base64: string;
}

async function uploadPng(h: Harness, session: Session, slug: string, filename: string, color: string): Promise<UploadedAsset> {
  const bytes = await sharp({ create: { width: 12, height: 12, channels: 3, background: color } })
    .png()
    .toBuffer();
  const form = new FormData();
  form.append('file', new Blob([bytes as unknown as BlobPart], { type: 'image/png' }), filename);
  const response = await h.app.fetch(
    new Request(`http://localhost:3000/api/v1/artifacts/${slug}/assets`, {
      method: 'POST',
      headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
      body: form,
    }),
  );
  const uploaded = await response.text();
  expect(response.status, uploaded).toBe(201);
  const asset = (JSON.parse(uploaded) as { asset: { id: string; sha256: string; scan_state: string } }).asset;
  expect(asset.scan_state).toBe('clean');
  // The stored bytes are the re-encoded image; read them back so the data URI can be matched exactly.
  const stored = await h.app.fetch(
    new Request(`http://localhost:3000/api/v1/artifacts/${slug}/assets/${asset.id}`, {
      headers: { cookie: `curio_session=${session.cookie}` },
    }),
  );
  return { id: asset.id, sha256: asset.sha256, base64: Buffer.from(await stored.arrayBuffer()).toString('base64') };
}

function assetUrl(slug: string, assetId: string): string {
  return `/api/v1/artifacts/${slug}/assets/${assetId}`;
}

function expectDownloadHeaders(response: Response, filename: string, contentType: string): void {
  expect(response.headers.get('content-disposition')).toBe(`attachment; filename="${filename}"`);
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('content-type')).toBe(contentType);
}

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

async function openMcpSession(h: Harness, token: string): Promise<string> {
  const init = await jsonRequest(h.app, '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, ...MCP_HEADERS },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } },
    }),
  });
  return init.headers.get('mcp-session-id') ?? '';
}

interface McpCall {
  isError: boolean;
  data: Record<string, unknown>;
  blob: string | undefined;
}

async function callExport(h: Harness, token: string, sessionId: string, args: Record<string, unknown>): Promise<McpCall> {
  const call = await jsonRequest(h.app, '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'mcp-session-id': sessionId, ...MCP_HEADERS },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'curio_export', arguments: args } }),
  });
  const result = (call.body as {
    result: {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: { type: string; resource?: { blob?: string } }[];
    };
  }).result;
  return {
    isError: result.isError === true,
    data: result.structuredContent ?? {},
    blob: result.content.find((entry) => entry.type === 'resource')?.resource?.blob,
  };
}

async function exportArtifact(
  h: Harness,
  session: Session,
  slug: string,
  format: string,
  version?: number,
): Promise<Response> {
  return h.app.fetch(
    new Request(`http://localhost:3000/api/v1/artifacts/${slug}/export`, {
      method: 'POST',
      headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
      body: JSON.stringify({ format, ...(version === undefined ? {} : { version }) }),
    }),
  );
}

describe('export API (EX-2, EX-3)', () => {
  it('exports DOCX and ZIP through the worker and audits each export', async () => {
    harness = await createHarness({ env: exportEnv() });
    const owner = await signIn(harness, 'export-owner@example.com');
    const slug = await create(harness, owner);

    const docx = await exportArtifact(harness, owner, slug, 'docx');
    expect(docx.status).toBe(200);
    expect(docx.headers.get('content-type')).toContain('wordprocessingml.document');
    expect(docx.headers.get('content-disposition')).toContain('attachment');
    const docxBytes = Buffer.from(await docx.arrayBuffer());
    expect(docxBytes.subarray(0, 2).toString('utf8')).toBe('PK');

    const explicit = await exportArtifact(harness, owner, slug, 'zip', 1);
    expect(explicit.status).toBe(200);
    expect(explicit.headers.get('content-disposition')).toContain(`${slug}-v1.zip`);

    const raw = await exportArtifact(harness, owner, slug, 'raw');
    expect(raw.status).toBe(200);
    expect((await raw.text()).length).toBeGreaterThan(0);

    // DOCX + ZIP record artifact.exported; `raw` reuses the Phase 1 download audit.
    const audits = await harness.repo.listAudit({ action: 'artifact.exported' });
    expect(audits.length).toBeGreaterThanOrEqual(2);
    expect(audits.map((entry) => entry.details?.format)).toEqual(expect.arrayContaining(['docx', 'zip']));
    const downloads = await harness.repo.listAudit({ action: 'artifact.downloaded' });
    expect(downloads.length).toBeGreaterThanOrEqual(1);
  });

  it('gates public-link exports on the downloads capability', async () => {
    harness = await createHarness({ env: { ...exportEnv(), POLICY_PUBLIC_LINKS: 'true' } });
    const owner = await signIn(harness, 'export-public@example.com');
    const plain = await create(harness, owner, '# Private\n');
    await webRequest(harness, owner, `/api/v1/artifacts/${plain}/public`, {
      method: 'POST',
      body: { public: true },
    });
    const denied = await jsonRequest(harness.app, `/api/v1/artifacts/${plain}/export`, {
      method: 'POST',
      body: JSON.stringify({ format: 'zip' }),
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: 'downloads_required' });

    const shared = await createArtifact(harness, owner, {
      content: '# Public\n',
      capabilities: ['downloads'],
    });
    await webRequest(harness, owner, `/api/v1/artifacts/${shared.slug}/public`, {
      method: 'POST',
      body: { public: true },
    });
    const allowed = await jsonRequest(harness.app, `/api/v1/artifacts/${shared.slug}/export`, {
      method: 'POST',
      body: JSON.stringify({ format: 'zip' }),
    });
    expect(allowed.status).toBe(200);
    expect(String(allowed.headers.get('content-type'))).toContain('application/zip');
  });

  it('enforces the curio:export scope and artifact scoping for agents', async () => {
    harness = await createHarness({ env: exportEnv() });
    const owner = await signIn(harness, 'export-agent@example.com');
    const slug = await create(harness, owner);
    const readOnly = await mintToken(harness, owner.userId, ['curio:read']);
    const hidden = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/export`, {
      method: 'POST',
      headers: { authorization: `Bearer ${readOnly}` },
      body: JSON.stringify({ format: 'zip' }),
    });
    expect(hidden.status).toBe(403);
    expect(hidden.body).toMatchObject({ error: 'missing_scope', required_scope: 'curio:export' });

    const exporter = await mintToken(harness, owner.userId, ['curio:read', 'curio:export']);
    const exported = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/export`, {
      method: 'POST',
      headers: { authorization: `Bearer ${exporter}` },
      body: JSON.stringify({ format: 'zip' }),
    });
    expect(exported.status).toBe(200);

    // Artifact-scoped tokens cannot export anything outside their allowlist.
    const other = await create(harness, owner, '# Other\n');
    const scopedToken = await webRequest(harness, owner, '/api/v1/tokens', {
      method: 'POST',
      body: { name: 'scoped-export', scopes: ['curio:read', 'curio:export'], artifact_scope: [other] },
    });
    expect(scopedToken.status, JSON.stringify(scopedToken.body)).toBe(201);
    const scoped = (scopedToken.body as { token: string }).token;
    const outside = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/export`, {
      method: 'POST',
      headers: { authorization: `Bearer ${scoped}` },
      body: JSON.stringify({ format: 'zip' }),
    });
    expect(outside.status).toBe(403);
    expect(outside.body).toMatchObject({ error: 'artifact_scope_violation' });
    const inside = await jsonRequest(harness.app, `/api/v1/artifacts/${other}/export`, {
      method: 'POST',
      headers: { authorization: `Bearer ${scoped}` },
      body: JSON.stringify({ format: 'zip' }),
    });
    expect(inside.status).toBe(200);
  });

  it('exports a bulk ZIP of the caller library', async () => {
    harness = await createHarness({ env: exportEnv() });
    const owner = await signIn(harness, 'export-bulk@example.com');
    await create(harness, owner, '# One\n');
    await create(harness, owner, '# Two\n');
    const response = await webRequest(harness, owner, '/api/v1/exports/bulk', {
      method: 'POST',
      body: { scope: 'mine' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/zip');
    expect(response.headers.get('content-disposition')).toContain('curio-export.zip');
    const audits = await harness.repo.listAudit({ action: 'exports.bulk' });
    expect(audits[0]?.details).toMatchObject({ scope: 'mine', artifacts: 2 });
  });

  it('refuses library-wide bulk exports for artifact-scoped sub-tokens (PHASE-2 validation item 2)', async () => {
    harness = await createHarness({ env: exportEnv() });
    const owner = await signIn(harness, 'export-bulk-scoped@example.com');
    const allowedSlug = await create(harness, owner, '# Allowed\n');
    await create(harness, owner, '# Not allowed\n');
    const scopedToken = await webRequest(harness, owner, '/api/v1/tokens', {
      method: 'POST',
      body: { name: 'scoped-bulk', scopes: ['curio:read', 'curio:export'], artifact_scope: [allowedSlug] },
    });
    expect(scopedToken.status, JSON.stringify(scopedToken.body)).toBe(201);
    const token = (scopedToken.body as { token: string }).token;

    const bulk = await agentRequest(harness, token, '/api/v1/exports/bulk', {
      method: 'POST',
      body: { scope: 'mine' },
    });
    expect(bulk.status).toBe(403);
    expect(bulk.body).toMatchObject({ error: 'artifact_scope_violation', allowed: [allowedSlug] });
    // No ZIP was produced, so no bulk export was audited.
    expect(await harness.repo.listAudit({ action: 'exports.bulk' })).toHaveLength(0);

    // The allowlisted artifact still exports one at a time.
    const single = await agentRequest(harness, token, `/api/v1/artifacts/${allowedSlug}/export`, {
      method: 'POST',
      body: { format: 'zip' },
    });
    expect(single.status).toBe(200);
  });

  it('exposes curio_export over MCP with a resource blob', async () => {
    harness = await createHarness({ env: exportEnv() });
    const owner = await signIn(harness, 'export-mcp@example.com');
    const slug = await create(harness, owner);
    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:export']);

    const init = await jsonRequest(harness.app, '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } },
      }),
    });
    const sessionId = init.headers.get('mcp-session-id') ?? '';

    // A read-only token never sees curio_export in tools/list.
    const readOnlyToken = await mintToken(harness, owner.userId, ['curio:read']);
    const readOnlyInit = await jsonRequest(harness.app, '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${readOnlyToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } },
      }),
    });
    const readOnlySession = readOnlyInit.headers.get('mcp-session-id') ?? '';
    const list = await jsonRequest(harness.app, '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${readOnlyToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': readOnlySession,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    const readOnlyTools = ((list.body as { result: { tools: { name: string }[] } }).result.tools ?? []).map(
      (tool) => tool.name,
    );
    expect(readOnlyTools).not.toContain('curio_export');
    const hiddenCall = await jsonRequest(harness.app, '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${readOnlyToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': readOnlySession,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'curio_export', arguments: { artifact: slug, format: 'docx' } },
      }),
    });
    const hiddenResult = (hiddenCall.body as { result: { isError?: boolean; structuredContent: { error: string } } })
      .result;
    expect(hiddenResult.isError).toBe(true);
    expect(hiddenResult.structuredContent.error).toBe('missing_scope');

    const call = await jsonRequest(harness.app, '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'curio_export', arguments: { artifact: slug, format: 'docx' } },
      }),
    });
    const result = (call.body as {
      result: {
        isError?: boolean;
        structuredContent: { filename: string; mime: string; bytes: number };
        content: { type: string; resource?: { blob: string } }[];
      };
    }).result;
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.filename).toBe(`${slug}-v1.docx`);
    expect(result.structuredContent.bytes).toBeGreaterThan(100);
    const resource = result.content.find((entry) => entry.type === 'resource');
    expect(resource?.resource?.blob?.slice(0, 2)).toBe('UE'); // base64 of "PK"
  });

  it('returns 504 export_timeout with the limit, observed duration, and Retry-After when the worker exceeds its wall-clock limit', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'curio-hang-'));
    const hanging = path.join(tempDir, 'hang.mjs');
    await writeFile(hanging, 'setTimeout(() => {}, 60_000);\n', 'utf8');
    harness = await createHarness({
      env: { EXPORT_WORKER_ENTRY: hanging, EXPORT_WORKER_TIMEOUT_MS: '1000' },
    });
    const owner = await signIn(harness, 'export-timeout@example.com');
    const slug = await create(harness, owner);
    const response = await exportArtifact(harness, owner, slug, 'docx');
    expect(response.status).toBe(504);
    expect(response.headers.get('retry-after')).toBe('5');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ error: 'export_timeout', format: 'docx', limit_ms: 1000, retry_after: 5 });
    expect(body.observed_ms as number).toBeGreaterThanOrEqual(1000);
    expect(body.message).toContain('EXPORT_WORKER_TIMEOUT_MS');
  });

  it('maps a worker process crash to 502 export_failed without leaking stderr to the client', async () => {
    const entry = await fakeWorker(
      [
        "process.stderr.write('Error: Page crashed\\n    at Page._onCrash (/app/node_modules/playwright-core/lib/server/page.js:231:15)\\n    at CDPSession.<anonymous> (/app/node_modules/playwright-core/lib/crPage.js:88:21)\\n');",
        'process.exit(1);',
      ].join('\n'),
    );
    const captured = capturingLogger();
    harness = await createHarness({ env: { EXPORT_WORKER_ENTRY: entry }, logger: captured.logger });
    const owner = await signIn(harness, 'export-crash@example.com');
    const slug = await create(harness, owner);
    const response = await exportArtifact(harness, owner, slug, 'pdf');
    expect(response.status).toBe(502);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ error: 'export_failed', format: 'pdf', reason: 'worker_crashed', exit: 'code 1' });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('playwright-core');
    expect(serialized).not.toContain('at Page');
    expect(serialized).not.toContain('export-crash@example.com');

    // The raw stack is logged server-side for operators, with the reason and exit code.
    const failure = captured.lines.find((line) => line.startsWith('export.failed'));
    expect(failure, captured.lines.join('\n')).toContain('worker_crashed');
    expect(failure).toContain('playwright-core');
    expect(failure).toContain('"exit_code":1');
  });

  it('maps a worker renderer_crashed result to 502 export_failed naming the memory limit', async () => {
    const entry = await fakeWorker(
      [
        'process.stdout.write(JSON.stringify({',
        '  ok: false,',
        '  job_id: job.job_id,',
        "  error: 'renderer_crashed',",
        "  message: 'Page crashed\\nCall log:\\n  - waiting for fonts to load',",
        "  details: { reason: 'renderer_crashed', memory_limit_mb: 512 },",
        '}));',
      ].join('\n'),
    );
    harness = await createHarness({ env: { EXPORT_WORKER_ENTRY: entry } });
    const owner = await signIn(harness, 'export-renderer@example.com');
    const slug = await create(harness, owner);
    const response = await exportArtifact(harness, owner, slug, 'png');
    expect(response.status).toBe(502);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      error: 'export_failed',
      format: 'png',
      reason: 'renderer_crashed',
      memory_limit_mb: 512,
    });
    expect(String(body.message)).toContain('512 MB');
    expect(String(body.message)).toContain('EXPORT_WORKER_MAX_MEMORY_MB');
    expect(JSON.stringify(body)).not.toContain('Call log');
  });

  it('maps a worker renderer_failed result to 502 export_failed with print/render wording and no Playwright logs', async () => {
    // The worker sends a raw Playwright-style message: the client must only ever see the fixed wording.
    const entry = await fakeWorker(
      [
        'process.stdout.write(JSON.stringify({',
        '  ok: false,',
        '  job_id: job.job_id,',
        "  error: 'renderer_failed',",
        "  message: 'page.pdf: Printing failed\\nCall log:\\n  - waiting for fonts to load\\n    at Page.pdf (/app/node_modules/playwright-core/lib/server/page.js:1:1)',",
        "  details: { reason: 'renderer_failed' },",
        '}));',
      ].join('\n'),
    );
    const captured = capturingLogger();
    harness = await createHarness({ env: { EXPORT_WORKER_ENTRY: entry }, logger: captured.logger });
    const owner = await signIn(harness, 'export-renderer-failed@example.com');
    const slug = await create(harness, owner);

    const pdf = await exportArtifact(harness, owner, slug, 'pdf');
    expect(pdf.status).toBe(502);
    const body = (await pdf.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ error: 'export_failed', format: 'pdf', reason: 'renderer_failed' });
    const message = String(body.message);
    expect(message).toContain('PDF export failed because Chromium could not print the document');
    expect(message).toContain('too large or complex');
    expect(message).toContain('different export format');
    // Distinct from a renderer crash: no memory-limit wording, and no raw Playwright diagnostics.
    expect(message).not.toContain('memory limit');
    expect(message).not.toContain('crashed');
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('Call log');
    expect(serialized).not.toContain('Printing failed');
    expect(serialized).not.toContain('playwright-core');
    expect(serialized).not.toContain('export-renderer-failed@example.com');

    // The worker's raw message is logged for operators only, under the renderer_failed reason.
    const failure = captured.lines.find((line) => line.startsWith('export.failed'));
    expect(failure, captured.lines.join('\n')).toContain('"reason":"renderer_failed"');
    expect(failure).toContain('"worker_error":"renderer_failed"');

    // PNG exports name rendering rather than printing.
    const png = await exportArtifact(harness, owner, slug, 'png');
    expect(png.status).toBe(502);
    const pngBody = (await png.json()) as Record<string, unknown>;
    expect(pngBody).toMatchObject({ error: 'export_failed', format: 'png', reason: 'renderer_failed' });
    expect(String(pngBody.message)).toContain('PNG export failed because Chromium could not render the document');
  });

  it('maps a worker export_timeout result to 504 with the worker-reported limit and observed duration', async () => {
    // The worker's own limit fired well before the server's 30 s wall clock, so its numbers are the truthful ones.
    const entry = await fakeWorker(
      [
        'process.stdout.write(JSON.stringify({',
        '  ok: false,',
        '  job_id: job.job_id,',
        "  error: 'export_timeout',",
        "  message: 'Export timed out after 812ms (limit 777ms, EXPORT_WORKER_TIMEOUT_MS).',",
        '  details: { limit_ms: 777, observed_ms: 812 },',
        '}));',
      ].join('\n'),
    );
    harness = await createHarness({ env: { EXPORT_WORKER_ENTRY: entry } });
    const owner = await signIn(harness, 'export-worker-timeout@example.com');
    const slug = await create(harness, owner);
    const response = await exportArtifact(harness, owner, slug, 'pdf');
    expect(response.status).toBe(504);
    expect(response.headers.get('retry-after')).toBe('5');
    expect((await response.json()) as Record<string, unknown>).toMatchObject({
      error: 'export_timeout',
      format: 'pdf',
      limit_ms: 777,
      observed_ms: 812,
      retry_after: 5,
    });
  });

  it('maps an unreadable worker result to 502 export_failed', async () => {
    const entry = await fakeWorker("process.stdout.write('not json');");
    harness = await createHarness({ env: { EXPORT_WORKER_ENTRY: entry } });
    const owner = await signIn(harness, 'export-unreadable@example.com');
    const slug = await create(harness, owner);
    const response = await exportArtifact(harness, owner, slug, 'zip');
    expect(response.status).toBe(502);
    expect((await response.json()) as Record<string, unknown>).toMatchObject({
      error: 'export_failed',
      format: 'zip',
      reason: 'unreadable_result',
    });
  });

  it('logs structured job failures to stderr only, without artifact titles or bodies', async () => {
    const job = {
      job_id: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0',
      format: 'pdf',
      artifacts: [
        {
          slug: 'secret-plan',
          title: 'Secret Rollout Title',
          type: 'text/html',
          version: 1,
          language: null,
          content: '<p>ARTIFACT_BODY_MARKER</p>',
          files: null,
        },
      ],
    };
    // A missing Chromium binary makes the PDF conversion fail inside the real worker.
    const worker = spawn(process.execPath, ['--import', 'tsx', workerEntry], {
      env: { ...process.env, CHROMIUM_PATH: '/nonexistent/chromium', EXPORT_NO_NETWORK: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    worker.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    worker.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    worker.stdin.end(JSON.stringify(job));
    await new Promise<void>((resolve) => worker.on('close', () => resolve()));

    const resultText = Buffer.concat(stdout).toString('utf8');
    expect(JSON.parse(resultText)).toMatchObject({ ok: false, job_id: job.job_id, error: 'export_failed' });
    const lines = Buffer.concat(stderr)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const failure = lines.find((line) => line.msg === 'export_job_failed');
    expect(failure).toMatchObject({
      level: 'error',
      job_id: job.job_id,
      format: 'pdf',
      error: 'export_failed',
    });
    expect(typeof failure?.duration_ms).toBe('number');
    expect(`${resultText}${JSON.stringify(lines)}`).not.toContain('Secret Rollout Title');
    expect(`${resultText}${JSON.stringify(lines)}`).not.toContain('ARTIFACT_BODY_MARKER');
  });

  it('runs exports through the filesystem queue used by the no-network worker container', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'curio-queue-'));
    child = spawn(
      process.execPath,
      ['--import', 'tsx', workerEntry, '--queue', tempDir],
      { stdio: 'ignore', env: { ...process.env, EXPORT_NO_NETWORK: '1' } },
    );
    harness = await createHarness({
      env: {
        EXPORT_WORKER_MODE: 'queue',
        EXPORT_QUEUE_DIR: tempDir,
        EXPORT_WORKER_TIMEOUT_MS: '15000',
      },
    });
    const owner = await signIn(harness, 'export-queue@example.com');
    const slug = await create(harness, owner);
    const response = await exportArtifact(harness, owner, slug, 'docx');
    expect(response.status).toBe(200);
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.subarray(0, 2).toString('utf8')).toBe('PK');

    // Verify atomic claim & cleanup leaves inbox, processing, and outbox clean.
    expect(await readdir(path.join(tempDir, 'inbox'))).toEqual([]);
    expect(await readdir(path.join(tempDir, 'processing'))).toEqual([]);
    expect(await readdir(path.join(tempDir, 'outbox'))).toEqual([]);
  }, 30_000);

  it('rejects non-UUID job_ids in queue mode without writing outside outbox', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'curio-queue-invalid-'));
    const inbox = path.join(tempDir, 'inbox');
    const outbox = path.join(tempDir, 'outbox');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(inbox, { recursive: true });
    await mkdir(outbox, { recursive: true });
    const badId = 'not-a-uuid';
    await writeFile(
      path.join(inbox, `${badId}.job.json`),
      JSON.stringify({ job_id: '../escape', format: 'zip', artifacts: [] }),
      'utf8',
    );
    const worker = spawn(
      process.execPath,
      ['--import', 'tsx', workerEntry, '--queue', tempDir],
      { stdio: 'ignore', env: { ...process.env, EXPORT_NO_NETWORK: '1', EXPORT_QUEUE_ONCE: '1' } },
    );
    await new Promise<void>((resolve) => worker.on('close', () => resolve()));
    expect(await readdir(inbox)).toEqual([]);
    expect(await readdir(outbox)).toEqual([]);
    expect(await readdir(tempDir)).not.toContain('escape.result.json');
  });

  it('enforces the 64 MiB cumulative raw input cap on exportBulk', async () => {
    harness = await createHarness({ env: exportEnv({ MAX_CONTENT_BYTES: String(20 * 1024 * 1024) }) });    const owner = await signIn(harness, 'export-bulk-cap@example.com');
    const chunk = 'A'.repeat(9 * 1024 * 1024);
    for (let i = 0; i < 8; i += 1) {
      await create(harness, owner, chunk);
    }
    // The byte cap trips from size metadata alone: no payload row is ever materialized.
    const payloadReads = vi.spyOn(harness.repo, 'findVersionsByRefs');
    const response = await webRequest(harness, owner, '/api/v1/exports/bulk', {
      method: 'POST',
      body: { scope: 'mine' },
    });
    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({
      error: 'payload_too_large',
      limit: MAX_BULK_RAW_BYTES,
    });
    expect(payloadReads).not.toHaveBeenCalled();
  }, 30_000);

  it('accumulates bulk raw bytes across version-lookup chunks and trips on the same item as a serial walk', async () => {
    harness = await createHarness({ env: exportEnv({ MAX_CONTENT_BYTES: String(2 * 1024 * 1024) }) });
    const owner = await signIn(harness, 'export-bulk-cap-chunks@example.com');
    const itemBytes = 1_200_000;
    const content = 'B'.repeat(itemBytes);
    for (let index = 0; index < 60; index += 1) await create(harness, owner, content);

    const payloadReads = vi.spyOn(harness.repo, 'findVersionsByRefs');
    const response = await webRequest(harness, owner, '/api/v1/exports/bulk', {
      method: 'POST',
      body: { scope: 'mine' },
    });
    expect(response.status).toBe(413);
    // The 56th artifact tips the cap in the second lookup chunk, so the running total spans
    // chunks instead of resetting per statement.
    const firstOverLimit = Math.floor(MAX_BULK_RAW_BYTES / itemBytes) + 1;
    expect(firstOverLimit).toBeGreaterThan(BULK_VERSION_CHUNK);
    expect(response.body).toMatchObject({
      error: 'payload_too_large',
      limit: MAX_BULK_RAW_BYTES,
      observed: firstOverLimit * itemBytes,
    });
    expect(payloadReads).not.toHaveBeenCalled();
    expect(await bulkAudits(harness)).toHaveLength(0);
  }, 30_000);

  it('fetches skewed payloads in byte-bounded groups instead of one chunk of large rows', async () => {
    const worker = await recordingWorker();
    harness = await createHarness({
      env: { EXPORT_WORKER_ENTRY: worker.entry, MAX_CONTENT_BYTES: String(10 * 1024 * 1024) },
    });
    const owner = await signIn(harness, 'export-bulk-skew@example.com');
    const itemBytes = 9 * 1024 * 1024;
    expect(itemBytes).toBeGreaterThan(MAX_BULK_PAYLOAD_READ_BYTES);
    const content = 'S'.repeat(itemBytes);
    for (let index = 0; index < 3; index += 1) await create(harness, owner, content);

    const payloadReads: number[] = [];
    const findVersions = harness.repo.findVersionsByRefs.bind(harness.repo);
    vi.spyOn(harness.repo, 'findVersionsByRefs').mockImplementation(async (refs) => {
      payloadReads.push(refs.length);
      return findVersions(refs);
    });
    const sizeReads = vi.spyOn(harness.repo, 'findVersionSizes');

    const response = await bulkExport(harness, owner, 'mine');
    expect(response.status, JSON.stringify(response.json)).toBe(200);
    // One metadata statement sizes the whole chunk; each 9 MiB row then exceeds the 8 MiB
    // read budget, so payloads arrive one at a time (~9 MiB peak, not 27 MiB at once).
    expect(sizeReads).toHaveBeenCalledTimes(1);
    expect(payloadReads).toEqual([1, 1, 1]);
    expect((await recordedJob(worker.jobDump)).artifacts).toHaveLength(3);
  }, 30_000);

  it('kills the entire detached process group on process-mode timeout', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'curio-hang-group-'));
    const grandchildPidFile = path.join(tempDir, 'grandchild.pid');
    const hanging = path.join(tempDir, 'hang-group.mjs');
    await writeFile(
      hanging,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'const gc = spawn("/bin/sh", ["-c", "trap \\"\\" TERM; sleep 30"], { stdio: "ignore" });',
        `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));`,
        'setTimeout(() => {}, 60_000);',
      ].join('\n'),
      'utf8',
    );
    harness = await createHarness({
      env: { EXPORT_WORKER_ENTRY: hanging, EXPORT_WORKER_TIMEOUT_MS: '1000' },
    });
    const owner = await signIn(harness, 'export-timeout-group@example.com');
    const slug = await create(harness, owner);
    const response = await exportArtifact(harness, owner, slug, 'docx');
    expect(response.status).toBe(504);
    expect((await response.json()) as Record<string, unknown>).toMatchObject({
      error: 'export_timeout',
      limit_ms: 1000,
    });

    const gcPid = Number((await readFile(grandchildPidFile, 'utf8')).trim());
    expect(gcPid).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(() => process.kill(gcPid, 0)).toThrow();
  });
});

describe('standalone offline HTML export and snapshot PDF/PNG (EX-2)', () => {
  it('exports a React artifact as self-contained HTML with only the referenced vendor libraries and clean assets', async () => {
    await withVendorDir(async () => {
      harness = await createHarness({ env: { ...exportEnv(), ASSETS_DIR: await freshAssetsDir() } });
      const owner = await signIn(harness, 'standalone-react@example.com');
      const created = await createArtifact(harness, owner, {
        type: 'application/vnd.curio.react',
        capabilities: ['downloads'],
        content: 'export default function App() { return <p>v1</p>; }',
      });
      const slug = created.slug;
      const clean = await uploadPng(harness, owner, slug, 'clean.png', '#3366ff');
      const pending = await uploadPng(harness, owner, slug, 'pending.png', '#aa3366');
      const failed = await uploadPng(harness, owner, slug, 'failed.png', '#66aa33');
      await harness.repo.setAssetScanState(pending.id, 'pending');
      await harness.repo.setAssetScanState(failed.id, 'failed');
      const cleanUrl = assetUrl(slug, clean.id);
      const pendingUrl = assetUrl(slug, pending.id);
      const published = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
        method: 'PUT',
        body: {
          parent_version: 1,
          content: [
            "import { Sparkles } from 'lucide-react';",
            `const clean = ${JSON.stringify(cleanUrl)};`,
            `const pending = ${JSON.stringify(pendingUrl)};`,
            'export default function App() { return <><span className="badge"><Sparkles />ok</span><img src={clean} alt="" /><img src={pending} alt="" /></>; }',
          ].join('\n'),
        },
      });
      expect(published.status, JSON.stringify(published.body)).toBe(200);

      const response = await exportArtifact(harness, owner, slug, 'html');
      expect(response.status).toBe(200);
      expectDownloadHeaders(response, `${slug}-v2.html`, 'text/html; charset=utf-8');
      const html = await response.text();
      expect(html.startsWith('<!doctype html>')).toBe(true);
      expect(html).toContain(`<!-- Curio standalone export: ${slug} v2 -->`);
      expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${STANDALONE_HTML_CSP}">`);
      expect(html).not.toContain('https://');

      // Import map: the compiled module plus exactly the vendored libraries it imports.
      const imports = importMapOf(html);
      expect(Object.keys(imports).sort()).toEqual([
        STANDALONE_APP_SPECIFIER,
        'lucide-react',
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
      ]);
      const entry = (specifier: string): string => {
        expect(imports, `import map has ${specifier}`).toHaveProperty(specifier);
        return imports[specifier] ?? '';
      };
      expect(decodeJsDataUrl(entry('react'))).toBe('/* vendor react-stack */');
      // Every React specifier shares one module instance, exactly like the live sandbox shell.
      expect(new Set(['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'].map(entry)).size).toBe(1);
      expect(decodeJsDataUrl(entry('lucide-react'))).toBe('/* vendor lucide-react */');
      expect(decodeJsDataUrl(entry(STANDALONE_APP_SPECIFIER))).toContain('from "lucide-react"');
      expect(html).toContain('/* vendor tailwind */');
      expect(html).toContain('globalThis.__curioReact = __reactNs;');
      for (const unreferenced of ['mermaid', 'xyflow css', 'vendor clsx']) {
        expect(html).not.toContain(unreferenced);
      }
      // Inert offline bridge: declared capabilities exist but reject instead of reaching a server.
      expect(html).toContain('window.curio.download is not available in a standalone offline export.');
      expect(html).not.toContain('api.storage');

      // Clean assets are inlined, including inside the compiled module; non-clean ones never are.
      const app = decodeJsDataUrl(entry(STANDALONE_APP_SPECIFIER));
      expect(app).toContain(`data:image/png;base64,${clean.base64}`);
      expect(app).not.toContain(cleanUrl);
      expect(app).toContain(pendingUrl);
      expect(html).not.toContain(`data:image/png;base64,${pending.base64}`);
      expect(html).not.toContain(`data:image/png;base64,${failed.base64}`);

      // Deterministic: the same version exports byte-identical markup.
      const again = await exportArtifact(harness, owner, slug, 'html');
      expect(Buffer.from(await again.arrayBuffer()).equals(Buffer.from(html, 'utf8'))).toBe(true);

      const audits = await harness.repo.listAudit({ action: 'artifact.exported', artifactId: created.id });
      expect(audits.map((entry) => entry.details?.format)).toContain('html');
      expect(audits.find((entry) => entry.details?.format === 'html')?.details).toMatchObject({
        version: 2,
        public_link: false,
      });
    });
  });

  it('inlines bundle CSS, scripts, vendor import maps and clean assets for HTML artifacts', async () => {
    await withVendorDir(async () => {
      harness = await createHarness({ env: { ...exportEnv(), ASSETS_DIR: await freshAssetsDir() } });
      const owner = await signIn(harness, 'standalone-html@example.com');
      const created = await createArtifact(harness, owner, { type: 'text/html', content: '<p>v1</p>' });
      const slug = created.slug;
      const clean = await uploadPng(harness, owner, slug, 'clean.png', '#3366ff');
      const pending = await uploadPng(harness, owner, slug, 'pending.png', '#aa3366');
      await harness.repo.setAssetScanState(pending.id, 'pending');
      const appJs = "document.body.dataset.app = 'ran';";
      const published = await webRequest(harness, owner, `/api/v1/artifacts/${slug}`, {
        method: 'PUT',
        body: {
          parent_version: 1,
          files: {
            'index.html': [
              '<!doctype html><html><head><title>Bundle</title>',
              '<link rel="stylesheet" href="./styles.css">',
              '<script type="importmap">{"imports":{"clsx":"/vendor/clsx.js"}}</script>',
              `</head><body><p class="styled">hi</p><img src="${assetUrl(slug, clean.id)}" alt="clean">`,
              `<img src="${assetUrl(slug, pending.id)}" alt="pending"><script src="./app.js"></script></body></html>`,
            ].join(''),
            'styles.css': '.styled { color: #123456; }',
            'app.js': appJs,
          },
        },
      });
      expect(published.status, JSON.stringify(published.body)).toBe(200);

      const response = await exportArtifact(harness, owner, slug, 'html');
      expect(response.status).toBe(200);
      expectDownloadHeaders(response, `${slug}-v2.html`, 'text/html; charset=utf-8');
      const html = await response.text();
      expect(html.startsWith('<!doctype html>')).toBe(true);
      expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${STANDALONE_HTML_CSP}">`);
      // Bundle stylesheets become inline <style>, bundle scripts load from data: URLs.
      expect(html).toContain('<style>.styled { color: #123456; }</style>');
      expect(html).not.toContain('./styles.css');
      expect(html).not.toContain('./app.js');
      expect(html).toContain(`<script src="${JS_DATA_URL}${Buffer.from(appJs).toString('base64')}"></script>`);
      // A user import map pointing at /vendor/* is rewritten to embedded modules; nothing vendor-ish remains.
      expect(importMapOf(html)).toEqual({ clsx: `${JS_DATA_URL}${Buffer.from('/* vendor clsx */').toString('base64')}` });
      expect(html).not.toContain('/vendor/');
      expect(html).toContain('/* vendor tailwind */');
      // Clean assets resolve offline; a pending asset is never inlined.
      expect(html).toContain(`src="data:image/png;base64,${clean.base64}" alt="clean"`);
      expect(html).toContain(`src="${assetUrl(slug, pending.id)}" alt="pending"`);
      expect(html).not.toContain(`data:image/png;base64,${pending.base64}`);
    });
  });

  it('exposes curio_export html and pdf options over MCP with REST parity', async () => {
    await withVendorDir(async () => {
      harness = await createHarness({ env: { ...exportEnv(), ASSETS_DIR: await freshAssetsDir() } });
      const owner = await signIn(harness, 'standalone-mcp@example.com');
      const slug = await create(harness, owner, '# Offline\n\n**bold**\n');
      const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:export']);
      const sessionId = await openMcpSession(harness, token);

      const list = await jsonRequest(harness.app, '/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'mcp-session-id': sessionId, ...MCP_HEADERS },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      const tool = ((list.body as { result: { tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] } }).result.tools).find(
        (entry) => entry.name === 'curio_export',
      );
      expect(tool?.inputSchema).toMatchObject({
        type: 'object',
        required: ['artifact', 'format'],
        properties: {
          format: { type: 'string', enum: expect.arrayContaining(['pdf', 'png', 'html', 'raw']) },
          pdf: {
            type: 'object',
            additionalProperties: false,
            properties: {
              layout: { type: 'string', enum: ['auto', 'continuous', 'paginated'] },
              page_size: { type: 'string', enum: ['A4', 'Letter'] },
              orientation: { type: 'string', enum: ['portrait', 'landscape'] },
              media: { type: 'string', enum: ['auto', 'screen', 'print'] },
            },
          },
        },
      });
      // The rasterization geometry text agents rely on survives the new options.
      expect(tool?.description).toContain('1280x800');
      expect(tool?.description).toContain('SVG');
      expect(tool?.description).toContain('native size');
      expect(tool?.description).toContain('html');

      const exported = await callExport(harness, token, sessionId, { artifact: slug, format: 'html' });
      expect(exported.isError, JSON.stringify(exported.data)).toBe(false);
      expect(exported.data).toMatchObject({
        slug,
        filename: `${slug}-v1.html`,
        mime: 'text/html; charset=utf-8',
        format: 'html',
        version: 1,
      });
      expect(exported.data.bytes as number).toBeGreaterThan(500);
      const html = Buffer.from(exported.blob ?? '', 'base64').toString('utf8');
      expect(html.startsWith('<!doctype html>')).toBe(true);
      expect(html).toContain(STANDALONE_HTML_CSP);
      expect(html).toContain('<strong>bold</strong>');

      // REST returns the identical document for the same version.
      const rest = await exportArtifact(harness, owner, slug, 'html');
      expect(rest.status).toBe(200);
      expectDownloadHeaders(rest, `${slug}-v1.html`, 'text/html; charset=utf-8');
      expect(await rest.text()).toBe(html);
    });
  });

  it('rejects headless pdf/png for React artifacts without a rendered_html snapshot and points at html or the web viewer', async () => {
    harness = await createHarness({ env: exportEnv() });
    const owner = await signIn(harness, 'standalone-react-headless@example.com');
    const created = await createArtifact(harness, owner, {
      type: 'application/vnd.curio.react',
      content: 'export default function App() { return <p>react</p>; }',
    });
    const slug = created.slug;

    for (const format of ['pdf', 'png']) {
      const response = await exportArtifact(harness, owner, slug, format);
      expect(response.status).toBe(400);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ error: 'invalid_request', format, alternatives: ['html'] });
      expect(String(body.message)).toContain('JavaScript disabled');
      expect(String(body.message)).toContain('format "html"');
      expect(String(body.message)).toContain('web viewer');
    }

    const token = await mintToken(harness, owner.userId, ['curio:read', 'curio:export']);
    const sessionId = await openMcpSession(harness, token);
    const denied = await callExport(harness, token, sessionId, { artifact: slug, format: 'pdf' });
    expect(denied.isError).toBe(true);
    expect(denied.data).toMatchObject({ error: 'invalid_request', alternatives: ['html'] });
    expect(String(denied.data.message)).toContain('format "html"');

    // Nothing reached the worker, so nothing was audited as exported.
    expect(await harness.repo.listAudit({ action: 'artifact.exported', artifactId: created.id })).toHaveLength(0);
    // The standalone HTML export remains available for the same artifact.
    const h = harness;
    await withVendorDir(async () => {
      const html = await exportArtifact(h, owner, slug, 'html');
      expect(html.status).toBe(200);
      expectDownloadHeaders(html, `${slug}-v1.html`, 'text/html; charset=utf-8');
    });
  });

  it('sanitizes rendered_html, forwards pdf options and clean assets to the worker, and audits the snapshot', async () => {
    // A stand-in worker that records the exact job it received and returns a fixed result.
    tempDir = await mkdtemp(path.join(tmpdir(), 'curio-snapshot-worker-'));
    const jobDump = path.join(tempDir, 'job.json');
    const entry = path.join(tempDir, 'worker.mjs');
    await writeFile(
      entry,
      [
        "let input = '';",
        'for await (const chunk of process.stdin) input += chunk;',
        'const job = JSON.parse(input);',
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(jobDump)}, JSON.stringify(job));`,
        'process.stdout.write(JSON.stringify({',
        '  ok: true,',
        '  job_id: job.job_id,',
        "  filename: job.artifacts[0].slug + '-v' + job.artifacts[0].version + '.' + job.format,",
        "  mime: 'application/octet-stream',",
        "  data_base64: Buffer.from('RESULT').toString('base64')",
        '}));',
        '',
      ].join('\n'),
      'utf8',
    );
    harness = await createHarness({ env: { EXPORT_WORKER_ENTRY: entry, ASSETS_DIR: await freshAssetsDir() } });
    const owner = await signIn(harness, 'export-snapshot@example.com');
    const created = await createArtifact(harness, owner, { content: '# Snapshot\n' });
    const slug = created.slug;
    const clean = await uploadPng(harness, owner, slug, 'clean.png', '#3366ff');
    const pending = await uploadPng(harness, owner, slug, 'pending.png', '#aa3366');
    await harness.repo.setAssetScanState(pending.id, 'pending');
    const snapshot = [
      '<!doctype html><html><head><style>p { color: red }</style></head>',
      '<body onload="alert(1)"><p>snapshot</p><script>alert(2)</script><iframe src="x"></iframe>',
      `<img src="${assetUrl(slug, clean.id)}" alt="clean"></body></html>`,
    ].join('');
    const pdf = { layout: 'paginated', page_size: 'A4', orientation: 'landscape', media: 'screen' } as const;

    const response = await harness.app.fetch(
      new Request(`http://localhost:3000/api/v1/artifacts/${slug}/export`, {
        method: 'POST',
        headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
        body: JSON.stringify({ format: 'pdf', rendered_html: snapshot, pdf }),
      }),
    );
    expect(response.status, await response.text()).toBe(200);
    expectDownloadHeaders(response, `${slug}-v1.pdf`, 'application/octet-stream');
    const job = JSON.parse(await readFile(jobDump, 'utf8')) as {
      format: string;
      options?: { pdf?: unknown };
      artifacts: { rendered_html?: string; assets?: Record<string, { mime: string; data_base64: string }> }[];
    };
    expect(job.format).toBe('pdf');
    expect(job.options).toEqual({ pdf });
    // Executable markup never reaches the worker; the rest of the DOM is untouched.
    expect(job.artifacts[0]?.rendered_html).not.toMatch(/<script|onload=|<iframe/i);
    expect(job.artifacts[0]?.rendered_html).toContain('<style>p { color: red }</style>');
    expect(job.artifacts[0]?.rendered_html).toContain('<p>snapshot</p>');
    // Only clean assets travel with the job.
    expect(job.artifacts[0]?.assets).toEqual({ [clean.id]: { mime: 'image/png', data_base64: clean.base64 } });

    const audits = await harness.repo.listAudit({ action: 'artifact.exported', artifactId: created.id });
    expect(audits[0]?.details).toMatchObject({ format: 'pdf', snapshot: true, assets: 1, pdf });

    // PNG accepts a snapshot with partial options; absent options are simply not forwarded.
    const png = await harness.app.fetch(
      new Request(`http://localhost:3000/api/v1/artifacts/${slug}/export`, {
        method: 'POST',
        headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
        body: JSON.stringify({ format: 'png', rendered_html: snapshot, pdf: { media: 'print' } }),
      }),
    );
    expect(png.status).toBe(200);
    const pngJob = JSON.parse(await readFile(jobDump, 'utf8')) as { format: string; options?: { pdf?: unknown }; artifacts: { rendered_html?: string }[] };
    expect(pngJob.format).toBe('png');
    expect(pngJob.options).toEqual({ pdf: { media: 'print' } });
    expect(pngJob.artifacts[0]?.rendered_html).not.toContain('<script');

    // A Markdown document still exports headlessly (no snapshot needed) with its clean assets.
    const plain = await exportArtifact(harness, owner, slug, 'pdf');
    expect(plain.status).toBe(200);
    const plainJob = JSON.parse(await readFile(jobDump, 'utf8')) as { options?: unknown; artifacts: { rendered_html?: string; assets?: Record<string, unknown> }[] };
    expect(plainJob.options).toBeUndefined();
    expect(plainJob.artifacts[0]?.rendered_html).toBeUndefined();
    expect(Object.keys(plainJob.artifacts[0]?.assets ?? {})).toEqual([clean.id]);

    // Invalid layout options are refused before the worker runs.
    for (const pdfOptions of [{ page_size: 'A3' }, { layout: 'continuous', extra: true }]) {
      const invalid = await harness.app.fetch(
        new Request(`http://localhost:3000/api/v1/artifacts/${slug}/export`, {
          method: 'POST',
          headers: { cookie: `curio_session=${owner.cookie}`, origin: harness.config.baseUrl },
          body: JSON.stringify({ format: 'pdf', pdf: pdfOptions }),
        }),
      );
      expect(invalid.status).toBe(400);
      expect(((await invalid.json()) as { error: string }).error).toBe('invalid_request');
    }
    const invalidMcp = await mintToken(harness, owner.userId, ['curio:read', 'curio:export']);
    const rejected = await callExport(harness, invalidMcp, await openMcpSession(harness, invalidMcp), {
      artifact: slug,
      format: 'pdf',
      pdf: { orientation: 'sideways' },
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.data.error).toBe('validation_error');
  });

  it('gates standalone HTML behind the downloads capability for public links and skips unreadable or oversized assets', async () => {
    harness = await createHarness({
      env: { ...exportEnv(), POLICY_PUBLIC_LINKS: 'true', ASSETS_DIR: await freshAssetsDir() },
    });
    const owner = await signIn(harness, 'export-html-public@example.com');
    const plain = await create(harness, owner, '# Private\n');
    await webRequest(harness, owner, `/api/v1/artifacts/${plain}/public`, { method: 'POST', body: { public: true } });
    const denied = await jsonRequest(harness.app, `/api/v1/artifacts/${plain}/export`, {
      method: 'POST',
      body: JSON.stringify({ format: 'html' }),
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: 'downloads_required' });

    const shared = await createArtifact(harness, owner, { content: '# Public\n', capabilities: ['downloads'] });
    const slug = shared.slug;
    const clean = await uploadPng(harness, owner, slug, 'clean.png', '#3366ff');
    await webRequest(harness, owner, `/api/v1/artifacts/${slug}/public`, { method: 'POST', body: { public: true } });
    const allowed = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/export`, {
      method: 'POST',
      body: JSON.stringify({ format: 'html' }),
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('content-disposition')).toBe(`attachment; filename="${slug}-v1.html"`);
    expect(allowed.text).toContain(`<!-- Curio standalone export: ${slug} v1 -->`);
    const publicAudit = (await harness.repo.listAudit({ action: 'artifact.exported', artifactId: shared.id })).find(
      (entry) => entry.details?.format === 'html',
    );
    expect(publicAudit).toMatchObject({ actorType: 'anonymous' });
    expect(publicAudit?.details).toMatchObject({ public_link: true });

    // A clean row whose blob vanished from the store is skipped rather than failing the export.
    await harness.repo.setAssetScanState(clean.id, 'pending');
    const pending = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/export`, {
      method: 'POST',
      body: JSON.stringify({ format: 'html' }),
    });
    expect(pending.status).toBe(200);
    expect(pending.text).not.toContain(clean.base64);
    await harness.repo.setAssetScanState(clean.id, 'clean');
    await rm(path.join(assetsTempDir, clean.sha256.slice(0, 2), clean.sha256), { force: true });
    const missing = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/export`, {
      method: 'POST',
      body: JSON.stringify({ format: 'html' }),
    });
    expect(missing.status).toBe(200);

    // Oversized rows are excluded by their recorded size without reading the blob.
    await harness.repo.insertAsset({
      id: 'b1e2c3d4-0000-4000-8000-000000000001',
      artifactId: shared.id,
      sha256: 'f'.repeat(64),
      mime: 'image/png',
      bytes: MAX_EXPORT_ASSET_BYTES + 1,
      filename: 'huge.png',
      scanState: 'clean',
      createdBy: owner.userId,
      createdAt: Date.now(),
    });
    const oversized = await jsonRequest(harness.app, `/api/v1/artifacts/${slug}/export`, {
      method: 'POST',
      body: JSON.stringify({ format: 'html' }),
    });
    expect(oversized.status).toBe(200);
  });

  it('fails with an actionable error when the vendor bundle lacks a library the export needs', async () => {
    const entry = await fakeWorker("process.stdout.write(JSON.stringify({ ok: true, job_id: job.job_id, filename: 'x', mime: 'application/octet-stream', data_base64: '' }));");
    harness = await createHarness({ env: { EXPORT_WORKER_ENTRY: entry, ASSETS_DIR: await freshAssetsDir() } });
    const owner = await signIn(harness, 'export-vendor-missing@example.com');
    const created = await createArtifact(harness, owner, {
      type: 'application/vnd.curio.react',
      content: "import { ArrowRight } from 'lucide-react';\nexport default function App() { return <ArrowRight />; }",
    });
    vendorTempDir = await mkdtemp(path.join(tmpdir(), 'curio-export-vendor-empty-'));
    await writeFile(path.join(vendorTempDir, 'react-stack.js'), '/* react only */', 'utf8');
    await writeFile(path.join(vendorTempDir, 'tailwind-browser.js'), '/* tailwind */', 'utf8');
    const previous = process.env.VENDOR_DIR;
    process.env.VENDOR_DIR = vendorTempDir;
    try {
      const response = await exportArtifact(harness, owner, created.slug, 'html');
      expect(response.status).toBe(503);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ error: 'vendor_unavailable', file: 'lucide-react.js' });
      expect(String(body.message)).toContain('VENDOR_DIR');
      expect(String(body.message)).toContain('pnpm build:vendor');
      expect(await harness.repo.listAudit({ action: 'artifact.exported', artifactId: created.id })).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.VENDOR_DIR;
      else process.env.VENDOR_DIR = previous;
    }
  });

  it('answers curio:capture-snapshot over the MessageChannel port with a static DOM snapshot', () => {
    const bootstrap = buildCurioBootstrap(['downloads']);
    // The handler is wired into the same port that carries capability calls, before the
    // request/reply matching so a capture request id never collides with a pending call.
    expect(bootstrap).toContain('if (payload.type === "curio:capture-snapshot" && typeof payload.request_id === "string") {');
    expect(bootstrap.indexOf('curio:capture-snapshot')).toBeLessThan(bootstrap.indexOf('if (!payload.request_id) return;'));
    expect(bootstrap).toContain('captureSnapshot(payload.request_id)');
    expect(bootstrap).toContain('type: "curio:snapshot-result"');
    expect(bootstrap).toContain('document.fonts.ready');
    expect(bootstrap).toContain('setTimeout(resolve, 500)');
    // Active CSS rules are collected into one marked <style>; canvases become PNG <img>s.
    expect(bootstrap).toContain('data-curio-snapshot-styles');
    expect(bootstrap).toContain('sheet.cssRules');
    expect(bootstrap).toContain('owner.textContent');
    expect(bootstrap).toContain('liveCanvas.toDataURL("image/png")');
    // Live form state is mirrored onto the clone, executable and network-bound markup is dropped.
    for (const fragment of [
      'cloneField.setAttribute("value", liveField.value)',
      'cloneField.textContent = liveField.value',
      'cloneField.options[o].setAttribute("selected", "")',
      '"script, noscript, iframe, object, embed"',
      'rel === "modulepreload" || rel === "stylesheet"',
      '/^on/i.test(attributes[n].name)',
    ]) {
      expect(bootstrap).toContain(fragment);
    }
    expect(bootstrap).toContain('html: "<!doctype html>" + clone.outerHTML');
    expect(bootstrap).toContain('width: Math.max(document.documentElement.scrollWidth, window.innerWidth)');
    // The import map is the shared contract, not a server-side copy.
    expect(VENDOR_IMPORT_MAP.react).toBe('/vendor/react-stack.js');
  });
});

/* -------------------------- Bulk export pagination -------------------------- */

interface BulkResponse {
  status: number;
  headers: Headers;
  bytes: Buffer;
  /** Parsed JSON body for a refused request; `null` when the body is the ZIP. */
  json: Record<string, unknown> | null;
}

async function bulkExport(h: Harness, session: Session, scope: 'mine' | 'shared'): Promise<BulkResponse> {
  const response = await h.app.fetch(
    new Request('http://localhost:3000/api/v1/exports/bulk', {
      method: 'POST',
      headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ scope }),
    }),
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  const json = (response.headers.get('content-type') ?? '').includes('application/json')
    ? (JSON.parse(bytes.toString('utf8')) as Record<string, unknown>)
    : null;
  return { status: response.status, headers: response.headers, bytes, json };
}

/** File entries of a ZIP (directory records excluded), sorted by path. */
async function zipFileEntries(bytes: Buffer): Promise<string[]> {
  const zip = await JSZip.loadAsync(bytes);
  return Object.entries(zip.files)
    .filter(([, entry]) => !entry.dir)
    .map(([name]) => name)
    .sort();
}

/** A stand-in worker that records the job it received and answers with a valid (empty) ZIP. */
async function recordingWorker(): Promise<{ entry: string; jobDump: string; zipBytes: number }> {
  bulkTempDir = await mkdtemp(path.join(tmpdir(), 'curio-bulk-worker-'));
  const jobDump = path.join(bulkTempDir, 'job.json');
  const entry = path.join(bulkTempDir, 'worker.mjs');
  const emptyZip = await new JSZip().generateAsync({ type: 'nodebuffer' });
  await writeFile(
    entry,
    [
      "let input = '';",
      'for await (const chunk of process.stdin) input += chunk;',
      'const job = JSON.parse(input);',
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(jobDump)}, JSON.stringify(job));`,
      'process.stdout.write(JSON.stringify({',
      '  ok: true,',
      '  job_id: job.job_id,',
      "  filename: 'curio-export.zip',",
      "  mime: 'application/zip',",
      `  data_base64: ${JSON.stringify(emptyZip.toString('base64'))}`,
      '}));',
      '',
    ].join('\n'),
    'utf8',
  );
  return { entry, jobDump, zipBytes: emptyZip.byteLength };
}

interface BulkJob {
  format: string;
  options?: { bulk?: boolean };
  artifacts: { slug: string; version: number }[];
}

async function recordedJob(jobDump: string): Promise<BulkJob> {
  return JSON.parse(await readFile(jobDump, 'utf8')) as BulkJob;
}

let seedClock = 0;

/**
 * Insert an owned Markdown artifact straight into the repository so the large fixtures below
 * stay fast. Rising timestamps give the listing (ordered by `updated_at`) a deterministic order.
 */
async function seedMarkdown(h: Harness, ownerId: string, slug: string, folderId: string | null = null): Promise<string> {
  const id = crypto.randomUUID();
  const title = `Bulk doc ${slug}`;
  const content = `# ${title}\n\nBody.\n`;
  const createdAt = Date.now() + (seedClock += 1);
  await h.repo.insertArtifact({ id, slug, ownerId, type: 'text/markdown', title, capabilities: [], createdAt });
  await h.repo.insertVersion({
    id: crypto.randomUUID(),
    artifactId: id,
    version: 1,
    title,
    type: 'text/markdown',
    content,
    contentSha256: '0'.repeat(64),
    byteSize: Buffer.byteLength(content),
    capabilities: [],
    createdBy: ownerId,
    createdVia: 'web',
    createdAt,
  });
  if (folderId) await h.repo.setArtifactFolder(id, folderId, createdAt);
  return id;
}

/** Every `exports.bulk` audit row, newest first. */
async function bulkAudits(h: Harness): Promise<ReturnType<Harness['repo']['listAudit']>> {
  return h.repo.listAudit({ action: 'exports.bulk' });
}

describe('bulk export pagination and limits (EX-2)', () => {
  it('exports every owned artifact across listing pages, up to the 200-artifact ceiling', async () => {
    harness = await createHarness({ env: exportEnv() });
    const owner = await signIn(harness, 'export-bulk-pages@example.com');
    const slugs: string[] = [];
    const slugAt = (index: number): string => `bulk-page-${String(index + 1).padStart(3, '0')}`;

    // 0: an empty scope is an invalid request, not an empty archive.
    const empty = await bulkExport(harness, owner, 'mine');
    expect(empty.status).toBe(400);
    expect(empty.json).toMatchObject({ error: 'invalid_request' });
    expect(await bulkAudits(harness)).toHaveLength(0);

    // Each size adds just the artifacts missing from the previous one; 100 is one listing page.
    const sizes = [1, 99, 100, 101, 199, 200];
    let seeded = 0;
    let successfulExports = 0;
    for (const total of sizes) {
      while (slugs.length < total) slugs.push(slugAt(slugs.length));
      for (const slug of slugs.slice(seeded)) await seedMarkdown(harness, owner.userId, slug);
      seeded = slugs.length;

      const response = await bulkExport(harness, owner, 'mine');
      expect(response.status, `${total} artifacts`).toBe(200);
      expect(response.headers.get('content-disposition')).toBe('attachment; filename="curio-export.zip"');
      // One entry per artifact, none missing and none twice, each holding that artifact's content.
      const entries = await zipFileEntries(response.bytes);
      expect(entries, `${total} artifacts`).toEqual(slugs.map((slug) => `curio-export/${slug}/v1/content.md`).sort());
      const zip = await JSZip.loadAsync(response.bytes);
      for (const slug of slugs) {
        expect(await zip.file(`curio-export/${slug}/v1/content.md`)?.async('string')).toBe(`# Bulk doc ${slug}\n\nBody.\n`);
      }
      // The audit row names exactly what the archive holds.
      successfulExports += 1;
      const audits = await bulkAudits(harness);
      expect(audits).toHaveLength(successfulExports);
      expect(audits[0]?.details).toMatchObject({ scope: 'mine', artifacts: total });
      expect(entries).toHaveLength(Number(audits[0]?.details?.artifacts));
    }

    // 201: refused before any worker job, naming the limit and the observed count. No truncated ZIP.
    slugs.push(slugAt(200));
    await seedMarkdown(harness, owner.userId, slugs[200]!);
    // A listing row without its pinned version must not inflate the observed count.
    const missing = await seedMarkdown(harness, owner.userId, 'bulk-pruned-while-counting');
    expect(await harness.repo.deleteVersion(missing, 1)).toBe(true);
    const refused = await bulkExport(harness, owner, 'mine');
    expect(refused.status).toBe(413);
    expect(refused.headers.get('content-type')).toContain('application/json');
    expect(refused.json).toMatchObject({
      error: 'payload_too_large',
      limit: MAX_BULK_ARTIFACTS,
      observed: 201,
    });
    expect(String(refused.json?.message)).toContain(`${MAX_BULK_ARTIFACTS} artifacts`);
    expect(String(refused.json?.message)).toContain('201');
    expect(await bulkAudits(harness)).toHaveLength(successfulExports);
  });

  it('includes direct, group, and folder-shared artifacts the caller can download and skips the rest silently', async () => {
    harness = await createHarness({ env: exportEnv() });
    const h = harness;
    const owner = await signIn(h, 'bulk-share-owner@example.com');
    const reader = await signIn(h, 'bulk-share-reader@example.com');
    const outsider = await signIn(h, 'bulk-share-outsider@example.com');

    const groupOf = async (name: string, memberIds: string[]): Promise<string> => {
      const id = crypto.randomUUID();
      await h.repo.insertGroup({
        id,
        name,
        externalId: null,
        source: 'local',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      for (const userId of memberIds) await h.repo.addGroupMember({ groupId: id, userId, addedAt: Date.now() });
      return id;
    };
    const grantGroup = async (artifactId: string, groupId: string, role: string): Promise<void> => {
      await h.repo.upsertGrant({
        id: crypto.randomUUID(),
        artifactId,
        folderId: null,
        principalKind: 'group',
        principal: groupId,
        role,
        status: 'active',
        invitedBy: null,
        invitedAt: Date.now(),
        acceptedAt: Date.now(),
        expiresAt: null,
      });
    };
    /** A folder owned by the owner, optionally shared with the reader through a folder grant. */
    const folderOf = async (name: string, role: string | null): Promise<string> => {
      const id = crypto.randomUUID();
      await h.repo.insertFolder({ id, name, parentId: null, ownerId: owner.userId, createdAt: Date.now() });
      if (role) {
        await h.repo.upsertFolderGrant({
          id: crypto.randomUUID(),
          folderId: id,
          principalKind: 'email',
          principal: reader.email,
          role,
          status: 'active',
          invitedBy: owner.userId,
          invitedAt: Date.now(),
          expiresAt: null,
        });
      }
      return id;
    };

    const editorsGroup = await groupOf('bulk-editors', [reader.userId]);
    const viewersGroup = await groupOf('bulk-viewers', [reader.userId]);
    const othersGroup = await groupOf('bulk-others', [outsider.userId]);
    const editorFolder = await folderOf('bulk-editable', 'editor');
    const viewerFolder = await folderOf('bulk-readable', 'viewer');
    const privateFolder = await folderOf('bulk-private', null);

    /**
     * Seed an artifact owned by the owner and file its slug under the outcome the reader's
     * export must produce. `setup` applies the share after the artifact row exists.
     */
    const included: string[] = [];
    const withheld: string[] = [];
    const share = async (
      slug: string,
      downloadable: boolean,
      folderId: string | null = null,
      setup: (artifactId: string) => Promise<void> = async () => undefined,
    ): Promise<void> => {
      await setup(await seedMarkdown(h, owner.userId, slug, folderId));
      (downloadable ? included : withheld).push(slug);
    };

    // Direct grants: contributor and above can download; a viewer cannot.
    await share('share-direct-contributor', true, null, (id) => grant(h, id, reader.email, 'contributor'));
    await share('share-direct-editor', true, null, (id) => grant(h, id, reader.email, 'editor'));
    await share('share-direct-viewer', false, null, (id) => grant(h, id, reader.email, 'viewer'));
    // Group grants count for members only.
    await share('share-group-editor', true, null, (id) => grantGroup(id, editorsGroup, 'editor'));
    await share('share-group-viewer', false, null, (id) => grantGroup(id, viewersGroup, 'viewer'));
    await share('share-group-outsider', false, null, (id) => grantGroup(id, othersGroup, 'editor'));
    // Folder grants are inherited by every artifact in the folder; the strongest role wins.
    await share('share-folder-editor', true, editorFolder);
    await share('share-folder-viewer', false, viewerFolder);
    await share(
      'share-folder-editor-direct-viewer',
      true,
      editorFolder,
      (id) => grant(h, id, reader.email, 'viewer'),
    );
    await share('share-folder-private', false, privateFolder);
    // Never shared with the reader at all.
    withheld.push('share-stranger');
    await seedMarkdown(h, outsider.userId, 'share-stranger');

    const response = await bulkExport(harness, reader, 'shared');
    expect(response.status, JSON.stringify(response.json)).toBe(200);
    // The archive holds exactly the downloadable shared artifacts, each once.
    const entries = await zipFileEntries(response.bytes);
    expect(entries).toEqual(included.map((slug) => `curio-export/${slug}/v1/content.md`).sort());
    expect(entries).toHaveLength(included.length);
    const audits = await bulkAudits(harness);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ scope: 'shared', artifacts: included.length });
    expect(entries).toHaveLength(Number(audits[0]?.details?.artifacts));

    // Non-disclosure: nothing the reader cannot download appears in the archive or its audit row.
    const exposed = `${entries.join('\n')}${JSON.stringify(audits[0]?.details)}`;
    for (const slug of withheld) expect(exposed, slug).not.toContain(slug);
  });

  it('never counts or names non-downloadable shared artifacts when refusing an oversized export', async () => {
    const worker = await recordingWorker();
    harness = await createHarness({ env: { EXPORT_WORKER_ENTRY: worker.entry } });
    const owner = await signIn(harness, 'bulk-share-cap-owner@example.com');
    const reader = await signIn(harness, 'bulk-share-cap-reader@example.com');
    const outsider = await signIn(harness, 'bulk-share-cap-outsider@example.com');

    const downloadable: string[] = [];
    for (let index = 0; index < MAX_BULK_ARTIFACTS; index += 1) {
      const slug = `bulk-cap-ok-${index}`;
      await grant(harness, await seedMarkdown(harness, owner.userId, slug), reader.email, 'contributor');
      downloadable.push(slug);
    }
    // Shared with the reader, but view-only: they are neither exported nor counted toward the ceiling.
    const viewOnly: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const slug = `bulk-cap-viewer-${index}`;
      await grant(harness, await seedMarkdown(harness, owner.userId, slug), reader.email, 'viewer');
      viewOnly.push(slug);
    }
    // Never shared with the reader at all.
    await seedMarkdown(harness, outsider.userId, 'bulk-cap-stranger');

    // 200 downloadable artifacts export, although the reader can see 203 shared ones.
    const allowed = await bulkExport(harness, reader, 'shared');
    expect(allowed.status, JSON.stringify(allowed.json)).toBe(200);
    expect((await recordedJob(worker.jobDump)).artifacts).toHaveLength(MAX_BULK_ARTIFACTS);

    // The 201st downloadable artifact tips the scope over the ceiling.
    await grant(
      harness,
      await seedMarkdown(harness, owner.userId, 'bulk-cap-ok-200'),
      reader.email,
      'contributor',
    );
    // The refusal is decided from sizes and counts alone: no payload is ever fetched for it.
    const payloadReads = vi.spyOn(harness.repo, 'findVersionsByRefs');
    const refused = await bulkExport(harness, reader, 'shared');
    expect(refused.status).toBe(413);
    expect(refused.json).toMatchObject({
      error: 'payload_too_large',
      limit: MAX_BULK_ARTIFACTS,
      observed: MAX_BULK_ARTIFACTS + 1,
    });
    expect(payloadReads).not.toHaveBeenCalled();

    // Non-disclosure: the refusal names neither the downloadable nor the withheld artifacts.
    const serialized = JSON.stringify(refused.json);
    for (const slug of [...downloadable, ...viewOnly, 'bulk-cap-stranger']) expect(serialized, slug).not.toContain(slug);
    expect(serialized).not.toContain('Bulk doc');
    expect(serialized).not.toContain(owner.email);
    expect(serialized).not.toContain(outsider.email);
    // The refused export produced no archive and no audit row.
    expect(await bulkAudits(harness)).toHaveLength(1);
  });

  it('keeps unseen edits in the real ZIP and enforces the ceiling when later rows become newest', async () => {
    harness = await createHarness({ env: exportEnv() });
    const h = harness;
    const owner = await signIn(h, 'moving-page@example.com');
    const ids = new Map<string, string>();
    const list = h.repo.listArtifacts.bind(h.repo);
    let moved = 0;
    vi.spyOn(h.repo, 'listArtifacts').mockImplementation(async (filter) => {
      const page = await list(filter);
      if (!filter.cursor && !filter.slugs) {
        const first = new Set(page.items.map((item) => item.id));
        const unseen = [...ids.keys()].find((id) => !first.has(id));
        expect(unseen).toBeDefined();
        await h.db.run(sql`UPDATE artifacts SET updated_at = ${Date.now() + 100_000} WHERE id = ${unseen!}`);
        moved += 1;
      }
      return page;
    });
    for (const size of [101, 201]) {
      while (ids.size < size) {
        const slug = 'moving-page-' + ids.size;
        ids.set(await seedMarkdown(h, owner.userId, slug), slug);
      }
      const response = await bulkExport(h, owner, 'mine');
      if (size === 101) {
        expect(response.status).toBe(200);
        expect(await zipFileEntries(response.bytes)).toEqual(
          [...ids.values()].map((slug) => 'curio-export/' + slug + '/v1/content.md').sort(),
        );
      } else {
        expect(response.status).toBe(413);
        expect(response.json).toMatchObject({ limit: 200, observed: 201 });
      }
    }
    expect(moved).toBe(2);
    expect((await bulkAudits(h)).map((row) => row.details?.artifacts)).toEqual([101]);
  });

  it('resolves pinned versions in bounded chunks and keeps every ZIP entry and its content', async () => {
    harness = await createHarness({ env: exportEnv() });
    const h = harness;
    const owner = await signIn(h, 'export-bulk-chunks@example.com');
    const slugs = Array.from({ length: 120 }, (_, index) => `bulk-chunk-${String(index + 1).padStart(3, '0')}`);
    for (const slug of slugs) await seedMarkdown(h, owner.userId, slug);

    const chunks: string[][] = [];
    const findVersions = h.repo.findVersionsByRefs.bind(h.repo);
    vi.spyOn(h.repo, 'findVersionsByRefs').mockImplementation(async (refs) => {
      chunks.push(refs.map((ref) => ref.artifactId));
      return findVersions(refs);
    });

    const response = await bulkExport(h, owner, 'mine');
    expect(response.status, JSON.stringify(response.json)).toBe(200);
    // 120 candidates: whole chunks plus a remainder, never one statement per artifact.
    const expectedChunkSizes = Array.from(
      { length: Math.ceil(slugs.length / BULK_VERSION_CHUNK) },
      (_, index) => Math.min(BULK_VERSION_CHUNK, slugs.length - index * BULK_VERSION_CHUNK),
    );
    expect(chunks.map((chunk) => chunk.length)).toEqual(expectedChunkSizes);
    expect(chunks.length).toBeLessThan(slugs.length);
    expect(new Set(chunks.flat()).size).toBe(slugs.length);

    // Chunking does not change what the archive holds: every artifact once, in listing order.
    const entries = await zipFileEntries(response.bytes);
    expect(entries).toEqual(slugs.map((slug) => `curio-export/${slug}/v1/content.md`).sort());
    expect(entries).toHaveLength(slugs.length);
    expect((await bulkAudits(h))[0]?.details).toMatchObject({ artifacts: slugs.length });
  });

  it('withholds the entire archive if a shared download grant is lost during conversion', async () => {
    harness = await createHarness({ env: exportEnv() });
    const h = harness;
    const owner = await signIn(h, 'changing-owner@example.com');
    const reader = await signIn(h, 'changing-reader@example.com');
    const id = await seedMarkdown(h, owner.userId, 'revoked-mid-export');
    await grant(h, id, reader.email, 'editor');
    const find = h.repo.findVersionsByRefs.bind(h.repo);
    vi.spyOn(h.repo, 'findVersionsByRefs').mockImplementationOnce(async (refs) => {
      const result = await find(refs);
      expect(await h.repo.revokeGrant(id, reader.email, Date.now())).toBe(true);
      return result;
    });
    const response = await bulkExport(h, reader, 'shared');
    expect(response.status).toBe(403);
    expect(response.json).toMatchObject({ error: 'access_denied' });
    expect(JSON.stringify(response.json)).not.toContain('revoked-mid-export');
    expect(await bulkAudits(h)).toHaveLength(0);
  });

  it('exports each artifact once when an already listed row gets an older timestamp', async () => {
    const worker = await recordingWorker();
    harness = await createHarness({ env: { EXPORT_WORKER_ENTRY: worker.entry } });
    const h = harness;
    const owner = await signIn(harness, 'export-bulk-shift@example.com');
    const slugs = Array.from({ length: 150 }, (_, index) => `bulk-shift-${String(index + 1).padStart(3, '0')}`);
    const ids: string[] = [];
    for (const slug of slugs) ids.push(await seedMarkdown(harness, owner.userId, slug));

    const listArtifacts = harness.repo.listArtifacts.bind(harness.repo);
    const cursors: (string | undefined)[] = [];
    let shifted: string[] = [];
    let relisted = 0;
    vi.spyOn(harness.repo, 'listArtifacts').mockImplementation(async (filter) => {
      const page = await listArtifacts(filter);
      if (filter.slugs) return page; // release-time authorization check
      cursors.push(filter.cursor);
      if (cursors.length === 1) {
        // This would move rows behind a gallery cursor, but cannot move them behind an ID cursor.
        shifted = page.items.slice(0, 3).map((item) => item.id);
        for (const id of shifted) {
          await h.db.run(sql`UPDATE artifacts SET updated_at = ${1} WHERE id = ${id}`);
        }
      } else {
        relisted += page.items.filter((item) => shifted.includes(item.id)).length;
      }
      return page;
    });

    const response = await bulkExport(harness, owner, 'mine');
    expect(response.status, JSON.stringify(response.json)).toBe(200);
    // Two listing pages of 100 and 50, the second reached through the repository's keyset cursor.
    expect(cursors).toHaveLength(2);
    expect(cursors[0]).toBeUndefined();
    expect(cursors[1]).toBeTruthy();
    expect(relisted).toBe(0);
    const job = await recordedJob(worker.jobDump);
    const exported = job.artifacts.map((artifact) => artifact.slug);
    expect(exported).toHaveLength(slugs.length);
    expect(new Set(exported).size).toBe(slugs.length);
    expect(exported.sort()).toEqual([...slugs].sort());
    // Edits do not change membership of either page.
    for (const id of shifted) expect(exported.filter((slug) => slug === slugs[ids.indexOf(id)])).toHaveLength(1);
    expect((await bulkAudits(harness))[0]?.details).toMatchObject({ artifacts: slugs.length });
  });

  it('skips artifacts whose current version disappears mid-export without failing or counting them', async () => {
    const worker = await recordingWorker();
    harness = await createHarness({ env: { EXPORT_WORKER_ENTRY: worker.entry } });
    const h = harness;
    const owner = await signIn(harness, 'export-bulk-vanished@example.com');
    await seedMarkdown(harness, owner.userId, 'bulk-vanished-intact');
    const alreadyGone = await seedMarkdown(harness, owner.userId, 'bulk-vanished-before');
    const prunedMidExport = await seedMarkdown(harness, owner.userId, 'bulk-vanished-during');
    const republished = await seedMarkdown(harness, owner.userId, 'bulk-vanished-republished');
    // The row still lists this artifact, but its current version was deleted before the export.
    expect(await harness.repo.deleteVersion(alreadyGone, 1)).toBe(true);

    const findVersions = harness.repo.findVersionsByRefs.bind(harness.repo);
    const once = <T,>(action: () => Promise<T>): (() => Promise<void>) => {
      let done = false;
      return async () => {
        if (!done) await action();
        done = true;
      };
    };
    const prune = once(async () => {
      // Listed, then its current version is deleted before the export reads it.
      await h.repo.deleteVersion(prunedMidExport, 1);
    });
    const republish = once(async () => {
      // Listed at v1, then a new version is published before the export reads it.
      await h.repo.insertVersion({
        id: crypto.randomUUID(),
        artifactId: republished,
        version: 2,
        title: 'Bulk doc bulk-vanished-republished',
        type: 'text/markdown',
        content: '# Bulk doc bulk-vanished-republished\n\nBody.\n',
        contentSha256: '0'.repeat(64),
        byteSize: 64,
        capabilities: [],
        createdBy: owner.userId,
        createdVia: 'web',
        createdAt: Date.now(),
      });
      await h.db.run(sql`UPDATE artifacts SET current_version = ${2} WHERE id = ${republished}`);
    });
    vi.spyOn(harness.repo, 'findVersionsByRefs').mockImplementation(async (refs) => {
      if (refs.some((ref) => ref.artifactId === prunedMidExport)) await prune();
      if (refs.some((ref) => ref.artifactId === republished && ref.version === 1)) await republish();
      return findVersions(refs);
    });

    const response = await bulkExport(harness, owner, 'mine');
    expect(response.status, JSON.stringify(response.json)).toBe(200);
    const job = await recordedJob(worker.jobDump);
    // The two vanished versions are left out quietly; the republished artifact exports the
    // version that was current when it was listed.
    expect(job.artifacts.map((artifact) => `${artifact.slug}@v${artifact.version}`).sort()).toEqual([
      'bulk-vanished-intact@v1',
      'bulk-vanished-republished@v1',
    ]);
    expect((await bulkAudits(harness))[0]?.details).toMatchObject({ artifacts: 2 });
  });

  it('refuses a finished ZIP above MAX_DOWNLOAD_BYTES without auditing an export', async () => {
    const worker = await recordingWorker();
    harness = await createHarness({
      env: { EXPORT_WORKER_ENTRY: worker.entry, MAX_DOWNLOAD_BYTES: String(worker.zipBytes - 1) },
    });
    const owner = await signIn(harness, 'export-bulk-download-cap@example.com');
    await seedMarkdown(harness, owner.userId, 'bulk-download-cap');

    const response = await bulkExport(harness, owner, 'mine');
    expect(response.status).toBe(413);
    expect(response.json).toMatchObject({
      error: 'payload_too_large',
      limit: worker.zipBytes - 1,
      observed: worker.zipBytes,
    });
    expect(await bulkAudits(harness)).toHaveLength(0);
  });
});

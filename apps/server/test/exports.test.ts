/**
 * Milestone 15: export API, MCP tool, public-link gating, worker timeout, and queue mode.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Logger } from '../src/logger.js';
import { MAX_BULK_RAW_BYTES } from '../src/services/export.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { agentRequest, createArtifact, mintToken, signIn, webRequest, type Session } from './support.js';

let harness: Harness | undefined;
let child: ChildProcess | undefined;
let tempDir = '';
const workerEntry = path.resolve(process.cwd(), 'apps/export-worker/src/index.ts');

afterEach(async () => {
  if (child) {
    child.kill('SIGKILL');
    child = undefined;
  }
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = '';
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
    harness = await createHarness({ env: exportEnv({ MAX_CONTENT_BYTES: String(20 * 1024 * 1024) }) });
    const owner = await signIn(harness, 'export-bulk-cap@example.com');
    const chunk = 'A'.repeat(9 * 1024 * 1024);
    for (let i = 0; i < 8; i += 1) {
      await create(harness, owner, chunk);
    }
    const response = await webRequest(harness, owner, '/api/v1/exports/bulk', {
      method: 'POST',
      body: { scope: 'mine' },
    });
    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({
      error: 'payload_too_large',
      limit: MAX_BULK_RAW_BYTES,
    });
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

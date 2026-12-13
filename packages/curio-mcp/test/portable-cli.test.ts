/**
 * Phase 4 portable CLI tests (`curio export` / `curio import`).
 *
 * A local HTTP fixture proves the wire contract: an exact `application/zip` body in both
 * directions, JSON opt-ins on export, a 201 receipt on import, the 25 MiB bounds, no partial or
 * clobbered files, no retry of uncertain writes, and reuse of the signed-in OAuth profile
 * (including a single coordinated refresh).
 */

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCredentials, writeCredentials, type StoredCredentials } from '../src/credentials.js';
import { MAX_PORTABLE_BYTES, runExport, runImport } from '../src/portable.js';

const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const ACCESS_TOKEN = 'curio_portable_access_token';
const ROTATED_ACCESS = 'curio_portable_rotated_access';
const ROTATED_REFRESH = 'curio_portable_rotated_refresh';

// Every byte value, so any text-mode encoding or truncation corrupts the comparison.
const ARCHIVE = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from(Array.from({ length: 256 }, (_, index) => index)),
  Buffer.from('curio-portable-archive'),
]);

// Larger than the CLI's bounded receipt read, so a hostile body is truncated before parsing.
const RECEIPT_PROBE_BYTES = 20 * 1024;

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface CapturedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

type FixtureHandler = (request: CapturedRequest, response: ServerResponse) => void | Promise<void>;

interface FixtureState {
  requests: CapturedRequest[];
  tokenRequests: number;
  exportHandler: FixtureHandler;
  importHandler: FixtureHandler;
}

let state: FixtureState;
let server: ReturnType<typeof createServer> | undefined;
let baseUrl = '';
let configDir = '';
let outDir = '';
let savedConfigDir: string | undefined;

function zipHandler(bytes: Buffer = ARCHIVE): FixtureHandler {
  return (_request, response) => {
    response.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': 'attachment; filename="artifact.zip"',
    });
    response.end(bytes);
  };
}

function receiptHandler(overrides: Record<string, unknown> = {}): FixtureHandler {
  return (_request, response) => {
    response.writeHead(201, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        slug: 'imported-artifact',
        url: `${baseUrl}/a/imported-artifact`,
        version: 1,
        content_sha256: sha256(ARCHIVE),
        ...overrides,
      }),
    );
  };
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'curio-portable-cli-'));
  outDir = await mkdtemp(path.join(tmpdir(), 'curio-portable-out-'));
  savedConfigDir = process.env.CURIO_CONFIG_DIR;
  process.env.CURIO_CONFIG_DIR = configDir;
  delete process.env.CURIO_URL;
  delete process.env.CURIO_TOKEN;

  state = {
    requests: [],
    tokenRequests: 0,
    exportHandler: zipHandler(),
    importHandler: receiptHandler(),
  };

  server = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const body = await readBody(request);
    if (pathname === '/.well-known/oauth-authorization-server') {
      response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}');
      return;
    }
    if (pathname === '/oauth/token') {
      state.tokenRequests += 1;
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          access_token: ROTATED_ACCESS,
          refresh_token: ROTATED_REFRESH,
          expires_in: 900,
          scope: 'curio:read curio:write curio:export curio:comment',
        }),
      );
      return;
    }
    const captured: CapturedRequest = {
      method: request.method ?? 'GET',
      path: pathname,
      headers: request.headers,
      body,
    };
    state.requests.push(captured);
    if (pathname === '/api/v1/artifacts/import') {
      await state.importHandler(captured, response);
      return;
    }
    if (/^\/api\/v1\/artifacts\/[^/]+\/portable$/.test(pathname)) {
      await state.exportHandler(captured, response);
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}');
  });
  await new Promise<void>((resolve, reject) => {
    server!.once('error', reject);
    server!.listen(0, '127.0.0.1', () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  if (savedConfigDir === undefined) delete process.env.CURIO_CONFIG_DIR;
  else process.env.CURIO_CONFIG_DIR = savedConfigDir;
  if (configDir) await rm(configDir, { recursive: true, force: true });
  if (outDir) await rm(outDir, { recursive: true, force: true });
  configDir = '';
  outDir = '';
});

function credentials(overrides: Partial<StoredCredentials> = {}): StoredCredentials {
  return {
    base_url: baseUrl,
    access_token: ACCESS_TOKEN,
    refresh_token: 'curio_portable_refresh_token',
    expires_at: Date.now() + 10 * 60_000,
    scopes: ['curio:read', 'curio:write', 'curio:export', 'curio:comment'],
    artifact_scope: null,
    client_id: 'client-portable',
    obtained_at: Date.now(),
    ...overrides,
  };
}

async function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, CURIO_CONFIG_DIR: configDir };
  delete env.CURIO_URL;
  delete env.CURIO_TOKEN;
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
}

async function captureFailure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (cause) {
    return cause instanceof Error ? cause : new Error(String(cause));
  }
  throw new Error('Expected the command to fail.');
}

describe('curio export', () => {
  it('downloads the exact archive bytes with explicit opt-ins and the saved profile', async () => {
    await writeCredentials(credentials());
    const out = path.join(outDir, 'artifact.zip');

    const output = await runExport('design-doc', { out, history: true, comments: true, json: true });
    const receipt = JSON.parse(output) as { file: string; bytes: number; sha256: string };
    expect(receipt).toEqual({ file: out, bytes: ARCHIVE.length, sha256: sha256(ARCHIVE) });
    expect(await readFile(out)).toEqual(ARCHIVE);

    expect(state.requests).toHaveLength(1);
    const request = state.requests[0]!;
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/api/v1/artifacts/design-doc/portable');
    expect(request.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(request.headers['content-type']).toBe('application/json');
    expect(request.headers.accept).toBe('application/zip');
    expect(JSON.parse(request.body.toString('utf8'))).toEqual({
      include_history: true,
      include_comments: true,
    });
    // Only a size/summary receipt is printed — never archive bytes or credentials.
    expect(output).not.toContain(ACCESS_TOKEN);
    expect(output).not.toContain('curio-portable-archive');
    expect((await readdir(outDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('defaults both opt-ins to false', async () => {
    await writeCredentials(credentials());
    const out = path.join(outDir, 'artifact.zip');
    await runExport('design-doc', { out });
    expect(JSON.parse(state.requests[0]!.body.toString('utf8'))).toEqual({
      include_history: false,
      include_comments: false,
    });
  });

  it('refuses to overwrite an existing file without contacting the server', async () => {
    await writeCredentials(credentials());
    const out = path.join(outDir, 'keep.zip');
    await writeFile(out, 'existing bytes');

    await expect(runExport('design-doc', { out })).rejects.toThrow(
      /Refusing to overwrite existing file .*keep\.zip/,
    );
    expect(await readFile(out, 'utf8')).toBe('existing bytes');
    expect(state.requests).toHaveLength(0);
  });

  it('rejects an oversized archive from its declared length and leaves no output', async () => {
    await writeCredentials(credentials());
    state.exportHandler = (_request, response) => {
      response.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(MAX_PORTABLE_BYTES + 1),
      });
      response.end('x');
    };
    const out = path.join(outDir, 'big.zip');

    await expect(runExport('design-doc', { out })).rejects.toThrow(
      new RegExp(`${MAX_PORTABLE_BYTES + 1} bytes, above the ${MAX_PORTABLE_BYTES}-byte limit`),
    );
    expect(await readdir(outDir)).toEqual([]);
  });

  it('stops a streamed archive past the limit without leaving a partial file', async () => {
    await writeCredentials(credentials());
    state.exportHandler = (_request, response) => {
      response.on('error', () => undefined);
      response.writeHead(200, { 'content-type': 'application/zip' });
      const chunk = Buffer.alloc(1024 * 1024, 0x41);
      for (let index = 0; index <= Math.ceil(MAX_PORTABLE_BYTES / chunk.length); index += 1) {
        response.write(chunk);
      }
      response.end();
    };
    const out = path.join(outDir, 'big.zip');

    await expect(runExport('design-doc', { out })).rejects.toThrow(
      new RegExp(`exceeds the ${MAX_PORTABLE_BYTES}-byte limit`),
    );
    expect(await readdir(outDir)).toEqual([]);
  });

  it('reports a server error without writing an error page or leaking credentials', async () => {
    await writeCredentials(credentials());
    state.exportHandler = (_request, response) => {
      response.writeHead(403, { 'content-type': 'application/json' }).end(
        JSON.stringify({ error: 'forbidden', message: 'You cannot export this artifact.' }),
      );
    };
    const out = path.join(outDir, 'denied.zip');

    const error = await captureFailure(runExport('design-doc', { out }));
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('Export of "design-doc" failed (HTTP 403): forbidden.');
    // Server error bodies are summarized by code; arbitrary text is never echoed.
    expect(error.message).not.toContain('You cannot export this artifact.');
    expect(error.message).not.toContain(ACCESS_TOKEN);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('rejects a partial (206) response instead of keeping it', async () => {
    await writeCredentials(credentials());
    state.exportHandler = (_request, response) => {
      response.writeHead(206, { 'content-type': 'application/zip' });
      response.end(ARCHIVE.subarray(0, 8));
    };
    const out = path.join(outDir, 'partial.zip');

    await expect(runExport('design-doc', { out })).rejects.toThrow(/partial archive \(HTTP 206\)/);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('keeps the winning archive when two exports race for the same destination', async () => {
    await writeCredentials(credentials());
    const waiting: (() => void)[] = [];
    state.exportHandler = (_request, response) => {
      waiting.push(() => {
        response.writeHead(200, { 'content-type': 'application/zip' });
        response.end(ARCHIVE);
      });
      if (waiting.length === 2) {
        for (const respond of waiting.splice(0)) respond();
      }
    };
    const out = path.join(outDir, 'raced.zip');

    const results = await Promise.allSettled([
      runExport('design-doc', { out }),
      runExport('design-doc', { out }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(String(rejected?.status === 'rejected' ? rejected.reason : '')).toMatch(
      /Refusing to overwrite existing file/,
    );
    // The loser neither clobbers nor unlinks the winner's complete archive.
    expect(await readFile(out)).toEqual(ARCHIVE);
    expect(await readdir(outDir)).toEqual(['raced.zip']);
  });

  it('refuses a non-zip response instead of writing it to disk', async () => {
    await writeCredentials(credentials());
    state.exportHandler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<html>sign in</html>');
    };
    const out = path.join(outDir, 'login.zip');

    await expect(runExport('design-doc', { out })).rejects.toThrow(
      /expected application\/zip, received "text\/html"/,
    );
    expect(await readdir(outDir)).toEqual([]);
  });

  it('refreshes an expiring profile once for concurrent export and import commands', async () => {
    await writeCredentials(credentials({ expires_at: Date.now() - 1_000 }));
    const out = path.join(outDir, 'artifact.zip');
    const importFile = path.join(outDir, 'incoming.zip');
    await writeFile(importFile, ARCHIVE);

    const [exported, imported] = await Promise.all([
      runExport('design-doc', { out }),
      runImport(importFile, { json: true }),
    ]);

    expect(state.tokenRequests).toBe(1);
    expect((await readCredentials())?.access_token).toBe(ROTATED_ACCESS);
    expect(state.requests).toHaveLength(2);
    for (const request of state.requests) {
      expect(request.headers.authorization).toBe(`Bearer ${ROTATED_ACCESS}`);
    }
    expect(exported).toContain('sha256');
    expect((JSON.parse(imported) as { slug: string }).slug).toBe('imported-artifact');
    expect(await readFile(out)).toEqual(ARCHIVE);
  });

  it('replays only the request the server rejected with 401', async () => {
    await writeCredentials(credentials());
    let exportCalls = 0;
    state.exportHandler = (request, response) => {
      exportCalls += 1;
      if (request.headers.authorization === `Bearer ${ACCESS_TOKEN}`) {
        response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"invalid_token"}');
        return;
      }
      zipHandler()(request, response);
    };
    const out = path.join(outDir, 'artifact.zip');

    await runExport('design-doc', { out });

    expect(state.tokenRequests).toBe(1);
    expect(exportCalls).toBe(2);
    expect(state.requests[1]?.headers.authorization).toBe(`Bearer ${ROTATED_ACCESS}`);
    expect(await readFile(out)).toEqual(ARCHIVE);
  });
});

describe('curio import', () => {
  it('uploads the exact archive bytes and prints the server receipt', async () => {
    await writeCredentials(credentials());
    const file = path.join(outDir, 'incoming.zip');
    await writeFile(file, ARCHIVE);

    const output = await runImport(file, { json: true });
    expect(JSON.parse(output)).toEqual({
      slug: 'imported-artifact',
      url: `${baseUrl}/a/imported-artifact`,
      version: 1,
      content_sha256: sha256(ARCHIVE),
    });

    expect(state.requests).toHaveLength(1);
    const request = state.requests[0]!;
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/api/v1/artifacts/import');
    expect(request.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(request.headers['content-type']).toBe('application/zip');
    expect(request.headers['content-length']).toBe(String(ARCHIVE.length));
    expect(request.body.equals(ARCHIVE)).toBe(true);
    expect(output).not.toContain(ACCESS_TOKEN);
  });

  it('renders a readable receipt without --json', async () => {
    await writeCredentials(credentials());
    const file = path.join(outDir, 'incoming.zip');
    await writeFile(file, ARCHIVE);
    const output = await runImport(file);
    expect(output).toContain('Imported imported-artifact as a private v1');
    expect(output).toContain(`${baseUrl}/a/imported-artifact`);
  });

  it('rejects an archive above 25 MiB before sending any request', async () => {
    await writeCredentials(credentials());
    const file = path.join(outDir, 'big.zip');
    await writeFile(file, 'x');
    await truncate(file, MAX_PORTABLE_BYTES + 1);

    await expect(runImport(file)).rejects.toThrow(
      new RegExp(`${MAX_PORTABLE_BYTES + 1} bytes, above the ${MAX_PORTABLE_BYTES}-byte limit`),
    );
    expect(state.requests).toHaveLength(0);
  });

  it('rejects missing and empty archives before sending any request', async () => {
    await writeCredentials(credentials());
    await expect(runImport(path.join(outDir, 'missing.zip'))).rejects.toThrow(/not found/);
    const empty = path.join(outDir, 'empty.zip');
    await writeFile(empty, '');
    await expect(runImport(empty)).rejects.toThrow(/is empty/);
    expect(state.requests).toHaveLength(0);
  });

  it('reports a failed import and never retries the uncertain write', async () => {
    await writeCredentials(credentials());
    state.importHandler = (_request, response) => {
      response.writeHead(500, { 'content-type': 'application/json' }).end(
        JSON.stringify({ error: 'internal_error', message: 'The archive could not be stored.' }),
      );
    };
    const file = path.join(outDir, 'incoming.zip');
    await writeFile(file, ARCHIVE);

    const error = await captureFailure(runImport(file));
    expect(error.message).toMatch(/Import failed \(HTTP 500\): internal_error\./);
    // An arbitrary server message is never echoed back to the terminal.
    expect(error.message).not.toContain('The archive could not be stored.');
    expect(state.requests).toHaveLength(1);
  });

  it('requires a 201 receipt and does not treat another success status as an import', async () => {
    await writeCredentials(credentials());
    state.importHandler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          slug: 'imported-artifact',
          url: `${baseUrl}/a/imported-artifact`,
          version: 1,
          content_sha256: sha256(ARCHIVE),
        }),
      );
    };
    const file = path.join(outDir, 'incoming.zip');
    await writeFile(file, ARCHIVE);

    await expect(runImport(file)).rejects.toThrow(/Import failed \(HTTP 200\)\./);
    expect(state.requests).toHaveLength(1);
  });

  it('caps receipt reads so a hostile success body cannot be buffered or echoed whole', async () => {
    await writeCredentials(credentials());
    const hostile = `{"slug":"x","padding":"${'A'.repeat(RECEIPT_PROBE_BYTES)}`;
    state.importHandler = (_request, response) => {
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end(hostile);
    };
    const file = path.join(outDir, 'incoming.zip');
    await writeFile(file, ARCHIVE);

    const error = await captureFailure(runImport(file));
    expect(error.message).toMatch(/not valid JSON/);
    expect(error.message.length).toBeLessThan(200);
    expect(error.message).not.toContain('AAAAAAAA');
  });

  it('does not retry after a transport failure that may have applied the write', async () => {
    await writeCredentials(credentials());
    state.importHandler = (_request, response) => {
      response.destroy();
    };
    const file = path.join(outDir, 'incoming.zip');
    await writeFile(file, ARCHIVE);

    await expect(runImport(file)).rejects.toThrow();
    expect(state.requests).toHaveLength(1);
  });

  it('refuses an invalid success receipt without echoing it', async () => {
    await writeCredentials(credentials());
    state.importHandler = receiptHandler({ version: 2 });
    const file = path.join(outDir, 'incoming.zip');
    await writeFile(file, ARCHIVE);

    const error = await captureFailure(runImport(file));
    expect(error.message).toMatch(/invalid receipt \(version\)/);
    expect(error.message).not.toContain(ACCESS_TOKEN);
  });
});

describe('curio CLI wiring', () => {
  it('runs export and import through the binary with the stored profile', async () => {
    await writeCredentials(credentials());
    const out = path.join(outDir, 'cli.zip');

    const exported = await runCli(['export', 'design-doc', '--out', out, '--history', '--json']);
    expect(exported.code, exported.stderr).toBe(0);
    expect(JSON.parse(exported.stdout)).toMatchObject({ file: out, bytes: ARCHIVE.length });
    expect(await readFile(out)).toEqual(ARCHIVE);
    expect(JSON.parse(state.requests[0]!.body.toString('utf8'))).toEqual({
      include_history: true,
      include_comments: false,
    });

    const imported = await runCli(['import', out, '--json']);
    expect(imported.code, imported.stderr).toBe(0);
    expect(JSON.parse(imported.stdout)).toEqual({
      slug: 'imported-artifact',
      url: `${baseUrl}/a/imported-artifact`,
      version: 1,
      content_sha256: sha256(ARCHIVE),
    });
    expect(imported.stdout).not.toContain(ACCESS_TOKEN);
  }, 60_000);

  it('shows both commands in help', async () => {
    const help = await runCli(['help']);
    expect(help.code, help.stderr).toBe(0);
    expect(help.stdout).toContain('export <slug> --out <file>');
    expect(help.stdout).toContain('import <file>');
  }, 60_000);
});

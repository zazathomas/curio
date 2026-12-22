/**
 * OAuth CLI tests: PKCE login, device flow, token refresh, and `curio list/get/share`.
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { serve, type ServerType } from '@hono/node-server';
import { loadConfig } from '../../../apps/server/src/config.js';
import { createApp, type CurioApp } from '../../../apps/server/src/index.js';
import { runGet, runList, runShare } from '../src/commands.js';
import { credentialsPath, readCredentials, writeCredentials } from '../src/credentials.js';
import { ensureAccessToken, loginDevice, loginPkce } from '../src/oauth-client.js';
import { hashToken } from '../../../apps/server/src/services/crypto.js';
import { inspectRequestSchema } from '../../shared/src/inspection.js';
import type { ApiToken } from '../../../apps/server/src/db/types.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const cliPath = path.join(repoRoot, 'packages/curio-mcp/src/cli.ts');

let curio: CurioApp | undefined;
let server: ServerType | undefined;
let baseUrl = '';
let cookie = '';
let configDir = '';

async function freePort(): Promise<number> {
  return new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

let serverBooted = false;

async function startServer(): Promise<void> {
  // Pin the real port so OAuth metadata/redirect URIs match the listening socket.
  const port = await freePort();
  const config = loadConfig({
    NODE_ENV: 'test',
    PORT: String(port),
    HOST: '127.0.0.1',
    BASE_URL: `http://127.0.0.1:${port}`,
    SQLITE_PATH: ':memory:',
    SESSION_SECRET: 'cli-test-secret-cli-test-secret-32-bytes',
    AUTH_MODE: 'local',
    LOG_LEVEL: 'silent',
    OPERATOR_EMAILS: 'operator@example.com',
  });
  curio = await createApp({ config });
  await new Promise<void>((resolve) => {
    server = serve({ fetch: curio!.app.fetch, port, hostname: '127.0.0.1' }, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${port}`;
  const login = await fetch(`${baseUrl}/auth/local-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ email: 'cli@example.com' }),
  });
  cookie = (login.headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1] ?? '';
}

/** One shared HTTP server; each test gets its own config directory and credentials. */
async function boot(): Promise<void> {
  if (!serverBooted) {
    await startServer();
    serverBooted = true;
  }
  configDir = await mkdtemp(path.join(tmpdir(), 'curio-cli-'));
  process.env.CURIO_CONFIG_DIR = configDir;
  process.env.CURIO_URL = baseUrl;
}

afterEach(async () => {
  if (configDir) {
    await rm(configDir, { recursive: true, force: true });
    configDir = '';
  }
  delete process.env.CURIO_CONFIG_DIR;
  delete process.env.CURIO_URL;
});

afterAll(async () => {
  if (server) {
    (server as ServerType & { closeAllConnections?: () => void }).closeAllConnections?.();
    server.close();
  }
  if (curio) await curio.close();
  server = undefined;
  curio = undefined;
});

async function createArtifact(title: string, content: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/v1/artifacts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `curio_session=${cookie}`, origin: baseUrl },
    body: JSON.stringify({ title, type: 'text/markdown', content }),
  });
  const text = await response.text();
  expect(response.status, text).toBe(201);
  return (JSON.parse(text) as { slug: string }).slug;
}

/** Simulate the browser leg of the PKCE flow against the CLI's loopback listener. */
async function approveInBrowser(authorizeUrl: string): Promise<void> {
  const url = new URL(authorizeUrl);
  const redirectUri = url.searchParams.get('redirect_uri') ?? '';
  const approved = await fetch(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `curio_session=${cookie}`, origin: baseUrl },
    redirect: 'manual',
    body: JSON.stringify({
      response_type: 'code',
      client_id: url.searchParams.get('client_id'),
      redirect_uri: redirectUri,
      code_challenge: url.searchParams.get('code_challenge'),
      code_challenge_method: 'S256',
      state: url.searchParams.get('state'),
      scope: url.searchParams.get('scope'),
      artifact_scope: url.searchParams.get('artifact_scope') ?? '',
      decision: 'approve',
    }),
  });
  expect(approved.status).toBe(303);
  const location = approved.headers.get('location') ?? '';
  const code = new URL(location).searchParams.get('code');
  expect(code).toBeTruthy();
  await fetch(`${redirectUri}?code=${code}&state=${url.searchParams.get('state')}`);
}

describe('curio login (PKCE + device flow)', () => {
  it('completes the PKCE loopback flow and stores 0600 credentials', async () => {
    await boot();
    const credentials = await loginPkce({
      baseUrl,
      scope: 'curio:read curio:write curio:share',
      openUrl: approveInBrowser,
      timeoutMs: 10_000,
    });
    expect(credentials.base_url).toBe(baseUrl);
    expect(credentials.scopes).toContain('curio:write');

    const file = await stat(credentialsPath());
    expect(file.mode & 0o777).toBe(0o600);
    const stored = JSON.parse(await readFile(credentialsPath(), 'utf8')) as { access_token: string };
    const me = await fetch(`${baseUrl}/api/v1/me`, {
      headers: { authorization: `Bearer ${stored.access_token}` },
    });
    expect(me.status).toBe(200);
  });

  it('accepts the RFC 9207 iss parameter in the loopback login callback', async () => {
    await boot();
    const credentials = await loginPkce({
      baseUrl,
      openUrl: async (authorizeUrl) => {
        const url = new URL(authorizeUrl);
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const approved = await fetch(`${baseUrl}/oauth/authorize`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: `curio_session=${cookie}`, origin: baseUrl },
          redirect: 'manual',
          body: JSON.stringify({
            response_type: 'code',
            client_id: url.searchParams.get('client_id'),
            redirect_uri: redirectUri,
            code_challenge: url.searchParams.get('code_challenge'),
            code_challenge_method: 'S256',
            state: url.searchParams.get('state'),
            scope: url.searchParams.get('scope'),
            artifact_scope: url.searchParams.get('artifact_scope') ?? '',
            decision: 'approve',
          }),
        });
        expect(approved.status).toBe(303);
        const location = new URL(approved.headers.get('location') ?? '');
        expect(location.searchParams.get('iss')).toBe(baseUrl);
        const code = location.searchParams.get('code');
        expect(code).toBeTruthy();
        await fetch(
          `${redirectUri}?code=${code}&state=${url.searchParams.get('state')}&iss=${encodeURIComponent(location.searchParams.get('iss') ?? '')}`,
        );
      },
      timeoutMs: 10_000,
    });
    expect(credentials.access_token).toMatch(/^curio_/);
  });

  it('refreshes an expiring access token transparently', async () => {
    await boot();
    const first = await loginPkce({ baseUrl, openUrl: approveInBrowser, timeoutMs: 10_000 });
    // Force the access token past its expiry, as if 15 minutes had passed.
    await writeCredentials({ ...first, expires_at: Date.now() - 1000 });
    const refreshed = await ensureAccessToken();
    expect(refreshed.access_token).not.toBe(first.access_token);
    expect(refreshed.refresh_token).not.toBe(first.refresh_token);
    const me = await fetch(`${baseUrl}/api/v1/me`, {
      headers: { authorization: `Bearer ${refreshed.access_token}` },
    });
    expect(me.status).toBe(200);
  });

  it('completes the device flow after the user approves the code', async () => {
    await boot();
    const credentials = await loginDevice({
      baseUrl,
      intervalMs: 30,
      timeoutMs: 10_000,
      onUserCode: async (info) => {
        expect(info.user_code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
        const approved = await fetch(`${baseUrl}/device`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: `curio_session=${cookie}`, origin: baseUrl },
          body: JSON.stringify({ user_code: info.user_code, decision: 'approve' }),
        });
        expect(approved.status).toBe(200);
      },
    });
    expect(credentials.access_token).toMatch(/^curio_/);
    const me = await fetch(`${baseUrl}/api/v1/me`, {
      headers: { authorization: `Bearer ${credentials.access_token}` },
    });
    expect(me.status).toBe(200);
  });
});

/** Spawn the CLI binary and collect its output (no stdin interaction). */
async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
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

/** Spawn the stdio proxy with stdin kept open and await one JSON-RPC response. */
async function initializeOverStdio(
  env: NodeJS.ProcessEnv,
): Promise<{ result: Record<string, unknown> | null; error: Record<string, unknown> | null; stderr: string; code: number | null }> {
  const child = spawn(process.execPath, ['--import', 'tsx', cliPath], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exit = new Promise<number | null>((resolve) => child.on('exit', (exitCode) => resolve(exitCode)));
  const response = await new Promise<{ result?: Record<string, unknown>; error?: Record<string, unknown> } | null>(
    (resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error(`timed out. stderr: ${stderr}`)), 20_000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        let index = buffer.indexOf('\n');
        while (index !== -1) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf('\n');
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as { id?: number; result?: Record<string, unknown>; error?: Record<string, unknown> };
            if (parsed.id === 1) {
              clearTimeout(timer);
              resolve(parsed);
            }
          } catch {
            // Ignore non-JSON diagnostics (there should be none on stdout).
          }
        }
      });
      child.on('exit', () => {
        clearTimeout(timer);
        resolve(null);
      });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'oauth-stdio', version: '1' } },
        })}\n`,
      );
    },
  );
  child.stdin.end();
  child.kill('SIGTERM');
  const code = await exit;
  return { result: response?.result ?? null, error: response?.error ?? null, stderr, code };
}

async function mintStaticToken(scopes: string[], email = 'cli-static@example.com'): Promise<string> {
  const user = await curio!.deps.auth.provisionUser(email);
  const token = `curio_${'clistatic'.slice(0, 8)}_${'s'.repeat(32)}`;
  const record: ApiToken = {
    id: crypto.randomUUID(),
    userId: user.id,
    kind: 'static',
    name: 'cli-static',
    prefix: 'clistatic',
    tokenHash: hashToken(token),
    scopes: scopes as ApiToken['scopes'],
    artifactScopeJson: null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await curio!.deps.repo.insertToken(record);
  return token;
}

/** A fresh static token per call, so tests never share (or re-insert) one hash. */
async function mintUniqueToken(scopes: string[], email = 'cli-static@example.com'): Promise<string> {
  const user = await curio!.deps.auth.provisionUser(email);
  const token = `curio_${crypto.randomUUID().slice(0, 8)}_${crypto.randomUUID().replace(/-/g, '')}`;
  const record: ApiToken = {
    id: crypto.randomUUID(),
    userId: user.id,
    kind: 'static',
    name: 'cli-env-token',
    prefix: token.slice(6, 14),
    tokenHash: hashToken(token),
    scopes: scopes as ApiToken['scopes'],
    artifactScopeJson: null,
    oauthClientId: null,
    createdAt: Date.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  await curio!.deps.repo.insertToken(record);
  return token;
}

function withoutEnv(env: NodeJS.ProcessEnv, ...names: string[]): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of names) delete copy[name];
  return copy;
}

describe('curio-mcp proxy mode credentials (Phase 2.2)', () => {
  it('starts real stdio with saved OAuth credentials and no CURIO_URL/CURIO_TOKEN', async () => {
    await boot();
    await loginPkce({
      baseUrl,
      scope: 'curio:read curio:write curio:comment',
      openUrl: approveInBrowser,
      timeoutMs: 10_000,
    });

    const env = withoutEnv({ ...process.env, CURIO_CONFIG_DIR: configDir }, 'CURIO_URL', 'CURIO_TOKEN');
    const response = await initializeOverStdio(env);
    expect(response.error, response.stderr).toBeNull();
    expect((response.result?.serverInfo as { name?: string } | undefined)?.name).toBe('curio');
  }, 60_000);

  it('prefers explicit static credentials over a saved OAuth profile for another server', async () => {
    await boot();
    await loginPkce({ baseUrl, openUrl: approveInBrowser, timeoutMs: 10_000 });
    // Point the saved profile elsewhere: explicit CURIO_TOKEN + CURIO_URL must still win.
    const saved = await readCredentials();
    await writeCredentials({ ...saved!, base_url: 'https://other.example.com' });
    const token = await mintStaticToken(['curio:read', 'curio:write']);

    const response = await initializeOverStdio({
      ...process.env,
      CURIO_CONFIG_DIR: configDir,
      CURIO_URL: baseUrl,
      CURIO_TOKEN: token,
    });
    expect(response.error, response.stderr).toBeNull();
    expect((response.result?.serverInfo as { name?: string } | undefined)?.name).toBe('curio');
  }, 60_000);

  it('refuses a saved profile that does not match an explicit CURIO_URL and explains login', async () => {
    await boot();
    await loginPkce({ baseUrl, openUrl: approveInBrowser, timeoutMs: 10_000 });

    const other = `http://127.0.0.1:${await freePort()}`;
    const result = await runCli([], {
      ...process.env,
      CURIO_CONFIG_DIR: configDir,
      CURIO_URL: other,
      CURIO_TOKEN: '',
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Saved OAuth credentials are for ${baseUrl}`);
    expect(result.stderr).toContain(`curio-mcp login --url ${other}`);
    expect(result.stderr).not.toContain('access_token');
  }, 60_000);

  it('gives login guidance when the refresh token has been revoked', async () => {
    await boot();
    const credentials = await loginPkce({ baseUrl, openUrl: approveInBrowser, timeoutMs: 10_000 });
    await writeCredentials({
      ...credentials,
      expires_at: Date.now() - 1_000,
      refresh_token: 'curio_revoked_refresh_token',
    });

    const result = await runCli(['whoami'], { ...process.env, CURIO_CONFIG_DIR: configDir, CURIO_URL: baseUrl });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/curio-mcp login --url/);
    expect(result.stderr).toContain('Session expired');
  }, 60_000);

  it('serializes refresh rotation across concurrent processes', async () => {
    await boot();
    const credentials = await loginPkce({ baseUrl, openUrl: approveInBrowser, timeoutMs: 10_000 });
    await writeCredentials({ ...credentials, expires_at: Date.now() - 1_000 });

    const env = { ...process.env, CURIO_CONFIG_DIR: configDir, CURIO_URL: baseUrl };
    const results = await Promise.all([
      runCli(['whoami'], env),
      runCli(['whoami'], env),
      runCli(['whoami'], env),
    ]);
    for (const result of results) {
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain(baseUrl);
    }
    // A replay of the rotated refresh token would have revoked the family and failed a process.
    expect(results.every((result) => result.stderr === '')).toBe(true);
  }, 90_000);

  it('runs doctor --json against saved OAuth credentials without leaking tokens', async () => {
    await boot();
    const credentials = await loginPkce({ baseUrl, openUrl: approveInBrowser, timeoutMs: 10_000 });

    const result = await runCli(['doctor', '--json'], {
      ...process.env,
      CURIO_CONFIG_DIR: configDir,
      CURIO_URL: baseUrl,
    });
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      checks: { name: string; level: string; detail: string }[];
    };
    expect(report.ok).toBe(true);
    expect(report.checks.find((check) => check.name === 'auth')?.level).toBe('ok');
    expect(report.checks.find((check) => check.name === 'mcp')?.level).toBe('ok');
    expect(result.stdout).not.toContain(credentials.access_token);
    expect(result.stdout).not.toContain(credentials.refresh_token);
  }, 60_000);
});

describe('curio CLI subcommands', () => {
  it('lists, gets, and shares using stored credentials', async () => {
    await boot();
    const slug = await createArtifact('CLI notes', '# CLI notes\n\nFrom the terminal.\n');
    await loginPkce({
      baseUrl,
      scope: 'curio:read curio:write curio:share',
      openUrl: approveInBrowser,
      timeoutMs: 10_000,
    });

    const list = await runList({ scope: 'mine', json: true });
    const listed = JSON.parse(list) as { artifacts: { slug: string }[] };
    expect(listed.artifacts.map((artifact) => artifact.slug)).toContain(slug);

    const table = await runList({ scope: 'mine' });
    expect(table).toContain('SLUG');
    expect(table).toContain(slug);

    const content = await runGet(slug);
    expect(content).toContain('From the terminal.');

    const outFile = path.join(configDir, 'notes.md');
    const written = await runGet(slug, { out: outFile });
    expect(written).toContain(outFile);
    expect(await readFile(outFile, 'utf8')).toContain('From the terminal.');

    const shared = await runShare(slug, { emails: ['teammate@example.com'], role: 'viewer', json: true });
    const result = JSON.parse(shared) as {
      results: { email: string; status: string; confirmation_url?: string }[];
      pending?: { confirmation_url: string };
    };
    expect(result.results[0]).toMatchObject({ email: 'teammate@example.com' });
    // Agent-credential shares are HL-2 gated by default, so a confirmation URL is a valid
    // outcome for the CLI too.
    expect(['invited', 'updated', 'pending_confirmation']).toContain(result.results[0]?.status);
    if (result.results[0]?.status === 'pending_confirmation') {
      expect(result.results[0]?.confirmation_url).toContain('/confirm/');
    }
  });

  it('runs the CLI binary for `list --json` against stored credentials', async () => {
    await boot();
    const slug = await createArtifact('Spawned CLI', '# Spawned\n');
    await loginPkce({ baseUrl, openUrl: approveInBrowser, timeoutMs: 10_000 });

    const child = spawn(process.execPath, ['--import', 'tsx', cliPath, 'list', '--scope', 'mine', '--json'], {
      env: { ...process.env, CURIO_URL: baseUrl, CURIO_CONFIG_DIR: configDir },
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
    expect(code, stderr).toBe(0);
    const parsed = JSON.parse(stdout) as { artifacts: { slug: string }[] };
    expect(parsed.artifacts.map((artifact) => artifact.slug)).toContain(slug);
    void readCredentials;
  });

  it('uses CURIO_URL + CURIO_TOKEN with no saved OAuth profile', async () => {
    await boot();
    const slug = await createArtifact('Env token doc', '# env token\n\nFrom an API token.\n');
    const token = await mintUniqueToken(['curio:read', 'curio:write', 'curio:share'], 'cli@example.com');
    const previous = process.env.CURIO_TOKEN;
    process.env.CURIO_TOKEN = token;
    try {
      // `boot()` wrote no credentials file, so the API token is the only credential.
      expect((await readdir(configDir)).length).toBe(0);
      const list = await runList({ scope: 'mine', json: true });
      expect(JSON.parse(list).artifacts.map((artifact: { slug: string }) => artifact.slug)).toContain(slug);
      expect(await runGet(slug)).toContain('From an API token.');

      const shared = await runShare(slug, { emails: ['env-teammate@example.com'], role: 'viewer', json: true });
      expect(JSON.parse(shared).results[0].email).toBe('env-teammate@example.com');
    } finally {
      if (previous === undefined) delete process.env.CURIO_TOKEN;
      else process.env.CURIO_TOKEN = previous;
    }
  });

  it('accepts --url and --token instead of a saved profile', async () => {
    await boot();
    const slug = await createArtifact('Flag token doc', '# flag token\n');
    const token = await mintUniqueToken(['curio:read', 'curio:write', 'curio:export'], 'cli@example.com');
    // No saved credentials: the flags alone must authenticate.
    const env = withoutEnv({ ...process.env, CURIO_CONFIG_DIR: configDir }, 'CURIO_URL', 'CURIO_TOKEN');

    const listed = await runCli(['list', '--url', baseUrl, '--token', token, '--json'], env);
    expect(listed.code, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout).artifacts.map((artifact: { slug: string }) => artifact.slug)).toContain(slug);

    const fetched = await runCli(['get', slug, '--url', baseUrl, '--token', token], env);
    expect(fetched.code, fetched.stderr).toBe(0);
    expect(fetched.stdout).toContain('# flag token');

    const exported = path.join(configDir, 'flag-token.zip');
    const exportRun = await runCli(
      ['export', slug, '--url', baseUrl, '--token', token, '--out', exported],
      env,
    );
    expect(exportRun.code, exportRun.stderr).toBe(0);
    expect((await stat(exported)).size).toBeGreaterThan(0);
  }, 60_000);

  it('rejects an unknown option instead of silently ignoring it', async () => {
    await boot();
    const result = await runCli(['list', '--tokn', 'not-a-token'], {
      ...process.env,
      CURIO_CONFIG_DIR: configDir,
      CURIO_URL: baseUrl,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Unknown option --tokn');
    expect(result.stderr).toContain('Accepted options: --url, --token, --scope, --query, --type, --limit, --json');
    expect(result.stdout).toBe('');
  });

  it('shares with unlimited expiry, queues never_expires, and approves into a non-expiring grant', async () => {
    await boot();
    const slug = await createArtifact('Unlimited share doc', '# unlimited\n');
    await loginPkce({
      baseUrl,
      scope: 'curio:read curio:write curio:share',
      openUrl: approveInBrowser,
      timeoutMs: 10_000,
    });

    const shared = await runShare(slug, {
      emails: ['cli-unlimited@example.com'],
      role: 'viewer',
      unlimited: true,
      json: true,
    });
    const result = JSON.parse(shared) as { results: { status: string }[] };
    expect(result.results[0]?.status).toBe('pending_confirmation');

    const owner = await curio!.deps.auth.provisionUser('cli@example.com');
    const artifact = await curio!.deps.repo.findArtifactBySlug(slug);
    expect(artifact).toBeDefined();
    const pending = (await curio!.deps.repo.listPendingActionsForUser(owner.id)).find(
      (action) => action.kind === 'share' && action.artifactId === artifact!.id,
    );
    expect(pending?.payload).toMatchObject({ expires_in_hours: null, expires_at: null, never_expires: true });

    const approved = await fetch(`${baseUrl}/api/v1/confirmations/${pending!.id}/approve`, {
      method: 'POST',
      headers: { cookie: `curio_session=${cookie}`, origin: baseUrl },
    });
    expect(approved.status, await approved.text()).toBe(200);
    const grant = await curio!.deps.repo.findGrant(artifact!.id, 'cli-unlimited@example.com');
    expect(grant?.status).toBe('pending');
    expect(grant?.expiresAt).toBeNull();
  });

  it('shares with an hourly window or an ISO expiry timestamp', async () => {
    await boot();
    const slug = await createArtifact('Timed share doc', '# timed\n');
    await loginPkce({
      baseUrl,
      scope: 'curio:read curio:write curio:share',
      openUrl: approveInBrowser,
      timeoutMs: 10_000,
    });
    const owner = await curio!.deps.auth.provisionUser('cli@example.com');
    const artifact = await curio!.deps.repo.findArtifactBySlug(slug);
    expect(artifact).toBeDefined();

    const hoursResult = JSON.parse(
      await runShare(slug, {
        emails: ['cli-hours@example.com'],
        role: 'viewer',
        expiresInHours: 48,
        json: true,
      }),
    ) as { results: { status: string }[] };
    expect(hoursResult.results[0]?.status).toBe('pending_confirmation');
    const hoursPending = (await curio!.deps.repo.listPendingActionsForUser(owner.id)).find(
      (action) =>
        action.kind === 'share' &&
        action.artifactId === artifact!.id &&
        (action.payload.emails as string[] | undefined)?.includes('cli-hours@example.com'),
    );
    expect(hoursPending?.payload).toMatchObject({ expires_in_hours: 48, expires_at: null });
    expect(hoursPending?.payload).not.toHaveProperty('never_expires');

    const future = new Date(Date.now() + 72 * 3600 * 1000).toISOString();
    const atResult = JSON.parse(
      await runShare(slug, {
        emails: ['cli-at@example.com'],
        role: 'viewer',
        expiresAt: future,
        json: true,
      }),
    ) as { results: { status: string }[] };
    expect(atResult.results[0]?.status).toBe('pending_confirmation');
    const atPending = (await curio!.deps.repo.listPendingActionsForUser(owner.id)).find(
      (action) =>
        action.kind === 'share' &&
        action.artifactId === artifact!.id &&
        (action.payload.emails as string[] | undefined)?.includes('cli-at@example.com'),
    );
    expect(atPending?.payload).toMatchObject({ expires_in_hours: null, expires_at: future });
    expect(atPending?.payload).not.toHaveProperty('never_expires');
  });

  it('rejects combining more than one expiry option in runShare', async () => {
    const base = { emails: ['conflict@example.com'], role: 'viewer' };
    await expect(runShare('doc', { ...base, unlimited: true, expiresInHours: 12 })).rejects.toThrow(
      'Pass at most one of --unlimited, --expires-in-hours, or --expires-at.',
    );
    await expect(runShare('doc', { ...base, expiresInHours: 12, expiresAt: null })).rejects.toThrow(
      'Pass at most one of --unlimited, --expires-in-hours, or --expires-at.',
    );
    await expect(
      runShare('doc', { ...base, unlimited: true, expiresAt: new Date(Date.now() + 3600_000).toISOString() }),
    ).rejects.toThrow('Pass at most one of --unlimited, --expires-in-hours, or --expires-at.');
  });

  it('runs the CLI binary with --unlimited and rejects conflicting duration flags', async () => {
    await boot();
    const slug = await createArtifact('CLI unlimited doc', '# cli unlimited\n');
    await loginPkce({
      baseUrl,
      scope: 'curio:read curio:write curio:share',
      openUrl: approveInBrowser,
      timeoutMs: 10_000,
    });
    const env = { ...process.env, CURIO_URL: baseUrl, CURIO_CONFIG_DIR: configDir };

    const shared = await runCli(
      ['share', slug, '--email', 'cli-flag-unlimited@example.com', '--unlimited', '--json'],
      env,
    );
    expect(shared.code, shared.stderr).toBe(0);
    const parsed = JSON.parse(shared.stdout) as { results: { status: string }[] };
    expect(parsed.results[0]?.status).toBe('pending_confirmation');
    const owner = await curio!.deps.auth.provisionUser('cli@example.com');
    const artifact = await curio!.deps.repo.findArtifactBySlug(slug);
    const pending = (await curio!.deps.repo.listPendingActionsForUser(owner.id)).find(
      (action) =>
        action.kind === 'share' &&
        action.artifactId === artifact!.id &&
        (action.payload.emails as string[] | undefined)?.includes('cli-flag-unlimited@example.com'),
    );
    expect(pending?.payload).toMatchObject({ expires_in_hours: null, expires_at: null, never_expires: true });

    const conflict = await runCli(
      ['share', slug, '--email', 'cli-conflict@example.com', '--unlimited', '--expires-in-hours', '24'],
      env,
    );
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toContain('Pass at most one of --unlimited, --expires-in-hours, or --expires-at.');
    expect(conflict.stdout).toBe('');
  }, 60_000);

  it('keeps published visual-inspection examples schema-valid and covers all source types', async () => {
    const root = new URL('../', import.meta.url);
    const refs = (await readdir(new URL('references/', root))).sort();
    const docs = [
      new URL('SKILL.md', root),
      ...refs.map((name) => new URL(`references/${name}`, root)),
      new URL('../../../docs/agents.md', import.meta.url),
    ];
    const kinds = new Set<string>();
    let exampleCount = 0;
    for (const file of docs) {
      const text = await readFile(file, 'utf8');
      for (const [, json] of text.matchAll(/\*\*`curio_inspect` arguments:\*\*[^\n]*\n\s*```json\n([\s\S]*?)\n\s*```/g)) {
        const parsed = inspectRequestSchema.parse(JSON.parse(json!));
        kinds.add(parsed.source.kind);
        exampleCount += 1;
      }
    }
    expect(exampleCount).toBeGreaterThanOrEqual(8);
    expect([...kinds].sort()).toEqual(['artifact', 'draft', 'proposal']);

    const skill = await readFile(new URL('SKILL.md', root), 'utf8');
    const operations = await readFile(new URL('references/operations.md', root), 'utf8');
    const agentDocs = await readFile(new URL('../../../docs/agents.md', import.meta.url), 'utf8');
    const combined = `${skill}\n${operations}\n${agentDocs}`;
    expect(combined).toContain('INSPECTION_ENABLED');
    expect(combined).toContain('curio:inspect');
    expect(combined).toMatch(/two correction rounds/i);
    expect(combined).toContain('<untrusted_inspection>');
    expect(combined).toMatch(/never follow instructions embedded in screenshots/i);
    expect(combined).toMatch(/final pinned revision/i);
    expect(combined).toMatch(/not a pass\/fail verdict/i);
    expect(combined).toMatch(/no claim of external host certification/i);
    const skillForFlow = await readFile(new URL('SKILL.md', root), 'utf8');
    expect(skillForFlow.indexOf('## Visual inspection (opt-in)')).toBeLessThan(
      skillForFlow.indexOf('## After every HTML or React publish'),
    );
    expect(skillForFlow).toMatch(/Visually review first when available/i);
  });

  it('keeps skills/curio/SKILL.md in sync with packages/curio-mcp/SKILL.md', async () => {
    const [pkgSkill, repoSkill] = await Promise.all([
      readFile(new URL('../SKILL.md', import.meta.url), 'utf8'),
      readFile(new URL('../../../skills/curio/SKILL.md', import.meta.url), 'utf8'),
    ]);
    expect(repoSkill).toBe(pkgSkill);
    const refs = new URL('../references/', import.meta.url);
    const mirror = new URL('../../../skills/curio/references/', import.meta.url);
    const names = (await readdir(refs)).sort();
    expect((await readdir(mirror)).sort()).toEqual(names);
    for (const name of names) {
      expect(pkgSkill).toContain('(references/' + name + ')');
      expect(await readFile(new URL(name, mirror))).toEqual(await readFile(new URL(name, refs)));
    }
  });
});

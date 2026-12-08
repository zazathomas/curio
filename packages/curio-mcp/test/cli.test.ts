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
import { afterEach, describe, expect, it } from 'vitest';
import { serve, type ServerType } from '@hono/node-server';
import { loadConfig } from '../../../apps/server/src/config.js';
import { createApp, type CurioApp } from '../../../apps/server/src/index.js';
import { runGet, runList, runShare } from '../src/commands.js';
import { credentialsPath, readCredentials, writeCredentials } from '../src/credentials.js';
import { ensureAccessToken, loginDevice, loginPkce } from '../src/oauth-client.js';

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

async function boot(): Promise<void> {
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
  configDir = await mkdtemp(path.join(tmpdir(), 'curio-cli-'));
  process.env.CURIO_CONFIG_DIR = configDir;
  process.env.CURIO_URL = baseUrl;
}

afterEach(async () => {
  if (server) server.close();
  if (curio) await curio.close();
  server = undefined;
  curio = undefined;
  if (configDir) await rm(configDir, { recursive: true, force: true });
  delete process.env.CURIO_CONFIG_DIR;
  delete process.env.CURIO_URL;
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

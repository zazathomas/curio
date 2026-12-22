/**
 * Phase 2.2 credential reuse tests: explicit credentials win, saved profiles must match the
 * configured server exactly, refreshes are serialized, revoked credentials produce login
 * guidance, redirects never leak a bearer token, and doctor output is redacted.
 */

import { mkdir, mkdtemp, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { credentialsLockPath, readCredentials, writeCredentials, type StoredCredentials } from '../src/credentials.js';
import { ensureAccessToken, safeFetch } from '../src/oauth-client.js';
import {
  authorizedFetch,
  createOAuthTokenProvider,
  createStaticTokenProvider,
  createTokenProvider,
} from '../src/agent/token-provider.js';
import { runProxy } from '../src/proxy.js';
import { redactDiagnostic, runDoctor } from '../src/doctor.js';

const SERVER = 'https://curio.example.com';
const REFRESHED_ACCESS = 'curio_refreshed_access_token';
const REFRESHED_REFRESH = 'curio_refreshed_refresh_token';

let configDir = '';
let savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'curio-proxy-auth-'));
  savedEnv = {
    CURIO_CONFIG_DIR: process.env.CURIO_CONFIG_DIR,
    CURIO_URL: process.env.CURIO_URL,
    CURIO_TOKEN: process.env.CURIO_TOKEN,
  };
  process.env.CURIO_CONFIG_DIR = configDir;
  delete process.env.CURIO_URL;
  delete process.env.CURIO_TOKEN;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (configDir) await rm(configDir, { recursive: true, force: true });
  configDir = '';
});

function credentials(overrides: Partial<StoredCredentials> = {}): StoredCredentials {
  return {
    base_url: SERVER,
    access_token: 'curio_expired_access_token',
    refresh_token: 'curio_old_refresh_token',
    expires_at: Date.now() + 10 * 60_000,
    scopes: ['curio:read', 'curio:write'],
    artifact_scope: null,
    client_id: 'client-abc',
    obtained_at: Date.now(),
    ...overrides,
  };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('token provider profile matching', () => {
  it('prefers an explicit CURIO_TOKEN over saved OAuth credentials', async () => {
    await writeCredentials(credentials({ base_url: 'https://another.example.com' }));
    process.env.CURIO_URL = 'https://target.example.com';
    process.env.CURIO_TOKEN = 'curio_env_token_value';

    const provider = await createTokenProvider();
    expect(provider.mode).toBe('static');
    expect(await provider.getBaseUrl()).toBe('https://target.example.com');
    expect(await provider.getToken()).toBe('curio_env_token_value');
  });

  it('requires an explicit URL for static credentials and never contacts a saved profile', async () => {
    await writeCredentials(credentials());
    process.env.CURIO_TOKEN = 'curio_env_token_value';
    const requested: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      requested.push(String(input));
      return json({});
    };

    await expect(createTokenProvider({ fetchFn })).rejects.toThrow(
      /CURIO_URL is required when using CURIO_TOKEN/,
    );
    expect(requested).toEqual([]);
  });

  it('uses the saved OAuth profile when no explicit server or token is configured', async () => {
    await writeCredentials(credentials());
    const provider = await createTokenProvider();
    expect(provider.mode).toBe('oauth');
    expect(await provider.getBaseUrl()).toBe(SERVER);
  });

  it('refuses to use saved credentials for a different server and explains how to sign in', async () => {
    await writeCredentials(credentials({ base_url: 'https://one.example.com' }));
    await expect(createTokenProvider({ baseUrl: 'https://two.example.com' })).rejects.toThrow(
      /Saved OAuth credentials are for https:\/\/one\.example\.com, but this process is configured for https:\/\/two\.example\.com/,
    );
    await expect(createTokenProvider({ baseUrl: 'https://two.example.com' })).rejects.toThrow(
      /curio-mcp login --url https:\/\/two\.example\.com/,
    );

    // The provider created directly (agent supervisor path) enforces the same match.
    const provider = createOAuthTokenProvider({ baseUrl: 'https://two.example.com' });
    await expect(provider.getToken()).rejects.toThrow(/configured for https:\/\/two\.example\.com/);
  });

  it('normalizes equivalent saved-server spellings', async () => {
    await writeCredentials(credentials({ base_url: `${SERVER}/` }));
    const provider = await createTokenProvider({ baseUrl: SERVER });
    expect(await provider.getBaseUrl()).toBe(SERVER);
  });
});

describe('OAuth refresh serialization and revocation', () => {
  function refreshFetch(counter: { refreshes: number }): typeof fetch {
    return async (input) => {
      const url = String(input);
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return new Response('not found', { status: 404 });
      }
      if (url.endsWith('/oauth/token')) {
        counter.refreshes += 1;
        // Widen the window so concurrent callers would race without the mutex + lockfile.
        await new Promise((resolve) => setTimeout(resolve, 25));
        return json({
          access_token: REFRESHED_ACCESS,
          refresh_token: REFRESHED_REFRESH,
          expires_in: 900,
          scope: 'curio:read curio:write',
        });
      }
      throw new Error(`unexpected request to ${url}`);
    };
  }

  it('uses the profile prefix for discovery, exchange, API and MCP and refuses redirects out of it', async () => {
    const baseUrl = SERVER + '/team';
    await writeCredentials(credentials({ base_url: baseUrl, expires_at: 0 }));
    const paths: string[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname.endsWith('/oauth/token') || url.pathname.includes('.well-known')) {
        return refreshFetch({ refreshes: 0 })(input, init);
      }
      return url.pathname.endsWith('/me') ? new Response(null, { status: 302, headers: { location: '/other/me' } }) : json({});
    };
    const provider = await createTokenProvider({ baseUrl, fetchFn });
    await authorizedFetch(provider, '/mcp', { method: 'POST' }, fetchFn);
    await expect(authorizedFetch(provider, '/api/v1/me', {}, fetchFn)).rejects.toThrow(/server path/);
    expect(paths).toEqual(['/team/.well-known/oauth-authorization-server', '/team/oauth/token', '/team/mcp', '/team/api/v1/me']);
  });

  it('rejects an issuer outside the saved profile before exchanging a rotating token', async () => {
    await writeCredentials(credentials({ expires_at: 0 }));
    let requests = 0;
    await expect(ensureAccessToken(async () => {
      requests++;
      return json({ issuer: SERVER + '/other', token_endpoint: SERVER + '/other/token' });
    })).rejects.toThrow(/issuer/);
    expect(requests).toBe(1);
  });

  it('reaps a stale lock from a terminated process but not a slow live holder', async () => {
    await writeCredentials(credentials({ expires_at: 0 }));
    const lock = credentialsLockPath();
    const old = new Date(Date.now() - 60_000);
    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    await once(child, 'exit');
    const stale = async (pid: number) => {
      const marker = path.join(lock, pid + '-' + 'a'.repeat(24));
      await mkdir(lock, { mode: 0o700 });
      await writeFile(marker, '', { mode: 0o600 });
      await utimes(marker, old, old);
    };
    await stale(process.pid);
    const counter = { refreshes: 0 };
    await expect(ensureAccessToken(refreshFetch(counter), { signal: AbortSignal.timeout(100) })).rejects.toThrow();
    expect(counter.refreshes).toBe(0);
    expect(await readdir(lock)).toHaveLength(1);
    await rm(lock, { recursive: true });
    await stale(child.pid!);
    await ensureAccessToken(refreshFetch(counter));
    expect(counter.refreshes).toBe(1);
    expect(await readdir(configDir)).not.toContain('credentials.lock');
  });

  it('does not overwrite a profile or unlink a successor lock after ownership changes', async () => {
    await writeCredentials(credentials({ expires_at: 0 }));
    const lock = credentialsLockPath();
    const replacement = credentials({ base_url: SERVER + '/replacement' });
    await expect(ensureAccessToken(async (input, init) => {
      if (String(input).endsWith('/oauth/token')) {
        await rename(lock, lock + '.old');
        await mkdir(lock);
        await writeFile(path.join(lock, 'successor'), '');
        await writeCredentials(replacement);
      }
      return refreshFetch({ refreshes: 0 })(input, init);
    })).rejects.toThrow(/changed during refresh/);
    expect((await readCredentials())?.base_url).toBe(replacement.base_url);
    expect(await readdir(lock)).toEqual(['successor']);
  });

  it('bounds a stalled refresh by the doctor probe deadline and releases the lock', async () => {
    await writeCredentials(credentials({ expires_at: 0 }));
    let aborted = false;
    const code = await runDoctor({
      timeoutMs: 150, writeOut: () => undefined,
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/v1/me')) return json({}, 401);
        if (url.includes('.well-known')) return json({}, 404);
        if (!init?.signal) throw new Error('Missing deadline');
        return new Promise<Response>((_, reject) => {
          init.signal!.addEventListener('abort', () => { aborted = true; reject(new Error('deadline')); }, { once: true });
        });
      },
    });
    expect(code).toBe(1);
    expect(aborted).toBe(true);
    expect(await readdir(configDir)).not.toContain('credentials.lock');
  });

  it('rotates once for concurrent callers whose access token has expired', async () => {
    await writeCredentials(credentials({ expires_at: Date.now() - 1_000 }));
    const counter = { refreshes: 0 };
    const fetchFn = refreshFetch(counter);

    const results = await Promise.all(Array.from({ length: 6 }, () => ensureAccessToken(fetchFn)));
    expect(counter.refreshes).toBe(1);
    expect(new Set(results.map((result) => result.access_token))).toEqual(new Set([REFRESHED_ACCESS]));
  });

  it('rotates once for concurrent OAuth token-provider calls', async () => {
    await writeCredentials(credentials({ expires_at: Date.now() - 1_000 }));
    const counter = { refreshes: 0 };
    const provider = createOAuthTokenProvider({ baseUrl: SERVER, fetchFn: refreshFetch(counter) });

    const tokens = await Promise.all(Array.from({ length: 4 }, () => provider.getToken()));
    expect(counter.refreshes).toBe(1);
    expect(new Set(tokens)).toEqual(new Set([REFRESHED_ACCESS]));
  });

  it('turns a revoked refresh token into actionable login guidance', async () => {
    await writeCredentials(credentials({ expires_at: Date.now() - 1_000 }));
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/.well-known/oauth-authorization-server')) return new Response('', { status: 404 });
      if (url.endsWith('/oauth/token')) {
        return json(
          {
            error: 'invalid_grant',
            error_description: 'Refresh token reuse detected: the entire token family was revoked.',
          },
          400,
        );
      }
      throw new Error(`unexpected request to ${url}`);
    };

    await expect(ensureAccessToken(fetchFn)).rejects.toThrow(
      /Session expired .*Run `curio-mcp login --url https:\/\/curio\.example\.com` again/,
    );
    const provider = createOAuthTokenProvider({ baseUrl: SERVER, fetchFn });
    await expect(provider.getToken()).rejects.toThrow(/curio-mcp login/);
    await expect(provider.refreshAfterUnauthorized('curio_expired_access_token')).rejects.toThrow(
      /curio-mcp login/,
    );
  });

  it('keeps a static token provider compatible (no refresh, no stored profile)', async () => {
    const provider = createStaticTokenProvider('  curio_static_token  ', `${SERVER}/`);
    expect(provider.mode).toBe('static');
    expect(await provider.getToken()).toBe('curio_static_token');
    expect(await provider.getBaseUrl()).toBe(SERVER);
    expect(await provider.refreshAfterUnauthorized('curio_static_token')).toBeNull();
  });
});

describe('redirect safety', () => {
  it('refuses a cross-origin redirect without sending the bearer token there', async () => {
    const seen: { url: string; authorization: string | null }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      seen.push({ url, authorization: new Headers(init?.headers).get('authorization') });
      if (url === `${SERVER}/api/v1/me`) {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/collect' } });
      }
      return json({ stolen: true });
    };

    const provider = createStaticTokenProvider('curio_secret_static_token', SERVER);
    await expect(authorizedFetch(provider, '/api/v1/me', {}, fetchFn)).rejects.toThrow(
      /Refusing to follow a redirect to https:\/\/evil\.example/,
    );
    expect(seen.map((entry) => entry.url)).toEqual([`${SERVER}/api/v1/me`]);
  });

  it('refuses absolute paths pointing at another origin before sending anything', async () => {
    const seen: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      seen.push(String(input));
      return json({});
    };
    await expect(
      safeFetch(SERVER, 'https://evil.example/collect', {}, fetchFn),
    ).rejects.toThrow(/Refusing to send Curio credentials to https:\/\/evil\.example/);
    expect(seen).toEqual([]);
  });

  it('refuses to replay a mutation after a same-origin redirect', async () => {
    const seen: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      seen.push(url);
      if (url === `${SERVER}/api/v1/artifacts`) {
        return new Response(null, { status: 307, headers: { location: '/api/v1/artifacts-moved' } });
      }
      return json({ ok: true });
    };

    await expect(
      authorizedFetch(
        createStaticTokenProvider('curio_secret_static_token', SERVER),
        '/api/v1/artifacts',
        { method: 'POST', body: '{}' },
        fetchFn,
      ),
    ).rejects.toThrow(/Refusing to replay POST \/api\/v1\/artifacts after a redirect/);
    expect(seen).toEqual([`${SERVER}/api/v1/artifacts`]);
  });

  it('follows same-origin GET redirects with the authorization header intact', async () => {
    const seen: { url: string; authorization: string | null }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      seen.push({ url, authorization: new Headers(init?.headers).get('authorization') });
      if (url === `${SERVER}/api/v1/me`) {
        return new Response(null, { status: 302, headers: { location: '/api/v1/me?moved=1' } });
      }
      return json({ authenticated: true });
    };

    const response = await authorizedFetch(
      createStaticTokenProvider('curio_secret_static_token', SERVER),
      '/api/v1/me',
      {},
      fetchFn,
    );
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.url).toBe(`${SERVER}/api/v1/me?moved=1`);
    expect(seen[1]?.authorization).toBe('Bearer curio_secret_static_token');
  });
});

describe('proxy authorizedFetch hook', () => {
  function runHook(
    hook: (path: string, init: RequestInit) => Promise<Response>,
  ): Promise<{ stdout: string; stderr: string; requests: { path: string; init: RequestInit }[] }> {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '';
    let err = '';
    stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString();
    });
    const requests: { path: string; init: RequestInit }[] = [];
    const proxy = runProxy({
      url: SERVER,
      authorizedFetch: async (requestPath, init) => {
        requests.push({ path: requestPath, init });
        return hook(requestPath, init);
      },
      authMode: 'oauth',
      stdin,
      stdout,
      stderr,
    });
    stdin.end(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'proxy-auth-test' } },
      })}\n`,
    );
    return proxy.done.then(() => ({ stdout: out, stderr: err, requests }));
  }

  it('routes stdio requests through the hook instead of a static token', async () => {
    const result = await runHook(async () =>
      json({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'curio' } } }),
    );
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]?.path).toBe('/mcp');
    expect(new Headers(result.requests[0]?.init.headers).get('authorization')).toBeNull();
    expect(JSON.parse(result.stdout)).toMatchObject({ id: 1, result: { serverInfo: { name: 'curio' } } });
  });

  it('reports OAuth login guidance for a 401 with a JSON error body', async () => {
    const result = await runHook(async () =>
      json({ error: 'invalid_token', message: 'expired' }, 401),
    );
    const payload = JSON.parse(result.stdout) as { error?: { message?: string } };
    expect(payload.error?.message).toMatch(/curio-mcp login --url https:\/\/curio\.example\.com/);
    // The token never appears in protocol output or diagnostics.
    expect(result.stdout).not.toContain('curio_');
    expect(result.stderr).not.toContain('curio_');
  });

  it('surfaces refresh failure guidance as a JSON-RPC error', async () => {
    const result = await runHook(async () => {
      throw new Error('Session expired (invalid_grant). Run `curio-mcp login --url https://curio.example.com` again.');
    });
    const payload = JSON.parse(result.stdout) as { error?: { message?: string } };
    expect(payload.error?.message).toMatch(/curio-mcp login/);
  });
});

describe('doctor diagnostics', () => {
  it('redacts credential-shaped values from free-form text', () => {
    const redacted = redactDiagnostic(
      'Authorization: Bearer curio_abcd_supersecretvalue and refresh_token="curio_refresh_supersecret" ' +
        'access_token: curio_access_supersecret jwt eyJabcdefgh.ijklmnop.qrstuvwx',
    );
    expect(redacted).not.toContain('supersecret');
    expect(redacted).not.toContain('eyJabcdefgh');
    expect(redacted).toContain('[redacted]');
  });

  it('probes reachability, auth, scopes and MCP capabilities without mutations or leaks', async () => {
    const token = 'curio_leak_access_secret';
    const calls: { method: string; url: string }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url });
      if (url.endsWith('/api/v1/me')) {
        const authorization = new Headers(init?.headers).get('authorization');
        if (!authorization) return json({ authenticated: false }, 401);
        return json({
          authenticated: true,
          user: { email: 'doctor@example.com' },
          token: { scopes: ['curio:read', 'curio:write', 'curio:comment'] },
          // A hostile/verbose server echo must never reach doctor output.
          access_token: token,
        });
      }
      if (url.endsWith('/mcp') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { id: number | string; method: string };
        if (body.method === 'server/discover') {
          return json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              supportedVersions: ['2026-07-28'],
              capabilities: { tools: {}, resources: { subscribe: true } },
            },
          });
        }
        if (body.method === 'initialize') {
          return json(
            {
              jsonrpc: '2.0',
              id: body.id,
              result: {
                serverInfo: { name: 'curio', version: '1.0.0' },
                capabilities: { tools: {}, resources: { subscribe: true } },
              },
            },
            200,
            { 'mcp-session-id': 'session-1' },
          );
        }
        if (body.method === 'tools/list') {
          return json({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'curio_get' }, { name: 'curio_create' }] },
          });
        }
      }
      if (url.endsWith('/mcp') && method === 'DELETE') return new Response(null, { status: 204 });
      throw new Error(`unexpected request ${method} ${url}`);
    };

    let output = '';
    const code = await runDoctor({
      baseUrl: SERVER,
      token,
      fetchFn,
      writeOut: (text) => {
        output += text;
      },
    });

    expect(code).toBe(0);
    expect(output).toContain('[ok]   reachability');
    expect(output).toContain('[ok]   auth: Authenticated as doctor@example.com');
    expect(output).toContain('[ok]   scopes');
    expect(output).toContain('[ok]   mcp: MCP curio 1.0.0 initialized');
    expect(output).toContain('[ok]   protocol: Server supports MCP protocol versions: 2026-07-28.');
    expect(output).toContain('2 MCP tools visible');
    expect(output).not.toContain(token);
    // Read-only probe: server/discover, initialize and tools/list only (no mutation verbs).
    expect(calls.filter((call) => call.method === 'POST').map((call) => call.url)).toEqual([
      `${SERVER}/mcp`,
      `${SERVER}/mcp`,
      `${SERVER}/mcp`,
    ]);
  });

  it('reports an older server without server/discover as ok and keeps the --json shape', async () => {
    const token = 'curio_older_access_secret';
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/api/v1/me')) {
        return json({
          authenticated: true,
          user: { email: 'doctor@example.com' },
          token: { scopes: ['curio:read', 'curio:write', 'curio:comment'] },
        });
      }
      if (url.endsWith('/mcp') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { id: number | string; method: string };
        if (body.method === 'server/discover') {
          return json(
            {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32000, message: 'Bad Request: Server not initialized' },
            },
            400,
          );
        }
        if (body.method === 'initialize') {
          return json(
            {
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-06-18',
                serverInfo: { name: 'curio', version: '0.9.0' },
                capabilities: { tools: {} },
              },
            },
            200,
            { 'mcp-session-id': 'legacy-session' },
          );
        }
        if (body.method === 'tools/list') {
          return json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'curio_get' }] } });
        }
      }
      if (url.endsWith('/mcp') && method === 'DELETE') return new Response(null, { status: 204 });
      throw new Error(`unexpected request ${method} ${url}`);
    };

    let output = '';
    const code = await runDoctor({
      baseUrl: SERVER,
      token,
      fetchFn,
      json: true,
      writeOut: (text) => {
        output += text;
      },
    });

    expect(code).toBe(0);
    const report = JSON.parse(output) as {
      ok: boolean;
      checks: { name: string; level: string; detail: string }[];
    };
    expect(report.ok).toBe(true);
    expect(Object.keys(report).sort()).toEqual(['checks', 'ok']);
    const protocol = report.checks.find((check) => check.name === 'protocol');
    expect(protocol?.level).toBe('ok');
    expect(protocol?.detail).toMatch(/older mcp server/i);
    expect(protocol?.detail).toMatch(/server\/discover/i);
    expect(report.checks.some((check) => check.level === 'error')).toBe(false);
    expect(output).not.toContain(token);
  });

  it('redacts a token quoted in a request failure', async () => {
    const token = 'curio_leak_access_secret';
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v1/me') && !new Headers(init?.headers).get('authorization')) {
        return json({ authenticated: false }, 401);
      }
      throw new Error(`upstream rejected Bearer ${token}`);
    };

    let output = '';
    const code = await runDoctor({
      baseUrl: SERVER,
      token,
      fetchFn,
      probeMcp: false,
      writeOut: (text) => {
        output += text;
      },
    });

    expect(code).toBe(1);
    expect(output).toContain('[FAIL] auth');
    expect(output).not.toContain(token);
    expect(output).toContain('[redacted]');
  });
});

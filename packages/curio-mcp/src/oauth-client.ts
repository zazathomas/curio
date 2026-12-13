/**
 * OAuth 2.1 client for the Curio CLI (AI-1, AI-3).
 *
 * `curio login` runs the authorization code + PKCE S256 loopback flow (RFC 7636) or the
 * device authorization grant (RFC 8628) on headless machines. Access tokens live 15 minutes;
 * refresh tokens rotate and are stored with 0600 permissions.
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import {
  credentialsDir,
  credentialsLockPath,
  normalizeServerUrl,
  readCredentials,
  writeCredentials,
  type StoredCredentials,
} from './credentials.js';

export interface OAuthMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  device_authorization_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
}

export const DEFAULT_SCOPE = 'curio:read curio:write curio:export curio:comment';

export interface TokenSet {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
  artifact_scope?: string[];
}

export class CliAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliAuthError';
  }
}

type FetchLike = typeof fetch;

function fetchImpl(override?: FetchLike): FetchLike {
  return override ?? fetch;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;

/**
 * Fetch that never sends Curio credentials to another origin.
 *
 * Redirects are handled manually: same-origin `GET`/`HEAD` hops are followed, while a
 * cross-origin `Location`, a scheme downgrade, or a redirected mutation is refused with an
 * actionable error. OAuth metadata, token exchanges, doctor probes and API calls all route
 * through this helper so a hostile or misconfigured server cannot harvest a bearer token or a
 * rotating refresh token by redirecting the request.
 */
export async function safeFetch(
  baseUrl: string,
  input: string,
  init: RequestInit = {},
  fetchFn: FetchLike = fetch,
): Promise<Response> {
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  // Connector paths are rooted at the configured application, not the host root.
  const initial = new URL(input.startsWith('/') && !input.startsWith('//') ? '.' + input : input, base);
  const checkPath = (url: URL): void => {
    if (!url.pathname.startsWith(base.pathname) || url.username || url.password) {
      throw new CliAuthError('Refusing a request outside the configured Curio server path. Check CURIO_URL.');
    }
  };
  if (initial.origin !== base.origin) {
    throw new CliAuthError(
      `Refusing to send Curio credentials to ${initial.origin}: they are only sent to ${base.origin}.`,
    );
  }

  checkPath(initial);
  let url = initial.href;
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  let headers = new Headers(init.headers ?? {});

  for (let remaining = MAX_REDIRECTS; ; remaining -= 1) {
    // `redirect: 'manual'` is forced after the spread so a caller cannot opt back into
    // automatic cross-origin redirects (which would replay Authorization at the target).
    const response = await fetchFn(url, { ...init, method, headers, body, redirect: 'manual' });
    if (!REDIRECT_STATUSES.has(response.status)) return response;

    const location = response.headers.get('location');
    if (!location) return response;
    await response.body?.cancel().catch(() => undefined);

    const next = new URL(location, url);
    if (next.origin !== base.origin) {
      throw new CliAuthError(
        `Refusing to follow a redirect to ${next.origin}: Curio credentials are only sent to ${base.origin}. ` +
          'Point CURIO_URL at the final server URL instead.',
      );
    }
    checkPath(next);
    if (method !== 'GET' && method !== 'HEAD') {
      throw new CliAuthError(
        `Refusing to replay ${method} ${new URL(url).pathname} after a redirect to ${next.pathname}; ` +
          'point CURIO_URL at the final server URL instead.',
      );
    }
    if (remaining <= 0) {
      throw new CliAuthError(`Too many redirects while calling ${base.origin} (limit ${MAX_REDIRECTS}).`);
    }

    url = next.href;
    body = undefined;
    headers = new Headers(headers);
    headers.delete('content-type');
    headers.delete('content-length');
    headers.delete('transfer-encoding');
    if (response.status === 303) method = 'GET';
  }
}

export async function discover(baseUrl: string, fetchFn?: FetchLike): Promise<OAuthMetadata> {
  const base = normalizeServerUrl(baseUrl);
  try {
    const response = await safeFetch(
      base,
      `${base}/.well-known/oauth-authorization-server`,
      { headers: { accept: 'application/json' } },
      fetchImpl(fetchFn),
    );
    if (response.ok) {
      const metadata = (await response.json()) as OAuthMetadata;
      if (normalizeServerUrl(metadata.issuer) !== base) {
        throw new CliAuthError('Curio OAuth discovery issuer does not match the configured server profile.');
      }
      return { ...metadata, issuer: base };
    }
  } catch (error) {
    if (error instanceof CliAuthError) throw error;
    /* fall back to conventional endpoints below */
  }
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    device_authorization_endpoint: `${base}/oauth/device`,
    registration_endpoint: `${base}/oauth/register`,
  };
}

export async function registerClient(
  metadata: OAuthMetadata,
  redirectUris: string[],
  fetchFn?: FetchLike,
): Promise<string> {
  const endpoint = metadata.registration_endpoint ?? `${metadata.issuer}/oauth/register`;
  const response = await safeFetch(
    metadata.issuer,
    endpoint,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_name: 'curio CLI', redirect_uris: redirectUris }),
    },
    fetchImpl(fetchFn),
  );
  const body = (await response.json().catch(() => ({}))) as { client_id?: string; error_description?: string };
  if (!response.ok || !body.client_id) {
    throw new CliAuthError(`Client registration failed: ${body.error_description ?? response.status}`);
  }
  return body.client_id;
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function tokenRequest(
  metadata: OAuthMetadata,
  payload: Record<string, string>,
  fetchFn?: FetchLike,
): Promise<{ ok: true; tokens: TokenSet } | { ok: false; error: string; description: string; status: number }> {
  let response: Response;
  try {
    response = await safeFetch(
      metadata.issuer,
      metadata.token_endpoint,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(payload).toString(),
      },
      fetchImpl(fetchFn),
    );
  } catch (error) {
    return {
      ok: false,
      error: 'request_failed',
      description: error instanceof Error ? error.message : String(error),
      status: 0,
    };
  }
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    return {
      ok: false,
      error: typeof body.error === 'string' ? body.error : 'token_error',
      description: typeof body.error_description === 'string' ? body.error_description : `HTTP ${response.status}`,
      status: response.status,
    };
  }
  // SAFETY: a 2xx /oauth/token response is the RFC 6749 token object; the CLI only reads
  // the snake_case fields the Curio server always returns.
  return { ok: true, tokens: body as unknown as TokenSet };
}

function credentialsFrom(baseUrl: string, clientId: string, tokens: TokenSet): StoredCredentials {
  return {
    base_url: baseUrl.replace(/\/+$/, ''),
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expires_at: Date.now() + Math.max(60, tokens.expires_in) * 1000,
    scopes: tokens.scope.split(/\s+/).filter((value) => value.length > 0),
    artifact_scope: tokens.artifact_scope ?? null,
    client_id: clientId,
    obtained_at: Date.now(),
  };
}

function defaultOpenBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    /* the URL is always printed; opening the browser is best-effort */
  }
  process.stderr.write(`Open this URL to continue:\n${url}\n`);
}

export interface LoginPkceOptions {
  baseUrl: string;
  scope?: string;
  artifactScope?: string | undefined;
  openUrl?: (url: string) => void | Promise<void>;
  timeoutMs?: number;
  fetchFn?: FetchLike;
}

/** Authorization code + PKCE with a loopback redirect (RFC 8252). */
export async function loginPkce(options: LoginPkceOptions): Promise<StoredCredentials> {
  const metadata = await discover(options.baseUrl, options.fetchFn);
  const state = randomBytes(16).toString('base64url');
  const { verifier, challenge } = pkcePair();

  let resolveCode: (result: { code?: string; error?: string; state?: string }) => void = () => undefined;
  const received = new Promise<{ code?: string; error?: string; state?: string }>((resolve) => {
    resolveCode = resolve;
  });

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      response.writeHead(404).end('Not found');
      return;
    }
    const result = {
      ...(url.searchParams.get('code') ? { code: url.searchParams.get('code') as string } : {}),
      ...(url.searchParams.get('error') ? { error: url.searchParams.get('error') as string } : {}),
      ...(url.searchParams.get('state') ? { state: url.searchParams.get('state') as string } : {}),
    };
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
      '<!doctype html><html><body style="font-family:system-ui;padding:2rem">' +
        '<h1>Curio CLI signed in</h1><p>You can close this window and return to the terminal.</p></body></html>',
    );
    resolveCode(result);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  try {
    const clientId = await registerClient(metadata, [redirectUri], options.fetchFn);
    const authorizeUrl = new URL(metadata.authorization_endpoint);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', clientId);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('code_challenge', challenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('scope', options.scope ?? DEFAULT_SCOPE);
    authorizeUrl.searchParams.set('state', state);
    if (options.artifactScope) authorizeUrl.searchParams.set('artifact_scope', options.artifactScope);

    await (options.openUrl ?? defaultOpenBrowser)(authorizeUrl.toString());

    const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
    const result = await Promise.race([
      received,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new CliAuthError('Timed out waiting for the browser callback.')), timeoutMs),
      ),
    ]);
    if (result.error) throw new CliAuthError(`Authorization failed: ${result.error}`);
    if (!result.code) throw new CliAuthError('The callback did not include an authorization code.');
    if (result.state !== state) throw new CliAuthError('State mismatch in the OAuth callback; refusing the code.');

    const exchanged = await tokenRequest(
      metadata,
      {
        grant_type: 'authorization_code',
        client_id: clientId,
        code: result.code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      },
      options.fetchFn,
    );
    if (!exchanged.ok) throw new CliAuthError(`Token exchange failed: ${exchanged.description}`);
    const credentials = credentialsFrom(options.baseUrl, clientId, exchanged.tokens);
    await writeCredentials(credentials);
    return credentials;
  } finally {
    server.close();
  }
}

export interface LoginDeviceOptions {
  baseUrl: string;
  scope?: string;
  artifactScope?: string | undefined;
  /** Called with the code to show the user; may approve programmatically in tests. */
  onUserCode?: (info: { user_code: string; verification_uri: string; verification_uri_complete: string }) => void | Promise<void>;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  /** Test aid: overrides the server-provided polling interval. */
  intervalMs?: number;
}

/** Device authorization grant (RFC 8628) for headless terminals. */
export async function loginDevice(options: LoginDeviceOptions): Promise<StoredCredentials> {
  const metadata = await discover(options.baseUrl, options.fetchFn);
  const clientId = await registerClient(metadata, ['http://127.0.0.1:0/callback'], options.fetchFn);
  const deviceResponse = await safeFetch(
    metadata.issuer,
    metadata.device_authorization_endpoint,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        client_id: clientId,
        scope: options.scope ?? DEFAULT_SCOPE,
        ...(options.artifactScope ? { artifact_scope: options.artifactScope } : {}),
      }).toString(),
    },
    fetchImpl(options.fetchFn),
  );
  const device = (await deviceResponse.json().catch(() => ({}))) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    interval?: number;
    error_description?: string;
  };
  if (!deviceResponse.ok || !device.device_code || !device.user_code) {
    throw new CliAuthError(`Device authorization failed: ${device.error_description ?? deviceResponse.status}`);
  }
  const info = {
    user_code: device.user_code,
    verification_uri: device.verification_uri ?? `${metadata.issuer}/device`,
    verification_uri_complete: device.verification_uri_complete ?? `${metadata.issuer}/device`,
  };
  if (options.onUserCode) {
    await options.onUserCode(info);
  } else {
    process.stderr.write(
      `To sign in, open ${info.verification_uri} and enter code ${info.user_code}\n` +
        `Or visit ${info.verification_uri_complete}\n`,
    );
  }

  let intervalMs = options.intervalMs ?? Math.max(1, device.interval ?? 5) * 1000;
  const deadline = Date.now() + (options.timeoutMs ?? 10 * 60 * 1000);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    const polled = await tokenRequest(
      metadata,
      {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: clientId,
        device_code: device.device_code,
      },
      options.fetchFn,
    );
    if (polled.ok) {
      const credentials = credentialsFrom(options.baseUrl, clientId, polled.tokens);
      await writeCredentials(credentials);
      return credentials;
    }
    if (polled.error === 'authorization_pending') continue;
    if (polled.error === 'slow_down') {
      intervalMs += 5000;
      continue;
    }
    throw new CliAuthError(`Device login failed: ${polled.description}`);
  }
  throw new CliAuthError('Timed out waiting for device approval.');
}

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 15_000;

// Install a nonempty, private directory atomically. Each owner removes only its own
// nonce-named marker, so a delayed cleanup cannot unlink a successor's lock.
async function releaseLock(lock: string, marker: string): Promise<void> {
  try {
    await rm(lock + '/' + marker);
    await rmdir(lock);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

async function reapAbandonedLock(lock: string): Promise<void> {
  try {
    const [marker] = await readdir(lock);
    const match = marker?.match(/^(\d+)-[a-f0-9]{24}$/);
    if (!marker || !match) return;
    const info = await stat(lock + '/' + marker);
    if (Date.now() - info.mtimeMs <= LOCK_STALE_MS) return;
    try {
      process.kill(Number(match[1]), 0); // A slow live refresh must never lose ownership.
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') await releaseLock(lock, marker);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function withCredentialsLock<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  await mkdir(credentialsDir(), { recursive: true, mode: 0o700 });
  const lock = credentialsLockPath();
  const marker = process.pid + '-' + randomBytes(12).toString('hex');
  const staging = lock + '.' + marker;
  await mkdir(staging, { mode: 0o700 });
  try {
    await writeFile(staging + '/' + marker, '', { flag: 'wx', mode: 0o600 });
    for (;;) {
      signal.throwIfAborted();
      try {
        await rename(staging, lock);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(code ?? '')) throw error;
        await reapAbandonedLock(lock);
        await delay(25 + Math.floor(Math.random() * 50), undefined, { signal });
      }
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  try {
    signal.throwIfAborted();
    return await fn();
  } finally {
    await releaseLock(lock, marker);
  }
}

export interface EnsureAccessTokenOptions {
  signal?: AbortSignal | undefined;
  /** Force a refresh only when the stored access token still equals this stale value. */
  forceIfToken?: string | undefined;
  /** Minimum remaining validity before refreshing (default: 60_000 ms). */
  minTtlMs?: number | undefined;
}

/** Refresh the stored access token when it is about to expire (15-minute lifetime). */
export async function ensureAccessToken(
  fetchFn?: FetchLike,
  options?: EnsureAccessTokenOptions,
): Promise<StoredCredentials> {
  const minTtlMs = options?.minTtlMs ?? 60_000;
  const forceIfToken = options?.forceIfToken;

  const initial = await readCredentials();
  if (!initial) throw new CliAuthError('Not signed in. Run `curio-mcp login --url <curio-url>` first.');
  const needsRefresh =
    initial.expires_at - Date.now() <= minTtlMs ||
    (forceIfToken !== undefined && initial.access_token === forceIfToken);
  if (!needsRefresh) return initial;

  const deadline = AbortSignal.timeout(LOCK_TIMEOUT_MS);
  const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const boundedFetch: FetchLike = (url, init) => {
    signal.throwIfAborted();
    return fetchImpl(fetchFn)(url, { ...init, signal });
  };
  return withCredentialsLock(signal, async () => {
    // Re-read inside the lock: another concurrent caller or daemon may have already refreshed.
    const credentials = await readCredentials();
    if (!credentials) throw new CliAuthError('Not signed in. Run `curio-mcp login --url <curio-url>` first.');
    if (credentials.base_url !== initial.base_url || credentials.client_id !== initial.client_id) {
      throw new CliAuthError('The saved Curio profile changed. Retry with the selected profile.');
    }
    const stillNeedsRefresh =
      credentials.expires_at - Date.now() <= minTtlMs ||
      (forceIfToken !== undefined && credentials.access_token === forceIfToken);
    if (!stillNeedsRefresh) return credentials;

    const metadata = await discover(credentials.base_url, boundedFetch);
    const refreshed = await tokenRequest(
      metadata,
      {
        grant_type: 'refresh_token',
        client_id: credentials.client_id,
        refresh_token: credentials.refresh_token,
      },
      boundedFetch,
    );
    if (!refreshed.ok) {
      throw new CliAuthError(
        `Session expired (${refreshed.description}). Run \`curio-mcp login --url ${credentials.base_url}\` again.`,
      );
    }
    const next: StoredCredentials = {
      ...credentials,
      access_token: refreshed.tokens.access_token,
      refresh_token: refreshed.tokens.refresh_token,
      expires_at: Date.now() + Math.max(60, refreshed.tokens.expires_in) * 1000,
      scopes: refreshed.tokens.scope.split(/\s+/).filter((value) => value.length > 0),
      artifact_scope: refreshed.tokens.artifact_scope ?? credentials.artifact_scope,
    };
    const latest = await readCredentials();
    if (!latest || latest.base_url !== credentials.base_url || latest.client_id !== credentials.client_id ||
        latest.refresh_token !== credentials.refresh_token || latest.access_token !== credentials.access_token) {
      throw new CliAuthError('The saved Curio credentials changed during refresh. Retry with the selected profile.');
    }
    await writeCredentials(next);
    return next;
  });
}

export interface ApiResponseInit {
  method?: string;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
}

/**
 * Authorized request that returns the raw `Response`, for binary or streamed payloads.
 *
 * Only a `401` is replayed (after one coordinated profile refresh): the server rejected the
 * request before doing any work, so a retry cannot duplicate a write. Network failures,
 * timeouts and `5xx` responses are returned as-is so callers never retry an uncertain
 * mutation.
 */
export async function apiResponse(
  path: string,
  init: ApiResponseInit = {},
  fetchFn?: FetchLike,
): Promise<Response> {
  const call = async (credentials: StoredCredentials): Promise<Response> =>
    safeFetch(
      credentials.base_url,
      `${credentials.base_url}${path}`,
      {
        method: init.method ?? 'GET',
        headers: { ...init.headers, authorization: `Bearer ${credentials.access_token}` },
        ...(init.body === undefined ? {} : { body: init.body as BodyInit }),
      },
      fetchImpl(fetchFn),
    );

  let credentials = await ensureAccessToken(fetchFn);
  const response = await call(credentials);
  if (response.status !== 401) return response;
  await response.body?.cancel().catch(() => undefined);
  credentials = await ensureAccessToken(fetchFn, { forceIfToken: credentials.access_token });
  return call(credentials);
}

/** Authorized JSON request with one transparent refresh-and-retry on 401. */
export async function apiRequest<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
  fetchFn?: FetchLike,
): Promise<T> {
  const call = async (credentials: StoredCredentials): Promise<Response> =>
    safeFetch(
      credentials.base_url,
      `${credentials.base_url}${path}`,
      {
        method: init.method ?? 'GET',
        headers: {
          authorization: `Bearer ${credentials.access_token}`,
          accept: 'application/json',
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      fetchImpl(fetchFn),
    );

  let credentials = await ensureAccessToken(fetchFn);
  let response = await call(credentials);
  if (response.status === 401) {
    try {
      credentials = await ensureAccessToken(fetchFn, { forceIfToken: credentials.access_token });
      response = await call(credentials);
    } catch {
      /* fall through to the 401 response handling below */
    }
  }
  const body = (await response.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!response.ok) {
    throw new Error(`${body.error ?? 'request_failed'}: ${body.message ?? response.status}`);
  }
  return body;
}

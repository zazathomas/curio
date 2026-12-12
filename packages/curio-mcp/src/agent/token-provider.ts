/**
 * Unified token provider for always-on Curio agent daemons: supports either a static
 * `CURIO_TOKEN` API key or auto-refreshing OAuth 2.1 credentials via `ensureAccessToken()`.
 *
 * Credentials are bound to one exact server profile. An explicit URL (`--url`/`CURIO_URL`) is
 * matched against the saved profile before any token is used, so a token minted by server A is
 * never sent to server B. Explicit `CURIO_TOKEN` wins over saved OAuth credentials and must be
 * paired with an explicit URL so it is never guessed against a saved profile.
 */

import { credentialsPath, normalizeServerUrl, readCredentials, type StoredCredentials } from '../credentials.js';
import { CliAuthError, ensureAccessToken, safeFetch } from '../oauth-client.js';

export type FetchLike = typeof fetch;

export interface TokenProvider {
  readonly mode: 'static' | 'oauth';
  getBaseUrl(): Promise<string>;
  getToken(signal?: AbortSignal): Promise<string>;
  /** Called after HTTP 401; returns a freshly rotated access token or null for static tokens. */
  refreshAfterUnauthorized(staleToken: string, signal?: AbortSignal): Promise<string | null>;
}

function normalizeUrl(url: string): string {
  try {
    return normalizeServerUrl(url);
  } catch (error) {
    throw new CliAuthError(error instanceof Error ? error.message : String(error));
  }
}

function loginHint(baseUrl: string | null | undefined): string {
  return `Run \`curio-mcp login --url ${baseUrl ?? '<curio-url>'}\` to sign in.`;
}

/**
 * Refuse to use a saved profile for a different server. Compared after URL normalization so
 * `https://curio.example.com/` and `https://curio.example.com` are the same profile.
 */
function assertMatchingProfile(stored: StoredCredentials, requested: string | null): void {
  if (!requested) return;
  let saved: string;
  try {
    saved = normalizeServerUrl(stored.base_url);
  } catch {
    throw new CliAuthError(
      `Saved credentials have an invalid base URL. Run \`curio-mcp login --url ${requested}\` to sign in again.`,
    );
  }
  if (saved === requested) return;
  throw new CliAuthError(
    `Saved OAuth credentials are for ${saved}, but this process is configured for ${requested}. ` +
      `${loginHint(requested)} Or pass CURIO_TOKEN + CURIO_URL to use an API token ` +
      `(or remove ${credentialsPath()} to forget the saved profile).`,
  );
}

export function createStaticTokenProvider(token: string, baseUrl: string): TokenProvider {
  const cleanToken = token.trim();
  if (!cleanToken) {
    throw new CliAuthError('CURIO_TOKEN is empty.');
  }
  const cleanUrl = normalizeUrl(baseUrl);
  return {
    mode: 'static',
    getBaseUrl: async () => cleanUrl,
    getToken: async () => cleanToken,
    refreshAfterUnauthorized: async () => null,
  };
}

export interface OAuthTokenProviderOptions {
  baseUrl?: string | undefined;
  fetchFn?: FetchLike | undefined;
}

export function createOAuthTokenProvider(options: OAuthTokenProviderOptions = {}): TokenProvider {
  const overrideUrl = options.baseUrl ? normalizeUrl(options.baseUrl) : null;

  const storedProfile = async (): Promise<StoredCredentials> => {
    const stored = await readCredentials();
    if (!stored) {
      throw new CliAuthError(`Not signed in. ${loginHint(overrideUrl)}`);
    }
    assertMatchingProfile(stored, overrideUrl);
    return stored;
  };

  return {
    mode: 'oauth',
    getBaseUrl: async () => {
      if (overrideUrl) {
        await storedProfile();
        return overrideUrl;
      }
      const credentials = await storedProfile();
      return normalizeUrl(credentials.base_url);
    },
    getToken: async (signal) => {
      await storedProfile();
      const credentials = await ensureAccessToken(options.fetchFn, { signal });
      assertMatchingProfile(credentials, overrideUrl);
      return credentials.access_token;
    },
    refreshAfterUnauthorized: async (staleToken: string, signal) => {
      await storedProfile();
      const credentials = await ensureAccessToken(options.fetchFn, { forceIfToken: staleToken, signal });
      assertMatchingProfile(credentials, overrideUrl);
      return credentials.access_token;
    },
  };
}

export interface CreateTokenProviderOptions {
  token?: string | undefined;
  baseUrl?: string | undefined;
  fetchFn?: FetchLike | undefined;
}

export async function createTokenProvider(
  options: CreateTokenProviderOptions = {},
): Promise<TokenProvider> {
  // Explicit credentials (argument or environment) always win over a saved OAuth profile.
  const staticToken = options.token?.trim() || process.env.CURIO_TOKEN?.trim();
  const explicitUrl = options.baseUrl?.trim() || process.env.CURIO_URL?.trim();

  if (staticToken) {
    // A static token is never guessed against a saved profile: it must name its server so we
    // cannot send it to an unrelated origin.
    if (!explicitUrl) {
      throw new CliAuthError(
        'CURIO_URL is required when using CURIO_TOKEN (set CURIO_URL, pass --url, or set "url" in agents.json).',
      );
    }
    return createStaticTokenProvider(staticToken, explicitUrl);
  }

  const requestedUrl = explicitUrl ? normalizeUrl(explicitUrl) : null;
  const stored = await readCredentials();
  if (!stored) {
    throw new CliAuthError(
      `Not signed in and CURIO_TOKEN is not set. ${loginHint(requestedUrl)} ` +
        'Or set CURIO_TOKEN + CURIO_URL to use an API token.',
    );
  }
  assertMatchingProfile(stored, requestedUrl);

  return createOAuthTokenProvider({
    baseUrl: requestedUrl ?? normalizeUrl(stored.base_url),
    fetchFn: options.fetchFn,
  });
}

/**
 * Authorized fetch with one transparent refresh-and-retry on 401. Redirects are restricted to
 * the configured origin by `safeFetch`, so a bearer token is never replayed to another server.
 */
export async function authorizedFetch(
  provider: TokenProvider,
  reqPath: string,
  init: RequestInit = {},
  fetchFn: FetchLike = fetch,
): Promise<Response> {
  const baseUrl = await provider.getBaseUrl();
  const send = async (token: string): Promise<Response> => {
    const headers = new Headers(init.headers ?? {});
    headers.set('authorization', `Bearer ${token}`);
    return safeFetch(baseUrl, reqPath, { ...init, headers }, fetchFn);
  };

  const token = await provider.getToken(init.signal ?? undefined);
  const response = await send(token);
  if (response.status !== 401) return response;

  const refreshed = await provider.refreshAfterUnauthorized(token, init.signal ?? undefined);
  if (!refreshed) return response;
  await response.body?.cancel().catch(() => undefined);
  return send(refreshed);
}

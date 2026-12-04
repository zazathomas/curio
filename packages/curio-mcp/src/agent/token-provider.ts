/**
 * Unified token provider for always-on Curio agent daemons: supports either a static
 * `CURIO_TOKEN` API key or auto-refreshing OAuth 2.1 credentials via `ensureAccessToken()`.
 */

import { readCredentials } from '../credentials.js';
import { CliAuthError, ensureAccessToken } from '../oauth-client.js';

export type FetchLike = typeof fetch;

export interface TokenProvider {
  readonly mode: 'static' | 'oauth';
  getBaseUrl(): Promise<string>;
  getToken(): Promise<string>;
  /** Called after HTTP 401; returns a freshly rotated access token or null for static tokens. */
  refreshAfterUnauthorized(staleToken: string): Promise<string | null>;
}

function normalizeUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(trimmed)) {
    throw new CliAuthError(`Curio URL must start with http:// or https:// (received "${url}").`);
  }
  return trimmed;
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
  return {
    mode: 'oauth',
    getBaseUrl: async () => {
      if (overrideUrl) return overrideUrl;
      const credentials = await ensureAccessToken(options.fetchFn);
      return normalizeUrl(credentials.base_url);
    },
    getToken: async () => {
      const credentials = await ensureAccessToken(options.fetchFn);
      return credentials.access_token;
    },
    refreshAfterUnauthorized: async (staleToken: string) => {
      const credentials = await ensureAccessToken(options.fetchFn, { forceIfToken: staleToken });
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
  const staticToken = options.token?.trim() || process.env.CURIO_TOKEN?.trim();
  const explicitUrl = options.baseUrl?.trim() || process.env.CURIO_URL?.trim();

  if (staticToken) {
    if (!explicitUrl) {
      throw new CliAuthError(
        'CURIO_URL is required when using CURIO_TOKEN (set CURIO_URL, pass --url, or set "url" in agents.json).',
      );
    }
    return createStaticTokenProvider(staticToken, explicitUrl);
  }

  const stored = await readCredentials();
  if (!stored) {
    throw new CliAuthError(
      'Not signed in and CURIO_TOKEN is not set. Run `curio-mcp login --url <curio-url>` or set CURIO_TOKEN + CURIO_URL.',
    );
  }

  return createOAuthTokenProvider({
    baseUrl: explicitUrl ?? stored.base_url,
    fetchFn: options.fetchFn,
  });
}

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
    return fetchFn(`${baseUrl}${reqPath}`, { ...init, headers });
  };

  const token = await provider.getToken();
  const response = await send(token);
  if (response.status !== 401) return response;

  const refreshed = await provider.refreshAfterUnauthorized(token);
  if (!refreshed) return response;
  return send(refreshed);
}

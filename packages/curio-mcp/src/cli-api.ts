/**
 * Authorized REST calls for the human CLI (`list`, `get`, `share`, `export`, `import`).
 *
 * Every command authenticates through the same `TokenProvider` as the stdio proxy, so an
 * explicit `CURIO_TOKEN` (or `--token`) together with `CURIO_URL` (or `--url`) works with no
 * saved OAuth profile, while a saved profile keeps its coordinated refresh and its
 * exact-server match. Redirects cannot leave the configured origin (`safeFetch`), and only a
 * `401` is replayed — the server rejected it before doing any work, so a retry cannot
 * duplicate a write.
 */

import {
  authorizedFetch,
  createTokenProvider,
  type FetchLike,
  type TokenProvider,
} from './agent/token-provider.js';

export interface ApiResponseInit {
  method?: string;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
}

/** Credential override for one command: `--token`/`--url` beat `CURIO_TOKEN`/`CURIO_URL`. */
export interface ApiCredentials {
  token?: string | undefined;
  baseUrl?: string | undefined;
  /** Pre-resolved credential source (tests and callers that already built one). */
  provider?: TokenProvider | undefined;
  fetchFn?: FetchLike | undefined;
}

export async function resolveTokenProvider(credentials: ApiCredentials = {}): Promise<TokenProvider> {
  if (credentials.provider) return credentials.provider;
  return createTokenProvider({
    token: credentials.token,
    baseUrl: credentials.baseUrl,
    fetchFn: credentials.fetchFn,
  });
}

/** Authorized request that returns the raw `Response`, for binary or streamed payloads. */
export async function apiResponse(
  path: string,
  init: ApiResponseInit = {},
  credentials: ApiCredentials = {},
): Promise<Response> {
  const provider = await resolveTokenProvider(credentials);
  return authorizedFetch(
    provider,
    path,
    {
      method: init.method ?? 'GET',
      ...(init.headers === undefined ? {} : { headers: init.headers }),
      // SAFETY: the CLI only sends JSON text or a `Uint8Array` archive; both are valid
      // `BodyInit` values, which this lib's `Uint8Array` generic does not model structurally.
      ...(init.body === undefined ? {} : { body: init.body as BodyInit }),
    },
    credentials.fetchFn,
  );
}

/** Authorized JSON request with one transparent refresh-and-retry on 401. */
export async function apiRequest<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
  credentials: ApiCredentials = {},
): Promise<T> {
  const response = await apiResponse(
    path,
    {
      method: init.method ?? 'GET',
      headers: {
        accept: 'application/json',
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    },
    credentials,
  );
  const body = (await response.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!response.ok) {
    throw new Error(`${body.error ?? 'request_failed'}: ${body.message ?? response.status}`);
  }
  return body;
}

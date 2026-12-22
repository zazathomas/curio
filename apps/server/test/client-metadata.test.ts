/**
 * OAuth Client ID Metadata Documents (CIMD; MCP 2026-07-28) and RFC 9207 issuer parameter.
 *
 * The resolver and transport are injected as service constructor dependencies so the
 * SSRF boundary can be exercised table-by-table, and the real pinned https transport is
 * driven against a local TLS server through its test-only port/CA seam.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TLSSocket } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Logger } from '../src/logger.js';
import {
  CLIENT_METADATA_MAX_BODY_BYTES,
  CLIENT_METADATA_MAX_CACHE_ENTRIES,
  ClientMetadataError,
  ClientMetadataService,
  createPinnedHttpsTransport,
  isPublicUnicastAddress,
  matchesRedirectUri,
  parseClientIdUrl,
  sanitizeClientName,
  type ClientMetadataHttpResponse,
  type HostResolver,
} from '../src/services/clientMetadata.js';
import { createHarness, jsonRequest, type Harness } from './helpers.js';
import { signIn, type Session } from './support.js';

const PUBLIC_ADDRESS = '93.184.216.34';
const CLIENT_ID = 'https://client.example/oauth/client.json';
const DOC_REDIRECT = 'http://127.0.0.1:5000/callback';
const REQUEST_REDIRECT = 'http://127.0.0.1:61234/callback';
const UNIFORM_ERROR = {
  error: 'invalid_client',
  error_description: 'The client_id metadata document is unavailable or invalid.',
};

const publicResolver: HostResolver = async () => [{ address: PUBLIC_ADDRESS }];

function jsonResponse(
  body: unknown,
  overrides: Partial<ClientMetadataHttpResponse> = {},
): ClientMetadataHttpResponse {
  const bytes =
    body instanceof Uint8Array
      ? body
      : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return {
    status: 200,
    contentType: 'application/json',
    cacheControl: null,
    body: bytes,
    ...overrides,
  };
}

function customResponse(
  body: unknown,
  status: number,
  contentType: string | null,
): ClientMetadataHttpResponse {
  return jsonResponse(body, { status, contentType });
}

function baseDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    client_id: CLIENT_ID,
    client_name: 'Claude Code',
    redirect_uris: [DOC_REDIRECT],
    token_endpoint_auth_method: 'none',
    ...overrides,
  };
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function failureReason(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ClientMetadataError);
    return (error as ClientMetadataError).reason;
  }
  throw new Error('expected the metadata lookup to fail');
}

interface CapturedLog {
  level: string;
  message: string;
  fields: Record<string, unknown> | undefined;
}

function captureLogger(): { logger: Logger; entries: CapturedLog[] } {
  const entries: CapturedLog[] = [];
  const make = (): Logger => ({
    debug: (message, fields) => entries.push({ level: 'debug', message, fields }),
    info: (message, fields) => entries.push({ level: 'info', message, fields }),
    warn: (message, fields) => entries.push({ level: 'warn', message, fields }),
    error: (message, fields) => entries.push({ level: 'error', message, fields }),
    child: () => make(),
  });
  return { logger: make(), entries };
}

function authorizeUrl(params: Record<string, string>): string {
  return `/oauth/authorize?${new URLSearchParams(params).toString()}`;
}

function authorizeGet(h: Harness, session: Session, params: Record<string, string>) {
  return jsonRequest(h.app, authorizeUrl(params), {
    headers: { cookie: `curio_session=${session.cookie}` },
  });
}

function authorizePost(h: Harness, session: Session, params: Record<string, string>) {
  return jsonRequest(h.app, '/oauth/authorize', {
    method: 'POST',
    headers: { cookie: `curio_session=${session.cookie}`, origin: h.config.baseUrl },
    body: JSON.stringify(params),
  });
}

let harness: Harness | undefined;
const tlsServers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  if (harness) await harness.close();
  harness = undefined;
  while (tlsServers.length > 0) {
    const server = tlsServers.pop();
    if (server) await server.close();
  }
});

describe('client_id URL rules', () => {
  it.each([
    ['https://client.example/oauth/client.json', 'client.example', '/oauth/client.json'],
    ['https://client.example/client.json?version=1', 'client.example', '/client.json?version=1'],
    ['https://sub.client.example/deep/path/client.json', 'sub.client.example', '/deep/path/client.json'],
  ])('accepts %s', (url, hostname, requestPath) => {
    expect(parseClientIdUrl(url)).toEqual({ hostname, path: requestPath });
  });

  const invalid: Array<[string, string]> = [
    ['http://client.example/client.json', 'http scheme'],
    ['HTTPS://client.example/client.json', 'scheme case must be exact'],
    ['https://client.example/', 'path must go beyond /'],
    ['https://client.example/?x=1', 'query only is not a path'],
    ['https://client.example', 'no path component'],
    ['https://client.example/client.json#frag', 'fragment'],
    ['https://user@client.example/client.json', 'userinfo user'],
    ['https://user:pass@client.example/client.json', 'userinfo password'],
    ['https://client.example:8443/client.json', 'non-443 port'],
    ['https://client.example:443/client.json', 'explicit port component'],
    ['https://client.example/a/../client.json', 'dot segment'],
    ['https://client.example/./client.json', 'dot segment at root'],
    ['https://client.example/a/%2e%2e/client.json', 'encoded dot segment'],
    ['https://client.example/%2e/client.json', 'encoded single dot segment'],
    [`https://client.example/${'a'.repeat(2048)}`, 'over 2048 characters'],
    ['https://127.0.0.1/client.json', 'IPv4 literal host'],
    ['https://[::1]/client.json', 'IPv6 literal host'],
    ['https://client.example\\@evil.example/client.json', 'backslash'],
    ['https://client .example/client.json', 'whitespace'],
    ['https://client.example/client.json\u0000', 'control character'],
    ['https://-bad.example/client.json', 'invalid hostname label'],
  ];

  it.each(invalid)('refuses %s (%s)', (url) => {
    expect(parseClientIdUrl(url)).toBeNull();
  });
});

describe('public unicast address classification', () => {
  it.each([
    '93.184.216.34',
    '8.8.8.8',
    '1.1.1.1',
    '172.32.0.1',
    '2606:2800:220:1:248:1893:25c8:1946',
    '2001:4860:4860::8888',
    '2002:5db8:d822::1', // 6to4 embedding public 93.184.216.34
  ])('accepts public unicast %s', (address) => {
    expect(isPublicUnicastAddress(address)).toBe(true);
  });

  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback range'],
    ['::1', 'IPv6 loopback'],
    ['10.0.0.1', 'RFC 1918 private'],
    ['172.16.0.1', 'RFC 1918 private'],
    ['192.168.1.1', 'RFC 1918 private'],
    ['100.64.0.1', 'CGNAT'],
    ['100.127.255.254', 'CGNAT upper bound'],
    ['169.254.169.254', 'link-local metadata'],
    ['169.254.1.1', 'link-local'],
    ['fe80::1', 'IPv6 link-local'],
    ['fc00::1', 'ULA'],
    ['fd12:3456::1', 'ULA'],
    ['224.0.0.1', 'multicast'],
    ['ff02::1', 'IPv6 multicast'],
    ['0.0.0.0', 'unspecified'],
    ['::', 'IPv6 unspecified'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'broadcast'],
    ['192.0.0.1', 'IETF protocol assignment'],
    ['fec0::1', 'deprecated site-local'],
    ['198.18.0.1', 'benchmarking'],
    ['198.19.255.255', 'benchmarking'],
    ['2001:2::1', 'IPv6 benchmarking'],
    ['2001:10::1', 'ORCHID'],
    ['2001:20::1', 'ORCHIDv2'],
    ['5f00::1', 'SRv6 SID'],
    ['4000::1', 'unallocated IPv6 space outside 2000::/3'],
    ['192.0.2.1', 'documentation TEST-NET-1'],
    ['198.51.100.1', 'documentation TEST-NET-2'],
    ['203.0.113.1', 'documentation TEST-NET-3'],
    ['2001:db8::1', 'IPv6 documentation'],
    ['3fff::1', 'IPv6 documentation RFC 9637'],
    ['::ffff:127.0.0.1', 'IPv4-mapped private'],
    ['::ffff:8.8.8.8', 'IPv4-mapped public is still refused'],
    ['::127.0.0.1', 'IPv4-compatible'],
    ['64:ff9b::7f00:1', 'NAT64 loopback'],
    ['64:ff9b::808:808', 'NAT64 public is still refused'],
    ['2002:7f00:1::', '6to4 embedding 127.0.0.1'],
    ['2002:0a00:0001::1', '6to4 embedding 10.0.0.1'],
    ['2002:a9fe:a9fe::1', '6to4 embedding 169.254.169.254'],
    ['2001::1', 'Teredo tunnel'],
    ['fe80::1%eth0', 'zone id'],
    ['not-an-ip', 'not an IP'],
  ])('refuses %s (%s)', (address) => {
    expect(isPublicUnicastAddress(address)).toBe(false);
  });
});

describe('ClientMetadataService fetch boundary', () => {
  it('resolves once, pins the public address and caches the validated document', async () => {
    let resolverCalls = 0;
    let transportCalls = 0;
    const service = new ClientMetadataService({
      resolver: async () => {
        resolverCalls += 1;
        return [{ address: PUBLIC_ADDRESS }];
      },
      transport: async (request) => {
        transportCalls += 1;
        expect(request.url).toBe(CLIENT_ID);
        expect(request.hostname).toBe('client.example');
        expect(request.path).toBe('/oauth/client.json');
        expect(request.address).toBe(PUBLIC_ADDRESS);
        return jsonResponse(baseDocument(), { cacheControl: 'max-age=600' });
      },
    });
    const first = await service.resolve(CLIENT_ID);
    expect(first).toEqual({
      clientId: CLIENT_ID,
      clientName: 'Claude Code',
      redirectUris: [DOC_REDIRECT],
      grantTypes: ['authorization_code', 'refresh_token'],
      host: 'client.example',
    });
    const second = await service.resolve(CLIENT_ID);
    expect(second).toEqual(first);
    expect(resolverCalls).toBe(1);
    expect(transportCalls).toBe(1);
  });

  it('refuses when ANY resolved address is not public unicast, before any fetch', async () => {
    let transportCalls = 0;
    const service = new ClientMetadataService({
      resolver: async () => [{ address: PUBLIC_ADDRESS }, { address: '127.0.0.1' }],
      transport: async () => {
        transportCalls += 1;
        return jsonResponse(baseDocument());
      },
    });
    expect(await failureReason(service.resolve(CLIENT_ID))).toBe('address');
    expect(transportCalls).toBe(0);
  });

  it('cannot be rebound: a public first answer is pinned and a later private answer is refused', async () => {
    let resolverCalls = 0;
    const seenAddresses: string[] = [];
    const service = new ClientMetadataService({
      resolver: async () => {
        resolverCalls += 1;
        return [{ address: resolverCalls === 1 ? PUBLIC_ADDRESS : '10.0.0.5' }];
      },
      transport: async (request) => {
        seenAddresses.push(request.address);
        return jsonResponse(baseDocument(), { cacheControl: 'no-store' });
      },
    });
    await service.resolve(CLIENT_ID);
    expect(seenAddresses).toEqual([PUBLIC_ADDRESS]);
    expect(resolverCalls).toBe(1);
    // no-store: the next lookup re-resolves and now sees the private answer, so it fails closed.
    expect(await failureReason(service.resolve(CLIENT_ID))).toBe('address');
    expect(seenAddresses).toEqual([PUBLIC_ADDRESS]);
  });

  it('refuses empty DNS answers, resolver errors and IP-literal client URLs without fetching', async () => {
    let transportCalls = 0;
    const base = {
      transport: async () => {
        transportCalls += 1;
        return jsonResponse(baseDocument());
      },
    };
    const empty = new ClientMetadataService({ ...base, resolver: async () => [] });
    expect(await failureReason(empty.resolve(CLIENT_ID))).toBe('dns');
    const broken = new ClientMetadataService({
      ...base,
      resolver: async () => {
        throw new Error('boom');
      },
    });
    expect(await failureReason(broken.resolve(CLIENT_ID))).toBe('dns');
    const literal = new ClientMetadataService({ ...base, resolver: publicResolver });
    expect(await failureReason(literal.resolve('https://127.0.0.1/client.json'))).toBe('invalid_url');
    expect(transportCalls).toBe(0);
  });

  it('rejects redirects, non-200 statuses and wrong content types', async () => {
    const rejected: Array<[ClientMetadataHttpResponse, string]> = [
      [customResponse(baseDocument(), 302, 'application/json'), 'status'],
      [customResponse(baseDocument(), 404, 'application/json'), 'status'],
      [customResponse(baseDocument(), 200, 'text/html'), 'content_type'],
      [customResponse(baseDocument(), 200, null), 'content_type'],
      [customResponse('not json', 200, 'application/json'), 'json'],
    ];
    for (const [response, expected] of rejected) {
      let calls = 0;
      const service = new ClientMetadataService({
        resolver: publicResolver,
        transport: async () => {
          calls += 1;
          return response;
        },
      });
      expect(await failureReason(service.resolve(CLIENT_ID)), expected).toBe(expected);
      expect(calls).toBe(1);
    }
    const service = new ClientMetadataService({
      resolver: publicResolver,
      transport: async () => customResponse(baseDocument(), 200, 'application/json; charset=utf-8'),
    });
    await expect(service.resolve(CLIENT_ID)).resolves.toMatchObject({ clientName: 'Claude Code' });
  });

  it('rejects oversized bodies from an injected transport', async () => {
    const service = new ClientMetadataService({
      resolver: publicResolver,
      transport: async () =>
        jsonResponse(Buffer.alloc(CLIENT_METADATA_MAX_BODY_BYTES + 1, 0x20), {
          contentType: 'application/json',
        }),
    });
    expect(await failureReason(service.resolve(CLIENT_ID))).toBe('body_size');
  });

  it.each([
    [{ client_id: 'https://other.example/oauth/client.json' }, 'mismatched client_id'],
    [{ client_secret: 'top-secret' }, 'client_secret present'],
    [{ client_secret: '' }, 'empty client_secret present'],
    [{ token_endpoint_auth_method: 'private_key_jwt' }, 'private_key_jwt auth'],
    [{ token_endpoint_auth_method: 'client_secret_basic' }, 'secret auth method'],
    [{ client_name: undefined }, 'missing client_name'],
    [{ client_name: '   \u200e\u202e\u0007  ' }, 'client_name only control/bidi'],
    [{ redirect_uris: [] }, 'no redirect_uris'],
    [{ redirect_uris: Array.from({ length: 21 }, (_v, i) => `http://127.0.0.1:${5000 + i}/cb`) }, 'over 20 redirect_uris'],
    [{ redirect_uris: ['http://example.com/cb'] }, 'non-loopback http redirect'],
    [{ redirect_uris: ['https://client.example/cb#frag'] }, 'redirect with fragment'],
    [{ redirect_uris: ['not a url'] }, 'invalid redirect URL'],
    [{ grant_types: ['refresh_token'] }, 'grant_types without authorization_code'],
    [{ response_types: ['token'] }, 'response_types without code'],
    [{ client_id: 42 }, 'non-string client_id'],
  ] as Array<[Record<string, unknown>, string]>)('rejects invalid document: %s', async (overrides, label) => {
    const doc = baseDocument(overrides);
    if (overrides.client_name === undefined && 'client_name' in overrides) delete doc.client_name;
    const service = new ClientMetadataService({
      resolver: publicResolver,
      transport: async () => jsonResponse(doc),
    });
    expect(await failureReason(service.resolve(CLIENT_ID)), label).toBe('invalid_document');
  });

  it('accepts absent auth method and unknown/URL-bearing fields without fetching them', async () => {
    const doc = baseDocument({
      logo_uri: 'https://evil.example/logo.png',
      client_uri: 'https://evil.example/',
      contacts: ['security@example.com'],
      custom_unknown: { nested: true },
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
    delete doc.token_endpoint_auth_method;
    const requests: string[] = [];
    const service = new ClientMetadataService({
      resolver: publicResolver,
      transport: async (request) => {
        requests.push(request.url);
        return jsonResponse(doc);
      },
    });
    const resolved = await service.resolve(CLIENT_ID);
    expect(resolved.clientName).toBe('Claude Code');
    expect(requests).toEqual([CLIENT_ID]);
  });

  it('trims, strips control and bidi characters and caps client_name at 100', async () => {
    expect(sanitizeClientName('\u200e\u202e  Curio\u2066  CLI\u0007  ')).toBe('Curio  CLI');
    expect(sanitizeClientName('x'.repeat(150))).toHaveLength(100);
    const service = new ClientMetadataService({
      resolver: publicResolver,
      transport: async () =>
        jsonResponse(baseDocument({ client_name: '\u202e  Curio CLI  ' })),
    });
    await expect(service.resolve(CLIENT_ID)).resolves.toMatchObject({ clientName: 'Curio CLI' });
  });

  it('honours Cache-Control max-age clamped to 5 minutes - 24 hours, no-store and no-cache', async () => {
    let now = 1_000_000;
    let calls = 0;
    let cacheControl: string | null = 'max-age=60';
    const service = new ClientMetadataService({
      resolver: publicResolver,
      now: () => now,
      transport: async () => {
        calls += 1;
        return jsonResponse(baseDocument(), { cacheControl });
      },
    });
    await service.resolve(CLIENT_ID);
    now += 4 * 60_000;
    await service.resolve(CLIENT_ID);
    expect(calls).toBe(1);
    // max-age=60 clamps up to 5 minutes.
    now += 61_000;
    await service.resolve(CLIENT_ID);
    expect(calls).toBe(2);

    cacheControl = 'max-age=864000';
    now += 10 * 60_000; // expire the previous entry
    await service.resolve(CLIENT_ID);
    expect(calls).toBe(3);
    now += 23 * 3600_000;
    await service.resolve(CLIENT_ID);
    expect(calls).toBe(3);
    now += 2 * 3600_000;
    await service.resolve(CLIENT_ID);
    expect(calls).toBe(4);

    for (const header of ['no-store', 'no-cache', 'private, no-store']) {
      cacheControl = header;
      now += 25 * 3600_000; // expire whatever is cached first
      await service.resolve(CLIENT_ID);
      const before = calls;
      await service.resolve(CLIENT_ID);
      expect(calls, header).toBe(before + 1);
    }
  });

  it('does not cache failures', async () => {
    let calls = 0;
    const service = new ClientMetadataService({
      resolver: publicResolver,
      transport: async () => {
        calls += 1;
        if (calls === 1) return jsonResponse('oops', { status: 500 });
        return jsonResponse(baseDocument(), { cacheControl: 'max-age=600' });
      },
    });
    expect(await failureReason(service.resolve(CLIENT_ID))).toBe('status');
    await expect(service.resolve(CLIENT_ID)).resolves.toMatchObject({ clientName: 'Claude Code' });
    expect(calls).toBe(2);
  });

  it('single-flights identical URLs', async () => {
    let resolverCalls = 0;
    let transportCalls = 0;
    const service = new ClientMetadataService({
      resolver: async () => {
        resolverCalls += 1;
        return [{ address: PUBLIC_ADDRESS }];
      },
      transport: async () => {
        transportCalls += 1;
        await new Promise<void>((resolve) => setTimeout(resolve, 15));
        return jsonResponse(baseDocument(), { cacheControl: 'max-age=600' });
      },
    });
    const [a, b, c] = await Promise.all([
      service.resolve(CLIENT_ID),
      service.resolve(CLIENT_ID),
      service.resolve(CLIENT_ID),
    ]);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(resolverCalls).toBe(1);
    expect(transportCalls).toBe(1);
  });

  it('keeps at most 100 cached documents and evicts the oldest', async () => {
    let calls = 0;
    const service = new ClientMetadataService({
      resolver: publicResolver,
      transport: async (request) => {
        calls += 1;
        return jsonResponse(baseDocument({ client_id: request.url }), { cacheControl: 'max-age=600' });
      },
    });
    const ids = Array.from(
      { length: CLIENT_METADATA_MAX_CACHE_ENTRIES + 1 },
      (_v, i) => `https://client.example/client-${i}.json`,
    );
    for (const id of ids) await service.resolve(id);
    expect(calls).toBe(ids.length);
    // The first entry was evicted by the 101st, so it is fetched again.
    await service.resolve(ids[0]!);
    expect(calls).toBe(ids.length + 1);
  });
});

describe('redirect_uri matching', () => {
  it.each([
    ['https://client.example/cb', 'https://client.example/cb', true, true],
    ['https://client.example/cb', 'https://client.example/other', true, false],
    ['https://client.example/cb', 'https://client.example/cb?x=1', true, false],
    ['http://127.0.0.1:5000/cb', 'http://127.0.0.1:61234/cb', true, true],
    ['http://localhost:5000/cb?x=1', 'http://localhost:61234/cb?x=1', true, true],
    ['http://[::1]:5000/cb', 'http://[::1]:61234/cb', true, true],
    ['http://127.0.0.1:5000/cb', 'http://localhost:61234/cb', true, false],
    ['http://127.0.0.1:5000/cb', 'http://127.0.0.1:61234/other', true, false],
    ['http://127.0.0.1:5000/cb?a=1', 'http://127.0.0.1:61234/cb?a=2', true, false],
    ['http://127.0.0.1:5000/cb', 'http://127.0.0.1:61234/cb#frag', true, false],
    ['https://127.0.0.1:5000/cb', 'https://127.0.0.1:61234/cb', true, false],
    ['http://127.0.0.1:5000/cb', 'http://127.0.0.1:61234/cb', false, false],
    ['http://127.0.0.1:5000/cb', 'http://127.0.0.1:61234/cb', false, false],
  ])('registered=%s requested=%s allowLoopbackPort=%s -> %s', (registered, requested, allow, expected) => {
    expect(matchesRedirectUri(registered, requested, allow)).toBe(expected);
  });
});

describe('CIMD authorization flow over HTTP', () => {
  it('is off by default: not advertised, URL client_id refused, nothing fetched', async () => {
    let fetched = 0;
    let resolved = 0;
    harness = await createHarness({
      clientMetadataResolver: async () => {
        resolved += 1;
        return [{ address: PUBLIC_ADDRESS }];
      },
      clientMetadataTransport: async () => {
        fetched += 1;
        return jsonResponse(baseDocument());
      },
    });
    const metadata = await jsonRequest(harness.app, '/.well-known/oauth-authorization-server');
    expect(metadata.body).not.toHaveProperty('client_id_metadata_document_supported');
    const owner = await signIn(harness, 'cimd-disabled@example.com');
    const { challenge } = pkce();
    const get = await authorizeGet(harness, owner, {
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REQUEST_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'curio:read',
      state: 's',
    });
    expect(get.status).toBe(400);
    expect(get.body).toMatchObject({ error: 'invalid_client' });
    expect(get.headers.get('location')).toBeNull();
    // Token and device endpoints never fetch either.
    const token = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID,
        code: 'nope',
        redirect_uri: REQUEST_REDIRECT,
        code_verifier: 'x'.repeat(43),
      }),
    });
    expect(token.status).toBe(400);
    expect(token.body).toMatchObject({ error: 'invalid_client' });
    const device = await jsonRequest(harness.app, '/oauth/device/code', {
      method: 'POST',
      body: JSON.stringify({ client_id: CLIENT_ID, scope: 'curio:read' }),
    });
    expect(device.status).toBe(400);
    expect(device.body).toMatchObject({ error: 'invalid_client' });
    expect(fetched).toBe(0);
    expect(resolved).toBe(0);
  });

  it('advertises CIMD when enabled and never fetches for anonymous requests', async () => {
    let fetched = 0;
    harness = await createHarness({
      env: { OAUTH_CLIENT_METADATA_ENABLED: 'true' },
      clientMetadataResolver: publicResolver,
      clientMetadataTransport: async () => {
        fetched += 1;
        return jsonResponse(baseDocument());
      },
    });
    const metadata = await jsonRequest(harness.app, '/.well-known/oauth-authorization-server');
    expect(metadata.body).toMatchObject({
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    const { challenge } = pkce();
    const anonymous = await jsonRequest(
      harness.app,
      authorizeUrl({
        response_type: 'code',
        client_id: CLIENT_ID,
        redirect_uri: REQUEST_REDIRECT,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'curio:read',
        state: 's',
      }),
    );
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get('location')).toContain('/auth/signin');
    expect(fetched).toBe(0);
  });

  it('shows the verified host, labels the name self-reported, escapes it and warns on loopback', async () => {
    harness = await createHarness({
      env: { OAUTH_CLIENT_METADATA_ENABLED: 'true' },
      clientMetadataResolver: publicResolver,
      clientMetadataTransport: async () =>
        jsonResponse(baseDocument({ client_name: 'Evil <script>alert(1)</script>' })),
    });
    const owner = await signIn(harness, 'cimd-consent@example.com');
    const { challenge } = pkce();
    const get = await authorizeGet(harness, owner, {
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REQUEST_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'curio:read curio:write',
      state: 's',
    });
    expect(get.status, get.text).toBe(200);
    expect(get.text).toContain('Authorize client.example');
    expect(get.text).toContain('<strong>client.example</strong> is the verified host');
    expect(get.text).toContain('self-reported');
    expect(get.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(get.text).not.toContain('<script>alert(1)</script>');
    expect(get.text).toContain('any program on this computer could be asking');
    expect(get.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(get.headers.get('content-security-policy')).toContain(
      "form-action 'self' http://127.0.0.1:61234",
    );
    // GET only renders consent: no client row exists yet.
    expect(await harness.repo.findOAuthClient(CLIENT_ID)).toBeUndefined();
    // Registered clients keep the original consent page without the CIMD warning.
    const registered = await jsonRequest(harness.app, '/oauth/register', {
      method: 'POST',
      body: JSON.stringify({ client_name: 'Vitest CLI', redirect_uris: ['https://client.example/cb'] }),
    });
    const registeredId = String((registered.body as { client_id: string }).client_id);
    const registeredGet = await authorizeGet(harness, owner, {
      response_type: 'code',
      client_id: registeredId,
      redirect_uri: 'https://client.example/cb',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'curio:read',
      state: 's',
    });
    expect(registeredGet.status).toBe(200);
    expect(registeredGet.text).toContain('Authorize Vitest CLI');
    expect(registeredGet.text).not.toContain('self-reported');
    expect(registeredGet.text).not.toContain('any program on this computer');
  });

  it('persists only on approval, audits host and name, and completes code + refresh with one fetch', async () => {
    let clock = 1_000_000;
    let fetches = 0;
    let currentDocument = baseDocument();
    harness = await createHarness({
      env: { OAUTH_CLIENT_METADATA_ENABLED: 'true' },
      clientMetadataResolver: publicResolver,
      clientMetadataNow: () => clock,
      clientMetadataTransport: async (request) => {
        fetches += 1;
        expect(request.address).toBe(PUBLIC_ADDRESS);
        return jsonResponse(currentDocument, { cacheControl: 'max-age=600' });
      },
    });
    const owner = await signIn(harness, 'cimd-flow@example.com');
    const { verifier, challenge } = pkce();
    const params = {
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REQUEST_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      scope: 'curio:read curio:write',
      artifact_scope: '',
    };
    const consent = await authorizeGet(harness, owner, params);
    expect(consent.status, consent.text).toBe(200);
    expect(fetches).toBe(1);
    expect(await harness.repo.findOAuthClient(CLIENT_ID)).toBeUndefined();

    const approved = await authorizePost(harness, owner, { ...params, decision: 'approve' });
    expect(approved.status, approved.text).toBe(303);
    const location = new URL(approved.headers.get('location') ?? '');
    expect(location.origin).toBe('http://127.0.0.1:61234');
    expect(location.searchParams.get('state')).toBe('xyz');
    expect(location.searchParams.get('iss')).toBe(harness.config.baseUrl);
    const code = location.searchParams.get('code');
    expect(code).toBeTruthy();
    // POST re-resolved from the cached document; no second fetch.
    expect(fetches).toBe(1);

    const stored = await harness.repo.findOAuthClient(CLIENT_ID);
    expect(stored).toMatchObject({
      id: CLIENT_ID,
      clientName: 'Claude Code',
      redirectUris: [DOC_REDIRECT],
    });
    const audits = await harness.repo.listAudit({ action: 'oauth.client_metadata_approved' });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ client_id_host: 'client.example', name: 'Claude Code' });
    expect(Object.keys(audits[0]?.details ?? {}).filter((key) => key !== 'request_id').sort()).toEqual([
      'client_id_host',
      'name',
    ]);
    expect(audits[0]?.actorId).toBe(owner.userId);

    const exchanged = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID,
        code,
        redirect_uri: REQUEST_REDIRECT,
        code_verifier: verifier,
      }),
    });
    expect(exchanged.status, JSON.stringify(exchanged.body)).toBe(200);
    expect(fetches).toBe(1);
    const tokens = exchanged.body as { access_token: string; refresh_token: string };
    const me = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(me.body).toMatchObject({ authenticated: true });

    const refreshed = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: CLIENT_ID,
        refresh_token: tokens.refresh_token,
      }),
    });
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    expect(fetches).toBe(1);

    // A changed document must not affect already issued refresh tokens (and the token
    // endpoint never refetches).
    clock += 601_000;
    currentDocument = baseDocument({
      client_name: 'Changed Client',
      redirect_uris: ['https://other.example/callback'],
    });
    const rotated = await jsonRequest(harness.app, '/oauth/token', {
      method: 'POST',
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: CLIENT_ID,
        refresh_token: (refreshed.body as { refresh_token: string }).refresh_token,
      }),
    });
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    expect(fetches).toBe(1);
  });

  it('re-resolves a no-store document on POST and rejects tampered form redirect_uri', async () => {
    let fetches = 0;
    let currentDocument = baseDocument({ redirect_uris: [DOC_REDIRECT, 'https://client.example/other'] });
    harness = await createHarness({
      env: { OAUTH_CLIENT_METADATA_ENABLED: 'true' },
      clientMetadataResolver: publicResolver,
      clientMetadataTransport: async () => {
        fetches += 1;
        return jsonResponse(currentDocument, { cacheControl: 'no-store' });
      },
    });
    const owner = await signIn(harness, 'cimd-tamper@example.com');
    const { challenge } = pkce();
    const base = {
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REQUEST_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      scope: 'curio:read',
      artifact_scope: '',
    };
    const consent = await authorizeGet(harness, owner, base);
    expect(consent.status).toBe(200);
    expect(fetches).toBe(1);

    // Tampered redirect_uri not in the document: 400, no redirect, no row.
    const tampered = await authorizePost(harness, owner, {
      ...base,
      redirect_uri: 'https://attacker.example/steal',
      decision: 'approve',
    });
    expect(tampered.status).toBe(400);
    expect(tampered.headers.get('location')).toBeNull();
    expect(await harness.repo.findOAuthClient(CLIENT_ID)).toBeUndefined();

    // Document changes between GET and POST and drops the requested redirect: POST fails.
    currentDocument = baseDocument({ redirect_uris: ['https://client.example/other'] });
    const changed = await authorizePost(harness, owner, { ...base, decision: 'approve' });
    expect(changed.status).toBe(400);
    expect(changed.headers.get('location')).toBeNull();
    expect(fetches).toBe(3);
    expect(await harness.repo.findOAuthClient(CLIENT_ID)).toBeUndefined();

    // Tampered response_type is refused before persistence.
    currentDocument = baseDocument({ redirect_uris: [DOC_REDIRECT] });
    const tamperedType = await authorizePost(harness, owner, {
      ...base,
      response_type: 'token',
      decision: 'approve',
    });
    expect(tamperedType.status).toBe(400);
    expect(await harness.repo.findOAuthClient(CLIENT_ID)).toBeUndefined();
  });

  it('leaves no client row when the user denies', async () => {
    harness = await createHarness({
      env: { OAUTH_CLIENT_METADATA_ENABLED: 'true' },
      clientMetadataResolver: publicResolver,
      clientMetadataTransport: async () => jsonResponse(baseDocument()),
    });
    const owner = await signIn(harness, 'cimd-deny@example.com');
    const { challenge } = pkce();
    const params = {
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REQUEST_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      scope: 'curio:read',
      artifact_scope: '',
    };
    expect((await authorizeGet(harness, owner, params)).status).toBe(200);
    const denied = await authorizePost(harness, owner, { ...params, decision: 'deny' });
    expect(denied.status).toBe(303);
    const location = new URL(denied.headers.get('location') ?? '');
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('xyz');
    expect(location.searchParams.get('iss')).toBe(harness.config.baseUrl);
    expect(await harness.repo.findOAuthClient(CLIENT_ID)).toBeUndefined();
    expect(await harness.repo.listAudit({ action: 'oauth.client_metadata_approved' })).toHaveLength(0);
  });

  it('applies the loopback port rule only to CIMD clients and keeps exact matching for registered clients', async () => {
    harness = await createHarness({
      env: { OAUTH_CLIENT_METADATA_ENABLED: 'true' },
      clientMetadataResolver: publicResolver,
      clientMetadataTransport: async () =>
        jsonResponse(
          baseDocument({
            redirect_uris: [
              DOC_REDIRECT,
              'https://127.0.0.1:5000/cb',
            ],
          }),
        ),
    });
    const owner = await signIn(harness, 'cimd-loopback@example.com');
    const { challenge } = pkce();
    const base = {
      response_type: 'code',
      client_id: CLIENT_ID,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      scope: 'curio:read',
      artifact_scope: '',
    };
    for (const redirectUri of [
      REQUEST_REDIRECT,
      'http://localhost:61234/callback',
      'http://127.0.0.1:61234/other',
      'http://127.0.0.1:61234/callback?x=1',
      'https://127.0.0.1:61234/cb',
      'https://127.0.0.1:5000/cb',
    ]) {
      const res = await authorizeGet(harness, owner, { ...base, redirect_uri: redirectUri });
      const expected = redirectUri === REQUEST_REDIRECT || redirectUri === 'https://127.0.0.1:5000/cb' ? 200 : 400;
      expect(res.status, redirectUri).toBe(expected);
      if (res.status === 400) expect(res.headers.get('location'), redirectUri).toBeNull();
    }

    // Registered UUID clients keep exact matching even on loopback ports.
    const registered = await jsonRequest(harness.app, '/oauth/register', {
      method: 'POST',
      body: JSON.stringify({ client_name: 'Exact CLI', redirect_uris: ['http://127.0.0.1:43210/callback'] }),
    });
    const registeredId = String((registered.body as { client_id: string }).client_id);
    const exact = await authorizeGet(harness, owner, {
      ...base,
      client_id: registeredId,
      redirect_uri: 'http://127.0.0.1:43211/callback',
    });
    expect(exact.status).toBe(400);
    const samePort = await authorizeGet(harness, owner, {
      ...base,
      client_id: registeredId,
      redirect_uri: 'http://127.0.0.1:43210/callback',
    });
    expect(samePort.status).toBe(200);
  });

  it('rate-limits CIMD lookups to 10 per minute per user with a uniform 429', async () => {
    let fetches = 0;
    harness = await createHarness({
      env: { OAUTH_CLIENT_METADATA_ENABLED: 'true' },
      clientMetadataResolver: publicResolver,
      clientMetadataTransport: async () => {
        fetches += 1;
        return jsonResponse(baseDocument(), { cacheControl: 'max-age=600' });
      },
    });
    const owner = await signIn(harness, 'cimd-limit@example.com');
    const other = await signIn(harness, 'cimd-limit-other@example.com');
    const { challenge } = pkce();
    const params = {
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REQUEST_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      scope: 'curio:read',
      artifact_scope: '',
    };
    for (let index = 0; index < 10; index += 1) {
      const res = await authorizeGet(harness, owner, params);
      expect(res.status, `request ${index + 1}`).toBe(200);
    }
    const limitedGet = await authorizeGet(harness, owner, params);
    expect(limitedGet.status).toBe(429);
    expect(limitedGet.body).toMatchObject({ error: 'rate_limited' });
    const limitedPost = await authorizePost(harness, owner, { ...params, decision: 'approve' });
    expect(limitedPost.status).toBe(429);
    expect(limitedPost.headers.get('location')).toBeNull();
    expect(fetches).toBe(1);

    // Another user has their own bucket (and hits the shared cache).
    const otherRes = await authorizeGet(harness, other, params);
    expect(otherRes.status).toBe(200);
    expect(fetches).toBe(1);

    // Registered clients are not subject to the CIMD lookup limiter.
    const registered = await jsonRequest(harness.app, '/oauth/register', {
      method: 'POST',
      body: JSON.stringify({ client_name: 'No Limit', redirect_uris: ['https://client.example/cb'] }),
    });
    const registeredId = String((registered.body as { client_id: string }).client_id);
    const registeredRes = await authorizeGet(harness, owner, {
      ...params,
      client_id: registeredId,
      redirect_uri: 'https://client.example/cb',
    });
    expect(registeredRes.status).toBe(200);
  });

  it('returns one uniform error and never logs or echoes the response body', async () => {
    const { logger, entries } = captureLogger();
    const marker = 'SECRET-BODY-MARKER';
    harness = await createHarness({
      env: { OAUTH_CLIENT_METADATA_ENABLED: 'true' },
      logger,
      clientMetadataResolver: async (hostname) =>
        hostname === 'private.example'
          ? [{ address: '10.1.2.3' }]
          : [{ address: PUBLIC_ADDRESS }],
      clientMetadataTransport: async (request) => {
        switch (request.path) {
          case '/status.json':
            return jsonResponse(`${marker}`, { status: 500 });
          case '/json.json':
            return jsonResponse(`${marker} not json`);
          case '/type.json':
            return jsonResponse(`${marker}`, { contentType: 'text/html' });
          case '/mismatch.json':
            return jsonResponse(baseDocument({ client_id: 'https://client.example/other.json', client_name: marker }));
          default:
            return jsonResponse(`${marker}`);
        }
      },
    });
    const owner = await signIn(harness, 'cimd-uniform@example.com');
    const { challenge } = pkce();
    const urls = [
      'https://private.example/client.json',
      'https://client.example/status.json',
      'https://client.example/json.json',
      'https://client.example/type.json',
      'https://client.example/mismatch.json',
    ];
    const bodies: string[] = [];
    for (const url of urls) {
      const res = await authorizeGet(harness, owner, {
        response_type: 'code',
        client_id: url,
        redirect_uri: REQUEST_REDIRECT,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 's',
        scope: 'curio:read',
      });
      expect(res.status, url).toBe(400);
      expect(res.body, url).toEqual(UNIFORM_ERROR);
      expect(res.text, url).not.toContain(marker);
      bodies.push(JSON.stringify(res.body));
    }
    expect(new Set(bodies).size).toBe(1);
    const serializedLogs = JSON.stringify(entries);
    expect(serializedLogs).not.toContain(marker);
    const rejected = entries.filter((entry) => entry.message === 'oauth_client_metadata_rejected');
    expect(rejected.length).toBe(urls.length);
    expect(rejected[0]?.fields).toMatchObject({ client_id_host: 'private.example', reason: 'address' });
  });
});

describe('real pinned https transport against a local TLS server', () => {
  interface TlsFixture {
    dir: string;
    key: Buffer;
    cert: Buffer;
  }
  let tls: TlsFixture | undefined;

  beforeAll(() => {
    const dir = mkdtempSync(path.join(tmpdir(), 'curio-cimd-tls-'));
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '2',
        '-subj',
        '/CN=client.example',
        '-addext',
        'subjectAltName=DNS:client.example',
      ],
      { stdio: 'ignore' },
    );
    tls = { dir, key: readFileSync(keyPath), cert: readFileSync(certPath) };
  });

  afterAll(() => {
    if (tls) rmSync(tls.dir, { recursive: true, force: true });
    tls = undefined;
  });

  async function startTls(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<{ port: number; servernames: string[]; hosts: string[]; requests: number }> {
    const fixture = tls;
    if (!fixture) throw new Error('TLS fixture missing');
    const servernames: string[] = [];
    const hosts: string[] = [];
    const state = { requests: 0 };
    const server = createHttpsServer({ key: fixture.key, cert: fixture.cert }, (req, res) => {
      state.requests += 1;
      if (typeof req.headers.host === 'string') hosts.push(req.headers.host);
      res.on('error', () => undefined);
      req.on('error', () => undefined);
      handler(req, res);
    });
    server.on('clientError', () => undefined);
    server.on('secureConnection', (socket: TLSSocket) => {
      if (socket.servername) servernames.push(socket.servername);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('TLS server has no port');
    tlsServers.push({
      close: () =>
        new Promise<void>((resolve) => {
          (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
          server.close(() => resolve());
        }),
    });
    return {
      port: address.port,
      servernames,
      hosts,
      get requests() {
        return state.requests;
      },
    };
  }

  function request(overrides: { hostname?: string; path?: string; deadlineMs?: number } = {}) {
    return {
      url: `https://${overrides.hostname ?? 'client.example'}${overrides.path ?? '/oauth/client.json'}`,
      hostname: overrides.hostname ?? 'client.example',
      path: overrides.path ?? '/oauth/client.json',
      address: '127.0.0.1',
      deadline: Date.now() + (overrides.deadlineMs ?? 5_000),
    };
  }

  it('connects to the pinned address with SNI and certificate verification against an unresolvable hostname', async () => {
    const body = Buffer.from(JSON.stringify(baseDocument()));
    const target = await startTls((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=600' });
      res.end(body);
    });
    const transport = createPinnedHttpsTransport({ ca: tls?.cert, port: target.port });
    const response = await transport(request());
    expect(response.status).toBe(200);
    expect(response.contentType).toContain('application/json');
    expect(response.cacheControl).toBe('max-age=600');
    expect(Buffer.from(response.body).toString('utf8')).toBe(body.toString('utf8'));
    // client.example does not resolve anywhere; only the pinned lookup reached 127.0.0.1.
    expect(target.servernames).toEqual(['client.example']);
    expect(target.hosts[0]).toMatch(/^client\.example:\d+$/);
  });

  it('rejects a certificate name mismatch and an untrusted CA', async () => {
    const target = await startTls((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const trusted = createPinnedHttpsTransport({ ca: tls?.cert, port: target.port });
    await expect(trusted(request({ hostname: 'wrong.example' }))).rejects.toMatchObject({
      reason: 'fetch',
    });

    const untrusted = createPinnedHttpsTransport({ port: target.port });
    await expect(untrusted(request())).rejects.toMatchObject({ reason: 'fetch' });
  });

  it('does not follow redirects', async () => {
    const target = await startTls((_req, res) => {
      res.writeHead(302, { location: 'https://evil.example/client.json' });
      res.end();
    });
    const transport = createPinnedHttpsTransport({ ca: tls?.cert, port: target.port });
    const response = await transport(request());
    expect(response.status).toBe(302);
    expect(target.requests).toBe(1);
  });

  it('aborts a slow body at the total deadline', async () => {
    let stall: NodeJS.Timeout | undefined;
    const target = await startTls((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"client_id":');
      stall = setTimeout(() => res.end('}'), 2_000);
    });
    try {
      const transport = createPinnedHttpsTransport({ ca: tls?.cert, port: target.port });
      const started = Date.now();
      await expect(transport(request({ deadlineMs: 150 }))).rejects.toMatchObject({ reason: 'timeout' });
      expect(Date.now() - started).toBeLessThan(1_200);
    } finally {
      if (stall) clearTimeout(stall);
    }
  });

  it('cuts an oversized body off while streaming', async () => {
    const target = await startTls((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const chunk = Buffer.from('a'.repeat(4 * 1024));
      for (let index = 0; index < 8; index += 1) res.write(chunk);
      res.end();
    });
    const transport = createPinnedHttpsTransport({ ca: tls?.cert, port: target.port });
    await expect(transport(request())).rejects.toMatchObject({ reason: 'body_size' });
  });
});

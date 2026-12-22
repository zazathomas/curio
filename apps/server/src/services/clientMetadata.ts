/**
 * OAuth Client ID Metadata Documents (CIMD; MCP 2026-07-28,
 * draft-ietf-oauth-client-id-metadata-document).
 *
 * Fetching a `client_id` URL is an SSRF boundary. Curio resolves the host once, refuses
 * any non-public address (loopback, private, CGNAT, link-local, ULA, multicast,
 * unspecified, reserved, benchmarking, documentation, IPv4-mapped/compatible, NAT64 and
 * 6to4 embedding a non-public IPv4), then connects to that exact validated address with a
 * pinned lookup and normal SNI/certificate checks so DNS rebinding cannot win. There are
 * no redirects, cookies, credentials or proxy, the request has a 5 s total deadline and a
 * streaming 16 KiB body cap, and every failure is one uniform error to the browser so the
 * endpoint is not a port scanner. The response body is never logged or returned.
 */

import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { LookupFunction } from 'node:net';
import { z } from 'zod';

export const CLIENT_METADATA_MAX_URL_LENGTH = 2048;
export const CLIENT_METADATA_MAX_BODY_BYTES = 16 * 1024;
export const CLIENT_METADATA_DEADLINE_MS = 5_000;
export const CLIENT_METADATA_MAX_CACHE_ENTRIES = 100;
export const CLIENT_METADATA_MIN_CACHE_MS = 5 * 60 * 1000;
export const CLIENT_METADATA_MAX_CACHE_MS = 24 * 60 * 60 * 1000;
export const CLIENT_METADATA_MAX_REDIRECT_URIS = 20;

export type ClientMetadataFailureReason =
  | 'invalid_url'
  | 'dns'
  | 'address'
  | 'fetch'
  | 'timeout'
  | 'status'
  | 'content_type'
  | 'body_size'
  | 'json'
  | 'invalid_document';

export class ClientMetadataError extends Error {
  constructor(readonly reason: ClientMetadataFailureReason) {
    super(`client metadata unavailable (${reason})`);
    this.name = 'ClientMetadataError';
  }
}

export interface ResolvedHostAddress {
  address: string;
}

export type HostResolver = (hostname: string) => Promise<ResolvedHostAddress[]>;

export interface ClientMetadataFetchRequest {
  /** Exact original client_id string; never normalized by the transport. */
  url: string;
  hostname: string;
  /** Path (with query) taken from the parsed client_id URL. */
  path: string;
  /** The single validated public address to connect to. */
  address: string;
  /** Absolute epoch-ms deadline covering the response body. */
  deadline: number;
}

export interface ClientMetadataHttpResponse {
  status: number;
  contentType: string | null;
  cacheControl: string | null;
  body: Uint8Array;
}

export type ClientMetadataTransport = (request: ClientMetadataFetchRequest) => Promise<ClientMetadataHttpResponse>;

export interface ValidatedClientMetadata {
  /** Exact client_id string (also the stored oauth_clients.id). */
  clientId: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  /** Host portion of the client_id URL: the verified part shown on the consent page. */
  host: string;
}

export interface ClientMetadataServiceDeps {
  resolver?: HostResolver;
  transport?: ClientMetadataTransport;
  now?: () => number;
}

export interface PinnedHttpsTransportOptions {
  /**
   * Test-only seam: trust a local test CA. Production never sets this.
   */
  ca?: string | Buffer;
  /** Test-only seam: connect to a local TLS server port. Production always uses 443. */
  port?: number;
}

const LOOPBACK_REDIRECT_HOSTS = new Set(['127.0.0.1', '[::1]', '::1', 'localhost']);

/** Loopback hostnames accepted for http:// redirect URIs (RFC 8252). */
export function isLoopbackRedirectHost(hostname: string): boolean {
  return LOOPBACK_REDIRECT_HOSTS.has(hostname);
}

/** Shared redirect_uri rule for dynamic registration and CIMD documents. */
export function redirectUriProblem(uri: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return `"${uri}" is not a valid absolute URL.`;
  }
  const loopback = isLoopbackRedirectHost(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    return 'Redirect URIs must use https:// (http:// is only allowed for loopback clients).';
  }
  if (parsed.hash) return 'Redirect URIs must not contain a fragment.';
  return null;
}

/**
 * redirect_uri comparison. Registered (UUID) clients keep exact matching; CIMD clients
 * also allow RFC 8252 loopback port differences on http:// loopback redirects when
 * scheme, host, path and query are identical.
 */
export function matchesRedirectUri(registered: string, requested: string, allowLoopbackPort: boolean): boolean {
  if (registered === requested) return true;
  if (!allowLoopbackPort) return false;
  let expected: URL;
  let actual: URL;
  try {
    expected = new URL(registered);
    actual = new URL(requested);
  } catch {
    return false;
  }
  if (expected.protocol !== 'http:' || actual.protocol !== 'http:') return false;
  if (!isLoopbackRedirectHost(expected.hostname) || !isLoopbackRedirectHost(actual.hostname)) return false;
  if (expected.hostname !== actual.hostname) return false;
  if (expected.username !== '' || expected.password !== '' || actual.username !== '' || actual.password !== '') {
    return false;
  }
  if (expected.hash !== '' || actual.hash !== '') return false;
  return expected.pathname === actual.pathname && expected.search === actual.search;
}

/** True when the redirect URI is an http:// loopback URL (consent warning). */
export function isLoopbackHttpRedirect(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === 'http:' && isLoopbackRedirectHost(parsed.hostname);
  } catch {
    return false;
  }
}

export interface ParsedClientIdUrl {
  hostname: string;
  path: string;
}

const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function hasAsciiControlOrSpace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isControlCode(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

function stripControlCharacters(value: string): string {
  let result = '';
  for (const char of value) {
    if (!isControlCode(char.charCodeAt(0))) result += char;
  }
  return result;
}

function hasDotSegment(path: string): boolean {
  for (const raw of path.split('/')) {
    if (raw.length === 0) continue;
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return true;
    }
    if (segment === '.' || segment === '..') return true;
  }
  return false;
}

/**
 * Validate a client_id URL and return the host and request path. Everything else about
 * the URL is refused here; callers keep and compare the exact original string.
 */
export function parseClientIdUrl(clientId: string): ParsedClientIdUrl | null {
  if (clientId.length === 0 || clientId.length > CLIENT_METADATA_MAX_URL_LENGTH) return null;
  if (hasAsciiControlOrSpace(clientId)) return null;
  if (clientId.includes('\\') || clientId.includes('#')) return null;
  if (!clientId.startsWith('https://')) return null;
  let parsed: URL;
  try {
    parsed = new URL(clientId);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.hash !== '') return null;
  if (parsed.port !== '') return null;
  const rest = clientId.slice('https://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const rawAuthority = rest.slice(0, slash);
  if (rawAuthority.includes('@') || rawAuthority.includes(':')) return null;
  const hostname = parsed.hostname;
  if (hostname.length === 0 || hostname.length > 253) return null;
  const unbracketed = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  // IP-literal hosts are refused outright: only DNS names are resolved and pinned.
  if (net.isIP(unbracketed) !== 0) return null;
  if (hostname !== hostname.toLowerCase()) return null;
  const labels = hostname.split('.');
  if (!labels.every((label) => HOSTNAME_LABEL.test(label))) return null;
  const rawPath = rest.slice(slash).split('?')[0] ?? '';
  if (rawPath === '/' || rawPath.length === 0) return null;
  if (hasDotSegment(rawPath)) return null;
  if (parsed.pathname === '/') return null;
  return { hostname, path: `${parsed.pathname}${parsed.search}` };
}

/** True when a client_id is a URL (any scheme) rather than a registered opaque id. */
export function looksLikeClientIdUrl(clientId: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clientId);
}

const blockedV4 = new net.BlockList();
const blockedV6 = new net.BlockList();

for (const [prefix, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedV4.addSubnet(prefix, bits, 'ipv4');
}

for (const [prefix, bits] of [
  ['::', 96], // unspecified, loopback and IPv4-compatible
  ['::ffff:0:0', 96], // IPv4-mapped
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard-only
  ['2001::', 32], // Teredo
  ['2001:2::', 48], // benchmarking
  ['2001:10::', 28], // ORCHID
  ['2001:20::', 28], // ORCHIDv2
  ['2001:db8::', 32], // documentation
  ['3fff::', 20], // documentation (RFC 9637)
  ['5f00::', 16], // SRv6 SIDs
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // deprecated site-local
  ['ff00::', 8], // multicast
] as const) {
  blockedV6.addSubnet(prefix, bits, 'ipv6');
}

function ipv6ToBytes(input: string): number[] | null {
  let text = input.toLowerCase();
  if (text.includes('%')) return null;
  let embeddedV4: number[] = [];
  const dot = text.lastIndexOf('.');
  if (dot !== -1) {
    const colon = text.lastIndexOf(':');
    if (colon === -1) return null;
    const octets = text.slice(colon + 1).split('.').map(Number);
    if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
      return null;
    }
    embeddedV4 = octets;
    text = `${text.slice(0, colon + 1)}0:0`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] && halves[0].length > 0 ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] && halves[1].length > 0 ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && head.length + tail.length > 7) return null;
  const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }
  if (bytes.length !== 16) return null;
  if (embeddedV4.length === 4) {
    bytes[12] = embeddedV4[0]!;
    bytes[13] = embeddedV4[1]!;
    bytes[14] = embeddedV4[2]!;
    bytes[15] = embeddedV4[3]!;
  }
  return bytes;
}

/** True only for globally routable unicast addresses. */
export function isPublicUnicastAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blockedV4.check(address, 'ipv4');
  if (family !== 6) return false;
  const bytes = ipv6ToBytes(address);
  if (!bytes) return false;
  // 2000::/3 is the only allocated global unicast space; refuse the rest first.
  if ((bytes[0]! & 0xe0) !== 0x20) return false;
  if (blockedV6.check(address, 'ipv6')) return false;
  // 6to4 embeds an IPv4 address in bits 16..47: refuse it when the embedded v4 is not public.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    const embedded = `${bytes[2]}.${bytes[3]}.${bytes[4]}.${bytes[5]}`;
    return !blockedV4.check(embedded, 'ipv4');
  }
  return true;
}

const BIDI_CHARACTERS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Trim, drop control and bidi characters, and cap at the 100-character display limit. */
export function sanitizeClientName(raw: string): string {
  return stripControlCharacters(raw).replace(BIDI_CHARACTERS, '').trim().slice(0, 100);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clientMetadataSchema(expectedClientId: string) {
  return z.object({
    client_id: z.string().refine((value) => value === expectedClientId, {
      message: 'client_id must equal the URL exactly.',
    }),
    client_name: z
      .string()
      .transform(sanitizeClientName)
      .refine((value) => value.length > 0, { message: 'client_name is required.' }),
    redirect_uris: z
      .array(z.string())
      .min(1)
      .max(CLIENT_METADATA_MAX_REDIRECT_URIS)
      .refine((uris) => uris.every((uri) => redirectUriProblem(uri) === null), {
        message: 'redirect_uris must be https URLs (or loopback http URLs) without fragments.',
      }),
    token_endpoint_auth_method: z.literal('none').optional(),
    grant_types: z
      .array(z.string())
      .max(10)
      .optional()
      .refine((values) => values === undefined || values.includes('authorization_code'), {
        message: 'grant_types must include authorization_code.',
      }),
    response_types: z
      .array(z.string())
      .max(10)
      .optional()
      .refine((values) => values === undefined || values.includes('code'), {
        message: 'response_types must include code.',
      }),
  });
}

function parseCacheTtlMs(cacheControl: string | null): number | null {
  if (cacheControl === null || cacheControl.trim().length === 0) return CLIENT_METADATA_MIN_CACHE_MS;
  const directives = cacheControl
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  if (directives.some((directive) => directive === 'no-store' || directive.startsWith('no-store='))) return null;
  if (directives.some((directive) => directive === 'no-cache' || directive.startsWith('no-cache='))) return null;
  const maxAge = directives.find((directive) => directive.startsWith('max-age='));
  if (!maxAge) return CLIENT_METADATA_MIN_CACHE_MS;
  const raw = maxAge.slice('max-age='.length).replace(/^"|"$/g, '');
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return CLIENT_METADATA_MIN_CACHE_MS;
  return Math.min(CLIENT_METADATA_MAX_CACHE_MS, Math.max(CLIENT_METADATA_MIN_CACHE_MS, seconds * 1000));
}

function headerString(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : null;
  return value ?? null;
}

function isJsonContentType(value: string | null): boolean {
  if (value === null) return false;
  const mediaType = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json';
}

function pinnedLookup(address: string): LookupFunction {
  const family = net.isIP(address) === 6 ? 6 : 4;
  return (_hostname, options, callback) => {
    if (options.all) {
      const entries: LookupAddress[] = [{ address, family }];
      callback(null, entries);
      return;
    }
    callback(null, address, family);
  };
}

/**
 * Real transport: node:https with a pinned lookup, SNI and certificate verification.
 * The port and CA options exist only so a test can point it at a local TLS server.
 */
export function createPinnedHttpsTransport(options: PinnedHttpsTransportOptions = {}): ClientMetadataTransport {
  return (request) =>
    new Promise<ClientMetadataHttpResponse>((resolve, reject) => {
      const remaining = request.deadline - Date.now();
      if (remaining <= 0) {
        reject(new ClientMetadataError('timeout'));
        return;
      }
      let settled = false;
      const active: { req?: ClientRequest; timer?: NodeJS.Timeout } = {};
      const fail = (reason: ClientMetadataFailureReason): void => {
        if (settled) return;
        settled = true;
        if (active.timer) clearTimeout(active.timer);
        active.req?.destroy();
        reject(new ClientMetadataError(reason));
      };
      const succeed = (response: ClientMetadataHttpResponse): void => {
        if (settled) return;
        settled = true;
        if (active.timer) clearTimeout(active.timer);
        resolve(response);
      };
      const req = https.request(
        {
          protocol: 'https:',
          host: request.hostname,
          servername: request.hostname,
          port: options.port ?? 443,
          path: request.path,
          method: 'GET',
          agent: false,
          rejectUnauthorized: true,
          ...(options.ca ? { ca: options.ca } : {}),
          headers: {
            accept: 'application/json',
            'user-agent': 'curio',
            connection: 'close',
          },
          lookup: pinnedLookup(request.address),
        },
        (res: IncomingMessage) => {
          if (settled) {
            res.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > CLIENT_METADATA_MAX_BODY_BYTES) {
              res.destroy();
              fail('body_size');
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            succeed({
              status: res.statusCode ?? 0,
              contentType: headerString(res.headers['content-type']),
              cacheControl: headerString(res.headers['cache-control']),
              body: Buffer.concat(chunks),
            });
          });
          res.on('error', () => fail('fetch'));
          res.on('close', () => {
            if (!res.complete) fail('fetch');
          });
        },
      );
      active.req = req;
      req.on('error', () => fail('fetch'));
      active.timer = setTimeout(() => fail('timeout'), remaining);
      req.end();
    });
}

async function defaultResolver(hostname: string): Promise<ResolvedHostAddress[]> {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({ address: entry.address }));
}

interface CacheEntry {
  document: ValidatedClientMetadata;
  expiresAt: number;
}

export class ClientMetadataService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<ValidatedClientMetadata>>();
  private readonly resolver: HostResolver;
  private readonly transport: ClientMetadataTransport;
  private readonly now: () => number;

  constructor(deps: ClientMetadataServiceDeps = {}) {
    this.resolver = deps.resolver ?? defaultResolver;
    this.transport = deps.transport ?? createPinnedHttpsTransport();
    this.now = deps.now ?? (() => Date.now());
  }

  /** Validate, fetch (or serve cached) and validate the document for an exact client_id URL. */
  async resolve(clientId: string): Promise<ValidatedClientMetadata> {
    const parsed = parseClientIdUrl(clientId);
    if (!parsed) throw new ClientMetadataError('invalid_url');
    const cached = this.cache.get(clientId);
    if (cached) {
      if (cached.expiresAt > this.now()) return cached.document;
      this.cache.delete(clientId);
    }
    const existing = this.inflight.get(clientId);
    if (existing) return existing;
    const pending = this.fetchAndValidate(clientId, parsed).finally(() => {
      this.inflight.delete(clientId);
    });
    this.inflight.set(clientId, pending);
    return pending;
  }

  private async fetchAndValidate(clientId: string, parsed: ParsedClientIdUrl): Promise<ValidatedClientMetadata> {
    const deadline = Date.now() + CLIENT_METADATA_DEADLINE_MS;
    const addresses = await this.resolveHost(parsed.hostname, deadline);
    if (addresses.length === 0) throw new ClientMetadataError('dns');
    // Refuse when ANY resolved address is not public unicast, before touching the network.
    if (addresses.some((entry) => !isPublicUnicastAddress(entry.address))) {
      throw new ClientMetadataError('address');
    }
    const address = addresses[0]!.address;
    let response: ClientMetadataHttpResponse;
    try {
      response = await this.transport({
        url: clientId,
        hostname: parsed.hostname,
        path: parsed.path,
        address,
        deadline,
      });
    } catch (error) {
      if (error instanceof ClientMetadataError) throw error;
      throw new ClientMetadataError('fetch');
    }
    if (Date.now() > deadline) throw new ClientMetadataError('timeout');
    if (response.status !== 200) throw new ClientMetadataError('status');
    if (!isJsonContentType(response.contentType)) throw new ClientMetadataError('content_type');
    if (response.body.byteLength > CLIENT_METADATA_MAX_BODY_BYTES) throw new ClientMetadataError('body_size');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(response.body);
    } catch {
      throw new ClientMetadataError('json');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ClientMetadataError('json');
    }
    if (!isRecord(raw) || Object.prototype.hasOwnProperty.call(raw, 'client_secret')) {
      throw new ClientMetadataError('invalid_document');
    }
    const result = clientMetadataSchema(clientId).safeParse(raw);
    if (!result.success) throw new ClientMetadataError('invalid_document');
    const document: ValidatedClientMetadata = {
      clientId,
      clientName: result.data.client_name,
      redirectUris: result.data.redirect_uris,
      grantTypes: result.data.grant_types ?? ['authorization_code', 'refresh_token'],
      host: parsed.hostname,
    };
    const ttlMs = parseCacheTtlMs(response.cacheControl);
    if (ttlMs !== null) {
      if (this.cache.size >= CLIENT_METADATA_MAX_CACHE_ENTRIES && !this.cache.has(clientId)) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(clientId, { document, expiresAt: this.now() + ttlMs });
    }
    return document;
  }

  private async resolveHost(hostname: string, deadline: number): Promise<ResolvedHostAddress[]> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ClientMetadataError('timeout');
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.resolver(hostname),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ClientMetadataError('timeout')), remaining);
        }),
      ]);
    } catch (error) {
      if (error instanceof ClientMetadataError) throw error;
      throw new ClientMetadataError('dns');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

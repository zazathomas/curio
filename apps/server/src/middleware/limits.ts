/**
 * Request body limits (O-06) and response compression (O-07).
 *
 * Every JSON route used to buffer `c.req.json()` without a cap, so an unauthenticated client
 * could make the process allocate gigabytes. Limits are chosen per route family and reported
 * in the AI-7 style ("limit X, observed Y"):
 *
 * - artifact create/update/patch/fork/import: `MAX_CONTENT_BYTES` plus JSON overhead
 * - asset uploads: `MAX_ASSET_BYTES` plus multipart overhead
 * - storage writes: `MAX_STORAGE_VALUE_BYTES` plus JSON overhead
 * - everything else under `/api`, `/auth`, `/oauth`, `/scim`, `/admin`: 1 MiB
 *
 * `/mcp` keeps its own 12 MiB JSON-RPC cap in `routes/mcp.ts`.
 */

import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import type { Context, MiddlewareHandler } from 'hono';
import { MAX_PORTABLE_ARCHIVE_BYTES } from '@curio/shared';
import type { AppEnv } from '../context.js';

export const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024;
/** Headroom for JSON string escaping and the request envelope around a maximum-size artifact body. */
const CONTENT_JSON_OVERHEAD = 2 * 1024 * 1024;
const ASSET_MULTIPART_OVERHEAD = 1024 * 1024;

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LIMITED_PREFIXES = ['/api/', '/auth/', '/oauth/', '/scim/', '/admin/'];
const ARTIFACT_CONTENT_PATH = /^\/api\/v1\/artifacts(?:\/[^/]+(?:\/(?:fork|duplicate|restore|versions|import|proposals(?:\/[^/]+)?|snapshot))?)?\/?$/;
const PORTABLE_IMPORT_PATH = /^\/api\/v1\/artifacts\/import\/?$/;
const ASSET_UPLOAD_PATH = /^\/api\/v1\/artifacts\/[^/]+\/assets\/?$/;
const STORAGE_WRITE_PATH = /^\/api\/v1\/artifacts\/[^/]+\/storage\/[^/]+\/?$/;
const STORAGE_JSON_OVERHEAD = 256 * 1024;

export interface BodyLimitPolicy {
  MAX_DOWNLOAD_BYTES?: number;
  MAX_CONTENT_BYTES: number;
  MAX_ASSET_BYTES: number;
  MAX_STORAGE_VALUE_BYTES: number;
}

export type BodyLimitKind = 'content' | 'asset' | 'storage' | 'portable' | 'default' | null;

/** Which limit family a request falls into; `null` when no limit applies (no body, or `/mcp`). */
export function classifyBodyLimit(method: string, path: string): BodyLimitKind {
  if (!BODY_METHODS.has(method.toUpperCase())) return null;
  if (!LIMITED_PREFIXES.some((prefix) => path.startsWith(prefix))) return null;
  // Raw portable archive uploads carry the ZIP profile's own 25 MiB bound, not JSON overhead.
  if (PORTABLE_IMPORT_PATH.test(path)) return 'portable';
  if (ASSET_UPLOAD_PATH.test(path)) return 'asset';
  if (STORAGE_WRITE_PATH.test(path)) return 'storage';
  if (ARTIFACT_CONTENT_PATH.test(path)) return 'content';
  return 'default';
}

export function bodyLimitFor(kind: Exclude<BodyLimitKind, null>, policy: BodyLimitPolicy): { limit: number; knob: string } {
  switch (kind) {
    case 'content':
      return { limit: policy.MAX_CONTENT_BYTES + CONTENT_JSON_OVERHEAD, knob: 'MAX_CONTENT_BYTES' };
    case 'asset':
      return { limit: policy.MAX_ASSET_BYTES + ASSET_MULTIPART_OVERHEAD, knob: 'MAX_ASSET_BYTES' };
    case 'storage':
      return { limit: policy.MAX_STORAGE_VALUE_BYTES + STORAGE_JSON_OVERHEAD, knob: 'MAX_STORAGE_VALUE_BYTES' };
    case 'portable':
      return policy.MAX_DOWNLOAD_BYTES !== undefined && policy.MAX_DOWNLOAD_BYTES < MAX_PORTABLE_ARCHIVE_BYTES
        ? { limit: policy.MAX_DOWNLOAD_BYTES, knob: 'MAX_DOWNLOAD_BYTES' }
        : { limit: MAX_PORTABLE_ARCHIVE_BYTES, knob: 'MAX_PORTABLE_ARCHIVE_BYTES' };
    default:
      return { limit: DEFAULT_BODY_LIMIT_BYTES, knob: 'request body' };
  }
}

/**
 * Per-request body cap. `content-length` requests are refused up front; chunked requests are
 * cut off as soon as the cap is crossed (the stream is never fully buffered).
 */
export function requestBodyLimits(getPolicy: () => Promise<BodyLimitPolicy>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const kind = classifyBodyLimit(c.req.method, c.req.path);
    if (kind === null) return next();
    const policy = await getPolicy();
    const { limit, knob } = bodyLimitFor(kind, policy);
    // PortableService counts the actual stream under an export lease. Only reject an
    // oversized declaration here; bodyLimit would eagerly buffer chunked ZIPs before auth.
    if (kind === 'portable') {
      const observed = Number(c.req.header('content-length'));
      if (observed > limit) return c.json({
        error: 'payload_too_large', limit, observed,
        message: `Request body is ${observed} bytes; the limit for this endpoint is ${limit} bytes (${knob}).`,
      }, 413);
      return next();
    }
    const limiter = bodyLimit({
      maxSize: limit,
      onError: (ctx: Context) => {
        const declared = Number(ctx.req.header('content-length') ?? '');
        const observed = Number.isFinite(declared) && declared > 0 ? declared : null;
        return ctx.json(
          {
            error: 'payload_too_large',
            message:
              `Request body ${observed !== null ? `is ${observed} bytes` : 'exceeds the limit'}; ` +
              `the limit for this endpoint is ${limit} bytes (${knob}).`,
            limit,
            ...(observed !== null ? { observed } : {}),
          },
          413,
        );
      },
    });
    return limiter(c, next);
  };
}

/**
 * gzip/deflate for compressible responses over 1 KiB. Event streams are excluded (compression
 * would buffer keepalives), as is anything marked `Cache-Control: no-transform`.
 */
export function responseCompression(): MiddlewareHandler<AppEnv> {
  return compress({
    threshold: 1024,
    contentTypeFilter: (type) =>
      !/^text\/event-stream/i.test(type) &&
      /^(?:text\/|application\/(?:json|javascript|xml|x-ndjson|ld\+json|wasm)|image\/svg\+xml)/i.test(type),
  });
}

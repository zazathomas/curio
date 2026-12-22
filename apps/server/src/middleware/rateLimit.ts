/**
 * In-memory sliding-window rate limiter (AUTH-4, AC-4, HL-4).
 *
 * Keyed by namespace + key. Every trip is returned to the caller so it can be audited,
 * and no secret material (email, token) is kept in the limiter beyond the hashed key.
 */

import type { Context, MiddlewareHandler, Next } from 'hono';
import type { AppEnv } from '../context.js';
import { sha256 } from '../services/crypto.js';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  limit: number;
  retryAfterMs: number;
  resetAt: number;
}

interface Bucket {
  hits: number[];
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly maxKeys = 20_000) {}

  private prune(now: number): void {
    if (this.buckets.size <= this.maxKeys) return;
    const staleCutoff = now - 24 * 3600_000;
    for (const [key, bucket] of this.buckets) {
      if (bucket.hits.length === 0 || (bucket.hits.at(-1) ?? 0) < staleCutoff) {
        this.buckets.delete(key);
      } else {
        // Buckets are kept in LRU order, so remaining buckets are fresher.
        break;
      }
    }
    while (this.buckets.size > this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }

  hit(namespace: string, key: string, limit: number, windowMs: number, now = Date.now()): RateLimitResult {
    const bucketKey = `${namespace}:${sha256(key).slice(0, 32)}`;
    const existing = this.buckets.get(bucketKey);
    const bucket = existing ?? { hits: [] };
    const since = now - windowMs;
    bucket.hits = bucket.hits.filter((ts) => ts > since);
    const allowed = bucket.hits.length < limit;
    if (allowed) bucket.hits.push(now);
    // Refresh insertion order so the Map iterates from least- to most-recently used.
    if (existing) this.buckets.delete(bucketKey);
    this.buckets.set(bucketKey, bucket);
    this.prune(now);
    const oldest = bucket.hits[0] ?? now;
    return {
      allowed,
      remaining: Math.max(0, limit - bucket.hits.length),
      limit,
      retryAfterMs: allowed ? 0 : Math.max(0, oldest + windowMs - now),
      resetAt: oldest + windowMs,
    };
  }

  /** Read-only inspection used by tests and the operator panel. */
  count(namespace: string, key: string, windowMs: number, now = Date.now()): number {
    const bucket = this.buckets.get(`${namespace}:${sha256(key).slice(0, 32)}`);
    if (!bucket) return 0;
    return bucket.hits.filter((ts) => ts > now - windowMs).length;
  }

  reset(): void {
    this.buckets.clear();
  }
}

export interface RateLimitRule {
  namespace: string;
  limit: number;
  windowMs: number;
  keyFrom: (c: Context<AppEnv>) => string | null;
}

export const RATE_LIMITS = {
  /** Magic-link generation per IP (AUTH-4). */
  magicLinkIp: { namespace: 'magic_link_ip', limit: 10, windowMs: 3600_000 },
  /** Magic-link generation per target email (AUTH-4). */
  magicLinkEmail: { namespace: 'magic_link_email', limit: 5, windowMs: 3600_000 },
  /** Magic-link generation per artifact (AUTH-4). */
  magicLinkArtifact: { namespace: 'magic_link_artifact', limit: 20, windowMs: 24 * 3600_000 },
  /** HL-2 confirmation requests per credential and per artifact (HL-4). */
  pendingActionToken: { namespace: 'pending_action_token', limit: 10, windowMs: 3600_000 },
  pendingActionArtifact: { namespace: 'pending_action_artifact', limit: 20, windowMs: 3600_000 },
  /** Public-link anonymous reads per IP and per artifact (AC-4). */
  publicReadIp: { namespace: 'public_read_ip', limit: 300, windowMs: 60_000 },
  publicReadArtifact: { namespace: 'public_read_artifact', limit: 600, windowMs: 60_000 },
  /** Anonymous sign-in attempts per IP. */
  signInIp: { namespace: 'signin_ip', limit: 30, windowMs: 900_000 },
  /** CIMD client_id metadata document lookups per user (oauth/authorize GET and POST). */
  oauthClientMetadataUser: { namespace: 'oauth_client_metadata_user', limit: 10, windowMs: 60_000 },
} as const;

export interface RateLimitDenied {
  allowed: false;
  rule: string;
  retryAfterSeconds: number;
  limit: number;
}

/**
 * Apply a rule; returns null when allowed, or the denial details for the caller to
 * emit `429` + an audit entry.
 */
export function checkRateLimit(
  limiter: RateLimiter,
  rule: { namespace: string; limit: number; windowMs: number },
  key: string,
): RateLimitDenied | null {
  const result = limiter.hit(rule.namespace, key, rule.limit, rule.windowMs);
  if (result.allowed) return null;
  return {
    allowed: false,
    rule: rule.namespace,
    retryAfterSeconds: Math.ceil(result.retryAfterMs / 1000),
    limit: rule.limit,
  };
}

/** Generic middleware for cheap per-route limits. */
export function rateLimitMiddleware(limiter: RateLimiter, rule: RateLimitRule): MiddlewareHandler<AppEnv> {
  return async (c: Context<AppEnv>, next: Next) => {
    const key = rule.keyFrom(c);
    if (!key) return next();
    const denied = checkRateLimit(limiter, rule, key);
    if (denied) {
      c.header('Retry-After', String(denied.retryAfterSeconds));
      return c.json({ error: 'rate_limited', rule: denied.rule, retry_after: denied.retryAfterSeconds }, 429);
    }
    return next();
  };
}

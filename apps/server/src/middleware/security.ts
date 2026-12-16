/**
 * Security headers, CSP builders, and Host-based origin isolation (RD-2, RD-3).
 *
 * Render-origin requests may only reach render/vendor routes; the app origin never serves
 * user-authored executable HTML, and no cookies are ever set on the render origin.
 */

import { createHash } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import type { AppConfig } from '../config.js';
import type { PolicyValues } from '../services/policy.js';

export interface AppEnv {
  Variables: {
    isRenderHost: boolean;
    renderConfig: AppConfig;
  };
}

/**
 * Hostname for either an absolute origin (`https://host:port`) or a raw `Host` header value.
 * Note: `new URL('localhost:3210')` parses "localhost:" as a scheme, so bare host:port
 * values must be stripped manually rather than handed to the URL parser.
 */
export function hostnameOf(originOrHost: string): string {
  const value = originOrHost.trim().toLowerCase();
  if (value.includes('://')) {
    try {
      return new URL(value).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value : value.slice(1, end);
  }
  return value.split(':')[0] ?? '';
}

/** CDN allowlist entries become CSP source expressions (scheme+host only). */
export function cdnSources(allowlist: string[]): string[] {
  return allowlist
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      try {
        const url = new URL(entry.includes('://') ? entry : `https://${entry}`);
        return url.origin;
      } catch {
        return '';
      }
    })
    .filter((entry) => entry.length > 0);
}

/**
 * Exact render-origin CSP (RD-3). `connect-src 'none'` unless a CDN is explicitly allowed.
 *
 * `frameAncestors` is the *operator-configured* embed allowlist and is only ever passed for
 * a public artifact with `embed_enabled = true` (Phase 3 RD-3). Everything else — sandbox,
 * `default-src 'none'`, `connect-src 'none'` — stays byte-identical.
 */
export function buildRenderCsp(
  config: AppConfig,
  policy: Pick<PolicyValues, 'CDN_ALLOWLIST'>,
  frameAncestors: readonly string[] = [],
): string {
  const cdn = cdnSources(policy.CDN_ALLOWLIST);
  const extra = cdn.length > 0 ? ` ${cdn.join(' ')}` : '';
  const embed = frameAncestors.map((origin) => origin.trim()).filter((origin) => origin.length > 0);
  const ancestors = embed.length > 0 ? `${config.baseUrl} ${embed.join(' ')}` : `${config.baseUrl}`;
  return [
    `default-src 'none'`,
    `script-src 'self' 'unsafe-inline'${extra}`,
    `style-src 'self' 'unsafe-inline'${extra}`,
    `img-src 'self' data: blob:${extra}`,
    `font-src 'self' data:${extra}`,
    `connect-src 'none'`,
    `frame-ancestors ${ancestors}`,
    `base-uri 'none'`,
    `form-action 'none'`,
  ].join('; ');
}

/**
 * The one inline script the app origin serves: the magic-link verify page auto-submits its
 * POST form (`routes/auth.ts`). It is allowed by hash so `script-src` needs no `'unsafe-inline'`.
 */
export const VERIFY_AUTOSUBMIT_SCRIPT = "document.querySelector('form')?.requestSubmit?.();";
export const VERIFY_AUTOSUBMIT_SCRIPT_HASH = `'sha256-${createHash('sha256').update(VERIFY_AUTOSUBMIT_SCRIPT, 'utf8').digest('base64')}'`;

/** CSP for the app origin (never executes user HTML; frames only render origin). */
export function buildAppCsp(config: AppConfig): string {
  const frameSrc = config.renderOrigin ? `${config.baseUrl} ${config.renderOrigin}` : `${config.baseUrl}`;
  return [
    `default-src 'self'`,
    // The SPA ships no inline scripts (theme boot is a same-origin file); only the verify page's
    // hashed auto-submit is allowed. Styles keep 'unsafe-inline' for Radix/Tailwind runtime styles.
    `script-src 'self' ${VERIFY_AUTOSUBMIT_SCRIPT_HASH}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob:`,
    `font-src 'self' data:`,
    `connect-src 'self'`,
    `frame-src ${frameSrc}`,
    `frame-ancestors 'none'`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
  ].join('; ');
}

export const RENDER_SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  // No X-Frame-Options: framing by BASE_URL is intentional and governed by frame-ancestors.
  // No Permissions-Policy: `interest-cohort=()` was retired with the FLoC origin trial, so
  // naming it only advertises a feature browsers no longer implement.
};

function parseHostHeader(raw: string): { hostname: string; port: string | null } {
  const value = raw.trim().toLowerCase();
  if (!value) return { hostname: '', port: null };
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end === -1) return { hostname: value, port: null };
    const hostname = value.slice(1, end);
    const rest = value.slice(end + 1);
    const port = rest.startsWith(':') && rest.length > 1 ? rest.slice(1) : null;
    return { hostname, port };
  }
  const colon = value.indexOf(':');
  if (colon === -1) return { hostname: value, port: null };
  const port = value.slice(colon + 1);
  return { hostname: value.slice(0, colon), port: port.length > 0 ? port : null };
}

/** Mark whether the request arrived on the render origin, and lock down that host. */
export function hostGuard(config: AppConfig): MiddlewareHandler<AppEnv> {
  const renderUrl = config.renderOrigin ? new URL(config.renderOrigin) : null;
  const renderHost = renderUrl ? renderUrl.host.toLowerCase() : null;
  const renderHostname = config.renderOrigin ? hostnameOf(config.renderOrigin) : null;
  const baseHostname = hostnameOf(config.baseUrl);
  const renderEffectivePort = renderUrl
    ? renderUrl.port || (renderUrl.protocol === 'https:' ? '443' : renderUrl.protocol === 'http:' ? '80' : '')
    : null;

  return async (c, next) => {
    const rawHost = (c.req.header('host') ?? '').trim().toLowerCase();
    let isRenderHost = false;
    if (renderHost !== null && renderHostname !== null && rawHost.length > 0) {
      if (rawHost === renderHost) {
        isRenderHost = true;
      } else {
        const parsed = parseHostHeader(rawHost);
        if (parsed.hostname === renderHostname) {
          if (parsed.port !== null) {
            isRenderHost = parsed.port === renderEffectivePort;
          } else if (renderHostname !== baseHostname) {
            // Distinct-hostname render origin without explicit port in Host header.
            isRenderHost = true;
          }
        }
      }
    }
    c.set('isRenderHost', isRenderHost);
    c.set('renderConfig', config);
    await next();
  };
}

/** Guard for render-only routes: 404 on the app origin when RENDER_ORIGIN is configured. */
export function renderOriginOnly(config: AppConfig): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const isRenderHost = c.get('isRenderHost');
    if (config.renderOrigin && !isRenderHost) return c.json({ error: 'not_found' }, 404);
    if (!config.renderOrigin) {
      // Single-host fallback: never serve navigable executable HTML from BASE_URL (RD-2).
      return c.json({ error: 'not_found' }, 404);
    }
    await next();
  };
}

export function applyRenderHeaders(
  c: { header: (name: string, value: string) => void },
  config: AppConfig,
  policy: Pick<PolicyValues, 'CDN_ALLOWLIST'>,
  frameAncestors: readonly string[] = [],
): void {
  for (const [name, value] of Object.entries(RENDER_SECURITY_HEADERS)) c.header(name, value);
  c.header('Content-Security-Policy', buildRenderCsp(config, policy, frameAncestors));
}

/** Cache headers for authorized artifact reads (RD-9). */
export function cacheHeaders(etag?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Cache-Control': 'private, max-age=0, must-revalidate',
  };
  if (etag) headers.ETag = `"${etag}"`;
  return headers;
}

/**
 * RFC 9110 §13.1.2 `If-None-Match` comparison.
 *
 * The list form (`"a", "b"`) and `*` are legal, and a validator becomes weak (`W/"..."`)
 * whenever a transforming intermediary gzip-encodes the response, so a byte-for-byte string
 * comparison against our strong tag would revalidate to `200` forever (RD-9 revalidation).
 * Weak comparison is therefore required here: the opaque tag is what we compare.
 */
export function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  // `cacheHeaders` wraps the opaque tag in quotes, and only the `W/` prefix is dropped for a
  // weak comparison, so the quoted entity-tag is what gets compared.
  const target = `"${etag}"`;
  return header.split(',').some((candidate) => {
    const value = candidate.trim();
    return value === '*' || value.replace(/^W\//, '') === target;
  });
}

/** Raw download headers: always an attachment and never sniffed (RD-2, EX-1). */
export function attachmentHeaders(filename: string, contentType: string, byteLength?: number): Record<string, string> {
  const safe = filename.replace(/[^\w.-]+/g, '_');
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${safe}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=0, must-revalidate',
  };
  if (byteLength !== undefined) headers['Content-Length'] = String(byteLength);
  return headers;
}

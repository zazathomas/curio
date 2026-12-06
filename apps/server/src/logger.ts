/**
 * Minimal structured logger. Never logs artifact bodies, tokens, magic links, cookies,
 * or user prompts (AGENTS.md §2.8); callers pass metadata only.
 *
 * Secret-bearing keys are redacted in both log fields and logger bindings. Keys are
 * matched after normalization (lower-cased, `_` and `-` removed), so `refresh_token`,
 * `refreshToken` and `Refresh-Token` are all treated alike.
 */

import { getRequestId } from './requestContext.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

/**
 * Keys whose values are never written to the log, in normalized form (see `normalizeKey`).
 * Matching is by exact normalized name rather than substring so that identifiers such as
 * `token_id`, `token_name` or `next_token` remain visible.
 */
const REDACT_KEYS = new Set([
  // Credentials and request/authentication material
  'token',
  'curiotoken',
  'authorization',
  'proxyauthorization',
  'bearer',
  'bearertoken',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'xapikey',
  'privatekey',
  'hmac',
  'signature',
  // OAuth, PKCE and confirmation flows
  'clientsecret',
  'codeverifier',
  'code',
  // Sessions and cookies
  'cookie',
  'setcookie',
  'sessionsecret',
  'sessioncookie',
  'curiosession',
  'password',
  'secret',
  // Artifact bodies and user content
  'content',
  'body',
  'files',
  'prompt',
  // Magic-link material
  'tokenhash',
  'magiclink',
  'magiclinktoken',
  'urltoken',
]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Log-safe projection of an arbitrary value: redacted keys, bounded depth and length. */
function redact(value: unknown, depth = 0): JsonValue {
  if (depth > 4) return '[truncated]';
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1));
  if (typeof value === 'object') {
    const out: { [key: string]: JsonValue } = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = REDACT_KEYS.has(normalizeKey(key)) ? '[redacted]' : redact(inner, depth + 1);
    }
    return out;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return value.length > 500 ? `${value.slice(0, 500)}...` : value;
  return '[unserializable]';
}

export function createLogger(level: LogLevel = 'info', bindings: Record<string, unknown> = {}): Logger {
  const write = (lvl: Exclude<LogLevel, 'silent'>, message: string, fields?: Record<string, unknown>): void => {
    if (LEVELS[lvl] < LEVELS[level]) return;
    const requestId = getRequestId();
    const record = {
      ts: new Date().toISOString(),
      level: lvl,
      msg: message,
      // Correlates with the X-Request-Id response header and audit `details.request_id`.
      ...(requestId ? { request_id: requestId } : {}),
      ...(redact(bindings) as { [key: string]: JsonValue }),
      ...(fields ? (redact(fields) as { [key: string]: JsonValue }) : {}),
    };
    const line = JSON.stringify(record);
    if (lvl === 'error') console.error(line);
    else if (lvl === 'warn') console.warn(line);
    // eslint-disable-next-line no-console -- structured stdout logging is the sink here.
    else console.log(line);
  };
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (extra) => createLogger(level, { ...bindings, ...extra }),
  };
}

export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

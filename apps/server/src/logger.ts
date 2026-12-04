/**
 * Minimal structured logger. Never logs artifact bodies, tokens, magic links, cookies,
 * or user prompts (AGENTS.md §2.6); callers pass metadata only.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

const REDACT_KEYS = new Set([
  'token',
  'curio_token',
  'authorization',
  'cookie',
  'set-cookie',
  'password',
  'secret',
  'session_secret',
  'content',
  'body',
  'files',
  'prompt',
  'token_hash',
  'magic_link',
  'url_token',
]);

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Log-safe projection of an arbitrary value: redacted keys, bounded depth and length. */
function redact(value: unknown, depth = 0): JsonValue {
  if (depth > 4) return '[truncated]';
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1));
  if (typeof value === 'object') {
    const out: { [key: string]: JsonValue } = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = REDACT_KEYS.has(key.toLowerCase()) ? '[redacted]' : redact(inner, depth + 1);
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
    const record = {
      ts: new Date().toISOString(),
      level: lvl,
      msg: message,
      ...bindings,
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

/**
 * Regression tests for structured logger redaction (AGENTS.md §2.8 zero leakage).
 *
 * Before this suite, redaction matched only a handful of exact lower-case key names, so
 * `refreshToken`, `client_secret`, `apiKey`, `code_verifier` and friends were written to
 * the log in clear, and values passed as logger bindings were never redacted at all.
 */

import { describe, expect, it, vi } from 'vitest';
import { createLogger, type Logger, type LogLevel } from '../src/logger.js';

type Line = Record<string, unknown>;

/** Capture every line the logger writes to any console sink while `run` executes. */
function captureLines(run: () => void): string[] {
  const lines: string[] = [];
  const mocks = (['log', 'info', 'warn', 'error'] as const).map((sink) =>
    vi.spyOn(console, sink).mockImplementation((...args: unknown[]) => {
      lines.push(String(args[0] ?? ''));
    }),
  );
  try {
    run();
  } finally {
    for (const mock of mocks) mock.mockRestore();
  }
  return lines;
}

function capture(run: (log: Logger) => void, level: LogLevel = 'debug'): Line[] {
  return captureLines(() => run(createLogger(level))).map((line) => JSON.parse(line) as Line);
}

const SECRET_KEYS = {
  refresh_token: 'rt-0',
  refreshToken: 'rt-1',
  REFRESH_TOKEN: 'rt-2',
  'Refresh-Token': 'rt-3',
  access_token: 'at-0',
  accessToken: 'at-1',
  id_token: 'it-0',
  idToken: 'it-1',
  client_secret: 'cs-0',
  clientSecret: 'cs-1',
  code_verifier: 'cv-0',
  codeVerifier: 'cv-1',
  api_key: 'ak-0',
  apiKey: 'ak-1',
  APIKEY: 'ak-2',
  'x-api-key': 'ak-3',
  bearer: 'br-0',
  Bearer: 'br-1',
  session_secret: 'ss-0',
  sessionSecret: 'ss-1',
  private_key: 'pk-0',
  privateKey: 'pk-1',
  signature: 'sig-0',
  hmac: 'hmac-0',
  code: 'confirm-0',
  authorization: 'Bearer header-0',
  cookie: 'curio_session=abc',
  'set-cookie': 'curio_session=abc',
  password: 'pw-0',
  proxy_authorization: 'Basic abc',
  magic_link_token: 'ml-0',
} as const;

const SAFE_KEYS = {
  user_id: 'user-123',
  requestId: 'req-123',
  token_id: 'token-uuid',
  token_name: 'cli-token',
  next_token: 'cursor-abc',
  status_code: 403,
  error_code: 'missing_scope',
  client_id: 'public-client-id',
  scope: 'curio:read',
  email: 'owner@example.com',
  artifact_id: 'artifact-1',
} as const;

describe('logger redaction', () => {
  it('redacts secret keys regardless of case, underscores or hyphens', () => {
    const [line] = capture((log) => log.info('oauth_token_issued', { ...SECRET_KEYS }));
    for (const key of Object.keys(SECRET_KEYS)) {
      expect(line![key], key).toBe('[redacted]');
    }
    expect(line!.msg).toBe('oauth_token_issued');
    expect(line!.level).toBe('info');
  });

  it('leaves non-secret keys intact', () => {
    const [line] = capture((log) => log.info('artifact_read', { ...SAFE_KEYS }));
    for (const [key, value] of Object.entries(SAFE_KEYS)) {
      expect(line![key], key).toBe(value);
    }
  });

  it('redacts bindings passed to createLogger() and child()', () => {
    const lines = captureLines(() => {
      const log = createLogger('debug', { refreshToken: 'rt-binding', requestId: 'req-1' });
      log.info('one');
      log
        .child({ accessToken: 'at-child', userId: 'user-1', auth: { clientSecret: 'cs-nested', kind: 'oauth' } })
        .warn('two');
    });
    const [first, second] = lines.map((line) => JSON.parse(line) as Line);
    expect(first).toMatchObject({ msg: 'one', refreshToken: '[redacted]', requestId: 'req-1' });
    expect(second).toMatchObject({
      msg: 'two',
      refreshToken: '[redacted]',
      accessToken: '[redacted]',
      userId: 'user-1',
      auth: { clientSecret: '[redacted]', kind: 'oauth' },
    });
  });

  it('redacts nested objects and arrays', () => {
    const [line] = capture((log) =>
      log.info('nested', {
        oauth: { refresh_token: 'rt', grant_type: 'authorization_code' },
        sessions: [
          { id: 's1', token: 't1' },
          { id: 's2', token: 't2' },
        ],
      }),
    );
    expect(line!.oauth).toEqual({ refresh_token: '[redacted]', grant_type: 'authorization_code' });
    expect(line!.sessions).toEqual([
      { id: 's1', token: '[redacted]' },
      { id: 's2', token: '[redacted]' },
    ]);
  });

  it('keeps the depth, array and string caps and serializes dates', () => {
    const deep = { a: { b: { c: { d: { e: { f: 'too deep' } } } } } };
    const [line] = capture((log) =>
      log.info('caps', {
        deep,
        many: Array.from({ length: 25 }, (_, i) => i),
        long: 'x'.repeat(600),
        at: new Date('2026-01-01T00:00:00.000Z'),
        nothing: null,
      }),
    );
    expect(line!.deep).toEqual({ a: { b: { c: { d: '[truncated]' } } } });
    expect((line!.many as number[]).length).toBe(20);
    expect(line!.long).toBe(`${'x'.repeat(500)}...`);
    expect(line!.at).toBe('2026-01-01T00:00:00.000Z');
    expect(line!.nothing).toBeNull();
  });

  it('honours the configured level and routes each level to its console sink', () => {
    const log = createLogger('warn');
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      log.debug('debug');
      log.info('info');
      log.warn('warn', { password: 'pw' });
      log.error('error');
      expect(info).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledTimes(1);
      expect(JSON.parse(warn.mock.calls[0]![0] as string)).toMatchObject({
        level: 'warn',
        msg: 'warn',
        password: '[redacted]',
      });
    } finally {
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });
});

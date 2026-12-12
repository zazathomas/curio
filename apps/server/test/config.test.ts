import { describe, expect, it, vi } from 'vitest';
import { loadConfig, isLoopbackHost } from '../src/config.js';

const base = {
  BASE_URL: 'https://curio.example.com',
  SQLITE_PATH: '/tmp/curio-test.db',
  SESSION_SECRET: 'x'.repeat(40),
};

describe('config guards', () => {
  it('requires exactly one database backend', () => {
    expect(() => loadConfig({ ...base, DATABASE_URL: 'postgres://u:p@h/db' })).toThrow(/exactly one database/i);
    expect(() => loadConfig({ ...base, SQLITE_PATH: undefined })).toThrow(/No database configured/i);
  });

  it('treats an empty SQLITE_PATH as unset so compose can switch to Postgres', () => {
    // `docker compose` clears inherited env vars with `SQLITE_PATH: ""`; the image must not
    // bake in a SQLite default that collides with DATABASE_URL (PHASE-1-VALIDATION item 5).
    const postgres = loadConfig({ ...base, DATABASE_URL: 'postgres://u:p@h/db', SQLITE_PATH: '' });
    expect(postgres.DATABASE_URL).toBe('postgres://u:p@h/db');
    expect(postgres.SQLITE_PATH).toBeUndefined();

    const sqlite = loadConfig({ ...base, SQLITE_PATH: ' /tmp/curio.db ' });
    expect(sqlite.SQLITE_PATH).toBe('/tmp/curio.db');
    expect(sqlite.DATABASE_URL).toBeUndefined();

    // Both configured non-empty is still a startup error, not a silent preference.
    expect(() =>
      loadConfig({ ...base, DATABASE_URL: 'postgres://u:p@h/db', SQLITE_PATH: '/tmp/curio.db' }),
    ).toThrow(/exactly one database/i);
  });

  it('requires a 32+ byte session secret outside local mode', () => {
    expect(() => loadConfig({ ...base, SESSION_SECRET: 'short' })).toThrow(/SESSION_SECRET/);
    const local = loadConfig({
      ...base,
      SESSION_SECRET: undefined,
      AUTH_MODE: 'local',
      HOST: '127.0.0.1',
    });
    expect(local.sessionSecretEphemeral).toBe(true);
    expect(local.sessionSecret.length).toBeGreaterThanOrEqual(32);
  });

  it('refuses local auto-login on non-loopback hosts without an override', () => {
    expect(() =>
      loadConfig({
        ...base,
        AUTH_MODE: 'local',
        LOCAL_DEV_AUTO_LOGIN: 'true',
        HOST: '0.0.0.0',
      }),
    ).toThrow(/non-loopback host/);

    const allowed = loadConfig({
      ...base,
      AUTH_MODE: 'local',
      LOCAL_DEV_AUTO_LOGIN: 'true',
      HOST: '0.0.0.0',
      ALLOW_NON_LOOPBACK_LOCAL_AUTH: 'true',
    });
    expect(allowed.host).toBe('0.0.0.0');

    const loopback = loadConfig({ ...base, AUTH_MODE: 'local', LOCAL_DEV_AUTO_LOGIN: 'true', HOST: 'localhost' });
    expect(loopback.AUTH_MODE).toBe('local');
    expect(isLoopbackHost('::1')).toBe(true);
  });

  it('defaults the bind host by auth mode', () => {
    expect(loadConfig({ ...base, AUTH_MODE: 'local' }).host).toBe('127.0.0.1');
    expect(loadConfig({ ...base, AUTH_MODE: 'magic_link', SMTP_HOST: 'smtp.test' }).host).toBe('0.0.0.0');
  });

  it('rejects a RENDER_ORIGIN equal to BASE_URL and strips trailing slashes', () => {
    expect(() => loadConfig({ ...base, RENDER_ORIGIN: 'https://curio.example.com' })).toThrow(
      /distinct origin/,
    );
    const config = loadConfig({
      ...base,
      BASE_URL: 'https://curio.example.com/',
      RENDER_ORIGIN: 'https://render.curio.example.com/',
    });
    expect(config.baseUrl).toBe('https://curio.example.com');
    expect(config.renderOrigin).toBe('https://render.curio.example.com');
  });

  it('requires OIDC settings for oidc/hybrid modes', () => {
    expect(() => loadConfig({ ...base, AUTH_MODE: 'oidc' })).toThrow(/OIDC_ISSUER/);
    const hybrid = loadConfig({
      ...base,
      AUTH_MODE: 'hybrid',
      OIDC_ISSUER: 'https://issuer.example.com',
      OIDC_CLIENT_ID: 'client',
      SMTP_HOST: 'smtp.test',
    });
    expect(hybrid.AUTH_MODE).toBe('hybrid');
    expect(hybrid.OIDC_REQUIRE_EMAIL_VERIFIED).toBe(true);

    const relaxed = loadConfig({
      ...base,
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: 'https://issuer.example.com',
      OIDC_CLIENT_ID: 'client',
      OIDC_REQUIRE_EMAIL_VERIFIED: 'false',
    });
    expect(relaxed.OIDC_REQUIRE_EMAIL_VERIFIED).toBe(false);
  });

  it('requires SMTP in production magic-link and hybrid modes', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', AUTH_MODE: 'magic_link' })).toThrow(
      /SMTP_HOST/,
    );
    expect(() =>
      loadConfig({
        ...base,
        NODE_ENV: 'production',
        AUTH_MODE: 'hybrid',
        OIDC_ISSUER: 'https://issuer.example.com',
        OIDC_CLIENT_ID: 'client',
      }),
    ).toThrow(/SMTP_HOST/);
    // A local mail sink is a development aid, never a substitute for delivery.
    expect(() =>
      loadConfig({ ...base, NODE_ENV: 'production', AUTH_MODE: 'magic_link', EMAIL_SINK_DIR: '/data/mail' }),
    ).toThrow(/SMTP_HOST/);
  });

  it('resolves the local mail sink from EMAIL_SINK_DIR or beside ASSETS_DIR', () => {
    expect(loadConfig({ ...base, AUTH_MODE: 'local' }).emailSinkDir).toBe('/data/mail');
    expect(loadConfig({ ...base, ASSETS_DIR: ' /srv/curio/assets/ ' }).emailSinkDir).toBe('/srv/curio/mail');
    expect(loadConfig({ ...base, EMAIL_SINK_DIR: ' /var/lib/curio/mail ' }).emailSinkDir).toBe(
      '/var/lib/curio/mail',
    );
    // Blank means unset, like every other optional directory.
    expect(loadConfig({ ...base, EMAIL_SINK_DIR: '' }).emailSinkDir).toBe('/data/mail');
    expect(loadConfig(base).EMAIL_SINK_RETENTION_HOURS).toBe(24);
    for (const value of ['0', '0.5', '8761', 'invalid']) {
      expect(() => loadConfig({ ...base, EMAIL_SINK_RETENTION_HOURS: value })).toThrow(/EMAIL_SINK_RETENTION_HOURS/);
    }
  });

  it('warns non-production magic-link mode about the local mail sink, not stdout', () => {
    const warnings: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });
    try {
      expect(loadConfig({ ...base, EMAIL_SINK_DIR: '/tmp/curio-mail' }).emailSinkDir).toBe('/tmp/curio-mail');
    } finally {
      warn.mockRestore();
    }
    const warning = warnings.find((line) => line.includes('SMTP_HOST is unset'));
    expect(warning).toContain('/tmp/curio-mail');
    expect(warning).toContain('local mail sink');
    expect(warning).not.toMatch(/stdout/i);
  });

  it('parses policy defaults and integer limits', () => {
    const config = loadConfig({
      ...base,
      POLICY_EMAIL_DOMAINS: 'Example.COM, @other.org ',
      CDN_ALLOWLIST: 'https://fonts.googleapis.com,cdn.example.com',
      MAX_CONTENT_BYTES: '2048',
    });
    expect(config.POLICY_EMAIL_DOMAINS).toEqual(['example.com', '@other.org']);
    expect(config.CDN_ALLOWLIST).toHaveLength(2);
    expect(config.MAX_CONTENT_BYTES).toBe(2048);
    expect(config.POLICY_PUBLIC_LINKS).toBe(false);
    expect(config.CAP_DOWNLOADS).toBe(true);
    expect(config.CAP_STORAGE).toBe(false);
    expect(config.POLICY_AGENT_SHARE_CONFIRMATION).toBe('all');
  });
});

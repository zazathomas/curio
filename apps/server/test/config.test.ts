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

  it('keeps the inspection mount disjoint from private data', () => {
    for (const key of ['SQLITE_PATH','BACKUP_DIR','ASSETS_DIR','EMAIL_SINK_DIR','EXPORT_QUEUE_DIR']) {
      expect(() => loadConfig({ ...base, INSPECTION_ENABLED:'true', [key]:'/data/X/../inspection-queue/private' })).toThrow(/must not overlap/);
    }
  });

  it('defaults visual inspection off with a dedicated queue path and gates auto-publish on summary storage', () => {
    const defaults = loadConfig(base);
    expect(defaults.INSPECTION_ENABLED).toBe(false);
    expect(defaults.INSPECTION_AUTO_PUBLISH).toBe(false);
    expect(defaults.INSPECTION_STORE_SUMMARIES).toBe(false);
    expect(defaults.INSPECTION_QUEUE_DIR).toBe('/data/inspection-queue');

    const configured = loadConfig({
      ...base,
      INSPECTION_ENABLED: 'true',
      INSPECTION_QUEUE_DIR: ' /srv/curio/inspection-queue ',
      INSPECTION_STORE_SUMMARIES: 'true',
      INSPECTION_AUTO_PUBLISH: 'true',
    });
    expect(configured.INSPECTION_ENABLED).toBe(true);
    expect(configured.INSPECTION_QUEUE_DIR).toBe('/srv/curio/inspection-queue');
    expect(configured.INSPECTION_STORE_SUMMARIES).toBe(true);
    expect(configured.INSPECTION_AUTO_PUBLISH).toBe(true);

    // Blank queue dir falls back to the dedicated default path, like other optional dirs.
    expect(loadConfig({ ...base, INSPECTION_QUEUE_DIR: '   ' }).INSPECTION_QUEUE_DIR).toBe(
      '/data/inspection-queue',
    );
    // Auto-publish must never run without sanitized summary retention enabled.
    expect(() =>
      loadConfig({ ...base, INSPECTION_ENABLED: 'true', INSPECTION_AUTO_PUBLISH: 'true' }),
    ).toThrow(/INSPECTION_STORE_SUMMARIES/);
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

  it('parses OIDC group settings and treats empty OIDC strings as unset', () => {
    const defaults = loadConfig({
      ...base,
      OIDC_ISSUER: '',
      OIDC_CLIENT_ID: '   ',
      OIDC_CLIENT_SECRET: '',
      OIDC_SCOPES: '',
      OIDC_GROUP_CLAIM: '',
      OIDC_GROUP_PATTERNS: '',
    });
    expect(defaults.OIDC_ISSUER).toBeUndefined();
    expect(defaults.OIDC_CLIENT_ID).toBeUndefined();
    expect(defaults.OIDC_CLIENT_SECRET).toBeUndefined();
    expect(defaults.OIDC_SCOPES).toBeUndefined();
    expect(defaults.OIDC_GROUP_PATTERNS).toBeUndefined();
    expect(defaults.OIDC_GROUP_CLAIM).toBe('groups');
    expect(defaults.OIDC_FETCH_USERINFO).toBe(true);
    expect(defaults.oidcScopes).toBe('openid email profile');
    expect(defaults.oidcGroupPatterns).toEqual([]);
    expect(defaults.oidcGroupsEnabled).toBe(false);

    expect(() =>
      loadConfig({ ...base, AUTH_MODE: 'oidc', OIDC_ISSUER: '  ', OIDC_CLIENT_ID: 'client' }),
    ).toThrow(/OIDC_ISSUER/);

    const configured = loadConfig({
      ...base,
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: ' https://issuer.example.com ',
      OIDC_CLIENT_ID: ' client ',
      OIDC_CLIENT_SECRET: ' secret ',
      OIDC_GROUP_CLAIM: ' cognito:groups ',
      OIDC_GROUP_PATTERNS: 'eng-*, /^ops-[0-9]+$/i',
    });
    expect(configured.OIDC_ISSUER).toBe('https://issuer.example.com');
    expect(configured.OIDC_CLIENT_ID).toBe('client');
    expect(configured.OIDC_CLIENT_SECRET).toBe('secret');
    expect(configured.OIDC_GROUP_CLAIM).toBe('cognito:groups');
    expect(configured.OIDC_FETCH_USERINFO).toBe(true);
    expect(
      loadConfig({
        ...base,
        OIDC_FETCH_USERINFO: 'false',
      }).OIDC_FETCH_USERINFO,
    ).toBe(false);
    expect(configured.oidcScopes).toBe('openid email profile groups');
    expect(configured.oidcGroupsEnabled).toBe(true);
    expect(configured.oidcGroupPatterns.map((pattern) => [pattern.raw, pattern.kind])).toEqual([
      ['eng-*', 'glob'],
      ['/^ops-[0-9]+$/i', 'regex'],
    ]);
  });

  it('resolves explicit OIDC_SCOPES and rejects missing openid', () => {
    const oidcBase = {
      ...base,
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: 'https://issuer.example.com',
      OIDC_CLIENT_ID: 'client',
      OIDC_GROUP_PATTERNS: 'eng-*',
    };
    expect(loadConfig({ ...oidcBase, OIDC_SCOPES: 'openid, email openid profile' }).oidcScopes).toBe(
      'openid email profile',
    );
    expect(() => loadConfig({ ...oidcBase, OIDC_SCOPES: 'email profile' })).toThrow(/openid/);
    expect(() => loadConfig({ ...oidcBase, OIDC_GROUP_CLAIM: 'x'.repeat(129) })).toThrow(
      /OIDC_GROUP_CLAIM/,
    );
    expect(() =>
      loadConfig({ ...base, AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://issuer.example.com', OIDC_CLIENT_ID: 'client', OIDC_GROUP_PATTERNS: '/(a+)+$/' }),
    ).toThrow(/Invalid OIDC group pattern/);
  });

  it('warns when OIDC group patterns are set outside oidc/hybrid mode', () => {
    const warnings: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });
    try {
      const config = loadConfig({
        ...base,
        AUTH_MODE: 'magic_link',
        SMTP_HOST: 'smtp.test',
        OIDC_GROUP_PATTERNS: 'eng-*',
      });
      expect(config.oidcGroupsEnabled).toBe(true);
      expect(config.oidcScopes).toBe('openid email profile groups');
    } finally {
      warn.mockRestore();
    }
    expect(
      warnings.some(
        (line) => line.includes('OIDC_GROUP_PATTERNS') && line.includes('AUTH_MODE=magic_link'),
      ),
    ).toBe(true);

    const oidcWarnings: string[] = [];
    const oidcWarn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      oidcWarnings.push(args.map(String).join(' '));
    });
    try {
      loadConfig({
        ...base,
        AUTH_MODE: 'oidc',
        OIDC_ISSUER: 'https://issuer.example.com',
        OIDC_CLIENT_ID: 'client',
        OIDC_GROUP_PATTERNS: 'eng-*',
      });
    } finally {
      oidcWarn.mockRestore();
    }
    expect(oidcWarnings.some((line) => line.includes('OIDC_GROUP_PATTERNS'))).toBe(false);
  });
});

describe('OAuth client metadata opt-in', () => {
  it('keeps OAUTH_CLIENT_METADATA_ENABLED off by default and parses explicit true', () => {
    expect(loadConfig({ ...base }).OAUTH_CLIENT_METADATA_ENABLED).toBe(false);
    expect(loadConfig({ ...base, OAUTH_CLIENT_METADATA_ENABLED: 'true' }).OAUTH_CLIENT_METADATA_ENABLED).toBe(true);
    expect(loadConfig({ ...base, OAUTH_CLIENT_METADATA_ENABLED: '1' }).OAUTH_CLIENT_METADATA_ENABLED).toBe(true);
    expect(loadConfig({ ...base, OAUTH_CLIENT_METADATA_ENABLED: 'false' }).OAUTH_CLIENT_METADATA_ENABLED).toBe(false);
  });
});

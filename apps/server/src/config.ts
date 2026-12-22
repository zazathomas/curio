/**
 * Environment parsing and startup guards (PHASE-1-PLAN §3.1).
 * Fails fast with actionable messages instead of starting a half-configured server.
 */

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { localEmailSchema, type InviteDelivery } from '@curio/shared';
import {
  compileOidcGroupPatterns,
  resolveOidcScopes,
  type OidcGroupPattern,
} from './services/oidcGroups.js';

const boolFromEnv = (defaultValue: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value) => {
      if (value === undefined) return defaultValue;
      if (typeof value === 'boolean') return value;
      return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
    });

const intFromEnv = (defaultValue: number, min = 0, max?: number) =>
  z
    .union([z.number(), z.string()])
    .optional()
    .transform((value) => (value === undefined || value === '' ? defaultValue : Number(value)))
    .refine((value) => Number.isInteger(value) && value >= min && (max === undefined || value <= max), {
      message: max === undefined ? `Expected an integer >= ${min}` : `Expected an integer between ${min} and ${max}`,
    });

const listFromEnv = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? '')
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length > 0),
  );

/** Empty strings are how compose/Docker clear an inherited env var; treat them as unset. */
const optionalNonEmptyString = z
  .string()
  .optional()
  .transform((value) => {
    const trimmed = value?.trim();
    return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
  });

/** Trimmed value, or `fallback` when unset/blank (compose clears vars with ""). */
const nonEmptyOrDefault = (fallback: string) =>
  z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim();
      return trimmed === undefined || trimmed.length === 0 ? fallback : trimmed;
    });

const urlNoTrailingSlash = (label: string) =>
  z
    .string()
    .min(1, `${label} is required.`)
    .transform((value) => value.replace(/\/+$/, ''))
    .refine((value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    }, { message: `${label} must be a valid http(s) URL.` });

export const authModeSchema = z.enum(['magic_link', 'oidc', 'hybrid', 'local', 'plugin']);
export type AuthMode = z.infer<typeof authModeSchema>;

const envSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: intFromEnv(3000, 1),
  HOST: z.string().optional(),
  BASE_URL: urlNoTrailingSlash('BASE_URL'),
  RENDER_ORIGIN: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === '' ? undefined : value.trim().replace(/\/+$/, '')))
    .refine((value) => value === undefined || /^https?:\/\/[^/]+$/.test(value), {
      message: 'RENDER_ORIGIN must be a bare http(s) origin with no path or trailing slash.',
    }),
  DATABASE_URL: optionalNonEmptyString,
  /**
   * AD-3: owner-role connection used only to run migrations, so the runtime role can stay
   * least-privileged (INSERT/SELECT on `audit_log`).
   */
  DATABASE_MIGRATE_URL: optionalNonEmptyString,
  SQLITE_PATH: optionalNonEmptyString,
  /**
   * Directory for operator-triggered SQLite backups (`POST /api/v1/admin/db/backup`).
   * Defaults to `<SQLITE_PATH dir>/backups`. Ignored on Postgres (use pg_dump / PITR).
   */
  BACKUP_DIR: optionalNonEmptyString,
  /** Run `PRAGMA quick_check` on SQLite at startup and refuse to serve a corrupt file (default on). */
  SQLITE_STARTUP_CHECK: boolFromEnv(true),
  SESSION_SECRET: z.string().optional(),
  AUTH_MODE: authModeSchema.default('magic_link'),
  // Phase 3 auth plugins (AUTH-6): built-in adapters or a path to an ESM module.
  AUTH_PLUGIN: optionalNonEmptyString,
  AUTH_PLUGIN_HYBRID: boolFromEnv(false),
  TAILSCALE_SOCKET_PATH: nonEmptyOrDefault('/var/run/tailscale/tailscaled.sock'),
  TAILSCALE_SERVE_HEADERS: boolFromEnv(false),
  TAILSCALE_CAP_KEY: nonEmptyOrDefault('curio.dev/cap/auth'),
  GATEWAY_JWKS_URL: optionalNonEmptyString,
  GATEWAY_JWT_SECRET: optionalNonEmptyString,
  GATEWAY_JWT_ISSUER: optionalNonEmptyString,
  GATEWAY_JWT_AUDIENCE: optionalNonEmptyString,
  GATEWAY_JWT_HEADER: nonEmptyOrDefault('x-curio-assertion'),
  TRUSTED_PROXY_CIDRS: listFromEnv,
  TRUSTED_GATEWAY_TAGS: listFromEnv,
  GATEWAY_USER_EMAIL_HEADER: nonEmptyOrDefault('x-forwarded-email'),
  GATEWAY_USER_NAME_HEADER: nonEmptyOrDefault('x-forwarded-user'),
  GATEWAY_MCP_DEFAULT_SCOPES: nonEmptyOrDefault('curio:read,curio:write,curio:export'),
  /**
   * AI-9 / audit O-17: MCP hosts (`clientInfo.name`, comma-separated) allowed to answer HL-2
   * confirmations inline through elicitation. Unset = every host that advertises the
   * capability; other hosts fall back to the queued web/email approval path.
   */
  ELICITATION_CLIENT_ALLOWLIST: optionalNonEmptyString,
  LOCAL_DEV_AUTO_LOGIN: boolFromEnv(false),
  /** Dev identity for auto-login and the local sign-in fallback; validated and normalised. */
  LOCAL_DEV_EMAIL: optionalNonEmptyString.pipe(localEmailSchema.optional()),
  /**
   * Non-operator account for probes and smoke tests against an AUTH_MODE=local server, so
   * automated checks never run as the operator. Validated and normalised like LOCAL_DEV_EMAIL.
   */
  LOCAL_TEST_USER_EMAIL: nonEmptyOrDefault('tester@localhost').pipe(localEmailSchema),
  ALLOW_NON_LOOPBACK_LOCAL_AUTH: boolFromEnv(false),
  // UI-UX U2: optional workspace branding (public metadata only, zero secrets).
  BRAND_NAME: nonEmptyOrDefault('Curio'),
  BRAND_BANNER_TEXT: z
    .string()
    .optional()
    .transform((value) => (value ?? '').trim().slice(0, 200)),
  BRAND_BANNER_TONE: z.enum(['neutral', 'info', 'warning']).default('neutral'),
  BRAND_LOGO_URL: z
    .string()
    .optional()
    .transform((value) => (value ?? '').trim().slice(0, 500))
    .refine((v) => v === '' || v.startsWith('/') || /^https?:\/\//i.test(v), {
      message: 'BRAND_LOGO_URL must be empty, a same-origin /path, or an http(s) URL.',
    }),
  BRAND_FAVICON_URL: z
    .string()
    .optional()
    .transform((value) => (value ?? '').trim().slice(0, 500))
    .refine((v) => v === '' || v.startsWith('/') || /^https?:\/\//i.test(v), {
      message: 'BRAND_FAVICON_URL must be empty, a same-origin /path, or an http(s) URL.',
    }),
  OIDC_ISSUER: optionalNonEmptyString,
  OIDC_CLIENT_ID: optionalNonEmptyString,
  OIDC_CLIENT_SECRET: optionalNonEmptyString,
  OIDC_SCOPES: optionalNonEmptyString,
  OIDC_GROUP_CLAIM: nonEmptyOrDefault('groups').pipe(
    z.string().max(128, 'OIDC_GROUP_CLAIM must be at most 128 characters.'),
  ),
  OIDC_GROUP_PATTERNS: optionalNonEmptyString,
  OIDC_FETCH_USERINFO: boolFromEnv(true),
  OIDC_REQUIRE_EMAIL_VERIFIED: boolFromEnv(true),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: intFromEnv(587, 1),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMTP_FROM: z.string().optional(),
  SMTP_FROM_NAME: z.string().optional(),
  SMTP_TLS: boolFromEnv(true),
  MAGIC_LINK_TTL_MINUTES: intFromEnv(15, 1),
  SESSION_TTL_DAYS: intFromEnv(30, 1),
  POLICY_PUBLIC_LINKS: boolFromEnv(false),
  POLICY_EMAIL_DOMAINS: listFromEnv,
  POLICY_AGENT_SHARE_CONFIRMATION: z.enum(['all', 'external', 'off']).default('all'),
  POLICY_EDITORS_CAN_INVITE: boolFromEnv(true),
  /**
   * Email domains whose users must sign in through SSO (OIDC or the identity plugin).
   * Invites to these addresses are delivered as a link-less notice, and magic links are
   * never issued or redeemed for them (AUTH-7).
   */
  POLICY_SSO_DOMAINS: listFromEnv,
  /** Hybrid modes only: may a signed-in human pick a non-default invite delivery? */
  POLICY_INVITE_DELIVERY_OVERRIDE: boolFromEnv(false),
  CDN_ALLOWLIST: z
    .string()
    .optional()
    .transform((value) =>
      (value ?? '')
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    ),
  CAP_DOWNLOADS: boolFromEnv(true),
  CAP_STORAGE: boolFromEnv(false),
  CAP_AI_COMPLETE: boolFromEnv(false),
  CAP_CONNECTORS: boolFromEnv(false),
  MAX_CONTENT_BYTES: intFromEnv(10 * 1024 * 1024, 1),
  MAX_RENDERED_BYTES: intFromEnv(16 * 1024 * 1024, 1),
  MAX_ASSET_BYTES: intFromEnv(20 * 1024 * 1024, 1),
  MAX_USER_ASSET_BYTES: intFromEnv(0, 0),
  // CM-8: optional per-artifact version cap; 0 means unlimited.
  MAX_VERSIONS_PER_ARTIFACT: intFromEnv(0, 0),
  MAX_STORAGE_BYTES: intFromEnv(5 * 1024 * 1024, 1),
  MAX_STORAGE_VALUE_BYTES: intFromEnv(262_144, 1024, 1_048_576),
  MAX_DOWNLOAD_BYTES: intFromEnv(25 * 1024 * 1024, 1),
  MAX_BUNDLE_FILES: intFromEnv(50, 1),
  MAX_GRANTS_PER_ARTIFACT: intFromEnv(50, 1),
  INVITE_EXPIRY_DAYS: intFromEnv(30, 1),
  OPERATOR_EMAILS: listFromEnv,
  // Phase 2 knobs (PHASE-2-PLAN §2.2).
  MAX_ROOM_PARTICIPANTS: intFromEnv(50, 1),
  COLLAB_SNAPSHOT_INTERVAL_MS: intFromEnv(300_000, 1_000),
  COLLAB_GRANT_CACHE_MS: intFromEnv(60_000, 500),
  ELICITATION_TIMEOUT_MS: intFromEnv(5_000, 100),
  AGENT_COMMENT_HOURLY_CAP: intFromEnv(60, 1),
  ASSETS_DIR: z
    .string()
    .optional()
    .transform((value) => (value && value.trim().length > 0 ? value.trim() : '/data/assets')),
  /**
   * Local mail sink: with SMTP_HOST unset, messages are spooled as 0600 JSON files in this
   * 0700 directory instead of being printed. Defaults to a `mail/` directory next to ASSETS_DIR.
   */
  EMAIL_SINK_DIR: optionalNonEmptyString,
  EMAIL_SINK_RETENTION_HOURS: intFromEnv(24, 1, 8760),
  EXPORT_WORKER_TIMEOUT_MS: intFromEnv(30_000, 1_000),
  EXPORT_WORKER_MAX_MEMORY_MB: intFromEnv(512, 64),
  EXPORT_WORKER_MODE: z.enum(['process', 'queue']).default('process'),
  EXPORT_QUEUE_DIR: z.string().optional().transform((value) => (value && value.trim() ? value.trim() : '/data/export-queue')),
  EXPORT_WORKER_ENTRY: optionalNonEmptyString,
  CHROMIUM_PATH: optionalNonEmptyString,
  OAUTH_ACCESS_TOKEN_TTL_SECONDS: intFromEnv(900, 60),
  OAUTH_REFRESH_TOKEN_TTL_DAYS: intFromEnv(30, 1),
  /**
   * OAuth Client ID Metadata Documents (CIMD, MCP 2026-07-28). Off by default: Curio makes
   * no outbound HTTP calls unless configured, and an egress-blocked server that advertised
   * CIMD would break sign-in that works today through dynamic registration.
   */
  OAUTH_CLIENT_METADATA_ENABLED: boolFromEnv(false),
  // Phase 3 knobs (PHASE-3-PLAN §2.2): AI proxy, retention, secret scanning, embeds, S3.
  MODEL_BASE_URL: optionalNonEmptyString,
  MODEL_API_KEY: optionalNonEmptyString,
  MODEL_MODEL: optionalNonEmptyString,
  USER_DAILY_TOKENS: intFromEnv(200_000, 1),
  ALLOW_VIEWER_BYOK: boolFromEnv(false),
  RETENTION_DAYS: intFromEnv(0, 0),
  RETENTION_PURGE_GRACE_DAYS: intFromEnv(7, 0),
  SECRET_SCAN_MODE: z.enum(['block', 'warn', 'off']).default('block'),
  EMBED_FRAME_ANCESTORS: listFromEnv,
  ASSET_STORE: z.enum(['local', 's3']).default('local'),
  S3_BUCKET: optionalNonEmptyString,
  S3_REGION: optionalNonEmptyString,
  S3_ENDPOINT: optionalNonEmptyString,
  S3_PREFIX: nonEmptyOrDefault('curio/assets'),
  S3_FORCE_PATH_STYLE: boolFromEnv(true),
  // Phase 4 knobs (PHASE-4-COLLAB-PLAN §2): JIT expiry sweeps and living dashboards.
  JIT_GRANT_SWEEP_INTERVAL_MS: intFromEnv(30_000, 50),
  REFRESH_MIN_INTERVAL_SECONDS: intFromEnv(60, 1),
  REFRESH_SCHEDULER_ENABLED: boolFromEnv(true),
  /**
   * Version-specific browser checks (desktop + mobile) run in the reviewer's browser.
   * `false` removes the surface entirely: no runs are recorded or exposed and the
   * correction-before-share measurement is paused.
   */
  ARTIFACT_CHECKS_ENABLED: boolFromEnv(true),
  /**
   * Visual inspection (`curio_inspect`, Phase 5): opt-in, off by default. The worker runs
   * out-of-process over a private queue volume; the server never launches a browser.
   */
  INSPECTION_ENABLED: boolFromEnv(false),
  INSPECTION_QUEUE_DIR: z
    .string()
    .optional()
    .transform((value) => (value && value.trim() ? value.trim() : '/data/inspection-queue')),
  INSPECTION_AUTO_PUBLISH: boolFromEnv(false),
  /** Retain sanitized automated inspection summaries; required before auto-publish is allowed. */
  INSPECTION_STORE_SUMMARIES: boolFromEnv(false),
  /**
   * Interval between SSE keepalive frames on artifact and agent-inbox streams.
   * Default 10 s stays safely under common ~15-16 s CDN/proxy idle cutoffs while keeping
   * overhead negligible; bounded to [5 s, 60 s] to prevent misconfiguration floods.
   */
  SSE_KEEPALIVE_MS: intFromEnv(10_000, 5_000, 60_000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
});

export type Env = z.infer<typeof envSchema>;

/** Every environment variable key `loadConfig` reads; kept in sync with `envSchema`. */
export const CONFIG_ENV_KEYS: readonly string[] = Object.freeze(Object.keys(envSchema.shape));

export interface AppConfig extends Omit<Env, 'HOST' | 'SESSION_SECRET'> {
  host: string;
  sessionSecret: string;
  sessionSecretEphemeral: boolean;
  baseUrl: string;
  /** Postgres connection string when configured (alias of DATABASE_URL). */
  databaseUrl: string | undefined;
  /** Owner-role connection for migrations only (AD-3); undefined = migrate as the app role. */
  databaseMigrateUrl: string | undefined;
  renderOrigin?: string;
  /** Active identity plugin name/path, or null when plugin auth is off (AUTH-6). */
  authPlugin: string | null;
  /** Plugin authenticates alongside the built-in mode (AUTH_PLUGIN_HYBRID=true). */
  authPluginHybrid: boolean;
  /** Scope ceiling for plugin-authenticated `/mcp` requests (AUTH-6). */
  gatewayMcpDefaultScopes: string[];
  /** Lower-cased MCP `clientInfo.name`s allowed to answer HL-2 elicitation; null = any host. */
  elicitationClientAllowlist: string[] | null;
  /** `MODEL_BASE_URL` (or viewer BYOK) makes `ai.complete` publishable (RT-2, RT-6). */
  modelBaseUrl: string | undefined;
  modelModel: string;
  /** Effective retention window in days; 0 disables the sweeper (CM-8). */
  retentionDays: number;
  /** Resolved local mail sink directory (`EMAIL_SINK_DIR`, or `mail/` beside `ASSETS_DIR`). */
  emailSinkDir: string;
  /** Effective OIDC scopes; auto-includes `groups` when OIDC group patterns are set. */
  oidcScopes: string;
  /** Compiled OIDC group allowlist patterns (startup-validated). */
  oidcGroupPatterns: OidcGroupPattern[];
  /** True when OIDC group patterns are configured and group sync should run. */
  oidcGroupsEnabled: boolean;
  supabase?: never;
}

export interface ConfigOverrides extends Record<string, string | undefined> {}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const values = parsed.data;

  if (values.DATABASE_URL && values.SQLITE_PATH) {
    throw new Error(
      'Configure exactly one database: set DATABASE_URL (Postgres 16) or SQLITE_PATH (SQLite), not both.',
    );
  }
  if (values.DATABASE_MIGRATE_URL && !values.DATABASE_URL) {
    throw new Error(
      'DATABASE_MIGRATE_URL only applies to Postgres: set DATABASE_URL as well, or drop it and keep SQLITE_PATH.',
    );
  }
  if (!values.DATABASE_URL && !values.SQLITE_PATH) {
    throw new Error('No database configured. Set DATABASE_URL (Postgres 16) or SQLITE_PATH (SQLite).');
  }

  const host = values.HOST ?? (values.AUTH_MODE === 'local' ? '127.0.0.1' : '0.0.0.0');

  if (values.ASSET_STORE === 's3' && !values.S3_BUCKET) {
    throw new Error('ASSET_STORE=s3 requires S3_BUCKET (and S3_REGION / S3_ENDPOINT as applicable).');
  }
  if (values.EMBED_FRAME_ANCESTORS.some((entry) => entry === '*')) {
    throw new Error(
      'EMBED_FRAME_ANCESTORS must list explicit origins (https://docs.example.com); a wildcard would let any site frame public artifacts.',
    );
  }

  if (values.INSPECTION_AUTO_PUBLISH && !values.INSPECTION_STORE_SUMMARIES) {
    throw new Error(
      'INSPECTION_AUTO_PUBLISH=true requires INSPECTION_STORE_SUMMARIES=true so automated inspections retain only sanitized summaries.',
    );
  }

  if (values.RENDER_ORIGIN) {
    const base = new URL(values.BASE_URL);
    const render = new URL(values.RENDER_ORIGIN);
    if (base.origin === render.origin) {
      throw new Error(
        'RENDER_ORIGIN must be a distinct origin from BASE_URL. Leave RENDER_ORIGIN unset to use the srcdoc fallback.',
      );
    }
  }

  let sessionSecret = values.SESSION_SECRET;
  let sessionSecretEphemeral = false;
  if (!sessionSecret || sessionSecret.length < 32) {
    if (values.AUTH_MODE === 'local') {
      sessionSecret = randomSecret();
      sessionSecretEphemeral = true;
      console.warn(
        '[curio] WARNING: SESSION_SECRET is unset or shorter than 32 bytes. Generated an ephemeral secret; all sessions will be invalidated on restart.',
      );
    } else {
      throw new Error(
        'SESSION_SECRET is required and must be at least 32 bytes. Generate one with `openssl rand -base64 32`.',
      );
    }
  }

  if (values.OPERATOR_EMAILS.includes(values.LOCAL_TEST_USER_EMAIL)) {
    throw new Error(
      `LOCAL_TEST_USER_EMAIL (${values.LOCAL_TEST_USER_EMAIL}) is also listed in OPERATOR_EMAILS. ` +
        'The test user exists so probes never run as an operator; remove it from OPERATOR_EMAILS or choose another address.',
    );
  }

  if (values.AUTH_MODE === 'local' && values.LOCAL_DEV_AUTO_LOGIN) {
    if (!isLoopbackHost(host) && !values.ALLOW_NON_LOOPBACK_LOCAL_AUTH) {
      throw new Error(
        `Refusing to start: AUTH_MODE=local with LOCAL_DEV_AUTO_LOGIN=true is bound to non-loopback host "${host}". ` +
          'Bind HOST=127.0.0.1, disable LOCAL_DEV_AUTO_LOGIN, or set ALLOW_NON_LOOPBACK_LOCAL_AUTH=true if you accept the risk.',
      );
    }
  }

  const oidcGroupPatterns = compileOidcGroupPatterns(values.OIDC_GROUP_PATTERNS);
  const oidcGroupsEnabled = oidcGroupPatterns.length > 0;
  const oidcScopes = resolveOidcScopes(values.OIDC_SCOPES, oidcGroupsEnabled);
  if (oidcGroupsEnabled && values.AUTH_MODE !== 'oidc' && values.AUTH_MODE !== 'hybrid') {
    console.warn(
      `[curio] WARNING: OIDC_GROUP_PATTERNS is configured, but AUTH_MODE=${values.AUTH_MODE} does not sign users in through OIDC; OIDC group sync is inactive.`,
    );
  }

  // AUTH-6: plugin auth is active for AUTH_MODE=plugin, or alongside a built-in mode
  // when AUTH_PLUGIN_HYBRID=true.
  const authPlugin = resolveAuthPlugin(values.AUTH_MODE, values.AUTH_PLUGIN, values.AUTH_PLUGIN_HYBRID);
  if (authPlugin) guardAuthPlugin(authPlugin, values, host);

  if ((values.AUTH_MODE === 'oidc' || values.AUTH_MODE === 'hybrid') && (!values.OIDC_ISSUER || !values.OIDC_CLIENT_ID)) {
    throw new Error(
      `AUTH_MODE=${values.AUTH_MODE} requires OIDC_ISSUER and OIDC_CLIENT_ID (and OIDC_CLIENT_SECRET for confidential clients).`,
    );
  }
  if ((values.AUTH_MODE === 'oidc' || values.AUTH_MODE === 'hybrid') && !values.OIDC_REQUIRE_EMAIL_VERIFIED) {
    console.warn(
      '[curio] WARNING: OIDC_REQUIRE_EMAIL_VERIFIED=false. OIDC ID tokens without an email_verified claim will be accepted (explicit email_verified=false is still rejected).',
    );
  }

  const emailSinkDir = values.EMAIL_SINK_DIR ?? path.join(path.dirname(values.ASSETS_DIR.replace(/\/+$/, '')), 'mail');
  if (values.INSPECTION_ENABLED) {
    const queue = path.resolve(values.INSPECTION_QUEUE_DIR);
    const contains = (dir: string, target: string) => {
      const relative = path.relative(dir, target);
      return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
    };
    const backup = values.BACKUP_DIR ?? (values.SQLITE_PATH && path.join(path.dirname(values.SQLITE_PATH), 'backups'));
    for (const other of [values.SQLITE_PATH, backup, values.EXPORT_QUEUE_DIR, values.ASSETS_DIR, emailSinkDir]) {
      if (other && (contains(queue, other) || contains(other, queue))) {
        throw new Error('INSPECTION_QUEUE_DIR must not overlap database, backup, export, asset or mail paths.');
      }
    }
  }

  if ((values.AUTH_MODE === 'magic_link' || values.AUTH_MODE === 'hybrid') && !values.SMTP_HOST) {
    // Local development can still read links from the local mail sink, but production teams
    // need SMTP: a spooled directory is no way to deliver sign-in links to real users.
    if (values.NODE_ENV === 'production') {
      throw new Error(
        `AUTH_MODE=${values.AUTH_MODE} in production requires SMTP_HOST (and SMTP_FROM) so magic links can be delivered.`,
      );
    }
    console.warn(
      `[curio] SMTP_HOST is unset; messages (including magic links) are spooled to the local mail sink at ${emailSinkDir} and not emailed.`,
    );
  }

  // AUTH-7: SSO-only domains need an SSO sign-in to exist, or nobody from them can get in.
  const ssoAvailable = values.AUTH_MODE === 'oidc' || values.AUTH_MODE === 'hybrid' || authPlugin !== null;
  if (values.POLICY_SSO_DOMAINS.length > 0 && !ssoAvailable) {
    console.warn(
      `[curio] POLICY_SSO_DOMAINS is set (${values.POLICY_SSO_DOMAINS.join(', ')}) but AUTH_MODE=${values.AUTH_MODE} offers no SSO sign-in; invites to those domains will be rejected.`,
    );
  }

  const { HOST: _host, SESSION_SECRET: _secret, ...rest } = values;
  void _host;
  void _secret;
  return {
    ...rest,
    host,
    sessionSecret: sessionSecret as string,
    sessionSecretEphemeral,
    baseUrl: values.BASE_URL,
    databaseUrl: values.DATABASE_URL,
    databaseMigrateUrl: values.DATABASE_MIGRATE_URL,
    renderOrigin: values.RENDER_ORIGIN,
    authPlugin,
    authPluginHybrid: values.AUTH_PLUGIN_HYBRID,
    modelBaseUrl: values.MODEL_BASE_URL ? values.MODEL_BASE_URL.replace(/\/+$/, '') : undefined,
    modelModel: values.MODEL_MODEL ?? 'gpt-4o-mini',
    retentionDays: values.RETENTION_DAYS,
    emailSinkDir,
    oidcScopes,
    oidcGroupPatterns,
    oidcGroupsEnabled,
    gatewayMcpDefaultScopes: values.GATEWAY_MCP_DEFAULT_SCOPES.split(',')
      .map((scope) => scope.trim().toLowerCase())
      .filter((scope) => scope.length > 0),
    elicitationClientAllowlist: values.ELICITATION_CLIENT_ALLOWLIST
      ? values.ELICITATION_CLIENT_ALLOWLIST.split(',')
          .map((name) => name.trim().toLowerCase())
          .filter((name) => name.length > 0)
      : null,
  };
}

/** Which identity plugin (if any) authenticates requests, or null. */
export function resolveAuthPlugin(
  mode: AuthMode,
  plugin: string | undefined,
  hybrid: boolean,
): string | null {
  if (mode === 'plugin' && !plugin) {
    throw new Error(
      'AUTH_MODE=plugin requires AUTH_PLUGIN: use "tailscale", "gateway-assertion", or a path to an ESM module that default-exports a CurioIdentityPlugin.',
    );
  }
  if (!plugin) return null;
  if (mode === 'plugin' || hybrid) return plugin;
  return null;
}

/**
 * Zero header trust outside verified perimeters (AUTH-6): a header-reading plugin must
 * either bind to loopback/Unix socket or have a verifiable peer (CIDR or Tailscale tag).
 */
function guardAuthPlugin(plugin: string, values: Env, host: string): void {
  if (plugin === 'tailscale' && values.TAILSCALE_SERVE_HEADERS && !isLoopbackHost(host)) {
    throw new Error(
      `Refusing to start: TAILSCALE_SERVE_HEADERS=true trusts Tailscale-User-* headers, which is only safe when HOST is loopback (127.0.0.1 / ::1) or a Unix socket. HOST is "${host}". ` +
        'Use the tailscaled LocalAPI WhoIs mode (leave TAILSCALE_SERVE_HEADERS unset) for a non-loopback bind.',
    );
  }
  if (plugin === 'gateway-assertion') {
    const hasSignedAssertion = Boolean(values.GATEWAY_JWKS_URL || values.GATEWAY_JWT_SECRET);
    const hasVerifiedPeer = values.TRUSTED_PROXY_CIDRS.length > 0 || values.TRUSTED_GATEWAY_TAGS.length > 0;
    if (!hasSignedAssertion && !hasVerifiedPeer) {
      throw new Error(
        'Refusing to start: AUTH_PLUGIN=gateway-assertion would trust forwarded identity headers with no verification. ' +
          'Set GATEWAY_JWKS_URL or GATEWAY_JWT_SECRET for signed JWT assertions, or TRUSTED_PROXY_CIDRS / TRUSTED_GATEWAY_TAGS to verify the gateway socket peer.',
      );
    }
  }
}

function randomSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** Magic links are available in magic_link, hybrid, and local (local mail sink) modes. */
export function authModeSupportsMagicLink(mode: AuthMode): boolean {
  return mode === 'magic_link' || mode === 'hybrid' || mode === 'local';
}

export type { InviteDelivery };

/**
 * Invite delivery ceiling: the auth mode decides which deliveries exist at all. `magic_link`
 * carries a single-use sign-in token; `sso` is a link-less notice that points at the
 * artifact and relies on OIDC or the identity plugin to sign the recipient in.
 */
export function inviteDeliveryCeiling(config: Pick<AppConfig, 'AUTH_MODE' | 'authPlugin'>): InviteDelivery[] {
  const ceiling: InviteDelivery[] = [];
  if (config.AUTH_MODE === 'oidc' || config.AUTH_MODE === 'hybrid' || config.AUTH_MODE === 'plugin' || config.authPlugin) {
    ceiling.push('sso');
  }
  if (authModeSupportsMagicLink(config.AUTH_MODE)) ceiling.push('magic_link');
  return ceiling;
}

/** Effective port for tests. */
export function isProduction(config: AppConfig): boolean {
  return config.NODE_ENV === 'production';
}

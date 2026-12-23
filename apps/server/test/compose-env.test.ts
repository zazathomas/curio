import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import { CONFIG_ENV_KEYS } from '../src/config.js';

const ROOT = new URL('../../../', import.meta.url);

const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.sqlite.yml'] as const;
type ComposeFile = (typeof COMPOSE_FILES)[number];

/** Non-schema keys the AWS SDK reads for `ASSET_STORE=s3`. */
const AWS_ENV_KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const;

/** Required secrets `.env.example` leaves empty so an unedited template is refused by Compose. */
const REQUIRED_SECRET_KEYS = ['SESSION_SECRET', 'POSTGRES_PASSWORD', 'POSTGRES_APP_PASSWORD'] as const;

/** Keys `.env.example` may define that are read by Compose or a container, not apps/server. */
const COMPOSE_ONLY_ENV_KEYS = [
  'POSTGRES_PASSWORD',
  'POSTGRES_APP_PASSWORD',
  'RUSTFS_ACCESS_KEY',
  'RUSTFS_SECRET_KEY',
] as const;

/** Keys the app image or Compose stack owns, or that are unsafe/unusable there. */
const COMMON_EXCLUSIONS: Readonly<Record<string, string>> = {
  HOST: 'the image sets HOST=0.0.0.0; changing it breaks port publishing and bypasses the local-auth loopback guard',
  PORT: 'the image sets PORT=3000 and the Compose port mapping/healthcheck depend on it',
  ASSETS_DIR: 'the image stores assets under /data/assets on the curio-data volume; another path cannot be created on the read-only root',
  EXPORT_WORKER_ENTRY: 'the image owns /app/export-worker/dist/index.js',
  CHROMIUM_PATH: 'the image owns /usr/bin/chromium',
  TAILSCALE_SERVE_HEADERS: 'trusting tailscale serve headers requires a loopback HOST, but the image binds 0.0.0.0 for Compose',
  LOCAL_DEV_AUTO_LOGIN: 'local development only; docker-compose.dev.yml owns it',
  LOCAL_DEV_EMAIL: 'local development only; docker-compose.dev.yml owns it',
  LOCAL_TEST_USER_EMAIL: 'local development only; docker-compose.dev.yml owns it',
  ALLOW_NON_LOOPBACK_LOCAL_AUTH: 'local development only; docker-compose.dev.yml owns it',
};

/** Each stack excludes the other database's connection keys. */
const FILE_EXCLUSIONS: Readonly<Record<ComposeFile, Readonly<Record<string, string>>>> = {
  'docker-compose.yml': {
    SQLITE_PATH: 'this is the Postgres stack; SQLITE_PATH would collide with DATABASE_URL (use docker-compose.sqlite.yml)',
  },
  'docker-compose.sqlite.yml': {
    DATABASE_URL: 'this is the SQLite stack; Postgres connections belong to docker-compose.yml',
    DATABASE_MIGRATE_URL: 'this is the SQLite stack; Postgres migrations belong to docker-compose.yml',
  },
};

type EnvEntry = string | null;

interface ServiceEnvironment {
  entries: Map<string, EnvEntry>;
  mergesOptional: boolean;
}

interface ParsedCompose {
  optional: Map<string, EnvEntry>;
  anchorCount: number;
  services: Record<string, ServiceEnvironment>;
}

const ENV_KEY_LINE = /^([A-Z][A-Z0-9_]*):(?:\s*(.*))?\s*$/;

/**
 * Tiny strict reader for the parts of a Compose file this test cares about: the
 * `x-curio-optional-env` anchor and each service's `environment:` map. Kept dependency-free
 * because `yaml` is not a server dependency.
 */
function parseCompose(source: string, file: string): ParsedCompose {
  const optional = new Map<string, EnvEntry>();
  const services: Record<string, ServiceEnvironment> = {};
  let section: 'optional' | 'services' | 'other' = 'other';
  let service: string | null = null;
  let inEnvironment = false;
  let anchorCount = 0;

  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const where = `${file}:${index + 1}`;

    if (indent === 0) {
      inEnvironment = false;
      service = null;
      if (/^x-curio-optional-env:\s*&curio-optional-env\s*$/.test(raw)) {
        anchorCount += 1;
        section = 'optional';
      } else if (/^services:\s*$/.test(raw)) {
        section = 'services';
      } else {
        section = 'other';
      }
      continue;
    }

    if (section === 'optional') {
      if (indent !== 2) {
        throw new Error(`${where}: unexpected indentation in x-curio-optional-env; entries must be two-space indented`);
      }
      const match = ENV_KEY_LINE.exec(trimmed);
      if (!match) {
        throw new Error(`${where}: cannot parse x-curio-optional-env entry ${JSON.stringify(trimmed)}; use \`KEY:\``);
      }
      const key = match[1]!;
      const value = match[2]?.trim() ?? '';
      if (optional.has(key)) throw new Error(`${where}: duplicate x-curio-optional-env key ${key}`);
      optional.set(key, value.length > 0 ? value : null);
      continue;
    }

    if (section !== 'services') continue;

    if (indent === 2) {
      const serviceMatch = /^([a-z][a-z0-9-]*):\s*$/.exec(trimmed);
      if (!serviceMatch) throw new Error(`${where}: cannot parse service name ${JSON.stringify(trimmed)}`);
      service = serviceMatch[1]!;
      services[service] = { entries: new Map(), mergesOptional: false };
      inEnvironment = false;
      continue;
    }
    if (service === null) throw new Error(`${where}: environment entry outside a service`);

    if (indent === 4) {
      inEnvironment = trimmed === 'environment:';
      continue;
    }
    if (!inEnvironment || indent !== 6) continue;

    if (trimmed === '<<: *curio-optional-env') {
      services[service]!.mergesOptional = true;
      continue;
    }
    if (trimmed.startsWith('<<:')) {
      throw new Error(`${where}: unexpected merge key ${JSON.stringify(trimmed)}; only *curio-optional-env is allowed`);
    }
    const match = ENV_KEY_LINE.exec(trimmed);
    if (!match) throw new Error(`${where}: cannot parse environment entry ${JSON.stringify(trimmed)}`);
    const key = match[1]!;
    const value = match[2]?.trim() ?? '';
    if (services[service]!.entries.has(key)) throw new Error(`${where}: duplicate environment key ${key}`);
    services[service]!.entries.set(key, value.length > 0 ? value : null);
  }

  return { optional, anchorCount, services };
}

function readCompose(file: ComposeFile): ParsedCompose {
  return parseCompose(readFileSync(new URL(file, ROOT), 'utf8'), file);
}

const SCHEMA_KEYS: readonly string[] = CONFIG_ENV_KEYS;
const AWS_KEYS: readonly string[] = AWS_ENV_KEYS;

function sortedKeys(map: Map<string, EnvEntry>): string[] {
  return [...map.keys()].sort();
}

describe.each(COMPOSE_FILES)('%s environment', (file) => {
  const parsed = readCompose(file);
  const exclusions: Readonly<Record<string, string>> = {
    ...COMMON_EXCLUSIONS,
    ...FILE_EXCLUSIONS[file],
  };
  const excluded = new Set(Object.keys(exclusions));
  const getApp = (): ServiceEnvironment => {
    const app = parsed.services.app;
    if (!app) throw new Error(`${file}: missing services.app; the Compose stack must define the Curio app service`);
    return app;
  };

  it('merges the optional anchor into the app service only', () => {
    const app = getApp();
    assert.equal(
      parsed.anchorCount,
      1,
      `${file}: expected exactly one top-level \`x-curio-optional-env: &curio-optional-env\` anchor so both Compose files share the pass-through map`,
    );
    assert.equal(
      app.mergesOptional,
      true,
      `${file}: services.app.environment must include \`<<: *curio-optional-env\` so .env settings reach the server`,
    );
    const unexpected = Object.entries(parsed.services)
      .filter(([name, env]) => name !== 'app' && env.mergesOptional)
      .map(([name]) => name);
    assert.deepEqual(
      unexpected,
      [],
      `${file}: only the app service may merge x-curio-optional-env; remove the merge from: ${unexpected.join(', ')}`,
    );
    for (const [name, env] of Object.entries(parsed.services)) {
      if (name === 'app') continue;
      const forwarded = sortedKeys(env.entries).filter((key) => parsed.optional.has(key));
      assert.deepEqual(
        forwarded,
        [],
        `${file}: services.${name} must not receive optional app settings (${forwarded.join(', ')}); keep them on the app service only`,
      );
    }
  });

  it('passes every optional key without a value', () => {
    for (const [key, value] of parsed.optional) {
      assert.equal(
        value,
        null,
        `${file}: x-curio-optional-env.${key} must have no value (write \`${key}:\`), so Compose forwards it only when set in the shell or .env; found ${JSON.stringify(value)}`,
      );
    }
  });

  it('passes the S3 AWS credentials as optional keys', () => {
    for (const key of AWS_KEYS) {
      assert.ok(
        parsed.optional.has(key),
        `${file}: add \`${key}:\` to x-curio-optional-env so ASSET_STORE=s3 can authenticate; without it operators cannot set the AWS credential in .env`,
      );
      assert.equal(
        parsed.optional.get(key),
        null,
        `${file}: x-curio-optional-env.${key} must stay value-less; leave hard-coded credentials out of Compose`,
      );
    }
  });

  it('never passes excluded keys', () => {
    const app = getApp();
    for (const [key, reason] of Object.entries(exclusions)) {
      assert.ok(
        !parsed.optional.has(key),
        `${file}: ${key} is excluded (${reason}); remove it from x-curio-optional-env`,
      );
      assert.ok(
        !app.entries.has(key),
        `${file}: ${key} is excluded (${reason}); remove it from services.app.environment`,
      );
    }
  });

  it('matches CONFIG_ENV_KEYS in both directions', () => {
    const app = getApp();
    const optionalSchemaKeys = [...parsed.optional.keys()].filter((key) => !AWS_KEYS.includes(key));
    for (const key of optionalSchemaKeys) {
      assert.ok(
        SCHEMA_KEYS.includes(key),
        `${file}: x-curio-optional-env.${key} is not read by apps/server/src/config.ts; remove the stale key or add it to envSchema`,
      );
    }
    for (const key of app.entries.keys()) {
      assert.ok(
        SCHEMA_KEYS.includes(key),
        `${file}: services.app.environment.${key} is not read by apps/server/src/config.ts; remove the stale key or add it to envSchema`,
      );
    }

    const passedSchemaKeys = new Set(
      [...parsed.optional.keys(), ...app.entries.keys()].filter((key) => SCHEMA_KEYS.includes(key)),
    );
    for (const key of SCHEMA_KEYS) {
      if (!passedSchemaKeys.has(key) && !excluded.has(key)) {
        assert.fail(
          `${file}: ${key} is read by config.ts but neither passed nor excluded; add \`${key}:\` to x-curio-optional-env (or list it with a reason in apps/server/test/compose-env.test.ts if it cannot be set in Compose)`,
        );
      }
    }
    for (const key of excluded) {
      assert.ok(
        SCHEMA_KEYS.includes(key),
        `${file}: exclusion ${key} is not a config.ts key; remove the stale exclusion from apps/server/test/compose-env.test.ts`,
      );
      assert.ok(
        !passedSchemaKeys.has(key),
        `${file}: ${key} is both excluded and passed; remove it from x-curio-optional-env or drop its exclusion in apps/server/test/compose-env.test.ts`,
      );
    }
  });
});

describe('.env.example', () => {
  const lines = readFileSync(new URL('.env.example', ROOT), 'utf8').split(/\r?\n/);
  const active = new Map<string, string>();
  const allKeys = new Set<string>();
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const activeMatch = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (activeMatch) {
      active.set(activeMatch[1]!, activeMatch[2]!.trim());
      allKeys.add(activeMatch[1]!);
      continue;
    }
    const commentedMatch = /^#\s*([A-Z][A-Z0-9_]*)=/.exec(line);
    if (commentedMatch) allKeys.add(commentedMatch[1]!);
  }

  it('leaves required secrets empty so an unedited template is refused', () => {
    for (const key of REQUIRED_SECRET_KEYS) {
      assert.ok(active.has(key), `.env.example must define ${key}=`);
      assert.equal(
        active.get(key),
        '',
        `.env.example must leave ${key} empty so Compose refuses an unedited copy; found ${JSON.stringify(active.get(key))}`,
      );
    }
  });

  it('only defines config keys or documented Compose-only keys', () => {
    const composeOnly = new Set<string>(COMPOSE_ONLY_ENV_KEYS);
    for (const key of COMPOSE_ONLY_ENV_KEYS) {
      assert.ok(
        !SCHEMA_KEYS.includes(key),
        `${key} is now read by apps/server/src/config.ts; remove it from COMPOSE_ONLY_ENV_KEYS`,
      );
    }
    for (const key of allKeys) {
      assert.ok(
        SCHEMA_KEYS.includes(key) || composeOnly.has(key),
        `.env.example defines ${key}, which is neither read by apps/server/src/config.ts nor listed in COMPOSE_ONLY_ENV_KEYS`,
      );
    }
  });
});

describe('Compose optional keys across stacks', () => {
  it('expose the same optional keys in both files', () => {
    const postgres = readCompose('docker-compose.yml');
    const sqlite = readCompose('docker-compose.sqlite.yml');
    const pgKeys = new Set(postgres.optional.keys());
    const sqKeys = new Set(sqlite.optional.keys());
    const missingInSqlite = [...pgKeys].filter((key) => !sqKeys.has(key));
    const missingInPostgres = [...sqKeys].filter((key) => !pgKeys.has(key));
    assert.deepEqual(
      missingInSqlite,
      [],
      `docker-compose.sqlite.yml is missing optional key(s) present in docker-compose.yml: ${missingInSqlite.join(', ')}; add them to its x-curio-optional-env`,
    );
    assert.deepEqual(
      missingInPostgres,
      [],
      `docker-compose.yml is missing optional key(s) present in docker-compose.sqlite.yml: ${missingInPostgres.join(', ')}; add them to its x-curio-optional-env`,
    );
  });
});

describe('Compose queue volumes', () => {
  it('mounts only directories the image creates for the non-root workers', () => {
    const setup = /RUN mkdir -p (.+) && chown 1000:1000 (.+)/.exec(readFileSync(new URL('Dockerfile', ROOT), 'utf8'));
    const created = new Set(setup?.[1]?.split(' '));
    const owned = new Set(setup?.[2]?.trim().split(' '));
    for (const file of COMPOSE_FILES) {
      const mounts = [...readFileSync(new URL(file, ROOT), 'utf8').matchAll(/- curio-[a-z-]+-queue:(\/data\/[a-z-]+)/g)];
      assert.ok(mounts.length > 0, `${file} mounts no queue volume`);
      for (const [, path = ''] of mounts) {
        assert.ok(created.has(path) && owned.has(path), `${file} mounts ${path}, which the Dockerfile must create and own as uid 1000`);
      }
    }
  });
});

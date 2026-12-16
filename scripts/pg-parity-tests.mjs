// Curated Postgres 16 parity suite. The SQLite suite stays exhaustive; these files are the
// DB, migration, repository, concurrency and AGENTS.md §2 security invariants that differ
// between the two dialects (or exercise the Postgres-only paths). `--list` prints one path
// per line and fails loudly if a listed file no longer exists, so CI and test-pg.sh can pipe it.
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const PG_PARITY_TESTS = Object.freeze([
  // Migrations, schema and additive evolution.
  'apps/server/test/migrations.test.ts',
  // Audit hash chain, append-only privileges and advisory-lock serialization.
  'apps/server/test/audit.test.ts',
  'apps/server/test/audit-privileges.test.ts',
  // Auth, sessions, SSO/identity plugins and OAuth token rotation/replay.
  'apps/server/test/auth.test.ts',
  'apps/server/test/auth-plugins.test.ts',
  'apps/server/test/oauth.test.ts',
  'apps/server/test/phase4-sessions.test.ts',
  'apps/server/test/session-revocation-streams.test.ts',
  // Sharing, grants, folders, groups and invite delivery ceilings.
  'apps/server/test/sharing.test.ts',
  'apps/server/test/folders.test.ts',
  'apps/server/test/groups.test.ts',
  'apps/server/test/invite-delivery.test.ts',
  // Proposals and transactional reapply (`insertReapplication`).
  'apps/server/test/proposals.test.ts',
  'apps/server/test/proposal-storage.test.ts',
  // Artifacts, versions, patch/ETag writes and repository scalability.
  'apps/server/test/artifacts.test.ts',
  'apps/server/test/version-limit.test.ts',
  'apps/server/test/rest-put-lock.test.ts',
  'apps/server/test/db-scalability-fixes.test.ts',
  // Storage, assets, legal hold and retention/secret scanning.
  'apps/server/test/storage.test.ts',
  'apps/server/test/assets.test.ts',
  'apps/server/test/retention-secrets.test.ts',
  // SCIM, operator administration and offboarding.
  'apps/server/test/scim-groups.test.ts',
  'apps/server/test/scim-user-deactivation.test.ts',
  'apps/server/test/admin-users-and-offboard.test.ts',
  // Server-side HL-2 confirmations and anti-self-approval guards.
  'apps/server/test/admin-and-confirm-guards.test.ts',
  'apps/server/test/confirmations-deny.test.ts',
  // Collab/broker DB paths and cross-cutting security regressions.
  'apps/server/test/collab.test.ts',
  'apps/server/test/broker-and-storage-cap.test.ts',
  'apps/server/test/security-audit-fixes.test.ts',
  'apps/server/test/authz-hardening.test.ts',
]);

/** Return the curated list after proving every path still exists on disk. */
export function resolvePgParityTests(files = PG_PARITY_TESTS) {
  const missing = files.filter((file) => !existsSync(resolve(root, file)));
  if (missing.length) {
    throw new Error(
      `Postgres parity list references missing test files:\n${missing.map((file) => `  ${file}`).join('\n')}`,
    );
  }
  return [...files];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const files = resolvePgParityTests();
    if (process.argv.includes('--list')) {
      for (const file of files) process.stdout.write(`${file}\n`);
    } else {
      process.stdout.write(`${files.length} curated Postgres 16 parity test files\n`);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

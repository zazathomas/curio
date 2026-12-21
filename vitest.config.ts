import { defineConfig } from 'vitest/config';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';

const r = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

// Each fork boots its own app, SQLite template and (optionally) Postgres schema, so keep some
// headroom for the runner and CI shared runners, but stop serializing the whole suite at 2.
const maxForks = process.env.CI
  ? Math.max(2, Math.min(4, availableParallelism()))
  : Math.min(6, Math.max(2, availableParallelism() - 1));

export default defineConfig({
  resolve: {
    alias: {
      // Subpath aliases must come first: the bare `@curio/shared` entry prefix-matches them.
      // Web code imports the browser-safe subpaths directly (the root index pulls node:crypto).
      '@curio/shared/schemas': r('./packages/shared/src/schemas.ts'),
      '@curio/shared/slides': r('./packages/shared/src/slides.ts'),
      '@curio/shared/mime': r('./packages/shared/src/mime.ts'),
      '@curio/shared': r('./packages/shared/src/index.ts'),
      '@curio/server': r('./apps/server/src/index.ts'),
    },
  },
  test: {
    include: [
      'packages/**/test/**/*.test.ts',
      'apps/server/test/**/*.test.ts',
      'apps/export-worker/test/**/*.test.ts',
      'apps/inspection-worker/test/**/*.test.ts',
      'apps/web/test/**/*.test.ts',
      // Pure ESM helpers shared with the agent daemon script (scripts/lib/*.mjs).
      'scripts/lib/**/*.test.mjs',
    ],
    environment: 'node',
    hookTimeout: 60_000,
    testTimeout: 60_000,
    pool: 'forks',
    // SQLite uses :memory: and Postgres isolates every harness in its own schema
    // (apps/server/test/helpers.ts), so files are safe to run concurrently.
    fileParallelism: true,
    poolOptions: {
      forks: {
        maxForks,
      },
    },
  },
});

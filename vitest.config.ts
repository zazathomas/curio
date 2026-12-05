import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const r = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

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
      'apps/web/test/**/*.test.ts',
      // Pure ESM helpers shared with the agent daemon script (scripts/lib/*.mjs).
      'scripts/lib/**/*.test.mjs',
    ],
    environment: 'node',
    hookTimeout: 60_000,
    testTimeout: 60_000,
    pool: 'forks',
    // Postgres tests share one database; keep file-level parallelism off.
    fileParallelism: false,
  },
});

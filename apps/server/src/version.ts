import { createRequire } from 'node:module';

/**
 * Curio's release version, read from the server's own `package.json` so it can never drift from
 * the release. `src/` and `dist/` (also `/app/dist` in the image) both sit one level below it.
 */
export const CURIO_VERSION: string = (createRequire(import.meta.url)('../package.json') as { version: string }).version;

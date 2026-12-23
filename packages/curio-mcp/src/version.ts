import { createRequire } from 'node:module';

function readVersion(): string | null {
  try {
    // `src/` (tests, tsx) and `dist/` (published build) both sit one level below the package root.
    const manifest = createRequire(import.meta.url)('../package.json') as { version?: unknown };
    return typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version.trim().slice(0, 64) : null;
  } catch {
    return null;
  }
}

/** This package's version, or `null` when its manifest is unavailable. */
export const PACKAGE_VERSION = readVersion();

/** The same version for protocol fields that require a string. */
export const CLIENT_VERSION = PACKAGE_VERSION ?? 'unknown';

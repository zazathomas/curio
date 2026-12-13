/**
 * Shared fixtures for the Phase 4 portability browser proof.
 *
 * The workflow needs two genuinely separate deployments: instance **A** (the origin the
 * default Playwright run already boots) and instance **B**, an isolated deployment with its
 * own database/schema, asset directory, session secret and port that only acts as the
 * portable-import destination. `TARGET_ORIGIN` is derived from the same `E2E_PORT` the
 * bootstrap uses (`port + 4`), so an isolated test port stays isolated.
 *
 * Fixtures stay small and deterministic: one bundle dashboard whose single file agent B
 * revises, one clean image asset, and one archive-only comment record. The same constants
 * and helpers are used by the SQLite default run and the disposable Postgres run.
 */

import { readFile } from 'node:fs/promises';
import { expect, type APIRequestContext, type BrowserContext } from '@playwright/test';
import { readPortableArchive, type PortableDecodedArchive } from '../apps/server/src/services/portableArchive.js';
import { APP_ORIGIN } from './helpers';

/** Isolated import destination booted beside the primary app by `e2e/server.ts`. */
export const TARGET_ORIGIN = `http://127.0.0.1:${Number(new URL(APP_ORIGIN).port) + 4}`;

export const OWNER_EMAIL = 'phase4-portability-owner@example.com';
export const CONTRIBUTOR_EMAIL = 'phase4-portability-contributor@example.com';

export const DASHBOARD_TITLE = 'Phase 4 portable dashboard';
export const CHANGE_TITLE = 'Point the dashboard at the reviewed marker';
export const COMMENT_BODY = 'PORTABLE-ARCHIVE-COMMENT';

export const V1_MARKER = 'PHASE4-PORTABLE-V1';
export const V2_MARKER = 'PHASE4-PORTABLE-V2';
export const V1_LINE = `document.getElementById('headline').textContent = '${V1_MARKER}';`;
export const V2_LINE = `document.getElementById('headline').textContent = '${V2_MARKER}';`;

/** A three-file HTML bundle so the portable manifest has real multi-file source. */
export const dashboardFiles: Record<string, string> = {
  'index.html': [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><title>Phase 4 portable dashboard</title></head>',
    '<body><main id="dashboard"><h1 id="headline">loading</h1></main>',
    '<script type="module" src="./app.js"></script>',
    '</body></html>',
    '',
  ].join('\n'),
  'app.js': [`${V1_LINE}`, ''].join('\n'),
  'data.json': '{"rows":[{"label":"north","value":12}]}\n',
};

/** 1x1 PNG reused by the asset pipeline (the server re-encodes it before storage). */
export const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

export function pinnedUrl(origin: string, slug: string, version: number): string {
  return new URL(`/a/${slug}/v/${version}`, origin).toString();
}

/**
 * Sign in to a specific deployment. `helpers.signIn` posts to the configured base URL, which
 * is always instance A; absolute URLs let the same browser context authenticate to B.
 */
export async function signInHost(
  context: BrowserContext,
  email: string,
  origin: string,
): Promise<void> {
  const response = await context.request.post(`${origin}/auth/local-login`, {
    data: { email },
    headers: { origin },
  });
  expect(response.ok(), `local-login failed on ${origin}: ${response.status()}`).toBeTruthy();
}

/** Mint an agent token bound to the signed-in user of a specific deployment. */
export async function mintToken(
  request: APIRequestContext,
  origin: string,
  scopes: string[],
  name = 'phase4-portability',
): Promise<string> {
  const response = await request.post(`${origin}/api/v1/tokens`, {
    data: { name, scopes },
    headers: { origin },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { token: string }).token;
}

/** Upload the fixture image through the real multipart pipeline; returns the stored asset. */
export async function uploadAsset(
  request: APIRequestContext,
  origin: string,
  slug: string,
): Promise<{ id: string; filename: string; mime: string; sha256: string; scan_state: string; url: string }> {
  const response = await request.post(`${origin}/api/v1/artifacts/${slug}/assets`, {
    multipart: {
      file: { name: 'portable-badge.png', mimeType: 'image/png', buffer: PNG_1X1 },
    },
    headers: { origin },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { asset: never }).asset;
}

/**
 * Decode a CLI-produced archive with the server's own bounded reader, so the manifest,
 * inventory hashes and source digest are validated rather than trusted by the test.
 */
export async function readArchive(file: string): Promise<PortableDecodedArchive> {
  return readPortableArchive(new Uint8Array(await readFile(file)));
}

export interface ArtifactView {
  slug: string;
  title: string;
  type: string;
  url: string;
  current_version: number;
  version: {
    version: number;
    content: string | null;
    files: Record<string, string> | null;
    content_sha256: string;
  } | null;
}

/** Read the authenticated artifact view from a specific deployment. */
export async function artifactView(
  request: APIRequestContext,
  origin: string,
  slug: string,
  version?: number,
): Promise<ArtifactView> {
  const suffix = version === undefined ? '' : `?version=${version}`;
  const response = await request.get(`${origin}/api/v1/artifacts/${slug}${suffix}`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as ArtifactView;
}

/** Ordered version numbers of the retained history (the API lists newest first). */
export async function versionNumbers(
  request: APIRequestContext,
  origin: string,
  slug: string,
): Promise<number[]> {
  const response = await request.get(`${origin}/api/v1/artifacts/${slug}/versions`);
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as { versions: { version: number }[] };
  return body.versions.map((entry) => entry.version);
}

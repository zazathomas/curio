/**
 * Render origin routes (RD-2..RD-5) and the signed fallback asset route.
 *
 * On RENDER_ORIGIN only render/vendor routes exist: no `/api/*`, `/auth/*`, or `/mcp`, and
 * no cookies are ever set. In single-hostname fallback mode the shell is delivered through
 * the authenticated API (`render-doc`) and bundle assets through HMAC-signed paths that are
 * never interpreted as navigable HTML.
 */

import { Hono, type Context } from 'hono';
import { MIME } from '@curio/shared';
import type { AppEnv } from '../context.js';
import type { AppConfig } from '../config.js';
import type { Repo } from '../db/repo.js';
import type { ArtifactVersion } from '../db/types.js';
import type { PolicyService, PolicyValues } from '../services/policy.js';
import { buildOriginDocument, placeholderSvg, verifyAssetToken, verifyRenderToken } from '../services/render.js';
import { applyRenderHeaders } from '../middleware/security.js';
import { sanitizeSvg } from '../services/sanitize.js';
import type { AssetService } from '../services/assets.js';

export interface RenderDeps {
  config: AppConfig;
  repo: Repo;
  policy: PolicyService;
  assets: AssetService;
}

interface LoadedVersion {
  artifact: { id: string; slug: string; title: string; type: string };
  version: ArtifactVersion;
}

const CONTENT_TYPES: Record<string, string> = {
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  svg: 'image/svg+xml; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  wasm: 'application/wasm',
};

function extensionOf(path: string): string {
  const idx = path.lastIndexOf('.');
  return idx === -1 ? '' : path.slice(idx + 1).toLowerCase();
}

export function contentTypeFor(path: string): string {
  return CONTENT_TYPES[extensionOf(path)] ?? 'application/octet-stream';
}

export async function loadArtifactVersion(
  repo: Repo,
  slug: string,
  versionNumber: number | undefined,
): Promise<LoadedVersion | null> {
  const artifact = await repo.findArtifactBySlug(slug);
  if (!artifact) return null;
  const version = await repo.findVersion(artifact.id, versionNumber ?? artifact.currentVersion);
  if (!version) return null;
  return { artifact, version };
}

/**
 * Send a bundle file or compiled module. `signed` responses are served from BASE_URL, so
 * HTML/SVG must never be returned as executable/navigable content there (RD-2).
 */
function sendAsset(
  c: Context<AppEnv>,
  loaded: LoadedVersion,
  filePath: string,
  signed: boolean,
): Response {
  // The sandbox runs with an opaque origin, so even same-host module fetches are CORS
  // requests. These responses carry artifact bytes only (no cookies, no credentials).
  // pi-lens-ignore: cors-wildcard -- public vendor/artifact bytes, never credentialed
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Cross-Origin-Resource-Policy', 'cross-origin');
  c.header('X-Content-Type-Options', 'nosniff');
  const { version } = loaded;
  if (version.type === MIME.REACT && (filePath === 'app.js' || filePath === '')) {
    c.header('Content-Type', CONTENT_TYPES.js as string);
    return c.body(version.compiledJs ?? '');
  }
  if (version.files) {
    const key = filePath === '' ? 'index.html' : filePath;
    if (!Object.hasOwn(version.files, key)) return c.json({ error: 'not_found' }, 404);
    const file = version.files[key];
    if (file === undefined) return c.json({ error: 'not_found' }, 404);
    const ext = extensionOf(key);
    if (ext === 'html' || ext === 'htm') {
      if (signed) {
        c.header('Content-Type', 'text/plain; charset=utf-8');
        return c.body(file);
      }
      c.header('Content-Type', CONTENT_TYPES.html as string);
      return c.body(file);
    }
    if (ext === 'svg') {
      if (signed) c.header('Content-Security-Policy', "default-src 'none'");
      const cleaned = sanitizeSvg(file);
      c.header('Content-Type', CONTENT_TYPES.svg as string);
      return c.body(cleaned.svg);
    }
    c.header('Content-Type', contentTypeFor(key));
    return c.body(file);
  }
  if (filePath !== '' && filePath !== 'index.html' && filePath !== 'app.js') {
    return c.json({ error: 'not_found' }, 404);
  }
  const content = version.content ?? '';
  if (signed && (version.type === MIME.HTML || version.type === MIME.SVG)) {
    c.header('Content-Type', 'text/plain; charset=utf-8');
    return c.body(content);
  }
  c.header('Content-Type', contentTypeFor(`file.${extensionOf(filePath) || 'txt'}`));
  return c.body(content);
}

/** Render-origin routes: /r/* and /vendor/placeholder/* (never served on BASE_URL). */
/**
 * RD-3 embed allowlist: only a public artifact that the owner explicitly marked
 * `embed_enabled` may be framed by `EMBED_FRAME_ANCESTORS` origins. Clearing the env var or
 * disabling public links drops the widening on the very next response (AD-2).
 */
/**
 * Embed documents never receive interactive capabilities: an anonymous third-party page
 * must not be able to reach storage, AI calls, or connectors through a framed artifact.
 */
export function embedSafeVersion(version: ArtifactVersion, embedded: boolean): ArtifactVersion {
  if (!embedded) return version;
  return { ...version, capabilities: version.capabilities.filter((capability) => capability === 'downloads') };
}

export function frameAncestorsFor(
  config: AppConfig,
  policy: Pick<PolicyValues, 'POLICY_PUBLIC_LINKS'>,
  artifact: { public: boolean; embedEnabled: boolean },
): string[] {
  if (!policy.POLICY_PUBLIC_LINKS || !artifact.public || !artifact.embedEnabled) return [];
  return config.EMBED_FRAME_ANCESTORS;
}

export function renderRoutes(deps: RenderDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /**
   * Signed asset reads for sandboxed artifacts (CM-7): HMAC token in the path, no cookies,
   * only `clean` assets, and a locked-down response (nosniff + `default-src 'none'`).
   */
  app.get('/assets/:id/:token', async (c) => {
    const assetId = c.req.param('id');
    if (!verifyAssetToken(deps.config.sessionSecret, { assetId, token: c.req.param('token') })) {
      return c.json({ error: 'not_found' }, 404);
    }
    try {
      const file = await deps.assets.readForRender(assetId);
      c.header('Content-Type', file.asset.mime);
      c.header('X-Content-Type-Options', 'nosniff');
      c.header('Content-Security-Policy', "default-src 'none'");
      c.header('Cache-Control', 'private, max-age=300');
      c.header('Cross-Origin-Resource-Policy', 'cross-origin');
      return c.body(new Uint8Array(file.bytes), 200, { 'Content-Length': String(file.bytes.byteLength) });
    } catch {
      return c.json({ error: 'not_found' }, 404);
    }
  });

  app.get('/vendor/placeholder/:w/:h', (c) => {
    const width = clampDimension(Number(c.req.param('w')));
    const height = clampDimension(Number(c.req.param('h')));
    c.header('Content-Type', 'image/svg+xml; charset=utf-8');
    c.header('Cache-Control', 'public, max-age=31536000, immutable');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(placeholderSvg(width, height));
  });

  /** Bare slug → current version. Requires the version's render token. */
  app.get('/r/:slug/:token', async (c) => {
    const artifact = await deps.repo.findArtifactBySlug(c.req.param('slug'));
    const token = c.req.param('token');
    if (
      !artifact ||
      !verifyRenderToken(deps.config.sessionSecret, { slug: artifact.slug, version: artifact.currentVersion, token })
    ) {
      return renderTokenDenied(c);
    }
    return c.redirect(`/r/${artifact.slug}/v/${artifact.currentVersion}/${token}/`, 302);
  });

  /** Missing trailing slash → canonical document URL (token preserved). */
  app.get('/r/:slug/v/:n/:token', async (c) => {
    const versionNumber = parseVersion(c.req.param('n'));
    if (versionNumber === null) return c.json({ error: 'not_found' }, 404);
    if (!isAuthorizedRender(deps, c.req.param('slug'), versionNumber, c.req.param('token'))) {
      return renderTokenDenied(c);
    }
    return c.redirect(`/r/${c.req.param('slug')}/v/${versionNumber}/${c.req.param('token')}/`, 302);
  });

  app.get('/r/:slug/v/:n/:token/', async (c) => {
    const versionNumber = parseVersion(c.req.param('n'));
    if (versionNumber === null) return c.json({ error: 'not_found' }, 404);
    const token = c.req.param('token');
    if (!isAuthorizedRender(deps, c.req.param('slug'), versionNumber, token)) return renderTokenDenied(c);
    const policy = await deps.policy.get();
    const found = await loadArtifactVersion(deps.repo, c.req.param('slug'), versionNumber);
    if (!found) return c.json({ error: 'not_found' }, 404);
    const full = await deps.repo.findArtifactBySlug(c.req.param('slug'));
    const embed = full ? frameAncestorsFor(deps.config, policy, full) : [];
    applyRenderHeaders(c, deps.config, policy, embed);
    const html = buildOriginDocument({
      config: deps.config,
      policy,
      artifact: found.artifact,
      version: embedSafeVersion(found.version, embed.length > 0),
      token,
    });
    c.header('Content-Type', 'text/html; charset=utf-8');
    c.header('Cache-Control', 'no-store');
    return c.body(html);
  });

  app.get('/r/:slug/v/:n/:token/*', async (c) => {
    const versionNumber = parseVersion(c.req.param('n'));
    if (versionNumber === null) return c.json({ error: 'not_found' }, 404);
    if (!isAuthorizedRender(deps, c.req.param('slug'), versionNumber, c.req.param('token'))) {
      return renderTokenDenied(c);
    }
    const policy = await deps.policy.get();
    const found = await loadArtifactVersion(deps.repo, c.req.param('slug'), versionNumber);
    if (!found) return c.json({ error: 'not_found' }, 404);
    const full = await deps.repo.findArtifactBySlug(c.req.param('slug'));
    applyRenderHeaders(c, deps.config, policy, full ? frameAncestorsFor(deps.config, policy, full) : []);
    const marker = `/r/${c.req.param('slug')}/v/${versionNumber}/${c.req.param('token')}/`;
    const [, bundlePath = ''] = c.req.path.split(marker);
    let filePath: string;
    try {
      filePath = decodeURIComponent(bundlePath);
    } catch {
      return c.json({ error: 'bad_request' }, 400);
    }
    return sendAsset(c, found, filePath, false);
  });

  // Every other /r/* URL must stop here: falling through would serve the SPA bundle as
  // text/html on the render origin and hide a missing token behind a 200.
  app.all('/r/*', (c) => c.json({ error: 'not_found' }, 404));

  return app;
}

/** Signed asset route served on BASE_URL for the srcdoc fallback (never navigable HTML). */
export function signedRenderRoutes(deps: RenderDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get('/api/v1/render/:slug/v/:n/:token/*', async (c) => {
    const slug = c.req.param('slug');
    const versionNumber = Number(c.req.param('n'));
    const token = c.req.param('token');
    // SAFETY: this route is fetched only by an opaque-origin srcdoc iframe that has no
    // cookies, no credentials, and no session; access is gated by the HMAC render token
    // (10-minute TTL, bound to slug+version). No `Allow-Credentials` header is emitted, so
    // the wildcard cannot expose authenticated data to another site.
    // pi-lens-ignore: cors-wildcard -- signed short-lived bundle asset, no credentials
    c.header('Access-Control-Allow-Origin', '*');
    c.header('Cross-Origin-Resource-Policy', 'cross-origin');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'private, max-age=60');
    if (!Number.isInteger(versionNumber) || versionNumber < 1) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (!verifyRenderToken(deps.config.sessionSecret, { slug, version: versionNumber, token })) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const found = await loadArtifactVersion(deps.repo, slug, versionNumber);
    if (!found) return c.json({ error: 'not_found' }, 404);
    const marker = `/api/v1/render/${slug}/v/${versionNumber}/${token}/`;
    const [, bundlePath = ''] = c.req.path.split(marker);
    let filePath: string;
    try {
      filePath = decodeURIComponent(bundlePath);
    } catch {
      return c.json({ error: 'bad_request' }, 400);
    }
    return sendAsset(c, found, filePath, true);
  });

  return app;
}

function clampDimension(value: number): number {
  if (!Number.isFinite(value)) return 100;
  return Math.min(4096, Math.max(1, Math.round(value)));
}

function parseVersion(raw: string): number | null {
  const version = Number(raw);
  return Number.isInteger(version) && version >= 1 ? version : null;
}

/** Verify the short-lived HMAC render token bound to `slug` + `version`. */
function isAuthorizedRender(deps: RenderDeps, slug: string, version: number, token: string): boolean {
  return verifyRenderToken(deps.config.sessionSecret, { slug, version, token });
}

/**
 * Uniform denial for missing/expired/tampered render tokens. Deliberately checked before
 * any artifact lookup so an unauthorized caller learns nothing about existence.
 */
function renderTokenDenied(c: Context<AppEnv>): Response {
  c.header('Cache-Control', 'no-store');
  return c.json(
    {
      error: 'forbidden',
      message: 'This render URL is missing a valid, unexpired render token. Reopen the artifact in Curio to get a fresh one.',
    },
    403,
  );
}

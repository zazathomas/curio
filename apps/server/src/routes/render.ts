/**
 * Render origin routes (RD-2..RD-5) and the signed fallback asset route.
 *
 * On RENDER_ORIGIN only render/vendor routes exist: no `/api/*`, `/auth/*`, or `/mcp`, and
 * no cookies are ever set. In single-hostname fallback mode the shell is delivered through
 * the authenticated API (`render-doc`) and bundle assets through HMAC-signed paths that are
 * never interpreted as navigable HTML.
 *
 * Proposal previews (`services/proposalRender.ts`) follow the same split under a token of their
 * own purpose: `/r/:slug/p/:proposal/:side/:token/` on RENDER_ORIGIN and
 * `/api/v1/render/:slug/p/:proposal/:side/:token/<file>` on BASE_URL.
 */

import { Hono, type Context } from 'hono';
import { MIME } from '@curio/shared';
import type { AppEnv } from '../context.js';
import type { AppConfig } from '../config.js';
import type { Repo } from '../db/repo.js';
import type { ArtifactVersion } from '../db/types.js';
import type { PolicyService, PolicyValues } from '../services/policy.js';
import {
  buildOriginDocument,
  cleanAssetIds,
  isProposalRenderSide,
  placeholderSvg,
  renderAssetTarget,
  rewriteAssetUrls,
  signedAssetTarget,
  verifyAssetToken,
  verifyProposalRenderToken,
  verifyRenderToken,
  RENDER_ASSET_PREFIX,
  SIGNED_ASSET_PREFIX,
  type ProposalRenderSide,
  type SignedAssetUrls,
} from '../services/render.js';
import {
  buildProposalOriginDocument,
  loadProposalRenderSource,
  proposalRenderBinding,
  type ProposalRenderSource,
} from '../services/proposalRender.js';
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
  artifact: { id: string; slug: string; title: string; type: string; public: boolean; embedEnabled: boolean };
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
 *
 * `assets` (when the artifact has clean uploads) rewrites the asset URLs inside text formats
 * the frame executes or renders, so `<img src>` in compiled React or CSS `url()` in a bundle
 * resolve to signed, cookie-less URLs just like the entry document's do.
 */
function sendAsset(
  c: Context<AppEnv>,
  loaded: LoadedVersion,
  filePath: string,
  signed: boolean,
  assets: { assetIds: ReadonlySet<string>; target: SignedAssetUrls; secret: string } | null,
): Response {
  // The sandbox runs with an opaque origin, so even same-host module fetches are CORS
  // requests. These responses carry artifact bytes only (no cookies, no credentials).
  // pi-lens-ignore: cors-wildcard -- public vendor/artifact bytes, never credentialed
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Cross-Origin-Resource-Policy', 'cross-origin');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Cache-Control', 'private, max-age=300');
  const rewrite = (text: string): string =>
    assets ? rewriteAssetUrls(text, assets.assetIds, assets.secret, assets.target) : text;
  const { version } = loaded;
  if (version.type === MIME.REACT && (filePath === 'app.js' || filePath === '')) {
    c.header('Content-Type', CONTENT_TYPES.js as string);
    return c.body(rewrite(version.compiledJs ?? ''));
  }
  if (version.files) {
    const key = filePath === '' ? 'index.html' : filePath;
    if (!Object.hasOwn(version.files, key)) return c.json({ error: 'not_found' }, 404);
    const file = version.files[key];
    if (file === undefined) return c.json({ error: 'not_found' }, 404);
    const ext = extensionOf(key);
    const text = needsAssetRewrite(ext, signed) ? rewrite(file) : file;
    if (ext === 'html' || ext === 'htm') {
      if (signed) {
        c.header('Content-Type', 'text/plain; charset=utf-8');
        return c.body(file);
      }
      c.header('Content-Type', CONTENT_TYPES.html as string);
      return c.body(text);
    }
    if (ext === 'svg') {
      if (signed) c.header('Content-Security-Policy', "default-src 'none'");
      const cleaned = sanitizeSvg(file);
      c.header('Content-Type', CONTENT_TYPES.svg as string);
      return c.body(cleaned.svg);
    }
    c.header('Content-Type', contentTypeFor(key));
    return c.body(text);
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
  return c.body(needsAssetRewrite(extensionOf(filePath) || 'txt', signed) ? rewrite(content) : content);
}

/**
 * Text formats whose asset URLs must resolve from inside the sandbox: scripts, stylesheets,
 * and (on RENDER_ORIGIN only, where bundle HTML is a live document) HTML. Signed BASE_URL
 * responses for HTML are `text/plain` and never executed, so they are left byte-identical.
 */
function needsAssetRewrite(ext: string, signed: boolean): boolean {
  if (ext === 'js' || ext === 'mjs' || ext === 'css') return true;
  return !signed && (ext === 'html' || ext === 'htm');
}

/** Resolve the artifact's clean asset ids and the signed-URL target for one request. */
async function assetRewriteFor(
  deps: RenderDeps,
  artifactId: string,
  target: SignedAssetUrls,
): Promise<{ assetIds: ReadonlySet<string>; target: SignedAssetUrls; secret: string } | null> {
  const assetIds = await cleanAssetIds(deps.repo, artifactId);
  return assetIds.size === 0 ? null : { assetIds, target, secret: deps.config.sessionSecret };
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

/**
 * Serve one uploaded asset behind a short-lived HMAC token (CM-7). The token in the path is
 * the only credential: no cookies are read, so the opaque-origin frame can fetch the bytes
 * with a plain `<img>` or stylesheet `url()`.
 *
 * `deniedStatus` keeps each host's convention: the signed BASE_URL route answers 403 like
 * its bundle sibling, while RENDER_ORIGIN collapses every miss to a plain 404. A token that
 * verifies but names a missing or not-yet-clean asset is a uniform 404 either way, so the
 * response never reveals whether the id exists.
 */
async function sendSignedAsset(
  c: Context<AppEnv>,
  deps: RenderDeps,
  assetId: string,
  token: string,
  deniedStatus: 403 | 404,
): Promise<Response> {
  // SAFETY: the asset route is fetched by a sandboxed iframe that has no cookies, no
  // credentials and no session; access is gated solely by the HMAC token (10-minute TTL,
  // bound to the asset id, minted only for the rendering artifact's own clean assets). No
  // `Allow-Credentials` header is emitted, so the wildcard cannot expose per-user data.
  // pi-lens-ignore: cors-wildcard -- signed short-lived asset bytes, no credentials
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Cross-Origin-Resource-Policy', 'cross-origin');
  c.header('X-Content-Type-Options', 'nosniff');
  if (!verifyAssetToken(deps.config.sessionSecret, { assetId, token })) {
    c.header('Cache-Control', 'no-store');
    return c.json({ error: deniedStatus === 403 ? 'forbidden' : 'not_found' }, deniedStatus);
  }
  let file: Awaited<ReturnType<AssetService['readForRender']>>;
  try {
    file = await deps.assets.readForRender(assetId);
  } catch {
    c.header('Cache-Control', 'no-store');
    return c.json({ error: 'not_found' }, 404);
  }
  c.header('Content-Type', file.asset.mime);
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Content-Security-Policy', "default-src 'none'");
  c.header('Cache-Control', 'private, max-age=300');
  // SVG is the one asset type that executes when navigated to: opening a signed URL on the
  // app origin downloads it instead of rendering it there. Subresource loads such as `<img>`
  // ignore Content-Disposition, so the frame still displays it.
  if (file.asset.mime === 'image/svg+xml') c.header('Content-Disposition', 'attachment');
  return c.body(new Uint8Array(file.bytes), 200, { 'Content-Length': String(file.bytes.byteLength) });
}

export function renderRoutes(deps: RenderDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /**
   * Signed asset reads for sandboxed artifacts (CM-7): HMAC token in the path, no cookies,
   * only `clean` assets, and a locked-down response (nosniff + `default-src 'none'`).
   * This is the only route RENDER_ORIGIN serves besides `/r/*` and `/vendor/*` (RD-3).
   */
  app.get(`${RENDER_ASSET_PREFIX}/:id/:token`, async (c) =>
    sendSignedAsset(c, deps, c.req.param('id'), c.req.param('token'), 404),
  );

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
    const embed = frameAncestorsFor(deps.config, policy, found.artifact);
    applyRenderHeaders(c, deps.config, policy, embed);
    // Gallery cards ask for the minimal read-only bootstrap; the flag can only remove abilities.
    const thumbnail = c.req.query('thumbnail') === '1';
    const html = buildOriginDocument({
      config: deps.config,
      policy,
      artifact: found.artifact,
      version: thumbnail ? { ...found.version, capabilities: [] } : embedSafeVersion(found.version, embed.length > 0),
      thumbnail,
      token,
      assetIds: await cleanAssetIds(deps.repo, found.artifact.id),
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
    applyRenderHeaders(c, deps.config, policy, frameAncestorsFor(deps.config, policy, found.artifact));
    const marker = `/r/${c.req.param('slug')}/v/${versionNumber}/${c.req.param('token')}/`;
    const [, bundlePath = ''] = c.req.path.split(marker);
    let filePath: string;
    try {
      filePath = decodeURIComponent(bundlePath);
    } catch {
      return c.json({ error: 'bad_request' }, 400);
    }
    const assets = deps.config.renderOrigin
      ? await assetRewriteFor(deps, found.artifact.id, renderAssetTarget(deps.config.renderOrigin))
      : null;
    return sendAsset(c, found, filePath, false, assets);
  });

  /**
   * Proposal preview document (M24): the exact base version or staged payload of one proposal
   * at `/r/:slug/p/:proposal/:side/:token/`, served like a version render behind a token of its
   * own purpose. A preview never carries sandbox capabilities and never widens `frame-ancestors`,
   * whatever the artifact's public-link or embed settings.
   */
  app.get('/r/:slug/p/:id/:side/:token/', async (c) => {
    const params = proposalParams(c);
    if (!params) return proposalNotFound(c);
    const access = await authorizedProposal(deps, params);
    if (access.kind !== 'source') {
      return access.kind === 'denied' ? renderTokenDenied(c) : proposalNotFound(c);
    }
    const { source } = access;
    const policy = await deps.policy.get();
    applyRenderHeaders(c, deps.config, policy);
    const html = buildProposalOriginDocument({
      config: deps.config,
      policy,
      artifact: source.artifact,
      proposal: source.proposal,
      side: params.side,
      base: source.base,
      token: params.token,
      assetIds: await cleanAssetIds(deps.repo, source.artifact.id),
    });
    c.header('Content-Type', 'text/html; charset=utf-8');
    c.header('Cache-Control', 'no-store');
    return c.body(html);
  });

  /** Bundle files and `app.js` of one proposal side (relative URLs inside the document). */
  app.get('/r/:slug/p/:id/:side/:token/*', async (c) => {
    const params = proposalParams(c);
    if (!params) return proposalNotFound(c);
    const filePath = bundlePathAfter(c, `/r/${params.slug}/p/${params.proposalId}/${params.side}/${params.token}/`);
    if (filePath === null) return c.json({ error: 'bad_request' }, 400);
    const access = await authorizedProposal(deps, params);
    if (access.kind !== 'source') {
      return access.kind === 'denied' ? renderTokenDenied(c) : proposalNotFound(c);
    }
    const { source } = access;
    applyRenderHeaders(c, deps.config, await deps.policy.get());
    const assets = deps.config.renderOrigin
      ? await assetRewriteFor(deps, source.artifact.id, renderAssetTarget(deps.config.renderOrigin))
      : null;
    return sendAsset(c, { artifact: source.artifact, version: source.snapshot }, filePath, false, assets);
  });

  // Every other /r/* URL must stop here: falling through would serve the SPA bundle as
  // text/html on the render origin and hide a missing token behind a 200.
  app.all('/r/*', (c) => c.json({ error: 'not_found' }, 404));

  return app;
}

/** Signed routes served on BASE_URL for the srcdoc fallback (never navigable HTML). */
export function signedRenderRoutes(deps: RenderDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /**
   * Signed uploaded-asset reads for the srcdoc fallback (CM-7). Mirrors the bundle route
   * below: the HMAC token in the path is the only credential, so the opaque-origin frame can
   * embed the artifact's own clean images without cookies.
   */
  app.get(`${SIGNED_ASSET_PREFIX}/:id/:token`, async (c) =>
    sendSignedAsset(c, deps, c.req.param('id'), c.req.param('token'), 403),
  );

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
    return sendAsset(
      c,
      found,
      filePath,
      true,
      await assetRewriteFor(deps, found.artifact.id, signedAssetTarget(deps.config)),
    );
  });

  /**
   * Proposal preview resources for the srcdoc fallback (M24): `app.js` and bundle files of one
   * proposal side behind a purpose-bound token. Signed responses are inert bytes on BASE_URL —
   * HTML is `text/plain` — exactly like the version sibling above.
   */
  app.get('/api/v1/render/:slug/p/:id/:side/:token/*', async (c) => {
    const params = proposalParams(c);
    if (!params) return proposalNotFound(c);
    // SAFETY: fetched only by an opaque-origin srcdoc iframe that has no cookies, credentials or
    // session; access is gated by the HMAC proposal token (10-minute TTL, bound to slug,
    // proposal, side, base version and payload hash). No `Allow-Credentials` header is emitted.
    // pi-lens-ignore: cors-wildcard -- signed short-lived proposal preview resource, no credentials
    c.header('Access-Control-Allow-Origin', '*');
    c.header('Cross-Origin-Resource-Policy', 'cross-origin');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'private, max-age=60');
    const filePath = bundlePathAfter(
      c,
      `/api/v1/render/${params.slug}/p/${params.proposalId}/${params.side}/${params.token}/`,
    );
    if (filePath === null) return c.json({ error: 'bad_request' }, 400);
    const access = await authorizedProposal(deps, params);
    if (access.kind !== 'source') {
      return access.kind === 'denied' ? c.json({ error: 'forbidden' }, 403) : proposalNotFound(c);
    }
    const { source } = access;
    return sendAsset(
      c,
      { artifact: source.artifact, version: source.snapshot },
      filePath,
      true,
      await assetRewriteFor(deps, source.artifact.id, signedAssetTarget(deps.config)),
    );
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

/* ------------------------- proposal previews (M24) ------------------------- */

interface ProposalParams {
  slug: string;
  proposalId: string;
  side: ProposalRenderSide;
  token: string;
}

/** Path parameters of a proposal preview URL on either host; null for an unknown side. */
function proposalParams(c: Context<AppEnv>): ProposalParams | null {
  const side = c.req.param('side') ?? '';
  if (!isProposalRenderSide(side)) return null;
  return {
    slug: c.req.param('slug') ?? '',
    proposalId: c.req.param('id') ?? '',
    side,
    token: c.req.param('token') ?? '',
  };
}

type ProposalAccess =
  | { kind: 'source'; source: ProposalRenderSource }
  /** The slug, proposal, or (for `base`) pruned base version is missing: uniform 404. */
  | { kind: 'missing' }
  /** The token does not match the resolved proposal, side, base version or payload hash. */
  | { kind: 'denied' };

/**
 * Resolve one proposal side and verify its token against the exact binding before any byte is
 * served. The binding includes the payload hash, so the lookup necessarily precedes the MAC
 * check; a caller without a valid token still learns nothing, because every miss is a bare
 * 404/403 without a title, status or existence hint.
 */
async function authorizedProposal(deps: RenderDeps, params: ProposalParams): Promise<ProposalAccess> {
  const source = await loadProposalRenderSource(deps.repo, params.slug, params.proposalId, params.side);
  if (!source) return { kind: 'missing' };
  const binding = proposalRenderBinding(source.artifact, source.proposal, params.side, source.snapshot);
  return verifyProposalRenderToken(deps.config.sessionSecret, { ...binding, token: params.token })
    ? { kind: 'source', source }
    : { kind: 'denied' };
}

/** Bundle path after the token marker, decoded; null when the escaping is invalid. */
function bundlePathAfter(c: Context<AppEnv>, marker: string): string | null {
  const [, raw = ''] = c.req.path.split(marker);
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** Missing-source answer for a proposal preview on either host. */
function proposalNotFound(c: Context<AppEnv>): Response {
  c.header('Cache-Control', 'no-store');
  return c.json({ error: 'not_found' }, 404);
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

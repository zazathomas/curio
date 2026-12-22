import { ApiError, type ArtifactView, type RenderDoc, type VersionView } from './api';

/**
 * Viewer loading rules shared by the artifact page and the sandbox surface.
 *
 * The executable path is deliberately source-free: metadata from
 * `GET /api/v1/artifacts/:slug/viewer-descriptor` never carries `content` or `files` for
 * HTML/React, and the exact-version render document is the only source-bearing payload.
 * Source-driven viewers (Markdown, slides, boards, code, CSV, SVG, …) render their source,
 * so the descriptor carries that exact version instead.
 *
 * These helpers stay pure so the race guards can be tested without a browser.
 */

/** Types that paint from an assembled sandbox document rather than authored source. */
export const SANDBOX_VIEW_TYPES: ReadonlySet<string> = new Set([
  'text/html',
  'application/vnd.curio.react',
]);

export function isSandboxViewer(type: string | null | undefined): boolean {
  return typeof type === 'string' && SANDBOX_VIEW_TYPES.has(type);
}

/** True when the viewer needs the exact authored source to paint at all. */
export function viewerNeedsSource(type: string | null | undefined): boolean {
  return typeof type === 'string' && !isSandboxViewer(type);
}

/** Whether a version already carries the payload a source-driven viewer needs. */
export function versionHasSource(
  version: Pick<VersionView, 'content' | 'files'> | null | undefined,
): boolean {
  if (!version) return false;
  return version.content !== null || version.files !== null;
}

/**
 * A descriptor's render document is usable only for the artifact and version that asked for
 * it. The server binds the document to the metadata read's resolved version, so a slug or
 * version mismatch means the response is stale and must never replace the current frame.
 */
export function renderDocMatches(
  doc: Pick<RenderDoc, 'slug' | 'version'> | null | undefined,
  slug: string,
  version: number | null | undefined,
): boolean {
  return Boolean(doc && version !== undefined && version !== null && doc.slug === slug && doc.version === version);
}

function renderOriginPath(src: string | undefined): string | null {
  if (!src) return null;
  try {
    const url = new URL(src, 'http://curio.invalid');
    // Origin documents live at `/r/:slug/v/:n/:token/...`; the refreshed token segment and query
    // are capabilities, not document identity, while the origin and version path stay binding.
    const match = /^(\/r\/[^/]+\/v\/\d+)\/[^/]+(\/.*)?$/.exec(url.pathname);
    const pathname = match ? `${match[1]}${match[2] ?? ''}` : url.pathname;
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

function sameCapabilities(current: readonly string[], next: readonly string[]): boolean {
  return current.length === next.length && current.every((capability, index) => capability === next[index]);
}

/**
 * Whether a newly fetched render document describes the exact immutable view already on screen.
 *
 * Origin-mode tokens are refreshed on every descriptor reload, so the same origin+pathname is the
 * same document despite the new query token. srcdoc documents carry their full markup inline and
 * are identical only when that markup is byte-for-byte equal.
 */
export function shouldReuseRenderDoc(
  current: RenderDoc | null | undefined,
  next: RenderDoc | null | undefined,
): boolean {
  if (!current || !next) return false;
  if (current.slug !== next.slug || current.version !== next.version) return false;
  if (current.mode !== next.mode || current.title !== next.title) return false;
  if ((current.byok_allowed === true) !== (next.byok_allowed === true)) return false;
  if (!sameCapabilities(current.capabilities, next.capabilities)) return false;
  if (current.mode === 'srcdoc') return current.html === next.html;
  const currentPath = renderOriginPath(current.src);
  const nextPath = renderOriginPath(next.src);
  return currentPath !== null && currentPath === nextPath;
}

/** The exact version a descriptor painted, or null when it carries no version. */
export function descriptorVersion(
  artifact: Pick<ArtifactView, 'version'> | null | undefined,
): number | null {
  return artifact?.version?.version ?? null;
}

/** The retired version the server named when it answered `404 version_pruned`. */
export interface ExpiredVersionDetail {
  requestedVersion: number;
  currentVersion: number;
  retentionLimit: number;
}

/** Terminal viewer load failure; `expiredVersion` is present only for a validated `version_pruned` reply. */
export interface ViewerLoadError {
  status: number;
  message: string;
  expiredVersion?: ExpiredVersionDetail;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Narrow the viewer load error state: only a `version_pruned` response whose three version
 * fields are positive integers may render the expired-version page. Anything else falls back
 * to the generic error page.
 */
export function viewerLoadError(err: unknown): ViewerLoadError {
  if (!(err instanceof ApiError)) {
    return { status: 500, message: 'Could not load this artifact.' };
  }
  if (
    err.code === 'version_pruned' &&
    typeof err.payload === 'object' &&
    err.payload !== null
  ) {
    const requestedVersion = positiveInteger(err.payload.requested_version);
    const currentVersion = positiveInteger(err.payload.current_version);
    const retentionLimit = positiveInteger(err.payload.retention_limit);
    if (requestedVersion !== null && currentVersion !== null && retentionLimit !== null) {
      return {
        status: err.status,
        message: err.message,
        expiredVersion: { requestedVersion, currentVersion, retentionLimit },
      };
    }
  }
  return { status: err.status, message: err.message };
}

/** Raw panes are local drafts even for formats whose inline editor uses a Yjs room. */
export function hasLocalDraft(input: {
  rawOpen: boolean;
  editing: boolean;
  isCollab: boolean;
  draft: string;
  version: Pick<VersionView, 'content'> | null;
}): boolean {
  const local = input.rawOpen || (input.editing && !input.isCollab);
  return local && input.version !== null && input.draft !== input.version.content;
}

/**
 * Whether an open source surface holds a local draft that must survive a descriptor reload.
 * A draft that already matches either the version on screen or the incoming descriptor is not
 * dirty: rehydrating it from the descriptor is lossless (this is the save/reload path).
 */
export function draftConflictsWithDescriptor(input: {
  active: boolean;
  draft: string;
  currentSource: string | null | undefined;
  descriptorSource: string | null | undefined;
}): boolean {
  if (!input.active) return false;
  // Missing source is not evidence that an empty draft has been committed.
  return input.draft !== input.currentSource && input.draft !== input.descriptorSource;
}

/**
 * Monotonic request gate for navigations and reloads. Only the newest token may apply its
 * state; every earlier response is dropped after it lands, even for the same slug when the
 * requested version changed.
 */
export class ViewerRequestGate {
  private current = 0;

  next(): number {
    this.current += 1;
    return this.current;
  }

  isCurrent(token: number): boolean {
    return token === this.current;
  }

  /** Invalidate everything in flight (e.g. the page unmounted or access was revoked). */
  invalidate(): void {
    this.current += 1;
  }
}

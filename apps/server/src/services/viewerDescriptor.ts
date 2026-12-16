import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { Actor } from '../context.js';
import type { Repo } from '../db/repo.js';
import type { ArtifactService, ArtifactView } from './artifacts.js';
import type { PolicyService } from './policy.js';
import { invalidRequest, ServiceError } from './errors.js';
import { buildRenderDocument, cleanAssetIds, type RenderDocumentResult } from './render.js';

/**
 * Lightweight viewer bootstrap.
 *
 * HTML/React viewers paint from metadata plus the exact version's assembled sandbox document;
 * the authored source is never put in the metadata half. Source-driven viewers (Markdown,
 * slides, boards, code, CSV, …) receive their exact source because that source is what they
 * render. Comments, history, grants, and refresh state are deliberately absent: the browser
 * fetches them independently so the executable preview is not delayed by secondary data.
 */

const SANDBOX_VIEW_TYPES: ReadonlySet<string> = new Set([
  'text/html',
  'application/vnd.curio.react',
]);

/** `?version=` for viewer/render documents; a malformed value is a 400, never a NaN lookup. */
const viewerVersionSchema = z.coerce.number().int().positive();

export function parseViewerVersion(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const parsed = viewerVersionSchema.safeParse(raw);
  if (!parsed.success) {
    throw invalidRequest('version must be a positive integer.');
  }
  return parsed.data;
}

export type ViewerRenderDoc = RenderDocumentResult & { slug: string; title: string };

export interface ViewerDescriptor {
  artifact: ArtifactView;
  render_doc: ViewerRenderDoc | null;
  /**
   * File names of the exact version. For a bundle this preserves zip/download identity and
   * pending-edit file choices without sending the bundle bodies in the metadata half.
   */
  file_manifest: string[];
}

export interface ViewerDescriptorDeps {
  config: AppConfig;
  repo: Pick<Repo, 'listAssets'>;
  artifacts: Pick<ArtifactService, 'get' | 'loadForRender'>;
  policy: Pick<PolicyService, 'get'>;
}

function absoluteUrl(config: AppConfig, slug: string): string {
  return `${config.baseUrl}/a/${slug}`;
}

function fileManifest(version: { files?: Record<string, string> | null } | null): string[] {
  return version?.files ? Object.keys(version.files) : [];
}

/**
 * Assemble one descriptor. The render document is bound to the version the metadata read
 * resolved, so a publish between the two reads cannot pair old metadata with a newer body.
 * Anonymous readers are re-clamped to the newest current version on the second read; if the
 * two halves still disagree after one reconciliation, the descriptor is refused rather than
 * returned with mismatched versions.
 */
export async function loadViewerDescriptor(
  deps: ViewerDescriptorDeps,
  actor: Actor,
  slug: string,
  requestedVersion?: number,
): Promise<ViewerDescriptor> {
  const metadata = await deps.artifacts.get(actor, slug, {
    version: requestedVersion,
    includeContent: false,
    includeComments: false,
  });

  if (!metadata.version || !SANDBOX_VIEW_TYPES.has(metadata.version.type)) {
    const full = await deps.artifacts.get(actor, slug, {
      version: metadata.version?.version ?? requestedVersion,
      includeContent: true,
      includeComments: false,
    });
    // Preserve authored bytes and hashes. Only advertise clean assets owned by this
    // artifact whose IDs occur in a document's stored local image references.
    const version = full.version;
    if (version && (version.type === 'text/markdown' || version.type === 'application/vnd.curio.slides') &&
        version.content?.includes('/assets/')) {
      const clean = await cleanAssetIds(deps.repo, full.id);
      const referenced = new Set<string>();
      for (const match of version.content.matchAll(/\/api\/v1\/artifacts\/[a-z0-9-]+\/assets\/([A-Za-z0-9_-]+)/g)) {
        if (match[1] && clean.has(match[1])) referenced.add(match[1]);
      }
      if (referenced.size) full.version = { ...version, local_asset_ids: [...referenced] };
    }
    return {
      artifact: { ...full, url: absoluteUrl(deps.config, full.slug) },
      render_doc: null,
      file_manifest: fileManifest(full.version),
    };
  }

  const policy = await deps.policy.get();
  const loaded = await deps.artifacts.loadForRender(actor, slug, metadata.version.version);
  const doc = buildRenderDocument({
    config: deps.config,
    policy,
    artifact: loaded.artifact,
    version: loaded.version,
    assetIds: await cleanAssetIds(deps.repo, loaded.artifact.id),
    // A public-link visitor never receives a privileged sandbox capability (CO-3, RT-4).
    anonymousViewer: !actor.userId,
  });

  let resolved = metadata;
  if (resolved.version?.version !== loaded.version.version) {
    resolved = await deps.artifacts.get(actor, slug, {
      version: loaded.version.version,
      includeContent: false,
      includeComments: false,
    });
  }
  if (resolved.version?.version !== loaded.version.version) {
    throw new ServiceError(
      409,
      'viewer_descriptor_race',
      'The artifact changed while its preview was loading. Reload to try again.',
    );
  }

  return {
    artifact: { ...resolved, url: absoluteUrl(deps.config, resolved.slug) },
    render_doc: { ...doc, slug: loaded.artifact.slug, title: loaded.artifact.title },
    file_manifest: fileManifest(loaded.version),
  };
}

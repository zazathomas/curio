/**
 * Cross-artifact `curio://` backlinks (M27).
 *
 * References are extracted from published content (`curio://<slug>`, `/a/<slug>`, and the full
 * browser URL form) and stored in `artifact_links` for the source artifact. Listing backlinks
 * for a target artifact filters **every** candidate source through `resolveAccess()` for the
 * calling actor, so a private artifact can never leak its slug, title, or even its existence
 * through a "Referenced by" panel (AC-8).
 */

import type { Actor } from '../context.js';
import type { Repo } from '../db/repo.js';
import type { PolicyService } from './policy.js';
import { assertCan, resolveAccess } from './sharing.js';

export interface BacklinkView {
  slug: string;
  title: string;
  type: string;
  updated_at: number;
  role: string | null;
}

/**
 * Slugs referenced by a version payload. Duplicates collapse; the artifact's own slug is
 * dropped because a self-reference is not a backlink.
 */
export function extractSlugRefs(
  content: string | null,
  files: Record<string, string> | null,
  selfSlug: string | null = null,
): string[] {
  const haystack = files ? Object.values(files).join('\n') : (content ?? '');
  const found = new Set<string>();
  const patterns = [
    /curio:\/\/([a-z0-9]+(?:-[a-z0-9]+)*)/g,
    /\/a\/([a-z0-9]+(?:-[a-z0-9]+)*)/g,
  ];
  for (const pattern of patterns) {
    for (const match of haystack.matchAll(pattern)) {
      const slug = match[1];
      if (!slug) continue;
      if (selfSlug && slug === selfSlug) continue;
      found.add(slug);
    }
  }
  return [...found].sort();
}

export class BacklinkService {
  constructor(private readonly deps: { repo: Repo; policy: PolicyService }) {}

  /** Re-index the outgoing references of one artifact (called on every publish). */
  async sync(source: { id: string; slug: string }, content: string | null, files: Record<string, string> | null): Promise<number> {
    const refs = extractSlugRefs(content, files, source.slug);
    await this.deps.repo.replaceArtifactLinks(source.id, refs, Date.now());
    return refs.length;
  }

  /**
   * "Referenced by" list for a target artifact. Every source is filtered through
   * `resolveAccess()`, so unauthorized sources are omitted entirely (no title, no count).
   */
  async list(actor: Actor, slug: string): Promise<{ backlinks: BacklinkView[] }> {
    const policy = await this.deps.policy.get();
    // Reading backlinks requires read access to the artifact being referenced.
    const access = await resolveAccess(this.deps.repo, actor, slug, { policy });
    assertCan(access, 'read', policy);
    const links = await this.deps.repo.listBacklinkSources(access.artifact.slug);
    const backlinks: BacklinkView[] = [];
    for (const link of links) {
      const source = await this.deps.repo.findArtifactById(link.sourceArtifactId);
      if (!source || source.deletedAt !== null) continue;
      try {
        const sourceAccess = await resolveAccess(this.deps.repo, actor, source.slug, { policy });
        backlinks.push({
          slug: source.slug,
          title: source.title,
          type: source.type,
          updated_at: source.updatedAt,
          role: sourceAccess.role,
        });
      } catch {
        // Uniform denial for this source: it silently drops out of the list (AC-8).
      }
    }
    return { backlinks };
  }
}

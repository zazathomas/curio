/**
 * Parses the "only these artifacts" field on the API token form (AI-3 artifact-scoped
 * sub-tokens). Accepts bare slugs, `curio://<slug>` resource URIs, and artifact URLs
 * (`https://host/a/<slug>[/...]`), separated by commas, whitespace, or newlines.
 */

/** Mirrors `slugSchema` in packages/shared: lowercase, digits, single hyphens. */
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLUG_LENGTH = 128;

export const MAX_ARTIFACT_SCOPE = 50;

export function isArtifactSlug(value: string): boolean {
  return value.length > 0 && value.length <= MAX_SLUG_LENGTH && SLUG_PATTERN.test(value);
}

/** Extracts a slug from a bare slug, `curio://` URI, or `/a/<slug>` URL; null if none. */
export function slugFromReference(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('curio://')) {
    const slug = trimmed.slice('curio://'.length).split(/[/?#]/, 1)[0] ?? '';
    return isArtifactSlug(slug) ? slug : null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    const parts = url.pathname.split('/').filter(Boolean);
    const index = parts.indexOf('a');
    const slug = index === -1 ? '' : parts[index + 1] ?? '';
    return isArtifactSlug(slug) ? slug : null;
  }
  return isArtifactSlug(trimmed) ? trimmed : null;
}

export interface ParsedArtifactScope {
  /** Unique slugs in first-seen order. */
  slugs: string[];
  /** Entries that did not resolve to a slug, as typed. */
  invalid: string[];
}

export function parseArtifactScopeInput(text: string): ParsedArtifactScope {
  const slugs: string[] = [];
  const invalid: string[] = [];
  for (const entry of text.split(/[\s,]+/)) {
    if (entry === '') continue;
    const slug = slugFromReference(entry);
    if (slug === null) invalid.push(entry);
    else if (!slugs.includes(slug)) slugs.push(slug);
  }
  return { slugs, invalid };
}

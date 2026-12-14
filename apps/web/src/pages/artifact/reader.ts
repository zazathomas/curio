/**
 * Pure reader-chrome rules for the artifact workspace (viewer task).
 *
 * The caption above the canvas names the artifact in one glance, and "Next file →" walks the
 * workspace by the same recency order the gallery shows. Both are separated from the page so the
 * ordering rules are contract-tested without a browser or a request.
 */

/** Human label for the artifact MIME type (the caption's `<owner> / <Type>` half). */
const TYPE_LABELS: Record<string, string> = {
  'text/markdown': 'Markdown',
  'text/plain': 'Text',
  'text/html': 'HTML',
  'text/csv': 'CSV',
  'application/vnd.curio.slides': 'Slides',
  'application/vnd.curio.react': 'React',
  'application/vnd.curio.excalidraw+json': 'Excalidraw',
  'application/vnd.excalidraw+json': 'Excalidraw',
  'application/vnd.curio.board+json': 'Board',
  'application/vnd.curio.code': 'Code',
};

/** `text/markdown` → `Markdown`; an unknown type keeps its raw MIME type rather than a guess. */
export function artifactTypeLabel(type: string | null | undefined): string {
  if (!type) return 'Artifact';
  return TYPE_LABELS[type] ?? type;
}

/** The caption line: an owner (or workspace) label and the artifact type. */
export function workspaceCaption(ownerLabel: string, type: string | null | undefined): string {
  return `${ownerLabel} / ${artifactTypeLabel(type)}`;
}

/**
 * The artifact after `slug` in the gallery's updated-first order, or null when the current
 * artifact is last (or missing from the list). Ties break by slug so the walk is deterministic
 * across identical timestamps.
 */
export function nextArtifactInOrder<T extends { slug: string; updated_at: number }>(
  artifacts: readonly T[],
  slug: string,
): T | null {
  const ordered = [...artifacts].sort((left, right) => {
    if (right.updated_at !== left.updated_at) return right.updated_at - left.updated_at;
    return left.slug.localeCompare(right.slug);
  });
  const index = ordered.findIndex((entry) => entry.slug === slug);
  if (index < 0 || index + 1 >= ordered.length) return null;
  return ordered[index + 1] ?? null;
}

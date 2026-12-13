import type { ArtifactSummary } from '../lib/api';

/**
 * Decorative, type-specific card artwork for the Refined library.
 *
 * The artwork is a *pure function of the artifact summary* — type, title, tags and
 * version — so a gallery card never fetches the artifact body (or author content) just
 * to paint itself. It is `aria-hidden`: the card's real title and metadata carry the
 * meaning, and the artwork only shortens visual scanning across the grid.
 */

export type ArtworkVariant =
  | 'markdown'
  | 'html'
  | 'react'
  | 'svg'
  | 'mermaid'
  | 'code'
  | 'csv'
  | 'json'
  | 'slides'
  | 'sketch'
  | 'board'
  | 'document';

export interface ArtworkSpec {
  variant: ArtworkVariant;
  /** Human type label shown inside the artwork. */
  label: string;
  /** Short monogram derived from the title (never the body). */
  monogram: string;
}

const TYPE_ARTWORK: Record<string, { variant: ArtworkVariant; label: string }> = {
  'text/markdown': { variant: 'markdown', label: 'Markdown' },
  'text/html': { variant: 'html', label: 'HTML' },
  'application/vnd.curio.react': { variant: 'react', label: 'React' },
  'image/svg+xml': { variant: 'svg', label: 'SVG' },
  'application/vnd.curio.mermaid': { variant: 'mermaid', label: 'Mermaid' },
  'application/vnd.curio.code': { variant: 'code', label: 'Code' },
  'text/csv': { variant: 'csv', label: 'CSV' },
  'application/json': { variant: 'json', label: 'JSON' },
  'application/vnd.curio.slides': { variant: 'slides', label: 'Slides' },
  'application/vnd.excalidraw+json': { variant: 'sketch', label: 'Excalidraw' },
  'application/vnd.curio.board+json': { variant: 'board', label: 'Board' },
  'text/plain': { variant: 'document', label: 'Text' },
};

/** First letters of up to two title words; summary data only, whitespace-safe. */
export function monogramFor(title: string): string {
  const words = title
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return '·';
  const letters = words.slice(0, 2).map((word) => [...word][0] ?? '');
  return letters.join('').toUpperCase() || '·';
}

/** Derive the decorative artwork spec from summary fields only. */
export function artworkFor(
  artifact: Pick<ArtifactSummary, 'type' | 'title'>,
): ArtworkSpec {
  const known = TYPE_ARTWORK[artifact.type];
  return {
    variant: known?.variant ?? 'document',
    label: known?.label ?? artifact.type,
    monogram: monogramFor(artifact.title),
  };
}

export function ArtifactArtwork({
  artifact,
  glyph,
}: {
  artifact: Pick<ArtifactSummary, 'type' | 'title'>;
  /** Optional per-artifact glyph from the summary (never the body). */
  glyph?: string | undefined;
}) {
  const spec = artworkFor(artifact);
  return (
    <div
      className="library-artwork"
      data-testid="artifact-artwork"
      data-artwork-variant={spec.variant}
      aria-hidden="true"
    >
      <span className="library-artwork-rule" />
      <span className="library-artwork-monogram">{spec.monogram}</span>
      <span className="library-artwork-glyph">{glyph ?? '▤'}</span>
      <span className="library-artwork-label">{spec.label}</span>
    </div>
  );
}

import type { ArtifactSummary } from '../lib/api';

/**
 * Decorative, type-specific card artwork for the Refined library.
 *
 * The artwork is a *pure function of the artifact summary* — its type and title —
 * so a gallery card never fetches the artifact body (or author content) just
 * to paint itself. It is `aria-hidden`: the card's real title and metadata carry the
 * meaning, and the artwork only shortens visual scanning across the grid.
 *
 * Every type maps to one of five painted scenes (plus a quiet fallback) so the grid
 * reads as a set of artifacts rather than a wall of identical placeholder bands.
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

/** The painted scene family; deliberately coarser than the MIME-level variant. */
export type ArtworkScene = 'dashboard' | 'slides' | 'document' | 'whiteboard' | 'board' | 'other';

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

/** Which painted scene a MIME variant belongs to (kept out of `artworkFor`'s shape). */
const SCENE_BY_VARIANT: Record<ArtworkVariant, ArtworkScene> = {
  markdown: 'document',
  document: 'document',
  html: 'dashboard',
  react: 'dashboard',
  slides: 'slides',
  mermaid: 'whiteboard',
  sketch: 'whiteboard',
  board: 'board',
  csv: 'other',
  json: 'other',
  code: 'other',
  svg: 'other',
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

/** A short, single-line title lead for the slides scene (summary text only). */
function titleLead(title: string): string {
  const words = title.trim().split(/\s+/).filter(Boolean).slice(0, 4).join(' ');
  if (words.length === 0) return 'Untitled';
  return words.length > 28 ? `${words.slice(0, 27).trimEnd()}…` : words;
}

function Scene({ scene, lead }: { scene: ArtworkScene; lead: string }) {
  switch (scene) {
    case 'dashboard':
      return (
        <svg className="library-artwork-chart" viewBox="0 0 120 36" preserveAspectRatio="none">
          <polyline points="2,28 18,22 34,25 50,15 66,19 82,10 98,13 118,5" />
          <polyline points="2,33 18,31 34,32 50,26 66,29 82,24 98,27 118,21" />
        </svg>
      );
    case 'slides':
      return <span className="library-artwork-headline">{lead}</span>;
    case 'document':
      return (
        <>
          <span className="library-artwork-sheet" />
          <span className="library-artwork-lines" />
        </>
      );
    case 'whiteboard':
      return (
        <svg className="library-artwork-flow" viewBox="0 0 120 56" preserveAspectRatio="none">
          <rect x="6" y="31" width="28" height="16" rx="3" />
          <rect x="46" y="9" width="28" height="16" rx="3" />
          <rect x="86" y="31" width="28" height="16" rx="3" />
          <path d="M34 39h12M74 25h12" />
          <path d="M60 25v6" />
        </svg>
      );
    case 'board':
      return (
        <>
          <span className="library-artwork-column" />
          <span className="library-artwork-column" />
          <span className="library-artwork-column" />
        </>
      );
    default:
      return <span className="library-artwork-orbit" />;
  }
}

export function ArtifactArtwork({ artifact }: { artifact: Pick<ArtifactSummary, 'type' | 'title'> }) {
  const spec = artworkFor(artifact);
  const scene = SCENE_BY_VARIANT[spec.variant];
  return (
    <div
      className="library-artwork"
      data-testid="artifact-artwork"
      data-artwork-variant={spec.variant}
      data-artwork-scene={scene}
      aria-hidden="true"
    >
      <Scene scene={scene} lead={titleLead(artifact.title)} />
      <span className="library-artwork-label">{spec.label}</span>
    </div>
  );
}

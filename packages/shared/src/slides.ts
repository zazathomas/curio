/**
 * Phase 2 presentation formats (CM-2, CM-6):
 *  - `application/vnd.curio.slides`: Markdown slides split on `---` with HTML-comment
 *    speaker notes (`<!-- notes: ... -->`).
 *  - `application/vnd.excalidraw+json`: an Excalidraw scene (`elements` + optional
 *    `appState`/`files`) validated at publish time so a broken scene never reaches a canvas.
 */

export interface Slide {
  /** 1-based slide number used for `#slide-N` anchors. */
  index: number;
  markdown: string;
  notes: string | null;
}

const SLIDE_SEPARATOR = /^---\s*$/m;
const NOTES_COMMENT = /<!--\s*notes?\s*:([\s\S]*?)-->/i;
const ANY_COMMENT = /<!--([\s\S]*?)-->/g;
/**
 * Leading Marp YAML frontmatter (`---` fence, directives, closing `---`). It configures the
 * whole deck (`theme`, `paginate`, `size`, ...) and is never a slide, but it is fenced with the
 * same `---` line that separates slides, so it has to be lifted off before splitting
 * (same pattern as `extractSlidesPreview` in `preview.ts`).
 */
const YAML_FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;

/** Split the leading Marp YAML frontmatter off a deck, keeping its exact bytes. */
function splitFrontmatter(markdown: string): { frontmatter: string; body: string } {
  const frontmatter = YAML_FRONTMATTER.exec(markdown)?.[0] ?? '';
  return { frontmatter, body: frontmatter ? markdown.slice(frontmatter.length) : markdown };
}

/** Split a Marp/Reveal-style Markdown document into slides plus speaker notes. */
export function splitSlides(markdown: string): Slide[] {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const parts = splitFrontmatter(normalized).body.split(SLIDE_SEPARATOR);
  const slides: Slide[] = [];
  for (const raw of parts) {
    const body = raw.trim();
    if (body.length === 0 && slides.length > 0) continue;
    let notes: string | null = null;
    const explicit = body.match(NOTES_COMMENT);
    let text = body;
    if (explicit) {
      notes = (explicit[1] ?? '').trim();
      text = body.replace(explicit[0], '').trim();
    } else {
      const comments = [...body.matchAll(ANY_COMMENT)].map((match) => (match[1] ?? '').trim());
      if (comments.length > 0) notes = comments.join('\n');
    }
    slides.push({ index: slides.length + 1, markdown: text, notes });
  }
  if (slides.length === 0) slides.push({ index: 1, markdown: '', notes: null });
  return slides;
}

/**
 * Rewrite the speaker notes for one slide while preserving the rest of the document.
 * Notes live in an HTML comment so they never render in the deck.
 */
export function withSlideNotes(markdown: string, index: number, notes: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n');
  // Deck directives stay attached to the deck, not to slide 1 (their `---` fences would
  // otherwise be treated as slide separators and rewritten away).
  const { frontmatter, body: deck } = splitFrontmatter(normalized);
  const parts = deck.split(SLIDE_SEPARATOR);
  const target = parts[index - 1];
  if (target === undefined) return markdown;
  const stripped = target.replace(/<!--\s*notes?\s*:[\s\S]*?-->/i, '').replace(/<!--[\s\S]*?-->/g, '');
  const body = stripped.trim();
  const note = notes.trim();
  const rebuilt = note.length > 0 ? `${body}\n\n<!-- notes: ${note} -->` : body;
  // Slide 1 keeps the document's opening byte: no blank line is inserted above it.
  parts[index - 1] = index === 1 ? `${rebuilt}\n` : `\n${rebuilt}\n`;
  return frontmatter + parts.join('\n---\n');
}

/** `#slide-3` anchor for the present-mode deep link (CM-6). */
export function slideAnchor(index: number): string {
  return `#slide-${index}`;
}

export interface ExcalidrawElementLike {
  id: string;
  type: string;
  [key: string]: unknown;
}

export interface ExcalidrawScene {
  type: 'excalidraw';
  version?: number;
  elements: ExcalidrawElementLike[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
}

export const MAX_EXCALIDRAW_ELEMENTS = 5000;

export type ExcalidrawValidation =
  | { ok: true; scene: ExcalidrawScene }
  | { ok: false; message: string };

/** Parse and validate an Excalidraw scene stored as JSON text. */
export function validateExcalidraw(content: string): ExcalidrawValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, message: 'Excalidraw content must be valid JSON.' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, message: 'Excalidraw content must be a JSON object with an "elements" array.' };
  }
  const record = parsed as Record<string, unknown>;
  const elements = record.elements;
  if (!Array.isArray(elements)) {
    return { ok: false, message: 'Excalidraw content must include an "elements" array.' };
  }
  if (elements.length > MAX_EXCALIDRAW_ELEMENTS) {
    return {
      ok: false,
      message: `Excalidraw scene has ${elements.length} elements, exceeding the limit of ${MAX_EXCALIDRAW_ELEMENTS}.`,
    };
  }
  const seen = new Set<string>();
  const normalized: ExcalidrawElementLike[] = [];
  for (const [index, element] of elements.entries()) {
    if (typeof element !== 'object' || element === null) {
      return { ok: false, message: `Excalidraw element ${index} is not an object.` };
    }
    const candidate = element as Record<string, unknown>;
    if (typeof candidate.id !== 'string' || candidate.id.length === 0) {
      return { ok: false, message: `Excalidraw element ${index} is missing a string "id".` };
    }
    if (typeof candidate.type !== 'string' || candidate.type.length === 0) {
      return { ok: false, message: `Excalidraw element "${candidate.id}" is missing a string "type".` };
    }
    if (seen.has(candidate.id)) {
      return { ok: false, message: `Excalidraw element id "${candidate.id}" appears more than once.` };
    }
    seen.add(candidate.id);
    normalized.push(candidate as ExcalidrawElementLike);
  }
  return {
    ok: true,
    scene: {
      type: 'excalidraw',
      ...(typeof record.version === 'number' ? { version: record.version } : {}),
      elements: normalized,
      ...(typeof record.appState === 'object' && record.appState !== null
        ? { appState: record.appState as Record<string, unknown> }
        : {}),
      ...(typeof record.files === 'object' && record.files !== null
        ? { files: record.files as Record<string, unknown> }
        : {}),
    },
  };
}

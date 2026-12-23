/**
 * Content model (CM-2, CM-3).
 *
 * All artifact types are open-standard formats. Phase 1 shipped nine types; Phase 2 adds
 * Markdown slides (`application/vnd.curio.slides`) and Excalidraw boards
 * (`application/vnd.excalidraw+json`).
 */

export const MIME = {
  HTML: 'text/html',
  REACT: 'application/vnd.curio.react',
  MARKDOWN: 'text/markdown',
  SVG: 'image/svg+xml',
  MERMAID: 'application/vnd.curio.mermaid',
  CODE: 'application/vnd.curio.code',
  CSV: 'text/csv',
  JSON: 'application/json',
  PLAIN: 'text/plain',
  SLIDES: 'application/vnd.curio.slides',
  EXCALIDRAW: 'application/vnd.excalidraw+json',
  BOARD: 'application/vnd.curio.board+json',
} as const;

export type ArtifactMime = (typeof MIME)[keyof typeof MIME];

/** Phase 1 allowlist of publishable MIME types. */
export const PHASE1_MIME_TYPES: readonly ArtifactMime[] = [
  MIME.HTML,
  MIME.REACT,
  MIME.MARKDOWN,
  MIME.SVG,
  MIME.MERMAID,
  MIME.CODE,
  MIME.CSV,
  MIME.JSON,
  MIME.PLAIN,
];

/** Phase 2+ allowlist additions. */
export const PHASE2_MIME_TYPES: readonly ArtifactMime[] = [MIME.SLIDES, MIME.EXCALIDRAW, MIME.BOARD];

/** Every publishable MIME type in the current release. */
export const SUPPORTED_MIME_TYPES: readonly ArtifactMime[] = [...PHASE1_MIME_TYPES, ...PHASE2_MIME_TYPES];

/** MIME types that may be published as a multi-file bundle (CM-3). */
export const BUNDLE_MIME_TYPES: readonly ArtifactMime[] = [MIME.HTML, MIME.REACT];

/** Required entrypoint file names per bundle-capable MIME type (CM-3). */
export const BUNDLE_ENTRYPOINTS: Record<string, readonly string[]> = {
  [MIME.HTML]: ['index.html'],
  [MIME.REACT]: ['App.tsx', 'App.jsx', 'App.ts', 'App.js'],
};

/** Artifact types that render inside the sandboxed iframe (RD-1). */
export const SANDBOXED_MIME_TYPES: readonly ArtifactMime[] = [MIME.HTML, MIME.REACT];

/** Types that support direct human editing (ED-1, ED-2). */
export const DIRECT_EDIT_MIME_TYPES: readonly ArtifactMime[] = [
  MIME.MARKDOWN,
  MIME.CSV,
  MIME.SLIDES,
  MIME.EXCALIDRAW,
  MIME.BOARD,
];

/** Code languages accepted for `application/vnd.curio.code`. */
export const CODE_LANGUAGES = [
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'python',
  'go',
  'rust',
  'java',
  'kotlin',
  'swift',
  'ruby',
  'php',
  'c',
  'cpp',
  'csharp',
  'sql',
  'bash',
  'yaml',
  'toml',
  'xml',
  'html',
  'css',
  'diff',
  'text',
] as const;

export const FILE_EXTENSION_BY_MIME: Record<string, string> = {
  [MIME.HTML]: 'html',
  [MIME.REACT]: 'tsx',
  [MIME.MARKDOWN]: 'md',
  [MIME.SVG]: 'svg',
  [MIME.MERMAID]: 'mmd',
  [MIME.CODE]: 'txt',
  [MIME.CSV]: 'csv',
  [MIME.JSON]: 'json',
  [MIME.PLAIN]: 'txt',
  [MIME.SLIDES]: 'md',
  [MIME.EXCALIDRAW]: 'excalidraw',
  [MIME.BOARD]: 'json',
};

export function isPhase1Mime(value: string): value is ArtifactMime {
  return (PHASE1_MIME_TYPES as readonly string[]).includes(value);
}

/** Short MCP-friendly type names mapping to canonical artifact MIME types. */
export const SHORT_ARTIFACT_TYPES = {
  html: MIME.HTML,
  react: MIME.REACT,
  markdown: MIME.MARKDOWN,
  md: MIME.MARKDOWN,
  svg: MIME.SVG,
  mermaid: MIME.MERMAID,
  code: MIME.CODE,
  csv: MIME.CSV,
  json: MIME.JSON,
  text: MIME.PLAIN,
  plain: MIME.PLAIN,
  slides: MIME.SLIDES,
  excalidraw: MIME.EXCALIDRAW,
  board: MIME.BOARD,
} as const satisfies Record<string, ArtifactMime>;

export type ShortArtifactType = keyof typeof SHORT_ARTIFACT_TYPES;

/** Every accepted short type name, in map order. */
export const SHORT_ARTIFACT_TYPE_NAMES: readonly ShortArtifactType[] = Object.keys(
  SHORT_ARTIFACT_TYPES,
) as ShortArtifactType[];

/**
 * Resolve a short name or canonical MIME type to its canonical artifact type. Trims and
 * lower-cases the input and only consults own map properties, so prototype keys such as
 * `constructor` or `__proto__` never resolve.
 */
export function resolveArtifactType(value: string): ArtifactMime | undefined {
  const normalized = value.trim().toLowerCase();
  if (Object.hasOwn(SHORT_ARTIFACT_TYPES, normalized)) {
    return SHORT_ARTIFACT_TYPES[normalized as ShortArtifactType];
  }
  return (SUPPORTED_MIME_TYPES as readonly string[]).includes(normalized)
    ? (normalized as ArtifactMime)
    : undefined;
}

export function isSupportedMime(value: string): value is ArtifactMime {
  return (SUPPORTED_MIME_TYPES as readonly string[]).includes(value);
}

export function isBundleCapable(mime: string): boolean {
  return (BUNDLE_MIME_TYPES as readonly string[]).includes(mime);
}

export function isSandboxed(mime: string): boolean {
  return (SANDBOXED_MIME_TYPES as readonly string[]).includes(mime);
}

export function isDirectlyEditable(mime: string): boolean {
  return (DIRECT_EDIT_MIME_TYPES as readonly string[]).includes(mime);
}

export function extensionForMime(mime: string): string {
  return FILE_EXTENSION_BY_MIME[mime] ?? 'txt';
}

/** Kind of artifact used for UI copy and email templates. */
export function artifactKindLabel(mime: string): string {
  switch (mime) {
    case MIME.HTML:
      return 'HTML page';
    case MIME.REACT:
      return 'React app';
    case MIME.MARKDOWN:
      return 'Markdown document';
    case MIME.SVG:
      return 'SVG image';
    case MIME.MERMAID:
      return 'Mermaid diagram';
    case MIME.CODE:
      return 'Code snippet';
    case MIME.CSV:
      return 'CSV table';
    case MIME.JSON:
      return 'JSON document';
    case MIME.SLIDES:
      return 'Slide deck';
    case MIME.EXCALIDRAW:
      return 'Excalidraw board';
    case MIME.BOARD:
      return 'Task board';
    default:
      return 'Text document';
  }
}

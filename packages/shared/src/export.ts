/**
 * Export contracts shared by the server and the sandboxed export worker (EX-2, EX-3).
 *
 * Formula-injection neutralization and CSV parsing live here so the worker, the API, and
 * the tests all agree on the exact rules.
 */

/** `raw` and `html` never reach the worker: `raw` downloads the source, `html` is built on the server. */
export const EXPORT_FORMATS = ['pdf', 'html', 'docx', 'pptx', 'xlsx', 'png', 'zip', 'raw'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_MIME_TYPES: Record<Exclude<ExportFormat, 'raw'>, string> = {
  pdf: 'application/pdf',
  html: 'text/html; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  png: 'image/png',
  zip: 'application/zip',
};

/** Upper bound on a rendered DOM snapshot, whether it arrives over the bridge or in a REST body. */
export const MAX_RENDERED_HTML_BYTES = 16 * 1024 * 1024;

export const PDF_LAYOUTS = ['auto', 'continuous', 'paginated'] as const;
export type PdfLayout = (typeof PDF_LAYOUTS)[number];

export const PDF_PAGE_SIZES = ['A4', 'Letter'] as const;
export type PdfPageSize = (typeof PDF_PAGE_SIZES)[number];

export const PDF_ORIENTATIONS = ['portrait', 'landscape'] as const;
export type PdfOrientation = (typeof PDF_ORIENTATIONS)[number];

export const PDF_MEDIA_MODES = ['auto', 'screen', 'print'] as const;
export type PdfMediaMode = (typeof PDF_MEDIA_MODES)[number];

/**
 * Visual-fidelity PDF options. With `auto`, React and HTML snapshots render with screen media
 * on a continuous desktop-width page; Markdown, slides and code keep A4 print pagination.
 */
export interface PdfExportOptions {
  layout?: PdfLayout;
  page_size?: PdfPageSize;
  orientation?: PdfOrientation;
  media?: PdfMediaMode;
}

/**
 * Bare specifiers artifacts import, mapped to the vendored files the server inlines into
 * standalone HTML exports. Keep in sync with `LIBS` in `scripts/build-vendor.ts` and the
 * `importmap` in `apps/server/vendor/manifest.json`.
 */
export const VENDOR_IMPORT_MAP: Record<string, string> = {
  react: '/vendor/react-stack.js',
  'react-dom': '/vendor/react-stack.js',
  'react-dom/client': '/vendor/react-stack.js',
  'react/jsx-runtime': '/vendor/react-stack.js',
  'react/jsx-dev-runtime': '/vendor/react-stack.js',
  'lucide-react': '/vendor/lucide-react.js',
  recharts: '/vendor/recharts.js',
  'chart.js': '/vendor/chart.js.js',
  d3: '/vendor/d3.js',
  mermaid: '/vendor/mermaid.js',
  katex: '/vendor/katex.js',
  'highlight.js': '/vendor/highlight.js.js',
  'highlight.js/lib/common': '/vendor/highlight.js.js',
  '@curio/ui': '/vendor/curio-ui.js',
  '@tanstack/react-table': '/vendor/tanstack-react-table.js',
  marked: '/vendor/marked.js',
  dompurify: '/vendor/dompurify.js',
  '@xyflow/react': '/vendor/xyflow-react.js',
  reactflow: '/vendor/xyflow-react.js',
  '@xyflow/react/dist/style.css': '/vendor/noop-css.js',
  'reactflow/dist/style.css': '/vendor/noop-css.js',
  clsx: '/vendor/clsx.js',
  'tailwind-merge': '/vendor/tailwind-merge.js',
  'date-fns': '/vendor/date-fns.js',
  papaparse: '/vendor/papaparse.js',
  'motion/react': '/vendor/motion-react.js',
  motion: '/vendor/motion-react.js',
  'framer-motion': '/vendor/motion-react.js',
};

/** An uploaded artifact asset inlined into PDF, PNG and standalone HTML exports. */
export interface ExportAssetPayload {
  mime: string;
  data_base64: string;
}

/** One artifact version handed to the worker for conversion. */
export interface ExportArtifactPayload {
  slug: string;
  title: string;
  type: string;
  version: number;
  language: string | null;
  content: string | null;
  files: Record<string, string> | null;
  /** Static, script-stripped DOM snapshot captured from the sandboxed viewer (EX-2). */
  rendered_html?: string | null;
  /** Clean uploaded assets keyed by artifact-relative path. Assets with any other scan state are excluded. */
  assets?: Record<string, ExportAssetPayload> | null;
}

export interface ExportJob {
  job_id: string;
  format: Exclude<ExportFormat, 'raw' | 'html'>;
  /** Single artifact (pdf/docx/pptx/xlsx/png/zip) or many for a bulk zip. */
  artifacts: ExportArtifactPayload[];
  options?: { bulk?: boolean; pdf?: PdfExportOptions };
}

/** Error codes the export worker reports in `ExportResultMessage.error` (PERF-1, PERF-2, REST-1). */
export const EXPORT_ERROR_CODES = [
  'unsupported',
  'export_timeout',
  'renderer_crashed',
  'renderer_failed',
  'export_failed',
  'invalid_job',
] as const;
export type ExportErrorCode = (typeof EXPORT_ERROR_CODES)[number];

export type ExportResultMessage =
  | { ok: true; job_id: string; filename: string; mime: string; data_base64: string }
  | {
      ok: false;
      job_id: string;
      /** One of `EXPORT_ERROR_CODES`; kept as `string` for forward compatibility. */
      error: string;
      message: string;
      /**
       * Structured, content-free context: `limit_ms`/`observed_ms` for timeouts, `reason` plus
       * `memory_limit_mb` for renderer crashes, and `reason` for Chromium print/render failures.
       */
      details?: Record<string, unknown>;
    };

/**
 * EX-2 formula-injection neutralization: prefix cells that begin with `=`, `+`, `-`, `@`,
 * a tab, a carriage return, or a newline with a single quote so spreadsheets treat them as text.
 */
export function neutralizeSpreadsheetValue(value: string): string {
  return /^[=+\-@\t\r\n]/.test(value) ? `'${value}` : value;
}

/** Minimal RFC 4180 CSV parser (quoted cells, escaped quotes, CRLF/LF). */
export function parseCsvRows(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const text = input.replace(/^\uFEFF/, '');
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] as string;
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += character;
      }
      continue;
    }
    if (character === '"') {
      quoted = true;
    } else if (character === ',') {
      row.push(cell);
      cell = '';
    } else if (character === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (character !== '\r') {
      cell += character;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((value) => value.length > 1 || (value[0] ?? '').length > 0);
}

/** Strict export path builder: fixed, relative, slash-separated, no traversal (EX-2). */
export function safeExportPath(parts: string[]): string {
  const cleaned = parts
    .flatMap((part) => part.split('/'))
    .map((part) => part.trim())
    .map((part) => part.replace(/[^\w .@+~()-]+/g, '_').replace(/^\.+/, ''))
    // Drop empty segments after cleaning so `../x` and `/x` both become `x`.
    .filter((part) => part.length > 0);
  if (cleaned.length === 0) return 'artifact';
  return cleaned.join('/');
}

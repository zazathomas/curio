/**
 * Export contracts shared by the server and the sandboxed export worker (EX-2, EX-3).
 *
 * Formula-injection neutralization and CSV parsing live here so the worker, the API, and
 * the tests all agree on the exact rules.
 */

export const EXPORT_FORMATS = ['pdf', 'docx', 'pptx', 'xlsx', 'png', 'zip', 'raw'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_MIME_TYPES: Record<Exclude<ExportFormat, 'raw'>, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  png: 'image/png',
  zip: 'application/zip',
};

/** One artifact version handed to the worker for conversion. */
export interface ExportArtifactPayload {
  slug: string;
  title: string;
  type: string;
  version: number;
  language: string | null;
  content: string | null;
  files: Record<string, string> | null;
}

export interface ExportJob {
  job_id: string;
  format: Exclude<ExportFormat, 'raw'>;
  /** Single artifact (pdf/docx/pptx/xlsx/png/zip) or many for a bulk zip. */
  artifacts: ExportArtifactPayload[];
  options?: { bulk?: boolean };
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

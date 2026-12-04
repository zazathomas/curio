/**
 * Payload, path, and text-encoding validation (CM-4, CM-5, bundle traversal rules).
 *
 * Every rejection is actionable (AI-7): it names the limit/observed size, the offending
 * path segment, or the exact line/column of an invalid character.
 */

import { BUNDLE_ENTRYPOINTS, isBundleCapable } from './mime.js';

export interface ValidationIssue {
  ok: false;
  code:
    | 'path_invalid'
    | 'encoding_invalid'
    | 'size_exceeded'
    | 'bundle_invalid'
    | 'content_missing'
    | 'language_invalid'
    | 'capability_blocked';
  message: string;
  line?: number;
  column?: number;
  limit?: number;
  observed?: number;
  path?: string;
}

export type ValidationResult = { ok: true } | ValidationIssue;

const DRIVE_LETTER = /^[a-zA-Z]:[\\/]/;
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const NETWORK_PATH = /^\/\//;
const SEGMENT_OK = /^[A-Za-z0-9._@+~-]+$/;

/**
 * Validate a bundle file path (CM-3, AGENTS.md "Bundle Path Traversal").
 * Rejects empty paths, absolute paths, traversal, backslashes, null bytes, Windows
 * drive letters, URL schemes, and network host prefixes.
 */
export function validateBundlePath(input: string): ValidationResult {
  const path = input;
  const fail = (message: string): ValidationIssue => ({
    ok: false,
    code: 'path_invalid',
    message,
    path: input,
  });

  if (typeof path !== 'string' || path.length === 0) return fail('Bundle file path must not be empty.');
  if (path.length > 512) return fail(`Bundle file path exceeds 512 characters (observed ${path.length}).`);
  if (path.includes('\0')) return fail('Bundle file path must not contain null bytes.');
  if (path.includes('\\')) return fail('Bundle file path must use forward slashes, not backslashes.');
  if (path.startsWith('/')) return fail('Bundle file path must be relative; leading "/" is not allowed.');
  if (NETWORK_PATH.test(path)) return fail('Bundle file path must not reference a network host ("//host/...").');
  if (DRIVE_LETTER.test(path)) return fail('Bundle file path must not contain a Windows drive letter.');
  if (URL_SCHEME.test(path)) return fail('Bundle file path must not contain a URL scheme.');

  const segments = path.split('/');
  for (const segment of segments) {
    if (segment === '') return fail('Bundle file path must not contain empty path segments ("//").');
    if (segment === '.' || segment === '..') {
      return fail('Bundle file path must not contain "." or ".." segments.');
    }
    if (!SEGMENT_OK.test(segment)) {
      return fail(
        `Bundle file path segment "${segment}" contains unsupported characters (allowed: letters, digits, ".", "_", "-", "@", "+", "~").`,
      );
    }
  }
  return { ok: true };
}

/** Validate every path in a bundle and its required entrypoint. */
export function validateBundle(
  mime: string,
  files: Record<string, string>,
  limits: { maxFiles: number },
): ValidationResult {
  const keys = Object.keys(files);
  if (keys.length === 0) {
    return { ok: false, code: 'bundle_invalid', message: 'Bundle must contain at least one file.' };
  }
  if (keys.length > limits.maxFiles) {
    return {
      ok: false,
      code: 'bundle_invalid',
      message: `Bundle contains ${keys.length} files, which exceeds MAX_BUNDLE_FILES of ${limits.maxFiles}.`,
      limit: limits.maxFiles,
      observed: keys.length,
    };
  }
  for (const key of keys) {
    const res = validateBundlePath(key);
    if (!res.ok) return res;
    const value = files[key];
    if (typeof value !== 'string') {
      return {
        ok: false,
        code: 'bundle_invalid',
        message: `Bundle file "${key}" must be a string.`,
        path: key,
      };
    }
  }
  if (!isBundleCapable(mime)) {
    return {
      ok: false,
      code: 'bundle_invalid',
      message: `Artifact type "${mime}" does not support multi-file bundles; use content instead.`,
    };
  }
  const entrypoints = BUNDLE_ENTRYPOINTS[mime] ?? [];
  if (!entrypoints.some((entry) => Object.prototype.hasOwnProperty.call(files, entry))) {
    return {
      ok: false,
      code: 'bundle_invalid',
      message: `Bundle is missing its entrypoint file (expected one of: ${entrypoints.join(', ')}).`,
    };
  }
  return { ok: true };
}

const decoderUtf8Fatal = new TextDecoder('utf-8', { fatal: true });
const decoderUtf16 = new TextDecoder('utf-16le');

function lineColAt(text: string, index: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === '\n') {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

/** Locate the first byte index that breaks UTF-8 well-formedness. */
function findInvalidUtf8Index(bytes: Uint8Array): number {
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i] as number;
    let need: number;
    let min = 0x80;
    let max = 0xbf;
    if (b0 < 0x80) {
      i += 1;
      continue;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      need = 1;
    } else if (b0 === 0xe0) {
      need = 2;
      min = 0xa0;
    } else if (b0 >= 0xe1 && b0 <= 0xec) {
      need = 2;
    } else if (b0 === 0xed) {
      need = 2;
      max = 0x9f;
    } else if (b0 >= 0xee && b0 <= 0xef) {
      need = 2;
    } else if (b0 === 0xf0) {
      need = 3;
      min = 0x90;
    } else if (b0 >= 0xf1 && b0 <= 0xf3) {
      need = 3;
    } else if (b0 === 0xf4) {
      need = 3;
      max = 0x8f;
    } else {
      return i;
    }
    if (i + need >= bytes.length) return i;
    const b1 = bytes[i + 1] as number;
    if (b1 < min || b1 > max) return i;
    for (let k = 2; k <= need; k++) {
      const bk = bytes[i + k] as number;
      if (bk < 0x80 || bk > 0xbf) return i;
    }
    i += need + 1;
  }
  return 0;
}

/**
 * Validate text encoding (CM-5): valid UTF-8, or BOM-marked UTF-16LE. U+FFFD
 * replacement characters are rejected and reported with line/column.
 */
export function validateTextEncoding(bytes: Uint8Array): { ok: true; text: string } | ValidationIssue {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const text = decoderUtf16.decode(bytes.subarray(2));
    const replacement = text.indexOf('\uFFFD');
    if (replacement !== -1) {
      const { line, column } = lineColAt(text, replacement);
      return {
        ok: false,
        code: 'encoding_invalid',
        message: `UTF-16LE content contains an invalid character (U+FFFD) at line ${line}, column ${column}.`,
        line,
        column,
      };
    }
    return { ok: true, text };
  }

  let text: string;
  try {
    text = decoderUtf8Fatal.decode(bytes);
  } catch {
    const index = findInvalidUtf8Index(bytes);
    const lossy = new TextDecoder('utf-8').decode(bytes.subarray(0, index));
    const { line, column } = lineColAt(lossy, lossy.length);
    return {
      ok: false,
      code: 'encoding_invalid',
      message: `Content is not valid UTF-8: invalid byte sequence at line ${line}, column ${column}.`,
      line,
      column,
    };
  }
  const replacement = text.indexOf('\uFFFD');
  if (replacement !== -1) {
    const { line, column } = lineColAt(text, replacement);
    return {
      ok: false,
      code: 'encoding_invalid',
      message: `Content contains an invalid character (U+FFFD) at line ${line}, column ${column}.`,
      line,
      column,
    };
  }
  const nul = text.indexOf('\0');
  if (nul !== -1) {
    const { line, column } = lineColAt(text, nul);
    return {
      ok: false,
      code: 'encoding_invalid',
      message: `Content contains a NUL byte (U+0000) at line ${line}, column ${column}.`,
      line,
      column,
    };
  }
  return { ok: true, text };
}

/** Size-cap check naming both the configured limit and the observed byte size (CM-4, AI-7). */
export function validatePayloadSize(
  bytes: number,
  limit: number,
  label = 'Content',
): ValidationResult {
  if (bytes > limit) {
    return {
      ok: false,
      code: 'size_exceeded',
      message: `${label} is ${bytes} bytes, exceeding the configured limit of ${limit} bytes (${(
        limit / (1024 * 1024)
      ).toFixed(1)} MiB). Reduce the payload ${
        bytes > limit ? `by at least ${bytes - limit} bytes` : ''
      }.`.trim(),
      limit,
      observed: bytes,
    };
  }
  return { ok: true };
}

/** Byte size of a UTF-8 string. */
export function utf8ByteSize(text: string): number {
  return new TextEncoder().encode(text).length;
}

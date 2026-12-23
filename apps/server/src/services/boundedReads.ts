/**
 * Bounded, version-pinned read projections for MCP (Phase 2).
 *
 * The route still loads the artifact through `ArtifactService.get`, so authorization,
 * version selection (including the anonymous current-version pin) and non-enumeration are
 * decided exactly once, by the same code path as a full read. Everything in this file is a
 * pure projection over that already-authorized view:
 *
 *  - `manifest` lists bundle files with size, line count and SHA-256 but no content;
 *  - `file` reads exactly one bundle file (paths go through `validateBundlePath`);
 *  - `line_start`/`line_end` read a bounded line window of one file or single content;
 *  - `search` returns bounded matching lines instead of the whole source;
 *  - every response carries a hard byte/line/match bound and a version-pinned
 *    continuation cursor, so a client can page a large file without ever transferring it
 *    whole.
 *
 * User-authored source, paths and matching lines are returned as untrusted data: the text
 * representation wraps them in `<untrusted_artifact_*>` fences (with a nonce only when the
 * content itself contains the fence marker), and the structured representation carries
 * `untrusted: true` plus a machine-readable `read.fence` marker.
 */

import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { validateBundlePath } from '@curio/shared';
import type { Actor } from '../context.js';
import type { ArtifactService, ArtifactView, VersionView } from './artifacts.js';
import { ServiceError, invalidRequest } from './errors.js';

/** Hard bound on source bytes returned by one bounded read. */
export const MAX_BOUNDED_READ_BYTES = 64 * 1024;
/** Hard bound on lines returned by one bounded read. */
export const MAX_BOUNDED_READ_LINES = 2000;
/** Hard bound on search matches returned by one bounded read. */
export const MAX_SEARCH_MATCHES = 50;
/** Longest accepted search query, in characters. */
export const MAX_SEARCH_QUERY_CHARS = 256;
/** A single matching line is clipped to this many UTF-8 bytes. */
export const MAX_SEARCH_LINE_BYTES = 320;
/** A manifest never lists more entries than a bundle may contain. */
export const MAX_MANIFEST_FILES = 200;
/**
 * Upper bound on the serialized JSON-RPC envelope carrying both representations (text fence
 * plus structured content) for one bounded page, including the 2026-07-28 `resultType` and
 * `_meta` serverInfo fields on the modern wire. Used by regression tests.
 */
export const MAX_BOUNDED_RESPONSE_BYTES = 256 * 1024;
// Base64url of a 512-character ASCII path plus version, range, flags and query digest.
export const MAX_READ_CURSOR_CHARS = 1024;

export const BOUNDED_READ_LIMITS = {
  max_bytes: MAX_BOUNDED_READ_BYTES,
  max_lines: MAX_BOUNDED_READ_LINES,
  max_matches: MAX_SEARCH_MATCHES,
  max_search_query_chars: MAX_SEARCH_QUERY_CHARS,
  manifest_max_files: MAX_MANIFEST_FILES,
} as const;

export interface BoundedReadParams {
  manifest?: boolean | undefined;
  file?: string | undefined;
  lineStart?: number | undefined;
  lineEnd?: number | undefined;
  search?: string | undefined;
  cursor?: string | undefined;
}

export type BoundedReadMode = 'manifest' | 'file' | 'line_range' | 'search';

export interface FileManifestEntry {
  path: string;
  bytes: number;
  lines: number;
  sha256: string;
}

export interface SearchMatch {
  file: string | null;
  line: number;
  column: number;
  text: string;
  line_truncated: boolean;
}

export interface BoundedReadFence {
  kind: 'artifact_manifest' | 'artifact_search' | 'artifact_source';
  nonce: string | null;
}

export interface BoundedReadProjection {
  mode: BoundedReadMode;
  version: number;
  /** `single` for `content` artifacts, `bundle` for multi-file artifacts. */
  bundle: boolean;
  /** Selected bundle file, or null for single-file content. */
  file: string | null;
  content_sha256: string;
  byte_size: number;
  line_start: number | null;
  line_end: number | null;
  total_lines: number | null;
  source: string | null;
  manifest: FileManifestEntry[] | null;
  /** Manifest summary for single-file artifacts (bundle manifests use `manifest`). */
  content: { bytes: number; lines: number; sha256: string } | null;
  matches: SearchMatch[] | null;
  match_limit: number | null;
  truncated: boolean;
  next_cursor: string | null;
  fence: BoundedReadFence;
  limits: typeof BOUNDED_READ_LIMITS;
  /** Fenced text representation; never contains more data than the structured fields. */
  text: string;
}

/** True when the caller opted into any bounded-read argument. */
export function hasBoundedRead(params: BoundedReadParams): boolean {
  return (
    params.manifest === true ||
    params.file !== undefined ||
    params.lineStart !== undefined ||
    params.lineEnd !== undefined ||
    params.search !== undefined ||
    params.cursor !== undefined
  );
}

/* ---------------------------------------------------------------------------------------------- */
/* Cursor                                                                                          */
/* ---------------------------------------------------------------------------------------------- */

export interface ReadCursorState {
  version: number;
  mode: 'range' | 'search' | 'manifest';
  end?: number | undefined;
  scoped?: boolean | undefined;
  file: string | null;
  line: number;
  char: number;
  /** The next page must be separated from the previous one by a newline. */
  newline: boolean;
  query: string | null;
}

function invalidCursor(message: string): ServiceError {
  return new ServiceError(400, 'invalid_cursor', message, {
    hint: 'Pass "next_cursor" from a previous bounded read unchanged, or omit "cursor" to start over.',
  });
}

function encodeReadCursor(state: ReadCursorState): string {
  const payload = {
    schema: 1,
    end: state.end,
    scoped: state.scoped,
    v: state.version,
    m: state.mode,
    f: state.file,
    l: state.line,
    c: state.char,
    n: state.newline ? 1 : 0,
    q: state.query,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

// Accept pre-schema range/search cursors until old clients finish paging.
const cursorSchema = z.object({
  schema: z.literal(1).optional(),
  v: z.number().int().positive().safe(),
  m: z.enum(['range', 'search', 'manifest']),
  f: z.string().max(512).refine((file) => validateBundlePath(file).ok).nullable(),
  l: z.number().int().positive().safe(),
  c: z.number().int().nonnegative().safe(),
  n: z.union([z.literal(0), z.literal(1)]),
  q: z.string().regex(/^[a-f0-9]{16}$/).nullable(),
  end: z.number().int().positive().safe().optional(),
  scoped: z.boolean().optional(),
}).strict();

/** Parse and validate a continuation cursor (exported so the route can pin the version). */
export function parseReadCursor(raw: string): ReadCursorState {
  if (raw.length > MAX_READ_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw invalidCursor('The cursor is not a base64url value issued by Curio.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor('The cursor is not valid JSON produced by Curio.');
  }
  const result = cursorSchema.safeParse(parsed);
  if (!result.success) throw invalidCursor('Invalid cursor fields or unsupported cursor version.');
  const { v, m, f, l, c, n, q, end, scoped } = result.data;
  return { version: v, mode: m, file: f, line: l, char: c, newline: n === 1, query: q, end, scoped };
}

/* ---------------------------------------------------------------------------------------------- */
/* Small helpers                                                                                   */
/* ---------------------------------------------------------------------------------------------- */

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function lineCount(text: string): number {
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1;
  }
  return lines;
}

/**
 * Clip `text` to at most `maxBytes` UTF-8 bytes without splitting a code point. A trailing
 * high surrogate is dropped too, so the prefix is always a valid JS string and a valid
 * UTF-8 sequence.
 */
function truncateUtf8Prefix(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  // Never leave half of a surrogate pair at the cut boundary.
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return { text: text.slice(0, lo), truncated: true };
}

/** 1-based column counted in code points, so an astral character is one column. */
function codePointColumn(text: string, index: number): number {
  return [...text.slice(0, index)].length + 1;
}

function escapedJson(payload: unknown): string {
  return JSON.stringify(payload).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

/**
 * JSON data (manifest entries, search hits) travels as escaped JSON inside a plain fence:
 * `<` and `>` can only occur in JSON strings, so no value can close the fence early.
 */
function fencedJson(kind: string, payload: unknown): { text: string; nonce: string | null } {
  return { text: `<untrusted_${kind}>\n${escapedJson(payload)}\n</untrusted_${kind}>`, nonce: null };
}

/**
 * Raw source must stay byte-for-byte readable (escaping every `<` would make HTML/JSX
 * useless for editing), so the fence only falls back to a random nonce when the content
 * itself contains a fence marker. Without knowing the nonce, user content cannot close it.
 */
function fencedSource(body: string): { text: string; nonce: string | null } {
  const open = '<untrusted_artifact_source>';
  const close = '</untrusted_artifact_source>';
  if (!body.includes(open) && !body.includes(close)) {
    return { text: `${open}\n${body}\n${close}`, nonce: null };
  }
  let nonce = randomBytes(12).toString('hex');
  while (body.includes(nonce)) nonce = randomBytes(12).toString('hex');
  return {
    text: `<untrusted_artifact_source nonce="${nonce}">\n${body}\n</untrusted_artifact_source nonce="${nonce}">`,
    nonce,
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* Projections                                                                                     */
/* ---------------------------------------------------------------------------------------------- */

interface RangeCursor {
  line: number;
  char: number;
  newline: boolean;
}

interface RangeProjection {
  source: string;
  lineStart: number;
  lineEnd: number;
  totalLines: number;
  cursor: RangeCursor | null;
}

/**
 * Extract a contiguous substring of `text` starting at (startLine, charOffset), bounded by
 * MAX_BOUNDED_READ_BYTES and the requested last line. `leadingNewline` is set by a cursor
 * whose previous page ended exactly at a line boundary: it re-inserts the separator so
 * concatenating page sources reproduces the original file byte for byte.
 */
function projectRange(
  text: string,
  startLine: number,
  charOffset: number,
  leadingNewline: boolean,
  requestedLineEnd: number | undefined,
  byteLimit: number,
): RangeProjection {
  const lines = text.split('\n');
  const totalLines = lines.length;
  if (startLine > totalLines) {
    throw new ServiceError(
      400,
      'invalid_request',
      `line_start ${startLine} is past the end of this source (${totalLines} lines).`,
      { line_start: startLine, total_lines: totalLines },
    );
  }
  let end = requestedLineEnd === undefined ? totalLines : Math.min(requestedLineEnd, totalLines);
  if (requestedLineEnd !== undefined) {
    if (end < startLine) {
      throw new ServiceError(
        400,
        'invalid_request',
        `line_end (${requestedLineEnd}) is before line_start (${startLine}).`,
        { line_start: startLine, line_end: requestedLineEnd },
      );
    }
    const requestedLines = end - startLine + 1;
    if (requestedLines > MAX_BOUNDED_READ_LINES) {
      throw new ServiceError(
        400,
        'invalid_request',
        `Requested ${requestedLines} lines, which exceeds MAX_BOUNDED_READ_LINES of ${MAX_BOUNDED_READ_LINES}. Narrow line_start/line_end or omit line_end to page with the cursor.`,
        { limit: MAX_BOUNDED_READ_LINES, observed: requestedLines },
      );
    }
  } else {
    // No explicit end: page through the file MAX_BOUNDED_READ_LINES at a time.
    end = Math.min(totalLines, startLine + MAX_BOUNDED_READ_LINES - 1);
  }

  const first = lines[startLine - 1]!;
  if (charOffset > first.length || /[\uDC00-\uDFFF]/.test(first.charAt(charOffset))) {
    throw invalidCursor('The offset is not a character boundary in this source.');
  }
  let out = '';
  let usedBytes = 0;
  let hasContent = false;
  let pendingNewline = leadingNewline;
  let line = startLine;
  let offset = charOffset;
  let lastLine = startLine - 1;

  while (line <= end) {
    const value = lines[line - 1] ?? '';
    const segment = offset === 0 ? value : value.slice(offset);
    const prefixBytes = pendingNewline ? 1 : 0;
    const remaining = byteLimit - usedBytes - prefixBytes;
    const segmentBytes = Buffer.byteLength(segment, 'utf8');
    if (segmentBytes <= remaining) {
      if (pendingNewline) out += '\n';
      out += segment;
      usedBytes += prefixBytes + segmentBytes;
      hasContent = true;
      lastLine = line;
      pendingNewline = true;
      offset = 0;
      line += 1;
      continue;
    }
    if (remaining > 0 && segment.length > 0) {
      const cut = truncateUtf8Prefix(segment, remaining);
      if (cut.text.length > 0) {
        if (pendingNewline) out += '\n';
        out += cut.text;
        lastLine = line;
        return {
          source: out,
          lineStart: startLine,
          lineEnd: lastLine,
          totalLines,
          cursor: { line, char: offset + cut.text.length, newline: false },
        };
      }
    }
    // Not even one code point fits in this page. Stop before this line and let the cursor
    // carry the separator flag so the next page can reproduce the original bytes.
    return {
      source: out,
      lineStart: startLine,
      lineEnd: hasContent ? lastLine : startLine - 1,
      totalLines,
      cursor: { line, char: offset, newline: pendingNewline },
    };
  }

  // The page ended at the line-count cap rather than the byte cap: continue at the next line.
  if (requestedLineEnd === undefined && end < totalLines) {
    return {
      source: out,
      lineStart: startLine,
      lineEnd: lastLine,
      totalLines,
      cursor: { line: end + 1, char: 0, newline: hasContent },
    };
  }

  return { source: out, lineStart: startLine, lineEnd: lastLine, totalLines, cursor: null };
}

function manifestProjection(version: VersionView, start: number, count: number): {
  manifest: FileManifestEntry[] | null;
  content: { bytes: number; lines: number; sha256: string } | null;
  truncated: boolean;
} {
  if (version.files) {
    const paths = Object.keys(version.files).sort();
    const files = paths.slice(start, start + count).map((path) => {
      const value = version.files?.[path] ?? '';
      return {
        path,
        bytes: Buffer.byteLength(value, 'utf8'),
        lines: lineCount(value),
        sha256: sha256(value),
      };
    });
    return { manifest: files, content: null, truncated: paths.length > start + count };
  }
  const value = version.content ?? '';
  return {
    manifest: null,
    content: { bytes: Buffer.byteLength(value, 'utf8'), lines: lineCount(value), sha256: sha256(value) },
    truncated: false,
  };
}

function validateFileArgument(file: string): void {
  const check = validateBundlePath(file);
  if (!check.ok) {
    throw new ServiceError(400, 'invalid_request', check.message, { path: file, reason: check.code });
  }
}

function bundleFileText(version: VersionView, file: string | undefined): { file: string | null; text: string } {
  if (version.files) {
    if (file === undefined) {
      const available = Object.keys(version.files).sort();
      throw new ServiceError(
        400,
        'invalid_request',
        `This artifact is a multi-file bundle (${available.length} files). Pass "file" to read one file or "manifest": true to list them.`,
        { bundle: true, available_files: available },
      );
    }
    const available = Object.keys(version.files).sort();
    if (!Object.hasOwn(version.files, file)) {
      throw new ServiceError(
        400,
        'invalid_request',
        `"${file}" is not a file in this bundle. Files: ${available.join(', ') || 'none'}.`,
        { available_files: available },
      );
    }
    return { file, text: version.files[file] ?? '' };
  }
  if (file !== undefined) {
    throw new ServiceError(
      400,
      'invalid_request',
      'This artifact has single-file content; omit "file" and use line_start/line_end instead.',
      { bundle: false },
    );
  }
  return { file: null, text: version.content ?? '' };
}

function searchBlocks(
  version: VersionView,
  file: string | undefined,
): { file: string | null; text: string }[] {
  if (version.files) {
    const keys = Object.keys(version.files).sort();
    if (file !== undefined) {
      if (!Object.hasOwn(version.files, file)) {
        throw new ServiceError(
          400,
          'invalid_request',
          `"${file}" is not a file in this bundle. Files: ${keys.join(', ') || 'none'}.`,
          { available_files: keys },
        );
      }
      return [{ file, text: version.files[file] ?? '' }];
    }
    return keys.map((key) => ({ file: key, text: version.files?.[key] ?? '' }));
  }
  return [{ file: null, text: version.content ?? '' }];
}

function projectSearch(
  version: VersionView,
  query: string,
  file: string | undefined,
  cursor: ReadCursorState | null,
  matchLimit: number,
): {
  matches: SearchMatch[];
  truncated: boolean;
  next: ReadCursorState | null;
} {
  const queryHash = sha256(query).slice(0, 16);
  if (cursor && cursor.query !== queryHash) {
    throw new ServiceError(
      409,
      'read_cursor_conflict',
      'This cursor belongs to a different search query. Pass the same "search" query or start without a cursor.',
      { cursor_query: 'redacted' },
    );
  }
  if (cursor && file !== undefined && cursor.file !== file) {
    throw new ServiceError(
      409,
      'read_cursor_conflict',
      `This cursor resumes "${cursor.file ?? 'single content'}", not "${file}".`,
      { cursor_file: cursor.file, file },
    );
  }
  const blocks = searchBlocks(version, file);
  let blockIndex = 0;
  let line = 1;
  if (cursor) {
    const found = blocks.findIndex((block) => block.file === cursor.file);
    if (found === -1) {
      throw new ServiceError(
        409,
        'read_cursor_conflict',
        'This cursor points at a file that is no longer part of the searched source.',
        { cursor_file: cursor.file },
      );
    }
    blockIndex = found;
    line = cursor.line;
  }

  const matches: SearchMatch[] = [];
  let bytes = 0;
  let next: ReadCursorState | null = null;
  let truncated = false;

  outer: for (let index = blockIndex; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    const lines = block.text.split('\n');
    const from = index === blockIndex ? line : 1;
    for (let current = from; current <= lines.length; current += 1) {
      const value = lines[current - 1] ?? '';
      const hit = value.indexOf(query);
      if (hit === -1) continue;
      if (matches.length >= matchLimit || bytes >= MAX_BOUNDED_READ_BYTES) {
        next = {
          version: version.version,
          mode: 'search',
          file: block.file,
          line: current,
          char: 0,
          newline: false,
          query: queryHash,
          scoped: file !== undefined,
        };
        truncated = true;
        break outer;
      }
      const snippet = truncateUtf8Prefix(value, MAX_SEARCH_LINE_BYTES);
      bytes += Buffer.byteLength(snippet.text, 'utf8');
      matches.push({
        file: block.file,
        line: current,
        column: codePointColumn(value, hit),
        text: snippet.text,
        line_truncated: snippet.truncated,
      });
    }
  }

  return { matches, truncated, next: truncated ? next : null };
}

/** Project an authorized artifact view into a bounded read result. Pure; no I/O. */
export function projectBoundedRead(view: ArtifactView, params: BoundedReadParams, divisor = 1): BoundedReadProjection {
  const version = view.version;
  if (!version) throw new ServiceError(404, 'not_found', 'Artifact version not found.');
  const cursor = params.cursor ? parseReadCursor(params.cursor) : null;
  if (cursor && cursor.version !== version.version) {
    throw new ServiceError(
      409,
      'read_cursor_conflict',
      `This cursor was issued for version ${cursor.version}, but version ${version.version} was requested. Pass "version": ${cursor.version}, or re-read the artifact without a cursor.`,
      { version: version.version, cursor_version: cursor.version },
    );
  }
  if (cursor && (params.lineStart !== undefined || params.lineEnd !== undefined)) {
    throw invalidRequest('A continuation cursor already carries the line position; omit line_start/line_end.');
  }
  const manifest = params.manifest === true || cursor?.mode === 'manifest';
  if (manifest && cursor && cursor.mode !== 'manifest') {
    throw invalidRequest('A manifest requires a manifest cursor.');
  }
  if (manifest && params.search !== undefined) {
    throw invalidRequest('Pass either "manifest" or "search", not both.');
  }
  if (manifest && (params.file !== undefined || params.lineStart !== undefined || params.lineEnd !== undefined)) {
    throw invalidRequest('A manifest read lists every file; omit "file", "line_start", and "line_end".');
  }
  if (params.search !== undefined && (params.lineStart !== undefined || params.lineEnd !== undefined)) {
    throw invalidRequest('Search returns matching lines; omit "line_start" and "line_end".');
  }
  if (
    params.lineStart !== undefined &&
    params.lineEnd !== undefined &&
    params.lineEnd < params.lineStart
  ) {
    throw invalidRequest(
      `line_end (${params.lineEnd}) must be greater than or equal to line_start (${params.lineStart}).`,
      { line_start: params.lineStart, line_end: params.lineEnd },
    );
  }
  if (params.file !== undefined) validateFileArgument(params.file);
  const searching = params.search !== undefined;
  if (!manifest && cursor && cursor.mode !== (searching ? 'search' : 'range')) {
    throw new ServiceError(
      409,
      'read_cursor_conflict',
      `This cursor was issued for a ${cursor.mode === 'search' ? 'search' : 'range'} read. Pass the matching arguments or omit the cursor.`,
      { cursor_mode: cursor.mode },
    );
  }
  if (!searching && cursor && params.file !== undefined && cursor.file !== params.file) {
    throw new ServiceError(
      409,
      'read_cursor_conflict',
      `This cursor resumes "${cursor.file ?? 'single content'}", not "${params.file}".`,
      { cursor_file: cursor.file, file: params.file },
    );
  }

  const bundle = version.files !== null;
  const base = {
    version: version.version,
    bundle,
    content_sha256: version.content_sha256,
    byte_size: version.byte_size,
    limits: BOUNDED_READ_LIMITS,
  };

  if (manifest) {
    const start = (cursor?.line ?? 1) - 1;
    const count = Math.max(1, Math.floor(MAX_MANIFEST_FILES / divisor));
    const projected = manifestProjection(version, start, count);
    const next = projected.truncated ? encodeReadCursor({
      version: version.version, mode: 'manifest', file: null, line: start + count + 1, char: 0, newline: false, query: null,
    }) : null;
    const fence = fencedJson('artifact_manifest', {
      version: version.version,
      content_sha256: version.content_sha256,
      byte_size: version.byte_size,
      content: projected.content,
      files: projected.manifest,
    });
    return {
      ...base,
      mode: 'manifest',
      file: null,
      line_start: null,
      line_end: null,
      total_lines: null,
      source: null,
      manifest: projected.manifest,
      content: projected.content,
      matches: null,
      match_limit: null,
      truncated: projected.truncated,
      next_cursor: next,
      fence: { kind: 'artifact_manifest', nonce: null },
      text: fence.text,
    };
  }

  if (searching) {
    const query = params.search!;
    if (query.length > MAX_SEARCH_QUERY_CHARS) {
      throw new ServiceError(
        400,
        'invalid_request',
        `The search query is ${query.length} characters; MAX_SEARCH_QUERY_CHARS is ${MAX_SEARCH_QUERY_CHARS}.`,
        { limit: MAX_SEARCH_QUERY_CHARS, observed: query.length },
      );
    }
    if (/[\r\n]/.test(query)) {
      throw invalidRequest('The search query must be a single line (no CR or LF).');
    }
    const file = params.file ?? (cursor?.scoped ? cursor.file ?? undefined : undefined);
    const search = projectSearch(version, query, file, cursor, Math.max(1, Math.floor(MAX_SEARCH_MATCHES / divisor)));
    const nextCursor = search.next ? encodeReadCursor(search.next) : null;
    const fence = fencedJson('artifact_search', {
      version: version.version,
      content_sha256: version.content_sha256,
      query,
      match_count: search.matches.length,
      match_limit: MAX_SEARCH_MATCHES,
      matches: search.matches,
    });
    return {
      ...base,
      mode: 'search',
      file: file ?? null,
      line_start: null,
      line_end: null,
      total_lines: null,
      source: null,
      manifest: null,
      content: null,
      matches: search.matches,
      match_limit: MAX_SEARCH_MATCHES,
      truncated: search.truncated,
      next_cursor: nextCursor,
      fence: { kind: 'artifact_search', nonce: null },
      text: nextCursor
        ? `${fence.text}\n[curio: ${MAX_SEARCH_MATCHES} matches per page; pass "cursor": "${nextCursor}" to continue]`
        : fence.text,
    };
  }

  const selected = bundleFileText(version, params.file ?? cursor?.file ?? undefined);
  const end = cursor?.end ?? params.lineEnd;
  if (end !== undefined && !Number.isSafeInteger(end)) throw invalidRequest('line_end must be a safe integer.');
  const startLine = cursor?.line ?? params.lineStart ?? 1;
  const charOffset = cursor?.char ?? 0;
  const projected = projectRange(
    selected.text,
    startLine,
    charOffset,
    cursor?.newline ?? false,
    end,
    Math.floor(MAX_BOUNDED_READ_BYTES / divisor),
  );
  const nextCursor = projected.cursor
    ? encodeReadCursor({
        version: version.version,
        mode: 'range',
        end,
        file: selected.file,
        line: projected.cursor.line,
        char: projected.cursor.char,
        newline: projected.cursor.newline,
        query: null,
      })
    : null;
  const fence = fencedSource(projected.source);
  const mode: BoundedReadMode =
    params.lineStart !== undefined || params.lineEnd !== undefined || cursor !== null
      ? 'line_range'
      : 'file';
  const notice = nextCursor
    ? `\n[curio: page ends at line ${projected.lineEnd} of ${projected.totalLines}; pass "cursor": "${nextCursor}" to continue]`
    : '';
  return {
    ...base,
    mode,
    file: selected.file,
    line_start: projected.lineStart,
    line_end: projected.lineEnd,
    total_lines: projected.totalLines,
    source: projected.source,
    manifest: null,
    content: null,
    matches: null,
    match_limit: null,
    truncated: nextCursor !== null,
    next_cursor: nextCursor,
    fence: { kind: 'artifact_source', nonce: fence.nonce },
    text: `${fence.text}${notice}`,
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* Response assembly                                                                               */
/* ---------------------------------------------------------------------------------------------- */

/**
 * Artifact metadata plus the bounded `read` projection, with the raw source/files removed
 * from the legacy `version` object so the structured representation carries the payload once.
 */
export function boundedReadPayload(
  view: ArtifactView,
  projection: BoundedReadProjection,
): Record<string, unknown> {
  const { comments: _comments, version, ...artifact } = view;
  const { text: _text, ...read } = projection;
  return {
    ...artifact,
    version: version ? { ...version, content: null, files: null } : null,
    read,
    untrusted: true,
    untrusted_kind: projection.fence.kind,
    // Connector tool refs are declared by a user/agent, so they travel with the bounded
    // read's untrusted classification (the route also fences them in the text form). Title,
    // description and tags are also user-written, so metadata is marked beside the payload.
    untrusted_kinds: [
      projection.fence.kind,
      ...(view.connector_tools.length > 0 ? ['connector_tools'] : []),
      'artifact_metadata',
    ],
  };
}

/**
 * JSON metadata appended to the text representation. Heavy projection fields already travel
 * inside the fence, so they are omitted here; both representations therefore honour the
 * same byte bound instead of shipping the source twice.
 */
export function boundedReadTextMeta(payload: Record<string, unknown>): Record<string, unknown> {
  const read = payload.read as Record<string, unknown> | undefined;
  if (!read) return payload;
  const { source: _source, manifest: _manifest, matches: _matches, ...rest } = read;
  return { ...payload, read: { ...rest, payload_omitted_from_text: true } };
}

/** Metadata-only envelope for a conditional (`if_sha256`) read that matched. */
export function unchangedReadPayload(view: ArtifactView, expectedSha256: string): Record<string, unknown> {
  const { comments: _comments, version, ...artifact } = view;
  return {
    ...artifact,
    version: version ? { ...version, content: null, files: null } : null,
    unchanged: true,
    untrusted: true,
    untrusted_kinds: [
      ...(view.connector_tools.length > 0 ? ['connector_tools'] : []),
      'artifact_metadata',
    ],
    read: {
      mode: 'unchanged',
      version: version?.version ?? null,
      content_sha256: version?.content_sha256 ?? null,
      if_sha256: expectedSha256,
      limits: BOUNDED_READ_LIMITS,
    },
  };
}

/**
 * `curio_patch if_sha256` precondition: compare the parent version's canonical hash before
 * the normal parent_version/role checks run. The service remains authoritative for the
 * write; this only turns a needless failed patch into an actionable conflict.
 */
export async function assertReadSha256(
  artifacts: ArtifactService,
  actor: Actor,
  slug: string,
  version: number,
  expected: string,
): Promise<void> {
  const view = await artifacts.get(actor, slug, { version, includeContent: false });
  const actual = view.version?.content_sha256 ?? null;
  if (actual !== expected) {
    throw new ServiceError(
      409,
      'content_conflict',
      `Version ${version} has content_sha256 ${actual ?? 'unknown'}, not the expected ${expected}. Re-read the artifact and patch the current content.`,
      { version, expected_sha256: expected, current_sha256: actual },
    );
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* Diff summaries                                                                                  */
/* ---------------------------------------------------------------------------------------------- */

export interface DiffFileSummary {
  file: string;
  status: string;
  additions: number;
  deletions: number;
  hunks: number;
}

export function summarizeDiff(
  files: readonly { file: string; status: string; patch: string }[],
): { files: DiffFileSummary[]; additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  const summaries = files.map((entry) => {
    let fileAdditions = 0;
    let fileDeletions = 0;
    let hunks = 0;
    for (const line of entry.patch.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('@@')) hunks += 1;
      else if (line.startsWith('+')) fileAdditions += 1;
      else if (line.startsWith('-')) fileDeletions += 1;
    }
    additions += fileAdditions;
    deletions += fileDeletions;
    return {
      file: entry.file,
      status: entry.status,
      additions: fileAdditions,
      deletions: fileDeletions,
      hunks,
    };
  });
  return { files: summaries, additions, deletions };
}

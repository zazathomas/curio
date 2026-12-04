/**
 * Search-and-replace patch engine (LC-2).
 *
 * Patches apply sequentially against a working copy and are atomic: if any hunk
 * fails, no change is kept. Every hunk must match exactly once. Failures carry
 * nearby candidate lines (0 matches) or all matching line numbers (>1 matches)
 * so agents can self-correct in one turn (AI-7).
 */

export interface PatchHunk {
  file?: string;
  search: string;
  replace: string;
}

export interface PatchFileSet {
  [path: string]: string;
}

export type PatchTarget =
  | { kind: 'single'; content: string }
  | { kind: 'bundle'; files: PatchFileSet };

export interface PatchFailure {
  ok: false;
  error: 'patch_failed';
  index: number;
  file?: string;
  reason: 'not_found' | 'ambiguous' | 'file_not_found' | 'empty_search' | 'bundle_requires_file';
  message: string;
  candidates?: { line: number; text: string }[];
  match_lines?: number[];
  match_locations?: { line: number; column: number }[];
  search?: string;
}

export interface PatchSuccess {
  ok: true;
  applied_hunks: number;
  target: PatchTarget;
  per_file_hunk_counts: Record<string, number>;
}

export type PatchResult = PatchSuccess | PatchFailure;

function toLines(text: string): string[] {
  return text.split('\n');
}

function lineAndColumnOfIndex(text: string, index: number): { line: number; column: number } {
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

export function countOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (needle === '') return positions;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    positions.push(at);
    from = at + 1;
  }
  return positions;
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length] ?? 0;
}

/**
 * Find the most similar lines in `content` for the first non-empty search line.
 * Used to build the "closest candidate lines" hint for a 0-match failure.
 */
export function closestCandidates(
  content: string,
  search: string,
  maxCandidates = 3,
): { line: number; text: string }[] {
  const searchLines = search.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  if (searchLines.length === 0) return [];
  const needle = searchLines[0] ?? '';
  const contentLines = toLines(content);
  const scored: { line: number; text: string; score: number }[] = [];
  contentLines.forEach((text, idx) => {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    let score: number;
    if (trimmed === needle) score = 0;
    else if (trimmed.includes(needle) || needle.includes(trimmed)) score = 1;
    else score = 1 + levenshtein(trimmed, needle) / Math.max(trimmed.length, needle.length);
    scored.push({ line: idx + 1, text, score });
  });
  scored.sort((a, b) => a.score - b.score || a.line - b.line);
  return scored.slice(0, maxCandidates).map(({ line, text }) => ({ line, text }));
}

function fail(message: string, extra: Omit<PatchFailure, 'ok' | 'error' | 'message'>): PatchFailure {
  return { ok: false, error: 'patch_failed', message, ...extra };
}

function applyHunkToText(
  content: string,
  hunk: PatchHunk,
  index: number,
): { ok: true; content: string } | PatchFailure {
  if (hunk.search.length === 0) {
    return fail(`Patch hunk ${index} has an empty "search" string. Provide the exact text to locate.`, {
      index,
      reason: 'empty_search',
      ...(hunk.file ? { file: hunk.file } : {}),
    });
  }
  const positions = countOccurrences(content, hunk.search);
  if (positions.length === 0) {
    const candidates = closestCandidates(content, hunk.search);
    const hint =
      candidates.length > 0
        ? ` Closest candidate lines: ${candidates
            .map((c) => `line ${c.line}: ${JSON.stringify(c.text.slice(0, 200))}`)
            .join('; ')}.`
        : ' No similar lines were found in the target content.';
    const crlfHint =
      content.includes('\r\n') && !hunk.search.includes('\r\n')
        ? ' Note: this artifact uses CRLF (\\r\\n) line endings; include \\r\\n in your search text.'
        : '';
    return fail(
      `Patch hunk ${index} did not match any text${
        hunk.file ? ` in "${hunk.file}"` : ''
      }. Include more surrounding context (whole lines) exactly as stored.` + crlfHint + hint,
      {
        index,
        reason: 'not_found',
        search: hunk.search,
        candidates,
        ...(hunk.file ? { file: hunk.file } : {}),
      },
    );
  }
  if (positions.length > 1) {
    const matchLocations = positions.map((pos) => lineAndColumnOfIndex(content, pos));
    const matchLines = matchLocations.map((loc) => loc.line);
    const locationList = matchLocations.map((loc) => `${loc.line}:${loc.column}`);
    return fail(
      `Patch hunk ${index} matched ${positions.length} times (at lines ${locationList.join(', ')})${
        hunk.file ? ` in "${hunk.file}"` : ''
      }; exactly one match is required. Add more surrounding context to make the search unique.`,
      {
        index,
        reason: 'ambiguous',
        search: hunk.search,
        match_lines: matchLines,
        match_locations: matchLocations,
        ...(hunk.file ? { file: hunk.file } : {}),
      },
    );
  }
  const at = positions[0] ?? 0;
  return { ok: true, content: content.slice(0, at) + hunk.replace + content.slice(at + hunk.search.length) };
}

/**
 * Apply patches atomically to a single-file content string or a bundle file map.
 * For bundles every hunk must name a `file`.
 */
export function applyPatches(target: PatchTarget, patches: readonly PatchHunk[]): PatchResult {
  if (!Array.isArray(patches) || patches.length === 0) {
    return fail('At least one patch hunk is required.', { index: -1, reason: 'not_found' });
  }

  if (target.kind === 'single') {
    let working = target.content;
    for (let i = 0; i < patches.length; i++) {
      const hunk = patches[i] as PatchHunk;
      if (hunk.file && hunk.file.length > 0) {
        return fail(
          `Patch hunk ${i} names file "${hunk.file}", but this artifact is a single-file artifact. Remove "file".`,
          { index: i, reason: 'bundle_requires_file', file: hunk.file },
        );
      }
      const res = applyHunkToText(working, hunk, i);
      if (!res.ok) return res;
      working = res.content;
    }
    return { ok: true, applied_hunks: patches.length, target: { kind: 'single', content: working }, per_file_hunk_counts: {} };
  }

  const working: PatchFileSet = { ...target.files };
  const counts: Record<string, number> = {};
  for (let i = 0; i < patches.length; i++) {
    const hunk = patches[i] as PatchHunk;
    if (!hunk.file || hunk.file.length === 0) {
      return fail(
        `Patch hunk ${i} must name the bundle file to edit ("file" is required for multi-file artifacts).`,
        { index: i, reason: 'file_not_found' },
      );
    }
    const current = working[hunk.file];
    if (current === undefined) {
      return fail(
        `Patch hunk ${i} targets "${hunk.file}", which is not part of this bundle. Available files: ${Object.keys(
          working,
        ).join(', ')}.`,
        { index: i, reason: 'file_not_found', file: hunk.file, search: hunk.search },
      );
    }
    const res = applyHunkToText(current, hunk, i);
    if (!res.ok) return res;
    working[hunk.file] = res.content;
    counts[hunk.file] = (counts[hunk.file] ?? 0) + 1;
  }
  return { ok: true, applied_hunks: patches.length, target: { kind: 'bundle', files: working }, per_file_hunk_counts: counts };
}

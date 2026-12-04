/**
 * Unified diff generation for single-file content and multi-file bundles (LC-5, VS-3, VS-4).
 */

import { createTwoFilesPatch } from 'diff';

export type DiffTarget =
  | { kind: 'single'; content: string | null }
  | { kind: 'bundle'; files: Record<string, string> | null };

export interface FileDiff {
  file: string;
  status: 'added' | 'removed' | 'modified' | 'unchanged';
  patch: string;
}

export interface UnifiedDiffResult {
  patch: string;
  files: FileDiff[];
  additions: number;
  deletions: number;
}

function countChanges(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  return { additions, deletions };
}

function singleFilePatch(name: string, before: string, after: string): string {
  return createTwoFilesPatch(`a/${name}`, `b/${name}`, before, after, 'before', 'after', {
    context: 3,
  });
}

/** Unified diff for a single-file artifact. */
export function diffSingleFile(before: string, after: string, filename = 'content.txt'): UnifiedDiffResult {
  const patch = singleFilePatch(filename, before, after);
  const { additions, deletions } = countChanges(patch);
  return {
    patch,
    files: [
      {
        file: filename,
        status: before === after ? 'unchanged' : 'modified',
        patch,
      },
    ],
    additions,
    deletions,
  };
}

/** Unified diff for a multi-file bundle, with sorted paths and add/remove handling. */
export function diffBundles(
  before: Record<string, string>,
  after: Record<string, string>,
): UnifiedDiffResult {
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort();
  const files: FileDiff[] = [];
  let additions = 0;
  let deletions = 0;
  let combined = '';
  for (const key of keys) {
    const a = before[key];
    const b = after[key];
    if (a === b) {
      files.push({ file: key, status: 'unchanged', patch: '' });
      continue;
    }
    let status: FileDiff['status'] = 'modified';
    if (a === undefined) status = 'added';
    else if (b === undefined) status = 'removed';
    const patch = singleFilePatch(key, a ?? '', b ?? '');
    const counts = countChanges(patch);
    additions += counts.additions;
    deletions += counts.deletions;
    combined += patch;
    files.push({ file: key, status, patch });
  }
  return { patch: combined, files, additions, deletions };
}

/** Dispatch on the shape of the two version payloads. */
export function diffTargets(before: DiffTarget, after: DiffTarget, filename = 'content.txt'): UnifiedDiffResult {
  if (before.kind === 'bundle' && after.kind === 'bundle') {
    return diffBundles(before.files ?? {}, after.files ?? {});
  }
  const beforeContent = before.kind === 'bundle' ? null : before.content;
  const afterContent = after.kind === 'bundle' ? null : after.content;
  if (before.kind === 'bundle' || after.kind === 'bundle') {
    // Mixed payload shapes are not diffable; treat the bundled side as text-free.
    return diffSingleFile(beforeContent ?? '', afterContent ?? '', filename);
  }
  return diffSingleFile(beforeContent ?? '', afterContent ?? '', filename);
}

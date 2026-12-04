import { describe, expect, it } from 'vitest';
import { applyPatches, closestCandidates } from '@curio/shared';

const REPLACE_IN_DASHBOARD = `const data = [
  { region: 'us-east', failures: 14 },
];`;

describe('patch engine', () => {
  it('applies a single hunk that matches exactly once', () => {
    const result = applyPatches({ kind: 'single', content: 'hello world' }, [
      { search: 'world', replace: 'curio' },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.target).toEqual({ kind: 'single', content: 'hello curio' });
    expect(result.applied_hunks).toBe(1);
  });

  it('applies hunks sequentially against the working copy', () => {
    const result = applyPatches({ kind: 'single', content: 'a b c' }, [
      { search: 'a', replace: 'aa' },
      { search: 'aa', replace: 'aaa' },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.target).toEqual({ kind: 'single', content: 'aaa b c' });
  });

  it('applies per-file hunks in a bundle', () => {
    const files = {
      'index.html': '<div id="root"></div>',
      'app.js': 'const x = 1;',
    };
    const result = applyPatches({ kind: 'bundle', files }, [
      { file: 'app.js', search: 'const x = 1;', replace: 'const x = 2;' },
      { file: 'index.html', search: '<div id="root"></div>', replace: '<div id="app"></div>' },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.target).toEqual({
      kind: 'bundle',
      files: { 'index.html': '<div id="app"></div>', 'app.js': 'const x = 2;' },
    });
    expect(result.per_file_hunk_counts).toEqual({ 'app.js': 1, 'index.html': 1 });
  });

  it('returns contextual candidates for a zero-match hunk', () => {
    const result = applyPatches({ kind: 'single', content: REPLACE_IN_DASHBOARD }, [
      { search: 'failures: 15', replace: 'failures: 16' },
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('not_found');
    expect(result.candidates?.length).toBeGreaterThan(0);
    expect(result.candidates?.[0]?.text).toContain('us-east');
    expect(result.message).toContain('Closest candidate lines');
  });

  it('reports every matching line number for an ambiguous hunk', () => {
    const content = 'x\nconst a = 1;\nx\nconst a = 1;\nx';
    const result = applyPatches({ kind: 'single', content }, [
      { search: 'const a = 1;', replace: 'const a = 2;' },
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('ambiguous');
    expect(result.match_lines).toEqual([2, 4]);
  });

  it('is atomic: a failing hunk leaves earlier hunks unapplied', () => {
    const result = applyPatches({ kind: 'single', content: 'alpha beta' }, [
      { search: 'alpha', replace: 'ALPHA' },
      { search: 'gamma', replace: 'GAMMA' },
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Failure carries no mutated target: callers keep their original content.
    expect('target' in result).toBe(false);
    expect(Object.keys(result)).not.toContain('target');
  });

  it('rejects empty search strings and missing bundle file names', () => {
    const empty = applyPatches({ kind: 'single', content: 'abc' }, [{ search: '', replace: 'x' }]);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.reason).toBe('empty_search');

    const noFile = applyPatches({ kind: 'bundle', files: { 'index.html': 'x' } }, [
      { search: 'x', replace: 'y' },
    ]);
    expect(noFile.ok).toBe(false);
    if (!noFile.ok) expect(noFile.reason).toBe('file_not_found');

    const missing = applyPatches({ kind: 'bundle', files: { 'index.html': 'x' } }, [
      { file: 'nope.js', search: 'x', replace: 'y' },
    ]);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.message).toContain('not part of this bundle');
  });

  it('names the offending hunk index in failures', () => {
    const result = applyPatches({ kind: 'single', content: 'abc' }, [
      { search: 'a', replace: 'A' },
      { search: 'zzz', replace: 'Z' },
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.index).toBe(1);
  });

  it('computes closest candidates by similarity', () => {
    const candidates = closestCandidates('const total = 41;\nconst other = 1;', 'const total = 42;');
    expect(candidates[0]?.line).toBe(1);
  });
});

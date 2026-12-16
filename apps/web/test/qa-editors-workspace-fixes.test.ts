import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  compareCsvCells,
  filterCsvRows,
  isNumericCell,
  parseCsv,
  serializeCsv,
  sortCsvRows,
} from '../src/lib/csv';
import { internalNavigationPath } from '../src/pages/artifact/useArtifactEditorActions';
import {
  ANCHOR_REALIGN_TOLERANCE_PX,
  ANCHOR_REALIGN_WINDOW_MS,
  anchorNeedsRealign,
} from '../src/lib/headingAnchors';
import { redactRenderTokens } from '../src/components/SandboxFrame';
import {
  restoreAlertMarkers,
  restoreEscapedEntities,
  restoreEscapedLiterals,
  restoreMarkdownLiterals,
  restoreMathSpans,
} from '../src/components/editors/markdownRoundTrip';
import { pipeTableRowKind } from '../src/components/editors/pipeTableDecorations';

/**
 * QA pass for the web lane (Markdown/TipTap, deep links, CSV, workspace chrome and the sandbox
 * frame). Behaviour lives in exported helpers and is exercised directly, except for the unique
 * render-token redaction wiring in `SandboxFrame` (not covered elsewhere). The UI wiring is
 * covered by the browser suite (`e2e/csv-editor.spec.ts`, `e2e/anchors.spec.ts`,
 * `e2e/deep-links.spec.ts`, `e2e/markdown-elements.spec.ts`, `e2e/viewer-critical-path.spec.ts`,
 * `e2e/refined-workspace.spec.ts`).
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

/* ------------------------------------------------------------------ */
/* RFC 4180 CSV parser                                                 */
/* ------------------------------------------------------------------ */

describe('CSV parser quote handling', () => {
  it('only starts a quoted field at the first character of the field', () => {
    // P2 #7: a mid-field quote is literal, not the start of a quoted region.
    expect(parseCsv('he said "hi",x')).toEqual([['he said "hi"', 'x']]);
    // The stray quote stays literal and the comma still ends the field.
    expect(parseCsv('a,b"c,d')).toEqual([['a', 'b"c', 'd']]);
    expect(parseCsv('note "one" and "two",next')).toEqual([['note "one" and "two"', 'next']]);
  });

  it('keeps real quoted fields, embedded commas, newlines and doubled quotes', () => {
    expect(parseCsv('"a,b",c')).toEqual([['a,b', 'c']]);
    expect(parseCsv('"line1\nline2",x')).toEqual([['line1\nline2', 'x']]);
    expect(parseCsv('"he said ""hi""",x')).toEqual([['he said "hi"', 'x']]);
    expect(parseCsv('a,"b\nc",d')).toEqual([['a', 'b\nc', 'd']]);
  });

  it('round-trips the literal-quote field it used to corrupt', () => {
    const rows = [['speech', 'other'], ['he said "hi"', 'x']];
    expect(parseCsv(serializeCsv(rows))).toEqual(rows);
    expect(serializeCsv([['he said "hi",x']])).toBe('"he said ""hi"",x"');
  });
});

/* ------------------------------------------------------------------ */
/* CSV viewer sorting and filtering                                    */
/* ------------------------------------------------------------------ */

describe('CSV column sort and row filter', () => {
  const rows = [
    ['Region', 'Q1'],
    ['North', '10'],
    ['South', '8'],
    ['East', '5'],
    ['West', '3'],
  ];

  it('compares numbers by value and text case-insensitively', () => {
    expect(compareCsvCells('9', '10')).toBeLessThan(0);
    expect(compareCsvCells('$1,200', '900')).toBeGreaterThan(0);
    expect(compareCsvCells('apple', 'Banana')).toBeLessThan(0);
    expect(compareCsvCells('b', 'a')).toBeGreaterThan(0);
  });

  it('sorts ascending and descending while keeping equal keys in sheet order', () => {
    const body = rows.slice(1);
    expect(sortCsvRows(body, 1, 'asc').map((row) => row[0])).toEqual(['West', 'East', 'South', 'North']);
    expect(sortCsvRows(body, 1, 'desc').map((row) => row[0])).toEqual(['North', 'South', 'East', 'West']);
    expect(sortCsvRows([['b', '1'], ['a', '1'], ['c', '1']], 1, 'asc').map((row) => row[0])).toEqual([
      'b',
      'a',
      'c',
    ]);
    // The caller's array is never reordered in place: the sheet re-renders, it does not re-serialize.
    expect(body[0]).toEqual(['North', '10']);
  });

  it('filters rows on any cell and keeps everything for a blank query', () => {
    const body = rows.slice(1);
    expect(filterCsvRows(body, 'sou').map((row) => row[0])).toEqual(['South']);
    expect(filterCsvRows(body, '  ')).toBe(body);
    expect(filterCsvRows(body, 'zzz')).toEqual([]);
    expect(filterCsvRows(body, '4').map((row) => row[0])).toEqual([]);
    expect(isNumericCell(' 8 ')).toBe(true);
  });

  // The viewer's sort control and the grid editor's row/column/newline wiring are covered by
  // the browser suite (`e2e/csv-editor.spec.ts`, `e2e/refined-workspace.spec.ts`).
});

/* ------------------------------------------------------------------ */
/* Unsaved draft guard on in-app navigation                            */
/* ------------------------------------------------------------------ */

describe('internal link interception while a draft is unsaved', () => {
  const base = 'https://curio.example/a/widget';
  const current = '/a/widget';

  it('returns the router path an internal link would open', () => {
    expect(internalNavigationPath('/library', base, current)).toBe('/library');
    expect(internalNavigationPath('history', base, current)).toBe('/a/history');
    expect(internalNavigationPath('/a/widget?v=2', base, current)).toBe('/a/widget?v=2');
    expect(internalNavigationPath('https://curio.example/settings', base, current)).toBe('/settings');
  });

  it('ignores clicks that keep the reader on the page', () => {
    expect(internalNavigationPath('#usage', base, current)).toBeNull();
    expect(internalNavigationPath('   ', base, current)).toBeNull();
    expect(internalNavigationPath('/a/widget', base, current)).toBeNull();
    expect(internalNavigationPath('https://elsewhere.example/a/widget', base, current)).toBeNull();
    expect(internalNavigationPath('mailto:team@example.com', base, current)).toBeNull();
    expect(internalNavigationPath('javascript:alert(1)', base, current)).toBeNull();
  });

  // The unsaved-dialog click interception wiring is covered by the browser suite
  // (`e2e/viewer-critical-path.spec.ts`).
});

/* ------------------------------------------------------------------ */
/* Heading deep links re-align after late layout                       */
/* ------------------------------------------------------------------ */

describe('deep-link anchor re-alignment', () => {
  it('re-aligns only when late layout actually moved the target', () => {
    expect(anchorNeedsRealign(0, 0)).toBe(false);
    expect(anchorNeedsRealign(2, 0)).toBe(false);
    expect(anchorNeedsRealign(ANCHOR_REALIGN_TOLERANCE_PX + 1, 0)).toBe(true);
    // Mermaid/KaTeX growing above the heading pushes it down; a negative drift counts too.
    expect(anchorNeedsRealign(0, 180)).toBe(true);
    expect(anchorNeedsRealign(-120, 0)).toBe(true);
    expect(ANCHOR_REALIGN_WINDOW_MS).toBe(1500);
  });

  // The bounded layout-observer wiring is covered by the browser suite (`e2e/anchors.spec.ts`).
});

/* ------------------------------------------------------------------ */
/* Sandbox runtime error redaction                                     */
/* ------------------------------------------------------------------ */

describe('runtime error stack redaction', () => {
  it('replaces a signed render token inside a document URL', () => {
    expect(redactRenderTokens('at https://render.example/r/widget/v/3/eyJhbGciOi.payload.sig/2.js:4:9')).toBe(
      'at https://render.example/r/widget/v/3/<redacted>/2.js:4:9',
    );
    expect(redactRenderTokens('/r/widget/v/3/deadbeef')).toBe('/r/widget/v/3/<redacted>');
  });

  it('leaves text without a render token untouched', () => {
    const stack = 'Error: boom\n    at /api/v1/artifacts/widget/v/2 (app.js:1:1)';
    expect(redactRenderTokens(stack)).toBe(stack);
    expect(redactRenderTokens('')).toBe('');
  });

  it('uses the same redaction for the displayed stack and the copied prompt', () => {
    const frame = read('src/components/SandboxFrame.tsx');
    expect(frame).toContain('{redactRenderTokens(error.message)}');
    expect(frame).toContain('{redactRenderTokens(error.stack)}');
    expect(frame).toContain('stack: error.stack === undefined ? undefined : redactRenderTokens(error.stack),');
    expect(frame).toContain('source: error.source === undefined ? undefined : redactRenderTokens(error.source),');
    expect(frame).toContain('message: redactRenderTokens(error.message),');
  });
});

/* ------------------------------------------------------------------ */
/* Markdown round-trip: LaTeX and callout markers                      */
/* ------------------------------------------------------------------ */

describe('Markdown serialization keeps LaTeX and GFM alerts literal', () => {
  const latex = '$$\\int_0^1 x^2 \\, dx = \\frac{1}{3}$$';

  it('inverts exactly the serializer escape set', () => {
    expect(restoreEscapedLiterals('\\\\int\\_0^1')).toBe('\\int_0^1');
    expect(restoreEscapedLiterals('a \\* b \\[c\\] \\~d \\`e\\`')).toBe('a * b [c] ~d `e`');
    expect(restoreEscapedEntities('a &lt; b &gt; c &amp; d')).toBe('a < b > c & d');
  });

  it('restores a display-math block the serializer escaped', () => {
    // What `@tiptap/markdown` writes for a paragraph holding the LaTeX above.
    const serialized = '$$\\\\int\\_0^1 x^2 \\, dx = \\\\frac{1}{3}$$';
    expect(restoreMathSpans(serialized)).toBe(latex);
    expect(restoreMarkdownLiterals(serialized)).toBe(latex);
  });

  it('restores inline math, including escaped entities, and leaves prose escapes alone', () => {
    expect(restoreMathSpans('Inline $x\\_0^2$ here')).toBe('Inline $x_0^2$ here');
    expect(restoreMathSpans('$a &lt; b$')).toBe('$a < b$');
    // `snake\_case` outside math must keep its escape: that one is protecting prose.
    expect(restoreMarkdownLiterals('snake\\_case and $$x\\_1$$')).toBe('snake\\_case and $$x_1$$');
    expect(restoreMarkdownLiterals('no math here')).toBe('no math here');
  });

  it('never rewrites fenced blocks, inline code spans or link destinations', () => {
    const fenced = '```latex\n$$\\int\\_0^1$$\n```';
    expect(restoreMarkdownLiterals(fenced)).toBe(fenced);
    const inline = 'Use `$$x\\_1$$` and \\_escaped prose';
    expect(restoreMarkdownLiterals(inline)).toBe(inline);
    expect(restoreMarkdownLiterals('[link](https://example.com/$$a\\_b$$)')).toBe(
      '[link](https://example.com/$$a\\_b$$)',
    );
    // An unclosed fence runs to the end of the document, as it does for the parser.
    expect(restoreMarkdownLiterals('```\n$$x\\_1$$')).toBe('```\n$$x\\_1$$');
    // Prose around a literal region is still repaired.
    expect(restoreMarkdownLiterals('Prose $$x\\_1$$\n\n```\n$$y\\_2$$\n```\n\n> \\[!TIP\\]')).toBe(
      'Prose $$x_1$$\n\n```\n$$y\\_2$$\n```\n\n> [!TIP]',
    );
  });

  it('restores a GFM alert marker in a blockquote', () => {
    expect(restoreAlertMarkers('> \\[!NOTE\\]\n> Body')).toBe('> [!NOTE]\n> Body');
    expect(restoreAlertMarkers('   > \\[!WARNING\\]\n> careful')).toBe('   > [!WARNING]\n> careful');
    expect(restoreMarkdownLiterals('> \\[!TIP\\]\n> Try $x\\_1$')).toBe('> [!TIP]\n> Try $x_1$');
    // Ordinary escaped brackets (a task checkbox, a link title) are not alerts.
    expect(restoreAlertMarkers('- \\[ \\] todo')).toBe('- \\[ \\] todo');
  });

  // The TipTap serialization wiring is covered by the browser suite
  // (`e2e/markdown-elements.spec.ts`).
});

/* ------------------------------------------------------------------ */
/* GFM pipe tables in the Markdown editors                             */
/* ------------------------------------------------------------------ */

describe('pipe-table rows stay paragraphs and read as tables', () => {
  it('recognises bordered rows and the delimiter line only', () => {
    expect(pipeTableRowKind('| Column | Column |')).toBe('row');
    expect(pipeTableRowKind('| Cell | Cell |')).toBe('row');
    expect(pipeTableRowKind('| --- | --- |')).toBe('delimiter');
    expect(pipeTableRowKind('|---|:---:|')).toBe('delimiter');
    expect(pipeTableRowKind('Plain prose with a | pipe inside')).toBeNull();
    expect(pipeTableRowKind('')).toBeNull();
    expect(pipeTableRowKind('|')).toBeNull();
  });

  // The editor decorations and slash-menu table hint are covered by the browser suite
  // (`e2e/markdown-elements.spec.ts`).
});

/* ------------------------------------------------------------------ */
/* Workspace chrome                                                    */
/* ------------------------------------------------------------------ */

// The More menu gating and shared RawSourceEditor wiring are covered by the browser suite
// (`e2e/viewer-critical-path.spec.ts`, `e2e/refined-workspace.spec.ts`).

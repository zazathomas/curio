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
 * frame). Behaviour lives in exported helpers and is exercised directly; wiring that only exists
 * inside a React render tree is pinned as a source-level invariant, in the style of
 * `ui-bugs-regression.test.ts`, and each assertion names the line that would bring the bug back.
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

  it('renders a per-column sort control next to the preserved column and row test ids', () => {
    const viewer = read('src/components/viewers/index.tsx');
    expect(viewer).toContain('data-testid={`csv-sort-${excelColumnLabel(index)}`}');
    expect(viewer).toContain('data-testid="csv-filter"');
    expect(viewer).toContain('const [sort, setSort] = useState<{ column: number; direction: CsvSortDirection } | null>(null);');
    // Ascending → descending → unsorted, per column.
    expect(viewer).toMatch(
      /if \(current\?\.column !== column\) return \{ column, direction: 'asc' \};\s*return current\.direction === 'asc' \? \{ column, direction: 'desc' \} : null;/,
    );
    // The sort button is its own target so clicking the header still selects the column.
    expect(viewer).toMatch(
      /data-testid=\{`csv-sort-\$\{excelColumnLabel\(index\)\}`\}\s+onClick=\{\(event\) => \{\s*event\.stopPropagation\(\);\s*cycleSort\(index\);/,
    );
    // Every existing deep-link/test hook survives.
    for (const id of ['csv-sheet-viewer', 'csv-cell-ref', 'csv-copy-link']) {
      expect(viewer).toContain(`data-testid="${id}"`);
    }
    expect(viewer).toContain('data-testid={`csv-col-${excelColumnLabel(index)}`}');
    expect(viewer).toContain('data-testid="csv-row-1"');
    expect(viewer).toContain('data-testid={`csv-row-${sheetRow + 1}`}');
    // The visible grid is the addressed grid: addresses, values and filler rows follow the sort.
    expect(viewer).toContain('sheetRows[anchor.row]?.[anchor.col] ??');
    expect(viewer).toContain('{displayBody.map((row, rowIndex) => {');
  });
});

/* ------------------------------------------------------------------ */
/* CSV grid editor                                                     */
/* ------------------------------------------------------------------ */

describe('CSV grid editor row, column and newline handling', () => {
  const editor = read('src/components/editors/CsvGridEditor.tsx');

  it('pads a new row to the widest row instead of the header', () => {
    expect(editor).toContain('const width = Math.max(...prev.map((row) => row.length), 1);');
    expect(editor).not.toContain('const width = prev[0]?.length ?? 1;');
  });

  it('edits a cell that contains a newline in a textarea', () => {
    expect(editor).toContain("const multiline = cell.includes('\\n');");
    expect(editor).toContain('<textarea');
    expect(editor).toContain("rows={cell.split('\\n').length}");
    // Both controls keep the exact accessible names the header/data rows already had.
    expect(editor).toContain('rowIndex === 0 ? `Header column ${cellIndex + 1}` : `Row ${rowIndex} column ${cellIndex + 1}`');
  });

  it('protects the header row and offers a per-column remove control', () => {
    expect(editor).toContain('headerLocked={rowIndex === 0 && rows.length > 1}');
    expect(editor).toMatch(/commit\(\(prev\) => \(rowIndex === 0 && prev\.length > 1 \? prev : prev\.filter/);
    expect(editor).toContain('disabled={readOnly || headerLocked}');
    expect(editor).toContain('data-testid={`csv-remove-col-${excelColumnLabel(index)}`}');
    expect(editor).toContain('data-testid={`csv-remove-row-${rowIndex + 1}`}');
    // The safe "Remove column" toolbar action stays.
    expect(editor).toContain('Remove column');
  });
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

  it('captures the target, opens the unsaved dialog, and follows it on discard', () => {
    const actions = read('src/pages/artifact/useArtifactEditorActions.ts');
    expect(actions).toContain('document.addEventListener(\'click\', onCaptureClick, true);');
    expect(actions).toContain('if (event.defaultPrevented || event.button !== 0) return;');
    expect(actions).toContain('if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;');
    expect(actions).toContain("if (anchor.hasAttribute('download')) return;");
    expect(actions).toMatch(/pendingNavigationRef\.current = path;\s*setUnsavedDialogOpen\(true\);/);
    // Discard changes leaves through the router; Keep editing forgets the captured path.
    expect(actions).toMatch(
      /const pending = pendingNavigationRef\.current;\s*pendingNavigationRef\.current = null;\s*setUnsavedDialogOpen\(false\);/,
    );
    expect(actions).toMatch(/if \(pending !== null\) \{[\s\S]{0,160}navigate\(pending\);\s*return;\s*\}/);
    expect(actions).toContain('clearPendingNavigation,');
    const page = read('src/pages/ArtifactPage.tsx');
    expect(page).toContain('onClick={performExitEditMode}');
    expect(page).toContain('data-testid="unsaved-keep-editing"');
    expect(page).toMatch(/if \(!open\) clearPendingNavigation\(\);/);
  });
});

/* ------------------------------------------------------------------ */
/* Heading deep links re-align after late layout                       */
/* ------------------------------------------------------------------ */

describe('deep-link anchor re-alignment', () => {
  const source = read('src/lib/headingAnchors.tsx');

  it('re-aligns only when late layout actually moved the target', () => {
    expect(anchorNeedsRealign(0, 0)).toBe(false);
    expect(anchorNeedsRealign(2, 0)).toBe(false);
    expect(anchorNeedsRealign(ANCHOR_REALIGN_TOLERANCE_PX + 1, 0)).toBe(true);
    // Mermaid/KaTeX growing above the heading pushes it down; a negative drift counts too.
    expect(anchorNeedsRealign(0, 180)).toBe(true);
    expect(anchorNeedsRealign(-120, 0)).toBe(true);
  });

  it('watches layout for a bounded window and stops on the first reader gesture', () => {
    expect(ANCHOR_REALIGN_WINDOW_MS).toBe(1500);
    expect(source).toContain('const observer = new ResizeObserver(schedule);');
    expect(source).toContain('if (container) observer.observe(container);');
    expect(source).toContain('observer.observe(target);');
    expect(source).toContain('const windowTimer = window.setTimeout(() => stop(), ANCHOR_REALIGN_WINDOW_MS);');
    expect(source).toContain("const INTERACTION_EVENT_TYPES = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;");
    expect(source).toMatch(/for \(const type of INTERACTION_EVENT_TYPES\) \{\s*window\.addEventListener\(type, stop, true\);/);
    expect(source).toContain('observer.disconnect();');
    // The jump itself is unchanged, and the watch follows it.
    expect(source).toContain("target.scrollIntoView({ block: 'start' });\n        settle(target);");
    // A new hash (or unmount) cancels the previous watch instead of stacking promises.
    expect(source).toContain('stopSettling?.();');
  });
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

  it('is applied wherever the TipTap editor serializes its content', () => {
    const editor = read('src/components/editors/TipTapMarkdownEditor.tsx');
    expect(editor).not.toContain('onChange(instance.getMarkdown());');
    expect(editor).toContain('onChange(restoreMarkdownLiterals(instance.getMarkdown()));');
    expect(editor).toContain('const current = restoreMarkdownLiterals(editor.getMarkdown()).trim();');
    expect(editor).toContain('value={restoreMarkdownLiterals(editor.getMarkdown())}');
    expect((editor.match(/restoreMarkdownLiterals\(editor\.getMarkdown\(\)\)/g) ?? []).length).toBe(4);
  });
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

  it('decorates both editors without touching the shared document', () => {
    const decorations = read('src/components/editors/pipeTableDecorations.ts');
    expect(decorations).toContain("Decoration.node(pos, pos + node.nodeSize, {");
    expect(decorations).toContain("name: 'curioPipeTableDecorations'");
    // Decoration-only: no schema change, no document/attribute write.
    expect(decorations).not.toContain('addNodeView');
    expect(decorations).not.toContain('setNodeMarkup');

    for (const path of [
      'src/components/editors/MarkdownCollabEditor.tsx',
      'src/components/editors/TipTapMarkdownEditor.tsx',
    ]) {
      const editor = read(path);
      expect(editor).toContain('PipeTableDecorations');
      expect(editor).toContain('[&_p.curio-pipe-row]:font-mono');
      expect(editor).toContain('[&_p.curio-pipe-delimiter]:text-[var(--color-muted)]');
    }
  });

  it('names the pipe syntax in the slash-menu table hint', () => {
    const menu = read('src/components/editors/SlashCommandMenu.tsx');
    expect(menu).toMatch(/id: 'table',\s*label: 'Table',[\s\S]{0,240}hint: '\| a \| b \|'/);
    expect(menu).toContain("keywords: 'table grid rows columns gfm pipe'");
    // The inserted block stays plain pipe Markdown so the save is lossless.
    expect(menu).toContain("insertLines(editor, ['| Column | Column |', '| --- | --- |', '| Cell | Cell |'])");
  });
});

/* ------------------------------------------------------------------ */
/* Workspace chrome                                                    */
/* ------------------------------------------------------------------ */

describe('workspace More menu gating', () => {
  const page = read('src/pages/ArtifactPage.tsx');

  it('explains and disables raw source on a multi-file bundle instead of failing on click', () => {
    expect(page).toContain('const rawSourceUnsupported = version.content === null && version.files !== null;');
    expect(page).toContain('disabled={rawSourceUnsupported && !rawOpen}');
    expect(page).toContain('data-testid="raw-source-unavailable-hint"');
    expect(page).toContain('Raw source edits a single text file; this artifact is a multi-file bundle.');
  });

  it('says which actions a read-only viewer does not have', () => {
    expect(page).toMatch(/!canEdit && !canComment \? \(/);
    expect(page).toContain('data-testid="menu-readonly-note"');
    expect(page).toContain('Read-only access: editing, comments and edit requests are unavailable.');
  });

  it('keeps one RawSourceEditor implementation, with a testable textarea', () => {
    const editor = read('src/components/editors/RawSourceEditor.tsx');
    expect(editor).toContain('data-testid="raw-source-textarea"');
    expect(editor).toContain('aria-label="Artifact source"');
    // The page imports the shared editor instead of defining its own copy.
    expect(page).toContain("import { RawSourceEditor } from '../components/editors/RawSourceEditor';");
    expect((page.match(/function RawSourceEditor/g) ?? []).length).toBe(0);
    expect((page.match(/aria-label="Artifact source"/g) ?? []).length).toBe(0);
  });
});

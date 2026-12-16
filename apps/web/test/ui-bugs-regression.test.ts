import { describe, expect, it } from 'vitest';
import { countCsvDataRows } from '../src/components/editors/CsvGridEditor';
import { artworkFor, monogramFor } from '../src/components/LibraryArtwork';
import { parseCsv, serializeCsv } from '../src/lib/csv';
import { hasLocalDraft } from '../src/lib/viewerLoad';
import { EMPTY_STATE_ACTION_LABELS, emptyStateForScope, type Scope } from '../src/pages/GalleryPage';

/**
 * Regression coverage for the UI bug-fix pass (Gallery, Admin, Inbox, Settings, Share, the
 * Artifact editor, and the shared primitives).
 *
 * The pure helpers (`countCsvDataRows`, `emptyStateForScope`, `artworkFor`, `hasLocalDraft`) are
 * exercised directly. The presentation and wiring fixes are covered by the browser suite
 * (`e2e/refined-regressions.spec.ts`, `e2e/gallery-transfer.spec.ts`, `e2e/review-loop.spec.ts`).
 */

/* ------------------------------------------------------------------ */
/* CSV grid editor                                                     */
/* ------------------------------------------------------------------ */

describe('CSV grid editor data-row count', () => {
  it('excludes the header row and never reports a negative count', () => {
    expect(countCsvDataRows([])).toBe(0);
    expect(countCsvDataRows([['name', 'owner']])).toBe(0);
    expect(countCsvDataRows([['name', 'owner'], ['widget', 'alice']])).toBe(1);
    expect(countCsvDataRows([['h'], ['1'], ['2'], ['3'], ['4'], ['5']])).toBe(5);
  });

  it('counts data rows of real parsed CSV text (empty → header-only → N rows)', () => {
    expect(countCsvDataRows(parseCsv(''))).toBe(0);
    expect(countCsvDataRows(parseCsv('name,owner'))).toBe(0);
    expect(countCsvDataRows(parseCsv('name,owner\nwidget,alice'))).toBe(1);
    const fiveRows = [['name'], ['a'], ['b'], ['c'], ['d'], ['e']];
    expect(countCsvDataRows(parseCsv(serializeCsv(fiveRows)))).toBe(5);
  });
});

/* ------------------------------------------------------------------ */
/* Gallery empty states                                                */
/* ------------------------------------------------------------------ */

const SCOPES: readonly Scope[] = ['mine', 'shared', 'session', 'public', 'templates', 'folder'];
const SCOPE_TITLES: Record<Scope, string> = {
  mine: 'Nothing published yet',
  shared: 'Nothing shared with you yet',
  session: 'Nothing in this session yet',
  public: 'No public artifacts yet',
  templates: 'No templates yet',
  folder: 'This folder is empty',
};

describe('gallery empty-state copy per scope', () => {
  it.each(SCOPES.map((scope) => [scope, SCOPE_TITLES[scope]] as const))(
    '"%s" has its own copy: %s',
    (scope, title) => {
      const copy = emptyStateForScope(scope, false);
      expect(copy.title).toBe(title);
      expect(copy.description.trim()).not.toBe('');
    },
  );

  it('gives every scope a distinct title', () => {
    const titles = SCOPES.map((scope) => emptyStateForScope(scope, false).title);
    expect(new Set(titles).size).toBe(SCOPES.length);
  });

  it('keeps "Owned" onboarding unchanged (publish CTA + MCP snippet)', () => {
    expect(emptyStateForScope('mine', false)).toEqual({
      title: 'Nothing published yet',
      description: 'Publish your first artifact from an agent, or create one right here in the browser.',
      action: 'create-first-artifact',
      snippet: { summary: 'Connect an MCP agent', code: 'npx -y curio-mcp' },
    });
  });

  it('never tells "Shared with me" or "This session" visitors to publish', () => {
    for (const scope of ['shared', 'session'] as const) {
      const copy = emptyStateForScope(scope, false);
      expect(`${copy.title} ${copy.description}`, scope).not.toContain('Publish your first artifact');
      expect(copy.snippet, scope).toBeUndefined();
      expect(copy.action, scope).not.toBe('create-first-artifact');
    }
    // Both still offer a way back to "Owned"; the session tab can also create in place.
    expect(emptyStateForScope('shared', false).secondary).toBe('view-owned');
    expect(emptyStateForScope('session', false).secondary).toBe('view-owned');
    expect(emptyStateForScope('session', false).action).toBe('new-artifact');
  });

  it('keeps "Public", "Templates", and "Folder" free of owner-only calls to action', () => {
    for (const scope of ['public', 'templates', 'folder'] as const) {
      expect(emptyStateForScope(scope, false), scope).toEqual({
        title: SCOPE_TITLES[scope],
        description: expect.stringMatching(/\S/),
      });
    }
    expect(emptyStateForScope('folder', false).description).toContain('Move to folder');
    expect(emptyStateForScope('public', false).description).toContain('public link');
  });

  it('prefers "no matches" over the scope copy whenever filters are active', () => {
    for (const scope of SCOPES) {
      expect(emptyStateForScope(scope, true), scope).toEqual({
        title: 'No matching artifacts',
        description: expect.stringContaining('clear the filters'),
        secondary: 'clear-filters',
      });
    }
  });

  it('labels every primary call to action', () => {
    expect(Object.keys(EMPTY_STATE_ACTION_LABELS).sort()).toEqual(['create-first-artifact', 'new-artifact']);
  });
});

/* ------------------------------------------------------------------ */
/* Gallery artwork                                                     */
/* ------------------------------------------------------------------ */

describe('gallery card artwork', () => {
  it('keeps the card artwork a pure function of summary metadata', () => {
    const markdown = artworkFor({ type: 'text/markdown', title: 'Release brief' });
    expect(markdown).toEqual({ variant: 'markdown', label: 'Markdown', monogram: 'RB' });
    // Same summary always paints the same artwork; unknown types fall back safely.
    expect(artworkFor({ type: 'text/markdown', title: 'Release brief' })).toEqual(markdown);
    expect(artworkFor({ type: 'application/x-curio-unknown', title: '  ' })).toEqual({
      variant: 'document',
      label: 'application/x-curio-unknown',
      monogram: '·',
    });
    expect(monogramFor('Ünicode artifact')).toBe('ÜA');
  });
});

/* ------------------------------------------------------------------ */
/* Artifact editor                                                     */
/* ------------------------------------------------------------------ */

describe('artifact editor unsaved-edit guard', () => {
  it('guards raw source independently of collaboration and distinguishes cleared from untouched drafts', () => {
    const raw = { rawOpen: true, editing: false, isCollab: true, version: { content: 'saved' }, draft: '' };
    expect(hasLocalDraft(raw)).toBe(true);
    expect(hasLocalDraft({ ...raw, draft: 'saved' })).toBe(false);
    expect(hasLocalDraft({ ...raw, isCollab: false })).toBe(true);
    const inline = { ...raw, rawOpen: false, editing: true };
    expect(hasLocalDraft(inline)).toBe(false);
    expect(hasLocalDraft({ ...inline, isCollab: false })).toBe(true);
    expect(hasLocalDraft({ ...inline, editing: false, isCollab: false })).toBe(false);
  });
});

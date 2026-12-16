import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { countCsvDataRows } from '../src/components/editors/CsvGridEditor';
import { artworkFor, monogramFor } from '../src/components/LibraryArtwork';
import { parseCsv, serializeCsv } from '../src/lib/csv';
import { hasLocalDraft } from '../src/lib/viewerLoad';
import { EMPTY_STATE_ACTION_LABELS, emptyStateForScope, type Scope } from '../src/pages/GalleryPage';

/**
 * Regression coverage for the UI bug-fix pass (17 fixes across Gallery, Admin, Inbox,
 * Settings, Share, the Artifact editor, and the shared primitives).
 *
 * The pure helpers (`countCsvDataRows`, `emptyStateForScope`) are exercised directly. The
 * remaining fixes are wiring and presentation, so — like `opencode-design.test.ts` — they are
 * pinned as source-level invariants. Each assertion names the exact line that would bring the
 * original bug back if it were removed or reworded.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

/** Source from one unique marker up to (not including) the next marker after it, or to EOF. */
function between(source: string, startMarker: string, endMarker: string | null): string {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`Marker not found: ${startMarker}`);
  if (endMarker === null) return source.slice(start);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end < 0) throw new Error(`Marker not found after "${startMarker}": ${endMarker}`);
  return source.slice(start, end);
}

/**
 * Source of an arrow-function handler, from its declaration through its matching closing brace.
 * Only used on handlers whose parameters are not destructured, so the first `{` after the
 * declaration opens the body.
 */
function handlerBody(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  if (start < 0) throw new Error(`Declaration not found: ${declaration}`);
  const open = source.indexOf('{', start + declaration.length);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`Unbalanced braces after: ${declaration}`);
}

/** Bare "Loading…" JSX text or string literals, which the structured skeletons replaced. */
const BARE_LOADING = />\s*Loading…\s*<|['"`]Loading…['"`]/;

const gallery = read('src/pages/GalleryPage.tsx');
const admin = read('src/pages/AdminPage.tsx');
const settings = read('src/pages/SettingsPage.tsx');
const styles = read('src/styles.css');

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

  it('labels the toolbar "N data rows · M columns" and highlights the header row', () => {
    const editor = read('src/components/editors/CsvGridEditor.tsx');
    expect(editor).toContain('const dataRows = countCsvDataRows(rows);');
    expect(editor).toMatch(
      /data-testid="csv-row-count">\s*\{dataRows\} \{dataRows === 1 \? 'data row' : 'data rows'\} · \{cols\} \{cols === 1 \? 'column' : 'columns'\}/,
    );
    // The header row uses the read-only sheet's header band (same fill, weight and rule).
    expect(editor).toContain("className={rowIndex === 0 ? 'csv-sheet__edit-header' : undefined}");
    const sheetCss = read('src/components/viewers/media-viewers.css');
    expect(sheetCss).toMatch(/\.csv-sheet__edit-header \.csv-sheet__edit-cell \{[^}]*background: var\(--csv-rowhead-bg\);[^}]*font-weight: 650;/);
    expect(editor).toContain('rowIndex === 0 ? `Header column ${cellIndex + 1}`');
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

  it('labels both primary calls to action and wires the selector into the gallery', () => {
    expect(Object.keys(EMPTY_STATE_ACTION_LABELS).sort()).toEqual(['create-first-artifact', 'new-artifact']);
    expect(gallery).toMatch(/copy=\{emptyStateForScope\(scope, filtersActive\)\}/);
    expect(gallery).toMatch(/onClearFilters=\{clearFilters\}\s+onViewOwned=\{\(\) => setScope\('mine'\)\}/);
  });
});

/* ------------------------------------------------------------------ */
/* Gallery folders and row actions                                     */
/* ------------------------------------------------------------------ */

describe('gallery folder delete', () => {
  const deleteFolder = handlerBody(gallery, 'const deleteFolder = async');

  it('captures whether the deleted folder is open before awaiting the delete', () => {
    expect(deleteFolder).toContain('const wasViewingDeleted = selectedFolder === folderId;');
    expect(deleteFolder.indexOf('wasViewingDeleted =')).toBeLessThan(deleteFolder.indexOf('api.deleteFolder('));
  });

  it('skips the stale list refetch when the folder being deleted is the one on screen', () => {
    const branches = deleteFolder.match(/if \(wasViewingDeleted\) \{([^}]*)\} else \{([^}]*)\}/);
    expect(branches, 'if/else split on wasViewingDeleted').not.toBeNull();
    const viewingBranch = branches?.[1] ?? '';
    const otherBranch = branches?.[2] ?? '';
    // Still bound to the deleted folder id, `load` here would fire a GET that 404s.
    expect(viewingBranch).toContain('openFolder(null);');
    expect(viewingBranch).toContain('await loadFolders();');
    expect(viewingBranch).not.toMatch(/\bload\(/);
    // Any other folder: refresh the folder tree and the visible list as before.
    expect(otherBranch).toContain('await Promise.all([loadFolders(), load()]);');
  });

  it('reports the result with a toast only (no duplicate inline banner)', () => {
    expect(deleteFolder).not.toContain('setNotice(');
    expect(deleteFolder).toMatch(
      /const summary = `Folder deleted; \$\{result\.unfiled_artifacts\} artifact\(s\) moved back to the library\.`;\s*toast\(\{ title: summary, tone: 'info' \}\);\s*announce\(summary\);/,
    );
    expect(deleteFolder).toMatch(/toast\(\{ title: 'Delete failed', description: message, tone: 'danger' \}\)/);
  });
});

describe('gallery move, download, and delete affordances', () => {
  it('offers "No folder (root)" in the bulk move menu and unfiles on it', () => {
    const bar = between(gallery, 'function BulkActionBar(', '\n}\n');
    expect(bar).toContain('placeholder="Move to folder…"');
    expect(bar).toContain("{ value: ROOT_FOLDER_VALUE, label: 'No folder (root)' }");
    expect(bar).toContain('onMoveToFolder(val === ROOT_FOLDER_VALUE ? null : val)');
    expect(gallery).toContain("const ROOT_FOLDER_VALUE = '__root__';");

    const bulkMove = handlerBody(gallery, 'const bulkMoveToFolder = async');
    expect(bulkMove).toContain(
      'const folder = folderId ? folders.find((candidate) => candidate.id === folderId) : null;',
    );
    expect(bulkMove).toContain('api.moveToFolder(item.slug, folderId)');
    expect(bulkMove).toContain("'library root'");
    // The old guard bailed out on the root choice before moving anything.
    expect(bulkMove).not.toMatch(/!folderId\) return;/);
  });

  it('gives the single-artifact ⋯ menu Move to folder (with root), Download, and Delete', () => {
    const rowActions = between(gallery, 'function RowActions(', 'function BulkActionBar(');
    expect(rowActions).toContain('data-testid={`row-move-to-folder-trigger-${artifact.slug}`}');
    expect(rowActions).toContain('data-testid={`row-move-to-folder-none-${artifact.slug}`}');
    expect(rowActions).toContain('<span>No folder (root)</span>');
    expect(rowActions).toContain('onSelect={() => onMoveToFolder(artifact.slug, null)}');
    expect(rowActions).toContain('data-testid={`row-move-to-folder-option-${target.id}`}');
    expect(rowActions).toMatch(/data-testid=\{`row-download-\$\{artifact\.slug\}`\}[\s\S]{0,200}\bDownload\s*<\/a>/);
    expect(rowActions).toMatch(/data-testid=\{`row-delete-\$\{artifact\.slug\}`\}[\s\S]{0,400}Delete \(legal hold\)/);
    expect(rowActions).toContain('disabled={Boolean(artifact.legal_hold)}');
    expect(rowActions).toContain('onSelect={() => onDelete(artifact)}');
  });

  it('routes row-menu Delete through a Radix confirm dialog', () => {
    expect(gallery).toMatch(
      /const requestDeleteArtifact = \(artifact: ArtifactSummary\): void => \{\s*setDeletePermanent\(false\);\s*setPendingDeleteArtifact\(artifact\);/,
    );
    const dialog = between(gallery, 'data-testid="gallery-delete-artifact-dialog"', '</Dialog.Content>');
    expect(dialog).toMatch(/<Dialog\.Title[\s\S]*?>\s*Delete artifact\s*<\/Dialog\.Title>/);
    expect(dialog).toContain('data-testid="gallery-delete-permanent-checkbox"');
    expect(dialog).toContain('data-testid="gallery-delete-artifact-cancel"');
    expect(dialog).toMatch(
      /onClick=\{\(\) => void confirmDeleteArtifact\(\)\}\s+data-testid="gallery-delete-artifact-confirm"/,
    );
    const confirm = handlerBody(gallery, 'const confirmDeleteArtifact = async');
    expect(confirm).toContain('await api.deleteArtifact(target.slug, { permanent: deletePermanent });');
  });

  it('lets grid card titles use the full card width over two lines with a tooltip', () => {
    const card = between(gallery, 'data-testid={`artifact-card-${artifact.slug}`}', '{hasBadges ? (');
    expect(card).toMatch(
      /<Link\s+to=\{`\/a\/\$\{artifact\.slug\}`\}\s+title=\{artifact\.title\}\s+aria-label=\{artifact\.title\}/,
    );
    expect(card).toContain('<span className="filecard-name">{artifact.title}</span>');
    // The old layout squeezed the title between the icon and the star button.
    expect(card).not.toContain('block truncate font-mono text-sm');
  });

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

  it('keeps the list view inside its own scroll-safe gallery table region', () => {
    expect(gallery).toContain('<div data-testid="gallery-table">');
    expect(gallery).toContain('<ul className="curio-gallery-rows">');
    // The refined list is a row list, never a wide table that could overflow the page.
    expect(gallery).not.toContain('<table');
  });
});

/* ------------------------------------------------------------------ */
/* Operator audit verification                                         */
/* ------------------------------------------------------------------ */

describe('operator audit chain verification', () => {
  it('names the first bad row from either spelling of the wire field', () => {
    // Behaviour of describeBrokenChain() is covered in admin-chain-status.test.ts.
    expect(admin).toContain('const badId = result.first_bad_id ?? result.firstBadId ?? null;');
    expect(admin).toContain('Chain broken at row #${badId}.');
    expect(admin).toContain(
      'const brokenChain = verification && !verification.ok ? describeBrokenChain(verification) : null;',
    );
    expect(admin).toMatch(/data-testid="chain-status"[\s\S]{0,400}\{brokenChain\.headline\}/);
  });

  it('reports a failed verify request as an error, never as a broken chain', () => {
    const verifyChain = handlerBody(admin, 'const verifyChain = async');
    expect(verifyChain).toContain('setVerifyError(null);');
    expect(verifyChain).toContain('setVerification(await api.verifyAudit());');
    const catchBlock = verifyChain.match(/catch \(err\) \{([^}]*)\}/)?.[1] ?? '';
    expect(catchBlock).toContain(
      "setVerifyError(err instanceof ApiError ? err.message : 'Could not verify the audit chain.');",
    );
    expect(catchBlock).not.toContain('setVerification(');

    // A request error is a dismissible warning alert; a broken chain is a danger status.
    expect(admin).toMatch(
      /role="alert"\s+data-testid="chain-error"\s*>\s*<span>Could not verify the audit chain\. \{verifyError\}<\/span>/,
    );
    expect(admin).toMatch(/role="status"\s+data-testid="chain-status"\s*>\s*\{verification\.ok/);
    expect(admin).toMatch(/data-testid="kpi-chain-error"[\s\S]{0,120}Verify error/);
    expect(admin).toMatch(/data-testid="kpi-chain-status"[\s\S]{0,160}\{verification\.ok \? 'Verified' : 'Failed'\}/);
  });

  it('shows the admin skeleton instead of a bare Loading… flash', () => {
    expect(admin).toContain("import { SkeletonAdminPage } from '../components/Skeleton';");
    expect(admin).toMatch(/if \(loading\) \{\s*return <SkeletonAdminPage \/>;\s*\}/);
    expect(admin).not.toMatch(BARE_LOADING);
  });

  it('wraps the audit log in the horizontal scroll container and bounds the details cell', () => {
    expect(admin).toContain(
      '<HorizontalScrollContainer className="mt-3" data-testid="audit-table" aria-label="Audit log table">',
    );
    expect(admin).toMatch(/<\/table>\s*<\/HorizontalScrollContainer>/);
    expect(admin).toMatch(
      /<div\s+className="max-w-\[18rem\] truncate"\s+title=\{entry\.details \? JSON\.stringify\(entry\.details\) : undefined\}\s*>\s*\{entry\.details \? JSON\.stringify\(entry\.details\)\.slice\(0, 80\) : '—'\}/,
    );
    expect(admin).toMatch(/<pre className="mt-1 max-h-56 overflow-auto /);
  });
});

/* ------------------------------------------------------------------ */
/* Confirm action and inbox                                           */
/* ------------------------------------------------------------------ */

describe('confirm-action page and inbox', () => {
  const confirmAction = read('src/pages/ConfirmActionPage.tsx');

  it('wraps long JSON payload lines in the confirm-action card instead of clipping', () => {
    expect(confirmAction).toMatch(
      /<dd className="min-w-0">\s*<pre className="[^"]*\bwhitespace-pre-wrap\b[^"]*\bbreak-words\b[^"]*\[overflow-wrap:anywhere\][^"]*">\s*\{JSON\.stringify\(confirmation\.payload, null, 2\)\}\s*<\/pre>/,
    );
  });

  /* Decision outcome vs. already-resolved notice: the bug stacked both banners. */
  it('renders the decision banner, the already-resolved notice, the expiry notice, and the form as mutually exclusive branches', () => {
    // One ternary chain in a fixed order: a decision taken in this view wins over the resolved
    // state the refetch reports, so the "already" notice can never render beside it.
    expect(confirmAction).toMatch(
      /\{result \? \(\s*<p className="[^"]*" role="status">\s*\{result\}\s*<\/p>\s*\) : resolved \? \(/,
    );
    expect(confirmAction).toMatch(
      /\) : resolved \? \(\s*<p className="[^"]*">\s*This request was already \{confirmation\.resolution\}\.\s*<\/p>\s*\) : expired \? \(/,
    );
    expect(confirmAction).toMatch(
      /\) : expired \? \(\s*<p className="[^"]*">\s*This request expired\. The agent must ask again\.\s*<\/p>\s*\) : \(\s*<div className="space-y-3">/,
    );
    // The old layout closed the result branch with `: null` and rendered `resolved` separately.
    expect(confirmAction).not.toMatch(/\{result\}\s*<\/p>\s*\) : null\}/);
    expect(confirmAction.match(/This request was already \{confirmation\.resolution\}\./g)).toHaveLength(1);
    expect(confirmAction.match(/role="status"/g)).toHaveLength(1);
  });

  it('records a decision locally, refreshes best-effort, and never reports a failed refetch as an error', () => {
    const decide = handlerBody(confirmAction, 'const decide = async');
    expect(decide).toContain('setActionError(null);');
    expect(decide).toContain('await api.decideConfirmation(id, decision, code.trim() || undefined)');
    expect(decide).toContain("'Denied. Nothing was changed.'");
    expect(decide).toMatch(
      /setConfirmation\(\(current\) =>\s*current\s*\? \{ \.\.\.current, resolved_at: Date\.now\(\), resolution: decision === 'approve' \? 'approved' : 'denied' \}\s*: current,?\s*\);/,
    );
    // The optimistic update precedes the refetch, which is wrapped in its own try/catch.
    expect(decide.indexOf('resolved_at: Date.now()')).toBeLessThan(decide.indexOf('await api.confirmation(id)'));
    expect(decide).toMatch(
      /try \{\s*setConfirmation\(await api\.confirmation\(id\)\);\s*\} catch \{[^}]*\}/,
    );
    // The nested catch only swallows the refetch; it must not touch the result or raise an error.
    const refreshCatch = decide.match(/try \{\s*setConfirmation\(await api\.confirmation\(id\)\);\s*\} catch \{([^}]*)\}/)?.[1] ?? '';
    expect(refreshCatch.replace(/\/\/[^\n]*/g, '').trim()).toBe('');
  });

  it('shows a failed decision as an inline alert and keeps the card and code input usable', () => {
    const decide = handlerBody(confirmAction, 'const decide = async');
    const catchBlock = decide.match(/\} catch \(err\) \{([^}]*)\}/)?.[1] ?? '';
    expect(catchBlock).toContain(
      "setActionError(err instanceof ApiError ? err.message : 'Could not record your decision.');",
    );
    // A rejected decide() never escalates to the full-page ErrorPage (that is for load failures).
    expect(decide).not.toContain('setError(');
    expect(catchBlock).not.toContain('setErrorStatus(');
    expect(confirmAction).toContain('const [actionError, setActionError] = useState<string | null>(null);');

    // The alert is styled like the other inline danger notices and lives inside the form branch,
    // after the code input and helper copy, so a mistyped code can be corrected in place.
    const form = between(confirmAction, '<div className="space-y-3">', null);
    expect(form).toMatch(
      /<p\s+className="border border-\[var\(--color-danger\)\] bg-\[var\(--color-danger-soft\)\] px-3 py-2 text-sm text-\[var\(--color-danger\)\]"\s+role="alert"\s+data-testid="confirmation-action-error"\s*>\s*\{actionError\}\s*<\/p>/,
    );
    expect(form).toContain('data-testid="confirmation-code-input"');
    expect(form).toContain("void decide('approve')");
    expect(form).toContain("void decide('deny')");
    expect(form.indexOf('confirmation-code-input')).toBeLessThan(form.indexOf('role="alert"'));
    expect(form.indexOf('role="alert"')).toBeLessThan(form.indexOf("void decide('approve')"));
    expect(form).not.toMatch(/(?<![\w-])rounded(-[a-z0-9[\]-]+)?(?![\w-])/);

    // Only the initial GET still owns the full-page error state.
    expect(confirmAction).toMatch(/if \(error\) \{[\s\S]*?<ErrorPage\s+status=\{status\}/);
    expect(confirmAction).not.toMatch(/if \(actionError\)/);
  });

  it('resets every piece of confirmation state when the route id changes, with a cancellation guard on the load', () => {
    const effect =
      confirmAction.match(/useEffect\(\(\) => \{([\s\S]*?)\n {2}\}, \[id, me\?\.authenticated\]\);/)?.[1] ?? '';
    expect(effect, 'load effect keyed on id and authentication').not.toBe('');
    for (const reset of [
      'setConfirmation(null);',
      'setResult(null);',
      'setActionError(null);',
      'setError(null);',
      'setErrorStatus(null);',
      "setCode('');",
    ]) {
      expect(effect, reset).toContain(reset);
    }
    // Resets run before the early return, so an unauthenticated visitor also starts clean.
    expect(effect.indexOf("setCode('');")).toBeLessThan(effect.indexOf('if (!id || !me?.authenticated) return;'));
    expect(effect).toContain('let cancelled = false;');
    expect(effect).toContain('if (!cancelled) setConfirmation(loaded);');
    expect(effect).toContain('if (cancelled) return;');
    expect(effect).toMatch(/return \(\) => \{\s*cancelled = true;\s*\};/);
    // A decision that settles after navigating to another confirmation is dropped, not shown there.
    expect(effect).toContain('activeIdRef.current = id;');
    const decide = handlerBody(confirmAction, 'const decide = async');
    expect(decide.match(/if \(activeIdRef\.current !== id\) return;/g)).toHaveLength(2);
  });

  it('describes the confirmation code as applying to both approve and deny', () => {
    expect(confirmAction).toContain('prove a human is approving or denying in this browser.');
    expect(confirmAction).toContain('Enter the code shown above to approve or deny.');
    expect(confirmAction).not.toContain('is approving in this browser.');
    expect(confirmAction).not.toContain('above to approve.');
  });

  it('replaces the bare Loading… flashes with structured skeletons', () => {
    expect(confirmAction).toContain("import { SkeletonConfirmationCard } from '../components/Skeleton';");
    expect(confirmAction).toMatch(/if \(!confirmation\) \{\s*return <SkeletonConfirmationCard \/>;\s*\}/);
    expect(confirmAction).not.toMatch(BARE_LOADING);
    expect(confirmAction).not.toContain('Loading confirmation…');

    // The Inbox replaced the retired confirmations list (WEB-9): its skeleton covers the first
    // load and the in-place fetch of the next page.
    const inbox = read('src/pages/ReviewInboxPage.tsx');
    expect(inbox).toContain("import { SkeletonRow } from '../components/Skeleton';");
    expect(inbox).toContain('const [loading, setLoading] = useState(true);');
    expect(inbox).toMatch(
      /\) : loading \|\| surface === 'filling' \? \([\s\S]{0,400}?data-testid="inbox-skeleton"[\s\S]{0,200}?<SkeletonRow \/>/,
    );
    expect(inbox).toMatch(/aria-label=\{loading \? 'Loading inbox…' : 'Loading more…'\}\s+aria-busy="true"/);
    expect(inbox).not.toMatch(BARE_LOADING);
  });

  it('uses the page skeleton as the route Suspense fallback', () => {
    const app = read('src/App.tsx');
    expect(app).toContain("import { SkeletonPage } from './components/Skeleton';");
    expect(app).toMatch(/<Suspense fallback=\{<SkeletonPage \/>\}>\s*<Routes>/);
  });

  it('builds every page skeleton as a labelled status region with screen-reader-only text', () => {
    const skeleton = read('src/components/Skeleton.tsx');
    const pageSkeletons: Array<[name: string, testId: string, next: string | null]> = [
      ['SkeletonPage', 'skeleton-page', 'export function SkeletonAdminPage('],
      ['SkeletonAdminPage', 'skeleton-admin-page', 'export function SkeletonConfirmationCard('],
      ['SkeletonConfirmationCard', 'skeleton-confirmation-card', null],
    ];
    for (const [name, testId, next] of pageSkeletons) {
      const body = between(skeleton, `export function ${name}(`, next);
      expect(body, `${name} is a status region`).toContain(`role="status" data-testid="${testId}"`);
      expect(body, `${name} keeps an assistive-text label`).toContain('<span className="sr-only">Loading…</span>');
      expect(body, `${name} hides its decorative blocks`).toContain('<div aria-hidden="true"');
      const visible = body.replace('<span className="sr-only">Loading…</span>', '');
      expect(visible, `${name} has no visible Loading… text`).not.toContain('Loading…');
      expect(body, `${name} draws placeholder blocks`).toMatch(/className="skeleton /);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

describe('settings API tokens and sessions', () => {
  it('copies a newly minted token secret in one click with Copied feedback', () => {
    expect(settings).toContain("import { copyToClipboard } from '../lib/handoff';");
    expect(settings).toMatch(
      /<span aria-live="polite">\s*<button\s+type="button"\s+data-testid="copy-new-token"\s+onClick=\{\(\) => void copyToClipboard\(newToken\)\.then\(\(ok\) => setCopiedToken\(ok\)\)\}/,
    );
    expect(settings).toContain("{copiedToken ? 'Copied' : 'Copy'}");
    // The confirmation resets when another secret is minted and fades two seconds later.
    expect(settings).toMatch(/useEffect\(\(\) => \{\s*setCopiedToken\(false\);\s*\}, \[newToken\]\);/);
    expect(settings).toContain('window.setTimeout(() => setCopiedToken(false), 2000)');
  });

  const revokeDialogs = [
    {
      open: 'pendingRevokeToken !== null',
      dialog: 'revoke-token-dialog',
      title: 'Revoke API token',
      confirm: 'revoke-token-confirm',
      cancel: 'revoke-token-cancel',
      action: 'confirmRevokeToken',
      button: 'Revoke token',
    },
    {
      open: 'pendingRevokeSession !== null',
      dialog: 'revoke-session-dialog',
      title: 'Revoke session',
      confirm: 'revoke-session-confirm',
      cancel: 'revoke-session-cancel',
      action: 'confirmRevokeSession',
      button: 'Revoke session',
    },
  ];

  it.each(revokeDialogs)('asks for confirmation before: $title', (expected) => {
    const dialog = between(settings, `open={${expected.open}}`, '</Dialog.Root>');
    expect(dialog).toContain(`data-testid="${expected.dialog}"`);
    expect(dialog).toMatch(new RegExp(`<Dialog\\.Title[\\s\\S]*?>\\s*${expected.title}\\s*</Dialog\\.Title>`));
    expect(dialog).toContain('<Dialog.Description');
    expect(dialog).toContain('<Dialog.Close asChild>');
    expect(dialog).toContain(`data-testid="${expected.cancel}"`);
    expect(dialog).toMatch(
      new RegExp(`onClick=\\{\\(\\) => void ${expected.action}\\(\\)\\}\\s+data-testid="${expected.confirm}"`),
    );
    expect(dialog).toContain(`{revokingItem ? 'Revoking…' : '${expected.button}'}`);
    // Nothing inside the dialog calls the API directly; the confirm handler does.
    expect(dialog).not.toContain('api.');
  });

  it('only arms the dialogs from the lists; the revoke API calls live in the confirm handlers', () => {
    expect(settings).toContain('onClick={() => setPendingRevokeToken(token)}');
    expect(settings).toContain('onClick={() => setPendingRevokeSession(session)}');
    expect(settings).not.toMatch(/onClick=\{[^}]*api\.revoke(Token|Session)\(/);
    expect(handlerBody(settings, 'const confirmRevokeToken = async')).toContain(
      'api.revokeToken(pendingRevokeToken.id)',
    );
    expect(handlerBody(settings, 'const confirmRevokeSession = async')).toContain(
      'api.revokeSession(pendingRevokeSession.id)',
    );
    const sessionDialog = between(settings, 'open={pendingRevokeSession !== null}', '</Dialog.Root>');
    expect(sessionDialog).toContain('This is your current session');
  });
});

/* ------------------------------------------------------------------ */
/* Share dialog                                                        */
/* ------------------------------------------------------------------ */

describe('share dialog validation and disabled toggles', () => {
  const share = read('src/components/ShareDialog.tsx');

  it('shows an inline error for an empty or invalid invite email and stops before the request', () => {
    const inviteEmail = handlerBody(share, 'const inviteEmail = async');
    expect(inviteEmail).toContain("setEmailError('Enter an email address.')");
    expect(inviteEmail).toMatch(
      /if \(!EMAIL_RE\.test\(value\)\) \{\s*setEmailError\('Enter a valid email address\.'\);\s*return;/,
    );
    const beforeSubmit = inviteEmail.slice(0, inviteEmail.indexOf('await submitGrant('));
    expect(beforeSubmit.match(/return;/g)?.length).toBe(2);
  });

  it('shows an inline error for an empty group name and stops before the request', () => {
    const inviteGroup = handlerBody(share, 'const inviteGroup = async');
    expect(inviteGroup).toContain("setGroupError('Enter a group name.')");
    expect(inviteGroup.indexOf('return;')).toBeLessThan(inviteGroup.indexOf('await submitGrant('));
  });

  it('ties each inline alert to its input and clears it on the next edit', () => {
    expect(share).toMatch(
      /aria-invalid=\{emailError \? true : undefined\}\s+aria-describedby=\{emailError \? 'share-email-error' : undefined\}/,
    );
    expect(share).toMatch(
      /<p id="share-email-error" role="alert" className="[^"]*text-\[var\(--color-danger\)\]"\s*>\s*\{emailError\}/,
    );
    expect(share).toMatch(
      /aria-invalid=\{groupError \? true : undefined\}\s+aria-describedby=\{groupError \? 'share-group-error' : undefined\}/,
    );
    expect(share).toMatch(/<p id="share-group-error" role="alert"/);
    expect(share).toMatch(/setEmail\(event\.target\.value\);\s*setEmailError\(null\);/);
    expect(share).toMatch(/setGroupName\(event\.target\.value\);\s*setGroupError\(null\);/);
    // An invalid field is outlined in red; a valid one keeps the normal border. The refined
    // stylesheet keeps `.rs-input`'s default border and appends the danger modifier only on error.
    expect(share).toContain("className={`rs-input ${emailError ? '!border-[var(--color-danger)]' : ''}`}");
    expect(share).toContain("className={`rs-input ${groupError ? '!border-[var(--color-danger)]' : ''}`}");
  });

  it('makes disabled checkboxes look disabled', () => {
    const publicToggle = between(share, 'data-disabled={publicLinkDisabled', '/>');
    expect(publicToggle).toContain('checked={publicLink}');
    expect(publicToggle).toContain('disabled={publicLinkDisabled}');
    const embedToggle = between(share, 'data-disabled={embedDisabled', '/>');
    expect(embedToggle).toContain('checked={embedEnabled}');
    expect(embedToggle).toContain('disabled={embedDisabled}');
    // The refined option row marks its label with `data-disabled`, and the stylesheet dims the
    // row and mutes its title so the disabled state is still visible, not only semantic.
    const shareStyles = read('src/components/share.css');
    expect(shareStyles).toMatch(/\.rs-option\[data-disabled='true'\] \{\s*opacity: 0\.6;\s*\}/);
    expect(shareStyles).toMatch(
      /\.rs-option\[data-disabled='true'\] \.rs-option-title \{\s*color: var\(--color-muted\);\s*\}/,
    );
  });
});

/* ------------------------------------------------------------------ */
/* Artifact editor                                                     */
/* ------------------------------------------------------------------ */

describe('artifact editor unsaved-edit guard', () => {
  const artifact = read('src/pages/ArtifactPage.tsx');
  const editorActions = read('src/pages/artifact/useArtifactEditorActions.ts');

  it('guards raw source independently of collaboration and distinguishes cleared from untouched drafts', () => {
    expect(editorActions).toContain('const hasUnsavedChanges = hasLocalDraft(');
    const raw = { rawOpen: true, editing: false, isCollab: true, version: { content: 'saved' }, draft: '' };
    expect(hasLocalDraft(raw)).toBe(true);
    expect(hasLocalDraft({ ...raw, draft: 'saved' })).toBe(false);
    expect(hasLocalDraft({ ...raw, isCollab: false })).toBe(true);
    const inline = { ...raw, rawOpen: false, editing: true };
    expect(hasLocalDraft(inline)).toBe(false);
    expect(hasLocalDraft({ ...inline, isCollab: false })).toBe(true);
    expect(hasLocalDraft({ ...inline, editing: false, isCollab: false })).toBe(false);
  });

  it('offers Save & exit, Discard changes, or Keep editing on every exit path', () => {
    const dialog = between(artifact, 'data-testid="unsaved-edits-dialog"', '</Dialog.Content>');
    expect(dialog).toMatch(/<Dialog\.Title[\s\S]*?>\s*Unsaved changes\s*<\/Dialog\.Title>/);
    expect(dialog).toMatch(/<Dialog\.Close asChild>\s*<button\s+type="button"\s+data-testid="unsaved-keep-editing"/);
    expect(dialog).toContain('Keep editing');
    expect(dialog).toMatch(/onClick=\{performExitEditMode\}\s+data-testid="unsaved-discard"/);
    expect(dialog).toContain('Discard changes');
    expect(dialog).toMatch(
      /setUnsavedDialogOpen\(false\);\s*guardedSave\(\);\s*\}\}\s+disabled=\{saveState === 'saving' \|\| draftJsonError !== null\}\s+data-testid="unsaved-save-exit"/,
    );
    expect(dialog).toContain("{saveState === 'saving' ? 'Saving…' : 'Save &amp; exit'}");

    // `exitEditMode` opens the dialog instead of dropping the draft…
    expect(editorActions).toMatch(
      /const exitEditMode = useCallback\(\(\): void => \{\s*if \(hasUnsavedChanges\) \{\s*setUnsavedDialogOpen\(true\);\s*return;\s*\}\s*performExitEditMode\(\);/,
    );
    // …and is the single exit path used by Done, the editor toolbars, the `e` shortcut, and the command palette.
    // Edit/Done live in the refined More menu; the row keeps the same `exit-edit-mode` hook and handler.
    expect(artifact).toMatch(
      /label=\{editing \? 'Done editing' : 'Edit artifact'\}[\s\S]{0,400}?testId=\{editing \? 'exit-edit-mode' : 'enter-edit-mode'\}[\s\S]{0,200}?onSelect=\{\(\) => \(editing \? exitEditMode\(\) : setEditing\(true\)\)\}/,
    );
    expect((artifact.match(/onDone: exitEditMode,/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(artifact).toMatch(/case 'e':[\s\S]{0,200}if \(editing\) exitEditMode\(\);/);
    expect(artifact).toMatch(/run: \(\) => \(editing \? exitEditMode\(\) : setEditing\(true\)\),/);
  });

  it('prompts before leaving the tab while there are unsaved edits', () => {
    expect(editorActions).toMatch(
      /useEffect\(\(\) => \{\s*if \(!hasUnsavedChanges\) return;\s*const onBeforeUnload = \(event: BeforeUnloadEvent\): void => \{\s*event\.preventDefault\(\);\s*event\.returnValue = '';\s*\};\s*window\.addEventListener\('beforeunload', onBeforeUnload\);\s*return \(\) => window\.removeEventListener\('beforeunload', onBeforeUnload\);\s*\}, \[hasUnsavedChanges\]\);/,
    );
  });
});

/* ------------------------------------------------------------------ */
/* Shared primitives                                                   */
/* ------------------------------------------------------------------ */

describe('scroll affordances and disabled controls', () => {
  it('gives CurioSelect a tall, visibly scrollable list with a "Scroll for more" cue', () => {
    const select = read('src/components/CurioSelect.tsx');
    expect(select).toContain('max-h-[min(28rem,60vh)]');
    expect(select).not.toContain('max-h-64');
    expect(select).toMatch(
      /ref=\{setListElement\}\s+onScroll=\{measure\}\s+data-can-scroll-down=\{canScrollDown \? 'true' : 'false'\}\s+className="curio-scrollbar min-h-0 flex-1 scroll-pb-6 overflow-y-auto p-1"/,
    );
    expect(select).toContain('const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;');
    expect(select).toContain('setCanScrollDown(remaining > OVERFLOW_EPSILON)');
    expect(select).toMatch(
      /\{canScrollDown \? \([\s\S]{0,500}data-testid="curio-select-scroll-cue"[\s\S]{0,400}Scroll for more/,
    );
    // The cue is decorative and out of flow, so it never hides the last option.
    expect(select).toMatch(
      /data-testid="curio-select-scroll-cue"\s+className="pointer-events-none absolute inset-x-0 bottom-0/,
    );
    expect(select).toContain('new ResizeObserver(measure)');
    // The Gallery "Filter by type" list (every artifact type) is the list that used to clip.
    expect(gallery).toMatch(/<CurioSelect\s+id="gallery-type"\s+aria-label="Filter by type"/);
  });

  it('gives wide tables a visible scrollbar plus edge fades and a scroll hint', () => {
    const scrollArea = read('src/components/ScrollArea.tsx');
    expect(scrollArea).toMatch(
      /ref=\{setScrollElement\}\s+data-testid=\{testId\}\s+data-can-scroll-left=\{canScrollLeft \? 'true' : 'false'\}\s+data-can-scroll-right=\{canScrollRight \? 'true' : 'false'\}\s+role=\{ariaLabel \? 'region' : undefined\}\s+aria-label=\{ariaLabel\}\s+tabIndex=\{ariaLabel && overflows \? 0 : undefined\}\s+onScroll=\{measure\}\s+className="curio-scrollbar overflow-x-auto"/,
    );
    expect(scrollArea).toContain('const maxScrollLeft = element.scrollWidth - element.clientWidth;');
    expect(scrollArea).toMatch(
      /data-testid="scroll-fade-left"\s+className="curio-scroll-fade-left absolute inset-y-0 left-0 w-8"/,
    );
    expect(scrollArea).toMatch(
      /data-testid="scroll-fade-right"\s+className="curio-scroll-fade-right absolute inset-y-0 right-0 w-8"/,
    );
    expect(scrollArea).toMatch(/data-testid="scroll-hint"\s+className=\{`pointer-events-none absolute top-0/);
    // Re-measures on every commit (rows arrive without resizing the port) and on resize.
    expect(scrollArea).toMatch(/useEffect\(\(\) => \{\s*measure\(\);\s*\}\);/);
    expect(scrollArea).toContain('new ResizeObserver(measure)');
  });

  it('styles the scrollbar, the edge fades, and disabled checkboxes in the stylesheet', () => {
    expect(styles).toMatch(
      /\.curio-scrollbar\s*\{[^}]*scrollbar-width:\s*thin;[^}]*scrollbar-color:\s*var\(--color-line-strong\) var\(--color-surface-weak\);/,
    );
    expect(styles).toMatch(
      /@supports not \(scrollbar-color: auto\)[\s\S]*?\.curio-scrollbar::-webkit-scrollbar\s*\{[^}]*width:\s*10px;[^}]*height:\s*10px;/,
    );
    expect(styles).toMatch(
      /\.curio-scroll-fade-left\s*\{[^}]*pointer-events:\s*none;[^}]*linear-gradient\(to left, transparent, var\(--color-surface\)\);/,
    );
    expect(styles).toMatch(
      /\.curio-scroll-fade-right\s*\{[^}]*pointer-events:\s*none;[^}]*linear-gradient\(to right, transparent, var\(--color-surface\)\);/,
    );
    expect(styles).toMatch(/input\[type='checkbox'\]:disabled\s*\{[^}]*cursor:\s*not-allowed;[^}]*opacity:\s*0\.45;/);
  });
});

/**
 * Personal review inbox (`/inbox`): the API client at the `fetch` boundary, the pure row/page
 * helpers, and the wiring — pinned as source-level invariants in the style of
 * `review-targets.test.ts`: a dismissal changes the list only after the server accepted it and
 * is offered for mentions only, every visit reloads, each row links to the server-authored
 * exact destination, and the confirmation decision (code, approve/deny) stays on `/confirm/:id`.
 *
 * The Inbox is also the single confirmation queue (WEB-9): the standalone `/confirmations` list
 * is retired, its URL redirects here with history replacement, and the live pending-confirmation
 * count moved onto the Inbox navigation link.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, type InboxItem, type InboxPage } from '../src/lib/api';
import { isNavActive } from '../src/components/Layout';
import {
  INBOX_PAGE_SIZE,
  formatInboxTime,
  inboxKindLabel,
  inboxSurface,
  mergeInboxPage,
  withoutDismissed,
} from '../src/pages/ReviewInboxPage';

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

/** Source of an arrow-function handler, from its declaration through its matching closing brace. */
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

const UUID_A = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const UUID_B = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';

function item(kind: InboxItem['kind'], id: string, extra: Partial<InboxItem> = {}): InboxItem {
  return {
    kind,
    id,
    created_at: 1_700_000_000_000,
    artifact_slug: 'roadmap',
    artifact_title: 'Roadmap',
    label: kind === 'proposal' ? 'Tidy copy' : 'Roadmap',
    reason: 'You were mentioned by dana@example.com.',
    url: kind === 'mention' ? `/a/roadmap?comment=${id}` : `/a/roadmap?proposals=1&proposal=${id}`,
    actor_email: 'dana@example.com',
    actor_via: 'web',
    expires_at: null,
    ...extra,
  };
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------------ */
/* API client                                                          */
/* ------------------------------------------------------------------ */

describe('api.inbox', () => {
  it('requests the first page with the page size and sends cookies only', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { items: [], next_cursor: null }));
    vi.stubGlobal('fetch', fetchSpy);
    await expect(api.inbox({ limit: INBOX_PAGE_SIZE })).resolves.toEqual({ items: [], next_cursor: null });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/v1/inbox?limit=${INBOX_PAGE_SIZE}`);
    // A plain GET (no method override) with the session cookie only.
    expect(init.method).toBeUndefined();
    expect(init).toMatchObject({ credentials: 'same-origin' });
    // No token or authorization header: the inbox is a browser-session surface.
    expect(new Headers(init.headers).has('authorization')).toBe(false);
  });

  it('passes the opaque cursor through unchanged and encodes it as a query value', async () => {
    const cursor = 'eyJ1IjoxNzAwMDAwMDAwMDAwLCJpIjoiYWJjIn0';
    const fetchSpy = vi.fn(async () => jsonResponse(200, { items: [item('mention', UUID_A)], next_cursor: null }));
    vi.stubGlobal('fetch', fetchSpy);
    const page: InboxPage = await api.inbox({ limit: INBOX_PAGE_SIZE, cursor });
    expect(page.items.map((row) => row.id)).toEqual([UUID_A]);
    const [url] = fetchSpy.mock.calls[0] as [string];
    expect(url).toBe(`/api/v1/inbox?limit=${INBOX_PAGE_SIZE}&cursor=${cursor}`);
    // Without a cursor the parameter is omitted entirely (the server rejects `cursor=`).
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { items: [], next_cursor: null })),
    );
    await api.inbox({ limit: INBOX_PAGE_SIZE, cursor: null });
    expect((vi.mocked(fetch).mock.calls[0] as [string])[0]).toBe(`/api/v1/inbox?limit=${INBOX_PAGE_SIZE}`);
  });

  it('raises the shared ApiError with the server message when the inbox cannot be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(401, { error: 'authentication_required', message: 'Sign in to view your inbox.' })),
    );
    const error = await api.inbox().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, code: 'authentication_required', message: 'Sign in to view your inbox.' });
  });
});

describe('api.dismissInboxMention', () => {
  it('sends DELETE to the mention route and returns the acknowledged id', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, id: UUID_A }));
    vi.stubGlobal('fetch', fetchSpy);
    await expect(api.dismissInboxMention(UUID_A)).resolves.toEqual({ ok: true, id: UUID_A });
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/v1/inbox/mentions/${UUID_A}`);
    expect(init).toMatchObject({ method: 'DELETE', credentials: 'same-origin' });
  });

  it('surfaces a refusal (a mention the caller no longer receives) as an ApiError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(404, { error: 'not_found', message: 'Mention not found.' })));
    const error = await api.dismissInboxMention(UUID_B).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, code: 'not_found', message: 'Mention not found.' });
  });
});

/* ------------------------------------------------------------------ */
/* Row and page helpers                                                */
/* ------------------------------------------------------------------ */

describe('inbox helpers', () => {
  it('labels each kind for its chip', () => {
    expect(inboxKindLabel('mention')).toBe('Mention');
    expect(inboxKindLabel('proposal')).toBe('Proposal');
    expect(inboxKindLabel('confirmation')).toBe('Confirmation');
  });

  it('shows compact relative times and falls back to a date past a month', () => {
    const now = 1_700_000_000_000;
    expect(formatInboxTime(now, now)).toBe('just now');
    expect(formatInboxTime(now - 5 * 60_000, now)).toBe('5m ago');
    expect(formatInboxTime(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatInboxTime(now - 2 * 86_400_000, now)).toBe('2d ago');
    // A clock skew (an item stamped slightly in the future) never yields a negative age.
    expect(formatInboxTime(now + 1_000, now)).toBe('just now');
    expect(formatInboxTime(now - 40 * 86_400_000, now)).toBe(new Date(now - 40 * 86_400_000).toLocaleDateString());
  });

  it('removes exactly the dismissed mention and keeps every other row in place', () => {
    const mention = item('mention', UUID_A);
    const proposal = item('proposal', UUID_B);
    const confirmation = item('confirmation', 'c-1', { url: '/confirm/c-1' });
    const list = [confirmation, proposal, mention];
    expect(withoutDismissed(list, UUID_A)).toEqual([confirmation, proposal]);
    expect(withoutDismissed(list, 'missing')).toEqual(list);
    // The input is never mutated.
    expect(list).toHaveLength(3);
  });

  it('appends the next page without repeating a row the cursor already delivered', () => {
    const first = [item('proposal', 'p-2'), item('proposal', 'p-1')];
    const second = [item('proposal', 'p-1'), item('mention', UUID_A)];
    expect(mergeInboxPage(first, second).map((row) => row.id)).toEqual(['p-2', 'p-1', UUID_A]);
    expect(mergeInboxPage(first, [])).toEqual(first);
    expect(mergeInboxPage(first, [])).not.toBe(first);
  });

  it('shows the empty state only once every page is exhausted', () => {
    const quiet = { loading: false, error: null, count: 0, hasMore: false, loadMoreError: null };
    expect(inboxSurface(quiet)).toBe('empty');
    // The first load and a failed first load win over everything else.
    expect(inboxSurface({ ...quiet, loading: true })).toBe('loading');
    expect(inboxSurface({ ...quiet, error: 'Backend down.' })).toBe('error');
    // Rows on screen.
    expect(inboxSurface({ ...quiet, count: 3 })).toBe('list');
    expect(inboxSurface({ ...quiet, count: 3, hasMore: true, loadMoreError: 'Later page failed.' })).toBe('list');
    // Every visible row dismissed while later pages remain: fetch the next page in place, and
    // never claim the inbox is empty — not even while that fetch is in flight or after it failed.
    expect(inboxSurface({ ...quiet, hasMore: true })).toBe('filling');
    expect(inboxSurface({ ...quiet, hasMore: true, loadMoreError: 'Backend down.' })).toBe('none');
  });
});

/* ------------------------------------------------------------------ */
/* Wiring: route, navigation, page                                     */
/* ------------------------------------------------------------------ */

describe('inbox route and navigation', () => {
  it('lazy-loads the inbox page on /inbox inside the signed-in layout', () => {
    const app = read('src/App.tsx');
    expect(app).toContain(
      "const ReviewInboxPage = lazy(() =>\n  import('./pages/ReviewInboxPage').then((m) => ({ default: m.ReviewInboxPage })),\n);",
    );
    expect(app).toContain('<Route path="/inbox" element={<ReviewInboxPage me={me} />} />');
  });

  it('redirects the retired /confirmations list to the inbox with history replacement', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('<Route path="/confirmations" element={<Navigate to="/inbox" replace />} />');
    // The duplicate list is gone entirely: no lazy chunk and no page module.
    expect(app).not.toContain('ConfirmationsPage');
    expect(existsSync(`${webRoot}src/pages/ConfirmationsPage.tsx`)).toBe(false);
  });

  it('leaves the /confirm/:id decision route in place', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('<Route path="/confirm/:id" element={<ConfirmActionPage me={me} />} />');
  });

  it('lists Inbox as the only queue in the primary navigation, which is shown to signed-in users only', () => {
    const layout = read('src/components/Layout.tsx');
    expect(layout).toContain("{ to: '/inbox', label: 'In review' },");
    // No second queue: neither the desktop rail nor the mobile drawer offers Confirmations.
    expect(layout).not.toContain("to: '/confirmations'");
    expect(layout).not.toContain("label: 'Confirmations'");
    // The nav model feeds both the desktop rail and the mobile drawer through one list.
    expect(layout).toContain('const navItems = useNavItems();');
    expect(layout).toContain('const showPrimaryNav = me !== null;');
    expect(layout.match(/navItems\.map\(\(item, index\)/g)?.length).toBe(2);
    expect(layout).toContain('navItems={navItems}');
  });

  it('moves the pending-confirmation count onto the In review link in both the rail and the drawer', () => {
    const layout = read('src/components/Layout.tsx');
    expect(layout.match(/pendingCount=\{item\.to === '\/inbox' \? pendingCount : 0\}/g)?.length).toBe(2);
    expect(layout).not.toMatch(/pendingCount=\{item\.to === '(?!\/inbox)/);
    // The count is of live confirmations only, never of mentions or proposals.
    const refresh = handlerBody(layout, 'const refreshConfirmations = useCallback(async');
    expect(refresh).toContain('const result = await api.confirmations();');
    expect(refresh).toContain('result.confirmations.filter((item) => item.resolved_at === null).length');
    // Refreshed on route change, window focus, and a 30s poll, so the count is live.
    expect(layout).toMatch(/\}, \[refreshConfirmations, location\.pathname\]\);/);
    expect(layout).toContain('window.setInterval(() => void refreshConfirmations(), 30_000);');
  });

  it('explains what the count means to assistive technology and to sighted users', () => {
    const layout = read('src/components/Layout.tsx');
    expect(layout).toContain(
      "const pendingText = `${pendingCount} confirmation${pendingCount === 1 ? '' : 's'} waiting for your review`;",
    );
    // The link's accessible name carries the count and what it counts, in both rail states (the
    // collapsed label is screen-reader-only as a whole, so the same span serves it).
    expect(layout).toMatch(/\{label\}\s*\{showPending \? <span className="sr-only"> \(\{pendingText\}\)<\/span> : null\}/);
    // The visible badge keeps its bare number under the preserved test id, is hidden from assistive
    // technology (the name already says it), and repeats the sentence as a tooltip.
    expect(layout).toMatch(
      /<span\s+aria-hidden="true"\s+className="[^"]*grid min-w-5 place-items-center[^"]*bg-\[var\(--color-warning\)\][^"]*"\s+data-testid=\{showTestId \? 'confirmations-badge' : undefined\}\s+title=\{pendingText\}\s*>\s*\{pendingCount\}\s*<\/span>/,
    );
    // The collapsed rail keeps its corner dot, also purely visual.
    expect(layout).toMatch(
      /<span\s+aria-hidden="true"\s+className="absolute right-1 top-1 h-2 w-2 bg-\[var\(--color-warning\)\]"\s+data-testid=\{showTestId \? 'confirmations-badge' : undefined\}\s*\/>/,
    );
    // The old, unexplained "(N pending)" suffix is gone.
    expect(layout).not.toContain('pending)`');
  });

  it('offers Inbox instead of Confirmations in the command palette', () => {
    const palette = read('src/components/CommandPalette.tsx');
    expect(palette).toContain(
      "{ to: '/inbox', label: 'Go to Inbox', keywords: 'mentions proposals confirmations pending approvals review hl2' },",
    );
    // "confirmations" and "confirm" still find the queue, but nothing navigates to the retired URL.
    expect(palette).not.toContain("to: '/confirmations'");
    expect(palette).not.toContain('Go to Confirmations');
  });

  it('points the share dialog\u2019s pending-confirmation notices at the Inbox', () => {
    const share = read('src/components/ShareDialog.tsx');
    expect(share).toContain(
      "setNotice('This share needs your confirmation. Review it in your Inbox to approve it.');",
    );
    expect(share).toContain(
      "setNotice('Enabling the public link needs your confirmation. Review it in your Inbox.');",
    );
    expect(share).not.toMatch(/Confirmations/);
  });
});

/* ------------------------------------------------------------------ */
/* Refined shell: rail, user menu, artifact chrome                     */
/* ------------------------------------------------------------------ */

describe('refined workspace rail', () => {
  it('marks the current workspace filter from the path and its scope query, not just the path', () => {
    expect(isNavActive('/', '/', '')).toBe(true);
    // Starred and Shared are their own filters: All artifacts must not stay current.
    expect(isNavActive('/', '/?starred=1', '')).toBe(false);
    expect(isNavActive('/', '/?starred=1', '?starred=1')).toBe(true);
    expect(isNavActive('/', '/', '?starred=1')).toBe(false);
    expect(isNavActive('/', '/?scope=shared', '?scope=shared')).toBe(true);
    expect(isNavActive('/', '/?scope=shared', '?scope=owned&starred=1')).toBe(false);
    // A folder lives under All artifacts, so filing context keeps that filter current.
    expect(isNavActive('/', '/', '?folder=abc')).toBe(true);
    // Route destinations ignore the query and match nested paths.
    expect(isNavActive('/inbox', '/inbox', '')).toBe(true);
    expect(isNavActive('/settings', '/settings', '?tab=1')).toBe(true);
    expect(isNavActive('/', '/inbox', '')).toBe(false);
  });

  it('renders the wordmark, both Refined sections and the collapsible 195px rail', () => {
    const layout = read('src/components/Layout.tsx');
    expect(layout).toContain("const LG_QUERY = '(min-width: 900px)';");
    expect(layout).toContain("'curio.nav.collapsed'");
    // Wordmark: primary-fill tile with a white Layers glyph and the mono 22px lockup.
    expect(layout).toMatch(/bg-\[var\(--color-primary\)\][^`]*Layers/);
    expect(layout).toMatch(/text-\[22px\] lowercase leading-none tracking-\[-0\.075em\]/);
    expect(layout).toMatch(/fontWeight: 720/);
    // Sections: WORKSPACE (four filters) above FOLDERS (the page portal slot).
    expect(layout).toContain('>Workspace</p>');
    expect(layout).toContain('>Folders</p>');
    expect(layout.match(/className="eyebrow mx-\[9px\] mb-\[10px\] mt-8 group-data-collapsed:hidden"/g)?.length).toBe(2);
    expect(layout).toContain('data-testid="nav-rail-extras"');
    // Geometry: 195px (176px at <= 1130px), 66px collapsed, persisted preference.
    expect(layout).toMatch(/w-\[195px\][^"]*max-\[1130px\]:w-\[176px\]/);
    expect(layout).toMatch(/data-collapsed:w-\[66px\]/);
    // No desktop top header for signed-in library routes: the compact header is < 900px only.
    expect(layout).toContain("' max-[899px]:block min-[900px]:hidden'");
    // Counts only where data already exists: the In review link only.
    expect(layout.match(/pendingCount=\{item\.to === '\/inbox' \? pendingCount : 0\}/g)?.length).toBe(2);
  });

  it('reaches every account utility from the user block menu', () => {
    const layout = read('src/components/Layout.tsx');
    const account = between(layout, 'function AccountMenu(', 'function MobileNavDrawer(');
    expect(account).toContain('data-testid="nav-account"');
    expect(account).toContain('Settings');
    expect(account).toContain('Command palette');
    expect(account).toContain('Keyboard shortcuts');
    expect(account).toContain('Sign out');
    // Theme is a four-way radio group, with the preserved trigger-item test id.
    expect(account).toContain('data-testid="theme-cycle-button"');
    expect(account).toMatch(/THEME_CYCLE\.map/);
    expect(account).toMatch(/<DropdownMenu\.RadioGroup value=\{preference\}/);
    // Operator and Sign out are gated, never rendered unconditionally.
    expect(account).toMatch(/\{isOperator \? \(/);
    expect(account).toContain('<Link to="/admin">');
    expect(account).toMatch(/\{onSignOut \? \(/);
    expect(account).toMatch(/isOperator \? 'Operator' : 'Member'/);
  });

  it('keeps the artifact top-bar slot neutral and paints the comment aside as the context pane', () => {
    const layout = read('src/components/Layout.tsx');
    expect(layout).toContain('data-testid="artifact-top-bar" className="w-full"');
    expect(layout).toMatch(
      /data-context-pane[\s\S]{0,400}w-\[29%\] min-w-\[270px\][^`]*rounded-\[var\(--radius-control\)\] border border-\[var\(--color-line\)\] bg-\[var\(--color-surface\)\] p-\[18px\]/,
    );
    expect(layout).toContain('gap-[26px]');
    // Below 900px the same rail content still opens in the slide-over drawer.
    expect(layout).toContain('<SideRailDrawer');
  });
});

describe('refined folder tree', () => {
  it('drops its own heading and matches the workspace rows while keeping DnD and test ids', () => {
    const tree = read('src/components/FolderTree.tsx');
    // The rail's FOLDERS eyebrow (and the small-screen drawer title) labels the panel.
    expect(tree).not.toMatch(/<h2[^>]*>\s*Folders\s*<\/h2>/);
    expect(tree).toContain('data-testid="folder-tree"');
    expect(tree).toContain('data-testid="folder-root-drop"');
    expect(tree).toContain('data-folder-name={folder.name}');
    expect(tree).toContain('aria-label="Folders"');
    // Rows: 40px, 13px label, mono 11px count, tint fill for the current folder.
    expect(tree).toMatch(/min-h-10[^`]*rounded-\[var\(--radius-control\)\][^`]*text-\[13px\]/);
    expect(tree).toMatch(/bg-\[var\(--color-tint\)\] font-medium text-\[var\(--color-accent\)\]/);
    expect(tree).toMatch(/font-mono text-\[11px\] text-\[var\(--color-muted\)\]/);
    expect(tree).toContain('ARTIFACT_DRAG_MIME');
    expect(tree).toContain('FOLDER_DRAG_MIME');
  });

  it('keeps the collapsed coarse-pointer rail wide enough for 44px targets', () => {
    const touch = read('src/touch.css');
    expect(touch).toMatch(/\[data-app-nav\]:not\(\[data-collapsed\]\) \{ width: 15rem; \}/);
    expect(touch).toMatch(/\[data-app-nav\]\[data-collapsed\] \{ padding-inline: 0\.5rem; \}/);
  });
});

describe('inbox page', () => {
  const page = read('src/pages/ReviewInboxPage.tsx');

  it('keeps unauthenticated visitors on the 401 page without requesting anything', () => {
    expect(page).toContain("import { ErrorPage } from '../components/ErrorPage';");
    expect(page).toContain('if (!me?.authenticated) {\n    return <ErrorPage status={401} authenticated={false} />;\n  }');
    const effect = between(page, '// Refresh on every visit', 'const dismiss = async');
    expect(effect).toContain('if (!me?.authenticated) return;');
  });

  it('reloads on every visit: the mount, a changed session, and a same-route navigation', () => {
    const effect = between(page, '// Refresh on every visit', 'const dismiss = async');
    expect(effect).toContain('}, [me?.authenticated, load, location.key]);');
    expect(page).toContain("import { Link, useLocation } from 'react-router-dom';");
    expect(page).toContain('const location = useLocation();');
  });

  it('offers a dismissal for mentions only and changes the list only after the write succeeded', () => {
    const dismiss = handlerBody(page, 'const dismiss = async');
    expect(dismiss).toContain("if (item.kind !== 'mention') return;");
    expect(dismiss).toContain('await api.dismissInboxMention(item.id);');
    // The row leaves only once the server accepted the dismissal, and every page fetched
    // from here on is filtered through the dismissed set so it can never come back.
    expect(dismiss.indexOf('await api.dismissInboxMention(item.id);')).toBeLessThan(
      dismiss.indexOf('dismissedRef.current = new Set(dismissedRef.current).add(item.id);'),
    );
    expect(dismiss.indexOf('await api.dismissInboxMention(item.id);')).toBeLessThan(
      dismiss.indexOf('setItems((current) => withoutDismissed(current, item.id));'),
    );
    expect(dismiss).toContain("announce('Mention dismissed.');");
    // A failed dismissal keeps the row and reports why, with a retry.
    const catchBlock = dismiss.match(/\} catch \(err: unknown\) \{([\s\S]*?)\n {4}\}/)?.[1] ?? '';
    expect(catchBlock).toContain("[item.id]: errorMessage(err, 'Could not dismiss this mention.'),");
    expect(catchBlock).not.toContain('withoutDismissed(');
    // The button itself is rendered for mentions only.
    expect(page).toContain('const isMention = item.kind === \'mention\';');
    expect(page).toMatch(/\{isMention \? \(\s*<button[\s\S]{0,200}data-testid="inbox-dismiss"/);
    // The button is disabled while its request is in flight.
    const button = between(page, 'data-testid="inbox-dismiss"', '{dismissing ?');
    expect(button).toContain('disabled={dismissing}');
    expect(button).toContain('aria-busy={dismissing}');
  });

  it('links every row to the server-authored exact destination and never rebuilds it', () => {
    expect(page).toContain('to={item.url}');
    expect(page).not.toMatch(/`\/a\/\$\{/);
    expect(page).not.toMatch(/`\/confirm\/\$\{/);
    expect(page).not.toMatch(/searchParams\.set\('(comment|proposal)'/);
    // Each row shows why it is here, what it points at, and when it arrived.
    expect(page).toContain('aria-describedby={reasonId}');
    expect(page).toMatch(/<p id=\{reasonId\} className="text-\[var\(--color-ink-soft\)\]">\s*\{item\.reason\}\s*<\/p>/);
    expect(page).toContain('{item.label}');
    expect(page).toContain('<time');
    expect(page).toContain('{formatInboxTime(item.created_at)}');
    expect(page).toContain('on {item.artifact_title}');
    expect(page).toContain('expires {new Date(item.expires_at).toLocaleString()}');
  });

  it('keeps the confirmation decision on /confirm/:id: no code input or approve/deny here', () => {
    expect(page).not.toContain('decideConfirmation');
    expect(page).not.toContain('confirmation-code');
    expect(page).not.toMatch(/>\s*Approve\s*<|'Approve'/);
    expect(page).not.toMatch(/>\s*Deny\s*<|'Deny'/);
    // Confirmations are listed until they lapse, with the expiry shown.
    expect(page).toContain("item.kind === 'confirmation' && item.expires_at !== null");
  });

  it('renders an accessible skeleton, a retryable error without a contradictory empty state, and a load-more control', () => {
    expect(page).toContain("import { SkeletonRow } from '../components/Skeleton';");
    expect(page).toContain('const [loading, setLoading] = useState(true);');
    // The skeleton covers the first load and the in-place fetch of the next page.
    expect(page).toMatch(
      /\) : loading \|\| surface === 'filling' \? \([\s\S]{0,400}?data-testid="inbox-skeleton"[\s\S]{0,200}?<SkeletonRow \/>/,
    );
    expect(page).toMatch(/aria-label=\{loading \? 'Loading inbox…' : 'Loading more…'\}\s+aria-busy="true"/);
    expect(page).not.toMatch(BARE_LOADING);
    // The error branch replaces the list entirely (no empty state beside it) and offers Retry.
    expect(page).toMatch(/\{error \? \([\s\S]{0,400}?role="alert"\s+data-testid="inbox-error"[\s\S]{0,600}?onClick=\{\(\) => void load\(\)\}/);
    // The empty state is gated on there being no further page.
    expect(page).toMatch(/\) : items\.length === 0 && !hasMore \? \([\s\S]{0,200}?<EmptyState/);
    expect(page).toContain('title="Nothing is waiting for you"');
    // Load more appears only while a cursor remains; a failed next page keeps the rows on screen.
    expect(page).toContain("{surface === 'list' || surface === 'none' ? (");
    expect(page).toContain('{hasMore ? (');
    expect(page).toContain('data-testid="inbox-load-more"');
    expect(page).toContain('disabled={loadingMore}');
    expect(page).toContain("setLoadMoreError(errorMessage(err, 'Could not load more items.'));");
    expect(page).toContain('const page = await api.inbox({ limit: INBOX_PAGE_SIZE, cursor: nextCursor });');
    expect(page).toContain('setItems((current) =>\n        mergeInboxPage(current, page.items.filter((item) => !dismissedRef.current.has(item.id))),');
    expect(page).toContain('if (nextCursor === null || loadingMore) return;');
  });

  it('fetches the next page in place when a dismissal empties the visible list but pages remain', () => {
    expect(page).toContain("const surface = inboxSurface({ loading, error, count: items.length, hasMore, loadMoreError });");
    // One driver: the effect fires only in the `filling` state (no rows, a cursor, no error) and
    // never on top of a request already in flight.
    const effect = between(page, '/* Dismissing the last visible rows', '  if (!me?.authenticated) {');
    expect(effect).toContain("if (surface !== 'filling' || loadingMore) return;");
    expect(effect).toContain('void loadMore();');
    expect(effect).toContain('}, [surface, loadingMore, loadMore]);');
    // Hooks stay unconditional: the effect precedes the unauthenticated early return.
    expect(page.indexOf('useEffect(() => {\n    if (surface !== \'filling\'')).toBeLessThan(page.indexOf('if (!me?.authenticated) {'));
    // A failed in-place fetch leaves the pager reachable (`none`), so the later rows can still load.
    expect(page).toContain("{surface === 'list' || surface === 'none' ? (");
    expect(page).not.toMatch(/items\.length === 0 \? \(\s*<EmptyState/);
  });

  it('drops stale loads so a slow response cannot overwrite a newer one', () => {
    const load = handlerBody(page, 'const load = useCallback(async');
    expect(load).toContain('const seq = ++loadSeqRef.current;');
    expect(load.match(/if \(seq !== loadSeqRef\.current\) return;/g)?.length).toBe(2);
    expect(load).toContain('if (seq === loadSeqRef.current) setLoading(false);');
  });
});

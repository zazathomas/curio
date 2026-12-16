/**
 * Personal review inbox (`/inbox`): the API client at the `fetch` boundary, the pure row/page
 * helpers, and the navigation active-state helper. The page wiring (mention-only dismissal,
 * reload-on-visit, server-authored row links, and the pending-confirmation count) is covered by
 * the browser suite (`e2e/review-inbox.spec.ts`).
 */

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
});

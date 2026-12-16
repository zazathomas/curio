import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../src/lib/api';
import { AppErrorBoundary } from '../src/App';
import { shouldRefreshCountsOnNavigate } from '../src/components/Layout';
import {
  THEME_STORAGE_KEY,
  getThemeSnapshot,
  setThemePreference,
  subscribeTheme,
} from '../src/lib/theme';

/**
 * Shell navigation performance and correctness regressions:
 *
 * 1. `/api/v1/workspace/counts` is a single authenticated request and the API client
 *    forwards AbortSignal for superseded searches without losing custom-signal callers.
 * 2. AppErrorBoundary clears a crash on any pathname/search navigation in the same render.
 * 3. useTheme shares one module singleton store with one listener set and a stable snapshot.
 * 4. Reduced-motion CSS disables backdrop/filter effects and the overlay avoids blur; painted
 *    hover shadows/filters are not transitioned.
 */

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const store = new Map(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------------ */
/* API client: workspace counts + abort forwarding                     */
/* ------------------------------------------------------------------ */

describe('api.workspaceCounts', () => {
  const counts = {
    all: 2,
    starred: 1,
    templates: 1,
    shared: 1,
    review: 2,
    pending_confirmations: 2,
  };

  it('requests GET /api/v1/workspace/counts once with cookies and forwards the signal', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, counts));
    vi.stubGlobal('fetch', fetchSpy);
    const controller = new AbortController();
    await expect(api.workspaceCounts(controller.signal)).resolves.toEqual(counts);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/workspace/counts');
    expect(init.method).toBeUndefined();
    expect(init).toMatchObject({ credentials: 'same-origin' });
    expect(init.signal).toBe(controller.signal);
    controller.abort();
    expect((init.signal as AbortSignal).aborted).toBe(true);
  });

  it('keeps the ApiError shape when counts cannot be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(429, { error: 'rate_limited', message: 'Slow down.', retry_after: 30 }),
      ),
    );
    const error = await api.workspaceCounts().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 429,
      code: 'rate_limited',
      message: 'Slow down.',
      payload: { error: 'rate_limited', message: 'Slow down.', retry_after: 30 },
    });
  });
});

describe('request abort-signal forwarding', () => {
  it('forwards signals passed to listArtifacts', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { artifacts: [], next_cursor: null }));
    vi.stubGlobal('fetch', fetchSpy);
    const controller = new AbortController();
    await api.listArtifacts({ scope: 'mine', query: 'road', limit: 8 }, controller.signal);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/artifacts?scope=mine&query=road&limit=8');
    expect(init.signal).toBe(controller.signal);
  });

  it('preserves custom-signal callers that pass signal inside init', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { oauth_authorized: false, check: null }));
    vi.stubGlobal('fetch', fetchSpy);
    const controller = new AbortController();
    await api.connectionStatus(controller.signal);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/tokens/connection');
    expect(init.signal).toBe(controller.signal);
    expect(init.cache).toBe('no-store');
  });
});

/* ------------------------------------------------------------------ */
/* AppErrorBoundary: automatic reset on navigation                     */
/* ------------------------------------------------------------------ */

describe('AppErrorBoundary navigation reset', () => {
  const props = (resetKey: string) =>
    ({ authenticated: true, resetKey, children: null }) as Parameters<
      typeof AppErrorBoundary.getDerivedStateFromProps
    >[0];

  it('records the initial destination and only clears hasError when pathname or search changes', () => {
    let state: { hasError: boolean; resetKey: string } = { hasError: false, resetKey: '' };
    const initial = AppErrorBoundary.getDerivedStateFromProps(props('/a/roadmap?x=1'), state);
    expect(initial).toEqual({ resetKey: '/a/roadmap?x=1', hasError: false });
    state = { ...state, ...(initial ?? {}) };

    // A crash marks the boundary; re-renders at the same destination keep the error UI.
    state = { ...state, ...(AppErrorBoundary.getDerivedStateFromError() ?? {}) };
    expect(state.hasError).toBe(true);
    expect(AppErrorBoundary.getDerivedStateFromProps(props('/a/roadmap?x=1'), state)).toBeNull();

    // Search-only navigation resets in the same render pass, without remounting the shell.
    const searchReset = AppErrorBoundary.getDerivedStateFromProps(props('/a/roadmap?x=2'), state);
    expect(searchReset).toEqual({ resetKey: '/a/roadmap?x=2', hasError: false });
    state = { ...state, ...(searchReset ?? {}) };
    expect(state.hasError).toBe(false);

    // Pathname navigation resets a subsequent crash too.
    state = { ...state, ...(AppErrorBoundary.getDerivedStateFromError() ?? {}) };
    expect(state.hasError).toBe(true);
    expect(AppErrorBoundary.getDerivedStateFromProps(props('/settings'), state)).toEqual({
      resetKey: '/settings',
      hasError: false,
    });
  });
});

/* ------------------------------------------------------------------ */
/* Navigation-triggered count refresh                                  */
/* ------------------------------------------------------------------ */

describe('shouldRefreshCountsOnNavigate', () => {
  it('refreshes only when leaving a /confirm/:id route', () => {
    expect(shouldRefreshCountsOnNavigate('/confirm/abc', '/inbox')).toBe(true);
    expect(shouldRefreshCountsOnNavigate('/confirm/abc', '/')).toBe(true);
    expect(shouldRefreshCountsOnNavigate('/confirm/abc', '/a/roadmap')).toBe(true);
    expect(shouldRefreshCountsOnNavigate('/', '/inbox')).toBe(false);
    expect(shouldRefreshCountsOnNavigate('/settings', '/admin')).toBe(false);
    expect(shouldRefreshCountsOnNavigate('/confirm/abc', '/confirm/abc')).toBe(false);
    expect(shouldRefreshCountsOnNavigate('/confirmations', '/inbox')).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Theme store singleton                                               */
/* ------------------------------------------------------------------ */

describe('theme store singleton', () => {
  it('attaches one listener per source and shares a reference-stable snapshot', () => {
    const storage = createMemoryStorage({ [THEME_STORAGE_KEY]: 'system' });
    const mediaListeners: ((event: MediaQueryListEvent) => void)[] = [];
    const media = {
      matches: false,
      addEventListener: vi.fn((type: string, listener: (event: MediaQueryListEvent) => void) => {
        if (type === 'change') mediaListeners.push(listener);
      }),
      removeEventListener: vi.fn(),
    };
    const windowListeners = new Map<string, Set<EventListener>>();
    const dispatched: string[] = [];
    const windowStub = {
      localStorage: storage,
      matchMedia: vi.fn(() => media),
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        const set = windowListeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        windowListeners.set(type, set);
      }),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((event: Event) => {
        dispatched.push(event.type);
        return true;
      }),
    };
    vi.stubGlobal('window', windowStub);

    const firstConsumer = vi.fn();
    const secondConsumer = vi.fn();
    const unsubscribeFirst = subscribeTheme(firstConsumer);
    const unsubscribeSecond = subscribeTheme(secondConsumer);

    // Two consumers still create exactly one media query + storage + theme-change listener set.
    expect(windowStub.matchMedia).toHaveBeenCalledTimes(1);
    expect(mediaListeners).toHaveLength(1);
    expect(windowListeners.get('storage')?.size).toBe(1);
    expect(windowListeners.get('curio:theme-change')?.size).toBe(1);

    const firstSnapshot = getThemeSnapshot();
    expect(firstSnapshot).toEqual({ preference: 'system', resolved: 'light' });
    expect(getThemeSnapshot()).toBe(firstSnapshot);

    // A system theme change creates a new snapshot and notifies each consumer once.
    media.matches = true;
    for (const listener of mediaListeners) listener({ matches: true } as MediaQueryListEvent);
    const secondSnapshot = getThemeSnapshot();
    expect(secondSnapshot).toEqual({ preference: 'system', resolved: 'dark' });
    expect(secondSnapshot).not.toBe(firstSnapshot);
    expect(getThemeSnapshot()).toBe(secondSnapshot);
    expect(firstConsumer).toHaveBeenCalledTimes(1);
    expect(secondConsumer).toHaveBeenCalledTimes(1);

    // setPreference persists and preserves the curio:theme-change window contract.
    setThemePreference('light');
    expect(storage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(dispatched).toContain('curio:theme-change');
    expect(getThemeSnapshot()).toEqual({ preference: 'light', resolved: 'light' });
    expect(getThemeSnapshot()).toBe(getThemeSnapshot());

    unsubscribeFirst();
    unsubscribeSecond();
  });
});

/* ------------------------------------------------------------------ */
/* Reduced-motion and paint-budget CSS                                 */
/* ------------------------------------------------------------------ */

const styles = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf8');
const gettingStarted = readFileSync(
  fileURLToPath(new URL('../src/components/GettingStarted.tsx', import.meta.url)),
  'utf8',
);

describe('shell rendering budgets', () => {
  it('disables backdrop-filter and filter under prefers-reduced-motion', () => {
    const media = styles.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/);
    expect(media?.[1]).toBeTruthy();
    expect(media?.[1]).toContain('backdrop-filter: none !important;');
    expect(media?.[1]).toContain('filter: none !important;');
  });

  it('replaces the getting-started full-screen blur with a crisp scrim', () => {
    expect(gettingStarted).not.toContain('backdrop-blur');
    expect(gettingStarted).toContain('bg-black/65');
  });

  it('does not transition paint-heavy shadow/filter properties', () => {
    const lift = styles.match(/\.curio-lift\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(lift).toContain('transition: transform 0.2s ease;');
    expect(lift).not.toContain('box-shadow');

    const primaryHover = styles.match(/\.btn-primary:hover:not\(:disabled\)\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(primaryHover).toContain('filter: brightness(1.13);');
    expect(primaryHover).toContain('transition-property: background-color, border-color, color, transform;');
  });
});

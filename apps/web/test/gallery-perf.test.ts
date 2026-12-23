/**
 * Gallery / inbox performance regressions: optimistic star updates and rollback, the shared
 * serialized Mermaid render queue, the single adaptive-edge theme observer, render-doc dedupe,
 * and keep-previous-data inbox surface state.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  clearInitialGalleryPrefetch,
  clearViewerDescriptorPrefetch,
  prefetchInitialGallery,
  prefetchViewerDescriptor,
  recentArtifactList,
  setAuthedBootHint,
  type ArtifactSummary,
  type RenderDoc,
} from '../src/lib/api';
import { lazyWithPreload } from '../src/lib/lazyWithPreload';
import { adjustStarredCount, applyOptimisticStar } from '../src/pages/GalleryPage';
import { inboxSurface } from '../src/pages/ReviewInboxPage';
import { subscribeThemeChanges } from '../src/lib/useAdaptiveEdge';
import {
  THUMBNAIL_RENDER_DOC_TTL_MS,
  createSerialQueue,
  fetchThumbnailRenderDoc,
} from '../src/components/thumbnails/LiveThumbnail';

function artifact(slug: string, starred = false): ArtifactSummary {
  return {
    slug,
    title: slug,
    type: 'text/markdown',
    current_version: 1,
    created_at: 1,
    updated_at: 1,
    starred,
  } as unknown as ArtifactSummary;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('optimistic starring helpers', () => {
  it('flips the row in place outside starred-only mode', () => {
    const rows = [artifact('a'), artifact('b')];
    const starred = applyOptimisticStar(rows, 'a', true, false);
    expect(starred.totalDelta).toBe(0);
    expect(starred.items.map((item) => [item.slug, Boolean(item.starred)])).toEqual([
      ['a', true],
      ['b', false],
    ]);
    // The input list is never mutated.
    expect(rows[0]?.starred).toBe(false);
  });

  it('removes an unstarred row in starred-only mode and reports the total delta', () => {
    const rows = [artifact('a', true), artifact('b', true)];
    const next = applyOptimisticStar(rows, 'a', false, true);
    expect(next.totalDelta).toBe(-1);
    expect(next.items.map((item) => item.slug)).toEqual(['b']);
    // Rollback restores the row by reapplying the opposite transition with a fresh list.
    const restored = applyOptimisticStar([...next.items, artifact('a', false)], 'a', true, true);
    expect(restored.totalDelta).toBe(0);
    expect(restored.items.find((item) => item.slug === 'a')?.starred).toBe(true);
  });

  it('adjusts the starred count by delta and rolls back symmetrically without going negative', () => {
    const starred = adjustStarredCount(3, 1);
    expect(starred).toBe(4);
    expect(adjustStarredCount(starred, -1)).toBe(3);
    expect(adjustStarredCount(0, -1)).toBe(0);
    expect(adjustStarredCount(null, 1)).toBeNull();
    expect(adjustStarredCount(undefined, -1)).toBeNull();
  });
});

describe('serialized Mermaid render queue', () => {
  it('runs renders strictly in order even while the first one is still pending', async () => {
    const queue = createSerialQueue();
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = queue(async () => {
      events.push('start-1');
      await gate;
      events.push('end-1');
      return 1;
    });
    const second = queue(async () => {
      events.push('start-2');
      return 2;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['start-1']);
    release();
    await expect(first).resolves.toBe(1);
    await expect(second).resolves.toBe(2);
    expect(events).toEqual(['start-1', 'end-1', 'start-2']);
  });

  it('continues with the next render after a rejected one', async () => {
    const queue = createSerialQueue();
    const events: string[] = [];
    const failed = queue(async () => {
      events.push('first');
      throw new Error('syntax error');
    });
    const after = queue(async () => {
      events.push('second');
      return 'ok';
    });
    await expect(failed).rejects.toThrow('syntax error');
    await expect(after).resolves.toBe('ok');
    expect(events).toEqual(['first', 'second']);
  });
});

interface FakeMutationObserverInstance {
  disconnected: boolean;
  observeCalls: number;
  targets: unknown[];
  fire(): void;
}

describe('shared adaptive-edge theme observer', () => {
  it('shares a single document observer and disconnects after the last unsubscribe', () => {
    const instances: FakeMutationObserverInstance[] = [];
    class FakeMutationObserver implements FakeMutationObserverInstance {
      disconnected = false;
      observeCalls = 0;
      targets: unknown[] = [];
      constructor(private readonly callback: MutationCallback) {
        instances.push(this);
      }
      observe(target: Node) {
        this.observeCalls += 1;
        this.targets.push(target);
      }
      disconnect() {
        this.disconnected = true;
      }
      takeRecords() {
        return [];
      }
      fire() {
        this.callback([], this as unknown as MutationObserver);
      }
    }
    const target = { dataset: {} } as unknown as Element;
    vi.stubGlobal('MutationObserver', FakeMutationObserver as unknown as typeof MutationObserver);
    vi.stubGlobal('document', { documentElement: target });

    const calls: string[] = [];
    const unsubscribeOne = subscribeThemeChanges(() => calls.push('one'));
    const unsubscribeTwo = subscribeThemeChanges(() => calls.push('two'));

    expect(instances).toHaveLength(1);
    expect(instances[0]!.observeCalls).toBe(1);
    expect(instances[0]!.targets).toEqual([target]);

    instances[0]!.fire();
    expect(calls).toEqual(['one', 'two']);

    unsubscribeOne();
    expect(instances[0]!.disconnected).toBe(false);
    unsubscribeTwo();
    expect(instances[0]!.disconnected).toBe(true);
    // Double unsubscribe is idempotent and never disconnects a newer observer.
    unsubscribeTwo();
    expect(instances).toHaveLength(1);
  });
});

describe('thumbnail render-doc dedupe', () => {
  it('shares one in-flight request and reuses the short-lived cached document', async () => {
    expect(THUMBNAIL_RENDER_DOC_TTL_MS).toBeLessThanOrEqual(5_000);
    let resolveDoc!: (doc: RenderDoc) => void;
    const loader = vi.fn(
      () =>
        new Promise<RenderDoc>((resolve) => {
          resolveDoc = resolve;
        }),
    );
    const doc = { slug: 'thumb-dedupe', version: 2, mode: 'srcdoc', html: '<p>hi</p>' } as unknown as RenderDoc;

    const first = fetchThumbnailRenderDoc('thumb-dedupe', 2, loader);
    const second = fetchThumbnailRenderDoc('thumb-dedupe', 2, loader);
    expect(loader).toHaveBeenCalledTimes(1);
    resolveDoc(doc);
    await expect(first).resolves.toBe(doc);
    await expect(second).resolves.toBe(doc);

    const cached = fetchThumbnailRenderDoc('thumb-dedupe', 2, loader);
    await expect(cached).resolves.toBe(doc);
    expect(loader).toHaveBeenCalledTimes(1);
  });
});

describe('review inbox keep-previous-data surface', () => {
  it('keeps the list surface during a background refresh and skeletons only an empty inbox', () => {
    const base = { error: null, count: 0, hasMore: false, loadMoreError: null };
    expect(inboxSurface({ ...base, loading: true })).toBe('loading');
    expect(inboxSurface({ ...base, loading: false })).toBe('empty');
    expect(inboxSurface({ ...base, loading: true, count: 3 })).toBe('list');
    expect(inboxSurface({ ...base, loading: false, count: 3 })).toBe('list');
    expect(inboxSurface({ ...base, loading: true, count: 3, error: 'Backend down.' })).toBe('error');
  });
});

describe('lazyWithPreload synchronous resolution', () => {
  it('renders synchronously after preload resolves without suspending', async () => {
    const Sample = ({ label }: { label: string }) => label;
    const loader = vi.fn(async () => ({ Sample }));
    const route = lazyWithPreload(loader, (mod) => mod.Sample);

    await route.preload();
    expect(loader).toHaveBeenCalledTimes(1);
    const element = route.Component({ label: 'instant' }) as { type: unknown; props: { label: string } };
    // Once preloaded, Component renders Sample directly instead of the React.lazy wrapper.
    expect(element.type).toBe(Sample);
    expect(element.props).toEqual({ label: 'instant' });
  });
});

describe('boot and pointerdown prefetch helpers', () => {
  afterEach(() => {
    clearInitialGalleryPrefetch();
    clearViewerDescriptorPrefetch();
  });

  it('consumes a prefetched viewerDescriptor once when opted in and bypasses on reload', async () => {
    const descriptor = { artifact: { slug: 'alpha' }, render_doc: null, file_manifest: [] };
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify(descriptor), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    prefetchViewerDescriptor('alpha');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await expect(api.viewerDescriptor('alpha', undefined, { usePrefetch: true })).resolves.toEqual(descriptor);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Consumed once: a subsequent call fetches fresh.
    await expect(api.viewerDescriptor('alpha', undefined, { usePrefetch: true })).resolves.toEqual(descriptor);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Explicit reloads (usePrefetch omitted/false) drop any prefetched entry and hit the server.
    prefetchViewerDescriptor('alpha');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    await expect(api.viewerDescriptor('alpha')).resolves.toEqual(descriptor);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('only speculatively prefetches the gallery list when the authed boot hint is set', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    const payload = { artifacts: [], next_cursor: null, total: 0 };
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    // Without the hint (fresh unauthenticated tab), nothing is requested.
    prefetchInitialGallery('');
    expect(fetchSpy).not.toHaveBeenCalled();

    // With the hint (signed-in tab refreshing `/`), the initial list starts immediately and is consumed once.
    setAuthedBootHint(true);
    prefetchInitialGallery('');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await expect(
      api.listArtifacts({ scope: 'mine', include_preview: true, limit: 10, offset: 0 }),
    ).resolves.toEqual(payload);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    setAuthedBootHint(false);
    clearInitialGalleryPrefetch();
  });
});

describe('remembered gallery lists', () => {
  const params = { scope: 'mine', include_preview: true, limit: 10, offset: 0 } as const;
  const reply = (body: unknown): Response => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

  it('returns the last list for the same filters only, and forgets it after any change', async () => {
    const list = { artifacts: [artifact('a')], next_cursor: null, total: 1 };
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(reply(list))));
    await api.listArtifacts(params);
    expect(recentArtifactList(params)).toEqual(list);
    expect(recentArtifactList({ ...params, offset: 10 })).toBeNull();
    await api.createFolder({ name: 'x' });
    expect(recentArtifactList(params)).toBeNull();
  });

  it('does not remember an answer that a change overtook', async () => {
    let answer = (_: Response): void => undefined;
    vi.stubGlobal('fetch', vi.fn((_path: string, init?: RequestInit) =>
      init?.method === 'POST' ? Promise.resolve(reply({})) : new Promise<Response>((resolve) => { answer = resolve; })));
    const pending = api.listArtifacts(params);
    await api.createFolder({ name: 'x' });
    answer(reply({ artifacts: [artifact('deleted')], next_cursor: null }));
    await pending;
    expect(recentArtifactList(params)).toBeNull();
  });
});

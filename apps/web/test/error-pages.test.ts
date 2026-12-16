import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pickNextErrorVariant, resetErrorVariantRotation } from '../src/components/ErrorPage';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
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

describe('ErrorPage variant rotation', () => {
  const originalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let mockStorage: Storage;

  beforeEach(() => {
    mockStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: mockStorage,
    });
    resetErrorVariantRotation();
  });

  afterEach(() => {
    resetErrorVariantRotation();
    if (originalStorageDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalStorageDescriptor);
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });

  it('rotates pickNextErrorVariant(404) through all 5 ERR_404 variants in order and wraps on the 6th call', () => {
    const picked = Array.from({ length: 6 }, () => pickNextErrorVariant(404));
    expect(picked.map((variant) => variant.id)).toEqual([
      'not-all-who-wander',
      'no-place-like-this',
      'early-bird',
      'home-is-where',
      'every-road',
      'not-all-who-wander',
    ]);
    for (const variant of picked) {
      expect(variant.code).toBe('ERR_404');
    }
    expect(mockStorage.getItem('curio:error-variant:404')).toBe('1');
  });

  it('rotates pickNextErrorVariant(403) through all 4 ERR_403 variants in order and wraps on the 5th call', () => {
    const picked = Array.from({ length: 5 }, () => pickNextErrorVariant(403));
    expect(picked.map((variant) => variant.id)).toEqual([
      'great-power',
      'curiosity',
      'miss-every-shot',
      'rome-wasnt-built',
      'great-power',
    ]);
    for (const variant of picked) {
      expect(variant.code).toBe('ERR_403');
    }
    expect(mockStorage.getItem('curio:error-variant:403')).toBe('1');
  });

  it('always returns knock-knock (ERR_401) for pickNextErrorVariant(401)', () => {
    const picked = Array.from({ length: 4 }, () => pickNextErrorVariant(401));
    expect(picked.map((variant) => variant.id)).toEqual([
      'knock-knock',
      'knock-knock',
      'knock-knock',
      'knock-knock',
    ]);
    for (const variant of picked) {
      expect(variant.code).toBe('ERR_401');
    }
  });

  it('advances 404, 403, and 401 categories independently in localStorage', () => {
    expect(pickNextErrorVariant(404).id).toBe('not-all-who-wander');
    expect(pickNextErrorVariant(404).id).toBe('no-place-like-this');
    expect(mockStorage.getItem('curio:error-variant:404')).toBe('2');
    expect(mockStorage.getItem('curio:error-variant:403')).toBeNull();

    expect(pickNextErrorVariant(403).id).toBe('great-power');
    expect(mockStorage.getItem('curio:error-variant:403')).toBe('1');
    expect(mockStorage.getItem('curio:error-variant:404')).toBe('2');

    expect(pickNextErrorVariant(401).id).toBe('knock-knock');
    expect(mockStorage.getItem('curio:error-variant:404')).toBe('2');
    expect(mockStorage.getItem('curio:error-variant:403')).toBe('1');

    expect(pickNextErrorVariant(404).id).toBe('early-bird');
    expect(pickNextErrorVariant(403).id).toBe('curiosity');
  });

  it('rotates pickNextErrorVariant(429) through both ERR_429 variants and wraps on the 3rd call', () => {
    const picked = Array.from({ length: 3 }, () => pickNextErrorVariant(429));
    expect(picked.map((v) => v.id)).toEqual(['slow-and-steady', 'good-things-wait', 'slow-and-steady']);
    for (const v of picked) expect(v.code).toBe('ERR_429');
  });

  it('rotates pickNextErrorVariant(500) through all 3 ERR_500 variants and wraps on the 4th call', () => {
    const picked = Array.from({ length: 4 }, () => pickNextErrorVariant(500));
    expect(picked.map((v) => v.id)).toEqual([
      'murphys-law',
      'best-laid-plans',
      'try-try-again',
      'murphys-law',
    ]);
    for (const v of picked) expect(v.code).toBe('ERR_500');
  });

  it('falls back cleanly to in-memory rotation when localStorage is unavailable', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('storage blocked');
      },
    });
    resetErrorVariantRotation();

    expect(pickNextErrorVariant(404).id).toBe('not-all-who-wander');
    expect(pickNextErrorVariant(404).id).toBe('no-place-like-this');
    expect(pickNextErrorVariant(403).id).toBe('great-power');
    expect(pickNextErrorVariant(403).id).toBe('curiosity');
    expect(pickNextErrorVariant(401).id).toBe('knock-knock');
  });
});


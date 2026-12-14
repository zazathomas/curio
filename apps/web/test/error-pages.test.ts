import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pickNextErrorVariant, resetErrorVariantRotation } from '../src/components/ErrorPage';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const errorPageSource = readFileSync(`${webRoot}src/components/ErrorPage.tsx`, 'utf8');
const layoutSource = readFileSync(`${webRoot}src/components/Layout.tsx`, 'utf8');
const stylesSource = readFileSync(`${webRoot}src/styles.css`, 'utf8');

/** Opening tag of the ErrorPage root `<section data-testid="curio-error-page">`. */
function errorStageTag(): string {
  const tag = errorPageSource.match(/<section\b[\s\S]*?>/)?.[0] ?? '';
  expect(tag).toContain('data-testid="curio-error-page"');
  return tag;
}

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

/**
 * Full-width proportional stage (web-error-stage): source-level layout contract.
 * The stage must fill <main id="main-canvas"> instead of a boxed card, keep every
 * illustration locked to its 280:150 ratio, and scale type fluidly — all without
 * disturbing the OpenCode invariants or the rest of the shell.
 */
describe('ErrorPage full-width stage layout', () => {
  it('replaces the boxed max-w-xl card with a full-width flex stage that fills remaining height', () => {
    const tag = errorStageTag();
    expect(tag).toContain('data-error-status={status}');
    expect(tag).toContain('data-error-variant={variant.id}');
    expect(tag).toMatch(/className="curio-error-stage [^"]*"/);
    expect(tag).toContain('w-full flex-1 flex-col items-center justify-center');
    expect(tag).toContain('min-h-[clamp(420px,60vh,680px)]');
    expect(tag).toContain('px-6 py-16 sm:px-10 lg:px-16');
    // No boxed-card caps or outer margins survive on the stage.
    expect(tag).not.toMatch(/max-w-xl|mx-auto|my-6|min-h-\[380px\]/);
    // The stage is the root element: it is a direct child of <main>, which is what
    // the `:has()` flex-chain rules in styles.css key off.
    expect(errorPageSource).toMatch(/return \(\s*<section\b/);
  });

  it('locks all 15 illustrations to the 280:150 ratio with preserveAspectRatio and fluid width', () => {
    expect(errorPageSource).toMatch(
      /className="aspect-\[280\/150\] w-\[clamp\(240px,36vw,440px\)\] max-w-full shrink-0"/,
    );
    const svgTags = errorPageSource.match(/<svg\b[^>]*viewBox="0 0 280 150"[^>]*>/g) ?? [];
    expect(svgTags).toHaveLength(15);
    for (const tag of svgTags) {
      expect(tag, tag).toContain('preserveAspectRatio="xMidYMid meet"');
      expect(tag, tag).toMatch(/className="block h-full w-full overflow-visible"/);
    }
    // One illustration per declared variant id, so none can regress to a fixed box.
    const variantIds = [
      'not-all-who-wander', 'no-place-like-this', 'early-bird', 'home-is-where', 'every-road',
      'great-power', 'curiosity', 'miss-every-shot', 'rome-wasnt-built',
      'knock-knock',
      'slow-and-steady', 'good-things-wait',
      'murphys-law', 'best-laid-plans', 'try-try-again',
    ];
    for (const id of variantIds) {
      expect(errorPageSource).toContain(`case '${id}':`);
    }
    expect(errorPageSource).not.toMatch(/h-\[148px\]|max-w-\[280px\]/);
  });

  it('scales typography with clamp(), caps the copy measure, and anchors the corner HUD', () => {
    expect(errorPageSource).toMatch(
      /<h1 className="font-mono text-\[clamp\(18px,[^\]]+\] leading-snug tracking-\[-0\.02em\] text-\[var\(--color-ink\)\]"/,
    );
    expect(errorPageSource).toMatch(
      /<p className="mt-2 text-\[clamp\(14px,[^\]]+\] leading-relaxed text-\[var\(--color-muted\)\]"/,
    );
    expect(errorPageSource).toContain('max-w-[34rem] text-center');
    // Illustration, copy, and actions share one centred stack.
    expect(errorPageSource).toMatch(
      /<div className="flex w-full flex-col items-center gap-6 sm:gap-8">[\s\S]*<ErrorIllustration id=\{variant\.id\} \/>[\s\S]*<h1[\s\S]*<\/section>\s*\);/,
    );
    expect(errorPageSource).not.toContain('max-w-[380px]');
    // HUD: ERR_xxx code + Curio mark pinned to the outer top corners.
    expect(errorPageSource).toMatch(
      /className="pointer-events-none absolute inset-x-5 top-4 flex items-center justify-between sm:inset-x-6 sm:top-5">[\s\S]{0,400}\{variant\.code\}[\s\S]{0,200}<img src="\/favicon\.svg" alt=""/,
    );
    expect(errorPageSource).not.toContain('inset-x-4 top-3.5');
  });

  it('stretches the shell flex chain only when <main> directly hosts the error stage', () => {
    expect(stylesSource).toMatch(
      /\[data-app-content\]:has\(> main > \.curio-error-stage\)\s*\{[^}]*align-items:\s*stretch;/,
    );
    expect(stylesSource).toMatch(
      /main:has\(> \.curio-error-stage\)\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/,
    );
    // Full-bleed /a/:slug views drop the outer hairline (no double borders).
    expect(stylesSource).toMatch(
      /\[data-app-content\]\[data-artifact-full-content\] > main > \.curio-error-stage\s*\{[^}]*border:\s*0;/,
    );
    expect(layoutSource).toContain("data-artifact-full-content={isArtifactFullView ? 'true' : undefined}");
    // The primary nav is a sticky left rail inside the content row. It opts out of the stretched
    // flex chain with `self-start`, so the error stage still fills the height beside it.
    expect(layoutSource).toMatch(/data-app-nav[\s\S]{0,160}className="[^"]*\bself-start\b[^"]*"/);
    expect(layoutSource).not.toMatch(/data-app-nav[\s\S]{0,160}className="[^"]*\bsticky bottom-0\b/);
    // Non-error pages keep their centred `mx-auto max-w-*` containers untouched.
    for (const page of ['src/pages/SignInPage.tsx', 'src/pages/ConfirmActionPage.tsx']) {
      expect(readFileSync(`${webRoot}${page}`, 'utf8'), page).toMatch(/mx-auto[^"]*max-w-/);
    }
  });

  it('keeps the OpenCode design invariants on the stage', () => {
    const stage = errorPageSource.slice(errorPageSource.indexOf('export function ErrorPage'));
    expect(stage).not.toMatch(/(?<![\w-])rounded(-[a-z0-9[\]-]+)?(?![\w-])/);
    expect(stage).not.toMatch(/\bshadow-(sm|md|lg|xl|2xl)\b/);
    expect(stage).not.toMatch(/bg-\[var\(--color-accent\)\]/);
    // Primary actions stay monochrome inverted ink, paired with inverted text.
    const primaries = stage.match(/className="[^"]*bg-\[var\(--color-ink\)\][^"]*"/g) ?? [];
    expect(primaries.length).toBeGreaterThanOrEqual(3);
    for (const className of primaries) {
      expect(className).toContain('text-[var(--color-ink-inverted)]');
    }
    // Zero external assets: every illustration is inline.
    expect(stage).not.toMatch(/(?:src|href)="https?:\/\//);
  });
});

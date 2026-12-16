import { afterEach, describe, expect, it, vi } from 'vitest';
import config, { rewriteExcalidrawAssetFallback } from '../vite.config';
import { safeNextPath } from '../src/pages/SignInPage';
import { restoreOverlayFocus } from '../src/lib/workspaceFocus';

/**
 * Runtime checks for the navigation / a11y QA pass:
 *
 * 1. Excalidraw must never request a third-party asset host (offline fonts, RD-2).
 * 2. Sign-in must honour `?next=` without ever redirecting off-origin.
 * 3. Every state-driven Radix dialog must return focus to a real control on Esc/close.
 *
 * The pure helpers and the Vite config are exercised directly; the remaining fixes are wiring
 * and are covered by the browser suite (`e2e/deep-links.spec.ts`, `e2e/refined-regressions.spec.ts`).
 */

type TransformHook = (
  this: { error(message: string): never },
  code: string,
  id: string,
) => { code: string; map: null } | null;

interface ConfigPlugin {
  name?: string;
  transform?: TransformHook;
}

/** The Vite config's plugin list, flattened to the fields these tests assert on. */
function pluginOptions(): ConfigPlugin[] {
  return (config.plugins ?? []) as unknown as ConfigPlugin[];
}

/** Minimal stand-in for a focusable element, sufficient for `restoreOverlayFocus`. */
interface FakeElement {
  isConnected: boolean;
  getClientRects(): unknown[];
  focus(options?: { preventScroll?: boolean }): void;
  focused: boolean;
}

function fakeElement({ attached = true, visible = true } = {}): FakeElement {
  return {
    isConnected: attached,
    getClientRects: () => (visible ? [{}] : []),
    focus() {
      this.focused = true;
    },
    focused: false,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------------ */
/* 1. Excalidraw assets stay same-origin (offline fonts)               */
/* ------------------------------------------------------------------ */

describe('Excalidraw offline assets', () => {
  const pluginNames = pluginOptions().map((plugin) => plugin.name ?? '');
  const prebundlePlugins = (config.optimizeDeps?.esbuildOptions?.plugins ?? []).map(
    (plugin) => plugin.name,
  );

  it('rewrites the esm.sh fallback in both the production and dev bundles', () => {
    const prod =
      'P(jn,"ASSETS_FALLBACK_URL",`https://esm.sh/${M.PKG_NAME?`${M.PKG_NAME}@${M.PKG_VERSION}`:"@excalidraw/excalidraw"}/dist/prod/`);var Xd="./fonts/Cascadia/CascadiaCode-Regular.woff2";';
    const dev =
      'static ASSETS_FALLBACK_URL = `https://esm.sh/${define_import_meta_env_default.PKG_NAME ? `${define_import_meta_env_default.PKG_NAME}@${define_import_meta_env_default.PKG_VERSION}` : "@excalidraw/excalidraw"}/dist/dev/`;';

    for (const source of [prod, dev]) {
      const rewritten = rewriteExcalidrawAssetFallback(source);
      expect(rewritten).not.toContain('esm.sh');
      expect(rewritten).toContain('`${window.location.origin}/vendor/excalidraw/`');
      // The vendored font paths themselves are untouched.
      expect(rewritten.replace('`${window.location.origin}/vendor/excalidraw/`', '')).toContain(
        source.includes('Cascadia') ? './fonts/Cascadia/CascadiaCode-Regular.woff2' : 'ASSETS_FALLBACK_URL',
      );
    }
  });

  it('leaves modules without the fallback byte-identical', () => {
    const source = 'export const answer = 42; // https://example.com/dist/prod/';
    expect(rewriteExcalidrawAssetFallback(source)).toBe(source);
  });

  it('registers the rewrite for the build and for dev dependency pre-bundling', () => {
    expect(pluginNames).toContain('curio:excalidraw-offline-assets');
    // Vite serves optimized deps without running plugin transforms, so dev needs the esbuild twin.
    expect(prebundlePlugins).toContain('curio:excalidraw-offline-assets');
  });

  it('only transforms prebuilt Excalidraw chunks', () => {
    const transform = pluginOptions().find(
      (candidate) => candidate.name === 'curio:excalidraw-offline-assets',
    )?.transform;
    if (!transform) throw new Error('transform hook missing');
    const context = {
      error: (message: string): never => {
        throw new Error(message);
      },
    };

    const chunkId = '/repo/node_modules/@excalidraw/excalidraw/dist/prod/chunk-K2UTITRG.js';
    const source = 'P(jn,"ASSETS_FALLBACK_URL",`https://esm.sh/@excalidraw/excalidraw/dist/prod/`);';
    const result = transform.call(context, source, chunkId);
    expect(result).toMatchObject({ map: null });
    expect(result?.code).not.toContain('esm.sh');

    expect(transform.call(context, source, '/repo/apps/web/src/main.tsx')).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* 2. Sign-in: ?next= stays same-origin                                */
/* ------------------------------------------------------------------ */

describe('Sign-in redirect', () => {
  it('keeps same-origin destinations and rejects everything else', () => {
    expect(safeNextPath('?next=%2Fsettings')).toBe('/settings');
    expect(safeNextPath('?next=/inbox')).toBe('/inbox');
    expect(safeNextPath('?next=/admin%3Ftab%3Dusers')).toBe('/admin?tab=users');
    expect(safeNextPath('')).toBe('/');
    expect(safeNextPath('?next=')).toBe('/');
    expect(safeNextPath('?next=//evil.example.com')).toBe('/');
    expect(safeNextPath('?next=https://evil.example.com')).toBe('/');
    expect(safeNextPath('?next=/\\evil.example.com')).toBe('/');
    expect(safeNextPath('?next=settings')).toBe('/');
  });
});

/* ------------------------------------------------------------------ */
/* 3. Focus restoration for state-driven dialogs                       */
/* ------------------------------------------------------------------ */

describe('Overlay focus restoration', () => {
  it('returns focus to the launcher when it is still rendered', () => {
    vi.stubGlobal('document', { querySelector: () => null });
    const opener = fakeElement();
    restoreOverlayFocus(opener as unknown as HTMLElement, '#fallback');
    expect(opener.focused).toBe(true);
  });

  it('falls back when the launcher was removed or hidden by the action', () => {
    const fallback = fakeElement();
    vi.stubGlobal('document', { querySelector: (selector: string) => (selector === '#fallback' ? fallback : null) });

    const detached = fakeElement({ attached: false });
    restoreOverlayFocus(detached as unknown as HTMLElement, '#fallback');
    expect(detached.focused).toBe(false);
    expect(fallback.focused).toBe(true);

    const hidden = fakeElement({ visible: false });
    fallback.focused = false;
    restoreOverlayFocus(hidden as unknown as HTMLElement, '#fallback');
    expect(hidden.focused).toBe(false);
    expect(fallback.focused).toBe(true);
  });
});

import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import config, { rewriteExcalidrawAssetFallback } from '../vite.config';
import { safeNextPath } from '../src/pages/SignInPage';
import { restoreOverlayFocus } from '../src/lib/workspaceFocus';

/**
 * Regression coverage for the navigation / a11y QA pass:
 *
 * 1. Excalidraw must never request a third-party asset host (offline fonts, RD-2).
 * 2. Sign-in must honour `?next=` and explain the server's refusal instead of swallowing it.
 * 3. The gallery must surface the API error, never pair it with a "no matches" empty state, and
 *    announce the page range it actually renders.
 * 4. Every state-driven Radix dialog must return focus to a real control on Esc/close.
 * 5. The invite duration preset must not promise "No expiry" for a grant that does expire.
 *
 * The pure helpers (`safeNextPath`, `restoreOverlayFocus`, `rewriteExcalidrawAssetFallback`) and
 * the Vite config itself are exercised directly; the remaining fixes are wiring, so — like
 * `ui-bugs-regression.test.ts` — they are pinned as source-level invariants naming the exact line
 * that would bring each bug back.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

const signIn = read('src/pages/SignInPage.tsx');
const gallery = read('src/pages/GalleryPage.tsx');
const searchBox = read('src/components/ui/SearchBox.tsx');
const layout = read('src/components/Layout.tsx');
const shortcuts = read('src/components/ShortcutsModal.tsx');
const newArtifact = read('src/components/NewArtifactModal.tsx');
const settings = read('src/pages/SettingsPage.tsx');
const share = read('src/components/ShareDialog.tsx');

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
/* 2. Sign-in: ?next= redirect and server errors                        */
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

  it('navigates to the requested destination instead of racing to "/"', () => {
    // The authenticated effect used to overwrite the requested path with `/`.
    expect(signIn).toMatch(/if \(me\?\.authenticated\) navigate\(nextPath, \{ replace: true \}\)/);
    expect(signIn).not.toMatch(/navigate\('\/', \{ replace: true \}\)/);
    expect(signIn).toMatch(/await onSignedIn\(\);\s*navigate\(nextPath, \{ replace: true \}\)/);
  });

  it('surfaces the server message when local sign-in is refused', () => {
    expect(signIn).toMatch(/err instanceof ApiError && err\.message\s*\? err\.message/);
    expect(signIn).toMatch(/Local sign-in is not available in this browser session\./);
  });

  it('validates the magic-link address inline instead of via the native bubble', () => {
    expect(signIn).toMatch(/noValidate/);
    expect(signIn).toMatch(/aria-invalid=\{emailError \? true : undefined\}/);
    expect(signIn).toMatch(/aria-describedby=\{emailError \? 'signin-email-error' : undefined\}/);
    expect(signIn).toMatch(/id="signin-email-error" role="alert"/);
    expect(signIn).toMatch(/EMAIL_RE\.test\(address\)/);
  });
});

/* ------------------------------------------------------------------ */
/* 3. Gallery error surface and announced page range                   */
/* ------------------------------------------------------------------ */

describe('Gallery error and count', () => {
  it('reports the API error message', () => {
    expect(gallery).toMatch(/setError\(err\.message \|\| 'Could not load artifacts\.'\)/);
    expect(gallery).not.toMatch(/if \(err instanceof ApiError && err\.status === 403\) setError/);
  });

  it('never shows "No matching artifacts" next to the error banner', () => {
    expect(gallery).toMatch(/error \? null : \(\s*<ScopeEmptyState/);
  });

  it('announces the rendered page range rather than the library total', () => {
    expect(gallery).toMatch(/const rangeLabel = loading/);
    expect(gallery).toMatch(/<span className="sr-only">\{rangeLabel\}<\/span>/);
    expect(gallery).toMatch(/data-testid="gallery-range">\s*\{rangeLabel\}/);
    expect(gallery).not.toMatch(/sr-only">\{totalItems\} shown/);
  });

  it('caps the finder query at the server bound', () => {
    expect(searchBox).toMatch(/SEARCH_QUERY_MAX_LENGTH = 200/);
    expect(searchBox).toMatch(/maxLength=\{SEARCH_QUERY_MAX_LENGTH\}/);
  });
});

/* ------------------------------------------------------------------ */
/* 4. Focus restoration for state-driven dialogs                       */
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

  it('is wired into every state-driven dialog', () => {
    // Radix cancels its own unmount restore for DialogContent, so each dialog needs the handlers.
    for (const [name, source, count] of [
      ['Layout.tsx', layout, 2],
      ['ShortcutsModal.tsx', shortcuts, 1],
      ['NewArtifactModal.tsx', newArtifact, 1],
      ['SettingsPage.tsx', settings, 2],
      ['GalleryPage.tsx', gallery, 1],
    ] as const) {
      expect(source.match(/useDialogFocusRestore\(/g), name).toHaveLength(count);
    }
    expect(layout).toMatch(/\{\.\.\.focus\}/);
    expect(shortcuts).toMatch(/\{\.\.\.focus\}/);
    expect(newArtifact).toMatch(/onCloseAutoFocus=\{focus\.onCloseAutoFocus\}/);
    expect(newArtifact).toMatch(/focus\.onOpenAutoFocus\(\);/);
    expect(gallery).toMatch(/\{\.\.\.deleteArtifactFocus\}/);
  });

  it('gives the revoke dialogs a real fallback, since the revoked row disappears', () => {
    expect(settings).toMatch(/useDialogFocusRestore\('#tokens-heading'\)/);
    expect(settings).toMatch(/useDialogFocusRestore\('#sessions-heading'\)/);
    // A heading can only take programmatic focus when it is a tab stop of its own.
    expect(settings).toMatch(/<h2 id=\{headingId\} tabIndex=\{-1\}/);
  });
});

/* ------------------------------------------------------------------ */
/* 5. Invite duration copy                                             */
/* ------------------------------------------------------------------ */

describe('Invite duration presets', () => {
  it('does not promise "No expiry" for an invite that expires', () => {
    expect(share).not.toContain('No expiry');
    expect(share).toMatch(/\{ id: 'none', label: 'Standard invite window', hours: null \}/);
    // No JIT window key is sent for the default, so the server's invite window applies.
    expect(share).toMatch(/preset && preset\.hours !== null/);
  });

  it('keeps the other presets and the custom option', () => {
    for (const preset of ["24 hours", "7 days", "30 days", "Custom date…"]) {
      expect(share, preset).toContain(preset);
    }
  });

  it('leaves no end-to-end selector pointing at the removed label', () => {
    const specs = globSync('e2e/**/*.ts', { cwd: fileURLToPath(new URL('../..', import.meta.url)) });
    const offenders = specs.filter((file) =>
      readFileSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)), 'utf8').includes('No expiry'),
    );
    expect(offenders).toEqual([]);
  });
});

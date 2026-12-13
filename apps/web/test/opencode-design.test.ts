import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Refined design language verification (Curio app chrome).
 *
 * These are source-level invariants for the restyle, complementing the WCAG contrast
 * checks in `theme-contrast.test.ts`. They fail if a future change reintroduces blue
 * text on a blue fill, recolors destructive actions, flattens every control back to
 * square, or loads an external font/icon CDN — i.e. the exact regressions a visual
 * review would otherwise have to catch. Behavioral, accessibility and offline guards
 * are preserved alongside the visual ones.
 */

const webRoot = fileURLToPath(new URL('..', import.meta.url));

function read(relativePath: string): string {
  return readFileSync(`${webRoot}${relativePath}`, 'utf8');
}

const sourceFiles = globSync('src/**/*.{ts,tsx,css}', { cwd: webRoot }).filter((file) => !file.endsWith('.test.ts'));
const styleFiles = globSync('public/**/*.{js,css,html}', { cwd: webRoot });

/** The app chrome files this task owns and restyled to the Refined primary family. */
const PRIMARY_FILES = ['src/pages/SettingsPage.tsx', 'src/components/NewArtifactModal.tsx'] as const;

describe('Refined primary actions', () => {
  it('fills primary actions with --color-primary and labels them with --color-on-primary', () => {
    for (const file of PRIMARY_FILES) {
      const text = read(file);
      expect(text, `${file} uses the Refined primary fill`).toMatch(/bg-\[var\(--color-primary\)\]/);
      // Every primary fill is paired with on-primary text on the same class string.
      for (const match of text.matchAll(/className=(?:"|\{`)([^"`]*)bg-\[var\(--color-primary\)\]([^"`]*)/g)) {
        const classes = `${match[1] ?? ''}${match[2] ?? ''}`;
        expect(classes, `unpaired primary fill in ${file}`).toContain('text-[var(--color-on-primary)]');
      }
    }
  });

  it('never uses the accent blue as a primary fill (links and focus rings only)', () => {
    const offenders = sourceFiles.filter((file) => /bg-\[var\(--color-accent\)\]/.test(read(file)));
    expect(offenders).toEqual([]);
  });

  it('keeps destructive actions on the danger tokens, never the primary blue', () => {
    const settings = read('src/pages/SettingsPage.tsx');
    expect(settings).toMatch(
      /DANGER_BUTTON_CLASS =\s*'border border-\[var\(--color-danger\)\] bg-\[var\(--color-danger\)\][^']*text-\[var\(--color-danger-ink\)\]/,
    );
    const dangerClass = settings.match(/DANGER_BUTTON_CLASS =\s*'([^']*)'/)?.[1] ?? '';
    expect(dangerClass).not.toContain('color-primary');
    expect(dangerClass).not.toContain('color-accent');
  });
});

describe('Refined geometry', () => {
  it('draws 4px controls and 7px cards from the shared stylesheet', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/--radius-control:\s*4px/);
    expect(styles).toMatch(/--radius-card:\s*7px/);
    // Controls inherit the shared radius from the base layer; utility overrides still win.
    expect(styles).toMatch(/@layer base\s*\{[\s\S]*?button,[\s\S]*?border-radius:\s*var\(--radius-control\)/);
    expect(styles).toMatch(/\.curio-card\s*\{[^}]*border-radius:\s*var\(--radius-card\)/);
    // No global square-corner reset survives to flatten every control.
    expect(styles).not.toMatch(/\*::before[\s\S]{0,80}border-radius:\s*0;/);
  });

  it('applies the shared card and control surfaces in the owned chrome', () => {
    expect(read('src/pages/SettingsPage.tsx')).toMatch(/curio-card border border-\[var\(--color-line\)\]/);
    expect(read('src/components/CommandPalette.tsx')).toMatch(/curio-card curio-overlay-shadow/);
    expect(read('src/components/NewArtifactModal.tsx')).toMatch(/curio-card curio-overlay-shadow/);
  });

  it('keeps elevation restrained to floating overlays', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/\.curio-overlay-shadow\s*\{[^}]*border-radius:\s*var\(--radius-card\)[^}]*box-shadow:/);
    // No Tailwind shadow utilities on flat surfaces (cards, headers, tables).
    for (const file of sourceFiles) {
      expect(read(file), file).not.toMatch(/\bshadow-(sm|md|lg|xl|2xl)\b/);
    }
  });
});

describe('Refined typography', () => {
  it('uses semibold sans headings with tight tracking', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(
      /:is\(h1, h2, h3\):not\(\.prose h1, \.prose h2, \.prose h3\)\s*\{[^}]*font-family:\s*var\(--font-sans\)/,
    );
    expect(styles).toMatch(
      /:is\(h1, h2, h3\):not\(\.prose h1, \.prose h2, \.prose h3\)\s*\{[^}]*font-weight:\s*600/,
    );
    expect(styles).toMatch(/h1:not\(\.prose h1\)\s*\{[^}]*letter-spacing:\s*-0\.03em/);
    // Artifact-authored content keeps its own document typography inside the editor.
    expect(styles).toMatch(/:not\(\.prose h1, \.prose h2, \.prose h3\)/);
  });

  it('keeps technical metadata monospace with tabular figures', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(read('src/components/CommandPalette.tsx')).toMatch(/font-mono text-\[11px\] uppercase tracking-\[0\.12em\]/);
  });

  it('does not hard-code monospace page titles in the owned chrome', () => {
    expect(read('src/pages/SettingsPage.tsx')).not.toMatch(/<h1[^>]*font-mono/);
    expect(read('src/components/NewArtifactModal.tsx')).not.toMatch(/<Dialog\.Title[^>]*font-mono/);
  });

  it('loads zero external fonts or icons (offline / air-gap safe)', () => {
    // A remote *resource* reference (script/style/font/image/import) is what would break
    // offline use; a placeholder text URL inside a form is not a request.
    const remoteResource =
      /(?:src|href)=["'`]https?:\/\/|url\(\s*["']?https?:\/\/|@import\s+url\(\s*["']?https?:\/\//i;
    const scanned = [...sourceFiles, ...styleFiles];
    for (const file of scanned) {
      const text = read(file);
      expect(text, `${file} must not load a third-party resource`).not.toMatch(remoteResource);
    }
    // The styling + shell surface must not mention a font/icon CDN at all. (`src/lib/bridge.ts`
    // is exempt: it holds CSP *hint* matchers for CDN URLs an artifact tries to load.)
    for (const file of ['src/styles.css', 'index.html', 'src/components/Layout.tsx', 'public/theme-boot.js']) {
      expect(read(file), `${file} must stay free of font/icon CDNs`).not.toMatch(
        /googleapis|gstatic|jsdelivr|unpkg|fontawesome|use\.typekit/i,
      );
    }
    const styles = read('src/styles.css');
    expect(styles).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    expect(styles).not.toMatch(/@font-face/);
    expect(read('index.html')).not.toMatch(/<link[^>]+https?:\/\//);
    // The pre-paint boot script stays a same-origin static asset with no imports.
    expect(read('public/theme-boot.js')).not.toMatch(/\bimport\b|\bfetch\s*\(/);
  });
});

describe('Refined shell', () => {
  it('paints the navigation rail from the rail token instead of canvas white', () => {
    const styles = read('src/styles.css');
    expect(styles).toMatch(/\[data-app-nav\]\s*\{[^}]*background:\s*var\(--color-rail\)/);
    // The rail keeps a square, full-height frame (it is chrome, not a card).
    expect(styles).toMatch(/\[data-app-nav\]\s*\{[^}]*border-radius:\s*0/);
  });

  it('preserves the F6 region model and skip link in the shell', () => {
    const layout = read('src/components/Layout.tsx');
    expect(layout).toMatch(/event\.key !== 'F6'/);
    expect(layout).toMatch(/className="skip-link" href="#main-canvas"/);
    expect(layout).toMatch(/data-region="header"/);
    expect(layout).toMatch(/data-region="main"/);
    expect(layout).toMatch(/data-region="rail"/);
  });

  it('keeps the mobile rail drawer and desktop rail sharing numbered links', () => {
    const layout = read('src/components/Layout.tsx');
    const usages = layout.match(/<IndexNavLink/g) ?? [];
    expect(usages.length).toBeGreaterThanOrEqual(2);
    expect(layout).toMatch(/\[\{index\}\]/);
    expect(layout).toMatch(/aria-current=\{active \? 'page' : undefined\}/);
  });
});

describe('Behavioral + accessibility guards', () => {
  it('styles the command palette as a keyboard-first ARIA combobox', () => {
    const palette = read('src/components/CommandPalette.tsx');
    expect(palette).toMatch(/role="combobox"/);
    expect(palette).toMatch(/role="listbox"/);
    expect(palette).toMatch(/role="option"/);
    expect(palette).toMatch(/aria-activedescendant=/);
    expect(palette).toMatch(/aria-selected=\{index === activeIndex\}/);
    // Text entry is labelled and the active row carries the Refined primary rail.
    expect(palette).toMatch(/aria-label="Search commands and artifacts"/);
    expect(palette).toMatch(/border-\[var\(--color-primary\)\] bg-\[var\(--color-tint\)\]/);
    expect(palette).toMatch(/font-mono text-\[11px\] uppercase tracking-\[0\.12em\]/);
  });

  it('keeps the new-artifact dialog a labelled modal form', () => {
    const modal = read('src/components/NewArtifactModal.tsx');
    expect(modal).toMatch(/<Dialog\.Content[\s\S]*aria-describedby=\{undefined\}/);
    expect(modal).toMatch(/<Dialog\.Title className="[^"]*">\s*New artifact/);
    expect(modal).toMatch(/<form[\s\S]*onSubmit=/);
    expect(modal).toMatch(/role="alert"/);
  });

  it('keeps the synthetic current-local session listed and names the sessions list by its heading', () => {
    const settings = read('src/pages/SettingsPage.tsx');
    // `current-local` carries expires_at === now, so an expiry-only comparison drops it.
    expect(settings).toMatch(/!session\.revoked_at && \(session\.active \|\| session\.expires_at > now\)/);
    expect(settings).toMatch(/<ul[^>]*aria-labelledby="sessions-heading"[^>]*data-testid="active-sessions-list"/);
  });

  it('never uses native browser <select> dropdowns anywhere in the UI (use CurioSelect)', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles.filter((entry) => /\.tsx$/.test(entry))) {
      const source = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      if (/<select\b/.test(source)) offenders.push(file);
    }
    expect(offenders, 'Use CurioSelect instead of native <select> elements').toEqual([]);
  });

  it('never uses native browser confirm/alert/prompt popups', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles.filter((entry) => /\.tsx?$/.test(entry))) {
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      for (const match of code.matchAll(/\b(?:window\.)?(confirm|alert|prompt)\s*\(/g)) {
        offenders.push(`${file}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

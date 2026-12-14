import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_THEME_PREFERENCE,
  THEME_CYCLE,
  THEME_META_COLORS,
  readStoredPreference,
} from '../src/lib/theme';

/**
 * UI-UX U1 + Refined design verification: the semantic theme tokens in apps/web/src/styles.css
 * keep >= 4.5:1 (and >= 7:1 in the high-contrast theme) contrast in every theme, every mode
 * declares the Refined primary/rail tokens, and the pre-paint theme boot behaves (light
 * first paint, localStorage-driven, no external requests).
 */

const stylesPath = fileURLToPath(new URL('../src/styles.css', import.meta.url));
const styles = readFileSync(stylesPath, 'utf8');

function themeBlock(selector: string): Map<string, string> {
  const pattern = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const match = styles.match(pattern);
  if (!match?.[1]) throw new Error(`Theme block not found: ${selector}`);
  // Strip comments first so a /* label */ never gets glued onto the next declaration.
  const block = match[1].replace(/\/\*[\s\S]*?\*\//g, ';');
  const tokens = new Map<string, string>();
  for (const declaration of block.split(';')) {
    const [name, value] = declaration.split(':').map((part) => part?.trim());
    if (name?.startsWith('--') && value) tokens.set(name, value);
  }
  return tokens;
}

const light = themeBlock(':root');
const dark = themeBlock(":root[data-theme='dark']");
const highContrast = themeBlock(":root[data-theme='high-contrast']");

function parseHex(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(value)) throw new Error(`Not a 6-digit hex color: ${hex}`);
  return [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16)) as [number, number, number];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(foreground: string, background: string): number {
  const [l1, l2] = [relativeLuminance(foreground), relativeLuminance(background)].sort((a, b) => b - a);
  return (l1 + 0.05) / (l2 + 0.05);
}

function token(theme: Map<string, string>, name: string): string {
  const value = theme.get(`--color-${name}`);
  if (!value) throw new Error(`Token missing in theme: --color-${name}`);
  return value;
}

const THEMES = [
  { name: 'light', tokens: light, min: 4.5 },
  { name: 'dark', tokens: dark, min: 4.5 },
  { name: 'high-contrast', tokens: highContrast, min: 7 },
] as const;

describe('theme token contrast (UI-UX U1)', () => {
  it.each(THEMES.map((theme) => [theme.name, theme]))('%s theme keeps muted text readable', (_name, theme) => {
    const surface = token(theme.tokens, 'surface');
    const canvas = token(theme.tokens, 'canvas');
    const rail = token(theme.tokens, 'rail');
    const muted = token(theme.tokens, 'muted');
    expect(contrastRatio(muted, surface)).toBeGreaterThanOrEqual(theme.min);
    expect(contrastRatio(muted, canvas)).toBeGreaterThanOrEqual(theme.min);
    expect(contrastRatio(muted, rail)).toBeGreaterThanOrEqual(theme.min);
  });

  it.each(THEMES.map((theme) => [theme.name, theme]))('%s theme keeps faint text readable', (_name, theme) => {
    // The numbered nav index markers use --color-faint, including on hover fills.
    for (const background of ['surface', 'canvas', 'rail', 'surface-hover'] as const) {
      expect(contrastRatio(token(theme.tokens, 'faint'), token(theme.tokens, background))).toBeGreaterThanOrEqual(
        theme.min,
      );
    }
    for (const background of ['surface-weak', 'rail', 'surface-hover'] as const) {
      expect(contrastRatio(token(theme.tokens, 'muted'), token(theme.tokens, background))).toBeGreaterThanOrEqual(
        theme.min,
      );
    }
  });

  it.each(THEMES.map((theme) => [theme.name, theme]))('%s theme keeps body text readable', (_name, theme) => {
    const surface = token(theme.tokens, 'surface');
    const canvas = token(theme.tokens, 'canvas');
    for (const name of ['ink', 'ink-soft']) {
      const color = token(theme.tokens, name);
      expect(contrastRatio(color, surface)).toBeGreaterThanOrEqual(theme.min);
      expect(contrastRatio(color, canvas)).toBeGreaterThanOrEqual(theme.min);
    }
  });

  it.each(THEMES.map((theme) => [theme.name, theme]))('%s theme keeps status colors readable on surfaces', (_name, theme) => {
    const surface = token(theme.tokens, 'surface');
    for (const name of ['accent', 'danger', 'success', 'warning', 'info']) {
      expect(contrastRatio(token(theme.tokens, name), surface)).toBeGreaterThanOrEqual(theme.min);
    }
  });

  it.each(THEMES.map((theme) => [theme.name, theme]))('%s theme keeps status pills readable', (_name, theme) => {
    const pairs: [string, string][] = [
      ['accent', 'accent-soft'],
      ['danger', 'danger-soft'],
      ['success', 'success-soft'],
      ['warning', 'warning-soft'],
      ['info', 'info-soft'],
    ];
    for (const [text, soft] of pairs) {
      expect(contrastRatio(token(theme.tokens, text), token(theme.tokens, soft))).toBeGreaterThanOrEqual(theme.min);
    }
  });

  it.each(THEMES.map((theme) => [theme.name, theme]))('%s theme keeps Refined primary actions readable', (_name, theme) => {
    // Primary text on the page backgrounds, and the label on the solid fill.
    for (const background of ['surface', 'canvas'] as const) {
      expect(contrastRatio(token(theme.tokens, 'primary'), token(theme.tokens, background))).toBeGreaterThanOrEqual(
        theme.min,
      );
    }
    expect(contrastRatio(token(theme.tokens, 'on-primary'), token(theme.tokens, 'primary'))).toBeGreaterThanOrEqual(
      theme.min,
    );
    // The hover/active fill keeps the same readable label.
    expect(
      contrastRatio(token(theme.tokens, 'on-primary'), token(theme.tokens, 'primary-strong')),
    ).toBeGreaterThanOrEqual(theme.min);
    // Selected rows sit on the blue tint.
    expect(contrastRatio(token(theme.tokens, 'primary'), token(theme.tokens, 'primary-soft'))).toBeGreaterThanOrEqual(
      theme.min,
    );
    expect(contrastRatio(token(theme.tokens, 'accent'), token(theme.tokens, 'tint'))).toBeGreaterThanOrEqual(theme.min);
  });

  it.each(THEMES.map((theme) => [theme.name, theme]))('%s theme keeps solid-action text readable', (_name, theme) => {
    expect(contrastRatio(token(theme.tokens, 'ink-inverted'), token(theme.tokens, 'ink'))).toBeGreaterThanOrEqual(
      theme.min,
    );
    expect(contrastRatio(token(theme.tokens, 'accent-ink'), token(theme.tokens, 'accent'))).toBeGreaterThanOrEqual(
      theme.min,
    );
    expect(contrastRatio(token(theme.tokens, 'danger-ink'), token(theme.tokens, 'danger'))).toBeGreaterThanOrEqual(
      theme.min,
    );
  });

  it.each(THEMES.map((theme) => [theme.name, theme]))('%s theme keeps code surfaces readable', (_name, theme) => {
    expect(contrastRatio(token(theme.tokens, 'code-ink'), token(theme.tokens, 'code-bg'))).toBeGreaterThanOrEqual(
      theme.min,
    );
  });

  it('declares the full Refined token set in every mode', () => {
    const names = [
      'canvas',
      'surface',
      'ink',
      'muted',
      'line',
      'surface-weak',
      'rail',
      'accent',
      'primary',
      'tint',
      'success',
      'success-soft',
      'on-primary',
    ] as const;
    for (const theme of THEMES) {
      for (const name of names) {
        const value = token(theme.tokens, name);
        expect(value, `${theme.name} --color-${name}`).not.toBe('');
        expect(value, `${theme.name} --color-${name}`).not.toBe('inherit');
      }
    }
  });

  it('declares the Refined tokens in every mode', () => {
    for (const theme of THEMES) {
      for (const name of ['primary', 'on-primary', 'rail', 'tint'] as const) {
        const value = token(theme.tokens, name);
        expect(value, `${theme.name} --color-${name}`).not.toBe('');
        expect(value, `${theme.name} --color-${name}`).not.toBe('inherit');
      }
    }
  });

  it('declares the Refined light palette from the design reference', () => {
    const expected: Record<string, string> = {
      canvas: '#fbfcfe',
      surface: '#ffffff',
      'surface-weak': '#f1f3f6',
      rail: '#f1f4f8',
      line: '#dce1e7',
      ink: '#1a1f25',
      muted: '#5d6672',
      tint: '#eaf1ff',
      accent: '#254fb7',
      primary: '#2358c9',
      'on-primary': '#ffffff',
    };
    for (const [name, value] of Object.entries(expected)) {
      expect(token(light, name), `light --color-${name}`).toBe(value);
    }
    // Success pill pair from the reference.
    expect(token(light, 'success')).toBe('#0b6248');
    expect(token(light, 'success-soft')).toBe('#d6f6e8');
  });

  it('high-contrast theme uses pure black/white borders', () => {
    expect(token(highContrast, 'line')).toBe('#000000');
    expect(token(highContrast, 'line-strong')).toBe('#000000');
    expect(token(highContrast, 'canvas')).toBe('#ffffff');
    expect(token(highContrast, 'ink')).toBe('#000000');
    expect(token(highContrast, 'muted')).toBe('#000000');
  });

  it('declares color-scheme per theme so native controls adapt', () => {
    expect(styles).toMatch(/:root\s*\{[^}]*color-scheme:\s*light/);
    expect(styles).toMatch(/:root\[data-theme='dark'\]\s*\{[^}]*color-scheme:\s*dark/);
    // High contrast is a paper-white surface with pure black ink.
    expect(styles).toMatch(/:root\[data-theme='high-contrast'\]\s*\{[^}]*color-scheme:\s*light/);
  });

  it('disables motion under prefers-reduced-motion', () => {
    expect(styles).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(styles).toMatch(/animation-duration:\s*0\.01ms !important/);
  });

  it('provides mobile safe-area utilities', () => {
    expect(styles).toMatch(/\.safe-top\s*\{[^}]*env\(safe-area-inset-top/);
    expect(styles).toMatch(/\.safe-x\s*\{[^}]*env\(safe-area-inset-left/);
    expect(styles).toMatch(/\.safe-bottom\s*\{[^}]*env\(safe-area-inset-bottom/);
  });

  it('declares local-only sans body and monospace metadata stacks', () => {
    expect(light.get('--font-sans')).toMatch(/^Inter, ui-sans-serif, system-ui/);
    expect(light.get('--font-mono')).toMatch(/^ui-monospace, SFMono-Regular, Menlo/);
    // Display headings are semibold sans with tight tracking; `.prose` is exempt.
    expect(styles).toMatch(
      /:is\(h1, h2, h3\):not\(\.prose h1, \.prose h2, \.prose h3\)\s*\{[^}]*font-family:\s*var\(--font-sans\)[^}]*font-weight:\s*650[^}]*letter-spacing:\s*-0\.04em[^}]*line-height:\s*1\.1/,
    );
    expect(styles).toMatch(/:not\(\.prose h1, \.prose h2, \.prose h3\)/);
    // Counts and versions use tabular figures.
    expect(styles).toMatch(/font-variant-numeric:\s*tabular-nums/);
    // Zero external font/CDN requests: the stack is local or system only.
    expect(styles).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    expect(styles).not.toMatch(/@import\s+url\(/);
  });

  it('sets the Refined base type on body only and keeps .prose on its own rhythm', () => {
    expect(styles).toMatch(
      /body\s*\{[^}]*font-family:\s*var\(--font-sans\)[^}]*font-size:\s*14px[^}]*line-height:\s*1\.48[^}]*letter-spacing:\s*-0\.01em[^}]*font-variant-numeric:\s*tabular-nums[^}]*webkit-font-smoothing:\s*antialiased/,
    );
    // The base size is never hoisted onto <html> (rem units stay unaffected).
    expect(styles).not.toMatch(/html\s*\{[^}]*font-size:\s*14px/);
    expect(styles).toMatch(/\.prose\s*\{[^}]*line-height:\s*1\.65/);
  });

  it('uses the Refined focus ring with a high-contrast override', () => {
    expect(styles).toMatch(/\*:focus-visible\s*\{[^}]*outline:\s*3px solid #5085ee;[^}]*outline-offset:\s*2px/);
    expect(styles).toMatch(
      /:root\[data-theme='high-contrast'\] \*:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--color-ink\)/,
    );
  });

  it('ships the Refined primitives as token-based classes', () => {
    // Quiet mono eyebrow.
    expect(styles).toMatch(
      /\.eyebrow\s*\{[^}]*display:\s*inline-flex;[^}]*gap:\s*6px;[^}]*font-family:\s*var\(--font-mono\);[^}]*font-weight:\s*600;[^}]*font-size:\s*10\.5px;[^}]*line-height:\s*1\.45;[^}]*letter-spacing:\s*0\.12em;[^}]*text-transform:\s*uppercase/,
    );
    // Button base + variants.
    expect(styles).toMatch(
      /\.btn\s*\{[^}]*display:\s*inline-flex;[^}]*gap:\s*7px;[^}]*border:\s*1px solid transparent;[^}]*border-radius:\s*var\(--radius-control\);[^}]*font-size:\s*13px;[^}]*font-weight:\s*550;[^}]*line-height:\s*1\.25/,
    );
    expect(styles).toMatch(/\.btn:active:not\(:disabled\)\s*\{[^}]*transform:\s*translateY\(1px\)/);
    expect(styles).toMatch(/\.btn:disabled\s*\{[^}]*opacity:\s*0\.48/);
    expect(styles).toMatch(/\.btn svg\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px;[^}]*stroke-width:\s*1\.8/);
    expect(styles).toMatch(
      /\.btn-primary\s*\{[^}]*min-height:\s*39px;[^}]*padding:\s*10px 14px;[^}]*background:\s*var\(--color-primary\);[^}]*color:\s*var\(--color-on-primary\)/,
    );
    expect(styles).toMatch(/\.btn-primary:hover:not\(:disabled\)\s*\{[^}]*filter:\s*brightness\(1\.13\);[^}]*box-shadow:\s*0 3px 10px #18252a16/);
    expect(styles).toMatch(
      /\.btn-soft\s*\{[^}]*min-height:\s*39px;[^}]*padding:\s*10px 14px;[^}]*border-color:\s*var\(--color-line\);[^}]*background:\s*var\(--color-surface\)/,
    );
    expect(styles).toMatch(/\.btn-soft:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--color-surface-weak\)/);
    expect(styles).toMatch(/\.btn-ghost\s*\{[^}]*min-height:\s*34px;[^}]*padding:\s*6px 9px/);
    expect(styles).toMatch(/\.btn-icon\s*\{[^}]*width:\s*36px;[^}]*height:\s*36px;[^}]*padding:\s*0/);
    // Status pill + variants.
    expect(styles).toMatch(
      /\.status\s*\{[^}]*padding:\s*5px 8px;[^}]*border-radius:\s*var\(--radius-control\);[^}]*background:\s*var\(--color-tint\);[^}]*color:\s*var\(--color-accent\);[^}]*font-size:\s*11px;[^}]*font-weight:\s*600/,
    );
    expect(styles).toMatch(/\.status svg\s*\{[^}]*width:\s*13px;[^}]*height:\s*13px/);
    expect(styles).toMatch(/\.status-merged\s*\{[^}]*background:\s*var\(--color-success-soft\);[^}]*color:\s*var\(--color-success\)/);
    expect(styles).toMatch(/\.status-declined\s*\{[^}]*background:\s*var\(--color-surface-weak\);[^}]*color:\s*var\(--color-muted\)/);
    // Segmented switch.
    expect(styles).toMatch(
      /\.segmented\s*\{[^}]*padding:\s*3px;[^}]*border:\s*1px solid var\(--color-line\);[^}]*border-radius:\s*var\(--radius-control\);[^}]*background:\s*var\(--color-surface-weak\)/,
    );
    expect(styles).toMatch(/\.segmented button\s*\{[^}]*min-height:\s*28px;[^}]*padding:\s*5px 8px;[^}]*color:\s*var\(--color-muted\);[^}]*font-size:\s*12px/);
    expect(styles).toMatch(
      /\.segmented button\[aria-pressed='true'\]\s*\{[^}]*background:\s*var\(--color-surface\);[^}]*color:\s*var\(--color-ink\)/,
    );
    // Finder field.
    expect(styles).toMatch(
      /\.finder\s*\{[^}]*gap:\s*8px;[^}]*width:\s*245px;[^}]*max-width:\s*100%;[^}]*min-height:\s*39px;[^}]*padding:\s*0 10px 0 13px;[^}]*border:\s*1px solid var\(--color-line\);[^}]*background:\s*var\(--color-surface\);[^}]*color:\s*var\(--color-muted\)/,
    );
    expect(styles).toMatch(/\.finder:focus-within\s*\{[^}]*box-shadow:\s*0 0 0 2px var\(--color-accent\)/);
    expect(styles).toMatch(/\.finder input\s*\{[^}]*font-size:\s*13px/);
    // kbd + avatar.
    expect(styles).toMatch(/kbd\s*\{[^}]*padding:\s*1px 6px;[^}]*border:\s*1px solid var\(--color-line\);[^}]*background:\s*var\(--color-surface-weak\);[^}]*font-size:\s*11px;[^}]*line-height:\s*17px/);
    expect(styles).toMatch(/\.curio-avatar\s*\{[^}]*width:\s*31px;[^}]*height:\s*31px;[^}]*border-radius:\s*999px;[^}]*font-size:\s*11px;[^}]*font-weight:\s*650/);
  });

  it('animates screen entry and card lift, and disables both for reduced motion', () => {
    expect(styles).toMatch(/@keyframes curio-show\s*\{[^}]*from\s*\{[^}]*opacity:\s*0\.4;[^}]*transform:\s*translateY\(4px\)/);
    expect(styles).toMatch(/\.curio-screen\s*\{[^}]*animation:\s*curio-show 0\.2s ease-out/);
    expect(styles).toMatch(/\.curio-lift\s*\{[^}]*transition:[^}]*box-shadow 0\.2s[^}]*transform 0\.2s/);
    expect(styles).toMatch(/\.curio-lift:hover\s*\{[^}]*box-shadow:\s*0 7px 19px #21335414;[^}]*transform:\s*translateY\(-2px\)/);
    expect(styles).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.curio-screen,[\s\S]*\.curio-lift,[\s\S]*animation:\s*none !important;[\s\S]*transition:\s*none !important/,
    );
  });

  it('declares 4px controls and 7px cards without forcing square corners globally', () => {
    expect(light.get('--radius-control')).toBe('4px');
    expect(light.get('--radius-card')).toBe('7px');
    // Controls inherit the shared radius from the base layer (explicit utilities still win).
    expect(styles).toMatch(/@layer base\s*\{[\s\S]*?button,[\s\S]*?border-radius:\s*var\(--radius-control\)/);
    expect(styles).toMatch(/\.curio-card\s*\{[^}]*border-radius:\s*var\(--radius-card\)/);
    // Floating overlays are cards with restrained elevation.
    expect(styles).toMatch(/\.curio-overlay-shadow\s*\{[^}]*border-radius:\s*var\(--radius-card\)/);
    expect(styles).toMatch(/\.curio-overlay-shadow\s*\{[^}]*box-shadow:/);
    // No global `border-radius: 0` reset survives to flatten every control.
    expect(styles).not.toMatch(/\*::?before[\s\S]{0,60}border-radius:\s*0;/);
  });

  it('paints the navigation rail on its own surface token', () => {
    expect(styles).toMatch(/\[data-app-nav\]\s*\{[^}]*background:\s*var\(--color-rail\)/);
  });

  it('normalizes legacy inverted-ink primary pairs to the primary family', () => {
    // The full legacy signature (fill + label + hover) becomes the primary pair.
    const selector =
      "[class~='bg-[var(--color-ink)]'][class~='text-[var(--color-ink-inverted)]'][class~='hover:bg-[var(--color-ink-soft)]']";
    expect(styles).toContain(selector);
    expect(styles).toMatch(/background-color:\s*var\(--color-primary\);/);
    expect(styles).toMatch(/color:\s*var\(--color-on-primary\);/);
    // Hover keeps the pair readable on the darker/stronger fill.
    expect(styles).toMatch(/:hover\s*\{[^}]*background-color:\s*var\(--color-primary-strong\)/);
    // Authored `.prose` content and destructive actions are out of scope.
    expect(styles).toMatch(/:not\(\s*\.prose,\s*\.prose \*\s*\)/);
    expect(selector).not.toContain('color-danger');
  });
});

const bootPath = fileURLToPath(new URL('../public/theme-boot.js', import.meta.url));
const boot = readFileSync(bootPath, 'utf8');
const htmlPath = fileURLToPath(new URL('../index.html', import.meta.url));
const html = readFileSync(htmlPath, 'utf8');

interface BootResult {
  theme: string | undefined;
  themeColor: string | undefined;
}

/** Execute theme-boot.js against a stubbed window/document (no real DOM needed). */
function runThemeBoot(options: {
  stored: string | null;
  prefersDark?: boolean;
  storageThrows?: boolean;
}): BootResult {
  const root = { dataset: {} as Record<string, string> };
  const metaAttributes: Record<string, string> = {};
  const meta = { setAttribute: (name: string, value: string) => void (metaAttributes[name] = value) };
  const windowStub = {
    localStorage: options.storageThrows
      ? {
          getItem: () => {
            throw new Error('storage denied');
          },
        }
      : { getItem: (key: string) => (key === 'curio:theme' ? options.stored : null) },
    matchMedia: () => ({ matches: options.prefersDark ?? false }),
    document: { documentElement: root, querySelector: () => meta },
  };
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = windowStub;
  try {
    // The boot script is an IIFE reading only from `window.*` — safe to run directly.
    new Function(boot)();
  } finally {
    (globalThis as { window?: unknown }).window = previous;
  }
  return { theme: root.dataset.theme, themeColor: metaAttributes.content };
}

/** Run the runtime reader against a stubbed window (mirrors the boot script's input). */
function runReadStoredPreference(stored: string | null, storageThrows = false): string {
  const windowStub = {
    localStorage: storageThrows
      ? {
          getItem: () => {
            throw new Error('storage denied');
          },
        }
      : { getItem: (key: string) => (key === 'curio:theme' ? stored : null) },
  };
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = windowStub;
  try {
    return readStoredPreference();
  } finally {
    (globalThis as { window?: unknown }).window = previous;
  }
}

describe('pre-paint theme boot (UI-UX U1)', () => {
  it('is a self-contained script with zero external requests', () => {
    expect(boot).not.toMatch(/\bfetch\s*\(/);
    expect(boot).not.toMatch(/XMLHttpRequest/);
    expect(boot).not.toMatch(/\bimport\b/);
    expect(boot).toContain("localStorage.getItem('curio:theme')");
    expect(boot).toContain('dataset.theme');
    expect(boot).toContain('meta[name="theme-color"]');
  });

  it('loads synchronously in <head> before the app bundle, with viewport-fit=cover', () => {
    const bootTag = html.indexOf('/theme-boot.js');
    const moduleTag = html.indexOf('/src/main.tsx');
    expect(bootTag).toBeGreaterThan(-1);
    expect(moduleTag).toBeGreaterThan(bootTag);
    expect(html).toContain('viewport-fit=cover');
    // The static document already declares the light canvas (no dark flash before boot).
    expect(html).toMatch(/<meta name="theme-color" content="#fbfcfe"/);
    // No external origin ever referenced from the document itself.
    expect(html).not.toMatch(/src="https?:\/\//);
    expect(html).not.toMatch(/href="https?:\/\//);
  });

  it('applies the stored light/dark/high-contrast preference before paint', () => {
    expect(runThemeBoot({ stored: 'dark' })).toEqual({ theme: 'dark', themeColor: '#0d1117' });
    expect(runThemeBoot({ stored: 'light' })).toEqual({ theme: 'light', themeColor: '#fbfcfe' });
    expect(runThemeBoot({ stored: 'high-contrast' })).toEqual({
      theme: 'high-contrast',
      themeColor: '#ffffff',
    });
  });

  it('defaults a fresh visitor to Refined light', () => {
    expect(runThemeBoot({ stored: null, prefersDark: false })).toEqual({ theme: 'light', themeColor: '#fbfcfe' });
    // Even a dark OS preference does not override the explicit fresh-visitor default.
    expect(runThemeBoot({ stored: null, prefersDark: true })).toEqual({ theme: 'light', themeColor: '#fbfcfe' });
  });

  it('resolves an explicit system preference against the OS setting', () => {
    expect(runThemeBoot({ stored: 'system', prefersDark: true })).toEqual({ theme: 'dark', themeColor: '#0d1117' });
    expect(runThemeBoot({ stored: 'system', prefersDark: false })).toEqual({ theme: 'light', themeColor: '#fbfcfe' });
  });

  it('ignores invalid stored values and survives storage failures by falling back to light', () => {
    expect(runThemeBoot({ stored: 'neon', prefersDark: true })).toEqual({ theme: 'light', themeColor: '#fbfcfe' });
    expect(runThemeBoot({ stored: 'light', storageThrows: true })).toEqual({
      theme: 'light',
      themeColor: '#fbfcfe',
    });
  });

  it('agrees with the runtime theme module for every preference', () => {
    for (const preference of THEME_CYCLE) {
      const resolved = preference === 'system' ? 'light' : preference;
      const result = runThemeBoot({ stored: preference, prefersDark: false });
      expect(result.theme, preference).toBe(resolved);
      expect(result.themeColor, preference).toBe(THEME_META_COLORS[resolved]);
    }
  });

  it('keeps the runtime reader and boot fallback on the same light default', () => {
    expect(DEFAULT_THEME_PREFERENCE).toBe('light');
    expect(runReadStoredPreference(null)).toBe('light');
    expect(runReadStoredPreference('neon')).toBe('light');
    expect(runReadStoredPreference(null, true)).toBe('light');
    expect(runReadStoredPreference('dark')).toBe('dark');
    expect(runReadStoredPreference('high-contrast')).toBe('high-contrast');
  });
});

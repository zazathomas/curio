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

  it('declares the Warm Paper + Blue light palette', () => {
    const expected: Record<string, string> = {
      canvas: '#faf9f6',
      surface: '#ffffff',
      'surface-weak': '#f3f2ed',
      rail: '#f2f1ec',
      line: '#e4e2da',
      ink: '#1b1d20',
      muted: '#575c64',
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

  it('keeps typography on local-only font stacks (offline / air-gap safe)', () => {
    expect(light.get('--font-serif')).toMatch(/^'Source Serif 4 Variable', 'Source Serif 4'/);
    expect(light.get('--font-sans')).toMatch(/^'Inter Variable', Inter, ui-sans-serif, system-ui/);
    expect(light.get('--font-mono')).toMatch(/^ui-monospace, SFMono-Regular, Menlo/);
    // Zero external font/CDN requests: the stacks are local or system only.
    expect(styles).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    expect(styles).not.toMatch(/@import\s+url\(/);
  });

  it('declares the shared control and card radii', () => {
    expect(light.get('--radius-control')).toBe('8px');
    expect(light.get('--radius-card')).toBe('10px');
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
    // The static document already declares the dark canvas (no light flash before boot).
    expect(html).toMatch(/<meta name="theme-color" content="#0d1117"/);
    // No external origin ever referenced from the document itself.
    expect(html).not.toMatch(/src="https?:\/\//);
    expect(html).not.toMatch(/href="https?:\/\//);
  });

  it('applies the stored light/dark/high-contrast preference before paint', () => {
    expect(runThemeBoot({ stored: 'dark' })).toEqual({ theme: 'dark', themeColor: '#0d1117' });
    expect(runThemeBoot({ stored: 'light' })).toEqual({ theme: 'light', themeColor: '#faf9f6' });
    expect(runThemeBoot({ stored: 'high-contrast' })).toEqual({
      theme: 'high-contrast',
      themeColor: '#ffffff',
    });
  });

  it('defaults a fresh visitor to dark', () => {
    expect(runThemeBoot({ stored: null, prefersDark: false })).toEqual({ theme: 'dark', themeColor: '#0d1117' });
    // Even a light OS preference does not override the explicit fresh-visitor default.
    expect(runThemeBoot({ stored: null, prefersDark: true })).toEqual({ theme: 'dark', themeColor: '#0d1117' });
  });

  it('resolves an explicit system preference against the OS setting', () => {
    expect(runThemeBoot({ stored: 'system', prefersDark: true })).toEqual({ theme: 'dark', themeColor: '#0d1117' });
    expect(runThemeBoot({ stored: 'system', prefersDark: false })).toEqual({ theme: 'light', themeColor: '#faf9f6' });
  });

  it('ignores invalid stored values and survives storage failures by falling back to dark', () => {
    expect(runThemeBoot({ stored: 'neon', prefersDark: false })).toEqual({ theme: 'dark', themeColor: '#0d1117' });
    expect(runThemeBoot({ stored: 'light', storageThrows: true })).toEqual({
      theme: 'dark',
      themeColor: '#0d1117',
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

  it('keeps the runtime reader and boot fallback on the same dark default', () => {
    expect(DEFAULT_THEME_PREFERENCE).toBe('dark');
    expect(runReadStoredPreference(null)).toBe('dark');
    expect(runReadStoredPreference('neon')).toBe('dark');
    expect(runReadStoredPreference(null, true)).toBe('dark');
    expect(runReadStoredPreference('light')).toBe('light');
    expect(runReadStoredPreference('high-contrast')).toBe('high-contrast');
  });
});

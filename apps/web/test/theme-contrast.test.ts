import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * UI-UX U1 + OpenCode D1 verification: the semantic theme tokens in apps/web/src/styles.css
 * keep >= 4.5:1 (and >= 7:1 in the high-contrast theme) contrast in every theme, and the
 * pre-paint theme boot behaves (zero flash, localStorage-driven, no external requests).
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
    const muted = token(theme.tokens, 'muted');
    expect(contrastRatio(muted, surface)).toBeGreaterThanOrEqual(theme.min);
    expect(contrastRatio(muted, canvas)).toBeGreaterThanOrEqual(theme.min);
  });

  it.each(THEMES.map((theme) => [theme.name, theme]))('%s theme keeps faint text readable', (_name, theme) => {
    // The numbered nav index markers use --color-faint, including on hover fills.
    for (const background of ['surface', 'canvas', 'surface-hover'] as const) {
      expect(contrastRatio(token(theme.tokens, 'faint'), token(theme.tokens, background))).toBeGreaterThanOrEqual(
        theme.min,
      );
    }
    for (const background of ['surface-weak', 'surface-hover'] as const) {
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

  it.each(THEMES.map((theme) => [theme.name, theme]))('%s theme keeps solid-action text readable', (_name, theme) => {
    // Primary actions use monochrome inverted ink (OpenCode design language §1.3).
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

  /*
   * OpenCode D1: the palette is a pure achromatic 11-step neutral ramp — never a
   * tinted (cool blue-gray) ramp — and primary ink contrasts with the inverted fill.
   */
  it('uses the OpenCode achromatic neutral ramp', () => {
    const expected: Record<'light' | 'dark', Record<string, string>> = {
      light: {
        canvas: '#fbfbfb',
        surface: '#ffffff',
        'surface-weak': '#f5f5f5',
        'surface-hover': '#eeeeee',
        line: '#e0e0e0',
        'line-strong': '#d2d2d2',
        faint: '#666666',
        muted: '#5c5c5c',
        'ink-soft': '#3a3a3a',
        ink: '#161616',
        'ink-inverted': '#ffffff',
        accent: '#3b5cf6',
        success: '#157a3c',
        warning: '#9a5b00',
        danger: '#c92a2a',
      },
      dark: {
        canvas: '#0c0c0c',
        surface: '#161616',
        'surface-weak': '#1a1a1a',
        'surface-hover': '#242424',
        line: '#2e2e2e',
        'line-strong': '#4b4b4b',
        faint: '#8f8f8f',
        muted: '#9e9e9e',
        'ink-soft': '#c7c7cc',
        ink: '#fafafa',
        'ink-inverted': '#0c0c0c',
        accent: '#4f8bff',
        success: '#30d158',
        warning: '#ff9f0a',
        danger: '#ff453a',
      },
    };
    for (const [themeName, tokens] of Object.entries(expected)) {
      const theme = themeName === 'light' ? light : dark;
      for (const [name, value] of Object.entries(tokens)) {
        expect(token(theme, name), `${themeName} --color-${name}`).toBe(value);
      }
    }
  });

  it('keeps light and dark neutrals achromatic (r = g = b)', () => {
    const neutralTokens = [
      'canvas',
      'surface',
      'surface-weak',
      'surface-hover',
      'line',
      'line-strong',
      'faint',
      'muted',
      'ink-soft',
      'ink',
      'ink-inverted',
    ];
    for (const theme of [light, dark, highContrast]) {
      for (const name of neutralTokens) {
        const [r, g, b] = parseHex(token(theme, name));
        // Achromatic within a hair (no cool blue-gray/slate tint), never a hue shift.
        expect(Math.max(r, g, b) - Math.min(r, g, b), `--color-${name} ${token(theme, name)} must be neutral`).toBeLessThanOrEqual(
          5,
        );
      }
    }
  });

  it('declares the local monospace/sans stacks and 400-weight mono display headings', () => {
    expect(light.get('--font-mono')).toMatch(/^ui-monospace, SFMono-Regular, Menlo/);
    expect(light.get('--font-sans')).toMatch(/^Inter, ui-sans-serif, system-ui/);
    // Display headings are monospace at weight 400; `.prose` (artifact content) is exempt.
    expect(styles).toMatch(
      /:is\(h1, h2, h3\):not\(\.prose h1, \.prose h2, \.prose h3\)\s*\{[^}]*font-family:\s*var\(--font-mono\)[^}]*font-weight:\s*400/,
    );
    expect(styles).toMatch(/h1:not\(\.prose h1\)\s*\{[^}]*letter-spacing:\s*-0\.03em/);
    // Zero external font/CDN requests: the stack is local or system only.
    expect(styles).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    expect(styles).not.toMatch(/@import\s+url\(/);
  });

  it('declares razor-sharp 0px geometry outside soft chat bubbles', () => {
    expect(styles).toMatch(/\*,\s*\n?\*::before,\s*\n?\*::after\s*\{\s*\n?\s*border-radius:\s*0;/);
    const withoutChatBubbles = styles.replace(/\.curio-chat-[a-z-]+\s*\{[^}]*\}/g, '');
    expect(withoutChatBubbles).not.toMatch(/border-radius:\s*(?!0;)[\d.]/);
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
    // No external origin ever referenced from the document itself.
    expect(html).not.toMatch(/src="https?:\/\//);
    expect(html).not.toMatch(/href="https?:\/\//);
  });

  it('applies the stored light/dark/high-contrast preference before paint', () => {
    expect(runThemeBoot({ stored: 'dark' })).toEqual({ theme: 'dark', themeColor: '#0c0c0c' });
    expect(runThemeBoot({ stored: 'light' })).toEqual({ theme: 'light', themeColor: '#fbfbfb' });
    expect(runThemeBoot({ stored: 'high-contrast' })).toEqual({
      theme: 'high-contrast',
      themeColor: '#ffffff',
    });
  });

  it('defaults to dark when missing and resolves explicit system preference', () => {
    expect(runThemeBoot({ stored: null, prefersDark: false })).toEqual({ theme: 'dark', themeColor: '#0c0c0c' });
    expect(runThemeBoot({ stored: null, prefersDark: true })).toEqual({ theme: 'dark', themeColor: '#0c0c0c' });
    expect(runThemeBoot({ stored: 'system', prefersDark: true })).toEqual({ theme: 'dark', themeColor: '#0c0c0c' });
    expect(runThemeBoot({ stored: 'system', prefersDark: false })).toEqual({ theme: 'light', themeColor: '#fbfbfb' });
  });

  it('ignores invalid stored values and survives storage failures by falling back to dark', () => {
    expect(runThemeBoot({ stored: 'neon', prefersDark: false })).toEqual({ theme: 'dark', themeColor: '#0c0c0c' });
    expect(runThemeBoot({ stored: 'light', storageThrows: true, prefersDark: false })).toEqual({
      theme: 'dark',
      themeColor: '#0c0c0c',
    });
  });
});

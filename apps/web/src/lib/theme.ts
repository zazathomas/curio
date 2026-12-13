import { useCallback, useEffect, useMemo, useState } from 'react';

/** Theme preference stored in localStorage and applied pre-paint by theme-boot.js. */
export type ThemePreference = 'system' | 'light' | 'dark' | 'high-contrast';

/** Theme actually rendered (system is resolved to light or dark). */
export type ResolvedTheme = 'light' | 'dark' | 'high-contrast';

export const THEME_STORAGE_KEY = 'curio:theme';
const THEME_CHANGE_EVENT = 'curio:theme-change';

const VALID_PREFERENCES: readonly ThemePreference[] = ['system', 'light', 'dark', 'high-contrast'];

export const THEME_CYCLE: readonly ThemePreference[] = ['system', 'light', 'dark', 'high-contrast'];

export const THEME_LABELS: Record<ThemePreference, string> = {
  system: 'System',
  light: 'Light',
  dark: 'Dark',
  'high-contrast': 'High contrast',
};

export function cycleTheme(current: ThemePreference): ThemePreference {
  const index = THEME_CYCLE.indexOf(current);
  return THEME_CYCLE[(index + 1) % THEME_CYCLE.length] ?? 'system';
}

/** Matches the Refined canvas color in `styles.css` (and `theme-boot.js`). */
export const THEME_META_COLORS: Record<ResolvedTheme, string> = {
  light: '#fbfcfe',
  dark: '#0d1117',
  'high-contrast': '#ffffff',
};

/** New visitors (and invalid/blocked storage) start in Refined light. */
export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'light';

function isValidPreference(value: unknown): value is ThemePreference {
  return typeof value === 'string' && (VALID_PREFERENCES as readonly string[]).includes(value);
}

export function readStoredPreference(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isValidPreference(stored) ? stored : DEFAULT_THEME_PREFERENCE;
  } catch {
    return DEFAULT_THEME_PREFERENCE;
  }
}

function systemPrefersDark(): boolean {
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** Apply the resolved theme to <html> and keep <meta name="theme-color"> in sync. */
export function applyResolvedTheme(theme: ResolvedTheme): void {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_META_COLORS[theme] ?? THEME_META_COLORS.light);
}

export interface UseThemeResult {
  /** The stored preference ("system" follows the OS setting). */
  preference: ThemePreference;
  /** The theme currently rendered. */
  resolved: ResolvedTheme;
  /** Persist a new preference; applies it immediately and across tabs. */
  setPreference: (preference: ThemePreference) => void;
}

/**
 * Theme state for the appearance switcher (UI-UX U1).
 *
 * theme-boot.js applies the stored preference before first paint; this hook keeps
 * React state in sync, follows OS changes while on "system", and mirrors changes made
 * in other tabs via the `storage` event.
 */
export function useTheme(): UseThemeResult {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => readStoredPreference());
  const [systemDark, setSystemDark] = useState<boolean>(() => systemPrefersDark());

  // Follow the OS light/dark setting while the preference is "system".
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent): void => setSystemDark(event.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  // Cross-tab and same-tab sync: another tab or another useTheme() consumer
  // writing the theme preference updates this instance live.
  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== THEME_STORAGE_KEY) return;
      setPreferenceState(readStoredPreference());
    };
    const onThemeChange = (): void => {
      setPreferenceState(readStoredPreference());
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(THEME_CHANGE_EVENT, onThemeChange);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(THEME_CHANGE_EVENT, onThemeChange);
    };
  }, []);

  const resolved: ResolvedTheme = useMemo(
    () => (preference === 'system' ? (systemDark ? 'dark' : 'light') : preference),
    [preference, systemDark],
  );

  // Keep the DOM in sync with the resolved theme (boot script already did the first one).
  useEffect(() => {
    applyResolvedTheme(resolved);
  }, [resolved]);

  const setPreference = useCallback((next: ThemePreference) => {
    if (!isValidPreference(next)) return;
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* Storage unavailable: still apply it for this tab. */
    }
    setPreferenceState(next);
    window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT));
  }, []);

  return { preference, resolved, setPreference };
}

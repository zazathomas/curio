import { useSyncExternalStore } from 'react';

/** Theme preference stored in localStorage and applied pre-paint by theme-boot.js. */
export type ThemePreference = 'system' | 'light' | 'dark' | 'high-contrast';

/** Theme actually rendered (system is resolved to light or dark). */
export type ResolvedTheme = 'light' | 'dark' | 'high-contrast';

export const THEME_STORAGE_KEY = 'curio:theme';
const THEME_CHANGE_EVENT = 'curio:theme-change';
const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)';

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

/** New visitors (and invalid/blocked storage) start in Refined dark. */
export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'dark';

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
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(SYSTEM_DARK_QUERY).matches
      : false;
  } catch {
    return false;
  }
}

/** Apply the resolved theme to <html> and keep <meta name="theme-color"> in sync. */
export function applyResolvedTheme(theme: ResolvedTheme): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_META_COLORS[theme] ?? THEME_META_COLORS.dark);
}

export interface ThemeSnapshot {
  /** The stored preference ("system" follows the OS setting). */
  preference: ThemePreference;
  /** The theme currently rendered. */
  resolved: ResolvedTheme;
}

function resolveTheme(preference: ThemePreference, dark: boolean): ResolvedTheme {
  return preference === 'system' ? (dark ? 'dark' : 'light') : preference;
}

/*
 * One module-level store owns every theme listener (localStorage `storage`,
 * `curio:theme-change`, and the prefers-color-scheme media query). Consumers subscribe
 * through useSyncExternalStore and share one referentially stable snapshot.
 */
let snapshot: ThemeSnapshot | null = null;
let systemDark: boolean | null = null;
let listenersAttached = false;
const listeners = new Set<() => void>();

function computeSnapshot(): ThemeSnapshot {
  if (systemDark === null) systemDark = systemPrefersDark();
  const preference = readStoredPreference();
  return { preference, resolved: resolveTheme(preference, systemDark) };
}

/** Current theme snapshot. Stable between actual preference/resolution changes. */
export function getThemeSnapshot(): ThemeSnapshot {
  if (!snapshot) snapshot = computeSnapshot();
  return snapshot;
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function syncFromEnvironment(shouldNotify: boolean): void {
  const previous = snapshot;
  const next = computeSnapshot();
  if (previous && previous.preference === next.preference && previous.resolved === next.resolved) {
    snapshot = previous;
    return;
  }
  snapshot = next;
  applyResolvedTheme(next.resolved);
  if (shouldNotify) notify();
}

function attachListeners(): void {
  if (listenersAttached || typeof window === 'undefined') return;
  listenersAttached = true;

  let media: MediaQueryList | null = null;
  try {
    media = typeof window.matchMedia === 'function' ? window.matchMedia(SYSTEM_DARK_QUERY) : null;
  } catch {
    media = null;
  }
  systemDark = media ? media.matches : false;
  if (media) {
    media.addEventListener('change', (event: MediaQueryListEvent) => {
      systemDark = event.matches;
      syncFromEnvironment(true);
    });
  }

  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
    syncFromEnvironment(true);
  });
  window.addEventListener(THEME_CHANGE_EVENT, () => {
    syncFromEnvironment(true);
  });
}

/** Subscribe to the shared theme store (useSyncExternalStore contract). */
export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  attachListeners();
  // Re-sync in case the OS or another tab changed the theme before this subscriber mounted.
  if (snapshot) syncFromEnvironment(true);
  else {
    snapshot = computeSnapshot();
    applyResolvedTheme(snapshot.resolved);
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Persist a preference, apply it immediately, and notify same-tab listeners. */
export function setThemePreference(next: ThemePreference): void {
  if (!isValidPreference(next)) return;
  attachListeners();
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    /* Storage unavailable: still apply it for this tab. */
  }
  if (systemDark === null) systemDark = systemPrefersDark();
  const resolved = resolveTheme(next, systemDark);
  if (!snapshot || snapshot.preference !== next || snapshot.resolved !== resolved) {
    snapshot = { preference: next, resolved };
    applyResolvedTheme(resolved);
    notify();
  }
  // Preserve the window contract for non-React listeners.
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT));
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
 * React state in sync through the shared external store, follows OS changes while on
 * "system", and mirrors changes made in other tabs via the `storage` event.
 */
export function useTheme(): UseThemeResult {
  const current = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot);
  return { preference: current.preference, resolved: current.resolved, setPreference: setThemePreference };
}

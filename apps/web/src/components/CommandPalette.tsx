import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useNavigate } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import { api, type ArtifactSummary } from '../lib/api';
import { useTheme, type ThemePreference } from '../lib/theme';

/**
 * Command Palette (UI-UX U3): ⌘K / Ctrl+K anywhere.
 *
 * Groups: contextual actions registered by the active page (`useCommands`), artifact
 * search + recents, navigation, and appearance. Fully keyboard driven with an
 * ARIA 1.2 combobox + listbox pattern (`aria-activedescendant`, arrows, Enter, Esc).
 */

export interface CommandAction {
  id: string;
  label: string;
  /** Short usage hint rendered on the right (e.g. "e", "F"). */
  hint?: string;
  /** Extra search terms. */
  keywords?: string;
  run: () => void;
}

type SetCommands = (actions: CommandAction[]) => void;

const CommandListContext = createContext<SetCommands | null>(null);

/**
 * Register the active page's contextual actions (UI-UX U3). Pass a memoized array;
 * actions re-register (with fresh closures) whenever the dependencies change and
 * unregister when the page unmounts.
 */
export function useCommands(actions: CommandAction[]): void {
  const setCommands = useContext(CommandListContext);
  useEffect(() => {
    setCommands?.(actions);
    return () => setCommands?.([]);
  }, [setCommands, actions]);
}

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void;
}

interface RecentArtifact {
  slug: string;
  title: string;
}

const RECENTS_KEY = 'curio:recent-artifacts';
const RECENTS_LIMIT = 5;

function readRecents(): RecentArtifact[] {
  try {
    const raw = window.localStorage.getItem(RECENTS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is RecentArtifact =>
          typeof item === 'object' &&
          item !== null &&
          typeof (item as RecentArtifact).slug === 'string' &&
          typeof (item as RecentArtifact).title === 'string',
      )
      .slice(0, RECENTS_LIMIT);
  } catch {
    return [];
  }
}

function writeRecents(next: RecentArtifact[]): void {
  try {
    window.localStorage.setItem(RECENTS_KEY, JSON.stringify(next.slice(0, RECENTS_LIMIT)));
  } catch {
    /* Storage unavailable: recents are best-effort. */
  }
}

function rememberArtifact(slug: string, title: string): void {
  const next = [{ slug, title }, ...readRecents().filter((item) => item.slug !== slug)];
  writeRecents(next);
}

const THEME_PREFERENCES: { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'Use system theme' },
  { value: 'light', label: 'Switch to Light theme' },
  { value: 'dark', label: 'Switch to Dark theme' },
  { value: 'high-contrast', label: 'Switch to High contrast theme' },
];

interface CommandStore {
  get: () => CommandAction[];
  set: (actions: CommandAction[]) => void;
  subscribe: (listener: () => void) => () => void;
}

function createCommandStore(): CommandStore {
  let current: CommandAction[] = [];
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (actions) => {
      current = actions;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function CommandPaletteProvider({ children }: { children: ReactNode }) {
  const storeRef = useRef<CommandStore | null>(null);
  if (!storeRef.current) storeRef.current = createCommandStore();
  const store = storeRef.current;
  const [open, setOpen] = useState(false);

  // Keep the context value permanently stable so registering page commands or typing in
  // the palette never re-renders the wrapped application tree.
  const setCommands = useCallback<SetCommands>((actions) => store.set(actions), [store]);
  const close = useCallback(() => setOpen(false), []);

  /* Keyboard + header trigger live outside the dialog so closing unmounts its tree. */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen((current) => {
          if (current) return false;
          // Ignore when another modal is already capturing input (UI-UX U3).
          if (document.querySelector('[role="dialog"]')) return current;
          return true;
        });
      }
    };
    const onOpenEvent = (): void => setOpen(true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('curio:open-palette', onOpenEvent);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('curio:open-palette', onOpenEvent);
    };
  }, []);

  return (
    <CommandListContext.Provider value={setCommands}>
      {children}
      {open ? <CommandPaletteDialog store={store} onClose={close} /> : null}
    </CommandListContext.Provider>
  );
}

function CommandPaletteDialog({ store, onClose }: { store: CommandStore; onClose: () => void }) {
  const navigate = useNavigate();
  const { setPreference } = useTheme();
  const [commands, setCommands] = useState<CommandAction[]>(() => store.get());
  const [query, setQuery] = useState('');
  const [artifacts, setArtifacts] = useState<ArtifactSummary[]>([]);
  const [searching, setSearching] = useState(false);
  // Mounted fresh on every open, so recents are re-read from localStorage each time.
  const [recents, setRecents] = useState<RecentArtifact[]>(() => readRecents());
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setCommands(store.get());
    return store.subscribe(() => setCommands(store.get()));
  }, [store]);

  const openArtifact = useCallback(
    (slug: string, title: string) => {
      rememberArtifact(slug, title);
      setRecents(readRecents());
      onClose();
      navigate(`/a/${slug}`);
    },
    [navigate, onClose],
  );

  /* Debounced artifact search (authenticated users only), aborting superseded requests. */
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      setArtifacts([]);
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void api
        .listArtifacts({ scope: 'mine', query: trimmed, limit: 8 }, controller.signal)
        .then((result) => {
          if (!cancelled && !controller.signal.aborted) setArtifacts(result.artifacts);
        })
        .catch(() => {
          if (!cancelled && !controller.signal.aborted) setArtifacts([]);
        })
        .finally(() => {
          if (!cancelled && !controller.signal.aborted) setSearching(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];
    const trimmed = query.trim().toLowerCase();
    const matches = (item: { label: string; keywords?: string }): boolean =>
      trimmed.length === 0 ||
      item.label.toLowerCase().includes(trimmed) ||
      (item.keywords ?? '').toLowerCase().includes(trimmed);

    for (const action of commands) {
      const item = { ...action, id: `action:${action.id}`, group: 'Actions' };
      if (matches(item)) list.push(item);
    }

    if (trimmed.length === 0) {
      for (const recent of recents) {
        list.push({
          id: `recent:${recent.slug}`,
          group: 'Recent',
          label: recent.title,
          keywords: recent.slug,
          run: () => openArtifact(recent.slug, recent.title),
        });
      }
    }
    for (const artifact of artifacts) {
      list.push({
        id: `artifact:${artifact.slug}`,
        group: 'Artifacts',
        label: artifact.title,
        keywords: `${artifact.slug} ${artifact.type}`,
        run: () => openArtifact(artifact.slug, artifact.title),
      });
    }

    const navigation: { to: string; label: string; keywords: string }[] = [
      { to: '/', label: 'Go to Gallery', keywords: 'home artifacts owned' },
      { to: '/?scope=mine', label: 'Go to Owned artifacts', keywords: 'mine owned gallery' },
      { to: '/?scope=shared', label: 'Go to Shared with me', keywords: 'shared gallery' },
      { to: '/inbox', label: 'Go to Inbox', keywords: 'mentions proposals confirmations pending approvals review hl2' },
      { to: '/settings', label: 'Go to Settings', keywords: 'tokens sessions aliases appearance' },
    ];
    for (const nav of navigation) {
      const item = { id: `nav:${nav.to}`, group: 'Navigation', label: nav.label, keywords: nav.keywords };
      if (matches(item)) list.push({ ...item, run: () => (onClose(), navigate(nav.to)) });
    }

    for (const theme of THEME_PREFERENCES) {
      const item = { id: `theme:${theme.value}`, group: 'Appearance', label: theme.label, keywords: 'theme dark light contrast system' };
      if (matches(item)) {
        list.push({ ...item, run: () => (onClose(), setPreference(theme.value)) });
      }
    }

    return list;
  }, [commands, query, artifacts, recents, navigate, openArtifact, onClose, setPreference]);

  /* Keep the active index valid as the list changes. */
  useEffect(() => {
    setActiveIndex((current) => Math.min(current, Math.max(0, items.length - 1)));
  }, [items.length]);

  const runItem = useCallback(
    (item: PaletteItem | undefined) => {
      if (!item) return;
      item.run();
    },
    [],
  );

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (items.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((current) => (current + delta + items.length) % items.length);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(Math.max(0, items.length - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      runItem(items[activeIndex]);
    }
  };

  /* Scroll the active option into view. */
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const active = list.querySelector('[aria-selected="true"]');
    active?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  let lastGroup = '';

  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next) onClose(); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-50 bg-black/40" />
          <Dialog.Content
            className="curio-card curio-overlay-shadow fixed left-1/2 top-[12vh] z-50 w-[min(36rem,calc(100vw-2rem))] -translate-x-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] focus:outline-none"
            aria-describedby={undefined}
            data-testid="command-palette"
          >
            <Dialog.Title className="sr-only">Command palette</Dialog.Title>
            <div className="flex items-center gap-2 border-b border-[var(--color-line)] px-4 py-3">
              <span aria-hidden="true" className="font-mono text-[var(--color-muted)]">
                ⌕
              </span>
              {/* ARIA 1.2 combobox driving the listbox below. */}
              <input
                autoFocus
                role="combobox"
                aria-expanded="true"
                aria-controls="command-listbox"
                aria-activedescendant={items[activeIndex] ? `command-option-${activeIndex}` : undefined}
                aria-label="Search commands and artifacts"
                autoComplete="off"
                spellCheck={false}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={onKeyDown}
                placeholder="Search commands, artifacts, pages…"
                className="w-full bg-transparent text-sm text-[var(--color-ink)] outline-none placeholder:text-[var(--color-muted)]"
              />
              <kbd className="border border-[var(--color-line)] px-1.5 py-0.5 font-mono text-xs text-[var(--color-muted)]">
                ↵
              </kbd>
              <kbd className="border border-[var(--color-line)] px-1.5 py-0.5 font-mono text-xs text-[var(--color-muted)]">
                Esc
              </kbd>
            </div>
            <div
              ref={listRef}
              id="command-listbox"
              role="listbox"
              aria-label="Commands"
              className="max-h-80 overflow-y-auto py-1"
            >
              {items.map((item, index) => {
                const header =
                  item.group !== lastGroup ? ((lastGroup = item.group), item.group) : null;
                return (
                  <div key={item.id}>
                    {header ? (
                      <p className="px-4 pb-1 pt-3 font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                        {header}
                      </p>
                    ) : null}
                    <div
                      id={`command-option-${index}`}
                      role="option"
                      aria-selected={index === activeIndex}
                      tabIndex={-1}
                      className={`flex min-h-[44px] cursor-pointer items-center gap-2 border-l-2 px-4 py-1.5 text-sm ${
                        index === activeIndex
                          ? 'border-[var(--color-primary)] bg-[var(--color-tint)] text-[var(--color-ink)]'
                          : 'border-transparent text-[var(--color-ink-soft)]'
                      }`}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => runItem(item)}
                    >
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {item.hint ? (
                        <kbd className="border border-[var(--color-line)] px-1.5 py-0.5 font-mono text-xs text-[var(--color-muted)]">
                          {item.hint}
                        </kbd>
                      ) : null}
                    </div>
                  </div>
                );
              })}
              {items.length === 0 ? (
                <p className="px-4 py-4 font-mono text-sm text-[var(--color-muted)]" role="status">
                  {searching ? 'Searching…' : 'No matches.'}
                </p>
              ) : null}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
  );
}

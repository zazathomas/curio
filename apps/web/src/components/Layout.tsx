import { createContext, Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  Command,
  Contrast,
  HelpCircle,
  Inbox,
  Layers,
  LayoutGrid,
  LayoutTemplate,
  LogOut,
  Menu,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  ShieldCheck,
  Star,
  Sun,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { api } from '../lib/api';
import { TOUCH_QUERY } from '../lib/touch';
import { preloadAdminPage, preloadReviewInboxPage, preloadSettingsPage } from '../App';
import { cycleTheme, THEME_CYCLE, THEME_LABELS, useTheme, type ResolvedTheme, type ThemePreference } from '../lib/theme';
import { useDialogFocusRestore } from '../lib/workspaceFocus';
import { Avatar } from './ui';
import { useAnnounce } from './LiveAnnouncer';

export interface Branding {
  name: string;
  banner_text: string;
  banner_tone: 'neutral' | 'info' | 'warning';
  logo_url?: string | undefined;
  favicon_url?: string | undefined;
}

export interface LayoutProps {
  me: { email: string; is_operator: boolean } | null;
  /** Set to `plugin` for gateway/tailnet identities (AUTH-6 badge). */
  authSource?: string | undefined;
  /** Optional workspace branding (UI-UX U2). */
  branding?: Branding | undefined;
  children: ReactNode;
  onSignOut?: () => void;
  headerActions?: ReactNode;
  /** Side rail (UI-UX U2): controlled open state (uncontrolled when omitted). */
  sideRailOpen?: boolean | undefined;
  /** Called whenever the rail opens or closes (drawer Escape/close included). */
  onSideRailOpenChange?: ((open: boolean) => void) | undefined;
  /** Controlled rail title (the last `open(title)` wins when omitted). */
  sideRailTitle?: string | undefined;
}

/* ------------------------------------------------------------------ */
/* Side rail: inline <aside> on lg+, Radix slide-over drawer on < lg.  */
/* Pages portal their live content into `target`, so props stay fresh.  */
/* ------------------------------------------------------------------ */

interface SideRailAPI {
  /** Open the side rail (comments, ...) with a title and an optional owner key. */
  open: (title: string, owner?: string | null) => void;
  close: () => void;
  /** Temporarily hide the rail (e.g. while an in-page Review/Share view takes the stage) without losing its state or stealing focus. */
  setSuspended: (suspended: boolean) => void;
  /** True while the rail is open (inline aside on lg+, drawer below lg). */
  isOpen: boolean;
  /** Owner key passed to `open()` (lets pages tell "is this my rail?"). */
  owner: string | null;
  /** DOM node pages should portal rail content into (null until mounted). */
  target: HTMLElement | null;
}

const SideRailContext = createContext<SideRailAPI | null>(null);

/**
 * Register content in the app's side rail (UI-UX U2). Call `open(title)` when the
 * rail should appear, then portal live content into `target` — content rendered
 * through the portal keeps re-rendering with fresh page props.
 */
export function useSideRail(): SideRailAPI | null {
  return useContext(SideRailContext);
}

/* ------------------------------------------------------------------ */
/* Artifact full-mode slim header portal (Claude Artifacts layout).    */
/* ------------------------------------------------------------------ */

interface ArtifactHeaderAPI {
  target: HTMLElement | null;
  active: boolean;
}

const ArtifactHeaderContext = createContext<ArtifactHeaderAPI>({ target: null, active: false });

export function useArtifactHeader(): ArtifactHeaderAPI {
  return useContext(ArtifactHeaderContext);
}

/* ------------------------------------------------------------------ */
/* Library rail extras: pages portal folder navigation into the rail.  */
/* ------------------------------------------------------------------ */

export interface WorkspaceCounts {
  all?: number;
  starred?: number;
  templates?: number;
  shared?: number;
  review?: number;
}

interface NavRailExtrasAPI {
  /** DOM node a page portals extra rail content into (null until mounted). */
  target: HTMLElement | null;
  /** Update the workspace filter counts shown along the right edge of the rail. */
  updateCounts: (patch: WorkspaceCounts) => void;
}

const NavRailExtrasContext = createContext<NavRailExtrasAPI>({ target: null, updateCounts: () => {} });

/**
 * Portal page-specific navigation (the library's folders) into the desktop rail,
 * so navigation and folders share one collapsible rail instead of a second column.
 * The rail hides the slot while collapsed, but keeps it mounted for focus and DnD.
 */
export function useNavRailExtras(): NavRailExtrasAPI {
  return useContext(NavRailExtrasContext);
}

/**
 * Breakpoint for the Refined rail (the design's `LG`, 900px): above it the fixed rail
 * carries navigation, below it the compact header's hamburger opens the drawer.
 */
export const LG_QUERY = '(min-width: 900px)';

/** Reactive media query hook (UI-UX U2/U5: responsive layout decisions in React). */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = (event: MediaQueryListEvent): void => setMatches(event.matches);
    setMatches(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/**
 * Reactive touch-viewport state plus the visual-viewport CSS variables, driven by one
 * TOUCH_QUERY media listener instead of a duplicate per feature.
 */
function useTouchViewportMatch(): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(TOUCH_QUERY).matches);
  useEffect(() => {
    const media = window.matchMedia(TOUCH_QUERY);
    const viewport = window.visualViewport;
    const root = document.documentElement;
    let frame = 0;
    const clear = (): void => {
      root.style.removeProperty('--visible-height');
      root.style.removeProperty('--visible-top');
    };
    const update = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!media.matches || viewport?.scale !== 1) return clear();
        if (!viewport) return;
        root.style.setProperty('--visible-height', `${viewport.height}px`);
        root.style.setProperty('--visible-top', `${viewport.offsetTop}px`);
      });
    };
    const onChange = (event: MediaQueryListEvent): void => {
      setMatches(event.matches);
      update();
    };
    setMatches(media.matches);
    update();
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    media.addEventListener('change', onChange);
    return () => {
      cancelAnimationFrame(frame);
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
      media.removeEventListener('change', onChange);
      clear();
    };
  }, []);
  return matches;
}

/* ------------------------------------------------------------------ */
/* Navigation model                                                    */
/* ------------------------------------------------------------------ */

interface NavItem {
  to: string;
  label: string;
}

/** Icon per destination (a stable model independent of roles). */
const NAV_ICON: Record<string, LucideIcon> = {
  '/': LayoutGrid,
  '/?starred=1': Star,
  '/?scope=templates': LayoutTemplate,
  '/?scope=shared': Users,
  '/inbox': Inbox,
  '/settings': Settings,
  '/admin': ShieldCheck,
};

/** Compact-drawer group headings; the desktop rail uses the Refined sections instead. */
const NAV_GROUP: Record<string, string> = {
  '/': 'Library',
  '/?starred=1': 'Library',
  '/?scope=templates': 'Library',
  '/?scope=shared': 'Library',
  '/inbox': 'Review',
  '/settings': 'Workspace',
  '/admin': 'Workspace',
};

function navGroupFor(to: string): string {
  return NAV_GROUP[to] ?? 'Workspace';
}

/** Leaving a confirmation detail can resolve a pending action; refresh counts then, never on ordinary navigation. */
export function shouldRefreshCountsOnNavigate(previousPathname: string, pathname: string): boolean {
  return previousPathname !== pathname && /^\/confirm\//.test(previousPathname);
}

/** Route-chunk preloaders warmed on hover/focus from the shell navigation. Wrapped so
 * module evaluation never touches the App module bindings while App↔Layout circular imports
 * are still initializing. */
const NAV_PRELOAD: Record<string, () => void> = {
  '/inbox': () => preloadReviewInboxPage(),
  '/settings': () => preloadSettingsPage(),
  '/admin': () => preloadAdminPage(),
};

/**
 * The Refined workspace filters: every library scope plus the single review queue
 * (`/inbox`, which owns the live pending-confirmation count).
 */
function useNavItems(): NavItem[] {
  return useMemo(
    () => [
      { to: '/', label: 'All artifacts' },
      { to: '/?starred=1', label: 'Starred' },
      { to: '/?scope=templates', label: 'Templates' },
      { to: '/?scope=shared', label: 'Shared' },
      { to: '/inbox', label: 'Inbox' },
    ],
    [],
  );
}

/** Scope params that define which workspace filter is current. */
const NAV_SCOPE_PARAMS = ['scope', 'starred'] as const;

/**
 * Active state from the route *and* its query: `/` (All artifacts) must not light up
 * while a starred/shared scope is selected. `folder` is read too, but a folder lives
 * under All artifacts, so selecting one keeps that filter current.
 */
export function isNavActive(pathname: string, to: string, search: string): boolean {
  const [targetPath = '/', targetSearch = ''] = to.split('?');
  if (targetPath !== '/') {
    return pathname === targetPath || pathname.startsWith(`${targetPath}/`);
  }
  if (pathname !== '/') return false;
  const current = new URLSearchParams(search);
  const wanted = new URLSearchParams(targetSearch);
  for (const key of NAV_SCOPE_PARAMS) {
    if ((current.get(key) ?? null) !== (wanted.get(key) ?? null)) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Collapsible desktop nav rail                                       */
/* ------------------------------------------------------------------ */

/** localStorage key for the desktop nav rail's collapsed state. */
const NAV_COLLAPSED_KEY = 'curio.nav.collapsed';
/** localStorage key and bounds (px) for the user-resized desktop nav rail width. */
const NAV_WIDTH_KEY = 'curio.nav.width';
const NAV_MIN_WIDTH = 176;
const NAV_MAX_WIDTH = 360;
const NAV_DEFAULT_WIDTH = 195;

function clampNavWidth(width: number): number {
  return Math.max(NAV_MIN_WIDTH, Math.min(NAV_MAX_WIDTH, Math.round(width)));
}

function readNavWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(NAV_WIDTH_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampNavWidth(parsed) : null;
  } catch {
    return null;
  }
}

function writeNavWidth(width: number | null): void {
  try {
    if (width === null) window.localStorage.removeItem(NAV_WIDTH_KEY);
    else window.localStorage.setItem(NAV_WIDTH_KEY, String(clampNavWidth(width)));
  } catch {
    /* Storage unavailable: the resize still works for this page load. */
  }
}

function useNavWidth(): [
  number | null,
  (next: number | null) => void,
  (next: number | null) => void,
] {
  const [width, setWidth] = useState<number | null>(readNavWidth);
  /** Commit a width and persist it once (keyboard, double-click, or drag end). */
  const commit = useCallback((next: number | null) => {
    const clamped = next === null ? null : clampNavWidth(next);
    setWidth(clamped);
    writeNavWidth(clamped);
  }, []);
  /** Update the live width without touching localStorage (per-frame drag preview). */
  const preview = useCallback((next: number | null) => {
    setWidth(next === null ? null : clampNavWidth(next));
  }, []);
  return [width, commit, preview];
}

function readNavCollapsed(): boolean {
  try {
    return window.localStorage.getItem(NAV_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeNavCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(NAV_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch {
    /* Storage unavailable: the toggle still works for this page load. */
  }
}

/** Collapsed state of the desktop nav rail, persisted across page loads. */
function useNavCollapsed(): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(readNavCollapsed);
  // Persist in an effect, never inside the state updater: StrictMode double-invokes
  // updaters, so a side effect there would write twice and could store the wrong value.
  // The mount-time write merely echoes what `readNavCollapsed` just returned.
  useEffect(() => {
    writeNavCollapsed(collapsed);
  }, [collapsed]);
  const toggle = useCallback(() => setCollapsed((current) => !current), []);
  return [collapsed, toggle];
}

const BANNER_TONE_CLASS: Record<Branding['banner_tone'], string> = {
  neutral: 'bg-[var(--color-surface-weak)] text-[var(--color-ink-soft)]',
  info: 'bg-[var(--color-info-soft)] text-[var(--color-info)]',
  warning: 'bg-[var(--color-warning-soft)] text-[var(--color-warning)]',
};

/**
 * Refined app shell (WEB-8 + UI-UX U2 + OPENCODE-DESIGN-PLAN.md §1.4):
 *
 * - Desktop (≥900px): a fixed, full-height 195px navigation rail — wordmark, collapse
 *   toggle, WORKSPACE filters, the library's FOLDERS slot and a user-block menu. Desktop
 *   library routes have no global top header at all.
 * - Below 900px: a compact header (wordmark + hamburger) opening the same navigation rail
 *   content in a Radix drawer; the side rail becomes a right slide-over drawer too.
 * - The artifact workspace keeps a neutral full-width top-bar slot for the viewer's own
 *   toolbar and renders its comment rail as the context-pane card.
 *
 * Accessibility is unchanged: skip link, ARIA landmarks, F6 / Shift+F6 region cycling
 * across header → rail → main → side rail, `aria-current="page"` nav, and the live
 * pending-confirmation count on Inbox.
 */
export function Layout({
  me,
  authSource,
  branding,
  children,
  onSignOut,
  headerActions,
  sideRailOpen,
  onSideRailOpenChange,
  sideRailTitle,
}: LayoutProps) {
  const mainRef = useRef<HTMLElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const navRailRef = useRef<HTMLElement | null>(null);
  const [focusedRegion, setFocusedRegion] = useState<string | null>(null);
  const location = useLocation();
  const announce = useAnnounce();
  const isLg = useMediaQuery(LG_QUERY);
  // Keep a single portal target across tablet rotations. Moving the composer
  // between DOM nodes remounts it and discards a partially written reply.
  const touch = useTouchViewportMatch();
  const inlineRail = isLg && !touch;

  /* Mobile navigation drawer (UI-UX U2). */
  const [navOpen, setNavOpen] = useState(false);

  /* Side rail (UI-UX U2): controlled via props when given, internal state otherwise.
     Pages portal live content into `target`, so props never go stale. */
  const [internalRail, setInternalRail] = useState<{ open: boolean; title: string; owner: string | null }>({
    open: false,
    title: '',
    owner: null,
  });
  const [railTarget, setRailTarget] = useState<HTMLElement | null>(null);
  const [railSuspended, setRailSuspended] = useState(false);
  const [artifactHeaderTarget, setArtifactHeaderTarget] = useState<HTMLElement | null>(null);
  const [navRailExtrasTarget, setNavRailExtrasTarget] = useState<HTMLElement | null>(null);
  const [workspaceCounts, setWorkspaceCounts] = useState<WorkspaceCounts>({});
  const updateCounts = useCallback((patch: WorkspaceCounts) => {
    setWorkspaceCounts((current) => ({ ...current, ...patch }));
  }, []);
  const navRailExtrasAPI = useMemo<NavRailExtrasAPI>(
    () => ({ target: navRailExtrasTarget, updateCounts }),
    [navRailExtrasTarget, updateCounts],
  );
  const announceRef = useRef(announce);
  announceRef.current = announce;
  const onSideRailOpenChangeRef = useRef(onSideRailOpenChange);
  onSideRailOpenChangeRef.current = onSideRailOpenChange;
  const isArtifactFullView = /^\/a\/[^/]+(?:\/v\/\d+)?$/.test(location.pathname);
  const artifactHeaderAPI = useMemo<ArtifactHeaderAPI>(
    () => ({ target: isArtifactFullView ? artifactHeaderTarget : null, active: isArtifactFullView }),
    [isArtifactFullView, artifactHeaderTarget],
  );
  /* Strict focus restoration (UI-UX U2): remember the element that opened the rail
     and give focus back to it when the rail closes, whatever closed it. */
  const railReturnFocusRef = useRef<HTMLElement | null>(null);
  const railWasOpenRef = useRef(false);

  const railOpen = sideRailOpen ?? internalRail.open;
  const railTitle = sideRailTitle ?? internalRail.title;
  const showInlineAside = railOpen && inlineRail && !railSuspended;
  const setRailOpen = useCallback((open: boolean) => {
    setInternalRail((current) => ({ ...current, open }));
    onSideRailOpenChangeRef.current?.(open);
  }, []);

  /* Stable callbacks: rail toggles change the context state, but never re-create the
     open/close/setSuspended functions (pages close over them in effects and handlers). */
  const openSideRail = useCallback((title: string, owner: string | null = null) => {
    railReturnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setInternalRail({ open: true, title, owner });
    onSideRailOpenChangeRef.current?.(true);
  }, []);
  const closeSideRail = useCallback(() => {
    setInternalRail((current) => ({ ...current, open: false }));
    onSideRailOpenChangeRef.current?.(false);
  }, []);
  const suspendSideRail = useCallback((suspended: boolean) => setRailSuspended(suspended), []);

  const sideRailAPI = useMemo<SideRailAPI>(
    () => ({
      open: openSideRail,
      close: closeSideRail,
      setSuspended: suspendSideRail,
      isOpen: railOpen,
      owner: internalRail.open ? internalRail.owner : null,
      target: railOpen && !railSuspended ? railTarget : null,
    }),
    [openSideRail, closeSideRail, suspendSideRail, railOpen, internalRail.open, internalRail.owner, railSuspended, railTarget],
  );

  /* Restore focus to the rail's trigger whenever the rail closes. */
  useEffect(() => {
    if (railOpen) {
      railWasOpenRef.current = true;
      return;
    }
    if (!railWasOpenRef.current) return;
    railWasOpenRef.current = false;
    const target = railReturnFocusRef.current;
    railReturnFocusRef.current = null;
    if (target && target.isConnected) target.focus();
  }, [railOpen]);

  /* Close the rail and mobile drawer when navigating to a different pathname, before child
     route effects apply deep links (`?pane=history`, `?comment=`) for the new destination. */
  const railPathnameRef = useRef(location.pathname);
  useLayoutEffect(() => {
    if (railPathnameRef.current === location.pathname) return;
    railPathnameRef.current = location.pathname;
    setInternalRail((current) => ({ ...current, open: false, owner: null }));
    setRailSuspended(false);
    setNavOpen(false);
  }, [location.pathname]);

  /* Approving or denying a confirmation lives on /confirm/:id; refresh the nav counts when
     leaving it (a lightweight event, so ordinary route switches stay request-free). */
  const previousPathnameRef = useRef(location.pathname);
  useEffect(() => {
    const previous = previousPathnameRef.current;
    previousPathnameRef.current = location.pathname;
    if (shouldRefreshCountsOnNavigate(previous, location.pathname)) {
      window.dispatchEvent(new CustomEvent('curio:counts-dirty'));
    }
  }, [location.pathname]);

  /* Workspace filter counts + live pending-confirmation count (UI-UX U2): one coalesced
     `/api/v1/workspace/counts` request instead of per-scope list/inbox storms. It refreshes
     on mount/auth change/leaving artifact view, throttled window focus, a hidden-aware 30s
     poll, and a lightweight `curio:counts-dirty` event — never on every pathname change. */
  const [pendingCount, setPendingCount] = useState(0);
  const prevPendingCountRef = useRef(0);
  useEffect(() => {
    if (!me || isArtifactFullView) return;
    let active = true;
    let inFlight: AbortController | null = null;
    let lastFetchAt = 0;

    const loadCounts = (reason: 'init' | 'focus' | 'interval' | 'dirty'): void => {
      if (!active || inFlight) return;
      const now = Date.now();
      if (reason === 'focus' && now - lastFetchAt < 5_000) return;
      lastFetchAt = now;
      const controller = new AbortController();
      inFlight = controller;
      void api
        .workspaceCounts(controller.signal)
        .then((counts) => {
          if (!active || controller.signal.aborted) return;
          const patch: WorkspaceCounts = {};
          if (typeof counts.all === 'number') patch.all = counts.all;
          if (typeof counts.starred === 'number') patch.starred = counts.starred;
          if (typeof counts.templates === 'number') patch.templates = counts.templates;
          if (typeof counts.shared === 'number') patch.shared = counts.shared;
          if (typeof counts.review === 'number') patch.review = counts.review;
          if (Object.keys(patch).length > 0) {
            setWorkspaceCounts((current) => ({ ...current, ...patch }));
          }
          if (typeof counts.pending_confirmations === 'number') {
            const pending = counts.pending_confirmations;
            const previous = prevPendingCountRef.current;
            prevPendingCountRef.current = pending;
            setPendingCount(pending);
            if (pending > previous && pending > 0) {
              announceRef.current(
                `${pending} confirmation${pending === 1 ? '' : 's'} waiting for review`,
              );
            }
          }
        })
        .catch(() => {
          /* Signed out or rate limited: keep the last known counts. */
        })
        .finally(() => {
          if (inFlight === controller) inFlight = null;
        });
    };

    loadCounts('init');
    const onFocus = (): void => loadCounts('focus');
    const onDirty = (): void => loadCounts('dirty');
    const interval = window.setInterval(() => {
      if (!document.hidden) loadCounts('interval');
    }, 30_000);
    window.addEventListener('focus', onFocus);
    window.addEventListener('curio:counts-dirty', onDirty);
    return () => {
      active = false;
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('curio:counts-dirty', onDirty);
      window.clearInterval(interval);
      inFlight?.abort();
    };
  }, [me, isArtifactFullView]);

  /* F6 / Shift+F6 region cycling. Hidden regions (the desktop header on library routes,
     the mobile rail) are skipped, so desktop cycles rail → main → side rail and small
     screens cycle header → main → side rail. */
  const regions = useCallback(() => {
    return [headerRef.current, navRailRef.current, mainRef.current, railRef.current].filter(
      (element): element is HTMLElement => element !== null && element.getClientRects().length > 0,
    );
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'F6') return;
      // Never steal F6 from an open modal dialog.
      if (document.querySelector('[role="dialog"]')) return;
      const list = regions();
      if (list.length === 0) return;
      event.preventDefault();
      const active = document.activeElement;
      const currentIndex = list.findIndex((element) => element === active || element.contains(active));
      const delta = event.shiftKey ? -1 : 1;
      const nextIndex = currentIndex === -1 ? 0 : (currentIndex + delta + list.length) % list.length;
      const next = list[nextIndex];
      if (!next) return;
      next.focus();
      setFocusedRegion(next.dataset.region ?? null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [regions]);

  useEffect(() => {
    setFocusedRegion(null);
  }, [location.pathname]);

  const navItems = useNavItems();
  const [navCollapsed, toggleNavCollapsed] = useNavCollapsed();
  const [navWidth, setNavWidth, previewNavWidth] = useNavWidth();
  const [navResizing, setNavResizing] = useState(false);
  const navResizeCleanupRef = useRef<(() => void) | null>(null);

  // Unmounting mid-drag must cancel the active rAF and window listeners without persisting.
  useEffect(() => {
    return () => {
      navResizeCleanupRef.current?.();
      navResizeCleanupRef.current = null;
    };
  }, []);

  const startNavResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (navCollapsed) return;
      event.preventDefault();
      navResizeCleanupRef.current?.();
      const handle = event.currentTarget;
      const pointerId = event.pointerId;
      try {
        handle.setPointerCapture?.(pointerId);
      } catch {
        /* Capture is best-effort (synthetic events may not own an active pointer). */
      }
      const startX = event.clientX;
      const startWidth = navRailRef.current?.getBoundingClientRect().width ?? navWidth ?? NAV_DEFAULT_WIDTH;
      let latestX = startX;
      let moved = false;
      let frame = 0;
      let stopped = false;
      setNavResizing(true);

      const widthAt = (clientX: number): number => clampNavWidth(startWidth + (clientX - startX));

      function cleanup(persist: boolean, updateState: boolean): void {
        if (stopped) return;
        stopped = true;
        if (frame !== 0) {
          cancelAnimationFrame(frame);
          frame = 0;
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onStop);
        window.removeEventListener('pointercancel', onCancel);
        handle.removeEventListener('lostpointercapture', onLostPointerCapture);
        navResizeCleanupRef.current = null;
        try {
          if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture?.(pointerId);
        } catch {
          /* Capture already released. */
        }
        if (!updateState) return;
        if (persist && moved) setNavWidth(widthAt(latestX));
        setNavResizing(false);
      }

      function onMove(moveEvent: PointerEvent): void {
        if (moveEvent.pointerId !== pointerId) return;
        moved = true;
        latestX = moveEvent.clientX;
        if (frame !== 0) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (stopped) return;
          previewNavWidth(widthAt(latestX));
        });
      }

      function onStop(stopEvent: PointerEvent): void {
        if (stopEvent.pointerId !== pointerId) return;
        cleanup(true, true);
      }

      function onCancel(cancelEvent: PointerEvent): void {
        if (cancelEvent.pointerId !== pointerId) return;
        cleanup(true, true);
      }

      function onLostPointerCapture(lostEvent: PointerEvent): void {
        if (lostEvent.pointerId !== pointerId) return;
        cleanup(true, true);
      }

      navResizeCleanupRef.current = () => cleanup(false, false);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onStop);
      window.addEventListener('pointercancel', onCancel);
      handle.addEventListener('lostpointercapture', onLostPointerCapture);
    },
    [navCollapsed, navWidth, previewNavWidth, setNavWidth],
  );
  /* Primary nav is a signed-in surface (WEB-8): anonymous visitors only get the brand
     mark and the Sign in action, never the nav rail or the hamburger. */
  const showPrimaryNav = me !== null;
  const brandName = branding?.name?.trim() || 'Curio';
  const bannerText = branding?.banner_text?.trim() ?? '';
  const bannerTone = branding?.banner_tone ?? 'neutral';

  return (
    <ArtifactHeaderContext.Provider value={artifactHeaderAPI}>
    <NavRailExtrasContext.Provider value={navRailExtrasAPI}>
    <SideRailContext.Provider value={sideRailAPI}>
      <div className="flex min-h-full flex-col">
        <a className="skip-link" href="#main-canvas">
          Skip to content
        </a>

        {bannerText ? (
          <div
            data-branding-banner
            data-print-hide
            // Crisp architectural bar: monospace, uppercase, hairline bottom rule.
            className={`safe-top border-b border-[var(--color-line)] px-4 py-1.5 text-center font-mono text-xs uppercase tracking-wider ${BANNER_TONE_CLASS[bannerTone]}`}
          >
            {bannerText}
          </div>
        ) : null}

        {/* The artifact viewer portals its own toolbar into this neutral full-width slot
            (no padding, no background), so the workspace chrome styles itself. Every other
            route gets the compact header only below 900px. */}
        <header
          data-app-header
          data-artifact-full-header={isArtifactFullView ? 'true' : undefined}
          data-region="header"
          data-region-focused={focusedRegion === 'header'}
          ref={headerRef}
          tabIndex={-1}
          className={
            isArtifactFullView
              ? 'sticky top-0 z-20 w-full'
              : `sticky top-0 z-20 border-b border-[var(--color-line)] bg-[var(--color-surface)]${showPrimaryNav ? ' max-[899px]:block min-[900px]:hidden' : ''}`
          }
        >
          {isArtifactFullView ? (
            <div ref={setArtifactHeaderTarget} data-testid="artifact-top-bar" className="w-full" />
          ) : (
            <div className="safe-x flex h-14 w-full items-center gap-3 px-4">
              <BrandMark name={brandName} logoUrl={branding?.logo_url} />
              <div className="ml-auto flex items-center gap-2 text-sm">
                {headerActions}
                {showPrimaryNav ? (
                  <button
                    type="button"
                    className="grid h-11 w-11 place-items-center rounded-[var(--radius-control)] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
                    aria-label="Open navigation menu"
                    aria-expanded={navOpen}
                    onClick={() => setNavOpen(true)}
                  >
                    <Menu className="h-5 w-5" aria-hidden="true" />
                  </button>
                ) : (
                  <Link
                    className="inline-flex min-h-[44px] items-center rounded-[var(--radius-control)] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 py-1.5 font-medium text-[var(--color-on-primary)] hover:bg-[var(--color-primary-strong)]"
                    to="/auth/signin"
                  >
                    Sign in
                  </Link>
                )}
              </div>
            </div>
          )}
        </header>

        {/* Mobile navigation drawer (UI-UX U2, < 900px): the same rail content. */}
        {showPrimaryNav ? (
          <MobileNavDrawer
            open={navOpen}
            onOpenChange={setNavOpen}
            pathname={location.pathname}
            search={location.search}
            navItems={navItems}
            pendingCount={pendingCount}
            me={me}
            brandName={brandName}
            logoUrl={branding?.logo_url}
            authSource={authSource}
            onSignOut={onSignOut}
          />
        ) : null}

        <div
          data-app-content
          data-artifact-full-content={isArtifactFullView ? 'true' : undefined}
          className={
            isArtifactFullView
              ? showInlineAside
                ? 'flex w-full flex-1 items-start gap-0 pr-0 min-[900px]:gap-[26px] min-[900px]:pr-[26px]'
                : 'flex w-full flex-1 items-stretch'
              : 'flex w-full flex-1 items-start'
          }
        >
          {/* Refined navigation rail (desktop ≥900px): wordmark + collapse toggle, the four
              WORKSPACE filters, the library's FOLDERS slot, and the user menu. Hidden on
              full-mode artifact views and for anonymous visitors. */}
          {!isArtifactFullView && showPrimaryNav ? (
          <nav
            aria-label="Primary"
            data-app-nav
            className={`group sticky top-0 hidden h-dvh max-h-dvh w-[195px] shrink-0 flex-col self-start overflow-y-auto overflow-x-hidden border-r border-[var(--color-line)] px-4 pb-[18px] pt-[26px] max-[1130px]:w-[176px] max-[1130px]:px-[11px] max-[1130px]:pt-5 data-collapsed:px-2 data-collapsed:w-[66px] data-collapsed:max-[1130px]:w-[66px] min-[900px]:flex curio-scrollbar curio-scroll-shadows ${navResizing ? 'transition-none' : 'transition-[width] duration-150 motion-reduce:transition-none'}`}
            data-testid="primary-nav-rail"
            data-region="rail"
            data-collapsed={navCollapsed ? 'true' : undefined}
            data-resizing={navResizing ? 'true' : undefined}
            ref={navRailRef}
            tabIndex={-1}
            // The collapsed strip is a fixed 66px at every width; when expanded and user-resized,
            // honour the clamped drag width.
            style={navCollapsed ? { width: '66px' } : navWidth !== null ? { width: `${navWidth}px` } : undefined}
          >
            <div className="mb-[18px] flex items-center justify-between gap-2 group-data-collapsed:flex-col group-data-collapsed:items-center group-data-collapsed:gap-2">
              <BrandMark name={brandName} logoUrl={branding?.logo_url} />
              <button
                type="button"
                data-testid="nav-collapse-toggle"
                aria-expanded={!navCollapsed}
                aria-controls="primary-nav-list"
                aria-label={navCollapsed ? 'Expand navigation' : 'Collapse navigation'}
                title={navCollapsed ? 'Expand navigation' : 'Collapse navigation'}
                onClick={toggleNavCollapsed}
                className="grid h-9 w-9 shrink-0 place-items-center rounded-[var(--radius-control)] text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
              >
                {navCollapsed ? (
                  <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>

            <p className="eyebrow mx-[9px] mb-[10px] mt-8 group-data-collapsed:hidden">Workspace</p>
            <ul id="primary-nav-list" className="flex flex-col gap-0.5">
              {navItems.map((item, index) => {
                const count =
                  item.to === '/'
                    ? workspaceCounts.all
                    : item.to === '/?starred=1'
                      ? workspaceCounts.starred
                      : item.to === '/?scope=templates'
                        ? workspaceCounts.templates
                        : item.to === '/?scope=shared'
                          ? workspaceCounts.shared
                          : item.to === '/inbox'
                            ? workspaceCounts.review
                            : undefined;
                return (
                  <li key={item.to}>
                    <IndexNavLink
                      to={item.to}
                      label={item.label}
                      index={index + 1}
                      active={isNavActive(location.pathname, item.to, location.search)}
                      pendingCount={item.to === '/inbox' ? pendingCount : 0}
                      itemCount={count}
                      collapsed={navCollapsed}
                      onPreload={NAV_PRELOAD[item.to]}
                      showTestId
                    />
                  </li>
                );
              })}
            </ul>

            {/* Only the library fills this slot; every other route hides the eyebrow instead
                of leaving a bare heading above empty space. */}
            {location.pathname === '/' ? (
              <p className="eyebrow mx-[9px] mb-[10px] mt-8 group-data-collapsed:hidden">Folders</p>
            ) : null}
            {/* The rail eyebrow replaces FolderTree's own heading. The slot stays mounted
                while collapsed so portaled content, focus and drag state survive. */}
            <div
              ref={setNavRailExtrasTarget}
              data-testid="nav-rail-extras"
              className="min-h-0 group-data-collapsed:hidden"
            />

            {/* The rail footer (theme switcher + account menu) is desktop-only: below 900px
                the mobile drawer renders the same footer, so only one `nav-account` and one
                `nav-theme-switcher` are ever mounted in the document. */}
            {isLg ? (
              <div className="mt-auto pt-4">
                <RailThemeSwitcher collapsed={navCollapsed} />
                {me ? (
                  <AccountMenu
                    email={me.email}
                    isOperator={me.is_operator}
                    authSource={authSource}
                    onSignOut={onSignOut}
                    className="border-t border-[var(--color-line)] px-1 pb-1 pt-2.5 group-data-collapsed:px-0 group-data-collapsed:pt-2"
                  />
                ) : null}
              </div>
            ) : null}

            {/* Drag handle on the rail's right edge to widen/narrow between 176px and 360px. */}
            {!navCollapsed ? (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize navigation sidebar"
                aria-valuemin={NAV_MIN_WIDTH}
                aria-valuemax={NAV_MAX_WIDTH}
                aria-valuenow={navWidth ?? NAV_DEFAULT_WIDTH}
                tabIndex={0}
                title="Drag to resize navigation (double-click to reset)"
                data-testid="nav-resize-handle"
                onPointerDown={startNavResize}
                onDoubleClick={() => setNavWidth(null)}
                onKeyDown={(event) => {
                  const base = navRailRef.current?.getBoundingClientRect().width ?? navWidth ?? NAV_DEFAULT_WIDTH;
                  if (event.key === 'ArrowRight') {
                    event.preventDefault();
                    setNavWidth(base + 16);
                  } else if (event.key === 'ArrowLeft') {
                    event.preventDefault();
                    setNavWidth(base - 16);
                  } else if (event.key === 'Home') {
                    event.preventDefault();
                    setNavWidth(NAV_MIN_WIDTH);
                  } else if (event.key === 'End') {
                    event.preventDefault();
                    setNavWidth(NAV_MAX_WIDTH);
                  }
                }}
                className="nav-resize-handle"
              />
            ) : null}
          </nav>
          ) : null}

          <main
            id="main-canvas"
            ref={mainRef}
            data-region="main"
            data-region-focused={focusedRegion === 'main'}
            tabIndex={-1}
            // Error stages (404/401/403/…) must stay full-bleed inside <main>, so the
            // library padding is dropped whenever the stage is <main>'s direct child.
            className={`min-w-0 flex-1 ${
              isArtifactFullView
                ? ''
                : 'px-[clamp(22px,2.7vw,44px)] py-[clamp(22px,2.7vw,44px)] max-[1130px]:p-[23px] max-[720px]:px-4 max-[720px]:py-5 has-[>_.curio-error-stage]:p-0'
            }`}
          >
            {children}
          </main>

          {/* Comment rail as the Refined context-pane card: paper surface, hairline frame,
              4px corners, 18px padding, 26px clear of the canvas (the row gap). Hidden while
              an in-page Review or Share view owns the workspace stage. */}
          {showInlineAside ? (
            <aside
              data-comment-rail
              data-context-pane
              data-region="rail"
              data-region-focused={focusedRegion === 'rail'}
              ref={railRef}
              tabIndex={-1}
              aria-label={railTitle}
              className="hidden w-[29%] min-w-[270px] max-w-[38rem] shrink-0 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface)] p-[18px] self-start sticky top-[76px] my-4 max-h-[calc(100dvh-5.5rem)] overflow-y-auto curio-scrollbar curio-scroll-shadows min-[900px]:block"
            >
              <div ref={setRailTarget} className="min-h-0" data-rail-portal-target="inline" />
            </aside>
          ) : null}
        </div>

        {/* Side-rail drawer (touch or narrow): full keyboard trap + focus restoration.
            Stays mounted while a rail session exists so Radix restores focus cleanly
            on the open → false transition instead of an abrupt unmount. */}
        {!inlineRail && railTitle ? (
          <SideRailDrawer
            open={railOpen && !railSuspended}
            title={railTitle}
            onClose={() => setRailOpen(false)}
            setRailNode={(node) => {
              railRef.current = node;
            }}
            setPortalTarget={setRailTarget}
          />
        ) : null}
      </div>
    </SideRailContext.Provider>
    </NavRailExtrasContext.Provider>
    </ArtifactHeaderContext.Provider>
  );
}

/**
 * Wordmark: a primary-fill tile with a white Layers glyph and the lowercase mono
 * `curio` lockup. A configured branding logo/name overrides the tile and the lockup
 * in both the rail and the compact header. Collapsed into the 66px rail it hides.
 */
function BrandMark({ name, logoUrl }: { name: string; logoUrl?: string | undefined }) {
  const safeLogo = logoUrl && (logoUrl.startsWith('/') || /^https?:\/\//i.test(logoUrl)) ? logoUrl : null;
  const custom = Boolean(safeLogo) || name !== 'Curio';
  return (
    <Link
      to="/"
      aria-label={name}
      title={name}
      data-testid="nav-brand-logo"
      className="flex min-w-0 items-center gap-2 text-[var(--color-ink)] group-data-collapsed:justify-center"
    >
      {safeLogo ? (
        <img
          src={safeLogo}
          alt=""
          data-testid="custom-brand-logo"
          className="h-[31px] w-auto max-w-[120px] shrink-0 object-contain group-data-collapsed:max-w-[36px]"
        />
      ) : (
        <span className="grid h-[31px] w-[31px] shrink-0 place-items-center rounded-[var(--radius-control)] bg-[var(--color-primary)] text-[var(--color-on-primary)]">
          <Layers className="h-[18px] w-[18px]" aria-hidden="true" />
        </span>
      )}
      <span
        data-collapsed-hide
        className={`${
          custom
            ? 'truncate font-mono text-[15px] tracking-tight'
            : 'truncate font-mono text-[22px] lowercase leading-none tracking-[-0.075em]'
        } group-data-collapsed:hidden`}
        style={custom ? undefined : { fontWeight: 720 }}
      >
        {name}
      </span>
    </Link>
  );
}

/**
 * Workspace filter row: icon + label + right-aligned count, 40px tall with the Refined
 * 4px control radius. The active filter is accent text on the tint fill and carries
 * `aria-current="page"`; collapsed into the 66px rail only the icon (and a corner dot
 * for pending confirmations) remains, with the label screen-reader-only.
 *
 * `pendingCount` is passed for the Inbox link only. Its accessible name spells out
 * what the number counts in both rail states; the visible badge keeps its bare number,
 * with the same sentence as a tooltip.
 */
function IndexNavLink({
  to,
  label,
  index,
  active,
  pendingCount,
  itemCount,
  onNavigate,
  onPreload,
  showTestId = false,
  collapsed = false,
}: {
  to: string;
  label: string;
  index: number;
  active: boolean;
  pendingCount?: number;
  itemCount?: number | undefined;
  onNavigate?: () => void;
  onPreload?: (() => void) | undefined;
  showTestId?: boolean;
  collapsed?: boolean;
}) {
  const showPending = Boolean(pendingCount && pendingCount > 0);
  // The badge is hidden from assistive technology because the name below already carries the
  // count; announcing both would read the number twice.
  const pendingText = `${pendingCount} confirmation${pendingCount === 1 ? '' : 's'} waiting for your review`;
  const Icon = NAV_ICON[to] ?? LayoutGrid;
  return (
    <Link
      to={to}
      aria-current={active ? 'page' : undefined}
      onClick={onNavigate}
      onMouseEnter={onPreload}
      onFocus={onPreload}
      title={collapsed ? label : undefined}
      data-nav-index={index}
      className={`relative flex min-h-10 w-full items-center border py-1.5 text-[13px] transition-colors ${
        collapsed ? 'justify-center rounded-[var(--radius-control)] px-0' : 'gap-2.5 rounded-[var(--radius-control)] px-2.5'
      } ${
        active
          ? 'border-transparent bg-[var(--color-rail-active)] font-medium text-[var(--color-accent)]'
          : 'border-transparent text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] focus-visible:bg-[var(--color-surface-hover)]'
      }`}
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className={`min-w-0 flex-1 truncate ${collapsed ? 'sr-only' : ''}`}>
        {label}
        {showPending ? <span className="sr-only"> ({pendingText})</span> : null}
      </span>
      {showPending ? (
        collapsed ? (
          <span
            aria-hidden="true"
            className="absolute right-1 top-1 h-2 w-2 bg-[var(--color-warning)]"
            data-testid={showTestId ? 'confirmations-badge' : undefined}
          />
        ) : (
          <span
            aria-hidden="true"
            className="grid min-w-5 place-items-center rounded-[var(--radius-control)] bg-[var(--color-warning)] px-1 py-0.5 font-mono text-[11px] font-medium text-[var(--color-ink-inverted)]"
            data-testid={showTestId ? 'confirmations-badge' : undefined}
            title={pendingText}
          >
            {pendingCount}
          </span>
        )
      ) : !collapsed && itemCount !== undefined ? (
        <span
          aria-hidden="true"
          className="ml-auto font-mono text-[11px] text-[var(--color-muted)]"
          data-testid={showTestId ? `nav-count-${index}` : undefined}
        >
          {itemCount}
        </span>
      ) : null}
    </Link>
  );
}

/** Small glyph for the current theme on the collapsed rail's theme cycle trigger. */
function themeGlyph(preference: ThemePreference, resolved: ResolvedTheme): LucideIcon {
  if (preference === 'system') return Monitor;
  if (resolved === 'dark') return Moon;
  if (resolved === 'high-contrast') return Contrast;
  return Sun;
}

const THEME_OPTION_ICONS: Record<ThemePreference, LucideIcon> = {
  system: Monitor,
  light: Sun,
  dark: Moon,
  'high-contrast': Contrast,
};

/**
 * Refined 4-way theme switcher pinned at the foot of the navigation rail (and mobile
 * drawer). Mirrors the docs artifact's rail footer: uppercase mono eyebrow + live resolved
 * mode label above a full-width `.segmented` icon group (`System`, `Light`, `Dark`,
 * `High contrast`). Collapses into a single cycle icon button in the 66px desktop strip.
 */
function RailThemeSwitcher({ collapsed = false }: { collapsed?: boolean }) {
  const { preference, resolved, setPreference } = useTheme();
  const modeLabel =
    preference === 'system'
      ? `System · ${resolved === 'dark' ? 'Dark' : 'Light'}`
      : THEME_LABELS[preference];

  if (collapsed) {
    const ActiveIcon = themeGlyph(preference, resolved);
    const cycleLabel = `Switch theme (current: ${modeLabel})`;
    return (
      <div className="flex justify-center border-t border-[var(--color-line)] py-2.5">
        <button
          type="button"
          data-testid="theme-cycle-button"
          aria-label={cycleLabel}
          title={cycleLabel}
          onClick={() => setPreference(cycleTheme(preference))}
          className="grid h-9 w-9 place-items-center rounded-[var(--radius-control)] text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
        >
          <ActiveIcon className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    );
  }

  const activeIndex = Math.max(0, THEME_CYCLE.indexOf(preference));

  return (
    <div
      className="flex flex-col gap-1.5 border-t border-[var(--color-line)] px-1 py-3"
      data-testid="nav-theme-switcher"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="eyebrow">Theme</span>
        <span
          className="truncate font-mono text-[11px] text-[var(--color-muted)]"
          data-testid="nav-theme-label"
        >
          {modeLabel}
        </span>
      </div>
      <div
        className="segmented rail-theme-segmented has-thumb"
        role="group"
        aria-label="Color theme"
        style={{ ['--seg-index' as string]: activeIndex }}
      >
        <span className="segmented-thumb" aria-hidden="true" />
        {THEME_CYCLE.map((option) => {
          const Icon = THEME_OPTION_ICONS[option];
          const label =
            option === 'system'
              ? `System (currently ${resolved === 'dark' ? 'dark' : 'light'})`
              : THEME_LABELS[option];
          return (
            <button
              key={option}
              type="button"
              data-testid={`theme-option-${option}`}
              aria-pressed={preference === option}
              aria-label={label}
              title={label}
              onClick={() => setPreference(option)}
            >
              <Icon aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * User block at the foot of the rail (and in the mobile drawer): avatar, display name
 * (the email's local part) and role. A Radix dropdown holds the account utilities that
 * used to crowd the top header: Settings, Operator (operators only), Command palette,
 * Keyboard shortcuts, and Sign out.
 */
function AccountMenu({
  email,
  isOperator,
  authSource,
  onSignOut,
  className = '',
}: {
  email: string;
  isOperator: boolean;
  authSource?: string | undefined;
  onSignOut?: (() => void) | undefined;
  className?: string;
}) {
  const displayName = email.split('@')[0]?.trim() || email;
  const itemClass =
    'flex cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-[13px] text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]';
  return (
    <div className={className}>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            data-testid="nav-account"
            aria-label={`Account menu for ${email}`}
            title={email}
            className="flex w-full min-h-10 items-center gap-2 rounded-[var(--radius-control)] px-1 py-1 text-left hover:bg-[var(--color-surface-hover)] data-[state=open]:bg-[var(--color-surface-hover)] group-data-collapsed:justify-center"
          >
            <Avatar name={displayName} email={email} />
            <span data-collapsed-hide className="min-w-0 flex-1 group-data-collapsed:hidden">
              <span className="block truncate text-[13px] font-medium text-[var(--color-ink)]">{displayName}</span>
              <span className="block font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-faint)]">
                {isOperator ? 'Operator' : 'Member'}
              </span>
            </span>
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            side="top"
            align="start"
            sideOffset={6}
            className="curio-overlay-shadow curio-spring-pop z-50 min-w-[13.5rem] border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-[13px]"
          >
            <DropdownMenu.Label className="px-2 py-1.5">
              <span className="block truncate font-mono text-[11px] text-[var(--color-muted)]">{email}</span>
              {authSource === 'plugin' ? (
                <span
                  className="mt-1 inline-block border border-[var(--color-success)] bg-[var(--color-success-soft)] px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-[var(--color-success)]"
                  data-testid="identity-provider-badge"
                >
                  gateway identity
                </span>
              ) : null}
            </DropdownMenu.Label>
            <DropdownMenu.Separator className="my-1 h-px bg-[var(--color-line)]" />
            <DropdownMenu.Item asChild className={itemClass}>
              <Link to="/settings" onMouseEnter={preloadSettingsPage} onFocus={preloadSettingsPage}>
                <Settings className="h-4 w-4 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
                <span className="flex-1">Settings</span>
              </Link>
            </DropdownMenu.Item>
            {isOperator ? (
              <DropdownMenu.Item asChild className={itemClass}>
                <Link to="/admin" onMouseEnter={preloadAdminPage} onFocus={preloadAdminPage}>
                  <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
                  <span className="flex-1">Operator</span>
                </Link>
              </DropdownMenu.Item>
            ) : null}
            <DropdownMenu.Item
              className={itemClass}
              onSelect={() => window.dispatchEvent(new CustomEvent('curio:open-palette'))}
            >
              <Command className="h-4 w-4 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
              <span className="flex-1">Command palette</span>
              <kbd className="font-mono text-[10px] text-[var(--color-muted)]">⌘K</kbd>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className={itemClass}
              onSelect={() => window.dispatchEvent(new CustomEvent('curio:open-shortcuts'))}
            >
              <HelpCircle className="h-4 w-4 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
              <span className="flex-1">Keyboard shortcuts</span>
            </DropdownMenu.Item>
            {onSignOut ? (
              <>
                <DropdownMenu.Separator className="my-1 h-px bg-[var(--color-line)]" />
                <DropdownMenu.Item className={itemClass} onSelect={() => onSignOut()}>
                  <LogOut className="h-4 w-4 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
                  <span className="flex-1">Sign out</span>
                </DropdownMenu.Item>
              </>
            ) : null}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}

/** Mobile navigation drawer (UI-UX U2, < 900px): the rail content in a left slide-over. */
function MobileNavDrawer({
  open,
  onOpenChange,
  pathname,
  search,
  navItems,
  pendingCount,
  me,
  brandName,
  logoUrl,
  authSource,
  onSignOut,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pathname: string;
  search: string;
  navItems: NavItem[];
  pendingCount: number;
  me: { email: string; is_operator: boolean } | null;
  brandName: string;
  logoUrl?: string | undefined;
  authSource?: string | undefined;
  onSignOut?: () => void;
}) {
  // State-driven dialog without a Dialog.Trigger: Radix would restore focus to BODY.
  const focus = useDialogFocusRestore('[data-testid="nav-account"]');
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          {...focus}
          className="curio-drawer-in-left safe-bottom fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col overflow-y-auto border-r border-[var(--color-line)] bg-[var(--color-rail)] px-4 pb-4 pt-5 focus:outline-none min-[900px]:hidden"
          aria-describedby={undefined}
        >
          <Dialog.Title className="sr-only">Navigation</Dialog.Title>
          <div className="mb-4 flex items-center justify-between gap-2">
            <BrandMark name={brandName} logoUrl={logoUrl} />
            <Dialog.Close
              className="grid h-9 w-9 place-items-center rounded-[var(--radius-control)] text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)]"
              aria-label="Close navigation"
            >
              <span aria-hidden="true">✕</span>
            </Dialog.Close>
          </div>
          <nav aria-label="Primary" className="flex flex-col gap-0.5">
            {navItems.map((item, index) => {
              const group = navGroupFor(item.to);
              const previousGroup = index === 0 ? null : navGroupFor(navItems[index - 1]!.to);
              return (
                <Fragment key={item.to}>
                  {group !== previousGroup ? (
                    <p className="eyebrow mx-[9px] mb-[10px] mt-5 first:mt-0">{group}</p>
                  ) : null}
                  <IndexNavLink
                    to={item.to}
                    label={item.label}
                    index={index + 1}
                    active={isNavActive(pathname, item.to, search)}
                    pendingCount={item.to === '/inbox' ? pendingCount : 0}
                    onNavigate={() => onOpenChange(false)}
                    onPreload={NAV_PRELOAD[item.to]}
                  />
                </Fragment>
              );
            })}
          </nav>
          <div className="mt-auto pt-4">
            <RailThemeSwitcher />
            <div className="border-t border-[var(--color-line)] pt-2.5">
              {me ? (
                <AccountMenu
                  email={me.email}
                  isOperator={me.is_operator}
                  authSource={authSource}
                  onSignOut={onSignOut}
                  className="px-1"
                />
              ) : (
                <Link
                  className="flex min-h-[44px] items-center justify-center rounded-[var(--radius-control)] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 py-1.5 text-center font-medium text-[var(--color-on-primary)]"
                  to="/auth/signin"
                  onClick={() => onOpenChange(false)}
                >
                  Sign in
                </Link>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Side-rail drawer (UI-UX U2, < 900px): right slide-over with keyboard trap + focus restore. */
function SideRailDrawer({
  open,
  title,
  onClose,
  setRailNode,
  setPortalTarget,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  setRailNode: (node: HTMLElement | null) => void;
  /** Receives the DOM node pages portal rail content into. */
  setPortalTarget: (node: HTMLElement | null) => void;
}) {
  const focus = useDialogFocusRestore('[data-testid="nav-collapse-toggle"]');
  return (
    <Dialog.Root open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <Dialog.Portal>
        <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          {...focus}
          className="curio-drawer-in-right safe-top safe-bottom fixed inset-y-0 right-0 z-50 flex w-[min(24rem,92vw)] flex-col border-l border-[var(--color-line)] bg-[var(--color-surface)] focus:outline-none"
          aria-describedby={undefined}
        >
          <Dialog.Title className="border-b border-[var(--color-line)] px-4 py-3 pr-16 font-mono text-sm">{title}</Dialog.Title>
          <div
            className="min-h-0 flex-1 overflow-y-auto p-4"
            data-region="rail"
            ref={(node) => {
              setRailNode(node);
            }}
            tabIndex={-1}
          >
            <div ref={setPortalTarget} className="min-h-0" data-rail-portal-target="drawer" />
          </div>
          <Dialog.Close
            className="absolute right-3 top-2.5 grid h-8 w-8 place-items-center text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)]"
            aria-label={`Close ${title}`}
          >
            <span aria-hidden="true">✕</span>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

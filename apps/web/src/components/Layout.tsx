import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  Check,
  ChevronRight,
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
import { TOUCH_QUERY, useTouchViewport } from '../lib/touch';
import { THEME_CYCLE, THEME_LABELS, useTheme, type ResolvedTheme, type ThemePreference } from '../lib/theme';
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
      { to: '/inbox', label: 'In review' },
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

function useNavWidth(): [number | null, (next: number | null) => void] {
  const [width, setWidth] = useState<number | null>(readNavWidth);
  useEffect(() => {
    writeNavWidth(width);
  }, [width]);
  const update = useCallback((next: number | null) => {
    setWidth(next === null ? null : clampNavWidth(next));
  }, []);
  return [width, update];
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
 * pending-confirmation count on In review.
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
  useTouchViewport();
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
  const touch = useMediaQuery(TOUCH_QUERY);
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
  const setRailOpen = useCallback(
    (open: boolean) => {
      setInternalRail((current) => ({ ...current, open }));
      onSideRailOpenChange?.(open);
    },
    [onSideRailOpenChange],
  );

  const sideRailAPI = useMemo<SideRailAPI>(
    () => ({
      open: (title, owner = null) => {
        railReturnFocusRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setInternalRail({ open: true, title, owner });
        onSideRailOpenChange?.(true);
      },
      close: () => {
        setInternalRail((current) => ({ ...current, open: false }));
        onSideRailOpenChange?.(false);
      },
      setSuspended: (suspended: boolean) => setRailSuspended(suspended),
      isOpen: railOpen,
      owner: internalRail.open ? internalRail.owner : null,
      target: railOpen && !railSuspended ? railTarget : null,
    }),
    [railOpen, railSuspended, internalRail, railTarget, onSideRailOpenChange],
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

  /* Close the rail and mobile drawer when navigating (the artifact context changed). */
  useEffect(() => {
    setInternalRail((current) => ({ ...current, open: false, owner: null }));
    setRailSuspended(false);
    setNavOpen(false);
  }, [location.pathname]);

  /* Workspace filter counts for the desktop rail (summary queries only, never artifact bodies). */
  useEffect(() => {
    if (!me || isArtifactFullView) return;
    let active = true;
    void Promise.allSettled([
      api.listArtifacts({ scope: 'mine', limit: 1, offset: 0 }),
      api.listArtifacts({ scope: 'mine', starred: true, limit: 1, offset: 0 }),
      api.listArtifacts({ scope: 'templates', limit: 1, offset: 0 }),
      api.listArtifacts({ scope: 'shared', limit: 1, offset: 0 }),
      api.inbox({ limit: 50 }),
    ]).then(([mineRes, starredRes, templatesRes, sharedRes, inboxRes]) => {
      if (!active) return;
      const patch: WorkspaceCounts = {};
      if (mineRes.status === 'fulfilled') {
        patch.all = mineRes.value.total ?? mineRes.value.artifacts.length;
      }
      if (starredRes.status === 'fulfilled') {
        patch.starred = starredRes.value.total ?? starredRes.value.artifacts.length;
      }
      if (templatesRes.status === 'fulfilled') {
        patch.templates = templatesRes.value.total ?? templatesRes.value.artifacts.length;
      }
      if (sharedRes.status === 'fulfilled') {
        patch.shared = sharedRes.value.total ?? sharedRes.value.artifacts.length;
      }
      if (inboxRes.status === 'fulfilled') {
        patch.review = inboxRes.value.items.length;
      }
      setWorkspaceCounts((current) => ({ ...current, ...patch }));
    });
    return () => {
      active = false;
    };
  }, [me, isArtifactFullView, location.pathname]);

  /* Live pending-confirmation count (UI-UX U2), rendered on the In review link: the single
     queue, since the standalone Confirmations list was retired. It counts live HL-2 requests
     only (never mentions or proposals) and refreshes on route change, window focus, and a
     30s poll. */
  const [pendingCount, setPendingCount] = useState(0);
  const prevPendingCountRef = useRef(0);
  const refreshConfirmations = useCallback(async () => {
    if (!me) return;
    try {
      const result = await api.confirmations();
      const pending = result.confirmations.filter((item) => item.resolved_at === null).length;
      const previous = prevPendingCountRef.current;
      prevPendingCountRef.current = pending;
      setPendingCount(pending);
      if (pending > previous && pending > 0) {
        announce(`${pending} confirmation${pending === 1 ? '' : 's'} waiting for review`);
      }
    } catch {
      /* Signed out or rate limited: keep the last known count. */
    }
  }, [me, announce]);

  useEffect(() => {
    void refreshConfirmations();
  }, [refreshConfirmations, location.pathname]);

  useEffect(() => {
    const onFocus = (): void => void refreshConfirmations();
    window.addEventListener('focus', onFocus);
    const interval = window.setInterval(() => void refreshConfirmations(), 30_000);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(interval);
    };
  }, [refreshConfirmations]);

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
  const [navWidth, setNavWidth] = useNavWidth();
  const [navResizing, setNavResizing] = useState(false);

  const startNavResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (navCollapsed) return;
      event.preventDefault();
      const handle = event.currentTarget;
      handle.setPointerCapture?.(event.pointerId);
      const startX = event.clientX;
      const startWidth = navRailRef.current?.getBoundingClientRect().width ?? navWidth ?? NAV_DEFAULT_WIDTH;
      setNavResizing(true);
      const onMove = (moveEvent: PointerEvent): void => {
        setNavWidth(clampNavWidth(startWidth + (moveEvent.clientX - startX)));
      };
      const onStop = (): void => {
        setNavResizing(false);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onStop);
        window.removeEventListener('pointercancel', onStop);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onStop);
      window.addEventListener('pointercancel', onStop);
    },
    [navCollapsed, navWidth, setNavWidth],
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
            className="group sticky top-0 hidden h-dvh max-h-dvh w-[195px] shrink-0 flex-col self-start overflow-y-auto overflow-x-hidden border-r border-[var(--color-line)] px-4 pb-[18px] pt-[26px] transition-[width] duration-150 max-[1130px]:w-[176px] max-[1130px]:px-[11px] max-[1130px]:pt-5 data-collapsed:px-2 data-collapsed:w-[66px] data-collapsed:max-[1130px]:w-[66px] min-[900px]:flex curio-scrollbar motion-reduce:transition-none"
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
                      showTestId
                    />
                  </li>
                );
              })}
            </ul>

            <p className="eyebrow mx-[9px] mb-[10px] mt-8 group-data-collapsed:hidden">Folders</p>
            {/* The rail eyebrow replaces FolderTree's own heading. The slot stays mounted
                while collapsed so portaled content, focus and drag state survive. */}
            <div
              ref={setNavRailExtrasTarget}
              data-testid="nav-rail-extras"
              className="min-h-0 group-data-collapsed:hidden"
            />

            {/* The rail's account menu is desktop-only: below 900px the drawer renders the
                same block, so only one `nav-account` trigger is ever in the document. */}
            {me && isLg ? (
              <AccountMenu
                email={me.email}
                isOperator={me.is_operator}
                authSource={authSource}
                onSignOut={onSignOut}
                className="mt-auto px-1 pb-1 pt-5"
              />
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
              className="hidden w-[29%] min-w-[270px] max-w-[38rem] shrink-0 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface)] p-[18px] self-start sticky top-[76px] my-4 max-h-[calc(100dvh-5.5rem)] overflow-y-auto curio-scrollbar min-[900px]:block"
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
 * `pendingCount` is passed for the In review link only. Its accessible name spells out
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

/** Small glyph for the current theme on the user menu's Theme trigger. */
function themeGlyph(preference: ThemePreference, resolved: ResolvedTheme): LucideIcon {
  if (preference === 'system') return Monitor;
  if (resolved === 'dark') return Moon;
  if (resolved === 'high-contrast') return Contrast;
  return Sun;
}

/**
 * User block at the foot of the rail (and in the mobile drawer): avatar, display name
 * (the email's local part) and role. A Radix dropdown holds the account utilities that
 * used to crowd the top header: Settings, Operator (operators only), Command palette,
 * Keyboard shortcuts, the four-way theme choice and Sign out.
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
  const { preference, resolved, setPreference } = useTheme();
  const displayName = email.split('@')[0]?.trim() || email;
  const ThemeGlyph = themeGlyph(preference, resolved);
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
            className="curio-overlay-shadow z-50 min-w-[13.5rem] border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-[13px]"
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
              <Link to="/settings">
                <Settings className="h-4 w-4 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
                <span className="flex-1">Settings</span>
              </Link>
            </DropdownMenu.Item>
            {isOperator ? (
              <DropdownMenu.Item asChild className={itemClass}>
                <Link to="/admin">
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
            <DropdownMenu.Sub>
              <DropdownMenu.SubTrigger
                data-testid="theme-cycle-button"
                aria-label={`Switch theme (current: ${THEME_LABELS[preference]})`}
                className={`${itemClass} w-full data-[state=open]:bg-[var(--color-surface-hover)]`}
              >
                <ThemeGlyph className="h-4 w-4 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
                <span className="flex-1">Theme</span>
                <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
                  {THEME_LABELS[preference]}
                </span>
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
              </DropdownMenu.SubTrigger>
              <DropdownMenu.Portal>
                <DropdownMenu.SubContent
                  sideOffset={4}
                  className="curio-overlay-shadow z-50 min-w-[11rem] border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-[13px]"
                >
                  <DropdownMenu.RadioGroup value={preference} onValueChange={(next) => setPreference(next as ThemePreference)}>
                    {THEME_CYCLE.map((option) => (
                      <DropdownMenu.RadioItem
                        key={option}
                        value={option}
                        data-testid={`theme-option-${option}`}
                        className={`${itemClass} data-[state=checked]:font-medium`}
                      >
                        <span className="grid h-4 w-4 shrink-0 place-items-center text-[var(--color-accent)]">
                          <DropdownMenu.ItemIndicator>
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          </DropdownMenu.ItemIndicator>
                        </span>
                        <span className="flex-1">{THEME_LABELS[option]}</span>
                      </DropdownMenu.RadioItem>
                    ))}
                  </DropdownMenu.RadioGroup>
                </DropdownMenu.SubContent>
              </DropdownMenu.Portal>
            </DropdownMenu.Sub>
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
                  />
                </Fragment>
              );
            })}
          </nav>
          <div className="mt-auto space-y-2 pt-4">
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

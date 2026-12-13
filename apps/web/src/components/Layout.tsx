import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Command,
  Contrast,
  HelpCircle,
  Home,
  Inbox,
  LayoutGrid,
  LogOut,
  Menu,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  ShieldCheck,
  Sun,
  type LucideIcon,
} from 'lucide-react';
import { api } from '../lib/api';
import { cycleTheme, THEME_LABELS, useTheme } from '../lib/theme';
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

interface NavRailExtrasAPI {
  /** DOM node a page portals extra rail content into (null until mounted). */
  target: HTMLElement | null;
}

const NavRailExtrasContext = createContext<NavRailExtrasAPI>({ target: null });

/**
 * Portal page-specific navigation (the library's folders) into the desktop rail,
 * so navigation and folders share one collapsible rail instead of a second column.
 * The rail hides the slot while collapsed, but keeps it mounted for focus and DnD.
 */
export function useNavRailExtras(): NavRailExtrasAPI {
  return useContext(NavRailExtrasContext);
}

/** Tailwind's `lg` breakpoint (used to decide inline rail vs. drawer). */
export const LG_QUERY = '(min-width: 1024px)';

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

/** Icon + group for each primary destination (a stable model independent of roles). */
const NAV_ICON: Record<string, LucideIcon> = {
  '/': LayoutGrid,
  '/inbox': Inbox,
  '/settings': Settings,
  '/admin': ShieldCheck,
};

const NAV_GROUP: Record<string, string> = {
  '/': 'Library',
  '/inbox': 'Review',
  '/settings': 'Workspace',
  '/admin': 'Workspace',
};

function navGroupFor(to: string): string {
  return NAV_GROUP[to] ?? 'Workspace';
}

function useNavItems(isOperator: boolean): NavItem[] {
  return useMemo(
    () => [
      { to: '/', label: 'Gallery' },
      { to: '/inbox', label: 'Inbox' },
      { to: '/settings', label: 'Settings' },
      ...(isOperator ? [{ to: '/admin', label: 'Operator' }] : []),
    ],
    [isOperator],
  );
}

function isNavActive(pathname: string, to: string): boolean {
  if (to === '/') return pathname === '/';
  return pathname === to || pathname.startsWith(`${to}/`);
}

/* ------------------------------------------------------------------ */
/* Collapsible desktop nav rail                                       */
/* ------------------------------------------------------------------ */

/** localStorage key for the desktop nav rail's collapsed state. */
const NAV_COLLAPSED_KEY = 'curio.nav.collapsed';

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
 * OpenCode-style shell (WEB-8 + UI-UX U2 + OPENCODE-DESIGN-PLAN.md §1.4):
 * minimal 1px-hairline top bar with a geometric brand mark, a quiet numbered
 * primary nav docked as a sticky left rail on desktop, an accessible Radix hamburger
 * drawer below `lg`,
 * skip link, ARIA landmarks, F6 / Shift+F6 region cycling across
 * header → main → side rail, `aria-current="page"` nav, and the live
 * pending-confirmation count on the Inbox link, the single review queue.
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
  const [focusedRegion, setFocusedRegion] = useState<string | null>(null);
  const location = useLocation();
  const announce = useAnnounce();
  const isLg = useMediaQuery(LG_QUERY);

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
  const [artifactHeaderTarget, setArtifactHeaderTarget] = useState<HTMLElement | null>(null);
  const [navRailExtrasTarget, setNavRailExtrasTarget] = useState<HTMLElement | null>(null);
  const navRailExtrasAPI = useMemo<NavRailExtrasAPI>(() => ({ target: navRailExtrasTarget }), [navRailExtrasTarget]);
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
      isOpen: railOpen,
      owner: internalRail.open ? internalRail.owner : null,
      target: railOpen ? railTarget : null,
    }),
    [railOpen, internalRail, railTarget, onSideRailOpenChange],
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
    setNavOpen(false);
  }, [location.pathname]);

  /* Live pending-confirmation count (UI-UX U2), rendered on the Inbox link: the single queue,
     since the standalone Confirmations list was retired. It counts live HL-2 requests only (never
     mentions or proposals) and refreshes on route change, window focus, and a 30s poll. */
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

  /* F6 / Shift+F6 region cycling across header → main → side rail. */
  const regions = useCallback(() => {
    return [headerRef.current, mainRef.current, railRef.current].filter(
      (element): element is HTMLElement => element !== null,
    );
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'F6') return;
      event.preventDefault();
      const list = regions();
      if (list.length === 0) return;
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

  const navItems = useNavItems(Boolean(me?.is_operator));
  const [navCollapsed, toggleNavCollapsed] = useNavCollapsed();
  /* Primary nav is a signed-in surface (WEB-8): anonymous visitors only get the
     brand mark and the Sign in action, never the nav rail or the hamburger. */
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

        <header
          data-app-header
          data-artifact-full-header={isArtifactFullView ? 'true' : undefined}
          data-region="header"
          data-region-focused={focusedRegion === 'header'}
          ref={headerRef}
          tabIndex={-1}
          className="sticky top-0 z-20 border-b border-[var(--color-line)] bg-[var(--color-surface)]"
        >
          {isArtifactFullView ? (
            <div
              ref={setArtifactHeaderTarget}
              className="safe-x flex h-12 w-full items-center gap-2 px-3"
              data-testid="artifact-top-bar"
            >
              {/* Fallback shown only while ArtifactPage is loading its data */}
              <Link
                to="/"
                aria-label="Back to gallery"
                className="hidden h-8 w-8 shrink-0 place-items-center border border-[var(--color-line)] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] only:grid"
              >
                <Home className="h-4 w-4" aria-hidden="true" />
              </Link>
            </div>
          ) : (
          <div className="safe-x mx-auto flex h-14 w-full max-w-[110rem] items-center gap-3 px-4 lg:h-16">
            {showPrimaryNav ? (
              <button
                type="button"
                className="grid min-h-[44px] min-w-[44px] place-items-center border border-[var(--color-line)] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] lg:hidden"
                aria-label="Open navigation menu"
                aria-expanded={navOpen}
                onClick={() => setNavOpen(true)}
              >
                <Menu className="h-4 w-4" aria-hidden="true" />
              </button>
            ) : null}
            <BrandMark name={brandName} logoUrl={branding?.logo_url} />
            <div className="ml-auto flex items-center gap-2 text-sm">
              {headerActions}
              {/* Header utilities (UI-UX U2): palette, theme, shortcuts. */}
              <button
                type="button"
                className="hidden min-h-[44px] items-center gap-1.5 border border-[var(--color-line)] px-2.5 font-mono text-xs text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)] sm:inline-flex"
                aria-label="Open command palette (Ctrl+K)"
                onClick={() => window.dispatchEvent(new CustomEvent('curio:open-palette'))}
              >
                <Command className="h-3.5 w-3.5" aria-hidden="true" />K
              </button>
              <ThemeCycleButton />
              <button
                type="button"
                className="hidden min-h-[44px] min-w-[44px] place-items-center border border-[var(--color-line)] font-mono text-xs text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)] sm:grid"
                aria-label="Keyboard shortcuts (press question mark)"
                onClick={() => window.dispatchEvent(new CustomEvent('curio:open-shortcuts'))}
              >
                <HelpCircle className="h-4 w-4" aria-hidden="true" />
              </button>
              {me ? (
                <>
                  {authSource === 'plugin' ? (
                    <span
                      className="hidden border border-[var(--color-success)] bg-[var(--color-success-soft)] px-1.5 py-0.5 font-mono text-xs uppercase tracking-wide text-[var(--color-success)] sm:inline"
                      data-testid="identity-provider-badge"
                    >
                      gateway identity
                    </span>
                  ) : null}
                  <span className="hidden max-w-48 truncate text-[var(--color-muted)] lg:inline" title={me.email}>
                    {me.email}
                  </span>
                  {onSignOut ? (
                    <button
                      type="button"
                      className="inline-flex min-h-[44px] items-center gap-1.5 border border-[var(--color-line)] px-3 py-1.5 text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
                      onClick={onSignOut}
                    >
                      <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                      Sign out
                    </button>
                  ) : null}
                </>
              ) : (
                <Link
                  className="inline-flex min-h-[44px] items-center border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
                  to="/auth/signin"
                >
                  Sign in
                </Link>
              )}
            </div>
          </div>
          )}
        </header>

        {/* Mobile navigation drawer (UI-UX U2, < lg): same numbered monospace links. */}
        {showPrimaryNav ? (
          <MobileNavDrawer
            open={navOpen}
            onOpenChange={setNavOpen}
            pathname={location.pathname}
            navItems={navItems}
            pendingCount={pendingCount}
            me={me}
            onSignOut={onSignOut}
          />
        ) : null}

        <div
          data-app-content
          data-artifact-full-content={isArtifactFullView ? 'true' : undefined}
          className={
            isArtifactFullView
              ? 'flex w-full flex-1 items-stretch gap-0 p-0'
              : 'mx-auto flex w-full max-w-[110rem] flex-1 items-start gap-8 px-4 py-6'
          }
        >
          {/* Primary navigation as a sticky left rail (desktop lg+): the first item in the content
              row, so it sits to the left of <main> and stays in view while the page scrolls. The
              collapse toggle is the rail's first child, above the links, so the rail owns its own
              control and `aria-controls` always names a list on the page. Collapsed, the rail is a
              narrow strip of index markers. Hidden on full-mode artifact views and for anonymous
              visitors (who only get the header's Sign in). */}
          {!isArtifactFullView && showPrimaryNav ? (
          <nav
            aria-label="Primary"
            data-app-nav
            data-testid="primary-nav-rail"
            data-collapsed={navCollapsed ? 'true' : undefined}
            className="group sticky top-24 hidden max-h-[calc(100dvh-7rem)] w-[195px] shrink-0 self-start overflow-y-auto transition-[width] duration-150 lg:block data-collapsed:w-[66px] curio-scrollbar motion-reduce:transition-none"
          >
            {/* Right-aligned while the rail is wide; `group-data-collapsed:` reads the nav's own
                `data-collapsed` attribute to recentre it in the narrow strip. */}
            <div className="mb-2 flex justify-end group-data-collapsed:justify-center">
              <button
                type="button"
                data-testid="nav-collapse-toggle"
                className="grid min-h-[36px] min-w-[36px] place-items-center border border-transparent text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] focus-visible:border-[var(--color-line)]"
                aria-expanded={!navCollapsed}
                aria-controls="primary-nav-list"
                aria-label={navCollapsed ? 'Expand navigation' : 'Collapse navigation'}
                title={navCollapsed ? 'Expand navigation' : 'Collapse navigation'}
                onClick={toggleNavCollapsed}
              >
                {navCollapsed ? (
                  <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
            <ul id="primary-nav-list" className="flex flex-col gap-0.5">
              {navItems.map((item, index) => {
                const group = navGroupFor(item.to);
                const previousGroup = index === 0 ? null : navGroupFor(navItems[index - 1]!.to);
                return (
                  <Fragment key={item.to}>
                    {group !== previousGroup ? (
                      <li role="presentation" className="group-data-collapsed:hidden">
                        <p className="px-2 pb-1 pt-3 font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--color-faint)] first:pt-0">
                          {group}
                        </p>
                      </li>
                    ) : null}
                    <li>
                      <IndexNavLink
                        to={item.to}
                        label={item.label}
                        index={index + 1}
                        active={isNavActive(location.pathname, item.to)}
                        pendingCount={item.to === '/inbox' ? pendingCount : 0}
                        collapsed={navCollapsed}
                        showTestId
                      />
                    </li>
                  </Fragment>
                );
              })}
            </ul>

            {/* Page-specific navigation (the library's folders) shares this rail. The slot stays
                mounted while collapsed so portaled content, focus and drag state survive. */}
            <div
              ref={setNavRailExtrasTarget}
              data-testid="nav-rail-extras"
              className="mt-3 min-h-0 border-t border-[var(--color-line)] pt-3 group-data-collapsed:hidden"
            />

            {me ? (
              <div
                data-testid="nav-account"
                className="mt-3 flex items-center gap-2 border-t border-[var(--color-line)] pt-3 group-data-collapsed:justify-center"
              >
                <span
                  aria-hidden="true"
                  className="grid h-7 w-7 shrink-0 place-items-center rounded-[var(--radius-control)] bg-[var(--color-surface)] font-mono text-[11px] uppercase text-[var(--color-ink)]"
                >
                  {(me.email.trim()[0] ?? '?').toUpperCase()}
                </span>
                <div className="min-w-0 flex-1 group-data-collapsed:hidden">
                  <p className="truncate text-xs text-[var(--color-ink)]" title={me.email}>
                    {me.email}
                  </p>
                  <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-faint)]">
                    {me.is_operator ? 'Operator' : 'Member'}
                  </p>
                </div>
                {onSignOut ? (
                  <button
                    type="button"
                    aria-label="Sign out"
                    className="grid h-7 w-7 shrink-0 place-items-center text-[var(--color-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)] group-data-collapsed:hidden"
                    onClick={onSignOut}
                  >
                    <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </nav>
          ) : null}

          <main
            id="main-canvas"
            ref={mainRef}
            data-region="main"
            data-region-focused={focusedRegion === 'main'}
            tabIndex={-1}
            className="min-w-0 flex-1"
          >
            {children}
          </main>
          {railOpen && isLg ? (
            <aside
              data-comment-rail
              data-region="rail"
              data-region-focused={focusedRegion === 'rail'}
              ref={railRef}
              tabIndex={-1}
              aria-label={railTitle}
              className={
                isArtifactFullView
                  ? 'hidden w-80 shrink-0 border-l border-[var(--color-line)] bg-[var(--color-surface)] lg:block'
                  : 'hidden w-80 shrink-0 border border-[var(--color-line)] bg-[var(--color-surface)] lg:block'
              }
            >
              <div ref={setRailTarget} className="min-h-0" data-rail-portal-target="inline" />
            </aside>
          ) : null}
        </div>

        {/* Side-rail drawer (UI-UX U2, < lg): full keyboard trap + focus restoration.
            Stays mounted while a rail session exists so Radix restores focus cleanly
            on the open → false transition instead of an abrupt unmount. */}
        {!isLg && railTitle ? (
          <SideRailDrawer
            open={railOpen}
            title={railTitle}
            onClose={() => setRailOpen(false)}
            setRailNode={(node) => {
              railRef.current = node;
            }}
            setPortalTarget={setRailTarget}
          />
        ) : null}

        {!isArtifactFullView ? (
        <footer
          data-app-footer
          data-print-hide
          className="safe-bottom border-t border-[var(--color-line)] px-4 py-4 font-mono text-xs text-[var(--color-muted)]"
        >
          <div className="mx-auto flex w-full max-w-[110rem] flex-wrap items-center gap-2">
            <span>{brandName} — agent artifacts platform</span>
            <span aria-hidden="true">·</span>
            <span>Local-first, self-hosted, no third-party requests.</span>
            <kbd className="ml-auto border border-[var(--color-line)] px-1.5 py-0.5">F6</kbd>
            <span>cycles regions</span>
          </div>
        </footer>
        ) : null}
      </div>
    </SideRailContext.Provider>
    </NavRailExtrasContext.Provider>
    </ArtifactHeaderContext.Provider>
  );
}

/**
 * Geometric brand mark (OpenCode design language §1.4): a sharp nested-frame square
 * glyph drawn as an SVG (16×20 aspect ratio, 0px corners, no  tile, no icon CDN).
 */
function BrandMark({ name, logoUrl }: { name: string; logoUrl?: string | undefined }) {
  const safeLogo = logoUrl && (logoUrl.startsWith('/') || /^https?:\/\//i.test(logoUrl)) ? logoUrl : null;
  return (
    <Link to="/" className="flex items-center gap-2 text-[var(--color-ink)]">
      {safeLogo ? (
        <img
          src={safeLogo}
          alt=""
          data-testid="custom-brand-logo"
          className="h-5 w-auto max-w-[120px] shrink-0 object-contain"
        />
      ) : (
        <svg
          aria-hidden="true"
          focusable="false"
          width="20"
          height="20"
          viewBox="0 0 32 32"
          className="shrink-0"
          fill="none"
        >
          <polygon points="16,4.5 28.5,11 16,17.5 3.5,11" fill="currentColor" />
          <polyline
            points="4.5,16.75 16,22.75 27.5,16.75"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinejoin="miter"
            strokeLinecap="square"
            opacity="0.88"
          />
          <polyline
            points="4.5,22 16,28 27.5,22"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinejoin="miter"
            strokeLinecap="square"
            opacity="0.52"
          />
        </svg>
      )}
      <span className="truncate font-mono text-[15px] tracking-tight">{name}</span>
    </Link>
  );
}

/**
 * Numbered monospace index link (OpenCode design language §1.4): muted bracketed
 * index marker, ink text on the active route, and a 2px ink bar on the left edge marking
 * the active route (shared by the desktop rail and the mobile drawer). 44px minimum
 * touch target. When `collapsed` (desktop rail), only the index marker stays visible: the
 * label becomes screen-reader-only and the pending badge shrinks to a corner dot, so the
 * accessible name and the live count survive the narrow strip.
 *
 * `pendingCount` is the number of live confirmations waiting on the viewer and is passed for the
 * Inbox link only. The link's accessible name spells out what the number counts in both rail
 * states; the visible badge keeps its bare number, with the same sentence as a tooltip.
 */
function IndexNavLink({
  to,
  label,
  index,
  active,
  pendingCount,
  onNavigate,
  showTestId = false,
  collapsed = false,
}: {
  to: string;
  label: string;
  index: number;
  active: boolean;
  pendingCount?: number;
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
      className={`relative flex min-h-[44px] items-center border-l-2 py-1.5 text-sm ${
        collapsed ? 'justify-center rounded-[var(--radius-control)] px-0' : 'gap-2.5 rounded-r-[var(--radius-control)] px-2.5'
      } ${
        active
          ? 'border-[var(--color-accent)] bg-[var(--color-tint)] font-medium text-[var(--color-accent)]'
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
            className="grid min-w-5 place-items-center rounded-[var(--radius-control)] bg-[var(--color-warning)] px-1.5 py-0.5 font-mono text-xs font-medium text-[var(--color-ink-inverted)]"
            data-testid={showTestId ? 'confirmations-badge' : undefined}
            title={pendingText}
          >
            {pendingCount}
          </span>
        )
      ) : null}
    </Link>
  );
}

/** Compact theme cycle button for the header (UI-UX U2): System → Light → Dark → High contrast. */
function ThemeCycleButton() {
  const { preference, resolved, setPreference } = useTheme();
  const next = cycleTheme(preference);
  return (
    <button
      type="button"
      data-testid="theme-cycle-button"
      className="hidden min-h-[44px] items-center gap-1.5 border border-[var(--color-line)] px-2.5 font-mono text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] sm:inline-flex"
      aria-label={`Switch theme (current: ${THEME_LABELS[preference]})`}
      title={`Theme: ${THEME_LABELS[preference]} — switches to ${THEME_LABELS[next]}`}
      onClick={() => setPreference(next)}
    >
      {preference === 'system' ? (
        <Monitor className="h-4 w-4 shrink-0" aria-hidden="true" />
      ) : resolved === 'dark' ? (
        <Moon className="h-4 w-4 shrink-0" aria-hidden="true" />
      ) : resolved === 'high-contrast' ? (
        <Contrast className="h-4 w-4 shrink-0" aria-hidden="true" />
      ) : (
        <Sun className="h-4 w-4 shrink-0" aria-hidden="true" />
      )}
      <span className="hidden md:inline">{THEME_LABELS[preference]}</span>
    </button>
  );
}

/** Mobile navigation drawer (UI-UX U2): left slide-over for primary nav + account. */
function MobileNavDrawer({
  open,
  onOpenChange,
  pathname,
  navItems,
  pendingCount,
  me,
  onSignOut,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pathname: string;
  navItems: NavItem[];
  pendingCount: number;
  me: { email: string; is_operator: boolean } | null;
  onSignOut?: () => void;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          className="curio-drawer-in-left safe-bottom fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col border-r border-[var(--color-line)] bg-[var(--color-surface)] p-4 focus:outline-none lg:hidden"
          aria-describedby={undefined}
        >
          <Dialog.Title className="mb-3 border-b border-[var(--color-line)] pb-2 font-mono text-xs uppercase tracking-wider text-[var(--color-muted)]">
            Navigation
          </Dialog.Title>
          <nav aria-label="Primary" className="flex flex-col">
            {navItems.map((item, index) => (
              <IndexNavLink
                key={item.to}
                to={item.to}
                label={item.label}
                index={index + 1}
                active={isNavActive(pathname, item.to)}
                pendingCount={item.to === '/inbox' ? pendingCount : 0}
                onNavigate={() => onOpenChange(false)}
              />
            ))}
          </nav>
          <div className="mt-auto space-y-2 border-t border-[var(--color-line)] pt-3 text-sm">
            {me ? (
              <>
                <p className="truncate font-mono text-xs text-[var(--color-muted)]">{me.email}</p>
                {onSignOut ? (
                  <button
                    type="button"
                    className="min-h-[44px] w-full border border-[var(--color-line)] px-3 py-1.5 text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
                    onClick={() => {
                      onOpenChange(false);
                      onSignOut();
                    }}
                  >
                    Sign out
                  </button>
                ) : null}
              </>
            ) : (
              <Link
                className="flex min-h-[44px] items-center justify-center border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 text-center font-medium text-[var(--color-ink-inverted)]"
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

/** Side-rail drawer (UI-UX U2, < lg): right slide-over with keyboard trap + focus restore. */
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
  return (
    <Dialog.Root open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <Dialog.Portal>
        <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          className="curio-drawer-in-right safe-top safe-bottom fixed inset-y-0 right-0 z-50 flex w-[min(24rem,92vw)] flex-col border-l border-[var(--color-line)] bg-[var(--color-surface)] focus:outline-none"
          aria-describedby={undefined}
        >
          <Dialog.Title className="border-b border-[var(--color-line)] px-4 py-3 font-mono text-sm">{title}</Dialog.Title>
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

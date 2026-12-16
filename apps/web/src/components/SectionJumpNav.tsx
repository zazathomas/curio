import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { api } from '../lib/api';

/**
 * Sticky section jump navigation shared by long operator/settings pages (Refined console
 * styling: a paper pill bar, 4px control corners, a quiet tint/primary active pill and soft
 * count badges — see `pages/console.css`).
 *
 * Place it as a direct child of the page's outermost wrapper so it stays stuck for the whole
 * page. The active item follows the scroll position (IntersectionObserver over the band just
 * below the sticky chrome) and the URL hash: clicking jumps smoothly to the section while the
 * link stays a real `<a href="#id">`, so keyboard, context-menu, and open-in-new-tab behaviour
 * are untouched.
 */

/**
 * Public workspace name for the shared console breadcrumb (`{workspace} / Settings`). The
 * branding name is public metadata from `/auth/config`, so the promise is cached for the
 * session and both console pages share one request (and never touch artifact content).
 */
let workspaceNamePromise: Promise<string> | null = null;

function loadWorkspaceName(): Promise<string> {
  workspaceNamePromise ??= api
    .authConfig()
    .then((config) => config?.branding?.name?.trim() || 'Curio')
    .catch(() => 'Curio');
  return workspaceNamePromise;
}

export function useWorkspaceName(): string {
  const [name, setName] = useState('Curio');
  useEffect(() => {
    let active = true;
    void loadWorkspaceName().then((value) => {
      if (active) setName(value);
    });
    return () => {
      active = false;
    };
  }, []);
  return name;
}

export interface SectionJumpNavItem {
  /** Document id of the target section (or its heading). */
  id: string;
  label: string;
  /** Optional count rendered after the label (e.g. number of active sessions). */
  badge?: string | number;
}

export interface SectionJumpNavProps {
  items: SectionJumpNavItem[];
  ariaLabel: string;
  /** Extra classes appended to the bar (e.g. a negative margin to align with the page grid). */
  className?: string;
}

/** How long the clicked item stays highlighted while the smooth scroll passes other sections. */
const CLICK_LOCK_MS = 900;
/** The top of this fraction of the viewport ends the scroll-spy band. */
const SPY_BAND_END = '70%';

function hashTargetId(hash: string): string {
  return hash.startsWith('#') ? decodeURIComponent(hash.slice(1)) : '';
}

export function SectionJumpNav({ items, ariaLabel, className = '' }: SectionJumpNavProps) {
  const navRef = useRef<HTMLElement | null>(null);
  const [headerHeight, setHeaderHeight] = useState(0);
  // Section the scroll-spy says is current; the clicked one while a jump is in flight.
  const [spiedId, setSpiedId] = useState<string | null>(() => items[0]?.id ?? null);
  const [lockedId, setLockedId] = useState<string | null>(null);
  const [atBottom, setAtBottom] = useState(false);
  const lockTimerRef = useRef<number | null>(null);
  const itemIds = items.map((item) => item.id);
  const itemIdsKey = itemIds.join('\n');

  /* Stick directly below the app header (the header itself is `sticky top-0`). */
  useEffect(() => {
    const header = typeof document === 'undefined' ? null : document.querySelector<HTMLElement>('[data-app-header]');
    if (!header) {
      setHeaderHeight(0);
      return;
    }
    const measure = (): void => setHeaderHeight(header.getBoundingClientRect().height);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  /* Scroll spy: the first section (document order) overlapping the band under the sticky chrome. */
  useEffect(() => {
    const targets = itemIds
      .map((id) => document.getElementById(id))
      .filter((element): element is HTMLElement => element !== null);
    if (targets.length === 0 || typeof IntersectionObserver === 'undefined') {
      setSpiedId(itemIds[0] ?? null);
      return;
    }
    const intersecting = new Set<string>();
    const bandTop = headerHeight + (navRef.current?.offsetHeight ?? 0);
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) intersecting.add(entry.target.id);
          else intersecting.delete(entry.target.id);
        }
        const current = itemIds.find((id) => intersecting.has(id));
        if (current) setSpiedId(current);
      },
      { rootMargin: `-${bandTop}px 0px -${SPY_BAND_END} 0px`, threshold: 0 },
    );
    for (const target of targets) observer.observe(target);
    return () => observer.disconnect();
    // Re-runs on the id list (as a stable key) and the chrome height, never on array identity.
  }, [itemIdsKey, headerHeight]);

  /* A short last section never reaches the spy band, so the bottom of the page selects it. */
  useEffect(() => {
    let frame = 0;
    const onScroll = (): void => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const scrollable = document.documentElement.scrollHeight - window.innerHeight;
        setAtBottom(scrollable > 1 && window.scrollY >= scrollable - 2);
      });
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);

  /* A deep link (`/settings#sessions`) must also land below the sticky chrome. */
  useEffect(() => {
    const id = hashTargetId(window.location.hash);
    if (!id || !itemIds.includes(id)) return;
    const target = document.getElementById(id);
    if (!target) return;
    const chrome = headerHeight + (navRef.current?.offsetHeight ?? 0);
    const currentTop = target.getBoundingClientRect().top;
    if (Math.abs(currentTop - chrome) <= 1) return;
    window.scrollTo({ top: Math.max(0, currentTop + window.scrollY - chrome) });
  }, [itemIdsKey, headerHeight]);

  useEffect(
    () => () => {
      if (lockTimerRef.current !== null) window.clearTimeout(lockTimerRef.current);
    },
    [],
  );

  const activeId = lockedId ?? (atBottom ? (itemIds[itemIds.length - 1] ?? null) : spiedId);

  const jump = (id: string, event: MouseEvent<HTMLAnchorElement>): void => {
    // Modifier clicks and middle clicks keep their native meaning (new tab, window, etc.).
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = document.getElementById(id);
    if (!target) return;
    event.preventDefault();
    const chrome = headerHeight + (navRef.current?.offsetHeight ?? 0);
    const top = Math.max(0, target.getBoundingClientRect().top + window.scrollY - chrome);
    const reduceMotion =
      typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top, behavior: reduceMotion ? 'auto' : 'smooth' });
    window.history.pushState(null, '', `#${id}`);
    setLockedId(id);
    if (lockTimerRef.current !== null) window.clearTimeout(lockTimerRef.current);
    lockTimerRef.current = window.setTimeout(() => {
      lockTimerRef.current = null;
      setLockedId(null);
    }, CLICK_LOCK_MS);
  };

  return (
    <nav
      ref={navRef}
      aria-label={ariaLabel}
      data-testid="section-jump-nav"
      className={`console-jump ${className}`}
      style={headerHeight > 0 ? { top: headerHeight } : undefined}
    >
      <ul className="console-jump-list">
        {items.map((item) => {
          const active = item.id === activeId;
          return (
            <li key={item.id} className="console-jump-item">
              <a
                href={`#${item.id}`}
                data-testid={`section-jump-nav-${item.id}`}
                aria-current={active ? 'location' : undefined}
                onClick={(event) => jump(item.id, event)}
                data-touch-target
                className={`console-jump-link${active ? ' is-active' : ''}`}
              >
                <span>{item.label}</span>
                {item.badge !== undefined ? (
                  <span className="console-jump-badge" data-testid={`section-jump-nav-badge-${item.id}`}>
                    {item.badge}
                  </span>
                ) : null}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

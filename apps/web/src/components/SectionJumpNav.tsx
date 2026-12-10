import { useEffect, useRef, useState, type MouseEvent } from 'react';

/**
 * Sticky section jump navigation shared by long operator/settings pages (flat design: hairline
 * borders, monospace labels, inverted ink for the active item).
 *
 * Place it as a direct child of the page's outermost wrapper so it stays stuck for the whole
 * page. The active item follows the scroll position (IntersectionObserver over the band just
 * below the sticky chrome) and the URL hash: clicking jumps smoothly to the section while the
 * link stays a real `<a href="#id">`, so keyboard, context-menu, and open-in-new-tab behaviour
 * are untouched.
 */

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
      className={`sticky top-0 z-20 border-b border-[var(--color-line)] bg-[var(--color-surface)] ${className}`}
      style={headerHeight > 0 ? { top: headerHeight } : undefined}
    >
      <ul className="flex flex-wrap gap-1 px-1 py-2">
        {items.map((item) => {
          const active = item.id === activeId;
          return (
            <li key={item.id}>
              <a
                href={`#${item.id}`}
                data-testid={`section-jump-nav-${item.id}`}
                aria-current={active ? 'location' : undefined}
                onClick={(event) => jump(item.id, event)}
                data-touch-target
                className={`inline-flex min-h-8 items-center gap-1.5 border px-2.5 font-mono text-xs ${
                  active
                    ? 'border-[var(--color-ink)] bg-[var(--color-ink)] font-medium text-[var(--color-ink-inverted)]'
                    : 'border-[var(--color-line)] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]'
                }`}
              >
                <span>{item.label}</span>
                {item.badge !== undefined ? (
                  <span
                    className={`px-1 py-0.5 font-mono text-[10px] ${
                      active
                        ? 'bg-[var(--color-ink-inverted)] text-[var(--color-ink)]'
                        : 'bg-[var(--color-surface-weak)] text-[var(--color-muted)]'
                    }`}
                  >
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

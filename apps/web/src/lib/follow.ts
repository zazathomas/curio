/**
 * Live "Follow presenter" mode (M26).
 *
 * Each collaborator publishes a throttled viewport state on Yjs awareness (200 ms). Clicking
 * a collaborator chip follows that peer: the follower's scroll position, slide, or board
 * viewport is driven by the peer's published state until the follower scrolls, clicks,
 * edits, or presses Escape. Presence never reaches anonymous public-link visitors because a
 * public viewer has no collab room at all (ED-2).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CurioCollabProvider, Peer, PeerView } from './collab';
import type { CollabStatus } from './collab';

/** Publish cadence for viewport state (PHASE-4-COLLAB-PLAN M26: throttled to 200 ms). */
export const PRESENCE_PUBLISH_MS = 200;

/** Up to two initials, uppercased, for the monogram chip. */
export function monogram(name: string): string {
  const local = name.includes('@') ? (name.split('@')[0] ?? name) : name;
  const parts = local.split(/[.\s_-]+/).filter((part) => part.length > 0);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return (parts[0] ?? '?').slice(0, 2).toUpperCase();
  return `${(parts[0] ?? '').slice(0, 1)}${(parts[1] ?? '').slice(0, 1)}`.toUpperCase();
}

/** Banner copy for follow mode (`FOLLOWING <NAME> · STOP (ESC)`). */
export function followBannerLabel(peerName: string): string {
  const name = peerName.includes('@') ? (peerName.split('@')[0] ?? peerName) : peerName;
  return `FOLLOWING ${name.toUpperCase()} · STOP (ESC)`;
}

/** Clamp a ratio into [0, 1]; used for scroll publishing and replay. */
export function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, 0), 1);
}

/** True when the user asked the OS/browser to minimize motion. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** Scroll behavior for JavaScript scrolls: instant when the user prefers reduced motion. */
export function scrollBehaviorFor(reducedMotion: boolean): ScrollBehavior {
  return reducedMotion ? 'auto' : 'smooth';
}

export function smoothScrollBehavior(): ScrollBehavior {
  return scrollBehaviorFor(prefersReducedMotion());
}

export interface UseFollowOptions {
  /** Identity published on awareness so peers can render a chip and follow us. */
  user: { name: string; color: string };
  /** Read the local view state; called on the publish interval while not following. */
  publish: () => PeerView | null;
  /** Apply a peer's published view while following. */
  apply: (view: PeerView) => void;
  /** Only publish while the room is connected. */
  status: CollabStatus;
  /** Extra elements that count as "manual interaction" and stop following. */
  stopOn?: 'wheel' | 'pointer' | 'none';
}

export interface FollowState {
  peers: Peer[];
  following: Peer | null;
  follow: (clientId: number) => void;
  stop: () => void;
}

/** Presence chips + follow-mode wiring for one collaborative editor. */
export function useFollowPresenter(provider: CurioCollabProvider, options: UseFollowOptions): FollowState {
  const [peers, setPeers] = useState<Peer[]>([]);
  const [followingId, setFollowingId] = useState<number | null>(null);
  const publishRef = useRef(options.publish);
  const applyRef = useRef(options.apply);
  const stopOn = options.stopOn ?? 'wheel';
  publishRef.current = options.publish;
  applyRef.current = options.apply;

  const refresh = useCallback(() => {
    setPeers(provider.peers());
  }, [provider]);

  useEffect(() => {
    refresh();
    return provider.onAwarenessChange(refresh);
  }, [provider, refresh]);

  // Announce who we are even when the editor surface has no caret extension (slides,
  // Excalidraw), so peers always get a chip.
  useEffect(() => {
    if (options.status !== 'connected') return;
    provider.setPresence({ user: options.user });
  }, [provider, options.status, options.user.name, options.user.color]);

  const hasPeers = peers.length > 0;

  // Publish our own viewport so other people can follow us. Skip polling completely when no
  // peers are connected (solo editing) or the tab is hidden to avoid idle layout reads.
  useEffect(() => {
    if (options.status !== 'connected' || !hasPeers || followingId !== null) return;
    let last = '';
    const tick = (): void => {
      if (document.hidden) return;
      const view = publishRef.current();
      if (!view) return;
      const serialized = JSON.stringify(view);
      if (serialized === last) return;
      last = serialized;
      provider.setPresence({ view });
    };
    tick();
    const timer = window.setInterval(tick, PRESENCE_PUBLISH_MS);
    return () => window.clearInterval(timer);
  }, [provider, options.status, followingId, hasPeers]);

  const following = peers.find((peer) => peer.clientId === followingId) ?? null;

  // Apply the followed peer's latest view whenever it changes.
  useEffect(() => {
    if (!following) return;
    const view = following.view;
    if (!view) return;
    applyRef.current(view);
  }, [following]);

  const stop = useCallback(() => {
    setFollowingId(null);
    provider.setPresence({ view: null });
  }, [provider]);

  const follow = useCallback(
    (clientId: number) => {
      const peer = provider.peers().find((candidate) => candidate.clientId === clientId);
      if (!peer) return;
      setFollowingId(clientId);
      if (peer.view) applyRef.current(peer.view);
    },
    [provider],
  );

  // Any manual interaction leaves follow mode.
  useEffect(() => {
    if (followingId === null) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') stop();
    };
    const onInteract = (): void => stop();
    window.addEventListener('keydown', onKey);
    if (stopOn !== 'none') window.addEventListener('wheel', onInteract, { passive: true });
    if (stopOn === 'pointer') window.addEventListener('pointerdown', onInteract, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('wheel', onInteract);
      window.removeEventListener('pointerdown', onInteract, true);
    };
  }, [followingId, stop, stopOn]);

  return { peers, following, follow, stop };
}

const scrollContainerCache = new WeakMap<HTMLElement, HTMLElement>();

/**
 * The element that actually scrolls the document. Curio's shell keeps the page inside an
 * `overflow-y: auto` main container, so `window.scrollY` alone would report zero.
 */
export function resolveScrollContainer(start: HTMLElement | null): HTMLElement | null {
  if (start) {
    const cached = scrollContainerCache.get(start);
    if (cached && cached.isConnected && cached.scrollHeight > cached.clientHeight + 1) {
      return cached;
    }
  }
  let cursor: HTMLElement | null = start;
  while (cursor && cursor !== document.body) {
    const style = window.getComputedStyle(cursor);
    if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && cursor.scrollHeight > cursor.clientHeight + 1) {
      if (start) scrollContainerCache.set(start, cursor);
      return cursor;
    }
    cursor = cursor.parentElement;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/** Scroll container measurement, clamped to a `0..1` ratio. */
export function readScrollRatio(container: HTMLElement | null): number {
  const scroller = resolveScrollContainer(container);
  if (!scroller) return 0;
  const scrollable = scroller.scrollHeight - scroller.clientHeight;
  if (scrollable <= 0) return 0;
  return clampRatio(scroller.scrollTop / scrollable);
}

/** Apply a `0..1` ratio to the real scroll container (used when no heading was published). */
export function applyScrollRatio(container: HTMLElement | null, ratio: number): void {
  const scroller = resolveScrollContainer(container);
  if (!scroller) return;
  const scrollable = scroller.scrollHeight - scroller.clientHeight;
  scroller.scrollTo({ top: Math.max(0, clampRatio(ratio) * scrollable), behavior: smoothScrollBehavior() });
}

/** Publish the document scroll ratio and the heading nearest the top of the viewport. */
export function readMarkdownView(container: HTMLElement | null): PeerView {
  const scrollRatio = readScrollRatio(container);
  let headingId: string | null = null;
  if (container) {
    for (const heading of Array.from(container.querySelectorAll<HTMLElement>('h1,h2,h3'))) {
      if (heading.getBoundingClientRect().top >= 0) {
        headingId = heading.id || null;
        break;
      }
    }
  }
  return { kind: 'markdown', headingId, scrollRatio };
}
